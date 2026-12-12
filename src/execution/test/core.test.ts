import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Journal } from '../journal.ts';
import { LocalAgent, groupAlive } from '../agent.ts';
import type { LocalAgentOptions } from '../agent.ts';
import { Broker } from '../broker.ts';
import { MockRunner } from '../mock-runner.ts';
import { hash, id, turnKey, resultDigest } from '../protocol.ts';
import type { OperationEnvelope, OperationRecord, WorkspaceGrant } from '../protocol.ts';

const grant: WorkspaceGrant = {
  accountId: 'account',
  deviceId: 'device',
  workspaceId: 'workspace',
  grantVersion: 1,
  capabilities: ['mock.task'],
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until<T>(fn: () => T, timeout = 5000): Promise<NonNullable<T>> {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const r = fn();
    if (r) return r as NonNullable<T>;
    await sleep(20);
  }
  throw new Error('TEST_TIMEOUT');
}
function setup(t: any, options: Partial<LocalAgentOptions> = {}) {
  const path = mkdtempSync(join(tmpdir(), 'anywhere-execution-'));
  const journal = new Journal(join(path, 'journal.sqlite'));
  const agent = new LocalAgent(journal, grant, { stateDir: path, ...options });
  agent.attach(1);
  t.after(async () => {
    await agent.close();
    journal.close();
    rmSync(path, { recursive: true });
  });
  return { agent, journal, path };
}
function request(args: Record<string, any> = {}): OperationEnvelope {
  const req = {
    scope: {
      accountId: 'account',
      deviceId: 'device',
      workspaceId: 'workspace',
      grantVersion: 1,
      sessionId: 'session',
      turnId: 'turn',
      turnEpoch: 1,
    },
    toolCallId: id(),
    kind: 'mock.task',
    cwdRelative: '.',
    expiresAt: Date.now() + 60000,
    args: { steps: 3, intervalMs: 30, bytesPerStep: 20, exitCode: 0, spawnChild: false, ...args },
  };
  return { operationId: id(), requestHash: hash(req), request: req };
}

test('canonical request digest is independent of object key order', () => {
  assert.equal(hash({ a: 1, b: { x: 2, y: 3 } }), hash({ b: { y: 3, x: 2 }, a: 1 }));
});
test('structured executor exit without a result stays unknown and blocks retries', async (t) => {
  const { agent, journal } = setup(t, {
    launcher: () => ({
      command: process.execPath,
      args: ['-e', 'process.stdin.resume();process.stdin.on("end",()=>process.exit(0))'],
      input: {},
    }),
  });
  const r = request();
  agent.start(r);
  await until(() => journal.get('ops', r.operationId).state === 'unknown');
  assert.equal(agent.start(r).starts, 1);
  assert.throws(() => agent.start(request()), /WORKSPACE_RECOVERING/);
});
test('structured tool error cannot become success merely because the wrapper exited zero', async (t) => {
  const { agent, journal } = setup(t, {
    launcher: () => ({
      command: process.execPath,
      args: [
        '-e',
        'process.stdin.resume();process.stdin.on("end",()=>{require("fs").writeSync(3,JSON.stringify({version:1,ok:false,error:"tool_error"}))})',
      ],
      input: {},
    }),
  });
  const r = request();
  agent.start(r);
  const op = await until(() => {
    const o = journal.get('ops', r.operationId);
    return o.state === 'failed' && o;
  });
  assert.equal(op.result.tool.error, 'tool_error');
  assert.equal(op.result.exitCode, 0);
});
test('reported executor completion survives cancellation during wrapper shutdown', async (t) => {
  const { agent, journal } = setup(t, {
    launcher: () => ({
      command: process.execPath,
      args: [
        '-e',
        'process.stdin.resume();process.stdin.on("end",()=>{require("fs").writeSync(3,JSON.stringify({version:1,ok:true}));setTimeout(()=>console.log("result-sent"),50);setInterval(()=>{},1000)})',
      ],
      input: {},
    }),
  });
  const r = request();
  agent.start(r);
  await until(() => journal.get('ops', r.operationId).lastSeq > 0);
  agent.cancel({ ...r, cancelId: id() });
  await until(() => journal.get('ops', r.operationId).state === 'succeeded');
});
test('concurrent retransmissions produce one stable task and one mock side effect', async (t) => {
  const { agent, journal, path } = setup(t);
  const r = request();
  const a = agent.start(r);
  const b = agent.start(r);
  assert.equal(a.taskId, b.taskId);
  const done = await until(() => {
    const o = journal.get('ops', r.operationId);
    return o.state === 'succeeded' && o;
  });
  assert.equal(done.starts, 1);
  assert.equal(agent.start(r).state, 'succeeded');
  assert.equal(readFileSync(join(path, 'mock-effects.jsonl'), 'utf8').trim().split('\n').length, 1);
});
test('same operation with changed parameters is rejected', (t) => {
  const { agent } = setup(t);
  const r = request();
  agent.start(r);
  const changed = structuredClone(r);
  changed.request.args.steps++;
  changed.requestHash = hash(changed.request);
  assert.throws(() => agent.start(changed), /OPERATION_CONFLICT/);
});
test('cancellation arriving before dispatch is a durable tombstone', (t) => {
  const { agent, journal } = setup(t);
  const r = request();
  agent.cancel({ ...r, cancelId: 'cancel-first' });
  assert.equal(agent.start(r).state, 'cancelled');
  assert.equal(journal.get('ops', r.operationId).starts, 0);
});
test('accepted task cancelled before scheduled launch never starts', async (t) => {
  const { agent, journal } = setup(t);
  const r = request();
  agent.start(r);
  agent.cancel({ ...r, cancelId: id() });
  await sleep(40);
  const op = journal.get('ops', r.operationId);
  assert.equal(op.state, 'cancelled');
  assert.equal(op.starts, 0);
});
test('running cancellation confirms the fixed worker process group is gone', async (t) => {
  const { agent, journal } = setup(t);
  const r = request({ steps: 200, spawnChild: true });
  agent.start(r);
  const op = await until(() => {
    const o = journal.get('ops', r.operationId);
    return o.lastSeq > 1 && o;
  });
  assert.equal(agent.cancel({ ...r, cancelId: id() }).state, 'cancelling');
  await until(() => journal.get('ops', r.operationId).state === 'cancelled');
  assert.equal(groupAlive(op.pid), false);
});
test('late cancellation preserves a durably confirmed successful result', async (t) => {
  const { agent, journal } = setup(t);
  const r = request();
  agent.start(r);
  await until(() => journal.get('ops', r.operationId).state === 'succeeded');
  assert.equal(agent.cancel({ ...r, cancelId: id() }).state, 'succeeded');
});
test('authorization is checked even for an existing operation', (t) => {
  const { agent } = setup(t);
  const r = request();
  agent.start(r);
  for (const field of ['accountId', 'deviceId', 'workspaceId', 'grantVersion'] as const) {
    const bad = structuredClone(r);
    (bad.request.scope as any)[field] = field === 'grantVersion' ? 2 : 'other';
    bad.requestHash = hash(bad.request);
    assert.throws(() => agent.start(bad), /SCOPE_DENIED/);
  }
});
test('unadvertised command/environment/path capabilities are refused', (t) => {
  const { agent } = setup(t);
  for (const modify of [
    (r: any) => (r.request.args.command = 'sh'),
    (r: any) => (r.request.env = {}),
    (r: any) => (r.request.cwdRelative = '../'),
    (r: any) => (r.request.kind = 'run'),
  ]) {
    const r = request();
    modify(r);
    r.requestHash = hash(r.request);
    assert.throws(() => agent.start(r), /INVALID_FIELDS|CWD_DENIED|CAPABILITY_DENIED/);
  }
});
test('expired work is rejected, its identity remains deduplicated', (t) => {
  const { agent } = setup(t);
  const r = request();
  r.request.expiresAt = Date.now() - 1;
  r.requestHash = hash(r.request);
  assert.equal(agent.start(r).state, 'rejected');
  assert.equal(agent.start(r).starts, 0);
});
test('a persisted stop fence refuses a late new operation in the same turn', (t) => {
  const { agent } = setup(t);
  const r = request();
  agent.stopTurn({ scope: r.request.scope, cancelId: id() });
  assert.throws(() => agent.start(r), /TURN_STOPPED/);
});
test('restart turns ambiguous states into unknown and fences new workspace work', async (t) => {
  const { journal, path } = setup(t);
  const r = request();
  journal.put('ops', r.operationId, { ...r, taskId: id(), state: 'running', starts: 1, lastSeq: 0 });
  const restarted = new LocalAgent(journal, grant, { stateDir: path });
  restarted.attach(2);
  assert.equal(restarted.start(r).state, 'unknown');
  assert.throws(() => restarted.start(request()), /WORKSPACE_RECOVERING/);
  assert.equal(restarted.cancel({ ...r, cancelId: id() }).state, 'unknown');
  await restarted.close();
});
test('old connection epoch cannot start or cancel a task', (t) => {
  const { agent } = setup(t);
  agent.attach(2);
  const r = request();
  assert.throws(() => agent.handle('start', r, 1), /STALE_CONNECTION/);
  assert.throws(() => agent.handle('cancel', { ...r, cancelId: id() }, 1), /STALE_CONNECTION/);
  assert.throws(() => agent.attach(2), /STALE_CONNECTION/);
});
test('bounded output exposes truncation and keeps sequence numbers monotonic', async (t) => {
  const { agent, journal } = setup(t, { outputBytes: 4096 });
  const r = request({ steps: 20, bytesPerStep: 1024, intervalMs: 5 });
  agent.start(r);
  await until(() => journal.get('ops', r.operationId).state === 'succeeded');
  const out = agent.handle('output', { ...r, afterSeq: 0 }, 1);
  assert.ok(out.truncatedThrough > 0);
  assert.equal(out.rows[0].seq, out.firstAvailableSeq);
  assert.throws(() => agent.handle('ackOutput', { ...r, afterSeq: out.lastSeq + 1 }, 1), /INVALID_INTEGER/);
});
test('broker persists call identity and distinguishes displayed from consumed results', async (t) => {
  const { journal } = setup(t);
  const broker = new Broker(journal, grant);
  t.after(() => broker.close());
  broker.phase = 'ready';
  const r = request();
  const params = {
    sessionId: 'session',
    turnId: 'turn',
    turnEpoch: 1,
    toolCallId: r.request.toolCallId,
    args: r.request.args,
    expiresAt: r.request.expiresAt,
  };
  const op = broker.prepare(params);
  assert.equal(broker.prepare(params).operationId, op.operationId);
  assert.throws(() => broker.prepare({ ...params, args: { ...params.args, steps: 4 } }), /TOOL_CALL_CONFLICT/);
  const done: OperationRecord = { ...op, taskId: id(), state: 'succeeded', result: { exitCode: 0 }, lastSeq: 0 };
  broker.merge(done);
  await broker.control('reasoningIdle', { sessionId: 'session', turnId: 'turn', turnEpoch: 1 });
  await broker.control('ackResult', { operationId: op.operationId, digest: resultDigest(done), stage: 'presented' });
  assert.throws(() => broker.prepare({ ...params, toolCallId: id() }), /WORKSPACE_RECOVERING/);
  assert.equal((await broker.control('session', paramsForTurn())).complete, false);
  await broker.control('ackResult', { operationId: op.operationId, digest: resultDigest(done), stage: 'consumed' });
  assert.equal((await broker.control('session', paramsForTurn())).complete, true);
  broker.close();
  const restarted = new Broker(journal, grant);
  t.after(() => restarted.close());
  restarted.phase = 'ready';
  assert.equal(restarted.prepare(params).operationId, op.operationId);
});
const paramsForTurn = () => ({ sessionId: 'session', turnId: 'turn', turnEpoch: 1 });

test('mock consumer crash after durable receipt only repeats the acknowledgement', async (t) => {
  const { journal } = setup(t);
  const runner = new MockRunner(journal);
  const r = request();
  const op: OperationRecord = {
    ...r,
    taskId: id(),
    state: 'succeeded',
    result: { exitCode: 0 },
    reason: null,
    pid: null,
    starts: 1,
    cancelId: null,
    lastSeq: 2,
    receivedSeq: 2,
    gaps: [],
  };
  op.resultDigest = resultDigest(op);
  await assert.rejects(
    runner.consume(op, async () => {
      throw new Error('LOST_ACK');
    }),
    /LOST_ACK/,
  );
  const restarted = new MockRunner(journal);
  let acks = 0;
  await restarted.consume(op, async () => {
    acks++;
  });
  assert.equal(acks, 1);
  assert.equal(journal.all('consumed').length, 1);
});

test('stopTurn cancels unreceived/not_received turn ops into durable tombstones instead of deadlocking in stopping', async (t) => {
  const { agent } = setup(t);
  const brokerDir = mkdtempSync(join(tmpdir(), 'anywhere-broker-stop-'));
  const brokerJournal = new Journal(join(brokerDir, 'broker.sqlite'));
  const broker = new Broker(brokerJournal, grant);
  t.after(() => {
    broker.close();
    brokerJournal.close();
    rmSync(brokerDir, { recursive: true });
  });

  const rpc = {
    epoch: 1,
    on() {},
    close() {},
    async request(method: string, params: any) {
      return agent.handle(method, params, 1);
    },
  };
  broker.rpc = rpc;
  broker.phase = 'ready';

  const r = request();
  const params = {
    sessionId: 'session',
    turnId: 'turn',
    turnEpoch: 1,
    toolCallId: r.request.toolCallId,
    args: r.request.args,
    expiresAt: r.request.expiresAt,
  };
  const op = broker.prepare(params);
  // Simulate a disconnected dispatch where sync later confirms the device never received the op.
  await broker.synchronize();
  assert.equal(broker.get(op.operationId).state, 'not_received');
  assert.deepEqual(
    broker.blockers('workspace').map((o) => o.operationId),
    [op.operationId],
  );

  await broker.control('stopTurn', paramsForTurn());
  await broker.synchronize();

  const settled = broker.get(op.operationId);
  assert.equal(settled.state, 'cancelled');
  assert.equal(settled.starts, 0);
  assert.equal(settled.cancelConfirmed, true);
  assert.equal((await broker.control('session', paramsForTurn())).status, 'stopped');
  await broker.control('ackResult', { operationId: op.operationId, digest: settled.resultDigest, stage: 'consumed' });
  assert.deepEqual(broker.blockers('workspace'), []);

  // Also verify self-healing for a legacy stopped turn (stopConfirmed=true, op.cancelId=null, state=not_received).
  const r2 = request();
  const turn2Scope = { ...r2.request.scope, turnId: 'turn-legacy' };
  const op2: OperationRecord = {
    operationId: id(),
    requestHash: hash({ ...r2.request, scope: turn2Scope }),
    request: { ...r2.request, scope: turn2Scope },
    taskId: null,
    state: 'not_received',
    result: null,
    reason: null,
    pid: null,
    starts: 0,
    lastSeq: 0,
    receivedSeq: 0,
    gaps: [],
    cancelId: null,
    cancelConfirmed: false,
    delivery: 'pending',
  };
  brokerJournal.put('turns', turnKey(turn2Scope), {
    scope: turn2Scope,
    stopped: true,
    reasoning: 'running',
    cancelId: 'legacy-cancel',
    stopConfirmed: true,
  });
  brokerJournal.put('ops', op2.operationId, op2);

  await broker.synchronize();
  assert.equal(broker.get(op2.operationId).state, 'cancelled');
  assert.equal(broker.get(op2.operationId).cancelConfirmed, true);
  assert.equal(
    (await broker.control('session', { sessionId: 'session', turnId: 'turn-legacy', turnEpoch: 1 })).status,
    'stopped',
  );
});

test('stopTurn preserves unknown ops requiring local operator review', async (t) => {
  const { journal } = setup(t);
  const broker = new Broker(journal, grant);
  t.after(() => broker.close());
  broker.phase = 'ready';

  const r = request();
  const op = broker.prepare({
    sessionId: 'session',
    turnId: 'turn',
    turnEpoch: 1,
    toolCallId: r.request.toolCallId,
    args: r.request.args,
    expiresAt: r.request.expiresAt,
  });
  broker.merge({
    ...op,
    taskId: id(),
    state: 'unknown',
    reason: 'agent_restart_requires_review',
    result: null,
    lastSeq: 0,
    starts: 1,
  });

  await broker.control('stopTurn', paramsForTurn());
  const current = broker.get(op.operationId);
  assert.equal(current.state, 'unknown');
  assert.equal(current.cancelId, null);
});

test('LocalAgent batches streaming output writes while flushing synchronously before reads and completion', async (t) => {
  const { agent, journal } = setup(t, { outputFlushMs: 50 });
  const r = request({ steps: 1, intervalMs: 100, bytesPerStep: 10 });
  // Manually register a running op so we can drive bursty output deterministically.
  journal.put('ops', r.operationId, {
    ...r,
    taskId: id(),
    state: 'running',
    lastSeq: 0,
    result: null,
    pid: null,
    starts: 1,
    reason: null,
    cancelId: null,
    acknowledgedSeq: 0,
  });
  let txCount = 0;
  let changedEvents = 0;
  const origTx = journal.tx.bind(journal);
  journal.tx = (<T>(fn: () => T) => {
    txCount++;
    return origTx(fn);
  }) as typeof journal.tx;
  agent.on('changed', () => {
    changedEvents++;
  });

  for (let i = 0; i < 40; i++) {
    agent.output(r.operationId, 'stdout', `line-${i}\n`);
  }
  // Small lines coalesce into <= 2048B rows and stay buffered until flush/read (0 synchronous fsyncs during burst).
  assert.equal(txCount, 0);
  assert.equal(changedEvents, 0);

  // Reading output via handle('output') flushes synchronously in one single tx.
  const out = agent.handle('output', { ...r, afterSeq: 0 }, 1);
  assert.equal(txCount, 1);
  assert.equal(changedEvents, 1);
  const combined = out.rows.map((row: any) => row.data).join('');
  assert.ok(combined.startsWith('line-0\n'));
  assert.ok(combined.endsWith('line-39\n'));
  assert.equal(out.rows.length, 1);

  // Large burst (>= 16 KiB) auto-flushes immediately without waiting for timer.
  for (let i = 0; i < 10; i++) {
    agent.output(r.operationId, 'stdout', 'X'.repeat(2048));
  }
  assert.ok(txCount >= 2);
  const after = agent.handle('status', r, 1);
  assert.ok(after.lastSeq >= 10);
});
