import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, unlinkSync } from 'node:fs';
import http from 'node:http';
import { extname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { CATALOG, isPluginToolName, listTools, normalize } from '../../workspace/catalog.ts';
import { assertIdentity } from '../../execution/grants.ts';
import { hash } from '../../execution/protocol.ts';
import {
  MEMORY_TOOLS,
  MEMORY_TOOL_NAMES,
  executeMemoryTool,
} from '../memory.ts';
import {
  appendAgyWarning,
  boundEventInput,
  summarizeCallArgs,
} from '../tool-budget.ts';

export const IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
export const WORKSPACE_TOOL_NAMES = new Set(CATALOG.map((tool) => tool.name));

export const SESSION_TOOLS = [
  {
    name: 'session_read_attachment',
    description: 'Read a file attached by the user in this conversation (text, code, log, or PDF text). Specify attachment ID or filename.',
    inputSchema: {
      type: 'object',
      properties: {
        attachment: { type: 'string', minLength: 1, maxLength: 200, description: 'Attachment ID or filename shown in the conversation.' },
        offset: { type: 'integer', minimum: 1, maximum: 1000000, default: 1 },
        length: { type: 'integer', minimum: 1, maximum: 500, default: 200 },
      },
      required: ['attachment'],
      additionalProperties: false,
    },
  },
  {
    name: 'session_send_attachment',
    description: 'Copy a UTF-8 text attachment uploaded in this conversation into the bound project workspace (requires edit or full access).',
    inputSchema: {
      type: 'object',
      properties: {
        attachment: { type: 'string', minLength: 1, maxLength: 200, description: 'Attachment ID or filename.' },
        path: { type: 'string', minLength: 1, maxLength: 512, description: 'Destination path relative to workspace root.' },
        expectedRevision: { type: ['string', 'null'], pattern: '^file-v1:[a-f0-9]{64}$', description: 'Null to create a new file, or the last read revision to overwrite.' },
      },
      required: ['attachment', 'path', 'expectedRevision'],
      additionalProperties: false,
    },
  },
  {
    name: 'session_show_image',
    description: 'Display one or more image files (PNG, JPG, GIF, WebP, SVG, ICO, BMP, AVIF) from the bound workspace inline in the chat for the user to inspect.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', minLength: 1, maxLength: 512, description: 'Workspace-relative path to a single image file.' },
        paths: { type: 'array', items: { type: 'string', minLength: 1, maxLength: 512 }, minItems: 1, maxItems: 4, description: 'Up to 4 workspace-relative image paths to display as a gallery.' },
        caption: { type: 'string', maxLength: 400, description: 'Optional short caption shown with the image(s).' },
      },
      additionalProperties: false,
    },
  },
];

export const THINKING_LANGUAGE_INSTRUCTIONS =
  "Language preference: Match the user's language in both your internal reasoning / thinking summaries and your final replies. 当用户使用中文提问时，思考过程与思考摘要也请尽量使用简体中文输出（代码标识符、文件路径、命令、报错原文与专有名词保持原文）。";

export function describeAttachments(text: string, atts: any[] = [], localFiles: any[] = []): string {
  let out = text;
  if (atts?.length) {
    const lines = atts.map(
      (a) => `- ${a.name} (id: ${a.id}, ${a.mime}, ${a.size} bytes${IMAGE_MIMES.has(a.mime) ? ', attached inline as image' : ''})`,
    );
    out += `\n\n[Attached files]\n${lines.join('\n')}`;
  }
  if (localFiles?.length) {
    const lines = localFiles.map((f) => {
      const meta: string[] = [];
      if (f.isDirectory) meta.push('directory');
      if (f.mime && !f.isDirectory) meta.push(f.mime);
      if (typeof f.size === 'number' && f.size >= 0 && !f.isDirectory) meta.push(`${f.size} bytes`);
      const extra = meta.length ? ` (${meta.join(', ')})` : '';
      return `- ${f.name}: ${f.path}${extra}`;
    });
    out += `\n\n[Local file references on user device (not uploaded; inspect directly by path)]\n${lines.join('\n')}`;
  }
  return out;
}

export function extractPdfText(filePath: string): Promise<string> {
  return new Promise((resolve, reject) =>
    execFile(
      'pdftotext',
      ['-layout', '-enc', 'UTF-8', filePath, '-'],
      { timeout: 30000, maxBuffer: 20 * 1024 * 1024 },
      (err, stdout) => (err ? reject(err) : resolve(stdout)),
    ),
  );
}

/**
 * Checks whether a regex pattern is safe for Go's RE2 engine (used by Antigravity / Gemini tool validation).
 * Rejects lookarounds, backreferences, possessive quantifiers, and excessively long patterns.
 */
export function isRe2SafePattern(pattern: string): boolean {
  if (typeof pattern !== 'string' || pattern.length > 65536) return false;
  let inClass = false;
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (ch === '\\') {
      const next = pattern[i + 1];
      if (next === undefined) return false;
      // Backreferences \1..\9 are unsupported in RE2 (except octal \0 or \10+ in classes).
      if (!inClass && next >= '1' && next <= '9' && !/^[0-7]$/.test(pattern[i + 2] ?? '')) {
        return false;
      }
      i += 1;
      continue;
    }
    if (inClass) {
      if (ch === ']') inClass = false;
      continue;
    }
    if (ch === '[') {
      inClass = true;
      continue;
    }
    if (ch === '(' && pattern[i + 1] === '?') {
      const tag = pattern[i + 2];
      // Reject lookahead (?= (?! , lookbehind (?<= (?<! , atomic (?> , conditional (?(
      if (tag === '=' || tag === '!' || tag === '>' || tag === '(') return false;
      if (tag === '<' && (pattern[i + 3] === '=' || pattern[i + 3] === '!')) return false;
    }
  }
  return true;
}

const SCHEMA_MAP_KEYS = new Set(['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas']);
const SCHEMA_SINGLE_KEYS = new Set([
  'additionalItems',
  'additionalProperties',
  'unevaluatedItems',
  'unevaluatedProperties',
  'contains',
  'propertyNames',
  'not',
  'if',
  'then',
  'else',
]);
const SCHEMA_ARRAY_KEYS = new Set(['anyOf', 'oneOf', 'allOf', 'prefixItems']);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isArraySchemaType(type: unknown): boolean {
  if (typeof type === 'string') return type.toLowerCase() === 'array';
  return Array.isArray(type) && type.some((t) => typeof t === 'string' && t.toLowerCase() === 'array');
}

function normalizeSchemaNode(value: unknown, depth: number, ancestors: Set<object>): unknown {
  if (!isPlainRecord(value) || depth >= 48 || ancestors.has(value)) return value;
  ancestors.add(value);
  try {
    let out: Record<string, unknown> = value;
    const copy = (): Record<string, unknown> => (out === value ? (out = { ...value }) : out);

    let arrayType = false;
    let hasItems = false;
    let currentItems: unknown;

    for (const key of Object.keys(value)) {
      const field = value[key];
      if (key === 'type') {
        arrayType = isArraySchemaType(field);
      } else if (key === 'items') {
        hasItems = true;
        currentItems = field;
      } else if (key === 'pattern' && typeof field === 'string') {
        if (!isRe2SafePattern(field)) delete copy().pattern;
      } else if ((SCHEMA_MAP_KEYS.has(key) || key === 'dependencies') && isPlainRecord(field)) {
        let mapOut: Record<string, unknown> | null = null;
        for (const subKey of Object.keys(field)) {
          if (key === 'patternProperties' && !isRe2SafePattern(subKey)) {
            mapOut ??= { ...field };
            delete mapOut[subKey];
            continue;
          }
          const subVal = field[subKey];
          if (key === 'dependencies' && !isPlainRecord(subVal)) continue;
          const next = normalizeSchemaNode(subVal, depth + 1, ancestors);
          if (next !== subVal) {
            mapOut ??= { ...field };
            mapOut[subKey] = next;
          }
        }
        if (mapOut) copy()[key] = mapOut;
      } else if (SCHEMA_SINGLE_KEYS.has(key) && isPlainRecord(field)) {
        const next = normalizeSchemaNode(field, depth + 1, ancestors);
        if (next !== field) copy()[key] = next;
      } else if (SCHEMA_ARRAY_KEYS.has(key) && Array.isArray(field)) {
        let arrOut: unknown[] | null = null;
        for (let i = 0; i < field.length; i += 1) {
          const next = normalizeSchemaNode(field[i], depth + 1, ancestors);
          if (next !== field[i]) {
            arrOut ??= [...field];
            arrOut[i] = next;
          }
        }
        if (arrOut) copy()[key] = arrOut;
      }
    }

    if (arrayType) {
      if (!hasItems || currentItems === undefined || currentItems === true || currentItems === false) {
        copy().items = { type: 'string' };
      } else if (Array.isArray(currentItems)) {
        const objs = currentItems.filter(isPlainRecord);
        const firstType = objs.length && typeof objs[0]!.type === 'string' ? objs[0]!.type : 'string';
        const homogeneous = objs.length === currentItems.length && objs.every((o) => o.type === firstType);
        copy().items = homogeneous ? { type: firstType } : { type: 'string' };
      } else if (isPlainRecord(currentItems)) {
        const nextItems = normalizeSchemaNode(currentItems, depth + 1, ancestors);
        if (nextItems !== currentItems) copy().items = nextItems;
      }
    } else if (hasItems && isPlainRecord(currentItems)) {
      const nextItems = normalizeSchemaNode(currentItems, depth + 1, ancestors);
      if (nextItems !== currentItems) copy().items = nextItems;
    }

    return out;
  } finally {
    ancestors.delete(value);
  }
}

/**
 * Normalizes MCP tool definitions for strict validators (Antigravity / Gemini):
 * fills missing array `items`, strips Go-RE2 incompatible regex patterns, and ensures `inputSchema.type = 'object'`.
 */
export function normalizeMcpToolForStrictSchema(tool: any): any {
  if (!isPlainRecord(tool)) return tool;
  const schema = tool.inputSchema;
  if (!isPlainRecord(schema)) {
    return { ...tool, inputSchema: { type: 'object', properties: {} } };
  }
  const normalized = normalizeSchemaNode(schema, 0, new Set()) as Record<string, unknown>;
  if (normalized.type === undefined) {
    return { ...tool, inputSchema: { type: 'object', properties: {}, ...normalized } };
  }
  return normalized === schema ? tool : { ...tool, inputSchema: normalized };
}

export interface PerTurnMcpServerHandle {
  socketPath: string;
  token: string;
  close: () => Promise<void>;
}

export interface PerTurnMcpServerOptions {
  mcpDir: string;
  socketPrefix: string;
  tools: any[];
  resources?: any[];
  prompts?: any[];
  strictSchema?: boolean;
  onToolCall: (params: any) => Promise<any>;
  onReadResource?: (params: any) => Promise<any>;
  onGetPrompt?: (params: any) => Promise<any>;
}

/**
 * Starts an ephemeral per-turn Unix-socket HTTP MCP endpoint shared by Antigravity and Claude CLI engines.
 * Protected by a 256-bit Bearer token so cross-user CLI processes (desktop <-> anywhere-wan) can call it safely.
 */
export async function startPerTurnMcpBridgeServer(
  options: PerTurnMcpServerOptions,
): Promise<PerTurnMcpServerHandle> {
  const token = randomBytes(32).toString('hex');
  const exposedTools = options.tools.map(({ name, description, inputSchema }) => {
    const raw = { name, description, inputSchema };
    return options.strictSchema ? normalizeMcpToolForStrictSchema(raw) : raw;
  });
  const exposedResources = Array.isArray(options.resources) ? options.resources : [];
  const exposedPrompts = Array.isArray(options.prompts) ? options.prompts : [];

  const server = http.createServer(async (req, res) => {
    const reply = (status: number, obj: unknown): void => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    if (req.method !== 'POST' || req.url !== '/mcp' || req.headers.authorization !== 'Bearer ' + token) {
      return reply(403, { error: { code: -32001, message: 'Forbidden' } });
    }
    let raw = '';
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > 512 * 1024) {
        return reply(413, { error: { code: -32002, message: 'Too large' } });
      }
    }
    let msg: any;
    try {
      msg = JSON.parse(raw);
    } catch {
      return reply(400, { error: { code: -32700, message: 'Parse error' } });
    }
    if (msg.method === 'tools/list') {
      return reply(200, { result: { tools: exposedTools } });
    }
    if (msg.method === 'tools/call') {
      try {
        const result = await options.onToolCall(msg.params ?? {});
        return reply(200, { result });
      } catch (err: any) {
        return reply(200, {
          result: { isError: true, content: [{ type: 'text', text: err?.message || 'Tool execution failed' }] },
        });
      }
    }
    if (msg.method === 'resources/list') {
      return reply(200, {
        result: {
          resources: exposedResources.map((r: any) => ({
            uri: r.uri,
            name: r.name || r.uri,
            ...(r.description ? { description: `[Plugin: ${r.pluginName || r.pluginId}] ${r.description}` } : { description: `[Plugin: ${r.pluginName || r.pluginId}]` }),
            ...(r.mimeType ? { mimeType: r.mimeType } : {}),
          })),
        },
      });
    }
    if (msg.method === 'resources/read') {
      if (!options.onReadResource) {
        return reply(200, { error: { code: -32601, message: 'Resources not supported' } });
      }
      try {
        const result = await options.onReadResource(msg.params ?? {});
        return reply(200, { result });
      } catch (err: any) {
        return reply(200, { error: { code: -32000, message: err?.message || 'Resource read failed' } });
      }
    }
    if (msg.method === 'prompts/list') {
      return reply(200, {
        result: {
          prompts: exposedPrompts.map((p: any) => ({
            name: `${p.pluginId}:${p.name}`,
            ...(p.description ? { description: `[Plugin: ${p.pluginName || p.pluginId}] ${p.description}` } : { description: `[Plugin: ${p.pluginName || p.pluginId}]` }),
            ...(Array.isArray(p.arguments) ? { arguments: p.arguments } : {}),
          })),
        },
      });
    }
    if (msg.method === 'prompts/get') {
      if (!options.onGetPrompt) {
        return reply(200, { error: { code: -32601, message: 'Prompts not supported' } });
      }
      try {
        const result = await options.onGetPrompt(msg.params ?? {});
        return reply(200, { result });
      } catch (err: any) {
        return reply(200, { error: { code: -32000, message: err?.message || 'Prompt fetch failed' } });
      }
    }
    reply(200, { error: { code: -32601, message: 'Method not found' } });
  });

  mkdirSync(options.mcpDir, { recursive: true });
  const sockPath = join(options.mcpDir, `${options.socketPrefix}-${randomUUID()}.sock`);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(sockPath, resolve);
  });
  chmodSync(sockPath, 0o666);

  return {
    socketPath: sockPath,
    token,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => {
          try { unlinkSync(sockPath); } catch {}
          resolve();
        });
      }),
  };
}

export interface McpWorkspaceBridgeConfig {
  host: any;
  engineName: 'antigravity' | 'claude';
  resultsTable: string;
  unsubmittedTable: string;
  callIdPrefix: string;
  receiptPrefix: string;
}

const turnScope = (t: any) => ({
  sessionId: t.sessionId,
  turnId: t.binding.turnId,
  turnEpoch: t.binding.turnEpoch,
});

/**
 * Reusable MCP tool execution, budget guard, ticket dispatch, polling, result persistence,
 * and reconciliation core shared between Antigravity (ACP) and Claude CLI engines.
 */
export class McpWorkspaceBridge {
  readonly host: any;
  readonly db: any;
  readonly engineName: 'antigravity' | 'claude';
  readonly resultsTable: string;
  readonly unsubmittedTable: string;
  readonly callIdPrefix: string;
  readonly receiptPrefix: string;

  constructor(config: McpWorkspaceBridgeConfig) {
    this.host = config.host;
    this.db = config.host.store;
    this.engineName = config.engineName;
    this.resultsTable = config.resultsTable;
    this.unsubmittedTable = config.unsubmittedTable;
    this.callIdPrefix = config.callIdPrefix;
    this.receiptPrefix = config.receiptPrefix;
  }

  turn(id: string): any { return this.db.get('turns', id); }
  save(id: string, changes: Record<string, any>): void { this.db.put('turns', id, { ...this.turn(id), ...changes }); }
  event(t: any, event: Record<string, any>): void {
    this.db.append(t.sessionId, { ...event, engine: this.engineName });
    this.host.emit('events', t.sessionId);
  }
  broker(t: any, method: string, args?: any): Promise<any> {
    return this.host.broker(this.host.workspace(t.workspaceId), method, args);
  }
  emitNoticeOnce(t: any, guard: any, notice: any): void {
    if (!notice || !guard?.markNoticeEmitted(notice.code)) return;
    this.event(t, { type: 'turn_notice', ...notice });
  }

  listTurnCallsWithLegacy(t: any): any[] {
    const dbCalls = this.db.listTurnCalls(t.id);
    if (!t.calls?.length) return dbCalls;
    const seen = new Set(dbCalls.map((c: any) => c.callId));
    const legacy = t.calls
      .filter((c: any) => c?.id && !seen.has(c.id))
      .map((c: any, idx: number) => ({
        turnId: t.id,
        sessionId: t.sessionId,
        seq: dbCalls.length + idx + 1,
        callId: c.id,
        tool: c.tool,
        effectiveTool: c.tool,
        inputHash: c.inputHash ?? '',
        argsSummary: c.args ?? {},
        operationId: null,
        state: 'pending',
        ok: null,
        consumed: false,
        counted: true,
        legacy: true,
      }));
    return [...dbCalls, ...legacy];
  }

  async workspaceTools(t: any, preloadedRemote: any = null): Promise<any[] & { sandbox?: any }> {
    const remote = preloadedRemote?.grant ? preloadedRemote : await this.broker(t, 'workspace');
    assertIdentity(remote.grant, t.binding);
    if (!remote.confirmed || remote.grant.grantVersion !== t.binding.grantVersion || remote.grant.revoked) {
      throw Error('LOCAL_PERMISSION_CHANGED');
    }
    const tools: any = listTools(remote.grant, true, remote.sandbox?.supportedTools, remote.sandbox).filter(
      (tool: any) => WORKSPACE_TOOL_NAMES.has(tool.name) || isPluginToolName(tool.name),
    );
    if (this.db.attachments(t.sessionId).length) {
      tools.push(SESSION_TOOLS[0]);
      if (tools.some((x: any) => x.name === 'workspace_write_file')) tools.push(SESSION_TOOLS[1]);
    }
    if (tools.some((x: any) => x.name === 'workspace_read_file')) tools.push(SESSION_TOOLS[2]);
    tools.push(...MEMORY_TOOLS);
    tools.sandbox = remote.sandbox;
    return tools;
  }

  async handleSessionReadAttachment(t: any, args: any): Promise<any> {
    const query = String(args?.attachment ?? '').trim();
    const match = this.db.attachments(t.sessionId).find((a: any) => a.id === query || a.name === query);
    if (!match) return { isError: true, content: [{ type: 'text', text: `Attachment not found: ${query}` }] };
    const { att, bytes } = await this.host.readAttachmentBytes(t.sessionId, match.id);
    if (IMAGE_MIMES.has(att.mime)) {
      if (bytes.length > 5 * 1024 * 1024) {
        return { isError: true, content: [{ type: 'text', text: 'Image attachment is too large to inspect inline.' }] };
      }
      return {
        content: [
          { type: 'image', data: bytes.toString('base64'), mimeType: att.mime },
          { type: 'text', text: `Image attachment ${att.name} (${att.mime}, ${bytes.length} bytes)` },
        ],
      };
    }
    let body: string;
    if (extname(att.name).toLowerCase() === '.pdf' || att.mime === 'application/pdf') {
      try { body = await extractPdfText(this.host.attachmentPath(t.sessionId, att.id).path); }
      catch { return { isError: true, content: [{ type: 'text', text: 'Unable to extract text from PDF attachment.' }] }; }
    } else {
      if (bytes.subarray(0, 8192).includes(0)) {
        return { isError: true, content: [{ type: 'text', text: `Binary attachment (${bytes.length} bytes) cannot be read as text.` }] };
      }
      body = bytes.toString('utf8');
    }
    const lines = body.replace(/\r\n/g, '\n').split('\n');
    const start = Math.max(1, Number(args.offset ?? 1));
    const len = Math.min(500, Math.max(1, Number(args.length ?? 200)));
    const slice = lines.slice(start - 1, start - 1 + len).map((l, idx) => `${start + idx}\t${l}`).join('\n');
    const more = start - 1 + len < lines.length ? `\n… (${lines.length} total lines)` : '';
    return { content: [{ type: 'text', text: (slice || '(empty)') + more }] };
  }

  async waitForWorkspaceReady(t: any, run: any, waitMs = 20000): Promise<any> {
    if (typeof this.host.reconcileWorkspaceBlockers === 'function') {
      return this.host.reconcileWorkspaceBlockers(t.workspaceId, {
        waitMs,
        shouldStop: () => Boolean(run.ending || this.turn(t.id)?.cancelRequested),
        onProgress: () => run.touch?.(),
      });
    }
    const deadline = Date.now() + waitMs;
    while (!run.ending && !this.turn(t.id)?.cancelRequested) {
      try {
        const info = await this.broker(t, 'workspace');
        if (info.unknownOperations?.length) return info;
        if (info.confirmed && info.phase === 'ready' && !info.blockers?.length && !info.activeOperations?.length) {
          return info;
        }
      } catch {}
      if (Date.now() >= deadline) return null;
      await delay(500);
    }
    return null;
  }

  async invokeMcpTool(t: any, run: any, params: any): Promise<any> {
    run.touch?.();
    const current = this.turn(t.id);
    const session = this.host.session(t.sessionId);
    if (session.activeTurnId !== t.id || current.cancelRequested || run.ending) {
      return { isError: true, content: [{ type: 'text', text: 'Turn stopped.' }] };
    }
    const tool = String(params?.name ?? '');
    const args = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
    const callId = String(params?._meta?.progressToken || `${this.callIdPrefix}-${t.id.slice(0, 8)}-${++run.callSeq}`);
    if (!run.tools.has(tool)) {
      return { isError: true, content: [{ type: 'text', text: 'Tool unavailable on this device.' }] };
    }

    if (tool === 'plugin_list_resources' || tool === 'plugin_list_prompts') {
      const localVerdict = run.guard.checkLocal();
      if (!localVerdict.allowed) {
        this.emitNoticeOnce(t, run.guard, localVerdict.notice);
        return { isError: true, content: [{ type: 'text', text: localVerdict.modelMessage }] };
      }
      run.guard.recordLocal();
      const filterId = typeof args.pluginId === 'string' && args.pluginId.trim() ? args.pluginId.trim() : '';
      const rawItems =
        tool === 'plugin_list_resources'
          ? (Array.isArray(run.sandbox?.pluginResources) ? run.sandbox.pluginResources : [])
          : (Array.isArray(run.sandbox?.pluginPrompts) ? run.sandbox.pluginPrompts : []);
      const filtered = filterId ? rawItems.filter((item: any) => item?.pluginId === filterId) : rawItems;
      const text = JSON.stringify(filtered, null, 2);
      this.event(t, { type: 'tool_call', id: callId, name: tool, input: boundEventInput(args), status: 'completed', output: text.slice(0, 4500) });
      return { content: [{ type: 'text', text }] };
    }

    if (tool === 'session_read_attachment') {
      const localVerdict = run.guard.checkLocal();
      if (!localVerdict.allowed) {
        this.emitNoticeOnce(t, run.guard, localVerdict.notice);
        return { isError: true, content: [{ type: 'text', text: localVerdict.modelMessage }] };
      }
      run.guard.recordLocal();
      this.event(t, { type: 'tool_call', id: callId, name: tool, input: boundEventInput(args), status: 'running' });
      const res = await this.handleSessionReadAttachment(current, args);
      const out = (res.content ?? []).filter((x: any) => x.type === 'text').map((x: any) => x.text).join('\n');
      this.event(t, {
        type: 'tool_call', id: callId, name: tool, input: boundEventInput(args),
        status: res.isError ? 'failed' : 'completed', output: out.slice(0, 4500),
      });
      return res;
    }

    if (tool === 'session_show_image') {
      const localVerdict = run.guard.checkLocal();
      if (!localVerdict.allowed) {
        this.emitNoticeOnce(t, run.guard, localVerdict.notice);
        return { isError: true, content: [{ type: 'text', text: localVerdict.modelMessage }] };
      }
      run.guard.recordLocal();
      this.event(t, { type: 'tool_call', id: callId, name: tool, input: boundEventInput(args), status: 'running' });
      const res = await this.host.presentWorkspaceImages(t.sessionId, args);
      this.event(t, {
        type: 'tool_call', id: callId, name: tool, input: boundEventInput(args),
        status: res.ok ? 'completed' : 'failed', output: res.text.slice(0, 4500),
        ...(res.images?.length ? { images: res.images } : {}),
      });
      if (res.ok && res.images?.length) {
        this.event(t, {
          type: 'assistant_media',
          ...(res.caption ? { caption: res.caption } : {}),
          images: res.images,
        });
      }
      return { isError: !res.ok, content: [{ type: 'text', text: res.text }] };
    }

    if (MEMORY_TOOL_NAMES.has(tool)) {
      const localVerdict = run.guard.checkLocal();
      if (!localVerdict.allowed) {
        this.emitNoticeOnce(t, run.guard, localVerdict.notice);
        return { isError: true, content: [{ type: 'text', text: localVerdict.modelMessage }] };
      }
      run.guard.recordLocal();
      this.event(t, { type: 'tool_call', id: callId, name: tool, input: boundEventInput(args), status: 'running' });
      const res = executeMemoryTool(this.db, t.workspaceId, tool, args);
      this.event(t, {
        type: 'tool_call', id: callId, name: tool, input: boundEventInput(args),
        status: res.ok ? 'completed' : 'failed', output: res.text.slice(0, 4500),
      });
      return { isError: !res.ok, content: [{ type: 'text', text: res.text }] };
    }

    let effectiveTool = tool;
    let effectiveArgs = args;
    if (tool === 'session_send_attachment') {
      const query = String(args?.attachment ?? '').trim();
      const match = this.db.attachments(t.sessionId).find((a: any) => a.id === query || a.name === query);
      if (!match) return { isError: true, content: [{ type: 'text', text: `Attachment not found: ${query}` }] };
      const { bytes } = await this.host.readAttachmentBytes(t.sessionId, match.id);
      if (bytes.includes(0) || bytes.length > 131072) {
        return { isError: true, content: [{ type: 'text', text: 'Only UTF-8 text attachments up to 128 KiB can be copied via session_send_attachment.' }] };
      }
      effectiveTool = 'workspace_write_file';
      effectiveArgs = { path: args.path, content: bytes.toString('utf8'), mode: 'rewrite', expectedRevision: args.expectedRevision };
    }

    try {
      normalize(effectiveTool, effectiveArgs, run.sandbox);
    } catch {
      return {
        isError: true,
        content: [{
          type: 'text',
          text: effectiveTool === 'workspace_read_file'
            ? 'Invalid arguments. Use a relative path, integer line offset, and 1 to 500 lines.'
            : 'Invalid arguments. Follow the advertised schema.',
        }],
      };
    }

    const inputHash = hash({ tool: effectiveTool, args: effectiveArgs });
    const existingDb = this.db.getTurnCall(t.id, callId);
    const legacyPrev = !existingDb ? current.calls?.find((c: any) => c.id === callId) : null;
    const previous = existingDb ?? (legacyPrev ? { callId: legacyPrev.id, inputHash: legacyPrev.inputHash, counted: true } : null);
    if (previous && previous.inputHash !== inputHash) {
      return { isError: true, content: [{ type: 'text', text: 'Conflicting tool call.' }] };
    }
    if (!previous?.counted) {
      const verdict = run.guard.checkWorkspace(effectiveTool, inputHash);
      if (!verdict.allowed) {
        this.emitNoticeOnce(t, run.guard, verdict.notice);
        return { isError: true, content: [{ type: 'text', text: verdict.modelMessage }] };
      }
    }

    const eventInput = boundEventInput(args);
    if (!previous) {
      this.db.tx(() => {
        this.db.upsertTurnCall({
          turnId: t.id,
          sessionId: t.sessionId,
          callId,
          tool,
          effectiveTool,
          inputHash,
          argsSummary: summarizeCallArgs(args),
          state: 'pending',
          counted: false,
        });
        this.db.append(t.sessionId, {
          type: 'tool_call', id: callId, name: tool, input: eventInput, status: 'running', engine: this.engineName,
        });
      });
      this.host.emit('events', t.sessionId);
    }

    const abortPreDispatch = (message: string, uiOutput = message) => {
      if (!previous?.counted) {
        this.db.tx(() => {
          this.db.updateTurnCall(t.id, callId, { state: 'aborted', ok: false, consumed: true, counted: false });
          this.db.append(t.sessionId, {
            type: 'tool_call', id: callId, name: tool, input: eventInput, status: 'failed', output: uiOutput, engine: this.engineName,
          });
        });
        this.host.emit('events', t.sessionId);
      }
      return { isError: true, content: [{ type: 'text', text: message }] };
    };

    const h = await this.host.host(current);
    if (run.ending || this.turn(t.id).cancelRequested) return abortPreDispatch('Turn stopped.', '已停止。');
    const waitAlive = setInterval(() => run.touch?.(), 15000);
    waitAlive.unref?.();

    return this.host.withWorkspaceLock(t.workspaceId, async () => {
      clearInterval(waitAlive);
      if (run.ending || this.turn(t.id).cancelRequested) return abortPreDispatch('Turn stopped.', '已停止。');
      const readyInfo = await this.waitForWorkspaceReady(current, run, 20000);
      run.touch?.();
      let allowedTools: any[];
      try {
        allowedTools = await this.workspaceTools(current, readyInfo);
      } catch (err: any) {
        return abortPreDispatch(err?.message === 'LOCAL_PERMISSION_CHANGED' ? 'Workspace permission changed.' : 'Workspace unavailable.');
      }
      if (!allowedTools.some((item) => item.name === effectiveTool)) {
        return abortPreDispatch('Workspace permission changed.');
      }

      let ticket: any;
      try {
        ticket = await h.executor.issue(callId, effectiveTool, effectiveArgs);
      } catch (err) {
        if (!run.ending && !this.turn(t.id)?.cancelRequested) {
          const outcome = run.guard.recordWorkspaceOutcome(effectiveTool, inputHash, false);
          if (outcome.circuitTrippedNow) this.emitNoticeOnce(t, run.guard, outcome.notice);
        }
        throw err;
      }

      const alreadyCounted = Boolean(this.db.getTurnCall(t.id, callId)?.counted || legacyPrev);
      this.db.tx(() => {
        this.db.updateTurnCall(t.id, callId, { operationId: ticket.operationId, state: 'dispatched', counted: true });
        this.save(t.id, { operationId: ticket.operationId });
      });
      if (!alreadyCounted) run.guard.recordWorkspaceDispatched(effectiveTool);

      const saved = this.db.get(this.resultsTable, ticket.operationId);
      if (saved) {
        await h.executor.consumeAfterPersist(saved.receipt);
        this.db.tx(() => {
          this.db.updateTurnCall(t.id, callId, {
            operationId: ticket.operationId,
            state: saved.reply?.isError ? 'failed' : 'completed',
            ok: !saved.reply?.isError,
            consumed: true,
            counted: true,
          });
          this.db.deleteRecord(this.resultsTable, ticket.operationId);
        });
        return appendAgyWarning(saved.reply, run.guard.softWarning(effectiveTool));
      }

      if (run.ending || this.turn(t.id).cancelRequested) {
        await this.broker(current, 'stopTurn', turnScope(current));
        return { isError: true, content: [{ type: 'text', text: 'Turn stopped.' }] };
      }

      try {
        let result = await h.client.callTool({
          name: effectiveTool,
          arguments: effectiveArgs,
          _meta: { 'anywhere/callTicket': ticket.ticket },
        });
        const until = Date.now() + 180000;
        let outputSeq = 0;
        let notReceivedCancelSent = false;
        let preparedSince: number | null = null;
        while (!result?.structuredContent?.task?.resultReady) {
          run.touch?.();
          const task = result?.structuredContent?.task;
          if (run.ending || Date.now() > until) {
            if (!run.ending && task && task.state !== 'unknown' && !task.cancelRequested) {
              await h.client.callTool({ name: 'workspace_task_cancel', arguments: { operationId: ticket.operationId } }).catch(() => {});
            }
            throw Error('WORKSPACE_RESULT_PENDING');
          }
          if (!task) {
            if (this.turn(t.id)?.cancelRequested && !notReceivedCancelSent) {
              notReceivedCancelSent = true;
              result = await h.client.callTool({ name: 'workspace_task_cancel', arguments: { operationId: ticket.operationId } });
              continue;
            }
            await delay(150);
            result = await h.client.callTool({ name: 'workspace_task_status', arguments: { operationId: ticket.operationId } });
            continue;
          }
          const taskState = task.state;
          if (taskState === 'unknown') throw Error('WORKSPACE_RESULT_PENDING');
          if (taskState === 'prepared') {
            preparedSince ??= Date.now();
            if (!notReceivedCancelSent && (this.turn(t.id)?.cancelRequested || Date.now() - preparedSince >= 3000)) {
              notReceivedCancelSent = true;
              result = await h.client.callTool({ name: 'workspace_task_cancel', arguments: { operationId: ticket.operationId } });
              if (result?.structuredContent?.task?.resultReady) break;
            }
          } else {
            preparedSince = null;
          }
          if (taskState === 'not_received' && !notReceivedCancelSent) {
            notReceivedCancelSent = true;
            result = await h.client.callTool({ name: 'workspace_task_cancel', arguments: { operationId: ticket.operationId } });
            if (result?.structuredContent?.task?.resultReady) break;
          }
          const receivedSeq = task.receivedSeq ?? 0;
          if (receivedSeq > outputSeq) {
            try {
              const out = await h.executor.output(ticket.operationId, outputSeq);
              const chunk = out.rows.map((r: any) => r.data).join('');
              if (chunk) this.host.delta(t.sessionId, { kind: 'tool_output', id: callId, text: chunk });
              outputSeq = out.nextSeq;
            } catch {}
          }
          await delay(60);
          result = await h.client.callTool({ name: 'workspace_task_status', arguments: { operationId: ticket.operationId } });
        }
        return await this.capture(current, { id: callId, tool, effectiveTool, args, inputHash }, h, ticket.operationId, result, { guard: run.guard });
      } catch (err) {
        if (!run.ending && !this.turn(t.id)?.cancelRequested) {
          const outcome = run.guard.recordWorkspaceOutcome(effectiveTool, inputHash, false);
          if (outcome.circuitTrippedNow) this.emitNoticeOnce(t, run.guard, outcome.notice);
        }
        throw err;
      }
    }).finally(() => clearInterval(waitAlive));
  }

  async capture(t: any, call: any, h: any, operationId: string, result: any, { guard }: { guard?: any } = {}): Promise<any> {
    const data = result.structuredContent;
    const task = data?.task;
    if (!task?.resultReady || task.operationId !== operationId || data.workspaceId !== t.workspaceId) {
      throw Error('WORKSPACE_RESULT_PENDING');
    }
    const items = result.content ?? data.result?.response?.content ?? [];
    const text = items.filter((x: any) => x.type === 'text').map((x: any) => x.text).join('\n');
    const ok = !result.isError && task.state === 'succeeded';
    const content = items.length ? items : [{ type: 'text', text: text || task.state }];
    const reply = { isError: !ok, content };
    const receipt = { operationId, resultDigest: task.resultDigest, receiptId: `${this.receiptPrefix}:${operationId}` };
    const eventInput = boundEventInput(call.args);
    const hadCaptured = Boolean(this.db.get(this.resultsTable, operationId) || this.db.get('receipts', operationId));
    const toolImages = (!hadCaptured && items.some((x: any) => x.type === 'image'))
      ? await this.host.saveToolImages(t.sessionId, items, call.tool)
      : [];

    this.db.tx(() => {
      const alreadyCaptured = Boolean(this.db.get(this.resultsTable, operationId) || this.db.get('receipts', operationId));
      if (!alreadyCaptured) {
        this.db.put(this.resultsTable, operationId, { receipt, reply, task, callId: call.id, fileVersions: data.result?.fileVersions });
        for (const version of data.result?.fileVersions ?? []) {
          this.db.put('revisions', hash({ sessionId: t.sessionId, workspaceId: t.workspaceId, path: version.path }), version);
        }
        this.db.append(t.sessionId, {
          type: 'tool_call', id: call.id, name: call.tool, input: eventInput,
          status: ok ? 'completed' : 'failed', output: text.slice(0, 8000), engine: this.engineName,
          ...(toolImages.length ? { images: toolImages } : {}),
        });
      }
      this.db.updateTurnCall(t.id, call.id, { operationId, state: ok ? 'completed' : 'failed', ok, counted: true });
    });
    this.host.emit('events', t.sessionId);
    await h.executor.consumeAfterPersist(receipt);
    this.db.tx(() => {
      this.db.updateTurnCall(t.id, call.id, { consumed: true });
      this.db.deleteRecord(this.resultsTable, operationId);
    });
    if (guard) {
      const effectiveTool = call.effectiveTool ?? call.tool;
      const outcome = guard.recordWorkspaceOutcome(effectiveTool, call.inputHash ?? '', ok);
      if (outcome.circuitTrippedNow) this.emitNoticeOnce(t, guard, outcome.notice);
      return appendAgyWarning(reply, guard.softWarning(effectiveTool));
    }
    return reply;
  }

  async settleWorkspaceOp(ownerTurn: any, opId: string, callId: string, callRec: any, exec: any): Promise<boolean> {
    const saved = this.db.get(this.resultsTable, opId);
    if (saved) {
      await exec.consumeAfterPersist(saved.receipt);
      this.db.tx(() => {
        if (callId) {
          this.db.updateTurnCall(ownerTurn.id, callId, {
            operationId: opId,
            state: saved.reply?.isError ? 'failed' : 'completed',
            ok: !saved.reply?.isError,
            consumed: true,
            counted: true,
          });
        }
        this.db.deleteRecord(this.resultsTable, opId);
      });
      return true;
    }
    const status = await exec.status(opId);
    if (!status?.structuredContent?.task?.resultReady) return false;
    const tc = callId ? this.db.getTurnCall(ownerTurn.id, callId) : null;
    await this.capture(
      ownerTurn,
      {
        id: callId || opId,
        tool: tc?.tool ?? callRec.toolName,
        effectiveTool: tc?.effectiveTool ?? callRec.toolName,
        args: tc?.argsSummary ?? callRec.params?.args?.arguments ?? callRec.params?.args ?? {},
        inputHash: tc?.inputHash ?? callRec.inputHash ?? '',
      },
      { executor: exec },
      opId,
      status,
    );
    return true;
  }

  async startServerForTurn(
    t: any,
    run: any,
    tools: any[],
    options: { mcpDir: string; socketPrefix: string; strictSchema?: boolean },
  ): Promise<PerTurnMcpServerHandle> {
    const pluginResources: any[] = Array.isArray(run?.sandbox?.pluginResources) ? run.sandbox.pluginResources : [];
    const pluginPrompts: any[] = Array.isArray(run?.sandbox?.pluginPrompts) ? run.sandbox.pluginPrompts : [];
    const enqueueCall = (params: any) => {
      const work = run.queue.then(() => this.invokeMcpTool(t, run, params));
      run.queue = work.catch(() => {});
      return work;
    };
    return startPerTurnMcpBridgeServer({
      mcpDir: options.mcpDir,
      socketPrefix: options.socketPrefix,
      tools,
      resources: pluginResources,
      prompts: pluginPrompts,
      strictSchema: options.strictSchema,
      onToolCall: async (params) => {
        const toolName = String(params?.name ?? '');
        const isLocalRead =
          toolName === 'session_read_attachment' ||
          toolName === 'memory_list' ||
          toolName === 'plugin_list_resources' ||
          toolName === 'plugin_list_prompts';
        if (isLocalRead) {
          return this.invokeMcpTool(t, run, params);
        }
        return enqueueCall(params);
      },
      onReadResource: async (params) => {
        const uri = String(params?.uri || '').trim();
        const hit = pluginResources.find((r) => r?.uri === uri);
        if (!hit) throw Error(`Resource not found: ${uri}`);
        const res = await enqueueCall({
          name: 'plugin_read_resource',
          arguments: { pluginId: hit.pluginId, uri },
        });
        const texts = (res?.content ?? [])
          .filter((x: any) => x?.type === 'text' && typeof x.text === 'string')
          .map((x: any) => x.text)
          .join('\n');
        return { contents: [{ uri, ...(hit.mimeType ? { mimeType: hit.mimeType } : {}), text: texts }] };
      },
      onGetPrompt: async (params) => {
        const rawName = String(params?.name || '').trim();
        const colon = rawName.indexOf(':');
        const hit =
          colon > 0
            ? pluginPrompts.find((p) => p?.pluginId === rawName.slice(0, colon) && p?.name === rawName.slice(colon + 1))
            : pluginPrompts.find((p) => p?.name === rawName);
        if (!hit) throw Error(`Prompt not found: ${rawName}`);
        const res = await enqueueCall({
          name: 'plugin_get_prompt',
          arguments: { pluginId: hit.pluginId, name: hit.name, arguments: params?.arguments ?? {} },
        });
        const texts = (res?.content ?? [])
          .filter((x: any) => x?.type === 'text' && typeof x.text === 'string')
          .map((x: any) => x.text)
          .join('\n');
        return {
          ...(hit.description ? { description: hit.description } : {}),
          messages: [{ role: 'user', content: { type: 'text', text: texts } }],
        };
      },
    });
  }
}
