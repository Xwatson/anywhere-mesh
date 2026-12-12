import type { Readable, Writable } from 'node:stream';

export const DEFAULT_MAX_LINE_BYTES = 16 * 1024 * 1024;
export const OVERSIZED_PREFIX_BYTES = 4096;

export type JsonRpcPrefix =
  | { kind: 'response'; id: number }
  | { kind: 'server-request'; id: number | string; method: string }
  | { kind: 'notification'; method: string }
  | { kind: 'response-unknown' }
  | { kind: 'unknown' };

export interface LeadingProperty {
  key: string;
  value?: string | number;
  unreadableNumber?: true;
}

export interface NdjsonOversizedEvent {
  kind: 'line-too-long';
  observedBytes: number;
  maxLineBytes: number;
  prefix: string;
  record: JsonRpcPrefix;
}

export interface NdjsonFramerOptions {
  maxLineBytes?: number;
  prefixBytes?: number;
  onLine: (line: string) => void;
  onOversized?: (event: NdjsonOversizedEvent) => void;
}

function readJsonStringEnd(value: string, start: number): number | null {
  if (value[start] !== '"') return null;
  let escaped = false;
  for (let i = start + 1; i < value.length; i += 1) {
    const ch = value[i];
    if (escaped) {
      escaped = false;
    } else if (ch === '\\') {
      escaped = true;
    } else if (ch === '"') {
      return i + 1;
    }
  }
  return null;
}

function skipJsonContainer(value: string, start: number): number | null {
  const opening = value[start];
  const closing = opening === '{' ? '}' : opening === '[' ? ']' : null;
  if (!closing) return null;
  const stack = [closing];
  let escaped = false;
  let inString = false;
  for (let i = start + 1; i < value.length; i += 1) {
    const ch = value[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') stack.push('}');
    else if (ch === '[') stack.push(']');
    else if (ch === stack.at(-1)) {
      stack.pop();
      if (stack.length === 0) return i + 1;
    }
  }
  return null;
}

function skipJsonLiteral(value: string, start: number): number | null {
  for (const literal of ['true', 'false', 'null']) {
    if (value.startsWith(literal, start)) return start + literal.length;
  }
  return null;
}

export function leadingJsonProperties(prefix: string, maxFields = 8): LeadingProperty[] {
  const properties: LeadingProperty[] = [];
  let cursor = 0;
  const skipWs = (): void => {
    while (cursor < prefix.length && /\s/.test(prefix[cursor]!)) cursor += 1;
  };
  const next = (): boolean => {
    skipWs();
    const ch = prefix[cursor];
    cursor += 1;
    return ch === ',';
  };
  skipWs();
  if (prefix[cursor] !== '{') return properties;
  cursor += 1;
  while (properties.length < maxFields) {
    skipWs();
    const keyEnd = readJsonStringEnd(prefix, cursor);
    if (keyEnd === null) break;
    let key: unknown;
    try {
      key = JSON.parse(prefix.slice(cursor, keyEnd));
    } catch {
      break;
    }
    cursor = keyEnd;
    skipWs();
    if (prefix[cursor] !== ':') break;
    cursor += 1;
    skipWs();
    if (prefix[cursor] === '{' || prefix[cursor] === '[') {
      properties.push({ key: String(key) });
      const valueEnd = skipJsonContainer(prefix, cursor);
      if (valueEnd === null) break;
      cursor = valueEnd;
      if (!next()) break;
      continue;
    }
    const literalEnd = skipJsonLiteral(prefix, cursor);
    if (literalEnd !== null) {
      properties.push({ key: String(key) });
      cursor = literalEnd;
      if (!next()) break;
      continue;
    }
    const stringEnd = readJsonStringEnd(prefix, cursor);
    if (stringEnd !== null) {
      try {
        properties.push({ key: String(key), value: JSON.parse(prefix.slice(cursor, stringEnd)) });
      } catch {
        break;
      }
      cursor = stringEnd;
      if (!next()) break;
      continue;
    }
    const rest = prefix.slice(cursor);
    const match = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(rest);
    const numberEnd = cursor + (match?.[0].length ?? 0);
    if (!match || !/[\s,}]/.test(prefix[numberEnd] ?? '')) {
      if (match || /^-?$/.test(rest)) {
        properties.push({ key: String(key), unreadableNumber: true });
      }
      break;
    }
    properties.push({ key: String(key), value: Number(match[0]) });
    cursor = numberEnd;
    if (!next()) break;
  }
  return properties;
}

/** Classifies a truncated JSON-RPC line prefix without parsing the oversized payload. */
export function classifyJsonRpcPrefix(prefix: string): JsonRpcPrefix {
  const properties = leadingJsonProperties(prefix);
  const method = properties.find((p) => p.key === 'method')?.value;
  const idProp = properties.find((p) => p.key === 'id');
  const id = idProp?.value;
  if (typeof method === 'string' && (typeof id === 'number' || typeof id === 'string')) {
    return { kind: 'server-request', id, method };
  }
  if (
    typeof id === 'number' &&
    properties.some((p) => p.key === 'result' || p.key === 'error')
  ) {
    return { kind: 'response', id };
  }
  if (typeof id === 'number' || idProp?.unreadableNumber) {
    return { kind: 'response-unknown' };
  }
  if (typeof method === 'string') {
    return { kind: 'notification', method };
  }
  return { kind: 'unknown' };
}

/**
 * Memory-bounded NDJSON line framer.
 * Avoids readline OOM when a CLI emits an oversized JSON line by discarding payloads
 * beyond `maxLineBytes` while preserving a leading prefix for JSON-RPC error settlement.
 */
export class NdjsonFramer {
  private readonly maxLineBytes: number;
  private readonly prefixBytes: number;
  private readonly onLine: (line: string) => void;
  private readonly onOversized?: (event: NdjsonOversizedEvent) => void;

  private buf: Buffer | null = null;
  private len = 0;
  private oversized = false;
  private oversizedObservedBytes = 0;
  private oversizedPrefix: Buffer = Buffer.alloc(0);

  constructor(options: NdjsonFramerOptions) {
    this.maxLineBytes = Math.max(256, Math.floor(options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES));
    this.prefixBytes = Math.max(128, Math.floor(options.prefixBytes ?? OVERSIZED_PREFIX_BYTES));
    this.onLine = options.onLine;
    this.onOversized = options.onOversized;
  }

  private append(part: Buffer): void {
    if (!part.length) return;
    const needed = this.len + part.length;
    if (!this.buf || needed > this.buf.length) {
      let cap = this.buf ? this.buf.length : 1024;
      while (cap < needed) cap = Math.min(this.maxLineBytes, cap * 2);
      const next = Buffer.allocUnsafe(Math.max(cap, needed));
      if (this.buf && this.len > 0) this.buf.copy(next, 0, 0, this.len);
      this.buf = next;
    }
    part.copy(this.buf, this.len);
    this.len = needed;
  }

  private capturePrefix(part: Buffer): void {
    const remaining = this.prefixBytes - this.oversizedPrefix.length;
    if (remaining <= 0 || !part.length) return;
    const slice = part.subarray(0, remaining);
    this.oversizedPrefix = this.oversizedPrefix.length === 0
      ? Buffer.from(slice)
      : Buffer.concat([this.oversizedPrefix, slice]);
  }

  private beginOversized(extra: Buffer): void {
    this.oversized = true;
    this.oversizedObservedBytes = this.len + extra.length;
    this.oversizedPrefix = Buffer.alloc(0);
    if (this.buf && this.len > 0) {
      this.capturePrefix(this.buf.subarray(0, this.len));
    }
    this.capturePrefix(extra);
    this.buf = null;
    this.len = 0;
  }

  private emitOversized(): void {
    const prefix = this.oversizedPrefix.toString('utf8');
    const observedBytes = this.oversizedObservedBytes;
    this.oversized = false;
    this.oversizedObservedBytes = 0;
    this.oversizedPrefix = Buffer.alloc(0);
    this.onOversized?.({
      kind: 'line-too-long',
      observedBytes,
      maxLineBytes: this.maxLineBytes,
      prefix,
      record: classifyJsonRpcPrefix(prefix),
    });
  }

  private emitLine(raw: Buffer): void {
    const end = raw.length > 0 && raw[raw.length - 1] === 0x0d ? raw.length - 1 : raw.length;
    if (end === 0) return;
    this.onLine(raw.subarray(0, end).toString('utf8'));
  }

  push(input: Buffer | string): void {
    const chunk = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
    let cursor = 0;
    while (cursor < chunk.length) {
      const nl = chunk.indexOf(0x0a, cursor);
      if (nl === -1) {
        const tail = chunk.subarray(cursor);
        if (this.oversized) {
          this.oversizedObservedBytes += tail.length;
          this.capturePrefix(tail);
        } else if (this.len + tail.length > this.maxLineBytes) {
          this.beginOversized(tail);
        } else {
          this.append(tail);
        }
        return;
      }
      const segment = chunk.subarray(cursor, nl);
      cursor = nl + 1;
      if (this.oversized) {
        this.oversizedObservedBytes += segment.length;
        this.capturePrefix(segment);
        this.emitOversized();
      } else if (this.len + segment.length > this.maxLineBytes) {
        this.beginOversized(segment);
        this.emitOversized();
      } else if (this.len === 0) {
        this.emitLine(segment);
      } else {
        this.append(segment);
        const assembled = this.buf!.subarray(0, this.len);
        this.buf = null;
        this.len = 0;
        this.emitLine(assembled);
      }
    }
  }

  finish(): void {
    if (this.oversized) {
      this.emitOversized();
      return;
    }
    if (this.len > 0 && this.buf) {
      const tail = this.buf.subarray(0, this.len);
      this.buf = null;
      this.len = 0;
      this.emitLine(tail);
    }
  }

  clear(): void {
    this.buf = null;
    this.len = 0;
    this.oversized = false;
    this.oversizedObservedBytes = 0;
    this.oversizedPrefix = Buffer.alloc(0);
  }

  attach(readable: Readable): () => void {
    const onData = (chunk: Buffer | string) => this.push(chunk);
    const onEnd = () => this.finish();
    readable.on('data', onData);
    readable.on('end', onEnd);
    return () => {
      readable.off('data', onData);
      readable.off('end', onEnd);
      this.clear();
    };
  }
}

/** Single-listener backpressure writer pairing a readable source and writable sink. */
export class BackpressureWriter {
  private draining = false;
  private detached = false;
  private readonly source: Readable;
  private readonly sink: Writable;
  private readonly onBroken?: () => void;

  private readonly onDrain = (): void => {
    this.draining = false;
    if (!this.detached && !this.source.destroyed) {
      this.source.resume();
    }
  };

  private readonly onSinkBroken = (): void => {
    if (!this.detached) {
      this.detach();
      this.onBroken?.();
    }
  };

  constructor(source: Readable, sink: Writable, onBroken?: () => void) {
    this.source = source;
    this.sink = sink;
    this.onBroken = onBroken;
    this.sink.on('error', this.onSinkBroken);
    this.sink.on('close', this.onSinkBroken);
  }

  write(chunk: Buffer | string): boolean {
    if (this.detached || this.sink.destroyed || !this.sink.writable) return false;
    const ok = this.sink.write(chunk);
    if (!ok && !this.draining) {
      this.draining = true;
      this.source.pause();
      this.sink.once('drain', this.onDrain);
    }
    return ok;
  }

  detach(): void {
    if (this.detached) return;
    this.detached = true;
    if (this.draining) {
      this.draining = false;
      this.sink.off('drain', this.onDrain);
    }
    this.sink.off('error', this.onSinkBroken);
    this.sink.off('close', this.onSinkBroken);
  }
}

export function writeNdjsonLine(writable: Writable, payload: unknown): boolean {
  if (writable.destroyed || !writable.writable) return false;
  return writable.write(JSON.stringify(payload) + '\n');
}
