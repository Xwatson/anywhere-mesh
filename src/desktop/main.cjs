'use strict';
const { app, safeStorage, BrowserWindow, ipcMain, protocol, session, net, screen, clipboard, dialog, Menu, nativeTheme, powerMonitor, shell, Notification } = require('electron');
const { spawn } = require('node:child_process');
const { accessSync, realpathSync, mkdirSync, unlinkSync, existsSync, copyFileSync, readFileSync, writeFileSync, statSync, constants } = require('node:fs');
const { homedir } = require('node:os');
const { basename, resolve, relative, sep, extname } = require('node:path');
const { fileURLToPath, pathToFileURL } = require('node:url');
const { createInterface } = require('node:readline');
const { trustedSender } = require('./contract.cjs');
const { DesktopUpdater, checkStartupRollbackSync } = require('./updater.cjs');
const { BuiltinBrowserBridge } = require('./builtin-browser.cjs');
const sessionsProfile = process.argv.includes('--lab-sessions');
const deviceSlot = process.argv.find(arg => /^--lab-device=[ab]$/.test(arg))?.at(-1);
const installedWindows = process.platform === 'win32' && existsSync(resolve(process.resourcesPath, 'tools/node.exe'));
const windowsDevice = installedWindows || (process.platform === 'win32' && process.argv.includes('--lab-windows'));
const installedLinux = process.platform === 'linux' && existsSync(resolve(process.resourcesPath, 'tools/node'));
const linuxDesktop = installedLinux || (process.platform === 'linux' && process.argv.includes('--desktop-linux'));
const installedMac = process.platform === 'darwin' && existsSync(resolve(process.resourcesPath, 'tools/node'));
const standaloneDevice = windowsDevice || linuxDesktop || installedMac;
const macRoot = installedMac ? resolve(process.env.ANYWHERE_MESH_DATA_DIR || resolve(homedir(), 'Library/Application Support/AnywhereMesh')) : null;
const windowsRoot = windowsDevice ? resolve(process.env.LOCALAPPDATA, 'AnywhereMesh') : null;
const linuxRoot = linuxDesktop ? resolve(process.env.ANYWHERE_MESH_DATA_DIR || resolve(process.env.XDG_DATA_HOME || resolve(homedir(), '.local/share'), 'AnywhereMesh')) : null;
const wanProfile = deviceSlot && process.argv.includes('--lab-wan');
const appDir = deviceSlot || standaloneDevice ? resolve(__dirname,'../account-devices') : sessionsProfile ? resolve(__dirname, '../desktop-sessions') : __dirname;
const packageRootDir = resolve(__dirname, '../..');
const contract = require(resolve(appDir, 'contract.cjs'));
const validate = contract.internalValidate ?? contract.validate;
const validatePublic = contract.publicValidate ?? contract.validate;
let testPickerPath;
let pickingWorkspace=false;
let updater = null;
let builtinBrowser = null;
let windowLoaded = false;

// Send the unwrapped key over a dedicated pipe, never via argv or inherited environment.
function desktopPluginKey(root) {
  try {
    if (!root || !safeStorage.isEncryptionAvailable()) return null;
    if (process.platform === 'linux' && !['gnome_libsecret', 'kwallet', 'kwallet5', 'kwallet6'].includes(safeStorage.getSelectedStorageBackend())) return null;
    const file = resolve(root, 'plugin-key.sealed');
    if (existsSync(file)) {
      const key = Buffer.from(safeStorage.decryptString(readFileSync(file)), 'base64');
      return key.length === 32 ? key : null;
    }
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const key = require('node:crypto').randomBytes(32);
    writeFileSync(file, safeStorage.encryptString(key.toString('base64')), { flag: 'wx', mode: 0o600 });
    return key;
  } catch { return null; }
}

function parseSafeExternalUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 4096 || /[\0-\x1f\x7f]/.test(trimmed)) return null;
  try {
    const u = new URL(trimmed);
    if (u.protocol === 'http:' || u.protocol === 'https:' || u.protocol === 'mailto:') return u.href;
  } catch {}
  return null;
}
async function safeOpenExternal(rawUrl) {
  const safe = parseSafeExternalUrl(rawUrl);
  if (!safe) throw Error('URL_SCHEME_DENIED');
  await shell.openExternal(safe);
  return { ok: true, url: safe };
}

function readInstalledVersion(dir) {
  try {
    const raw = JSON.parse(readFileSync(resolve(dir, 'package.json'), 'utf8'));
    if (typeof raw?.version === 'string' && raw.version.trim()) return raw.version.trim();
  } catch {}
  return app.getVersion();
}

function loadWindowBounds(statePath, displays, primaryWorkArea) {
  const fallback = {
    width: Math.min(primaryWorkArea.width, 1320),
    height: Math.min(primaryWorkArea.height, 900),
    maximized: false,
  };
  try {
    if (!existsSync(statePath)) return fallback;
    const raw = JSON.parse(readFileSync(statePath, 'utf8'));
    const width = Math.max(900, Math.min(primaryWorkArea.width * 2, Math.round(Number(raw?.width) || 0)));
    const height = Math.max(680, Math.min(primaryWorkArea.height * 2, Math.round(Number(raw?.height) || 0)));
    const x = typeof raw?.x === 'number' && Number.isFinite(raw.x) ? Math.round(raw.x) : null;
    const y = typeof raw?.y === 'number' && Number.isFinite(raw.y) ? Math.round(raw.y) : null;
    const maximized = Boolean(raw?.maximized);
    if (x === null || y === null) return { width, height, maximized };
    const visibleOnAnyDisplay = (displays || []).some((d) => {
      const wa = d?.workArea;
      if (!wa) return false;
      const overlapW = Math.min(x + width, wa.x + wa.width) - Math.max(x, wa.x);
      const overlapH = Math.min(y + height, wa.y + wa.height) - Math.max(y, wa.y);
      return overlapW >= 120 && overlapH >= 80;
    });
    return visibleOnAnyDisplay ? { x, y, width, height, maximized } : { width: Math.min(width, primaryWorkArea.width), height: Math.min(height, primaryWorkArea.height), maximized };
  } catch {
    return fallback;
  }
}

function saveWindowBounds(statePath, data) {
  try {
    writeFileSync(statePath, JSON.stringify(data) + '\n', { mode: 0o600 });
  } catch {}
}

const LOCAL_FILE_MIME = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf', '.json': 'application/json', '.md': 'text/markdown', '.txt': 'text/plain', '.log': 'text/plain', '.csv': 'text/csv',
  '.js': 'text/javascript', '.mjs': 'text/javascript', '.cjs': 'text/javascript', '.ts': 'text/typescript', '.tsx': 'text/typescript',
  '.py': 'text/x-python', '.sh': 'text/x-shellscript', '.html': 'text/html', '.css': 'text/css', '.xml': 'application/xml', '.yml': 'text/yaml', '.yaml': 'text/yaml',
};
function describeLocalFilePath(rawPath) {
  const cleaned = String(rawPath || '').trim().replace(/\0+$/g, '');
  if (!cleaned) return null;
  try {
    const st = statSync(cleaned);
    const isDirectory = st.isDirectory();
    if (!isDirectory && !st.isFile()) return null;
    const ext = extname(cleaned).toLowerCase();
    return {
      name: basename(cleaned) || cleaned,
      path: cleaned,
      size: isDirectory ? 0 : st.size,
      mime: isDirectory ? 'inode/directory' : (LOCAL_FILE_MIME[ext] || 'application/octet-stream'),
      isDirectory,
    };
  } catch {
    return null;
  }
}
function decodeXmlEntities(s) {
  return String(s).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}
function readClipboardLocalFiles() {
  const candidates = [];
  const pushUrl = (raw) => {
    const s = String(raw || '').trim().replace(/\0+$/g, '');
    if (!s || s.startsWith('#')) return;
    if (/^file:\/\//i.test(s)) {
      try { candidates.push(fileURLToPath(s)); } catch {}
    } else if (s.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(s)) {
      candidates.push(s);
    }
  };
  try {
    if (process.platform === 'darwin') {
      const plistBuf = clipboard.readBuffer('NSFilenamesPboardType');
      if (plistBuf && plistBuf.length) {
        const xml = plistBuf.toString('utf8');
        for (const m of xml.matchAll(/<string>([\s\S]*?)<\/string>/g)) {
          const p = decodeXmlEntities(m[1]).trim();
          if (p) candidates.push(p);
        }
      }
      if (!candidates.length) {
        const urlStr = clipboard.read('public.file-url');
        if (urlStr) pushUrl(urlStr);
      }
    } else if (process.platform === 'win32') {
      const buf = clipboard.readBuffer('FileNameW');
      if (buf && buf.length) {
        const decoded = buf.toString('ucs2').replace(/\0+$/g, '');
        if (decoded) candidates.push(decoded);
      }
    } else {
      const uriList = clipboard.read('text/uri-list');
      if (uriList) {
        for (const line of uriList.split(/\r?\n/)) pushUrl(line);
      }
    }
  } catch {}
  const seen = new Set();
  const out = [];
  for (const p of candidates) {
    const info = describeLocalFilePath(p);
    if (!info || seen.has(info.path)) continue;
    seen.add(info.path);
    out.push(info);
    if (out.length >= 16) break;
  }
  return out;
}

function macInstallBlockReason(bundleDir, appDirPath) {
  if (!bundleDir || !appDirPath) return 'DEV_MODE';
  if (bundleDir.includes('/AppTranslocation/')) return 'MACOS_TRANSLOCATED';
  try {
    accessSync(appDirPath, constants.W_OK);
    accessSync(resolve(appDirPath, '..'), constants.W_OK);
    accessSync(resolve(bundleDir, 'Contents/Info.plist'), constants.W_OK);
    return null;
  } catch {
    return 'MACOS_READONLY';
  }
}

const macBundleDir = installedMac ? resolve(process.resourcesPath, '../..') : null;
if (installedWindows || installedLinux || installedMac) {
  const rollback = checkStartupRollbackSync({
    dataRoot: installedWindows ? windowsRoot : installedLinux ? linuxRoot : macRoot,
    appDir: packageRootDir,
    installDir: macBundleDir,
    currentVersion: readInstalledVersion(packageRootDir),
  });
  if (rollback.rolledBack) {
    app.relaunch();
    app.exit(0);
  }
}

if (standaloneDevice) {
  if (sessionsProfile || deviceSlot) throw Error('STANDALONE_PROFILE_REQUIRED');
} else if (process.platform !== 'linux' || !existsSync('/etc/anywhere-crossborder-lab')) throw Error('LAB_LINUX_REQUIRED');
const profile = installedMac ? resolve(macRoot, 'profile') : windowsDevice ? resolve(windowsRoot,'profile') : linuxDesktop ? resolve(linuxRoot, 'profile') : deviceSlot ? '/srv/anywhere-lab/'+(wanProfile ? 'wan' : 'd3')+'/shell-'+deviceSlot :
  sessionsProfile ? '/srv/anywhere-lab/desktop-d2/shell-profile' : '/srv/anywhere-lab/desktop-d/shell-profile';
mkdirSync(profile, { recursive: true, mode: 0o700 });
app.setPath('userData', profile);
app.setName('Telra');
const windowsAppId = 'Telra.Desktop';
if (installedWindows) app.setAppUserModelId(windowsAppId);

// Electron 45 used the old EXE's ProductName to create a second Start menu
// link for our AUMID. It can still win sender lookup after the EXE is gone.
function removeLegacyNotificationShortcut() {
  const link = resolve(app.getPath('appData'), 'Microsoft/Windows/Start Menu/Programs/Electron.lnk');
  if (!existsSync(link)) return;
  try {
    const { appUserModelId, target, args } = shell.readShortcutLink(link);
    if (appUserModelId !== windowsAppId || args || !target) return;
    const installedTarget = relative(resolve(process.execPath, '../..'), target);
    if (/^app-[a-f0-9]{16}\\Telra\.exe$/i.test(installedTarget)) unlinkSync(link);
  } catch (err) {
    console.warn('Could not check the legacy Telra notification shortcut:', err.message);
  }
}

app.disableHardwareAcceleration();
app.enableSandbox();
protocol.registerSchemesAsPrivileged([{ scheme: 'anywhere-desktop', privileges: { standard: true, secure: true, supportFetchAPI: false, corsEnabled: false } }]);
let win, child, stopping, childExited = false, allowQuit = false, nextId = 1, backendReady = false;
const pending = new Map();
const single = app.requestSingleInstanceLock();
if (!single) { allowQuit = true; app.quit(); }
function request(method, params) {
  validate(method, params);
  if (!child || childExited || stopping) return Promise.reject(Error('DESKTOP_BACKEND_UNAVAILABLE'));
  if (pending.size >= 16) return Promise.reject(Error('TOO_MANY_REQUESTS'));
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const isLongPluginOp =
      method === 'pluginsSetEnabled' ||
      method === 'pluginsTest' ||
      method === 'pluginsSave' ||
      method === 'pluginsOAuthStart' ||
      method === 'pluginsOAuthSignOut' ||
      method === 'pluginsImportProjectMcp';
    const timeoutMs = isLongPluginOp ? 105000 : (standaloneDevice && (method === 'login' || method === 'state') ? 65000 : 40000);
    const timer = setTimeout(() => { pending.delete(id); reject(Error('DESKTOP_REQUEST_TIMEOUT')); }, timeoutMs);
    pending.set(id, { method, resolve, reject, timer });
    child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
  });
}
async function stop() {
  if (stopping) return stopping;
  stopping = (async () => {
    if (!child || childExited) return;
    child.stdin.end();
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('BACKEND_STOP_TIMEOUT')), 70000);
      child.once('exit', code => { clearTimeout(timer); code === 0 ? resolve() : reject(Error('BACKEND_STOP_FAILED')); });
    });
  })(); return stopping;
}
if (single) app.whenReady().then(async () => {
  if (installedWindows) {
    removeLegacyNotificationShortcut();
    mkdirSync(resolve(windowsRoot,'project'), {recursive:true});
    if (!existsSync(resolve(windowsRoot,'ca.crt'))) {
      copyFileSync(resolve(process.resourcesPath,'tools/ca.crt'),resolve(windowsRoot,'ca.crt'),constants.COPYFILE_EXCL);
    }
  }
  if (installedLinux) {
    mkdirSync(resolve(linuxRoot, 'project'), { recursive: true, mode: 0o700 });
    if (!existsSync(resolve(linuxRoot, 'ca.crt'))) {
      copyFileSync(resolve(process.resourcesPath, 'tools/ca.crt'), resolve(linuxRoot, 'ca.crt'), constants.COPYFILE_EXCL);
    }
  }
  const uiAssetsDir = (() => {
    if (!(deviceSlot || standaloneDevice)) return resolve(appDir, 'dist');
    const localUi = resolve(appDir, 'ui');
    if (existsSync(resolve(localUi, 'app.js'))) return localUi;
    const builtUi = resolve(packageRootDir, 'dist/ui');
    if (existsSync(resolve(builtUi, 'app.js'))) return builtUi;
    return localUi;
  })();
  const assets = realpathSync(uiAssetsDir);
  protocol.handle('anywhere-desktop', async req => {
    try {
      const u = new URL(req.url);
      if (req.method !== 'GET' || u.host !== 'app' || u.username || u.password || u.search || u.hash) return new Response('Denied', { status: 403 });
      const path = realpathSync(resolve(assets, '.' + decodeURIComponent(u.pathname)));
      if (!path.startsWith(assets + sep) || !['.html', '.css', '.js', '.svg', '.png', '.woff2', '.webmanifest'].includes(extname(path))) return new Response('Denied', { status: 403 });
      return net.fetch(pathToFileURL(path).href);
    } catch { return new Response('Not found', { status: 404 }); }
  });
  const ses = session.defaultSession;
  ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  ses.setPermissionCheckHandler(() => false);
  ses.on('will-download', event => event.preventDefault());
  const backend = installedWindows ? resolve(process.resourcesPath,'tools/node.exe') :
    windowsDevice ? resolve(windowsRoot,'runtime/node.exe') :
    (installedLinux || installedMac) ? resolve(process.resourcesPath, 'tools/node') :
    linuxDesktop ? (process.env.ANYWHERE_MESH_NODE || process.execPath) : '/usr/local/bin/node';
  const toolsDir = (installedWindows || installedLinux || installedMac) ? resolve(process.resourcesPath, 'tools') : null;
  const posixEnv = Object.fromEntries(
    ['PATH', 'HOME', 'USER', 'SHELL', 'LANG', 'LC_ALL', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME', 'TMPDIR',
      'NVM_DIR', 'FNM_DIR', 'VOLTA_HOME', 'ASDF_DATA_DIR', 'MISE_DATA_DIR', 'NODENV_ROOT',
      'PNPM_HOME', 'BUN_INSTALL', 'CARGO_HOME', 'UV_TOOL_BIN_DIR', 'N_PREFIX', 'NPM_CONFIG_PREFIX',
      'DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR',
      'ANYWHERE_MESH_DATA_DIR', 'ANYWHERE_MESH_URL', 'ANYWHERE_MESH_CA', 'ANYWHERE_MESH_EASYTIER',
      'ANYWHERE_MESH_NAME', 'ANYWHERE_MESH_USE_PROXY', 'ANYWHERE_MESH_TRANSPORT']
      .filter(k => process.env[k] !== undefined).map(k => [k, process.env[k]])
  );
  const winEnv = Object.fromEntries(
    ['SystemRoot', 'WINDIR', 'LOCALAPPDATA', 'APPDATA', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH',
      'PROGRAMFILES', 'PROGRAMFILES(X86)', 'ProgramData', 'TEMP', 'TMP', 'PATH', 'Path', 'PATHEXT', 'ComSpec',
      'NVM_SYMLINK', 'VOLTA_HOME', 'CARGO_HOME']
      .filter(k => process.env[k] !== undefined).map(k => [k, process.env[k]])
  );
  const env = windowsDevice ? { ...winEnv, ...(toolsDir ? { ANYWHERE_MESH_TOOLS_DIR: toolsDir } : {}) } :
    (linuxDesktop || installedMac) ? { ...posixEnv, ...(toolsDir ? { ANYWHERE_MESH_TOOLS_DIR: toolsDir } : {}) } : { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/home/lab', LANG: 'C.UTF-8' };
  let builtinEnv = {};
  if (standaloneDevice) {
    builtinBrowser = new BuiltinBrowserBridge({
      onStateChange: snapshot => {
        if (win && !win.isDestroyed()) {
          win.webContents.send('desktop:event', { type: 'builtin_browser_state', payload: snapshot });
        }
      },
    });
    const bridgeInfo = await builtinBrowser.start();
    builtinEnv = {
      ANYWHERE_BUILTIN_BROWSER_URL: bridgeInfo.url,
      ANYWHERE_BUILTIN_BROWSER_TOKEN: bridgeInfo.token,
    };
  }
  const controllerStem = windowsDevice ? 'windows/controller' : (linuxDesktop || installedMac) ? 'linux/controller' : 'controller';
  const controllerPath = existsSync(resolve(appDir, `${controllerStem}.mjs`))
    ? resolve(appDir, `${controllerStem}.mjs`)
    : resolve(appDir, `${controllerStem}.ts`);
  const pluginKey = desktopPluginKey(linuxRoot || macRoot);
  if (pluginKey) env.TELRA_PLUGIN_KEY_PIPE = '1';
  child = spawn(backend, [controllerPath, ...(deviceSlot ? [deviceSlot] : []), ...(wanProfile ? ['wan'] : [])], {
    stdio: pluginKey ? ['pipe', 'pipe', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe'], windowsHide: true, env: { ...env, ...builtinEnv, NODE_NO_WARNINGS: '1' },
  });
  if (pluginKey) {
    const pipe = child.stdio[3];
    pipe.on('error', () => pluginKey.fill(0));
    pipe.end(pluginKey, () => pluginKey.fill(0));
  }
  child.stderr.on('data', chunk => process.stderr.write(chunk));
  const lines = createInterface({ input: child.stdout });
  const maybeMarkHealthy = () => {
    if (backendReady && windowLoaded && updater) updater.markBootHealthy();
  };
  lines.on('line', line => {
    if (line.length > 2 * 1024 * 1024) { child.stdin.end(); return; }
    let msg; try { msg = JSON.parse(line); } catch { child.stdin.end(); return; }
    if (msg.event === 'ready') { backendReady = true; maybeMarkHealthy(); }
    if (msg.event === 'stream') {
      if (msg.data?.type === 'server_url' && typeof msg.data?.payload?.serverUrl === 'string') {
        updater?.setBaseUrl(msg.data.payload.serverUrl);
        return;
      }
      if (win && !win.isDestroyed()) win.webContents.send('desktop:event', msg.data);
      return;
    }
    if (!msg.id) return;
    const waiter = pending.get(msg.id); if (!waiter) return;
    pending.delete(msg.id); clearTimeout(waiter.timer);
    if (!msg.error && waiter.method === 'state' && msg.value && typeof msg.value === 'object') {
      if (typeof msg.value.serverUrl === 'string') updater?.setBaseUrl(msg.value.serverUrl);
      if (typeof msg.value.appVersion === 'string') updater?.notifyServerVersion(msg.value.appVersion);
    }
    msg.error ? waiter.reject(Error(msg.error)) : waiter.resolve(msg.value);
  });
  if (windowsDevice || linuxDesktop || installedMac) {
    const dataRoot = windowsDevice ? windowsRoot : linuxDesktop ? linuxRoot : macRoot;
    const installDir = installedMac
      ? macBundleDir
      : (installedWindows || installedLinux) ? resolve(process.resourcesPath, '..') : null;
    const relaunchExe = installedWindows ? process.execPath :
      installedLinux ? resolve(process.resourcesPath, '../bin/anywhere-mesh') : process.execPath;
    const macBlockReason = installedMac ? macInstallBlockReason(macBundleDir, packageRootDir) : null;
    const canInstall = installedWindows || installedLinux ||
      (installedMac && !macBlockReason) ||
      process.env.ANYWHERE_MESH_UPDATE_ALLOW_DEV === '1';
    const canInstallReason = canInstall ? null : (macBlockReason || 'DEV_MODE');
    updater = new DesktopUpdater({
      dataRoot,
      appDir: packageRootDir,
      installDir,
      nodeBin: backend,
      relaunchExe,
      canInstall,
      canInstallReason,
      getExtraPids: () => (child?.pid ? [child.pid] : []),
      onStateChange: snap => {
        if (win && !win.isDestroyed()) {
          win.webContents.send('desktop:event', { type: 'update_state', payload: snap });
        }
      },
      requestQuit: () => app.quit(),
    });
    void updater.init().catch(e => console.error('Desktop updater init:', e.message));
  }
  child.once('exit', () => {
    childExited = true;
    for (const p of pending.values()) { clearTimeout(p.timer); p.reject(Error('DESKTOP_BACKEND_EXITED')); }
    pending.clear();
    if (!stopping) app.quit();
  });
  child.on('error', e => console.error('Desktop backend:', e.message));
  const area = screen.getPrimaryDisplay().workAreaSize;
  const windowStatePath = resolve(profile, 'window-state.json');
  const initialBounds = loadWindowBounds(windowStatePath, screen.getAllDisplays(), area);
  const installedAppVersion = readInstalledVersion(packageRootDir);
  const iconCandidates = installedWindows
    ? [resolve(process.resourcesPath, 'Telra.ico'), resolve(appDir, 'ui/icon-512.png'), resolve(process.resourcesPath, 'AnywhereMesh.ico')]
    : installedLinux
      ? [resolve(process.resourcesPath, 'Telra.png'), resolve(appDir, 'ui/icon-512.png'), resolve(process.resourcesPath, 'AnywhereMesh.png')]
      : [resolve(appDir, 'ui/icon-512.png')];
  const iconPath = iconCandidates.find(p => existsSync(p)) ?? null;
  const framelessWindow = Boolean(standaloneDevice || deviceSlot);
  // Keep AppKit's traffic lights centered in the 36px custom titlebar.
  const titleBarOptions = process.platform === 'darwin'
    ? { titleBarStyle: 'hidden', trafficLightPosition: { x: 16, y: 12 } }
    : { frame: false };
  win = new BrowserWindow({
    width: initialBounds.width, height: initialBounds.height,
    ...(typeof initialBounds.x === 'number' && typeof initialBounds.y === 'number' ? { x: initialBounds.x, y: initialBounds.y } : {}),
    minWidth: 900, minHeight: 680,
    show: false, backgroundColor: framelessWindow ? (nativeTheme.shouldUseDarkColors ? '#0e1013' : '#f4f5f7') : '#09090b',
    title: 'Telra', autoHideMenuBar: true,
    ...(framelessWindow ? titleBarOptions : {}),
    ...(iconPath && existsSync(iconPath) ? { icon: iconPath } : {}),
    webPreferences: { preload: resolve(appDir, 'preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false,
      webSecurity: true, allowRunningInsecureContent: false, webviewTag: false, devTools: false, spellcheck: false },
  });
  const windowStateSnapshot = () => ({
    maximized: Boolean(win && !win.isDestroyed() && win.isMaximized()),
    fullscreen: Boolean(win && !win.isDestroyed() && win.isFullScreen()),
    focused: Boolean(win && !win.isDestroyed() && win.isFocused()),
    platform: process.platform,
    frameless: framelessWindow,
    appVersion: installedAppVersion,
  });
  const emitWindowState = () => {
    if (win && !win.isDestroyed()) {
      win.webContents.send('desktop:event', { type: 'window_state', payload: windowStateSnapshot() });
    }
  };
  let persistBoundsTimer = null;
  const persistWindowBoundsNow = () => {
    if (persistBoundsTimer) { clearTimeout(persistBoundsTimer); persistBoundsTimer = null; }
    if (!win || win.isDestroyed()) return;
    try {
      const maximized = win.isMaximized();
      const b = maximized && typeof win.getNormalBounds === 'function' ? win.getNormalBounds() : win.getBounds();
      saveWindowBounds(windowStatePath, { x: b.x, y: b.y, width: b.width, height: b.height, maximized });
    } catch {}
  };
  const schedulePersistWindowBounds = () => {
    if (persistBoundsTimer) clearTimeout(persistBoundsTimer);
    persistBoundsTimer = setTimeout(persistWindowBoundsNow, 300);
    persistBoundsTimer.unref?.();
  };
  win.on('resize', schedulePersistWindowBounds);
  win.on('move', schedulePersistWindowBounds);
  win.on('maximize', () => { emitWindowState(); schedulePersistWindowBounds(); });
  win.on('unmaximize', () => { emitWindowState(); schedulePersistWindowBounds(); });
  win.on('enter-full-screen', emitWindowState);
  win.on('leave-full-screen', emitWindowState);
  win.on('focus', emitWindowState);
  win.on('blur', emitWindowState);
  win.on('close', persistWindowBoundsNow);
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (parseSafeExternalUrl(url)) {
      void safeOpenExternal(url).catch(() => {});
    }
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', event => event.preventDefault());
  win.webContents.on('will-attach-webview', event => event.preventDefault());
  builtinBrowser?.attachHostWindow(win);
  if (standaloneDevice) win.webContents.on('context-menu', (_event, params) => {
    const {editFlags, isEditable, selectionText, frame, x, y}=params;
    if (!isEditable && !selectionText) return;
    const items=[];
    if (isEditable) items.push({role:'cut',label:'剪切',enabled:editFlags.canCut});
    items.push(selectionText ? {
      label:'复制',enabled:editFlags.canCopy,
      async click() {
        // The menu can take focus away from the selected message or input.
        try {await clipboard.writeText(selectionText);}
        catch {console.error('Desktop clipboard copy failed');}
      }
    } : {role:'copy',label:'复制',enabled:editFlags.canCopy});
    if (isEditable) items.push({role:'paste',label:'粘贴',enabled:editFlags.canPaste},
      {role:'selectAll',label:'全选',enabled:editFlags.canSelectAll});
    Menu.buildFromTemplate(items).popup({window:win,frame:frame??undefined,x,y,sourceType:params.menuSourceType});
  });
  ipcMain.handle('desktop:request', async (event, method, params) => {
    if (!trustedSender(event, win?.webContents)) throw Error('UNTRUSTED_DESKTOP_SENDER');
    validatePublic(method, params);
    if (method === 'updateStatus') return updater ? updater.snapshot() : { supported: false };
    if (method === 'updateCheck') return updater ? updater.check({ manual: params?.manual !== false }) : { supported: false };
    if (method === 'updateDownload') return updater ? updater.download() : { supported: false };
    if (method === 'updateCancel') return updater ? updater.cancelDownload() : { supported: false };
    if (method === 'updateInstall') return updater ? updater.prepareInstall({ relaunch: params?.relaunch !== false }) : { supported: false };
    if (method === 'updateSettings') return updater ? updater.updateSettings(params) : { supported: false };
    if (method === 'updateDismiss') return updater ? updater.dismissVersion(params.version) : { supported: false };
    if (method === 'windowControl') {
      if (!win || win.isDestroyed()) return { maximized: false, fullscreen: false, platform: process.platform, frameless: framelessWindow };
      if (params.action === 'minimize') win.minimize();
      else if (params.action === 'maximize') win.maximize();
      else if (params.action === 'unmaximize') win.unmaximize();
      else if (params.action === 'toggleMaximize') {
        if (win.isFullScreen()) win.setFullScreen(false);
        else if (win.isMaximized()) win.unmaximize();
        else win.maximize();
      } else if (params.action === 'close') {
        win.close();
        return { maximized: false, fullscreen: false, platform: process.platform, frameless: framelessWindow };
      }
      const snap = windowStateSnapshot();
      emitWindowState();
      return snap;
    }
    if (method === 'notifyDesktop') {
      if (!Notification || typeof Notification.isSupported !== 'function' || !Notification.isSupported()) {
        return { shown: false, supported: false };
      }
      try {
        const note = new Notification({
          title: params.title.trim(),
          body: params.body,
          silent: Boolean(params.silent),
          ...(iconPath && existsSync(iconPath) ? { icon: iconPath } : {}),
        });
        note.on('click', () => {
          if (!win || win.isDestroyed()) return;
          if (win.isMinimized()) win.restore();
          win.show();
          win.focus();
          if (params.sessionId) {
            win.webContents.send('desktop:event', { type: 'focus_session', payload: { sessionId: params.sessionId } });
          }
        });
        note.show();
        return { shown: true, supported: true };
      } catch {
        return { shown: false, supported: true };
      }
    }
    if (method === 'browserDockSync') return builtinBrowser ? builtinBrowser.syncDock(params) : { connected: false, docked: false };
    if (method === 'browserDockNavigate') {
      if (!builtinBrowser) throw Error('BUILTIN_WINDOW_UNAVAILABLE');
      return builtinBrowser.dockNavigate(params);
    }
    if (method === 'readClipboardFiles') {
      return { files: readClipboardLocalFiles() };
    }
    if (method === 'openExternal') {
      return safeOpenExternal(params.url);
    }
    if (method === 'pluginsOAuthStart') {
      const res = await request('pluginsOAuthStart', params);
      if (res && typeof res.authUrl === 'string' && res.authUrl) {
        await safeOpenExternal(res.authUrl).catch(() => {});
      }
      return res;
    }
    if (method === 'saveImageFile') {
      const safeBase = basename(String(params.name || 'image.png').replace(/[\\/:*?"<>|\0-\x1f]/g, '_')) || 'image.png';
      const extMap = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'image/svg+xml': 'svg', 'image/bmp': 'bmp', 'image/x-icon': 'ico', 'image/avif': 'avif' };
      const ext = extMap[String(params.mime || '').toLowerCase()] || 'png';
      const defaultName = extname(safeBase) ? safeBase : `${safeBase}.${ext}`;
      const picked = await dialog.showSaveDialog(win, {
        title: '保存图片',
        defaultPath: defaultName,
        filters: [
          { name: '图片文件', extensions: [ext, 'png', 'jpg', 'jpeg', 'webp', 'gif', 'svg'] },
          { name: '所有文件', extensions: ['*'] },
        ],
      });
      if (picked.canceled || !picked.filePath) return { saved: false };
      const buf = Buffer.from(params.dataBase64, 'base64');
      if (!buf.length || buf.length > 16 * 1024 * 1024) throw Error('BODY_LIMIT');
      writeFileSync(picked.filePath, buf);
      return { saved: true, path: picked.filePath };
    }
    if (method === 'saveTextFile') {
      const safeBase = basename(String(params.name || 'telra-export.md').replace(/[\\/:*?"<>|\0-\x1f]/g, '_')) || 'telra-export.md';
      const ext = ['md', 'txt', 'json', 'csv', 'log'].includes(String(params.ext || '').toLowerCase()) ? String(params.ext).toLowerCase() : 'md';
      const defaultName = extname(safeBase) ? safeBase : `${safeBase}.${ext}`;
      const picked = await dialog.showSaveDialog(win, {
        title: '保存文件',
        defaultPath: defaultName,
        filters: [
          { name: ext === 'md' ? 'Markdown 文档' : '文本文件', extensions: [ext, 'md', 'txt'] },
          { name: '所有文件', extensions: ['*'] },
        ],
      });
      if (picked.canceled || !picked.filePath) return { saved: false };
      const buf = Buffer.from(String(params.data || ''), 'utf8');
      if (buf.length > 4 * 1024 * 1024) throw Error('BODY_LIMIT');
      writeFileSync(picked.filePath, buf);
      return { saved: true, path: picked.filePath };
    }
    if ((standaloneDevice || deviceSlot) && method === 'pickLocalFiles') {
      const picked = await dialog.showOpenDialog(win, {
        title: '选择本地文件',
        buttonLabel: '添加',
        properties: ['openFile', 'multiSelections', 'dontAddToRecent'],
      });
      if (picked.canceled || !picked.filePaths?.length) return { files: [] };
      const files = picked.filePaths.map(describeLocalFilePath).filter(Boolean).slice(0, 16);
      return { files };
    }
    if (standaloneDevice && method === 'chooseAttachment') {
      const picked = await dialog.showOpenDialog(win, { title: '选择附件', buttonLabel: '添加附件',
        properties: ['openFile', 'dontAddToRecent'] });
      return picked.canceled || !picked.filePaths[0] ? null : request('uploadAttachmentFile', { sessionId: params.sessionId, path: picked.filePaths[0] });
    }
    if (standaloneDevice && method === 'chooseWorkspace') {
      if (pickingWorkspace) return null;
      pickingWorkspace=true;
      try {
        const picked=await dialog.showOpenDialog(win,{title:'选择本机项目文件夹',buttonLabel:'选择文件夹',
          properties:['openDirectory','dontAddToRecent']});
        return picked.canceled || !picked.filePaths[0] ? null : request('registerWorkspace',{path:picked.filePaths[0]});
      } finally { pickingWorkspace=false; }
    }
    if (sessionsProfile && method === 'chooseWorkspace') {
      const picked = testPickerPath && process.argv.includes('--lab-sessions-smoke') ? { canceled: false, filePaths: [testPickerPath] } :
        await dialog.showOpenDialog(win, { title: '选择本地项目（实验目录）', defaultPath: '/srv/anywhere-lab/desktop-d2/projects',
          buttonLabel: '添加项目', properties: ['openDirectory', 'dontAddToRecent'] });
      testPickerPath = undefined;
      return picked.canceled ? request('state', {}) : request('registerWorkspace', { path: picked.filePaths[0] });
    }
    return request(method, params);
  });
  win.once('ready-to-show', () => {
    windowLoaded = true;
    maybeMarkHealthy();
    if (initialBounds.maximized && win && !win.isDestroyed()) win.maximize();
    win.show();
  });
  win.on('focus', () => updater?.onWindowFocus());
  win.on('restore', () => updater?.onWindowFocus());
  win.on('closed', () => {
    win = null;
    void builtinBrowser?.dispose?.().catch(() => {});
  });
  if (standaloneDevice || deviceSlot) {
    powerMonitor.on('resume', () => {
      if (!stopping && !childExited) void request('reconnect', {}).catch(() => {});
      if (win && !win.isDestroyed()) win.webContents.send('desktop:event', { type: 'system_resume', payload: {} });
      updater?.onSystemResume();
    });
  }
  await win.loadURL('anywhere-desktop://app/index.html');
  if (installedMac && process.argv.includes('--macos-package-smoke')) {
    try {
      const state = await request('state', {});
      if (!state) throw Error('DESKTOP_STATE_UNAVAILABLE');
      if (!updater || !updater.canInstall || !/^e45\.3\.3-n24\.21\.0-et2\.6\.4-mac-[a-f0-9]{8}$/.test(updater.runtimeAbi)) {
        throw Error('MACOS_UPDATER_NOT_CONFIGURED');
      }
      const buttons = win.getWindowButtonPosition();
      const titlebar = await win.webContents.executeJavaScript(`({
        brandLeft: document.querySelector('.titlebar-left').getBoundingClientRect().left,
        customButtons: document.querySelectorAll('#win-minimize, #win-maximize, #win-close')
          .values().some(button => button.checkVisibility()),
        themeVisible: document.getElementById('titlebar-theme-btn').checkVisibility()
      })`);
      if (!buttons || titlebar.brandLeft < buttons.x + 60 || titlebar.customButtons || !titlebar.themeVisible) {
        throw Error('MACOS_TITLEBAR_LAYOUT_INVALID');
      }
      console.log('macOS desktop smoke passed');
      app.quit();
    } catch (error) {
      console.error(error);
      app.exit(1);
    }
    return;
  }
  if (updater && win && !win.isDestroyed()) {
    win.webContents.send('desktop:event', { type: 'update_state', payload: updater.snapshot() });
  }
  emitWindowState();
  if (builtinBrowser && win && !win.isDestroyed()) {
    win.webContents.send('desktop:event', { type: 'builtin_browser_state', payload: builtinBrowser.uiSnapshot() });
  }
  if (windowsDevice && !installedWindows && process.argv.includes('--lab-windows-smoke')) {
    const smokeFile = existsSync(resolve(__dirname, '../account-devices/windows/smoke.mjs')) ? '../account-devices/windows/smoke.mjs' : '../account-devices/windows/smoke.ts';
    const { smoke } = await import(smokeFile);
    smoke({win,root:windowsRoot}).catch(e=>{console.error(e.message);process.exitCode=1;}).finally(()=>app.quit());
  }
  if (deviceSlot === 'b' && process.argv.includes('--lab-device-smoke')) {
    const guiFile = existsSync(resolve(__dirname, '../account-devices/lab/gui.mjs')) ? '../account-devices/lab/gui.mjs' : '../account-devices/lab/gui.ts';
    const { smoke } = await import(guiFile);
    smoke({app,win,BrowserWindow,session,wan:wanProfile}).catch(e=>{console.error(e.message);process.exitCode=1;app.quit();});
  }
  if (sessionsProfile && process.argv.includes('--lab-sessions-smoke')) {
    const { smoke } = await import('../desktop-sessions/lab/ui-smoke.mjs');
    smoke({ app, win, request, ready: () => backendReady, pick: path => { testPickerPath = path; } }).catch(e => { console.error(e.stack); app.quit(); });
  }
  if (sessionsProfile && process.argv.includes('--lab-sessions-crash-smoke')) {
    const { crashSmoke } = await import('../desktop-sessions/lab/crash-smoke.mjs');
    crashSmoke({ request, ready: () => backendReady, backendPid: child.pid }).catch(e => { console.error(e.stack); process.exitCode = 1; app.quit(); });
  }
  if (process.argv.includes('--lab-smoke')) {
    const { smoke } = await import('./lab/ui-smoke.mjs');
    smoke({ app, win, request, ready: () => backendReady }).catch(e => { console.error(e.stack); process.exitCode = 1; app.quit(); });
  }
  if (process.argv.includes('--lab-crash-smoke')) {
    const { crashSmoke } = await import('./lab/crash-smoke.mjs');
    crashSmoke({ request, ready: () => backendReady, backendPid: child.pid }).catch(e => { console.error(e.stack); process.exitCode = 1; app.quit(); });
  }
});
app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
app.on('window-all-closed', () => app.quit());
process.once('SIGTERM', () => app.quit());
process.once('SIGINT', () => app.quit());
app.on('before-quit', event => {
  if (allowQuit) return;
  event.preventDefault();
  if (stopping) return;
  if (win && !win.isDestroyed()) win.hide();
  updater?.dispose();
  void builtinBrowser?.dispose?.().catch(() => {});
  stop().then(async () => {
    try {
      if (updater) {
        app.releaseSingleInstanceLock();
        await updater.finalizeOnQuit();
      }
    } catch (e) {
      console.error('Desktop updater finalize:', e.message);
    }
    allowQuit = true;
    app.quit();
  }).catch(e => {
    console.error('Desktop shutdown:', e.message);
    // Never silently pretend cleanup succeeded. The scoped systemd UI unit has
    // an ExecStopPost fallback; the per-task deadline/lease still bound failures.
    process.exitCode = 1; allowQuit = true; app.quit();
  });
});
