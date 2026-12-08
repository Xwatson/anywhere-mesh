import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { readdirSync, readFileSync, unlinkSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { id, exact, string, integer, hash, canonical, validateRequest, validateScope, turnKey, sameTurn, TERMINAL, fail, summary, resultDigest } from './protocol.mjs';
import { GrantAuthority, assertIdentity } from './grants.mjs';
import { compactOperations } from './retention.mjs';

export function groupAlive(group) {
  // Confirms the supervised outer process group. DC additionally uses a fresh
  // bwrap PID namespace: killing its init also kills descendants using setsid().
  return readdirSync('/proc').some((name) => {
    if (!/^\d+$/.test(name)) return false;
    try {
      const stat = readFileSync(`/proc/${name}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      return Number(fields[2]) === group && !['Z', 'X'].includes(fields[0]);
    } catch { return false; }
  });
}
const signalGroup = (pid, signal) => { try { process.kill(-pid, signal); } catch (e) { if (e.code !== 'ESRCH') throw e; } };

export class LocalAgent extends EventEmitter {
  constructor(journal, grant, { stateDir, fault = () => {}, outputBytes = 65536, outputFlushMs = 40, launcher, maxChildren = 4, workspace } = {}) {
    super(); this.journal = journal; this.grant = grant; this.stateDir = stateDir;
    this.fault = fault; this.outputBytes = outputBytes; this.outputFlushMs = outputFlushMs;
    this.children = new Map(); this.pendingOutputs = new Map();
    this.launcher = launcher; this.maxChildren = maxChildren;
    this.workspace = workspace;
    if (workspace) { this.authority = new GrantAuthority(journal, grant); this.grant = this.authority.current; }
    this.instanceId = id(); this.connectionEpoch = 0; this.closing = false;
    // No PID reattachment: the VM service manager kills the old cgroup first.
    // A side effect may have happened before the durable result was written.
    journal.tx(() => {
      for (const op of journal.all('ops')) {
        if (!TERMINAL.has(op.state) && op.state !== 'unknown') {
          op.state = 'unknown'; op.reason = 'agent_restart_requires_review'; op.pid = null;
          journal.put('ops', op.operationId, op);
        }
        if (op.state === 'unknown' && op.pid) { op.pid = null; journal.put('ops', op.operationId, op); }
      }
    });
  }
  attach(epoch) {
    integer(epoch, 1, Number.MAX_SAFE_INTEGER);
    const previous = this.journal.get('meta', 'epoch') || 0;
    if (epoch <= previous) fail('STALE_CONNECTION');
    this.journal.put('meta', 'epoch', epoch); this.connectionEpoch = epoch;
  }
  authorize(envelope, historical = false) {
    exact(envelope, ['operationId', 'requestHash', 'request']);
    string(envelope.operationId);
    if (this.authority) {
      assertIdentity(envelope.request?.scope, this.grant);
      if (hash(envelope.request) !== envelope.requestHash) fail('HASH_MISMATCH');
      const prior = this.journal.get('ops', envelope.operationId);
      if (prior) {
        if (prior.requestHash !== envelope.requestHash || canonical(prior.request) !== canonical(envelope.request)) fail('OPERATION_CONFLICT');
        return prior;
      }
      const grant = historical ? this.authority.historical(envelope.request.scope.grantVersion) : this.grant;
      validateRequest(envelope.request, grant); return undefined;
    }
    const requestHash = validateRequest(envelope.request, this.grant);
    if (envelope.requestHash !== requestHash) fail('HASH_MISMATCH');
    const op = this.journal.get('ops', envelope.operationId);
    if (op && op.requestHash !== requestHash) fail('OPERATION_CONFLICT');
    return op;
  }
  checkTurn(scope, allowStopped = false) {
    const key = turnKey(scope), prior = this.journal.get('turns', key);
    if (prior && JSON.stringify(prior.scope) !== JSON.stringify(scope)) {
      // Object key order is not identity; compare the actual fields.
      for (const field of Object.keys(scope)) if (prior.scope[field] !== scope[field]) fail('TURN_CONFLICT');
    }
    if (prior?.stopped && !allowStopped) fail('TURN_STOPPED');
    if (!prior) this.journal.put('turns', key, { scope, stopped: false });
  }
  create(envelope, state = 'accepted') {
    if (this.journal.all('ops').length >= 128) fail('JOURNAL_CAPACITY');
    if (state === 'accepted') this.journal.ensureCapacity();
    const op = { ...envelope, taskId: id(), state, lastSeq: 0, result: null,
      pid: null, starts: 0, reason: null, cancelId: null, acknowledgedSeq: 0 };
    this.journal.put('ops', op.operationId, op); return op;
  }
  start(envelope) {
    let op;
    this.journal.tx(() => {
      op = this.authorize(envelope, Boolean(this.authority));
      if (op) return; // Scope and immutable request checked before deduplication.
      this.checkTurn(envelope.request.scope);
      // A peer cannot sidestep an unresolved side effect using a fresh tool ID.
      if (this.journal.all('ops').some((o) => o.state === 'unknown' &&
          o.request.scope.workspaceId === envelope.request.scope.workspaceId)) fail('WORKSPACE_RECOVERING');
      if (this.children.size + this.journal.all('ops').filter((o) => o.state === 'accepted').length >= this.maxChildren) fail('EXECUTOR_BUSY');
      try { op = this.create(envelope); }
      catch (error) {
        if (error.code !== 'HISTORY_STORAGE_FULL') throw error;
        // Admission reserves space for definitive rejections and cancellation.
        // Do not leave a known non-execution looking like a lost start reply.
        op = this.create(envelope, 'rejected'); op.reason = error.code;
        this.journal.put('ops', op.operationId, op);
      }
      if (this.authority) {
        try { validateRequest(op.request, this.grant); }
        catch (e) { op.state = 'rejected'; op.reason = e.code; this.journal.put('ops', op.operationId, op); }
      }
      if (Date.now() >= op.request.expiresAt) { op.state = 'rejected'; op.reason = 'deadline_expired'; this.journal.put('ops', op.operationId, op); }
    });
    this.fault('agent_after_accept');
    if (op.state === 'accepted') setImmediate(() => this.launch(op.operationId));
    return summary(op);
  }
  launch(operationId) {
    if (this.closing) return;
    let op = this.journal.get('ops', operationId);
    if (op.state !== 'accepted') return;
    let spec;
    try {
      validateRequest(op.request, this.grant); this.checkTurn(op.request.scope);
      if (Date.now() >= op.request.expiresAt) fail('DEADLINE_EXPIRED');
      spec = this.launcher?.(op, this.grant);
      if (!spec && op.request.kind !== 'mock.task') fail('EXECUTOR_UNAVAILABLE');
    } catch (e) {
      op.state = 'rejected'; op.reason = e.code || 'AUTHORIZATION_FAILED';
      this.journal.put('ops', operationId, op); this.emit('changed'); return;
    }
    op.state = 'running'; op.starts++; op.reason = 'launch_intent';
    this.journal.put('ops', operationId, op); this.fault('agent_after_intent');
    if (spec?.read || spec?.perform) {
      void this.performLocal(op, spec);
      return;
    }
    const child = spawn(spec?.command ?? process.execPath, spec?.args ?? [fileURLToPath(new URL('./mock-worker.mjs', import.meta.url))], {
      cwd: this.stateDir, detached: true, stdio: spec ? ['pipe', 'pipe', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe'],
      env: spec?.env ?? { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' },
    });
    const entry = { child, timer: null, killTimer: null, structured: Boolean(spec), resultBytes: 0, resultChunks: [] }; this.children.set(operationId, entry);
    if (spec) child.stdio[3].on('data', (chunk) => {
      entry.resultBytes += chunk.length;
      if (entry.resultBytes <= 204800) entry.resultChunks.push(chunk);
      else this.signal(entry);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(spec?.input ?? { args: op.request.args, operationId, effectsPath: `${this.stateDir}/mock-effects.jsonl` }));
    for (const [stream, pipe] of [['stdout', child.stdout], ['stderr', child.stderr]]) {
      const decoder = new StringDecoder('utf8');
      pipe.on('data', (chunk) => {
        // A single huge write cannot starve control messages: fixed bounded chunks.
        for (let i = 0; i < chunk.length; i += 2048) this.output(operationId, stream, decoder.write(chunk.subarray(i, i + 2048)));
      });
      pipe.on('end', () => { const tail = decoder.end(); if (tail) this.output(operationId, stream, tail); });
    }
    child.once('spawn', () => {
      op = this.journal.get('ops', operationId); op.pid = child.pid; op.reason = null;
      this.journal.put('ops', operationId, op); this.fault('agent_after_spawn'); this.emit('changed');
      // Cancel may have won while spawn was being completed.
      if (op.state === 'cancelling') this.signal(entry);
    });
    child.once('error', (error) => this.finish(operationId, null, null, error.code || 'SPAWN_FAILED'));
    child.once('exit', () => { if (child.pid) signalGroup(child.pid, 'SIGKILL'); });
    child.once('close', (code, signal) => this.finish(operationId, code, signal));
    entry.timer = setTimeout(() => this.cancel({ ...envelopeOf(op), cancelId: `deadline:${operationId}` }),
      Math.max(1, Math.min(125000, op.request.expiresAt - Date.now())));
  }
  async performLocal(op, spec) {
    const abort = new AbortController();
    this.children.set(op.operationId, { abort });
    const timer = setTimeout(() => abort.abort(), Math.max(1, op.request.expiresAt - Date.now()));
    let tool, uncertain = false;
    try {
      const perform = spec.perform ?? spec.read;
      tool = await perform(abort.signal,(stream,data) => this.output(op.operationId,stream,data));
      const maxResultBytes = spec.maxResultBytes ?? (spec.mutates ? 196608 : 360000);
      if (Buffer.byteLength(JSON.stringify(tool)) > maxResultBytes) fail(spec.mutates ? 'WORKSPACE_COMMIT_UNCERTAIN' : 'RESULT_TOO_LARGE');
    } catch (error) {
      const reason = /^[A-Z][A-Z0-9_]{1,60}$/.test(error.code) ? error.code : (spec.read ? 'READ_FAILED' : 'WORKSPACE_OPERATION_FAILED');
      uncertain = reason === 'WORKSPACE_COMMIT_UNCERTAIN';
      tool = { version: 1, ok: false, error: reason, response: { isError: true, content: [{ type: 'text', text: reason }] } };
    } finally { clearTimeout(timer); }
    // A confirmed commit wins a late cancellation. An interrupted commit needs local review.
    this.flushOutput(op.operationId);
    op = this.journal.get('ops', op.operationId);
    if (uncertain) {
      op.state = 'unknown'; op.reason = 'WORKSPACE_COMMIT_UNCERTAIN'; op.result = null;
    } else if (!tool.committed && (abort.signal.aborted || op.state === 'cancelling' || Date.now() >= op.request.expiresAt)) {
      op.state = 'cancelled'; op.reason = spec.read ? 'read_cancelled' : 'operation_cancelled'; op.result = { exitCode: null, signal: null };
    } else {
      op.state = tool.ok ? 'succeeded' : 'failed'; op.reason = tool.error ?? null;
      op.result = { exitCode: tool.ok ? 0 : 1, signal: null, tool };
    }
    this.journal.put('ops', op.operationId, op); this.children.delete(op.operationId); this.emit('changed');
  }
  output(operationId, stream, data) {
    if (!data) return;
    if (this.outputFlushMs <= 0) {
      this.journal.tx(() => {
        const op = this.journal.get('ops', operationId); if (!op) return;
        op.lastSeq++;
        this.journal.append(operationId, op.lastSeq, stream, data);
        this.journal.trim(operationId, this.outputBytes); this.journal.put('ops', operationId, op);
      });
      this.emit('changed');
      return;
    }
    let entry = this.pendingOutputs.get(operationId);
    if (!entry) {
      entry = { chunks: [], bytes: 0, timer: null };
      this.pendingOutputs.set(operationId, entry);
    }
    const chunkBytes = Buffer.byteLength(data);
    const last = entry.chunks.at(-1);
    if (last && last.stream === stream && last.bytes + chunkBytes <= 2048) {
      last.data += data;
      last.bytes += chunkBytes;
    } else {
      entry.chunks.push({ stream, data, bytes: chunkBytes });
    }
    entry.bytes += chunkBytes;
    if (entry.bytes >= 16384 || entry.chunks.length >= 16) {
      this.flushOutput(operationId);
    } else if (!entry.timer) {
      entry.timer = setTimeout(() => this.flushOutput(operationId), this.outputFlushMs);
      entry.timer.unref?.();
    }
  }
  flushOutput(operationId) {
    if (operationId === undefined) {
      for (const id of [...this.pendingOutputs.keys()]) this.flushOutput(id);
      return;
    }
    const entry = this.pendingOutputs.get(operationId);
    if (!entry) return;
    this.pendingOutputs.delete(operationId);
    if (entry.timer) clearTimeout(entry.timer);
    if (!entry.chunks.length) return;
    let wrote = false;
    this.journal.tx(() => {
      const op = this.journal.get('ops', operationId); if (!op) return;
      for (const chunk of entry.chunks) {
        op.lastSeq++;
        this.journal.append(operationId, op.lastSeq, chunk.stream, chunk.data);
      }
      this.journal.trim(operationId, this.outputBytes);
      this.journal.put('ops', operationId, op);
      wrote = true;
    });
    if (wrote) this.emit('changed');
  }
  finish(operationId, code, signal, error) {
    const entry = this.children.get(operationId); if (!entry || entry.finishing) return;
    entry.finishing = true; clearTimeout(entry.timer); clearTimeout(entry.killTimer);
    const deadline = Date.now() + 3000;
    const confirm = () => {
      if (entry.child.pid && groupAlive(entry.child.pid)) {
        signalGroup(entry.child.pid, 'SIGKILL');
        if (Date.now() < deadline) { setTimeout(confirm, 25); return; }
      }
      this.fault('agent_before_result');
      this.flushOutput(operationId);
      const op = this.journal.get('ops', operationId);
      let toolResult;
      if (entry.structured && entry.resultBytes <= 204800) {
        try {
          toolResult = JSON.parse(Buffer.concat(entry.resultChunks).toString('utf8'));
          if (typeof toolResult.ok !== 'boolean' || toolResult.version !== 1) toolResult = undefined;
        } catch { /* No durable result: the task may have had side effects. */ }
      }
      if (entry.child.pid && groupAlive(entry.child.pid)) {
        op.state = 'unknown'; op.reason = 'process_tree_unconfirmed';
      } else if (entry.structured && toolResult) {
        // Completion reported before a late cancel wins the race, even if the
        // wrapper is signalled while shutting down after reporting the result.
        op.state = toolResult.ok ? 'succeeded' : 'failed'; op.reason = toolResult.ok ? null : 'tool_failed';
      } else if (entry.structured && op.state === 'cancelling' && signal) {
        op.state = 'cancelled'; op.reason = 'sandbox_stopped';
      } else if (entry.structured && !toolResult) {
        op.state = 'unknown'; op.reason = 'executor_result_missing';
      } else if (code === 0) { op.state = 'succeeded'; op.reason = null; }
      else if (op.state === 'cancelling' && signal) { op.state = 'cancelled'; op.reason = 'process_tree_stopped'; }
      else { op.state = 'failed'; op.reason = error || signal || 'nonzero_exit'; }
      op.result = { exitCode: code, signal: signal || null };
      op.pid = op.reason === 'process_tree_unconfirmed' ? entry.child.pid : null;
      if (toolResult) op.result.tool = toolResult;
      this.journal.put('ops', operationId, op); this.children.delete(operationId); this.emit('changed');
    };
    confirm();
  }
  signal(entry) {
    if (entry.abort) { entry.abort.abort(); return; }
    if (!entry.child.pid) return;
    signalGroup(entry.child.pid, 'SIGTERM');
    if (!entry.killTimer) entry.killTimer = setTimeout(() => signalGroup(entry.child.pid, 'SIGKILL'), 1000);
  }
  cancel(params) {
    exact(params, ['operationId', 'requestHash', 'request', 'cancelId']); string(params.cancelId);
    const envelope = envelopeOf(params); let op;
    this.journal.tx(() => {
      op = this.authorize(envelope, Boolean(this.authority)); this.checkTurn(params.request.scope, true);
      if (!op) op = this.create(envelope, 'cancelled');
      const priorCancel = this.journal.get('cancels', params.cancelId);
      if (priorCancel && (priorCancel.operationId !== op.operationId || priorCancel.requestHash !== op.requestHash)) fail('CANCEL_CONFLICT');
      this.journal.put('cancels', params.cancelId, { operationId: op.operationId, requestHash: op.requestHash });
      op.cancelId ||= params.cancelId;
      if (op.state === 'accepted') { op.state = 'cancelled'; op.reason = 'cancelled_before_launch'; }
      if (op.state === 'running') { op.state = 'cancelling'; op.reason = 'awaiting_process_tree'; }
      this.journal.put('ops', op.operationId, op);
    });
    const entry = this.children.get(op.operationId); if (entry && op.state === 'cancelling') this.signal(entry);
    this.emit('changed'); return summary(op);
  }
  stopTurn(params) {
    exact(params, ['scope', 'cancelId']); validateScope(params.scope,
      this.authority ? this.authority.historical(params.scope.grantVersion) : this.grant); string(params.cancelId);
    this.journal.tx(() => {
      this.checkTurn(params.scope, true);
      this.journal.put('turns', turnKey(params.scope), { scope: params.scope, stopped: true, cancelId: params.cancelId });
    });
    for (const op of this.journal.all('ops')) if (sameTurn(op.request.scope, params.scope)) {
      this.cancel({ ...envelopeOf(op), cancelId: `${params.cancelId}:${op.operationId}` });
    }
    return { stopped: true };
  }
  handle(method, params, epoch) {
    if (epoch !== this.connectionEpoch || !epoch) fail('STALE_CONNECTION');
    if (method === 'start') return this.start(params);
    if (method === 'cancel') return this.cancel(params);
    if (method === 'stopTurn') return this.stopTurn(params);
    if (method === 'ping') return { instanceId: this.instanceId, now: Date.now() };
    if (method === 'workspaceInfo' && this.authority) { exact(params, []); return this.workspaceInfo(); }
    if (method === 'consumeResult' && this.workspace?.reliability) {
      exact(params, ['operationId', 'requestHash', 'request', 'digest']);
      this.flushOutput(params.operationId);
      const op = this.authorize(envelopeOf(params), true);
      if (!op || !TERMINAL.has(op.state) || resultDigest(op) !== params.digest || op.acknowledgedSeq < op.lastSeq) fail('RESULT_NOT_READY');
      op.resultConsumed = true; this.journal.put('ops', op.operationId, op);
      compactOperations(this.journal, 'agent'); this.cleanConsumedBackups();
      return { consumed: true, digest: params.digest };
    }
    if (method === 'sync') {
      exact(params, ['items']);
      if (!Array.isArray(params.items) || params.items.length > 2) fail('INVALID_BATCH');
      return params.items.map((item) => {
        exact(item, ['operationId', 'requestHash', 'request', 'afterSeq']);
        this.flushOutput(item.operationId);
        const op = this.authorize(envelopeOf(item), Boolean(this.authority));
        if (!op) return { operationId: item.operationId, state: 'not_received' };
        integer(item.afterSeq, 0, op.lastSeq);
        return { ...summary(op), output: this.journal.output(op.operationId, item.afterSeq, op.lastSeq) };
      });
    }
    if (method === 'status') {
      if (typeof params?.operationId === 'string') this.flushOutput(params.operationId);
      const op = this.authorize(params, Boolean(this.authority)); return op ? summary(op) : { state: 'not_received' };
    }
    if (method === 'output' || method === 'ackOutput') {
      exact(params, ['operationId', 'requestHash', 'request', 'afterSeq']);
      this.flushOutput(params.operationId);
      const op = this.authorize(envelopeOf(params), Boolean(this.authority)); if (!op) fail('NOT_FOUND');
      integer(params.afterSeq, 0, op.lastSeq);
      if (method === 'output') return this.journal.output(op.operationId, params.afterSeq, op.lastSeq);
      op.acknowledgedSeq = Math.max(op.acknowledgedSeq, params.afterSeq); this.journal.put('ops', op.operationId, op);
      return { acknowledgedSeq: op.acknowledgedSeq };
    }
    fail('METHOD_NOT_FOUND');
  }
  workspaceInfo() {
    if (!this.authority) fail('WORKSPACE_UNMANAGED');
    const ops = this.journal.all('ops');
    const dynamicSandbox = typeof this.workspace.getSandbox === 'function' ? this.workspace.getSandbox() : this.workspace.sandbox;
    return { grant: this.grant, label: this.workspace.label,
      pendingCancellations: ops.filter((o) => o.state === 'cancelling').map((o) => o.operationId),
      unknownOperations: ops.filter((o) => o.state === 'unknown').map((o) => o.operationId),
      sandbox: { network: false, guardedFileWrites: Boolean(this.workspace.reliability),
        fileWriteProtection: this.workspace.reliability ? 'optimistic-version-check-with-preimage' : null,
        ...dynamicSandbox, readOnly: Boolean(dynamicSandbox?.readOnly) || !this.grant.capabilities.includes('workspace.write') }, history: this.journal.storage() };
  }
  cleanConsumedBackups() {
    // State belongs to the service; never derive a filesystem path from a caller
    // operation ID. Keep unknown/unconsumed and the recent completed preimages.
    const retained = new Set(this.journal.all('ops').map(o => hash(o.operationId) + '.json'));
    const archived = this.journal.db.prepare("SELECT key,value FROM archive_records WHERE bucket='ops'").all();
    for (const row of archived) {
      const op = JSON.parse(row.value), name = hash(row.key) + '.json';
      if (!op.resultConsumed || retained.has(name)) continue;
      try { unlinkSync(`${this.stateDir}/file-backups/${name}`); }
      catch (error) { if (error.code !== 'ENOENT') this.backupCleanupError = 'BACKUP_CLEANUP_PENDING'; }
    }
  }
  reviewPreview(operationId) {
    string(operationId); const op = this.journal.get('ops', operationId);
    if (!op || op.state !== 'unknown') fail('NOT_UNKNOWN');
    if (!this.grant.revoked) fail('REVOKE_BEFORE_REVIEW');
    if (this.children.has(operationId) || (op.pid && groupAlive(op.pid))) fail('PROCESS_STILL_ACTIVE');
    const evidence = { operationId, requestHash: op.requestHash, taskId: op.taskId, request: op.request,
      state: op.state, reason: op.reason, starts: op.starts, lastSeq: op.lastSeq, result: op.result,
      grantVersion: this.grant.grantVersion };
    return { ...evidence, expectedDigest: hash(evidence), instruction: 'Inspect effects locally. Acknowledge uncertainty to close the task; this never declares execution successful or retries it.' };
  }
  reviewUnknown(params) {
    exact(params, ['requestId', 'operationId', 'expectedDigest', 'disposition', 'note']);
    string(params.requestId); string(params.operationId); string(params.expectedDigest); string(params.note, 2048);
    if (params.disposition !== 'acknowledge_unknown') fail('INVALID_REVIEW_DISPOSITION');
    const decision = this.journal.tx(() => {
      const prior = this.journal.get('reviews', params.requestId);
      if (prior) { if (prior.digest !== hash(params)) fail('REVIEW_CONFLICT'); return prior; }
      const preview = this.reviewPreview(params.operationId);
      if (preview.expectedDigest !== params.expectedDigest) fail('REVIEW_STALE');
      const op = this.journal.get('ops', params.operationId);
      const original = { state: op.state, reason: op.reason, result: op.result };
      op.state = 'reviewed'; op.reason = 'operator_acknowledged_unknown';
      op.result = { executionOutcome: 'unknown', review: { actor: 'local-device-operator',
        note: params.note, at: Date.now(), requestId: params.requestId, original } };
      const record = { digest: hash(params), operationId: op.operationId, resultDigest: resultDigest(op) };
      this.journal.put('ops', op.operationId, op); this.journal.put('reviews', params.requestId, record); return record;
    });
    this.emit('changed'); return { ...decision, state: 'reviewed', executionOutcome: 'unknown' };
  }
  control(method, params) {
    if (!this.authority) fail('WORKSPACE_UNMANAGED');
    if (method === 'status') { exact(params, []); return this.workspaceInfo(); }
    if (method === 'reviewPreview' && this.workspace.reliability) { exact(params, ['operationId']); return this.reviewPreview(params.operationId); }
    if (method === 'reviewUnknown' && this.workspace.reliability) return this.reviewUnknown(params);
    if (method !== 'setMode') fail('METHOD_NOT_FOUND');
    const decision = this.authority.change(params);
    // A retry of an old change must not roll the live policy back.
    this.grant = this.authority.current;
    for (const op of this.journal.all('ops')) if (!TERMINAL.has(op.state) && op.request.scope.grantVersion < this.grant.grantVersion) {
      this.cancel({ ...envelopeOf(op), cancelId: `grant:${this.grant.grantVersion}:${op.operationId}` });
    }
    try { this.workspace?.onGrantChange?.(this.grant); } catch {}
    this.emit('changed');
    return { decisionVersion: decision.grantVersion, ...this.workspaceInfo() };
  }
  async close() {
    this.closing = true;
    for (const op of this.journal.all('ops')) if (this.children.has(op.operationId)) {
      this.cancel({ ...envelopeOf(op), cancelId: `shutdown:${op.operationId}` });
    }
    while (this.children.size) await new Promise((resolve) => setTimeout(resolve, 25));
    this.flushOutput();
    try { await this.workspace?.onClose?.(); } catch {}
  }
}
export const envelopeOf = (op) => ({ operationId: op.operationId, requestHash: op.requestHash, request: op.request });
