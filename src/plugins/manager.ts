import { createHash } from 'node:crypto';
import { fail, canonical } from '../execution/protocol.ts';
import { compressPluginImage } from './image-compress.ts';
import { createMcpPluginClient } from './mcp-client.ts';
import type { McpPluginClient } from './mcp-client.ts';
import {
  refreshOAuthToken,
  revokeOAuthToken,
  startLoopbackOAuthFlow,
  summarizeOAuthState,
  type FetchLike,
  type LoopbackOAuthFlowHandle,
} from './oauth.ts';
import { detectRuntimes, getPluginPresets, searchMcpRegistry } from './presets.ts';
import { PluginStore, parseMcpSmartImport, sanitizePluginId } from './store.ts';
import type { PluginConfig, PluginWorkspaceScope, SecretProtection } from './store.ts';

export interface WorkspaceScopeContext {
  workspaceId?: string | null;
  localId?: string | null;
  workspaceRoot?: string | null;
}

export const MAX_EXPOSED_TOOLS = 96;
export const MAX_SANDBOX_TOOLS_BYTES = 180000;
const MAX_SINGLE_SCHEMA_BYTES = 12000;
const MAX_TOOL_RESULT_BYTES = 310000;
const MAX_TEXT_ITEM_CHARS = 32000;
const DEFAULT_BASE_COOLDOWN_MS = 3000;
const DEFAULT_MAX_COOLDOWN_MS = 60000;

export interface PluginCooldownState {
  failures: number;
  cooldownUntil: number;
  lastError: string | null;
}

export interface PluginManagerOptions {
  stateDir?: string | null;
  toolsDir?: string | null;
  bridgeUrl?: string | null;
  bridgeToken?: string | null;
  secretProtection?: SecretProtection | null;
  onChange?: ((state: any) => void) | null;
  platform?: NodeJS.Platform;
  baseCooldownMs?: number;
  maxCooldownMs?: number;
  fetchFn?: FetchLike | null;
}

export function isPluginEnabledForWorkspace(plugin: PluginConfig, ctx?: WorkspaceScopeContext | null): boolean {
  if (!plugin.enabled) return false;
  const scope = plugin.workspaceScope || 'all';
  if (scope === 'all' || !ctx) return true;
  const ids = new Set(plugin.workspaceIds || []);
  const matched =
    (typeof ctx.workspaceId === 'string' && ctx.workspaceId && ids.has(ctx.workspaceId)) ||
    (typeof ctx.localId === 'string' && ctx.localId && ids.has(ctx.localId));
  return scope === 'only' ? Boolean(matched) : !matched;
}

/**
 * Computes a stable SHA-256 fingerprint over only the runtime transport configuration
 * of a plugin (command/args/cwd/env/url/headers/timeoutMs). Pure UI metadata changes
 * (name, description, disabledTools, access) keep the same fingerprint so running
 * stdio MCP processes are reused without unnecessary cold restarts.
 */
export function computePluginConfigFingerprint(plugin: PluginConfig): string {
  return createHash('sha256')
    .update(
      canonical({
        transport: plugin.transport,
        command: plugin.command,
        args: plugin.args,
        cwd: plugin.cwd,
        env: plugin.env,
        url: plugin.url,
        headers: plugin.headers,
        timeoutMs: plugin.timeoutMs,
      }),
    )
    .digest('hex');
}

export function makeExposedToolName(pluginId: string, toolName: string, used: Set<string> = new Set()): string {
  const safePlugin = String(pluginId || '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .slice(0, 24);
  const safeTool =
    String(toolName || '')
      .replace(/[^a-zA-Z0-9_-]+/g, '_')
      .replace(/^_+|_+$/g, '') || 'tool';
  let candidate = `plug_${safePlugin}__${safeTool}`;
  if (candidate.length > 64 || used.has(candidate)) {
    const suffix = '_' + createHash('sha256').update(`${pluginId}:${toolName}`).digest('hex').slice(0, 6);
    const maxToolLen = Math.max(4, 64 - (`plug_${safePlugin}__`.length + suffix.length));
    candidate = `plug_${safePlugin}__${safeTool.slice(0, maxToolLen)}${suffix}`;
  }
  let n = 2;
  while (used.has(candidate)) {
    const tag = `_${n++}`;
    candidate = candidate.slice(0, 64 - tag.length) + tag;
  }
  used.add(candidate);
  return candidate;
}

function sanitizeInputSchema(raw: any): Record<string, any> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { type: 'object', properties: {} };
  }
  let normalized: any;
  try {
    normalized = JSON.parse(JSON.stringify(raw));
  } catch {
    return { type: 'object', properties: {} };
  }
  if (normalized.type !== 'object') {
    normalized = {
      type: 'object',
      properties: normalized.properties && typeof normalized.properties === 'object' ? normalized.properties : {},
    };
  }
  if (!normalized.properties || typeof normalized.properties !== 'object' || Array.isArray(normalized.properties)) {
    normalized.properties = {};
  }
  delete normalized.$schema;
  if (Buffer.byteLength(JSON.stringify(normalized), 'utf8') > MAX_SINGLE_SCHEMA_BYTES) {
    // Fallback compact schema preserving top-level property names/types
    const compactProps: Record<string, any> = {};
    for (const [k, v] of Object.entries<any>(normalized.properties).slice(0, 24)) {
      if (v && typeof v === 'object') {
        compactProps[k] = {
          ...(typeof v.type === 'string' || Array.isArray(v.type) ? { type: v.type } : {}),
          ...(typeof v.description === 'string' ? { description: v.description.slice(0, 160) } : {}),
          ...(Array.isArray(v.enum) ? { enum: v.enum.slice(0, 16) } : {}),
        };
      } else {
        compactProps[k] = {};
      }
    }
    normalized = {
      type: 'object',
      properties: compactProps,
      ...(Array.isArray(normalized.required) ? { required: normalized.required.slice(0, 24) } : {}),
    };
  }
  return normalized;
}

function isToolDeclaredReadOnly(tool: any): boolean {
  if (tool?.annotations && typeof tool.annotations.readOnlyHint === 'boolean') {
    return tool.annotations.readOnlyHint;
  }
  const lower = String(tool?.name || '').toLowerCase();
  return /^(?:get|list|read|inspect|snapshot|screenshot|status|search|find|query|describe|view|take_snapshot|take_screenshot|list_pages|list_console|list_network)/.test(
    lower,
  );
}

export class PluginManager {
  stateDir: string | null;
  toolsDir: string | null;
  bridgeUrl: string | null;
  bridgeToken: string | null;
  onChange: ((state: any) => void) | null;
  platform: NodeJS.Platform;
  baseCooldownMs: number;
  maxCooldownMs: number;
  fetchFn: FetchLike | null;
  clients: Map<string, McpPluginClient>;
  oauthFlows: Map<string, LoopbackOAuthFlowHandle>;
  cachedTools: Map<string, any[]>;
  exposedIndex: Map<string, { pluginId: string; toolName: string; readOnly: boolean }>;
  cooldowns: Map<string, PluginCooldownState>;
  toolsTruncated: boolean;
  store: PluginStore;

  constructor({
    stateDir = null,
    toolsDir = null,
    bridgeUrl = null,
    bridgeToken = null,
    secretProtection = null,
    onChange = null,
    platform = process.platform,
    baseCooldownMs = DEFAULT_BASE_COOLDOWN_MS,
    maxCooldownMs = DEFAULT_MAX_COOLDOWN_MS,
    fetchFn = null,
  }: PluginManagerOptions = {}) {
    this.stateDir = stateDir;
    this.toolsDir = toolsDir;
    this.bridgeUrl = bridgeUrl;
    this.bridgeToken = bridgeToken;
    this.onChange = onChange;
    this.platform = platform;
    this.baseCooldownMs = Math.max(0, baseCooldownMs);
    this.maxCooldownMs = Math.max(this.baseCooldownMs, maxCooldownMs);
    this.fetchFn = fetchFn;
    this.clients = new Map();
    this.oauthFlows = new Map();
    this.cachedTools = new Map();
    this.exposedIndex = new Map();
    this.cooldowns = new Map();
    this.toolsTruncated = false;
    this.store = new PluginStore(stateDir, {
      secretProtection,
      onChange: () => this.notifyChanged(),
    });
  }

  notifyChanged(): void {
    this.rebuildIndex();
    this.onChange?.(this.publicState());
  }

  resetCooldown(pluginId: string): void {
    this.cooldowns.delete(pluginId);
  }

  getCooldownRemainingMs(pluginId: string): number {
    const state = this.cooldowns.get(pluginId);
    if (!state) return 0;
    const rem = state.cooldownUntil - Date.now();
    return rem > 0 ? rem : 0;
  }

  private recordStartFailure(pluginId: string, errorMessage: string): void {
    if (this.baseCooldownMs <= 0) return;
    const prev = this.cooldowns.get(pluginId);
    const failures = (prev?.failures ?? 0) + 1;
    const backoff = Math.min(this.maxCooldownMs, this.baseCooldownMs * 2 ** Math.min(failures - 1, 6));
    this.cooldowns.set(pluginId, {
      failures,
      cooldownUntil: Date.now() + backoff,
      lastError: errorMessage,
    });
  }

  private async startClientWithBackoff(plugin: PluginConfig, { force = false }: { force?: boolean } = {}): Promise<McpPluginClient> {
    if (force) {
      this.resetCooldown(plugin.id);
    } else if (plugin.transport === 'stdio') {
      const rem = this.getCooldownRemainingMs(plugin.id);
      if (rem > 0) {
        const st = this.cooldowns.get(plugin.id)!;
        const err: any = Error(
          `PLUGIN_COOLDOWN: plugin "${plugin.id}" failed ${st.failures} time(s); retrying allowed in ${Math.ceil(rem / 1000)}s${st.lastError ? ` (${st.lastError})` : ''}`,
        );
        err.code = 'PLUGIN_COOLDOWN';
        throw err;
      }
    }
    const client = this.getClient(plugin);
    try {
      await client.ensureStarted();
      this.resetCooldown(plugin.id);
      return client;
    } catch (err: any) {
      if (plugin.transport === 'stdio') {
        this.recordStartFailure(plugin.id, err?.message || 'PLUGIN_START_FAILED');
      }
      throw err;
    }
  }

  private async getValidAuthHeader(pluginId: string): Promise<string | null> {
    const plugin = this.store.get(pluginId);
    const oauth = plugin?.oauth;
    if (!oauth?.accessToken) return null;
    const expiring = Boolean(oauth.expiresAt && oauth.expiresAt <= Date.now() + 60_000);
    if (expiring && oauth.refreshToken) {
      const refreshed = await this.refreshPluginOAuth(pluginId).catch(() => null);
      if (refreshed) return refreshed;
    }
    const latest = this.store.get(pluginId)?.oauth;
    if (!latest?.accessToken) return null;
    return `${latest.tokenType || 'Bearer'} ${latest.accessToken}`;
  }

  private async refreshPluginOAuth(pluginId: string): Promise<string | null> {
    const plugin = this.store.get(pluginId);
    if (!plugin?.oauth?.refreshToken) return null;
    const next = await refreshOAuthToken(plugin.oauth, { ...(this.fetchFn ? { fetchFn: this.fetchFn } : {}) });
    this.store.patch(pluginId, { oauth: next });
    return `${next.tokenType || 'Bearer'} ${next.accessToken}`;
  }

  getClient(plugin: PluginConfig): McpPluginClient {
    const fingerprint = computePluginConfigFingerprint(plugin);
    let client = this.clients.get(plugin.id);
    if (client && client.configFingerprint === fingerprint) {
      client.config = plugin;
      return client;
    }
    if (client) {
      client.close(false);
      this.clients.delete(plugin.id);
      this.resetCooldown(plugin.id);
    }
    client = createMcpPluginClient(plugin, {
      toolsDir: this.toolsDir,
      ...(this.fetchFn ? { fetchFn: this.fetchFn } : {}),
      getAuthHeader: plugin.transport === 'http' ? () => this.getValidAuthHeader(plugin.id) : null,
      onAuthRefresh: plugin.transport === 'http' ? () => this.refreshPluginOAuth(plugin.id) : null,
      onStateChange: () => {
        this.rebuildIndex();
        this.onChange?.(this.publicState());
      },
    });
    client.configFingerprint = fingerprint;
    this.clients.set(plugin.id, client);
    return client;
  }

  async initEnabled(): Promise<void> {
    const enabled = this.store.list().filter((p) => p.enabled);
    if (!enabled.length) return;
    await Promise.allSettled(enabled.map((p) => this.startClientWithBackoff(p)));
    this.notifyChanged();
  }

  rebuildIndex(): void {
    this.exposedIndex.clear();
    const list = this.exposedTools();
    for (const item of list) {
      this.exposedIndex.set(item.name, {
        pluginId: item.pluginId,
        toolName: item.toolName,
        readOnly: Boolean(item.annotations?.readOnlyHint),
      });
    }
  }

  exposedTools(workspaceCtx?: WorkspaceScopeContext | null): any[] {
    const usedNames = new Set<string>();
    const out: any[] = [];
    let bytes = 2;
    this.toolsTruncated = false;

    for (const plugin of this.store.list()) {
      if (!isPluginEnabledForWorkspace(plugin, workspaceCtx)) continue;
      const client = this.clients.get(plugin.id);
      if (!client || client.status !== 'ready' || !Array.isArray(client.tools)) continue;
      const disabled = new Set(plugin.disabledTools || []);
      for (const tool of client.tools) {
        if (!tool || typeof tool.name !== 'string' || !tool.name) continue;
        if (disabled.has(tool.name)) continue;
        const readOnly = isToolDeclaredReadOnly(tool);
        if (plugin.access === 'read' && !readOnly) continue;
        const exposedName = makeExposedToolName(plugin.id, tool.name, usedNames);
        const prefix = `[Plugin: ${plugin.name}] `;
        const rawDesc = String(tool.description || `Tool "${tool.name}" from plugin "${plugin.name}".`).trim();
        const entry = {
          name: exposedName,
          pluginId: plugin.id,
          pluginName: plugin.name,
          pluginCategory: plugin.category,
          pluginRisk: plugin.risk,
          toolName: tool.name,
          description: (prefix + rawDesc).slice(0, 600),
          inputSchema: sanitizeInputSchema(tool.inputSchema),
          annotations: {
            readOnlyHint: readOnly,
            destructiveHint: !readOnly,
            openWorldHint: true,
          },
        };
        const entryBytes = Buffer.byteLength(JSON.stringify(entry), 'utf8') + 2;
        if (out.length >= MAX_EXPOSED_TOOLS || bytes + entryBytes > MAX_SANDBOX_TOOLS_BYTES) {
          this.toolsTruncated = true;
          return out;
        }
        bytes += entryBytes;
        out.push(entry);
      }
    }
    return out;
  }

  exposedResources(workspaceCtx?: WorkspaceScopeContext | null): any[] {
    const out: any[] = [];
    for (const plugin of this.store.list()) {
      if (!isPluginEnabledForWorkspace(plugin, workspaceCtx)) continue;
      const client = this.clients.get(plugin.id);
      if (!client || client.status !== 'ready' || !Array.isArray(client.resources)) continue;
      for (const r of client.resources) {
        if (!r || typeof r.uri !== 'string' || !r.uri) continue;
        out.push({
          pluginId: plugin.id,
          pluginName: plugin.name,
          uri: r.uri,
          name: String(r.name || r.uri).slice(0, 120),
          ...(typeof r.description === 'string' ? { description: r.description.slice(0, 260) } : {}),
          ...(typeof r.mimeType === 'string' ? { mimeType: r.mimeType.slice(0, 100) } : {}),
        });
        if (out.length >= 64) return out;
      }
    }
    return out;
  }

  exposedPrompts(workspaceCtx?: WorkspaceScopeContext | null): any[] {
    const out: any[] = [];
    for (const plugin of this.store.list()) {
      if (!isPluginEnabledForWorkspace(plugin, workspaceCtx)) continue;
      const client = this.clients.get(plugin.id);
      if (!client || client.status !== 'ready' || !Array.isArray(client.prompts)) continue;
      for (const pr of client.prompts) {
        if (!pr || typeof pr.name !== 'string' || !pr.name) continue;
        out.push({
          pluginId: plugin.id,
          pluginName: plugin.name,
          name: pr.name,
          ...(typeof pr.description === 'string' ? { description: pr.description.slice(0, 260) } : {}),
          ...(Array.isArray(pr.arguments)
            ? {
                arguments: pr.arguments.slice(0, 16).map((a: any) => ({
                  name: String(a?.name || ''),
                  ...(typeof a?.description === 'string' ? { description: a.description.slice(0, 140) } : {}),
                  ...(typeof a?.required === 'boolean' ? { required: a.required } : {}),
                })),
              }
            : {}),
        });
        if (out.length >= 64) return out;
      }
    }
    return out;
  }

  publicState(workspaceCtx?: WorkspaceScopeContext | null) {
    const all = this.store.list();
    const active: any[] = [];
    let toolCount = 0;
    let resourceCount = 0;
    let promptCount = 0;
    for (const p of all) {
      if (!isPluginEnabledForWorkspace(p, workspaceCtx)) continue;
      const client = this.clients.get(p.id);
      const disabled = new Set(p.disabledTools || []);
      const ready = client?.status === 'ready';
      const activeTools = ready
        ? (client.tools || []).filter(
            (t) => t?.name && !disabled.has(t.name) && (p.access !== 'read' || isToolDeclaredReadOnly(t)),
          ).length
        : 0;
      const rCnt = ready ? (client.resources?.length ?? 0) : 0;
      const prCnt = ready ? (client.prompts?.length ?? 0) : 0;
      toolCount += activeTools;
      resourceCount += rCnt;
      promptCount += prCnt;
      active.push({
        id: p.id,
        name: p.name,
        category: p.category,
        risk: p.risk,
        access: p.access,
        workspaceScope: p.workspaceScope || 'all',
        status: client?.status ?? 'idle',
        toolCount: activeTools,
        ...(rCnt ? { resourceCount: rCnt } : {}),
        ...(prCnt ? { promptCount: prCnt } : {}),
        ...(client?.instructions ? { instructions: client.instructions.slice(0, 300) } : {}),
      });
    }
    return {
      installedCount: all.length,
      enabledCount: active.length,
      toolCount,
      resourceCount,
      promptCount,
      truncated: this.toolsTruncated,
      active,
    };
  }

  uiStatus() {
    const installed = this.store.list().map((p) => {
      const client = this.clients.get(p.id);
      const disabled = new Set(p.disabledTools || []);
      const rawTools =
        Array.isArray(client?.tools) && client.tools.length ? client.tools : (this.cachedTools.get(p.id) ?? []);
      const tools = rawTools.map((t) => ({
        name: t.name,
        description: String(t.description || '').slice(0, 220),
        readOnly: isToolDeclaredReadOnly(t),
        enabled: !disabled.has(t.name) && (p.access !== 'read' || isToolDeclaredReadOnly(t)),
        blockedByReadOnly: p.access === 'read' && !isToolDeclaredReadOnly(t),
      }));
      const cooldownRemainingMs = this.getCooldownRemainingMs(p.id);
      const runtimeSnap = client?.snapshot() ?? {
        status: 'idle' as const,
        lastError: null,
        toolCount: 0,
        resourceCount: 0,
        promptCount: 0,
        authRequired: false,
        serverInfo: null,
        instructions: '',
        pid: null,
      };
      return {
        id: p.id,
        name: p.name,
        description: p.description,
        category: p.category,
        risk: p.risk,
        enabled: p.enabled,
        transport: p.transport,
        command: p.command,
        args: p.args,
        cwd: p.cwd,
        envKeys: Object.keys(p.env || {}),
        env: p.env || {},
        url: p.url,
        headerKeys: Object.keys(p.headers || {}),
        headers: p.headers || {},
        access: p.access,
        disabledTools: p.disabledTools,
        workspaceScope: p.workspaceScope || 'all',
        workspaceIds: p.workspaceIds || [],
        oauthClientId: p.oauthClientId || '',
        oauth: p.transport === 'http' ? summarizeOAuthState(p.oauth, runtimeSnap.authRequired) : { state: 'none' },
        oauthInFlight: this.oauthFlows.has(p.id),
        timeoutMs: p.timeoutMs,
        setupHint: p.setupHint,
        homepage: p.homepage,
        presetId: p.presetId,
        runtime: {
          ...runtimeSnap,
          ...(cooldownRemainingMs > 0 ? { cooldownRemainingMs } : {}),
        },
        tools,
        resources: (client?.resources ?? []).slice(0, 24).map((r) => ({
          uri: r.uri,
          name: r.name || r.uri,
          description: String(r.description || '').slice(0, 160),
        })),
        prompts: (client?.prompts ?? []).slice(0, 24).map((pr) => ({
          name: pr.name,
          description: String(pr.description || '').slice(0, 160),
        })),
        logs: (client?.logs ?? []).slice(-40),
      };
    });
    return {
      supported: true,
      platform: this.platform,
      runtimes: detectRuntimes({ toolsDir: this.toolsDir, platform: this.platform }),
      presets: getPluginPresets(this.platform),
      protectionWarning: this.store.protectionWarning,
      plugins: installed,
      summary: this.publicState(),
    };
  }

  async savePlugin(input: any) {
    const prev = input?.id ? this.store.get(String(input.id).trim().toLowerCase()) : null;
    const saved = this.store.upsert(input);
    const nextFingerprint = computePluginConfigFingerprint(saved);
    const oldClient = this.clients.get(saved.id);
    const configChanged = !oldClient || oldClient.configFingerprint !== nextFingerprint;
    if (oldClient && (configChanged || !saved.enabled)) {
      oldClient.close(false);
      this.clients.delete(saved.id);
    }
    if (configChanged) this.resetCooldown(saved.id);
    if (saved.enabled) {
      await this.startClientWithBackoff(saved, { force: configChanged }).catch(() => {});
    } else if (prev?.enabled) {
      this.notifyChanged();
    }
    this.notifyChanged();
    return { plugin: saved, status: this.uiStatus() };
  }

  async importJson(rawJson: string, customName?: string, workspaceId?: string) {
    const existingIds = new Set(this.store.list().map((p) => p.id));
    const parsed = parseMcpSmartImport(rawJson, existingIds, customName);
    const added = parsed.map((item): PluginConfig => workspaceId
      ? { ...item, enabled: false, workspaceScope: 'only', workspaceIds: [workspaceId] }
      : item);
    this.store.addImported(added);
    return { added: added.map((p) => p.id), status: this.uiStatus() };
  }

  setWorkspaceScope(id: string, workspaceScope: PluginWorkspaceScope, workspaceIds: string[] = []) {
    const plugin = this.store.get(id);
    if (!plugin) fail('PLUGIN_NOT_FOUND');
    this.store.patch(id, {
      workspaceScope,
      workspaceIds: Array.isArray(workspaceIds) ? workspaceIds : [],
    });
    this.notifyChanged();
    return { ok: true, status: this.uiStatus() };
  }

  async startOAuthSignIn(id: string): Promise<{ authUrl: string; status: any }> {
    const plugin = this.store.get(id);
    if (!plugin) fail('PLUGIN_NOT_FOUND');
    if (plugin.transport !== 'http' || !plugin.url) fail('OAUTH_HTTP_ONLY');

    const prevFlow = this.oauthFlows.get(id);
    if (prevFlow) {
      prevFlow.cancel();
      this.oauthFlows.delete(id);
    }

    const client = this.clients.get(id);
    const flow = await startLoopbackOAuthFlow({
      mcpUrl: plugin.url,
      wwwAuthenticate: client?.lastWwwAuthenticate ?? null,
      manualClientId: plugin.oauthClientId || null,
      ...(this.fetchFn ? { fetchFn: this.fetchFn } : {}),
    });
    this.oauthFlows.set(id, flow);
    this.notifyChanged();

    void flow.completion
      .then(async (record) => {
        if (this.oauthFlows.get(id) === flow) this.oauthFlows.delete(id);
        this.store.patch(id, { oauth: record });
        const latest = this.store.get(id);
        const existingClient = this.clients.get(id);
        if (existingClient) {
          existingClient.authRequired = false;
          existingClient.close(false);
          this.clients.delete(id);
        }
        this.resetCooldown(id);
        if (latest?.enabled) {
          await this.startClientWithBackoff(latest, { force: true }).catch(() => {});
        }
        this.notifyChanged();
      })
      .catch(() => {
        if (this.oauthFlows.get(id) === flow) this.oauthFlows.delete(id);
        this.notifyChanged();
      });

    return { authUrl: flow.authUrl, status: this.uiStatus() };
  }

  async signOutOAuth(id: string) {
    const plugin = this.store.get(id);
    if (!plugin) fail('PLUGIN_NOT_FOUND');
    const prevFlow = this.oauthFlows.get(id);
    if (prevFlow) {
      prevFlow.cancel();
      this.oauthFlows.delete(id);
    }
    if (plugin.oauth) {
      await revokeOAuthToken(plugin.oauth, { ...(this.fetchFn ? { fetchFn: this.fetchFn } : {}) }).catch(() => {});
      this.store.patch(id, { oauth: null });
    }
    const existingClient = this.clients.get(id);
    if (existingClient) {
      existingClient.close(true);
      this.clients.delete(id);
    }
    this.notifyChanged();
    return { ok: true, status: this.uiStatus() };
  }

  async installPreset(presetId: string) {
    const preset = getPluginPresets(this.platform).find((p) => p.presetId === presetId);
    if (!preset) fail('PLUGIN_PRESET_NOT_FOUND');
    const existing = this.store.get(preset.id);
    const existingIds = new Set(this.store.list().map((p) => p.id));
    const id = existing ? existing.id : sanitizePluginId(preset.id, existingIds);
    const saved = this.store.upsert({
      id,
      name: preset.name,
      description: preset.description,
      category: preset.category,
      risk: preset.risk,
      enabled: existing?.enabled ?? false,
      transport: preset.transport,
      command: preset.command || '',
      args: preset.args || [],
      url: preset.url || '',
      access: preset.access || 'full',
      setupHint: preset.setupHint || '',
      homepage: preset.homepage || '',
      presetId: preset.presetId,
    });
    this.notifyChanged();
    return { plugin: saved, status: this.uiStatus() };
  }

  async setEnabled(id: string, enabled: boolean) {
    const plugin = this.store.patch(id, { enabled: Boolean(enabled) });
    if (!plugin.enabled) {
      const client = this.clients.get(id);
      if (client) {
        client.close(true);
        this.clients.delete(id);
      }
      this.resetCooldown(id);
      this.notifyChanged();
      return { ok: true, status: this.uiStatus() };
    }
    try {
      const client = await this.startClientWithBackoff(plugin, { force: true });
      this.cachedTools.set(id, client.tools.slice());
      this.notifyChanged();
      return { ok: true, status: this.uiStatus() };
    } catch (err: any) {
      this.notifyChanged();
      return { ok: false, error: err?.message || 'PLUGIN_START_FAILED', status: this.uiStatus() };
    }
  }

  async testPlugin(id: string) {
    const plugin = this.store.get(id);
    if (!plugin) fail('PLUGIN_NOT_FOUND');
    const old = this.clients.get(id);
    if (old) {
      old.close(false);
      this.clients.delete(id);
    }
    this.resetCooldown(id);
    const client = this.getClient(plugin);
    try {
      await client.ensureStarted();
      const discovered = client.tools.slice();
      this.cachedTools.set(id, discovered);
      if (!plugin.enabled) {
        client.close(true);
        this.clients.delete(id);
      }
      this.notifyChanged();
      return {
        ok: true,
        toolCount: discovered.length,
        tools: discovered.map((t) => ({ name: t.name, description: String(t.description || '').slice(0, 180) })),
        status: this.uiStatus(),
      };
    } catch (err: any) {
      const logs = (client.logs || []).slice(-20);
      if (!plugin.enabled) {
        client.close(false);
        this.clients.delete(id);
      }
      this.notifyChanged();
      return {
        ok: false,
        error: err?.message || 'PLUGIN_TEST_FAILED',
        logs,
        status: this.uiStatus(),
      };
    }
  }

  setToolEnabled(id: string, toolName: string, enabled: boolean) {
    const plugin = this.store.get(id);
    if (!plugin) fail('PLUGIN_NOT_FOUND');
    const set = new Set(plugin.disabledTools || []);
    if (enabled) set.delete(toolName);
    else set.add(toolName);
    this.store.patch(id, { disabledTools: [...set] });
    this.notifyChanged();
    return { ok: true, status: this.uiStatus() };
  }

  deletePlugin(id: string) {
    const client = this.clients.get(id);
    if (client) {
      client.close(true);
      this.clients.delete(id);
    }
    this.cachedTools.delete(id);
    this.resetCooldown(id);
    this.store.remove(id);
    this.notifyChanged();
    return { ok: true, status: this.uiStatus() };
  }

  disableAll() {
    for (const client of this.clients.values()) client.close(true);
    this.clients.clear();
    this.cooldowns.clear();
    this.store.disableAll();
    this.notifyChanged();
    return { ok: true, status: this.uiStatus() };
  }

  getLogs(id: string) {
    const client = this.clients.get(id);
    return { id, logs: (client?.logs ?? []).slice(-100) };
  }

  async searchRegistry(query: string) {
    return searchMcpRegistry(query);
  }

  isToolReadOnly(pluginId: string, toolName: string): boolean {
    const plugin = this.store.get(pluginId);
    if (!plugin) return false;
    if (plugin.access === 'read') return true;
    const client = this.clients.get(pluginId);
    const tool = client?.tools?.find((t) => t?.name === toolName);
    return tool ? isToolDeclaredReadOnly(tool) : false;
  }

  async normalizeContent(rawContent: any): Promise<any[]> {
    const items = Array.isArray(rawContent) ? rawContent : [];
    const out: any[] = [];
    let totalBytes = 0;

    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      if (item.type === 'text') {
        let text = String(item.text ?? '');
        if (text.length > MAX_TEXT_ITEM_CHARS) {
          text = text.slice(0, MAX_TEXT_ITEM_CHARS) + `\n… [truncated, ${text.length} chars total]`;
        }
        const b = Buffer.byteLength(text, 'utf8') + 32;
        if (totalBytes + b > MAX_TOOL_RESULT_BYTES) {
          const remain = Math.max(0, MAX_TOOL_RESULT_BYTES - totalBytes - 120);
          if (remain > 64) {
            out.push({ type: 'text', text: text.slice(0, remain) + '\n… [truncated to fit remote transport limit]' });
          }
          break;
        }
        totalBytes += b;
        out.push({ type: 'text', text });
      } else if (item.type === 'image') {
        const budget = Math.max(0, MAX_TOOL_RESULT_BYTES - totalBytes - 4096);
        const compressed = await compressPluginImage(item, {
          bridgeUrl: this.bridgeUrl,
          bridgeToken: this.bridgeToken,
          maxBase64Bytes: Math.min(220000, budget),
        });
        if (!compressed) continue;
        const note = compressed._note;
        const cleanBlock =
          compressed.type === 'image'
            ? { type: 'image', data: compressed.data, mimeType: compressed.mimeType }
            : { type: 'text', text: compressed.text };
        const b = Buffer.byteLength(JSON.stringify(cleanBlock), 'utf8');
        if (totalBytes + b <= MAX_TOOL_RESULT_BYTES) {
          totalBytes += b;
          out.push(cleanBlock);
          if (note) {
            out.push({ type: 'text', text: note });
            totalBytes += Buffer.byteLength(note, 'utf8') + 32;
          }
        } else {
          out.push({ type: 'text', text: '[Additional image omitted to stay within remote transport size limit.]' });
        }
      } else if (item.type === 'resource' && item.resource) {
        const uri = item.resource.uri || '';
        const text = typeof item.resource.text === 'string' ? item.resource.text.slice(0, 8000) : '';
        const rendered = text ? `[Resource ${uri}]\n${text}` : `[Resource ${uri}]`;
        const b = Buffer.byteLength(rendered, 'utf8') + 32;
        if (totalBytes + b <= MAX_TOOL_RESULT_BYTES) {
          totalBytes += b;
          out.push({ type: 'text', text: rendered });
        }
      }
    }

    if (!out.length) {
      out.push({ type: 'text', text: '(plugin returned empty result)' });
    }
    return out;
  }

  async execute(
    pluginId: string,
    toolName: string,
    args: Record<string, any> = {},
    { signal = null, workspaceCtx = null }: { signal?: AbortSignal | null; workspaceCtx?: WorkspaceScopeContext | null } = {},
  ): Promise<Record<string, any>> {
    const plugin = this.store.get(pluginId);
    if (!plugin || !plugin.enabled) fail('PLUGIN_DISABLED');
    if (!isPluginEnabledForWorkspace(plugin, workspaceCtx)) fail('PLUGIN_OUT_OF_SCOPE');
    if ((plugin.disabledTools || []).includes(toolName)) fail('PLUGIN_TOOL_DISABLED');

    const client = await this.startClientWithBackoff(plugin);
    const meta = client.tools.find((t) => t?.name === toolName);
    if (!meta) fail('PLUGIN_TOOL_NOT_FOUND');
    const readOnly = isToolDeclaredReadOnly(meta);
    if (plugin.access === 'read' && !readOnly) fail('PLUGIN_READONLY');

    const res = await client.callTool(toolName, args && typeof args === 'object' && !Array.isArray(args) ? args : {}, { signal });
    const content = await this.normalizeContent(res?.content);
    const isErr = Boolean(res?.isError);
    return {
      version: 1,
      ok: !isErr,
      ...(readOnly ? {} : { committed: true }),
      calls: 1,
      response: {
        ...(isErr ? { isError: true } : {}),
        content,
      },
    };
  }

  async readResource(
    pluginId: string,
    uri: string,
    { signal = null, workspaceCtx = null }: { signal?: AbortSignal | null; workspaceCtx?: WorkspaceScopeContext | null } = {},
  ): Promise<Record<string, any>> {
    const plugin = this.store.get(pluginId);
    if (!plugin || !plugin.enabled) fail('PLUGIN_DISABLED');
    if (!isPluginEnabledForWorkspace(plugin, workspaceCtx)) fail('PLUGIN_OUT_OF_SCOPE');
    if (typeof uri !== 'string' || !uri.trim() || uri.length > 2048) fail('INVALID_RESOURCE_URI');
    const client = await this.startClientWithBackoff(plugin);
    const res = await client.readResource(uri.trim(), { signal });
    const rawList = Array.isArray(res?.contents) ? res.contents : [];
    const normalizedItems: any[] = [];
    for (const item of rawList) {
      if (!item || typeof item !== 'object') continue;
      if (typeof item.text === 'string') {
        normalizedItems.push({ type: 'text', text: `[Resource ${item.uri || uri}]\n${item.text}` });
      } else if (typeof item.blob === 'string' && typeof item.mimeType === 'string' && item.mimeType.startsWith('image/')) {
        normalizedItems.push({ type: 'image', data: item.blob, mimeType: item.mimeType });
      } else {
        normalizedItems.push({ type: 'text', text: `[Resource ${item.uri || uri} (${item.mimeType || 'binary'})]` });
      }
    }
    const content = await this.normalizeContent(normalizedItems);
    return {
      version: 1,
      ok: true,
      calls: 1,
      response: { content },
    };
  }

  async getPrompt(
    pluginId: string,
    promptName: string,
    args: Record<string, string> = {},
    { signal = null, workspaceCtx = null }: { signal?: AbortSignal | null; workspaceCtx?: WorkspaceScopeContext | null } = {},
  ): Promise<Record<string, any>> {
    const plugin = this.store.get(pluginId);
    if (!plugin || !plugin.enabled) fail('PLUGIN_DISABLED');
    if (!isPluginEnabledForWorkspace(plugin, workspaceCtx)) fail('PLUGIN_OUT_OF_SCOPE');
    if (typeof promptName !== 'string' || !promptName.trim() || promptName.length > 128) fail('INVALID_PROMPT_NAME');
    const client = await this.startClientWithBackoff(plugin);
    const safeArgs: Record<string, string> = {};
    if (args && typeof args === 'object' && !Array.isArray(args)) {
      for (const [k, v] of Object.entries(args)) {
        if (k && v !== undefined && v !== null) safeArgs[k] = String(v);
      }
    }
    const res = await client.getPrompt(promptName.trim(), safeArgs, { signal });
    const parts: string[] = [];
    if (typeof res?.description === 'string' && res.description.trim()) {
      parts.push(`Prompt: ${promptName.trim()}\nDescription: ${res.description.trim()}`);
    }
    const msgs = Array.isArray(res?.messages) ? res.messages : [];
    for (const m of msgs) {
      const role = m?.role ? `[${m.role}]` : '[message]';
      const c = m?.content;
      if (typeof c === 'string') parts.push(`${role}\n${c}`);
      else if (c?.type === 'text' && typeof c.text === 'string') parts.push(`${role}\n${c.text}`);
      else if (c?.type === 'resource' && c.resource?.text) parts.push(`${role} (resource ${c.resource.uri || ''})\n${c.resource.text}`);
    }
    const content = await this.normalizeContent([{ type: 'text', text: parts.join('\n\n') || '(empty prompt)' }]);
    return {
      version: 1,
      ok: true,
      calls: 1,
      response: { content },
    };
  }

  async close(): Promise<void> {
    for (const flow of this.oauthFlows.values()) {
      try {
        flow.cancel();
      } catch {}
    }
    this.oauthFlows.clear();
    for (const client of this.clients.values()) {
      try {
        client.close(false);
      } catch {}
    }
    this.clients.clear();
    this.cooldowns.clear();
  }
}
