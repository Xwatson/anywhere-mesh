import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fail } from '../execution/protocol.ts';
import type { PluginOAuthRecord } from './oauth.ts';

export const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/;
const VALID_TRANSPORTS = new Set(['stdio', 'http']);
const VALID_CATEGORIES = new Set(['browser', 'computer-use', 'general']);
const VALID_RISKS = new Set(['low', 'medium', 'high']);
const VALID_ACCESS = new Set(['full', 'read']);
const VALID_WORKSPACE_SCOPES = new Set(['all', 'only', 'except']);
export const MAX_PLUGINS = 32;

export type PluginWorkspaceScope = 'all' | 'only' | 'except';

export interface PluginConfig {
  id: string;
  name: string;
  description: string;
  category: 'browser' | 'computer-use' | 'general';
  risk: 'low' | 'medium' | 'high';
  enabled: boolean;
  transport: 'stdio' | 'http';
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  url: string;
  headers: Record<string, string>;
  access: 'full' | 'read';
  disabledTools: string[];
  workspaceScope: PluginWorkspaceScope;
  workspaceIds: string[];
  oauthClientId: string;
  oauth: PluginOAuthRecord | null;
  timeoutMs: number;
  setupHint: string;
  homepage: string;
  presetId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface SecretProtection {
  seal(buf: Buffer): Buffer;
  open(buf: Buffer): Buffer;
}

export function pluginKeyProtection(key: Buffer): SecretProtection {
  if (key.length !== 32) throw Error('INVALID_PLUGIN_KEY');
  return {
    seal(bytes) {
      const nonce = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, nonce);
      return Buffer.concat([nonce, cipher.update(bytes), cipher.final(), cipher.getAuthTag()]);
    },
    open(bytes) {
      const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
      decipher.setAuthTag(bytes.subarray(-16));
      return Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]);
    },
  };
}

export interface PluginStoreOptions {
  secretProtection?: SecretProtection | null;
  onChange?: ((next: PluginConfig | null, prev: PluginConfig | null) => void) | null;
}

export function sanitizePluginId(raw: unknown, existingIds: Set<string> = new Set()): string {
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

function normalizeStringMap(
  raw: unknown,
  { maxEntries = 32, maxKey = 128, maxVal = 4096 } = {},
): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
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

function normalizeHttpUrl(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim() || raw.trim().length > 2048) fail('INVALID_PLUGIN_URL');
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    fail('INVALID_PLUGIN_URL');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') fail('INVALID_PLUGIN_URL');
  return u.href;
}

export function normalizePluginConfig(input: any, existing: PluginConfig | null = null): PluginConfig {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('INVALID_PLUGIN_CONFIG');
  const rawId = input.id !== undefined ? String(input.id).trim().toLowerCase() : existing?.id;
  if (!rawId || !PLUGIN_ID_RE.test(rawId)) fail('INVALID_PLUGIN_ID');

  const transport =
    input.transport !== undefined
      ? String(input.transport).toLowerCase()
      : (existing?.transport ?? (input.url ? 'http' : 'stdio'));
  const normalizedTransport =
    transport === 'streamable-http' || transport === 'streamable_http' || transport === 'sse' ? 'http' : transport;
  if (!VALID_TRANSPORTS.has(normalizedTransport)) fail('INVALID_PLUGIN_TRANSPORT');

  const name = String(input.name ?? existing?.name ?? rawId).trim().slice(0, 64) || rawId;
  const description = String(input.description ?? existing?.description ?? '').trim().slice(0, 280);
  const category = (VALID_CATEGORIES.has(input.category) ? input.category : (existing?.category ?? 'general')) as PluginConfig['category'];
  const risk = (
    VALID_RISKS.has(input.risk)
      ? input.risk
      : (existing?.risk ?? (category === 'computer-use' ? 'high' : category === 'browser' ? 'medium' : 'low'))
  ) as PluginConfig['risk'];
  const access = (VALID_ACCESS.has(input.access) ? input.access : (existing?.access ?? 'full')) as PluginConfig['access'];
  const enabled = typeof input.enabled === 'boolean' ? input.enabled : Boolean(existing?.enabled ?? false);
  const timeoutMs =
    input.timeoutMs !== undefined
      ? Math.min(120000, Math.max(5000, Math.round(Number(input.timeoutMs) || 60000)))
      : (existing?.timeoutMs ?? 60000);
  const setupHint = String(input.setupHint ?? existing?.setupHint ?? '').trim().slice(0, 600);
  const homepage = String(input.homepage ?? existing?.homepage ?? '').trim().slice(0, 400);
  const presetId =
    input.presetId !== undefined ? (input.presetId ? String(input.presetId).slice(0, 64) : null) : (existing?.presetId ?? null);

  let disabledTools: string[] = Array.isArray(input.disabledTools)
    ? input.disabledTools
    : Array.isArray(existing?.disabledTools)
      ? existing.disabledTools
      : [];
  disabledTools = [
    ...new Set(disabledTools.map((x) => String(x || '').trim()).filter((x) => x && x.length <= 128)),
  ].slice(0, 256);

  const workspaceScope = (
    VALID_WORKSPACE_SCOPES.has(input.workspaceScope)
      ? input.workspaceScope
      : (existing?.workspaceScope ?? 'all')
  ) as PluginWorkspaceScope;

  let workspaceIds: string[] = Array.isArray(input.workspaceIds)
    ? input.workspaceIds
    : Array.isArray(existing?.workspaceIds)
      ? existing.workspaceIds
      : [];
  workspaceIds = [
    ...new Set(workspaceIds.map((x) => String(x || '').trim()).filter((x) => x && x.length <= 128 && !/[\r\n\0]/.test(x))),
  ].slice(0, 64);

  const oauthClientId =
    input.oauthClientId !== undefined
      ? String(input.oauthClientId || '').trim().slice(0, 256)
      : (existing?.oauthClientId ?? '');

  let oauth: PluginOAuthRecord | null = existing?.oauth ?? null;
  if (input.oauth === null) {
    oauth = null;
  } else if (input.oauth && typeof input.oauth === 'object' && typeof input.oauth.accessToken === 'string' && input.oauth.accessToken) {
    oauth = {
      accessToken: String(input.oauth.accessToken),
      ...(typeof input.oauth.refreshToken === 'string' && input.oauth.refreshToken ? { refreshToken: String(input.oauth.refreshToken) } : {}),
      ...(typeof input.oauth.tokenType === 'string' ? { tokenType: String(input.oauth.tokenType) } : {}),
      ...(typeof input.oauth.expiresAt === 'number' && Number.isFinite(input.oauth.expiresAt) ? { expiresAt: input.oauth.expiresAt } : {}),
      ...(typeof input.oauth.scope === 'string' ? { scope: String(input.oauth.scope) } : {}),
      issuer: String(input.oauth.issuer || ''),
      resource: String(input.oauth.resource || ''),
      authorizationEndpoint: String(input.oauth.authorizationEndpoint || ''),
      tokenEndpoint: String(input.oauth.tokenEndpoint || ''),
      ...(typeof input.oauth.revocationEndpoint === 'string' ? { revocationEndpoint: String(input.oauth.revocationEndpoint) } : {}),
      ...(typeof input.oauth.registrationEndpoint === 'string' ? { registrationEndpoint: String(input.oauth.registrationEndpoint) } : {}),
      clientId: String(input.oauth.clientId || ''),
      ...(typeof input.oauth.clientSecret === 'string' && input.oauth.clientSecret ? { clientSecret: String(input.oauth.clientSecret) } : {}),
      updatedAt: Number(input.oauth.updatedAt) || Date.now(),
    };
  }

  let command = '';
  let args: string[] = [];
  let cwd = '';
  let env: Record<string, string> = {};
  let url = '';
  let headers: Record<string, string> = {};

  if (normalizedTransport === 'stdio') {
    command = String(input.command ?? existing?.command ?? '').trim();
    if (!command || command.length > 512 || /[\r\n\0]/.test(command)) fail('INVALID_PLUGIN_COMMAND');
    const rawArgs = input.args !== undefined ? input.args : (existing?.args ?? []);
    if (!Array.isArray(rawArgs) || rawArgs.length > 64) fail('INVALID_PLUGIN_ARGS');
    args = rawArgs.map((a: unknown) => {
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
    transport: normalizedTransport as PluginConfig['transport'],
    command,
    args,
    cwd,
    env,
    url,
    headers,
    access,
    disabledTools,
    workspaceScope,
    workspaceIds,
    oauthClientId,
    oauth: normalizedTransport === 'http' ? oauth : null,
    timeoutMs,
    setupHint,
    homepage,
    presetId,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
}

function inferCategoryAndRisk(id: string, entry: any): { category: PluginConfig['category']; risk: PluginConfig['risk'] } {
  const hay = `${id} ${entry.command || ''} ${(entry.args || []).join(' ')} ${entry.url || ''}`.toLowerCase();
  if (/computer-use|windows-mcp|macos-mcp|desktop-automation|pyautogui|nut\.js|xdotool|cua/.test(hay)) {
    return { category: 'computer-use', risk: 'high' };
  }
  if (/chrome-devtools|playwright|browsermcp|puppeteer|browser/.test(hay)) {
    return { category: 'browser', risk: 'medium' };
  }
  return { category: 'general', risk: 'low' };
}

function stripJsonc(raw: string): string {
  let out = '';
  let inStr = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    const next = raw[i + 1];
    if (inStr) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < raw.length && raw[i] !== '\n') i++;
      if (i < raw.length) out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < raw.length - 1 && !(raw[i] === '*' && raw[i + 1] === '/')) i++;
      i += 1;
      continue;
    }
    out += ch;
  }
  return out.replace(/,\s*([}\]])/g, '$1');
}

function joinShellLines(raw: string): string[] {
  const lines = raw.split(/\r?\n/);
  const out: string[] = [];
  let acc = '';
  for (const line of lines) {
    const trimmed = line.trim();
    if (!acc && (!trimmed || trimmed.startsWith('#'))) continue;
    if (trimmed.endsWith('\\') && !trimmed.endsWith('\\\\')) {
      acc += (acc ? ' ' : '') + trimmed.slice(0, -1).trim();
    } else {
      out.push((acc ? acc + ' ' : '') + trimmed);
      acc = '';
    }
  }
  if (acc) out.push(acc);
  return out;
}

function tokenizeCommandLine(line: string): string[] {
  const tokens: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  let hasToken = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      else cur += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < line.length && ['"', '\\', '$', '`'].includes(line[i + 1]!)) {
        cur += line[++i]!;
      } else if (ch === '"') {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(cur);
        cur = '';
        hasToken = false;
      }
      continue;
    }
    cur += ch;
    hasToken = true;
  }
  if (hasToken) tokens.push(cur);
  return tokens;
}

function deriveNameFromUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    const hostParts = u.hostname.split('.').filter(Boolean);
    const meaningful = hostParts.filter((p) => !['www', 'mcp', 'api', 'app', 'com', 'org', 'io', 'ai', 'dev', 'net'].includes(p.toLowerCase()));
    if (meaningful.length) return meaningful[0]!;
    const seg = u.pathname.split('/').filter((s) => s && s.toLowerCase() !== 'mcp' && s.toLowerCase() !== 'sse')[0];
    if (seg) return seg;
    return hostParts[0] || 'remote-mcp';
  } catch {
    return 'remote-mcp';
  }
}

function deriveNameFromCommand(cmd: string, args: string[]): string {
  for (const a of args) {
    if (!a || a.startsWith('-')) continue;
    const clean = a
      .replace(/^@[^/]+\//, '')
      .replace(/@[^/]+$/, '')
      .replace(/^(?:mcp-server-|server-|mcp-)/i, '')
      .replace(/(?:-mcp|-server)$/i, '');
    if (clean && /[a-z0-9]/i.test(clean)) return clean.slice(0, 32);
  }
  const base = cmd.split(/[\\/]/).pop() || 'custom-mcp';
  return base.replace(/\.(?:exe|cmd|bat|mjs|js|ts|py|sh)$/i, '') || 'custom-mcp';
}

function tryParseJsonConfig(rawText: string, used: Set<string>): PluginConfig[] | null {
  const trimmed = rawText.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('"')) return null;
  let parsed: any;
  try {
    const candidate = trimmed.startsWith('"') ? `{${trimmed}}` : trimmed;
    parsed = JSON.parse(stripJsonc(candidate));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;

  const candidates: PluginConfig[] = [];
  const mapSource =
    parsed.mcpServers && typeof parsed.mcpServers === 'object' && !Array.isArray(parsed.mcpServers)
      ? parsed.mcpServers
      : parsed.servers && typeof parsed.servers === 'object' && !Array.isArray(parsed.servers)
        ? parsed.servers
        : null;

  const pushEntry = (key: string, entry: any) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return;
    if (!entry.command && !entry.url && !entry.serverUrl) return;
    const id = sanitizePluginId(entry.id || key, used);
    used.add(id);
    const inferred = inferCategoryAndRisk(id, entry);
    const transport =
      entry.url || entry.serverUrl || entry.type === 'http' || entry.type === 'streamable-http' || entry.type === 'sse'
        ? 'http'
        : 'stdio';
    candidates.push(
      normalizePluginConfig({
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
      }),
    );
  };

  if (mapSource) {
    for (const [key, entry] of Object.entries<any>(mapSource)) pushEntry(key, entry);
  } else if (parsed.command || parsed.url || parsed.serverUrl) {
    pushEntry(parsed.id || parsed.name || 'custom-mcp', parsed);
  } else {
    for (const [key, entry] of Object.entries<any>(parsed)) pushEntry(key, entry);
  }
  return candidates.length ? candidates : null;
}

function parseMcpCliLine(line: string, used: Set<string>): PluginConfig | null {
  const tokens = tokenizeCommandLine(line);
  if (!tokens.length) return null;

  // 1. Bare HTTP/HTTPS URL
  if (tokens.length === 1 && /^https?:\/\//i.test(tokens[0]!)) {
    const url = normalizeHttpUrl(tokens[0]!);
    const rawName = deriveNameFromUrl(url);
    const id = sanitizePluginId(rawName, used);
    used.add(id);
    return normalizePluginConfig({
      id,
      name: rawName,
      transport: 'http',
      url,
      enabled: false,
      ...inferCategoryAndRisk(id, { url }),
    });
  }

  // 2. `claude mcp add ...` or `codex mcp add ...`
  const first = tokens[0]!.toLowerCase();
  if ((first === 'claude' || first === 'codex') && tokens[1]?.toLowerCase() === 'mcp' && tokens[2]?.toLowerCase() === 'add') {
    const env: Record<string, string> = {};
    const headers: Record<string, string> = {};
    let transportHint = '';
    let explicitUrl = '';
    const positional: string[] = [];
    let afterDashDash = false;
    const afterArgs: string[] = [];

    for (let i = 3; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (afterDashDash) {
        afterArgs.push(tok);
        continue;
      }
      if (tok === '--') {
        afterDashDash = true;
        continue;
      }
      if (tok === '-t' || tok === '--transport') {
        transportHint = String(tokens[++i] || '').toLowerCase();
        continue;
      }
      if (tok === '-s' || tok === '--scope' || tok === '--bearer-token-env-var') {
        i++;
        continue;
      }
      if (tok === '--url') {
        explicitUrl = String(tokens[++i] || '').trim();
        continue;
      }
      if (tok === '-e' || tok === '--env') {
        const kv = String(tokens[++i] || '');
        const eq = kv.indexOf('=');
        if (eq > 0) env[kv.slice(0, eq).trim()] = kv.slice(eq + 1);
        continue;
      }
      if (tok === '-H' || tok === '--header') {
        const hv = String(tokens[++i] || '');
        const col = hv.indexOf(':');
        if (col > 0) headers[hv.slice(0, col).trim()] = hv.slice(col + 1).trim();
        continue;
      }
      if (tok.startsWith('-')) continue;
      positional.push(tok);
    }

    const name = positional[0];
    if (!name) return null;
    const id = sanitizePluginId(name, used);
    used.add(id);

    const urlCandidate = explicitUrl || (positional[1] && /^https?:\/\//i.test(positional[1]) ? positional[1] : '');
    if (urlCandidate || transportHint === 'http' || transportHint === 'sse' || transportHint === 'streamable-http') {
      const url = normalizeHttpUrl(urlCandidate || positional[1] || '');
      return normalizePluginConfig({
        id,
        name,
        transport: 'http',
        url,
        headers,
        enabled: false,
        ...inferCategoryAndRisk(id, { url }),
      });
    }

    const cmdParts = afterArgs.length ? afterArgs : positional.slice(1);
    if (!cmdParts.length) return null;
    const [command, ...args] = cmdParts;
    return normalizePluginConfig({
      id,
      name,
      transport: 'stdio',
      command,
      args,
      env,
      enabled: false,
      ...inferCategoryAndRisk(id, { command, args }),
    });
  }

  // 3. Bare stdio launch command (with optional leading KEY=VALUE env assignments)
  const env: Record<string, string> = {};
  let idx = 0;
  while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx]!)) {
    const kv = tokens[idx++]!;
    const eq = kv.indexOf('=');
    env[kv.slice(0, eq)] = kv.slice(eq + 1);
  }
  const cmdParts = tokens.slice(idx);
  if (!cmdParts.length) return null;
  const [command, ...args] = cmdParts;
  if (!command || command.startsWith('-') || /[{}\[\]"',]/.test(command)) return null;
  const KNOWN_RUNNERS = new Set([
    'npx', 'uvx', 'uv', 'node', 'python', 'python3', 'deno', 'bun', 'docker',
    'pnpm', 'yarn', 'npm', 'cargo', 'go', 'ruby', 'php', 'java', 'mcp-remote',
  ]);
  const looksLikePath = /^(\/|\.\.?\/|~\/|[A-Za-z]:\\)/.test(command);
  const baseCmd = command.split(/[\\/]/).pop()?.toLowerCase().replace(/\.(exe|cmd|bat)$/i, '') || '';
  if (!looksLikePath && !KNOWN_RUNNERS.has(baseCmd)) return null;
  if (!looksLikePath && args.length === 0) return null;
  const rawName = deriveNameFromCommand(command, args);
  const id = sanitizePluginId(rawName, used);
  used.add(id);
  return normalizePluginConfig({
    id,
    name: rawName,
    transport: 'stdio',
    command,
    args,
    env,
    enabled: false,
    ...inferCategoryAndRisk(id, { command, args }),
  });
}

/**
 * Orca-style smart MCP paste parser: supports JSON/JSONC `mcpServers` blocks, single server objects,
 * bare HTTP(S) URLs, `claude mcp add` / `codex mcp add` lines, and bare stdio commands (`npx`/`uvx`/etc.).
 */
export function parseMcpSmartImport(
  rawText: string,
  existingIds: Set<string> = new Set(),
  customName?: string,
): PluginConfig[] {
  if (typeof rawText !== 'string' || !rawText.trim() || rawText.length > 128 * 1024) {
    fail('INVALID_PLUGIN_JSON');
  }
  const trimmed = rawText.trim();
  const used = new Set(existingIds);

  const jsonParsed = tryParseJsonConfig(trimmed, used);
  if (jsonParsed && jsonParsed.length) {
    if (jsonParsed.length > MAX_PLUGINS) fail('PLUGIN_LIMIT_EXCEEDED');
    if (customName && customName.trim() && jsonParsed.length === 1) {
      jsonParsed[0]!.name = customName.trim().slice(0, 64);
    }
    return jsonParsed;
  }
  // If the input clearly looks like malformed JSON, fail loudly rather than falling back to CLI parsing.
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    fail('INVALID_PLUGIN_JSON');
  }

  const lines = joinShellLines(rawText);
  const results: PluginConfig[] = [];
  for (const line of lines) {
    const item = parseMcpCliLine(line, used);
    if (item) results.push(item);
    if (results.length > MAX_PLUGINS) fail('PLUGIN_LIMIT_EXCEEDED');
  }
  if (!results.length) fail('INVALID_PLUGIN_JSON');
  if (customName && customName.trim() && results.length === 1) {
    results[0]!.name = customName.trim().slice(0, 64);
  }
  return results;
}

export function parseMcpJsonImport(rawText: string, existingIds: Set<string> = new Set()): PluginConfig[] {
  return parseMcpSmartImport(rawText, existingIds);
}

export class PluginStore {
  file: string | null;
  secretProtection: SecretProtection | null;
  onChange: ((next: PluginConfig | null, prev: PluginConfig | null) => void) | null;
  plugins: Map<string, PluginConfig>;

  constructor(stateDir: string | null | undefined, { secretProtection = null, onChange = null }: PluginStoreOptions = {}) {
    this.file = stateDir ? join(stateDir, 'plugins.json') : null;
    this.secretProtection = secretProtection;
    this.onChange = onChange;
    this.plugins = new Map();
    this.load();
  }

  private locked = false;

  get protectionWarning(): string {
    if (this.locked) return '无法打开或保护已有插件配置。已保留原文件并暂停修改，请检查系统密钥环或主机密钥。';
    if (!this.secretProtection) return '未连接安全存储。含参数、远程地址或密钥的插件仅在本次运行中保留。';
    return '';
  }

  private needsProtection(p: PluginConfig): boolean {
    return !!(p.args.length || p.url || Object.keys(p.env).length || Object.keys(p.headers).length || p.oauth);
  }

  sealSecrets(plugin: PluginConfig): Record<string, any> | null {
    if (!this.needsProtection(plugin)) return plugin;
    if (!this.secretProtection) return null;
    const { id, env, headers, oauth, args, url } = plugin;
    const payload = Buffer.from(JSON.stringify({ id, env, headers, oauth, args, url }), 'utf8');
    const sealed = this.secretProtection.seal(payload);
    if (!sealed?.length) throw Error('PLUGIN_STORAGE_UNAVAILABLE');
    return { ...plugin, env: {}, headers: {}, oauth: null, args: [], url: '', sealedSecrets: sealed.toString('base64') };
  }

  openSecrets(raw: any): any {
    if (!raw.sealedSecrets) return raw;
    if (!this.secretProtection) throw Error('PLUGIN_STORAGE_UNAVAILABLE');
    const opened = JSON.parse(this.secretProtection.open(Buffer.from(raw.sealedSecrets, 'base64')).toString('utf8'));
    if (opened.id !== undefined && opened.id !== raw.id) throw Error('PLUGIN_STORAGE_UNAVAILABLE');
    // Older Windows records only sealed env, headers and OAuth.
    return { ...raw, env: opened.env, headers: opened.headers, oauth: opened.oauth ?? null,
      args: opened.args ?? raw.args, url: opened.url ?? raw.url };
  }

  load(): void {
    this.plugins.clear();
    if (!this.file || !existsSync(this.file)) return;
    let migrate = false;
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8'));
      if (!Array.isArray(parsed?.plugins) || parsed.plugins.length > MAX_PLUGINS) throw Error('INVALID_PLUGIN_CONFIG');
      for (const raw of parsed.plugins) {
        try {
          const norm = normalizePluginConfig(this.openSecrets(raw));
          if (this.plugins.has(norm.id)) throw Error('INVALID_PLUGIN_CONFIG');
          if (this.needsProtection(norm) && (!raw.sealedSecrets || raw.url || raw.args?.length)) migrate = true;
          this.plugins.set(norm.id, norm);
        } catch { this.locked = true; }
      }
      // A missing key must never erase data or rewrite old ciphertext as empty values.
      if (migrate && !this.secretProtection) this.locked = true;
      if (migrate && !this.locked) this.persist();
    } catch { this.locked = true; }
    // Never auto-start a plugin when the user cannot persist a disable or revoke action.
    if (this.locked) for (const item of this.plugins.values()) item.enabled = false;
  }

  persist(): void {
    if (!this.file || this.locked) return;
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const serialized = {
      version: 2,
      plugins: [...this.plugins.values()].map((p) => this.sealSecrets(p)).filter(Boolean),
    };
    const tmp = `${this.file}.${randomUUID().slice(0, 8)}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(serialized, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      renameSync(tmp, this.file);
    } finally {
      rmSync(tmp, { force: true });
    }
  }

  list(): PluginConfig[] {
    return [...this.plugins.values()].map((p) => structuredClone(p));
  }

  get(id: string): PluginConfig | null {
    const hit = this.plugins.get(id);
    return hit ? structuredClone(hit) : null;
  }

  private commit(change: () => void): void {
    const previous = new Map(this.plugins);
    if (this.locked) throw Error('PLUGIN_STORAGE_UNAVAILABLE');
    change();
    try { this.persist(); }
    catch {
      this.plugins = previous;
      throw Error('PLUGIN_STORAGE_UNAVAILABLE');
    }
  }

  addImported(items: PluginConfig[]): void {
    if (this.plugins.size + items.length > MAX_PLUGINS) fail('PLUGIN_LIMIT_EXCEEDED');
    const ids = new Set(this.plugins.keys());
    const added = items.map(item => {
      const plugin = normalizePluginConfig(item);
      if (ids.has(plugin.id)) fail('INVALID_PLUGIN_ID');
      ids.add(plugin.id);
      return plugin;
    });
    this.commit(() => { for (const item of added) this.plugins.set(item.id, item); });
    if (added.length) this.onChange?.(null, null);
  }

  upsert(input: any): PluginConfig {
    const existing = input?.id ? (this.plugins.get(String(input.id).trim().toLowerCase()) ?? null) : null;
    if (!existing && this.plugins.size >= MAX_PLUGINS) fail('PLUGIN_LIMIT_EXCEEDED');
    const next = normalizePluginConfig(input, existing);
    this.commit(() => this.plugins.set(next.id, next));
    this.onChange?.(next, existing);
    return structuredClone(next);
  }

  patch(id: string, patchObj: Partial<PluginConfig>): PluginConfig {
    const existing = this.plugins.get(id);
    if (!existing) fail('PLUGIN_NOT_FOUND');
    const next = normalizePluginConfig({ ...existing, ...patchObj, id: existing.id }, existing);
    this.commit(() => this.plugins.set(next.id, next));
    this.onChange?.(next, existing);
    return structuredClone(next);
  }

  remove(id: string): PluginConfig {
    const existing = this.plugins.get(id);
    if (!existing) fail('PLUGIN_NOT_FOUND');
    this.commit(() => this.plugins.delete(id));
    this.onChange?.(null, existing);
    return structuredClone(existing);
  }

  disableAll(): boolean {
    if (![...this.plugins.values()].some(p => p.enabled)) return false;
    this.commit(() => {
      for (const [id, p] of this.plugins.entries()) {
        if (p.enabled) this.plugins.set(id, { ...p, enabled: false, updatedAt: Date.now() });
      }
    });
    this.onChange?.(null, null);
    return true;
  }
}
