import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { BrowserManager } from '../../browser/manager.ts';
import { PluginManager } from '../../plugins/manager.ts';
import { loadSavedServerUrl, readDefaultServerUrl, saveServerUrl } from '../server-config.ts';
import { WindowsClient } from './client.ts';
import { WindowsPeer } from './network.ts';
import { windowsWorkspace } from './read.ts';

if (process.platform !== 'win32') throw Error('WINDOWS_REQUIRED');
const root = join(process.env.LOCALAPPDATA ?? '', 'AnywhereMesh');
const packageRoot = resolve(import.meta.dirname, '../../..');
const initialServerUrl = loadSavedServerUrl(root) || readDefaultServerUrl(packageRoot);
const cfg = {stateDir:join(root,'state'), name:'Windows · '+hostname(), url:'https://127.0.0.1:31844',
  serverUrl: initialServerUrl,
  ca:join(root,'ca.crt'), projects:[{label:'Windows 本地项目', path:join(root,'project')}]};
const input = createInterface({input:process.stdin});
const peer = new WindowsPeer(root,readFileSync(cfg.ca),initialServerUrl);
const protector=fileURLToPath(new URL('./LoginProtection.exe',import.meta.url));
function protect(mode: string, input: any) {
  const result=spawnSync(protector,[mode],{input,windowsHide:true,timeout:6000,maxBuffer:512 * 1024});
  if(result.status!==0 || !result.stdout?.length) throw Error('LOGIN_STORAGE_UNAVAILABLE');
  return result.stdout;
}
const reply = (value: any) => process.stdout.write(JSON.stringify(value)+'\n');
let client: any = null;
const secretProtection = {
  seal: bytes => protect('seal', bytes),
  open: bytes => protect('open', bytes),
};
const browserManager = new BrowserManager({
  stateDir: cfg.stateDir,
  builtinBridgeUrl: process.env.ANYWHERE_BUILTIN_BROWSER_URL || null,
  builtinBridgeToken: process.env.ANYWHERE_BUILTIN_BROWSER_TOKEN || null,
  onSettingsChange: () => {
    client?.notifyWorkspaceChanged();
    reply({ event: 'stream', data: { type: 'browser_state', payload: browserManager.publicState() } });
  },
});
const pluginManager = new PluginManager({
  stateDir: cfg.stateDir,
  toolsDir: process.env.ANYWHERE_MESH_TOOLS_DIR || dirname(process.execPath),
  bridgeUrl: process.env.ANYWHERE_BUILTIN_BROWSER_URL || null,
  bridgeToken: process.env.ANYWHERE_BUILTIN_BROWSER_TOKEN || null,
  secretProtection,
  onChange: summary => {
    client?.notifyWorkspaceChanged();
    reply({ event: 'stream', data: { type: 'plugins_state', payload: summary } });
  },
});
const workspace=windowsWorkspace(fileURLToPath(new URL('./WorkspaceSnapshot.exe',import.meta.url)), { browserManager, pluginManager });
client=new WindowsClient(cfg,{...workspace,
  browserManager,
  pluginManager,
  onStream:data=>reply({event:'stream',data}),
  loginProtection: secretProtection},{peer,serverUrl:initialServerUrl,saveServerUrl:url=>saveServerUrl(root,url),privatePaths:[root,packageRoot,dirname(process.execPath)]});
void pluginManager.initEnabled().catch(() => {});
if (peer.legacy) await peer.start().catch(()=>{});
// Recover a missing peer even when the window is minimized.
const repair = setInterval(() => {
  const signed = client.signed;
  if (!signed || client.repairPending) return;
  client.repairPending=client.enqueue(()=>client.recover(signed)).catch(()=>{}).finally(()=>{client.repairPending=null;});
},30000);
reply({event:'ready'});
try {
  const inflight = new Set();
  for await (const line of input) {
    const task = (async () => {
      let id;
      try {
        if (line.length>16*1024*1024) throw Error('INVALID_FRAME');
        const frame = JSON.parse(line); id = frame.id;
        reply({id,value:await client.control(frame.method,frame.params)});
      } catch (error: any) { reply({id,error:error.code ?? error.message}); }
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
