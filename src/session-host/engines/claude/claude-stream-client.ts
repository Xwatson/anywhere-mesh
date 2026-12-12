import { randomBytes } from 'node:crypto';
import type { Duplex } from 'node:stream';
import { DEFAULT_MAX_LINE_BYTES, NdjsonFramer, type NdjsonOversizedEvent } from '../../transport/ndjson-framer.ts';

interface PendingControlRequest {
  subtype: string;
  resolve: (response: any) => void;
  reject: (err: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

export interface ClaudeStreamClientOptions {
  maxLineBytes?: number;
  onMessage?: (msg: Record<string, any>) => void;
  onControlRequest?: (requestId: string, request: Record<string, any>, signal: AbortSignal) => Promise<any> | any;
  onDiagnostic?: (message: string) => void;
  onClose?: (err: Error) => void;
}

export interface ClaudeLaunchParams {
  mcpConfig?: Record<string, unknown>;
  appendSystemPrompt?: string;
  resumeSessionId?: string | null;
  model?: string | null;
  effort?: string | null;
  disallowedTools?: string[];
}

/**
 * Zero-SDK bidirectional NDJSON client for Claude Code CLI (`--input-format stream-json --output-format stream-json`).
 * Supports:
 *  - initial `anywhere/launch` handshake with `claude-service.py`
 *  - outbound `control_request` (initialize, interrupt, set_model, get_context_usage) + `control_response` correlation
 *  - inbound `control_request` (can_use_tool) with `control_cancel_request` abort propagation
 *  - memory-bounded NDJSON framing via `NdjsonFramer`
 */
export class ClaudeStreamClient {
  socket: Duplex;
  closed: Error | null = null;
  private pendingControls = new Map<string, PendingControlRequest>();
  private inboundCancels = new Map<string, AbortController>();
  private detachFramer: () => void;
  private options: ClaudeStreamClientOptions;

  constructor(socket: Duplex, options: ClaudeStreamClientOptions = {}) {
    this.socket = socket;
    this.options = options;

    socket.on('error', (err) => this.close(err));
    socket.on('close', () => this.close(Error('CLAUDE_DISCONNECTED')));

    const framer = new NdjsonFramer({
      maxLineBytes: options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES,
      onLine: (line) => this.handleLine(line),
      onOversized: (ev) => this.handleOversized(ev),
    });
    this.detachFramer = framer.attach(socket);
  }

  private handleOversized(ev: NdjsonOversizedEvent): void {
    this.options.onDiagnostic?.(`Ignored oversized Claude stream-json frame (${ev.observedBytes} > ${ev.maxLineBytes})`);
  }

  private handleLine(line: string): void {
    if (this.closed || !line.trim()) return;
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'control_response' && msg.response && typeof msg.response === 'object') {
      const resp = msg.response;
      const reqId = typeof resp.request_id === 'string' ? resp.request_id : '';
      const waiter = reqId ? this.pendingControls.get(reqId) : undefined;
      if (!waiter) return;
      this.pendingControls.delete(reqId);
      if (waiter.timer) clearTimeout(waiter.timer);
      if (resp.subtype === 'success') {
        waiter.resolve(resp.response ?? {});
      } else {
        waiter.reject(Error(typeof resp.error === 'string' && resp.error ? resp.error : `CLAUDE_CONTROL_ERROR:${waiter.subtype}`));
      }
      return;
    }

    if (msg.type === 'control_cancel_request') {
      const reqId = typeof msg.request_id === 'string' ? msg.request_id : '';
      if (reqId) {
        this.inboundCancels.get(reqId)?.abort();
        this.inboundCancels.delete(reqId);
      }
      return;
    }

    if (msg.type === 'control_request' && typeof msg.request_id === 'string' && msg.request && typeof msg.request === 'object') {
      void this.handleInboundControl(msg.request_id, msg.request);
      return;
    }

    try {
      this.options.onMessage?.(msg);
    } catch (err) {
      this.close(err instanceof Error ? err : Error(String(err)));
    }
  }

  private async handleInboundControl(requestId: string, request: Record<string, any>): Promise<void> {
    if (this.inboundCancels.has(requestId)) return;
    const ac = new AbortController();
    this.inboundCancels.set(requestId, ac);
    try {
      if (!this.options.onControlRequest) {
        this.replyControlError(requestId, `Unhandled control request: ${String(request.subtype ?? 'unknown')}`);
        return;
      }
      const result = await this.options.onControlRequest(requestId, request, ac.signal);
      if (this.inboundCancels.get(requestId) !== ac || ac.signal.aborted || this.closed) return;
      if (result !== null && result !== undefined) {
        this.replyControlSuccess(requestId, result);
      }
    } catch (err: any) {
      if (this.inboundCancels.get(requestId) === ac && !ac.signal.aborted && !this.closed) {
        this.replyControlError(requestId, err?.message || String(err));
      }
    } finally {
      if (this.inboundCancels.get(requestId) === ac) {
        this.inboundCancels.delete(requestId);
      }
    }
  }

  sendRaw(obj: Record<string, unknown>): void {
    if (!this.closed && !this.socket.destroyed) {
      this.socket.write(JSON.stringify(obj) + '\n');
    }
  }

  /** Handshake line consumed by `claude-service.py` before `execv` into `claude`. */
  sendLaunch(params: ClaudeLaunchParams): void {
    this.sendRaw({ method: 'anywhere/launch', params });
  }

  /** Outbound control_request matching Claude CLI's stream-json wire contract. */
  sendControl(request: Record<string, unknown> & { subtype: string }, timeoutMs = 30000): Promise<any> {
    if (this.closed) return Promise.reject(this.closed);
    const requestId = randomBytes(8).toString('hex');
    return new Promise((resolve, reject) => {
      const timer = timeoutMs
        ? setTimeout(() => {
            this.pendingControls.delete(requestId);
            reject(Error(`CLAUDE_CONTROL_TIMEOUT:${request.subtype}`));
          }, timeoutMs)
        : undefined;
      timer?.unref?.();
      this.pendingControls.set(requestId, { subtype: request.subtype, resolve, reject, timer });
      this.sendRaw({
        type: 'control_request',
        request_id: requestId,
        request,
      });
    });
  }

  sendUserMessage(content: string | any[], sessionId?: string | null): void {
    const payload: Record<string, unknown> = {
      type: 'user',
      message: {
        role: 'user',
        content,
      },
      parent_tool_use_id: null,
    };
    if (sessionId) payload.session_id = sessionId;
    this.sendRaw(payload);
  }

  replyControlSuccess(requestId: string, response: unknown): void {
    this.sendRaw({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: requestId,
        response,
      },
    });
  }

  replyControlError(requestId: string, error: string): void {
    this.sendRaw({
      type: 'control_response',
      response: {
        subtype: 'error',
        request_id: requestId,
        error,
      },
    });
  }

  close(error: Error = Error('CLAUDE_CLOSED')): void {
    if (this.closed) return;
    this.closed = error;
    for (const waiter of this.pendingControls.values()) {
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this.pendingControls.clear();
    for (const ac of this.inboundCancels.values()) {
      ac.abort();
    }
    this.inboundCancels.clear();
    try { this.detachFramer(); } catch {}
    try { this.socket.destroy(); } catch {}
    this.options.onClose?.(error);
  }
}
