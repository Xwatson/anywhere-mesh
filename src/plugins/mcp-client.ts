import { spawn } from 'node:child_process';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Interface as ReadlineInterface } from 'node:readline';
import { fail } from '../execution/protocol.ts';
import { buildEnrichedPath, findExecutableOnPath } from './presets.ts';
import type { PluginConfig } from './store.ts';

const MAX_LOG_LINES = 100;
const STARTUP_TIMEOUT_MS = 90000;

export interface PluginLogEntry {
  ts: number;
  text: string;
}

export interface PluginClientSnapshot {
  status: 'idle' | 'starting' | 'ready' | 'error';
  lastError: string | null;
  toolCount: number;
  resourceCount: number;
  promptCount: number;
  authRequired: boolean;
  serverInfo: any;
  instructions: string;
  pid: number | null;
}

export interface McpPluginClient {
  config: PluginConfig;
  tools: any[];
  resources: any[];
  prompts: any[];
  logs: PluginLogEntry[];
  status: 'idle' | 'starting' | 'ready' | 'error';
  lastError: string | null;
  authRequired: boolean;
  lastWwwAuthenticate: string | null;
  serverInfo: any;
  instructions: string;
  configFingerprint?: string;
  snapshot(): PluginClientSnapshot;
  ensureStarted(): Promise<any[]>;
  callTool(name: string, args?: Record<string, any>, opts?: { signal?: AbortSignal | null }): Promise<any>;
  readResource(uri: string, opts?: { signal?: AbortSignal | null }): Promise<any>;
  getPrompt(name: string, args?: Record<string, string>, opts?: { signal?: AbortSignal | null }): Promise<any>;
  close(resetStatus?: boolean): void;
}

export interface McpClientOptions {
  toolsDir?: string | null;
  onLog?: ((line: string) => void) | null;
  onStateChange?: ((snap: PluginClientSnapshot) => void) | null;
  getAuthHeader?: (() => Promise<string | null> | string | null) | null;
  onAuthRefresh?: (() => Promise<string | null>) | null;
  fetchFn?: ((input: string | URL, init?: RequestInit) => Promise<Response>) | null;
}

function prependPathDir(dir: string | null | undefined, pathStr: string, platform: NodeJS.Platform = process.platform): string {
  if (!dir) return pathStr;
  const sep = platform === 'win32' ? ';' : ':';
  const keyOf = (p: string) => (platform === 'win32' ? p.toLowerCase() : p);
  const targetKey = keyOf(dir);
  const parts = String(pathStr || '')
    .split(sep)
    .filter((p) => p && keyOf(p) !== targetKey);
  return [dir, ...parts].join(sep);
}

function quoteWinCmdArg(arg: unknown): string {
  const s = String(arg);
  if (!s.length) return '""';
  if (!/[\s"&|<>^()%!]/.test(s)) return s;
  return `"${s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}

export interface ResolvedStdioSpawn {
  command: string;
  args: string[];
  env: Record<string, string | undefined>;
  useShell?: boolean;
  windowsVerbatimArguments?: boolean;
}

export function resolveStdioSpawn(
  config: Partial<PluginConfig>,
  {
    toolsDir = null,
    platform = process.platform,
    homeDir = undefined,
    env: processEnv = process.env,
  }: { toolsDir?: string | null; platform?: NodeJS.Platform; homeDir?: string; env?: NodeJS.ProcessEnv } = {},
): ResolvedStdioSpawn {
  const mergedInputEnv: Record<string, string | undefined> = {
    ...processEnv,
    ...(config.env || {}),
  };
  const basePath = config.env?.PATH ?? config.env?.Path ?? processEnv.PATH ?? processEnv.Path ?? '';
  const enrichedPath = buildEnrichedPath(basePath, {
    toolsDir,
    platform,
    ...(homeDir !== undefined ? { homeDir } : {}),
    env: mergedInputEnv,
  });
  const makeEnv = (pathStr: string): Record<string, string | undefined> => ({
    ...mergedInputEnv,
    PATH: pathStr,
    ...(platform === 'win32' ? { Path: pathStr } : {}),
  });

  const cmd = String(config.command || '').trim();
  const args = Array.isArray(config.args) ? config.args.map(String) : [];
  const lower = cmd.toLowerCase();

  const bundledNode = toolsDir ? join(toolsDir, platform === 'win32' ? 'node.exe' : 'node') : null;
  const bundledNpxCli = toolsDir ? join(toolsDir, 'node_modules', 'npm', 'bin', 'npx-cli.js') : null;
  const bundledNpmCli = toolsDir ? join(toolsDir, 'node_modules', 'npm', 'bin', 'npm-cli.js') : null;
  const hasBundledNode = Boolean(bundledNode && existsSync(bundledNode));
  const hasBundledNpx = hasBundledNode && Boolean(bundledNpxCli && existsSync(bundledNpxCli));
  const hasBundledNpm = hasBundledNode && Boolean(bundledNpmCli && existsSync(bundledNpmCli));

  // On Windows, prefer bundled Node + npx-cli.js directly to avoid cmd.exe escaping quirks
  // and allow zero-install JS MCP servers.
  if (platform === 'win32') {
    if ((lower === 'npx' || lower === 'npx.cmd') && hasBundledNpx) {
      return {
        command: bundledNode!,
        args: [bundledNpxCli!, ...args],
        env: makeEnv(prependPathDir(toolsDir, enrichedPath, platform)),
        useShell: false,
      };
    }
    if ((lower === 'npm' || lower === 'npm.cmd') && hasBundledNpm) {
      return {
        command: bundledNode!,
        args: [bundledNpmCli!, ...args],
        env: makeEnv(prependPathDir(toolsDir, enrichedPath, platform)),
        useShell: false,
      };
    }
  }

  const resolved = findExecutableOnPath(cmd, enrichedPath, platform);
  if (!resolved) {
    if ((lower === 'npx' || lower === 'npx.cmd') && hasBundledNpx) {
      return {
        command: bundledNode!,
        args: [bundledNpxCli!, ...args],
        env: makeEnv(prependPathDir(toolsDir, enrichedPath, platform)),
        useShell: false,
      };
    }
    if ((lower === 'npm' || lower === 'npm.cmd') && hasBundledNpm) {
      return {
        command: bundledNode!,
        args: [bundledNpmCli!, ...args],
        env: makeEnv(prependPathDir(toolsDir, enrichedPath, platform)),
        useShell: false,
      };
    }
  }
  if (!resolved && (lower === 'node' || lower === 'node.exe')) {
    const nodeBin = hasBundledNode ? bundledNode! : process.execPath;
    return {
      command: nodeBin,
      args,
      env: makeEnv(prependPathDir(dirname(nodeBin), enrichedPath, platform)),
      useShell: false,
    };
  }

  const finalCmd = resolved || cmd;
  // Ensure scripts like nvm's npx (#!/usr/bin/env node) resolve their sibling node binary
  // instead of an older system /usr/bin/node or bundled node.
  let finalPath = enrichedPath;
  if (resolved) {
    const resolvedDir = dirname(resolved);
    if (findExecutableOnPath('node', resolvedDir, platform)) {
      finalPath = prependPathDir(resolvedDir, enrichedPath, platform);
    }
  }
  const env = makeEnv(finalPath);
  if (platform === 'win32' && /\.(?:cmd|bat)$/i.test(finalCmd)) {
    const comspec = env.ComSpec || env.COMSPEC || 'cmd.exe';
    const cmdLine = [quoteWinCmdArg(finalCmd), ...args.map(quoteWinCmdArg)].join(' ');
    return {
      command: comspec,
      args: ['/d', '/s', '/c', `"${cmdLine}"`],
      env,
      windowsVerbatimArguments: true,
    };
  }

  return { command: finalCmd, args, env, windowsVerbatimArguments: false };
}

interface PendingRpc {
  resolve: (val: any) => void;
  reject: (err: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
}

type ListKind = 'tools' | 'resources' | 'prompts';
const LIST_KINDS: ListKind[] = ['tools', 'resources', 'prompts'];

interface ListClient extends McpPluginClient {
  capabilities: Record<string, any>;
  refreshTools(): Promise<any[]>;
  refreshResources(): Promise<any[]>;
  refreshPrompts(): Promise<any[]>;
  onStateChange: McpClientOptions['onStateChange'];
  pushLog(text: string): void;
}

async function refreshList(client: ListClient, kind: ListKind) {
  if (!client.capabilities[kind]) { client[kind] = []; return; }
  if (kind === 'tools') await client.refreshTools();
  else if (kind === 'resources') await client.refreshResources();
  else await client.refreshPrompts();
}

async function loadLists(client: ListClient) {
  let failure: unknown;
  let available = false;
  for (const kind of LIST_KINDS) {
    client[kind] = [];
    if (!client.capabilities[kind]) continue;
    try { await refreshList(client, kind); available = true; }
    catch (err) {
      failure ??= err;
      client.pushLog('Failed to refresh ' + kind + '/list');
    }
  }
  if (failure && !available) throw failure;
}

function listNotifications(client: ListClient) {
  const pending = new Set<ListKind>();
  let running = false;
  return async (method: string) => {
    const kind = LIST_KINDS.find(k => method === 'notifications/' + k + '/list_changed');
    if (!kind || client.status !== 'ready' || !client.capabilities[kind]) return;
    pending.add(kind);
    if (running) return;
    running = true;
    let refreshes = 0;
    try {
      while (pending.size && client.status === 'ready') {
        const next = pending.values().next().value!;
        pending.delete(next);
        if (++refreshes > 12) {
          client.pushLog('Too many list changes during refresh');
          break;
        }
        try {
          await refreshList(client, next);
          if (client.status === 'ready') client.onStateChange?.(client.snapshot());
        } catch { client.pushLog('Failed to refresh ' + next + '/list'); }
      }
    } finally { running = false; pending.clear(); }
  };
}

class StdioMcpClient implements McpPluginClient {
  config: PluginConfig;
  toolsDir: string | null;
  onLog: ((line: string) => void) | null;
  onStateChange: ((snap: PluginClientSnapshot) => void) | null;
  child: ChildProcess | null;
  rl: ReadlineInterface | null;
  nextId: number;
  pending: Map<number, PendingRpc>;
  tools: any[];
  resources: any[];
  prompts: any[];
  private readonly handleNotification = listNotifications(this);
  capabilities: Record<string, any>;
  serverInfo: any;
  instructions: string;
  logs: PluginLogEntry[];
  status: 'idle' | 'starting' | 'ready' | 'error';
  lastError: string | null;
  authRequired: boolean;
  lastWwwAuthenticate: string | null;
  startPromise: Promise<any[]> | null;
  closing: boolean;

  constructor(config: PluginConfig, { toolsDir = null, onLog = null, onStateChange = null }: McpClientOptions = {}) {
    this.config = config;
    this.toolsDir = toolsDir;
    this.onLog = onLog;
    this.onStateChange = onStateChange;
    this.child = null;
    this.rl = null;
    this.nextId = 0;
    this.pending = new Map();
    this.tools = [];
    this.resources = [];
    this.prompts = [];
    this.capabilities = {};
    this.serverInfo = null;
    this.instructions = '';
    this.logs = [];
    this.status = 'idle';
    this.lastError = null;
    this.authRequired = false;
    this.lastWwwAuthenticate = null;
    this.startPromise = null;
    this.closing = false;
  }

  pushLog(line: string): void {
    const text = String(line || '').replace(/\r+$/, '');
    if (!text) return;
    this.logs.push({ ts: Date.now(), text: text.slice(0, 1000) });
    if (this.logs.length > MAX_LOG_LINES) this.logs.splice(0, this.logs.length - MAX_LOG_LINES);
    this.onLog?.(text);
  }

  setStatus(status: 'idle' | 'starting' | 'ready' | 'error', error: string | null = null): void {
    this.status = status;
    this.lastError = error ? String(error).slice(0, 600) : null;
    this.onStateChange?.(this.snapshot());
  }

  snapshot(): PluginClientSnapshot {
    return {
      status: this.status,
      lastError: this.lastError,
      toolCount: this.tools.length,
      resourceCount: this.resources.length,
      promptCount: this.prompts.length,
      authRequired: false,
      serverInfo: this.serverInfo,
      instructions: this.instructions,
      pid: this.child?.pid ?? null,
    };
  }

  async ensureStarted(): Promise<any[]> {
    if (this.status === 'ready' && this.child && !this.child.killed) return this.tools;
    if (this.startPromise) return this.startPromise;
    this.closing = false;
    this.setStatus('starting', null);

    this.startPromise = (async () => {
      const spec = resolveStdioSpawn(this.config, { toolsDir: this.toolsDir });
      const spawnOpts: SpawnOptions = {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: spec.env,
        ...(this.config.cwd ? { cwd: this.config.cwd } : {}),
        ...(spec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      };

      const child = spawn(spec.command, spec.args, spawnOpts);
      this.child = child;

      let stderrBuf = '';
      child.stderr!.on('data', (chunk: Buffer) => {
        stderrBuf += chunk.toString('utf8');
        const lines = stderrBuf.split(/\n/);
        stderrBuf = lines.pop() ?? '';
        for (const l of lines) this.pushLog(l);
      });

      this.rl = createInterface({ input: child.stdout! });
      this.rl.on('line', (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let msg: any;
        try {
          msg = JSON.parse(trimmed);
        } catch {
          this.pushLog(`[stdout] ${trimmed}`);
          return;
        }
        if (msg.id === undefined || msg.id === null) {
          void this.handleNotification(msg.method);
          return;
        }
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          const err: any = Error(msg.error.message || `MCP error ${msg.error.code ?? ''}`.trim());
          err.code = 'PLUGIN_RPC_ERROR';
          entry.reject(err);
        } else {
          entry.resolve(msg.result);
        }
      });

      const failAll = (reason: string) => {
        if (stderrBuf.trim()) {
          this.pushLog(stderrBuf.trim());
          stderrBuf = '';
        }
        for (const entry of this.pending.values()) {
          clearTimeout(entry.timer);
          entry.reject(Error(reason));
        }
        this.pending.clear();
        if (this.child === child) {
          this.child = null;
          this.startPromise = null;
        }
        if (!this.closing) {
          this.setStatus('error', reason);
        }
      };

      child.once('error', (err: any) => {
        const msg =
          err?.code === 'ENOENT'
            ? `未找到可执行命令 "${this.config.command}"，请确认对应运行时（Node/npx 或 uv/uvx）已安装。`
            : err?.message || 'PLUGIN_SPAWN_ERROR';
        this.pushLog(`[spawn error] ${msg}`);
        failAll(msg);
      });

      child.once('exit', (code, signal) => {
        const tail = this.logs
          .slice(-3)
          .map((l) => l.text)
          .join(' | ');
        const reason = `插件进程已退出 (code=${code ?? 'null'}${signal ? `, signal=${signal}` : ''})${tail ? ': ' + tail.slice(-260) : ''}`;
        failAll(reason);
      });

      const init = await this.request(
        'initialize',
        {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'telra-plugins', version: '0.12.0' },
        },
        { timeoutMs: STARTUP_TIMEOUT_MS },
      );

      this.capabilities = init?.capabilities && typeof init.capabilities === 'object' ? init.capabilities : { tools: {} };
      this.serverInfo = init?.serverInfo ?? null;
      this.instructions = typeof init?.instructions === 'string' ? init.instructions.slice(0, 1200) : '';
      this.notify('notifications/initialized', {});
      await loadLists(this);
      this.setStatus('ready', null);
      return this.tools;
    })().catch((err: any) => {
      const message = err?.message || 'PLUGIN_START_FAILED';
      this.close(false);
      this.setStatus('error', message);
      throw err;
    });

    return this.startPromise;
  }

  async refreshTools(): Promise<any[]> {
    const allTools: any[] = [];
    let cursor: string | null | undefined;
    for (let page = 0; page < 8; page++) {
      const res = await this.request('tools/list', cursor ? { cursor } : {}, { timeoutMs: 25000 });
      if (Array.isArray(res?.tools)) allTools.push(...res.tools);
      cursor = typeof res?.nextCursor === 'string' && res.nextCursor ? res.nextCursor : null;
      if (!cursor) break;
    }
    this.tools = allTools;
    return this.tools;
  }

  async refreshResources(): Promise<any[]> {
    const all: any[] = [];
    let cursor: string | null | undefined;
    for (let page = 0; page < 4; page++) {
      const res = await this.request('resources/list', cursor ? { cursor } : {}, { timeoutMs: 15000 });
      if (Array.isArray(res?.resources)) all.push(...res.resources);
      cursor = typeof res?.nextCursor === 'string' && res.nextCursor ? res.nextCursor : null;
      if (!cursor || all.length >= 64) break;
    }
    this.resources = all.slice(0, 64);
    return this.resources;
  }

  async refreshPrompts(): Promise<any[]> {
    const all: any[] = [];
    let cursor: string | null | undefined;
    for (let page = 0; page < 4; page++) {
      const res = await this.request('prompts/list', cursor ? { cursor } : {}, { timeoutMs: 15000 });
      if (Array.isArray(res?.prompts)) all.push(...res.prompts);
      cursor = typeof res?.nextCursor === 'string' && res.nextCursor ? res.nextCursor : null;
      if (!cursor || all.length >= 64) break;
    }
    this.prompts = all.slice(0, 64);
    return this.prompts;
  }

  notify(method: string, params?: Record<string, any>): void {
    if (this.child && !this.child.killed && this.child.stdin?.writable) {
      try {
        this.child.stdin.write(
          JSON.stringify({ jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) }) + '\n',
        );
      } catch {}
    }
  }

  request(
    method: string,
    params: Record<string, any> = {},
    { timeoutMs = this.config.timeoutMs || 60000, signal = null }: { timeoutMs?: number; signal?: AbortSignal | null } = {},
  ): Promise<any> {
    if (!this.child || this.child.killed || !this.child.stdin?.writable) {
      return Promise.reject(Error('PLUGIN_NOT_RUNNING'));
    }
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        clearTimeout(timer);
        this.notify('notifications/cancelled', { requestId: id, reason: 'Cancelled by client' });
        reject(Error('PLUGIN_CALL_CANCELLED'));
      };
      const timer = setTimeout(() => {
        this.pending.delete(id);
        signal?.removeEventListener?.('abort', onAbort);
        reject(Error(`PLUGIN_TIMEOUT:${method}`));
      }, timeoutMs);
      if (signal?.aborted) {
        clearTimeout(timer);
        reject(Error('PLUGIN_CALL_CANCELLED'));
        return;
      }
      signal?.addEventListener?.('abort', onAbort, { once: true });
      this.pending.set(id, {
        resolve: (val) => {
          signal?.removeEventListener?.('abort', onAbort);
          resolve(val);
        },
        reject: (err) => {
          signal?.removeEventListener?.('abort', onAbort);
          reject(err);
        },
        timer,
      });
      try {
        this.child!.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        signal?.removeEventListener?.('abort', onAbort);
        reject(err);
      }
    });
  }

  async callTool(name: string, args: Record<string, any> = {}, { signal = null }: { signal?: AbortSignal | null } = {}): Promise<any> {
    await this.ensureStarted();
    return this.request('tools/call', { name, arguments: args }, { timeoutMs: this.config.timeoutMs || 60000, signal });
  }

  async readResource(uri: string, { signal = null }: { signal?: AbortSignal | null } = {}): Promise<any> {
    await this.ensureStarted();
    return this.request('resources/read', { uri }, { timeoutMs: this.config.timeoutMs || 45000, signal });
  }

  async getPrompt(name: string, args: Record<string, string> = {}, { signal = null }: { signal?: AbortSignal | null } = {}): Promise<any> {
    await this.ensureStarted();
    return this.request('prompts/get', { name, arguments: args }, { timeoutMs: this.config.timeoutMs || 45000, signal });
  }

  close(resetStatus = true): void {
    this.closing = true;
    this.startPromise = null;
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(Error('PLUGIN_CLOSED'));
    }
    this.pending.clear();
    try {
      this.rl?.close();
    } catch {}
    this.rl = null;
    const child = this.child;
    this.child = null;
    if (child && !child.killed) {
      try {
        child.kill('SIGTERM');
      } catch {}
      const killer = setTimeout(() => {
        try {
          if (!child.killed) child.kill('SIGKILL');
        } catch {}
      }, 2000);
      killer.unref?.();
    }
    if (resetStatus) {
      this.tools = [];
      this.resources = [];
      this.prompts = [];
      this.setStatus('idle', null);
    }
  }
}

// Notifications may share the response stream with a result, including across chunk boundaries.
async function readEvents(res: Response, notify: (method: string) => void, expectedId?: number) {
  const reader = res.body?.getReader();
  if (!reader) return null;
  const decoder = new TextDecoder();
  let buffered = '';
  let reply: any = null;
  try {
    while (!reply) {
      const { value, done } = await reader.read();
      buffered += decoder.decode(value, { stream: !done });
      const chunks = buffered.split(/\r?\n\r?\n/);
      buffered = done ? '' : chunks.pop()!;
      if (buffered.length > 8 * 1024 * 1024) throw Error('MCP_EVENT_TOO_LARGE');
      for (const chunk of chunks) {
        const raw = chunk.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).trimStart()).join('\n');
        if (!raw || raw === '[DONE]') continue;
        let msg;
        try { msg = JSON.parse(raw); } catch { continue; }
        if (msg?.id == null && msg?.method) notify(msg.method);
        if (expectedId !== undefined && msg?.id === expectedId) reply = msg;
      }
      if (done) break;
    }
    return reply;
  } finally { void reader.cancel().catch(() => {}); }
}

class HttpMcpClient implements McpPluginClient {
  config: PluginConfig;
  onLog: ((line: string) => void) | null;
  onStateChange: ((snap: PluginClientSnapshot) => void) | null;
  getAuthHeader: (() => Promise<string | null> | string | null) | null;
  onAuthRefresh: (() => Promise<string | null>) | null;
  fetchFn: (input: string | URL, init?: RequestInit) => Promise<Response>;
  nextId: number;
  sessionId: string | null;
  protocolVersion: string;
  tools: any[];
  resources: any[];
  prompts: any[];
  private readonly handleNotification = listNotifications(this);
  capabilities: Record<string, any>;
  serverInfo: any;
  instructions: string;
  logs: PluginLogEntry[];
  status: 'idle' | 'starting' | 'ready' | 'error';
  lastError: string | null;
  authRequired: boolean;
  lastWwwAuthenticate: string | null;
  startPromise: Promise<any[]> | null;
  rehandshaking: Promise<void> | null;

  constructor(
    config: PluginConfig,
    { onLog = null, onStateChange = null, getAuthHeader = null, onAuthRefresh = null, fetchFn = null }: McpClientOptions = {},
  ) {
    this.config = config;
    this.onLog = onLog;
    this.onStateChange = onStateChange;
    this.getAuthHeader = getAuthHeader;
    this.onAuthRefresh = onAuthRefresh;
    this.fetchFn = fetchFn || fetch;
    this.nextId = 0;
    this.sessionId = null;
    this.protocolVersion = '2025-06-18';
    this.tools = [];
    this.resources = [];
    this.prompts = [];
    this.capabilities = {};
    this.serverInfo = null;
    this.instructions = '';
    this.logs = [];
    this.status = 'idle';
    this.lastError = null;
    this.authRequired = false;
    this.lastWwwAuthenticate = null;
    this.startPromise = null;
    this.rehandshaking = null;
  }

  pushLog(line: string): void {
    const text = String(line || '').trim();
    if (!text) return;
    this.logs.push({ ts: Date.now(), text: text.slice(0, 1000) });
    if (this.logs.length > MAX_LOG_LINES) this.logs.splice(0, this.logs.length - MAX_LOG_LINES);
    this.onLog?.(text);
  }

  setStatus(status: 'idle' | 'starting' | 'ready' | 'error', error: string | null = null): void {
    this.status = status;
    this.lastError = error ? String(error).slice(0, 600) : null;
    this.onStateChange?.(this.snapshot());
  }

  snapshot(): PluginClientSnapshot {
    return {
      status: this.status,
      lastError: this.lastError,
      toolCount: this.tools.length,
      resourceCount: this.resources.length,
      promptCount: this.prompts.length,
      authRequired: this.authRequired,
      serverInfo: this.serverInfo,
      instructions: this.instructions,
      pid: null,
    };
  }

  private hasCustomAuthorizationHeader(): boolean {
    return Object.keys(this.config.headers || {}).some((k) => k.toLowerCase() === 'authorization');
  }

  private async resolveAuthHeader(override?: string | null): Promise<string | null> {
    if (override) return override;
    if (this.hasCustomAuthorizationHeader()) return null;
    if (!this.getAuthHeader) return null;
    try {
      return (await this.getAuthHeader()) || null;
    } catch {
      return null;
    }
  }

  private notifications?: AbortController;
  private closed = false;

  private async listenForChanges() {
    if (this.closed || !LIST_KINDS.some(k => this.capabilities[k]?.listChanged)) return;
    this.notifications?.abort();
    const ac = this.notifications = new AbortController();
    try {
      const auth = await this.resolveAuthHeader();
      if (ac.signal.aborted) return;
      const response = await this.fetchFn(this.config.url, {
        method: 'GET', signal: ac.signal,
        headers: {
          ...this.config.headers, Accept: 'text/event-stream', 'Mcp-Protocol-Version': this.protocolVersion,
          ...(auth ? { Authorization: auth } : {}),
          ...(this.sessionId ? { 'Mcp-Session-Id': this.sessionId } : {}),
        },
      });
      if (!response.ok || !response.headers.get('content-type')?.includes('text/event-stream')) {
        await response.body?.cancel();
        return;
      }
      await readEvents(response, this.handleNotification);
    } catch {
      if (!ac.signal.aborted) this.pushLog('Optional MCP event stream unavailable');
    }
  }

  private async performHandshake(): Promise<void> {
    this.notifications?.abort();
    this.sessionId = null;
    const init = await this.postJsonRpc(
      {
        jsonrpc: '2.0',
        id: ++this.nextId,
        method: 'initialize',
        params: {
          protocolVersion: this.protocolVersion,
          capabilities: {},
          clientInfo: { name: 'telra-plugins', version: '0.12.0' },
        },
      },
      { timeoutMs: 25000, expectResponse: true, allowRehandshake: false },
    );
    if (typeof init?.protocolVersion === 'string' && init.protocolVersion) {
      this.protocolVersion = init.protocolVersion;
    }
    this.capabilities = init?.capabilities && typeof init.capabilities === 'object' ? init.capabilities : { tools: {} };
    this.serverInfo = init?.serverInfo ?? null;
    this.instructions = typeof init?.instructions === 'string' ? init.instructions.slice(0, 1200) : '';
    this.authRequired = false;
    await this.notify('notifications/initialized', {});
  }

  private async replayHandshake(): Promise<void> {
    if (this.rehandshaking) return this.rehandshaking;
    this.pushLog('[HTTP MCP] Session expired or lost; replaying initialize handshake…');
    this.rehandshaking = (async () => {
      await this.performHandshake();
      // Avoid recursively joining this handshake if the replacement session is bad too.
      if (!this.closed && this.status === 'ready') {
        await loadLists(this);
        this.onStateChange?.(this.snapshot());
        void this.listenForChanges();
      }
    })().finally(() => {
      this.rehandshaking = null;
    });
    return this.rehandshaking;
  }

  async postJsonRpc(
    payload: Record<string, any>,
    {
      timeoutMs = this.config.timeoutMs || 60000,
      signal = null,
      expectResponse = true,
      allowRehandshake = true,
      allowAuthRefresh = true,
      authHeaderOverride = null,
    }: {
      timeoutMs?: number;
      signal?: AbortSignal | null;
      expectResponse?: boolean;
      allowRehandshake?: boolean;
      allowAuthRefresh?: boolean;
      authHeaderOverride?: string | null;
    } = {},
  ): Promise<any> {
    if (this.rehandshaking && payload.method.endsWith('/list')) allowRehandshake = false;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    const onExternalAbort = () => ac.abort();
    signal?.addEventListener?.('abort', onExternalAbort, { once: true });

    try {
      const dynamicAuth = await this.resolveAuthHeader(authHeaderOverride);
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'Mcp-Protocol-Version': this.protocolVersion,
        ...(this.config.headers || {}),
        ...(dynamicAuth ? { Authorization: dynamicAuth } : {}),
        ...(this.sessionId ? { 'Mcp-Session-Id': this.sessionId } : {}),
      };
      const res = await this.fetchFn(this.config.url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: ac.signal,
      });
      const sid = res.headers.get('mcp-session-id');
      if (sid) this.sessionId = sid;

      // 401 Unauthorized: attempt silent OAuth refresh once, otherwise mark authRequired for UI sign-in
      if (res.status === 401) {
        const wwwAuth = res.headers.get('www-authenticate');
        if (wwwAuth) this.lastWwwAuthenticate = wwwAuth;
        const text = await res.text().catch(() => '');
        if (allowAuthRefresh && this.onAuthRefresh && !this.hasCustomAuthorizationHeader()) {
          this.pushLog('[HTTP 401] Attempting OAuth token refresh…');
          const refreshed = await this.onAuthRefresh().catch(() => null);
          if (refreshed) {
            return this.postJsonRpc(payload, {
              timeoutMs,
              signal,
              expectResponse,
              allowRehandshake,
              allowAuthRefresh: false,
              authHeaderOverride: refreshed,
            });
          }
        }
        this.authRequired = true;
        this.pushLog(`[HTTP 401] OAuth sign-in required${text ? ': ' + text.slice(0, 180) : ''}`);
        const err: any = Error('OAUTH_REQUIRED: 该远程 MCP 服务需要先完成浏览器 OAuth 登录授权');
        err.code = 'OAUTH_REQUIRED';
        throw err;
      }

      // 404 / 410 on an active Mcp-Session-Id: session expired or server restarted -> replay handshake & retry once
      if ((res.status === 404 || res.status === 410) && this.sessionId && allowRehandshake && expectResponse) {
        await res.text().catch(() => '');
        await this.replayHandshake();
        return this.postJsonRpc(
          { ...payload, ...(payload.id !== undefined ? { id: ++this.nextId } : {}) },
          { timeoutMs, signal, expectResponse, allowRehandshake: false, allowAuthRefresh },
        );
      }

      if (!expectResponse && (res.status === 202 || res.status === 204)) return null;
      const ctype = (res.headers.get('content-type') || '').toLowerCase();
      if (!res.ok) {
        const text = await res.text();
        this.pushLog(`[HTTP ${res.status}] ${text.slice(0, 300)}`);
        throw Error(`MCP HTTP ${res.status}${text ? ': ' + text.slice(0, 180) : ''}`);
      }
      this.authRequired = false;
      if (!expectResponse) { await res.body?.cancel(); return null; }
      const msg = ctype.includes('text/event-stream')
        ? await readEvents(res, this.handleNotification, payload.id)
        : await res.json() as any;
      if (!msg || msg.id !== payload.id) throw Error('INVALID_HTTP_MCP_RESPONSE');
      if (msg.error) {
        const errMsg = String(msg.error.message || '');
        if (allowRehandshake && this.sessionId && /session\b.*(?:expired|not found|invalid|unknown)/i.test(errMsg)) {
          await this.replayHandshake();
          return this.postJsonRpc(
            { ...payload, ...(payload.id !== undefined ? { id: ++this.nextId } : {}) },
            { timeoutMs, signal, expectResponse, allowRehandshake: false, allowAuthRefresh },
          );
        }
        const err: any = Error(errMsg || `MCP error ${msg.error.code ?? ''}`.trim());
        err.code = 'PLUGIN_RPC_ERROR';
        throw err;
      }
      return msg.result;
    } catch (err: any) {
      if (err?.name === 'AbortError') {
        throw Error(signal?.aborted ? 'PLUGIN_CALL_CANCELLED' : 'PLUGIN_HTTP_TIMEOUT');
      }
      throw err;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onExternalAbort);
    }
  }

  async request(
    method: string,
    params: Record<string, any> = {},
    opts: { timeoutMs?: number; signal?: AbortSignal | null } = {},
  ): Promise<any> {
    const id = ++this.nextId;
    return this.postJsonRpc({ jsonrpc: '2.0', id, method, params }, { ...opts, expectResponse: true });
  }

  async notify(method: string, params: Record<string, any> = {}): Promise<void> {
    try {
      await this.postJsonRpc({ jsonrpc: '2.0', method, params }, { timeoutMs: 8000, expectResponse: false, allowRehandshake: false });
    } catch {}
  }

  async ensureStarted(): Promise<any[]> {
    if (this.status === 'ready') return this.tools;
    if (this.startPromise) return this.startPromise;
    this.setStatus('starting', null);
    this.startPromise = (async () => {
      this.closed = false;
      await this.performHandshake();
      await loadLists(this);
      if (this.closed) throw Error('PLUGIN_CLOSED');
      this.setStatus('ready', null);
      void this.listenForChanges();
      return this.tools;
    })().catch((err: any) => {
      this.startPromise = null;
      this.setStatus('error', err?.message || 'PLUGIN_HTTP_CONNECT_FAILED');
      throw err;
    });
    return this.startPromise;
  }

  async refreshTools(): Promise<any[]> {
    const allTools: any[] = [];
    let cursor: string | null | undefined;
    for (let page = 0; page < 8; page++) {
      const res = await this.request('tools/list', cursor ? { cursor } : {}, { timeoutMs: 20000 });
      if (Array.isArray(res?.tools)) allTools.push(...res.tools);
      cursor = typeof res?.nextCursor === 'string' && res.nextCursor ? res.nextCursor : null;
      if (!cursor) break;
    }
    this.tools = allTools;
    return this.tools;
  }

  async refreshResources(): Promise<any[]> {
    const all: any[] = [];
    let cursor: string | null | undefined;
    for (let page = 0; page < 4; page++) {
      const res = await this.request('resources/list', cursor ? { cursor } : {}, { timeoutMs: 15000 });
      if (Array.isArray(res?.resources)) all.push(...res.resources);
      cursor = typeof res?.nextCursor === 'string' && res.nextCursor ? res.nextCursor : null;
      if (!cursor || all.length >= 64) break;
    }
    this.resources = all.slice(0, 64);
    return this.resources;
  }

  async refreshPrompts(): Promise<any[]> {
    const all: any[] = [];
    let cursor: string | null | undefined;
    for (let page = 0; page < 4; page++) {
      const res = await this.request('prompts/list', cursor ? { cursor } : {}, { timeoutMs: 15000 });
      if (Array.isArray(res?.prompts)) all.push(...res.prompts);
      cursor = typeof res?.nextCursor === 'string' && res.nextCursor ? res.nextCursor : null;
      if (!cursor || all.length >= 64) break;
    }
    this.prompts = all.slice(0, 64);
    return this.prompts;
  }

  async callTool(name: string, args: Record<string, any> = {}, { signal = null }: { signal?: AbortSignal | null } = {}): Promise<any> {
    await this.ensureStarted();
    return this.request('tools/call', { name, arguments: args }, { timeoutMs: this.config.timeoutMs || 60000, signal });
  }

  async readResource(uri: string, { signal = null }: { signal?: AbortSignal | null } = {}): Promise<any> {
    await this.ensureStarted();
    return this.request('resources/read', { uri }, { timeoutMs: this.config.timeoutMs || 45000, signal });
  }

  async getPrompt(name: string, args: Record<string, string> = {}, { signal = null }: { signal?: AbortSignal | null } = {}): Promise<any> {
    await this.ensureStarted();
    return this.request('prompts/get', { name, arguments: args }, { timeoutMs: this.config.timeoutMs || 45000, signal });
  }

  close(resetStatus = true): void {
    this.closed = true;
    this.notifications?.abort();
    this.startPromise = null;
    this.rehandshaking = null;
    this.sessionId = null;
    if (resetStatus) {
      this.tools = [];
      this.resources = [];
      this.prompts = [];
      this.setStatus('idle', null);
    }
  }
}

export function createMcpPluginClient(config: PluginConfig, opts: McpClientOptions = {}): McpPluginClient {
  if (config.transport === 'http') return new HttpMcpClient(config, opts);
  if (config.transport === 'stdio') return new StdioMcpClient(config, opts);
  fail('INVALID_PLUGIN_TRANSPORT');
}
