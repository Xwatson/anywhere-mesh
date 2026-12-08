import { createHash } from 'node:crypto';
import { fail } from '../execution/protocol.mjs';
import { compressPluginImage } from './image-compress.mjs';
import { createMcpPluginClient } from './mcp-client.mjs';
import { detectRuntimes, getPluginPresets, searchMcpRegistry } from './presets.mjs';
import { PluginStore, parseMcpJsonImport, sanitizePluginId } from './store.mjs';

export const MAX_EXPOSED_TOOLS = 96;
export const MAX_SANDBOX_TOOLS_BYTES = 180000;
const MAX_SINGLE_SCHEMA_BYTES = 12000;
const MAX_TOOL_RESULT_BYTES = 310000;
const MAX_TEXT_ITEM_CHARS = 32000;

export function makeExposedToolName(pluginId, toolName, used = new Set()) {
  const safePlugin = String(pluginId || '').toLowerCase().replace(/[^a-z0-9_-]+/g, '_').slice(0, 24);
  const safeTool = String(toolName || '').replace(/[^a-zA-Z0-9_-]+/g, '_').replace(/^_+|_+$/g, '') || 'tool';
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

function sanitizeInputSchema(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { type: 'object', properties: {} };
  }
  let normalized;
  try {
    normalized = JSON.parse(JSON.stringify(raw));
  } catch {
    return { type: 'object', properties: {} };
  }
  if (normalized.type !== 'object') {
    normalized = { type: 'object', properties: normalized.properties && typeof normalized.properties === 'object' ? normalized.properties : {} };
  }
  if (!normalized.properties || typeof normalized.properties !== 'object' || Array.isArray(normalized.properties)) {
    normalized.properties = {};
  }
  delete normalized.$schema;
  if (Buffer.byteLength(JSON.stringify(normalized), 'utf8') > MAX_SINGLE_SCHEMA_BYTES) {
    // Fallback compact schema preserving top-level property names/types
    const compactProps = {};
    for (const [k, v] of Object.entries(normalized.properties).slice(0, 24)) {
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

function isToolDeclaredReadOnly(tool) {
  if (tool?.annotations && typeof tool.annotations.readOnlyHint === 'boolean') {
    return tool.annotations.readOnlyHint;
  }
  const lower = String(tool?.name || '').toLowerCase();
  return /^(?:get|list|read|inspect|snapshot|screenshot|status|search|find|query|describe|view|take_snapshot|take_screenshot|list_pages|list_console|list_network)/.test(lower);
}

export class PluginManager {
  constructor({
    stateDir = null,
    toolsDir = null,
    bridgeUrl = null,
    bridgeToken = null,
    secretProtection = null,
    onChange = null,
    platform = process.platform,
  } = {}) {
    this.stateDir = stateDir;
    this.toolsDir = toolsDir;
    this.bridgeUrl = bridgeUrl;
    this.bridgeToken = bridgeToken;
    this.onChange = onChange;
    this.platform = platform;
    this.clients = new Map(); // pluginId -> StdioMcpClient | HttpMcpClient
    this.cachedTools = new Map(); // pluginId -> tools[] from last successful discovery
    this.exposedIndex = new Map(); // exposedName -> { pluginId, toolName, readOnly }
    this.toolsTruncated = false;
    this.store = new PluginStore(stateDir, {
      secretProtection,
      onChange: () => this.notifyChanged(),
    });
  }

  notifyChanged() {
    this.rebuildIndex();
    this.onChange?.(this.publicState());
  }

  getClient(plugin) {
    let client = this.clients.get(plugin.id);
    if (client && client.config.updatedAt === plugin.updatedAt) return client;
    if (client) {
      client.close(false);
      this.clients.delete(plugin.id);
    }
    client = createMcpPluginClient(plugin, {
      toolsDir: this.toolsDir,
      onStateChange: () => {
        this.rebuildIndex();
        this.onChange?.(this.publicState());
      },
    });
    this.clients.set(plugin.id, client);
    return client;
  }

  async initEnabled() {
    const enabled = this.store.list().filter(p => p.enabled);
    if (!enabled.length) return;
    await Promise.allSettled(enabled.map(p => this.getClient(p).ensureStarted()));
    this.notifyChanged();
  }

  rebuildIndex() {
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

  exposedTools() {
    const usedNames = new Set();
    const out = [];
    let bytes = 2;
    this.toolsTruncated = false;

    for (const plugin of this.store.list()) {
      if (!plugin.enabled) continue;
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

  publicState() {
    const all = this.store.list();
    const active = [];
    let toolCount = 0;
    for (const p of all) {
      if (!p.enabled) continue;
      const client = this.clients.get(p.id);
      const disabled = new Set(p.disabledTools || []);
      const ready = client?.status === 'ready';
      const activeTools = ready
        ? (client.tools || []).filter(t => t?.name && !disabled.has(t.name) && (p.access !== 'read' || isToolDeclaredReadOnly(t))).length
        : 0;
      toolCount += activeTools;
      active.push({
        id: p.id,
        name: p.name,
        category: p.category,
        risk: p.risk,
        access: p.access,
        status: client?.status ?? 'idle',
        toolCount: activeTools,
        ...(client?.instructions ? { instructions: client.instructions.slice(0, 300) } : {}),
      });
    }
    return {
      installedCount: all.length,
      enabledCount: active.length,
      toolCount,
      truncated: this.toolsTruncated,
      active,
    };
  }

  uiStatus() {
    const installed = this.store.list().map(p => {
      const client = this.clients.get(p.id);
      const disabled = new Set(p.disabledTools || []);
      const rawTools = Array.isArray(client?.tools) && client.tools.length
        ? client.tools
        : (this.cachedTools.get(p.id) ?? []);
      const tools = rawTools.map(t => ({
        name: t.name,
        description: String(t.description || '').slice(0, 220),
        readOnly: isToolDeclaredReadOnly(t),
        enabled: !disabled.has(t.name) && (p.access !== 'read' || isToolDeclaredReadOnly(t)),
        blockedByReadOnly: p.access === 'read' && !isToolDeclaredReadOnly(t),
      }));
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
        timeoutMs: p.timeoutMs,
        setupHint: p.setupHint,
        homepage: p.homepage,
        presetId: p.presetId,
        runtime: client?.snapshot() ?? { status: 'idle', lastError: null, toolCount: 0, serverInfo: null, instructions: '', pid: null },
        tools,
        logs: (client?.logs ?? []).slice(-40),
      };
    });
    return {
      supported: true,
      platform: this.platform,
      runtimes: detectRuntimes({ toolsDir: this.toolsDir, platform: this.platform }),
      presets: getPluginPresets(this.platform),
      plugins: installed,
      summary: this.publicState(),
    };
  }

  async savePlugin(input) {
    const prev = input?.id ? this.store.get(String(input.id).trim().toLowerCase()) : null;
    const saved = this.store.upsert(input);
    const oldClient = this.clients.get(saved.id);
    if (oldClient) {
      oldClient.close(false);
      this.clients.delete(saved.id);
    }
    if (saved.enabled) {
      await this.getClient(saved).ensureStarted().catch(() => {});
    } else if (prev?.enabled) {
      this.notifyChanged();
    }
    this.notifyChanged();
    return { plugin: saved, status: this.uiStatus() };
  }

  async importJson(rawJson) {
    const existingIds = new Set(this.store.list().map(p => p.id));
    const parsed = parseMcpJsonImport(rawJson, existingIds);
    const added = [];
    for (const item of parsed) {
      added.push(this.store.upsert(item));
    }
    this.notifyChanged();
    return { added: added.map(p => p.id), status: this.uiStatus() };
  }

  async installPreset(presetId) {
    const preset = getPluginPresets(this.platform).find(p => p.presetId === presetId);
    if (!preset) fail('PLUGIN_PRESET_NOT_FOUND');
    const existing = this.store.get(preset.id);
    const existingIds = new Set(this.store.list().map(p => p.id));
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

  async setEnabled(id, enabled) {
    const plugin = this.store.patch(id, { enabled: Boolean(enabled) });
    if (!plugin.enabled) {
      const client = this.clients.get(id);
      if (client) {
        client.close(true);
        this.clients.delete(id);
      }
      this.notifyChanged();
      return { ok: true, status: this.uiStatus() };
    }
    const client = this.getClient(plugin);
    try {
      await client.ensureStarted();
      this.cachedTools.set(id, client.tools.slice());
      this.notifyChanged();
      return { ok: true, status: this.uiStatus() };
    } catch (err) {
      this.notifyChanged();
      return { ok: false, error: err?.message || 'PLUGIN_START_FAILED', status: this.uiStatus() };
    }
  }

  async testPlugin(id) {
    const plugin = this.store.get(id);
    if (!plugin) fail('PLUGIN_NOT_FOUND');
    const old = this.clients.get(id);
    if (old) {
      old.close(false);
      this.clients.delete(id);
    }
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
        tools: discovered.map(t => ({ name: t.name, description: String(t.description || '').slice(0, 180) })),
        status: this.uiStatus(),
      };
    } catch (err) {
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

  setToolEnabled(id, toolName, enabled) {
    const plugin = this.store.get(id);
    if (!plugin) fail('PLUGIN_NOT_FOUND');
    const set = new Set(plugin.disabledTools || []);
    if (enabled) set.delete(toolName);
    else set.add(toolName);
    this.store.patch(id, { disabledTools: [...set] });
    this.notifyChanged();
    return { ok: true, status: this.uiStatus() };
  }

  deletePlugin(id) {
    const client = this.clients.get(id);
    if (client) {
      client.close(true);
      this.clients.delete(id);
    }
    this.cachedTools.delete(id);
    this.store.remove(id);
    this.notifyChanged();
    return { ok: true, status: this.uiStatus() };
  }

  disableAll() {
    for (const client of this.clients.values()) client.close(true);
    this.clients.clear();
    this.store.disableAll();
    this.notifyChanged();
    return { ok: true, status: this.uiStatus() };
  }

  getLogs(id) {
    const client = this.clients.get(id);
    return { id, logs: (client?.logs ?? []).slice(-100) };
  }

  async searchRegistry(query) {
    return searchMcpRegistry(query);
  }

  isToolReadOnly(pluginId, toolName) {
    const plugin = this.store.get(pluginId);
    if (!plugin) return false;
    if (plugin.access === 'read') return true;
    const client = this.clients.get(pluginId);
    const tool = client?.tools?.find(t => t?.name === toolName);
    return tool ? isToolDeclaredReadOnly(tool) : false;
  }

  async normalizeContent(rawContent) {
    const items = Array.isArray(rawContent) ? rawContent : [];
    const out = [];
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
          if (remain > 64) out.push({ type: 'text', text: text.slice(0, remain) + '\n… [truncated to fit remote transport limit]' });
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
        delete compressed._note;
        const b = Buffer.byteLength(JSON.stringify(compressed), 'utf8');
        if (totalBytes + b <= MAX_TOOL_RESULT_BYTES) {
          totalBytes += b;
          out.push(compressed);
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

  async execute(pluginId, toolName, args = {}, { signal = null } = {}) {
    const plugin = this.store.get(pluginId);
    if (!plugin || !plugin.enabled) fail('PLUGIN_DISABLED');
    if ((plugin.disabledTools || []).includes(toolName)) fail('PLUGIN_TOOL_DISABLED');

    const client = this.getClient(plugin);
    await client.ensureStarted();
    const meta = client.tools.find(t => t?.name === toolName);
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

  async close() {
    for (const client of this.clients.values()) {
      try { client.close(false); } catch {}
    }
    this.clients.clear();
  }
}
