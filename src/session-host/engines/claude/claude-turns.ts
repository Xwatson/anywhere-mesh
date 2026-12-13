import { randomUUID } from 'node:crypto';
import { createConnection } from 'node:net';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { browserInstructions, pluginInstructions, projectSkillsInstructions } from '../../../workspace/catalog.ts';
import { buildMemoryInstructions } from '../../memory.ts';
import {
  AUTONOMOUS_INSTRUCTIONS,
  DEFAULT_AUTONOMOUS_TOOL_BUDGET,
  TurnToolGuard,
  boundEventInput,
  hasAutonomousDoneMarker,
  isMutationTool,
  resolveToolBudget,
  stripAutonomousDoneMarker,
} from '../../tool-budget.ts';
import {
  formatQuestionAnswerTranscript,
  formatQuestionPromptTranscript,
  normalizeQuestions,
  normalizeSubmittedAnswers,
} from '../../questions.ts';
import { sanitizeHostPlaceholderLinks } from '../../file-links.ts';
import {
  IMAGE_MIMES,
  McpWorkspaceBridge,
  THINKING_LANGUAGE_INSTRUCTIONS,
  describeAttachments,
} from '../../transport/mcp-bridge-server.ts';
import { NdjsonFramer } from '../../transport/ndjson-framer.ts';
import { ClaudeStreamClient } from './claude-stream-client.ts';
import type { TurnEngine } from '../types.ts';

const MCP_NAME = 'anywhere_workspace';
const MCP_TOOL_PREFIX = `mcp__${MCP_NAME}__`;
const DEFAULT_IDLE_TIMEOUT_MS = 15 * 60 * 1000;
const DEFAULT_MAX_TURN_TIMEOUT_MS = 2 * 60 * 60 * 1000;

export const CLAUDE_DISALLOWED_BUILTIN_TOOLS = Object.freeze([
  'Bash',
  'Edit',
  'Write',
  'Read',
  'Glob',
  'Grep',
  'WebFetch',
  'WebSearch',
  'NotebookEdit',
  'Task',
  'TodoWrite',
  'Agent',
  'Skill',
  'EnterWorktree',
  'ExitWorktree',
  'CronCreate',
  'CronDelete',
  'CronList',
  'ScheduleWakeup',
]);

const DEFAULT_MODELS = {
  models: [
    { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', efforts: ['low', 'medium', 'high', 'max'], defaultEffort: 'high', isDefault: true },
    { id: 'claude-opus-4-6', name: 'Claude Opus 4.6', efforts: ['low', 'medium', 'high', 'max'], defaultEffort: 'high' },
    { id: 'claude-haiku-4-5', name: 'Claude Haiku 4.5', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
  ],
};

function deviceInstructions(hasAttachments: boolean, cwd = ''): string {
  const att = hasAttachments ? ' Use session_read_attachment/session_send_attachment for non-image attachments.' : '';
  const placeholderHint = cwd ? ` (${cwd})` : '';
  return `The project is on a remote device; this host has no project files. Never call built-in local file/shell tools—only use ${MCP_NAME} (${MCP_TOOL_PREFIX}*) tools with relative paths. Tool calls cross a remote link and incur per-call overhead: prefer batching reads with workspace_read_files (up to 5 files at once) and structured tools (workspace_search, workspace_list_directory) inside the workspace, combine related read-only shell checks into fewer compound commands, and avoid repeatedly wrapping commands in interactive login shells (like "zsh -lic" or "bash -lic") unless a required tool is missing from PATH. When a message includes [Local file references], those files/folders already exist at the given absolute paths on the user's remote device—read or process them directly there (use workspace_read_file if inside the workspace, or workspace_run with the given path if outside) instead of asking the user to upload them. When referencing project files in your replies, use workspace-relative markdown links such as [notes.md](docs/notes.md) or [notes.md](docs/notes.md#L10-L20)—never prepend this host's placeholder working directory${placeholderHint} or emit file:// URLs pointing to it. To show generated or workspace images (PNG, JPG, GIF, WebP, SVG) directly to the user, call session_show_image or embed Markdown images ![alt](relative/path.png).${att}`;
}

const turnScope = (t: any) => ({ sessionId: t.sessionId, turnId: t.binding.turnId, turnEpoch: t.binding.turnEpoch });

function formatClaudeInterruptLabel(error: unknown): string {
  if (error === 'CLAUDE_IDLE_TIMEOUT') return 'Claude 回合中断：长时间无响应（CLAUDE_IDLE_TIMEOUT）';
  if (error === 'CLAUDE_MAX_TURN_TIMEOUT') return 'Claude 回合中断：达到单回合最大时长上限（CLAUDE_MAX_TURN_TIMEOUT）';
  if (typeof error === 'string' && /CLAUDE_NOT_FOUND|ENOENT/i.test(error)) {
    return '服务端尚未安装 Claude CLI，请先在服务器安装并登录 claude。';
  }
  return error ? `Claude 回合中断：${error}` : 'Claude 回合中断，请查看工具记录后重新发送。';
}

function normalizeClaudeModels(rawModels: any): any[] {
  if (!Array.isArray(rawModels)) return [];
  const out: any[] = [];
  for (const item of rawModels) {
    if (!item || typeof item !== 'object') continue;
    const id = String(item.value ?? item.id ?? item.model ?? '').trim();
    if (!id) continue;
    const name = String(item.displayName ?? item.name ?? id).trim();
    const efforts = Array.isArray(item.supportedEffortLevels)
      ? item.supportedEffortLevels.filter((e: unknown): e is string => typeof e === 'string')
      : ['low', 'medium', 'high', 'max'];
    out.push({
      id,
      name,
      efforts: efforts.length ? efforts : ['low', 'medium', 'high'],
      defaultEffort: item.defaultEffort ?? 'high',
      isDefault: Boolean(item.isDefault),
    });
  }
  return out;
}

export function normalizeClaudeQuota(raw: any) {
  const container = raw?.data ?? raw?.result ?? raw ?? {};
  const rawSummary =
    typeof container?.rawText === 'string' && container.rawText.trim()
      ? container.rawText.trim().slice(0, 600)
      : typeof raw?.rawText === 'string' && raw.rawText.trim()
        ? raw.rawText.trim().slice(0, 600)
        : null;
  const groups: any[] = [];
  const windows: any[] = [];
  const pushWindow = (id: string, label: string, obj: any) => {
    if (!obj || typeof obj !== 'object') return;
    const util = Number(obj.utilization ?? obj.usedPercent ?? obj.used_percent);
    if (!Number.isFinite(util)) return;
    const pct = util <= 1 && obj.utilization !== undefined && util > 0 ? util * 100 : util;
    const usedPercent = Math.max(0, Math.min(100, Math.round(pct * 10) / 10));
    const remainingPercent = Math.max(0, Math.min(100, Math.round((100 - usedPercent) * 10) / 10));
    const resetsAt = typeof obj.resets_at === 'string' ? Date.parse(obj.resets_at) : (typeof obj.resetsAt === 'number' ? obj.resetsAt : null);
    windows.push({
      id,
      label,
      usedPercent,
      remainingPercent,
      ...(resetsAt && Number.isFinite(resetsAt) ? { resetsAt } : {}),
    });
  };
  pushWindow('five_hour', '5 小时窗口', container.five_hour ?? container.fiveHour);
  pushWindow('seven_day', '7 天窗口', container.seven_day ?? container.sevenDay);
  if (windows.length) groups.push({ id: 'claude', name: 'Claude 订阅额度', windows });
  const plan = typeof container.plan === 'string' ? container.plan : (typeof container.subscriptionType === 'string' ? container.subscriptionType : null);
  return {
    engine: 'claude',
    label: 'Claude',
    status: groups.length || rawSummary ? 'ok' : 'unavailable',
    ...(plan ? { plan } : {}),
    ...(rawSummary ? { rawSummary } : {}),
    groups,
    fetchedAt: Date.now(),
  };
}

function encodeClaudeAskUserAnswers(
  rawInput: Record<string, any>,
  questions: any[],
  answersMap: Record<string, string[]>,
): Record<string, string | string[]> {
  const rawQuestions = Array.isArray(rawInput?.questions) ? rawInput.questions : [];
  const out: Record<string, string | string[]> = {};
  for (let i = 0; i < questions.length; i++) {
    const q = questions[i]!;
    const rawQ = rawQuestions[i] ?? {};
    const providerKey =
      (typeof rawQ.question === 'string' && rawQ.question.trim()) ||
      (typeof rawQ.header === 'string' && rawQ.header.trim()) ||
      q.question ||
      q.id;
    const picked = answersMap[q.id] ?? [];
    if (!picked.length) continue;
    out[providerKey] = q.multiSelect ? picked : picked[0]!;
  }
  return out;
}

export class ClaudeTurns implements TurnEngine {
  readonly name = 'claude' as const;
  host: any;
  db: any;
  socketPath: string;
  cwd: string;
  bridgePath: string;
  nodePath: string;
  mcpDir: string;
  mcpBridge: McpWorkspaceBridge;
  toolBudget: ReturnType<typeof resolveToolBudget>;
  autonomousToolBudget: ReturnType<typeof resolveToolBudget>;
  idleTimeoutMs: number;
  maxTurnTimeoutMs: number;
  active: Map<string, any>;
  pendingQuestions: Map<string, any>;
  modelCache: { models: any[] } | null;
  modelCacheAt: number;

  constructor(
    host: any,
    socketPath: string,
    cwd: string,
    {
      bridgePath,
      nodePath = process.execPath,
      mcpDir,
      toolBudget,
      autonomousToolBudget,
      idleTimeoutMs,
      maxTurnTimeoutMs,
    }: any = {},
  ) {
    this.host = host;
    this.db = host.store;
    this.socketPath = socketPath;
    this.cwd = cwd;
    const defaultBridgeRel = import.meta.url.endsWith('.ts')
      ? '../../../account-devices/wan/agy-mcp-bridge.ts'
      : '../../../account-devices/wan/agy-mcp-bridge.mjs';
    this.bridgePath = bridgePath || fileURLToPath(new URL(defaultBridgeRel, import.meta.url));
    this.nodePath = nodePath;
    this.mcpDir = mcpDir || tmpdir();
    this.mcpBridge = new McpWorkspaceBridge({
      host,
      engineName: 'claude',
      resultsTable: 'claudeResults',
      unsubmittedTable: 'claudeUnsubmitted',
      callIdPrefix: 'claude',
      receiptPrefix: 'claude',
    });
    const hasCustomToolBudget = Boolean(toolBudget && typeof toolBudget === 'object' && Object.keys(toolBudget).length);
    this.toolBudget = resolveToolBudget(toolBudget);
    this.autonomousToolBudget = resolveToolBudget(autonomousToolBudget ?? (hasCustomToolBudget ? toolBudget : DEFAULT_AUTONOMOUS_TOOL_BUDGET));
    this.idleTimeoutMs = Number.isFinite(idleTimeoutMs) && idleTimeoutMs > 0 ? idleTimeoutMs : DEFAULT_IDLE_TIMEOUT_MS;
    this.maxTurnTimeoutMs = Number.isFinite(maxTurnTimeoutMs) && maxTurnTimeoutMs > 0 ? maxTurnTimeoutMs : DEFAULT_MAX_TURN_TIMEOUT_MS;
    this.active = new Map();
    this.pendingQuestions = new Map();
    this.modelCache = null;
    this.modelCacheAt = 0;
  }

  turn(id: string): any { return this.db.get('turns', id); }
  save(id: string, changes: Record<string, any>): void { this.db.put('turns', id, { ...this.turn(id), ...changes }); }
  broker(t: any, method: string, args?: any): Promise<any> { return this.mcpBridge.broker(t, method, args); }
  listTurnCallsWithLegacy(t: any): any[] { return this.mcpBridge.listTurnCallsWithLegacy(t); }
  canCompact(session: any): boolean { return Boolean(session?.claudeSessionId); }

  hasPendingQuestion(questionId: string): boolean {
    return this.pendingQuestions.has(questionId);
  }

  pendingQuestionForTurn(turnId: string) {
    for (const pending of this.pendingQuestions.values()) {
      if (pending.turnId === turnId) return { id: pending.id, questions: pending.questions };
    }
    return null;
  }

  cancelPendingQuestion(turnId: string, { cancelled = true }: { cancelled?: boolean } = {}): void {
    for (const [qid, pending] of [...this.pendingQuestions.entries()]) {
      if (pending.turnId !== turnId) continue;
      this.pendingQuestions.delete(qid);
      if (pending.run) pending.run.pendingQuestionId = null;
      try {
        this.db.append(pending.sessionId, {
          type: 'question_answer',
          id: qid,
          engine: 'claude',
          skipped: true,
          ...(cancelled ? { cancelled: true } : {}),
          answers: Object.fromEntries(pending.questions.map((q: any) => [q.id, []])),
        });
        this.host.emit('events', pending.sessionId);
        this.host.emit('state');
      } catch {}
      pending.resolve({
        behavior: 'deny',
        message: cancelled ? 'Turn cancelled by user.' : 'User skipped question.',
        ...(pending.toolUseId ? { toolUseID: pending.toolUseId } : {}),
      });
    }
  }

  answerQuestion(sessionId: string, questionId: string, rawAnswers: Record<string, any> = {}, skipped = false) {
    const pending = this.pendingQuestions.get(questionId);
    if (!pending || pending.sessionId !== sessionId) throw Error('QUESTION_NOT_FOUND');
    const { answers, displayAnswers } = normalizeSubmittedAnswers(pending.questions, rawAnswers, skipped);
    this.pendingQuestions.delete(questionId);
    if (pending.run) {
      pending.run.pendingQuestionId = null;
      pending.run.touch?.();
    }
    this.db.append(sessionId, {
      type: 'question_answer',
      id: questionId,
      engine: 'claude',
      skipped: Boolean(skipped),
      answers: displayAnswers,
    });
    this.host.emit('events', sessionId);
    this.host.emit('state');
    if (skipped) {
      pending.resolve({
        behavior: 'deny',
        message: 'User skipped the question. Proceed with your best judgement.',
        ...(pending.toolUseId ? { toolUseID: pending.toolUseId } : {}),
      });
    } else {
      const encoded = encodeClaudeAskUserAnswers(pending.rawInput, pending.questions, answers);
      pending.resolve({
        behavior: 'allow',
        updatedInput: { ...pending.rawInput, answers: encoded },
        ...(pending.toolUseId ? { toolUseID: pending.toolUseId } : {}),
      });
    }
    return { ok: true, mode: 'live', sessionId, questionId, skipped: Boolean(skipped) };
  }

  async listModels(): Promise<{ models: any[] }> {
    return this.modelCache ?? DEFAULT_MODELS;
  }

  async readQuota(): Promise<any> {
    let socket: any;
    const ac = new AbortController();
    try {
      socket = createConnection(this.socketPath);
      await Promise.race([once(socket, 'connect'), delay(4000, undefined, { signal: ac.signal }).then(() => { throw Error('TIMEOUT'); })]);
      const answer = Promise.withResolvers<any>();
      const framer = new NdjsonFramer({
        onLine: (line) => {
          try {
            const msg = JSON.parse(line);
            if (msg.error) answer.reject(Error(msg.error.message || 'CLAUDE_QUOTA_FAILED'));
            else answer.resolve(msg.result);
          } catch (err) {
            answer.reject(err as Error);
          }
        },
      });
      framer.attach(socket);
      socket.on('error', (err: Error) => answer.reject(err));
      socket.on('close', () => answer.reject(Error('CLAUDE_DISCONNECTED')));
      socket.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'anywhere/quota', params: {} }) + '\n');
      const res = await Promise.race([
        answer.promise,
        delay(22000, undefined, { signal: ac.signal }).then(() => { throw Error('TIMEOUT'); }),
      ]);
      return normalizeClaudeQuota(res);
    } catch (error: any) {
      const msg = String(error?.message || 'QUOTA_UNAVAILABLE');
      return {
        engine: 'claude',
        label: 'Claude',
        status: 'error',
        error: /TIMEOUT/i.test(msg)
          ? '查询 Claude 额度超时，请稍后重试。'
          : /NOT_FOUND|ENOENT/i.test(msg)
            ? '服务端尚未安装 Claude CLI。'
            : /auth|login|登录/i.test(msg)
              ? 'Claude 尚未登录，请在服务器运行 claude 登录。'
              : '暂时无法获取 Claude 额度信息。',
        groups: [],
        fetchedAt: Date.now(),
      };
    } finally {
      ac.abort();
      try { socket?.destroy(); } catch {}
    }
  }

  workspaceTools(t: any, preloadedRemote: any = null) {
    return this.mcpBridge.workspaceTools(t, preloadedRemote);
  }

  capture(t: any, call: any, h: any, operationId: string, result: any, opts: { guard?: any } = {}) {
    return this.mcpBridge.capture(t, call, h, operationId, result, opts);
  }

  settleWorkspaceOp(ownerTurn: any, opId: string, callId: string, callRec: any, exec: any) {
    return this.mcpBridge.settleWorkspaceOp(ownerTurn, opId, callId, callRec, exec);
  }

  buildTranscriptPrefix(t: any): string {
    const before = t.historyBefore ?? 0;
    if (!before) return '';
    let cursor = 0;
    const lines: string[] = [];
    const promptMap = new Map<string, any>();
    while (cursor < before) {
      const page = this.db.page(t.sessionId, cursor);
      if (!page.events.length) break;
      for (const { seq, event } of page.events) {
        if (seq > before) break;
        if (event.type === 'user_message') lines.push(`User: ${describeAttachments(event.text, [], event.localFiles)}`);
        else if (event.type === 'assistant_text') lines.push(`Assistant: ${event.text}`);
        else if (event.type === 'tool_call' && ['completed', 'failed'].includes(event.status)) {
          lines.push(`[Tool ${event.name} (${event.status})]: ${(event.output ?? '').slice(0, 400)}`);
        } else if (event.type === 'question_prompt') {
          promptMap.set(event.id, event);
          const txt = formatQuestionPromptTranscript(event);
          if (txt) lines.push(`Assistant: ${txt}`);
        } else if (event.type === 'question_answer') {
          const txt = formatQuestionAnswerTranscript(event, promptMap.get(event.id));
          if (txt) lines.push(`User: ${txt}`);
        }
      }
      cursor = page.throughSeq;
    }
    if (!lines.length) return '';
    return `[Previous conversation context]\n${lines.join('\n').slice(-16000)}\n\n[Current user message]\n`;
  }

  private handleCanUseTool(t: any, run: any, request: Record<string, any>, signal: AbortSignal): Promise<any> {
    const toolName = String(request.tool_name ?? '');
    const toolUseId = typeof request.tool_use_id === 'string' ? request.tool_use_id : undefined;
    const input = request.input && typeof request.input === 'object' ? request.input : {};
    const echoed = toolUseId ? { toolUseID: toolUseId } : {};

    if (run.ending || this.turn(t.id)?.cancelRequested || signal.aborted) {
      return Promise.resolve({ behavior: 'deny', message: 'Turn stopped.', ...echoed });
    }

    // 1. Live single-turn interactive question via Claude's AskUserQuestion tool.
    if (toolName === 'AskUserQuestion') {
      const questions = normalizeQuestions(input.questions);
      if (!questions.length) {
        return Promise.resolve({ behavior: 'deny', message: 'Empty question payload.', ...echoed });
      }
      const questionId = randomUUID();
      run.pendingQuestionId = questionId;
      run.pauseIdle?.();
      this.db.append(t.sessionId, {
        type: 'question_prompt',
        id: questionId,
        turnId: t.id,
        engine: 'claude',
        mode: 'live',
        questions,
      });
      this.host.emit('events', t.sessionId);
      this.host.emit('state');
      return new Promise((resolve) => {
        const onAbort = () => {
          if (this.pendingQuestions.delete(questionId)) {
            if (run.pendingQuestionId === questionId) run.pendingQuestionId = null;
            resolve(null);
          }
        };
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
        this.pendingQuestions.set(questionId, {
          id: questionId,
          sessionId: t.sessionId,
          turnId: t.id,
          toolUseId,
          rawInput: input,
          run,
          questions,
          resolve: (res: any) => {
            signal.removeEventListener('abort', onAbort);
            resolve(res);
          },
        });
      });
    }

    // 2. Strictly allow ONLY our bound anywhere_workspace MCP tools.
    if (toolName.startsWith(MCP_TOOL_PREFIX)) {
      return Promise.resolve({ behavior: 'allow', updatedInput: input, ...echoed });
    }

    // 3. Hard-deny every built-in host tool (Bash, Edit, Read, Write, WebFetch, etc.) on the US server!
    return Promise.resolve({
      behavior: 'deny',
      message: `Built-in host tool "${toolName}" is disabled for security. Use only ${MCP_TOOL_PREFIX}* tools to operate on the user's remote device.`,
      ...echoed,
    });
  }

  async run(t: any): Promise<void> {
    const startedAt = Date.now();
    const socket = createConnection(this.socketPath);
    const connected = once(socket, 'connect');
    socket.on('error', () => {});
    const initialOptions = (() => { try { return this.host.session(t.sessionId)?.options ?? {}; } catch { return {}; } })();
    const isAutonomous = Boolean(initialOptions.autonomous);
    const turnToolBudget = isAutonomous ? this.autonomousToolBudget : this.toolBudget;
    const run: any = {
      socket,
      client: null,
      sessionId: null,
      mcpServer: null,
      queue: Promise.resolve(),
      resultPromise: Promise.withResolvers<any>(),
      tools: new Set<string>(),
      callSeq: 0,
      ending: false,
      timeoutCode: null,
      text: '',
      streamedText: false,
      thinking: '',
      streamedThinking: false,
      usage: null,
      context: null,
      model: initialOptions.model ?? null,
      pendingQuestionId: null,
      guard: new TurnToolGuard(turnToolBudget, this.db.listTurnCalls(t.id), { autonomous: isAutonomous }),
    };
    run.resultPromise.promise.catch(() => {});
    this.active.set(t.id, run);
    this.host?.emit?.('turn_start', { turnId: t.id, sessionId: t.sessionId, engine: 'claude', model: run.model, startedAt });

    let outcome = 'interrupted';
    let persistedOutput = false;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    let interruptCloseTimer: ReturnType<typeof setTimeout> | null = null;

    const triggerTimeout = (code: string) => {
      if (run.timeoutCode || run.ending) return;
      run.timeoutCode = code;
      run.ending = true;
      if (run.client) {
        const settle = () => {
          if (interruptCloseTimer) { clearTimeout(interruptCloseTimer); interruptCloseTimer = null; }
          run.resultPromise.reject(Error(code));
          run.client?.close(Error(code));
        };
        interruptCloseTimer = setTimeout(settle, 120);
        interruptCloseTimer.unref?.();
        run.client.sendControl({ subtype: 'interrupt' }, 1000).then(settle, settle);
      } else {
        run.resultPromise.reject(Error(code));
      }
    };
    const pauseIdle = () => {
      if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
    };
    const resetIdle = () => {
      if (run.pendingQuestionId) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => triggerTimeout('CLAUDE_IDLE_TIMEOUT'), this.idleTimeoutMs);
    };
    run.touch = resetIdle;
    run.pauseIdle = pauseIdle;
    resetIdle();
    const maxTimer = setTimeout(() => triggerTimeout('CLAUDE_MAX_TURN_TIMEOUT'), this.maxTurnTimeoutMs);

    try {
      const [tools] = await Promise.all([this.workspaceTools(t), connected]);
      run.tools = new Set(tools.map((tool) => tool.name));
      run.sandbox = tools.sandbox;
      run.guard.setReadOnlyTools(tools.filter((tool) => tool.annotations?.readOnlyHint).map((tool) => tool.name));
      run.mcpServer = await this.mcpBridge.startServerForTurn(t, run, tools, {
        mcpDir: this.mcpDir,
        socketPrefix: 'claude-mcp',
        strictSchema: false,
      });

      const session = this.host.session(t.sessionId);
      const opts = session.options ?? {};
      const signature = JSON.stringify(tools.map((tool) => tool.name).sort());
      const resume = Boolean(session.claudeSessionId && session.claudeToolSet === signature);
      const hasAtts = this.db.attachments(t.sessionId).length > 0;
      const projectDocs = (!resume && tools.some((tool) => tool.name === 'workspace_read_files'))
        ? await this.host.preloadProjectDocs(t)
        : [];
      const projectLabel = this.host.workspaces.get(t.workspaceId)?.label ?? '';
      const memoryInstructions = buildMemoryInstructions({
        store: this.db,
        workspaceId: t.workspaceId,
        projectLabel,
        projectDocs,
      });
      const browserHint = browserInstructions(tools.sandbox);
      const pluginHint = pluginInstructions(tools.sandbox);
      const skillsHint = projectSkillsInstructions(tools.sandbox);
      const autonomousHint = opts.autonomous ? AUTONOMOUS_INSTRUCTIONS : '';
      const appendSystemPrompt = [
        deviceInstructions(hasAtts, this.cwd),
        THINKING_LANGUAGE_INSTRUCTIONS,
        browserHint,
        pluginHint,
        skillsHint,
        memoryInstructions,
        autonomousHint,
      ]
        .filter(Boolean)
        .join('\n\n');

      const mcpConfig = {
        mcpServers: {
          [MCP_NAME]: {
            type: 'stdio',
            command: this.nodePath,
            args: [this.bridgePath],
            env: {
              ANYWHERE_MCP_SOCKET: run.mcpServer.socketPath,
              ANYWHERE_MCP_TOKEN: run.mcpServer.token,
              ANYWHERE_MCP_STRICT_SCHEMA: '0',
            },
          },
        },
      };

      const client = new ClaudeStreamClient(socket, {
        onControlRequest: (_reqId, request, signal) => {
          resetIdle();
          if (request.subtype === 'can_use_tool') {
            return this.handleCanUseTool(t, run, request, signal);
          }
          return { behavior: 'deny', message: `Unsupported control subtype: ${String(request.subtype)}` };
        },
        onMessage: (msg) => {
          resetIdle();
          if (typeof msg.session_id === 'string' && msg.session_id && !run.sessionId) {
            run.sessionId = msg.session_id;
          }
          if (msg.type === 'system' && msg.subtype === 'init') {
            if (typeof msg.session_id === 'string' && msg.session_id) run.sessionId = msg.session_id;
            if (typeof msg.model === 'string' && msg.model) run.model = msg.model;
            return;
          }
          if (msg.type === 'stream_event' && msg.event && typeof msg.event === 'object') {
            const ev = msg.event;
            if (ev.type === 'message_start' && ev.message?.model) {
              run.model = ev.message.model;
            }
            if (ev.type === 'content_block_delta' && ev.delta && typeof ev.delta === 'object') {
              if (ev.delta.type === 'text_delta' && typeof ev.delta.text === 'string' && ev.delta.text) {
                run.streamedText = true;
                run.text += ev.delta.text;
                this.host.delta(t.sessionId, { kind: 'text', id: t.id, text: ev.delta.text });
              } else if (ev.delta.type === 'thinking_delta') {
                const thinkChunk = typeof ev.delta.thinking === 'string' ? ev.delta.thinking : (typeof ev.delta.text === 'string' ? ev.delta.text : '');
                if (thinkChunk) {
                  run.streamedThinking = true;
                  run.thinking += thinkChunk;
                  this.host.delta(t.sessionId, { kind: 'thinking', id: t.id, text: thinkChunk });
                }
              }
            }
            return;
          }
          if (msg.type === 'assistant' && msg.message && typeof msg.message === 'object') {
            if (typeof msg.message.model === 'string' && msg.message.model) run.model = msg.message.model;
            const blocks = Array.isArray(msg.message.content) ? msg.message.content : [];
            for (const block of blocks) {
              if (!block || typeof block !== 'object') continue;
              if (block.type === 'text' && typeof block.text === 'string' && block.text && !run.streamedText) {
                run.text += (run.text ? '\n' : '') + block.text;
                this.host.delta(t.sessionId, { kind: 'text', id: t.id, text: block.text });
              } else if (block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking && !run.streamedThinking) {
                run.thinking += (run.thinking ? '\n' : '') + block.thinking;
                this.host.delta(t.sessionId, { kind: 'thinking', id: t.id, text: block.thinking });
              }
            }
            if (msg.message.usage && typeof msg.message.usage === 'object') {
              const u = msg.message.usage;
              const used =
                (Number(u.input_tokens ?? 0) || 0) +
                (Number(u.cache_read_input_tokens ?? 0) || 0) +
                (Number(u.cache_creation_input_tokens ?? 0) || 0) +
                (Number(u.output_tokens ?? 0) || 0);
              if (used > 0) {
                const window = run.context?.window ?? 200000;
                run.context = { used, window };
                this.host.delta(t.sessionId, { kind: 'context', used, window });
              }
            }
            return;
          }
          if (msg.type === 'result') {
            if (typeof msg.session_id === 'string' && msg.session_id) run.sessionId = msg.session_id;
            run.resultPromise.resolve(msg);
          }
        },
        onClose: (err) => {
          run.resultPromise.reject(Error(run.timeoutCode || err.message || 'CLAUDE_DISCONNECTED'));
        },
      });
      run.client = client;

      if (this.turn(t.id).cancelRequested) throw Error('TURN_STOPPED');

      // 1. Handshake with claude-service.py (or scripted mock server)
      client.sendLaunch({
        mcpConfig,
        appendSystemPrompt,
        resumeSessionId: resume ? session.claudeSessionId : null,
        model: opts.model ?? null,
        effort: opts.effort ?? null,
        disallowedTools: [...CLAUDE_DISALLOWED_BUILTIN_TOOLS],
      });

      // 2. Initialize control handshake (tolerates servers that answer models + capabilities)
      const initRes = await client.sendControl({ subtype: 'initialize' }, 15000).catch(() => null);
      if (initRes?.models) {
        const discovered = normalizeClaudeModels(initRes.models);
        if (discovered.length) {
          this.modelCache = { models: discovered };
          this.modelCacheAt = Date.now();
        }
      }

      this.save(t.id, { state: 'running', model: run.model, modelTurnId: t.id });
      this.host.emit('state');

      // 3. Build user prompt content (text + inline base64 images)
      const atts = t.attachments ?? [];
      const localFiles = t.localFiles ?? [];
      const images = atts.filter((a: any) => IMAGE_MIMES.has(a.mime) && a.size <= 10 * 1024 * 1024);
      const prefix = (!resume && t.historyBefore > 0) ? this.buildTranscriptPrefix(t) : '';
      const promptText = prefix + describeAttachments(t.text, atts, localFiles);
      const contentBlocks: any[] = [{ type: 'text', text: promptText }];
      for (const img of images) {
        const { bytes } = await this.host.readAttachmentBytes(t.sessionId, img.id);
        contentBlocks.push({
          type: 'image',
          source: { type: 'base64', media_type: img.mime, data: bytes.toString('base64') },
        });
      }

      if (this.turn(t.id).cancelRequested) throw Error('TURN_STOPPED');
      client.sendUserMessage(contentBlocks, resume ? session.claudeSessionId : null);

      const result = await run.resultPromise.promise;
      await run.queue;
      if (this.turn(t.id).cancelRequested) throw Error('TURN_STOPPED');
      if (run.timeoutCode) throw Error(run.timeoutCode);
      if (result?.is_error || (result?.subtype && result.subtype !== 'success')) {
        throw Error(typeof result?.result === 'string' && result.result.trim() ? result.result.trim() : `CLAUDE_RESULT:${result?.subtype ?? 'error'}`);
      }

      if (!run.text.trim() && typeof result?.result === 'string' && result.result.trim()) {
        run.text = result.result;
      }
      if (!run.text.trim()) throw Error('CLAUDE_EMPTY_RESPONSE');

      const finalSessionId = run.sessionId || result?.session_id || session.claudeSessionId || null;
      const u = result?.usage;
      const usage = u
        ? {
            inputTokens: Number(u.input_tokens ?? 0) + Number(u.cache_creation_input_tokens ?? 0),
            outputTokens: Number(u.output_tokens ?? 0),
            cachedInputTokens: Number(u.cache_read_input_tokens ?? 0),
          }
        : undefined;

      // Extract authoritative context window from modelUsage when present.
      if (result?.modelUsage && typeof result.modelUsage === 'object') {
        const entries = Object.entries<any>(result.modelUsage);
        if (entries.length) {
          const [modelKey, mUsage] = entries[0]!;
          if (!run.model && modelKey) run.model = modelKey;
          const ctxWindow = Number(mUsage?.contextWindow ?? 0);
          const ctxUsed =
            (Number(mUsage?.inputTokens ?? 0) || 0) +
            (Number(mUsage?.cacheReadInputTokens ?? 0) || 0) +
            (Number(mUsage?.cacheCreationInputTokens ?? 0) || 0) +
            (Number(mUsage?.outputTokens ?? 0) || 0);
          if (ctxUsed > 0 || ctxWindow > 0) {
            run.context = {
              used: ctxUsed || run.context?.used || 0,
              window: ctxWindow || run.context?.window || 200000,
            };
            this.host.delta(t.sessionId, { kind: 'context', used: run.context.used, window: run.context.window });
          }
        }
      }

      const autonomousDone = hasAutonomousDoneMarker(run.text);
      const finalText = autonomousDone ? (stripAutonomousDoneMarker(run.text) || '任务已全部完成。') : run.text;
      const durationMs = typeof result?.duration_ms === 'number' && result.duration_ms > 0 ? result.duration_ms : (Date.now() - startedAt);

      this.db.tx(() => {
        const curSession = this.host.session(t.sessionId);
        if (finalSessionId && curSession.activeTurnId === t.id) {
          this.db.put('sessions', curSession.id, { ...curSession, claudeSessionId: finalSessionId, claudeToolSet: signature });
        }
        if (run.thinking.trim()) {
          this.db.append(t.sessionId, { type: 'thinking', id: randomUUID(), text: run.thinking.trim().slice(0, 6000), engine: 'claude' });
        }
        if (finalText.trim()) {
          const cleanText = sanitizeHostPlaceholderLinks(finalText, this.cwd);
          for (let pos = 0; pos < cleanText.length; pos += 16000) {
            this.db.append(t.sessionId, { type: 'assistant_text', id: t.id + '-' + pos, text: cleanText.slice(pos, pos + 16000), engine: 'claude' });
          }
        }
        this.save(t.id, {
          claudeSessionId: finalSessionId,
          modelFinished: true,
          durationMs,
          usage,
          circuitBroken: Boolean(run.guard?.circuitBroken),
          budgetExhausted: run.guard?.budgetExhaustedReason ?? null,
          budgetWarned: Boolean(run.guard?.budgetWarned),
          hasPendingQuestion: Boolean(run.pendingQuestionId),
          autonomousDone,
          ...(run.context ? { context: run.context } : {}),
          model: run.model,
        });
        persistedOutput = true;
      });
      outcome = 'succeeded';
    } catch (error: any) {
      const cancelRequested = Boolean(this.turn(t.id).cancelRequested);
      const rawErr = cancelRequested ? 'TURN_STOPPED' : (run.timeoutCode || String(error?.message ?? error));
      this.db.tx(() => {
        if (!persistedOutput) {
          if (run.thinking.trim()) {
            this.db.append(t.sessionId, { type: 'thinking', id: randomUUID(), text: run.thinking.trim().slice(0, 6000), engine: 'claude' });
          }
          if (run.text.trim()) {
            const cleanText = sanitizeHostPlaceholderLinks(run.text, this.cwd);
            for (let pos = 0; pos < cleanText.length; pos += 16000) {
              this.db.append(t.sessionId, { type: 'assistant_text', id: t.id + '-partial-' + pos, text: cleanText.slice(pos, pos + 16000), engine: 'claude' });
            }
          }
          persistedOutput = true;
        }
        this.save(t.id, {
          error: rawErr.slice(0, 280),
          durationMs: Date.now() - startedAt,
          circuitBroken: Boolean(run.guard?.circuitBroken),
          budgetExhausted: run.guard?.budgetExhaustedReason ?? null,
          budgetWarned: Boolean(run.guard?.budgetWarned),
          hasPendingQuestion: Boolean(run.pendingQuestionId),
          ...(run.context ? { context: run.context } : {}),
          ...(run.model ? { model: run.model } : {}),
        });
      });
      if (cancelRequested) outcome = 'cancelled';
    } finally {
      if (idleTimer) clearTimeout(idleTimer);
      if (interruptCloseTimer) clearTimeout(interruptCloseTimer);
      clearTimeout(maxTimer);
      run.ending = true;
      this.cancelPendingQuestion(t.id, { cancelled: true });
      run.client?.close();
      socket.destroy();
      await run.queue;
      await run.mcpServer?.close().catch(() => {});
      this.save(t.id, { modelOutcome: outcome });
      try { await this.reconcile(this.turn(t.id)); }
      finally { this.active.delete(t.id); }
    }
  }

  async interrupt(id: string): Promise<void> {
    const run = this.active.get(id);
    const t = this.turn(id);
    this.cancelPendingQuestion(id, { cancelled: true });
    if (run?.client && !run.client.closed) {
      await run.client.sendControl({ subtype: 'interrupt' }, 2000).catch(() => {});
      setTimeout(() => run.client?.close(Error('TURN_STOPPED')), 1500).unref();
    } else {
      run?.client?.close(Error('TURN_STOPPED'));
    }
    if (this.db.hasTurnCalls(id) || t?.calls?.length) {
      await this.broker(t, 'stopTurn', turnScope(t)).catch(() => {});
    }
  }

  async reconcile(t: any): Promise<void> {
    if (t.consumed) return;
    const allCalls = this.listTurnCallsWithLegacy(t);
    const pendingCalls = allCalls.filter((call) => !call.consumed);
    let hasOperation = allCalls.some((call) => Boolean(call.operationId));
    const opIds = new Set<string>(allCalls.map((call) => call.operationId).filter(Boolean));
    if (pendingCalls.length) {
      const h = await this.host.host(t);
      for (const call of pendingCalls) {
        const found = await h.executor.recover(call.callId);
        if (!found) {
          this.db.tx(() => {
            if (!this.db.get('claudeUnsubmitted', t.id + ':' + call.callId)) {
              this.db.append(t.sessionId, {
                type: 'tool_call', id: call.callId, name: call.tool, input: boundEventInput(call.argsSummary),
                status: 'failed', output: '未提交到设备。', engine: 'claude',
              });
              this.db.put('claudeUnsubmitted', t.id + ':' + call.callId, true);
            }
            if (!call.legacy) this.db.updateTurnCall(t.id, call.callId, { state: 'unsubmitted', ok: false, consumed: true, counted: false });
          });
          continue;
        }
        hasOperation = true;
        const opId = found.operationId;
        opIds.add(opId);
        const saved = this.db.get('claudeResults', opId);
        if (saved) {
          await h.executor.consumeAfterPersist(saved.receipt);
          if (!call.legacy) {
            this.db.updateTurnCall(t.id, call.callId, {
              operationId: opId,
              state: saved.reply?.isError ? 'failed' : 'completed',
              ok: !saved.reply?.isError,
              consumed: true,
              counted: true,
            });
          }
          continue;
        }
        const result = await h.executor.status(opId);
        if (!result.structuredContent.task.resultReady) {
          await this.broker(t, 'stopTurn', turnScope(t));
          this.save(t.id, { state: result.structuredContent.task.state });
          return;
        }
        await this.capture(
          t,
          { id: call.callId, tool: call.tool, effectiveTool: call.effectiveTool, args: call.argsSummary, inputHash: call.inputHash },
          h,
          opId,
          result,
        );
      }
    }
    if (hasOperation) await this.broker(t, 'reasoningIdle', turnScope(t));
    const latest = this.turn(t.id);
    const state = latest.cancelRequested ? 'cancelled' : latest.modelFinished ? 'succeeded' : 'interrupted';
    const finalCalls = this.listTurnCallsWithLegacy(latest);
    const countedCalls = finalCalls.filter((c) => c.counted);
    const toolCalls = countedCalls.length
      ? { total: countedCalls.length, mutations: countedCalls.filter((c) => isMutationTool(c.effectiveTool ?? c.tool)).length }
      : null;
    let finalized = false;
    this.db.tx(() => {
      if (this.turn(t.id).consumed) return;
      finalized = true;
      const steeredCancel = state === 'cancelled' && latest.cancelReason === 'steer';
      const label = steeredCancel
        ? '已转向处理新指令。'
        : state === 'cancelled'
          ? '已停止生成。'
          : formatClaudeInterruptLabel(latest.error);
      const endRow = this.db.append(t.sessionId, {
        type: 'turn_end', turnId: t.id, ok: state === 'succeeded', engine: 'claude',
        ...(steeredCancel ? { steered: true } : {}),
        ...(state === 'succeeded' ? {} : { error: label }),
        ...(latest.durationMs ? { durationMs: latest.durationMs } : {}),
        ...(latest.model ? { model: latest.model } : {}),
        ...(latest.usage ? { usage: latest.usage } : {}),
        ...(latest.context ? { context: latest.context } : {}),
        ...(toolCalls ? { toolCalls } : {}),
      });
      this.save(t.id, { state, done: true, consumed: true, endedSeq: endRow.seq, ...(toolCalls ? { toolCalls } : {}) });
      for (const opId of opIds) this.db.deleteRecord('claudeResults', opId);
      for (const call of finalCalls) {
        if (call.operationId) this.db.deleteRecord('claudeResults', call.operationId);
        this.db.deleteRecord('claudeUnsubmitted', t.id + ':' + call.callId);
      }
      const s = this.host.session(t.sessionId);
      const contextUsage = latest.context
        ? { used: latest.context.used, window: latest.context.window ?? s.contextUsage?.window ?? 200000, engine: 'claude', model: latest.model ?? s.contextUsage?.model ?? null, updatedAt: Date.now() }
        : s.contextUsage;
      const nextSession = { ...s, ...(s.activeTurnId === t.id ? { activeTurnId: null } : {}), ...(contextUsage ? { contextUsage } : {}) };
      if (s.activeTurnId === t.id || latest.context) this.db.put('sessions', s.id, nextSession);
    });
    if (finalized) {
      this.host?.emit?.('turn_end', {
        turnId: t.id,
        sessionId: t.sessionId,
        engine: 'claude',
        model: latest.model ?? null,
        ok: state === 'succeeded',
        usage: latest.usage ?? null,
        toolCalls,
        durationMs: latest.durationMs ?? 0,
        ts: Date.now(),
      });
    }
    await this.host.closeHost(t.id);
    this.host.emit('events', t.sessionId);
    this.host.emit('state');
    if (finalized) this.host.scheduleAutoResume?.(this.turn(t.id));
    if (finalized) this.host.drainPendingMessages?.(t.sessionId, this.turn(t.id));
  }

  async compact(session: any): Promise<any> {
    if (!session?.claudeSessionId) throw Error('NOTHING_TO_COMPACT');
    const socket = createConnection(this.socketPath);
    const connected = once(socket, 'connect');
    socket.on('error', () => {});
    const done = Promise.withResolvers<any>();
    done.promise.catch(() => {});
    let client: ClaudeStreamClient | null = null;
    let summaryText = '';
    let afterContext: { used: number; window: number } | null = null;
    const timeout = setTimeout(() => done.reject(Error('COMPACT_TIMEOUT')), 120000);
    try {
      await Promise.race([connected, delay(6000).then(() => { throw Error('CLAUDE_CONNECT_TIMEOUT'); })]);
      client = new ClaudeStreamClient(socket, {
        onControlRequest: (_reqId, req) => ({
          behavior: 'deny',
          message: 'Tools are disabled during context compaction.',
          ...(req.tool_use_id ? { toolUseID: req.tool_use_id } : {}),
        }),
        onMessage: (msg) => {
          if (msg.type === 'stream_event' && msg.event?.type === 'content_block_delta' && msg.event?.delta?.type === 'text_delta') {
            summaryText += msg.event.delta.text || '';
          } else if (msg.type === 'result') {
            if (typeof msg.result === 'string' && !summaryText) summaryText = msg.result;
            const mEntries = msg.modelUsage && typeof msg.modelUsage === 'object' ? Object.values<any>(msg.modelUsage) : [];
            if (mEntries.length) {
              const m = mEntries[0]!;
              const used = (Number(m.inputTokens ?? 0) || 0) + (Number(m.cacheReadInputTokens ?? 0) || 0) + (Number(m.outputTokens ?? 0) || 0);
              const window = Number(m.contextWindow ?? 0) || (session.contextUsage?.window ?? 200000);
              if (used > 0) afterContext = { used, window };
            }
            done.resolve(msg);
          }
        },
        onClose: (err) => done.reject(err),
      });
      client.sendLaunch({
        resumeSessionId: session.claudeSessionId,
        model: session.options?.model ?? null,
        disallowedTools: [...CLAUDE_DISALLOWED_BUILTIN_TOOLS],
      });
      await client.sendControl({ subtype: 'initialize' }, 15000).catch(() => null);
      client.sendUserMessage('/compact', session.claudeSessionId);
      const res = await done.promise;
      if (res?.is_error) throw Error('COMPACT_FAILED');
      const ctxInfo = await client.sendControl({ subtype: 'get_context_usage' }, 4000).catch(() => null);
      if (ctxInfo && typeof ctxInfo.totalTokens === 'number') {
        const prevCtx = afterContext as { used: number; window: number } | null;
        afterContext = {
          used: ctxInfo.totalTokens,
          window: typeof ctxInfo.maxTokens === 'number' && ctxInfo.maxTokens > 0
            ? ctxInfo.maxTokens
            : (prevCtx?.window ?? session.contextUsage?.window ?? 200000),
        };
      }
      return {
        engine: 'claude',
        model: session.options?.model ?? session.contextUsage?.model ?? null,
        before: session.contextUsage ?? null,
        after: afterContext,
        summary: summaryText.trim().slice(0, 600),
        compacted: true,
      };
    } finally {
      clearTimeout(timeout);
      try { client?.close(); } catch {}
      try { socket.destroy(); } catch {}
    }
  }

  async close(): Promise<void> {
    for (const [id, run] of this.active) {
      run.ending = true;
      await this.interrupt(id);
      run.socket.destroy();
    }
  }
}
