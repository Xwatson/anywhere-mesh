import { createReadStream, existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { BrowserManager } from '../../browser/manager.ts';
import { pluginKeyProtection } from '../../plugins/store.ts';
import { PluginManager } from '../../plugins/manager.ts';
import { linuxWorkspace } from '../linux-workspace.ts';
import { loadSavedServerUrl, readDefaultServerUrl, saveServerUrl } from '../server-config.ts';
import { LinuxClient } from './client.ts';
import { LinuxPeer } from './network.ts';

const isMac = process.platform === 'darwin';
if (process.platform !== 'linux' && !isMac) throw Error('UNSUPPORTED_DESKTOP_PLATFORM');
const platformName = isMac ? 'Mac' : 'Linux';
process.umask(0o077);

const dataBase = process.env.ANYWHERE_MESH_DATA_DIR ||
  (isMac ? join(homedir(), 'Library', 'Application Support', 'AnywhereMesh') :
    join(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'AnywhereMesh'));
mkdirSync(dataBase, { recursive: true, mode: 0o700 });
const root = realpathSync(dataBase);
const projectDir = join(root, 'project');
mkdirSync(projectDir, { recursive: true, mode: 0o700 });

const packageRoot = resolve(import.meta.dirname, '../../..');
const initialServerUrl = loadSavedServerUrl(root) || readDefaultServerUrl(packageRoot);
const easytierPath = process.env.ANYWHERE_MESH_EASYTIER || join(dirname(process.execPath), 'easytier-core');
if (!existsSync(easytierPath)) throw Error('EASYTIER_BINARY_NOT_FOUND');

const defaultCaPath = join(root, 'ca.crt');
const caPath = process.env.ANYWHERE_MESH_CA || (!isMac || existsSync(defaultCaPath) ? defaultCaPath : null);
const cfg = {
  stateDir: join(root, 'state'),
  name: process.env.ANYWHERE_MESH_NAME || (platformName + ' 桌面 · ' + hostname()),
  url: 'https://127.0.0.1:31844',
  serverUrl: initialServerUrl,
  ca: caPath,
  projects: [{ label: platformName + ' 本地项目', path: realpathSync(projectDir) }],
};

const input = createInterface({ input: process.stdin });
const peer = new LinuxPeer(root, easytierPath, caPath ? readFileSync(caPath) : undefined, initialServerUrl);
const reply = (value: any) => process.stdout.write(JSON.stringify(value) + '\n');
let client: any = null;
const browserManager = new BrowserManager({
  stateDir: cfg.stateDir,
  builtinBridgeUrl: process.env.ANYWHERE_BUILTIN_BROWSER_URL || null,
  builtinBridgeToken: process.env.ANYWHERE_BUILTIN_BROWSER_TOKEN || null,
  onSettingsChange: () => {
    client?.notifyWorkspaceChanged();
    reply({ event: 'stream', data: { type: 'browser_state', payload: browserManager.publicState() } });
  },
});
async function readPluginKey() {
  if (process.env.TELRA_PLUGIN_KEY_PIPE !== '1') return null;
  delete process.env.TELRA_PLUGIN_KEY_PIPE;
  const chunks: Buffer[] = [];
  for await (const chunk of createReadStream('', { fd: 3, autoClose: true })) chunks.push(chunk);
  return pluginKeyProtection(Buffer.concat(chunks));
}
const pluginManager = new PluginManager({
  secretProtection: await readPluginKey().catch(() => null),
  stateDir: cfg.stateDir,
  toolsDir: process.env.ANYWHERE_MESH_TOOLS_DIR || dirname(process.execPath),
  bridgeUrl: process.env.ANYWHERE_BUILTIN_BROWSER_URL || null,
  bridgeToken: process.env.ANYWHERE_BUILTIN_BROWSER_TOKEN || null,
  onChange: summary => {
    client?.notifyWorkspaceChanged();
    reply({ event: 'stream', data: { type: 'plugins_state', payload: summary } });
  },
});
const workspace = linuxWorkspace({ browserManager, pluginManager });
client = new LinuxClient(cfg, {
  ...workspace,
  browserManager,
  pluginManager,
  onStream: data => reply({ event: 'stream', data }),
}, {
  peer,
  serverUrl: initialServerUrl,
  saveServerUrl: url => saveServerUrl(root, url),
  privatePaths: [root, packageRoot, dirname(process.execPath)],
});
void pluginManager.initEnabled().catch(() => {});

const repair = setInterval(() => {
  const signed = client.signed;
  if (!signed || client.repairPending) return;
  client.repairPending = client.enqueue(() => client.recover(signed)).catch(() => {}).finally(() => { client.repairPending = null; });
}, 30000);

reply({ event: 'ready' });
try {
  const inflight = new Set();
  for await (const line of input) {
    const task = (async () => {
      let id;
      try {
        if (line.length > 16 * 1024 * 1024) throw Error('INVALID_FRAME');
        const frame = JSON.parse(line);
        id = frame.id;
        reply({ id, value: await client.control(frame.method, frame.params) });
      } catch (error: any) {
        reply({ id, error: error.code ?? error.message });
      }
    })();
    inflight.add(task);
    task.finally(() => inflight.delete(task));
  }
  await Promise.allSettled([...inflight]);
} finally {
  clearInterval(repair);
  try { await pluginManager.close(); } catch {}
  try { await browserManager.close(); } catch {}
  try { await client.suspend(); } finally { await peer.stop(); }
}
