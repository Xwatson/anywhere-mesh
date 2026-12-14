import { randomUUID } from 'node:crypto';
import { createConnection } from 'node:net';
import { once } from 'node:events';
import { extname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { CodexReplay } from './codex-replay.ts';
import { CodexAppServer } from './codex-app-server.ts';
import { CATALOG, browserInstructions, isPluginToolName, listTools, normalize, pluginInstructions, projectSkillsInstructions } from '../../../workspace/catalog.ts';
import { assertIdentity } from '../../../execution/grants.ts';
import { hash, string } from '../../../execution/protocol.ts';
import {
  MEMORY_TOOLS,
  MEMORY_TOOL_NAMES,
  buildMemoryInstructions,
  executeMemoryTool,
} from '../../memory.ts';
import {
  AUTONOMOUS_INSTRUCTIONS,
  DEFAULT_AUTONOMOUS_TOOL_BUDGET,
  TurnToolGuard,
  appendCodexWarning,
  boundEventInput,
  hasAutonomousDoneMarker,
  isMutationTool,
  resolveToolBudget,
  stripAutonomousDoneMarker,
  summarizeCallArgs,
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
  SESSION_TOOLS,
  THINKING_LANGUAGE_INSTRUCTIONS,
  describeAttachments,
  extractPdfText,
} from '../../transport/mcp-bridge-server.ts';
import type { TurnEngine } from '../types.ts';

const DEFAULT_IDLE_TIMEOUT_MS = 15 * 60 * 1000;
const DEFAULT_MAX_TURN_TIMEOUT_MS = 2 * 60 * 60 * 1000;
const DEFAULT_PERSISTENT_IDLE_TIMEOUT_MS = 45 * 60 * 1000;
const DEFAULT_PERSISTENT_MAX_TURN_TIMEOUT_MS = 8 * 60 * 60 * 1000;
const DEFAULT_PERSISTENT_TOOL_BUDGET = Object.freeze({
  maxTotalCalls: 600,
  maxMutationCalls: 300,
  maxLocalCalls: 120,
});
const DEFAULT_MODELS = {
  models: [
    { id: 'gpt-6.3-astra', name: 'GPT-6.3-Astra', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'], defaultEffort: 'medium', isDefault: true },
    { id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], defaultEffort: 'low' },
    { id: 'gpt-6.2-astra', name: 'GPT-6.2-Astra', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], defaultEffort: 'low' },
  ],
};

function deviceInstructions(hasAttachments: boolean, cwd = ''): string {
  const att = hasAttachments ? ' Use session_read_attachment/session_send_attachment for non-image attachments.' : '';
  const placeholderHint = cwd ? ` (${cwd})` : '';
  return `The project is on a remote device; this host has no project files. Always use workspace_* tools with relative paths. Tool calls cross a remote link and incur per-call overhead: prefer batching reads with workspace_read_files (up to 5 files at once) and structured tools (workspace_search, workspace_list_directory) inside the workspace, combine related read-only shell checks into fewer compound commands, and avoid repeatedly wrapping commands in interactive login shells (like "zsh -lic" or "bash -lic") unless a required tool is missing from PATH. When a message includes [Local file references], those files/folders already exist at the given absolute paths on the user's remote device—read or process them directly there (use workspace_read_file if inside the workspace, or workspace_run with the given path if outside) instead of asking the user to upload them. When referencing project files in your replies, use workspace-relative markdown links such as [notes.md](docs/notes.md) or [notes.md](docs/notes.md#L10-L20)—never prepend this host's placeholder working directory${placeholderHint} or emit file:// URLs pointing to it. To show generated or workspace images (PNG, JPG, GIF, WebP, SVG) directly to the user, call session_show_image or embed Markdown images ![alt](relative/path.png).${att}`;
}

const workspaceNames = new Set(CATALOG.map((tool) => tool.name));
const failure = (text: string) => ({ success: false, contentItems: [{ type: 'inputText', text }] });
const turnScope = (t: any) => ({ sessionId: t.sessionId, turnId: t.binding.turnId, turnEpoch: t.binding.turnEpoch });

const CONTEXT_EXCEEDED = 'CODEX_CONTEXT_WINDOW_EXCEEDED';

function contextExceeded(error: any): boolean {
  const code = error?.codexErrorInfo ?? error?.codex_error_info ?? error?.code;
  if (code === 'contextWindowExceeded' || code === 'context_window_exceeded') return true;
  const message = typeof error === 'string' ? error : error?.message;
  return typeof message === 'string' && (message === CONTEXT_EXCEEDED ||
    /context_window_exceeded|contextWindowExceeded|ran out of room in the model['’]s context window|maximum context length is/i.test(message));
}

function formatCodexInterruptLabel(error: unknown): string {
  if (error === CONTEXT_EXCEEDED) return 'Codex 上下文已满。下次发送时会用精简历史恢复会话，请先核对工具记录，避免重复操作。';
  if (error === 'CODEX_IDLE_TIMEOUT') return 'Codex 回合中断：长时间无响应（CODEX_IDLE_TIMEOUT）';
  if (error === 'CODEX_MAX_TURN_TIMEOUT') return 'Codex 回合中断：达到单回合最大时长上限（CODEX_MAX_TURN_TIMEOUT）';
  return 'Codex 回合中断，请查看工具记录后重新发送。';
}

function parseEpochMs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value < 1e12 ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value === 'string' && value.trim()) {
    const num = Number(value);
    if (Number.isFinite(num) && num > 0) return num < 1e12 ? Math.round(num * 1000) : Math.round(num);
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return null;
}

function formatWindowMinutes(mins: number, fallback: string): string {
  if (!Number.isFinite(mins) || mins <= 0) return fallback;
  if (mins % 10080 === 0) return `${(mins / 10080) * 7} 天窗口`;
  if (mins % 1440 === 0) return `${mins / 1440} 天窗口`;
  if (mins % 60 === 0) return `${mins / 60} 小时窗口`;
  return `${Math.round(mins)} 分钟窗口`;
}

function formatPlanLabel(plan: unknown): string | null {
  if (!plan || typeof plan !== 'string') return null;
  const map: Record<string, string> = {
    plus: 'Plus',
    pro: 'Pro',
    prolite: 'Pro Lite',
    team: 'Team',
    enterprise: 'Enterprise',
    free: 'Free',
    edu: 'Edu',
  };
  return map[plan.toLowerCase()] ?? plan;
}

function formatCreditBalance(val: unknown): string | null {
  if (val == null) return null;
  const num = Number(val);
  if (Number.isFinite(num)) {
    return Number.isInteger(num) ? String(num) : num.toFixed(2).replace(/\.?0+$/, '');
  }
  return String(val);
}

function normalizeCodexWindow(win: any, id: string, fallbackLabel: string) {
  if (!win || typeof win !== 'object') return null;
  const rawUsed =
    typeof win.usedPercent === 'number'
      ? win.usedPercent
      : typeof win.used_percent === 'number'
        ? win.used_percent
        : typeof win.remainingPercent === 'number'
          ? 100 - win.remainingPercent
          : typeof win.remaining_percent === 'number'
            ? 100 - win.remaining_percent
            : null;
  if (rawUsed === null || !Number.isFinite(rawUsed)) return null;
  const clampedUsed = Math.max(0, Math.min(100, rawUsed));
  const usedPercentExact = Math.round(clampedUsed * 10000) / 10000;
  const remainingPercentExact = Math.round((100 - clampedUsed) * 10000) / 10000;
  const usedPercent = Math.max(0, Math.min(100, Math.round(clampedUsed * 10) / 10));
  const remainingPercent = Math.max(0, Math.min(100, Math.round((100 - usedPercent) * 10) / 10));
  const windowMinutes = Number(win.windowDurationMins ?? win.window_duration_mins ?? win.windowMinutes) || null;
  const resetsAt = parseEpochMs(win.resetsAt ?? win.resets_at ?? win.resetTime);
  return {
    id,
    label: formatWindowMinutes(windowMinutes ?? 0, fallbackLabel),
    usedPercent,
    remainingPercent,
    usedPercentExact,
    remainingPercentExact,
    ...(windowMinutes ? { windowMinutes } : {}),
    ...(resetsAt ? { resetsAt } : {}),
  };
}

export function normalizeCodexQuota(raw: any, acct: any = null) {
  const root = raw?.rateLimits ?? raw ?? {};
  const byId = raw?.rateLimitsByLimitId && typeof raw.rateLimitsByLimitId === 'object' ? raw.rateLimitsByLimitId : null;
  const groups: any[] = [];
  const pushEntry = (id: string, name: string, entry: any) => {
    if (!entry || typeof entry !== 'object') return;
    const windows: any[] = [];
    const primary = normalizeCodexWindow(entry.primary, `${id}:primary`, '5 小时窗口');
    const secondary = normalizeCodexWindow(entry.secondary, `${id}:secondary`, '7 天窗口');
    if (primary) windows.push(primary);
    if (secondary) windows.push(secondary);
    if (!windows.length) {
      const direct = normalizeCodexWindow(entry, `${id}:main`, '周期窗口');
      if (direct) windows.push(direct);
    }
    if (windows.length) groups.push({ id, name, windows });
  };
  if (byId && Object.keys(byId).length) {
    for (const [limitId, entry] of Object.entries<any>(byId)) {
      const label = entry?.limitName || (limitId === 'codex' ? 'Codex 通用额度' : limitId);
      pushEntry(limitId, label, entry);
    }
  }
  if (!groups.length) {
    const limitId = root.limitId || 'codex';
    const label = root.limitName || 'Codex 通用额度';
    pushEntry(limitId, label, root);
  }
  const plan = formatPlanLabel(raw?.planType ?? root?.planType ?? acct?.planType ?? acct?.account?.planType);
  const rawCredits = raw?.credits ?? root?.credits ?? null;
  const credits =
    rawCredits && typeof rawCredits === 'object' && (rawCredits.hasCredits || rawCredits.unlimited || rawCredits.balance != null)
      ? {
          hasCredits: Boolean(rawCredits.hasCredits),
          unlimited: Boolean(rawCredits.unlimited),
          ...(rawCredits.balance != null ? { balance: formatCreditBalance(rawCredits.balance) } : {}),
        }
      : null;
  return {
    engine: 'codex',
    label: 'Codex',
    status: groups.length || credits ? 'ok' : 'unavailable',
    ...(plan ? { plan } : {}),
    ...(credits ? { credits } : {}),
    groups,
    fetchedAt: Date.now(),
  };
}

export class CodexTurns implements TurnEngine {
  readonly name = 'codex' as const;
  host: any;
  db: any;
  socketPath: string;
  cwd: string;
  toolBudget: ReturnType<typeof resolveToolBudget>;
  persistentToolBudget: ReturnType<typeof resolveToolBudget>;
  autonomousToolBudget: ReturnType<typeof resolveToolBudget>;
  idleTimeoutMs: number;
  maxTurnTimeoutMs: number;
  persistentIdleTimeoutMs: number;
  persistentMaxTurnTimeoutMs: number;
  active: Map<string, any>;
  modelCache: { models: any[] } | null;
  modelCacheAt: number;
  modelRefresh: Promise<{ models: any[] }> | null;
  lastRateLimits: any;
  pendingQuestions: Map<string, any>;

  constructor(
    host: any,
    socketPath: string,
    cwd: string,
    {
      toolBudget,
      autonomousToolBudget,
      idleTimeoutMs,
      maxTurnTimeoutMs,
      persistentIdleTimeoutMs,
      persistentMaxTurnTimeoutMs,
      persistentToolBudget,
    }: any = {},
  ) {
    this.host = host;
    this.db = host.store;
    this.socketPath = socketPath;
    this.cwd = cwd;
    const hasCustomToolBudget = Boolean(toolBudget && typeof toolBudget === 'object' && Object.keys(toolBudget).length);
    const hasCustomIdleTimeout = Number.isFinite(idleTimeoutMs) && idleTimeoutMs > 0;
    const hasCustomMaxTurnTimeout = Number.isFinite(maxTurnTimeoutMs) && maxTurnTimeoutMs > 0;
    this.toolBudget = resolveToolBudget(toolBudget);
    this.persistentToolBudget = resolveToolBudget(persistentToolBudget ?? (hasCustomToolBudget ? toolBudget : DEFAULT_PERSISTENT_TOOL_BUDGET));
    this.autonomousToolBudget = resolveToolBudget(autonomousToolBudget ?? (hasCustomToolBudget ? toolBudget : DEFAULT_AUTONOMOUS_TOOL_BUDGET));
    this.idleTimeoutMs = hasCustomIdleTimeout ? idleTimeoutMs : DEFAULT_IDLE_TIMEOUT_MS;
    this.maxTurnTimeoutMs = hasCustomMaxTurnTimeout ? maxTurnTimeoutMs : DEFAULT_MAX_TURN_TIMEOUT_MS;
    this.persistentIdleTimeoutMs =
      Number.isFinite(persistentIdleTimeoutMs) && persistentIdleTimeoutMs > 0
        ? persistentIdleTimeoutMs
        : hasCustomIdleTimeout
          ? this.idleTimeoutMs
          : Math.max(this.idleTimeoutMs, DEFAULT_PERSISTENT_IDLE_TIMEOUT_MS);
    this.persistentMaxTurnTimeoutMs =
      Number.isFinite(persistentMaxTurnTimeoutMs) && persistentMaxTurnTimeoutMs > 0
        ? persistentMaxTurnTimeoutMs
        : hasCustomMaxTurnTimeout
          ? this.maxTurnTimeoutMs
          : Math.max(this.maxTurnTimeoutMs, DEFAULT_PERSISTENT_MAX_TURN_TIMEOUT_MS);
    this.active = new Map();
    this.modelCache = null;
    this.modelCacheAt = 0;
    this.modelRefresh = null;
    this.lastRateLimits = null;
    this.pendingQuestions = new Map();
  }

  turn(id: string): any { return this.db.get('turns', id); }
  save(id: string, changes: Record<string, any>): void { this.db.put('turns', id, { ...this.turn(id), ...changes }); }
  event(t: any, event: Record<string, any>): void { this.db.append(t.sessionId, { ...event, engine: 'codex' }); this.host.emit('events', t.sessionId); }
  broker(t: any, method: string, args?: any): Promise<any> { return this.host.broker(this.host.workspace(t.workspaceId), method, args); }
  emitNoticeOnce(t: any, guard: any, notice: any): void {
    if (!notice || !guard?.markNoticeEmitted(notice.code)) return;
    this.event(t, { type: 'turn_notice', ...notice });
  }
  canCompact(session: any): boolean { return Boolean(session?.codexThreadId); }
  hasPendingQuestion(questionId: string): boolean { return this.pendingQuestions.has(questionId); }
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
          engine: 'codex',
          skipped: true,
          ...(cancelled ? { cancelled: true } : {}),
          answers: Object.fromEntries(pending.questions.map((q: any) => [q.id, []])),
        });
        this.host.emit('events', pending.sessionId);
        this.host.emit('state');
      } catch {}
      pending.resolve({ answers: {} });
    }
  }

  answerQuestion(sessionId: string, questionId: string, rawAnswers: Record<string, any> = {}, skipped = false) {
    const pending = this.pendingQuestions.get(questionId);
    if (!pending || pending.sessionId !== sessionId) throw Error('QUESTION_NOT_FOUND');
    const { displayAnswers, codexAnswers } = normalizeSubmittedAnswers(pending.questions, rawAnswers, skipped);
    this.pendingQuestions.delete(questionId);
    if (pending.run) {
      pending.run.pendingQuestionId = null;
      pending.run.touch?.();
    }
    this.db.append(sessionId, {
      type: 'question_answer',
      id: questionId,
      engine: 'codex',
      skipped: Boolean(skipped),
      answers: displayAnswers,
    });
    this.host.emit('events', sessionId);
    this.host.emit('state');
    pending.resolve({ answers: codexAnswers });
    return { ok: true, mode: 'live', sessionId, questionId, skipped: Boolean(skipped) };
  }

  async handleRequestUserInput(t: any, run: any, params: any): Promise<any> {
    const realTurnId = await run.ready.promise;
    if (!realTurnId || params?.threadId !== run.threadId || params?.turnId !== realTurnId) throw Error('TOOL_CALL_OUT_OF_SCOPE');
    const current = this.turn(t.id);
    const session = this.host.session(t.sessionId);
    if (session.activeTurnId !== t.id || session.codexThreadId !== run.threadId || current.cancelRequested || run.ending) {
      return { answers: {} };
    }
    const questions = normalizeQuestions(params?.questions);
    if (!questions.length) return { answers: {} };
    const questionId = randomUUID();
    run.pendingQuestionId = questionId;
    run.pauseIdle?.();
    this.db.append(t.sessionId, {
      type: 'question_prompt',
      id: questionId,
      turnId: t.id,
      engine: 'codex',
      mode: 'live',
      questions,
    });
    this.host.emit('events', t.sessionId);
    this.host.emit('state');
    return new Promise((resolve) => {
      this.pendingQuestions.set(questionId, {
        id: questionId,
        sessionId: t.sessionId,
        turnId: t.id,
        run,
        questions,
        resolve,
      });
    });
  }

  listTurnCallsWithLegacy(t: any): any[] {
    const dbCalls = this.db.listTurnCalls(t.id);
    if (!t.calls?.length) return dbCalls;
    const seen = new Set(dbCalls.map((c: any) => c.callId));
    const legacy = t.calls
      .filter((c: any) => c?.id && !seen.has(c.id))
      .map((c: any, idx: number) => ({
        turnId: t.id,
        sessionId: t.sessionId,
        seq: dbCalls.length + idx + 1,
        callId: c.id,
        tool: c.tool,
        effectiveTool: c.tool,
        inputHash: c.inputHash ?? '',
        argsSummary: c.args ?? {},
        operationId: null,
        state: 'pending',
        ok: null,
        consumed: false,
        counted: true,
        legacy: true,
      }));
    return [...dbCalls, ...legacy];
  }

  refreshModels(): Promise<{ models: any[] }> {
    if (this.modelRefresh) return this.modelRefresh;
    this.modelRefresh = (async () => {
      let socket: any;
      let app: CodexAppServer | undefined;
      try {
        socket = createConnection(this.socketPath);
        await Promise.race([once(socket, 'connect'), delay(4000).then(() => { throw Error('TIMEOUT'); })]);
        app = new CodexAppServer({ experimentalApi: true, initializeTimeoutMs: 6000, transport: { input: socket, output: socket } });
        const res = await Promise.race([app.call('model/list', {}), delay(6000).then(() => { throw Error('TIMEOUT'); })]);
        const items = Array.isArray(res?.data ?? res?.models) ? (res.data ?? res.models) : [];
        const models = items
          .map((m: any) => ({
            id: m.id ?? m.model,
            name: m.displayName ?? m.name ?? m.id ?? m.model,
            efforts: Array.isArray(m.supportedReasoningEfforts)
              ? m.supportedReasoningEfforts.map((e: any) => (typeof e === 'string' ? e : e.reasoningEffort)).filter(Boolean)
              : ['low', 'medium', 'high'],
            defaultEffort: m.defaultReasoningEffort ?? 'medium',
            isDefault: Boolean(m.isDefault),
          }))
          .filter((m: any) => m.id);
        if (models.length) {
          this.modelCache = { models };
          this.modelCacheAt = Date.now();
          return this.modelCache;
        }
      } catch {}
      finally {
        try { app?.stop(); } catch {}
        try { socket?.destroy(); } catch {}
        this.modelRefresh = null;
      }
      return this.modelCache ?? DEFAULT_MODELS;
    })();
    return this.modelRefresh;
  }

  async listModels(): Promise<{ models: any[] }> {
    if (this.modelCache && Date.now() - this.modelCacheAt < 30 * 60 * 1000) return this.modelCache;
    const pending = this.refreshModels();
    if (this.modelCache) return this.modelCache;
    return Promise.race([pending, delay(1500).then(() => this.modelCache ?? DEFAULT_MODELS)]);
  }

  async readQuota(): Promise<any> {
    let socket: any;
    let app: CodexAppServer | undefined;
    const ac = new AbortController();
    const timeout = (ms: number) => delay(ms, undefined, { signal: ac.signal }).then(() => { throw Error('TIMEOUT'); });
    try {
      socket = createConnection(this.socketPath);
      await Promise.race([once(socket, 'connect'), timeout(4000)]);
      app = new CodexAppServer({ experimentalApi: true, initializeTimeoutMs: 6000, transport: { input: socket, output: socket } });
      const [limits, acct] = await Promise.all([
        Promise.race([app.call('account/rateLimits/read', {}), timeout(8000)]),
        Promise.race([app.call('account/read', {}), timeout(4000)]).catch(() => null),
      ]);
      const parsed = normalizeCodexQuota(limits, acct);
      if (parsed.status === 'ok') this.lastRateLimits = parsed;
      return parsed;
    } catch (error: any) {
      if (this.lastRateLimits && Date.now() - this.lastRateLimits.fetchedAt < 10 * 60 * 1000) {
        return this.lastRateLimits;
      }
      const msg = String(error?.message || 'QUOTA_UNAVAILABLE');
      return {
        engine: 'codex',
        label: 'Codex',
        status: 'error',
        error: /TIMEOUT/i.test(msg)
          ? '查询 Codex 额度超时，请稍后重试。'
          : /auth|login/i.test(msg)
            ? 'Codex 尚未登录，请在服务器登录 Codex CLI。'
            : '暂时无法获取 Codex 额度信息。',
        groups: [],
        fetchedAt: Date.now(),
      };
    } finally {
      ac.abort();
      try { app?.stop(); } catch {}
      try { socket?.destroy(); } catch {}
    }
  }

  async workspaceTools(t: any, preloadedRemote: any = null): Promise<any[] & { sandbox?: any }> {
    const remote = preloadedRemote?.grant ? preloadedRemote : await this.broker(t, 'workspace');
    assertIdentity(remote.grant, t.binding);
    if (!remote.confirmed || remote.grant.grantVersion !== t.binding.grantVersion || remote.grant.revoked) {
      throw Error('LOCAL_PERMISSION_CHANGED');
    }
    const tools: any = listTools(remote.grant, true, remote.sandbox?.supportedTools, remote.sandbox).filter(
      (tool: any) => workspaceNames.has(tool.name) || isPluginToolName(tool.name),
    );
    tools.push(SESSION_TOOLS[0]);
    if (tools.some((x: any) => x.name === 'workspace_write_file')) tools.push(SESSION_TOOLS[1]);
    if (tools.some((x: any) => x.name === 'workspace_read_file')) tools.push(SESSION_TOOLS[2]);
    tools.push(...MEMORY_TOOLS);
    tools.sandbox = remote.sandbox;
    return tools;
  }

  async handleSessionReadAttachment(t: any, args: any): Promise<any> {
    const query = String(args?.attachment ?? '').trim();
    const list = this.db.attachments(t.sessionId);
    const match = list.find((a: any) => a.id === query || a.name === query);
    if (!match) return failure(`Attachment not found: ${query}`);
    const { att, bytes } = await this.host.readAttachmentBytes(t.sessionId, match.id);
    if (IMAGE_MIMES.has(att.mime)) {
      if (bytes.length > 5 * 1024 * 1024) return failure('Image attachment is too large to inspect inline.');
      return {
        success: true,
        contentItems: [
          { type: 'inputImage', imageUrl: `data:${att.mime};base64,${bytes.toString('base64')}` },
          { type: 'inputText', text: `Image attachment ${att.name} (${att.mime}, ${bytes.length} bytes)` },
        ],
      };
    }
    let body: string;
    if (extname(att.name).toLowerCase() === '.pdf' || att.mime === 'application/pdf') {
      try { body = await extractPdfText(this.host.attachmentPath(t.sessionId, att.id).path); }
      catch { return failure('Unable to extract text from PDF attachment.'); }
    } else {
      if (bytes.subarray(0, 8192).includes(0)) return failure(`Binary attachment (${bytes.length} bytes) cannot be read as text.`);
      body = bytes.toString('utf8');
    }
    const lines = body.replace(/\r\n/g, '\n').split('\n');
    const start = Math.max(1, Number(args.offset ?? 1));
    const len = Math.min(500, Math.max(1, Number(args.length ?? 200)));
    const slice = lines.slice(start - 1, start - 1 + len).map((l, idx) => `${start + idx}\t${l}`).join('\n');
    const more = start - 1 + len < lines.length ? `\n… (${lines.length} total lines)` : '';
    return { success: true, contentItems: [{ type: 'inputText', text: (slice || '(empty)') + more }] };
  }

  async waitForWorkspaceReady(t: any, run: any, waitMs = 20000): Promise<any> {
    if (typeof this.host.reconcileWorkspaceBlockers === 'function') {
      return this.host.reconcileWorkspaceBlockers(t.workspaceId, {
        waitMs,
        shouldStop: () => Boolean(run.ending || this.turn(t.id)?.cancelRequested),
        onProgress: () => run.touch?.(),
      });
    }
    const deadline = Date.now() + waitMs;
    while (!run.ending && !this.turn(t.id)?.cancelRequested) {
      try {
        const info = await this.broker(t, 'workspace');
        if (info.unknownOperations?.length) return info;
        if (info.confirmed && info.phase === 'ready' && !info.blockers?.length && !info.activeOperations?.length) return info;
      } catch {}
      if (Date.now() >= deadline) return null;
      await delay(500);
    }
    return null;
  }

  async call(t: any, run: any, method: string, params: any): Promise<any> {
    run.touch?.();
    if (method !== 'item/tool/call') throw Error('UNSUPPORTED_CODEX_REQUEST');
    const realTurnId = await run.ready.promise;
    if (!realTurnId || params.threadId !== run.threadId || params.turnId !== realTurnId) throw Error('TOOL_CALL_OUT_OF_SCOPE');
    const current = this.turn(t.id);
    const session = this.host.session(t.sessionId);
    if (session.activeTurnId !== t.id || session.codexThreadId !== run.threadId || current.cancelRequested || run.ending) {
      return failure('Turn stopped.');
    }
    const callId = string(params.callId, 128);
    const tool = string(params.tool, 128);
    if (!run.tools.has(tool)) return failure('Tool unavailable on this device.');
    const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};

    if (tool === 'plugin_list_resources' || tool === 'plugin_list_prompts') {
      const localVerdict = run.guard.checkLocal();
      if (!localVerdict.allowed) {
        this.emitNoticeOnce(t, run.guard, localVerdict.notice);
        return failure(localVerdict.modelMessage);
      }
      run.guard.recordLocal();
      const filterId = typeof args.pluginId === 'string' && args.pluginId.trim() ? args.pluginId.trim() : '';
      const rawItems =
        tool === 'plugin_list_resources'
          ? (Array.isArray(run.sandbox?.pluginResources) ? run.sandbox.pluginResources : [])
          : (Array.isArray(run.sandbox?.pluginPrompts) ? run.sandbox.pluginPrompts : []);
      const filtered = filterId ? rawItems.filter((item: any) => item?.pluginId === filterId) : rawItems;
      const text = JSON.stringify(filtered, null, 2);
      this.event(t, { type: 'tool_call', id: callId, name: tool, input: boundEventInput(args), status: 'completed', output: text.slice(0, 4500) });
      return { success: true, contentItems: [{ type: 'inputText', text }] };
    }

    if (tool === 'session_read_attachment') {
      const localVerdict = run.guard.checkLocal();
      if (!localVerdict.allowed) {
        this.emitNoticeOnce(t, run.guard, localVerdict.notice);
        return failure(localVerdict.modelMessage);
      }
      run.guard.recordLocal();
      this.event(t, { type: 'tool_call', id: callId, name: tool, input: boundEventInput(args), status: 'running' });
      const res = await this.handleSessionReadAttachment(current, args);
      const out = (res.contentItems ?? []).filter((x: any) => x.type === 'inputText').map((x: any) => x.text).join('\n');
      this.event(t, { type: 'tool_call', id: callId, name: tool, input: boundEventInput(args), status: res.success ? 'completed' : 'failed', output: out.slice(0, 4500) });
      return res;
    }

    if (tool === 'session_show_image') {
      const localVerdict = run.guard.checkLocal();
      if (!localVerdict.allowed) {
        this.emitNoticeOnce(t, run.guard, localVerdict.notice);
        return failure(localVerdict.modelMessage);
      }
      run.guard.recordLocal();
      this.event(t, { type: 'tool_call', id: callId, name: tool, input: boundEventInput(args), status: 'running' });
      const res = await this.host.presentWorkspaceImages(t.sessionId, args);
      this.event(t, {
        type: 'tool_call', id: callId, name: tool, input: boundEventInput(args),
        status: res.ok ? 'completed' : 'failed', output: res.text.slice(0, 4500),
        ...(res.images?.length ? { images: res.images } : {}),
      });
      if (res.ok && res.images?.length) {
        this.event(t, {
          type: 'assistant_media',
          ...(res.caption ? { caption: res.caption } : {}),
          images: res.images,
        });
      }
      return { success: res.ok, contentItems: [{ type: 'inputText', text: res.text }] };
    }

    if (MEMORY_TOOL_NAMES.has(tool)) {
      const localVerdict = run.guard.checkLocal();
      if (!localVerdict.allowed) {
        this.emitNoticeOnce(t, run.guard, localVerdict.notice);
        return failure(localVerdict.modelMessage);
      }
      run.guard.recordLocal();
      this.event(t, { type: 'tool_call', id: callId, name: tool, input: boundEventInput(args), status: 'running' });
      const res = executeMemoryTool(this.db, t.workspaceId, tool, args);
      this.event(t, { type: 'tool_call', id: callId, name: tool, input: boundEventInput(args), status: res.ok ? 'completed' : 'failed', output: res.text.slice(0, 4500) });
      return { success: res.ok, contentItems: [{ type: 'inputText', text: res.text }] };
    }

    let effectiveTool = tool;
    let effectiveArgs = args;
    if (tool === 'session_send_attachment') {
      const query = String(args?.attachment ?? '').trim();
      const match = this.db.attachments(t.sessionId).find((a: any) => a.id === query || a.name === query);
      if (!match) return failure(`Attachment not found: ${query}`);
      const { bytes } = await this.host.readAttachmentBytes(t.sessionId, match.id);
      if (bytes.includes(0) || bytes.length > 131072) {
        return failure('Only UTF-8 text attachments up to 128 KiB can be copied via session_send_attachment.');
      }
      effectiveTool = 'workspace_write_file';
      effectiveArgs = { path: args.path, content: bytes.toString('utf8'), mode: 'rewrite', expectedRevision: args.expectedRevision };
    }

    try { normalize(effectiveTool, effectiveArgs, run.sandbox); }
    catch {
      return failure(
        effectiveTool === 'workspace_read_file'
          ? 'Invalid arguments. Use a relative path, integer line offset, and 1 to 500 lines.'
          : 'Invalid arguments. Follow the advertised schema.',
      );
    }

    const inputHash = hash({ tool: effectiveTool, args: effectiveArgs });
    const existingDb = this.db.getTurnCall(t.id, callId);
    const legacyPrev = !existingDb ? current.calls?.find((c: any) => c.id === callId) : null;
    const previous = existingDb ?? (legacyPrev ? { callId: legacyPrev.id, inputHash: legacyPrev.inputHash, counted: true } : null);
    if (previous && previous.inputHash !== inputHash) return failure('Conflicting tool call.');
    if (!previous?.counted) {
      const verdict = run.guard.checkWorkspace(effectiveTool, inputHash);
      if (!verdict.allowed) {
        this.emitNoticeOnce(t, run.guard, verdict.notice);
        return failure(verdict.modelMessage);
      }
    }
    const eventInput = boundEventInput(args);
    if (!previous) {
      this.db.tx(() => {
        this.db.upsertTurnCall({
          turnId: t.id,
          sessionId: t.sessionId,
          callId,
          tool,
          effectiveTool,
          inputHash,
          argsSummary: summarizeCallArgs(args),
          state: 'pending',
          counted: false,
        });
        this.db.append(t.sessionId, { type: 'tool_call', id: callId, name: tool, input: eventInput, status: 'running', engine: 'codex' });
      });
      this.host.emit('events', t.sessionId);
    }
    const abortPreDispatch = (message: string, uiOutput = message) => {
      if (!previous?.counted) {
        this.db.tx(() => {
          this.db.updateTurnCall(t.id, callId, { state: 'aborted', ok: false, consumed: true, counted: false });
          this.db.append(t.sessionId, { type: 'tool_call', id: callId, name: tool, input: eventInput, status: 'failed', output: uiOutput, engine: 'codex' });
        });
        this.host.emit('events', t.sessionId);
      }
      return failure(message);
    };
    const h = await this.host.host(current);
    if (run.ending || this.turn(t.id).cancelRequested) return abortPreDispatch('Turn stopped.', '已停止。');
    const waitAlive = setInterval(() => run.touch?.(), 15000);
    waitAlive.unref?.();
    return this.host
      .withWorkspaceLock(t.workspaceId, async () => {
        clearInterval(waitAlive);
        if (run.ending || this.turn(t.id).cancelRequested) return abortPreDispatch('Turn stopped.', '已停止。');
        const readyInfo = await this.waitForWorkspaceReady(current, run, 20000);
        run.touch?.();
        let allowedTools: any[];
        try { allowedTools = await this.workspaceTools(current, readyInfo); }
        catch (err: any) {
          return abortPreDispatch(err?.message === 'LOCAL_PERMISSION_CHANGED' ? 'Workspace permission changed.' : 'Workspace unavailable.');
        }
        if (!allowedTools.some((item) => item.name === effectiveTool)) {
          return abortPreDispatch('Workspace permission changed.');
        }
        let ticket: any;
        try {
          ticket = await h.executor.issue(callId, effectiveTool, effectiveArgs);
        } catch (err) {
          if (!run.ending && !this.turn(t.id)?.cancelRequested) {
            const outcome = run.guard.recordWorkspaceOutcome(effectiveTool, inputHash, false);
            if (outcome.circuitTrippedNow) this.emitNoticeOnce(t, run.guard, outcome.notice);
          }
          throw err;
        }
        const alreadyCounted = Boolean(this.db.getTurnCall(t.id, callId)?.counted || legacyPrev);
        this.db.tx(() => {
          this.db.updateTurnCall(t.id, callId, { operationId: ticket.operationId, state: 'dispatched', counted: true });
          this.save(t.id, { operationId: ticket.operationId });
        });
        if (!alreadyCounted) run.guard.recordWorkspaceDispatched(effectiveTool);
        const saved = this.db.get('codexResults', ticket.operationId);
        if (saved) {
          await h.executor.consumeAfterPersist(saved.receipt);
          this.db.tx(() => {
            this.db.updateTurnCall(t.id, callId, {
              operationId: ticket.operationId,
              state: saved.reply?.success === false ? 'failed' : 'completed',
              ok: saved.reply?.success !== false,
              consumed: true,
              counted: true,
            });
            this.db.deleteRecord('codexResults', ticket.operationId);
          });
          return appendCodexWarning(saved.reply, run.guard.softWarning(effectiveTool));
        }
        if (run.ending || this.turn(t.id).cancelRequested) {
          await this.broker(current, 'stopTurn', turnScope(current));
          return failure('Turn stopped.');
        }
        try {
          let result = await h.client.callTool({ name: effectiveTool, arguments: effectiveArgs, _meta: { 'anywhere/callTicket': ticket.ticket } });
          const until = Date.now() + 180000;
          let outputSeq = 0;
          let notReceivedCancelSent = false;
          let preparedSince: number | null = null;
          while (!result?.structuredContent?.task?.resultReady) {
            run.touch?.();
            const task = result?.structuredContent?.task;
            if (run.ending || Date.now() > until) {
              if (!run.ending && task && task.state !== 'unknown' && !task.cancelRequested) {
                await h.client.callTool({ name: 'workspace_task_cancel', arguments: { operationId: ticket.operationId } }).catch(() => {});
              }
              throw Error('WORKSPACE_RESULT_PENDING');
            }
            if (!task) {
              if (this.turn(t.id)?.cancelRequested && !notReceivedCancelSent) {
                notReceivedCancelSent = true;
                result = await h.client.callTool({ name: 'workspace_task_cancel', arguments: { operationId: ticket.operationId } });
                continue;
              }
              await delay(150);
              result = await h.client.callTool({ name: 'workspace_task_status', arguments: { operationId: ticket.operationId } });
              continue;
            }
            const taskState = task.state;
            if (taskState === 'unknown') throw Error('WORKSPACE_RESULT_PENDING');
            if (taskState === 'prepared') {
              preparedSince ??= Date.now();
              if (!notReceivedCancelSent && (this.turn(t.id)?.cancelRequested || Date.now() - preparedSince >= 3000)) {
                notReceivedCancelSent = true;
                result = await h.client.callTool({ name: 'workspace_task_cancel', arguments: { operationId: ticket.operationId } });
                if (result?.structuredContent?.task?.resultReady) break;
              }
            } else {
              preparedSince = null;
            }
            if (taskState === 'not_received' && !notReceivedCancelSent) {
              notReceivedCancelSent = true;
              result = await h.client.callTool({ name: 'workspace_task_cancel', arguments: { operationId: ticket.operationId } });
              if (result?.structuredContent?.task?.resultReady) break;
            }
            const receivedSeq = task.receivedSeq ?? 0;
            if (receivedSeq > outputSeq) {
              try {
                const out = await h.executor.output(ticket.operationId, outputSeq);
                const chunk = out.rows.map((r: any) => r.data).join('');
                if (chunk) this.host.delta(t.sessionId, { kind: 'tool_output', id: callId, text: chunk });
                outputSeq = out.nextSeq;
              } catch {}
            }
            await delay(60);
            result = await h.client.callTool({ name: 'workspace_task_status', arguments: { operationId: ticket.operationId } });
          }
          return await this.capture(current, { id: callId, tool, effectiveTool, args, inputHash }, h, ticket.operationId, result, { guard: run.guard });
        } catch (err) {
          if (!run.ending && !this.turn(t.id)?.cancelRequested) {
            const outcome = run.guard.recordWorkspaceOutcome(effectiveTool, inputHash, false);
            if (outcome.circuitTrippedNow) this.emitNoticeOnce(t, run.guard, outcome.notice);
          }
          throw err;
        }
      })
      .finally(() => clearInterval(waitAlive));
  }

  async capture(t: any, call: any, h: any, operationId: string, result: any, { guard }: { guard?: any } = {}): Promise<any> {
    const data = result.structuredContent;
    const task = data?.task;
    if (!task?.resultReady || task.operationId !== operationId || data.workspaceId !== t.workspaceId) {
      throw Error('WORKSPACE_RESULT_PENDING');
    }
    const items = result.content ?? data.result?.response?.content ?? [];
    const text = items.filter((x: any) => x.type === 'text').map((x: any) => x.text).join('\n');
    const ok = !result.isError && task.state === 'succeeded';
    const contentItems: any[] = [];
    for (const item of items) {
      if (item.type === 'image' && item.data && item.mimeType) {
        contentItems.push({ type: 'inputImage', imageUrl: `data:${item.mimeType};base64,${item.data}` });
      }
    }
    contentItems.push({ type: 'inputText', text: text || task.state });
    const reply = { success: ok, contentItems };
    const receipt = { operationId, resultDigest: task.resultDigest, receiptId: 'codex:' + operationId };
    const eventInput = boundEventInput(call.args);
    const hadCaptured = Boolean(this.db.get('codexResults', operationId) || this.db.get('receipts', operationId));
    const toolImages = (!hadCaptured && items.some((x: any) => x.type === 'image'))
      ? await this.host.saveToolImages(t.sessionId, items, call.tool)
      : [];
    this.db.tx(() => {
      const alreadyCaptured = Boolean(this.db.get('codexResults', operationId) || this.db.get('receipts', operationId));
      if (!alreadyCaptured) {
        this.db.put('codexResults', operationId, { receipt, reply, task, callId: call.id, fileVersions: data.result?.fileVersions });
        for (const version of data.result?.fileVersions ?? []) {
          this.db.put('revisions', hash({ sessionId: t.sessionId, workspaceId: t.workspaceId, path: version.path }), version);
        }
        this.db.append(t.sessionId, {
          type: 'tool_call', id: call.id, name: call.tool, input: eventInput,
          status: ok ? 'completed' : 'failed', output: text.slice(0, 8000), engine: 'codex',
          ...(toolImages.length ? { images: toolImages } : {}),
        });
      }
      this.db.updateTurnCall(t.id, call.id, { operationId, state: ok ? 'completed' : 'failed', ok, counted: true });
    });
    this.host.emit('events', t.sessionId);
    await h.executor.consumeAfterPersist(receipt);
    this.db.tx(() => {
      this.db.updateTurnCall(t.id, call.id, { consumed: true });
      this.db.deleteRecord('codexResults', operationId);
    });
    if (guard) {
      const effectiveTool = call.effectiveTool ?? call.tool;
      const outcome = guard.recordWorkspaceOutcome(effectiveTool, call.inputHash ?? '', ok);
      if (outcome.circuitTrippedNow) this.emitNoticeOnce(t, guard, outcome.notice);
      return appendCodexWarning(reply, guard.softWarning(effectiveTool));
    }
    return reply;
  }

  async settleWorkspaceOp(ownerTurn: any, opId: string, callId: string, callRec: any, exec: any): Promise<boolean> {
    const saved = this.db.get('codexResults', opId);
    if (saved) {
      await exec.consumeAfterPersist(saved.receipt);
      this.db.tx(() => {
        if (callId) {
          this.db.updateTurnCall(ownerTurn.id, callId, {
            operationId: opId,
            state: saved.reply?.success === false ? 'failed' : 'completed',
            ok: saved.reply?.success !== false,
            consumed: true,
            counted: true,
          });
        }
        this.db.deleteRecord('codexResults', opId);
      });
      return true;
    }
    const status = await exec.status(opId);
    if (!status?.structuredContent?.task?.resultReady) return false;
    const tc = callId ? this.db.getTurnCall(ownerTurn.id, callId) : null;
    await this.capture(
      ownerTurn,
      {
        id: callId || opId,
        tool: tc?.tool ?? callRec.toolName,
        effectiveTool: tc?.effectiveTool ?? callRec.toolName,
        args: tc?.argsSummary ?? callRec.params?.args?.arguments ?? callRec.params?.args ?? {},
        inputHash: tc?.inputHash ?? callRec.inputHash ?? '',
      },
      { executor: exec },
      opId,
      status,
    );
    return true;
  }

  async restoreConversation(app: CodexAppServer, threadId: string, t: any): Promise<void> {
    const before = t.historyBefore ?? 0;
    const history = new CodexReplay();
    const promptMap = new Map<string, any>();
    let cursor = 0;
    let pages = 0;
    while (cursor < before) {
      const page = this.db.page(t.sessionId, cursor);
      if (!page.events.length || page.throughSeq <= cursor) throw Error('SESSION_HISTORY_INCOMPLETE');
      for (const { seq, event } of page.events) {
        if (seq > before) break;
        if (event.type === 'user_message') {
          history.message(seq, 'user', describeAttachments(event.text, [], event.localFiles));
        } else if (event.type === 'assistant_text') {
          history.message(seq, 'assistant', event.text);
        } else if (event.type === 'tool_call' && ['completed', 'failed'].includes(event.status)) {
          history.tool(seq, event);
        } else if (event.type === 'question_prompt') {
          promptMap.set(event.id, event);
          const txt = formatQuestionPromptTranscript(event);
          if (txt) history.message(seq, 'assistant', txt);
        } else if (event.type === 'question_answer') {
          const txt = formatQuestionAnswerTranscript(event, promptMap.get(event.id));
          promptMap.delete(event.id);
          if (txt) history.message(seq, 'user', txt);
        }
      }
      cursor = page.throughSeq;
      if (++pages % 16 === 0) await delay(0);
    }
    const items = history.items();
    if (items.length) await app.call('thread/inject_items', { threadId, items });
  }

  async run(t: any): Promise<void> {
    const startedAt = Date.now();
    const socket = createConnection(this.socketPath);
    const connected = once(socket, 'connect');
    socket.on('error', () => {});
    const initialOptions = (() => { try { return this.host.session(t.sessionId)?.options ?? {}; } catch { return {}; } })();
    const isPersistent = initialOptions.effort === 'persistent';
    const isAutonomous = Boolean(initialOptions.autonomous);
    const turnIdleTimeoutMs = isPersistent ? this.persistentIdleTimeoutMs : this.idleTimeoutMs;
    const turnMaxTurnTimeoutMs = isPersistent ? this.persistentMaxTurnTimeoutMs : this.maxTurnTimeoutMs;
    const turnToolBudget = isPersistent
      ? this.persistentToolBudget
      : isAutonomous
        ? this.autonomousToolBudget
        : this.toolBudget;
    const run: any = {
      socket,
      ready: Promise.withResolvers<string | null>(),
      end: Promise.withResolvers<any>(),
      queue: Promise.resolve(),
      messages: [],
      thoughts: [],
      deltaByItem: new Map<string, string>(),
      persistedMessageIds: new Set<string>(),
      persistedThoughtIds: new Set<string>(),
      flushedDeltaPrefix: new Map<string, string>(),
      flushedPartialCount: 0,
      steerSeq: 0,
      timeoutCode: null,
      usage: null,
      context: null,
      model: null,
      tools: new Set<string>(),
      pendingQuestionId: null,
      guard: new TurnToolGuard(turnToolBudget, this.db.listTurnCalls(t.id), { autonomous: isAutonomous }),
    };
    run.end.promise.catch(() => {});
    this.active.set(t.id, run);
    const initialModel = initialOptions.model ?? null;
    this.host?.emit?.('turn_start', { turnId: t.id, sessionId: t.sessionId, engine: 'codex', model: initialModel, startedAt });
    const app = new CodexAppServer({
      experimentalApi: true,
      initializeTimeoutMs: 85000,
      transport: { input: socket, output: socket },
      onExit: () => run.end.reject(Error(run.timeoutCode || 'CODEX_DISCONNECTED')),
      onRequest: (method, params) => {
        if (method === 'item/tool/requestUserInput') {
          const work = run.queue.then(() => this.handleRequestUserInput(t, run, params));
          run.queue = work.catch(() => {});
          return work.catch(() => ({ answers: {} }));
        }
        const work = run.queue.then(() => this.call(t, run, method, params));
        run.queue = work.catch(() => {});
        return work.catch((e: any) => failure(e.message));
      },
    });
    run.app = app;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    let interruptCloseTimer: ReturnType<typeof setTimeout> | null = null;
    const triggerTimeout = (code: string) => {
      if (run.timeoutCode || run.ending) return;
      run.timeoutCode = code;
      if (run.turnId) {
        const settle = () => {
          if (interruptCloseTimer) { clearTimeout(interruptCloseTimer); interruptCloseTimer = null; }
          run.end.reject(Error(code));
        };
        interruptCloseTimer = setTimeout(settle, 80);
        interruptCloseTimer.unref?.();
        run.app.call('turn/interrupt', { threadId: run.threadId, turnId: run.turnId }).then(settle, settle);
      } else {
        run.end.reject(Error(code));
      }
    };
    const pauseIdle = () => {
      if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
    };
    const resetIdle = () => {
      if (run.pendingQuestionId) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => triggerTimeout('CODEX_IDLE_TIMEOUT'), turnIdleTimeoutMs);
    };
    run.touch = resetIdle;
    run.pauseIdle = pauseIdle;
    resetIdle();
    const maxTimer = setTimeout(() => triggerTimeout('CODEX_MAX_TURN_TIMEOUT'), turnMaxTurnTimeoutMs);
    app.onNotification((method, p) => {
      if (p.threadId !== run.threadId || !p.threadId) return;
      resetIdle();
      if (method === 'item/agentMessage/delta' && typeof p.delta === 'string' && p.delta) {
        const key = String(p.itemId ?? t.id);
        run.deltaByItem.set(key, (run.deltaByItem.get(key) ?? '') + p.delta);
        this.host.delta(t.sessionId, { kind: 'text', id: p.itemId ?? t.id, text: p.delta });
      }
      if ((method === 'item/reasoning/summaryTextDelta' || method === 'item/reasoning/textDelta') && typeof p.delta === 'string' && p.delta) {
        this.host.delta(t.sessionId, { kind: 'thinking', id: p.itemId ?? t.id, text: p.delta });
      }
      if (method === 'thread/tokenUsage/updated' && p.tokenUsage?.last) {
        run.usage = p.tokenUsage.last;
        const used =
          typeof p.tokenUsage.last.totalTokens === 'number'
            ? p.tokenUsage.last.totalTokens
            : (p.tokenUsage.last.inputTokens ?? 0) + (p.tokenUsage.last.outputTokens ?? 0);
        const window =
          typeof p.tokenUsage.modelContextWindow === 'number' && p.tokenUsage.modelContextWindow > 0
            ? p.tokenUsage.modelContextWindow
            : (run.context?.window ?? null);
        if (typeof used === 'number' && Number.isFinite(used)) {
          run.context = { used, ...(window ? { window } : {}) };
          this.host.delta(t.sessionId, { kind: 'context', used, window: window ?? undefined });
        }
      }
      if (method === 'account/rateLimits/updated' && p.rateLimits) {
        const parsed = normalizeCodexQuota({ rateLimits: p.rateLimits });
        if (parsed.status === 'ok') {
          this.lastRateLimits = parsed;
          this.host?.emit?.('quota_update', parsed);
        }
      }
      if (method === 'item/completed' && p.item?.type === 'reasoning') {
        const txt = Array.isArray(p.item.summary)
          ? p.item.summary.map((s: any) => (typeof s === 'string' ? s : (s.text ?? ''))).join('\n').trim()
          : typeof p.item.text === 'string'
            ? p.item.text.trim()
            : '';
        if (txt) run.thoughts.push({ turnId: p.turnId, id: p.item.id, text: txt.slice(0, 6000) });
      }
      if (method === 'item/completed' && p.item?.type === 'agentMessage') {
        if (p.item.id) run.deltaByItem.delete(String(p.item.id));
        if (p.item.phase !== 'commentary') {
          run.messages.push({ turnId: p.turnId, id: p.item.id, text: p.item.text });
        }
      }
      if (method === 'turn/completed') run.end.resolve(p.turn);
    });
    let outcome = 'interrupted';
    let persistedOutput = false;
    try {
      const [tools] = await Promise.all([this.workspaceTools(t), connected]);
      run.tools = new Set(tools.map((tool) => tool.name));
      run.sandbox = tools.sandbox;
      run.guard.setReadOnlyTools(tools.filter((tool) => tool.annotations?.readOnlyHint).map((tool) => tool.name));
      const session = this.host.session(t.sessionId);
      const saved = session.codexThreadId;
      const opts = session.options ?? {};
      const signature = hash(tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }))
        .sort((a, b) => a.name.localeCompare(b.name)));
      // Before 0.12.2 only sorted tool names were persisted. Match that exact
      // format once, then persist the full signature for future schema changes.
      const legacyMatch = session.codexToolSet === JSON.stringify(tools.map(tool => tool.name).sort());
      const resume = saved && !session.codexContextExceeded && (session.codexToolSet === signature || legacyMatch);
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
      const common = {
        cwd: this.cwd,
        sandbox: 'read-only',
        approvalPolicy: 'never',
        ...(opts.model ? { model: opts.model } : {}),
        developerInstructions: [
          deviceInstructions(hasAtts, this.cwd),
          THINKING_LANGUAGE_INSTRUCTIONS,
          browserHint,
          pluginHint,
          skillsHint,
          memoryInstructions,
          autonomousHint,
        ]
          .filter(Boolean)
          .join('\n\n'),
        config: { web_search: 'disabled' },
      };
      if (this.turn(t.id).cancelRequested) throw Error('TURN_STOPPED');
      const thread = resume
        ? await app.call('thread/resume', { ...common, threadId: saved, excludeTurns: true })
        : await app.call('thread/start', {
            ...common,
            environments: [],
            selectedCapabilityRoots: [],
            ephemeral: false,
            dynamicTools: tools.map(({ name, description, inputSchema }) => ({
              type: 'function',
              name,
              description,
              inputSchema,
              deferLoading: false,
            })),
          });
      if (resume && thread.thread.id !== saved) throw Error('SESSION_TARGET_MISMATCH');
      run.threadId = thread.thread.id;
      run.model = opts.model ?? thread.model ?? null;
      if (saved && !resume) await this.restoreConversation(app, run.threadId, t);
      this.db.tx(() => {
        const s = this.host.session(t.sessionId);
        if (s.activeTurnId !== t.id || s.codexThreadId !== saved) throw Error('SESSION_TARGET_MISMATCH');
        this.db.put('sessions', s.id, { ...s, codexThreadId: run.threadId, codexToolSet: signature, codexContextExceeded: undefined });
        this.save(t.id, { threadId: run.threadId, model: run.model, state: 'running' });
      });
      if (this.turn(t.id).cancelRequested) throw Error('TURN_STOPPED');
      const atts = t.attachments ?? [];
      const localFiles = t.localFiles ?? [];
      const images = atts.filter((a: any) => IMAGE_MIMES.has(a.mime) && a.size <= 10 * 1024 * 1024);
      const promptText = describeAttachments(t.text, atts, localFiles);
      const turnInput = [
        { type: 'text', text: promptText },
        ...images.map((a: any) => ({ type: 'localImage', path: a.path })),
      ];
      const { turn } = await app.call('turn/start', {
        threadId: run.threadId,
        environments: [],
        effort: opts.effort ?? 'medium',
        ...(opts.model ? { model: opts.model } : {}),
        input: turnInput,
      });
      run.turnId = turn.id;
      this.save(t.id, { modelTurnId: turn.id, binding: { ...t.binding, turnId: turn.id } });
      run.ready.resolve(turn.id);
      this.host.emit('state');
      if (this.turn(t.id).cancelRequested) await this.interrupt(t.id);
      const ended = await run.end.promise;
      if (run.timeoutCode) throw Error(run.timeoutCode);
      if (ended.id !== turn.id) throw Error('CODEX_TURN_INCOMPLETE');
      if (ended.status !== 'completed') throw Error(contextExceeded(ended.error) ? CONTEXT_EXCEEDED : 'CODEX_TURN_INCOMPLETE');
      await run.queue;
      if (this.turn(t.id).cancelRequested) throw Error('TURN_STOPPED');
      const hasAnyMessage =
        run.messages.some((m: any) => m.turnId === turn.id && typeof m.text === 'string' && m.text.length) ||
        run.persistedMessageIds.size > 0 ||
        run.flushedPartialCount > 0;
      if (!hasAnyMessage) throw Error('CODEX_EMPTY_RESPONSE');
      const turnMessages = run.messages.filter((m: any) => (!run.turnId || m.turnId === run.turnId) && typeof m.text === 'string' && m.text.length);
      const lastMsg = turnMessages[turnMessages.length - 1] ?? null;
      const autonomousDone = Boolean(lastMsg && hasAutonomousDoneMarker(lastMsg.text));
      if (autonomousDone && lastMsg) {
        lastMsg.text = stripAutonomousDoneMarker(lastMsg.text) || '任务已全部完成。';
      }
      const durationMs = ended.durationMs ?? (Date.now() - startedAt);
      const usage = run.usage
        ? { inputTokens: run.usage.inputTokens, outputTokens: run.usage.outputTokens, cachedInputTokens: run.usage.cachedInputTokens }
        : undefined;
      this.db.tx(() => {
        this.flushLiveOutputInTx(t, run, { includePartial: false, final: true });
        this.save(t.id, {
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
      const rawErr = cancelRequested ? 'TURN_STOPPED' : (run.timeoutCode || (contextExceeded(error) ? CONTEXT_EXCEEDED : String(error.message)));
      const usage = run.usage
        ? { inputTokens: run.usage.inputTokens, outputTokens: run.usage.outputTokens, cachedInputTokens: run.usage.cachedInputTokens }
        : undefined;
      this.db.tx(() => {
        if (!persistedOutput) {
          this.flushLiveOutputInTx(t, run, { includePartial: true, final: true });
          persistedOutput = true;
        }
        this.save(t.id, {
          error: rawErr.slice(0, 280),
          durationMs: Date.now() - startedAt,
          circuitBroken: Boolean(run.guard?.circuitBroken),
          budgetExhausted: run.guard?.budgetExhaustedReason ?? null,
          budgetWarned: Boolean(run.guard?.budgetWarned),
          hasPendingQuestion: Boolean(run.pendingQuestionId),
          ...(usage ? { usage } : {}),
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
      run.ready.resolve(null);
      this.cancelPendingQuestion(t.id, { cancelled: true });
      app.stop();
      socket.destroy();
      await run.queue;
      this.save(t.id, { modelOutcome: outcome });
      try { await this.reconcile(this.turn(t.id)); }
      finally { this.active.delete(t.id); }
    }
  }

  flushLiveOutputInTx(t: any, run: any, { includePartial = false, final = false } = {}): void {
    const eligibleThoughts = run.thoughts.filter(
      (th: any) => (!run.turnId || th.turnId === run.turnId) && th.text && !run.persistedThoughtIds.has(th.id),
    );
    for (const th of eligibleThoughts) {
      run.persistedThoughtIds.add(th.id);
      this.db.append(t.sessionId, { type: 'thinking', id: th.id, text: th.text, engine: 'codex' });
    }
    const eligibleMsgs = run.messages.filter(
      (m: any) => (!run.turnId || m.turnId === run.turnId) && typeof m.text === 'string' && m.text.length && !run.persistedMessageIds.has(m.id),
    );
    for (const m of eligibleMsgs) {
      run.persistedMessageIds.add(m.id);
      const key = String(m.id ?? '');
      const flushedPrefix = key ? (run.flushedDeltaPrefix.get(key) ?? '') : '';
      let remaining = m.text;
      if (flushedPrefix) {
        run.flushedDeltaPrefix.delete(key);
        if (remaining.startsWith(flushedPrefix)) remaining = remaining.slice(flushedPrefix.length);
        else if (remaining === flushedPrefix) remaining = '';
      }
      const cleanText = sanitizeHostPlaceholderLinks(remaining, this.cwd);
      if (!cleanText.trim()) continue;
      const idBase = flushedPrefix ? `${m.id}-cont` : String(m.id);
      for (let pos = 0; pos < cleanText.length; pos += 16000) {
        this.db.append(t.sessionId, { type: 'assistant_text', id: `${idBase}-${pos}`, text: cleanText.slice(pos, pos + 16000), engine: 'codex' });
      }
    }
    if (includePartial) {
      for (const [itemId, txt] of run.deltaByItem.entries()) {
        if (!txt || !txt.trim()) continue;
        const prevFlushed = run.flushedDeltaPrefix.get(itemId) ?? '';
        let chunk = txt;
        if (prevFlushed) {
          if (chunk.startsWith(prevFlushed)) chunk = chunk.slice(prevFlushed.length);
          else if (chunk === prevFlushed) chunk = '';
        }
        if (!chunk || !chunk.trim()) continue;
        const cleanText = sanitizeHostPlaceholderLinks(chunk, this.cwd);
        const tag = final ? 'partial' : `steer${run.steerSeq}`;
        for (let pos = 0; pos < cleanText.length; pos += 16000) {
          this.db.append(t.sessionId, { type: 'assistant_text', id: `${itemId}-${tag}-${pos}`, text: cleanText.slice(pos, pos + 16000), engine: 'codex' });
        }
        run.flushedDeltaPrefix.set(itemId, txt);
        run.flushedPartialCount++;
      }
    }
  }

  canNativeSteer(id: string): boolean {
    const run = this.active.get(id);
    const t = this.turn(id);
    return Boolean(run && run.app && run.threadId && run.turnId && !run.ending && t && !t.done && !t.cancelRequested);
  }

  async steer(id: string, { requestId, text, attachments = [], publicAttachments = [], localFiles = [] }: any): Promise<any> {
    const run = this.active.get(id);
    const t = this.turn(id);
    if (!run || !run.app || !run.threadId || !run.turnId || run.ending || !t || t.done || t.cancelRequested) {
      return { ok: false, reason: 'NOT_STEERABLE' };
    }
    if (run.pendingQuestionId) {
      this.cancelPendingQuestion(id, { cancelled: false });
    }
    const images = attachments.filter((a: any) => IMAGE_MIMES.has(a.mime) && a.size <= 10 * 1024 * 1024);
    const promptText = describeAttachments(text, attachments, localFiles);
    const input = [
      { type: 'text', text: promptText },
      ...images.map((a: any) => ({ type: 'localImage', path: a.path })),
    ];
    run.touch?.();
    try {
      await run.app.call('turn/steer', {
        threadId: run.threadId,
        expectedTurnId: run.turnId,
        input,
      });
    } catch (error: any) {
      return { ok: false, reason: 'RPC_FAILED', error: String(error?.message || 'STEER_FAILED') };
    }
    run.touch?.();
    let userEvent: any = null;
    this.db.tx(() => {
      run.steerSeq = (run.steerSeq ?? 0) + 1;
      this.flushLiveOutputInTx(t, run, { includePartial: true, final: false });
      userEvent = this.db.append(t.sessionId, {
        type: 'user_message',
        text,
        requestId,
        steered: true,
        steerMode: 'native',
        ...(publicAttachments.length ? { attachments: publicAttachments } : {}),
        ...(localFiles.length ? { localFiles } : {}),
      });
    });
    this.host.delta(t.sessionId, { kind: 'live_reset', turnId: t.id });
    this.host.emit('events', t.sessionId);
    this.host.emit('state');
    return {
      ok: true,
      turnId: t.id,
      userEvent,
      acceptedSeq: userEvent?.seq ?? this.host.session(t.sessionId).lastSeq,
      steerMode: 'native',
    };
  }

  async interrupt(id: string): Promise<void> {
    const run = this.active.get(id);
    const t = this.turn(id);
    this.cancelPendingQuestion(id, { cancelled: true });
    if (run?.turnId) {
      await run.app.call('turn/interrupt', { threadId: run.threadId, turnId: run.turnId }).catch(() => {});
    }
    if (t?.modelTurnId && (this.db.hasTurnCalls(id) || t.calls?.length)) {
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
            if (!this.db.get('codexUnsubmitted', t.id + ':' + call.callId)) {
              this.db.append(t.sessionId, {
                type: 'tool_call', id: call.callId, name: call.tool, input: boundEventInput(call.argsSummary),
                status: 'failed', output: '未提交到设备。', engine: 'codex',
              });
              this.db.put('codexUnsubmitted', t.id + ':' + call.callId, true);
            }
            if (!call.legacy) this.db.updateTurnCall(t.id, call.callId, { state: 'unsubmitted', ok: false, consumed: true, counted: false });
          });
          continue;
        }
        hasOperation = true;
        const opId = found.operationId;
        opIds.add(opId);
        const saved = this.db.get('codexResults', opId);
        if (saved) {
          await h.executor.consumeAfterPersist(saved.receipt);
          if (!call.legacy) {
            this.db.updateTurnCall(t.id, call.callId, {
              operationId: opId,
              state: saved.reply?.success === false ? 'failed' : 'completed',
              ok: saved.reply?.success !== false,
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
          : formatCodexInterruptLabel(latest.error);
      const endRow = this.db.append(t.sessionId, {
        type: 'turn_end', turnId: t.id, ok: state === 'succeeded', engine: 'codex',
        ...(steeredCancel ? { steered: true } : {}),
        ...(state === 'succeeded' ? {} : { error: label }),
        ...(latest.durationMs ? { durationMs: latest.durationMs } : {}),
        ...(latest.model ? { model: latest.model } : {}),
        ...(latest.usage ? { usage: latest.usage } : {}),
        ...(latest.context ? { context: latest.context } : {}),
        ...(toolCalls ? { toolCalls } : {}),
      });
      this.save(t.id, { state, done: true, consumed: true, endedSeq: endRow.seq, ...(toolCalls ? { toolCalls } : {}) });
      for (const opId of opIds) this.db.deleteRecord('codexResults', opId);
      for (const call of finalCalls) {
        if (call.operationId) this.db.deleteRecord('codexResults', call.operationId);
        this.db.deleteRecord('codexUnsubmitted', t.id + ':' + call.callId);
      }
      const s = this.host.session(t.sessionId);
      const contextUsage = latest.context
        ? { used: latest.context.used, window: latest.context.window ?? s.contextUsage?.window ?? null, engine: 'codex', model: latest.model ?? s.contextUsage?.model ?? null, updatedAt: Date.now() }
        : s.contextUsage;
      const nextSession = { ...s, ...(s.activeTurnId === t.id ? { activeTurnId: null } : {}), ...(contextUsage ? { contextUsage } : {}) };
      // Never retry the failed request implicitly. Rebuild only on the next send.
      if (state === 'interrupted' && latest.error === CONTEXT_EXCEEDED && s.activeTurnId === t.id) {
        nextSession.codexContextExceeded = true;
      }
      if (s.activeTurnId === t.id || latest.context) this.db.put('sessions', s.id, nextSession);
    });
    if (finalized) {
      this.host?.emit?.('turn_end', {
        turnId: t.id,
        sessionId: t.sessionId,
        engine: 'codex',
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

  private setCompactOverflow(session: any, exceeded: boolean): void {
    this.db.tx(() => {
      const cur = this.db.get('sessions', session.id);
      if (!cur || cur.activeTurnId || cur.codexThreadId !== session.codexThreadId) return;
      this.db.put('sessions', cur.id, { ...cur, codexContextExceeded: exceeded || undefined });
    });
  }

  async compact(session: any): Promise<any> {
    if (!session?.codexThreadId) throw Error('NOTHING_TO_COMPACT');
    const socket = createConnection(this.socketPath);
    const connected = once(socket, 'connect');
    socket.on('error', () => {});
    const end = Promise.withResolvers<any>();
    end.promise.catch(() => {});
    let app: CodexAppServer | null = null;
    let afterContext: { used: number; window?: number } | null = null;
    let compacted = false;
    const timeout = setTimeout(() => end.reject(Error('COMPACT_TIMEOUT')), 120000);
    try {
      await Promise.race([connected, delay(6000).then(() => { throw Error('CODEX_CONNECT_TIMEOUT'); })]);
      app = new CodexAppServer({
        experimentalApi: true,
        initializeTimeoutMs: 30000,
        transport: { input: socket, output: socket },
        onExit: () => end.reject(Error('CODEX_DISCONNECTED')),
      });
      app.onNotification((method, p) => {
        if (p?.threadId && p.threadId !== session.codexThreadId) return;
        if (method === 'thread/tokenUsage/updated' && p.tokenUsage?.last) {
          const used =
            typeof p.tokenUsage.last.totalTokens === 'number'
              ? p.tokenUsage.last.totalTokens
              : (p.tokenUsage.last.inputTokens ?? 0) + (p.tokenUsage.last.outputTokens ?? 0);
          const window =
            typeof p.tokenUsage.modelContextWindow === 'number' && p.tokenUsage.modelContextWindow > 0
              ? p.tokenUsage.modelContextWindow
              : (afterContext?.window ?? session.contextUsage?.window ?? null);
          if (typeof used === 'number' && Number.isFinite(used)) afterContext = { used, ...(window ? { window } : {}) };
        }
        if (method === 'thread/compacted') compacted = true;
        if (method === 'turn/completed') end.resolve(p.turn);
      });
      const opts = session.options ?? {};
      const resumed = await app.call('thread/resume', {
        cwd: this.cwd,
        sandbox: 'read-only',
        approvalPolicy: 'never',
        ...(opts.model ? { model: opts.model } : {}),
        threadId: session.codexThreadId,
        excludeTurns: true,
        config: { web_search: 'disabled' },
      });
      await app.call('thread/compact/start', { threadId: session.codexThreadId });
      const ended = await end.promise;
      if (ended?.status && ended.status !== 'completed') {
        throw Error(contextExceeded(ended.error) ? CONTEXT_EXCEEDED : 'COMPACT_FAILED');
      }
      if (session.codexContextExceeded) this.setCompactOverflow(session, false);
      return {
        engine: 'codex',
        model: opts.model ?? resumed?.model ?? session.contextUsage?.model ?? null,
        before: session.contextUsage ?? null,
        after: afterContext,
        compacted: compacted || true,
      };
    } catch (error) {
      if (!contextExceeded(error)) throw error;
      this.setCompactOverflow(session, true);
      throw Error(CONTEXT_EXCEEDED);
    } finally {
      clearTimeout(timeout);
      try { app?.stop(); } catch {}
      try { socket.destroy(); } catch {}
    }
  }

  async close(): Promise<void> {
    for (const [id, run] of this.active) {
      run.end.reject(Error('HOST_SHUTDOWN'));
      if (run.turnId) await this.interrupt(id);
      run.socket.destroy();
    }
  }
}
