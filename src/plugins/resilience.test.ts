import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { isPluginEnabledForWorkspace, PluginManager } from './manager.ts';
import { createMcpPluginClient } from './mcp-client.ts';
import { normalizePluginConfig, pluginKeyProtection, PluginStore } from './store.ts';

const config = {
  id: 'example', url: 'https://example.org/mcp?key=sample-private-url',
  oauth: { accessToken: 'sample-private-token' }, headers: { 'X-Test': 'sample-private-header' },
};

test('migrate plugin secrets, preserve ciphertext on wrong key and roll back failed seals', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'plugins-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'plugins.json');
  writeFileSync(file, JSON.stringify({ plugins: [config] }));
  const protection = pluginKeyProtection(randomBytes(32));
  const store = new PluginStore(dir, { secretProtection: protection });
  assert.doesNotMatch(readFileSync(file, 'utf8'), /sample-private/);
  store.upsert({ id: 'local', command: 'node', args: ['sample-private-arg'], env: { KEY: 'sample-private-env' } });
  const sealed = readFileSync(file, 'utf8');
  assert.doesNotMatch(sealed, /sample-private/);
  const next = new PluginStore(dir, { secretProtection: protection });
  assert.equal(next.get('example')?.oauth?.accessToken, config.oauth.accessToken);
  assert.equal(next.get('example')?.url, config.url);
  assert.equal(next.get('local')?.env.KEY, 'sample-private-env');
  assert.deepEqual(next.get('local')?.args, ['sample-private-arg']);
  const locked = new PluginStore(dir, { secretProtection: pluginKeyProtection(randomBytes(32)) });
  assert.ok(locked.protectionWarning);
  assert.equal(locked.get('example'), null);
  assert.throws(() => locked.upsert(config), /PLUGIN_STORAGE_UNAVAILABLE/);
  locked.persist();
  next.secretProtection = { ...protection, seal() { throw Error('keychain unavailable'); } };
  assert.throws(() => next.patch('example', { enabled: true }), /PLUGIN_STORAGE_UNAVAILABLE/);
  assert.equal(next.get('example')?.enabled, false);
  assert.equal(readFileSync(file, 'utf8'), sealed);
});

test('without a key, new sensitive plugins stay in memory only', t => {
  const dir = mkdtempSync(join(tmpdir(), 'plugins-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new PluginStore(dir);
  store.upsert(config);
  assert.ok(store.protectionWarning);
  assert.equal(store.get('example')?.url, config.url);
  assert.doesNotMatch(readFileSync(join(dir, 'plugins.json'), 'utf8'), /sample-private/);
  assert.equal(new PluginStore(dir).get('example'), null);
});

test('project import is disabled and enabling it respects the project boundary', async t => {
  const manager = new PluginManager();
  t.after(() => manager.close());
  const { added } = await manager.importJson(JSON.stringify({ mcpServers: { example: config } }), undefined, 'project-a');
  const item = manager.store.get(added[0]!)!;
  assert.equal(item.enabled, false);
  assert.equal(item.workspaceScope, 'only');
  assert.deepEqual(item.workspaceIds, ['project-a']);
  assert.equal(isPluginEnabledForWorkspace({ ...item, enabled: true }, { workspaceId: 'project-b' }), false);
  assert.equal(isPluginEnabledForWorkspace({ ...item, enabled: true }, { workspaceId: 'project-a' }), true);
});

test('HTTP MCP with resources and prompts only skips tools/list', async t => {
  const methods: string[] = [];
  const client = createMcpPluginClient(normalizePluginConfig(config), {
    async fetchFn(_, init) {
      const { method, id } = JSON.parse(String(init?.body));
      methods.push(method);
      const result = {
        initialize: { capabilities: { resources: {}, prompts: {} } },
        'resources/list': { resources: [{ uri: 'file:///example' }] },
        'prompts/list': { prompts: [{ name: 'prompt' }] },
      }[method];
      return Response.json({ jsonrpc: '2.0', id, result });
    },
  });
  t.after(() => client.close());
  assert.deepEqual(await client.ensureStarted(), []);
  assert.equal(client.status, 'ready');
  assert.equal(client.resources.length, 1);
  assert.equal(client.prompts.length, 1);
  assert.ok(!methods.includes('tools/list'));
});

test('HTTP MCP refreshes tools on SSE list_changed without losing the following response', async t => {
  let revision = 0;
  let get = 0;
  const client = createMcpPluginClient(normalizePluginConfig(config), {
    async fetchFn(_, init) {
      if (init?.method === 'GET') {
        get++;
        return new Response(null, { status: 405 });
      }
      const { method, id } = JSON.parse(String(init?.body));
      if (method === 'tools/call') {
        const stream = new ReadableStream({
          start(controller) {
            const result = JSON.stringify({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'done' }] } });
            for (const data of ['data: {"jsonrpc":"2.0","method":"notifications/too', 'ls/list_changed"}\r\n\r\ndata: ', result + '\n\n']) {
              controller.enqueue(new TextEncoder().encode(data));
            }
            // Keep the stream open to ensure the client returns as soon as it gets the result.
          },
        });
        return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
      }
      const result = method === 'initialize' ? { capabilities: { tools: { listChanged: true } } }
        : method === 'tools/list' ? { tools: [{ name: 'tool' + (++revision) }] } : {};
      return Response.json({ jsonrpc: '2.0', id, result });
    },
  });
  t.after(() => client.close());
  await client.ensureStarted();
  assert.equal(client.tools[0].name, 'tool1');
  assert.equal((await client.callTool('tool1', {})).content[0].text, 'done');
  await setImmediate();
  assert.equal(get, 1);
  assert.equal(client.tools[0].name, 'tool2');
});

test('batch import checks capacity before changing existing plugins', async t => {
  const manager = new PluginManager();
  t.after(() => manager.close());
  const configs = (prefix: string, count: number) => JSON.stringify({
    mcpServers: Object.fromEntries(Array.from({ length: count }, (_, i) => [prefix + i, { command: 'node' }])),
  });
  const result = await manager.importJson(configs('first', 31), undefined, 'a');
  assert.equal(result.added.length, 31);
  await assert.rejects(manager.importJson(configs('next', 2)), /PLUGIN_LIMIT_EXCEEDED/);
  assert.equal(manager.store.list().length, 31);
  assert.equal(manager.store.get('next0'), null);
});

test('legacy plaintext with unavailable key stays untouched and cannot auto-start', t => {
  const dir = mkdtempSync(join(tmpdir(), 'plugins-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'plugins.json');
  const old = JSON.stringify({ version: 1, plugins: [{ ...config, enabled: true }] });
  writeFileSync(file, old);
  const store = new PluginStore(dir);
  assert.ok(store.protectionWarning);
  assert.equal(store.get('example')?.enabled, false);
  assert.throws(() => store.patch('example', { enabled: true }), /PLUGIN_STORAGE_UNAVAILABLE/);
  assert.equal(readFileSync(file, 'utf8'), old);
  const unlocked = new PluginStore(dir, { secretProtection: pluginKeyProtection(randomBytes(32)) });
  assert.equal(unlocked.get('example')?.enabled, true);
  assert.doesNotMatch(readFileSync(file, 'utf8'), /sample-private/);
});
