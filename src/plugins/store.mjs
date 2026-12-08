import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fail } from '../execution/protocol.mjs';

export const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/;
const VALID_TRANSPORTS = new Set(['stdio', 'http']);
const VALID_CATEGORIES = new Set(['browser', 'computer-use', 'general']);
const VALID_RISKS = new Set(['low', 'medium', 'high']);
const VALID_ACCESS = new Set(['full', 'read']);
export const MAX_PLUGINS = 32;

export function sanitizePluginId(raw, existingIds = new Set()) {
  let base = String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/[-_]+$/g, '')
    .slice(0, 20);
  if (!base) base = 'plugin';
  if (!existingIds.has(base) && PLUGIN_ID_RE.test(base)) return base;
  for (let i = 2; i < 99; i++) {
    const suffix = `-${i}`;
    const candidate = base.slice(0, 24 - suffix.length) + suffix;
    if (!existingIds.has(candidate) && PLUGIN_ID_RE.test(candidate)) return candidate;
  }
  return `p-${randomUUID().slice(0, 8)}`;
}

function normalizeStringMap(raw, { maxEntries = 32, maxKey = 128, maxVal = 4096 } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  const entries = Object.entries(raw);
  if (entries.length > maxEntries) fail('PLUGIN_CONFIG_TOO_LARGE');
  for (const [k, v] of entries) {
    const key = String(k || '').trim();
    if (!key || key.length > maxKey || /[\r\n\0]/.test(key)) fail('INVALID_PLUGIN_CONFIG');
    if (v === undefined || v === null) continue;
    const val = String(v);
    if (val.length > maxVal || /[\0]/.test(val)) fail('INVALID_PLUGIN_CONFIG');
    out[key] = val;
  }
  return out;
}

function normalizeHttpUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim() || raw.trim().length > 2048) fail('INVALID_PLUGIN_URL');
  let u;
  try { u = new URL(raw.trim()); } catch { fail('INVALID_PLUGIN_URL'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') fail('INVALID_PLUGIN_URL');
  return u.href;
}

export function normalizePluginConfig(input, existing = null) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('INVALID_PLUGIN_CONFIG');
  const rawId = input.id !== undefined ? String(input.id).trim().toLowerCase() : existing?.id;
  if (!rawId || !PLUGIN_ID_RE.test(rawId)) fail('INVALID_PLUGIN_ID');

  const transport = input.transport !== undefined
    ? String(input.transport).toLowerCase()
    : (existing?.transport ?? (input.url ? 'http' : 'stdio'));
  const normalizedTransport = transport === 'streamable-http' || transport === 'streamable_http' || transport === 'sse'
    ? 'http'
    : transport;
  if (!VALID_TRANSPORTS.has(normalizedTransport)) fail('INVALID_PLUGIN_TRANSPORT');

  const name = String(input.name ?? existing?.name ?? rawId).trim().slice(0, 64) || rawId;
  const description = String(input.description ?? existing?.description ?? '').trim().slice(0, 280);
  const category = VALID_CATEGORIES.has(input.category) ? input.category : (existing?.category ?? 'general');
  const risk = VALID_RISKS.has(input.risk) ? input.risk : (existing?.risk ?? (category === 'computer-use' ? 'high' : category === 'browser' ? 'medium' : 'low'));
  const access = VALID_ACCESS.has(input.access) ? input.access : (existing?.access ?? 'full');
  const enabled = typeof input.enabled === 'boolean' ? input.enabled : Boolean(existing?.enabled ?? false);
  const timeoutMs = input.timeoutMs !== undefined
    ? Math.min(120000, Math.max(5000, Math.round(Number(input.timeoutMs) || 60000)))
    : (existing?.timeoutMs ?? 60000);
  const setupHint = String(input.setupHint ?? existing?.setupHint ?? '').trim().slice(0, 600);
  const homepage = String(input.homepage ?? existing?.homepage ?? '').trim().slice(0, 400);
  const presetId = input.presetId !== undefined ? (input.presetId ? String(input.presetId).slice(0, 64) : null) : (existing?.presetId ?? null);

  let disabledTools = Array.isArray(input.disabledTools)
    ? input.disabledTools
    : (Array.isArray(existing?.disabledTools) ? existing.disabledTools : []);
  disabledTools = [...new Set(disabledTools.map(x => String(x || '').trim()).filter(x => x && x.length <= 128))].slice(0, 256);

  let command = '';
  let args = [];
  let cwd = '';
  let env = {};
  let url = '';
  let headers = {};

  if (normalizedTransport === 'stdio') {
    command = String(input.command ?? existing?.command ?? '').trim();
    if (!command || command.length > 512 || /[\r\n\0]/.test(command)) fail('INVALID_PLUGIN_COMMAND');
    const rawArgs = input.args !== undefined ? input.args : (existing?.args ?? []);
    if (!Array.isArray(rawArgs) || rawArgs.length > 64) fail('INVALID_PLUGIN_ARGS');
    args = rawArgs.map(a => {
      const s = String(a);
      if (s.length > 1024 || /[\r\n\0]/.test(s)) fail('INVALID_PLUGIN_ARGS');
      return s;
    });
    cwd = String(input.cwd ?? existing?.cwd ?? '').trim();
    if (cwd.length > 512 || /[\r\n\0]/.test(cwd)) fail('INVALID_PLUGIN_CONFIG');
    env = input.env !== undefined ? normalizeStringMap(input.env) : { ...(existing?.env ?? {}) };
  } else {
    url = normalizeHttpUrl(input.url ?? existing?.url ?? '');
    headers = input.headers !== undefined ? normalizeStringMap(input.headers) : { ...(existing?.headers ?? {}) };
  }

  const now = Date.now();
  return {
    id: rawId,
    name,
    description,
    category,
    risk,
    enabled,
    transport: normalizedTransport,
    command,
    args,
    cwd,
    env,
    url,
    headers,
    access,
    disabledTools,
    timeoutMs,
    setupHint,
    homepage,
    presetId,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
}

function inferCategoryAndRisk(id, entry) {
  const hay = `${id} ${entry.command || ''} ${(entry.args || []).join(' ')} ${entry.url || ''}`.toLowerCase();
  if (/computer-use|windows-mcp|macos-mcp|desktop-automation|pyautogui|nut\.js|xdotool|cua/.test(hay)) {
    return { category: 'computer-use', risk: 'high' };
  }
  if (/chrome-devtools|playwright|browsermcp|puppeteer|browser/.test(hay)) {
    return { category: 'browser', risk: 'medium' };
  }
  return { category: 'general', risk: 'low' };
}

export function parseMcpJsonImport(rawText, existingIds = new Set()) {
  if (typeof rawText !== 'string' || !rawText.trim() || rawText.length > 128 * 1024) {
    fail('INVALID_PLUGIN_JSON');
  }
  let parsed;
  try { parsed = JSON.parse(rawText); } catch { fail('INVALID_PLUGIN_JSON'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) fail('INVALID_PLUGIN_JSON');

  const used = new Set(existingIds);
  const candidates = [];

  const mapSource = parsed.mcpServers && typeof parsed.mcpServers === 'object' && !Array.isArray(parsed.mcpServers)
    ? parsed.mcpServers
    : (parsed.servers && typeof parsed.servers === 'object' && !Array.isArray(parsed.servers) ? parsed.servers : null);

  if (mapSource) {
    for (const [key, entry] of Object.entries(mapSource)) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const id = sanitizePluginId(key, used);
      used.add(id);
      const inferred = inferCategoryAndRisk(id, entry);
      const transport = entry.url || entry.serverUrl || entry.type === 'http' || entry.type === 'streamable-http' ? 'http' : 'stdio';
      candidates.push(normalizePluginConfig({
        id,
        name: String(entry.name || key).slice(0, 64),
        description: String(entry.description || '').slice(0, 280),
        category: entry.category || inferred.category,
        risk: entry.risk || inferred.risk,
        enabled: false,
        transport,
        ...(transport === 'stdio'
          ? { command: entry.command, args: Array.isArray(entry.args) ? entry.args : [], cwd: entry.cwd || '', env: entry.env || {} }
          : { url: entry.url || entry.serverUrl, headers: entry.headers || {} }),
      }));
    }
  } else if (parsed.command || parsed.url || parsed.serverUrl) {
    const id = sanitizePluginId(parsed.id || parsed.name || 'custom-mcp', used);
    const inferred = inferCategoryAndRisk(id, parsed);
    const transport = parsed.url || parsed.serverUrl ? 'http' : 'stdio';
    candidates.push(normalizePluginConfig({
      id,
      name: String(parsed.name || id).slice(0, 64),
      description: String(parsed.description || '').slice(0, 280),
      category: parsed.category || inferred.category,
      risk: parsed.risk || inferred.risk,
      enabled: false,
      transport,
      ...(transport === 'stdio'
        ? { command: parsed.command, args: Array.isArray(parsed.args) ? parsed.args : [], cwd: parsed.cwd || '', env: parsed.env || {} }
        : { url: parsed.url || parsed.serverUrl, headers: parsed.headers || {} }),
    }));
  }

  if (!candidates.length) fail('INVALID_PLUGIN_JSON');
  if (candidates.length > 16) fail('PLUGIN_LIMIT_EXCEEDED');
  return candidates;
}

export class PluginStore {
  constructor(stateDir, { secretProtection = null, onChange = null } = {}) {
    this.file = stateDir ? join(stateDir, 'plugins.json') : null;
    this.secretProtection = secretProtection;
    this.onChange = onChange;
    this.plugins = new Map();
    this.load();
  }

  sealSecrets(plugin) {
    const hasEnv = Object.keys(plugin.env || {}).length > 0;
    const hasHeaders = Object.keys(plugin.headers || {}).length > 0;
    if (!this.secretProtection || (!hasEnv && !hasHeaders)) {
      return plugin;
    }
    try {
      const payload = Buffer.from(JSON.stringify({ env: plugin.env || {}, headers: plugin.headers || {} }), 'utf8');
      const sealed = this.secretProtection.seal(payload).toString('base64');
      return { ...plugin, env: {}, headers: {}, sealedSecrets: sealed };
    } catch {
      return plugin;
    }
  }

  openSecrets(raw) {
    if (!raw || typeof raw !== 'object') return raw;
    if (!raw.sealedSecrets || !this.secretProtection) {
      const { sealedSecrets: _ignored, ...rest } = raw;
      return rest;
    }
    try {
      const opened = JSON.parse(this.secretProtection.open(Buffer.from(raw.sealedSecrets, 'base64')).toString('utf8'));
      const { sealedSecrets: _ignored, ...rest } = raw;
      return {
        ...rest,
        env: opened.env && typeof opened.env === 'object' ? opened.env : (rest.env || {}),
        headers: opened.headers && typeof opened.headers === 'object' ? opened.headers : (rest.headers || {}),
      };
    } catch {
      const { sealedSecrets: _ignored, ...rest } = raw;
      return rest;
    }
  }

  load() {
    this.plugins.clear();
    if (!this.file || !existsSync(this.file)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8'));
      const list = Array.isArray(parsed?.plugins) ? parsed.plugins : [];
      for (const raw of list.slice(0, MAX_PLUGINS)) {
        try {
          const restored = this.openSecrets(raw);
          const norm = normalizePluginConfig(restored);
          this.plugins.set(norm.id, norm);
        } catch {}
      }
    } catch {}
  }

  persist() {
    if (!this.file) return;
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const serialized = {
      version: 1,
      plugins: [...this.plugins.values()].map(p => this.sealSecrets(p)),
    };
    const tmp = `${this.file}.${randomUUID().slice(0, 8)}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(serialized, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      renameSync(tmp, this.file);
    } finally {
      rmSync(tmp, { force: true });
    }
  }

  list() {
    return [...this.plugins.values()].map(p => structuredClone(p));
  }

  get(id) {
    const hit = this.plugins.get(id);
    return hit ? structuredClone(hit) : null;
  }

  upsert(input) {
    const existing = input?.id ? this.plugins.get(String(input.id).trim().toLowerCase()) ?? null : null;
    if (!existing && this.plugins.size >= MAX_PLUGINS) fail('PLUGIN_LIMIT_EXCEEDED');
    const next = normalizePluginConfig(input, existing);
    this.plugins.set(next.id, next);
    this.persist();
    this.onChange?.(next, existing);
    return structuredClone(next);
  }

  patch(id, patchObj) {
    const existing = this.plugins.get(id);
    if (!existing) fail('PLUGIN_NOT_FOUND');
    const next = normalizePluginConfig({ ...existing, ...patchObj, id: existing.id }, existing);
    this.plugins.set(next.id, next);
    this.persist();
    this.onChange?.(next, existing);
    return structuredClone(next);
  }

  remove(id) {
    const existing = this.plugins.get(id);
    if (!existing) fail('PLUGIN_NOT_FOUND');
    this.plugins.delete(id);
    this.persist();
    this.onChange?.(null, existing);
    return structuredClone(existing);
  }

  disableAll() {
    let changed = false;
    for (const [id, p] of this.plugins.entries()) {
      if (p.enabled) {
        this.plugins.set(id, { ...p, enabled: false, updatedAt: Date.now() });
        changed = true;
      }
    }
    if (changed) {
      this.persist();
      this.onChange?.(null, null);
    }
    return changed;
  }
}
