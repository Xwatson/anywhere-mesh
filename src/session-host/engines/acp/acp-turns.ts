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
  stripAgyQuestionFallback,
} from '../../questions.ts';
import { sanitizeHostPlaceholderLinks } from '../../file-links.ts';
import {
  IMAGE_MIMES,
  McpWorkspaceBridge,
  THINKING_LANGUAGE_INSTRUCTIONS,
  describeAttachments,
} from '../../transport/mcp-bridge-server.ts';
import { AcpConnection } from './acp-connection.ts';
import {
  ANTIGRAVITY_ACP_DIALECT,
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_MAX_SCHEDULE_IDLE_MS,
  extractScheduleWaitMs,
  isScheduleToolUpdate,
} from './dialects/antigravity-dialect.ts';
import type { AcpDialect } from './dialects/acp-dialect.ts';
import type { TurnEngine } from '../types.ts';

const MCP_NAME = 'anywhere_workspace';
const MCP_PREFIX = `mcp_${MCP_NAME}_`;
const DEFAULT_MAX_TURN_TIMEOUT_MS = 2 * 60 * 60 * 1000;
const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max'];
const DEFAULT_MODELS = {
  models: [
    { id: 'gemini-4-neon', name: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', isDefault: true },
    { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
    { id: 'gemini-4-argon', name: 'Gemini 4 Argon', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
    { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
    { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
    { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
  ],
};

function modelParts(slug: unknown): { id: string; effort?: string } {
  const match = String(slug || '').match(/^(.+)-(low|medium|high|xhigh|max)$/);
  return match ? { id: match[1]!, effort: match[2]! } : { id: String(slug || '') };
}

function groupAvailableModels(session: any): any[] {
  const available = session?.models?.availableModels ?? [];
  const models = new Map<string, any>();
  for (const item of available) {
    const slug = item.modelId ?? item.id;
    const label = item.name ?? slug;
    if (!slug) continue;
    const { id, effort } = modelParts(slug);
    const name = effort ? label.replace(/\s+\((?:low|medium|high|xhigh|max)\)$/i, '') : label;
    const entry = models.get(id) ?? { id, name, efforts: [], defaultEffort: undefined, isDefault: false };
    if (effort && !entry.efforts.includes(effort)) entry.efforts.push(effort);
    if (session?.models?.currentModelId === slug) {
      entry.isDefault = true;
      if (effort) entry.defaultEffort = effort;
    }
    models.set(id, entry);
  }
  return [...models.values()].map((m) => ({
    ...m,
    efforts: EFFORT_ORDER.filter((e) => m.efforts.includes(e)),
    defaultEffort: m.defaultEffort ?? (m.efforts.includes('medium') ? 'medium' : m.efforts[0]),
  }));
}

function deviceInstructions(hasAttachments: boolean, cwd = ''): string {
  const att = hasAttachments ? ' Use session_read_attachment/session_send_attachment for non-image attachments.' : '';
  const placeholderHint = cwd ? ` (${cwd})` : '';
  return `The project is on a remote device; this host has no project files. Never call built-in local file/shell tools—only use ${MCP_NAME} (${MCP_PREFIX}*) tools with relative paths. Tool calls cross a remote link and incur per-call overhead: prefer batching reads with workspace_read_files (up to 5 files at once) and structured tools (workspace_search, workspace_list_directory) inside the workspace, combine related read-only shell checks into fewer compound commands, and avoid repeatedly wrapping commands in interactive login shells (like "zsh -lic" or "bash -lic") unless a required tool is missing from PATH. When a message includes [Local file references], those files/folders already exist at the given absolute paths on the user's remote device—read or process them directly there (use workspace_read_file if inside the workspace, or workspace_run with the given path if outside) instead of asking the user to upload them. When referencing project files in your replies, use workspace-relative markdown links such as [notes.md](docs/notes.md) or [notes.md](docs/notes.md#L10-L20)—never prepend this host's placeholder working directory${placeholderHint} or emit file:// URLs pointing to it. To show generated or workspace images (PNG, JPG, GIF, WebP, SVG) directly to the user, call session_show_image or embed Markdown images ![alt](relative/path.png). When waiting on long-running background commands, keep any single schedule timer <= 300 seconds (5 minutes) and re-check progress rather than sleeping silently for longer.${att}`;
}

const turnScope = (t: any) => ({ sessionId: t.sessionId, turnId: t.binding.turnId, turnEpoch: t.binding.turnEpoch });

function formatAntigravityInterruptLabel(error: unknown): string {
  if (error === 'ANTIGRAVITY_IDLE_TIMEOUT') return 'Antigravity 回合中断：长时间无响应（ANTIGRAVITY_IDLE_TIMEOUT）';
  if (error === 'ANTIGRAVITY_MAX_TURN_TIMEOUT') return 'Antigravity 回合中断：达到单回合最大时长上限（ANTIGRAVITY_MAX_TURN_TIMEOUT）';
  if (typeof error === 'string' && error.startsWith('ANTIGRAVITY_TIMEOUT:')) {
    return `Antigravity 请求超时（${error.slice('ANTIGRAVITY_TIMEOUT:'.length)}）`;
  }
  return error ? `Antigravity 回合中断：${error}` : 'Antigravity 回合中断，请查看工具记录后重新发送。';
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

function agyGroupLabel(name: unknown): string {
  const s = String(name ?? '').trim();
  if (!s) return '模型额度';
  if (/^gemini\s*models?$/i.test(s)) return 'Gemini 模型';
  if (/^claude\s*(?:and|\/|&)\s*gpt/i.test(s)) return 'Claude / GPT 模型';
  return s;
}

function agyWindowLabel(bucket: any): string {
  const raw = String(bucket.displayName ?? bucket.window ?? bucket.bucketType ?? bucket.bucketId ?? '').trim();
  const low = raw.toLowerCase();
  if (/5.?hour|five.?hour|short.?term|\b5h\b/.test(low)) return '5 小时窗口';
  if (/week|7.?day/.test(low)) return '7 天窗口';
  if (/daily|24.?hour|\b24h\b|\b1d\b/.test(low)) return '24 小时窗口';
  return raw || '额度窗口';
}

function normalizeAgyBucket(bucket: any, idx: number) {
  if (!bucket || typeof bucket !== 'object') return null;
  const resetsAt = parseEpochMs(bucket.resetTime ?? bucket.resetsAt ?? bucket.reset_time);
  let remainingPercent: number | null = null;
  if (typeof bucket.remainingFraction === 'number' && Number.isFinite(bucket.remainingFraction)) {
    remainingPercent = bucket.remainingFraction <= 1 ? bucket.remainingFraction * 100 : bucket.remainingFraction;
  } else if (typeof bucket.remaining_fraction === 'number' && Number.isFinite(bucket.remaining_fraction)) {
    remainingPercent = bucket.remaining_fraction <= 1 ? bucket.remaining_fraction * 100 : bucket.remaining_fraction;
  } else if (typeof bucket.remainingPercent === 'number' && Number.isFinite(bucket.remainingPercent)) {
    remainingPercent = bucket.remainingPercent;
  } else if (typeof bucket.usedPercent === 'number' && Number.isFinite(bucket.usedPercent)) {
    remainingPercent = 100 - bucket.usedPercent;
  } else if (typeof bucket.usedFraction === 'number' && Number.isFinite(bucket.usedFraction)) {
    remainingPercent = (1 - bucket.usedFraction) * 100;
  } else if (resetsAt) {
    remainingPercent = 0;
  }
  if (remainingPercent === null) return null;
  const clampedRemaining = Math.max(0, Math.min(100, remainingPercent));
  const remainingPercentExact = Math.round(clampedRemaining * 10000) / 10000;
  const usedPercentExact = Math.round((100 - clampedRemaining) * 10000) / 10000;
  remainingPercent = Math.max(0, Math.min(100, Math.round(clampedRemaining * 10) / 10));
  const usedPercent = Math.max(0, Math.min(100, Math.round((100 - remainingPercent) * 10) / 10));
  return {
    id: String(bucket.id ?? bucket.bucketId ?? bucket.bucketType ?? bucket.window ?? idx),
    label: agyWindowLabel(bucket),
    usedPercent,
    remainingPercent,
    usedPercentExact,
    remainingPercentExact,
    ...(resetsAt ? { resetsAt } : {}),
  };
}

function agyWindowRank(w: { id: string; label: string }): number {
  const key = `${w.id} ${w.label}`.toLowerCase();
  if (/5h|5.?小时|five|short/.test(key)) return 0;
  if (/24h|24.?小时|daily|1d/.test(key)) return 1;
  if (/week|7.?天/.test(key)) return 2;
  return 3;
}

export function normalizeAntigravityQuota(raw: any) {
  const container = raw?.command?.data ?? raw?.response ?? raw?.data ?? raw?.result ?? raw ?? {};
  const groups: any[] = [];
  const rawGroups = Array.isArray(container.groups)
    ? container.groups
    : Array.isArray(container.quotaGroups)
      ? container.quotaGroups
      : null;
  if (rawGroups) {
    for (let i = 0; i < rawGroups.length; i++) {
      const g = rawGroups[i];
      if (!g || typeof g !== 'object') continue;
      const rawBuckets = Array.isArray(g.buckets)
        ? g.buckets
        : Array.isArray(g.windows)
          ? g.windows
          : Array.isArray(g.limits)
            ? g.limits
            : [];
      const windows = rawBuckets
        .map((b: any, idx: number) => normalizeAgyBucket(b, idx))
        .filter(Boolean)
        .sort((a: any, b: any) => agyWindowRank(a) - agyWindowRank(b));
      if (windows.length) {
        groups.push({
          id: String(g.groupId ?? g.id ?? i),
          name: agyGroupLabel(g.groupName ?? g.displayName ?? g.name ?? g.label),
          windows,
        });
      }
    }
  }
  if (!groups.length) {
    const rawModels = Array.isArray(container.models)
      ? container.models
      : Array.isArray(container.modelConfigs)
        ? container.modelConfigs
        : null;
    if (rawModels) {
      const windows = rawModels
        .map((m: any, idx: number) => {
          const info = m?.quotaInfo ?? m;
          const w = normalizeAgyBucket(info, idx);
          if (!w) return null;
          return { ...w, label: m?.displayName ?? m?.label ?? m?.name ?? m?.modelId ?? w.label };
        })
        .filter(Boolean);
      if (windows.length) groups.push({ id: 'models', name: '模型额度', windows });
    }
  }
  const plan = container.planType ?? container.subscriptionTier ?? container.tier ?? raw?.planType ?? null;
  const rawCredits = container.credits ?? raw?.credits ?? null;
  const credits =
    rawCredits && typeof rawCredits === 'object' && (rawCredits.hasCredits || rawCredits.unlimited || rawCredits.balance != null || rawCredits.remaining != null)
      ? {
          hasCredits: Boolean(rawCredits.hasCredits ?? true),
          unlimited: Boolean(rawCredits.unlimited),
          ...(rawCredits.balance != null ? { balance: String(rawCredits.balance) } : rawCredits.remaining != null ? { balance: String(rawCredits.remaining) } : {}),
        }
      : null;
  const rawSummary = !groups.length && typeof raw?.rawText === 'string' && raw.rawText.trim() ? raw.rawText.trim().slice(0, 600) : null;
  return {
    engine: 'antigravity',
    label: 'Antigravity',
    status: groups.length || credits || rawSummary ? 'ok' : 'unavailable',
    ...(typeof plan === 'string' && plan.trim() ? { plan: plan.trim() } : {}),
    ...(credits ? { credits } : {}),
    ...(rawSummary ? { rawSummary } : {}),
    groups,
    fetchedAt: Date.now(),
  };
}

async function configureAcpSession(acp: AcpConnection, session: any, { model, effort }: any = {}): Promise<string | null> {
  const { sessionId } = session;
  let configs: any[] = session.configOptions ?? [];
  const getConfig = (cat: string) => configs.find((item) => item.category === cat || item.id === cat);
  const setConfig = async (option: any, value: string) => {
    if (!option || option.currentValue === value) return;
    const res = await acp.call('session/set_config_option', { sessionId, configId: option.id, value });
    if (Array.isArray(res?.configOptions) && res.configOptions.length) configs = res.configOptions;
  };
  let appliedModel: string | null = session.models?.currentModelId ?? null;
  const modelOpt = getConfig('model');
  if (modelOpt) {
    if (model) {
      const choice = modelOpt.options?.find(({ value }: any) => value === model || modelParts(value).id === model);
      if (choice) await setConfig(modelOpt, choice.value);
    }
    const chosen = getConfig('model')?.currentValue ?? modelOpt.currentValue;
    const thoughtOpt = getConfig('thought_level');
    if (effort && thoughtOpt?.options?.some((o: any) => o.value === effort)) {
      await setConfig(thoughtOpt, effort);
    }
    const level = getConfig('thought_level')?.currentValue;
    appliedModel = level ? `${chosen}-${level}` : chosen;
  } else if (model || effort) {
    const currentParts = appliedModel ? modelParts(appliedModel) : { id: '' };
    const desired = model ?? currentParts.id;
    const variants = (session.models?.availableModels ?? []).filter(({ modelId }: any) => modelParts(modelId).id === desired);
    const chosen = effort
      ? variants.find(({ modelId }: any) => modelParts(modelId).effort === effort)?.modelId
      : (desired === currentParts.id ? appliedModel : variants[0]?.modelId);
    if (chosen && chosen !== appliedModel) {
      await acp.call('session/set_model', { sessionId, modelId: chosen });
      appliedModel = chosen;
    }
  }
  return appliedModel;
}

export { isScheduleToolUpdate, extractScheduleWaitMs };

export class AntigravityTurns implements TurnEngine {
  readonly name = 'antigravity' as const;
  host: any;
  db: any;
  socketPath: string;
  cwd: string;
  bridgePath: string;
  nodePath: string;
  mcpDir: string;
  dialect: AcpDialect;
  mcpBridge: McpWorkspaceBridge;
  toolBudget: ReturnType<typeof resolveToolBudget>;
  autonomousToolBudget: ReturnType<typeof resolveToolBudget>;
  idleTimeoutMs: number;
  maxTurnTimeoutMs: number;
  maxScheduleIdleMs: number;
  active: Map<string, any>;
  pendingQuestions: Map<string, any>;
  modelCache: { models: any[] } | null;
  modelCacheAt: number;
  modelRefresh: Promise<{ models: any[] }> | null;

  constructor(
    host: any,
    socketPath: string,
    cwd: string,
    {
      bridgePath,
      nodePath = process.execPath,
      mcpDir,
      dialect = ANTIGRAVITY_ACP_DIALECT,
      toolBudget,
      autonomousToolBudget,
      idleTimeoutMs,
      maxTurnTimeoutMs,
      maxScheduleIdleMs,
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
    this.dialect = dialect;
    this.mcpBridge = new McpWorkspaceBridge({
      host,
      engineName: 'antigravity',
      resultsTable: 'agyResults',
      unsubmittedTable: 'agyUnsubmitted',
      callIdPrefix: 'agy',
      receiptPrefix: 'antigravity',
    });
    const hasCustomToolBudget = Boolean(toolBudget && typeof toolBudget === 'object' && Object.keys(toolBudget).length);
    this.toolBudget = resolveToolBudget(toolBudget);
    this.autonomousToolBudget = resolveToolBudget(autonomousToolBudget ?? (hasCustomToolBudget ? toolBudget : DEFAULT_AUTONOMOUS_TOOL_BUDGET));
    this.idleTimeoutMs = Number.isFinite(idleTimeoutMs) && idleTimeoutMs > 0 ? idleTimeoutMs : DEFAULT_IDLE_TIMEOUT_MS;
    this.maxTurnTimeoutMs = Number.isFinite(maxTurnTimeoutMs) && maxTurnTimeoutMs > 0 ? maxTurnTimeoutMs : DEFAULT_MAX_TURN_TIMEOUT_MS;
    this.maxScheduleIdleMs =
      Number.isFinite(maxScheduleIdleMs) && maxScheduleIdleMs > 0
        ? maxScheduleIdleMs
        : Math.min(this.maxTurnTimeoutMs, DEFAULT_MAX_SCHEDULE_IDLE_MS);
    this.active = new Map();
    this.pendingQuestions = new Map();
    this.modelCache = null;
    this.modelCacheAt = 0;
    this.modelRefresh = null;
  }

  turn(id: string): any { return this.db.get('turns', id); }
  save(id: string, changes: Record<string, any>): void { this.db.put('turns', id, { ...this.turn(id), ...changes }); }
  event(t: any, event: Record<string, any>): void { this.mcpBridge.event(t, event); }
  broker(t: any, method: string, args?: any): Promise<any> { return this.mcpBridge.broker(t, method, args); }
  emitNoticeOnce(t: any, guard: any, notice: any): void { this.mcpBridge.emitNoticeOnce(t, guard, notice); }
  listTurnCallsWithLegacy(t: any): any[] { return this.mcpBridge.listTurnCallsWithLegacy(t); }
  canCompact(session: any): boolean { return Boolean(session?.agySessionId); }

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
      if (pending.run) pending.run.liveQuestionId = null;
      try {
        this.db.append(pending.sessionId, {
          type: 'question_answer',
          id: qid,
          engine: 'antigravity',
          skipped: true,
          ...(cancelled ? { cancelled: true } : {}),
          answers: Object.fromEntries(pending.questions.map((q: any) => [q.id, []])),
        });
        this.host.emit('events', pending.sessionId);
        this.host.emit('state');
      } catch {}
      try {
        pending.acp?.reply(pending.rpcId, pending.encodeReply({}, true, cancelled));
      } catch {}
    }
  }

  answerQuestion(sessionId: string, questionId: string, rawAnswers: Record<string, any> = {}, skipped = false) {
    const pending = this.pendingQuestions.get(questionId);
    if (!pending || pending.sessionId !== sessionId) throw Error('QUESTION_NOT_FOUND');
    const { answers, displayAnswers } = normalizeSubmittedAnswers(pending.questions, rawAnswers, skipped);
    this.pendingQuestions.delete(questionId);
    if (pending.run) {
      pending.run.liveQuestionId = null;
      pending.run.touch?.();
    }
    this.db.append(sessionId, {
      type: 'question_answer',
      id: questionId,
      engine: 'antigravity',
      skipped: Boolean(skipped),
      answers: displayAnswers,
    });
    this.host.emit('events', sessionId);
    this.host.emit('state');
    const payload = pending.encodeReply(answers, Boolean(skipped), false);
    pending.acp.reply(pending.rpcId, payload);
    return { ok: true, mode: 'live', sessionId, questionId, skipped: Boolean(skipped) };
  }

  refreshModels(): Promise<{ models: any[] }> {
    if (this.modelRefresh) return this.modelRefresh;
    this.modelRefresh = (async () => {
      let socket: any;
      let acp: AcpConnection | undefined;
      try {
        socket = createConnection(this.socketPath);
        await Promise.race([once(socket, 'connect'), delay(4000).then(() => { throw Error('TIMEOUT'); })]);
        acp = new AcpConnection(socket, () => {});
        const init = await acp.call(
          'initialize',
          {
            protocolVersion: 1,
            clientInfo: { name: 'telra', title: 'Telra', version: '0.9.0' },
            clientCapabilities: this.dialect.clientCapabilities,
          },
          8000,
        );
        if (init.protocolVersion !== 1) throw Error('ACP_VERSION');
        const session = await acp.call('session/new', { cwd: this.cwd, mcpServers: [] }, 10000);
        const models = groupAvailableModels(session);
        if (models.length) {
          this.modelCache = { models };
          this.modelCacheAt = Date.now();
          return this.modelCache;
        }
      } catch {}
      finally {
        try { acp?.close(); } catch {}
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
    let acp: AcpConnection | undefined;
    const ac = new AbortController();
    try {
      socket = createConnection(this.socketPath);
      await Promise.race([once(socket, 'connect'), delay(4000, undefined, { signal: ac.signal }).then(() => { throw Error('TIMEOUT'); })]);
      acp = new AcpConnection(socket, () => {});
      const res = await acp.call('anywhere/quota', {}, 22000);
      return normalizeAntigravityQuota(res);
    } catch (error: any) {
      const msg = String(error?.message || 'QUOTA_UNAVAILABLE');
      return {
        engine: 'antigravity',
        label: 'Antigravity',
        status: 'error',
        error: /TIMEOUT/i.test(msg)
          ? '查询 Antigravity 额度超时，请稍后重试。'
          : /auth|login|登录/i.test(msg)
            ? 'Antigravity 尚未登录，请在服务器运行 agy 登录。'
            : /method not found|-32601|unsupported/i.test(msg)
              ? '服务端 Antigravity 代理尚未升级以支持额度查询。'
              : '暂时无法获取 Antigravity 额度信息。',
        groups: [],
        fetchedAt: Date.now(),
      };
    } finally {
      ac.abort();
      try { acp?.close(); } catch {}
      try { socket?.destroy(); } catch {}
    }
  }

  workspaceTools(t: any, preloadedRemote: any = null) {
    return this.mcpBridge.workspaceTools(t, preloadedRemote);
  }

  handleSessionReadAttachment(t: any, args: any) {
    return this.mcpBridge.handleSessionReadAttachment(t, args);
  }

  waitForWorkspaceReady(t: any, run: any, waitMs = 20000) {
    return this.mcpBridge.waitForWorkspaceReady(t, run, waitMs);
  }

  invokeMcpTool(t: any, run: any, params: any) {
    return this.mcpBridge.invokeMcpTool(t, run, params);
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

  startMcpBridgeServer(t: any, run: any, tools: any[]) {
    return this.mcpBridge.startServerForTurn(t, run, tools, {
      mcpDir: this.mcpDir,
      socketPrefix: 'agy-mcp',
      strictSchema: this.dialect.strictMcpSchema,
    });
  }

  private clearSavedSessionId(sessionId: string): void {
    try {
      const cur = this.host.session(sessionId);
      if (cur.agySessionId) {
        this.db.put('sessions', cur.id, { ...cur, agySessionId: null, agyToolSet: null });
      }
    } catch {}
  }

  async run(t: any): Promise<void> {
    const startedAt = Date.now();
    const initialOptions = (() => { try { return this.host.session(t.sessionId)?.options ?? {}; } catch { return {}; } })();
    const isAutonomous = Boolean(initialOptions.autonomous);
    const turnToolBudget = isAutonomous ? this.autonomousToolBudget : this.toolBudget;
    const run: any = {
      socket: null,
      acp: null,
      sessionId: null,
      mcpServer: null,
      queue: Promise.resolve(),
      tools: new Set<string>(),
      callSeq: 0,
      ending: false,
      prompting: false,
      timeoutCode: null,
      text: '',
      thinking: '',
      usage: null,
      context: null,
      model: null,
      liveQuestionId: null,
      pendingQuestion: null,
      suppressQuestionFallback: false,
      questionFallbackBuf: '',
      guard: new TurnToolGuard(turnToolBudget, this.db.listTurnCalls(t.id), { autonomous: isAutonomous }),
    };
    this.active.set(t.id, run);
    const initialModel = initialOptions.model ?? null;
    this.host?.emit?.('turn_start', { turnId: t.id, sessionId: t.sessionId, engine: 'antigravity', model: initialModel, startedAt });

    let outcome = 'interrupted';
    let persistedOutput = false;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    let idleDeadline = 0;
    let cancelCloseTimer: ReturnType<typeof setTimeout> | null = null;

    const triggerTimeout = (code: string) => {
      if (run.timeoutCode || run.ending) return;
      run.timeoutCode = code;
      run.ending = true;
      if (run.acp && run.sessionId && run.prompting) {
        try { run.acp.notify('session/cancel', { sessionId: run.sessionId }); } catch {}
        cancelCloseTimer = setTimeout(() => { run.acp?.close(Error(code)); }, 50);
        cancelCloseTimer.unref?.();
      } else {
        run.acp?.close(Error(code));
      }
    };
    const pauseIdle = () => {
      if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
    };
    const armIdle = (waitMs: number, { preserveLonger = true } = {}) => {
      if (run.liveQuestionId) return;
      const desired = Date.now() + waitMs;
      const nextDeadline = preserveLonger ? Math.max(idleDeadline, desired) : desired;
      idleDeadline = nextDeadline;
      if (idleTimer) clearTimeout(idleTimer);
      const delayMs = Math.max(1, nextDeadline - Date.now());
      idleTimer = setTimeout(() => { triggerTimeout('ANTIGRAVITY_IDLE_TIMEOUT'); }, delayMs);
    };
    const resetIdle = () => armIdle(this.idleTimeoutMs, { preserveLonger: true });
    run.touch = resetIdle;
    run.pauseIdle = pauseIdle;
    resetIdle();
    const maxTimer = setTimeout(() => { triggerTimeout('ANTIGRAVITY_MAX_TURN_TIMEOUT'); }, this.maxTurnTimeoutMs);

    try {
      const tools = await this.workspaceTools(t);
      run.tools = new Set(tools.map((tool) => tool.name));
      run.sandbox = tools.sandbox;
      run.guard.setReadOnlyTools(tools.filter((tool) => tool.annotations?.readOnlyHint).map((tool) => tool.name));
      run.mcpServer = await this.startMcpBridgeServer(t, run, tools);

      const session = this.host.session(t.sessionId);
      const opts = session.options ?? {};
      const signature = JSON.stringify(tools.map((tool) => tool.name).sort());
      const hasAtts = this.db.attachments(t.sessionId).length > 0;
      let wantResume = Boolean(session.agySessionId && session.agyToolSet === signature);
      const projectDocs = (!wantResume && tools.some((tool) => tool.name === 'workspace_read_files'))
        ? await this.host.preloadProjectDocs(t)
        : [];
      const projectLabel = this.host.workspaces.get(t.workspaceId)?.label ?? '';
      const memoryInstructions = buildMemoryInstructions({
        store: this.db,
        workspaceId: t.workspaceId,
        projectLabel,
        projectDocs,
      });
      const mcpServers = [
        {
          name: MCP_NAME,
          command: this.nodePath,
          args: [this.bridgePath],
          env: [
            { name: 'ANYWHERE_MCP_SOCKET', value: run.mcpServer.socketPath },
            { name: 'ANYWHERE_MCP_TOKEN', value: run.mcpServer.token },
          ],
        },
      ];
      const browserHint = browserInstructions(tools.sandbox);
      const pluginHint = pluginInstructions(tools.sandbox);
      const skillsHint = projectSkillsInstructions(tools.sandbox);
      const autonomousHint = opts.autonomous ? AUTONOMOUS_INSTRUCTIONS : '';
      const appendPrompt = [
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
      const sessionParams = {
        cwd: this.cwd,
        mcpServers,
        _meta: this.dialect.systemPromptMeta(appendPrompt),
      };

      const atts = t.attachments ?? [];
      const localFiles = t.localFiles ?? [];
      const images = atts.filter((a: any) => IMAGE_MIMES.has(a.mime) && a.size <= 10 * 1024 * 1024);
      const imageBlocks: any[] = [];
      for (const img of images) {
        const { bytes } = await this.host.readAttachmentBytes(t.sessionId, img.id);
        imageBlocks.push({ type: 'image', mimeType: img.mime, data: bytes.toString('base64') });
      }

      let result: any = null;
      let retriedPoisonedSession = false;

      while (true) {
        const socket = createConnection(this.socketPath);
        run.socket = socket;
        socket.on('error', () => {});
        await once(socket, 'connect');

        const acp = new AcpConnection(socket, (msg) => {
          resetIdle();
          const { id, method, params } = msg;
          if (id !== undefined) {
            const interactive = this.dialect.parseInteractiveRequest(method ?? '', params);
            if (interactive && (!params?.sessionId || params.sessionId === run.sessionId)) {
              if (run.ending || this.turn(t.id).cancelRequested) {
                acp.reply(id, interactive.encodeReply({}, true, true));
                return;
              }
              const questionId = randomUUID();
              run.liveQuestionId = questionId;
              pauseIdle();
              this.db.append(t.sessionId, {
                type: 'question_prompt',
                id: questionId,
                turnId: t.id,
                engine: 'antigravity',
                mode: 'live',
                questions: interactive.questions,
              });
              this.pendingQuestions.set(questionId, {
                id: questionId,
                sessionId: t.sessionId,
                turnId: t.id,
                rpcId: id,
                acp,
                run,
                questions: interactive.questions,
                encodeReply: interactive.encodeReply,
              });
              this.host.emit('events', t.sessionId);
              this.host.emit('state');
              return;
            }
            if (method === 'session/request_permission' && params?.sessionId === run.sessionId) {
              const toolName = String(params?.toolCall?.name ?? '');
              const permOpts = Array.isArray(params?.options) ? params.options : [];
              const allowId = permOpts.find((o: any) => o.kind === 'allow_once')?.optionId;
              const rejectId = permOpts.find((o: any) => o.kind === 'reject_once')?.optionId;
              if (toolName.startsWith(MCP_PREFIX) && allowId && !run.ending && !this.turn(t.id).cancelRequested) {
                acp.reply(id, { outcome: { outcome: 'selected', optionId: allowId } });
              } else {
                acp.reply(id, { outcome: rejectId ? { outcome: 'selected', optionId: rejectId } : { outcome: 'cancelled' } });
              }
              return;
            }
            acp.unsupported(id, method ?? '');
            return;
          }

          if (method === 'session/update' && params?.sessionId === run.sessionId && params?.update) {
            const u = params.update;
            if (u.sessionUpdate === 'usage_update' && typeof u.used === 'number' && Number.isFinite(u.used)) {
              const window = typeof u.size === 'number' && u.size > 0 ? u.size : (run.context?.window ?? 1048576);
              run.context = { used: u.used, window };
              this.host.delta(t.sessionId, { kind: 'context', used: u.used, window });
            } else if (run.prompting && (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') && u.name === 'ask_question') {
              const rawQs = u.args?.questions ?? u.rawInput?.questions;
              if (u.sessionUpdate === 'tool_call' || u.status === 'pending') {
                const questions = normalizeQuestions(rawQs);
                if (questions.length) {
                  run.pendingQuestion = {
                    id: run.pendingQuestion?.id || randomUUID(),
                    toolCallId: u.toolCallId ?? run.pendingQuestion?.toolCallId ?? null,
                    questions,
                  };
                  run.suppressQuestionFallback = true;
                }
              } else if (u.status === 'completed' && run.pendingQuestion && (!u.toolCallId || u.toolCallId === run.pendingQuestion.toolCallId)) {
                run.pendingQuestion = null;
                run.suppressQuestionFallback = false;
                if (run.questionFallbackBuf) {
                  run.text += run.questionFallbackBuf;
                  this.host.delta(t.sessionId, { kind: 'text', id: t.id, text: run.questionFallbackBuf });
                  run.questionFallbackBuf = '';
                }
              }
            } else if (run.prompting && (u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') && this.dialect.isScheduleToolUpdate(u)) {
              if (u.status === 'completed' || u.status === 'failed' || u.status === 'cancelled') {
                armIdle(this.idleTimeoutMs, { preserveLonger: false });
              } else {
                const waitMs = this.dialect.extractScheduleWaitMs(u, this.idleTimeoutMs, this.maxScheduleIdleMs);
                if (waitMs > 0) armIdle(waitMs, { preserveLonger: true });
              }
            } else if (run.prompting && u.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text' && u.content.text) {
              if (run.suppressQuestionFallback) {
                run.questionFallbackBuf += u.content.text;
              } else {
                run.text += u.content.text;
                this.host.delta(t.sessionId, { kind: 'text', id: t.id, text: u.content.text });
              }
            } else if (run.prompting && u.sessionUpdate === 'agent_thought_chunk' && u.content?.type === 'text' && u.content.text) {
              run.thinking += u.content.text;
              this.host.delta(t.sessionId, { kind: 'thinking', id: t.id, text: u.content.text });
            }
          }
        });
        run.acp = acp;

        const init = await acp.call('initialize', {
          protocolVersion: 1,
          clientInfo: { name: 'telra', title: 'Telra', version: '0.9.0' },
          clientCapabilities: this.dialect.clientCapabilities,
        });
        if (init.protocolVersion !== 1) throw Error('ANTIGRAVITY_PROTOCOL_UNSUPPORTED');

        if (this.turn(t.id).cancelRequested) throw Error('TURN_STOPPED');
        const savedId = wantResume ? session.agySessionId : null;
        let acpSession: any;
        let usedResume = false;
        if (wantResume && savedId) {
          try {
            acpSession = await acp.call('session/resume', { ...sessionParams, sessionId: savedId });
            usedResume = true;
          } catch (resumeErr) {
            if (!retriedPoisonedSession && this.dialect.isSessionLostError(resumeErr, savedId)) {
              retriedPoisonedSession = true;
              wantResume = false;
              this.clearSavedSessionId(t.sessionId);
              acpSession = await acp.call('session/new', sessionParams);
            } else {
              throw resumeErr;
            }
          }
        } else {
          acpSession = await acp.call('session/new', sessionParams);
        }

        if (!acpSession?.sessionId) throw Error('ANTIGRAVITY_NO_SESSION');
        run.sessionId = acpSession.sessionId;
        if (!this.modelCache) {
          const grouped = groupAvailableModels(acpSession);
          if (grouped.length) {
            this.modelCache = { models: grouped };
            this.modelCacheAt = Date.now();
          }
        }
        run.model = await configureAcpSession(acp, acpSession, opts);
        this.db.tx(() => {
          const s = this.host.session(t.sessionId);
          if (s.activeTurnId !== t.id) throw Error('SESSION_TARGET_MISMATCH');
          this.db.put('sessions', s.id, { ...s, agySessionId: run.sessionId, agyToolSet: signature });
          this.save(t.id, { agySessionId: run.sessionId, model: run.model, state: 'running', modelTurnId: t.id });
        });
        if (this.turn(t.id).cancelRequested) throw Error('TURN_STOPPED');

        const prefix = (!usedResume && t.historyBefore > 0) ? this.buildTranscriptPrefix(t) : '';
        const escapedUserText = this.dialect.escapePromptText(t.text);
        const promptText = prefix + describeAttachments(escapedUserText, atts, localFiles);

        run.prompting = true;
        try {
          result = await acp.call(
            'session/prompt',
            {
              sessionId: run.sessionId,
              prompt: [{ type: 'text', text: promptText }, ...imageBlocks],
            },
            0,
          );
        } catch (promptErr) {
          const canRebuild =
            usedResume &&
            !retriedPoisonedSession &&
            !this.turn(t.id).cancelRequested &&
            !run.timeoutCode &&
            run.callSeq === 0 &&
            this.dialect.isSessionLostError(promptErr, run.sessionId);
          if (canRebuild) {
            retriedPoisonedSession = true;
            wantResume = false;
            run.prompting = false;
            run.text = '';
            run.thinking = '';
            this.clearSavedSessionId(t.sessionId);
            try { acp.close(Error('SESSION_REBUILD_RETRY')); } catch {}
            try { socket.destroy(); } catch {}
            continue;
          }
          throw promptErr;
        }

        // Also detect session-loss notices emitted as plain reply text before any tool calls.
        if (
          usedResume &&
          !retriedPoisonedSession &&
          !this.turn(t.id).cancelRequested &&
          run.callSeq === 0 &&
          this.dialect.isSessionLostNotice(run.text)
        ) {
          retriedPoisonedSession = true;
          wantResume = false;
          run.prompting = false;
          run.text = '';
          run.thinking = '';
          this.clearSavedSessionId(t.sessionId);
          try { acp.close(Error('SESSION_REBUILD_RETRY')); } catch {}
          try { socket.destroy(); } catch {}
          continue;
        }

        break;
      }

      await run.queue;
      if (this.turn(t.id).cancelRequested) throw Error('TURN_STOPPED');
      if (run.timeoutCode) throw Error(run.timeoutCode);
      if (result?.stopReason && result.stopReason !== 'end_turn') {
        throw Error(`ANTIGRAVITY_STOP:${result.stopReason}`);
      }
      if (run.pendingQuestion) {
        if (run.questionFallbackBuf) {
          const extra = stripAgyQuestionFallback(run.questionFallbackBuf, run.pendingQuestion.questions);
          if (extra.trim()) run.text = run.text ? `${run.text.trimEnd()}\n\n${extra.trim()}` : extra.trim();
        }
        if (run.text.trim()) {
          run.text = stripAgyQuestionFallback(run.text, run.pendingQuestion.questions);
        }
      }
      if (!run.text.trim() && !run.pendingQuestion) throw Error('ANTIGRAVITY_EMPTY_RESPONSE');
      const autonomousDone = hasAutonomousDoneMarker(run.text);
      const finalText = autonomousDone ? (stripAutonomousDoneMarker(run.text) || '任务已全部完成。') : run.text;
      const durationMs = Date.now() - startedAt;
      const u = result?.usage;
      const usage = u ? { inputTokens: u.inputTokens, outputTokens: u.outputTokens, cachedInputTokens: u.cachedReadTokens } : undefined;
      this.db.tx(() => {
        if (run.thinking.trim()) {
          this.db.append(t.sessionId, { type: 'thinking', id: randomUUID(), text: run.thinking.trim().slice(0, 6000), engine: 'antigravity' });
        }
        if (finalText.trim()) {
          const cleanText = sanitizeHostPlaceholderLinks(finalText, this.cwd);
          for (let pos = 0; pos < cleanText.length; pos += 16000) {
            this.db.append(t.sessionId, { type: 'assistant_text', id: t.id + '-' + pos, text: cleanText.slice(pos, pos + 16000), engine: 'antigravity' });
          }
        }
        if (run.pendingQuestion) {
          this.db.append(t.sessionId, {
            type: 'question_prompt',
            id: run.pendingQuestion.id,
            turnId: t.id,
            engine: 'antigravity',
            mode: 'next_turn',
            questions: run.pendingQuestion.questions,
          });
        }
        this.save(t.id, {
          modelFinished: true,
          durationMs,
          usage,
          circuitBroken: Boolean(run.guard?.circuitBroken),
          budgetExhausted: run.guard?.budgetExhaustedReason ?? null,
          budgetWarned: Boolean(run.guard?.budgetWarned),
          hasPendingQuestion: Boolean(run.pendingQuestion || run.liveQuestionId),
          autonomousDone,
          ...(run.context ? { context: run.context } : {}),
          model: run.model,
        });
        persistedOutput = true;
      });
      outcome = 'succeeded';
    } catch (error: any) {
      if (this.dialect.isSessionLostError(error, run.sessionId)) {
        this.clearSavedSessionId(t.sessionId);
      }
      const cancelRequested = Boolean(this.turn(t.id).cancelRequested);
      const rawErr = cancelRequested ? 'TURN_STOPPED' : (run.timeoutCode || String(error.message));
      this.db.tx(() => {
        if (!persistedOutput) {
          if (run.thinking.trim()) {
            this.db.append(t.sessionId, { type: 'thinking', id: randomUUID(), text: run.thinking.trim().slice(0, 6000), engine: 'antigravity' });
          }
          if (run.text.trim()) {
            const cleanText = sanitizeHostPlaceholderLinks(run.text, this.cwd);
            for (let pos = 0; pos < cleanText.length; pos += 16000) {
              this.db.append(t.sessionId, { type: 'assistant_text', id: t.id + '-partial-' + pos, text: cleanText.slice(pos, pos + 16000), engine: 'antigravity' });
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
          hasPendingQuestion: Boolean(run.pendingQuestion || run.liveQuestionId),
          ...(run.context ? { context: run.context } : {}),
          ...(run.model ? { model: run.model } : {}),
        });
      });
      if (cancelRequested) outcome = 'cancelled';
    } finally {
      if (idleTimer) clearTimeout(idleTimer);
      if (cancelCloseTimer) clearTimeout(cancelCloseTimer);
      clearTimeout(maxTimer);
      run.ending = true;
      run.prompting = false;
      this.cancelPendingQuestion(t.id, { cancelled: true });
      run.acp?.close();
      run.socket?.destroy();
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
    if (run?.acp && run.sessionId && run.prompting) {
      run.acp.notify('session/cancel', { sessionId: run.sessionId });
      setTimeout(() => run.acp?.close(Error('TURN_STOPPED')), 3000).unref();
    } else {
      run?.acp?.close(Error('TURN_STOPPED'));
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
            if (!this.db.get('agyUnsubmitted', t.id + ':' + call.callId)) {
              this.db.append(t.sessionId, {
                type: 'tool_call', id: call.callId, name: call.tool, input: boundEventInput(call.argsSummary),
                status: 'failed', output: '未提交到设备。', engine: 'antigravity',
              });
              this.db.put('agyUnsubmitted', t.id + ':' + call.callId, true);
            }
            if (!call.legacy) this.db.updateTurnCall(t.id, call.callId, { state: 'unsubmitted', ok: false, consumed: true, counted: false });
          });
          continue;
        }
        hasOperation = true;
        const opId = found.operationId;
        opIds.add(opId);
        const saved = this.db.get('agyResults', opId);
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
          : formatAntigravityInterruptLabel(latest.error);
      const endRow = this.db.append(t.sessionId, {
        type: 'turn_end', turnId: t.id, ok: state === 'succeeded', engine: 'antigravity',
        ...(steeredCancel ? { steered: true } : {}),
        ...(state === 'succeeded' ? {} : { error: label }),
        ...(latest.durationMs ? { durationMs: latest.durationMs } : {}),
        ...(latest.model ? { model: latest.model } : {}),
        ...(latest.usage ? { usage: latest.usage } : {}),
        ...(latest.context ? { context: latest.context } : {}),
        ...(toolCalls ? { toolCalls } : {}),
      });
      this.save(t.id, { state, done: true, consumed: true, endedSeq: endRow.seq, ...(toolCalls ? { toolCalls } : {}) });
      for (const opId of opIds) this.db.deleteRecord('agyResults', opId);
      for (const call of finalCalls) {
        if (call.operationId) this.db.deleteRecord('agyResults', call.operationId);
        this.db.deleteRecord('agyUnsubmitted', t.id + ':' + call.callId);
      }
      const s = this.host.session(t.sessionId);
      const contextUsage = latest.context
        ? { used: latest.context.used, window: latest.context.window ?? s.contextUsage?.window ?? 1048576, engine: 'antigravity', model: latest.model ?? s.contextUsage?.model ?? null, updatedAt: Date.now() }
        : s.contextUsage;
      const nextSession = { ...s, ...(s.activeTurnId === t.id ? { activeTurnId: null } : {}), ...(contextUsage ? { contextUsage } : {}) };
      if (s.activeTurnId === t.id || latest.context) this.db.put('sessions', s.id, nextSession);
    });
    if (finalized) {
      this.host?.emit?.('turn_end', {
        turnId: t.id,
        sessionId: t.sessionId,
        engine: 'antigravity',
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
    if (!session?.agySessionId) throw Error('NOTHING_TO_COMPACT');
    const socket = createConnection(this.socketPath);
    const connected = once(socket, 'connect');
    socket.on('error', () => {});
    let acp: AcpConnection | null = null;
    let latestContext: { used: number; window: number } | null = null;
    let summaryText = '';
    let activeSessionId = session.agySessionId;
    try {
      await Promise.race([connected, delay(6000).then(() => { throw Error('ANTIGRAVITY_CONNECT_TIMEOUT'); })]);
      acp = new AcpConnection(socket, (msg) => {
        const { id, method, params } = msg;
        if (id !== undefined) {
          if (method === 'session/request_permission') {
            const permOpts = Array.isArray(params?.options) ? params.options : [];
            const rejectId = permOpts.find((o: any) => o.kind === 'reject_once')?.optionId;
            acp!.reply(id, { outcome: rejectId ? { outcome: 'selected', optionId: rejectId } : { outcome: 'cancelled' } });
            return;
          }
          acp!.unsupported(id, method ?? '');
          return;
        }
        if (method === 'session/update' && params?.sessionId === activeSessionId && params?.update) {
          const u = params.update;
          if (u.sessionUpdate === 'usage_update' && typeof u.used === 'number' && Number.isFinite(u.used)) {
            const window = typeof u.size === 'number' && u.size > 0 ? u.size : (latestContext?.window ?? session.contextUsage?.window ?? 1048576);
            latestContext = { used: u.used, window };
          } else if (u.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text' && u.content.text) {
            summaryText += u.content.text;
          }
        }
      });
      const init = await acp.call('initialize', {
        protocolVersion: 1,
        clientInfo: { name: 'telra', title: 'Telra', version: '0.9.0' },
        clientCapabilities: this.dialect.clientCapabilities,
      });
      if (init.protocolVersion !== 1) throw Error('ANTIGRAVITY_PROTOCOL_UNSUPPORTED');
      const acpSession = await acp.call('session/resume', {
        cwd: this.cwd,
        mcpServers: [],
        sessionId: session.agySessionId,
      });
      if (!acpSession?.sessionId) throw Error('ANTIGRAVITY_NO_SESSION');
      activeSessionId = acpSession.sessionId;
      await acp.call(
        'session/prompt',
        {
          sessionId: activeSessionId,
          prompt: [{ type: 'text', text: '/compact' }],
        },
        120000,
      );
      return {
        engine: 'antigravity',
        model: session.options?.model ?? session.contextUsage?.model ?? null,
        before: session.contextUsage ?? null,
        after: latestContext,
        summary: summaryText.trim().slice(0, 600),
        compacted: true,
      };
    } finally {
      try { acp?.close(); } catch {}
      try { socket.destroy(); } catch {}
    }
  }

  async close(): Promise<void> {
    for (const [id, run] of this.active) {
      run.ending = true;
      await this.interrupt(id);
      run.socket?.destroy();
    }
  }
}
