import { spawn, type ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import type { Readable, Writable } from 'node:stream';
import { DEFAULT_MAX_LINE_BYTES, NdjsonFramer, type NdjsonOversizedEvent } from '../../transport/ndjson-framer.ts';

const require = createRequire(import.meta.url);
const TIMEOUT_MS = 30_000;

export interface CodexAppServerOptions {
  codexPath?: string;
  config?: string[];
  env?: NodeJS.ProcessEnv;
  experimentalApi?: boolean;
  initializeTimeoutMs?: number;
  idleMs?: number;
  maxLineBytes?: number;
  transport?: { input: Readable; output: Writable };
  onExit?: (err: Error) => void;
  onRequest?: (method: string, params: any, id: number | string) => Promise<any> | any;
  onDiagnostic?: (message: string) => void;
}

interface PendingWaiter {
  method: string;
  resolve: (value: any) => void;
  reject: (err: Error) => void;
}

/**
 * JSON-RPC client for `codex app-server` (stdio or attached Duplex transport, one JSON message per line).
 * Uses a memory-bounded NdjsonFramer to prevent oversized lines from crashing the host process.
 */
export class CodexAppServer {
  opts: CodexAppServerOptions;
  proc: ChildProcess | null = null;
  output: Writable | null = null;
  disconnect: (() => void) | undefined = undefined;
  ready: Promise<void> | null = null;
  nextId = 0;
  waiters = new Map<number, PendingWaiter>();
  idleTimer: ReturnType<typeof setTimeout> | null = null;
  holds = 0;
  notificationListeners = new Set<(method: string, params: any) => void>();

  constructor(opts: CodexAppServerOptions = {}) {
    this.opts = opts;
  }

  onNotification(fn: (method: string, params: any) => void): () => void {
    this.notificationListeners.add(fn);
    return () => {
      this.notificationListeners.delete(fn);
    };
  }

  hold(): () => void {
    this.holds++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.holds--;
      this.touch();
    };
  }

  get running(): boolean {
    return this.output !== null;
  }

  async call(method: string, params?: any): Promise<any> {
    await this.start();
    this.touch();
    return this.request(method, params);
  }

  command(): [string, string[]] {
    const args = ['app-server', ...(this.opts.config ?? []).flatMap((c) => ['-c', c])];
    const codexPath = this.opts.codexPath || process.env.CODEX_PATH;
    if (codexPath) return [codexPath, args];
    return [process.execPath, [require.resolve('@openai/codex/bin/codex.js'), ...args]];
  }

  start(): Promise<void> {
    if (this.ready) return this.ready;
    let transport = this.opts.transport;
    if (!transport) {
      const [cmd, args] = this.command();
      this.proc = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'], env: this.opts.env ?? process.env });
      this.proc.stderr?.resume();
      this.proc.stdin?.on('error', () => {});
      transport = { input: this.proc.stdout!, output: this.proc.stdin! };
    }
    const proc = this.proc;
    const { input, output } = transport;
    this.output = output;

    const fail = (err: Error) => {
      if (this.disconnect !== detach) return;
      this.reset(err);
      proc?.kill();
      this.opts.onExit?.(err);
    };
    const ended = () => fail(new Error('codex app-server 已断开'));

    const framer = new NdjsonFramer({
      maxLineBytes: this.opts.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES,
      onLine: (line) => this.onLine(line),
      onOversized: (ev) => this.onOversized(ev, fail),
    });
    const detachFramer = framer.attach(input);

    const detach = () => {
      detachFramer();
      input.off('close', ended);
      input.off('end', ended);
      input.off('error', fail);
      output.off('error', fail);
      proc?.off('error', fail);
      proc?.off('exit', ended);
    };
    this.disconnect = detach;
    input.once('close', ended);
    input.once('end', ended);
    input.on('error', fail);
    output.on('error', fail);
    proc?.once('error', fail);
    proc?.once('exit', ended);

    this.ready = this.request('initialize', {
      clientInfo: { name: 'telra', title: 'Telra', version: '0.9.0' },
      capabilities: this.opts.experimentalApi ? { experimentalApi: true } : null,
    }).then(() => {
      this.write({ jsonrpc: '2.0', method: 'initialized' });
    });
    this.ready.catch(() => fail(new Error('codex app-server 初始化失败')));
    return this.ready;
  }

  private onOversized(ev: NdjsonOversizedEvent, fail: (err: Error) => void): void {
    const rec = ev.record;
    this.opts.onDiagnostic?.(`Ignored oversized codex JSON-RPC line (${ev.observedBytes} > ${ev.maxLineBytes}, ${rec.kind})`);
    if (rec.kind === 'server-request') {
      this.write({
        jsonrpc: '2.0',
        id: rec.id,
        error: { code: -32600, message: `Codex request exceeds ${ev.maxLineBytes} byte limit` },
      });
      return;
    }
    if (rec.kind === 'response') {
      const waiter = this.waiters.get(rec.id);
      if (waiter) {
        this.waiters.delete(rec.id);
        waiter.reject(new Error(`codex app-server 响应过大: ${waiter.method} (${ev.observedBytes} bytes)`));
      }
      return;
    }
    if (rec.kind === 'response-unknown') {
      fail(new Error(`codex app-server 响应帧超过上限 (${ev.observedBytes} bytes)`));
    }
  }

  onLine(line: string): void {
    let msg: any;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg.method && msg.id !== undefined) {
      void this.answer(msg.id, msg.method, msg.params ?? {});
      return;
    }
    if (msg.method) {
      for (const fn of this.notificationListeners) fn(msg.method, msg.params ?? {});
      return;
    }
    if (typeof msg.id !== 'number') return;
    const w = this.waiters.get(msg.id);
    if (!w) return;
    this.waiters.delete(msg.id);
    if (msg.error) w.reject(new Error(msg.error.message || 'codex app-server error'));
    else w.resolve(msg.result);
  }

  async answer(id: number | string, method: string, params: any): Promise<void> {
    const connection = this.disconnect;
    try {
      if (!this.opts.onRequest) throw new Error(`unsupported request: ${method}`);
      const result = await this.opts.onRequest(method, params, id);
      if (this.disconnect === connection) this.write({ jsonrpc: '2.0', id, result });
    } catch (e: any) {
      if (this.disconnect === connection) {
        this.write({ jsonrpc: '2.0', id, error: { code: -32601, message: e?.message || String(e) } });
      }
    }
  }

  request(method: string, params?: any): Promise<any> {
    if (!this.output) return Promise.reject(new Error('codex app-server 已断开'));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(id);
        reject(new Error(`codex app-server 请求超时: ${method}`));
      }, method === 'initialize' ? (this.opts.initializeTimeoutMs ?? TIMEOUT_MS) : TIMEOUT_MS);
      this.waiters.set(id, {
        method,
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }

  write(msg: unknown): void {
    this.output?.write(JSON.stringify(msg) + '\n');
  }

  touch(): void {
    const idleMs = this.opts.idleMs ?? 0;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (!idleMs) return;
    this.idleTimer = setTimeout(() => (this.holds > 0 ? this.touch() : this.stop()), idleMs);
  }

  reset(err: Error): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.disconnect?.();
    this.disconnect = undefined;
    this.output = null;
    this.proc = null;
    this.ready = null;
    for (const waiter of this.waiters.values()) waiter.reject(err);
    this.waiters.clear();
  }

  stop(): void {
    const p = this.proc;
    this.reset(new Error('codex app-server 已停止'));
    p?.kill();
  }
}
