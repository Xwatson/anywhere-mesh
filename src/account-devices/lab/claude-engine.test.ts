import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { grantFor } from '../../execution/grants.ts';
import { SessionHost } from '../../session-host/runtime.ts';
import { ClaudeTurns, normalizeClaudeQuota } from '../../session-host/claude-turns.ts';
import { NdjsonFramer } from '../../session-host/transport/ndjson-framer.ts';
import { WorkspaceExecutor } from '../../workspace/executor.ts';

async function waitFor<T>(
  pred: () => Promise<T | null | undefined | false> | T | null | undefined | false,
  timeoutMs = 5000,
  stepMs = 20,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await pred();
    if (val) return val;
    await delay(stepMs);
  }
  throw Error('WAIT_FOR_TIMEOUT');
}

function postMcpOverUnixSocket(socketPath: string, token: string, payload: unknown): Promise<any> {
  const raw = JSON.stringify(payload);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath,
        path: '/mcp',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(raw),
          Authorization: 'Bearer ' + token,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          } catch (err) {
            reject(err);
          }
        });
      },
    );
    req.on('error', reject);
    req.end(raw);
  });
}

test('normalizeClaudeQuota parses 5h/7d windows and fallback summary cleanly', () => {
  const parsed = normalizeClaudeQuota({
    plan: 'Max',
    five_hour: { utilization: 0.42, resets_at: '2026-12-12T18:00:00Z' },
    seven_day: { utilization: 0.15, resets_at: '2026-12-19T00:00:00Z' },
  });
  assert.equal(parsed.engine, 'claude');
  assert.equal(parsed.status, 'ok');
  assert.equal(parsed.plan, 'Max');
  assert.equal(parsed.groups.length, 1);
  assert.equal(parsed.groups[0].windows[0].usedPercent, 42);
  assert.equal(parsed.groups[0].windows[1].remainingPercent, 85);
});

test('ClaudeTurns end-to-end: stream deltas, MCP workspace tool, Bash hard-deny, live AskUserQuestion, --resume, compact, interrupt & autonomous', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'anywhere-claude-e2e-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const wsId = randomUUID();
  const deviceId = randomUUID();
  const grant = grantFor({ accountId: '1', deviceId, workspaceId: wsId }, 'execute', 1);

  const host = new SessionHost({
    stateDir: dir,
    accountId: '1',
    requireDeviceBinding: true,
    workspaces: [{ id: wsId, label: 'claude-repo', brokerDir: join(dir, 'broker'), grant }],
    launchLimiterOptions: { minDelayMs: 0, maxDelayMs: 0 },
    autoResume: { enabled: true, delayMs: 20, autonomousMaxAttempts: 5, autoCompactThreshold: 0.99 },
  });

  // Mock workspace broker & executor for deterministic MCP tool execution.
  const executedTools: { name: string; args: any }[] = [];
  host.broker = async (_w, method) => {
    if (method === 'workspace') {
      return {
        phase: 'ready',
        confirmed: true,
        label: 'claude-repo',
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
  host.host = async (turn: any) => {
    const fakeExecutor = {
      async issue(callId: string, name: string, args: any) {
        return { operationId: `op-${callId}`, ticket: `ticket-${callId}`, name, args };
      },
      async consumeAfterPersist() {},
      async status() { return null; },
      async recover() { return null; },
      async output() { return { rows: [], nextSeq: 0 }; },
    };
    const fakeClient = {
      async callTool({ name, arguments: args, _meta }: any) {
        executedTools.push({ name, args });
        const callId = String(_meta?.['anywhere/callTicket'] ?? '').replace(/^ticket-/, '');
        return {
          isError: false,
          content: [{ type: 'text', text: `READ_OK:${args?.path ?? ''}` }],
          structuredContent: {
            workspaceId: turn.workspaceId,
            task: {
              operationId: `op-${callId}`,
              state: 'succeeded',
              resultReady: true,
              resultDigest: 'digest-ok',
              receivedSeq: 0,
            },
            result: {
              fileVersions: [{ path: args?.path ?? 'README.md', revision: 'file-v1:' + 'a'.repeat(64) }],
            },
          },
        };
      },
      async close() {},
    };
    return { client: fakeClient as any, executor: fakeExecutor as unknown as WorkspaceExecutor };
  };
  t.after(() => host.close());

  const observedLaunches: any[] = [];
  const observedControlReplies: Record<string, any> = {};
  let scenario = 'full_turn';
  let interruptCount = 0;

  const claudeSock = join(dir, 'claude.sock');
  const server = createNetServer((sock) => {
    sock.on('error', () => {});
    const send = (obj: unknown) => {
      if (!sock.destroyed) sock.write(JSON.stringify(obj) + '\n');
    };
    let launched: any = null;
    const pendingControlWaiters = new Map<string, (resp: any) => void>();

    const sendControlReq = (subtype: string, payload: Record<string, unknown>): Promise<any> => {
      const reqId = `srv-${randomUUID().slice(0, 8)}`;
      return new Promise((resolve) => {
        pendingControlWaiters.set(reqId, resolve);
        send({ type: 'control_request', request_id: reqId, request: { subtype, ...payload } });
      });
    };

    const framer = new NdjsonFramer({
      onLine: (line) => {
        const m = JSON.parse(line);
        if (m.method === 'anywhere/launch') {
          launched = m.params;
          observedLaunches.push(launched);
          return;
        }
        if (m.method === 'anywhere/quota') {
          send({
            jsonrpc: '2.0',
            id: m.id,
            result: { plan: 'Pro', five_hour: { utilization: 0.25 } },
          });
          return;
        }
        if (m.type === 'control_response' && m.response?.request_id) {
          const waiter = pendingControlWaiters.get(m.response.request_id);
          if (waiter) {
            pendingControlWaiters.delete(m.response.request_id);
            waiter(m.response);
          }
          return;
        }
        if (m.type === 'control_request') {
          if (m.request?.subtype === 'initialize') {
            send({
              type: 'control_response',
              response: {
                subtype: 'success',
                request_id: m.request_id,
                response: {
                  models: [
                    { value: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6', supportedEffortLevels: ['low', 'medium', 'high', 'max'], isDefault: true },
                  ],
                },
              },
            });
            return;
          }
          if (m.request?.subtype === 'interrupt') {
            interruptCount++;
            send({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {} } });
            send({
              type: 'result',
              subtype: 'error_during_execution',
              is_error: true,
              session_id: launched?.resumeSessionId || 'claude-sess-1',
              result: 'Interrupted',
            });
            return;
          }
          if (m.request?.subtype === 'get_context_usage') {
            send({
              type: 'control_response',
              response: { subtype: 'success', request_id: m.request_id, response: { totalTokens: 12000, maxTokens: 200000 } },
            });
            return;
          }
          return;
        }

        if (m.type === 'user') {
          const sid = launched?.resumeSessionId || 'claude-sess-1';
          const userContent = Array.isArray(m.message?.content)
            ? m.message.content.map((c: any) => c.text || '').join('\n')
            : String(m.message?.content ?? '');

          send({ type: 'system', subtype: 'init', session_id: sid, model: 'claude-sonnet-4-6', tools: ['AskUserQuestion'] });

          if (userContent.trim() === '/compact') {
            send({
              type: 'stream_event',
              session_id: sid,
              event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Compacted summary.' } },
            });
            send({
              type: 'result',
              subtype: 'success',
              is_error: false,
              session_id: sid,
              result: 'Compacted summary.',
              duration_ms: 40,
            });
            return;
          }

          if (scenario === 'interrupt_turn') {
            send({
              type: 'stream_event',
              session_id: sid,
              event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '正在执行长任务...' } },
            });
            return; // wait for interrupt control_request
          }

          if (scenario === 'autonomous_step1') {
            scenario = 'autonomous_step2';
            void (async () => {
              const mcpEnv = launched.mcpConfig.mcpServers.anywhere_workspace.env;
              await postMcpOverUnixSocket(mcpEnv.ANYWHERE_MCP_SOCKET, mcpEnv.ANYWHERE_MCP_TOKEN, {
                method: 'tools/call',
                params: { name: 'workspace_read_file', arguments: { path: 'plan.md', offset: 0, length: 20 } },
              });
              send({
                type: 'stream_event',
                session_id: sid,
                event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '第一阶段已完成，继续推进。' } },
              });
              send({
                type: 'result',
                subtype: 'success',
                is_error: false,
                session_id: sid,
                result: '第一阶段已完成，继续推进。',
                usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 20 },
              });
            })();
            return;
          }

          if (scenario === 'autonomous_step2') {
            send({
              type: 'stream_event',
              session_id: sid,
              event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '全部阶段已完成并验证。\n[AUTONOMOUS_DONE]' } },
            });
            send({
              type: 'result',
              subtype: 'success',
              is_error: false,
              session_id: sid,
              result: '全部阶段已完成并验证。\n[AUTONOMOUS_DONE]',
              usage: { input_tokens: 120, output_tokens: 40, cache_read_input_tokens: 30 },
            });
            return;
          }

          if (scenario === 'resume_turn') {
            send({
              type: 'stream_event',
              session_id: sid,
              event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: `续接成功 (${sid})` } },
            });
            send({
              type: 'result',
              subtype: 'success',
              is_error: false,
              session_id: sid,
              result: `续接成功 (${sid})`,
            });
            return;
          }

          // Default scenario: full_turn
          void (async () => {
            // 1. Stream thinking delta (matches real Anthropic/Claude stream_event schema)
            send({
              type: 'stream_event',
              session_id: sid,
              event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: '先检查工作区并提问。' } },
            });

            // 2. Attempt illegal built-in Bash tool -> MUST be hard-denied by can_use_tool!
            const bashResp = await sendControlReq('can_use_tool', {
              tool_name: 'Bash',
              tool_use_id: 'tu-bash-1',
              input: { command: 'rm -rf /' },
            });
            observedControlReplies.bash = bashResp.response;

            // 3. Request allowed MCP workspace tool -> MUST be allowed, then invoke MCP bridge!
            const mcpResp = await sendControlReq('can_use_tool', {
              tool_name: 'mcp__anywhere_workspace__workspace_read_file',
              tool_use_id: 'tu-mcp-1',
              input: { path: 'README.md', offset: 0, length: 50 },
            });
            observedControlReplies.mcp = mcpResp.response;

            const mcpEnv = launched.mcpConfig.mcpServers.anywhere_workspace.env;
            const listRes = await postMcpOverUnixSocket(mcpEnv.ANYWHERE_MCP_SOCKET, mcpEnv.ANYWHERE_MCP_TOKEN, {
              method: 'tools/list',
              params: {},
            });
            observedControlReplies.mcpToolsCount = listRes.result.tools.length;

            const callRes = await postMcpOverUnixSocket(mcpEnv.ANYWHERE_MCP_SOCKET, mcpEnv.ANYWHERE_MCP_TOKEN, {
              method: 'tools/call',
              params: { name: 'workspace_read_file', arguments: { path: 'README.md', offset: 0, length: 50 } },
            });
            const fileOut = callRes.result.content[0].text;

            // 4. Ask live single-turn question via AskUserQuestion
            const askResp = await sendControlReq('can_use_tool', {
              tool_name: 'AskUserQuestion',
              tool_use_id: 'tu-ask-1',
              input: {
                questions: [
                  {
                    header: '部署环境',
                    question: '目标部署到哪个环境？',
                    multiSelect: false,
                    options: [{ label: 'Staging' }, { label: 'Production' }],
                  },
                ],
              },
            });
            observedControlReplies.ask = askResp.response;
            const pickedEnv = askResp.response?.updatedInput?.answers?.['目标部署到哪个环境？'] ?? 'unknown';

            // 5. Stream final answer & emit result with modelUsage
            const finalReply = `读取结果=${fileOut}，已选择环境=${pickedEnv}，文件参考 [README.md](file:///var/lib/anywhere-wan-claude/README.md)`;
            send({
              type: 'stream_event',
              session_id: sid,
              event: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: finalReply } },
            });
            send({
              type: 'result',
              subtype: 'success',
              is_error: false,
              session_id: sid,
              result: finalReply,
              duration_ms: 150,
              usage: { input_tokens: 500, output_tokens: 120, cache_read_input_tokens: 300, cache_creation_input_tokens: 50 },
              modelUsage: {
                'claude-sonnet-4-6': {
                  inputTokens: 500,
                  outputTokens: 120,
                  cacheReadInputTokens: 300,
                  cacheCreationInputTokens: 50,
                  contextWindow: 200000,
                },
              },
            });
          })();
        }
      },
    });
    framer.attach(sock);
  });

  await new Promise<void>((r) => server.listen(claudeSock, r));
  t.after(() => server.close());

  host.claude = new ClaudeTurns(host, claudeSock, dir, { mcpDir: dir });

  // Verify quota query
  const quota = await host.claude.readQuota();
  assert.equal(quota.engine, 'claude');
  assert.equal(quota.status, 'ok');
  assert.equal(quota.plan, 'Pro');

  // === Scenario 1: full turn (MCP tool + Bash deny + live AskUserQuestion + streaming + placeholder link strip) ===
  const session = host.create({
    requestId: randomUUID(),
    workspaceId: wsId,
    title: 'Claude E2E',
    options: { agent: 'claude', model: 'claude-sonnet-4-6', effort: 'high' },
  });
  await host.send(session.id, { requestId: randomUUID(), text: '帮我读 README 并确认部署环境' });

  const promptRow = await waitFor(() =>
    host.store.page(session.id, 0).events.find((r) => r.event.type === 'question_prompt'),
  );
  assert.equal(promptRow.event.engine, 'claude');
  assert.equal(promptRow.event.mode, 'live');
  const waitingSession = host.sessions().find((s) => s.id === session.id);
  assert.equal(waitingSession.activeTurn.state, 'waiting_input');

  const ansRes = await host.answerQuestion(session.id, {
    requestId: randomUUID(),
    questionId: promptRow.event.id,
    answers: { [promptRow.event.questions[0].id]: ['Staging'] },
  });
  assert.equal(ansRes.mode, 'live');

  const end1 = await waitFor(() =>
    host.store.page(session.id, 0).events.find((r) => r.event.type === 'turn_end'),
  );
  assert.equal(end1.event.ok, true);
  assert.equal(end1.event.engine, 'claude');
  assert.equal(observedControlReplies.bash.behavior, 'deny');
  assert.equal(observedControlReplies.mcp.behavior, 'allow');
  assert.equal(observedControlReplies.ask.behavior, 'allow');
  assert.equal(observedControlReplies.ask.updatedInput.answers['目标部署到哪个环境？'], 'Staging');
  assert.ok(observedControlReplies.mcpToolsCount > 0);
  assert.equal(executedTools[0]!.name, 'workspace_read_file');

  const events1 = host.store.page(session.id, 0).events;
  const thinking1 = events1.find((r) => r.event.type === 'thinking');
  assert.ok(thinking1?.event.text.includes('先检查工作区'));
  const text1 = events1.filter((r) => r.event.type === 'assistant_text').map((r) => r.event.text).join('');
  assert.ok(text1.includes('READ_OK:README.md'));
  assert.ok(text1.includes('已选择环境=Staging'));
  assert.ok(text1.includes('[README.md](README.md)'), 'placeholder /var/lib/anywhere-wan-claude should be stripped');
  assert.equal(host.session(session.id).claudeSessionId, 'claude-sess-1');
  assert.equal(host.session(session.id).contextUsage.window, 200000);

  // === Scenario 2: --resume continuation ===
  scenario = 'resume_turn';
  const seq2 = host.session(session.id).lastSeq;
  await host.send(session.id, { requestId: randomUUID(), text: '第二轮继续' });
  const end2 = await waitFor(() =>
    host.store.page(session.id, seq2).events.find((r) => r.event.type === 'turn_end'),
  );
  assert.equal(end2.event.ok, true);
  assert.equal(observedLaunches[1].resumeSessionId, 'claude-sess-1');
  assert.ok(observedLaunches[1].disallowedTools.includes('Bash'));

  // === Scenario 3: compactSession ===
  const compactRes = await host.compactSession(session.id);
  assert.equal(compactRes.ok, true);
  assert.equal(compactRes.engine, 'claude');
  assert.equal(compactRes.after.used, 12000);

  // === Scenario 4: stop / interrupt ===
  scenario = 'interrupt_turn';
  const seq4 = host.session(session.id).lastSeq;
  const send4 = await host.send(session.id, { requestId: randomUUID(), text: '执行长任务' });
  await waitFor(() => host.claude.active.has(send4.turnId));
  await delay(40);
  await host.stop(session.id, { requestId: randomUUID(), turnId: send4.turnId });
  const end4 = await waitFor(() =>
    host.store.page(session.id, seq4).events.find((r) => r.event.type === 'turn_end'),
  );
  assert.equal(end4.event.ok, false);
  assert.equal(interruptCount, 1);

  // === Scenario 5: autonomous auto-continue & [AUTONOMOUS_DONE] termination ===
  const autoSession = host.create({
    requestId: randomUUID(),
    workspaceId: wsId,
    title: 'Claude Autonomous',
    options: { agent: 'claude', autonomous: true },
  });
  scenario = 'autonomous_step1';
  await host.send(autoSession.id, { requestId: randomUUID(), text: '自动完成两阶段任务' });

  const allAutoEvents = await waitFor(() => {
    const evs = host.store.page(autoSession.id, 0).events;
    const ends = evs.filter((r) => r.event.type === 'turn_end');
    return ends.length >= 2 ? evs : null;
  }, 6000);
  assert.ok(allAutoEvents.some((r) => r.event.type === 'turn_notice' && r.event.code === 'auto_continue'));
  const finalAutoText = allAutoEvents
    .filter((r) => r.event.type === 'assistant_text')
    .map((r) => r.event.text)
    .join('\n');
  assert.ok(finalAutoText.includes('全部阶段已完成并验证'));
  assert.ok(!finalAutoText.includes('[AUTONOMOUS_DONE]'));
});
