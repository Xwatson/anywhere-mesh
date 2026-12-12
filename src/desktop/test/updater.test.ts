import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { stripTypeScriptTypes } from 'node:module';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_UPDATE_PUBLIC_KEY,
  applyBundleUpdate,
  canonicalManifestBytes,
  compareVersions,
  createTarGz,
  downloadVerified,
  extractTarGzStrict,
  fetchManifest,
  isValidSemver,
  loadUpdateState,
  readInstalledMeta,
  resolveSafeArtifactUrl,
  rollbackBundleUpdate,
  saveUpdateState,
  selectUpdateArtifact,
  signManifest,
  verifyManifestSignature,
} from '../updater-core.ts';
import updaterMod from '../updater.cjs';
import deviceContract from '../../account-devices/contract.cjs';

const { DesktopUpdater, checkStartupRollbackSync } = updaterMod;
const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '../../..');
const labRoot = existsSync(resolve(repoRoot, '../images/ws-8.22.0.tgz')) ? resolve(repoRoot, '..') : resolve(repoRoot, '../..');

function makeKeyPair() {
  return generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
}

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

test('semver parsing & comparison handles release and prerelease versions', () => {
  assert.equal(isValidSemver('0.4.14'), true);
  assert.equal(isValidSemver('1.2.3-rc.1'), true);
  assert.equal(isValidSemver('v0.4.14'), false);
  assert.equal(isValidSemver('0.4'), false);
  assert.equal(compareVersions('0.4.15', '0.4.14'), 1);
  assert.equal(compareVersions('0.4.14', '0.4.14'), 0);
  assert.equal(compareVersions('0.4.14', '0.5.0'), -1);
  assert.equal(compareVersions('0.5.0-beta.1', '0.5.0'), -1);
  assert.equal(compareVersions('0.5.0-beta.2', '0.5.0-beta.10'), -1);
  assert.throws(() => compareVersions('bad', '0.4.14'), /INVALID_SEMVER/);
});

test('Ed25519 manifest signing verifies canonical payload and rejects tampering', () => {
  const { publicKey, privateKey } = makeKeyPair();
  const base = {
    schemaVersion: 1,
    channel: 'stable',
    version: '0.4.15',
    publishedAt: '2026-11-25T12:00:00Z',
    notes: '### 新增\n- 自动更新',
    targets: {
      'linux-x64': {
        bundle: {
          url: '/updates/anywhere-mesh-app-0.4.15-linux-x64.tar.gz',
          sha256: 'a'.repeat(64),
          size: 12345,
          runtimeAbi: 'e45.3.3-n24.21.0-et2.6.4-lin',
        },
      },
    },
  };
  const signed = signManifest(base, privateKey);
  assert.equal(verifyManifestSignature(signed, publicKey), true);

  // Reordered keys still produce identical canonical bytes and verify cleanly
  const reordered = {
    signature: signed.signature,
    targets: signed.targets,
    notes: signed.notes,
    publishedAt: signed.publishedAt,
    version: signed.version,
    channel: signed.channel,
    schemaVersion: signed.schemaVersion,
  };
  assert.deepEqual(canonicalManifestBytes(signed), canonicalManifestBytes(reordered));
  assert.equal(verifyManifestSignature(reordered, publicKey), true);

  // Tampering any field or using another key fails verification
  assert.equal(verifyManifestSignature({ ...signed, version: '0.4.16' }, publicKey), false);
  assert.equal(verifyManifestSignature({ ...signed, notes: 'tampered' }, publicKey), false);
  const other = makeKeyPair();
  assert.equal(verifyManifestSignature(signed, other.publicKey), false);
  assert.equal(verifyManifestSignature({ ...signed, signature: 'not-valid' }, publicKey), false);
});

test('selectUpdateArtifact chooses bundle on matching runtimeAbi, falls back to full, and enforces anti-loop', () => {
  const manifest = {
    schemaVersion: 1,
    channel: 'stable',
    version: '0.4.15',
    notes: 'notes',
    targets: {
      'win32-x64': {
        bundle: {
          url: '/updates/app.tar.gz',
          sha256: 'a'.repeat(64),
          size: 300000,
          runtimeAbi: 'abi-v1',
        },
        full: {
          url: '/updates/Setup.exe',
          sha256: 'b'.repeat(64),
          size: 200000000,
          kind: 'nsis',
        },
      },
    },
  };

  // Up to date
  const same = selectUpdateArtifact(manifest, { currentVersion: '0.4.15', platformKey: 'win32-x64', runtimeAbi: 'abi-v1' });
  assert.equal(same.available, false);
  assert.equal(same.upToDate, true);

  // Matching ABI -> lightweight bundle
  const fast = selectUpdateArtifact(manifest, { currentVersion: '0.4.14', platformKey: 'win32-x64', runtimeAbi: 'abi-v1' });
  assert.equal(fast.available, true);
  assert.equal(fast.mode, 'bundle');
  assert.equal(fast.artifact.size, 300000);
  assert.equal(fast.blockedByFailure, false);

  // Changed ABI -> full installer fallback
  const full = selectUpdateArtifact(manifest, { currentVersion: '0.4.14', platformKey: 'win32-x64', runtimeAbi: 'abi-old' });
  assert.equal(full.available, true);
  assert.equal(full.mode, 'full');
  assert.equal(full.kind, 'nsis');

  // Repeated failures trigger anti-loop block
  const blocked = selectUpdateArtifact(manifest, {
    currentVersion: '0.4.14',
    platformKey: 'win32-x64',
    runtimeAbi: 'abi-v1',
    failedVersions: { '0.4.15': { count: 2, reason: 'NEW_VERSION_STARTUP_FAILED' } },
  });
  assert.equal(blocked.available, true);
  assert.equal(blocked.blockedByFailure, true);

  // Origin / scheme safety
  assert.equal(resolveSafeArtifactUrl('https://mesh.example.com', '/updates/a.tar.gz').href, 'https://mesh.example.com/updates/a.tar.gz');
  assert.throws(() => resolveSafeArtifactUrl('https://mesh.example.com', 'https://evil.example/a.tar.gz'), /UNTRUSTED_UPDATE_ORIGIN/);
  assert.throws(() => resolveSafeArtifactUrl('http://mesh.example.com', '/updates/a.tar.gz'), /INSECURE_UPDATE_URL/);
});

test('extractTarGzStrict extracts valid entries (including PAX long paths) and blocks traversal & symlinks', t => {
  const dir = mkdtempSync(join(tmpdir(), 'anywhere-tar-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const longPath = 'src/' + 'nested-directory/'.repeat(7) + 'module.mjs';
  const okTar = createTarGz([
    { name: 'package.json', content: '{"version":"0.4.15"}\n', mode: 0o644 },
    { name: longPath, content: 'export const ok = true;\n', mode: 0o755 },
  ]);
  const res = extractTarGzStrict(okTar, join(dir, 'ok'));
  assert.equal(res.fileCount, 2);
  assert.equal(readFileSync(join(dir, 'ok', longPath), 'utf8'), 'export const ok = true;\n');

  // Path traversal rejected
  const evilTraversal = createTarGz([{ name: '../escape.txt', content: 'pwned' }]);
  assert.throws(() => extractTarGzStrict(evilTraversal, join(dir, 'evil1')), /UNSAFE_ARCHIVE_PATH/);

  // Absolute path rejected
  const evilAbs = createTarGz([{ name: '/etc/passwd', content: 'pwned' }]);
  assert.throws(() => extractTarGzStrict(evilAbs, join(dir, 'evil2')), /UNSAFE_ARCHIVE_PATH/);

  // Backslash rejected
  const evilSlash = createTarGz([{ name: 'a\\..\\b.txt', content: 'pwned' }]);
  assert.throws(() => extractTarGzStrict(evilSlash, join(dir, 'evil3')), /UNSAFE_ARCHIVE_PATH/);

  // Symlink rejected
  const evilSymlink = createTarGz([{ name: 'link', content: '', type: '2' }]);
  assert.throws(() => extractTarGzStrict(evilSymlink, join(dir, 'evil4')), /UNSUPPORTED_ARCHIVE_ENTRY_TYPE/);
});

test('IPC contract strictly validates update routes and rejects URLs/paths/arbitrary fields', () => {
  for (const m of ['updateStatus', 'updateCheck', 'updateDownload', 'updateCancel', 'updateInstall', 'updateSettings']) {
    assert.doesNotThrow(() => deviceContract.validate(m, {}));
  }
  assert.doesNotThrow(() => deviceContract.validate('updateCheck', { manual: true }));
  assert.doesNotThrow(() => deviceContract.validate('updateInstall', { relaunch: false }));
  assert.doesNotThrow(() => deviceContract.validate('updateSettings', { autoCheck: true, autoDownload: false, installOnQuit: true }));
  assert.doesNotThrow(() => deviceContract.validate('updateDismiss', { version: '0.4.15' }));

  // Must reject any renderer-supplied URL, path, or invalid types
  assert.throws(() => deviceContract.validate('updateCheck', { url: 'https://evil.com' }), /INVALID_FIELDS/);
  assert.throws(() => deviceContract.validate('updateDownload', { path: '/tmp/x' }), /INVALID_FIELDS/);
  assert.throws(() => deviceContract.validate('updateInstall', { relaunch: 'yes' }), /INVALID_FIELDS/);
  assert.throws(() => deviceContract.validate('updateDismiss', { version: '../etc' }), /INVALID_FIELDS/);
});

test('end-to-end DesktopUpdater, apply-update.mjs, helper preservation, boot health and startup rollback', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'anywhere-upd-e2e-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const { publicKey, privateKey } = makeKeyPair();
  const dataRoot = join(dir, 'data');
  const appDir = join(dir, 'resources', 'app');
  mkdirSync(join(appDir, 'src/desktop'), { recursive: true });
  mkdirSync(join(appDir, 'src/account-devices/windows'), { recursive: true });

  // Installed v0.4.14 with simulated Windows native helper to verify preservation
  const runtimeAbi = 'e45.3.3-n24.21.0-et2.6.4-test';
  writeFileSync(join(appDir, 'package.json'), JSON.stringify({ name: 'anywhere-mesh', version: '0.4.14', runtimeAbi, main: 'src/desktop/main.cjs' }));
  writeFileSync(join(appDir, 'src/desktop/main.cjs'), '// v0.4.14\n');
  writeFileSync(join(appDir, 'src/account-devices/windows/PeerHost.exe'), 'MZ-OLD-HELPER');

  // Build signed v0.4.15 bundle
  const bundleGz = createTarGz([
    { name: 'package.json', content: JSON.stringify({ name: 'anywhere-mesh', version: '0.4.15', runtimeAbi, main: 'src/desktop/main.cjs' }) },
    { name: 'src/desktop/main.cjs', content: '// v0.4.15 upgraded!\n' },
  ]);
  const bundleHash = sha256(bundleGz);
  const platformKey = `${process.platform}-${process.arch}`;
  const signedManifest = signManifest({
    schemaVersion: 1,
    channel: 'stable',
    version: '0.4.15',
    publishedAt: '2026-11-25T12:00:00Z',
    notes: '### 新功能\n- 极速热更新',
    targets: {
      [platformKey]: {
        bundle: {
          url: '/updates/anywhere-mesh-app-0.4.15.tar.gz',
          sha256: bundleHash,
          size: bundleGz.length,
          runtimeAbi,
        },
      },
    },
  }, privateKey);

  // Spin up local HTTP update server
  const server = http.createServer((req, res) => {
    if (req.url === '/updates/manifest.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(signedManifest));
      return;
    }
    if (req.url === '/updates/anywhere-mesh-app-0.4.15.tar.gz') {
      res.writeHead(200, { 'Content-Type': 'application/gzip', 'Content-Length': String(bundleGz.length) });
      res.end(bundleGz);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  t.after(() => server.close());
  const baseUrl = `http://127.0.0.1:${(server.address() as any).port}`;

  // Test direct fetchManifest + downloadVerified + checksum mismatch rejection
  const fetched = await fetchManifest(baseUrl, { publicKeyPem: publicKey, allowHttpLocalhost: true });
  assert.equal(fetched.version, '0.4.15');
  await assert.rejects(
    downloadVerified(`${baseUrl}/updates/anywhere-mesh-app-0.4.15.tar.gz`, join(dir, 'bad.tar.gz'), {
      expectedSha256: '0'.repeat(64),
      expectedSize: bundleGz.length,
      allowHttpLocalhost: true,
    }),
    /UPDATE_CHECKSUM_MISMATCH/,
  );

  // Run DesktopUpdater check -> auto-download -> ready
  const states: any[] = [];
  let quitRequested = false;
  const updater = new DesktopUpdater({
    dataRoot,
    appDir,
    nodeBin: process.execPath,
    relaunchExe: process.execPath,
    canInstall: true,
    updateBaseUrl: baseUrl,
    publicKeyPem: publicKey,
    allowHttpLocalhost: true,
    onStateChange: s => states.push(s.status),
    requestQuit: () => { quitRequested = true; },
  });
  await updater.init();
  await updater.check({ manual: true });
  // Wait for background auto-download to reach 'ready'
  for (let i = 0; i < 40 && (updater.status as string) !== 'ready'; i++) {
    await new Promise(r => setTimeout(r, 50));
  }
  assert.equal(updater.status, 'ready');
  assert.equal((updater.snapshot() as any).update.version, '0.4.15');
  assert.equal((updater.snapshot() as any).update.mode, 'bundle');

  // Apply bundle directly via applyBundleUpdate preserving PeerHost.exe
  const pendingPath = updater.persisted.pendingInstall.filePath;
  await applyBundleUpdate({
    archivePath: pendingPath,
    expectedSha256: bundleHash,
    targetVersion: '0.4.15',
    appDir,
    backupDir: appDir + '.prev',
    preserveRelPaths: ['src/account-devices/windows/PeerHost.exe'],
  });
  assert.equal(readInstalledMeta(appDir).version, '0.4.15');
  assert.equal(readFileSync(join(appDir, 'src/desktop/main.cjs'), 'utf8'), '// v0.4.15 upgraded!\n');
  assert.equal(readFileSync(join(appDir, 'src/account-devices/windows/PeerHost.exe'), 'utf8'), 'MZ-OLD-HELPER');
  assert.equal(existsSync(appDir + '.prev'), true);

  // Test startup rollback guard if new version crashes on first boot
  const stateFile = join(dataRoot, 'updates', 'state.json');
  const st = loadUpdateState(stateFile);
  st.appliedAttempt = {
    fromVersion: '0.4.14',
    toVersion: '0.4.15',
    mode: 'bundle',
    appDir,
    backupDir: appDir + '.prev',
    appliedAt: Date.now(),
    bootCount: 0,
  };
  saveUpdateState(stateFile, st);

  // Boot 1: increments bootCount to 1, does not roll back yet
  const boot1 = checkStartupRollbackSync({ dataRoot, appDir, currentVersion: '0.4.15' });
  assert.equal(boot1.rolledBack, false);
  assert.equal(loadUpdateState(stateFile).appliedAttempt.bootCount, 1);

  // Simulate crash before markBootHealthy -> Boot 2 triggers automatic rollback to 0.4.14!
  const boot2 = checkStartupRollbackSync({ dataRoot, appDir, currentVersion: '0.4.15' });
  assert.equal(boot2.rolledBack, true);
  assert.equal(boot2.failedVersion, '0.4.15');
  assert.equal(readInstalledMeta(appDir).version, '0.4.14');
  const afterRollback = loadUpdateState(stateFile);
  assert.equal(afterRollback.failedVersions['0.4.15'].count >= 2, true);
  assert.equal(afterRollback.lastRollback.version, '0.4.15');

  // Verify healthy boot flow cleans backup and exposes justUpdatedFrom
  await applyBundleUpdate({
    archivePath: pendingPath,
    expectedSha256: bundleHash,
    targetVersion: '0.4.15',
    appDir,
    backupDir: appDir + '.prev',
    preserveRelPaths: ['src/account-devices/windows/PeerHost.exe'],
  });
  const stHealthy = loadUpdateState(stateFile);
  stHealthy.appliedAttempt = {
    fromVersion: '0.4.14',
    toVersion: '0.4.15',
    mode: 'bundle',
    appDir,
    backupDir: appDir + '.prev',
    appliedAt: Date.now(),
    bootCount: 1,
  };
  saveUpdateState(stateFile, stHealthy);

  const updater2 = new DesktopUpdater({
    dataRoot,
    appDir,
    nodeBin: process.execPath,
    relaunchExe: process.execPath,
    canInstall: true,
    updateBaseUrl: baseUrl,
    publicKeyPem: publicKey,
    allowHttpLocalhost: true,
  });
  await updater2.init();
  updater2.markBootHealthy();
  assert.equal(existsSync(appDir + '.prev'), false);
  assert.equal(updater2.snapshot().justUpdatedFrom, '0.4.14');
  assert.equal(loadUpdateState(stateFile).appliedAttempt, null);

  // Test standalone apply-update.mjs subprocess with exited PID
  const subDir = mkdtempSync(join(tmpdir(), 'anywhere-apply-sub-'));
  t.after(() => rmSync(subDir, { recursive: true, force: true }));
  const subApp = join(subDir, 'app');
  mkdirSync(join(subApp, 'src/desktop'), { recursive: true });
  writeFileSync(join(subApp, 'package.json'), JSON.stringify({ name: 'anywhere-mesh', version: '0.4.14', runtimeAbi, main: 'src/desktop/main.cjs' }));
  writeFileSync(join(subApp, 'src/desktop/main.cjs'), '// old\n');
  const subState = join(subDir, 'updates', 'state.json');
  const subJob = join(subDir, 'job.json');
  writeFileSync(subJob, JSON.stringify({
    mode: 'bundle',
    kind: 'app-bundle',
    fromVersion: '0.4.14',
    targetVersion: '0.4.15',
    archivePath: pendingPath,
    sha256: bundleHash,
    appDir: subApp,
    backupDir: subApp + '.prev',
    stateFile: subState,
    relaunch: false,
    waitPids: [],
  }));
  const applyScript = existsSync(resolve(__dirname, '../apply-update.mjs'))
    ? resolve(__dirname, '../apply-update.mjs')
    : resolve(__dirname, '../apply-update.ts');
  execFileSync(process.execPath, [applyScript, subJob], { stdio: 'pipe', timeout: 15000 });
  assert.equal(readInstalledMeta(subApp).version, '0.4.15');
  assert.equal(existsSync(subJob), false);
  assert.equal(loadUpdateState(subState).appliedAttempt.toVersion, '0.4.15');

  // Verify rollback helper standalone
  assert.equal(rollbackBundleUpdate({ appDir: subApp, backupDir: subApp + '.prev' }), true);
  assert.equal(readInstalledMeta(subApp).version, '0.4.14');

  updater.dispose();
  updater2.dispose();
  assert.equal(quitRequested, false);
});

test('cross-language publish-update.py generates signed manifest verifiable by built-in public key and strict tar extractor', t => {
  const wsArchive = join(labRoot, 'images/ws-8.22.0.tgz');
  const dcArchive = join(labRoot, 'images/desktop-commander-0.3.3.tgz');
  const signingKey = join(labRoot, 'secrets/update-signing.pem');
  if (!existsSync(wsArchive) || !existsSync(dcArchive) || !existsSync(signingKey)) {
    t.skip('Pinned lab archives or signing key not present');
    return;
  }

  const outDir = mkdtempSync(join(tmpdir(), 'anywhere-pub-'));
  t.after(() => rmSync(outDir, { recursive: true, force: true }));

  const pubScript = join(repoRoot, 'src/account-devices/wan/publish-update.py');
  execFileSync('python3', [
    pubScript,
    '--ws', wsArchive,
    '--dc', dcArchive,
    '--signing-key', signingKey,
    '--output-dir', outDir,
    '--notes', '### 测试发版\n- 自动更新跨语言验签',
  ], { stdio: 'pipe', timeout: 60000, env: { ...process.env, NODE_BIN: process.execPath } });

  const manifest = JSON.parse(readFileSync(join(outDir, 'manifest.json'), 'utf8'));
  assert.equal(verifyManifestSignature(manifest, DEFAULT_UPDATE_PUBLIC_KEY), true);

  for (const key of ['win32-x64', 'linux-x64', 'darwin-arm64', 'darwin-x64']) {
    const bundle = manifest.targets[key].bundle;
    const filename = bundle.url.split('/').pop();
    const archiveBytes = readFileSync(join(outDir, filename));
    assert.equal(archiveBytes.length, bundle.size);
    assert.equal(sha256(archiveBytes), bundle.sha256);

    const extractDest = join(outDir, 'extracted-' + key);
    const extracted = extractTarGzStrict(archiveBytes, extractDest);
    assert.ok(extracted.fileCount > 25);
    const meta = readInstalledMeta(extractDest);
    assert.equal(meta.version, manifest.version);
    assert.equal(meta.runtimeAbi, bundle.runtimeAbi);
    assert.equal(existsSync(join(extractDest, 'src/desktop/main.cjs')), true);
    assert.equal(existsSync(join(extractDest, 'src/desktop/updater.cjs')), true);
    assert.equal(existsSync(join(extractDest, 'src/desktop/updater-core.mjs')), true);
    assert.equal(existsSync(join(extractDest, 'src/desktop/apply-update.mjs')), true);
  }
});

test('linux-agent.mjs --check-update verifies signed manifest and prints update info', async t => {
  const { publicKey, privateKey } = makeKeyPair();
  const platformKey = `${process.platform}-${process.arch}`;
  const signedManifest = signManifest({
    schemaVersion: 1,
    channel: 'stable',
    version: '9.9.9',
    publishedAt: '2026-11-25T12:00:00Z',
    notes: '- CLI 自动更新测试条目',
    targets: {
      [platformKey]: {
        full: {
          url: '/updates/AnywhereMesh-9.9.9-linux-x64.tar.gz',
          sha256: 'c'.repeat(64),
          size: 4096,
          kind: 'linux-tar',
        },
      },
    },
  }, privateKey);

  const server = http.createServer((req, res) => {
    if (req.url === '/updates/manifest.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(signedManifest));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  t.after(() => server.close());
  const baseUrl = `http://127.0.0.1:${(server.address() as any).port}`;

  const agentPath = existsSync(join(repoRoot, 'src/account-devices/linux-agent.mjs'))
    ? join(repoRoot, 'src/account-devices/linux-agent.mjs')
    : join(repoRoot, 'src/account-devices/linux-agent.ts');
  const out = await new Promise((resolveOut, rejectOut) => {
    const child = spawn(process.execPath, [agentPath, '--check-update', '--update-url', baseUrl], {
      env: {
        ...process.env,
        ANYWHERE_MESH_UPDATE_PUBKEY: publicKey,
        ANYWHERE_MESH_UPDATE_ALLOW_HTTP: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', d => { stdout += d.toString('utf8'); });
    child.stderr.on('data', d => { stderr += d.toString('utf8'); });
    child.once('error', rejectOut);
    child.once('close', code => {
      if (code !== 0) rejectOut(Error(`exit ${code}: ${stderr}`));
      else resolveOut(stdout);
    });
  });
  assert.match(String(out), /Update available:.*-> v9\.9\.9/);
  assert.match(String(out), /CLI 自动更新测试条目/);
});

test('server-config normalizes & persists serverUrl, contract validates login.serverUrl, and updater follows dynamic serverUrl', async t => {
  const { loadSavedServerUrl, normalizeServerUrl, saveServerUrl } = await import('../../account-devices/server-config.ts');
  assert.equal(normalizeServerUrl('mesh.example.com'), 'https://mesh.example.com');
  assert.equal(normalizeServerUrl('https://mesh.example.com:8443/'), 'https://mesh.example.com:8443');
  assert.throws(() => normalizeServerUrl('http://mesh.example.com'), /INVALID_SERVER_URL/);
  assert.throws(() => normalizeServerUrl('https://user:pass@mesh.example.com'), /INVALID_SERVER_URL/);
  assert.throws(() => normalizeServerUrl('https://mesh.example.com/subpath'), /INVALID_SERVER_URL/);
  assert.throws(() => normalizeServerUrl(''), /INVALID_SERVER_URL/);

  const dir = mkdtempSync(join(tmpdir(), 'anywhere-srvcfg-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(loadSavedServerUrl(dir), null);
  saveServerUrl(dir, 'mesh.example.com');
  assert.equal(loadSavedServerUrl(dir), 'https://mesh.example.com');

  // Contract validates optional login.serverUrl strictly
  assert.doesNotThrow(() => deviceContract.validate('login', { username: 'alice', password: 'secret-password', serverUrl: 'mesh.example.com' }));
  assert.doesNotThrow(() => deviceContract.validate('login', { username: 'alice', password: 'secret-password', serverUrl: 'https://mesh.example.com:8443' }));
  assert.throws(() => deviceContract.validate('login', { username: 'alice', password: 'secret-password', serverUrl: 'http://mesh.example.com' }), /INVALID_SERVER_URL/);
  assert.throws(() => deviceContract.validate('login', { username: 'alice', password: 'secret-password', serverUrl: 'https://mesh.example.com/api' }), /INVALID_SERVER_URL/);

  // DesktopUpdater without configured serverUrl stays quiet in background and reports UPDATE_SERVER_UNCONFIGURED on manual check
  const appDir = join(dir, 'app');
  mkdirSync(appDir, { recursive: true });
  writeFileSync(join(appDir, 'package.json'), JSON.stringify({ name: 'anywhere-mesh', version: '0.4.14', main: 'src/desktop/main.cjs' }));
  const emptyData = join(dir, 'empty-data');
  const updater = new DesktopUpdater({
    dataRoot: emptyData,
    appDir,
    nodeBin: process.execPath,
    relaunchExe: process.execPath,
    canInstall: false,
  });
  await updater.init();
  assert.equal(updater.updateBaseUrl, null);
  const bg = await updater.check({ manual: false });
  assert.equal(bg.status, 'idle');
  const man = await updater.check({ manual: true });
  assert.equal(man.status, 'error');
  assert.equal(man.error, 'UPDATE_SERVER_UNCONFIGURED');

  // Calling setBaseUrl dynamically updates the updater origin
  updater.setBaseUrl('https://selfhosted.example.com/');
  assert.equal(updater.updateBaseUrl, 'https://selfhosted.example.com');
  updater.dispose();
});

test('macOS updater targets darwin-arm64/x64, places backup & runner node outside .app, and supports macos-zip full fallback', async t => {
  const { publicKey, privateKey } = makeKeyPair();
  const runtimeAbi = 'e45.3.3-n24.21.0-et2.6.4-mac';
  const bundleBytes = createTarGz([
    { name: 'package.json', content: JSON.stringify({ name: 'anywhere-mesh', version: '0.5.6', runtimeAbi, main: 'src/desktop/main.cjs' }) + '\n' },
    { name: 'src/desktop/main.cjs', content: '// mac v0.5.6\n' },
  ]);
  const bundleSha = sha256(bundleBytes);
  const signedManifest = signManifest({
    schemaVersion: 1,
    channel: 'stable',
    version: '0.5.6',
    publishedAt: '2026-11-28T10:00:00Z',
    notes: 'macOS auto-update',
    targets: {
      'darwin-arm64': {
        bundle: { url: '/updates/app-darwin.tar.gz', sha256: bundleSha, size: bundleBytes.length, runtimeAbi },
        full: { url: '/updates/AnywhereMesh-0.5.6-macos-arm64.zip', sha256: 'd'.repeat(64), size: 168000000, kind: 'macos-zip' },
      },
      'darwin-x64': {
        bundle: { url: '/updates/app-darwin.tar.gz', sha256: bundleSha, size: bundleBytes.length, runtimeAbi },
      },
    },
  }, privateKey);
  assert.equal(verifyManifestSignature(signedManifest, publicKey), true);

  // ABI match -> bundle; ABI mismatch -> macos-zip full
  const macFast = selectUpdateArtifact(signedManifest, { currentVersion: '0.5.5', platformKey: 'darwin-arm64', runtimeAbi });
  assert.equal(macFast.available, true);
  assert.equal(macFast.mode, 'bundle');
  const macFull = selectUpdateArtifact(signedManifest, { currentVersion: '0.5.5', platformKey: 'darwin-arm64', runtimeAbi: 'old-abi' });
  assert.equal(macFull.available, true);
  assert.equal(macFull.mode, 'full');
  assert.equal(macFull.kind, 'macos-zip');

  const server = http.createServer((req, res) => {
    if (req.url === '/updates/manifest.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(signedManifest));
      return;
    }
    if (req.url === '/updates/app-darwin.tar.gz') {
      res.writeHead(200, { 'Content-Type': 'application/gzip', 'Content-Length': bundleBytes.length });
      res.end(bundleBytes);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  t.after(() => server.close());
  const baseUrl = `http://127.0.0.1:${(server.address() as any).port}`;

  const dir = mkdtempSync(join(tmpdir(), 'anywhere-mac-upd-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bundleDir = join(dir, 'AnywhereMesh.app');
  const appDir = join(bundleDir, 'Contents/Resources/app');
  const fakeNode = join(bundleDir, 'Contents/Resources/tools/node');
  const dataRoot = join(dir, 'data');
  mkdirSync(join(appDir, 'src/desktop'), { recursive: true });
  mkdirSync(dirname(fakeNode), { recursive: true });
  writeFileSync(join(appDir, 'package.json'), JSON.stringify({ name: 'anywhere-mesh', version: '0.5.5', runtimeAbi, main: 'src/desktop/main.cjs' }));
  writeFileSync(join(appDir, 'src/desktop/main.cjs'), '// old\n');
  writeFileSync(fakeNode, '#!/bin/sh\n', { mode: 0o755 });

  const updater = new DesktopUpdater({
    dataRoot,
    appDir,
    installDir: bundleDir,
    nodeBin: fakeNode,
    relaunchExe: join(bundleDir, 'Contents/MacOS/AnywhereMesh'),
    canInstall: true,
    platform: 'darwin',
    arch: 'arm64',
    updateBaseUrl: baseUrl,
    publicKeyPem: publicKey,
    allowHttpLocalhost: true,
  });
  t.after(() => updater.dispose());
  await updater.init();
  await updater.check({ manual: true });
  await updater.download();
  await updater.prepareInstall({ relaunch: false });

  assert.ok(updater.quitJob);
  assert.equal(updater.quitJob.runnerNode, join(dataRoot, 'updates/runner/node'));
  assert.equal(existsSync(updater.quitJob.runnerNode), true);
  const job = JSON.parse(readFileSync(updater.quitJob.jobPath, 'utf8'));
  assert.equal(job.backupDir, join(dataRoot, 'updates/app.prev'));
  assert.equal(job.backupDir.startsWith(bundleDir), false);
  assert.equal(job.installDir, bundleDir);
});

test('notifyServerVersion bypasses focus cooldown, deduplicates hints, and replays pre-init hint', async t => {
  const { publicKey, privateKey } = makeKeyPair();
  const runtimeAbi = 'e45.3.3-n24.21.0-et2.6.4-test';
  const platformKey = `${process.platform}-${process.arch}`;
  const bundleBytes = createTarGz([
    { name: 'package.json', content: JSON.stringify({ name: 'anywhere-mesh', version: '0.5.9', runtimeAbi, main: 'src/desktop/main.cjs' }) },
    { name: 'src/desktop/main.cjs', content: '// v0.5.9\n' },
  ]);
  const bundleSha = sha256(bundleBytes);
  const makeSignedManifest = version => signManifest({
    schemaVersion: 1,
    channel: 'stable',
    version,
    publishedAt: '2026-11-30T12:00:00Z',
    notes: `release ${version}`,
    targets: {
      [platformKey]: {
        bundle: { url: `/updates/app-${version}.tar.gz`, sha256: bundleSha, size: bundleBytes.length, runtimeAbi },
      },
    },
  }, privateKey);

  let activeManifest = makeSignedManifest('0.5.8');
  let manifestRequests = 0;
  const server = http.createServer((req, res) => {
    if (req.url === '/updates/manifest.json') {
      manifestRequests += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(activeManifest));
      return;
    }
    if (req.url === '/updates/app-0.5.9.tar.gz') {
      res.writeHead(200, { 'Content-Type': 'application/gzip', 'Content-Length': bundleBytes.length });
      res.end(bundleBytes);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  t.after(() => server.close());
  const baseUrl = `http://127.0.0.1:${(server.address() as any).port}`;

  const dir = mkdtempSync(join(tmpdir(), 'anywhere-hint-upd-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const appDir = join(dir, 'app');
  mkdirSync(join(appDir, 'src/desktop'), { recursive: true });
  writeFileSync(join(appDir, 'package.json'), JSON.stringify({ name: 'anywhere-mesh', version: '0.5.8', runtimeAbi, main: 'src/desktop/main.cjs' }));
  writeFileSync(join(appDir, 'src/desktop/main.cjs'), '// v0.5.8\n');

  const updater = new DesktopUpdater({
    dataRoot: join(dir, 'data'),
    appDir,
    nodeBin: process.execPath,
    relaunchExe: process.execPath,
    canInstall: true,
    updateBaseUrl: baseUrl,
    publicKeyPem: publicKey,
    allowHttpLocalhost: true,
    initialDelayMs: 60000,
    checkIntervalMs: 60000,
    focusMinGapMs: 30 * 60 * 1000,
    serverHintCooldownMs: 120,
  });
  t.after(() => updater.dispose());

  await updater.init();
  await updater.check({ manual: false });
  assert.equal(manifestRequests, 1);
  assert.equal(updater.status, 'up-to-date');

  // Focus check is throttled for 30m; equal server hint is ignored
  updater.onWindowFocus();
  assert.equal(updater.notifyServerVersion('0.5.8'), false);
  assert.equal(manifestRequests, 1);

  // Newer server hint triggers immediate check even right after a check
  assert.equal(updater.notifyServerVersion('0.5.9'), true);
  for (let i = 0; i < 40 && manifestRequests < 2; i++) {
    await new Promise(r => setTimeout(r, 15));
  }
  while (updater.checkInFlight) await updater.checkInFlight;
  assert.equal(manifestRequests, 2);

  // Within serverHintCooldownMs, repeated hint for same version is throttled
  assert.equal(updater.notifyServerVersion('0.5.9'), false);
  assert.equal(manifestRequests, 2);

  // Once cooldown expires and manifest is updated, hint detects and auto-downloads 0.5.9
  await new Promise(r => setTimeout(r, 140));
  activeManifest = makeSignedManifest('0.5.9');
  assert.equal(updater.notifyServerVersion('0.5.9'), true);
  for (let i = 0; i < 60 && (updater.status as string) !== 'ready'; i++) {
    await new Promise(r => setTimeout(r, 25));
  }
  assert.equal(manifestRequests, 3);
  assert.equal(updater.status, 'ready');
  assert.equal((updater.snapshot() as any).update.version, '0.5.9');
  assert.equal(updater.notifyServerVersion('0.5.9'), false);

  // Pre-init server version hint is queued and replayed once init() completes
  const preUpdater = new DesktopUpdater({
    dataRoot: join(dir, 'data-pre'),
    appDir,
    nodeBin: process.execPath,
    relaunchExe: process.execPath,
    canInstall: true,
    updateBaseUrl: baseUrl,
    publicKeyPem: publicKey,
    allowHttpLocalhost: true,
    initialDelayMs: 60000,
    checkIntervalMs: 60000,
  });
  t.after(() => preUpdater.dispose());
  assert.equal(preUpdater.notifyServerVersion('0.5.9'), false);
  await preUpdater.init();
  for (let i = 0; i < 60 && preUpdater.status !== 'ready'; i++) {
    await new Promise(r => setTimeout(r, 25));
  }
  assert.equal(manifestRequests, 4);
  assert.equal(preUpdater.status, 'ready');
  assert.equal((preUpdater.snapshot() as any).update.version, '0.5.9');
});

test('onSystemResume triggers delayed check when resumeMinGapMs elapsed', async t => {
  const { publicKey, privateKey } = makeKeyPair();
  const runtimeAbi = 'e45.3.3-n24.21.0-et2.6.4-test';
  const platformKey = `${process.platform}-${process.arch}`;
  const signedManifest = signManifest({
    schemaVersion: 1,
    channel: 'stable',
    version: '0.5.9',
    publishedAt: '2026-11-30T12:00:00Z',
    notes: 'resume check',
    targets: {
      [platformKey]: {
        bundle: { url: '/updates/app-0.5.9.tar.gz', sha256: 'a'.repeat(64), size: 1234, runtimeAbi },
      },
    },
  }, privateKey);

  let manifestRequests = 0;
  const server = http.createServer((req, res) => {
    if (req.url === '/updates/manifest.json') {
      manifestRequests += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(signedManifest));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  t.after(() => server.close());
  const baseUrl = `http://127.0.0.1:${(server.address() as any).port}`;

  const dir = mkdtempSync(join(tmpdir(), 'anywhere-resume-upd-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const appDir = join(dir, 'app');
  mkdirSync(appDir, { recursive: true });
  writeFileSync(join(appDir, 'package.json'), JSON.stringify({ name: 'anywhere-mesh', version: '0.5.8', runtimeAbi, main: 'src/desktop/main.cjs' }));

  const updater = new DesktopUpdater({
    dataRoot: join(dir, 'data'),
    appDir,
    nodeBin: process.execPath,
    relaunchExe: process.execPath,
    canInstall: false,
    updateBaseUrl: baseUrl,
    publicKeyPem: publicKey,
    allowHttpLocalhost: true,
    initialDelayMs: 60000,
    checkIntervalMs: 60000,
    resumeMinGapMs: 100,
    resumeDelayMs: 30,
  });
  t.after(() => updater.dispose());

  await updater.init();
  updater.persisted.lastCheckedAt = Date.now();
  updater.onSystemResume();
  await new Promise(r => setTimeout(r, 60));
  assert.equal(manifestRequests, 0);

  await new Promise(r => setTimeout(r, 60));
  updater.onSystemResume();
  for (let i = 0; i < 40 && (updater.status as string) !== 'available'; i++) {
    await new Promise(r => setTimeout(r, 20));
  }
  assert.equal(manifestRequests, 1);
  assert.equal(updater.status, 'available');
  assert.equal((updater.snapshot() as any).update.version, '0.5.9');
});

test('background check failure retries with backoff up to maxBgRetries and recovers', async t => {
  const { publicKey, privateKey } = makeKeyPair();
  const runtimeAbi = 'e45.3.3-n24.21.0-et2.6.4-test';
  const platformKey = `${process.platform}-${process.arch}`;
  const signedManifest = signManifest({
    schemaVersion: 1,
    channel: 'stable',
    version: '0.5.9',
    publishedAt: '2026-11-30T12:00:00Z',
    notes: 'retry recovery',
    targets: {
      [platformKey]: {
        bundle: { url: '/updates/app-0.5.9.tar.gz', sha256: 'b'.repeat(64), size: 1234, runtimeAbi },
      },
    },
  }, privateKey);

  let manifestRequests = 0;
  let succeedAfter = 2;
  const server = http.createServer((req, res) => {
    if (req.url === '/updates/manifest.json') {
      manifestRequests += 1;
      if (manifestRequests <= succeedAfter) {
        res.writeHead(503);
        res.end('unavailable');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(signedManifest));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  t.after(() => server.close());
  const baseUrl = `http://127.0.0.1:${(server.address() as any).port}`;

  const dir = mkdtempSync(join(tmpdir(), 'anywhere-retry-upd-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const appDir = join(dir, 'app');
  mkdirSync(appDir, { recursive: true });
  writeFileSync(join(appDir, 'package.json'), JSON.stringify({ name: 'anywhere-mesh', version: '0.5.8', runtimeAbi, main: 'src/desktop/main.cjs' }));

  const updater = new DesktopUpdater({
    dataRoot: join(dir, 'data'),
    appDir,
    nodeBin: process.execPath,
    relaunchExe: process.execPath,
    canInstall: false,
    updateBaseUrl: baseUrl,
    publicKeyPem: publicKey,
    allowHttpLocalhost: true,
    initialDelayMs: 60000,
    checkIntervalMs: 60000,
    retryDelayMs: 30,
    maxBgRetries: 2,
  });
  t.after(() => updater.dispose());

  await updater.init();
  await updater.check({ manual: false });
  assert.equal(manifestRequests, 1);
  assert.equal(updater.status, 'idle');
  assert.equal(updater.error, 'UPDATE_HTTP_503');
  assert.equal(updater.bgRetryCount, 1);

  for (let i = 0; i < 40 && (updater.status as string) !== 'available'; i++) {
    await new Promise(r => setTimeout(r, 25));
  }
  assert.equal(manifestRequests, 3);
  assert.equal(updater.status, 'available');
  assert.equal(updater.bgRetryCount, 0);
  assert.equal((updater.snapshot() as any).update.version, '0.5.9');

  // Verify retries stop after maxBgRetries when server stays unhealthy
  succeedAfter = 999;
  manifestRequests = 0;
  const bounded = new DesktopUpdater({
    dataRoot: join(dir, 'data-bounded'),
    appDir,
    nodeBin: process.execPath,
    relaunchExe: process.execPath,
    canInstall: false,
    updateBaseUrl: baseUrl,
    publicKeyPem: publicKey,
    allowHttpLocalhost: true,
    initialDelayMs: 60000,
    checkIntervalMs: 60000,
    retryDelayMs: 25,
    maxBgRetries: 2,
  });
  t.after(() => bounded.dispose());
  await bounded.init();
  await bounded.check({ manual: false });
  await new Promise(r => setTimeout(r, 150));
  assert.equal(manifestRequests, 3);
  assert.equal(bounded.bgRetryCount, 2);
});

test('markBootHealthy called before init() is applied once init() completes', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'anywhere-prehealthy-upd-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dataRoot = join(dir, 'data');
  const appDir = join(dir, 'app');
  const backupDir = appDir + '.prev';
  mkdirSync(appDir, { recursive: true });
  mkdirSync(backupDir, { recursive: true });
  writeFileSync(join(appDir, 'package.json'), JSON.stringify({ name: 'anywhere-mesh', version: '0.5.9', main: 'src/desktop/main.cjs' }));
  writeFileSync(join(backupDir, 'package.json'), JSON.stringify({ name: 'anywhere-mesh', version: '0.5.8', main: 'src/desktop/main.cjs' }));

  const stateFile = join(dataRoot, 'updates', 'state.json');
  const st = loadUpdateState(stateFile);
  st.appliedAttempt = {
    fromVersion: '0.5.8',
    toVersion: '0.5.9',
    mode: 'bundle',
    appDir,
    backupDir,
    appliedAt: Date.now(),
    bootCount: 1,
  };
  saveUpdateState(stateFile, st);

  const updater = new DesktopUpdater({
    dataRoot,
    appDir,
    nodeBin: process.execPath,
    relaunchExe: process.execPath,
    canInstall: true,
    initialDelayMs: 60000,
    checkIntervalMs: 60000,
  });
  t.after(() => updater.dispose());

  updater.markBootHealthy();
  assert.equal(updater.bootHealthyPending, true);
  assert.equal(existsSync(backupDir), true);

  const snap = await updater.init();
  assert.equal(updater.bootHealthyPending, false);
  assert.equal(existsSync(backupDir), false);
  assert.equal(snap.justUpdatedFrom, '0.5.8');
  assert.equal(loadUpdateState(stateFile).appliedAttempt, null);
});

test('snapshot exposes canInstallReason for macOS translocation, readonly, dev mode, and installable builds', () => {
  const dir = mkdtempSync(join(tmpdir(), 'anywhere-reason-upd-'));
  const appDir = join(dir, 'app');
  mkdirSync(appDir, { recursive: true });
  writeFileSync(join(appDir, 'package.json'), JSON.stringify({ name: 'anywhere-mesh', version: '0.5.9', main: 'src/desktop/main.cjs' }));

  try {
    const installable = new DesktopUpdater({
      dataRoot: join(dir, 'd1'),
      appDir,
      nodeBin: process.execPath,
      relaunchExe: process.execPath,
      canInstall: true,
    });
    assert.equal(installable.snapshot().canInstall, true);
    assert.equal(installable.snapshot().canInstallReason, null);
    installable.dispose();

    const devMode = new DesktopUpdater({
      dataRoot: join(dir, 'd2'),
      appDir,
      nodeBin: process.execPath,
      relaunchExe: process.execPath,
      canInstall: false,
    });
    assert.equal(devMode.snapshot().canInstall, false);
    assert.equal(devMode.snapshot().canInstallReason, 'DEV_MODE');
    devMode.dispose();

    const translocated = new DesktopUpdater({
      dataRoot: join(dir, 'd3'),
      appDir,
      nodeBin: process.execPath,
      relaunchExe: process.execPath,
      canInstall: false,
      canInstallReason: 'MACOS_TRANSLOCATED',
    });
    assert.equal(translocated.snapshot().canInstall, false);
    assert.equal(translocated.snapshot().canInstallReason, 'MACOS_TRANSLOCATED');
    translocated.dispose();

    const readonly = new DesktopUpdater({
      dataRoot: join(dir, 'd4'),
      appDir,
      nodeBin: process.execPath,
      relaunchExe: process.execPath,
      canInstall: false,
      canInstallReason: 'MACOS_READONLY',
    });
    assert.equal(readonly.snapshot().canInstall, false);
    assert.equal(readonly.snapshot().canInstallReason, 'MACOS_READONLY');
    readonly.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('UI localUpdateImpact ignores remote machine active turns and warns non-blockingly about local tasks & bg processes', () => {
  const appPath = resolve(repoRoot, 'src/account-devices/ui/app.ts');
  const appSrc = stripTypeScriptTypes(readFileSync(appPath, 'utf8'));
  const start = appSrc.indexOf('function localUpdateImpact()');
  const end = appSrc.indexOf('function formatUpdateTime(ts)');
  assert.ok(start > 0 && end > start, 'localUpdateImpact block must exist in ui/app.js');
  const snippet = appSrc.slice(start, end) + '\n;({ localUpdateImpact, formatLocalUpdateWarning });';

  const evalImpact = (state, native = {}) => {
    const ctx = vm.createContext({ native, state });
    const fns = vm.runInContext(snippet, ctx);
    const impact = fns.localUpdateImpact();
    return { impact, warning: fns.formatLocalUpdateWarning(impact) };
  };

  const localDev = 'dev-local';
  const remoteDev = 'dev-remote';
  const projects = [
    { id: 'ws-local', deviceId: localDev, label: 'Local App' },
    { id: 'ws-remote', deviceId: remoteDev, label: 'Remote Server' },
  ];

  // 1. Remote machine has activeTurn, local machine is idle -> no warning
  const remoteOnly = evalImpact({
    deviceId: localDev,
    projects,
    sessions: [{ id: 's-r', workspaceId: 'ws-remote', activeTurn: { id: 't1' } }],
    localBgProcesses: [],
  });
  assert.equal(remoteOnly.impact.hasLocalTurn, false);
  assert.equal(remoteOnly.impact.hasAny, false);
  assert.equal(remoteOnly.warning, '');

  // 2. Local machine has activeTurn -> warns about interrupting local task
  const localTurnOnly = evalImpact({
    deviceId: localDev,
    projects,
    sessions: [
      { id: 's-r', workspaceId: 'ws-remote', activeTurn: { id: 't1' } },
      { id: 's-l', workspaceId: 'ws-local', activeTurn: { id: 't2' } },
    ],
    localBgProcesses: [],
  });
  assert.equal(localTurnOnly.impact.hasLocalTurn, true);
  assert.equal(localTurnOnly.impact.localTurnCount, 1);
  assert.match(localTurnOnly.warning, /本机.*1 个.*AI 任务/);

  // 3. Local machine has localRunningOps > 0 without synced activeTurn -> still warns
  const localOpsOnly = evalImpact({
    deviceId: localDev,
    projects,
    sessions: [],
    localRunningOps: 1,
    localBgProcesses: [],
  });
  assert.equal(localOpsOnly.impact.hasLocalTurn, true);
  assert.match(localOpsOnly.warning, /本机.*AI 任务/);

  // 4. Remote activeTurn + local bg processes -> non-blocking warning about closing bg services
  const bgOnly = evalImpact({
    deviceId: localDev,
    projects,
    sessions: [{ id: 's-r', workspaceId: 'ws-remote', activeTurn: { id: 't1' } }],
    localBgProcesses: [
      { workspaceId: 'ws-local', processId: 'bg-1', command: 'npm run dev -- --port 5173' },
      { workspaceId: 'ws-local', processId: 'bg-2', command: 'python3 -m http.server 8000' },
      { workspaceId: 'ws-local', processId: 'bg-3', command: 'vite preview' },
    ],
  });
  assert.equal(bgOnly.impact.hasLocalTurn, false);
  assert.equal(bgOnly.impact.hasAny, true);
  assert.match(bgOnly.warning, /3 个由 Telra 启动的后台进程.*等 3 个.*会一并关闭这些后台服务/);

  // 5. Confirm button stays non-blocking in renderUpdateDialog
  assert.match(appSrc, /installBtn\.disabled = updateActionBusy \|\| isInstalling;/);
});
