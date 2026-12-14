import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { grantFor } from '../../execution/grants.ts';
import { SessionHost } from '../../session-host/runtime.ts';
import { CodexTurns } from '../../session-host/codex-turns.ts';
import { renderThread } from '../ui/thread.ts';

const require = createRequire(import.meta.url);
const contract = require('../contract.cjs');

function startJsonRpcUnixServer(sockPath, onMessage) {
  return new Promise<any>((resolve, reject) => {
    const server = net.createServer(socket => {
      let buf = '';
      const send = obj => {
        if (!socket.destroyed) socket.write(JSON.stringify(obj) + '\n');
      };
      socket.on('data', chunk => {
        buf += chunk.toString('utf8');
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          let msg;
          try { msg = JSON.parse(line); } catch { continue; }
          onMessage(msg, send, socket);
        }
      });
    });
    server.once('error', reject);
    server.listen(sockPath, () => resolve(server));
  });
}

function makeFakeHost(dir, wsId) {
  const grant = grantFor({ accountId: 'acc-1', deviceId: 'dev-1', workspaceId: wsId }, 'execute', 1);
  const host = new SessionHost({
    stateDir: dir,
    deviceId: 'dev-1',
    accountId: 'acc-1',
    requireDeviceBinding: true,
    workspaces: [{ id: wsId, label: 'Demo', grant, brokerDir: dir }],
    launchLimiterOptions: { minDelayMs: 0, maxDelayMs: 0 },
    autoResume: false,
  });
  host.broker = async (_w, method) => {
    if (method === 'workspace') {
      return {
        phase: 'ready',
        confirmed: true,
        grant,
        blockers: [],
        activeOperations: [],
        unknownOperations: [],
        sandbox: { supportedTools: ['workspace_read_file', 'workspace_read_files', 'workspace_write_file'] },
      };
    }
    return { ok: true };
  };
  return host;
}

function makeControllableAntigravityHost(dir) {
  const workspaceId = randomUUID();
  const grant = grantFor({ accountId: 'acc-1', deviceId: 'dev-1', workspaceId }, 'execute', 1);
  const host = new SessionHost({
    stateDir: dir,
    deviceId: 'dev-1',
    accountId: 'acc-1',
    requireDeviceBinding: true,
    workspaces: [{ id: workspaceId, label: 'Demo', grant, brokerDir: dir }],
    launchLimiterOptions: { minDelayMs: 0, maxDelayMs: 0 },
    autoResume: false,
  });
  host.broker = async (_w, method) => {
    if (method === 'workspace') {
      return {
        phase: 'ready',
        confirmed: true,
        grant,
        blockers: [],
        activeOperations: [],
        unknownOperations: [],
        sandbox: { supportedTools: ['workspace_read_file', 'workspace_read_files'] },
      };
    }
    return { ok: true };
  };

  const activeRunners = new Map();
  const startedPrompts: any[] = [];
  const interruptedIds: any[] = [];
  host.antigravity = {
    active: new Set(),
    async run(turn) {
      host.antigravity.active.add(turn.id);
      startedPrompts.push({ turnId: turn.id, text: turn.text });
      host.store.put('turns', turn.id, { ...(host.store.get('turns', turn.id) as any), state: 'running' });
      host.emit('state');
      return new Promise<void>(resolve => {
        const finish = (outcome = 'succeeded') => {
          if (!activeRunners.has(turn.id)) return;
          activeRunners.delete(turn.id);
          host.antigravity.active.delete(turn.id);
          let finishedTurn: any = null;
          host.store.tx(() => {
            const latest = host.store.get('turns', turn.id);
            const state = latest.cancelRequested ? 'cancelled' : outcome;
            const steeredCancel = state === 'cancelled' && latest.cancelReason === 'steer';
            if (state === 'succeeded') {
              host.store.append(turn.sessionId, { type: 'assistant_text', id: randomUUID(), text: `已完成：${turn.text}`, engine: 'antigravity' });
            } else {
              host.store.append(turn.sessionId, { type: 'assistant_text', id: randomUUID(), text: `前半段：${turn.text}`, engine: 'antigravity' });
            }
            const endRow = host.store.append(turn.sessionId, {
              type: 'turn_end',
              turnId: turn.id,
              ok: state === 'succeeded',
              engine: 'antigravity',
              ...(steeredCancel ? { steered: true } : {}),
              ...(state === 'succeeded' ? {} : { error: steeredCancel ? '已转向处理新指令。' : '已停止生成。' }),
            });
            finishedTurn = { ...latest, state, done: true, consumed: true, endedSeq: endRow.seq };
            host.store.put('turns', turn.id, finishedTurn);
            const s = host.session(turn.sessionId);
            if (s.activeTurnId === turn.id) host.store.put('sessions', s.id, { ...s, activeTurnId: null });
          });
          host.emit('events', turn.sessionId);
          host.emit('state');
          host.drainPendingMessages(turn.sessionId, finishedTurn);
          resolve();
        };
        activeRunners.set(turn.id, { finish });
      });
    },
    async interrupt(turnId) {
      interruptedIds.push(turnId);
      setTimeout(() => {
        const ctrl = activeRunners.get(turnId);
        if (ctrl) ctrl.finish('cancelled');
      }, 15);
    },
    async reconcile() {},
    async close() {},
  };
  return { host, workspaceId, activeRunners, startedPrompts, interruptedIds };
}

class MiniNode {
    [key: string]: any;
  constructor(tag) {
    this.localName = String(tag).toLowerCase();
    this.tagName = this.localName.toUpperCase();
    this.className = '';
    this.attrs = {};
    this.dataset = {};
    this.children = [];
    this.title = '';
    this.type = '';
    this.disabled = false;
    this._text = '';
  }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  append(...nodes) {
    for (const n of nodes) {
      if (n == null) continue;
      if (typeof n === 'string') this.children.push({ text: n });
      else if (n.isFragment) this.children.push(...n.children);
      else this.children.push(n);
    }
  }
  replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
  set textContent(v) { this._text = String(v ?? ''); this.children = []; }
  get textContent() {
    if (this.children.length) return this.children.map(c => (c && typeof c === 'object' && 'text' in c ? c.text : c.textContent ?? '')).join('');
    return this._text;
  }
  querySelectorAll(pred) {
    const out: any[] = [];
    const fn = typeof pred === 'function' ? pred : () => false;
    const walk = node => {
      if (!node || typeof node !== 'object' || 'text' in node) return;
      if (fn(node)) out.push(node);
      for (const c of node.children ?? []) walk(c);
    };
    walk(this);
    return out;
  }
}

function withMiniDom(fn) {
  const prevDoc = globalThis.document;
  globalThis.document = {
    createElement: tag => new MiniNode(tag),
    createElementNS: (_ns, tag) => new MiniNode(tag),
    createTextNode: text => ({ text: String(text) }),
    createDocumentFragment: () => ({
      isFragment: true,
      children: [] as any[],
      append(...nodes) {
        for (const n of nodes) {
          if (n == null) continue;
          if (typeof n === 'string') this.children.push({ text: n });
          else if (n.isFragment) this.children.push(...n.children);
          else this.children.push(n);
        }
      },
    }),
  };
  try { return fn(); } finally { globalThis.document = prevDoc; }
}

async function waitFor(pred, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = pred();
    if (v) return v;
    await delay(10);
  }
  throw new Error('WAIT_FOR_TIMEOUT');
}

test('contract validates send mode and steerQueuedMessage without breaking permission mode validation', () => {
  const sessionId = randomUUID();
  const requestId = randomUUID();
  const queueId = randomUUID();
  const workspaceId = randomUUID();

  assert.doesNotThrow(() => contract.validate('send', { sessionId, requestId, text: '引导一下', mode: 'steer' }));
  assert.doesNotThrow(() => contract.validate('send', { sessionId, requestId, text: '排队一下', mode: 'queue' }));
  assert.throws(() => contract.validate('send', { sessionId, requestId, text: '非法', mode: 'read' }), /INVALID_FIELDS/);
  assert.throws(() => contract.validate('send', { sessionId, requestId, text: '非法', mode: 'force' }), /INVALID_FIELDS/);

  assert.doesNotThrow(() => contract.validate('permission', { workspaceId, mode: 'execute' }));
  assert.throws(() => contract.validate('permission', { workspaceId, mode: 'steer' }), /INVALID_PERMISSION/);

  assert.doesNotThrow(() => contract.validate('steerQueuedMessage', { sessionId, queueId }));
  assert.throws(() => contract.validate('steerQueuedMessage', { sessionId, queueId: 'bad' }), /INVALID_ID/);
});

test('Codex native turn/steer preserves strict timeline ordering, flushes partial delta without duplication, emits live_reset, and supports idempotency & queue-item steering', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'aw-codex-steer-'));
  const sockPath = join(dir, 'codex.sock');
  const wsId = randomUUID();
  const steerCalls: any[] = [];
  let activeSend: any = null;

  const server = await startJsonRpcUnixServer(sockPath, (msg, send) => {
    activeSend = send;
    if (msg.method === 'initialize') {
      send({ id: msg.id, result: { userAgent: 'mock-codex' } });
    } else if (msg.method === 'thread/start') {
      send({ id: msg.id, result: { thread: { id: 'th-steer-1' }, model: 'gpt-5.4' } });
    } else if (msg.method === 'turn/start') {
      send({ id: msg.id, result: { turn: { id: 'turn-steer-1' } } });
      setTimeout(() => {
        send({
          method: 'item/completed',
          params: {
            threadId: 'th-steer-1',
            turnId: 'turn-steer-1',
            item: { type: 'reasoning', id: 'rs-1', summary: ['先读取配置'] },
          },
        });
        send({
          method: 'item/completed',
          params: {
            threadId: 'th-steer-1',
            turnId: 'turn-steer-1',
            item: { type: 'agentMessage', id: 'msg-1', phase: 'final_answer', text: '第一段分析已完成。' },
          },
        });
        send({
          method: 'item/agentMessage/delta',
          params: { threadId: 'th-steer-1', turnId: 'turn-steer-1', itemId: 'msg-2', delta: '准备修改样式文件…' },
        });
      }, 15);
    } else if (msg.method === 'turn/steer') {
      steerCalls.push(msg.params);
      send({ id: msg.id, result: { turnId: msg.params.expectedTurnId } });
      if (steerCalls.length === 2) {
        setTimeout(() => {
          send({
            method: 'item/agentMessage/delta',
            params: { threadId: 'th-steer-1', turnId: 'turn-steer-1', itemId: 'msg-2', delta: '收到引导，改为仅修改逻辑。' },
          });
          send({
            method: 'item/completed',
            params: {
              threadId: 'th-steer-1',
              turnId: 'turn-steer-1',
              item: {
                type: 'agentMessage',
                id: 'msg-2',
                phase: 'final_answer',
                text: '准备修改样式文件…收到引导，改为仅修改逻辑。',
              },
            },
          });
          send({
            method: 'item/completed',
            params: {
              threadId: 'th-steer-1',
              turnId: 'turn-steer-1',
              item: { type: 'agentMessage', id: 'msg-3', phase: 'final_answer', text: '同时已按第二条引导补齐测试。' },
            },
          });
          send({
            method: 'turn/completed',
            params: { threadId: 'th-steer-1', turn: { id: 'turn-steer-1', status: 'completed', durationMs: 260 } },
          });
        }, 20);
      }
    }
  });

  const host = makeFakeHost(dir, wsId);
  host.codex = new CodexTurns(host, sockPath, dir);
  const deltas: any[] = [];
  host.on('delta', (_sid, d) => deltas.push(d));

  t.after(async () => {
    await host.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });

  const session = host.create({ workspaceId: wsId, title: 'Codex Steer', requestId: randomUUID(), options: { agent: 'codex' } });
  const r1 = await host.send(session.id, { requestId: randomUUID(), text: '重构一下输入框' });
  assert.ok(r1.turnId);

  // Wait until Codex turn is running and has emitted partial delta
  await waitFor(() => deltas.some(d => d.kind === 'text' && d.text.includes('准备修改样式文件')));
  const liveSession = host.sessions().find(s => s.id === session.id);
  assert.equal(liveSession.activeTurn?.steerMode, 'native');

  // 1. Direct native steer while turn is running
  const steerReq1 = randomUUID();
  const steerBody = {
    requestId: steerReq1,
    text: '别动 CSS，只改逻辑',
    mode: 'steer',
    localFiles: [{ name: 'notes.md', path: '/tmp/notes.md' }],
  };
  const [s1, duplicate] = await Promise.all([
    host.send(session.id, steerBody),
    host.send(session.id, { ...steerBody }),
    assert.rejects(host.send(session.id, { ...steerBody, text: 'different' }), /REQUEST_CONFLICT/),
  ]);
  assert.equal(s1.acceptedSeq, duplicate.acceptedSeq);
  assert.equal(host.store.page(session.id).events.filter(r => r.event.requestId === steerReq1).length, 1);
  assert.equal(s1.steered, true);
  assert.equal(s1.steerMode, 'native');
  assert.equal(Boolean(s1.queued), false);
  assert.equal(s1.turnId, r1.turnId);
  assert.equal(s1.userEvent?.event?.steered, true);
  assert.equal(s1.userEvent?.event?.steerMode, 'native');
  assert.equal(steerCalls.length, 1);
  assert.equal(steerCalls[0].threadId, 'th-steer-1');
  assert.equal(steerCalls[0].expectedTurnId, 'turn-steer-1');
  assert.match(steerCalls[0].input[0].text, /别动 CSS，只改逻辑/);
  assert.match(steerCalls[0].input[0].text, /\/tmp\/notes\.md/);
  assert.ok(deltas.some(d => d.kind === 'live_reset'));

  // Idempotent retry must NOT call turn/steer a second time
  const s1Dup = await host.send(session.id, {
    requestId: steerReq1,
    text: '别动 CSS，只改逻辑',
    mode: 'steer',
    localFiles: [{ name: 'notes.md', path: '/tmp/notes.md' }],
  });
  assert.equal(s1Dup.steered, true);
  assert.equal(steerCalls.length, 1);

  // 2. Queue a message, then promote it via steerPendingMessage (native steer)
  const qRes = await host.send(session.id, { requestId: randomUUID(), text: '顺便补齐测试', mode: 'queue' });
  assert.equal(qRes.queued, true);
  assert.equal(qRes.pendingMessages.length, 1);

  const promoted = await host.steerPendingMessage(session.id, qRes.queuedMessage.id);
  assert.equal(promoted.ok, true);
  assert.equal(promoted.steered, true);
  assert.equal(promoted.steerMode, 'native');
  assert.equal(promoted.pendingMessages.length, 0);
  assert.equal(steerCalls.length, 2);

  // Wait for turn completion
  await waitFor(() => host.sessions().find(s => s.id === session.id)?.activeTurn === null);

  const page = host.store.page(session.id, 0);
  const seqSummary = page.events.map(r => `${r.event.type}:${r.event.text ?? (r.event.ok ? 'ok' : r.event.error)}`);

  // Verify strict chronological order with zero duplication of msg-2's prefix
  const idxMsg1 = seqSummary.findIndex(x => x === 'assistant_text:第一段分析已完成。');
  const idxMsg2Pre = seqSummary.findIndex(x => x === 'assistant_text:准备修改样式文件…');
  const idxSteer1 = seqSummary.findIndex(x => x === 'user_message:别动 CSS，只改逻辑');
  const idxSteer2 = seqSummary.findIndex(x => x === 'user_message:顺便补齐测试');
  const idxMsg2Post = seqSummary.findIndex(x => x === 'assistant_text:收到引导，改为仅修改逻辑。');
  const idxMsg3 = seqSummary.findIndex(x => x === 'assistant_text:同时已按第二条引导补齐测试。');
  const idxEnd = seqSummary.findIndex(x => x === 'turn_end:ok');

  assert.ok(idxMsg1 > 0 && idxMsg2Pre > idxMsg1, `pre-steer outputs should be flushed in order: ${JSON.stringify(seqSummary)}`);
  assert.ok(idxSteer1 > idxMsg2Pre, `steer user_message must appear AFTER pre-steer assistant text: ${JSON.stringify(seqSummary)}`);
  assert.ok(idxSteer2 > idxSteer1 && idxMsg2Post > idxSteer2 && idxMsg3 > idxMsg2Post && idxEnd > idxMsg3, `post-steer outputs must follow steer user_messages cleanly: ${JSON.stringify(seqSummary)}`);
  assert.equal(
    page.events.filter(r => r.event.type === 'assistant_text' && r.event.text.includes('准备修改样式文件')).length,
    1,
    'flushed partial prefix must not be duplicated on item/completed',
  );
  assert.ok(activeSend);
});

test('Codex native steer releases blocked requestUserInput and falls back to interrupt-steer if turn/steer RPC fails', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'aw-codex-steer-fb-'));
  const sockPath = join(dir, 'codex.sock');
  const wsId = randomUUID();
  let turnStartCount = 0;
  let userInputReply: any = null;
  let interrupted = false;

  const server = await startJsonRpcUnixServer(sockPath, (msg, send) => {
    if (msg.method === 'initialize') {
      send({ id: msg.id, result: { userAgent: 'mock-codex' } });
    } else if (msg.method === 'thread/start' || msg.method === 'thread/resume') {
      send({ id: msg.id, result: { thread: { id: 'th-fb-1' }, model: 'gpt-5.4' } });
    } else if (msg.method === 'turn/start') {
      turnStartCount++;
      const tid = `turn-fb-${turnStartCount}`;
      send({ id: msg.id, result: { turn: { id: tid } } });
      if (turnStartCount === 1) {
        setTimeout(() => {
          send({
            id: 77,
            method: 'item/tool/requestUserInput',
            params: {
              threadId: 'th-fb-1',
              turnId: tid,
              itemId: 'q-1',
              questions: [{ id: 'confirm', header: '确认', question: '继续吗？', options: [{ label: '是' }] }],
            },
          });
        }, 15);
      } else {
        setTimeout(() => {
          send({
            method: 'item/completed',
            params: {
              threadId: 'th-fb-1',
              turnId: tid,
              item: { type: 'agentMessage', id: `msg-${turnStartCount}`, phase: 'final_answer', text: '降级插队后已成功完成！' },
            },
          });
          send({
            method: 'turn/completed',
            params: { threadId: 'th-fb-1', turn: { id: tid, status: 'completed', durationMs: 50 } },
          });
        }, 15);
      }
    } else if (msg.id === 77 && msg.result) {
      userInputReply = msg.result;
    } else if (msg.method === 'turn/steer') {
      // Simulate server rejecting turn/steer so host must fall back cleanly to interrupt-and-steer
      send({ id: msg.id, error: { code: -32601, message: 'method not found' } });
    } else if (msg.method === 'turn/interrupt') {
      interrupted = true;
      send({ id: msg.id, result: {} });
      send({ method: 'turn/completed', params: { threadId: 'th-fb-1', turn: { id: msg.params.turnId, status: 'interrupted' } } });
    }
  });

  const host = makeFakeHost(dir, wsId);
  host.codex = new CodexTurns(host, sockPath, dir);
  t.after(async () => {
    await host.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });

  const session = host.create({ workspaceId: wsId, title: 'Codex Fallback', requestId: randomUUID(), options: { agent: 'codex' } });
  await host.send(session.id, { requestId: randomUUID(), text: '开始任务' });

  // Wait for live requestUserInput to block the turn
  await waitFor(() => host.sessions().find(s => s.id === session.id)?.activeTurn?.waitingForInput === true);

  // Send steer: releases question, hits RPC error on turn/steer, falls back to interrupt + auto-start new turn
  const steerRes = await host.send(session.id, { requestId: randomUUID(), text: '改成新方案', mode: 'steer' });
  assert.equal(steerRes.steered, true);
  assert.equal(steerRes.steerMode, 'interrupt');
  assert.ok(userInputReply, 'pending requestUserInput should be released automatically on steer');
  assert.equal(interrupted, true);

  await waitFor(() => turnStartCount === 2 && host.sessions().find(s => s.id === session.id)?.activeTurn === null);
  const events = host.store.page(session.id, 0).events.map(r => r.event);
  assert.ok(events.some(e => e.type === 'turn_end' && e.steered === true));
  assert.ok(events.some(e => e.type === 'user_message' && e.text === '改成新方案' && e.steered === true));
  assert.ok(events.some(e => e.type === 'assistant_text' && e.text.includes('降级插队后已成功完成')));
});

test('Antigravity steer interrupts active turn with steered turn_end, jumps ahead of queued messages, auto-runs immediately, and preserves manual-stop pause', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aw-agy-steer-'));
  try {
    const { host, workspaceId, activeRunners, startedPrompts, interruptedIds } = makeControllableAntigravityHost(dir);
    const session = host.create({ workspaceId, title: 'AGY Steer', requestId: randomUUID(), options: { agent: 'antigravity' } });

    const r1 = await host.send(session.id, { requestId: randomUUID(), text: '任务一' });
    await waitFor(() => activeRunners.has(r1.turnId));
    assert.equal(host.sessions().find(s => s.id === session.id).activeTurn.steerMode, 'interrupt');

    // Queue a regular follow-up first
    const q1 = await host.send(session.id, { requestId: randomUUID(), text: '普通排队任务', mode: 'queue' });
    assert.equal(q1.queued, true);
    assert.equal(q1.pendingMessages.length, 1);

    // Now send a steer message -> must jump ahead of q1, interrupt turn 1, and auto-start immediately
    const s1 = await host.send(session.id, { requestId: randomUUID(), text: '插队优先任务', mode: 'steer' });
    assert.equal(s1.steered, true);
    assert.equal(s1.steerMode, 'interrupt');
    assert.deepEqual(interruptedIds, [r1.turnId]);

    await waitFor(() => startedPrompts.length === 2);
    assert.equal(startedPrompts[1].text, '插队优先任务');
    const turn2Id = startedPrompts[1].turnId;
    assert.equal(host.sessions().find(s => s.id === session.id).pendingMessages.length, 1);
    assert.equal(host.sessions().find(s => s.id === session.id).pendingMessages[0].text, '普通排队任务');

    // Also test promoting a queued item via steerPendingMessage during turn 2
    const q2 = await host.send(session.id, { requestId: randomUUID(), text: '将被提拔插队的任务', mode: 'queue' });
    assert.equal(q2.pendingMessages.length, 2);

    const promo = await host.steerPendingMessage(session.id, q2.queuedMessage.id);
    assert.equal(promo.ok, true);
    assert.equal(promo.steered, true);
    assert.equal(promo.steerMode, 'interrupt');
    await waitFor(() => startedPrompts.length === 3);
    assert.equal(startedPrompts[2].text, '将被提拔插队的任务');
    assert.notEqual(turn2Id, startedPrompts[2].turnId);

    // Manual stop on turn 3 must still pause remaining queue ('普通排队任务')
    const turn3Id = startedPrompts[2].turnId;
    await host.stop(session.id, { requestId: randomUUID(), turnId: turn3Id });
    await waitFor(() => host.sessions().find(s => s.id === session.id).activeTurn === null);
    await delay(50);
    assert.equal(startedPrompts.length, 3, 'manual stop must pause queue drain');
    assert.equal(host.sessions().find(s => s.id === session.id).pendingMessages.length, 1);
    assert.equal(host.sessions().find(s => s.id === session.id).pendingMessages[0].text, '普通排队任务');

    // Verify steered turn_end vs manual stop turn_end flags
    const turnEnds = host.store.page(session.id, 0).events.map(r => r.event).filter(e => e.type === 'turn_end');
    assert.equal(turnEnds.length, 3);
    assert.equal(turnEnds[0].steered, true);
    assert.equal(turnEnds[1].steered, true);
    assert.equal(Boolean(turnEnds[2].steered), false);

    await host.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('renderThread renders steer/interrupt badges on user_message and gentle turn-steered notice on steered turn_end', () => {
  withMiniDom(() => {
    const container = new MiniNode('div');
    renderThread(container, [
      { seq: 1, ts: Date.now(), event: { type: 'user_message', text: '帮我改逻辑', requestId: 'r1' } },
      { seq: 2, ts: Date.now(), event: { type: 'assistant_text', id: 'a1-0', text: '前半段分析', engine: 'codex' } },
      { seq: 3, ts: Date.now(), event: { type: 'user_message', text: '别改样式', requestId: 'r2', steered: true, steerMode: 'native' } },
      { seq: 4, ts: Date.now(), event: { type: 'turn_end', ok: false, steered: true, error: '已转向处理新指令。', engine: 'antigravity' } },
      { seq: 5, ts: Date.now(), event: { type: 'user_message', text: '先跑测试', requestId: 'r3', steered: true, steerMode: 'interrupt' } },
      { seq: 6, ts: Date.now(), event: { type: 'turn_end', ok: false, error: '已停止生成。', engine: 'antigravity' } },
    ], { isWeb: false, sessionId: 's1' });

    const badges = container.querySelectorAll(n => n.className.split(/\s+/).includes('steer-badge'));
    assert.equal(badges.length, 2);
    assert.equal(badges[0].textContent, '引导');
    assert.equal(badges[1].textContent, '插队');

    const gentleNotices = container.querySelectorAll(n => n.className.split(/\s+/).includes('turn-steered'));
    assert.equal(gentleNotices.length, 1);
    assert.match(gentleNotices[0].textContent, /已转向处理新指令/);

    const errNotices = container.querySelectorAll(n => n.className.split(/\s+/).includes('turn-error'));
    assert.equal(errNotices.length, 1);
    assert.match(errNotices[0].textContent, /已停止生成/);
  });
});
