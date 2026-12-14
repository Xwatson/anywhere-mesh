import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, realpathSync, statSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import https from 'node:https';
import WebSocket from '../execution/node_modules/ws/wrapper.mjs';
import { Journal } from '../execution/journal.ts';
import { LocalAgent } from '../execution/agent.ts';
import { grantFor } from '../execution/grants.ts';
import { Rpc } from '../execution/rpc.ts';
import { CAPABILITIES, TERMINAL } from '../execution/protocol.ts';
import { makeLauncher, register } from '../desktop-commander/adapter.ts';
import { cachedProjectContext, scheduleProjectDiscovery, invalidateProjectDiscoveryCache, readProjectMcpConfigForImport } from '../workspace/project-discovery.ts';
import contract from './contract.cjs';
import { rememberedLogin } from './remembered-login.ts';

if (!CAPABILITIES.includes('dc.tool.v1')) register();
for (const c of ['workspace.grants.v1', 'history.archive.v1', 'review.v1']) if (!CAPABILITIES.includes(c)) CAPABILITIES.push(c);

const MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.pdf': 'application/pdf', '.txt': 'text/plain', '.md': 'text/markdown', '.json': 'application/json',
  '.js': 'text/javascript', '.mjs': 'text/javascript', '.ts': 'text/typescript', '.tsx': 'text/typescript',
  '.py': 'text/x-python', '.css': 'text/css', '.html': 'text/html', '.csv': 'text/csv', '.log': 'text/plain',
};

const clientVersion = (() => {
  try {
    const parsed = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
    return typeof parsed?.version === 'string' && parsed.version.trim() ? parsed.version.trim() : null;
  } catch { return null; }
})();
const CONCURRENT_READ_METHODS = new Set([
  'history', 'historyBefore', 'quota', 'memoriesList', 'admin', 'adminUsers', 'adminUsage', 'browserStatus',
  'pluginsStatus', 'pluginsLogs', 'pluginsSearchRegistry',
]);
const LOCAL_PLUGIN_METHODS = new Set([
  'pluginsStatus', 'pluginsSave', 'pluginsImportJson', 'pluginsInstallPreset',
  'pluginsSetEnabled', 'pluginsTest', 'pluginsSetToolEnabled', 'pluginsDelete',
  'pluginsDisableAll', 'pluginsLogs', 'pluginsSearchRegistry',
]);
const RETRYABLE_SOCKET_ERR = /ECONNRESET|EPIPE|ERR_SOCKET_CLOSED|ERR_STREAM_PREMATURE_CLOSE|socket hang up/i;
const DEFAULT_TIMING = {
  wsPingIntervalMs: 15000,
  deviceWatchdogMs: 65000,
  projectWatchdogMs: 55000,
  watchdogTickMs: 5000,
  streamIdleMs: 45000,
  projectNotReadyMs: 20000,
  serverOfflineGraceMs: 8000,
  probeTimeoutMs: 5000,
  deviceRetryBaseMs: 500,
  projectRetryBaseMs: 400,
  retryMaxMs: 5000,
};
function backoffDelay(attempt, baseMs, maxMs) {
  const raw = Math.min(maxMs, baseMs * (2 ** Math.min(attempt, 6)));
  return Math.max(1, Math.round(raw * (0.85 + Math.random() * 0.3)));
}
function singleRequest(url: any, tls: any, method: any, path: any, raw: any, token: any, { idleMs, totalMs, freshSocket, ifNoneMatch, returnMeta }: any): Promise<any> {
  const deadline = AbortSignal.timeout(totalMs);
  return new Promise((resolve, reject) => {
    const req = https.request(new URL(path, url), {
      ...tls, ...(freshSocket ? { agent: false } : {}), method, timeout: idleMs, signal: deadline,
      headers: {
        'User-Agent': 'Telra/1',
        ...(token ? { Authorization: 'Bearer ' + token } : {}),
        ...(ifNoneMatch ? { 'If-None-Match': ifNoneMatch } : {}),
        ...(raw ? { 'Content-Type': 'application/json' } : {}),
      },
    }, res => {
      const chunks: Buffer[] = []; let size = 0;
      res.on('error', reject); res.on('data', part => { size += part.length; if (size > 2 * 1024 * 1024) req.destroy(Error('RESPONSE_LIMIT')); else chunks.push(part); });
      res.on('end', () => {
        try {
          if (returnMeta && res.statusCode === 304) {
            resolve({ notModified: true, etag: res.headers.etag ?? ifNoneMatch ?? null, data: null });
            return;
          }
          const b = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (res.statusCode !== 200) throw Error(b.error ?? 'REMOTE_ERROR');
          resolve(returnMeta ? { notModified: false, etag: res.headers.etag ?? null, data: b } : b);
        } catch (e) { reject(e); }
      });
    });
    req.on('error', error => reject(deadline.aborted ? Error('NETWORK_TIMEOUT') : error));
    req.on('timeout', () => req.destroy(Error('NETWORK_TIMEOUT'))); req.end(raw);
  });
}
export async function request(url: any, tls: any, method: any, path: any, data?: any, token?: any, {idleMs=15000,totalMs=25000,ifNoneMatch=undefined,returnMeta=false}: any = {}): Promise<any> {
  const raw = data === undefined ? undefined : JSON.stringify(data);
  try {
    return await singleRequest(url, tls, method, path, raw, token, { idleMs, totalMs, freshSocket: false, ifNoneMatch, returnMeta });
  } catch (err: any) {
    if (method === 'GET' && RETRYABLE_SOCKET_ERR.test(String(err?.code ?? '') + ' ' + String(err?.message ?? ''))) {
      return singleRequest(url, tls, method, path, raw, token, { idleMs, totalMs, freshSocket: true, ifNoneMatch, returnMeta });
    }
    throw err;
  }
}

export function uploadBinary(url: any, tls: any, path: any, bytes: any, filename: any, mime: any, token: any, { totalMs = 45000 }: any = {}): Promise<any> {
  const deadline = AbortSignal.timeout(totalMs);
  return new Promise((resolve, reject) => {
    const req = https.request(new URL(path, url), { ...tls, method: 'POST', timeout: totalMs, signal: deadline, headers: {
      'User-Agent': 'Telra/1',
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
      'Content-Type': mime || 'application/octet-stream',
      'Content-Length': bytes.length,
      'X-Filename': encodeURIComponent(filename),
    } }, res => {
      const chunks: Buffer[] = []; let size = 0;
      res.on('error', reject); res.on('data', part => { size += part.length; if (size > 1024 * 1024) req.destroy(Error('RESPONSE_LIMIT')); else chunks.push(part); });
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let b: any = null;
        try { b = raw ? JSON.parse(raw) : {}; } catch {}
        if (res.statusCode === 413) { reject(Error(b?.error ?? 'BODY_LIMIT')); return; }
        if (res.statusCode !== 200) { reject(Error(b?.error ?? ((res.statusCode ?? 0) >= 500 ? 'REMOTE_ERROR' : 'REQUEST_FAILED'))); return; }
        if (!b || typeof b !== 'object') { reject(Error('REMOTE_ERROR')); return; }
        resolve(b);
      });
    });
    req.on('error', error => reject(deadline.aborted ? Error('NETWORK_TIMEOUT') : error));
    req.on('timeout', () => req.destroy(Error('NETWORK_TIMEOUT')));
    req.end(bytes);
  });
}

export function downloadBinary(url: any, tls: any, path: any, token: any, { maxBytes = 12 * 1024 * 1024, totalMs = 30000 }: any = {}): Promise<any> {
  const deadline = AbortSignal.timeout(totalMs);
  return new Promise((resolve, reject) => {
    const req = https.request(new URL(path, url), { ...tls, method: 'GET', timeout: totalMs, signal: deadline, headers: {
      'User-Agent': 'Telra/1',
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
    } }, res => {
      const chunks: Buffer[] = []; let size = 0;
      res.on('error', reject);
      res.on('data', part => {
        size += part.length;
        if (size > maxBytes) req.destroy(Error('RESPONSE_LIMIT'));
        else chunks.push(part);
      });
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        if (res.statusCode !== 200) {
          let errMsg = res.statusCode === 404 ? 'NOT_FOUND' : 'REMOTE_ERROR';
          try { const j = JSON.parse(buf.toString('utf8')); if (j?.error) errMsg = j.error; } catch {}
          reject(Error(errMsg));
          return;
        }
        const mime = String(res.headers['content-type'] || 'application/octet-stream').split(';')[0].trim().toLowerCase();
        let name = '';
        const cd = String(res.headers['content-disposition'] || '');
        const m = cd.match(/filename\*=UTF-8''([^;]+)/i) || cd.match(/filename="?([^";]+)"?/i);
        if (m) { try { name = decodeURIComponent(m[1]); } catch { name = m[1]; } }
        resolve({ bytes: buf, mime, name, size: buf.length });
      });
    });
    req.on('error', error => reject(deadline.aborted ? Error('NETWORK_TIMEOUT') : error));
    req.on('timeout', () => req.destroy(Error('NETWORK_TIMEOUT')));
    req.end();
  });
}

function rootInfo(path) {
  const st = statSync(path, { bigint: true });
  if (realpathSync(path) !== path || !st.isDirectory()) throw Error('WORKSPACE_ROOT_CHANGED');
  return st.dev.toString() + ':' + st.ino.toString();
}
function writeProfileFile(file, secret, projects) {
  const temp = file + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(temp, JSON.stringify({ secret, projects }), { flag: 'wx', mode: 0o600, flush: true });
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}
function installation(cfg, identifyRoot, canMigrateRoot) {
  mkdirSync(cfg.stateDir, { recursive: true, mode: 0o700 });
  const file = join(cfg.stateDir, 'installation.json');
  let identity;
  try { identity = JSON.parse(readFileSync(file, 'utf8')); }
  catch (e: any) {
    if (e.code !== 'ENOENT') throw e;
    identity = { secret: randomBytes(32).toString('hex'), projects: cfg.projects.map(p => ({
      path: p.path, inode: identifyRoot(p.path), localId: randomUUID()
    })) };
    writeFileSync(file, JSON.stringify(identity), { flag: 'wx', mode: 0o600 });
  }
  if (cfg.workspacePicker) {
    const defaults = new Map(cfg.projects.map(p => [p.path, p.label]));
    return { file, secret: identity.secret, projects: identity.projects.map(p => ({ ...p, label: p.label ?? defaults.get(p.path) })) };
  }
  let mutated = false;
  const projects = cfg.projects.map(p => {
    const known = identity.projects.find(k => k.path === p.path);
    if (!known) throw Error('WORKSPACE_ROOT_CHANGED');
    const current = identifyRoot(p.path);
    if (known.inode !== current) {
      if (canMigrateRoot && canMigrateRoot(known.inode, current)) {
        known.inode = current;
        mutated = true;
      } else {
        throw Error('WORKSPACE_ROOT_CHANGED');
      }
    }
    return { ...p, ...known };
  });
  if (mutated) writeProfileFile(file, identity.secret, identity.projects);
  return { file, secret: identity.secret, projects };
}
export class DeviceClient {
  cfg: any;
  identifyRoot: any;
  canMigrateRoot: any;
  launcher: any;
  modes: any;
  sandbox: any;
  getSandbox: any;
  onGrantChange: any;
  onClose: any;
  getRunningBgProcesses: any;
  browserManager: any;
  pluginManager: any;
  onStream: any;
  timing: any;
  profile: any;
  tls: any;
  loginFile: any;
  locals: Map<any, any>;
  queue: Promise<any>;
  nextRestore: number;
  streamReq: any;
  streamSessionId: any;
  streamIdleTimer: any;
  streamLastDataAt: number;
  dropActiveStream: any;
  presenceOpenedAt: number;
  presenceLastActivity: number;
  serverOfflineSince: number;
  deviceRetryAttempt: number;
  presenceProbeTimer: any;
  stateEtagCache: any;
  signed: any;
  presence: any;
  retry: any;
  restoreIssue: any;
  saved: any;
  serverUrl?: string | null;

  constructor(cfg: any, { identifyRoot = rootInfo, canMigrateRoot = null, launcher = makeLauncher, modes, sandbox, getSandbox, onGrantChange, onClose, getRunningBgProcesses = null, browserManager = null, pluginManager = null, loginProtection, onStream, timing }: any = {}) {
    this.cfg = cfg; this.identifyRoot = identifyRoot; this.canMigrateRoot = canMigrateRoot; this.launcher = launcher; this.modes = modes;
    this.sandbox = sandbox; this.getSandbox = getSandbox; this.onGrantChange = onGrantChange; this.onClose = onClose;
    this.getRunningBgProcesses = getRunningBgProcesses;
    this.browserManager = browserManager;
    this.pluginManager = pluginManager;
    this.onStream = onStream;
    this.timing = { ...DEFAULT_TIMING, ...(timing ?? {}) };
    this.profile = installation(cfg, identifyRoot, canMigrateRoot); this.tls = { ca: cfg.ca === null ? undefined : readFileSync(cfg.ca), rejectUnauthorized: true, minVersion: 'TLSv1.3' };
    this.loginFile = rememberedLogin(cfg.stateDir, this.profile.secret, cfg.url, loginProtection);
    this.locals = new Map(); this.queue = Promise.resolve(); this.nextRestore = 0;
    this.streamReq = null; this.streamSessionId = null; this.streamIdleTimer = null; this.streamLastDataAt = 0; this.dropActiveStream = null;
    this.presenceOpenedAt = 0; this.presenceLastActivity = 0; this.serverOfflineSince = 0; this.deviceRetryAttempt = 0; this.presenceProbeTimer = null;
    this.stateEtagCache = null;
  }
  persistProfileProjects(projects = this.profile.projects) {
    if (!this.profile.file) return;
    writeProfileFile(this.profile.file, this.profile.secret, projects);
    this.profile.projects = projects;
  }
  verifyAndMigrateRoot(root) {
    const current = this.identifyRoot(root.path);
    if (current === root.inode) return true;
    if (this.canMigrateRoot && this.canMigrateRoot(root.inode, current)) {
      root.inode = current;
      this.persistProfileProjects();
      return true;
    }
    return false;
  }
  notifyWorkspaceChanged() {
    for (const local of this.locals.values()) {
      local.agent.emit('changed');
    }
  }
  api(method: string, path: string, data?: any, opts?: any): Promise<any> { return request(this.cfg.url, this.tls, method, path, data, this.signed?.token, opts); }
  ws(path: string) {
    return new WebSocket(new URL(path, this.cfg.url.replace(/^https:/, 'wss:')), {
      ...this.tls, headers: { Authorization: 'Bearer ' + this.signed.token }, handshakeTimeout: 15000, maxPayload: 524288, perMessageDeflate: false
    });
  }
  local(id: string) {
    const p = this.locals.get(id);
    if (!p) throw Error('ONLY_ON_BOUND_DEVICE');
    if (!p.available) throw Error('WORKSPACE_ROOT_CHANGED');
    return p;
  }
  setMode(p: any, mode: string) {
    if (this.modes && !this.modes.includes(mode)) throw Error('UNSUPPORTED_DEVICE_PERMISSION');
    if (p.agent.grant.mode !== mode) invalidateProjectDiscoveryCache(p.path);
    if (p.agent.grant.mode !== mode) p.agent.control('setMode', { requestId: randomUUID(), expectedVersion: p.agent.grant.grantVersion, mode });
    return { mode: p.agent.grant.mode };
  }
  reviewList(workspaceId: string) {
    const p = this.locals.get(workspaceId);
    if (!p) throw Error('ONLY_ON_BOUND_DEVICE');
    const ops = p.agent.journal.all('ops').filter((o: any) => o.state === 'unknown');
    const revoked = Boolean(p.agent.grant.revoked);
    return {
      workspaceId,
      revoked,
      items: ops.map((op: any) => {
        const base = {
          operationId: op.operationId, taskId: op.taskId, state: op.state, reason: op.reason, starts: op.starts,
          kind: op.request?.kind, tool: op.request?.args?.tool ?? op.request?.kind,
          args: op.request?.args?.arguments ?? op.request?.args ?? {},
        };
        if (!revoked) return { ...base, needsRevoke: true };
        try {
          const preview = p.agent.reviewPreview(op.operationId);
          return { ...base, needsRevoke: false, expectedDigest: preview.expectedDigest, instruction: preview.instruction };
        } catch (err: any) {
          return { ...base, needsRevoke: false, error: err.code ?? err.message };
        }
      }),
    };
  }
  reviewSubmit(params) {
    const p = this.locals.get(params.workspaceId);
    if (!p) throw Error('ONLY_ON_BOUND_DEVICE');
    return p.agent.control('reviewUnknown', {
      requestId: params.requestId,
      operationId: params.operationId,
      expectedDigest: params.expectedDigest,
      disposition: 'acknowledge_unknown',
      note: params.note,
    });
  }
  closeStream() {
    if (this.streamIdleTimer) { clearTimeout(this.streamIdleTimer); this.streamIdleTimer = null; }
    const req = this.streamReq;
    this.streamReq = null;
    this.streamSessionId = null;
    this.streamLastDataAt = 0;
    this.dropActiveStream = null;
    if (req) { try { req.destroy(); } catch {} }
  }
  subscribe(sessionId, afterSeq = 0) {
    this.closeStream();
    if (!this.signed || !this.onStream) return { ok: false };
    let gotResponse = false;
    let dropped = false;
    const dropStream = (reason) => {
      if (dropped) return;
      dropped = true;
      if (this.streamIdleTimer) { clearTimeout(this.streamIdleTimer); this.streamIdleTimer = null; }
      if (this.streamReq !== req) return;
      this.streamReq = null;
      this.streamSessionId = null;
      this.streamLastDataAt = 0;
      this.dropActiveStream = null;
      try { req.destroy(); } catch {}
      try { this.onStream?.({ type: 'stream_closed', payload: { sessionId, reason } }); } catch {}
    };
    const resetIdle = () => {
      if (this.streamReq !== req) return;
      if (this.streamIdleTimer) clearTimeout(this.streamIdleTimer);
      this.streamIdleTimer = setTimeout(() => dropStream('idle_timeout'), this.timing.streamIdleMs);
      this.streamIdleTimer.unref?.();
    };
    const req = https.request(new URL(`/api/sessions/${sessionId}/stream?afterSeq=${afterSeq}`, this.cfg.url), {
      ...this.tls, method: 'GET', headers: {
        'User-Agent': 'Telra/1',
        'Accept': 'text/event-stream',
        Authorization: 'Bearer ' + this.signed.token,
      },
    }, res => {
      gotResponse = true;
      if (this.streamReq !== req) { res.resume(); return; }
      if (res.statusCode !== 200) { res.resume(); dropStream('http_' + res.statusCode); return; }
      this.streamLastDataAt = Date.now();
      resetIdle();
      res.socket?.setKeepAlive?.(true, 15000);
      try { this.onStream?.({ type: 'stream_open', payload: { sessionId } }); } catch {}
      let buffer = '', eventName = 'message';
      res.setEncoding('utf8');
      res.on('data', chunk => {
        if (this.streamReq !== req) return;
        this.streamLastDataAt = Date.now();
        resetIdle();
        buffer += chunk;
        if (buffer.length > 512 * 1024) { dropStream('buffer_overflow'); return; }
        let idx;
        while (this.streamReq === req && (idx = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          eventName = 'message';
          const dataLines: string[] = [];
          for (const line of block.split(/\r?\n/)) {
            if (line.startsWith('event:')) eventName = line.slice(6).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
          }
          if (dataLines.length) {
            try { this.onStream({ type: eventName, payload: JSON.parse(dataLines.join('\n')) }); } catch {}
          }
        }
      });
      res.on('end', () => dropStream('end'));
      res.on('error', () => dropStream('response_error'));
      res.on('close', () => dropStream('close'));
    });
    req.on('socket', sock => sock?.setKeepAlive?.(true, 15000));
    req.on('error', () => dropStream('request_error'));
    req.on('close', () => { if (!gotResponse) dropStream('request_closed'); });
    this.streamReq = req;
    this.streamSessionId = sessionId;
    this.streamLastDataAt = Date.now();
    this.dropActiveStream = dropStream;
    resetIdle();
    req.end();
    return { ok: true };
  }
  authenticate(input: any, _overrideUrl?: any): Promise<any> { return this.api('POST', '/api/auth/login', input); }
  attachProjects(signed: any, freshLogin: boolean) {
    for (const root of this.profile.projects) {
      const mapped = signed.projects.find((w: any) => w.localId === root.localId && w.deviceId === signed.deviceId);
      // A directory can be pinned locally before the server acknowledges registration.
      if (!mapped && this.cfg.workspacePicker) continue;
      if (!mapped) throw Error('WORKSPACE_BINDING_MISMATCH');
      this.attachProject(signed, root, mapped, freshLogin);
    }
  }
  attachProject(signed: any, root: any, mapped: any, freshLogin: boolean) {
    let available = false;
    try { available = this.verifyAndMigrateRoot(root); }
    catch (error) { if (!this.cfg.workspacePicker) throw error; }
    if (!available && !this.cfg.workspacePicker) throw Error('WORKSPACE_ROOT_CHANGED');
    const stateDir = join(this.cfg.stateDir, mapped.id);
    const store = new Journal(join(stateDir, 'journal.sqlite'));
    try {
      const grant = grantFor({ deviceId: signed.deviceId, accountId: String(signed.user.id), workspaceId: mapped.id }, 'revoked', 1);
      const workspaceCtx = { workspaceId: mapped.id, localId: root.localId, workspaceRoot: root.path };
      const launch = this.launcher({ workspaceRoot: root.path, rootIdentity: root.inode, stateDir, guardedFiles: true, workspaceId: mapped.id, localId: root.localId });
      const canScan = (): boolean => {
        const current = this.locals.get(mapped.id);
        if (!current?.available || current.agent !== agent || current.agent.grant.revoked) return false;
        try { return this.identifyRoot(root.path) === root.inode; }
        catch { return false; }
      };
      const agent: LocalAgent = new LocalAgent(store, grant, {
        stateDir,
        maxChildren: 1,
        workspace: {
          label: root.label,
          reliability: true,
          sandbox: this.sandbox,
          ...(this.getSandbox ? { getSandbox: () => {
            if (!this.locals.get(mapped.id)?.available) return { supportedTools: [] };
            const discovered = scheduleProjectDiscovery(root.path, canScan, () => agent.emit('changed'));
            return this.getSandbox({ ...workspaceCtx, discovered });
          } } : {}),
          ...(this.onGrantChange ? { onGrantChange: (g: any) => this.onGrantChange(g, stateDir) } : {}),
          onClose: () => {
            invalidateProjectDiscoveryCache(root.path);
            return this.onClose?.(stateDir);
          },
        },
        launcher: (op: any, g: any) => { if (this.identifyRoot(root.path) !== root.inode) throw Error('WORKSPACE_ROOT_CHANGED'); return launch(op, g); },
      });
      const local: any = { agent, store, id: mapped.id, localId: root.localId, path: root.path, inode: root.inode, label: root.label, stateDir, available };
      if (freshLogin) this.setMode(local, 'revoked');
      this.locals.set(mapped.id, local);
      agent.on('changed', () => local.rpc?.notify('changed', {}));
      return local;
    } catch (error) { store.close(); throw error; }
  }
  remembered() {
    if (this.saved === undefined) this.saved = this.loginFile.load();
    return this.saved;
  }
  async login(p) {
    if (this.signed || this.remembered()) throw Error('SIGN_OUT_FIRST');
    const authInput = {
      username: p.username,
      password: p.password,
      installation: this.profile.secret,
      name: this.cfg.name,
      projects: this.profile.projects.map(({ localId, label }) => ({ localId, label })),
    };
    const signed = await this.authenticate(authInput, p.serverUrl);
    this.signed = signed;
    try {
      this.attachProjects(signed, true);
      this.saved = this.loginFile.save({ ...signed, ...(this.serverUrl ? { serverUrl: this.serverUrl } : {}) });
      this.connect(signed);
      return { user: signed.user, deviceId: signed.deviceId, ...(this.serverUrl ? { serverUrl: this.serverUrl } : {}) };
    } catch (error) { await this.signout(); throw error; }
  }
  async fetchStateWithEtag(token, useApi = false) {
    const cache = this.stateEtagCache;
    const canUseCache = Boolean(cache && cache.url === this.cfg.url && cache.token === token && cache.etag && cache.data);
    const reqOpts = { ...(canUseCache ? { ifNoneMatch: cache.etag } : {}), returnMeta: true };
    const res = useApi
      ? await this.api('GET', '/api/state', undefined, reqOpts)
      : await request(this.cfg.url, this.tls, 'GET', '/api/state', undefined, token, reqOpts);
    if (!res || typeof res !== 'object' || !('notModified' in res)) {
      return res;
    }
    if (res.notModified && canUseCache) {
      return structuredClone(cache.data);
    }
    if (res.etag && res.data) {
      this.stateEtagCache = { url: this.cfg.url, token, etag: res.etag, data: res.data };
    }
    return structuredClone(res.data);
  }
  verifiedState(saved) {
    return this.fetchStateWithEtag(saved.token, false);
  }
  currentState() { return this.fetchStateWithEtag(this.signed?.token, true); }
  async restore() {
    const signedOut = () => ({ user: null, localName: this.cfg.name, ...(this.serverUrl ? { serverUrl: this.serverUrl } : {}) });
    const pending = () => ({ ...signedOut(), restoring: true, connectionError: this.restoreIssue });
    if (Date.now() < this.nextRestore) return pending();
    try {
      const saved = this.remembered();
      if (!saved) return signedOut();
      const state = await this.verifiedState(saved);
      if (state.deviceId !== saved.deviceId || state.user.id !== saved.userId) throw Error('LOGIN_BINDING_MISMATCH');
      const signed = { token: saved.token, deviceId: state.deviceId, user: state.user, projects: state.projects };
      this.attachProjects(signed, false);
      this.signed = signed;
      this.connect(signed);
      return this.localState(state);
    } catch (error: any) {
      if (['LOGIN_REQUIRED', 'DEVICE_DISABLED', 'LOGIN_BINDING_MISMATCH'].includes(error.message)) {
        await this.signout(false);
        return signedOut();
      }
      await this.disconnect(false);
      // A failed transport or an unavailable key store leaves the saved login intact.
      this.nextRestore = Date.now() + 5000;
      this.restoreIssue = error.stage;
      return pending();
    }
  }
  connect(signed: any) {
    if (this.signed !== signed || this.presence) return;
    clearTimeout(this.retry);
    this.retry = null;
    const ws = this.ws('/ws/device'); this.presence = ws; ws.on('error', () => {});
    let lastActivity = Date.now();
    let stableTimer: ReturnType<typeof setTimeout> | null = null;
    const touch = () => {
      lastActivity = Date.now();
      if (this.presence === ws) this.presenceLastActivity = lastActivity;
    };
    this.presenceLastActivity = lastActivity;
    ws.on('ping', () => { touch(); this.deviceRetryAttempt = 0; });
    ws.on('pong', () => { touch(); this.deviceRetryAttempt = 0; });
    const pingTimer = setInterval(() => {
      if (this.presence !== ws) return;
      if (ws.readyState === WebSocket.OPEN) {
        try { ws.ping(); } catch {}
      }
    }, this.timing.wsPingIntervalMs);
    pingTimer.unref?.();
    const watchdog = setInterval(() => {
      if (Date.now() - lastActivity > this.timing.deviceWatchdogMs) ws.terminate();
    }, this.timing.watchdogTickMs);
    watchdog.unref?.();
    ws.once('open', () => {
      if (this.presence !== ws) { ws.terminate(); return; }
      touch();
      this.presenceOpenedAt = Date.now();
      this.serverOfflineSince = 0;
      ws._socket?.setKeepAlive?.(true, 15000);
      stableTimer = setTimeout(() => { if (this.presence === ws) this.deviceRetryAttempt = 0; }, 5000);
      stableTimer.unref?.();
      for (const p of this.locals.values()) this.connectProject(signed, ws, p);
    });
    ws.once('close', () => {
      clearInterval(pingTimer);
      clearInterval(watchdog);
      if (stableTimer) { clearTimeout(stableTimer); stableTimer = null; }
      if (this.presenceProbeTimer) { clearTimeout(this.presenceProbeTimer); this.presenceProbeTimer = null; }
      if (this.presence !== ws) return;
      this.presence = null;
      this.presenceOpenedAt = 0;
      this.serverOfflineSince = 0;
      for (const p of this.locals.values()) {
        clearTimeout(p.retry); p.retry = null;
        if (p.probeTimer) { clearTimeout(p.probeTimer); p.probeTimer = null; }
        p.rpc?.close();
      }
      const delayMs = backoffDelay(this.deviceRetryAttempt++, this.timing.deviceRetryBaseMs, this.timing.retryMaxMs);
      if (this.signed === signed) { this.retry = setTimeout(() => this.connect(signed), delayMs); this.retry.unref?.(); }
    });
    ws.once('unexpected-response', (_req, res) => {
      res.resume(); ws.terminate();
      if ((res.statusCode === 401 || res.statusCode === 403) && this.signed === signed) {
        this.api('GET', '/api/state').catch(e => {
          if (e.message === 'LOGIN_REQUIRED' && this.signed === signed) this.expired(signed);
        });
      }
    });
  }
  connectProject(signed, presence, p) {
    if (!p.available || this.signed !== signed || this.presence !== presence || presence?.readyState !== WebSocket.OPEN) return;
    if (p.rpc && p.rpc.ws.readyState < WebSocket.CLOSING) return;
    clearTimeout(p.retry);
    p.retry = null;
    if (p.probeTimer) { clearTimeout(p.probeTimer); p.probeTimer = null; }
    const ws = this.ws('/ws/projects/' + p.id);
    const rpc = new Rpc(ws, (m, params, frame) => {
      if (this.signed !== signed || this.presence !== presence || p.rpc !== rpc) throw Error('STALE_CONNECTION');
      return p.agent.handle(m, params, frame.epoch);
    });
    p.rpc = rpc;
    p.notReadySince = 0;
    p.rpcStartedAt = Date.now();
    let lastActivity = Date.now();
    const touch = () => {
      lastActivity = Date.now();
      if (p.rpc === rpc) p.lastActivity = lastActivity;
    };
    p.lastActivity = lastActivity;
    ws.on('message', touch);
    ws.on('ping', touch);
    ws.on('pong', touch);
    const pingTimer = setInterval(() => {
      if (p.rpc !== rpc) return;
      if (ws.readyState === WebSocket.OPEN) {
        try { ws.ping(); } catch {}
      }
    }, this.timing.wsPingIntervalMs);
    pingTimer.unref?.();
    const watchdog = setInterval(() => {
      if (Date.now() - lastActivity > this.timing.projectWatchdogMs) rpc.close();
    }, this.timing.watchdogTickMs);
    watchdog.unref?.();
    ws.once('open', async () => {
      if (p.rpc !== rpc || this.signed !== signed || this.presence !== presence) { rpc.close(); return; }
      touch();
      ws._socket?.setKeepAlive?.(true, 15000);
      try {
        const hello = await rpc.request('hello', { deviceId: signed.deviceId, instanceId: p.agent.instanceId, capabilities: CAPABILITIES });
        if (p.rpc !== rpc || this.signed !== signed || this.presence !== presence) { rpc.close(); return; }
        p.agent.attach(hello.connectionEpoch); rpc.epoch = hello.connectionEpoch; await rpc.request('ready', {});
        if (p.rpc === rpc) p.retryAttempt = 0;
      } catch { rpc.close(); }
    });
    rpc.once('closed', () => {
      clearInterval(pingTimer);
      clearInterval(watchdog);
      if (p.probeTimer) { clearTimeout(p.probeTimer); p.probeTimer = null; }
      if (p.rpc !== rpc) return;
      p.rpc = null;
      if (this.signed === signed && this.presence === presence) {
        const delayMs = backoffDelay(p.retryAttempt ?? 0, this.timing.projectRetryBaseMs, this.timing.retryMaxMs);
        p.retryAttempt = (p.retryAttempt ?? 0) + 1;
        p.retry = setTimeout(() => this.connectProject(signed, presence, p), delayMs);
        p.retry.unref?.();
      }
    });
  }
  probeConnections(): any {
    if (!this.signed) { this.nextRestore = 0; return { ok: true, probed: false }; }
    this.deviceRetryAttempt = 0;
    this.serverOfflineSince = 0;
    if (!this.presence || this.presence.readyState >= WebSocket.CLOSING) {
      clearTimeout(this.retry); this.retry = null;
      if (this.presence) { try { this.presence.terminate(); } catch {} }
      this.connect(this.signed);
    } else if (this.presence.readyState === WebSocket.OPEN) {
      const ws = this.presence;
      const before = this.presenceLastActivity;
      try { ws.ping(); } catch {}
      if (this.presenceProbeTimer) clearTimeout(this.presenceProbeTimer);
      this.presenceProbeTimer = setTimeout(() => {
        this.presenceProbeTimer = null;
        if (this.presence === ws && ws.readyState === WebSocket.OPEN && this.presenceLastActivity === before) ws.terminate();
      }, this.timing.probeTimeoutMs);
      this.presenceProbeTimer.unref?.();
    }
    for (const p of this.locals.values()) {
      p.retryAttempt = 0;
      p.notReadySince = 0;
      if (!p.available) continue;
      if (this.presence?.readyState === WebSocket.OPEN) {
        if (!p.rpc) {
          this.connectProject(this.signed, this.presence, p);
        } else if (p.rpc.ws.readyState >= WebSocket.CLOSING) {
          p.rpc.close();
        } else if (p.rpc.ws.readyState === WebSocket.OPEN) {
          const rpc = p.rpc;
          const before = p.lastActivity;
          try { rpc.ws.ping(); } catch {}
          if (p.probeTimer) clearTimeout(p.probeTimer);
          p.probeTimer = setTimeout(() => {
            p.probeTimer = null;
            if (p.rpc === rpc && rpc.ws.readyState === WebSocket.OPEN && p.lastActivity === before) rpc.close();
          }, this.timing.probeTimeoutMs);
          p.probeTimer.unref?.();
        }
      }
    }
    if (this.streamReq && Date.now() - this.streamLastDataAt > Math.min(20000, this.timing.streamIdleMs)) {
      this.dropActiveStream?.('system_resume');
    }
    return { ok: true, probed: true };
  }
  async disconnect(revoke) {
    this.closeStream();
    this.stateEtagCache = null;
    this.signed = null; clearTimeout(this.retry); this.retry = null;
    if (this.presenceProbeTimer) { clearTimeout(this.presenceProbeTimer); this.presenceProbeTimer = null; }
    this.presenceOpenedAt = 0; this.serverOfflineSince = 0; this.deviceRetryAttempt = 0;
    const presence = this.presence; this.presence = null; presence?.terminate();
    for (const p of this.locals.values()) {
      clearTimeout(p.retry); p.retry = null;
      if (p.probeTimer) { clearTimeout(p.probeTimer); p.probeTimer = null; }
      p.rpc?.close();
      if (revoke) this.setMode(p, 'revoked');
      await p.agent.close(); p.store.close();
    }
    this.locals.clear();
  }
  remoteLogout(signed) {
    return request(this.cfg.url, this.tls, 'POST', '/api/auth/logout', {}, signed.token);
  }
  async signout(notify = true) {
    let signed = this.signed ?? this.saved;
    if (notify && signed === undefined) {
      try { signed = this.remembered(); } catch {}
    }
    this.saved = null; this.nextRestore = 0; this.restoreIssue = undefined;
    try { this.loginFile.clear(); }
    finally {
      try { await this.disconnect(true); }
      finally { if (notify && signed) await this.remoteLogout(signed).catch(() => {}); }
    }
  }
  suspend() {
    return this.enqueue(() => this.disconnect(false));
  }
  expired(signed: any) {
    this.queue = this.queue.catch(() => {}).then(async () => { if (this.signed === signed) await this.signout(false); });
    this.queue.catch(() => {});
  }
  async uploadAttachmentBytes(sessionId, name, mime, bytes) {
    if (!bytes.length || bytes.length > 20 * 1024 * 1024) throw Error('BODY_LIMIT');
    return uploadBinary(this.cfg.url, this.tls, `/api/sessions/${sessionId}/attachments`, bytes, name, mime, this.signed.token);
  }
  async act(method: string, p: any = {}) {
    if (method === 'browserStatus') return this.browserManager ? this.browserManager.uiStatus() : { supported: false };
    if (method === 'browserUpdateSettings') {
      if (!this.browserManager) throw Error('BROWSER_NOT_AVAILABLE');
      this.browserManager.updateSettings(p);
      return this.browserManager.uiStatus();
    }
    if (method === 'browserShowBuiltin') {
      if (!this.browserManager) throw Error('BROWSER_NOT_AVAILABLE');
      return this.browserManager.showBuiltinWindow();
    }
    if (method === 'browserHideBuiltin') {
      if (!this.browserManager) throw Error('BROWSER_NOT_AVAILABLE');
      return this.browserManager.hideBuiltinWindow();
    }
    if (method === 'browserResetBuiltin') {
      if (!this.browserManager) throw Error('BROWSER_NOT_AVAILABLE');
      return this.browserManager.resetBuiltinBrowser();
    }
    if (method === 'pluginsStatus') return this.pluginManager ? this.pluginManager.uiStatus() : { supported: false };
    if (method === 'pluginsSave') {
      if (!this.pluginManager) throw Error('PLUGINS_NOT_AVAILABLE');
      return this.pluginManager.savePlugin(p.plugin);
    }
    if (method === 'pluginsImportJson') {
      if (!this.pluginManager) throw Error('PLUGINS_NOT_AVAILABLE');
      return this.pluginManager.importJson(p.json, p.name);
    }
    if (method === 'pluginsOAuthStart') {
      if (!this.pluginManager) throw Error('PLUGINS_NOT_AVAILABLE');
      return this.pluginManager.startOAuthSignIn(p.pluginId);
    }
    if (method === 'pluginsOAuthSignOut') {
      if (!this.pluginManager) throw Error('PLUGINS_NOT_AVAILABLE');
      return this.pluginManager.signOutOAuth(p.pluginId);
    }
    if (method === 'pluginsSetWorkspaceScope') {
      if (!this.pluginManager) throw Error('PLUGINS_NOT_AVAILABLE');
      return this.pluginManager.setWorkspaceScope(p.pluginId, p.workspaceScope, p.workspaceIds ?? []);
    }
    if (method === 'pluginsImportProjectMcp') {
      if (!this.pluginManager) throw Error('PLUGINS_NOT_AVAILABLE');
      const local = this.local(p.workspaceId);
      if (local.agent.grant.revoked) throw Error('LOCAL_PERMISSION_REQUIRED');
      if (this.identifyRoot(local.path) !== local.inode) throw Error('WORKSPACE_ROOT_CHANGED');
      const entries = readProjectMcpConfigForImport(local.path, {
        serverName: p.serverName ?? null,
        sourceFile: p.sourceFile ?? null,
      });
      if (!Object.keys(entries).length) throw Error('PROJECT_MCP_NOT_FOUND');
      return this.pluginManager.importJson(JSON.stringify({ mcpServers: entries }), undefined, local.id);
    }
    if (method === 'pluginsInstallPreset') {
      if (!this.pluginManager) throw Error('PLUGINS_NOT_AVAILABLE');
      return this.pluginManager.installPreset(p.presetId);
    }
    if (method === 'pluginsSetEnabled') {
      if (!this.pluginManager) throw Error('PLUGINS_NOT_AVAILABLE');
      return this.pluginManager.setEnabled(p.pluginId, p.enabled);
    }
    if (method === 'pluginsTest') {
      if (!this.pluginManager) throw Error('PLUGINS_NOT_AVAILABLE');
      return this.pluginManager.testPlugin(p.pluginId);
    }
    if (method === 'pluginsSetToolEnabled') {
      if (!this.pluginManager) throw Error('PLUGINS_NOT_AVAILABLE');
      return this.pluginManager.setToolEnabled(p.pluginId, p.toolName, p.enabled);
    }
    if (method === 'pluginsDelete') {
      if (!this.pluginManager) throw Error('PLUGINS_NOT_AVAILABLE');
      return this.pluginManager.deletePlugin(p.pluginId);
    }
    if (method === 'pluginsDisableAll') {
      if (!this.pluginManager) throw Error('PLUGINS_NOT_AVAILABLE');
      return this.pluginManager.disableAll();
    }
    if (method === 'pluginsLogs') {
      if (!this.pluginManager) throw Error('PLUGINS_NOT_AVAILABLE');
      return this.pluginManager.getLogs(p.pluginId);
    }
    if (method === 'pluginsSearchRegistry') {
      if (!this.pluginManager) throw Error('PLUGINS_NOT_AVAILABLE');
      return this.pluginManager.searchRegistry(p.query || '');
    }
    if (method === 'login') return this.login(p);
    if (method === 'logout') { await this.signout(); return { ok: true }; }
    if (method === 'reconnect') return this.probeConnections();
    if (!this.signed) { if (method === 'state') return this.restore(); throw Error('LOGIN_REQUIRED'); }
    if (method === 'registerWorkspace' && this.cfg.workspacePicker) return (this as any).registerWorkspace(p.path);
    if (method === 'removeWorkspace' && this.cfg.workspacePicker) return (this as any).removeWorkspace(p.workspaceId);
    if (method === 'changePassword') return this.api('POST', '/api/auth/password', p);
    if (method === 'permission') return this.setMode(this.local(p.workspaceId), p.mode);
    if (method === 'reviewList') return this.reviewList(p.workspaceId);
    if (method === 'reviewSubmit') return this.reviewSubmit(p);
    if (method === 'subscribe') return this.subscribe(p.sessionId, p.afterSeq);
    if (method === 'unsubscribe') { this.closeStream(); return { ok: true }; }
    if (method === 'state') {
      try { return this.localState(await this.currentState()); }
      catch (error: any) {
        if (!['LOGIN_REQUIRED', 'DEVICE_DISABLED', 'LOGIN_BINDING_MISMATCH'].includes(error.message)) throw error;
        await this.signout(false);
        return { user: null, localName: this.cfg.name };
      }
    }
    if (method === 'quota') return this.api('GET', '/api/quota' + (p.refresh ? '?refresh=1' : ''));
    if (method === 'memoriesList') {
      const q = new URLSearchParams({ scope: p.scope, ...(p.workspaceId ? { workspaceId: p.workspaceId } : {}) });
      return this.api('GET', '/api/memories?' + q.toString());
    }
    if (method === 'memoriesSave') {
      return this.api('PUT', '/api/memories', {
        scope: p.scope,
        ...(p.workspaceId ? { workspaceId: p.workspaceId } : {}),
        key: p.key,
        content: p.content,
      });
    }
    if (method === 'memoriesDelete') {
      const q = new URLSearchParams({ scope: p.scope, key: p.key, ...(p.workspaceId ? { workspaceId: p.workspaceId } : {}) });
      return this.api('DELETE', '/api/memories?' + q.toString());
    }
    if (method === 'memoriesClear') {
      const q = new URLSearchParams({ scope: p.scope, all: '1', ...(p.workspaceId ? { workspaceId: p.workspaceId } : {}) });
      return this.api('DELETE', '/api/memories?' + q.toString());
    }
    if (method === 'admin') return this.api('GET', '/api/admin/devices');
    if (method === 'disable') return this.api('POST', '/api/admin/devices/' + p.id, { disabled: p.disabled });
    if (method === 'deleteDevice') return this.api('DELETE', '/api/admin/devices/' + p.id);
    if (method === 'pruneDevices') return this.api('POST', '/api/admin/devices/prune', {});
    if (method === 'adminUsers') return this.api('GET', '/api/admin/users');
    if (method === 'adminUsage') {
      const q = new URLSearchParams();
      if (p.range) q.set('range', p.range);
      if (p.refreshQuota) q.set('refreshQuota', '1');
      return this.api('GET', '/api/admin/usage' + (q.toString() ? '?' + q.toString() : ''));
    }
    if (method === 'createUser') return this.api('POST', '/api/admin/users', p);
    if (method === 'resetUserPassword') return this.api('POST', '/api/admin/users/' + p.userId + '/password', { password: p.password });
    if (method === 'setUserAdmin') return this.api('POST', '/api/admin/users/' + p.userId + '/role', { isAdmin: p.isAdmin });
    if (method === 'deleteUser') return this.api('DELETE', '/api/admin/users/' + p.userId);
    if (method === 'create') { if (this.locals.has(p.workspaceId)) this.local(p.workspaceId); return this.api('POST', '/api/sessions', p); }
    if (method === 'workspaceInspect') {
      const payload: Record<string, any> = { action: p.action };
      if ('path' in p) payload.path = p.path;
      if ('query' in p) payload.query = p.query;
      if ('depth' in p) payload.depth = p.depth;
      if ('offset' in p) payload.offset = p.offset;
      if ('length' in p) payload.length = p.length;
      if ('staged' in p) payload.staged = p.staged;
      return this.api('POST', '/api/workspaces/' + p.workspaceId + '/inspect', payload);
    }
    const base = '/api/sessions/' + p.sessionId;
    if (method === 'renameSession') return this.api('PATCH', base, { title: p.title });
    if (method === 'deleteSession') return this.api('DELETE', base);
    if (method === 'setSessionOptions') {
      const options: Record<string, any> = {};
      if ('agent' in p) options.agent = p.agent;
      if ('model' in p) options.model = p.model;
      if ('effort' in p) options.effort = p.effort;
      if ('autonomous' in p) options.autonomous = p.autonomous;
      return this.api('PATCH', base, { options });
    }
    if (method === 'history') return this.api('GET', base + '/events?afterSeq=' + p.afterSeq);
    if (method === 'historyBefore') return this.api('GET', base + '/events?beforeSeq=' + p.beforeSeq);
    if (method === 'send') return this.api('POST', base + '/messages', {
      requestId: p.requestId, text: p.text,
      ...(p.attachments?.length ? { attachments: p.attachments } : {}),
      ...(p.localFiles?.length ? { localFiles: p.localFiles } : {}),
      ...(p.mode ? { mode: p.mode } : {}),
    });
    if (method === 'stop') return this.api('POST', base + '/stop', { requestId: p.requestId, turnId: p.turnId });
    if (method === 'removeQueuedMessage') return this.api('DELETE', base + '/queue/' + p.queueId);
    if (method === 'flushQueuedMessages') return this.api('POST', base + '/queue/flush', {});
    if (method === 'steerQueuedMessage') return this.api('POST', base + '/queue/' + p.queueId + '/steer', {});
    if (method === 'answerQuestion') {
      return this.api('POST', base + '/answer', {
        requestId: p.requestId,
        questionId: p.questionId,
        ...(p.answers !== undefined ? { answers: p.answers } : {}),
        ...(p.skipped !== undefined ? { skipped: p.skipped } : {}),
      });
    }
    if (method === 'compactSession') return this.api('POST', base + '/compact', {});
    if (method === 'uploadAttachment') {
      const bytes = Buffer.from(p.dataBase64, 'base64');
      return this.uploadAttachmentBytes(p.sessionId, p.name, p.mime, bytes);
    }
    if (method === 'fetchAttachment') {
      const res = await downloadBinary(this.cfg.url, this.tls, `${base}/attachments/${p.attachmentId}`, this.signed.token);
      return { id: p.attachmentId, name: res.name || 'attachment', mime: res.mime, size: res.size, dataBase64: res.bytes.toString('base64') };
    }
    if (method === 'fetchWorkspaceImage') {
      const q = new URLSearchParams({ path: p.path });
      const res = await downloadBinary(this.cfg.url, this.tls, `${base}/workspace-image?${q.toString()}`, this.signed.token);
      return { path: p.path, name: res.name || basename(p.path), mime: res.mime, size: res.size, dataBase64: res.bytes.toString('base64') };
    }
    if (method === 'uploadAttachmentFile') {
      const st = statSync(p.path);
      if (!st.isFile() || st.size <= 0 || st.size > 20 * 1024 * 1024) throw Error('BODY_LIMIT');
      const name = basename(p.path);
      const mime = MIME_BY_EXT[extname(name).toLowerCase()] ?? 'application/octet-stream';
      return this.uploadAttachmentBytes(p.sessionId, name, mime, readFileSync(p.path));
    }
    throw Error('INVALID_FIELDS');
  }
  localState(state) {
    if (this.signed && Array.isArray(state.devices)) {
      const selfDevice = state.devices.find(d => d.id === state.deviceId);
      if (selfDevice?.online) {
        this.serverOfflineSince = 0;
      } else if (selfDevice && !selfDevice.disabled) {
        if (!this.presence) {
          this.deviceRetryAttempt = 0;
          this.connect(this.signed);
        } else if (this.presence.readyState === WebSocket.OPEN && this.presenceOpenedAt &&
            Date.now() - this.presenceOpenedAt > this.timing.serverOfflineGraceMs) {
          this.serverOfflineSince ||= Date.now();
          if (Date.now() - this.serverOfflineSince > this.timing.serverOfflineGraceMs) {
            this.serverOfflineSince = 0;
            this.deviceRetryAttempt = 0;
            this.presence.terminate();
          }
        }
      }
    }
    for (const project of state.projects) {
      const local = this.locals.get(project.id);
      if (!local) {
        if (this.cfg.workspacePicker && state.deviceId === project.deviceId) { project.localUnavailable = true; project.ready = false; }
        continue;
      }
      project.localMode = local.agent.grant.mode;
      delete project.projectMcpConfigs;
      if (local.agent.grant.revoked) {
        delete project.projectSkills;
        delete project.plugins;
      } else if (this.pluginManager && local.available) {
        project.projectMcpConfigs = cachedProjectContext(local.path).mcpConfigs;
      }
      const localUnknown = local.agent.journal.all('ops').filter(o => o.state === 'unknown').length;
      project.unknownCount = Math.max(project.unknownCount ?? 0, localUnknown);
      if (this.modes) project.localModes = this.modes;
      if (this.cfg.workspacePicker) {
        project.localPath = local.path;
        project.canRemove = project.localPath.toLowerCase() !== this.cfg.projects[0]?.path.toLowerCase();
        if (!local.available) { project.localUnavailable = true; project.ready = false; }
      }
      if (local.available && this.signed && this.presence?.readyState === WebSocket.OPEN) {
        if (project.ready) {
          local.notReadySince = 0;
        } else {
          local.notReadySince ||= Date.now();
          const rpcAge = Date.now() - (local.rpcStartedAt ?? 0);
          if (Date.now() - local.notReadySince > this.timing.projectNotReadyMs && (!local.rpc || rpcAge > this.timing.projectNotReadyMs)) {
            local.notReadySince = Date.now();
            if (local.rpc) {
              local.retryAttempt = 0;
              local.rpc.close();
            }
            else this.connectProject(this.signed, this.presence, local);
          }
        }
      }
    }
    const localBgProcesses: any[] = [];
    let localRunningOps = 0;
    for (const local of this.locals.values()) {
      localRunningOps += local.agent?.children?.size ?? 0;
      if (this.getRunningBgProcesses && local.stateDir) {
        for (const proc of this.getRunningBgProcesses(local.stateDir)) {
          localBgProcesses.push({
            workspaceId: local.id,
            workspaceLabel: local.label || '',
            ...proc,
          });
        }
      }
    }
    return {
      ...state,
      localName: this.cfg.name,
      ...(this.serverUrl ? { serverUrl: this.serverUrl } : {}),
      ...(clientVersion ? { clientVersion } : {}),
      ...(this.cfg.workspacePicker ? { workspacePicker: true } : {}),
      ...(this.browserManager ? { localBrowser: this.browserManager.publicState() } : {}),
      ...(this.pluginManager ? { localPlugins: this.pluginManager.publicState() } : {}),
      ...(this.getRunningBgProcesses ? { localBgProcesses } : {}),
      ...(localRunningOps > 0 ? { localRunningOps } : {}),
    };
  }
  enqueue(work) {
    const result = this.queue.catch(() => {}).then(work);
    this.queue = result;
    return result;
  }
  control(method, p = {}) {
    contract.internalValidate(method, p);
    if (LOCAL_PLUGIN_METHODS.has(method) || (this.signed && CONCURRENT_READ_METHODS.has(method))) {
      return this.act(method, p);
    }
    return this.enqueue(() => this.act(method, p));
  }
}
