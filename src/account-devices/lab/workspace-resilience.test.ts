import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DeviceClient } from '../client.ts';
import { linuxWorkspace } from '../linux-workspace.ts';
import { PluginManager } from '../../plugins/manager.ts';
import { SessionHost } from '../../session-host/runtime.ts';
import { setTimeout as delay } from 'node:timers/promises';
import { LocalAgent } from '../../execution/agent.ts';
import { Journal } from '../../execution/journal.ts';
import { grantFor } from '../../execution/grants.ts';
import { inspectWorkspaceWithExecutor } from '../../session-host/workspace-inspect.ts';
import { discoverProjectSkills, discoverProjectMcpConfigs } from '../../workspace/project-discovery.ts';
import { completeTranscript, transcriptMarkdown } from '../ui/parts/transcript.ts';

function projectDir(t: import('node:test').TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'workspace-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('revoking a workspace stops sandbox discovery and clears advertised tools', async t => {
  const dir = projectDir(t);
  const journal = new Journal(join(dir, 'journal.sqlite'));
  const grant = grantFor({ accountId: 'account', deviceId: 'device', workspaceId: 'test' }, 'revoked', 1);
  let scans = 0;
  const agent = new LocalAgent(journal, grant, {
    stateDir: dir, workspace: {
      label: 'test', reliability: true, getSandbox: () => {
        scans++;
        return { supportedTools: ['read'], projectSkills: [{ id: 'example' }] };
      },
    },
  });
  try {
    assert.deepEqual(agent.workspaceInfo().sandbox.supportedTools, []);
    assert.equal(scans, 0);
    const change = (mode: string) => agent.control('setMode', {
      requestId: randomUUID(), expectedVersion: agent.grant.grantVersion, mode,
    });
    assert.equal(change('read').sandbox.projectSkills.length, 1);
    assert.equal(scans, 1);
    assert.equal(change('revoked').sandbox.projectSkills, undefined);
    assert.deepEqual(agent.workspaceInfo().sandbox.supportedTools, []);
    assert.equal(scans, 1);
  } finally {
    await agent.close();
    journal.close();
  }
});

test('non-Latin skill names have stable distinct ids, MCP previews omit URL secrets and arguments', t => {
  const dir = projectDir(t);
  for (const name of ['排版', '测试']) {
    const folder = join(dir, '.agents', 'skills', name);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'SKILL.md'), '---\nname: ' + name + '\ndescription: 测试\n---\n' + 'x'.repeat(100000));
  }
  const ids = discoverProjectSkills(dir).map(x => x.id);
  assert.equal(new Set(ids).size, 2);
  assert.ok(ids.every(x => /^[a-z0-9][a-z0-9_-]+$/.test(x)));
  assert.deepEqual(discoverProjectSkills(dir).map(x => x.id), ids);
  writeFileSync(join(dir, '.mcp.json'), JSON.stringify({ mcpServers: {
    local: { command: '/path/node', args: ['sample-secret'] },
    http: { url: 'https://example.org/sample-secret?key=sample-secret', headers: { Authorization: 'sample-secret' } },
  } }));
  const servers = discoverProjectMcpConfigs(dir);
  assert.equal(servers.length, 2);
  assert.doesNotMatch(JSON.stringify(servers), /sample-secret/);
});

test('export combines paginated history, local tail and streamed response, rejecting wrong epochs and gaps', async () => {
  const s = { id: 'test', workspaceId: 'w', historyEpoch: 'epoch', lastSeq: 4 };
  const events = [
    { type: 'user_message', text: '我的消息', attachments: [{ name: 'a.txt' }] },
    { type: 'assistant_text', id: 'turn-0', text: '第一段' },
    { type: 'assistant_text', id: 'turn-1', text: '第二段' },
    { type: 'turn_end' },
  ].map((event, i) => ({ seq: i + 1, event }));
  const page = { ...s, sessionId: s.id, events };
  const calls: number[] = [];
  const rows = await completeTranscript(s, events.slice(2), async after => {
    calls.push(after);
    return { ...page, events: events.slice(after, after + 1) };
  });
  assert.deepEqual(calls, [0, 1]);
  assert.match(transcriptMarkdown(rows), /我的消息[\s\S]*a.txt[\s\S]*第一段第二段/);
  await assert.rejects(completeTranscript(s, [], async () => ({ ...page, historyEpoch: 'new' })));
  await assert.rejects(completeTranscript(s, [], async () => ({ ...page, events: events.slice(1) })));
});

test('real git separates working and staged hunks and synthesizes additions only for untracked files',
  { skip: process.platform === 'win32' }, async t => {
    const dir = projectDir(t);
    const run = (command: string) => execFileSync('/bin/sh', ['-c', command], { cwd: dir, encoding: 'utf8' });
    run('git init -q && echo base > file.txt && git add file.txt && git -c user.name=test -c user.email=test@example.org commit -qm base');
    run('echo staged > file.txt && git add file.txt && echo working > file.txt && echo new > new.txt');
    let reads = 0;
    const executor = {
      issue: async () => ({ ticket: 'fake', operationId: randomUUID() }),
      consumeAfterPersist: async () => {},
      invoke: async (method: string, args: any) => ({
        structuredContent: { task: { resultReady: true, state: 'succeeded' } },
        content: [{ type: 'text', text: method === 'workspace_run' ? run(args.command) : (++reads, '1\tnew') }],
      }),
    };
    const inspect = (path: string, staged: boolean) => inspectWorkspaceWithExecutor({
      executor: executor as any, info: { grant: { mode: 'execute' } }, params: { action: 'gitDiff', path, staged },
    });
    const index = await inspect('file.txt', true);
    const working = await inspect('file.txt', false);
    assert.match(index.diff, /-base\n\+staged/);
    assert.match(working.diff, /-staged\n\+working/);
    run('git add file.txt');
    assert.equal((await inspect('file.txt', false)).diff, '');
    assert.equal(reads, 0);
    assert.match((await inspect('new.txt', false)).diff, /\+new/);
    assert.equal(reads, 1);
  });

test('desktop scans in the background, keeps config local and discards results after revoke', async t => {
  const dir = projectDir(t);
  const root = join(dir, 'project');
  mkdirSync(join(root, 'skills', 'project'), { recursive: true });
  writeFileSync(join(root, 'skills', 'project', 'SKILL.md'), '# Project\nDemo instructions');
  writeFileSync(join(root, '.mcp.json'), '{"mcpServers":{"demo":{"command":"node","args":["private"]}}}');
  const pluginManager = new PluginManager();
  const client = new DeviceClient({
    name: 'test', url: 'https://example.org', ca: null, stateDir: join(dir, 'state'),
    projects: [{ path: root, label: 'local' }],
  }, { ...linuxWorkspace({ pluginManager }), pluginManager });
  const id = randomUUID();
  const local = client.attachProject({ deviceId: 'dev', user: { id: 1 } }, client.profile.projects[0], { id }, true);
  const preview = () => client.localState({ projects: [{ id }] }).projects[0].projectMcpConfigs;
  try {
    assert.equal(preview(), undefined);
    client.setMode(local, 'read');
    client.setMode(local, 'revoked');
    await delay(80);
    assert.equal(preview(), undefined);
    assert.equal(local.agent.workspaceInfo().sandbox.projectSkills, undefined);
    client.setMode(local, 'read');
    for (let n = 0; n < 100 && !preview()?.length; n++) await delay(40);
    assert.equal(preview()[0]?.commandPreview, 'node');
    const sandbox = local.agent.workspaceInfo().sandbox;
    assert.equal(sandbox.projectSkills[0].id, 'project');
    assert.equal(sandbox.projectMcpConfigs, undefined);
    assert.doesNotMatch(JSON.stringify(sandbox), /private/);
    client.setMode(local, 'revoked');
    assert.equal(preview(), undefined);
  } finally {
    await client.disconnect(true);
    await pluginManager.close();
  }
});

test('idle session serialization skips duplicate reads and invalidates on writes or compaction', async t => {
  const host = new SessionHost({ stateDir: projectDir(t), workspaces: [] });
  let reads = 0;
  const sessions = host.sessions.bind(host);
  host.sessions = () => { reads++; return sessions(); };
  try {
    assert.equal(host.sessionsJson(), '[]');
    assert.equal(host.sessionsJson(), '[]');
    assert.equal(reads, 1);
    host.store.put('sessions', 's', { id: 's', title: 'first' });
    assert.equal(JSON.parse(host.sessionsJson())[0].title, 'first');
    host.compacting.add('s');
    assert.equal(JSON.parse(host.sessionsJson())[0].compacting, true);
    host.compacting.delete('s');
    assert.equal(JSON.parse(host.sessionsJson())[0].compacting, false);
    host.store.put('sessions', 's', { id: 's', title: 'second' });
    assert.equal(JSON.parse(host.sessionsJson())[0].title, 'second');
  } finally { await host.close(); }
});
