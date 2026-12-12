import test from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

import { grantFor } from '../../execution/grants.ts';
import { SessionHost } from '../../session-host/runtime.ts';
import { AntigravityTurns } from '../../session-host/antigravity-turns.ts';
import { CodexTurns } from '../../session-host/codex-turns.ts';
import { uploadBinary } from '../client.ts';
import { renderThread } from '../ui/thread.js';

const require = createRequire(import.meta.url);
const contract = require('../contract.cjs');

class MiniNode {
    [key: string]: any;
  constructor(tag) {
    this.localName = tag;
    this.className = '';
    this.dataset = {};
    this.attributes = {};
    this.style = {};
    this.children = [];
    this._text = '';
    this.disabled = false;
  }
  set textContent(v) { this._text = String(v); this.children = []; }
  get textContent() { return this._text + this.children.map(c => (typeof c === 'string' ? c : c.textContent)).join(''); }
  setAttribute(k, v) { this.attributes[k] = String(v); }
  append(...items) {
    for (const it of items) {
      if (typeof it === 'string') {
        if (it) this.children.push(it);
      } else if (it?.localName === '#fragment') {
        this.children.push(...it.children);
      } else if (it) {
        this.children.push(it);
      }
    }
  }
  replaceChildren(...items) { this.children = []; this._text = ''; this.append(...items); }
  querySelectorAll(pred) {
    if (typeof pred === 'string') return [];
    const out: any[] = [];
    const visit = n => {
      if (!n || typeof n === 'string') return;
      if (pred(n)) out.push(n);
      for (const c of n.children || []) visit(c);
    };
    visit(this);
    return out;
  }
}

function withMiniDom(fn) {
  const prevDoc = globalThis.document;
  globalThis.document = {
    createElement: tag => new MiniNode(tag),
    createElementNS: (_ns, tag) => new MiniNode(tag),
    createTextNode: str => String(str),
    createDocumentFragment: () => new MiniNode('#fragment'),
  };
  try {
    return fn();
  } finally {
    globalThis.document = prevDoc;
  }
}

function makeCert(dir) {
  const certPath = join(dir, 'cert.pem');
  const keyPath = join(dir, 'key.pem');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes',
    '-keyout', keyPath, '-out', certPath, '-days', '1',
    '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1',
  ], { stdio: 'ignore' });
  return { cert: readFileSync(certPath), key: readFileSync(keyPath) };
}

function makeControllableHost(dir) {
  const workspaceId = randomUUID();
  const grant = grantFor({
    accountId: 'acc-1',
    deviceId: 'dev-1',
    workspaceId,
  }, 'execute', 1);
  const activeRunners = new Map();
  const startedPrompts: any[] = [];
  const host = new SessionHost({
    stateDir: dir,
    accountId: 'acc-1',
    launchLimiterOptions: { minDelayMs: 0, maxDelayMs: 0 },
    workspaces: [{ id: workspaceId, label: 'Demo', grant, brokerDir: dir }],
  });
  host.broker = async (_w, method) => {
    if (method === 'workspace') {
      return {
        grant,
        confirmed: true,
        phase: 'ready',
        blockers: [],
        unknownOperations: [],
        sandbox: { supportedTools: ['workspace_read_file', 'workspace_read_files'] },
      };
    }
    return {};
  };
  host.antigravity = {
    run(turn) {
      const turnId = turn.id;
      startedPrompts.push({ turnId, text: turn.text, localFiles: turn.localFiles ?? [] });
      let resolveDone;
      const donePromise = new Promise(resolve => { resolveDone = resolve; });
      let finished = false;
      const finish = (status = 'succeeded') => {
        if (finished) return;
        finished = true;
        activeRunners.delete(turnId);
        const cur = host.store.get('turns', turnId);
        const doneTurn = { ...cur, done: true, consumed: true, state: status };
        host.store.tx(() => {
          host.store.put('turns', turnId, doneTurn);
          const s = host.store.session(cur.sessionId);
          if (s.activeTurnId === turnId) {
            s.activeTurnId = null;
            host.store.put('sessions', cur.sessionId, s);
          }
          host.store.append(cur.sessionId, { type: 'assistant_text', id: `msg-${turnId}`, text: `done: ${cur.text}` });
          host.store.append(cur.sessionId, { type: 'turn_end', ok: status === 'succeeded' });
        });
        host.emit('state');
        host.drainPendingMessages(cur.sessionId, doneTurn);
        resolveDone();
      };
      activeRunners.set(turnId, { finish });
      return donePromise;
    },
    interrupt(arg) {
      const id = typeof arg === 'string' ? arg : arg?.id;
      const r = activeRunners.get(id);
      if (r) r.finish('cancelled');
    },
    async close() {},
  };
  return { host, workspaceId, grant, activeRunners, startedPrompts };
}

test('contract validates localFiles on send and new queue/clipboard/picker routes strictly', () => {
  const sessionId = randomUUID();
  const requestId = randomUUID();
  const queueId = randomUUID();

  assert.doesNotThrow(() => contract.validate('send', {
    sessionId,
    requestId,
    text: '看下这两个文件',
    localFiles: [
      { name: 'report.pdf', path: '/Users/demo/Desktop/report.pdf', size: 2048000, mime: 'application/pdf' },
      { name: 'logs', path: '/Users/demo/Desktop/logs', isDirectory: true },
    ],
  }));

  assert.throws(() => contract.validate('send', {
    sessionId,
    requestId,
    text: 'bad',
    localFiles: [{ name: '', path: '/tmp/a' }],
  }));
  assert.throws(() => contract.validate('send', {
    sessionId,
    requestId,
    text: 'bad',
    localFiles: [{ name: 'a.txt', path: '/tmp/a', extra: 1 }],
  }));
  assert.throws(() => contract.validate('send', {
    sessionId,
    requestId,
    text: 'bad',
    localFiles: Array.from({ length: 17 }, (_, i) => ({ name: `f${i}`, path: `/tmp/f${i}` })),
  }));

  assert.doesNotThrow(() => contract.validate('removeQueuedMessage', { sessionId, queueId }));
  assert.throws(() => contract.validate('removeQueuedMessage', { sessionId, queueId: 'not-a-uuid' }));
  assert.doesNotThrow(() => contract.validate('flushQueuedMessages', { sessionId }));

  assert.doesNotThrow(() => contract.validate('readClipboardFiles', {}));
  assert.doesNotThrow(() => contract.validate('pickLocalFiles', {}));
  assert.throws(() => contract.validate('readClipboardFiles', { bad: true }));
});

test('SessionHost queues multiple follow-up messages during active turn, drains FIFO, pauses on manual cancel, and returns userEvent + localFiles', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'anywhere-queue-test-'));
  try {
    const { host, workspaceId, activeRunners, startedPrompts } = makeControllableHost(dir);
    const session = host.create({ workspaceId, title: 'Queue Test', requestId: randomUUID(), options: { agent: 'antigravity' } });

    const localFiles1 = [{ name: 'big.csv', path: '/Users/demo/big.csv', size: 55_000_000, mime: 'text/csv' }];
    const req1 = randomUUID();
    const res1 = await host.send(session.id, {
      requestId: req1,
      text: '第一条指令',
      localFiles: localFiles1,
    });
    assert.equal(Boolean(res1.queued), false);
    assert.ok(res1.turnId);
    assert.ok(res1.userEvent?.seq > 0);
    assert.equal(res1.userEvent.event.type, 'user_message');
    assert.equal(res1.userEvent.event.requestId, req1);
    assert.equal(res1.userEvent.event.text, '第一条指令');
    assert.equal(res1.userEvent.event.localFiles.length, 1);
    assert.equal(res1.userEvent.event.localFiles[0].path, '/Users/demo/big.csv');

    // Send 2nd, 3rd, and 4th instructions while turn 1 is still active
    const req2 = randomUUID();
    const res2 = await host.send(session.id, {
      requestId: req2,
      text: '第二条追问',
      localFiles: [{ name: 'spec', path: '/Users/demo/spec', isDirectory: true }],
    });
    assert.equal(res2.queued, true);
    assert.equal(res2.pendingMessages.length, 1);
    assert.equal(res2.queuedMessage.requestId, req2);
    assert.equal(res2.queuedMessage.localFiles[0].isDirectory, true);

    // Idempotent retry of req2 must not duplicate queue entry
    const res2Dup = await host.send(session.id, {
      requestId: req2,
      text: '第二条追问',
      localFiles: [{ name: 'spec', path: '/Users/demo/spec', isDirectory: true }],
    });
    assert.equal(res2Dup.queued, true);
    assert.equal(res2Dup.pendingMessages.length, 1);

    const req3 = randomUUID();
    const res3 = await host.send(session.id, {
      requestId: req3,
      text: '第三条追问（将被删除）',
    });
    assert.equal(res3.queued, true);
    assert.equal(res3.pendingMessages.length, 2);

    const req4 = randomUUID();
    const res4 = await host.send(session.id, {
      requestId: req4,
      text: '第四条追问',
    });
    assert.equal(res4.queued, true);
    assert.equal(res4.pendingMessages.length, 3);

    // Remove 3rd queued message
    const afterDel = host.removePendingMessage(session.id, res3.queuedMessage.id);
    assert.equal(afterDel.pendingMessages.length, 2);
    assert.deepEqual(afterDel.pendingMessages.map(m => m.text), ['第二条追问', '第四条追问']);

    // Finish turn 1 -> should automatically start turn 2 ('第二条追问')
    activeRunners.get(res1.turnId).finish('succeeded');
    await delay(40);
    assert.equal(startedPrompts.length, 2);
    assert.equal(startedPrompts[1].text, '第二条追问');
    assert.equal(startedPrompts[1].localFiles[0].path, '/Users/demo/spec');

    const sAfter1 = host.sessions().find(s => s.id === session.id);
    assert.equal(sAfter1.pendingMessages.length, 1);
    assert.equal(sAfter1.pendingMessages[0].text, '第四条追问');

    // Manually cancel turn 2 -> auto-drain MUST pause and retain '第四条追问'
    const turn2Id = sAfter1.activeTurn.id;
    await host.stop(session.id, { requestId: randomUUID(), turnId: turn2Id });
    await delay(40);
    assert.equal(startedPrompts.length, 2, 'auto-drain must pause after manual cancel');
    const sAfterCancel = host.sessions().find(s => s.id === session.id);
    assert.equal(sAfterCancel.activeTurn, null);
    assert.equal(sAfterCancel.pendingMessages.length, 1);

    // Explicitly flush queue -> starts '第四条追问'
    const flushed = await host.flushPendingMessages(session.id);
    assert.equal(flushed.started, true);
    assert.ok(flushed.turnId);
    assert.equal(startedPrompts.length, 3);
    assert.equal(startedPrompts[2].text, '第四条追问');
    assert.equal(flushed.pendingMessages.length, 0);

    // Complete turn 3 cleanly
    activeRunners.get(flushed.turnId).finish('succeeded');
    await delay(20);
    assert.equal(host.sessions().find(s => s.id === session.id).activeTurn, null);
    assert.notEqual(turn2Id, flushed.turnId);
    await host.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AntigravityTurns and CodexTurns reuse preloadedRemote without duplicate broker workspace RPC and include efficiency & localFiles guidance', async () => {
  const workspaceId = randomUUID();
  const grant = grantFor({
    accountId: 'acc-1',
    deviceId: 'dev-1',
    workspaceId,
  }, 'execute', 1);
  let brokerCalls = 0;
  const fakeHost = {
    store: {
      attachments: () => [],
      listMemories: () => [],
      events: () => [],
    },
    workspace: () => ({ id: workspaceId, grant }),
    broker: async (_w, method) => {
      if (method === 'workspace') brokerCalls++;
      return { grant, confirmed: true, sandbox: { supportedTools: ['workspace_read_file', 'workspace_read_files'] } };
    },
  };
  const fakeTurn = {
    id: 't1',
    sessionId: 's1',
    workspaceId,
    binding: { accountId: 'acc-1', deviceId: 'dev-1', workspaceId, grantVersion: 1 },
  };
  const preloaded = {
    grant,
    confirmed: true,
    sandbox: { supportedTools: ['workspace_read_file', 'workspace_read_files'] },
  };

  const agy = new AntigravityTurns(fakeHost as any, '', '', {});
  const agyTools = await agy.workspaceTools(fakeTurn, preloaded);
  assert.equal(brokerCalls, 0, 'AntigravityTurns.workspaceTools must reuse preloadedRemote');
  assert.ok(agyTools.some(t => t.name === 'workspace_read_files'));

  const codex = new CodexTurns(fakeHost as any, '', '', {});
  const codexTools = await codex.workspaceTools(fakeTurn, preloaded);
  assert.equal(brokerCalls, 0, 'CodexTurns.workspaceTools must reuse preloadedRemote');
  assert.ok(codexTools.some(t => t.name === 'workspace_read_files'));

  const agySrc = readFileSync(new URL('../../session-host/engines/acp/acp-turns.ts', import.meta.url), 'utf8');
  const codexSrc = readFileSync(new URL('../../session-host/engines/codex/codex-turns.ts', import.meta.url), 'utf8');
  for (const src of [agySrc, codexSrc]) {
    assert.match(src, /Local file references/);
    assert.match(src, /workspace_read_files/);
    assert.match(src, /zsh -lic/);
  }
});

test('nginx template raises upload limit and uploadBinary reports BODY_LIMIT on HTTP 413 HTML response', async () => {
  const nginxConf = readFileSync(new URL('../wan/domain.nginx.conf.in', import.meta.url), 'utf8');
  assert.match(nginxConf, /client_max_body_size\s+25m;/);

  const dir = mkdtempSync(join(tmpdir(), 'anywhere-tls-413-'));
  const { cert, key } = makeCert(dir);
  const srv = https.createServer({ cert, key }, (req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(413, { 'content-type': 'text/html' });
      res.end('<html><body><h1>413 Request Entity Too Large</h1></body></html>');
    });
  });
  await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', () => resolve()));
  try {
    const { port } = srv.address() as any;
    await assert.rejects(
      () => uploadBinary(`https://127.0.0.1:${port}`, { ca: cert }, '/api/sessions/s1/attachments', Buffer.from('hello'), 'test.bin', 'application/octet-stream', 'tok'),
      (err: any) => err.message === 'BODY_LIMIT',
    );
  } finally {
    await new Promise<void>(resolve => srv.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('renderThread renders localFiles chips and optimistic sending/failed user_message states', () => {
  withMiniDom(() => {
    const container = new MiniNode('div');
    renderThread(container, [
      {
        seq: 1,
        ts: Date.now(),
        event: {
          type: 'user_message',
          text: '请分析这个日志目录',
          requestId: 'req-local',
          localFiles: [
            { name: 'crash.log', path: '/Users/xing/crash.log', size: 2048, mime: 'text/plain' },
            { name: 'dumps', path: '/Users/xing/dumps', isDirectory: true },
          ],
        },
      },
      {
        seq: 1000001,
        ts: Date.now(),
        event: {
          type: 'user_message',
          text: '乐观发送中',
          requestId: 'req-sending',
          _optimistic: { status: 'sending', label: '发送中…', error: '' },
        },
      },
      {
        seq: 1000002,
        ts: Date.now(),
        event: {
          type: 'user_message',
          text: '发送失败重试',
          requestId: 'req-failed',
          _optimistic: { status: 'failed', label: '', error: '网络超时' },
        },
      },
    ], { isWeb: false, sessionId: 's1' });

    const localChips = container.querySelectorAll(n => n.className.split(/\s+/).includes('local-ref'));
    assert.equal(localChips.length, 2);
    assert.equal(localChips[0].dataset.copyText, '/Users/xing/crash.log');
    assert.equal(localChips[1].dataset.copyText, '/Users/xing/dumps');
    assert.match(localChips[1].textContent, /目录/);

    const sendingBubbles = container.querySelectorAll(n => {
      const cls = n.className.split(/\s+/);
      return cls.includes('user-message') && cls.includes('optimistic');
    });
    assert.equal(sendingBubbles.length, 1);
    assert.match(sendingBubbles[0].textContent, /发送中…/);

    const failedBubbles = container.querySelectorAll(n => n.className.split(/\s+/).includes('optimistic-failed'));
    assert.equal(failedBubbles.length, 1);
    const retryBtns = failedBubbles[0].querySelectorAll(n => n.dataset.optRetry === 'req-failed');
    const revertBtns = failedBubbles[0].querySelectorAll(n => n.dataset.optRevert === 'req-failed');
    const dismissBtns = failedBubbles[0].querySelectorAll(n => n.dataset.optDismiss === 'req-failed');
    assert.equal(retryBtns.length, 1);
    assert.equal(revertBtns.length, 1);
    assert.equal(dismissBtns.length, 1);
  });
});
