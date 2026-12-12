import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { grantFor } from '../../execution/grants.ts';
import { SessionHost } from '../../session-host/runtime.ts';
import { AntigravityTurns, extractScheduleWaitMs, isScheduleToolUpdate } from '../../session-host/antigravity-turns.ts';
import { CodexTurns } from '../../session-host/codex-turns.ts';

async function waitFor(pred, timeoutMs = 6000, stepMs = 20) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await pred();
    if (val) return val;
    await delay(stepMs);
  }
  throw Error('WAIT_FOR_TIMEOUT');
}

function createRealHost(dir: string, { workspaceStatus, autoResume }: any = {}) {
  const wsId = randomUUID();
  const deviceId = randomUUID();
  const grant = grantFor({ accountId: '1', deviceId, workspaceId: wsId }, 'execute', 1);
  const wsEntry = { id: wsId, label: 'test-repo', brokerDir: join(dir, 'broker'), grant };
  const host = new SessionHost({
    stateDir: dir,
    accountId: '1',
    requireDeviceBinding: true,
    workspaces: [wsEntry],
    launchLimiterOptions: { minDelayMs: 0, maxDelayMs: 0 },
    autoResume: autoResume ?? { enabled: true, maxAttempts: 2, delayMs: 25 },
  });
  host.broker = async (_w, method) => {
    if (method === 'workspace') {
      const override = typeof workspaceStatus === 'function' ? workspaceStatus() : (workspaceStatus ?? {});
      return {
        phase: 'ready',
        confirmed: true,
        label: 'test-repo',
        grant,
        blockers: [],
        unknownOperations: [],
        activeOperations: [],
        sandbox: { network: true, readOnly: false },
        ...override,
      };
    }
    return { ok: true };
  };
  host.preloadProjectDocs = async () => [];
  return { host, wsId, deviceId, grant };
}

test('extractScheduleWaitMs parses DurationSeconds, title durations, and CronExpression safely', () => {
  assert.equal(isScheduleToolUpdate({ name: 'schedule' }), true);
  assert.equal(isScheduleToolUpdate({ name: 'workspace_run' }), false);
  assert.equal(extractScheduleWaitMs({ name: 'schedule', args: { DurationSeconds: 720 } }, 900000, 2100000), 900000);
  assert.equal(extractScheduleWaitMs({ name: 'schedule', rawInput: { DurationSeconds: 1800 } }, 900000, 2100000), 1980000);
  assert.equal(extractScheduleWaitMs({ name: 'schedule', rawInput: { DurationSeconds: 99999 } }, 900000, 2100000), 2100000);
  assert.equal(extractScheduleWaitMs({ name: 'schedule', title: 'Timer: 12m' }, 900000, 2100000), 900000);
  assert.equal(extractScheduleWaitMs({ name: 'schedule', args: { CronExpression: '*/15 * * * *' } }, 900000, 2100000), 1200000);
});

test('Antigravity schedule tool extends idle deadline and preserves it across subsequent message chunks', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'anywhere-agy-sched-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { host, wsId } = createRealHost(dir);
  t.after(() => host.close());

  const agySock = join(dir, 'agy.sock');
  const server = createNetServer(sock => {
    sock.on('error', () => {});
    const rl = createInterface({ input: sock });
    rl.on('error', () => {});
    const send = obj => { if (!sock.destroyed) sock.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\n'); };
    let sid: any = null;
    rl.on('line', line => {
      const m = JSON.parse(line);
      if (m.method === 'initialize') { send({ id: m.id, result: { protocolVersion: 1 } }); return; }
      if (m.method === 'session/new') {
        sid = 'agy-sched-1';
        send({ id: m.id, result: { sessionId: sid, models: { currentModelId: 'gemini-4-neon-high', availableModels: [] } } });
        return;
      }
      if (m.method === 'session/prompt') {
        // Schedule a 300ms wait (longer than 130ms idleTimeoutMs), then emit an intermediate text chunk
        send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call', name: 'schedule', args: { DurationSeconds: 0.3 } } } });
        setTimeout(() => {
          send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '第一批已完成，等待定时复查。' } } } });
        }, 15);
        // Sleep 260ms (> 130ms idleTimeoutMs!) before timer completes
        setTimeout(() => {
          send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call_update', name: 'schedule', status: 'completed' } } });
          send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\n第二批也已完成。' } } } });
          send({ id: m.id, result: { stopReason: 'end_turn' } });
        }, 275);
      }
    });
  });
  await new Promise<void>(r => server.listen(agySock, () => r()));
  t.after(() => server.close());

  host.antigravity = new AntigravityTurns(host, agySock, dir, {
    mcpDir: dir,
    idleTimeoutMs: 130,
    maxTurnTimeoutMs: 5000,
    maxScheduleIdleMs: 2000,
  });

  const session = host.create({ requestId: randomUUID(), workspaceId: wsId, title: 'sched-test', options: { agent: 'antigravity' } });
  await host.send(session.id, { requestId: randomUUID(), text: '跑采集并定时复查' });

  const endRow = await waitFor(() => host.store.page(session.id, 0).events.find(r => r.event.type === 'turn_end'));
  assert.equal(endRow.event.ok, true);
  const events = host.store.page(session.id, 0).events.map(r => r.event);
  const texts = events.filter(e => e.type === 'assistant_text').map(e => e.text).join('');
  assert.match(texts, /第一批已完成/);
  assert.match(texts, /第二批也已完成/);
  assert.equal(events.filter(e => e.type === 'turn_notice').length, 0);
});

test('Antigravity idle timeout preserves partial reply, sends session/cancel, writes auto_resume notice, and recovers automatically', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'anywhere-agy-resume-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { host, wsId } = createRealHost(dir);
  t.after(() => host.close());

  const agySock = join(dir, 'agy.sock');
  let promptCount = 0;
  const seenPrompts: any[] = [];
  const seenResumedIds: any[] = [];
  let cancelNotified = 0;

  const server = createNetServer(sock => {
    sock.on('error', () => {});
    const rl = createInterface({ input: sock });
    rl.on('error', () => {});
    const send = obj => { if (!sock.destroyed) sock.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\n'); };
    let sid: any = null;
    rl.on('line', line => {
      const m = JSON.parse(line);
      if (m.method === 'initialize') { send({ id: m.id, result: { protocolVersion: 1 } }); return; }
      if (m.method === 'session/new') {
        sid = 'agy-session-42';
        send({ id: m.id, result: { sessionId: sid, models: { currentModelId: 'gemini-4-neon-high', availableModels: [] } } });
        return;
      }
      if (m.method === 'session/resume') {
        sid = m.params.sessionId;
        seenResumedIds.push(sid);
        send({ id: m.id, result: { sessionId: sid, models: { currentModelId: 'gemini-4-neon-high', availableModels: [] } } });
        return;
      }
      if (m.method === 'session/cancel') {
        cancelNotified += 1;
        return;
      }
      if (m.method === 'session/prompt') {
        promptCount += 1;
        seenPrompts.push(m.params.prompt?.[0]?.text ?? '');
        if (promptCount === 1) {
          // Stream partial text then hang silently until idleTimeoutMs triggers
          send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '第一批已成功采集 67 篇。' } } } });
        } else {
          send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '已核对后台任务，全部采集完成。' } } } });
          send({ id: m.id, result: { stopReason: 'end_turn' } });
        }
      }
    });
  });
  await new Promise<void>(r => server.listen(agySock, () => r()));
  t.after(() => server.close());

  host.antigravity = new AntigravityTurns(host, agySock, dir, {
    mcpDir: dir,
    idleTimeoutMs: 120,
    maxTurnTimeoutMs: 5000,
  });

  const session = host.create({ requestId: randomUUID(), workspaceId: wsId, title: 'auto-resume-test', options: { agent: 'antigravity' } });
  await host.send(session.id, { requestId: randomUUID(), text: '开始采集' });

  await waitFor(() => host.store.page(session.id, 0).events.filter(r => r.event.type === 'turn_end').length === 2);

  const events = host.store.page(session.id, 0).events.map(r => r.event);
  assert.equal(cancelNotified, 1);
  assert.deepEqual(seenResumedIds, ['agy-session-42']);
  assert.equal(promptCount, 2);
  assert.match(seenPrompts[1], /系统自动恢复通知/);
  assert.match(seenPrompts[1], /ANTIGRAVITY_IDLE_TIMEOUT/);

  // Verify exact event ordering: partial assistant_text -> failed turn_end -> auto_resume turn_notice -> final assistant_text -> ok turn_end
  const partialIdx = events.findIndex(e => e.type === 'assistant_text' && e.text.includes('第一批已成功采集 67 篇'));
  const firstEndIdx = events.findIndex(e => e.type === 'turn_end' && !e.ok);
  const noticeIdx = events.findIndex(e => e.type === 'turn_notice' && e.code === 'auto_resume');
  const finalTextIdx = events.findIndex(e => e.type === 'assistant_text' && e.text.includes('全部采集完成'));
  const secondEndIdx = events.findIndex((e, idx) => idx > noticeIdx && e.type === 'turn_end' && e.ok);

  assert.ok(partialIdx >= 0 && firstEndIdx > partialIdx, 'partial assistant text must persist before failed turn_end');
  assert.match(events[firstEndIdx].error, /ANTIGRAVITY_IDLE_TIMEOUT/);
  assert.ok(noticeIdx > firstEndIdx, 'auto_resume notice must follow failed turn_end');
  assert.equal(events[noticeIdx].attempt, 1);
  assert.equal(events[noticeIdx].maxAttempts, 2);
  assert.equal(events[noticeIdx].canContinue, false);
  assert.match(events[noticeIdx].title, /中断后系统已自动恢复继续（第 1\/2 次）/);
  assert.ok(finalTextIdx > noticeIdx && secondEndIdx > finalTextIdx);
  // No fake user_message should be inserted for auto-resume
  assert.equal(events.filter(e => e.type === 'user_message').length, 1);
});

test('Antigravity maxTurnTimeoutMs triggers ANTIGRAVITY_MAX_TURN_TIMEOUT and stops after maxAttempts with exhausted notice', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'anywhere-agy-max-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { host, wsId } = createRealHost(dir, { autoResume: { enabled: true, maxAttempts: 1, delayMs: 20 } });
  t.after(() => host.close());

  const agySock = join(dir, 'agy.sock');
  let promptCount = 0;
  const timers: any[] = [];
  t.after(() => timers.forEach(clearInterval));

  const server = createNetServer(sock => {
    sock.on('error', () => {});
    const rl = createInterface({ input: sock });
    rl.on('error', () => {});
    const send = obj => { if (!sock.destroyed) sock.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\n'); };
    let sid: any = null;
    rl.on('line', line => {
      const m = JSON.parse(line);
      if (m.method === 'initialize') { send({ id: m.id, result: { protocolVersion: 1 } }); return; }
      if (m.method === 'session/new' || m.method === 'session/resume') {
        sid = m.params?.sessionId || 'agy-max-1';
        send({ id: m.id, result: { sessionId: sid, models: { currentModelId: 'gemini-4-neon-high', availableModels: [] } } });
        return;
      }
      if (m.method === 'session/prompt') {
        promptCount += 1;
        const cur = promptCount;
        // Keep streaming actively every 30ms so idleTimer (2000ms) never fires, only maxTurnTimeoutMs (140ms) fires!
        const iv = setInterval(() => {
          if (sock.destroyed) { clearInterval(iv); return; }
          send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `[run${cur}]` } } } });
        }, 30);
        timers.push(iv);
      }
    });
  });
  await new Promise<void>(r => server.listen(agySock, () => r()));
  t.after(() => server.close());

  host.antigravity = new AntigravityTurns(host, agySock, dir, {
    mcpDir: dir,
    idleTimeoutMs: 2000,
    maxTurnTimeoutMs: 140,
  });

  const session = host.create({ requestId: randomUUID(), workspaceId: wsId, title: 'max-cap-test', options: { agent: 'antigravity' } });
  await host.send(session.id, { requestId: randomUUID(), text: '长时间任务' });

  // Expect 1 original + 1 auto-resume = 2 turns, then exhausted notice
  await waitFor(() => host.store.page(session.id, 0).events.some(r => r.event.type === 'turn_notice' && r.event.code === 'auto_resume_exhausted'));
  await delay(100);

  const events = host.store.page(session.id, 0).events.map(r => r.event);
  assert.equal(promptCount, 2);
  const ends = events.filter(e => e.type === 'turn_end');
  assert.equal(ends.length, 2);
  assert.match(ends[0].error, /ANTIGRAVITY_MAX_TURN_TIMEOUT/);
  assert.match(ends[1].error, /ANTIGRAVITY_MAX_TURN_TIMEOUT/);
  const notices = events.filter(e => e.type === 'turn_notice');
  assert.equal(notices.length, 2);
  assert.equal(notices[0].code, 'auto_resume');
  assert.equal(notices[1].code, 'auto_resume_exhausted');
  assert.equal(notices[1].canContinue, true);
});

test('Auto-resume is skipped safely on unknownOperations, manual stop, and non-timeout disconnect', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'anywhere-agy-safety-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let hasUnknown = false;
  const { host, wsId } = createRealHost(dir, {
    workspaceStatus: () => (hasUnknown ? { unknownOperations: ['op-unknown-1'] } : {}),
    autoResume: { enabled: true, maxAttempts: 2, delayMs: 20 },
  });
  t.after(() => host.close());

  const agySock = join(dir, 'agy.sock');
  let mode = 'hang';
  let promptCalls = 0;

  const server = createNetServer(sock => {
    sock.on('error', () => {});
    const rl = createInterface({ input: sock });
    rl.on('error', () => {});
    const send = obj => { if (!sock.destroyed) sock.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\n'); };
    let sid: any = null;
    rl.on('line', line => {
      const m = JSON.parse(line);
      if (m.method === 'initialize') { send({ id: m.id, result: { protocolVersion: 1 } }); return; }
      if (m.method === 'session/new' || m.method === 'session/resume') {
        sid = m.params?.sessionId || 'agy-safe-1';
        send({ id: m.id, result: { sessionId: sid, models: { currentModelId: 'gemini-4-neon-high', availableModels: [] } } });
        return;
      }
      if (m.method === 'session/prompt') {
        promptCalls += 1;
        if (mode === 'disconnect') {
          sock.destroy();
        }
        // mode === 'hang' -> wait for idleTimeout or manual stop
      }
    });
  });
  await new Promise<void>(r => server.listen(agySock, () => r()));
  t.after(() => server.close());

  host.antigravity = new AntigravityTurns(host, agySock, dir, {
    mcpDir: dir,
    idleTimeoutMs: 120,
    maxTurnTimeoutMs: 5000,
  });

  // Case 1: unknownOperations present when timeout happens -> skip with auto_resume_skipped notice
  const s1 = host.create({ requestId: randomUUID(), workspaceId: wsId, title: 'unknown-op', options: { agent: 'antigravity' } });
  hasUnknown = false;
  await host.send(s1.id, { requestId: randomUUID(), text: '写文件' });
  hasUnknown = true;
  await waitFor(() => host.store.page(s1.id, 0).events.some(r => r.event.type === 'turn_notice' && r.event.code === 'auto_resume_skipped'));
  await delay(80);
  assert.equal(promptCalls, 1);
  const skipNotice = host.store.page(s1.id, 0).events.find(r => r.event.code === 'auto_resume_skipped')!.event;
  assert.equal(skipNotice.canContinue, false);

  // Case 2: manual stop -> cancelled, no auto_resume
  hasUnknown = false;
  const s2 = host.create({ requestId: randomUUID(), workspaceId: wsId, title: 'manual-stop', options: { agent: 'antigravity' } });
  const sent2 = await host.send(s2.id, { requestId: randomUUID(), text: '手动停止测试' });
  await waitFor(() => promptCalls === 2);
  await host.stop(s2.id, { requestId: randomUUID(), turnId: sent2.turnId });
  await waitFor(() => host.store.page(s2.id, 0).events.some(r => r.event.type === 'turn_end'));
  await delay(100);
  assert.equal(promptCalls, 2);
  assert.equal(host.store.page(s2.id, 0).events.filter(r => r.event.type === 'turn_notice').length, 0);

  // Case 3: non-timeout disconnect -> no auto_resume
  mode = 'disconnect';
  const s3 = host.create({ requestId: randomUUID(), workspaceId: wsId, title: 'disconnect', options: { agent: 'antigravity' } });
  await host.send(s3.id, { requestId: randomUUID(), text: '断连测试' });
  await waitFor(() => host.store.page(s3.id, 0).events.some(r => r.event.type === 'turn_end'));
  await delay(100);
  assert.equal(promptCalls, 3);
  assert.equal(host.store.page(s3.id, 0).events.filter(r => r.event.type === 'turn_notice').length, 0);
});

test('Codex idle timeout preserves partial delta text, interrupts turn, and auto-resumes on the same thread', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'anywhere-codex-resume-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { host, wsId } = createRealHost(dir, { autoResume: { enabled: true, maxAttempts: 2, delayMs: 20 } });
  t.after(() => host.close());

  const codexSock = join(dir, 'codex.sock');
  let turnCount = 0;
  let interruptCount = 0;
  const resumedThreads: any[] = [];

  const server = createNetServer(sock => {
    sock.on('error', () => {});
    const rl = createInterface({ input: sock });
    rl.on('error', () => {});
    const send = obj => { if (!sock.destroyed) sock.write(JSON.stringify(obj) + '\n'); };
    let threadId: any = null;
    let turnId: any = null;
    rl.on('line', line => {
      const m = JSON.parse(line);
      if (m.method === 'initialize') { send({ id: m.id, result: {} }); return; }
      if (m.method === 'thread/start') {
        threadId = 'codex-thr-99';
        send({ id: m.id, result: { thread: { id: threadId }, model: 'gpt-5.4' } });
        return;
      }
      if (m.method === 'thread/resume') {
        threadId = m.params.threadId;
        resumedThreads.push(threadId);
        send({ id: m.id, result: { thread: { id: threadId }, model: 'gpt-5.4' } });
        return;
      }
      if (m.method === 'turn/interrupt') {
        interruptCount += 1;
        send({ id: m.id, result: {} });
        return;
      }
      if (m.method === 'turn/start') {
        turnCount += 1;
        turnId = 'codex-turn-' + turnCount;
        send({ id: m.id, result: { turn: { id: turnId } } });
        if (turnCount === 1) {
          send({ method: 'item/agentMessage/delta', params: { threadId, turnId, itemId: 'item-1', delta: '阶段进展：已检查 10 个文件。' } });
        } else {
          send({ method: 'item/completed', params: { threadId, turnId, item: { id: 'item-2', type: 'agentMessage', text: '续跑完成，所有检查已结束。' } } });
          send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed', durationMs: 30 } } });
        }
      }
    });
  });
  await new Promise<void>(r => server.listen(codexSock, () => r()));
  t.after(() => server.close());

  host.codex = new CodexTurns(host, codexSock, dir, { idleTimeoutMs: 120, maxTurnTimeoutMs: 5000 });
  const session = host.create({ requestId: randomUUID(), workspaceId: wsId, title: 'codex-resume', options: { agent: 'codex' } });
  await host.send(session.id, { requestId: randomUUID(), text: '检查项目' });

  await waitFor(() => host.store.page(session.id, 0).events.filter(r => r.event.type === 'turn_end').length === 2);

  const events = host.store.page(session.id, 0).events.map(r => r.event);
  assert.equal(turnCount, 2);
  assert.equal(interruptCount, 1);
  assert.deepEqual(resumedThreads, ['codex-thr-99']);
  assert.ok(events.some(e => e.type === 'assistant_text' && e.text.includes('阶段进展：已检查 10 个文件')));
  assert.ok(events.some(e => e.type === 'turn_end' && !e.ok && e.error.includes('CODEX_IDLE_TIMEOUT')));
  assert.ok(events.some(e => e.type === 'turn_notice' && e.code === 'auto_resume' && e.attempt === 1));
  assert.ok(events.some(e => e.type === 'assistant_text' && e.text.includes('续跑完成，所有检查已结束')));
  assert.ok(events.some(e => e.type === 'turn_end' && e.ok));
});

test('Codex persistent effort forwards gpt-6.3-astra/persistent and uses extended persistent timeouts', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'anywhere-codex-persistent-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { host, wsId } = createRealHost(dir, { autoResume: { enabled: false } });
  t.after(() => host.close());

  const codexSock = join(dir, 'codex.sock');
  const seenTurnStarts: any[] = [];
  const server = createNetServer(sock => {
    sock.on('error', () => {});
    const rl = createInterface({ input: sock });
    rl.on('error', () => {});
    const send = obj => { if (!sock.destroyed) sock.write(JSON.stringify(obj) + '\n'); };
    let threadId: any = null;
    rl.on('line', line => {
      const m = JSON.parse(line);
      if (m.method === 'initialize') { send({ id: m.id, result: {} }); return; }
      if (m.method === 'thread/start') {
        threadId = 'codex-thr-63';
        send({ id: m.id, result: { thread: { id: threadId }, model: m.params?.model ?? 'gpt-6.3-astra' } });
        return;
      }
      if (m.method === 'turn/start') {
        seenTurnStarts.push({ model: m.params?.model, effort: m.params?.effort });
        const turnId = 'codex-turn-persistent-1';
        send({ id: m.id, result: { turn: { id: turnId } } });
        // Delay longer than standard idleTimeoutMs (80ms) and maxTurnTimeoutMs (140ms),
        // but well within persistentIdleTimeoutMs (400ms) and persistentMaxTurnTimeoutMs (800ms).
        setTimeout(() => {
          send({ method: 'item/completed', params: { threadId, turnId, item: { id: 'item-p1', type: 'agentMessage', text: '持久模式完成。' } } });
          send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed', durationMs: 200 } } });
        }, 200);
      }
    });
  });
  await new Promise<void>(r => server.listen(codexSock, () => r()));
  t.after(() => server.close());

  host.codex = new CodexTurns(host, codexSock, dir, {
    idleTimeoutMs: 80,
    maxTurnTimeoutMs: 140,
    persistentIdleTimeoutMs: 600,
    persistentMaxTurnTimeoutMs: 1200,
  });
  const session = host.create({
    requestId: randomUUID(),
    workspaceId: wsId,
    title: 'codex-6.3-persistent',
    options: { agent: 'codex', model: 'gpt-6.3-astra', effort: 'persistent' },
  });
  await host.send(session.id, { requestId: randomUUID(), text: '运行持久任务' });

  const endRow = await waitFor(() => host.store.page(session.id, 0).events.find(r => r.event.type === 'turn_end'));
  assert.equal(endRow.event.ok, true);
  assert.deepEqual(seenTurnStarts, [{ model: 'gpt-6.3-astra', effort: 'persistent' }]);
  const events = host.store.page(session.id, 0).events.map(r => r.event);
  assert.ok(events.some(e => e.type === 'assistant_text' && e.text.includes('持久模式完成')));
});

