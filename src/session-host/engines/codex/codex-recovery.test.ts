import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { SessionStore } from '../../store.ts';
import { CodexTurns } from './codex-turns.ts';
import { CodexReplay } from './codex-replay.ts';

test('a tool-heavy replay keeps original intent, recent dialogue and complete call pairs within 96 KiB', () => {
  const history = new CodexReplay();
  history.message(1, 'user', 'first');
  assert.deepEqual(history.items(), [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'first' }] }]);
  for (let i = 1; i <= 579; i++) {
    history.message(i * 2, 'assistant', '中'.repeat(200));
    history.tool(i * 2 + 1, {
      id: String(i), name: 'test', input: { i }, output: '中🙂'.repeat(i === 579 ? 30000 : 600),
    });
  }
  history.tool(1160, { id: 'oversize', name: 'test', input: { a: 'x'.repeat(20000) }, output: 'done' });
  history.message(1161, 'user', 'latest' + '\n"🙂'.repeat(50000) + 'end');
  const items = history.items();
  assert.ok(Buffer.byteLength(JSON.stringify(items)) <= 96 * 1024);
  assert.equal(items[0].role, 'developer');
  assert.equal(items[1].content[0].text, 'first');
  assert.match(items.at(-1).content[0].text, /^latest.*end$/s);
  assert.ok(items.at(-1).content[0].text.isWellFormed());
  assert.equal(items.at(-2).call_id, '579');
  for (const [i, item] of items.entries()) {
    if (item.type === 'function_call') {
      assert.equal(items[i + 1].type, 'function_call_output');
      assert.equal(JSON.parse(item.arguments).i, Number(item.call_id));
    }
    if (item.type === 'function_call_output') assert.equal(items[i - 1].call_id, item.call_id);
  }
});

test('upgrade reuses the legacy thread once, detects later tool changes and recovers on next send after overflow', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-recovery-'));
  const store = new SessionStore(join(dir, 'history.sqlite'));
  const workspaceId = randomUUID();
  const session = store.create({ requestId: randomUUID(), workspaceId, title: 'upgrade' });
  const sid = session.id;
  const current = () => store.session(sid);
  store.put('sessions', sid, { ...session, codexThreadId: 'old', codexToolSet: '["a","b"]' });
  store.append(sid, { type: 'user_message', text: 'first message' });
  store.append(sid, { type: 'tool_call', id: 'call', name: 'a', status: 'running' });
  store.append(sid, { type: 'tool_call', id: 'call', name: 'a', status: 'completed', input: {}, output: 'result' });
  const socket = join(dir, 'codex.sock');
  const requests: any[] = [];
  let error: any = null;
  const server = createServer(sock => {
    const send = msg => sock.write(JSON.stringify(msg) + '\n');
    createInterface({ input: sock }).on('line', line => {
      const { method, params, id } = JSON.parse(line);
      if (id === undefined) return;
      requests.push({ method, params });
      if (method === 'thread/start' || method === 'thread/resume') {
        return send({ id, result: { thread: { id: params.threadId ?? randomUUID() } } });
      }
      if (method === 'turn/start' || method === 'thread/compact/start') {
        const threadId = params.threadId, turnId = randomUUID();
        send({ id, result: { turn: { id: turnId } } });
        if (!error && method === 'turn/start') send({ method: 'item/completed', params: {
          threadId, turnId, item: { type: 'agentMessage', id: randomUUID(), text: 'ok' },
        } });
        return send({ method: 'turn/completed', params: {
          threadId, turn: { id: turnId, status: error ? 'failed' : 'completed', error },
        } });
      }
      send({ id, result: {} });
    });
  });
  await new Promise<void>(resolve => server.listen(socket, resolve));
  t.after(() => { server.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  const codex = new CodexTurns({
    store, session: current, workspaces: new Map(), emit() {}, delta() {}, async closeHost() {},
  }, socket, dir);
  const tools = ['b', 'a'].map(name => ({ name, description: name, inputSchema: { type: 'object' } }));
  codex.workspaceTools = async () => tools;
  async function run(text: string) {
    requests.length = 0;
    const id = randomUUID();
    const turn = {
      id, sessionId: sid, workspaceId, text, historyBefore: current().lastSeq, engine: 'codex',
      calls: [], state: 'preparing', binding: { turnId: id, turnEpoch: 1 },
    };
    store.append(sid, { type: 'user_message', text });
    store.put('sessions', sid, { ...current(), activeTurnId: id });
    store.put('turns', id, turn);
    await codex.run(turn);
    assert.equal(requests.filter(r => r.method === 'turn/start').length, 1);
    return store.get('turns', id);
  }
  const threads = () => requests.filter(r => r.method.startsWith('thread/')).map(r => r.method);
  assert.equal((await run('one')).state, 'succeeded');
  assert.deepEqual(threads(), ['thread/resume']);
  assert.equal(current().codexThreadId, 'old');
  assert.match(current().codexToolSet, /^[0-9a-f]{64}$/);
  tools.reverse();
  await run('two');
  assert.deepEqual(threads(), ['thread/resume']);
  tools[0].inputSchema = { type: 'string' };
  await run('three');
  assert.deepEqual(threads(), ['thread/start', 'thread/inject_items']);
  const items = requests.find(r => r.method === 'thread/inject_items').params.items;
  assert.deepEqual(items.map(i => i.type), ['message', 'function_call', 'function_call_output', 'message', 'message', 'message', 'message']);
  assert.equal(items[0].content[0].text, 'first message');
  assert.ok(!JSON.stringify(items).includes('three'));
  const before = current().codexThreadId;
  error = { codexErrorInfo: 'contextWindowExceeded', message: 'internal error text' };
  const failed = await run('four');
  assert.equal(failed.error, 'CODEX_CONTEXT_WINDOW_EXCEEDED');
  assert.equal(current().codexContextExceeded, true);
  assert.deepEqual(threads(), ['thread/resume']);
  const label = store.page(sid, failed.endedSeq - 1).events[0].event.error;
  assert.match(label, /上下文已满/);
  assert.doesNotMatch(label, /internal/);
  error = null;
  assert.equal((await run('five')).state, 'succeeded');
  assert.deepEqual(threads(), ['thread/start', 'thread/inject_items']);
  assert.notEqual(current().codexThreadId, before);
  assert.equal(current().codexContextExceeded, undefined);
  error = { codexErrorInfo: 'usageLimitExceeded', message: 'Rate limit exceeded' };
  assert.equal((await run('six')).error, 'CODEX_TURN_INCOMPLETE');
  assert.equal(current().codexContextExceeded, undefined);
  error = { message: "Error running remote compact task: Codex ran out of room in the model's context window." };
  await assert.rejects(codex.compact(current()), /CODEX_CONTEXT_WINDOW_EXCEEDED/);
  assert.equal(current().codexContextExceeded, true);
  error = null;
  await codex.compact(current());
  assert.equal(current().codexContextExceeded, undefined);
  store.put('sessions', sid, { ...current(), codexToolSet: '["a"]' });
  await run('seven');
  assert.deepEqual(threads(), ['thread/start', 'thread/inject_items']);
});
