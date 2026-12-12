import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LinuxClient } from './client.ts';
import { sessionConfig } from './network.ts';
import {
  canMigrateLegacyRootIdentity,
  identifyLinuxRoot,
  linuxWorkspace,
  parseDfDevice,
  parseDiskutilVolumeUuid,
  parseFindmntInfo,
  parseStatfsInfo,
  resolveLinuxVolumeUuid,
  resolveMacVolumeUuid,
} from '../linux-workspace.ts';
import { hash } from '../../execution/protocol.ts';
import { normalize } from '../../workspace/catalog.ts';

function makeCert(dir) {
  const certPath = join(dir, 'cert.pem');
  const keyPath = join(dir, 'key.pem');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes',
    '-keyout', keyPath, '-out', certPath, '-days', '1',
    '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1',
  ], { stdio: 'ignore' });
  return { certPath, keyPath };
}

test('LinuxClient workspacePath protects root and private paths, and sessionConfig validates profile', t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'anywhere-linux-client-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, 'data');
  const defaultProj = join(root, 'project');
  const userRepo = join(dir, 'my-repo');
  const secretSub = join(root, 'state');
  mkdirSync(defaultProj, { recursive: true });
  mkdirSync(userRepo, { recursive: true });
  mkdirSync(secretSub, { recursive: true });
  const { certPath } = makeCert(dir);

  const client = new LinuxClient(
    { name: 'Linux Test', url: 'https://mesh.example.com', ca: certPath, stateDir: secretSub, projects: [{ label: 'Default', path: defaultProj }] },
    linuxWorkspace(),
    { peer: { child: null as any, stop: async () => {} }, privatePaths: [root] },
  );

  // Default project and ordinary user repo are allowed
  assert.equal(client.workspacePath(defaultProj), defaultProj);
  assert.equal(client.workspacePath(userRepo), userRepo);

  // Filesystem root, relative paths, private data root and parent dir of private root are rejected
  assert.throws(() => client.workspacePath('/'), /WORKSPACE_PATH_RESERVED/);
  assert.throws(() => client.workspacePath('relative/dir'), /LOCAL_PROJECT_REQUIRED/);
  assert.throws(() => client.workspacePath(root), /WORKSPACE_PATH_RESERVED/);
  assert.throws(() => client.workspacePath(secretSub), /WORKSPACE_PATH_RESERVED/);
  assert.throws(() => client.workspacePath(dir), /WORKSPACE_PATH_RESERVED/);

  // sessionConfig produces valid EasyTier config with no_tun and WSS peer
  const key = 'A'.repeat(43) + '=';
  const toml = sessionConfig(
    { name: 'mesh-net', serverKey: key, credential: key, ipv4: '10.203.73.10/24', expiresAt: Date.now() + 60000 },
    '11111111-2222-3333-4444-555555555555',
    41234,
    'https://mesh.example.com',
  );
  assert.match(toml, /uri = "wss:\/\/mesh\.example\.com\/easytier"/);
  assert.match(toml, /no_tun = true/);
  assert.match(toml, /bind_addr = "127\.0\.0\.1:41234"/);
});

test('LinuxClient negotiates direct HTTPS/WSS transport without starting EasyTier when server advertises direct', async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'anywhere-linux-direct-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, 'data');
  const defaultProj = join(root, 'project');
  const stateDir = join(root, 'state');
  mkdirSync(defaultProj, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const { certPath } = makeCert(dir);

  let peerStarts = 0;
  const peer: Record<string, any> = {
    child: null,
    async start() { peerStarts++; this.child = {}; },
    async ready() {},
    async stop() { this.child = null; },
  };
  let seenNetworkReq: any = null;
  const progress: any[] = [];
  const client = new LinuxClient(
    { name: 'Linux Direct', url: 'https://mesh.example.com', ca: certPath, stateDir, projects: [{ label: 'Default', path: defaultProj }] },
    { ...linuxWorkspace(), onStream: evt => progress.push(evt) },
    {
      peer,
      privatePaths: [root],
      bootstrap: async (route, data) => {
        if (route === '/api/device/network') {
          seenNetworkReq = data;
          return { transport: 'direct' };
        }
        return {};
      },
    },
  );
  await client.ensureNetwork({ token: 'tok-123', deviceId: '11111111-2222-3333-4444-555555555555' });
  assert.equal(seenNetworkReq?.supportsDirect, true);
  assert.equal(peerStarts, 0);
  assert.equal(client.directMode, true);
  assert.equal(client.tunnelReady, true);
  assert.equal(client.cfg.url, 'https://mesh.example.com');
  assert.ok(progress.some(e => e.type === 'connect_progress' && e.payload?.phase === 'tunnel_readiness' && e.payload?.status === 'done'));

  // Transient HTTP failures in direct mode must never fall through to peer.ready()
  client.tunnelReady = false;
  peer.ready = async () => { throw Error('LINUX_NETWORK_EXITED'); };
  await client.ensureNetwork({ token: 'tok-123', deviceId: '11111111-2222-3333-4444-555555555555' });
  assert.equal(client.tunnelReady, true);
  assert.equal(peerStarts, 0);
});

test('macOS APFS volume UUID parsing, caching, and legacy identity migration helpers', t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'anywhere-mac-root-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, 'repo');
  const file = join(dir, 'file.txt');
  const link = join(dir, 'link');
  mkdirSync(repo, { recursive: true });
  writeFileSync(file, 'hello\n');
  symlinkSync(repo, link);

  assert.equal(
    parseDfDevice('Filesystem 512-blocks Used Available Capacity Mounted on\n/dev/disk3s5 965595304 12345 800000 14% /System/Volumes/Data\n'),
    '/dev/disk3s5',
  );
  assert.equal(
    parseDfDevice('Filesystem 512-blocks Used Available Capacity Mounted on\n/dev/disk4s1 100 50 50 50% /Volumes/My External Drive\n'),
    '/dev/disk4s1',
  );
  assert.equal(
    parseDfDevice('Filesystem 512-blocks Used Available Capacity Mounted on\n//user@nas/share 100 50 50 50% /Volumes/share\n'),
    null,
  );
  assert.equal(parseDfDevice(''), null);

  const samplePlist = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>VolumeUUID</key>
  <string>5b3801c5-9e2b-4cdc-8828-1e50756f150a</string>
</dict></plist>`;
  assert.equal(parseDiskutilVolumeUuid(samplePlist), '5B3801C5-9E2B-4CDC-8828-1E50756F150A');
  assert.equal(
    parseDiskutilVolumeUuid('<plist><dict><key>FilesystemUUID</key><string>a1b2c3d4-1111-2222-3333-444455556666</string></dict></plist>'),
    'A1B2C3D4-1111-2222-3333-444455556666',
  );
  assert.equal(parseDiskutilVolumeUuid('<plist><dict><key>VolumeName</key><string>NoUUID</string></dict></plist>'), null);

  // Caching + transient failure fallback
  const cache = new Map();
  let nowMs = 1000;
  let calls = 0;
  let failRefresh = false;
  const fakeExec = (cmd, args) => {
    calls++;
    if (failRefresh) throw Error('diskarbitrationd busy');
    if (cmd === '/bin/df') {
      assert.deepEqual(args, ['-P', repo]);
      return 'Filesystem 512-blocks Used Available Capacity Mounted on\n/dev/disk3s5 100 10 90 10% /System/Volumes/Data\n';
    }
    if (cmd === '/usr/sbin/diskutil') {
      assert.deepEqual(args, ['info', '-plist', '/dev/disk3s5']);
      return samplePlist;
    }
    throw Error('unexpected command ' + cmd);
  };
  const first = resolveMacVolumeUuid(repo, 16777234n, { execSyncFn: fakeExec, cache, now: () => nowMs });
  assert.equal(first, '5B3801C5-9E2B-4CDC-8828-1E50756F150A');
  assert.equal(calls, 2);
  // Cached within TTL -> no subprocess calls
  nowMs += 5000;
  assert.equal(resolveMacVolumeUuid(repo, 16777234n, { execSyncFn: fakeExec, cache, now: () => nowMs }), first);
  assert.equal(calls, 2);
  // After TTL expires, transient diskutil failure retains cached UUID for same st.dev
  nowMs += 35000;
  failRefresh = true;
  assert.equal(resolveMacVolumeUuid(repo, 16777234n, { execSyncFn: fakeExec, cache, now: () => nowMs }), first);
  assert.equal(calls, 3);

  // identifyLinuxRoot on darwin uses stable vol:<UUID>:<ino> and falls back when no UUID is available
  const st = statSync(repo, { bigint: true });
  const macId = identifyLinuxRoot(repo, { platform: 'darwin', resolveVolumeUuid: () => first });
  assert.equal(macId, `vol:${first}:${st.ino.toString()}`);
  const fallbackId = identifyLinuxRoot(repo, { platform: 'darwin', resolveVolumeUuid: () => null });
  assert.equal(fallbackId, `${st.dev.toString()}:${st.ino.toString()}`);
  assert.throws(() => identifyLinuxRoot(file, { platform: 'darwin', resolveVolumeUuid: () => first }), /WORKSPACE_ROOT_CHANGED/);
  assert.throws(() => identifyLinuxRoot(link, { platform: 'darwin', resolveVolumeUuid: () => first }), /WORKSPACE_ROOT_CHANGED/);

  // Migration rules: only legacy <digits>:<sameIno> -> vol:<UUID>:<sameIno>
  assert.equal(canMigrateLegacyRootIdentity(`16777232:${st.ino.toString()}`, macId), true);
  assert.equal(canMigrateLegacyRootIdentity(`16777232:${(st.ino + 1n).toString()}`, macId), false);
  assert.equal(canMigrateLegacyRootIdentity(`vol:AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE:${st.ino.toString()}`, macId), false);
  assert.equal(canMigrateLegacyRootIdentity(`16777232:${st.ino.toString()}`, `16777234:${st.ino.toString()}`), false);
});

test('LinuxClient auto-migrates legacy macOS st.dev:st.ino records after APFS reboot while rejecting replaced directories', async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'anywhere-mac-migrate-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, 'data');
  const defaultProj = join(root, 'project');
  const userRepo = join(dir, 'stickman-animation');
  const replacedRepo = join(dir, 'replaced-repo');
  const stateDir = join(root, 'state');
  mkdirSync(defaultProj, { recursive: true });
  mkdirSync(userRepo, { recursive: true });
  mkdirSync(replacedRepo, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(userRepo, 'README.md'), 'hello stickman\n');
  const { certPath } = makeCert(dir);

  const defaultIno = statSync(defaultProj, { bigint: true }).ino.toString();
  const userIno = statSync(userRepo, { bigint: true }).ino.toString();
  const replacedWrongIno = (statSync(replacedRepo, { bigint: true }).ino + 99999n).toString();
  const secret = 'a'.repeat(64);
  const localDefaultId = randomUUID();
  const localUserId = randomUUID();
  const localReplacedId = randomUUID();
  const instFile = join(stateDir, 'installation.json');
  writeFileSync(instFile, JSON.stringify({
    secret,
    projects: [
      { path: defaultProj, inode: `16777232:${defaultIno}`, localId: localDefaultId },
      { path: userRepo, inode: `16777232:${userIno}`, localId: localUserId, label: 'stickman-animation' },
      { path: replacedRepo, inode: `16777232:${replacedWrongIno}`, localId: localReplacedId, label: 'replaced-repo' },
    ],
  }), { mode: 0o600 });

  const volumeUuid = '5B3801C5-9E2B-4CDC-8828-1E50756F150A';
  const baseWs = linuxWorkspace();
  const macIdentify = p => identifyLinuxRoot(p, { platform: 'darwin', resolveVolumeUuid: () => volumeUuid });
  const client = new LinuxClient(
    { name: 'Mac Test', url: 'https://mesh.example.com', ca: certPath, stateDir, projects: [{ label: 'Mac 本地项目', path: defaultProj }] },
    { ...baseWs, identifyRoot: macIdentify, canMigrateRoot: canMigrateLegacyRootIdentity },
    { peer: { child: null, stop: async () => {} }, privatePaths: [root] },
  );
  t.after(async () => { await client.disconnect(false); });

  const deviceId = randomUUID();
  const wsDefaultId = randomUUID();
  const wsUserId = randomUUID();
  const wsReplacedId = randomUUID();
  const signed = {
    token: 'tok-test',
    deviceId,
    user: { id: 8, username: 'xingxing' },
    projects: [
      { id: wsDefaultId, deviceId, localId: localDefaultId, label: 'Mac 本地项目', mode: 'revoked', ready: false },
      { id: wsUserId, deviceId, localId: localUserId, label: 'stickman-animation', mode: 'execute', ready: false },
      { id: wsReplacedId, deviceId, localId: localReplacedId, label: 'replaced-repo', mode: 'execute', ready: false },
    ],
  };
  client.signed = signed;
  client.attachProjects(signed, false);
  client.setMode(client.local(wsUserId), 'execute');

  const view = client.localState({ deviceId, projects: signed.projects.map(p => ({ ...p })) });
  const vDefault = view.projects.find(p => p.id === wsDefaultId);
  const vUser = view.projects.find(p => p.id === wsUserId);
  const vReplaced = view.projects.find(p => p.id === wsReplacedId);

  assert.equal(Boolean(vDefault.localUnavailable), false);
  assert.equal(Boolean(vUser.localUnavailable), false);
  assert.equal(vUser.localMode, 'execute');
  assert.equal(vReplaced.localUnavailable, true);
  assert.equal(vReplaced.ready, false);

  // Persisted installation.json has migrated the two matching directories and kept secret/localIds intact
  const saved = JSON.parse(readFileSync(instFile, 'utf8'));
  assert.equal(saved.secret, secret);
  assert.equal(saved.projects.find(p => p.localId === localDefaultId).inode, `vol:${volumeUuid}:${defaultIno}`);
  assert.equal(saved.projects.find(p => p.localId === localUserId).inode, `vol:${volumeUuid}:${userIno}`);
  assert.equal(saved.projects.find(p => p.localId === localReplacedId).inode, `16777232:${replacedWrongIno}`);

  // Migrated project's launcher accepts operations without WORKSPACE_ROOT_CHANGED
  const userLocal = client.local(wsUserId);
  assert.equal(userLocal.available, true);
  const launchOp = userLocal.agent.launcher({
    request: { kind: 'dc.tool', args: { tool: 'read_file', arguments: { path: 'README.md' } } },
  }, userLocal.agent.grant);
  assert.equal(launchOp.mutates, false);

  // Replaced directory (inode mismatch) is still rejected on registerWorkspace
  await assert.rejects(client.registerWorkspace(replacedRepo), /WORKSPACE_ROOT_CHANGED/);
});

test('linuxWorkspace.getRunningBgProcesses and DeviceClient.localState track local bg processes and clean up on disconnect', async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'anywhere-linux-bg-state-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, 'data');
  const defaultProj = join(root, 'project');
  const stateDir = join(root, 'state');
  mkdirSync(defaultProj, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  const { certPath } = makeCert(dir);

  const ws = linuxWorkspace();
  const client = new LinuxClient(
    { name: 'Linux BG Test', url: 'https://mesh.example.com', ca: certPath, stateDir, projects: [{ label: 'Default', path: defaultProj }] },
    ws,
    { peer: { child: null, stop: async () => {} }, privatePaths: [root] },
  );
  t.after(async () => { await client.disconnect(false); });

  const deviceId = randomUUID();
  const wsDefaultId = randomUUID();
  const localDefaultId = client.profile.projects[0].localId;
  const signed = {
    token: 'tok-test',
    deviceId,
    user: { id: 8, username: 'xingxing' },
    projects: [
      { id: wsDefaultId, deviceId, localId: localDefaultId, label: 'Default', mode: 'execute', ready: true },
    ],
  };
  client.signed = signed;
  client.attachProjects(signed, false);
  const local = client.local(wsDefaultId);
  client.setMode(local, 'execute');

  assert.deepEqual(ws.getRunningBgProcesses(), []);
  const beforeView = client.localState({ deviceId, projects: signed.projects.map(p => ({ ...p })) });
  assert.deepEqual(beforeView.localBgProcesses, []);
  assert.equal(beforeView.localRunningOps, undefined);

  const makeEnv = reqBody => {
    const req = {
      scope: { accountId: String(signed.user.id), deviceId, workspaceId: wsDefaultId, grantVersion: local.agent.grant.grantVersion, sessionId: 's1', turnId: randomUUID(), turnEpoch: 1 },
      toolCallId: randomUUID(),
      ...reqBody,
      expiresAt: Date.now() + 20000,
    };
    return { operationId: randomUUID(), requestHash: hash(req), request: req };
  };

  const bgEnv = makeEnv(normalize('workspace_bg_start', { command: 'echo BG_TEST_UP; sleep 60', waitMs: 300 }));
  local.agent.start(bgEnv);
  let bgOp;
  for (let i = 0; i < 100; i++) {
    bgOp = local.agent.journal.get('ops', bgEnv.operationId);
    if (bgOp.state === 'succeeded' || bgOp.state === 'failed') break;
    await new Promise(r => setTimeout(r, 25));
  }
  assert.equal(bgOp.state, 'succeeded');
  const bgInfo = JSON.parse(bgOp.result.tool.response.content[0].text);
  assert.equal(bgInfo.running, true);

  // Start a foreground run op so localRunningOps > 0 is also exercised
  const runEnv = makeEnv(normalize('workspace_run', { command: 'sleep 5' }));
  local.agent.start(runEnv);
  for (let i = 0; i < 40 && local.agent.children.size === 0; i++) {
    await new Promise(r => setTimeout(r, 20));
  }
  assert.equal(local.agent.children.size, 1);

  const duringView = client.localState({ deviceId, projects: signed.projects.map(p => ({ ...p })) });
  assert.equal(duringView.localRunningOps, 1);
  assert.equal(duringView.localBgProcesses.length, 1);
  assert.equal(duringView.localBgProcesses[0].workspaceId, wsDefaultId);
  assert.equal(duringView.localBgProcesses[0].workspaceLabel, 'Default');
  assert.equal(duringView.localBgProcesses[0].pid, bgInfo.pid);
  assert.match(duringView.localBgProcesses[0].command, /sleep 60/);

  await client.disconnect(false);
  assert.deepEqual(ws.getRunningBgProcesses(), []);
  let alive = true;
  try { process.kill(bgInfo.pid, 0); } catch { alive = false; }
  assert.equal(alive, false, 'disconnect/onClose must terminate local background processes');
});

test('Linux volume UUID/fsid parsing, Btrfs subvolume disambiguation, caching, and fallback', t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'anywhere-linux-root-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, 'repo');
  mkdirSync(repo, { recursive: true });
  const st = statSync(repo, { bigint: true });

  // parseFindmntInfo
  assert.deepEqual(
    parseFindmntInfo('UUID="48978059-b64e-4b83-8f1c-c4a17eba732d" FSTYPE="ext4"\n'),
    { uuid: '48978059-B64E-4B83-8F1C-C4A17EBA732D', fstype: 'ext4' },
  );
  assert.deepEqual(
    parseFindmntInfo('UUID="4761bbd9-566c-4555-938b-d11c2a583dc2" FSTYPE="btrfs"\n'),
    { uuid: '4761BBD9-566C-4555-938B-D11C2A583DC2', fstype: 'btrfs' },
  );
  assert.deepEqual(
    parseFindmntInfo('UUID="BCC618F1C618ADA0" FSTYPE="fuseblk"\n'),
    { uuid: 'BCC618F1C618ADA0', fstype: 'fuseblk' },
  );
  assert.deepEqual(
    parseFindmntInfo('UUID="1a58-2881" FSTYPE="vfat"\n'),
    { uuid: '1A58-2881', fstype: 'vfat' },
  );
  assert.deepEqual(
    parseFindmntInfo('UUID="" FSTYPE="tmpfs"\n'),
    { uuid: null, fstype: 'tmpfs' },
  );
  assert.deepEqual(parseFindmntInfo(''), { uuid: null, fstype: null });
  assert.deepEqual(parseFindmntInfo(null), { uuid: null, fstype: null });

  // parseStatfsInfo
  assert.deepEqual(parseStatfsInfo('d4ea6ac57c347997 btrfs\n'), { fsid: 'D4EA6AC57C347997', fstype: 'btrfs' });
  assert.deepEqual(parseStatfsInfo('f8448bc7ae38f4c8 ext2/ext3\n'), { fsid: 'F8448BC7AE38F4C8', fstype: 'ext2/ext3' });
  assert.deepEqual(parseStatfsInfo('0 fuseblk\n'), { fsid: null, fstype: 'fuseblk' });
  assert.deepEqual(parseStatfsInfo('87191697523c5559 tmpfs\n'), { fsid: '87191697523C5559', fstype: 'tmpfs' });
  assert.deepEqual(parseStatfsInfo(''), { fsid: null, fstype: null });
  assert.deepEqual(parseStatfsInfo('not-hex ext4'), { fsid: null, fstype: null });

  // ext4: single findmnt call, cached within TTL, retains cache on transient findmnt failure
  const ext4Cache = new Map();
  let nowMs = 1000;
  let ext4Calls = 0;
  let failExt4 = false;
  const fakeExt4Exec = (cmd, args) => {
    ext4Calls++;
    if (failExt4) throw Error('findmnt transient failure');
    assert.equal(cmd, 'findmnt');
    assert.deepEqual(args, ['-n', '-P', '-o', 'UUID,FSTYPE', '-T', repo]);
    return 'UUID="48978059-b64e-4b83-8f1c-c4a17eba732d" FSTYPE="ext4"\n';
  };
  const ext4Id = resolveLinuxVolumeUuid(repo, 66306n, { execSyncFn: fakeExt4Exec, cache: ext4Cache, now: () => nowMs });
  assert.equal(ext4Id, '48978059-B64E-4B83-8F1C-C4A17EBA732D');
  assert.equal(ext4Calls, 1);
  nowMs += 5000;
  assert.equal(resolveLinuxVolumeUuid(repo, 66306n, { execSyncFn: fakeExt4Exec, cache: ext4Cache, now: () => nowMs }), ext4Id);
  assert.equal(ext4Calls, 1);
  nowMs += 35000;
  failExt4 = true;
  assert.equal(resolveLinuxVolumeUuid(repo, 66306n, { execSyncFn: fakeExt4Exec, cache: ext4Cache, now: () => nowMs }), ext4Id);
  assert.equal(ext4Calls, 2);

  // btrfs: combines UUID + f_fsid to disambiguate subvolumes, retains cache if stat fails after TTL
  const btrfsCache = new Map();
  let btrfsNow = 2000;
  let failStat = false;
  const fakeBtrfsExec = subFsid => (cmd, args) => {
    if (cmd === 'findmnt') return 'UUID="4761bbd9-566c-4555-938b-d11c2a583dc2" FSTYPE="btrfs"\n';
    if (cmd === 'stat') {
      assert.deepEqual(args, ['-f', '-c', '%i %T', repo]);
      if (failStat) throw Error('stat transient failure');
      return `${subFsid} btrfs\n`;
    }
    throw Error('unexpected cmd ' + cmd);
  };
  const subVol1 = resolveLinuxVolumeUuid(repo, 54n, { execSyncFn: fakeBtrfsExec('d4ea6ac57c347892'), cache: btrfsCache, now: () => btrfsNow });
  const subVol2 = resolveLinuxVolumeUuid(repo, 56n, { execSyncFn: fakeBtrfsExec('d4ea6ac57c347997'), cache: btrfsCache, now: () => btrfsNow });
  assert.equal(subVol1, '4761BBD9-566C-4555-938B-D11C2A583DC2-D4EA6AC57C347892');
  assert.equal(subVol2, '4761BBD9-566C-4555-938B-D11C2A583DC2-D4EA6AC57C347997');
  assert.notEqual(subVol1, subVol2);
  btrfsNow += 35000;
  failStat = true;
  assert.equal(resolveLinuxVolumeUuid(repo, 56n, { execSyncFn: fakeBtrfsExec('d4ea6ac57c347997'), cache: btrfsCache, now: () => btrfsNow }), subVol2);

  // btrfs/ext4 fallback to FSID-<FSID> when findmnt has no UUID or is unavailable
  assert.equal(
    resolveLinuxVolumeUuid(repo, 57n, {
      cache: new Map(),
      execSyncFn: cmd => (cmd === 'findmnt' ? 'UUID="" FSTYPE="btrfs"\n' : 'd4ea6ac57c347997 btrfs\n'),
    }),
    'FSID-D4EA6AC57C347997',
  );
  assert.equal(
    resolveLinuxVolumeUuid(repo, 58n, {
      cache: new Map(),
      execSyncFn: cmd => {
        if (cmd === 'findmnt') throw Error('ENOENT');
        return 'f8448bc7ae38f4c8 ext2/ext3\n';
      },
    }),
    'FSID-F8448BC7AE38F4C8',
  );

  // fuseblk/NTFS uses UUID even when f_fsid is 0
  assert.equal(
    resolveLinuxVolumeUuid(repo, 59n, {
      cache: new Map(),
      execSyncFn: cmd => {
        assert.equal(cmd, 'findmnt');
        return 'UUID="BCC618F1C618ADA0" FSTYPE="fuseblk"\n';
      },
    }),
    'BCC618F1C618ADA0',
  );

  // tmpfs is ephemeral and must return null so identifyLinuxRoot falls back to st.dev:st.ino
  assert.equal(
    resolveLinuxVolumeUuid(repo, 60n, {
      cache: new Map(),
      execSyncFn: () => 'UUID="" FSTYPE="tmpfs"\n',
    }),
    null,
  );
  assert.equal(
    resolveLinuxVolumeUuid(repo, 61n, {
      cache: new Map(),
      execSyncFn: cmd => {
        if (cmd === 'findmnt') throw Error('ENOENT');
        return '87191697523c5559 tmpfs\n';
      },
    }),
    null,
  );
  const linuxFallbackId = identifyLinuxRoot(repo, { platform: 'linux', resolveVolumeUuid: () => null });
  assert.equal(linuxFallbackId, `${st.dev.toString()}:${st.ino.toString()}`);

  // Migration rules accept Linux vol:<UUID>-<FSID>:<ino> and vol:FSID-<FSID>:<ino>
  const btrfsRootId = `vol:${subVol2}:${st.ino.toString()}`;
  const fsidRootId = `vol:FSID-D4EA6AC57C347997:${st.ino.toString()}`;
  assert.equal(canMigrateLegacyRootIdentity(`55:${st.ino.toString()}`, btrfsRootId), true);
  assert.equal(canMigrateLegacyRootIdentity(`55:${st.ino.toString()}`, fsidRootId), true);
  assert.equal(canMigrateLegacyRootIdentity(`55:${(st.ino + 1n).toString()}`, btrfsRootId), false);
  assert.equal(canMigrateLegacyRootIdentity(`vol:OTHER-UUID:${st.ino.toString()}`, btrfsRootId), false);
});

test('LinuxClient auto-migrates legacy Linux Btrfs st.dev:st.ino records after reboot and executes tools via real Linux identifyRoot', async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'anywhere-linux-migrate-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, 'data');
  const defaultProj = join(root, 'project');
  const userRepo = join(dir, 'my-btrfs-repo');
  const replacedRepo = join(dir, 'replaced-repo');
  const stateDir = join(root, 'state');
  mkdirSync(defaultProj, { recursive: true });
  mkdirSync(userRepo, { recursive: true });
  mkdirSync(replacedRepo, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(userRepo, 'README.md'), 'hello linux\n');
  const { certPath } = makeCert(dir);

  const defaultIno = statSync(defaultProj, { bigint: true }).ino.toString();
  const userIno = statSync(userRepo, { bigint: true }).ino.toString();
  const replacedWrongIno = (statSync(replacedRepo, { bigint: true }).ino + 99999n).toString();
  const secret = 'b'.repeat(64);
  const localDefaultId = randomUUID();
  const localUserId = randomUUID();
  const localReplacedId = randomUUID();
  const instFile = join(stateDir, 'installation.json');
  writeFileSync(instFile, JSON.stringify({
    secret,
    projects: [
      { path: defaultProj, inode: `55:${defaultIno}`, localId: localDefaultId },
      { path: userRepo, inode: `55:${userIno}`, localId: localUserId, label: 'my-btrfs-repo' },
      { path: replacedRepo, inode: `55:${replacedWrongIno}`, localId: localReplacedId, label: 'replaced-repo' },
    ],
  }), { mode: 0o600 });

  // Part A: real LinuxClient with default linuxWorkspace() (exercises real identifyLinuxRoot on this host)
  const expectedRealDefault = identifyLinuxRoot(defaultProj);
  const expectedRealUser = identifyLinuxRoot(userRepo);
  assert.match(expectedRealUser, /^vol:[A-Za-z0-9-]+:\d+$/);

  const client = new LinuxClient(
    { name: 'Linux Real Test', url: 'https://mesh.example.com', ca: certPath, stateDir, projects: [{ label: 'Linux 本地项目', path: defaultProj }] },
    linuxWorkspace(),
    { peer: { child: null, stop: async () => {} }, privatePaths: [root] },
  );
  t.after(async () => { await client.disconnect(false); });

  const deviceId = randomUUID();
  const wsDefaultId = randomUUID();
  const wsUserId = randomUUID();
  const wsReplacedId = randomUUID();
  const signed = {
    token: 'tok-test',
    deviceId,
    user: { id: 8, username: 'xingxing' },
    projects: [
      { id: wsDefaultId, deviceId, localId: localDefaultId, label: 'Linux 本地项目', mode: 'revoked', ready: false },
      { id: wsUserId, deviceId, localId: localUserId, label: 'my-btrfs-repo', mode: 'execute', ready: false },
      { id: wsReplacedId, deviceId, localId: localReplacedId, label: 'replaced-repo', mode: 'execute', ready: false },
    ],
  };
  client.signed = signed;
  client.attachProjects(signed, false);
  client.setMode(client.local(wsUserId), 'execute');

  const view = client.localState({ deviceId, projects: signed.projects.map(p => ({ ...p })) });
  const vDefault = view.projects.find(p => p.id === wsDefaultId);
  const vUser = view.projects.find(p => p.id === wsUserId);
  const vReplaced = view.projects.find(p => p.id === wsReplacedId);

  assert.equal(Boolean(vDefault.localUnavailable), false);
  assert.equal(Boolean(vUser.localUnavailable), false);
  assert.equal(vUser.localMode, 'execute');
  assert.equal(vReplaced.localUnavailable, true);
  assert.equal(vReplaced.ready, false);

  const saved = JSON.parse(readFileSync(instFile, 'utf8'));
  assert.equal(saved.secret, secret);
  assert.equal(saved.projects.find(p => p.localId === localDefaultId).inode, expectedRealDefault);
  assert.equal(saved.projects.find(p => p.localId === localUserId).inode, expectedRealUser);
  assert.equal(saved.projects.find(p => p.localId === localReplacedId).inode, `55:${replacedWrongIno}`);

  // End-to-end tool read passes assertRoot with the migrated identity
  const userLocal = client.local(wsUserId);
  assert.equal(userLocal.available, true);
  const launchOp = userLocal.agent.launcher({
    request: { kind: 'dc.tool', args: { tool: 'read_file', arguments: { path: 'README.md' } } },
  }, userLocal.agent.grant);
  assert.equal(launchOp.mutates, false);
  const readRes = await launchOp.read();
  assert.match(readRes.response.content[0].text, /hello linux/);

  await assert.rejects(client.registerWorkspace(replacedRepo), /WORKSPACE_ROOT_CHANGED/);

  // Part B: explicit Btrfs UUID+FSID migration check independent of host tmpdir() filesystem
  const btrfsStateDir = join(dir, 'btrfs-state');
  mkdirSync(btrfsStateDir, { recursive: true });
  writeFileSync(join(btrfsStateDir, 'installation.json'), JSON.stringify({
    secret,
    projects: [
      { path: defaultProj, inode: `55:${defaultIno}`, localId: localDefaultId },
      { path: userRepo, inode: `55:${userIno}`, localId: localUserId, label: 'my-btrfs-repo' },
    ],
  }), { mode: 0o600 });
  const btrfsVolId = '4761BBD9-566C-4555-938B-D11C2A583DC2-D4EA6AC57C347997';
  const btrfsIdentify = p => identifyLinuxRoot(p, { platform: 'linux', resolveVolumeUuid: () => btrfsVolId });
  const btrfsClient = new LinuxClient(
    { name: 'Linux Btrfs Mock', url: 'https://mesh.example.com', ca: certPath, stateDir: btrfsStateDir, projects: [{ label: 'Linux 本地项目', path: defaultProj }] },
    { ...linuxWorkspace(), identifyRoot: btrfsIdentify, canMigrateRoot: canMigrateLegacyRootIdentity },
    { peer: { child: null, stop: async () => {} }, privatePaths: [root] },
  );
  t.after(async () => { await btrfsClient.disconnect(false); });
  btrfsClient.signed = signed;
  btrfsClient.attachProjects(signed, false);
  const btrfsSaved = JSON.parse(readFileSync(join(btrfsStateDir, 'installation.json'), 'utf8'));
  assert.equal(btrfsSaved.projects.find(p => p.localId === localDefaultId).inode, `vol:${btrfsVolId}:${defaultIno}`);
  assert.equal(btrfsSaved.projects.find(p => p.localId === localUserId).inode, `vol:${btrfsVolId}:${userIno}`);
});
