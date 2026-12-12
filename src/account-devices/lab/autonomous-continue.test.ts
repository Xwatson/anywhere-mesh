import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { createRequire } from 'node:module';
import { grantFor } from '../../execution/grants.ts';
import { SessionHost } from '../../session-host/runtime.ts';
import { AntigravityTurns } from '../../session-host/antigravity-turns.ts';
import { validateOptions } from '../../session-host/store.ts';
import {
  AUTONOMOUS_DONE_MARKER,
  TurnToolGuard,
  hasAutonomousDoneMarker,
  stripAutonomousDoneMarker,
} from '../../session-host/tool-budget.ts';

const require = createRequire(import.meta.url);
const contract = require('../contract.cjs');

async function waitFor(pred, timeoutMs = 6000, stepMs = 20) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await pred();
    if (val) return val;
    await delay(stepMs);
  }
  throw Error('WAIT_FOR_TIMEOUT');
}

function callMcp(socketPath, token, payload): Promise<any> {
  const raw = JSON.stringify(payload);
  return new Promise<any>((resolve, reject) => {
    const req = http.request({
      socketPath,
      path: '/mcp',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(raw),
        Authorization: 'Bearer ' + token,
      },
    }, res => {
      const chunks: any[] = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (err: any) { reject(err); }
      });
    });
    req.on('error', reject);
    req.end(raw);
  });
}

function createAutonomousHost(
  dir: string,
  { autoResume, failWorkspaceCalls = false, wsId = randomUUID(), deviceId = randomUUID() }: any = {},
) {
  const grant = grantFor({ accountId: '1', deviceId, workspaceId: wsId }, 'execute', 1);
  const wsEntry = { id: wsId, label: 'test-repo', brokerDir: join(dir, 'broker'), grant };
  const host = new SessionHost({
    stateDir: dir,
    accountId: '1',
    requireDeviceBinding: true,
    workspaces: [wsEntry],
    launchLimiterOptions: { minDelayMs: 0, maxDelayMs: 0 },
    autoResume: autoResume ?? {
      enabled: true,
      maxAttempts: 2,
      autonomousMaxAttempts: 5,
      autonomousMaxIdleContinues: 2,
      autoCompactThreshold: 0.75,
      delayMs: 20,
    },
  });
  host.broker = async (_w, method) => {
    if (method === 'workspace') {
      return {
        phase: 'ready',
        confirmed: true,
        label: 'test-repo',
        grant,
        blockers: [],
        unknownOperations: [],
        activeOperations: [],
        sandbox: { network: true, readOnly: false },
      };
    }
    return { ok: true };
  };
  host.preloadProjectDocs = async () => [];
  let opSeq = 0;
  host.host = async () => ({
    executor: {
      async issue(callId, tool, args) {
        const operationId = `op-${++opSeq}-${callId}`;
        return { operationId, ticket: `ticket-${operationId}`, tool, args };
      },
      async consumeAfterPersist() {},
      async recover() { return null; },
      async status() { return { structuredContent: { task: { resultReady: true, state: 'succeeded' } } }; },
    } as any,
    client: {
      async close() {},
      async callTool({ name, _meta }) {
        const ticket = _meta?.['anywhere/callTicket'] ?? '';
        const opId = ticket.replace(/^ticket-/, '');
        const ok = !failWorkspaceCalls;
        return {
          isError: !ok,
          content: [{ type: 'text', text: ok ? `ok:${name}` : `err:${name}` }],
          structuredContent: {
            workspaceId: wsId,
            task: {
              operationId: opId,
              resultReady: true,
              state: ok ? 'succeeded' : 'failed',
              resultDigest: 'digest-' + opId,
            },
            result: {
              response: { content: [{ type: 'text', text: ok ? `ok:${name}` : `err:${name}` }] },
            },
          },
        };
      },
    },
  });
  return { host, wsId, deviceId, grant };
}

test('autonomous option validation and marker helpers work cleanly', () => {
  assert.deepEqual(validateOptions({ autonomous: true }), { autonomous: true });
  assert.deepEqual(validateOptions({ autonomous: false }), { autonomous: false });
  assert.throws(() => validateOptions({ autonomous: 'yes' }), /INVALID_FIELDS/);

  const sid = randomUUID();
  const rid = randomUUID();
  const wid = randomUUID();
  assert.doesNotThrow(() => contract.validate('setSessionOptions', { sessionId: sid, autonomous: true }));
  assert.doesNotThrow(() => contract.validate('create', { workspaceId: wid, requestId: rid, title: 'auto', options: { autonomous: true } }));
  assert.throws(() => contract.validate('setSessionOptions', { sessionId: sid, autonomous: 1 }), /INVALID_FIELDS/);
  assert.throws(() => contract.validate('create', { workspaceId: wid, requestId: rid, title: 'auto', options: { autonomous: 'true' } }), /INVALID_FIELDS/);

  assert.equal(hasAutonomousDoneMarker(`全部完成\n${AUTONOMOUS_DONE_MARKER}\n`), true);
  assert.equal(hasAutonomousDoneMarker(`代码里提到了 ${AUTONOMOUS_DONE_MARKER} 但是还没结束`), false);
  assert.equal(stripAutonomousDoneMarker(`阶段全部完成。\n\n${AUTONOMOUS_DONE_MARKER}\n`), '阶段全部完成。');

  const guard = new TurnToolGuard({ maxTotalCalls: 2, maxMutationCalls: 2, warnRemainingTotal: 1, warnRemainingMutations: 1 }, [], { autonomous: true });
  guard.recordWorkspaceDispatched('workspace_read_file');
  const warn = guard.softWarning('workspace_read_file');
  assert.match(warn!, /Autonomous mode is enabled/);
  assert.equal(guard.budgetWarned, true);
  guard.recordWorkspaceDispatched('workspace_read_file');
  const blocked = guard.checkWorkspace('workspace_read_file', 'h1');
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.code, 'tool_limit');
  assert.equal(guard.budgetExhaustedReason, 'tool_limit');
  assert.match(blocked.modelMessage, /Autonomous mode is enabled/);
});

test('autonomous mode auto-continues after hitting tool budget, auto-compacts above threshold, and stops on [AUTONOMOUS_DONE]', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'anywhere-auto-budget-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { host, wsId } = createAutonomousHost(dir);
  t.after(() => host.close());

  const agySock = join(dir, 'agy.sock');
  let promptCount = 0;
  let compactCalls = 0;
  const seenPrompts: any[] = [];
  const seenSystemPrompts: any[] = [];
  const mcpReplies: any[] = [];

  const server = createNetServer(sock => {
    sock.on('error', () => {});
    const rl = createInterface({ input: sock });
    rl.on('error', () => {});
    const send = obj => { if (!sock.destroyed) sock.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\n'); };
    let sid: any = null;
    let mcpSock: any = null;
    let mcpToken: any = null;
    rl.on('line', async line => {
      const m = JSON.parse(line);
      if (m.method === 'initialize') { send({ id: m.id, result: { protocolVersion: 1 } }); return; }
      if (m.method === 'session/new' || m.method === 'session/resume') {
        sid = m.params?.sessionId || 'agy-auto-1';
        const envList = m.params?.mcpServers?.[0]?.env ?? [];
        mcpSock = envList.find(e => e.name === 'ANYWHERE_MCP_SOCKET')?.value ?? null;
        mcpToken = envList.find(e => e.name === 'ANYWHERE_MCP_TOKEN')?.value ?? null;
        if (m.params?._meta?.antigravity?.systemPrompt?.append) {
          seenSystemPrompts.push(m.params._meta.antigravity.systemPrompt.append);
        }
        send({ id: m.id, result: { sessionId: sid, models: { currentModelId: 'gemini-4-neon-high', availableModels: [] } } });
        return;
      }
      if (m.method === 'session/prompt') {
        const promptText = m.params?.prompt?.[0]?.text ?? '';
        if (promptText === '/compact') {
          compactCalls += 1;
          send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'usage_update', used: 180000, size: 1000000 } } });
          send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '已压缩历史上下文。' } } } });
          send({ id: m.id, result: { stopReason: 'end_turn' } });
          return;
        }
        promptCount += 1;
        seenPrompts.push(promptText);
        if (promptCount === 1) {
          // Exceed autonomousToolBudget (maxTotalCalls=2) and report 82% context usage
          for (let i = 0; i < 3; i++) {
            const r = await callMcp(mcpSock, mcpToken, {
              method: 'tools/call',
              params: { name: 'workspace_write_file', arguments: { path: `f${i}.txt`, content: 'hi', mode: 'rewrite', expectedRevision: null } },
            });
            mcpReplies.push(r.result);
          }
          send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'usage_update', used: 820000, size: 1000000 } } });
          send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Phase 1 已落盘，准备进入下一轮。' } } } });
          send({ id: m.id, result: { stopReason: 'end_turn' } });
        } else {
          const r = await callMcp(mcpSock, mcpToken, {
            method: 'tools/call',
            params: { name: 'workspace_write_file', arguments: { path: 'final.txt', content: 'done', mode: 'rewrite', expectedRevision: null } },
          });
          mcpReplies.push(r.result);
          send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `全部阶段已完成并验证。\n${AUTONOMOUS_DONE_MARKER}` } } } });
          send({ id: m.id, result: { stopReason: 'end_turn' } });
        }
      }
    });
  });
  await new Promise<void>(r => server.listen(agySock, () => r()));
  t.after(() => server.close());

  host.antigravity = new AntigravityTurns(host, agySock, dir, {
    mcpDir: dir,
    autonomousToolBudget: { maxTotalCalls: 2, maxMutationCalls: 2, warnRemainingTotal: 1, warnRemainingMutations: 1 },
    idleTimeoutMs: 5000,
    maxTurnTimeoutMs: 10000,
  });

  const session = host.create({
    requestId: randomUUID(),
    workspaceId: wsId,
    title: 'auto-refactor',
    options: { agent: 'antigravity', autonomous: true },
  });
  await host.send(session.id, { requestId: randomUUID(), text: '请执行完整重构计划' });

  await waitFor(() => host.store.page(session.id, 0).events.filter(r => r.event.type === 'turn_end').length === 2);
  await delay(120);

  const events = host.store.page(session.id, 0).events.map(r => r.event);
  assert.equal(promptCount, 2, 'should run 1 initial turn + 1 continuation turn and then stop');
  assert.equal(compactCalls, 1, 'should auto-compact once before continuation when context >= 75%');
  assert.ok(seenSystemPrompts[0].includes('Autonomous mode is ENABLED'));
  assert.equal(mcpReplies[2].isError, true, '3rd call in turn 1 should hit budget limit');
  assert.equal(Boolean(mcpReplies[3].isError), false, '1st call in turn 2 should succeed with fresh budget');
  assert.ok(events.some(e => e.type === 'context_compacted'), 'context_compacted event emitted');
  const continueNotice = events.find(e => e.type === 'turn_notice' && e.code === 'auto_continue');
  assert.ok(continueNotice, 'auto_continue notice emitted');
  assert.match(continueNotice.detail, /已自动压缩上下文/);
  assert.match(seenPrompts[1], /无人值守自动续跑/);
  assert.match(seenPrompts[1], /已自动压缩上下文/);
  const finalAssistant = events.filter(e => e.type === 'assistant_text').at(-1);
  assert.equal(finalAssistant.text, '全部阶段已完成并验证。', 'marker stripped from persisted assistant text');
});

test('autonomous mode stops safely on circuit breaker, pending question, zero-tool reply, and read-only idle loop', async t => {
  // 1) Circuit breaker stops auto-continue
  {
    const dir = mkdtempSync(join(tmpdir(), 'anywhere-auto-cb-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const { host, wsId } = createAutonomousHost(dir, { failWorkspaceCalls: true });
    t.after(() => host.close());

    const agySock = join(dir, 'agy.sock');
    let prompts = 0;
    const server = createNetServer(sock => {
      sock.on('error', () => {});
      const rl = createInterface({ input: sock });
      rl.on('error', () => {});
      const send = obj => { if (!sock.destroyed) sock.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\n'); };
      let sid: any = null, mcpSock: any = null, mcpToken: any = null;
      rl.on('line', async line => {
        const m = JSON.parse(line);
        if (m.method === 'initialize') return send({ id: m.id, result: { protocolVersion: 1 } });
        if (m.method === 'session/new' || m.method === 'session/resume') {
          sid = 'agy-cb-1';
          const envList = m.params?.mcpServers?.[0]?.env ?? [];
          mcpSock = envList.find(e => e.name === 'ANYWHERE_MCP_SOCKET')?.value ?? null;
          mcpToken = envList.find(e => e.name === 'ANYWHERE_MCP_TOKEN')?.value ?? null;
          return send({ id: m.id, result: { sessionId: sid } });
        }
        if (m.method === 'session/prompt') {
          prompts += 1;
          for (let i = 0; i < 3; i++) {
            await callMcp(mcpSock, mcpToken, {
              method: 'tools/call',
              params: { name: 'workspace_read_file', arguments: { path: `bad-${i}.txt` } },
            });
          }
          send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '连续失败已暂停。' } } } });
          send({ id: m.id, result: { stopReason: 'end_turn' } });
        }
      });
    });
    await new Promise<void>(r => server.listen(agySock, () => r()));
    t.after(() => server.close());

    host.antigravity = new AntigravityTurns(host, agySock, dir, {
      mcpDir: dir,
      autonomousToolBudget: { maxTotalCalls: 20, maxMutationCalls: 10, maxConsecutiveFailures: 2 },
    });
    const session = host.create({ requestId: randomUUID(), workspaceId: wsId, title: 'cb-test', options: { agent: 'antigravity', autonomous: true } });
    await host.send(session.id, { requestId: randomUUID(), text: '跑任务' });
    await waitFor(() => host.store.page(session.id, 0).events.some(r => r.event.type === 'turn_end'));
    await delay(120);
    assert.equal(prompts, 1, 'circuitBroken turn must NOT auto-continue');
  }

  // 2) Pending question stops auto-continue
  {
    const dir = mkdtempSync(join(tmpdir(), 'anywhere-auto-q-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const { host, wsId } = createAutonomousHost(dir);
    t.after(() => host.close());

    const agySock = join(dir, 'agy.sock');
    let prompts = 0;
    const server = createNetServer(sock => {
      sock.on('error', () => {});
      const rl = createInterface({ input: sock });
      rl.on('error', () => {});
      const send = obj => { if (!sock.destroyed) sock.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\n'); };
      let sid: any = null, mcpSock: any = null, mcpToken: any = null;
      rl.on('line', async line => {
        const m = JSON.parse(line);
        if (m.method === 'initialize') return send({ id: m.id, result: { protocolVersion: 1 } });
        if (m.method === 'session/new' || m.method === 'session/resume') {
          sid = 'agy-q-1';
          const envList = m.params?.mcpServers?.[0]?.env ?? [];
          mcpSock = envList.find(e => e.name === 'ANYWHERE_MCP_SOCKET')?.value ?? null;
          mcpToken = envList.find(e => e.name === 'ANYWHERE_MCP_TOKEN')?.value ?? null;
          return send({ id: m.id, result: { sessionId: sid } });
        }
        if (m.method === 'session/prompt') {
          prompts += 1;
          await callMcp(mcpSock, mcpToken, {
            method: 'tools/call',
            params: { name: 'workspace_read_file', arguments: { path: 'a.txt' } },
          });
          send({
            method: 'session/update',
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: 'q-1',
                name: 'ask_question',
                args: { questions: [{ question: '需要确认方案？', options: ['方案 A', '方案 B'] }] },
              },
            },
          });
          send({ id: m.id, result: { stopReason: 'end_turn' } });
        }
      });
    });
    await new Promise<void>(r => server.listen(agySock, () => r()));
    t.after(() => server.close());

    host.antigravity = new AntigravityTurns(host, agySock, dir, { mcpDir: dir });
    const session = host.create({ requestId: randomUUID(), workspaceId: wsId, title: 'q-test', options: { agent: 'antigravity', autonomous: true } });
    await host.send(session.id, { requestId: randomUUID(), text: '需要决策' });
    await waitFor(() => host.store.page(session.id, 0).events.some(r => r.event.type === 'turn_end'));
    await delay(120);
    assert.equal(prompts, 1, 'turn awaiting user question must NOT auto-continue');
  }

  // 3) Read-only idle loop stops after autonomousMaxIdleContinues (2)
  {
    const dir = mkdtempSync(join(tmpdir(), 'anywhere-auto-idle-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const { host, wsId } = createAutonomousHost(dir);
    t.after(() => host.close());

    const agySock = join(dir, 'agy.sock');
    let prompts = 0;
    const server = createNetServer(sock => {
      sock.on('error', () => {});
      const rl = createInterface({ input: sock });
      rl.on('error', () => {});
      const send = obj => { if (!sock.destroyed) sock.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\n'); };
      let sid: any = null, mcpSock: any = null, mcpToken: any = null;
      rl.on('line', async line => {
        const m = JSON.parse(line);
        if (m.method === 'initialize') return send({ id: m.id, result: { protocolVersion: 1 } });
        if (m.method === 'session/new' || m.method === 'session/resume') {
          sid = 'agy-idle-1';
          const envList = m.params?.mcpServers?.[0]?.env ?? [];
          mcpSock = envList.find(e => e.name === 'ANYWHERE_MCP_SOCKET')?.value ?? null;
          mcpToken = envList.find(e => e.name === 'ANYWHERE_MCP_TOKEN')?.value ?? null;
          return send({ id: m.id, result: { sessionId: sid } });
        }
        if (m.method === 'session/prompt') {
          prompts += 1;
          // Only read-only tool call, no mutations, no [AUTONOMOUS_DONE]
          await callMcp(mcpSock, mcpToken, {
            method: 'tools/call',
            params: { name: 'workspace_read_file', arguments: { path: `r-${prompts}.txt` } },
          });
          send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `只读检查第 ${prompts} 轮。` } } } });
          send({ id: m.id, result: { stopReason: 'end_turn' } });
        }
      });
    });
    await new Promise<void>(r => server.listen(agySock, () => r()));
    t.after(() => server.close());

    host.antigravity = new AntigravityTurns(host, agySock, dir, { mcpDir: dir });
    const session = host.create({ requestId: randomUUID(), workspaceId: wsId, title: 'idle-test', options: { agent: 'antigravity', autonomous: true } });
    await host.send(session.id, { requestId: randomUUID(), text: '只读检查' });

    await waitFor(() => host.store.page(session.id, 0).events.some(r => r.event.type === 'turn_notice' && r.event.code === 'autonomous_idle_stop'));
    await delay(120);
    assert.equal(prompts, 2, 'should pause with autonomous_idle_stop after 2 consecutive read-only turns');
  }
});

test('toggling autonomous off mid-turn prevents continuation cleanly', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'anywhere-auto-toggle-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { host, wsId } = createAutonomousHost(dir);
  t.after(() => host.close());

  const agySock = join(dir, 'agy.sock');
  let prompts = 0;
  let sessionId: any = null;
  const server = createNetServer(sock => {
    sock.on('error', () => {});
    const rl = createInterface({ input: sock });
    rl.on('error', () => {});
    const send = obj => { if (!sock.destroyed) sock.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\n'); };
    let sid: any = null, mcpSock: any = null, mcpToken: any = null;
    rl.on('line', async line => {
      const m = JSON.parse(line);
      if (m.method === 'initialize') return send({ id: m.id, result: { protocolVersion: 1 } });
      if (m.method === 'session/new' || m.method === 'session/resume') {
        sid = 'agy-toggle-1';
        const envList = m.params?.mcpServers?.[0]?.env ?? [];
        mcpSock = envList.find(e => e.name === 'ANYWHERE_MCP_SOCKET')?.value ?? null;
        mcpToken = envList.find(e => e.name === 'ANYWHERE_MCP_TOKEN')?.value ?? null;
        return send({ id: m.id, result: { sessionId: sid } });
      }
      if (m.method === 'session/prompt') {
        prompts += 1;
        await callMcp(mcpSock, mcpToken, {
          method: 'tools/call',
          params: { name: 'workspace_write_file', arguments: { path: 'x.txt', content: '1', mode: 'rewrite', expectedRevision: null } },
        });
        // User turns autonomous OFF while turn is still running
        host.updateSessionOptions(sessionId, { autonomous: false });
        send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '本轮写完。' } } } });
        send({ id: m.id, result: { stopReason: 'end_turn' } });
      }
    });
  });
  await new Promise<void>(r => server.listen(agySock, () => r()));
  t.after(() => server.close());

  host.antigravity = new AntigravityTurns(host, agySock, dir, { mcpDir: dir });
  const session = host.create({ requestId: randomUUID(), workspaceId: wsId, title: 'toggle-test', options: { agent: 'antigravity', autonomous: true } });
  sessionId = session.id;
  await host.send(session.id, { requestId: randomUUID(), text: '写文件' });

  await waitFor(() => host.store.page(session.id, 0).events.some(r => r.event.type === 'turn_end'));
  await delay(120);
  assert.equal(prompts, 1, 'disabling autonomous mid-turn should stop automatic continuation');
});

test('autonomous mode does not continue zero-tool replies and prioritizes user queued messages', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'anywhere-auto-zero-queue-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { host, wsId } = createAutonomousHost(dir);
  t.after(() => host.close());

  const agySock = join(dir, 'agy.sock');
  const seenPrompts: any[] = [];
  let sessionId: any = null;
  const server = createNetServer(sock => {
    sock.on('error', () => {});
    const rl = createInterface({ input: sock });
    rl.on('error', () => {});
    const send = obj => { if (!sock.destroyed) sock.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\n'); };
    let sid: any = null, mcpSock: any = null, mcpToken: any = null;
    rl.on('line', async line => {
      const m = JSON.parse(line);
      if (m.method === 'initialize') return send({ id: m.id, result: { protocolVersion: 1 } });
      if (m.method === 'session/new' || m.method === 'session/resume') {
        sid = m.params?.sessionId || 'agy-zq-1';
        const envList = m.params?.mcpServers?.[0]?.env ?? [];
        mcpSock = envList.find(e => e.name === 'ANYWHERE_MCP_SOCKET')?.value ?? null;
        mcpToken = envList.find(e => e.name === 'ANYWHERE_MCP_TOKEN')?.value ?? null;
        return send({ id: m.id, result: { sessionId: sid } });
      }
      if (m.method === 'session/prompt') {
        const text = m.params?.prompt?.[0]?.text ?? '';
        seenPrompts.push(text);
        if (seenPrompts.length === 1) {
          // Zero-tool reply in autonomous mode should NOT auto-continue
          send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '好的，收到。' } } } });
          send({ id: m.id, result: { stopReason: 'end_turn' } });
        } else if (seenPrompts.length === 2) {
          // Do a write call, then queue a user follow-up before finishing
          await callMcp(mcpSock, mcpToken, {
            method: 'tools/call',
            params: { name: 'workspace_write_file', arguments: { path: 'q.txt', content: '1', mode: 'rewrite', expectedRevision: null } },
          });
          await host.send(sessionId, { requestId: randomUUID(), text: '用户插队的新指令', mode: 'queue' });
          send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '先写完了 q.txt。' } } } });
          send({ id: m.id, result: { stopReason: 'end_turn' } });
        } else {
          send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `已按新指令完成。\n${AUTONOMOUS_DONE_MARKER}` } } } });
          send({ id: m.id, result: { stopReason: 'end_turn' } });
        }
      }
    });
  });
  await new Promise<void>(r => server.listen(agySock, () => r()));
  t.after(() => server.close());

  host.antigravity = new AntigravityTurns(host, agySock, dir, { mcpDir: dir });
  const session = host.create({ requestId: randomUUID(), workspaceId: wsId, title: 'zq-test', options: { agent: 'antigravity', autonomous: true } });
  sessionId = session.id;

  // Case 1: zero-tool reply does not trigger auto-continue
  await host.send(session.id, { requestId: randomUUID(), text: '你好' });
  await waitFor(() => host.store.page(session.id, 0).events.filter(r => r.event.type === 'turn_end').length === 1);
  await delay(100);
  assert.equal(seenPrompts.length, 1, 'zero-tool reply must not auto-continue');

  // Case 2: queued user message takes precedence over auto-continue
  await host.send(session.id, { requestId: randomUUID(), text: '开始改文件' });
  await waitFor(() => host.store.page(session.id, 0).events.filter(r => r.event.type === 'turn_end').length === 3);
  await delay(100);
  assert.equal(seenPrompts.length, 3);
  assert.match(seenPrompts[2], /用户插队的新指令/);
  const notices = host.store.page(session.id, 0).events.map(r => r.event).filter(e => e.type === 'turn_notice' && e.code === 'auto_continue');
  assert.equal(notices.length, 0, 'user queued message should run instead of auto_continue');
});

test('autonomous mode auto-recovers from backend disconnects and enforces consecutive disconnect limit', async t => {
  // 1) Transient disconnect mid-turn auto-resumes and finishes cleanly
  {
    const dir = mkdtempSync(join(tmpdir(), 'anywhere-auto-disc-ok-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const { host, wsId } = createAutonomousHost(dir, {
      autoResume: {
        enabled: true,
        maxAttempts: 2,
        autonomousMaxAttempts: 6,
        autonomousMaxIdleContinues: 2,
        autonomousMaxDisconnectRetries: 2,
        autoCompactThreshold: 0.75,
        delayMs: 20,
        disconnectWaitWorkspaceMs: 200,
      },
    });
    t.after(() => host.close());

    const agySock = join(dir, 'agy.sock');
    const seenPrompts: string[] = [];
    const server = createNetServer(sock => {
      sock.on('error', () => {});
      const rl = createInterface({ input: sock });
      rl.on('error', () => {});
      const send = (obj: any) => { if (!sock.destroyed) sock.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\n'); };
      let sid: string | null = null;
      rl.on('line', async line => {
        const m = JSON.parse(line);
        if (m.method === 'initialize') return send({ id: m.id, result: { protocolVersion: 1 } });
        if (m.method === 'session/new' || m.method === 'session/resume') {
          sid = m.params?.sessionId || 'agy-disc-1';
          return send({ id: m.id, result: { sessionId: sid } });
        }
        if (m.method === 'session/prompt') {
          seenPrompts.push(m.params?.prompt?.[0]?.text ?? '');
          if (seenPrompts.length === 1) {
            send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '正在执行 Phase 1...' } } } });
            sock.destroy();
            return;
          }
          send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `断连恢复后已完成全部任务。\n${AUTONOMOUS_DONE_MARKER}` } } } });
          send({ id: m.id, result: { stopReason: 'end_turn' } });
        }
      });
    });
    await new Promise<void>(r => server.listen(agySock, () => r()));
    t.after(() => server.close());

    host.antigravity = new AntigravityTurns(host, agySock, dir, { mcpDir: dir });
    const session = host.create({ requestId: randomUUID(), workspaceId: wsId, title: 'disc-ok', options: { agent: 'antigravity', autonomous: true } });
    await host.send(session.id, { requestId: randomUUID(), text: '执行长重构' });

    await waitFor(() => host.store.page(session.id, 0).events.filter((r: any) => r.event.type === 'turn_end').length === 2);
    await delay(100);
    assert.equal(seenPrompts.length, 2, 'autonomous mode should recover once after ANTIGRAVITY_DISCONNECTED');
    assert.match(seenPrompts[1], /无人值守断连恢复/);
    const events = host.store.page(session.id, 0).events.map((r: any) => r.event);
    assert.ok(events.some((e: any) => e.type === 'turn_notice' && e.code === 'auto_resume' && e.reason === 'ANTIGRAVITY_DISCONNECTED'));
    const ends = events.filter((e: any) => e.type === 'turn_end');
    assert.equal(ends[0].ok, false);
    assert.equal(ends[1].ok, true);
  }

  // 2) Repeated disconnects stop safely after autonomousMaxDisconnectRetries
  {
    const dir = mkdtempSync(join(tmpdir(), 'anywhere-auto-disc-cap-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const { host, wsId } = createAutonomousHost(dir, {
      autoResume: {
        enabled: true,
        maxAttempts: 2,
        autonomousMaxAttempts: 10,
        autonomousMaxIdleContinues: 2,
        autonomousMaxDisconnectRetries: 2,
        autoCompactThreshold: 0.75,
        delayMs: 20,
        disconnectWaitWorkspaceMs: 100,
      },
    });
    t.after(() => host.close());

    const agySock = join(dir, 'agy.sock');
    let attempts = 0;
    const server = createNetServer(sock => {
      sock.on('error', () => {});
      const rl = createInterface({ input: sock });
      rl.on('error', () => {});
      const send = (obj: any) => { if (!sock.destroyed) sock.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\n'); };
      rl.on('line', line => {
        const m = JSON.parse(line);
        if (m.method === 'initialize') return send({ id: m.id, result: { protocolVersion: 1 } });
        if (m.method === 'session/new' || m.method === 'session/resume') return send({ id: m.id, result: { sessionId: 'agy-disc-cap' } });
        if (m.method === 'session/prompt') {
          attempts += 1;
          sock.destroy();
        }
      });
    });
    await new Promise<void>(r => server.listen(agySock, () => r()));
    t.after(() => server.close());

    host.antigravity = new AntigravityTurns(host, agySock, dir, { mcpDir: dir });
    const session = host.create({ requestId: randomUUID(), workspaceId: wsId, title: 'disc-cap', options: { agent: 'antigravity', autonomous: true } });
    await host.send(session.id, { requestId: randomUUID(), text: '持续断连测试' });

    await waitFor(() => host.store.page(session.id, 0).events.some((r: any) => r.event.type === 'turn_notice' && r.event.code === 'autonomous_disconnect_stop'));
    await delay(100);
    assert.equal(attempts, 3, 'initial turn + 2 disconnect retries should trigger autonomous_disconnect_stop');
  }
});

test('autonomous mode resumes deferred turn after host shutdown and restart', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'anywhere-auto-restart-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const wsId = randomUUID();
  const deviceId = randomUUID();
  const autoResumeCfg = {
    enabled: true,
    maxAttempts: 2,
    autonomousMaxAttempts: 6,
    autonomousMaxIdleContinues: 2,
    autonomousMaxDisconnectRetries: 3,
    autoCompactThreshold: 0.75,
    delayMs: 20,
    disconnectWaitWorkspaceMs: 300,
  };

  const agySock = join(dir, 'agy.sock');
  let promptStarted!: () => void;
  const firstPromptSeen = new Promise<void>(r => { promptStarted = r; });
  let prompts = 0;
  const server = createNetServer(sock => {
    sock.on('error', () => {});
    const rl = createInterface({ input: sock });
    rl.on('error', () => {});
    const send = (obj: any) => { if (!sock.destroyed) sock.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\n'); };
    let sid: string | null = null;
    rl.on('line', line => {
      const m = JSON.parse(line);
      if (m.method === 'initialize') return send({ id: m.id, result: { protocolVersion: 1 } });
      if (m.method === 'session/new' || m.method === 'session/resume') {
        sid = m.params?.sessionId || 'agy-restart-1';
        return send({ id: m.id, result: { sessionId: sid } });
      }
      if (m.method === 'session/prompt') {
        prompts += 1;
        if (prompts === 1) {
          promptStarted();
          return;
        }
        send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `重启后自动恢复完成。\n${AUTONOMOUS_DONE_MARKER}` } } } });
        send({ id: m.id, result: { stopReason: 'end_turn' } });
      }
    });
  });
  await new Promise<void>(r => server.listen(agySock, () => r()));
  t.after(() => server.close());

  const { host: host1 } = createAutonomousHost(dir, { autoResume: autoResumeCfg, wsId, deviceId });
  host1.antigravity = new AntigravityTurns(host1, agySock, dir, { mcpDir: dir });
  const session = host1.create({ requestId: randomUUID(), workspaceId: wsId, title: 'restart-test', options: { agent: 'antigravity', autonomous: true } });
  await host1.send(session.id, { requestId: randomUUID(), text: '跨重启任务' });
  await firstPromptSeen;

  await host1.close();

  const { host: host2 } = createAutonomousHost(dir, { autoResume: autoResumeCfg, wsId, deviceId });
  t.after(() => host2.close());
  host2.antigravity = new AntigravityTurns(host2, agySock, dir, { mcpDir: dir });
  host2.start();

  await waitFor(() => host2.store.page(session.id, 0).events.filter((r: any) => r.event.type === 'turn_end').length === 2, 5000);
  assert.equal(prompts, 2, 'restarted host should pick up deferred autonomous turn and finish it');
  const ends = host2.store.page(session.id, 0).events.map((r: any) => r.event).filter((e: any) => e.type === 'turn_end');
  assert.equal(ends[0].ok, false);
  assert.equal(ends[1].ok, true);
});

