import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { normalizePluginConfig, parseMcpSmartImport } from './store.ts';
import { createMcpPluginClient } from './mcp-client.ts';
import { PluginManager } from './manager.ts';
import { startPerTurnMcpBridgeServer } from '../session-host/transport/mcp-bridge-server.ts';

function readReqBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    req.setEncoding('utf8');
    req.on('data', (c) => (data += c));
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

function postUnixJson(socketPath: string, token: string, payload: Record<string, any>): Promise<any> {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(payload);
    const req = http.request(
      {
        socketPath,
        path: '/mcp',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          Authorization: `Bearer ${token}`,
        },
      },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (raw += c));
        res.on('end', () => {
          try {
            resolve(JSON.parse(raw));
          } catch (e) {
            reject(e);
          }
        });
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

test('parseMcpSmartImport handles JSONC, bare URLs, claude/codex mcp add, multiline commands, and rejects invalid inputs', () => {
  // 1. JSONC with comments & trailing commas
  const jsonc = `{
    // Linear remote MCP
    "mcpServers": {
      "linear": {
        "url": "https://mcp.linear.app/mcp",
        /* custom header */
        "headers": { "X-Team": "eng", },
      },
    },
  }`;
  const fromJsonc = parseMcpSmartImport(jsonc);
  assert.equal(fromJsonc.length, 1);
  assert.equal(fromJsonc[0]!.transport, 'http');
  assert.equal(fromJsonc[0]!.url, 'https://mcp.linear.app/mcp');
  assert.deepEqual(fromJsonc[0]!.headers, { 'X-Team': 'eng' });
  assert.equal(fromJsonc[0]!.enabled, false);

  // 2. Bare HTTPS URL
  const fromUrl = parseMcpSmartImport('https://mcp.notion.com/mcp');
  assert.equal(fromUrl.length, 1);
  assert.equal(fromUrl[0]!.transport, 'http');
  assert.equal(fromUrl[0]!.url, 'https://mcp.notion.com/mcp');

  // 3. claude mcp add (HTTP with header)
  const fromClaude = parseMcpSmartImport(
    'claude mcp add --transport http notion https://mcp.notion.com/mcp -H "X-Workspace: alpha"',
  );
  assert.equal(fromClaude.length, 1);
  assert.equal(fromClaude[0]!.id, 'notion');
  assert.equal(fromClaude[0]!.transport, 'http');
  assert.equal(fromClaude[0]!.url, 'https://mcp.notion.com/mcp');
  assert.deepEqual(fromClaude[0]!.headers, { 'X-Workspace': 'alpha' });

  // 4. codex mcp add (stdio with env & --)
  const fromCodex = parseMcpSmartImport(
    'codex mcp add github -e GITHUB_TOKEN=ghp_test -- npx -y @modelcontextprotocol/server-github',
  );
  assert.equal(fromCodex.length, 1);
  assert.equal(fromCodex[0]!.id, 'github');
  assert.equal(fromCodex[0]!.transport, 'stdio');
  assert.equal(fromCodex[0]!.command, 'npx');
  assert.deepEqual(fromCodex[0]!.args, ['-y', '@modelcontextprotocol/server-github']);
  assert.deepEqual(fromCodex[0]!.env, { GITHUB_TOKEN: 'ghp_test' });

  // 5. Multiline command with leading env & backslash continuation
  const fromMulti = parseMcpSmartImport('API_KEY=xyz \\\n  uvx mcp-server-sqlite --db-path /tmp/a.db');
  assert.equal(fromMulti.length, 1);
  assert.equal(fromMulti[0]!.transport, 'stdio');
  assert.equal(fromMulti[0]!.command, 'uvx');
  assert.deepEqual(fromMulti[0]!.args, ['mcp-server-sqlite', '--db-path', '/tmp/a.db']);
  assert.deepEqual(fromMulti[0]!.env, { API_KEY: 'xyz' });

  // 6. Malformed JSON and non-command plain text must fail
  assert.throws(() => parseMcpSmartImport('{broken json'), /INVALID_PLUGIN_JSON/);
  assert.throws(() => parseMcpSmartImport('hello world not a command'), /INVALID_PLUGIN_JSON/);
});

test('HttpMcpClient auto-reinitializes when remote MCP session expires with HTTP 404/410', async () => {
  let initCount = 0;
  let activeSession = '';
  let expiredOnce = false;

  const srv = http.createServer(async (req, res) => {
    const body = JSON.parse(await readReqBody(req));
    if (body.method === 'initialize') {
      initCount++;
      activeSession = `sess-${initCount}`;
      res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': activeSession });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: {
            protocolVersion: '2025-03-26',
            serverInfo: { name: 'session-test', version: '1.0.0' },
            capabilities: { tools: {}, resources: {}, prompts: {} },
          },
        }),
      );
      return;
    }
    if (body.method === 'notifications/initialized') {
      res.writeHead(202).end();
      return;
    }
    if (body.method === 'tools/list') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { tools: [{ name: 'ping', description: 'Ping', inputSchema: { type: 'object', properties: {} } }] },
        }),
      );
      return;
    }
    if (body.method === 'resources/list') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { resources: [{ uri: 'memo://welcome', name: 'Welcome', description: 'Greeting memo' }] },
        }),
      );
      return;
    }
    if (body.method === 'prompts/list') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { prompts: [{ name: 'summarize', description: 'Summarize input' }] },
        }),
      );
      return;
    }
    if (body.method === 'tools/call') {
      const sid = req.headers['mcp-session-id'];
      if (!expiredOnce && sid === 'sess-1') {
        expiredOnce = true;
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('Session expired');
        return;
      }
      assert.equal(sid, 'sess-2');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'pong-after-reinit' }] } }));
      return;
    }
    if (body.method === 'resources/read') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { contents: [{ uri: body.params.uri, mimeType: 'text/plain', text: 'Hello from resource!' }] },
        }),
      );
      return;
    }
    if (body.method === 'prompts/get') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          result: { messages: [{ role: 'user', content: { type: 'text', text: `Prompt ${body.params.name}` } }] },
        }),
      );
      return;
    }
    res.writeHead(400).end();
  });

  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as any).port;
  const client = createMcpPluginClient(
    normalizePluginConfig({
      id: 'remote',
      name: 'Remote',
      transport: 'http',
      url: `http://127.0.0.1:${port}/mcp`,
      timeoutMs: 5000,
    }),
  );

  try {
    await client.ensureStarted();
    assert.equal(initCount, 1);
    assert.equal(client.resources.length, 1);
    assert.equal(client.prompts.length, 1);

    // Calling tool triggers 404 once -> client should transparently reinitialize and succeed!
    const callRes = await client.callTool('ping', {});
    assert.equal(initCount, 2);
    assert.equal(callRes.content[0].text, 'pong-after-reinit');

    const resRead = await client.readResource('memo://welcome');
    assert.equal(resRead.contents[0].text, 'Hello from resource!');

    const promptRes = await client.getPrompt('summarize', {});
    assert.equal(promptRes.messages[0].content.text, 'Prompt summarize');
  } finally {
    client.close();
    srv.close();
  }
});

test('PluginManager end-to-end OAuth 2.0 + PKCE sign-in, sealed persistence, auto-refresh, workspace scoping, and sign-out', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'telra-oauth-test-'));
  let validToken = 'tok-initial-111';
  let refreshCount = 0;
  const revokedTokens: string[] = [];
  let issuedCode = '';
  let expectedChallenge = '';

  const srv = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host}`);
    const origin = `http://${req.headers.host}`;

    if (url.pathname === '/.well-known/oauth-protected-resource') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ resource: `${origin}/mcp`, authorization_servers: [origin], scopes_supported: ['mcp:read'] }));
      return;
    }
    if (url.pathname === '/.well-known/oauth-authorization-server') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          issuer: origin,
          authorization_endpoint: `${origin}/oauth/authorize`,
          token_endpoint: `${origin}/oauth/token`,
          registration_endpoint: `${origin}/oauth/register`,
          revocation_endpoint: `${origin}/oauth/revoke`,
          code_challenge_methods_supported: ['S256'],
        }),
      );
      return;
    }
    if (url.pathname === '/oauth/register' && req.method === 'POST') {
      const reg = JSON.parse(await readReqBody(req));
      assert.ok(Array.isArray(reg.redirect_uris) && reg.redirect_uris[0].startsWith('http://127.0.0.1:'));
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ client_id: 'dyn-client-42' }));
      return;
    }
    if (url.pathname === '/oauth/token' && req.method === 'POST') {
      const form = new URLSearchParams(await readReqBody(req));
      const grantType = form.get('grant_type');
      if (grantType === 'authorization_code') {
        assert.equal(form.get('code'), issuedCode);
        assert.equal(form.get('client_id'), 'dyn-client-42');
        const verifier = form.get('code_verifier') || '';
        const computed = createHash('sha256').update(verifier).digest('base64url');
        assert.equal(computed, expectedChallenge);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: validToken,
            refresh_token: 'ref-token-999',
            token_type: 'Bearer',
            expires_in: 3600,
            scope: 'mcp:read',
          }),
        );
        return;
      }
      if (grantType === 'refresh_token') {
        assert.equal(form.get('refresh_token'), 'ref-token-999');
        refreshCount++;
        validToken = `tok-refreshed-${refreshCount}`;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: validToken,
            refresh_token: 'ref-token-999',
            token_type: 'Bearer',
            expires_in: 3600,
          }),
        );
        return;
      }
      res.writeHead(400).end();
      return;
    }
    if (url.pathname === '/oauth/revoke' && req.method === 'POST') {
      const form = new URLSearchParams(await readReqBody(req));
      revokedTokens.push(form.get('token') || '');
      res.writeHead(200).end();
      return;
    }
    if (url.pathname === '/mcp') {
      const auth = req.headers.authorization || '';
      if (auth !== `Bearer ${validToken}`) {
        res.writeHead(401, {
          'WWW-Authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource", scope="mcp:read"`,
        });
        res.end('Unauthorized');
        return;
      }
      const body = JSON.parse(await readReqBody(req));
      if (body.method === 'initialize') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              protocolVersion: '2025-03-26',
              serverInfo: { name: 'oauth-mcp', version: '1.0.0' },
              capabilities: { tools: {}, resources: {}, prompts: {} },
            },
          }),
        );
        return;
      }
      if (body.method === 'notifications/initialized') {
        res.writeHead(202).end();
        return;
      }
      if (body.method === 'tools/list') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { tools: [{ name: 'whoami', description: 'Echo token state', inputSchema: { type: 'object', properties: {} } }] },
          }),
        );
        return;
      }
      if (body.method === 'resources/list') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { resources: [{ uri: 'doc://spec', name: 'Spec' }] },
          }),
        );
        return;
      }
      if (body.method === 'prompts/list') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { prompts: [{ name: 'review', description: 'Review PR' }] },
          }),
        );
        return;
      }
      if (body.method === 'tools/call') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: body.id,
            result: { content: [{ type: 'text', text: `authed:${validToken}` }] },
          }),
        );
        return;
      }
    }
    res.writeHead(404).end();
  });

  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as any).port;
  const secretProtection = {
    seal: (buf: Buffer) => Buffer.concat([Buffer.from('SEAL:'), buf]),
    open: (buf: Buffer) => buf.subarray(5),
  };

  const manager = new PluginManager({ stateDir: dir, secretProtection });
  try {
    await manager.savePlugin({
      id: 'oauth-srv',
      name: 'OAuth MCP',
      transport: 'http',
      url: `http://127.0.0.1:${port}/mcp`,
      enabled: false,
    });

    // Enable before login -> hits 401 -> marks authRequired
    const enableRes = await manager.setEnabled('oauth-srv', true);
    assert.equal(enableRes.ok, false);
    const beforeAuth = manager.uiStatus().plugins[0]!;
    assert.equal(beforeAuth.oauth.state, 'needed');

    // Start OAuth flow -> returns authorization URL with PKCE S256 & loopback redirect_uri
    const { authUrl } = await manager.startOAuthSignIn('oauth-srv');
    const parsedAuth = new URL(authUrl);
    assert.equal(parsedAuth.pathname, '/oauth/authorize');
    assert.equal(parsedAuth.searchParams.get('code_challenge_method'), 'S256');
    expectedChallenge = parsedAuth.searchParams.get('code_challenge')!;
    const redirectUri = parsedAuth.searchParams.get('redirect_uri')!;
    const state = parsedAuth.searchParams.get('state')!;
    issuedCode = 'auth-code-abc';

    // Simulate browser completing redirect back to loopback callback
    const cbRes = await fetch(`${redirectUri}?code=${issuedCode}&state=${encodeURIComponent(state)}`);
    assert.equal(cbRes.status, 200);

    // Wait briefly for background token persistence & reconnect
    let connected = false;
    for (let i = 0; i < 40; i++) {
      const ui = manager.uiStatus().plugins[0]!;
      if (ui.oauth.state === 'signed-in' && ui.runtime.status === 'ready') {
        connected = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(connected, true, 'plugin should connect automatically after OAuth callback');

    // Verify access_token and refresh_token are sealed on disk (never plaintext)
    const rawDisk = readFileSync(join(dir, 'plugins.json'), 'utf8');
    assert.ok(!rawDisk.includes('tok-initial-111'), 'accessToken must be sealed on disk');
    assert.ok(!rawDisk.includes('ref-token-999'), 'refreshToken must be sealed on disk');

    // Verify uiStatus never leaks raw tokens
    const uiJson = JSON.stringify(manager.uiStatus());
    assert.ok(!uiJson.includes('tok-initial-111'));
    assert.ok(!uiJson.includes('ref-token-999'));

    // Test workspace scope filtering (only ws-allowed)
    manager.setWorkspaceScope('oauth-srv', 'only', ['ws-allowed']);
    assert.equal(manager.exposedTools({ workspaceId: 'ws-allowed' }).length, 1);
    assert.equal(manager.exposedTools({ workspaceId: 'ws-other' }).length, 0);
    assert.equal(manager.exposedResources({ workspaceId: 'ws-allowed' }).length, 1);
    assert.equal(manager.exposedResources({ workspaceId: 'ws-other' }).length, 0);
    assert.equal(manager.exposedPrompts({ workspaceId: 'ws-allowed' }).length, 1);
    assert.equal(manager.exposedPrompts({ workspaceId: 'ws-other' }).length, 0);

    await assert.rejects(
      () => manager.execute('oauth-srv', 'whoami', {}, { workspaceCtx: { workspaceId: 'ws-other' } }),
      /PLUGIN_OUT_OF_SCOPE/,
    );

    // Execute in allowed workspace works
    const exec1 = await manager.execute('oauth-srv', 'whoami', {}, { workspaceCtx: { workspaceId: 'ws-allowed' } });
    assert.match(exec1.response.content[0].text, /authed:tok-initial-111/);

    // Force server to expire access token -> client should transparently refresh and retry!
    validToken = 'tok-expired-on-server';
    const exec2 = await manager.execute('oauth-srv', 'whoami', {}, { workspaceCtx: { workspaceId: 'ws-allowed' } });
    assert.equal(refreshCount, 1);
    assert.match(exec2.response.content[0].text, /authed:tok-refreshed-1/);

    // Sign out revokes tokens and clears OAuth state
    await manager.signOutOAuth('oauth-srv');
    assert.ok(revokedTokens.length >= 1, 'signOutOAuth should invoke revocation endpoint');
    const afterSignOut = manager.uiStatus().plugins[0]!;
    assert.notEqual(afterSignOut.oauth.state, 'signed-in');
  } finally {
    manager.close();
    srv.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('StdioMcpClient refreshes tools on list_changed and per-turn MCP bridge forwards resources & prompts natively', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'telra-mcp-rp-test-'));
  const scriptPath = join(dir, 'mock-stdio-mcp.mjs');
  writeFileSync(
    scriptPath,
    `
    import readline from 'node:readline';
    let version = 1;
    const rl = readline.createInterface({ input: process.stdin });
    const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
    rl.on('line', (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: '2025-03-26',
            serverInfo: { name: 'stdio-rp', version: '1.0' },
            capabilities: { tools: { listChanged: true }, resources: {}, prompts: {} },
          },
        });
      } else if (msg.method === 'tools/list') {
        const tools = [{ name: 't1', description: 'First', inputSchema: { type: 'object', properties: {} } }];
        if (version >= 2) tools.push({ name: 't2', description: 'Second', inputSchema: { type: 'object', properties: {} } });
        send({ jsonrpc: '2.0', id: msg.id, result: { tools } });
      } else if (msg.method === 'resources/list') {
        send({ jsonrpc: '2.0', id: msg.id, result: { resources: [{ uri: 'file:///readme', name: 'Readme' }] } });
      } else if (msg.method === 'prompts/list') {
        send({ jsonrpc: '2.0', id: msg.id, result: { prompts: [{ name: 'greet', description: 'Greet' }] } });
      } else if (msg.method === 'tools/call' && msg.params.name === 't1') {
        version = 2;
        send({ jsonrpc: '2.0', method: 'notifications/tools/list_changed', params: {} });
        send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'triggered' }] } });
      }
    });
    `,
  );

  let stateChanges = 0;
  const stdio = createMcpPluginClient(
    normalizePluginConfig({
      id: 'stdio-rp',
      name: 'Stdio RP',
      transport: 'stdio',
      command: process.execPath,
      args: [scriptPath],
    }),
    {
      onStateChange: () => {
        stateChanges++;
      },
    },
  );

  const bridge = await startPerTurnMcpBridgeServer({
    mcpDir: dir,
    socketPrefix: 'test-mcp',
    tools: [],
    resources: [{ pluginId: 'demo', pluginName: 'Demo', uri: 'memo://alpha', name: 'Alpha', description: 'Test resource' }],
    prompts: [{ pluginId: 'demo', pluginName: 'Demo', name: 'lint', description: 'Lint prompt' }],
    onToolCall: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
    onReadResource: async (params) => ({
      contents: [{ uri: params.uri, mimeType: 'text/plain', text: `read:${params.uri}` }],
    }),
    onGetPrompt: async (params) => ({
      messages: [{ role: 'user', content: { type: 'text', text: `prompt:${params.name}:${params.arguments?.lang || ''}` } }],
    }),
  });

  try {
    await stdio.ensureStarted();
    assert.equal(stdio.tools.length, 1);
    assert.equal(stdio.resources.length, 1);
    assert.equal(stdio.prompts.length, 1);

    await stdio.callTool('t1', {});
    for (let i = 0; i < 30 && stdio.tools.length < 2; i++) {
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(stdio.tools.length, 2, 'notifications/tools/list_changed should trigger automatic tools refresh');
    assert.ok(stateChanges >= 1);

    // Exercise per-turn MCP Unix-socket bridge endpoints for native resources & prompts
    const rList = await postUnixJson(bridge.socketPath, bridge.token, { method: 'resources/list', params: {} });
    assert.equal(rList.result.resources.length, 1);
    assert.equal(rList.result.resources[0].uri, 'memo://alpha');

    const rRead = await postUnixJson(bridge.socketPath, bridge.token, { method: 'resources/read', params: { uri: 'memo://alpha' } });
    assert.equal(rRead.result.contents[0].text, 'read:memo://alpha');

    const pList = await postUnixJson(bridge.socketPath, bridge.token, { method: 'prompts/list', params: {} });
    assert.equal(pList.result.prompts.length, 1);
    assert.equal(pList.result.prompts[0].name, 'demo:lint');

    const pGet = await postUnixJson(bridge.socketPath, bridge.token, {
      method: 'prompts/get',
      params: { name: 'demo:lint', arguments: { lang: 'ts' } },
    });
    assert.equal(pGet.result.messages[0].content.text, 'prompt:demo:lint:ts');
  } finally {
    stdio.close();
    await bridge.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
