import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { control } from '../execution/control.ts';
import { WorkspaceExecutor } from '../workspace/executor.ts';
import { LIFECYCLE } from '../workspace/catalog.ts';
import { TERMINAL, exact, fail, hash } from '../execution/protocol.ts';
import { SessionStore, uuid, fields, text } from './store.ts';
import { parseMock } from './mock.ts';
import { TurnLaunchLimiter } from './launch-limiter.ts';
import { PROJECT_DOC_CANDIDATES, extractProjectDocsFromReadResult, normalizeMemoryScope } from './memory.ts';
import { formatAnswersForPrompt, normalizeSubmittedAnswers } from './questions.ts';
import { AUTONOMOUS_DONE_MARKER } from './tool-budget.ts';
import type { EngineName, TurnEngine } from './engines/types.ts';
import { inspectWorkspaceWithExecutor } from './workspace-inspect.ts';
import type { WorkspaceInspectParams } from './workspace-inspect.ts';

const WORKSPACE_IMAGE_MIMES: Record<string, string> = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
});
const TOOL_IMAGE_EXT: Record<string, string> = Object.freeze({
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/svg+xml': 'svg',
  'image/x-icon': 'ico',
  'image/bmp': 'bmp',
  'image/avif': 'avif',
});
const WORKSPACE_PLACEHOLDER_ROOTS = [
  '/var/lib/anywhere-wan-agy',
  '/var/lib/anywhere-wan-codex',
  '/var/lib/anywhere-wan-claude',
];

function normalizeWorkspaceImagePath(rawPath: unknown): { path: string; mime: string } {
  let p = String(rawPath || '').trim();
  if (!p || p.length > 1024 || /[\0\r\n]/.test(p)) fail('INVALID_IMAGE_PATH');
  p = p.replace(/\\/g, '/');
  for (const root of WORKSPACE_PLACEHOLDER_ROOTS) {
    if (p.startsWith(root + '/')) {
      p = p.slice(root.length + 1);
      break;
    }
  }
  p = p.replace(/^(?:\.\/)+/, '').replace(/\/{2,}/g, '/');
  if (!p || p.startsWith('/') || /^[A-Za-z]:\//.test(p)) fail('INVALID_IMAGE_PATH');
  const segs = p.split('/');
  if (segs.some((seg) => !seg || seg === '.' || seg === '..')) fail('INVALID_IMAGE_PATH');
  const mime = WORKSPACE_IMAGE_MIMES[extname(p).toLowerCase()];
  if (!mime) fail('UNSUPPORTED_IMAGE_FORMAT');
  return { path: p, mime };
}

function extractSvgPageText(rawText: unknown): { text: string; endLine: number | null; totalLines: number | null } {
  const lines = String(rawText || '').replace(/\r\n/g, '\n').split('\n');
  let totalLines: number | null = null;
  let endLine: number | null = null;
  if (lines.length && /^---\s+.*\(lines\s+(\d+)-(\d+)\s+of\s+(\d+)/.test(lines[lines.length - 1]!)) {
    const m = lines.pop()!.match(/\(lines\s+(\d+)-(\d+)\s+of\s+(\d+)/);
    if (m) {
      endLine = Number(m[2]);
      totalLines = Number(m[3]);
    }
  }
  const nonEmpty = lines.filter((l) => l.length > 0);
  const allNumbered = nonEmpty.length > 0 && nonEmpty.every((l) => /^\d+\t/.test(l));
  const cleaned = allNumbered ? lines.map((l) => l.replace(/^\d+\t/, '')) : lines;
  return { text: cleaned.join('\n'), endLine, totalLines };
}

function createDirectWorkspaceClient(executor: WorkspaceExecutor, { waitMs = 0 }: { waitMs?: number } = {}) {
  return {
    async callTool({ name, arguments: args = {}, _meta }: any = {}, _unused?: any, _opts?: any) {
      try {
        const lifecycle = LIFECYCLE.find((t) => t.name === name);
        if (lifecycle) {
          exact(args, Object.keys(lifecycle.inputSchema.properties));
          if (name === 'workspace_task_status') return await executor.status(args.operationId);
          if (name === 'workspace_task_cancel') return await executor.cancel(args.operationId);
          const value =
            name === 'workspace_capabilities'
              ? await executor.capabilities()
              : await executor.output(args.operationId, args.afterSeq ?? 0);
          return { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value };
        }
        const ticket = _meta?.['anywhere/callTicket'];
        if (typeof ticket !== 'string') fail('CALL_TICKET_REQUIRED');
        return await executor.invoke(name, args, ticket, { waitMs });
      } catch (error: any) {
        return {
          isError: true,
          content: [{ type: 'text', text: error.code ?? error.message }],
          structuredContent: {
            error: error.code ?? error.message,
            recovery: 'Use the same host call ticket to reconcile. An error response does not prove that execution did not occur.',
          },
        };
      }
    },
    async close() {},
  };
}

const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const MAX_PENDING_MESSAGES = 20;
const MAX_LOCAL_FILES = 16;
const sanitizeFileName = (name: unknown) =>
  basename(String(name || 'file')).replace(/[\x00-\x1f/\\<>:"|?*]/g, '_').trim().slice(0, 120) || 'file';

function normalizeLocalFiles(raw: unknown): any[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > MAX_LOCAL_FILES) throw Error('INVALID_FIELDS');
  const out: any[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw Error('INVALID_FIELDS');
    const path = typeof item.path === 'string' ? item.path.trim() : '';
    if (!path || path.length > 2048 || /[\0\r\n]/.test(path)) throw Error('INVALID_FIELDS');
    const rawName = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : basename(path);
    const name = rawName.replace(/[\0\r\n]/g, '').slice(0, 260) || 'file';
    const entry: Record<string, any> = { name, path };
    if (typeof item.size === 'number' && Number.isFinite(item.size) && item.size >= 0) entry.size = Math.floor(item.size);
    if (typeof item.mime === 'string' && item.mime.trim() && item.mime.length <= 120) entry.mime = item.mime.trim().toLowerCase();
    if (typeof item.isDirectory === 'boolean') entry.isDirectory = item.isDirectory;
    out.push(entry);
  }
  return out;
}

function publicPendingMessages(session: any): any[] {
  const list = Array.isArray(session?.pendingMessages) ? session.pendingMessages : [];
  return list.map((m: any) => ({
    id: m.id,
    requestId: m.requestId,
    text: m.text,
    ...(m.attachments?.length ? { attachments: m.attachments } : {}),
    ...(m.localFiles?.length ? { localFiles: m.localFiles } : {}),
    ...(m.steered ? { steered: true } : {}),
    createdAt: m.createdAt,
  }));
}

function insertSteerPendingItem(list: any[], item: any): any[] {
  const next = Array.isArray(list) ? [...list] : [];
  let insertAt = 0;
  while (insertAt < next.length && next[insertAt]?.steered) insertAt++;
  next.splice(insertAt, 0, item);
  return next;
}

const AUTO_RESUME_ERRORS = new Set([
  'ANTIGRAVITY_IDLE_TIMEOUT',
  'ANTIGRAVITY_MAX_TURN_TIMEOUT',
  'CODEX_IDLE_TIMEOUT',
  'CODEX_MAX_TURN_TIMEOUT',
  'CLAUDE_IDLE_TIMEOUT',
  'CLAUDE_MAX_TURN_TIMEOUT',
]);

const AUTONOMOUS_DISCONNECT_ERRORS = new Set([
  'ANTIGRAVITY_DISCONNECTED',
  'CODEX_DISCONNECTED',
  'CLAUDE_DISCONNECTED',
  'HOST_RESTARTED',
]);

const DEFAULT_AUTO_RESUME = Object.freeze({
  enabled: true,
  maxAttempts: 2,
  autonomousMaxAttempts: 20,
  autonomousMaxIdleContinues: 2,
  autonomousMaxDisconnectRetries: 3,
  autoCompactThreshold: 0.75,
  delayMs: 800,
  disconnectWaitWorkspaceMs: 15000,
});

interface AutoResumeConfig {
  enabled: boolean;
  maxAttempts: number;
  autonomousMaxAttempts: number;
  autonomousMaxIdleContinues: number;
  autonomousMaxDisconnectRetries: number;
  autoCompactThreshold: number;
  delayMs: number;
  disconnectWaitWorkspaceMs: number;
}

function resolveAutoResumeConfig(raw: any): AutoResumeConfig {
  if (raw === false) {
    return {
      enabled: false,
      maxAttempts: 0,
      autonomousMaxAttempts: 0,
      autonomousMaxIdleContinues: 0,
      autonomousMaxDisconnectRetries: 0,
      autoCompactThreshold: 0,
      delayMs: 0,
      disconnectWaitWorkspaceMs: 0,
    };
  }
  const cfg = raw && typeof raw === 'object' ? raw : {};
  const enabled = cfg.enabled !== false;
  const maxAttempts = Number.isInteger(cfg.maxAttempts) && cfg.maxAttempts >= 0 ? cfg.maxAttempts : DEFAULT_AUTO_RESUME.maxAttempts;
  const envAutoMax = Number(process.env.ANYWHERE_AUTONOMOUS_MAX_CONTINUATIONS);
  const defaultAutoMax =
    Number.isInteger(envAutoMax) && envAutoMax >= 1 && envAutoMax <= 50
      ? envAutoMax
      : DEFAULT_AUTO_RESUME.autonomousMaxAttempts;
  const autonomousMaxAttempts =
    Number.isInteger(cfg.autonomousMaxAttempts) && cfg.autonomousMaxAttempts >= 0
      ? cfg.autonomousMaxAttempts
      : defaultAutoMax;
  const autonomousMaxIdleContinues =
    Number.isInteger(cfg.autonomousMaxIdleContinues) && cfg.autonomousMaxIdleContinues >= 1
      ? cfg.autonomousMaxIdleContinues
      : DEFAULT_AUTO_RESUME.autonomousMaxIdleContinues;
  const autonomousMaxDisconnectRetries =
    Number.isInteger(cfg.autonomousMaxDisconnectRetries) && cfg.autonomousMaxDisconnectRetries >= 0
      ? cfg.autonomousMaxDisconnectRetries
      : DEFAULT_AUTO_RESUME.autonomousMaxDisconnectRetries;
  const autoCompactThreshold =
    Number.isFinite(cfg.autoCompactThreshold) && cfg.autoCompactThreshold >= 0 && cfg.autoCompactThreshold <= 1
      ? cfg.autoCompactThreshold
      : DEFAULT_AUTO_RESUME.autoCompactThreshold;
  const delayMs = Number.isFinite(cfg.delayMs) && cfg.delayMs >= 0 ? cfg.delayMs : DEFAULT_AUTO_RESUME.delayMs;
  const disconnectWaitWorkspaceMs =
    Number.isFinite(cfg.disconnectWaitWorkspaceMs) && cfg.disconnectWaitWorkspaceMs >= 0
      ? cfg.disconnectWaitWorkspaceMs
      : DEFAULT_AUTO_RESUME.disconnectWaitWorkspaceMs;
  return {
    enabled,
    maxAttempts,
    autonomousMaxAttempts,
    autonomousMaxIdleContinues,
    autonomousMaxDisconnectRetries,
    autoCompactThreshold,
    delayMs,
    disconnectWaitWorkspaceMs,
  };
}

function timeoutReasonLabel(code: unknown): string {
  if (code === 'ANTIGRAVITY_IDLE_TIMEOUT' || code === 'CODEX_IDLE_TIMEOUT' || code === 'CLAUDE_IDLE_TIMEOUT') {
    return '长时间无响应超时';
  }
  if (code === 'ANTIGRAVITY_MAX_TURN_TIMEOUT' || code === 'CODEX_MAX_TURN_TIMEOUT' || code === 'CLAUDE_MAX_TURN_TIMEOUT') {
    return '达到单回合最大时长上限';
  }
  return '超时';
}

function disconnectReasonLabel(code: unknown): string {
  if (code === 'ANTIGRAVITY_DISCONNECTED') return 'Antigravity 后端连接意外断开';
  if (code === 'CODEX_DISCONNECTED') return 'Codex 后端连接意外断开';
  if (code === 'CLAUDE_DISCONNECTED') return 'Claude 后端连接意外断开';
  return '服务端进程重启或后端连接中断';
}

function budgetReasonLabel(code: unknown): string {
  if (code === 'tool_limit') return '达到单回合工作区调用上限';
  if (code === 'mutation_limit') return '达到单回合写/执行调用上限';
  if (code === 'local_tool_limit') return '达到单回合本地工具调用上限';
  return '达到单回合工具预算上限';
}

function buildAutoResumePrompt(reasonCode: unknown, attempt: number, maxAttempts: number): string {
  return (
    `[系统自动恢复通知 · 第 ${attempt}/${maxAttempts} 次] 上一回合因${timeoutReasonLabel(reasonCode)}（${reasonCode}）中断，服务端已自动恢复继续本次任务。` +
    '请先核对已有文件变更、工具记录和后台任务状态（如有后台任务请先查看其输出），不要重复执行已完成的步骤，直接从中断处继续完成剩余任务。'
  );
}

function buildAutonomousContinuePrompt(
  reasonKind: string,
  reasonCode: unknown,
  attempt: number,
  maxAttempts: number,
  compacted: boolean,
): string {
  const compactHint = compacted ? '（服务端已自动压缩上下文）' : '';
  if (reasonKind === 'disconnect') {
    return (
      `[无人值守断连恢复 · 第 ${attempt}/${maxAttempts} 次] 上一回合因${disconnectReasonLabel(reasonCode)}意外中断${compactHint}，服务端已自动恢复连接并续跑。` +
      '请先核对已有文件变更、git 状态、进度文档与后台任务状态，不要重复已完成步骤，直接从断点继续完成剩余任务。' +
      `当全部目标都已彻底完成并验证通过后，请在最终回复末尾单独一行输出 ${AUTONOMOUS_DONE_MARKER} 以自动结束。`
    );
  }
  if (reasonKind === 'budget') {
    return (
      `[无人值守自动续跑 · 第 ${attempt}/${maxAttempts} 次] 上一回合因${budgetReasonLabel(reasonCode)}收尾${compactHint}，服务端已为你重置工具调用预算并自动继续。` +
      '请先核对已有文件变更、进度记录和后台任务状态，不要重复已完成步骤，直接从断点继续完成剩余任务。' +
      `当全部目标都已彻底完成并验证通过后，请在最终回复末尾单独一行输出 ${AUTONOMOUS_DONE_MARKER} 以自动结束。`
    );
  }
  return (
    `[无人值守自动续跑 · 第 ${attempt}/${maxAttempts} 次] 上一回合已完成一个阶段${compactHint}，请核对当前任务清单与 git/文件状态：` +
    '如仍有未完成的阶段或测试验证项，请继续推进完成；' +
    `如果全部目标已经彻底完成且验证通过，无需再调用工具，直接简要总结并在回复末尾单独一行输出 ${AUTONOMOUS_DONE_MARKER} 即可自动停止。`
  );
}

const ENGINE_FALLBACK_ORDER: EngineName[] = ['codex', 'antigravity', 'claude'];

export class SessionHost extends EventEmitter {
  config: any;
  store: SessionStore;
  workspaces: Map<string, any>;
  hosts: Map<string, { client: ReturnType<typeof createDirectWorkspaceClient>; executor: WorkspaceExecutor }>;
  busy: Set<string>;
  work: Set<Promise<any>>;
  closing: boolean;
  launchLimiter: TurnLaunchLimiter;
  ownsLimiter: boolean;
  queued: Set<string>;
  compacting: Set<string>;
  workspaceLocks: Map<string, Promise<void>>;
  projectDocInflight: Map<string, Promise<{ docs: any[]; fileVersions: any[] }>>;
  autoResume: AutoResumeConfig;
  autoResuming: Set<string>;
  drainingSessions: Set<string>;
  closeController: AbortController;
  engines: Map<string, TurnEngine>;
  timer?: ReturnType<typeof setInterval>;

  constructor(config: any) {
    super();
    this.config = config;
    this.store = new SessionStore(config.stateDir + '/history.sqlite');
    this.workspaces = new Map((config.workspaces ?? []).map((w: any) => [w.id, w]));
    this.hosts = new Map();
    this.busy = new Set();
    this.work = new Set();
    this.closing = false;
    this.launchLimiter = config.launchLimiter ?? new TurnLaunchLimiter(config.launchLimiterOptions);
    this.ownsLimiter = !config.launchLimiter;
    this.queued = new Set();
    this.compacting = new Set();
    this.workspaceLocks = config.workspaceLocks ?? new Map();
    this.projectDocInflight = new Map();
    this.autoResume = resolveAutoResumeConfig(config.autoResume);
    this.autoResuming = new Set();
    this.drainingSessions = new Set();
    this.closeController = new AbortController();
    this.engines = new Map();
  }

  registerEngine(name: EngineName, engine: TurnEngine | null | undefined): void {
    if (engine) this.engines.set(name, engine);
    else this.engines.delete(name);
  }

  getEngine(name: string | null | undefined): TurnEngine | undefined {
    if (!name) return undefined;
    return this.engines.get(name);
  }

  get codex(): any { return this.engines.get('codex'); }
  set codex(engine: any) { this.registerEngine('codex', engine); }

  get antigravity(): any { return this.engines.get('antigravity'); }
  set antigravity(engine: any) { this.registerEngine('antigravity', engine); }

  get claude(): any { return this.engines.get('claude'); }
  set claude(engine: any) { this.registerEngine('claude', engine); }

  resolveEngineName(requestedAgent?: string | null, preferredOrder: EngineName[] = ENGINE_FALLBACK_ORDER): EngineName | null {
    if (requestedAgent && this.engines.has(requestedAgent)) {
      return requestedAgent as EngineName;
    }
    for (const candidate of preferredOrder) {
      if (this.engines.has(candidate)) return candidate;
    }
    const first = this.engines.keys().next().value;
    return (first as EngineName | undefined) ?? null;
  }

  withWorkspaceLock<T>(workspaceId: string, fn: () => Promise<T> | T): Promise<T> {
    const prev = this.workspaceLocks.get(workspaceId) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const settled = run.then(() => {}, () => {});
    this.workspaceLocks.set(workspaceId, settled);
    settled.finally(() => {
      if (this.workspaceLocks.get(workspaceId) === settled) this.workspaceLocks.delete(workspaceId);
    });
    return run;
  }

  async trySettleWorkspaceOp(w: any, opId: string): Promise<boolean> {
    let op: any;
    try { op = await this.broker(w, 'operation', { operationId: opId }); }
    catch { return false; }
    if (!op || op.state === 'unknown') return false;
    if ((op.state === 'not_received' || op.state === 'prepared') && !op.cancelId) {
      await this.broker(w, 'cancel', { operationId: opId }).catch(() => {});
      return true;
    }
    if (!TERMINAL.has(op.state) || op.receivedSeq < op.lastSeq || op.delivery === 'consumed') {
      return false;
    }
    const ref = this.store.get('operations', opId);
    const callRec = ref ? this.store.get('calls', ref.key) : null;
    if (!callRec?.binding) return false;
    const binding = callRec.binding;
    const callId: string = callRec.params?.toolCallId ?? '';
    const executorFor = (ownerTurn: any) => {
      const existing = ownerTurn ? this.hosts.get(ownerTurn.id) : null;
      return existing?.executor ?? new WorkspaceExecutor({
        journal: this.store,
        binding,
        control: (m, p) => this.broker(w, m, p),
      });
    };
    if (callId.startsWith('preload-docs:')) {
      const exec = executorFor(null);
      await exec.consumeAfterPersist({
        operationId: opId,
        resultDigest: op.resultDigest,
        receiptId: 'preload-docs:' + opId,
      });
      return true;
    }
    const ownerTurn =
      this.store.get('turns', binding.turnId) ??
      this.store.all('turns').find(
        (t: any) => t.sessionId === binding.sessionId && (t.modelTurnId === binding.turnId || t.binding?.turnId === binding.turnId),
      );
    if (!ownerTurn) return false;

    const engine = this.getEngine(ownerTurn.engine);
    if (ownerTurn.engine && engine) {
      const exec = executorFor(ownerTurn);
      if (typeof engine.settleWorkspaceOp === 'function') {
        return engine.settleWorkspaceOp(ownerTurn, opId, callId, callRec, exec);
      }
      // Fallback for custom/mock engines without settleWorkspaceOp
      const bucket = ownerTurn.engine === 'codex' ? 'codexResults' : ownerTurn.engine === 'claude' ? 'claudeResults' : 'agyResults';
      const saved = this.store.get(bucket, opId);
      if (saved) {
        await exec.consumeAfterPersist(saved.receipt);
        const ok = ownerTurn.engine === 'codex' ? saved.reply?.success !== false : !saved.reply?.isError;
        this.store.tx(() => {
          if (callId) {
            this.store.updateTurnCall(ownerTurn.id, callId, {
              operationId: opId,
              state: ok ? 'completed' : 'failed',
              ok,
              consumed: true,
              counted: true,
            });
          }
          this.store.deleteRecord(bucket, opId);
        });
        return true;
      }
      const status = await exec.status(opId);
      if (!status?.structuredContent?.task?.resultReady) return false;
      const tc = callId ? this.store.getTurnCall(ownerTurn.id, callId) : null;
      if (typeof engine.capture === 'function') {
        await engine.capture(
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
      return false;
    }

    if (!ownerTurn.engine && !ownerTurn.consumed) {
      await this.refresh(ownerTurn.id);
      return true;
    }
    return false;
  }

  async reconcileWorkspaceBlockers(
    workspaceId: string,
    { waitMs = 20000, shouldStop = () => false, onProgress }: { waitMs?: number; shouldStop?: () => boolean; onProgress?: () => void } = {},
  ): Promise<any> {
    const w = this.workspaces.get(workspaceId);
    if (!w) return null;
    const deadline = Date.now() + waitMs;
    let lastInfo: any = null;
    while (!this.closing && !shouldStop()) {
      onProgress?.();
      try {
        const info = await this.broker(w, 'workspace');
        lastInfo = info;
        if (info.unknownOperations?.length) return info;
        const blockers = info.blockers ?? [];
        const activeOps = info.activeOperations ?? [];
        if (info.confirmed && info.phase === 'ready' && !blockers.length && !activeOps.length) {
          return info;
        }
        if (info.confirmed && info.phase === 'ready') {
          const candidates = [...new Set([...blockers, ...activeOps])];
          let progressed = false;
          for (const opId of candidates) {
            if (shouldStop()) break;
            try {
              if (await this.trySettleWorkspaceOp(w, opId)) progressed = true;
            } catch {}
          }
          if (progressed) continue;
        }
      } catch {}
      if (Date.now() >= deadline) return lastInfo;
      await delay(200);
    }
    return lastInfo;
  }

  workspace(id: string): any {
    uuid(id);
    const w = this.workspaces.get(id);
    if (!w) throw Error('WORKSPACE_NOT_ALLOWED');
    return w;
  }

  broker(w: any, method: string, params: Record<string, any> = {}): Promise<any> {
    return control(w.brokerDir + '/control.sock', method, params);
  }

  session(id: string): any {
    const s = this.store.session(id);
    const w = this.workspace(s.workspaceId);
    if (
      this.config.accountId &&
      this.config.requireDeviceBinding &&
      (s.accountId !== this.config.accountId || s.deviceId !== w.grant.deviceId)
    ) {
      throw Error('SESSION_TARGET_MISMATCH');
    }
    return s;
  }

  // SQLite tracks local writes and commits from other connections separately.
  // Only idle sessions are cacheable: queue countdowns, questions and compaction are live state.
  private idleSnapshot: { version: string; json: string } | undefined;

  sessionsJson(): string {
    const db = this.store.db;
    const canCache = !db.isTransaction && !this.compacting.size;
    if (!canCache) return JSON.stringify(this.sessions());
    const version = JSON.stringify(db.prepare('SELECT total_changes() AS writes, data_version FROM pragma_data_version').get());
    if (this.idleSnapshot?.version === version) return this.idleSnapshot.json;
    const sessions = this.sessions();
    const json = JSON.stringify(sessions);
    this.idleSnapshot = sessions.some(s => s.activeTurnId || s.activeTurn) ? undefined : { version, json };
    return json;
  }

  sessions(): any[] {
    return this.store
      .all('sessions')
      .map((s: any) => ({
        ...s,
        compacting: this.compacting.has(s.id),
        activeTurn: s.activeTurnId ? this.publicTurn(this.store.get('turns', s.activeTurnId)) : null,
        pendingMessages: publicPendingMessages(s),
      }))
      .sort((a: any, b: any) => b.updatedAt - a.updatedAt);
  }

  publicTurn(t: any): any {
    if (!t) return null;
    const q = !t.done ? this.launchLimiter?.status(t.id) : null;
    const engine = !t.done ? this.getEngine(t.engine) : undefined;
    const pendingQ = !t.done ? engine?.pendingQuestionForTurn?.(t.id) ?? null : null;
    const steerMode = !t.done && !q && engine?.canNativeSteer?.(t.id) ? 'native' : 'interrupt';
    return {
      id: t.id,
      sessionId: t.sessionId,
      workspaceId: t.workspaceId,
      operationId: t.operationId ?? null,
      engine: t.engine ?? null,
      state: q ? 'queued' : (pendingQ ? 'waiting_input' : t.state),
      done: Boolean(t.done),
      consumed: Boolean(t.consumed),
      cancelRequested: Boolean(t.cancelRequested),
      ...(t.cancelReason ? { cancelReason: t.cancelReason } : {}),
      outcome: t.outcome ?? null,
      steerMode,
      ...(pendingQ ? { waitingForInput: true, pendingQuestionId: pendingQ.id } : {}),
      ...(q ? { queued: true, queuePosition: q.position, queueRemainingMs: q.remainingMs, queueDelayMs: q.delayMs } : {}),
    };
  }

  delta(sessionId: string, payload: Record<string, any>): void {
    this.emit('delta', sessionId, payload);
  }

  async projectStates(): Promise<any[]> {
    return Promise.all(
      [...this.workspaces.values()].map(async (w) => {
        const info = await this.broker(w, 'workspace');
        return {
          id: w.id,
          label: w.label,
          deviceId: this.config.deviceId,
          phase: info.phase,
          confirmed: info.confirmed,
          permission: { mode: info.grant.mode, version: info.grant.grantVersion },
          blockers: info.blockers.length,
        };
      }),
    );
  }

  create(body: any): any {
    fields(body, ['requestId', 'workspaceId', 'title'], ['options']);
    const w = this.workspace(body.workspaceId);
    const created = this.store.create(body, this.config.requireDeviceBinding ? w.grant : undefined);
    this.emit('state');
    return created;
  }

  renameSession(sessionId: string, title: string): any {
    this.session(sessionId);
    const updated = this.store.rename(sessionId, title);
    this.emit('state');
    return updated;
  }

  updateSessionOptions(sessionId: string, options: unknown): any {
    this.session(sessionId);
    const updated = this.store.updateOptions(sessionId, options);
    this.emit('state');
    return updated;
  }

  canEngineCompactSession(engineName: string, s: any): boolean {
    const engine = this.getEngine(engineName);
    if (!engine || typeof engine.compact !== 'function') return false;
    if (typeof engine.canCompact === 'function') return engine.canCompact(s);
    if (engineName === 'codex') return Boolean(s.codexThreadId);
    if (engineName === 'antigravity') return Boolean(s.agySessionId);
    if (engineName === 'claude') return Boolean(s.claudeSessionId);
    return false;
  }

  async compactSession(sessionId: string): Promise<any> {
    const s = this.session(sessionId);
    if (s.activeTurnId || this.compacting.has(sessionId)) throw Error('SESSION_BUSY');
    const requested = s.options?.agent;
    const engineName: EngineName | null =
      requested && this.engines.has(requested)
        ? (requested as EngineName)
        : s.claudeSessionId && this.engines.has('claude') && !s.codexThreadId && !s.agySessionId
          ? 'claude'
          : s.agySessionId && this.engines.has('antigravity') && !s.codexThreadId
            ? 'antigravity'
            : s.codexThreadId && this.engines.has('codex')
              ? 'codex'
              : this.resolveEngineName();
    if (!engineName) throw Error('COMPACT_UNSUPPORTED');
    const engine = this.getEngine(engineName);
    if (!engine || typeof engine.compact !== 'function') throw Error('COMPACT_UNSUPPORTED');
    if (!this.canEngineCompactSession(engineName, s)) throw Error('NOTHING_TO_COMPACT');

    this.compacting.add(sessionId);
    this.emit('state');
    try {
      const res = await engine.compact(s);
      const now = Date.now();
      const before = s.contextUsage ? { used: s.contextUsage.used, window: s.contextUsage.window ?? null } : null;
      const after =
        res?.after && typeof res.after.used === 'number'
          ? {
              used: res.after.used,
              window: res.after.window ?? s.contextUsage?.window ?? null,
              engine: engineName,
              model: res.model ?? s.contextUsage?.model ?? s.options?.model ?? null,
              updatedAt: now,
              compactedAt: now,
            }
          : s.contextUsage
            ? { ...s.contextUsage, engine: engineName, updatedAt: now, compactedAt: now }
            : null;
      this.store.tx(() => {
        const cur = this.session(sessionId);
        if (after) this.store.put('sessions', cur.id, { ...cur, contextUsage: after, updatedAt: now });
        this.store.append(sessionId, {
          type: 'context_compacted',
          engine: engineName,
          ...(before ? { before } : {}),
          ...(after ? { after: { used: after.used, window: after.window ?? null } } : {}),
          ...(res?.summary ? { summary: res.summary } : {}),
        });
      });
      if (after && typeof after.used === 'number') {
        this.delta(sessionId, { kind: 'context', used: after.used, window: after.window ?? undefined, compactedAt: now });
      }
      this.emit('events', sessionId);
      this.emit('state');
      return { ok: true, engine: engineName, before, after, ...(res?.summary ? { summary: res.summary } : {}) };
    } finally {
      this.compacting.delete(sessionId);
      this.emit('state');
    }
  }

  async deleteSession(sessionId: string): Promise<{ ok: boolean; id: string }> {
    this.session(sessionId);
    const removed = this.store.remove(sessionId);
    await rm(join(this.config.stateDir, 'attachments', sessionId), { recursive: true, force: true }).catch(() => {});
    this.emit('state');
    return { ok: true, id: removed.id };
  }

  listMemories(scope: unknown, workspaceId: string | null = null) {
    const cleanScope = normalizeMemoryScope(scope);
    if (cleanScope === 'workspace') this.workspace(workspaceId!);
    return this.store.listMemories(cleanScope, cleanScope === 'workspace' ? workspaceId : null);
  }

  saveMemory(scope: unknown, workspaceId: string | null, input: { key: unknown; content: unknown }) {
    const cleanScope = normalizeMemoryScope(scope);
    if (cleanScope === 'workspace') this.workspace(workspaceId!);
    return this.store.upsertMemory(cleanScope, cleanScope === 'workspace' ? workspaceId : null, input);
  }

  deleteMemory(scope: unknown, workspaceId: string | null, key: unknown) {
    const cleanScope = normalizeMemoryScope(scope);
    if (cleanScope === 'workspace') this.workspace(workspaceId!);
    return this.store.deleteMemory(cleanScope, cleanScope === 'workspace' ? workspaceId : null, key);
  }

  clearMemories(scope: unknown, workspaceId: string | null = null) {
    const cleanScope = normalizeMemoryScope(scope);
    if (cleanScope === 'workspace') this.workspace(workspaceId!);
    return this.store.clearMemories(cleanScope, cleanScope === 'workspace' ? workspaceId : null);
  }

  purgeWorkspaceMemories(workspaceId: string): number {
    return this.store.purgeWorkspaceMemories(workspaceId);
  }

  async preloadProjectDocs(t: any): Promise<any[]> {
    if (!t?.binding) return [];
    const w = this.workspaces.get(t.workspaceId);
    if (!w) return [];
    const cacheKey = `${t.workspaceId}:${t.binding.grantVersion}`;
    const recordVersions = (fileVersions: any[]) => {
      if (!fileVersions?.length) return;
      this.store.tx(() => {
        for (const version of fileVersions) {
          if (version?.path) {
            this.store.put('revisions', hash({ sessionId: t.sessionId, workspaceId: t.workspaceId, path: version.path }), version);
          }
        }
      });
    };
    const inflight = this.projectDocInflight.get(cacheKey);
    if (inflight) {
      const shared = await inflight;
      recordVersions(shared.fileVersions);
      return shared.docs;
    }
    let work!: Promise<{ docs: any[]; fileVersions: any[] }>;
    work = (async () => {
      try {
        return await this.withWorkspaceLock(t.workspaceId, async () => {
          if (this.closing || this.store.get('turns', t.id)?.cancelRequested) return { docs: [], fileVersions: [] };
          const info = await this.broker(w, 'workspace');
          if (!info?.confirmed || info.phase !== 'ready' || info.grant?.revoked) return { docs: [], fileVersions: [] };
          if (info.grant.grantVersion !== t.binding.grantVersion) return { docs: [], fileVersions: [] };
          const executor = new WorkspaceExecutor({
            journal: this.store,
            binding: t.binding,
            control: (m, p) => this.broker(w, m, p),
          });
          const callId = 'preload-docs:' + t.id;
          const args = { paths: [...PROJECT_DOC_CANDIDATES] };
          const ticket = await executor.issue(callId, 'workspace_read_files', args, { expiresAt: Date.now() + 15000 });
          let result: any = null;
          try {
            result = await executor.invoke('workspace_read_files', args, ticket.ticket, { waitMs: 6000 });
          } catch {}
          let task = result?.structuredContent?.task;
          if (!task?.resultReady) {
            if (task?.state !== 'unknown') {
              await executor.cancel(ticket.operationId).catch(() => {});
            }
            const drainUntil = Date.now() + 8000;
            while (Date.now() < drainUntil) {
              try {
                const st = await executor.status(ticket.operationId);
                task = st?.structuredContent?.task;
                if (task?.resultReady) {
                  await executor.consumeAfterPersist({
                    operationId: ticket.operationId,
                    resultDigest: task.resultDigest,
                    receiptId: 'preload-docs:' + ticket.operationId,
                  });
                  break;
                }
                if (task?.state === 'unknown') break;
              } catch {}
              await delay(100);
            }
            return { docs: [], fileVersions: [] };
          }
          const extracted = extractProjectDocsFromReadResult(PROJECT_DOC_CANDIDATES, result);
          await executor.consumeAfterPersist({
            operationId: ticket.operationId,
            resultDigest: task.resultDigest,
            receiptId: 'preload-docs:' + ticket.operationId,
          });
          return extracted;
        });
      } catch {
        return { docs: [], fileVersions: [] };
      } finally {
        if (this.projectDocInflight.get(cacheKey) === work) this.projectDocInflight.delete(cacheKey);
      }
    })();
    this.projectDocInflight.set(cacheKey, work);
    const extracted = await work;
    recordVersions(extracted.fileVersions);
    return extracted.docs;
  }

  async saveAttachment(sessionId: string, { name, mime, bytes }: { name: string; mime: string; bytes: Buffer }) {
    this.session(sessionId);
    if (!Buffer.isBuffer(bytes) || !bytes.length) throw Error('INVALID_ATTACHMENT');
    if (bytes.length > MAX_ATTACHMENT_BYTES) throw Error('BODY_LIMIT');
    const safeName = sanitizeFileName(name);
    const safeMime =
      typeof mime === 'string' && /^[\w.+-]+\/[\w.+-]+$/.test(mime.split(';')[0]!.trim())
        ? mime.split(';')[0]!.trim().toLowerCase()
        : 'application/octet-stream';
    const id = randomUUID();
    const dir = join(this.config.stateDir, 'attachments', sessionId);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const storedName = `${id.slice(0, 8)}-${safeName}`;
    const fullPath = join(dir, storedName);
    await writeFile(fullPath, bytes, { flag: 'wx', mode: 0o600 });
    const meta = { id, name: safeName, mime: safeMime, size: bytes.length, storedName, createdAt: Date.now() };
    this.store.addAttachment(sessionId, meta);
    return { id, name: safeName, mime: safeMime, size: bytes.length };
  }

  attachmentPath(sessionId: string, attId: string): { att: any; path: string } {
    const att = this.store.attachment(sessionId, attId);
    return { att, path: join(this.config.stateDir, 'attachments', sessionId, att.storedName) };
  }

  async readAttachmentBytes(sessionId: string, attId: string): Promise<{ att: any; bytes: Buffer }> {
    const { att, path } = this.attachmentPath(sessionId, attId);
    return { att, bytes: await readFile(path) };
  }

  async saveToolImages(sessionId: string, items: any[], namePrefix = 'tool-image'): Promise<any[]> {
    if (!Array.isArray(items) || !items.length) return [];
    const saved: any[] = [];
    const prefix = String(namePrefix || 'tool-image').replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 40) || 'tool-image';
    let idx = 0;
    for (const item of items) {
      if (saved.length >= 4) break;
      if (!item || item.type !== 'image' || typeof item.data !== 'string' || !item.data) continue;
      const mime = String(item.mimeType || '').toLowerCase().split(';')[0]!.trim();
      const ext = TOOL_IMAGE_EXT[mime];
      if (!ext) continue;
      let bytes: Buffer;
      try { bytes = Buffer.from(item.data, 'base64'); } catch { continue; }
      if (!bytes.length || bytes.length > 10 * 1024 * 1024) continue;
      idx++;
      const name = `${prefix}-${idx}.${ext}`;
      try {
        const meta = await this.saveAttachment(sessionId, { name, mime, bytes });
        saved.push(meta);
      } catch {}
    }
    return saved;
  }

  async readWorkspaceImage(sessionId: string, rawPath: string) {
    const s = this.session(sessionId);
    const w = this.workspace(s.workspaceId);
    const { path: rel, mime } = normalizeWorkspaceImagePath(rawPath);
    return await this.withWorkspaceLock(w.id, async () => {
      const info = await this.broker(w, 'workspace');
      if (!info?.confirmed || info.phase !== 'ready' || info.grant?.revoked || !['read', 'edit', 'execute'].includes(info.grant?.mode)) {
        fail('LOCAL_PERMISSION_REQUIRED');
      }
      const binding = {
        accountId: s.accountId,
        deviceId: s.deviceId,
        workspaceId: s.workspaceId,
        grantVersion: info.grant.grantVersion,
        turnId: randomUUID(),
        turnEpoch: 1,
        sessionId: s.id,
      };
      const executor = new WorkspaceExecutor({
        journal: this.store,
        binding,
        control: (m, p) => this.broker(w, m, p),
      });
      const readChunk = async (offset: number, length: number) => {
        const callId = 'ws-img:' + randomUUID();
        const args = { path: rel, offset, length };
        const ticket = await executor.issue(callId, 'workspace_read_file', args, { expiresAt: Date.now() + 15000 });
        let result: any = await executor.invoke('workspace_read_file', args, ticket.ticket, { waitMs: 8000 });
        let task = result?.structuredContent?.task;
        const deadline = Date.now() + 10000;
        while (task && !task.resultReady && Date.now() < deadline) {
          if (task.state === 'unknown') fail('WORKSPACE_RESULT_PENDING');
          await delay(80);
          result = await executor.status(ticket.operationId);
          task = result?.structuredContent?.task;
        }
        if (!task?.resultReady) {
          if (task?.state !== 'unknown') await executor.cancel(ticket.operationId).catch(() => {});
          fail('WORKSPACE_IMAGE_TIMEOUT');
        }
        await executor.consumeAfterPersist({
          operationId: ticket.operationId,
          resultDigest: task.resultDigest,
          receiptId: 'ws-img:' + ticket.operationId,
        });
        if (result.isError || task.state !== 'succeeded') {
          const errMsg = (result.content ?? []).filter((x: any) => x.type === 'text').map((x: any) => x.text).join('\n') || 'NOT_FOUND';
          fail(errMsg.slice(0, 120));
        }
        return result.content ?? result.structuredContent?.result?.response?.content ?? [];
      };
      if (mime === 'image/svg+xml') {
        const parts: string[] = [];
        let offset = 0;
        for (let pageNo = 0; pageNo < 4; pageNo++) {
          const content = await readChunk(offset, 500);
          const rawText = content.filter((x: any) => x.type === 'text').map((x: any) => x.text).join('\n');
          const parsed = extractSvgPageText(rawText);
          parts.push(parsed.text);
          if (!parsed.totalLines || !parsed.endLine || parsed.endLine >= parsed.totalLines) break;
          offset = parsed.endLine;
        }
        const svgText = parts.join('\n').trim();
        if (!/<svg[\s>]/i.test(svgText)) fail('INVALID_SVG_IMAGE');
        const bytes = Buffer.from(svgText, 'utf8');
        if (!bytes.length || bytes.length > 2 * 1024 * 1024) fail('FILE_TOO_LARGE');
        return { name: basename(rel), path: rel, mime, size: bytes.length, bytes };
      }
      const content = await readChunk(0, 1);
      const imgItem = content.find((x: any) => x.type === 'image' && typeof x.data === 'string' && x.data);
      if (!imgItem) fail('IMAGE_UNAVAILABLE');
      const bytes = Buffer.from(imgItem.data, 'base64');
      if (!bytes.length || bytes.length > 10 * 1024 * 1024) fail('FILE_TOO_LARGE');
      const finalMime = imgItem.mimeType && TOOL_IMAGE_EXT[imgItem.mimeType.toLowerCase()] ? imgItem.mimeType.toLowerCase() : mime;
      return { name: basename(rel), path: rel, mime: finalMime, size: bytes.length, bytes };
    });
  }

  async inspectWorkspace(workspaceId: string, params: WorkspaceInspectParams) {
    const w = this.workspace(workspaceId);
    return await this.withWorkspaceLock(w.id, async () => {
      const info = await this.broker(w, 'workspace');
      if (!info?.confirmed || info.phase !== 'ready' || info.grant?.revoked || !['read', 'edit', 'execute'].includes(info.grant?.mode)) {
        fail('LOCAL_PERMISSION_REQUIRED');
      }
      const binding = {
        accountId: w.grant.accountId,
        deviceId: w.grant.deviceId,
        workspaceId: w.id,
        grantVersion: info.grant.grantVersion,
        turnId: randomUUID(),
        turnEpoch: 1,
        sessionId: randomUUID(),
      };
      const executor = new WorkspaceExecutor({
        journal: this.store,
        binding,
        control: (m, p) => this.broker(w, m, p),
      });
      return await inspectWorkspaceWithExecutor({ executor, info, params });
    });
  }

  async presentWorkspaceImages(sessionId: string, args: any) {
    const rawPaths: string[] = [];
    if (typeof args?.path === 'string' && args.path.trim()) rawPaths.push(args.path.trim());
    if (Array.isArray(args?.paths)) {
      for (const p of args.paths) {
        if (typeof p === 'string' && p.trim()) rawPaths.push(p.trim());
      }
    }
    const uniquePaths = [...new Set(rawPaths)].slice(0, 4);
    if (!uniquePaths.length) {
      return { ok: false, images: [], text: 'Provide at least one workspace-relative image path via "path" or "paths".' };
    }
    const caption = typeof args?.caption === 'string' ? args.caption.trim().slice(0, 400) : '';
    const images: any[] = [];
    const errors: string[] = [];
    for (const p of uniquePaths) {
      try {
        const img = await this.readWorkspaceImage(sessionId, p);
        const saved = await this.saveAttachment(sessionId, { name: img.name, mime: img.mime, bytes: img.bytes });
        images.push({ ...saved, path: img.path });
      } catch (err: any) {
        errors.push(`${p}: ${err?.code ?? err?.message ?? 'FAILED'}`);
      }
    }
    if (!images.length) {
      return { ok: false, images: [], text: `Failed to display image(s):\n${errors.join('\n')}` };
    }
    const lines = images.map((img) => `- ${img.name} (${img.path}, ${img.mime}, ${img.size} bytes)`);
    if (errors.length) lines.push(`Skipped:\n${errors.join('\n')}`);
    return {
      ok: true,
      caption,
      images,
      text: `Displayed ${images.length} image(s) inline in chat:\n${lines.join('\n')}`,
    };
  }

  async triggerInterruptForTurn(t: any): Promise<void> {
    if (!t || t.done) return;
    if (this.launchLimiter?.cancel(t.id)) {
      this.queued.delete(t.id);
      this.finishQueuedTurn(t.id);
      return;
    }
    const engine = this.getEngine(t.engine);
    if (engine) await engine.interrupt(t.id);
    else await this.broker(this.workspace(t.workspaceId), 'stopTurn', { sessionId: t.sessionId, turnId: t.id, turnEpoch: 1 });
  }

  private readonly pendingSends = new Map<string, { digest: string; result: Promise<any> }>();

  private async onceWhileSending(key: string, digest: string, run: () => Promise<any>): Promise<any> {
    const pending = this.pendingSends.get(key);
    if (pending) {
      if (pending.digest !== digest) throw Error('REQUEST_CONFLICT');
      return pending.result;
    }
    // Register before any synchronous delta listeners or an async engine can re-enter.
    const result = Promise.resolve().then(run);
    this.pendingSends.set(key, { digest, result });
    try { return await result; }
    finally { this.pendingSends.delete(key); }
  }

  async send(sessionId: string, body: any): Promise<any> {
    uuid(body?.requestId);
    return this.onceWhileSending(body.requestId, hash({ sessionId, body }), () => this.sendOnce(sessionId, body));
  }

  private async sendOnce(sessionId: string, body: any): Promise<any> {
    fields(body, ['requestId', 'text'], ['attachments', 'localFiles', 'mode']);
    uuid(body.requestId);
    text(body.text);
    const mode = body.mode ?? 'queue';
    if (mode !== 'queue' && mode !== 'steer') throw Error('INVALID_FIELDS');
    const attIds = body.attachments ?? [];
    if (!Array.isArray(attIds) || attIds.length > 8) throw Error('INVALID_FIELDS');
    const localFiles = normalizeLocalFiles(body.localFiles);
    const resolvedAtts = attIds.map((id: string) => {
      const { att, path } = this.attachmentPath(sessionId, id);
      return { id: att.id, name: att.name, mime: att.mime, size: att.size, path };
    });
    const publicAtts = resolvedAtts.map(({ id, name, mime, size }) => ({ id, name, mime, size }));
    const s = this.session(sessionId);
    const w = this.workspace(s.workspaceId);
    const payload = {
      kind: 'send',
      sessionId,
      text: body.text,
      ...(attIds.length ? { attachments: attIds } : {}),
      ...(localFiles.length ? { localFiles } : {}),
      ...(body.mode ? { mode: body.mode } : {}),
    };
    const prior = this.store.request(body.requestId, payload);
    if (prior) return prior;

    const enqueueWhileActive = (asSteer = false) => {
      let turnToInterrupt: any = null;
      const queuedResult = this.store.tx(() => {
        const existing = this.store.request(body.requestId, payload);
        if (existing) return existing;
        const cur = this.session(s.id);
        if (!cur.activeTurnId) return null;
        const list = Array.isArray(cur.pendingMessages) ? [...cur.pendingMessages] : [];
        if (list.length >= MAX_PENDING_MESSAGES) throw Error('QUEUE_LIMIT');
        const item = {
          id: randomUUID(),
          requestId: body.requestId,
          text: body.text,
          attachmentIds: attIds,
          attachments: publicAtts,
          localFiles,
          ...(asSteer ? { steered: true } : {}),
          createdAt: Date.now(),
        };
        const nextList = asSteer ? insertSteerPendingItem(list, item) : [...list, item];
        if (asSteer) {
          const curTurn = this.store.get('turns', cur.activeTurnId);
          if (curTurn && !curTurn.done) {
            const nextTurn = { ...curTurn, cancelRequested: true, cancelReason: 'steer' };
            this.store.put('turns', curTurn.id, nextTurn);
            turnToInterrupt = nextTurn;
          }
        }
        const updatedSession = { ...cur, pendingMessages: nextList, updatedAt: Date.now() };
        this.store.put('sessions', cur.id, updatedSession);
        const pendingMessages = publicPendingMessages(updatedSession);
        const queuedMessage = pendingMessages.find((m) => m.id === item.id) ?? pendingMessages[pendingMessages.length - 1];
        const reply = {
          sessionId: cur.id,
          workspaceId: w.id,
          historyEpoch: cur.historyEpoch,
          queued: true,
          ...(asSteer ? { steered: true, steerMode: 'interrupt' } : {}),
          queuedMessage,
          pendingMessages,
        };
        this.store.receipt(body.requestId, payload, reply);
        return reply;
      });
      if (!queuedResult) return null;
      return { queuedResult, turnToInterrupt };
    };

    if (s.activeTurnId) {
      if (mode === 'steer') {
        const activeTurn = this.store.get('turns', s.activeTurnId);
        const activeEngine = activeTurn ? this.getEngine(activeTurn.engine) : undefined;
        if (
          activeTurn &&
          !activeTurn.done &&
          !activeTurn.cancelRequested &&
          activeEngine?.canNativeSteer?.(activeTurn.id) &&
          typeof activeEngine.steer === 'function'
        ) {
          const steered = await activeEngine.steer(activeTurn.id, {
            requestId: body.requestId,
            text: body.text,
            attachments: resolvedAtts,
            publicAttachments: publicAtts,
            localFiles,
          });
          if (steered?.ok) {
            const latestSession = this.session(s.id);
            const pendingMessages = publicPendingMessages(latestSession);
            const reply = {
              sessionId: latestSession.id,
              workspaceId: w.id,
              historyEpoch: latestSession.historyEpoch,
              turnId: activeTurn.id,
              acceptedSeq: steered.acceptedSeq,
              userEvent: steered.userEvent,
              steered: true,
              steerMode: 'native',
              pendingMessages,
            };
            this.store.tx(() => {
              const existing = this.store.request(body.requestId, payload);
              if (!existing) this.store.receipt(body.requestId, payload, reply);
            });
            return {
              ...reply,
              activeTurn: latestSession.activeTurnId ? this.publicTurn(this.store.get('turns', latestSession.activeTurnId)) : null,
            };
          }
        }
      }

      const queued = enqueueWhileActive(mode === 'steer');
      if (queued) {
        const latestSession = this.session(s.id);
        const pendingMessages = publicPendingMessages(latestSession);
        this.delta(s.id, { kind: 'pending_queue', sessionId: s.id, pendingMessages });
        this.emit('state');
        if (queued.turnToInterrupt) await this.triggerInterruptForTurn(queued.turnToInterrupt);
        const refreshedSession = this.session(s.id);
        return {
          ...queued.queuedResult,
          pendingMessages: publicPendingMessages(refreshedSession),
          activeTurn: refreshedSession.activeTurnId ? this.publicTurn(this.store.get('turns', refreshedSession.activeTurnId)) : null,
        };
      }
    }

    const diagnostic = /^\s*\/(?:read|list|search|append|build|long|run|help)(?:\s|$)/.test(body.text);
    const chosenEngine = diagnostic ? null : this.resolveEngineName(s.options?.agent);
    const parsed: any = chosenEngine
      ? { engine: chosenEngine, text: body.text, attachments: resolvedAtts, localFiles, calls: [] }
      : parseMock(body.text, (path) => this.store.get('revisions', hash({ sessionId, workspaceId: w.id, path }))?.revision);

    let binding: Record<string, any> | undefined;
    if (!parsed.help) {
      const remote = await this.broker(w, 'workspace');
      if (
        this.config.requireDeviceBinding &&
        (remote.grant.accountId !== s.accountId ||
          remote.grant.deviceId !== s.deviceId ||
          remote.grant.workspaceId !== s.workspaceId)
      ) {
        throw Error('SESSION_TARGET_MISMATCH');
      }
      const concurrentReceipt = this.store.request(body.requestId, payload);
      if (concurrentReceipt) return concurrentReceipt;
      const hasUnknown = Array.isArray(remote.unknownOperations) ? remote.unknownOperations.length > 0 : remote.blockers.length > 0;
      if (
        !remote.confirmed ||
        hasUnknown ||
        (!chosenEngine &&
          (remote.blockers.length || this.store.all('turns').some((t: any) => t.workspaceId === w.id && !t.consumed && !t.done)))
      ) {
        throw Error('WORKSPACE_NOT_READY');
      }
      const modes =
        parsed.tool === 'workspace_run'
          ? ['execute']
          : parsed.tool === 'workspace_write_file'
            ? ['edit', 'execute']
            : ['read', 'edit', 'execute'];
      if (!modes.includes(remote.grant.mode)) throw Error('LOCAL_PERMISSION_REQUIRED');
      const supported = remote.sandbox?.supportedTools;
      if (parsed.tool && supported !== undefined && !(Array.isArray(supported) && supported.includes(parsed.tool))) {
        throw Error('TOOL_UNAVAILABLE_ON_DEVICE');
      }
      binding = Object.fromEntries(['accountId', 'deviceId', 'workspaceId', 'grantVersion'].map((k) => [k, remote.grant[k]]));
    }

    this.store.ensureCapacity(1024 * 1024);
    if (this.store.all('turns').length >= 2000) throw Error('TURN_LIMIT');
    let queuedFallback = false;
    let fallbackTurnToInterrupt: any = null;
    const result = this.store.tx(() => {
      const existing = this.store.request(body.requestId, payload);
      if (existing) return existing;
      const curSession = this.session(s.id);
      if (curSession.activeTurnId) {
        const asSteer = mode === 'steer';
        const list = Array.isArray(curSession.pendingMessages) ? [...curSession.pendingMessages] : [];
        if (list.length >= MAX_PENDING_MESSAGES) throw Error('QUEUE_LIMIT');
        const item = {
          id: randomUUID(),
          requestId: body.requestId,
          text: body.text,
          attachmentIds: attIds,
          attachments: publicAtts,
          localFiles,
          ...(asSteer ? { steered: true } : {}),
          createdAt: Date.now(),
        };
        const nextList = asSteer ? insertSteerPendingItem(list, item) : [...list, item];
        if (asSteer) {
          const curTurn = this.store.get('turns', curSession.activeTurnId);
          if (curTurn && !curTurn.done) {
            const nextTurn = { ...curTurn, cancelRequested: true, cancelReason: 'steer' };
            this.store.put('turns', curTurn.id, nextTurn);
            fallbackTurnToInterrupt = nextTurn;
          }
        }
        const updatedSession = { ...curSession, pendingMessages: nextList, updatedAt: Date.now() };
        this.store.put('sessions', curSession.id, updatedSession);
        const pendingMessages = publicPendingMessages(updatedSession);
        const queuedMessage = pendingMessages.find((m) => m.id === item.id) ?? pendingMessages[pendingMessages.length - 1];
        const reply = {
          sessionId: curSession.id,
          workspaceId: w.id,
          historyEpoch: curSession.historyEpoch,
          queued: true,
          ...(asSteer ? { steered: true, steerMode: 'interrupt' } : {}),
          queuedMessage,
          pendingMessages,
        };
        this.store.receipt(body.requestId, payload, reply);
        queuedFallback = true;
        return reply;
      }
      if (!parsed.help && !chosenEngine && this.store.all('turns').some((t: any) => t.workspaceId === w.id && !t.done)) {
        throw Error('WORKSPACE_NOT_READY');
      }
      const id = randomUUID();
      const turn: any = {
        id,
        sessionId: s.id,
        workspaceId: w.id,
        createdAt: Date.now(),
        state: 'preparing',
        done: false,
        consumed: false,
        ...parsed,
        historyBefore: curSession.lastSeq,
        binding: binding ? { ...binding, sessionId: s.id, turnId: id, turnEpoch: 1 } : null,
      };
      const userEvent = this.store.append(s.id, {
        type: 'user_message',
        text: body.text,
        requestId: body.requestId,
        ...(publicAtts.length ? { attachments: publicAtts } : {}),
        ...(localFiles.length ? { localFiles } : {}),
      });
      if (parsed.help) {
        turn.done = true;
        turn.consumed = true;
        turn.state = 'succeeded';
        this.store.append(s.id, { type: 'assistant_text', id: randomUUID(), text: parsed.help });
        this.store.append(s.id, { type: 'turn_end', ok: true });
      } else {
        if (parsed.tool) this.store.append(s.id, { type: 'tool_call', id, name: parsed.tool, input: parsed.args, status: 'running' });
        const current = this.session(s.id);
        current.activeTurnId = id;
        this.store.put('sessions', s.id, current);
      }
      this.store.put('turns', id, turn);
      const reply = {
        sessionId: s.id,
        workspaceId: w.id,
        historyEpoch: s.historyEpoch,
        turnId: id,
        acceptedSeq: this.session(s.id).lastSeq,
        userEvent,
        pendingMessages: publicPendingMessages(this.session(s.id)),
      };
      this.store.receipt(body.requestId, payload, reply);
      return reply;
    });

    if (queuedFallback || result.queued) {
      const latestSession = this.session(s.id);
      const pendingMessages = publicPendingMessages(latestSession);
      this.delta(s.id, { kind: 'pending_queue', sessionId: s.id, pendingMessages });
      this.emit('state');
      if (fallbackTurnToInterrupt) await this.triggerInterruptForTurn(fallbackTurnToInterrupt);
      const refreshedSession = this.session(s.id);
      return {
        ...result,
        pendingMessages: publicPendingMessages(refreshedSession),
        activeTurn: refreshedSession.activeTurnId ? this.publicTurn(this.store.get('turns', refreshedSession.activeTurnId)) : null,
      };
    }

    this.emit('events', s.id);
    this.emit('state');
    const turn = this.store.get('turns', result.turnId);
    if (!turn.done) {
      if (turn.engine && this.engines.has(turn.engine)) this.scheduleAiTurn(turn);
      else this.track(this.dispatch(turn));
    }
    return { ...result, activeTurn: this.publicTurn(this.store.get('turns', result.turnId)) };
  }

  async steerPendingMessage(sessionId: string, queueId: string): Promise<any> {
    uuid(queueId);
    return this.onceWhileSending('queue:' + queueId, sessionId, () => this.steerQueuedOnce(sessionId, queueId));
  }

  private async steerQueuedOnce(sessionId: string, queueId: string): Promise<any> {
    const s = this.session(sessionId);
    const list = Array.isArray(s.pendingMessages) ? s.pendingMessages : [];
    const item = list.find((m: any) => m.id === queueId);
    if (!item) throw Error('QUEUE_ITEM_NOT_FOUND');

    if (s.activeTurnId) {
      const activeTurn = this.store.get('turns', s.activeTurnId);
      const activeEngine = activeTurn ? this.getEngine(activeTurn.engine) : undefined;
      if (
        activeTurn &&
        !activeTurn.done &&
        !activeTurn.cancelRequested &&
        activeEngine?.canNativeSteer?.(activeTurn.id) &&
        typeof activeEngine.steer === 'function'
      ) {
        const attIds = Array.isArray(item.attachmentIds) ? item.attachmentIds : [];
        const resolvedAtts: any[] = [];
        for (const id of attIds) {
          try {
            const { att, path } = this.attachmentPath(sessionId, id);
            resolvedAtts.push({ id: att.id, name: att.name, mime: att.mime, size: att.size, path });
          } catch {}
        }
        const publicAtts = resolvedAtts.map(({ id, name, mime, size }) => ({ id, name, mime, size }));
        const steered = await activeEngine.steer(activeTurn.id, {
          requestId: item.requestId,
          text: item.text,
          attachments: resolvedAtts,
          publicAttachments: publicAtts,
          localFiles: Array.isArray(item.localFiles) ? item.localFiles : [],
        });
        if (steered?.ok) {
          const updatedPending = this.store.tx(() => {
            const cur = this.session(sessionId);
            const curList = Array.isArray(cur.pendingMessages) ? cur.pendingMessages : [];
            const next = curList.filter((m: any) => m.id !== queueId);
            const nextSession = { ...cur, pendingMessages: next, updatedAt: Date.now() };
            this.store.put('sessions', cur.id, nextSession);
            return publicPendingMessages(nextSession);
          });
          this.delta(sessionId, { kind: 'pending_queue', sessionId, pendingMessages: updatedPending });
          this.emit('state');
          const latest = this.session(sessionId);
          return {
            ok: true,
            steered: true,
            steerMode: 'native',
            turnId: activeTurn.id,
            acceptedSeq: steered.acceptedSeq,
            userEvent: steered.userEvent,
            pendingMessages: updatedPending,
            activeTurn: latest.activeTurnId ? this.publicTurn(this.store.get('turns', latest.activeTurnId)) : null,
          };
        }
      }
    }

    let turnToInterrupt: any = null;
    let shouldStartNow = false;
    const updatedPending = this.store.tx(() => {
      const cur = this.session(sessionId);
      const curList = Array.isArray(cur.pendingMessages) ? [...cur.pendingMessages] : [];
      const idx = curList.findIndex((m: any) => m.id === queueId);
      if (idx < 0) throw Error('QUEUE_ITEM_NOT_FOUND');
      const [picked] = curList.splice(idx, 1);
      const steeredItem = { ...picked, steered: true };
      const next = insertSteerPendingItem(curList, steeredItem);
      if (cur.activeTurnId) {
        const curTurn = this.store.get('turns', cur.activeTurnId);
        if (curTurn && !curTurn.done) {
          const nextTurn = { ...curTurn, cancelRequested: true, cancelReason: 'steer' };
          this.store.put('turns', curTurn.id, nextTurn);
          turnToInterrupt = nextTurn;
        }
      } else {
        shouldStartNow = true;
      }
      const nextSession = { ...cur, pendingMessages: next, updatedAt: Date.now() };
      this.store.put('sessions', cur.id, nextSession);
      return publicPendingMessages(nextSession);
    });
    this.delta(sessionId, { kind: 'pending_queue', sessionId, pendingMessages: updatedPending });
    this.emit('state');
    if (shouldStartNow) {
      const res = await this.startNextPendingMessage(sessionId);
      return {
        ok: true,
        steered: true,
        steerMode: 'interrupt',
        started: Boolean(res?.turnId),
        ...(res ?? {}),
        pendingMessages: publicPendingMessages(this.session(sessionId)),
      };
    }
    if (turnToInterrupt) await this.triggerInterruptForTurn(turnToInterrupt);
    const refreshed = this.session(sessionId);
    return {
      ok: true,
      steered: true,
      steerMode: 'interrupt',
      pendingMessages: publicPendingMessages(refreshed),
      activeTurn: refreshed.activeTurnId ? this.publicTurn(this.store.get('turns', refreshed.activeTurnId)) : null,
    };
  }

  removePendingMessage(sessionId: string, queueId: string): { ok: boolean; pendingMessages: any[] } {
    uuid(queueId);
    const updated = this.store.tx(() => {
      const cur = this.session(sessionId);
      const list = Array.isArray(cur.pendingMessages) ? cur.pendingMessages : [];
      const next = list.filter((m: any) => m.id !== queueId);
      if (next.length === list.length) throw Error('QUEUE_ITEM_NOT_FOUND');
      const nextSession = { ...cur, pendingMessages: next, updatedAt: Date.now() };
      this.store.put('sessions', cur.id, nextSession);
      return publicPendingMessages(nextSession);
    });
    this.delta(sessionId, { kind: 'pending_queue', sessionId, pendingMessages: updated });
    this.emit('state');
    return { ok: true, pendingMessages: updated };
  }

  async flushPendingMessages(sessionId: string): Promise<any> {
    const s = this.session(sessionId);
    if (s.activeTurnId) {
      return {
        ok: true,
        started: false,
        pendingMessages: publicPendingMessages(s),
        activeTurn: this.publicTurn(this.store.get('turns', s.activeTurnId)),
      };
    }
    if (!Array.isArray(s.pendingMessages) || !s.pendingMessages.length) {
      return { ok: true, started: false, pendingMessages: [] };
    }
    const res = await this.startNextPendingMessage(sessionId);
    return {
      ok: true,
      started: Boolean(res?.turnId),
      ...(res ?? {}),
      pendingMessages: publicPendingMessages(this.session(sessionId)),
    };
  }

  drainPendingMessages(sessionId: string, finishedTurn: any = null): void {
    if (this.closing) return;
    if (finishedTurn?.cancelRequested && finishedTurn.cancelReason !== 'steer') return;
    if (finishedTurn && this.autoResuming.has(finishedTurn.id)) return;
    let s: any;
    try { s = this.session(sessionId); } catch { return; }
    if (s.activeTurnId || !Array.isArray(s.pendingMessages) || !s.pendingMessages.length) return;
    if (this.drainingSessions.has(sessionId)) return;
    this.drainingSessions.add(sessionId);
    this.track(
      (async () => {
        try {
          await this.startNextPendingMessage(sessionId);
        } finally {
          this.drainingSessions.delete(sessionId);
        }
      })(),
    );
  }

  async startNextPendingMessage(sessionId: string): Promise<any> {
    if (this.closing) return null;
    let s: any;
    let w: any;
    try {
      s = this.session(sessionId);
      w = this.workspace(s.workspaceId);
    } catch { return null; }
    if (s.activeTurnId || !Array.isArray(s.pendingMessages) || !s.pendingMessages.length) return null;
    const item = s.pendingMessages[0];
    const attIds = Array.isArray(item.attachmentIds) ? item.attachmentIds : [];
    const resolvedAtts: any[] = [];
    for (const id of attIds) {
      try {
        const { att, path } = this.attachmentPath(sessionId, id);
        resolvedAtts.push({ id: att.id, name: att.name, mime: att.mime, size: att.size, path });
      } catch {}
    }
    const publicAtts = resolvedAtts.map(({ id, name, mime, size }) => ({ id, name, mime, size }));
    const localFiles = Array.isArray(item.localFiles) ? item.localFiles : [];
    const diagnostic = /^\s*\/(?:read|list|search|append|build|long|run|help)(?:\s|$)/.test(item.text);
    const chosenEngine = diagnostic ? null : this.resolveEngineName(s.options?.agent);
    const parsed: any = chosenEngine
      ? { engine: chosenEngine, text: item.text, attachments: resolvedAtts, localFiles, calls: [] }
      : parseMock(item.text, (path) => this.store.get('revisions', hash({ sessionId, workspaceId: w.id, path }))?.revision);

    let binding: Record<string, any> | null = null;
    if (!parsed.help) {
      let remote: any;
      try { remote = await this.broker(w, 'workspace'); } catch { return null; }
      if (this.closing) return null;
      if (
        this.config.requireDeviceBinding &&
        (remote.grant.accountId !== s.accountId ||
          remote.grant.deviceId !== s.deviceId ||
          remote.grant.workspaceId !== s.workspaceId)
      ) {
        return null;
      }
      const hasUnknown = Array.isArray(remote.unknownOperations) ? remote.unknownOperations.length > 0 : remote.blockers.length > 0;
      if (
        !remote.confirmed ||
        hasUnknown ||
        (!chosenEngine &&
          (remote.blockers.length || this.store.all('turns').some((t: any) => t.workspaceId === w.id && !t.consumed && !t.done)))
      ) {
        return null;
      }
      const modes =
        parsed.tool === 'workspace_run'
          ? ['execute']
          : parsed.tool === 'workspace_write_file'
            ? ['edit', 'execute']
            : ['read', 'edit', 'execute'];
      if (!modes.includes(remote.grant.mode)) return null;
      const supported = remote.sandbox?.supportedTools;
      if (parsed.tool && supported !== undefined && !(Array.isArray(supported) && supported.includes(parsed.tool))) return null;
      binding = Object.fromEntries(['accountId', 'deviceId', 'workspaceId', 'grantVersion'].map((k) => [k, remote.grant[k]]));
    }

    try { this.store.ensureCapacity(1024 * 1024); } catch { return null; }
    if (this.store.all('turns').length >= 2000) return null;

    const started = this.store.tx(() => {
      const cur = this.session(sessionId);
      if (cur.activeTurnId) return null;
      const list = Array.isArray(cur.pendingMessages) ? [...cur.pendingMessages] : [];
      if (!list.length || list[0].id !== item.id) return null;
      list.shift();
      const id = randomUUID();
      const turn: any = {
        id,
        sessionId: cur.id,
        workspaceId: w.id,
        createdAt: Date.now(),
        state: 'preparing',
        done: false,
        consumed: false,
        ...parsed,
        historyBefore: cur.lastSeq,
        binding: binding ? { ...binding, sessionId: cur.id, turnId: id, turnEpoch: 1 } : null,
      };
      const userEvent = this.store.append(cur.id, {
        type: 'user_message',
        text: item.text,
        requestId: item.requestId,
        ...(item.steered ? { steered: true, steerMode: 'interrupt' } : {}),
        ...(publicAtts.length ? { attachments: publicAtts } : {}),
        ...(localFiles.length ? { localFiles } : {}),
      });
      if (parsed.help) {
        turn.done = true;
        turn.consumed = true;
        turn.state = 'succeeded';
        this.store.append(cur.id, { type: 'assistant_text', id: randomUUID(), text: parsed.help });
        this.store.append(cur.id, { type: 'turn_end', ok: true });
        const latest = this.session(cur.id);
        this.store.put('sessions', cur.id, { ...latest, pendingMessages: list });
      } else {
        if (parsed.tool) this.store.append(cur.id, { type: 'tool_call', id, name: parsed.tool, input: parsed.args, status: 'running' });
        const latest = this.session(cur.id);
        this.store.put('sessions', cur.id, { ...latest, activeTurnId: id, pendingMessages: list });
      }
      this.store.put('turns', id, turn);
      return { turnId: id, userEvent, pendingMessages: publicPendingMessages(this.session(cur.id)) };
    });
    if (!started) return null;
    this.delta(sessionId, { kind: 'pending_queue', sessionId, pendingMessages: started.pendingMessages });
    this.emit('events', sessionId);
    this.emit('state');
    const turn = this.store.get('turns', started.turnId);
    if (!turn.done) {
      if (turn.engine && this.engines.has(turn.engine)) this.scheduleAiTurn(turn);
      else this.track(this.dispatch(turn));
    } else if (started.pendingMessages.length) {
      this.drainPendingMessages(sessionId, turn);
    }
    return { ...started, activeTurn: this.publicTurn(this.store.get('turns', started.turnId)) };
  }

  scheduleAiTurn(turn: any): void {
    const engine = this.getEngine(turn.engine);
    if (!engine) return;
    const slot = this.launchLimiter.enqueue(turn.engine, turn.id, {
      onUpdate: (info) => {
        this.delta(turn.sessionId, {
          kind: 'queue',
          turnId: turn.id,
          queued: true,
          position: info.position,
          remainingMs: info.remainingMs,
          delayMs: info.delayMs,
        });
        this.emit('state');
      },
    });
    if (!slot.queued) {
      this.track(engine.run(turn));
      return;
    }
    this.queued.add(turn.id);
    this.store.put('turns', turn.id, { ...turn, state: 'queued' });
    this.delta(turn.sessionId, {
      kind: 'queue',
      turnId: turn.id,
      queued: true,
      position: slot.position,
      remainingMs: slot.remainingMs,
      delayMs: slot.delayMs,
    });
    this.emit('state');
    this.track(
      (async () => {
        const allowed = await slot.wait;
        this.queued.delete(turn.id);
        let current = this.store.get('turns', turn.id);
        if (!allowed || this.closing || !current || current.cancelRequested || current.done) {
          this.finishQueuedTurn(turn.id);
          return;
        }
        try {
          const w = this.workspace(current.workspaceId);
          const remote = await this.broker(w, 'workspace');
          const hasUnknown = Array.isArray(remote.unknownOperations) ? remote.unknownOperations.length > 0 : false;
          if (!remote.confirmed || hasUnknown || remote.grant.mode === 'revoked') {
            this.finishQueuedTurn(
              turn.id,
              remote.grant.mode === 'revoked' ? '项目权限已撤销，排队已取消。' : '设备连接变化，请重新发送。',
            );
            return;
          }
          const nextBinding = current.binding ? { ...current.binding, grantVersion: remote.grant.grantVersion } : null;
          current = { ...current, state: 'preparing', binding: nextBinding };
          this.store.put('turns', turn.id, current);
        } catch {
          this.finishQueuedTurn(turn.id, '设备状态校验失败，请重新发送。');
          return;
        }
        this.delta(turn.sessionId, { kind: 'queue', turnId: turn.id, queued: false, remainingMs: 0 });
        this.emit('state');
        const currentEngine = this.getEngine(current.engine);
        if (currentEngine) await currentEngine.run(current);
      })(),
    );
  }

  finishQueuedTurn(turnId: string, reason: string | null = null): void {
    let sessionId: string | null = null;
    let finishedTurn: any = null;
    this.store.tx(() => {
      const t = this.store.get('turns', turnId);
      if (!t || t.consumed) return;
      sessionId = t.sessionId;
      const cancelled = Boolean(t.cancelRequested);
      const steeredCancel = cancelled && t.cancelReason === 'steer';
      const state = cancelled ? 'cancelled' : 'interrupted';
      const error = reason ?? (steeredCancel ? '已切换至新指令。' : (cancelled ? '已取消排队。' : '排队中断，请重新发送。'));
      this.store.append(t.sessionId, {
        type: 'turn_end',
        turnId: t.id,
        ok: false,
        engine: t.engine,
        ...(steeredCancel ? { steered: true } : {}),
        error,
      });
      finishedTurn = { ...t, state, done: true, consumed: true };
      this.store.put('turns', t.id, finishedTurn);
      const s = this.session(t.sessionId);
      if (s.activeTurnId === t.id) this.store.put('sessions', s.id, { ...s, activeTurnId: null });
    });
    if (sessionId) {
      this.delta(sessionId, { kind: 'queue', turnId, queued: false, remainingMs: 0 });
      this.emit('events', sessionId);
      this.emit('state');
      if (finishedTurn) this.drainPendingMessages(sessionId, finishedTurn);
    }
  }

  track<T>(p: Promise<T>): Promise<T> {
    this.work.add(p);
    p.catch((e: any) => console.error('host background:', e?.message ?? e)).finally(() => this.work.delete(p));
    return p;
  }

  async host(t: any) {
    if (this.hosts.has(t.id)) return this.hosts.get(t.id)!;
    const w = this.workspace(t.workspaceId);
    const executor = new WorkspaceExecutor({
      journal: this.store,
      binding: t.binding,
      control: (m, p) => this.broker(w, m, p),
    });
    const client = createDirectWorkspaceClient(executor, { waitMs: 250 });
    const h = { client, executor };
    this.hosts.set(t.id, h);
    return h;
  }

  async closeHost(id: string): Promise<void> {
    const h = this.hosts.get(id);
    if (!h) return;
    this.hosts.delete(id);
    await h.client.close().catch(() => {});
  }

  async dispatch(turn: any): Promise<void> {
    if (this.busy.has(turn.id)) return;
    this.busy.add(turn.id);
    try {
      await this.withWorkspaceLock(turn.workspaceId, async () => {
        const h = await this.host(turn);
        const ticket = await h.executor.issue(turn.id, turn.tool, turn.args);
        turn = { ...this.store.get('turns', turn.id), operationId: ticket.operationId };
        this.store.put('turns', turn.id, turn);
        const r = await h.client.callTool(
          { name: turn.tool, arguments: turn.args, _meta: { 'anywhere/callTicket': ticket.ticket } },
          undefined,
          { timeout: 15000 },
        );
        await this.capture(this.store.get('turns', turn.id), h, r);
      });
    } catch (e: any) {
      const t = this.store.get('turns', turn.id);
      t.error = e.message;
      this.store.put('turns', t.id, t);
    } finally {
      this.busy.delete(turn.id);
    }
  }

  start(): void {
    this.timer = setInterval(() => {
      for (const t of this.store.all('turns')) {
        if (!t.consumed) {
          this.track(this.refresh(t.id));
        } else if (
          t.autoResumeDeferred &&
          !t.autoResumeHandled &&
          !t.cancelRequested &&
          !this.autoResuming.has(t.id) &&
          t.engine &&
          this.engines.has(t.engine)
        ) {
          this.scheduleAutoResume(t);
        }
      }
    }, 600);
  }

  async refresh(id: string): Promise<void> {
    if (this.closing || this.busy.has(id) || this.queued.has(id) || this.launchLimiter?.isQueued(id)) return;
    this.busy.add(id);
    try {
      let t = this.store.get('turns', id);
      if (t.consumed) return;
      const engine = this.getEngine(t.engine);
      if (t.engine) {
        if (engine && !engine.active.has(id)) await engine.reconcile(t);
        return;
      }
      const h = await this.host(t);
      if (!t.operationId) {
        const found = await h.executor.recover(t.id);
        if (!found) {
          this.finishUnsubmitted(t);
          await this.closeHost(id);
          return;
        }
        t = { ...this.store.get('turns', id), operationId: found.operationId };
        this.store.put('turns', id, t);
      }
      if (t.cancelRequested) {
        await this.broker(this.workspace(t.workspaceId), 'stopTurn', { sessionId: t.sessionId, turnId: t.id, turnEpoch: 1 });
      }
      await this.capture(t, h, await h.client.callTool({ name: 'workspace_task_status', arguments: { operationId: t.operationId } }));
    } catch (e: any) {
      const t = this.store.get('turns', id);
      t.error = e.message;
      this.store.put('turns', t.id, t);
    } finally {
      this.busy.delete(id);
    }
  }

  finishUnsubmitted(t: any): void {
    this.store.tx(() => {
      t = { ...t, ...this.store.get('turns', t.id) };
      t.state = t.cancelRequested ? 'cancelled' : 'interrupted';
      t.done = true;
      t.consumed = true;
      this.store.put('turns', t.id, t);
      this.store.append(t.sessionId, {
        type: 'tool_call',
        id: t.id,
        name: t.tool,
        input: t.args,
        status: 'failed',
        output: '提交前中断，未发现已准备操作；没有自动重试。',
      });
      this.store.append(t.sessionId, { type: 'turn_end', ok: false, error: '提交前中断' });
      const s = this.session(t.sessionId);
      if (s.activeTurnId === t.id) {
        s.activeTurnId = null;
        this.store.put('sessions', s.id, s);
      }
    });
    this.emit('events', t.sessionId);
  }

  async capture(t: any, h: any, r: any): Promise<void> {
    const data = r.structuredContent;
    const task = data?.task;
    if (!task) throw Error(data?.error ?? 'INVALID_TOOL_RESULT');
    const latest = this.store.get('turns', t.id);
    t.cancelRequested = latest.cancelRequested || task.cancelRequested;
    t.state = task.state;
    t.error = null;
    t.outcome = data.result?.executionOutcome;
    const pages: any[] = [];
    let cursor = 0;
    while (cursor < task.receivedSeq) {
      const p = await h.executor.output(t.operationId, cursor);
      if (p.nextSeq <= cursor) throw Error('OUTPUT_NO_PROGRESS');
      pages.push(p);
      cursor = p.nextSeq;
    }
    const output = pages.flatMap((p) => p.rows).map((p) => p.data).join('');
    const txt = r.content?.filter((p: any) => p.type === 'text').map((p: any) => p.text).join('\n') ?? '';
    const truncated = output.length > 12000 || pages.some((p) => p.truncatedThrough > 0);
    let display = (output || txt).slice(-12000);
    if (truncated) display = '[仅显示保留输出的末尾；较早内容已截断]\n' + display;
    if (task.state === 'unknown') display += '\n结果未知：请撤销本地权限并核对，任务不会自动重跑。';
    if (task.state === 'reviewed') display += '\n本地已核对，执行结果仍为未知。';
    while (Buffer.byteLength(JSON.stringify(display)) > 8500) {
      display = '[输出节选]\n' + display.slice(Math.ceil(display.length / 4));
    }
    const event = {
      type: 'tool_call',
      id: t.id,
      name: t.tool,
      input: t.args,
      status: task.resultReady ? (task.state === 'succeeded' ? 'completed' : 'failed') : task.state === 'unknown' ? 'failed' : 'running',
      output: display,
    };
    const viewHash = hash({ event, state: task.state });
    this.store.tx(() => {
      t.cancelRequested ||= this.store.get('turns', t.id)?.cancelRequested;
      if (t.viewHash !== viewHash) {
        this.store.append(t.sessionId, event);
        t.viewHash = viewHash;
      }
      if (task.resultReady && !t.receipt) {
        t.receipt = { receiptId: 'session-history:' + t.id, resultDigest: task.resultDigest };
        this.store.put('results', t.id, { ...t.receipt, response: r, pages });
        for (const f of data.result?.fileVersions ?? []) {
          const path = f.path ?? t.args.path;
          this.store.put('revisions', hash({ sessionId: t.sessionId, workspaceId: t.workspaceId, path }), f);
        }
        this.store.append(t.sessionId, {
          type: 'assistant_text',
          id: randomUUID(),
          text:
            task.state === 'succeeded'
              ? '模拟宿主已收到并保存国内工作区的执行结果。'
              : task.state === 'reviewed'
                ? '已记录本地核对结论，结果仍为未知，没有重新执行。'
                : task.state === 'cancelled'
                  ? '国内设备已确认任务停止。'
                  : `任务结束：${task.state}。请查看工具输出。`,
        });
        this.store.append(t.sessionId, {
          type: 'turn_end',
          ok: task.state === 'succeeded',
          ...(task.state === 'succeeded'
            ? {}
            : { error: task.state === 'reviewed' ? '已核对，结果未知' : task.state === 'cancelled' ? '已取消' : '执行失败' }),
        });
      }
      this.store.put('turns', t.id, t);
    });
    this.emit('events', t.sessionId);
    if (task.resultReady) {
      await h.executor.consumeAfterPersist({ operationId: t.operationId, ...t.receipt });
      this.store.tx(() => {
        t.done = true;
        t.consumed = true;
        this.store.put('turns', t.id, t);
        const s = this.session(t.sessionId);
        if (s.activeTurnId === t.id) {
          s.activeTurnId = null;
          this.store.put('sessions', s.id, s);
        }
      });
      await this.closeHost(t.id);
      this.emit('events', t.sessionId);
      this.emit('state');
      this.drainPendingMessages(t.sessionId, t);
    }
  }

  findQuestionPrompt(sessionId: string, questionId: string) {
    let cursor = 0;
    let prompt: any = null;
    let answered = false;
    let superseded = false;
    while (true) {
      const page = this.store.page(sessionId, cursor);
      if (!page.events.length) break;
      for (const { event } of page.events) {
        if (!prompt) {
          if (event.type === 'question_prompt' && event.id === questionId) prompt = event;
        } else {
          if (event.type === 'question_answer' && event.id === questionId) answered = true;
          else if (event.type === 'user_message') superseded = true;
        }
      }
      if (!page.more || page.throughSeq <= cursor) break;
      cursor = page.throughSeq;
    }
    return { prompt, answered, superseded };
  }

  async answerQuestion(sessionId: string, body: any): Promise<any> {
    fields(body, ['requestId', 'questionId'], ['answers', 'skipped']);
    uuid(body.requestId);
    uuid(body.questionId);
    if ('skipped' in body && typeof body.skipped !== 'boolean') throw Error('INVALID_FIELDS');
    const skipped = Boolean(body.skipped);
    const s = this.session(sessionId);
    const payload = { kind: 'answer', sessionId, questionId: body.questionId, skipped };
    const prior = this.store.request(body.requestId, payload);
    if (prior) return prior;

    // 1. Live in-turn question (Codex requestUserInput / Antigravity ACP form elicitation / Claude AskUserQuestion)
    for (const engine of this.engines.values()) {
      if (engine.hasPendingQuestion?.(body.questionId) && typeof engine.answerQuestion === 'function') {
        const reply = await engine.answerQuestion(sessionId, body.questionId, body.answers ?? {}, skipped);
        this.store.receipt(body.requestId, payload, reply);
        return reply;
      }
    }

    // 2. Next-turn question fallback (legacy Antigravity ask_question)
    const { prompt, answered, superseded } = this.findQuestionPrompt(sessionId, body.questionId);
    if (!prompt) throw Error('QUESTION_NOT_FOUND');
    if (answered || superseded) throw Error('QUESTION_ALREADY_ANSWERED');
    if (prompt.mode === 'live') throw Error('QUESTION_EXPIRED');

    const { answers, displayAnswers } = normalizeSubmittedAnswers(prompt.questions, body.answers ?? {}, skipped);
    const promptText = formatAnswersForPrompt(prompt.questions, answers, skipped);
    if (s.activeTurnId) throw Error('SESSION_BUSY');

    const w = this.workspace(s.workspaceId);
    const requestedAgent = prompt.engine ?? s.options?.agent;
    const chosenEngine = this.resolveEngineName(requestedAgent, ['antigravity', 'codex', 'claude']);

    let binding: Record<string, any> | null = null;
    if (chosenEngine) {
      const remote = await this.broker(w, 'workspace');
      if (
        this.config.requireDeviceBinding &&
        (remote.grant.accountId !== s.accountId ||
          remote.grant.deviceId !== s.deviceId ||
          remote.grant.workspaceId !== s.workspaceId)
      ) {
        throw Error('SESSION_TARGET_MISMATCH');
      }
      const concurrentReceipt = this.store.request(body.requestId, payload);
      if (concurrentReceipt) return concurrentReceipt;
      const hasUnknown = Array.isArray(remote.unknownOperations) ? remote.unknownOperations.length > 0 : remote.blockers.length > 0;
      if (!remote.confirmed || hasUnknown) throw Error('WORKSPACE_NOT_READY');
      if (!['read', 'edit', 'execute'].includes(remote.grant.mode)) throw Error('LOCAL_PERMISSION_REQUIRED');
      binding = Object.fromEntries(['accountId', 'deviceId', 'workspaceId', 'grantVersion'].map((k) => [k, remote.grant[k]]));
    }

    this.store.ensureCapacity(1024 * 1024);
    if (this.store.all('turns').length >= 2000) throw Error('TURN_LIMIT');

    const result = this.store.tx(() => {
      const existing = this.store.request(body.requestId, payload);
      if (existing) return existing;
      const curSession = this.session(s.id);
      if (curSession.activeTurnId) throw Error('SESSION_BUSY');
      const check = this.findQuestionPrompt(sessionId, body.questionId);
      if (check.answered || check.superseded) throw Error('QUESTION_ALREADY_ANSWERED');
      this.store.append(s.id, {
        type: 'question_answer',
        id: body.questionId,
        engine: chosenEngine ?? prompt.engine ?? 'antigravity',
        skipped,
        answers: displayAnswers,
      });
      if (!chosenEngine) {
        const reply = { ok: true, mode: 'next_turn', sessionId: s.id, questionId: body.questionId, skipped };
        this.store.receipt(body.requestId, payload, reply);
        return reply;
      }
      const id = randomUUID();
      const latestSession = this.session(s.id);
      const turn = {
        id,
        sessionId: s.id,
        workspaceId: w.id,
        createdAt: Date.now(),
        state: 'preparing',
        done: false,
        consumed: false,
        engine: chosenEngine,
        text: promptText,
        attachments: [],
        calls: [],
        historyBefore: latestSession.lastSeq,
        binding: { ...binding, sessionId: s.id, turnId: id, turnEpoch: 1 },
      };
      latestSession.activeTurnId = id;
      this.store.put('sessions', s.id, latestSession);
      this.store.put('turns', id, turn);
      const reply = {
        ok: true,
        mode: 'next_turn',
        sessionId: s.id,
        workspaceId: w.id,
        historyEpoch: latestSession.historyEpoch,
        questionId: body.questionId,
        skipped,
        turnId: id,
        acceptedSeq: latestSession.lastSeq,
      };
      this.store.receipt(body.requestId, payload, reply);
      return reply;
    });

    this.emit('events', s.id);
    if (result.turnId) {
      const turn = this.store.get('turns', result.turnId);
      if (turn && !turn.done) this.scheduleAiTurn(turn);
      return { ...result, activeTurn: this.publicTurn(this.store.get('turns', result.turnId)) };
    }
    this.emit('state');
    return result;
  }

  async stop(sessionId: string, body: any): Promise<{ requested: boolean; turnId: string }> {
    fields(body, ['requestId', 'turnId']);
    uuid(body.requestId);
    uuid(body.turnId);
    this.session(sessionId);
    const payload = { kind: 'stop', sessionId, turnId: body.turnId };
    const prior = this.store.request(body.requestId, payload);
    if (prior) return prior;
    const t = this.store.get('turns', body.turnId);
    if (!t || t.sessionId !== sessionId) throw Error('TURN_NOT_BOUND');
    const result = { requested: true, turnId: t.id };
    this.store.tx(() => {
      const cur = this.store.get('turns', t.id);
      if (cur && !cur.done) {
        cur.cancelRequested = true;
        cur.cancelReason = 'manual';
        this.store.put('turns', cur.id, cur);
      }
      this.store.receipt(body.requestId, payload, result);
    });
    const latest = this.store.get('turns', t.id);
    if (latest && !latest.done) await this.triggerInterruptForTurn(latest);
    return result;
  }

  scheduleAutoResume(turn: any): void {
    if (!turn || !this.autoResume.enabled) return;
    if (turn.cancelRequested || turn.circuitBroken || turn.autoResumeHandled) return;
    if (!turn.engine || !this.engines.has(turn.engine)) return;
    if (this.autoResuming.has(turn.id)) return;

    const clearDeferred = () => {
      try {
        const latestTurn = this.store.get('turns', turn.id);
        if (latestTurn?.autoResumeDeferred) {
          this.store.put('turns', turn.id, { ...latestTurn, autoResumeDeferred: false });
        }
      } catch {}
    };

    const markDeferredForRestart = () => {
      try {
        const latestTurn = this.store.get('turns', turn.id);
        if (latestTurn && !latestTurn.autoResumeHandled && !latestTurn.cancelRequested) {
          this.store.put('turns', turn.id, { ...latestTurn, autoResumeDeferred: true });
        }
      } catch {}
    };

    let initialSession: any;
    try { initialSession = this.session(turn.sessionId); } catch { clearDeferred(); return; }
    if (Array.isArray(initialSession.pendingMessages) && initialSession.pendingMessages.length > 0) {
      clearDeferred();
      return;
    }

    const isAutonomous = Boolean(initialSession.options?.autonomous);
    const isTimeoutResume = turn.state === 'interrupted' && AUTO_RESUME_ERRORS.has(turn.error);
    const isDisconnectResume =
      isAutonomous &&
      turn.state === 'interrupted' &&
      !isTimeoutResume &&
      (AUTONOMOUS_DISCONNECT_ERRORS.has(turn.error) || !turn.error);
    const isBudgetContinue =
      isAutonomous &&
      turn.state === 'succeeded' &&
      !turn.hasPendingQuestion &&
      !turn.autonomousDone &&
      Boolean(turn.budgetExhausted || turn.budgetWarned);
    const toolTotal = Number(turn.toolCalls?.total ?? 0);
    const toolMutations = Number(turn.toolCalls?.mutations ?? 0);
    const isAutonomousStepContinue =
      isAutonomous &&
      turn.state === 'succeeded' &&
      !turn.hasPendingQuestion &&
      !turn.autonomousDone &&
      !isBudgetContinue &&
      toolTotal > 0;

    if (!isTimeoutResume && !isDisconnectResume && !isBudgetContinue && !isAutonomousStepContinue) {
      clearDeferred();
      return;
    }

    if (this.closing) {
      markDeferredForRestart();
      return;
    }

    const reasonKind = isTimeoutResume
      ? 'timeout'
      : isDisconnectResume
        ? 'disconnect'
        : isBudgetContinue
          ? 'budget'
          : 'autonomous';
    const maxAttempts = isAutonomous ? this.autoResume.autonomousMaxAttempts : this.autoResume.maxAttempts;
    if (maxAttempts <= 0) {
      clearDeferred();
      return;
    }

    const prevAttempts = Number.isInteger(turn.autoResumeAttempt) && turn.autoResumeAttempt >= 0 ? turn.autoResumeAttempt : 0;
    const prevIdleStreak = Number.isInteger(turn.autoResumeIdleStreak) && turn.autoResumeIdleStreak >= 0 ? turn.autoResumeIdleStreak : 0;
    const prevDisconnectStreak =
      Number.isInteger(turn.autoResumeDisconnectStreak) && turn.autoResumeDisconnectStreak >= 0
        ? turn.autoResumeDisconnectStreak
        : 0;
    const nextIdleStreak =
      reasonKind === 'autonomous'
        ? (toolMutations > 0 ? 0 : prevIdleStreak + 1)
        : (reasonKind === 'budget' ? 0 : prevIdleStreak);
    const nextDisconnectStreak =
      reasonKind === 'disconnect'
        ? prevDisconnectStreak + 1
        : (reasonKind === 'budget' || reasonKind === 'autonomous' ? 0 : prevDisconnectStreak);
    const idleStopped = reasonKind === 'autonomous' && nextIdleStreak >= this.autoResume.autonomousMaxIdleContinues;
    const disconnectStopped =
      reasonKind === 'disconnect' &&
      (this.autoResume.autonomousMaxDisconnectRetries <= 0 ||
        prevDisconnectStreak >= this.autoResume.autonomousMaxDisconnectRetries);
    const wasDeferred = Boolean(turn.autoResumeDeferred);

    this.autoResuming.add(turn.id);

    const appendNoticeAndMarkHandled = (notice: Record<string, any>, expectedSeq: number | null = null) => {
      let emitted = false;
      this.store.tx(() => {
        const latestTurn = this.store.get('turns', turn.id);
        if (!latestTurn || latestTurn.autoResumeHandled || latestTurn.cancelRequested) return;
        let curSession: any;
        try { curSession = this.session(turn.sessionId); } catch { return; }
        if (curSession.activeTurnId) return;
        const seqAnchor = expectedSeq ?? latestTurn.endedSeq;
        if (seqAnchor != null && curSession.lastSeq !== seqAnchor) return;
        this.store.put('turns', turn.id, { ...latestTurn, autoResumeHandled: true, autoResumeDeferred: false });
        this.store.append(curSession.id, { type: 'turn_notice', engine: turn.engine, ...notice });
        emitted = true;
      });
      if (emitted) {
        this.emit('events', turn.sessionId);
        this.emit('state');
      }
    };

    this.track(
      (async () => {
        let resumed = false;
        let deferredForShutdown = false;
        try {
          if (idleStopped) {
            appendNoticeAndMarkHandled({
              code: 'autonomous_idle_stop',
              title: '无人值守已自动暂停（连续多轮无写入/执行变更）',
              detail: `连续 ${nextIdleStreak} 轮自动续跑未产生新的文件修改或命令执行，为避免空转已自动停止。如需继续可手动点击继续执行。`,
              canContinue: true,
              continuePrompt: '请核对当前任务进度，如有未完成工作请继续推进，若已全部完成请总结并输出 [AUTONOMOUS_DONE]。',
            });
            return;
          }
          if (disconnectStopped) {
            const limit = this.autoResume.autonomousMaxDisconnectRetries;
            appendNoticeAndMarkHandled({
              code: 'autonomous_disconnect_stop',
              title: `无人值守已自动暂停（连续断连恢复已达上限 ${limit} 次）`,
              detail: `连续因${disconnectReasonLabel(turn.error)}中断已达自动恢复上限，为避免异常空转已暂停。请检查服务端/模型状态后手动点击继续执行。`,
              canContinue: true,
              continuePrompt: '请先检查已有文件变更、git 状态和后台任务状态，不要重复已完成步骤，从上次中断处继续完成剩余任务。',
            });
            return;
          }
          if (prevAttempts >= maxAttempts) {
            appendNoticeAndMarkHandled({
              code: isTimeoutResume ? 'auto_resume_exhausted' : 'autonomous_exhausted',
              title: isTimeoutResume
                ? `自动恢复已达上限（已自动续跑 ${maxAttempts} 次）`
                : `无人值守已达续跑上限（已自动续跑 ${maxAttempts} 次）`,
              detail: isTimeoutResume
                ? `连续因${timeoutReasonLabel(turn.error)}中断已达自动恢复上限，请核对后台任务与进度后决定是否继续。`
                : `已连续自动续跑 ${maxAttempts} 轮，为保障安全已暂停，请核对进度后决定是否继续。`,
              canContinue: true,
              continuePrompt: '请先检查已有文件变更和后台任务状态，不要重复已完成步骤，从上次中断处继续完成剩余任务。',
            });
            return;
          }
          if (this.autoResume.delayMs > 0) {
            try {
              await delay(this.autoResume.delayMs, undefined, { signal: this.closeController.signal });
            } catch {
              if (this.closing) {
                deferredForShutdown = true;
                markDeferredForRestart();
              }
              return;
            }
          }
          if (this.closing) {
            deferredForShutdown = true;
            markDeferredForRestart();
            return;
          }
          let s: any;
          let w: any;
          try {
            s = this.session(turn.sessionId);
            w = this.workspace(s.workspaceId);
          } catch {
            clearDeferred();
            return;
          }
          if (s.activeTurnId) { clearDeferred(); return; }
          if (Array.isArray(s.pendingMessages) && s.pendingMessages.length > 0) { clearDeferred(); return; }
          if (!isTimeoutResume && !s.options?.autonomous) { clearDeferred(); return; }
          if (turn.endedSeq != null && s.lastSeq !== turn.endedSeq) { clearDeferred(); return; }

          const shouldWaitForWorkspace = (isDisconnectResume || wasDeferred) && this.autoResume.disconnectWaitWorkspaceMs > 0;
          const waitDeadline = shouldWaitForWorkspace ? Date.now() + this.autoResume.disconnectWaitWorkspaceMs : 0;
          let remote: any = null;
          let brokerFailed = false;
          while (true) {
            brokerFailed = false;
            try {
              remote = await this.broker(w, 'workspace');
            } catch {
              brokerFailed = true;
              remote = null;
            }
            if (this.closing) {
              deferredForShutdown = true;
              markDeferredForRestart();
              return;
            }
            const curHasUnknown = remote
              ? (Array.isArray(remote.unknownOperations) ? remote.unknownOperations.length > 0 : Boolean(remote.blockers?.length))
              : false;
            const curModeOk = remote ? ['read', 'edit', 'execute'].includes(remote.grant?.mode) : true;
            if (!brokerFailed && remote?.confirmed && !curHasUnknown && curModeOk) break;
            if (!brokerFailed && (curHasUnknown || !curModeOk)) break;
            if (!shouldWaitForWorkspace || Date.now() >= waitDeadline) break;
            try {
              await delay(500, undefined, { signal: this.closeController.signal });
            } catch {
              if (this.closing) {
                deferredForShutdown = true;
                markDeferredForRestart();
              }
              return;
            }
          }
          if (brokerFailed || !remote) {
            appendNoticeAndMarkHandled({
              code: 'auto_resume_skipped',
              title: isTimeoutResume ? '检测到超时中断，设备暂不可用未自动恢复' : '设备暂不可用，无人值守已暂停',
              detail: '校验工作区状态失败，请在设备在线后手动点击继续执行。',
              canContinue: true,
              continuePrompt: '请先检查已有文件变更和后台任务状态，不要重复已完成步骤，从上次中断处继续完成剩余任务。',
            });
            return;
          }
          if (this.closing) {
            deferredForShutdown = true;
            markDeferredForRestart();
            return;
          }
          if (
            this.config.requireDeviceBinding &&
            (remote.grant.accountId !== s.accountId ||
              remote.grant.deviceId !== s.deviceId ||
              remote.grant.workspaceId !== s.workspaceId)
          ) {
            clearDeferred();
            return;
          }
          const hasUnknown = Array.isArray(remote.unknownOperations) ? remote.unknownOperations.length > 0 : Boolean(remote.blockers?.length);
          const modeOk = ['read', 'edit', 'execute'].includes(remote.grant?.mode);
          if (!remote.confirmed || hasUnknown || !modeOk) {
            appendNoticeAndMarkHandled({
              code: 'auto_resume_skipped',
              title: hasUnknown
                ? (isTimeoutResume ? '检测到超时中断，存在待核对操作未自动恢复' : '存在待核对操作，无人值守已暂停')
                : (isTimeoutResume ? '检测到超时中断，设备暂不可用未自动恢复' : '设备或权限未就绪，无人值守已暂停'),
              detail: hasUnknown
                ? '当前项目存在未确认的未知操作，为避免重复副作用已跳过自动续跑，请先核对后再继续。'
                : (!modeOk ? '当前项目权限已撤销，已跳过自动续跑。' : '目标设备暂未就绪，请在恢复在线后手动继续。'),
              canContinue: !hasUnknown && modeOk,
              continuePrompt: '请先检查已有文件变更和后台任务状态，不要重复已完成步骤，从上次中断处继续完成剩余任务。',
            });
            return;
          }
          try { this.store.ensureCapacity(1024 * 1024); } catch { clearDeferred(); return; }
          if (this.store.all('turns').length >= 2000) { clearDeferred(); return; }

          let expectedSeq = turn.endedSeq ?? s.lastSeq;
          let autoCompacted = false;
          const ctx = s.contextUsage;
          const ctxRatio =
            ctx && typeof ctx.used === 'number' && typeof ctx.window === 'number' && ctx.window > 0
              ? ctx.used / ctx.window
              : 0;
          const canAutoCompact = Boolean(
            s.options?.autonomous &&
              this.autoResume.autoCompactThreshold > 0 &&
              ctxRatio >= this.autoResume.autoCompactThreshold &&
              !this.compacting.has(s.id) &&
              this.canEngineCompactSession(turn.engine, s),
          );
          if (canAutoCompact) {
            try {
              await this.compactSession(s.id);
              autoCompacted = true;
            } catch (err: any) {
              console.warn('auto-compact before autonomous continue failed:', err?.message || err);
            }
            if (this.closing) {
              deferredForShutdown = true;
              markDeferredForRestart();
              return;
            }
            try { s = this.session(turn.sessionId); } catch { clearDeferred(); return; }
            if (s.activeTurnId) { clearDeferred(); return; }
            if (Array.isArray(s.pendingMessages) && s.pendingMessages.length > 0) { clearDeferred(); return; }
            if (!isTimeoutResume && !s.options?.autonomous) { clearDeferred(); return; }
            const afterEvents = this.store.page(s.id, expectedSeq).events;
            if (afterEvents.some((r) => r?.event?.type && r.event.type !== 'context_compacted')) { clearDeferred(); return; }
            expectedSeq = s.lastSeq;
          }

          const nextAttempt = prevAttempts + 1;
          const binding = Object.fromEntries(['accountId', 'deviceId', 'workspaceId', 'grantVersion'].map((k) => [k, remote.grant[k]]));
          const nextTurn = this.store.tx(() => {
            const latestTurn = this.store.get('turns', turn.id);
            if (!latestTurn || latestTurn.autoResumeHandled || latestTurn.cancelRequested) return null;
            const curSession = this.session(s.id);
            if (curSession.activeTurnId) return null;
            if (Array.isArray(curSession.pendingMessages) && curSession.pendingMessages.length > 0) return null;
            if (!isTimeoutResume && !curSession.options?.autonomous) return null;
            if (expectedSeq != null && curSession.lastSeq !== expectedSeq) return null;

            const nextTurnId = randomUUID();
            this.store.put('turns', turn.id, {
              ...latestTurn,
              autoResumeHandled: true,
              autoResumeDeferred: false,
              autoResumedTurnId: nextTurnId,
            });
            const noticeCode = isTimeoutResume || isDisconnectResume ? 'auto_resume' : 'auto_continue';
            const noticeTitle = isTimeoutResume
              ? `中断后系统已自动恢复继续（第 ${nextAttempt}/${maxAttempts} 次）`
              : isDisconnectResume
                ? `无人值守断连后已自动恢复续跑（第 ${nextAttempt}/${maxAttempts} 次）`
                : `无人值守自动续跑（第 ${nextAttempt}/${maxAttempts} 次）`;
            const noticeDetail = isTimeoutResume
              ? `上一回合因${timeoutReasonLabel(turn.error)}中断，服务端已自动发起续跑${autoCompacted ? '（已自动压缩上下文）' : ''}（先核对后台任务与已有进度）。`
              : isDisconnectResume
                ? `上一回合因${disconnectReasonLabel(turn.error)}意外中断，服务端已自动恢复连接并继续推进${autoCompacted ? '（已自动压缩上下文）' : ''}。`
                : reasonKind === 'budget'
                  ? `上一回合${budgetReasonLabel(turn.budgetExhausted)}，服务端已重置工具预算并自动续跑${autoCompacted ? '（已自动压缩上下文）' : ''}。`
                  : `上一阶段已完成，无人值守模式已自动发起下一轮继续推进${autoCompacted ? '（已自动压缩上下文）' : ''}。`;
            this.store.append(s.id, {
              type: 'turn_notice',
              code: noticeCode,
              engine: turn.engine,
              attempt: nextAttempt,
              maxAttempts,
              reason: isTimeoutResume || isDisconnectResume ? (turn.error || 'HOST_RESTARTED') : (turn.budgetExhausted ?? reasonKind),
              fromTurnId: turn.id,
              toTurnId: nextTurnId,
              title: noticeTitle,
              detail: noticeDetail,
              canContinue: false,
            });
            const latestSession = this.session(s.id);
            const created = {
              id: nextTurnId,
              sessionId: s.id,
              workspaceId: w.id,
              createdAt: Date.now(),
              state: 'preparing',
              done: false,
              consumed: false,
              engine: turn.engine,
              text: isTimeoutResume
                ? buildAutoResumePrompt(turn.error, nextAttempt, maxAttempts)
                : buildAutonomousContinuePrompt(
                    reasonKind,
                    isDisconnectResume ? turn.error : turn.budgetExhausted,
                    nextAttempt,
                    maxAttempts,
                    autoCompacted,
                  ),
              attachments: [],
              calls: [],
              autoResume: true,
              autoResumeKind: reasonKind,
              autoResumeAttempt: nextAttempt,
              autoResumeIdleStreak: nextIdleStreak,
              autoResumeDisconnectStreak: nextDisconnectStreak,
              autoResumeRootTurnId: turn.autoResumeRootTurnId ?? turn.id,
              autoResumeFromTurnId: turn.id,
              historyBefore: latestSession.lastSeq,
              binding: { ...binding, sessionId: s.id, turnId: nextTurnId, turnEpoch: 1 },
            };
            latestSession.activeTurnId = nextTurnId;
            this.store.put('sessions', s.id, latestSession);
            this.store.put('turns', nextTurnId, created);
            return created;
          });

          if (!nextTurn || this.closing) {
            if (!nextTurn && !this.closing) clearDeferred();
            return;
          }
          resumed = true;
          this.emit('events', s.id);
          this.emit('state');
          this.scheduleAiTurn(nextTurn);
        } finally {
          this.autoResuming.delete(turn.id);
          if (!resumed && !deferredForShutdown && !this.closing) {
            clearDeferred();
            this.drainPendingMessages(turn.sessionId, turn);
          }
        }
      })(),
    );
  }

  async close(): Promise<void> {
    this.closing = true;
    this.closeController.abort();
    if (this.timer) clearInterval(this.timer);
    for (const id of [...this.queued]) this.launchLimiter?.cancel(id);
    if (this.ownsLimiter) this.launchLimiter?.close();
    for (const engine of this.engines.values()) {
      await engine.close?.();
    }
    await Promise.allSettled([...this.work]);
    for (const id of [...this.hosts.keys()]) await this.closeHost(id);
    this.store.close();
  }
}
