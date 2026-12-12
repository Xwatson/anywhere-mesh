import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { grantFor } from '../../../execution/grants.ts';
import { SessionHost } from '../../runtime.ts';
import { AntigravityTurns } from '../../antigravity-turns.ts';
import {
  ANTIGRAVITY_ACP_DIALECT,
  escapeAntigravityPromptText,
  isAntigravitySessionLostText,
} from './dialects/antigravity-dialect.ts';
import { NdjsonFramer } from '../../transport/ndjson-framer.ts';
import { isRe2SafePattern, normalizeMcpToolForStrictSchema } from '../../transport/mcp-bridge-server.ts';

async function waitFor<T>(pred: () => Promise<T | null | undefined | false> | T | null | undefined | false, timeoutMs = 5000, stepMs = 20): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await pred();
    if (val) return val;
    await delay(stepMs);
  }
  throw Error('WAIT_FOR_TIMEOUT');
}

test('escapeAntigravityPromptText protects non-command /word tokens while keeping paths, URLs, code fences, and /compact', () => {
  const input = [
    '请检查 /status 接口和 /api 路由，但保留 /usr/local/bin/node 以及 https://example.com/health。',
    '/compact',
    '```sh',
    'echo /status',
    '```',
  ].join('\n');

  const out = escapeAntigravityPromptText(input);
  const lines = out.split('\n');
  assert.ok(lines[0]!.includes('/\u200Bstatus'), lines[0]);
  assert.ok(lines[0]!.includes('/\u200Bapi'), lines[0]);
  assert.ok(lines[0]!.includes('/usr/local/bin/node'), lines[0]);
  assert.ok(!lines[0]!.includes('/\u200Busr'), lines[0]);
  assert.ok(lines[0]!.includes('https://example.com/health'), lines[0]);
  assert.equal(lines[1], '/compact');
  assert.equal(lines[3], 'echo /status');
});

test('normalizeMcpToolForStrictSchema fills missing array items and strips Go-RE2 incompatible patterns', () => {
  assert.equal(isRe2SafePattern('^[a-z0-9_-]+$'), true);
  assert.equal(isRe2SafePattern('^(?!admin).*$'), false);
  assert.equal(isRe2SafePattern('([a-z]+)\\1'), false);

  const normalized = normalizeMcpToolForStrictSchema({
    name: 'demo_tool',
    description: 'demo',
    inputSchema: {
      type: 'object',
      properties: {
        tags: { type: 'array' },
        safe: { type: 'string', pattern: '^[a-z]+$' },
        lookahead: { type: 'string', pattern: '^(?!foo).+$' },
      },
      patternProperties: {
        '^ok_': { type: 'string' },
        '^(?=bad)': { type: 'string' },
      },
    },
  });

  assert.deepEqual(normalized.inputSchema.properties.tags.items, { type: 'string' });
  assert.equal(normalized.inputSchema.properties.safe.pattern, '^[a-z]+$');
  assert.equal(normalized.inputSchema.properties.lookahead.pattern, undefined);
  assert.ok(normalized.inputSchema.patternProperties['^ok_']);
  assert.equal(normalized.inputSchema.patternProperties['^(?=bad)'], undefined);
});

test('isAntigravitySessionLostText detects corrupted thought signatures and rebuild failures', () => {
  assert.equal(isAntigravitySessionLostText('Corrupted thought signature in history'), true);
  assert.equal(isAntigravitySessionLostText('Failed to rebuild agent: missing checkpoint'), true);
  assert.equal(isAntigravitySessionLostText('Session not found: agy-123', 'agy-123'), true);
  assert.equal(isAntigravitySessionLostText('Normal response text'), false);
});

test('AntigravityTurns supports live ACP form elicitation within a single turn', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'anywhere-agy-elicit-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const wsId = randomUUID();
  const deviceId = randomUUID();
  const grant = grantFor({ accountId: '1', deviceId, workspaceId: wsId }, 'execute', 1);
  const host = new SessionHost({
    stateDir: dir,
    accountId: '1',
    requireDeviceBinding: true,
    workspaces: [{ id: wsId, label: 'repo', brokerDir: join(dir, 'broker'), grant }],
    launchLimiterOptions: { minDelayMs: 0, maxDelayMs: 0 },
  });
  host.broker = async (_w, method) =>
    method === 'workspace'
      ? { phase: 'ready', confirmed: true, label: 'repo', grant, blockers: [], unknownOperations: [], activeOperations: [], sandbox: { network: true, readOnly: false } }
      : { ok: true };
  host.preloadProjectDocs = async () => [];
  t.after(() => host.close());

  let observedCaps: any = null;
  let observedElicitationReply: any = null;
  const agySock = join(dir, 'agy.sock');
  const server = createNetServer((sock) => {
    sock.on('error', () => {});
    const send = (obj: unknown) => { if (!sock.destroyed) sock.write(JSON.stringify({ jsonrpc: '2.0', ...(obj as any) }) + '\n'); };
    let sid: string | null = null;
    let promptReqId: number | null = null;

    const framer = new NdjsonFramer({
      onLine: (line) => {
        const m = JSON.parse(line);
        if (m.method === 'initialize') {
          observedCaps = m.params?.clientCapabilities;
          send({ id: m.id, result: { protocolVersion: 1 } });
          return;
        }
        if (m.method === 'session/new') {
          sid = 'agy-elicit-1';
          send({ id: m.id, result: { sessionId: sid, models: { currentModelId: 'gemini-4-neon-high', availableModels: [] } } });
          return;
        }
        if (m.method === 'session/prompt') {
          promptReqId = m.id;
          // Ask a live form elicitation question mid-turn.
          send({
            id: 9001,
            method: 'elicitation/create',
            params: {
              sessionId: sid,
              mode: 'form',
              message: 'The agent has a question.',
              requestedSchema: {
                type: 'object',
                required: ['framework'],
                properties: {
                  framework: {
                    type: 'string',
                    title: '选择测试框架',
                    oneOf: [
                      { const: 'node', title: 'node:test' },
                      { const: 'vitest', title: 'Vitest' },
                    ],
                    default: 'node',
                  },
                },
              },
            },
          });
          return;
        }
        if (m.id === 9001 && m.result) {
          observedElicitationReply = m.result;
          const chosen = m.result?.content?.framework ?? 'none';
          send({
            method: 'session/update',
            params: {
              sessionId: sid,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `已按选择使用 ${chosen} 完成单回合响应。` } },
            },
          });
          send({ id: promptReqId, result: { stopReason: 'end_turn' } });
        }
      },
    });
    framer.attach(sock);
  });
  await new Promise<void>((r) => server.listen(agySock, r));
  t.after(() => server.close());

  host.antigravity = new AntigravityTurns(host, agySock, dir, { mcpDir: dir, dialect: ANTIGRAVITY_ACP_DIALECT });
  const session = host.create({ requestId: randomUUID(), workspaceId: wsId, title: 'elicit-test', options: { agent: 'antigravity' } });
  await host.send(session.id, { requestId: randomUUID(), text: '帮我选测试框架' });

  const promptRow = await waitFor(() =>
    host.store.page(session.id, 0).events.find((r) => r.event.type === 'question_prompt'),
  );
  assert.equal(promptRow.event.mode, 'live');
  assert.equal(promptRow.event.questions.length, 1);
  assert.equal(promptRow.event.questions[0].id, 'framework');

  const liveSession = host.sessions().find((s) => s.id === session.id);
  assert.equal(liveSession.activeTurn.state, 'waiting_input');
  assert.equal(liveSession.activeTurn.waitingForInput, true);

  const ansRes = await host.answerQuestion(session.id, {
    requestId: randomUUID(),
    questionId: promptRow.event.id,
    answers: { framework: ['node:test'] },
  });
  assert.equal(ansRes.mode, 'live');

  const endRow = await waitFor(() =>
    host.store.page(session.id, 0).events.find((r) => r.event.type === 'turn_end'),
  );
  assert.equal(endRow.event.ok, true);
  assert.deepEqual(observedCaps, { elicitation: { form: {} } });
  assert.deepEqual(observedElicitationReply, { action: 'accept', content: { framework: 'node' } });

  const assistantText = host.store.page(session.id, 0).events
    .filter((r) => r.event.type === 'assistant_text')
    .map((r) => r.event.text)
    .join('');
  assert.match(assistantText, /使用 node 完成单回合响应/);
});

test('AntigravityTurns auto-recovers from Corrupted thought signature by clearing poisoned agySessionId and rebuilding', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'anywhere-agy-recover-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const wsId = randomUUID();
  const deviceId = randomUUID();
  const grant = grantFor({ accountId: '1', deviceId, workspaceId: wsId }, 'execute', 1);
  const host = new SessionHost({
    stateDir: dir,
    accountId: '1',
    requireDeviceBinding: true,
    workspaces: [{ id: wsId, label: 'repo', brokerDir: join(dir, 'broker'), grant }],
    launchLimiterOptions: { minDelayMs: 0, maxDelayMs: 0 },
  });
  host.broker = async (_w, method) =>
    method === 'workspace'
      ? { phase: 'ready', confirmed: true, label: 'repo', grant, blockers: [], unknownOperations: [], activeOperations: [], sandbox: { network: true, readOnly: false } }
      : { ok: true };
  host.preloadProjectDocs = async () => [];
  t.after(() => host.close());

  let resumeAttempts = 0;
  let newAttempts = 0;
  const agySock = join(dir, 'agy.sock');
  const server = createNetServer((sock) => {
    sock.on('error', () => {});
    const send = (obj: unknown) => { if (!sock.destroyed) sock.write(JSON.stringify({ jsonrpc: '2.0', ...(obj as any) }) + '\n'); };
    let sid: string | null = null;
    const framer = new NdjsonFramer({
      onLine: (line) => {
        const m = JSON.parse(line);
        if (m.method === 'initialize') { send({ id: m.id, result: { protocolVersion: 1 } }); return; }
        if (m.method === 'session/resume') {
          resumeAttempts++;
          sid = m.params.sessionId;
          send({ id: m.id, error: { code: -32000, message: 'Corrupted thought signature detected in saved session' } });
          return;
        }
        if (m.method === 'session/new') {
          newAttempts++;
          sid = `agy-fresh-${newAttempts}`;
          send({ id: m.id, result: { sessionId: sid, models: { currentModelId: 'gemini-4-neon-high', availableModels: [] } } });
          return;
        }
        if (m.method === 'session/prompt') {
          send({
            method: 'session/update',
            params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `重建成功 (${sid})` } } },
          });
          send({ id: m.id, result: { stopReason: 'end_turn' } });
        }
      },
    });
    framer.attach(sock);
  });
  await new Promise<void>((r) => server.listen(agySock, r));
  t.after(() => server.close());

  host.antigravity = new AntigravityTurns(host, agySock, dir, { mcpDir: dir });
  const session = host.create({ requestId: randomUUID(), workspaceId: wsId, title: 'recover-test', options: { agent: 'antigravity' } });

  // First turn creates agy-fresh-1 and saves agySessionId + agyToolSet.
  await host.send(session.id, { requestId: randomUUID(), text: '第一轮消息' });
  await waitFor(() => host.store.page(session.id, 0).events.find((r) => r.event.type === 'turn_end'));
  assert.equal(host.session(session.id).agySessionId, 'agy-fresh-1');

  // Second turn attempts session/resume -> Corrupted thought signature -> auto-rebuilds as agy-fresh-2!
  const beforeSeq = host.session(session.id).lastSeq;
  await host.send(session.id, { requestId: randomUUID(), text: '第二轮消息' });
  const endRow2 = await waitFor(() =>
    host.store.page(session.id, beforeSeq).events.find((r) => r.event.type === 'turn_end'),
  );
  assert.equal(endRow2.event.ok, true);
  assert.equal(resumeAttempts, 1);
  assert.equal(newAttempts, 2);
  assert.equal(host.session(session.id).agySessionId, 'agy-fresh-2');
});
