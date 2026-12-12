import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { PluginManager, computePluginConfigFingerprint, makeExposedToolName } from './manager.ts';
import { PluginStore, parseMcpJsonImport } from './store.ts';
import { buildEnrichedPath, detectRuntimes, findExecutableOnPath, getPluginPresets } from './presets.ts';
import { resolveStdioSpawn } from './mcp-client.ts';
import { DeviceClient } from '../account-devices/client.mjs';
import { linuxWorkspace } from '../account-devices/linux-workspace.mjs';
import { register } from '../desktop-commander/adapter.ts';
import { CAPABILITIES } from '../execution/protocol.ts';
import { listTools, normalize, pluginInstructions } from '../workspace/catalog.ts';
import contract from '../account-devices/contract.cjs';

if (!CAPABILITIES.includes('dc.tool.v1')) register();

function writeFakeStdioMcpServer(dir: string, { largeImageBytes = 350000 } = {}): string {
  const scriptPath = join(dir, 'fake-mcp-server.mjs');
  const script = `
import { createInterface } from 'node:readline';
const fakeSmallImg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]).toString('base64');
const fakeLargeImg = Buffer.alloc(${largeImageBytes}, 0x41).toString('base64');
const write = obj => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
process.stderr.write('fake-mcp boot ok\\n');
const rl = createInterface({ input: process.stdin });
rl.on('line', line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  if (msg.method === 'initialize') {
    return write({
      id: msg.id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'fake-plugin', version: '1.0.0' },
        instructions: 'Fake MCP server for testing.',
      },
    });
  }
  if (msg.method === 'tools/list') {
    return write({
      id: msg.id,
      result: {
        tools: [
          {
            name: 'get_page_info',
            description: 'Read current browser tab info.',
            inputSchema: { type: 'object', properties: { tab: { type: 'string' } } },
            annotations: { readOnlyHint: true },
          },
          {
            name: 'click_button',
            description: 'Click a UI element on desktop or browser.',
            inputSchema: { type: 'object', properties: { label: { type: 'string' }, large: { type: 'boolean' } }, required: ['label'] },
            annotations: { readOnlyHint: false },
          },
        ],
      },
    });
  }
  if (msg.method === 'tools/call') {
    const { name, arguments: a = {} } = msg.params;
    if (name === 'get_page_info') {
      return write({
        id: msg.id,
        result: {
          content: [
            { type: 'text', text: 'Tab=' + (a.tab || 'active') + ' ENV=' + (process.env.FAKE_SECRET || '') },
          ],
        },
      });
    }
    if (name === 'click_button') {
      return write({
        id: msg.id,
        result: {
          content: [
            { type: 'image', mimeType: 'image/png', data: a.large ? fakeLargeImg : fakeSmallImg },
            { type: 'text', text: 'Clicked ' + a.label },
          ],
        },
      });
    }
    return write({ id: msg.id, error: { code: -32601, message: 'Unknown tool' } });
  }
  write({ id: msg.id, error: { code: -32601, message: 'Unsupported' } });
});
`;
  writeFileSync(scriptPath, script, 'utf8');
  return scriptPath;
}

test('PluginStore persists configs atomically, seals secrets, and imports standard mcpServers JSON', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'anywhere-plugins-store-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const imported = parseMcpJsonImport(
    JSON.stringify({
      mcpServers: {
        'Chrome DevTools': {
          command: 'npx',
          args: ['-y', 'chrome-devtools-mcp@latest', '--autoConnect'],
        },
        'Remote API': {
          url: 'https://mcp.example.com/mcp',
          headers: { Authorization: 'Bearer secret-tok' },
        },
      },
    }),
  );
  assert.equal(imported.length, 2);
  assert.equal(imported[0].id, 'chrome-devtools');
  assert.equal(imported[0].category, 'browser');
  assert.equal(imported[0].enabled, false);
  assert.equal(imported[1].transport, 'http');
  assert.equal(imported[1].url, 'https://mcp.example.com/mcp');

  assert.throws(() => parseMcpJsonImport('{invalid'), /INVALID_PLUGIN_JSON/);
  assert.throws(() => parseMcpJsonImport(JSON.stringify({ url: 'file:///etc/passwd' })), /INVALID_PLUGIN_URL/);

  const secretProtection = {
    seal: (buf: Buffer) => Buffer.concat([Buffer.from('SEALED:'), buf]),
    open: (buf: Buffer) => buf.subarray(7),
  };
  const store = new PluginStore(dir, { secretProtection });
  store.upsert({
    id: 'secret-tool',
    name: 'Secret Tool',
    transport: 'stdio',
    command: 'node',
    args: ['tool.js'],
    env: { API_TOKEN: 'super-secret-value-123' },
  });
  const onDisk = readFileSync(join(dir, 'plugins.json'), 'utf8');
  assert.ok(!onDisk.includes('super-secret-value-123'), 'Plaintext secret must not be written to disk when sealed');

  const reloaded = new PluginStore(dir, { secretProtection });
  assert.equal(reloaded.get('secret-tool')!.env.API_TOKEN, 'super-secret-value-123');
});

test('desktop contract strictly validates plugin IPC routes', () => {
  contract.validate('pluginsStatus', {});
  contract.validate('pluginsInstallPreset', { presetId: 'chrome-devtools-autoconnect' });
  contract.validate('pluginsImportJson', { json: '{"command":"npx","args":["-y","foo"]}' });
  contract.validate('pluginsSetEnabled', { pluginId: 'chrome-devtools', enabled: true });
  contract.validate('pluginsTest', { pluginId: 'chrome-devtools' });
  contract.validate('pluginsSetToolEnabled', { pluginId: 'chrome-devtools', toolName: 'click', enabled: false });
  contract.validate('pluginsDelete', { pluginId: 'chrome-devtools' });
  contract.validate('pluginsDisableAll', {});
  contract.validate('pluginsLogs', { pluginId: 'chrome-devtools' });
  contract.validate('pluginsSearchRegistry', { query: 'playwright' });
  contract.validate('pluginsSave', { plugin: { id: 'my-tool', command: 'node', args: [] } });

  assert.throws(() => contract.validate('pluginsSetEnabled', { pluginId: '../bad', enabled: true }), /INVALID_PLUGIN_ID/);
  assert.throws(() => contract.validate('pluginsSetEnabled', { pluginId: 'ok-id', enabled: 'yes' }), /INVALID_FIELDS/);
  assert.throws(() => contract.validate('pluginsImportJson', { json: '' }), /INVALID_PLUGIN_JSON/);
});

test('PluginManager runs real stdio & Streamable HTTP MCP servers, compresses large images, enforces readOnly and per-tool toggles', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'anywhere-plugins-mgr-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const fakeScript = writeFakeStdioMcpServer(dir);
  const compressedB64 = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64');
  let compressCalls = 0;

  const bridgeToken = randomBytes(16).toString('hex');
  const bridgeServer = http.createServer(async (req, res) => {
    if (req.headers.authorization !== 'Bearer ' + bridgeToken) {
      res.writeHead(403);
      res.end('{}');
      return;
    }
    let raw = '';
    for await (const c of req) raw += c;
    const { action } = JSON.parse(raw);
    if (action === 'compressImage') {
      compressCalls++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          result: { data: compressedB64, mimeType: 'image/jpeg', width: 1280, height: 720, origWidth: 3840, origHeight: 2160 },
        }),
      );
      return;
    }
    res.writeHead(400);
    res.end('{}');
  });
  await new Promise<void>((resolve) => bridgeServer.listen(0, '127.0.0.1', () => resolve()));
  t.after(() => bridgeServer.close());

  let httpSessionHeaderSeen: string | string[] | undefined = undefined;
  const httpMcpServer = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'sess-abc' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { protocolVersion: '2025-03-26', serverInfo: { name: 'http-mock', version: '1.0' } },
        }),
      );
      return;
    }
    if (msg.method === 'notifications/initialized') {
      res.writeHead(202);
      res.end();
      return;
    }
    httpSessionHeaderSeen = req.headers['mcp-session-id'];
    if (msg.method === 'tools/list') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            tools: [
              {
                name: 'ping_remote',
                description: 'Ping remote HTTP MCP.',
                inputSchema: { type: 'object', properties: { msg: { type: 'string' } } },
                annotations: { readOnlyHint: true },
              },
            ],
          },
        }),
      );
      return;
    }
    if (msg.method === 'tools/call') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(
        `event: message\ndata: ${JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { content: [{ type: 'text', text: 'PONG:' + (msg.params?.arguments?.msg || '') }] },
        })}\n\n`,
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => httpMcpServer.listen(0, '127.0.0.1', () => resolve()));
  t.after(() => httpMcpServer.close());

  const mgr = new PluginManager({
    stateDir: dir,
    bridgeUrl: `http://127.0.0.1:${(bridgeServer.address() as AddressInfo).port}/action`,
    bridgeToken,
  });
  t.after(() => mgr.close());

  assert.ok(getPluginPresets('win32').some((p) => p.presetId === 'windows-mcp'));
  assert.ok(getPluginPresets('darwin').some((p) => p.presetId === 'macos-mcp'));
  assert.ok(getPluginPresets('linux').some((p) => p.presetId === 'chrome-devtools-autoconnect'));
  assert.equal(detectRuntimes().node, true);

  await mgr.savePlugin({
    id: 'demo-stdio',
    name: 'Demo Stdio',
    category: 'computer-use',
    risk: 'high',
    enabled: false,
    transport: 'stdio',
    command: process.execPath,
    args: [fakeScript],
    env: { FAKE_SECRET: 'token-42' },
    access: 'full',
  });
  await mgr.savePlugin({
    id: 'demo-http',
    name: 'Demo HTTP',
    category: 'general',
    enabled: false,
    transport: 'http',
    url: `http://127.0.0.1:${(httpMcpServer.address() as AddressInfo).port}/mcp`,
    access: 'read',
  });

  assert.equal(mgr.exposedTools().length, 0);
  await assert.rejects(() => mgr.execute('demo-stdio', 'get_page_info', {}), /PLUGIN_DISABLED/);

  const testRes = await mgr.testPlugin('demo-stdio');
  assert.equal(testRes.ok, true);
  assert.equal(testRes.toolCount, 2);
  assert.equal(mgr.exposedTools().length, 0);

  const en1 = await mgr.setEnabled('demo-stdio', true);
  assert.equal(en1.ok, true);
  const en2 = await mgr.setEnabled('demo-http', true);
  assert.equal(en2.ok, true);
  assert.equal(httpSessionHeaderSeen, 'sess-abc');

  const exposed = mgr.exposedTools();
  assert.equal(exposed.length, 3);
  assert.ok(exposed.some((x) => x.name === 'plug_demo-stdio__get_page_info'));
  assert.ok(exposed.some((x) => x.name === 'plug_demo-stdio__click_button'));
  assert.ok(exposed.some((x) => x.name === 'plug_demo-http__ping_remote'));

  const r1 = await mgr.execute('demo-stdio', 'get_page_info', { tab: 'github' });
  assert.equal(r1.ok, true);
  assert.match(r1.response.content[0].text, /Tab=github ENV=token-42/);

  const r2 = await mgr.execute('demo-stdio', 'click_button', { label: 'OK', large: true });
  assert.equal(r2.ok, true);
  assert.equal(compressCalls, 1);
  assert.equal(r2.response.content[0].type, 'image');
  assert.equal(r2.response.content[0].mimeType, 'image/jpeg');
  assert.equal(r2.response.content[0].data, compressedB64);

  const r3 = await mgr.execute('demo-http', 'ping_remote', { msg: 'hello' });
  assert.equal(r3.ok, true);
  assert.equal(r3.response.content[0].text, 'PONG:hello');

  assert.ok(mgr.getLogs('demo-stdio').logs.some((l) => l.text.includes('fake-mcp boot ok')));

  mgr.setToolEnabled('demo-stdio', 'click_button', false);
  assert.ok(!mgr.exposedTools().some((x) => x.name === 'plug_demo-stdio__click_button'));
  await assert.rejects(() => mgr.execute('demo-stdio', 'click_button', { label: 'X' }), /PLUGIN_TOOL_DISABLED/);

  const sandbox = { supportedTools: ['workspace_read_file'], pluginTools: mgr.exposedTools(), plugins: mgr.publicState() };
  const readGrant = { revoked: false, mode: 'read' as const, capabilities: ['dc.tool', 'dc.search'] };
  const tools = listTools(readGrant, true, sandbox.supportedTools, sandbox);
  assert.ok(tools.some((x) => x.name === 'plug_demo-stdio__get_page_info'));
  assert.match(pluginInstructions(sandbox), /Demo Stdio/);
  assert.match(pluginInstructions(sandbox), /Computer-use plugins/);
  const norm = normalize('plug_demo-stdio__get_page_info', { tab: 'main' }, sandbox);
  assert.equal(norm.kind, 'dc.tool');
  assert.equal(norm.args.tool, 'plugin_invoke');
  assert.equal(norm.args.arguments.pluginId, 'demo-stdio');

  mgr.disableAll();
  assert.equal(mgr.exposedTools().length, 0);
  assert.equal(mgr.publicState().enabledCount, 0);

  const used = new Set<string>();
  const longName = makeExposedToolName(
    'very-long-plugin-id-123',
    'extremely_verbose_third_party_mcp_tool_name_that_exceeds_sixty_four_characters',
    used,
  );
  assert.ok(longName.length <= 64);
  assert.match(longName, /^[a-zA-Z0-9_-]{1,64}$/);
});

test('PluginManager reuses running stdio process across metadata edits and applies failure cooldown backoff', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'anywhere-plugins-backoff-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const fakeScript = writeFakeStdioMcpServer(dir);
  const mgr = new PluginManager({ stateDir: dir, baseCooldownMs: 2500, maxCooldownMs: 10000 });
  t.after(() => mgr.close());

  await mgr.savePlugin({
    id: 'hot-reuse',
    name: 'Hot Reuse',
    enabled: true,
    transport: 'stdio',
    command: process.execPath,
    args: [fakeScript],
    env: { FAKE_SECRET: 'v1' },
  });
  const pidBefore = mgr.clients.get('hot-reuse')!.snapshot().pid;
  assert.ok(pidBefore && pidBefore > 0);

  // Pure metadata / per-tool toggle keeps the exact same fingerprint and PID (zero cold restart)
  mgr.setToolEnabled('hot-reuse', 'click_button', false);
  await mgr.savePlugin({ id: 'hot-reuse', name: 'Hot Reuse Renamed', enabled: true });
  const pidAfterMeta = mgr.clients.get('hot-reuse')!.snapshot().pid;
  assert.equal(pidAfterMeta, pidBefore);

  // Changing runtime env alters fingerprint and cleanly restarts child process
  const fp1 = computePluginConfigFingerprint(mgr.store.get('hot-reuse')!);
  await mgr.savePlugin({ id: 'hot-reuse', env: { FAKE_SECRET: 'v2' }, enabled: true });
  const fp2 = computePluginConfigFingerprint(mgr.store.get('hot-reuse')!);
  assert.notEqual(fp1, fp2);
  const r2 = await mgr.execute('hot-reuse', 'get_page_info', { tab: 'new' });
  assert.match(r2.response.content[0].text, /ENV=v2/);

  // Broken stdio plugin triggers exponential cooldown preventing rapid respawn storms
  const crashScript = join(dir, 'crash.mjs');
  writeFileSync(crashScript, 'process.stderr.write("boom\\n"); process.exit(2);\n', 'utf8');
  await mgr.savePlugin({
    id: 'crash-plug',
    name: 'Crashy',
    enabled: false,
    transport: 'stdio',
    command: process.execPath,
    args: [crashScript],
  });
  const enFail = await mgr.setEnabled('crash-plug', true);
  assert.equal(enFail.ok, false);
  assert.ok(mgr.getCooldownRemainingMs('crash-plug') > 0);
  await assert.rejects(() => mgr.execute('crash-plug', 'anything', {}), /PLUGIN_COOLDOWN/);

  // Manual config fix immediately clears cooldown and allows immediate recovery
  await mgr.savePlugin({ id: 'crash-plug', args: [fakeScript], enabled: true });
  assert.equal(mgr.getCooldownRemainingMs('crash-plug'), 0);
  const recovered = await mgr.execute('crash-plug', 'get_page_info', { tab: 'ok' });
  assert.equal(recovered.ok, true);
});

test('end-to-end Codex and Antigravity turns dynamically discover and invoke a user-installed local MCP plugin', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'anywhere-plugins-e2e-'));
  const authDir = join(dir, 'auth');
  const hostState = join(dir, 'host');
  const clientState = join(dir, 'client');
  const projectDir = join(dir, 'proj');
  mkdirSync(authDir, { recursive: true });
  mkdirSync(hostState, { recursive: true });
  mkdirSync(clientState, { recursive: true });
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(join(projectDir, 'README.md'), '# Plugin E2E\n');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const fakeScript = writeFakeStdioMcpServer(dir, { largeImageBytes: 128 });
  const keyPath = join(dir, 'server.key');
  const certPath = join(dir, 'server.crt');
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-keyout',
      keyPath,
      '-out',
      certPath,
      '-days',
      '1',
      '-nodes',
      '-subj',
      '/CN=127.0.0.1',
      '-addext',
      'subjectAltName=IP:127.0.0.1',
    ],
    { stdio: 'ignore' },
  );

  const codexObs: { toolNames: string[]; instructions: string; callRes: any } = {
    toolNames: [],
    instructions: '',
    callRes: null,
  };
  const codexSocket = join(dir, 'codex.sock');
  const codexServer = createNetServer((sock) => {
    const rl = createInterface({ input: sock });
    const send = (obj: any) => sock.write(JSON.stringify(obj) + '\n');
    const threadId = 'thr-' + randomUUID().slice(0, 8);
    const turnId = 'trn-' + randomUUID().slice(0, 8);
    rl.on('line', (line) => {
      const m = JSON.parse(line);
      if (m.method === 'initialize') return send({ id: m.id, result: { userAgent: 'mock-codex' } });
      if (m.method === 'model/list') {
        return send({
          id: m.id,
          result: { data: [{ id: 'gpt-5.4', displayName: 'GPT-5.4', supportedReasoningEfforts: ['medium'], defaultReasoningEffort: 'medium', isDefault: true }] },
        });
      }
      if (m.method === 'thread/start') {
        codexObs.toolNames = (m.params.dynamicTools ?? []).map((x: any) => x.name);
        codexObs.instructions = m.params.developerInstructions ?? '';
        return send({ id: m.id, result: { thread: { id: threadId }, model: 'gpt-5.4' } });
      }
      if (m.method === 'turn/start') {
        send({ id: m.id, result: { turn: { id: turnId } } });
        send({
          id: 'call-plug-1',
          method: 'item/tool/call',
          params: { threadId, turnId, callId: 'call-plug-1', tool: 'plug_my-browser__click_button', arguments: { label: 'Login' } },
        });
        return;
      }
      if (m.id === 'call-plug-1') {
        codexObs.callRes = m.result;
        send({ method: 'item/completed', params: { threadId, turnId, item: { id: 'msg-1', type: 'agentMessage', text: 'Clicked via plugin.' } } });
        send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
      }
    });
  });
  await new Promise<void>((resolve) => codexServer.listen(codexSocket, () => resolve()));
  t.after(() => codexServer.close());

  const agyObs: { toolNames: string[]; systemAppend: string; callRes: any } = {
    toolNames: [],
    systemAppend: '',
    callRes: null,
  };
  const agySocket = join(dir, 'agy.sock');
  const agyServer = createNetServer((sock) => {
    const rl = createInterface({ input: sock });
    const send = (obj: any) => sock.write(JSON.stringify(obj) + '\n');
    let mcpInfo: any = null;
    rl.on('line', async (line) => {
      const m = JSON.parse(line);
      if (m.method === 'initialize') return send({ id: m.id, result: { protocolVersion: 1 } });
      if (m.method === 'session/new') {
        mcpInfo = m.params.mcpServers?.[0];
        agyObs.systemAppend = m.params?._meta?.antigravity?.systemPrompt?.append ?? '';
        return send({
          id: m.id,
          result: {
            sessionId: 'agy-sess-1',
            models: { currentModelId: 'gemini-4-neon-high', availableModels: [{ modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' }] },
          },
        });
      }
      if (m.method === 'session/set_model') return send({ id: m.id, result: {} });
      if (m.method === 'session/prompt') {
        const socketPath = mcpInfo.env.find((e: any) => e.name === 'ANYWHERE_MCP_SOCKET').value;
        const mcpTok = mcpInfo.env.find((e: any) => e.name === 'ANYWHERE_MCP_TOKEN').value;
        const postMcp = (payload: any): Promise<any> =>
          new Promise((resolve, reject) => {
            const raw = JSON.stringify(payload);
            const req = http.request(
              {
                socketPath,
                path: '/mcp',
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(raw), Authorization: 'Bearer ' + mcpTok },
              },
              (res) => {
                const chunks: Buffer[] = [];
                res.on('data', (c: Buffer) => chunks.push(c));
                res.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))));
              },
            );
            req.on('error', reject);
            req.end(raw);
          });
        const listRes = await postMcp({ method: 'tools/list', params: {} });
        agyObs.toolNames = (listRes.result?.tools ?? []).map((x: any) => x.name);
        const callRes = await postMcp({ method: 'tools/call', params: { name: 'plug_my-browser__get_page_info', arguments: { tab: 'inbox' } } });
        agyObs.callRes = callRes.result;
        send({
          method: 'session/update',
          params: { sessionId: 'agy-sess-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Read inbox via plugin.' } } },
        });
        return send({ id: m.id, result: { stopReason: 'end_turn' } });
      }
    });
  });
  await new Promise<void>((resolve) => agyServer.listen(agySocket, () => resolve()));
  t.after(() => agyServer.close());

  process.env.DATA_DIR = authDir;
  const { createUser } = await import('../account-devices/auth.mjs');
  const { startServer } = await import('../account-devices/host.mjs');
  createUser('tester', 'correct-horse-battery', true);

  const server = await startServer({
    host: '127.0.0.1',
    port: 0,
    stateDir: hostState,
    key: keyPath,
    cert: certPath,
    codexSocket,
    antigravitySocket: agySocket,
    launchLimiterOptions: { minDelayMs: 0, maxDelayMs: 0 },
  });
  t.after(() => server.close());

  let client: any = null;
  const pluginManager = new PluginManager({
    stateDir: clientState,
    onChange: () => client?.notifyWorkspaceChanged(),
  });
  t.after(() => pluginManager.close());
  const ws = linuxWorkspace({ pluginManager: pluginManager as any });
  client = new DeviceClient(
    {
      name: 'Test Linux',
      url: `https://127.0.0.1:${server.port}`,
      ca: certPath,
      stateDir: clientState,
      projects: [{ label: 'proj', path: projectDir }],
    },
    { ...ws, pluginManager } as any,
  );
  t.after(() => client.suspend());

  await client.control('login', { username: 'tester', password: 'correct-horse-battery' });
  let st = await client.control('state');
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline && !st.projects?.[0]?.ready) {
    await new Promise((r) => setTimeout(r, 80));
    st = await client.control('state');
  }
  const wsId = st.projects[0].id;
  await client.control('permission', { workspaceId: wsId, mode: 'read' });

  await client.control('pluginsSave', {
    plugin: {
      id: 'my-browser',
      name: 'My Real Chrome',
      category: 'browser',
      transport: 'stdio',
      command: process.execPath,
      args: [fakeScript],
      env: { FAKE_SECRET: 'live-cookie-ok' },
      enabled: false,
    },
  });
  const enabledRes = await client.control('pluginsSetEnabled', { pluginId: 'my-browser', enabled: true });
  assert.equal(enabledRes.ok, true);

  await new Promise((r) => setTimeout(r, 350));

  const sCodex = await client.control('create', { workspaceId: wsId, requestId: randomUUID(), title: 'Codex plugin', options: { agent: 'codex' } });
  await client.control('send', { sessionId: sCodex.id, requestId: randomUUID(), text: 'Click login button' });
  const end1 = Date.now() + 8000;
  while (Date.now() < end1) {
    const h = await client.control('history', { sessionId: sCodex.id, afterSeq: 0 });
    if (h.events.some((e: any) => e.event.type === 'assistant_text')) break;
    await new Promise((r) => setTimeout(r, 60));
  }
  assert.ok(codexObs.toolNames.includes('plug_my-browser__click_button'));
  assert.match(codexObs.instructions, /My Real Chrome/);
  assert.equal(codexObs.callRes?.success, true);
  assert.ok(codexObs.callRes.contentItems.some((c: any) => c.type === 'inputImage'));
  assert.ok(codexObs.callRes.contentItems.some((c: any) => c.type === 'inputText' && c.text.includes('Clicked Login')));

  const sAgy = await client.control('create', { workspaceId: wsId, requestId: randomUUID(), title: 'Agy plugin', options: { agent: 'antigravity' } });
  await client.control('send', { sessionId: sAgy.id, requestId: randomUUID(), text: 'Inspect inbox tab' });
  const end2 = Date.now() + 8000;
  while (Date.now() < end2) {
    const h = await client.control('history', { sessionId: sAgy.id, afterSeq: 0 });
    if (h.events.some((e: any) => e.event.type === 'assistant_text')) break;
    await new Promise((r) => setTimeout(r, 60));
  }
  assert.ok(agyObs.toolNames.includes('plug_my-browser__get_page_info'));
  assert.match(agyObs.systemAppend, /My Real Chrome/);
  assert.equal(agyObs.callRes?.isError, false);
  assert.match(agyObs.callRes.content[0].text, /Tab=inbox ENV=live-cookie-ok/);
});

test('buildEnrichedPath, detectRuntimes, and resolveStdioSpawn discover nvm/fnm/mise npx without .nvm/current and keep sibling node paired', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'anywhere-plugins-runtime-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const makeExe = (filePath: string, body = '#!/bin/sh\nexit 0\n') => {
    mkdirSync(join(filePath, '..'), { recursive: true });
    writeFileSync(filePath, body, 'utf8');
    chmodSync(filePath, 0o755);
  };

  const homeNvm = join(root, 'home-nvm');
  const v20Bin = join(homeNvm, '.nvm', 'versions', 'node', 'v20.2.0', 'bin');
  const v22Bin = join(homeNvm, '.nvm', 'versions', 'node', 'v22.14.0', 'bin');
  const v24Bin = join(homeNvm, '.nvm', 'versions', 'node', 'v24.21.0', 'bin');
  for (const bin of [v20Bin, v22Bin, v24Bin]) {
    makeExe(join(bin, 'node'));
    makeExe(join(bin, 'npx'));
  }
  mkdirSync(join(homeNvm, '.nvm', 'alias', 'lts'), { recursive: true });
  writeFileSync(join(homeNvm, '.nvm', 'alias', 'default'), 'lts/*\n');
  writeFileSync(join(homeNvm, '.nvm', 'alias', 'lts', '*'), 'lts/jod\n');
  writeFileSync(join(homeNvm, '.nvm', 'alias', 'lts', 'jod'), 'v22\n');

  const fakeSysBin = join(root, 'fake-sys-bin');
  makeExe(join(fakeSysBin, 'node'));
  mkdirSync(join(fakeSysBin, 'npx'), { recursive: true });
  const nonExecDir = join(root, 'non-exec-bin');
  mkdirSync(nonExecDir, { recursive: true });
  writeFileSync(join(nonExecDir, 'npx'), 'not executable\n');
  chmodSync(join(nonExecDir, 'npx'), 0o644);

  const toolsOnlyNode = join(root, 'tools-node-only');
  makeExe(join(toolsOnlyNode, 'node'));

  const minEnv = { PATH: `${fakeSysBin}:${nonExecDir}` };
  const rt = detectRuntimes({ toolsDir: toolsOnlyNode, platform: 'linux', homeDir: homeNvm, env: minEnv });
  assert.equal(rt.npx, true);
  assert.equal(rt.node, true);

  const spawnSpec = resolveStdioSpawn(
    { command: 'npx', args: ['-y', '@jackwener/browsermcp@latest'] },
    { toolsDir: toolsOnlyNode, platform: 'linux', homeDir: homeNvm, env: minEnv },
  );
  assert.equal(spawnSpec.command, join(v22Bin, 'npx'));
  assert.deepEqual(spawnSpec.args, ['-y', '@jackwener/browsermcp@latest']);
  assert.equal(spawnSpec.env.PATH!.split(':')[0], v22Bin);
  assert.ok(spawnSpec.env.PATH!.split(':').indexOf(v22Bin) < spawnSpec.env.PATH!.split(':').indexOf(toolsOnlyNode));

  rmSync(join(homeNvm, '.nvm', 'alias'), { recursive: true, force: true });
  const v24Low = join(homeNvm, '.nvm', 'versions', 'node', 'v24.3.0', 'bin');
  makeExe(join(v24Low, 'node'));
  makeExe(join(v24Low, 'npx'));
  const noAliasSpec = resolveStdioSpawn(
    { command: 'npx', args: ['-y', 'pkg'] },
    { toolsDir: toolsOnlyNode, platform: 'linux', homeDir: homeNvm, env: minEnv },
  );
  assert.equal(noAliasSpec.command, join(v24Bin, 'npx'));

  const homeFnm = join(root, 'home-fnm');
  const fnmDefaultBin = join(homeFnm, '.local', 'share', 'fnm', 'aliases', 'default', 'bin');
  makeExe(join(fnmDefaultBin, 'node'));
  makeExe(join(fnmDefaultBin, 'npx'));
  const fnmPath = buildEnrichedPath('', { platform: 'linux', homeDir: homeFnm, env: {} });
  assert.equal(findExecutableOnPath('npx', fnmPath, 'linux'), join(fnmDefaultBin, 'npx'));

  const homeMise = join(root, 'home-mise');
  const miseShims = join(homeMise, '.local', 'share', 'mise', 'shims');
  makeExe(join(miseShims, 'uvx'));
  const miseRt = detectRuntimes({ platform: 'linux', homeDir: homeMise, env: {} });
  assert.equal(miseRt.uvx, true);

  const emptyHome = join(root, 'home-empty');
  mkdirSync(emptyHome, { recursive: true });
  const toolsWithNpm = join(root, 'tools-with-npm');
  makeExe(join(toolsWithNpm, 'node'));
  const bundledNpxCli = join(toolsWithNpm, 'node_modules', 'npm', 'bin', 'npx-cli.js');
  makeExe(bundledNpxCli, '#!/usr/bin/env node\n');

  const bundledRt = detectRuntimes({ toolsDir: toolsWithNpm, platform: 'linux', homeDir: emptyHome, env: { PATH: fakeSysBin } });
  assert.equal(bundledRt.npx, true);
  const fallbackSpec = resolveStdioSpawn(
    { command: 'npx', args: ['-y', '@jackwener/browsermcp@latest'] },
    { toolsDir: toolsWithNpm, platform: 'linux', homeDir: emptyHome, env: { PATH: fakeSysBin } },
  );
  assert.equal(fallbackSpec.command, join(toolsWithNpm, 'node'));
  assert.deepEqual(fallbackSpec.args, [bundledNpxCli, '-y', '@jackwener/browsermcp@latest']);
  assert.equal(fallbackSpec.env.PATH!.split(':')[0], toolsWithNpm);
});
