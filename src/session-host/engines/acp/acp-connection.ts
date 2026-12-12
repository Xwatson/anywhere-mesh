import type { Duplex } from 'node:stream';
import { DEFAULT_MAX_LINE_BYTES, NdjsonFramer, type NdjsonOversizedEvent } from '../../transport/ndjson-framer.ts';

interface PendingAcpCall {
  method: string;
  resolve: (value: any) => void;
  reject: (err: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

export interface AcpConnectionOptions {
  maxLineBytes?: number;
  onDiagnostic?: (message: string) => void;
}

/**
 * Minimal ACP v1 JSON-RPC client over an attached Duplex socket.
 * Uses memory-bounded NDJSON framing so oversized lines cannot crash the host process.
 */
export class AcpConnection {
  socket: Duplex;
  pending: Map<number, PendingAcpCall>;
  nextId: number;
  closed: Error | null;
  private detachFramer: () => void;
  private onDiagnostic?: (message: string) => void;

  constructor(
    socket: Duplex,
    onMessage: (msg: any) => void,
    options: AcpConnectionOptions = {},
  ) {
    this.socket = socket;
    this.pending = new Map();
    this.nextId = 0;
    this.closed = null;
    this.onDiagnostic = options.onDiagnostic;

    socket.on('error', (err) => this.close(err));
    socket.on('close', () => this.close(Error('ANTIGRAVITY_DISCONNECTED')));

    const framer = new NdjsonFramer({
      maxLineBytes: options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES,
      onLine: (line) => {
        if (this.closed || !line.trim()) return;
        let msg: any;
        try { msg = JSON.parse(line); } catch { return; }
        if (msg?.method) {
          try {
            onMessage(msg);
          } catch (err) {
            this.close(err instanceof Error ? err : Error(String(err)));
          }
          return;
        }
        if (typeof msg?.id !== 'number') return;
        const waiter = this.pending.get(msg.id);
        if (!waiter) return;
        this.pending.delete(msg.id);
        if (waiter.timer) clearTimeout(waiter.timer);
        if (msg.error) {
          const text = /authentication required/i.test(msg.error.message ?? '')
            ? 'Antigravity 需要登录，请在服务器运行 agy 登录'
            : (msg.error.message || `Antigravity ACP error (${msg.error.code})`);
          const err: any = Error(text);
          err.acpCode = msg.error.code;
          err.acpData = msg.error.data;
          waiter.reject(err);
        } else {
          waiter.resolve(msg.result);
        }
      },
      onOversized: (ev) => this.handleOversized(ev),
    });

    this.detachFramer = framer.attach(socket);
  }

  private handleOversized(ev: NdjsonOversizedEvent): void {
    const rec = ev.record;
    this.onDiagnostic?.(`Ignored ACP oversized line (${ev.observedBytes} > ${ev.maxLineBytes}, ${rec.kind})`);
    if (rec.kind === 'server-request') {
      this.write({
        id: rec.id,
        error: { code: -32600, message: `ACP request exceeds ${ev.maxLineBytes} byte limit` },
      });
      return;
    }
    if (rec.kind === 'response') {
      const waiter = this.pending.get(rec.id);
      if (waiter) {
        this.pending.delete(rec.id);
        if (waiter.timer) clearTimeout(waiter.timer);
        waiter.reject(Error(`ACP_FRAME_TOO_LARGE:${waiter.method}`));
      }
      return;
    }
    if (rec.kind === 'response-unknown') {
      this.close(Error('ACP_FRAME_TOO_LARGE'));
    }
  }

  call(method: string, params: unknown, timeoutMs = 45000): Promise<any> {
    if (this.closed) return Promise.reject(this.closed);
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = timeoutMs
        ? setTimeout(() => this.close(Error(`ANTIGRAVITY_TIMEOUT:${method}`)), timeoutMs)
        : undefined;
      this.pending.set(id, { method, resolve, reject, timer });
      this.write({ id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    this.write({ method, params });
  }

  reply(id: number | string, result: unknown): void {
    this.write({ id, result });
  }

  replyError(id: number | string, code: number, message: string): void {
    this.write({ id, error: { code, message } });
  }

  unsupported(id: number | string, method: string): void {
    this.replyError(id, -32601, `Unsupported ACP request: ${method}`);
  }

  write(obj: Record<string, unknown>): void {
    if (!this.closed && !this.socket.destroyed) {
      this.socket.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\n');
    }
  }

  close(error: Error = Error('ANTIGRAVITY_CLOSED')): void {
    if (this.closed) return;
    this.closed = error;
    for (const w of this.pending.values()) {
      if (w.timer) clearTimeout(w.timer);
      w.reject(error);
    }
    this.pending.clear();
    try { this.detachFramer(); } catch {}
    try { this.socket.destroy(); } catch {}
  }
}
