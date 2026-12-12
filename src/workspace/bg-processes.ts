import { execFile, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fail } from '../execution/protocol.ts';

const MAX_RUNNING = 4;
const MAX_RECORDS = 16;
const MAX_OUTPUT_BYTES = 65536;
const MAX_TTL_MS = 30 * 60 * 1000;
const GRACEFUL_STOP_MS = 400;
const EXIT_PROOF_TIMEOUT_MS = 2500;
const EXIT_PROOF_POLL_MS = 25;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export interface BackgroundProcessOptions {
  stateDir?: string | null;
  platform?: NodeJS.Platform;
  maxRunning?: number;
  ttlMs?: number;
  gracefulStopMs?: number;
}

export interface BackgroundProcessChunk {
  seq: number;
  text: string;
  bytes: number;
}

export interface BackgroundProcessRecord {
  id: string;
  pid: number | null;
  command: string;
  cwd: string;
  child: ChildProcess;
  batchFile: string | null;
  running: boolean;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  error: string | null;
  startedAt: number;
  endedAt: number | null;
  chunks: BackgroundProcessChunk[];
  bufferedBytes: number;
  lastSeq: number;
  truncatedBefore: number;
  waiters: Set<() => void>;
  closeWaiters: Set<() => void>;
  ttlTimer: ReturnType<typeof setTimeout> | null;
  exitConfirmed?: boolean;
}

export interface ExitProofResult {
  confirmed: boolean;
  stage: 'already_exited' | 'sigterm' | 'sigkill' | 'taskkill' | 'timeout';
}

export function isPidOrGroupAlive(pid: number | null, isWin = process.platform === 'win32'): boolean {
  if (!pid || pid <= 0) return false;
  const check = (target: number): boolean => {
    try {
      process.kill(target, 0);
      return true;
    } catch (err: any) {
      return err?.code === 'EPERM';
    }
  };
  if (isWin) return check(pid);
  // Check both the detached process group (-pid) and leader (pid).
  return check(-pid) || check(pid);
}

function sendPosixTreeSignal(pid: number, sig: NodeJS.Signals): void {
  try {
    process.kill(-pid, sig);
  } catch {}
  try {
    process.kill(pid, sig);
  } catch {}
}

function killProcessTreeImmediate(pid: number | null, isWin = process.platform === 'win32', onDone: (() => void) | null = null): void {
  if (!pid) {
    onDone?.();
    return;
  }
  if (isWin) {
    try {
      execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 5000 }, () => {
        onDone?.();
      });
    } catch {
      onDone?.();
    }
  } else {
    sendPosixTreeSignal(pid, 'SIGKILL');
    onDone?.();
  }
}

/**
 * Escalating exit-proof ladder (inspired by Orca provider process supervision):
 * 1. Check if process/group is already gone.
 * 2. POSIX: send SIGTERM to process group and wait a short grace window so dev servers flush cleanly.
 * 3. Escalate to SIGKILL (POSIX process group) or taskkill /T /F (Windows).
 * 4. Poll until process & group are confirmed dead or deadline expires.
 */
export async function terminateProcessTreeWithProof(
  pid: number | null,
  {
    isWin = process.platform === 'win32',
    graceMs = GRACEFUL_STOP_MS,
    verifyTimeoutMs = EXIT_PROOF_TIMEOUT_MS,
  }: { isWin?: boolean; graceMs?: number; verifyTimeoutMs?: number } = {},
): Promise<ExitProofResult> {
  if (!pid || !isPidOrGroupAlive(pid, isWin)) {
    return { confirmed: true, stage: 'already_exited' };
  }
  if (isWin) {
    await new Promise<void>((resolve) => killProcessTreeImmediate(pid, true, resolve));
    const deadline = Date.now() + verifyTimeoutMs;
    while (Date.now() < deadline) {
      if (!isPidOrGroupAlive(pid, true)) return { confirmed: true, stage: 'taskkill' };
      await sleep(EXIT_PROOF_POLL_MS);
    }
    return { confirmed: !isPidOrGroupAlive(pid, true), stage: !isPidOrGroupAlive(pid, true) ? 'taskkill' : 'timeout' };
  }

  // Stage 1: graceful SIGTERM to process group.
  if (graceMs > 0) {
    sendPosixTreeSignal(pid, 'SIGTERM');
    const graceDeadline = Date.now() + graceMs;
    while (Date.now() < graceDeadline) {
      if (!isPidOrGroupAlive(pid, false)) return { confirmed: true, stage: 'sigterm' };
      await sleep(EXIT_PROOF_POLL_MS);
    }
  }

  // Stage 2: forceful SIGKILL to process group + proof polling.
  sendPosixTreeSignal(pid, 'SIGKILL');
  const killDeadline = Date.now() + verifyTimeoutMs;
  while (Date.now() < killDeadline) {
    if (!isPidOrGroupAlive(pid, false)) return { confirmed: true, stage: 'sigkill' };
    sendPosixTreeSignal(pid, 'SIGKILL');
    await sleep(EXIT_PROOF_POLL_MS);
  }
  const dead = !isPidOrGroupAlive(pid, false);
  return { confirmed: dead, stage: dead ? 'sigkill' : 'timeout' };
}

function defaultEnv(isWin: boolean): Record<string, string | undefined> {
  if (isWin) {
    const env: Record<string, string | undefined> = { ...process.env };
    const runtimeDir = dirname(process.execPath);
    const pathKey = Object.keys(env).find((k) => k.toLowerCase() === 'path') ?? 'PATH';
    const cur = env[pathKey] ?? '';
    const parts = cur ? cur.split(';').filter(Boolean) : [];
    if (runtimeDir && !parts.some((p) => p.trim().toLowerCase() === runtimeDir.toLowerCase())) {
      env[pathKey] = cur ? `${cur};${runtimeDir}` : runtimeDir;
    }
    return env;
  }
  return {
    PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
    HOME: process.env.HOME || '/tmp',
    LANG: process.env.LANG || 'C.UTF-8',
    TERM: 'dumb',
  };
}

function destroyChildStreams(child: ChildProcess): void {
  try {
    child.stdin?.destroy();
  } catch {}
  try {
    child.stdout?.destroy();
  } catch {}
  try {
    child.stderr?.destroy();
  } catch {}
}

export class BackgroundProcessManager {
  stateDir: string | null;
  isWin: boolean;
  maxRunning: number;
  ttlMs: number;
  gracefulStopMs: number;
  procs: Map<string, BackgroundProcessRecord>;

  constructor({
    stateDir = null,
    platform = process.platform,
    maxRunning = MAX_RUNNING,
    ttlMs = MAX_TTL_MS,
    gracefulStopMs = GRACEFUL_STOP_MS,
  }: BackgroundProcessOptions = {}) {
    this.stateDir = stateDir;
    this.isWin = platform === 'win32';
    this.maxRunning = maxRunning;
    this.ttlMs = ttlMs;
    this.gracefulStopMs = gracefulStopMs;
    this.procs = new Map();
  }

  runningCount(): number {
    let n = 0;
    for (const p of this.procs.values()) if (p.running) n++;
    return n;
  }

  pruneOld(): void {
    if (this.procs.size <= MAX_RECORDS) return;
    const exited = [...this.procs.values()]
      .filter((p) => !p.running)
      .sort((a, b) => (a.endedAt ?? a.startedAt) - (b.endedAt ?? b.startedAt));
    while (this.procs.size > MAX_RECORDS && exited.length) {
      const oldest = exited.shift();
      if (oldest) this.procs.delete(oldest.id);
    }
  }

  get(processId: string): BackgroundProcessRecord {
    const p = this.procs.get(processId);
    if (!p) fail('BG_PROCESS_NOT_FOUND');
    return p;
  }

  async start({
    cwd,
    command,
    waitMs = 1500,
    env,
  }: {
    cwd: string;
    command: string;
    waitMs?: number;
    env?: Record<string, string | undefined>;
  }): Promise<Record<string, any>> {
    if (this.runningCount() >= this.maxRunning) fail('BG_PROCESS_LIMIT');
    const id = 'bg-' + randomUUID().slice(0, 8);
    const procEnv = env ?? defaultEnv(this.isWin);
    let batchFile: string | null = null;
    let child: ChildProcess;
    if (this.isWin) {
      const tasksDir = join(this.stateDir || cwd, 'bg-tasks');
      mkdirSync(tasksDir, { recursive: true });
      batchFile = join(tasksDir, `${id}.cmd`);
      const script = '@echo off\r\nchcp 65001 >nul\r\n' + command.replace(/\r?\n/g, '\r\n') + '\r\n';
      writeFileSync(batchFile, script, { flag: 'wx' });
      const comspec = procEnv.ComSpec || procEnv.COMSPEC || 'cmd.exe';
      child = spawn(comspec, ['/D', '/S', '/C', `""${batchFile}""`], {
        cwd,
        env: procEnv,
        windowsHide: true,
        windowsVerbatimArguments: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } else {
      child = spawn('/bin/bash', ['-lc', command], {
        cwd,
        detached: true,
        env: procEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    }

    const entry: BackgroundProcessRecord = {
      id,
      pid: child.pid ?? null,
      command: command.length > 200 ? command.slice(0, 200) + '…' : command,
      cwd,
      child,
      batchFile,
      running: true,
      exitCode: null,
      signal: null,
      error: null,
      startedAt: Date.now(),
      endedAt: null,
      chunks: [],
      bufferedBytes: 0,
      lastSeq: 0,
      truncatedBefore: 0,
      waiters: new Set(),
      closeWaiters: new Set(),
      ttlTimer: null,
    };

    const notify = () => {
      for (const fn of entry.waiters) fn();
      entry.waiters.clear();
    };
    const pushChunk = (text: string) => {
      if (!text) return;
      entry.lastSeq += 1;
      const bytes = Buffer.byteLength(text, 'utf8');
      entry.chunks.push({ seq: entry.lastSeq, text, bytes });
      entry.bufferedBytes += bytes;
      while (entry.bufferedBytes > MAX_OUTPUT_BYTES && entry.chunks.length > 1) {
        const dropped = entry.chunks.shift()!;
        entry.bufferedBytes -= dropped.bytes;
        entry.truncatedBefore = dropped.seq;
      }
      notify();
    };
    const cleanupBatch = () => {
      if (entry.batchFile) {
        try {
          rmSync(entry.batchFile, { force: true });
        } catch {}
        entry.batchFile = null;
      }
    };

    for (const pipe of [child.stdout, child.stderr]) {
      if (!pipe) continue;
      const dec = new StringDecoder('utf8');
      pipe.on('data', (buf: Buffer) => pushChunk(dec.write(buf)));
      pipe.on('end', () => pushChunk(dec.end()));
    }
    child.stdin?.on('error', () => {});
    child.once('error', (err: any) => {
      entry.error = err?.code || err?.message || 'SPAWN_ERROR';
      entry.running = false;
      entry.endedAt = Date.now();
      if (entry.ttlTimer) clearTimeout(entry.ttlTimer);
      cleanupBatch();
      destroyChildStreams(child);
      notify();
      for (const fn of entry.closeWaiters) fn();
      entry.closeWaiters.clear();
    });
    child.once('close', (code, sig) => {
      entry.exitCode = code;
      entry.signal = sig ?? null;
      entry.running = false;
      entry.endedAt = Date.now();
      if (entry.ttlTimer) clearTimeout(entry.ttlTimer);
      killProcessTreeImmediate(entry.pid, this.isWin);
      cleanupBatch();
      destroyChildStreams(child);
      notify();
      for (const fn of entry.closeWaiters) fn();
      entry.closeWaiters.clear();
    });

    entry.ttlTimer = setTimeout(() => {
      if (entry.running) {
        pushChunk('\n[Background process terminated after max TTL]\n');
        killProcessTreeImmediate(entry.pid, this.isWin);
      }
    }, this.ttlMs);
    entry.ttlTimer.unref?.();

    this.procs.set(id, entry);
    this.pruneOld();

    if (waitMs > 0 && entry.running) {
      await new Promise<void>((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          entry.closeWaiters.delete(done);
          resolve();
        };
        const timer = setTimeout(done, waitMs);
        entry.closeWaiters.add(done);
      });
    }

    return this.formatOutput(entry, 0);
  }

  formatOutput(entry: BackgroundProcessRecord, afterSeq = 0): Record<string, any> {
    const fresh = entry.chunks.filter((c) => c.seq > afterSeq);
    const output = fresh.map((c) => c.text).join('');
    return {
      processId: entry.id,
      pid: entry.pid,
      command: entry.command,
      running: entry.running,
      exitCode: entry.exitCode,
      signal: entry.signal,
      ...(entry.error ? { error: entry.error } : {}),
      ...(entry.exitConfirmed !== undefined ? { exitConfirmed: entry.exitConfirmed } : {}),
      nextSeq: entry.lastSeq,
      truncatedBefore: entry.truncatedBefore,
      output: output.slice(-24000),
    };
  }

  list(): Array<Record<string, any>> {
    return [...this.procs.values()].map((p) => ({
      processId: p.id,
      pid: p.pid,
      command: p.command,
      running: p.running,
      exitCode: p.exitCode,
      signal: p.signal,
      startedAt: p.startedAt,
      endedAt: p.endedAt,
      lastSeq: p.lastSeq,
    }));
  }

  async output({
    processId,
    afterSeq = 0,
    waitMs = 0,
  }: {
    processId: string;
    afterSeq?: number;
    waitMs?: number;
  }): Promise<Record<string, any>> {
    const entry = this.get(processId);
    if (waitMs > 0 && entry.running && entry.lastSeq <= afterSeq) {
      await new Promise<void>((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          entry.waiters.delete(done);
          resolve();
        };
        const timer = setTimeout(done, waitMs);
        entry.waiters.add(done);
      });
    }
    return this.formatOutput(entry, afterSeq);
  }

  input({ processId, input }: { processId: string; input: string }): Record<string, any> {
    const entry = this.get(processId);
    if (!entry.running || !entry.child.stdin || entry.child.stdin.destroyed || !entry.child.stdin.writable) {
      fail('BG_PROCESS_NOT_RUNNING');
    }
    entry.child.stdin.write(input);
    return { processId: entry.id, writtenBytes: Buffer.byteLength(input, 'utf8'), running: entry.running };
  }

  async stop({ processId }: { processId: string }): Promise<Record<string, any>> {
    const entry = this.get(processId);
    if (entry.running || isPidOrGroupAlive(entry.pid, this.isWin)) {
      const waitForClose = new Promise<void>((resolve) => {
        if (!entry.running) {
          resolve();
          return;
        }
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          entry.closeWaiters.delete(done);
          resolve();
        };
        const timer = setTimeout(done, 3000);
        entry.closeWaiters.add(done);
      });

      const proof = await terminateProcessTreeWithProof(entry.pid, {
        isWin: this.isWin,
        graceMs: this.gracefulStopMs,
      });
      if (!proof.confirmed && entry.running) {
        try {
          entry.child.kill('SIGKILL');
        } catch {}
      }
      await waitForClose;
      destroyChildStreams(entry.child);
      entry.exitConfirmed = proof.confirmed || !isPidOrGroupAlive(entry.pid, this.isWin);
    } else {
      entry.exitConfirmed = true;
    }
    return this.formatOutput(entry, Math.max(0, entry.lastSeq - 20));
  }

  async stopAll(): Promise<void> {
    const active = [...this.procs.values()].filter((p) => p.running || isPidOrGroupAlive(p.pid, this.isWin));
    await Promise.allSettled(active.map((p) => this.stop({ processId: p.id })));
  }
}
