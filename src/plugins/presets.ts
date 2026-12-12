import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

export interface PluginPreset {
  presetId: string;
  id: string;
  name: string;
  description: string;
  category: 'browser' | 'computer-use' | 'general';
  risk: 'low' | 'medium' | 'high';
  transport: 'stdio' | 'http';
  command?: string;
  args?: string[];
  url?: string;
  access: 'full' | 'read';
  runtimeHint: string;
  setupHint: string;
  homepage: string;
}

export interface DetectedRuntimes {
  platform: NodeJS.Platform;
  node: boolean;
  npx: boolean;
  uvx: boolean;
  python: boolean;
  docker: boolean;
}

function pathDelimiterFor(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? ';' : ':';
}

function isDir(dir: string | undefined): dir is string {
  try {
    return Boolean(dir) && statSync(dir!).isDirectory();
  } catch {
    return false;
  }
}

function safeDirEntries(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function isExecutableFile(filePath: string, platform: NodeJS.Platform = process.platform): boolean {
  try {
    if (!statSync(filePath).isFile()) return false;
    if (platform !== 'win32') accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function parseVersionParts(name: string) {
  const m = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(.*)$/.exec(String(name || '').trim());
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2] ?? 0),
    patch: Number(m[3] ?? 0),
    prerelease: m[4] || '',
  };
}

function compareSemverDesc(a: string, b: string): number {
  const pa = parseVersionParts(a);
  const pb = parseVersionParts(b);
  if (pa && pb) {
    if (pa.major !== pb.major) return pb.major - pa.major;
    if (pa.minor !== pb.minor) return pb.minor - pa.minor;
    if (pa.patch !== pb.patch) return pb.patch - pa.patch;
    if (Boolean(pa.prerelease) !== Boolean(pb.prerelease)) return pa.prerelease ? 1 : -1;
  } else if (pa) {
    return -1;
  } else if (pb) {
    return 1;
  }
  return String(b).localeCompare(String(a));
}

function matchVersionPrefix(installedSorted: string[], rawSpec: string | null): string | null {
  const spec = String(rawSpec || '').trim();
  if (!spec || spec === 'system' || spec === 'none') return null;
  if (spec === 'node' || spec === 'stable') return installedSorted[0] || null;
  const clean = spec.replace(/^v/i, '');
  return (
    installedSorted.find((v) => {
      const cv = v.replace(/^v/i, '');
      return cv === clean || cv.startsWith(clean + '.');
    }) || null
  );
}

function resolveNvmDefaultSpec(nvmDir: string): string | null {
  const aliasRoot = join(nvmDir, 'alias');
  let current = 'default';
  const visited = new Set<string>();
  for (let depth = 0; depth < 8; depth++) {
    if (!current || visited.has(current)) break;
    visited.add(current);
    if (current.includes('..') || current.startsWith('/') || current.startsWith('\\')) break;
    const aliasFile = join(aliasRoot, ...current.split('/'));
    let next: string | null = null;
    try {
      if (statSync(aliasFile).isFile()) {
        next = readFileSync(aliasFile, 'utf8').trim();
      }
    } catch {}
    if (!next) return current === 'default' ? null : current;
    current = next;
  }
  return current === 'default' ? null : current;
}

function resolveNvmBinDirs(home: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const out: string[] = [];
  const xdgConfig = env.XDG_CONFIG_HOME || join(home, '.config');
  const candidates = [env.NVM_DIR, join(home, '.nvm'), join(xdgConfig, 'nvm')].filter(Boolean) as string[];
  const seenRoots = new Set<string>();
  for (const nvmDir of candidates) {
    if (seenRoots.has(nvmDir) || !isDir(nvmDir)) continue;
    seenRoots.add(nvmDir);
    const currentBin = join(nvmDir, 'current', 'bin');
    if (isDir(currentBin)) out.push(currentBin);
    const versionsDir = join(nvmDir, 'versions', 'node');
    if (!isDir(versionsDir)) continue;
    const installed = safeDirEntries(versionsDir)
      .filter((name) => isDir(join(versionsDir, name, 'bin')))
      .sort(compareSemverDesc);
    if (!installed.length) continue;
    const defaultSpec = resolveNvmDefaultSpec(nvmDir);
    const preferred = matchVersionPrefix(installed, defaultSpec);
    if (preferred) out.push(join(versionsDir, preferred, 'bin'));
    for (const ver of installed.slice(0, 3)) {
      if (ver !== preferred) out.push(join(versionsDir, ver, 'bin'));
    }
  }
  return out;
}

function resolveFnmBinDirs(
  home: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const out: string[] = [];
  const xdgData = env.XDG_DATA_HOME || join(home, '.local', 'share');
  const candidates = [
    env.FNM_DIR,
    join(home, '.fnm'),
    join(xdgData, 'fnm'),
    ...(platform === 'darwin' ? [join(home, 'Library', 'Application Support', 'fnm')] : []),
  ].filter(Boolean) as string[];
  const seenRoots = new Set<string>();
  for (const fnmDir of candidates) {
    if (seenRoots.has(fnmDir) || !isDir(fnmDir)) continue;
    seenRoots.add(fnmDir);
    for (const sub of [join(fnmDir, 'current', 'bin'), join(fnmDir, 'aliases', 'default', 'bin')]) {
      if (isDir(sub)) out.push(sub);
    }
    const versionsDir = join(fnmDir, 'node-versions');
    if (!isDir(versionsDir)) continue;
    const installed = safeDirEntries(versionsDir)
      .filter((name) => isDir(join(versionsDir, name, 'installation', 'bin')))
      .sort(compareSemverDesc);
    for (const ver of installed.slice(0, 2)) {
      out.push(join(versionsDir, ver, 'installation', 'bin'));
    }
  }
  return out;
}

export function buildEnrichedPath(
  basePath?: string,
  {
    toolsDir = null,
    platform = process.platform,
    homeDir = homedir(),
    env = process.env,
  }: { toolsDir?: string | null; platform?: NodeJS.Platform; homeDir?: string; env?: NodeJS.ProcessEnv } = {},
): string {
  const home = homeDir;
  const pathDelim = pathDelimiterFor(platform);
  const effectiveBase = basePath ?? (env.PATH || env.Path || '');
  const extra: string[] = [];
  if (platform === 'win32') {
    const appData = env.APPDATA || join(home, 'AppData', 'Roaming');
    const localAppData = env.LOCALAPPDATA || join(home, 'AppData', 'Local');
    const pf = env.PROGRAMFILES || 'C:\\Program Files';
    const cargoBin = join(env.CARGO_HOME || join(home, '.cargo'), 'bin');
    const voltaBin = join(env.VOLTA_HOME || join(home, '.volta'), 'bin');
    extra.push(
      join(appData, 'npm'),
      join(home, '.local', 'bin'),
      cargoBin,
      ...(env.NVM_SYMLINK ? [env.NVM_SYMLINK] : []),
      ...(isDir(voltaBin) ? [voltaBin] : []),
      join(pf, 'nodejs'),
      join(localAppData, 'Programs', 'nodejs'),
      join(localAppData, 'Programs', 'Python', 'Launcher'),
    );
  } else {
    const xdgData = env.XDG_DATA_HOME || join(home, '.local', 'share');
    const cargoBin = join(env.CARGO_HOME || join(home, '.cargo'), 'bin');
    const voltaBin = join(env.VOLTA_HOME || join(home, '.volta'), 'bin');
    const miseShims = join(env.MISE_DATA_DIR || join(xdgData, 'mise'), 'shims');
    const asdfShims = join(env.ASDF_DATA_DIR || join(home, '.asdf'), 'shims');
    const nodenvShims = join(env.NODENV_ROOT || join(home, '.nodenv'), 'shims');
    const pnpmHome = env.PNPM_HOME || (platform === 'darwin' ? join(home, 'Library', 'pnpm') : join(xdgData, 'pnpm'));
    const bunBin = join(env.BUN_INSTALL || join(home, '.bun'), 'bin');
    const npmPrefixBin = join(env.NPM_CONFIG_PREFIX || join(home, '.npm-global'), 'bin');
    const nBin = join(env.N_PREFIX || join(home, 'n'), 'bin');
    const optionalDirs = [
      env.UV_TOOL_BIN_DIR,
      voltaBin,
      ...resolveNvmBinDirs(home, env),
      ...resolveFnmBinDirs(home, env, platform),
      miseShims,
      asdfShims,
      nodenvShims,
      pnpmHome,
      bunBin,
      npmPrefixBin,
      nBin,
      ...(platform === 'darwin' ? [] : ['/home/linuxbrew/.linuxbrew/bin', '/snap/bin']),
    ].filter(isDir);

    extra.push(
      join(home, '.local', 'bin'),
      cargoBin,
      ...optionalDirs,
      ...(platform === 'darwin' ? ['/opt/homebrew/bin', '/opt/homebrew/sbin'] : []),
      '/usr/local/bin',
      '/usr/bin',
      '/bin',
    );
  }
  // Keep bundled toolsDir as a fallback after user/manager runtimes so a system/nvm
  // npx does not accidentally pick up a mismatched bundled node binary.
  if (toolsDir && existsSync(toolsDir)) extra.push(toolsDir);
  const seen = new Set<string>();
  const parts: string[] = [];
  for (const dir of [...String(effectiveBase || '').split(pathDelim), ...extra]) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    const key = platform === 'win32' ? trimmed.toLowerCase() : trimmed;
    if (seen.has(key)) continue;
    seen.add(key);
    parts.push(trimmed);
  }
  return parts.join(pathDelim);
}

export function findExecutableOnPath(
  cmd: string,
  pathStr: string,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (!cmd) return null;
  if (isAbsolute(cmd) || cmd.includes('/') || cmd.includes('\\')) {
    return isExecutableFile(cmd, platform) ? cmd : null;
  }
  const pathDelim = pathDelimiterFor(platform);
  const dirs = String(pathStr || '')
    .split(pathDelim)
    .filter(Boolean);
  const exts =
    platform === 'win32' ? (/\.(?:exe|cmd|bat|com)$/i.test(cmd) ? [''] : ['.exe', '.cmd', '.bat', '']) : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const full = join(dir, ext && cmd.toLowerCase().endsWith(ext) ? cmd : cmd + ext);
      if (isExecutableFile(full, platform)) return full;
    }
  }
  return null;
}

export function detectRuntimes({
  toolsDir = null,
  platform = process.platform,
  homeDir = homedir(),
  env = process.env,
}: { toolsDir?: string | null; platform?: NodeJS.Platform; homeDir?: string; env?: NodeJS.ProcessEnv } = {}): DetectedRuntimes {
  const pathStr = buildEnrichedPath(undefined, { toolsDir, platform, homeDir, env });
  const bundledNode = toolsDir ? join(toolsDir, platform === 'win32' ? 'node.exe' : 'node') : null;
  const bundledNpxJs = toolsDir ? join(toolsDir, 'node_modules', 'npm', 'bin', 'npx-cli.js') : null;
  const nodePath =
    findExecutableOnPath('node', pathStr, platform) || (bundledNode && existsSync(bundledNode) ? bundledNode : process.execPath);
  const npxPath =
    findExecutableOnPath('npx', pathStr, platform) ||
    (bundledNode && existsSync(bundledNode) && bundledNpxJs && existsSync(bundledNpxJs) ? bundledNpxJs : null);
  const uvxPath = findExecutableOnPath('uvx', pathStr, platform);
  const pythonPath =
    findExecutableOnPath(platform === 'win32' ? 'python' : 'python3', pathStr, platform) ||
    findExecutableOnPath('python', pathStr, platform);
  const dockerPath = findExecutableOnPath('docker', pathStr, platform);
  return {
    platform,
    node: Boolean(nodePath),
    npx: Boolean(npxPath),
    uvx: Boolean(uvxPath),
    python: Boolean(pythonPath),
    docker: Boolean(dockerPath),
  };
}

export function getPluginPresets(platform: NodeJS.Platform = process.platform): PluginPreset[] {
  const computerUsePresets: PluginPreset[] = [];
  if (platform === 'win32') {
    computerUsePresets.push({
      presetId: 'windows-mcp',
      id: 'windows-mcp',
      name: 'Windows Computer Use',
      description: '基于 Windows 原生 UI Automation 控制桌面应用、窗口与键鼠（CursorTouch/Windows-MCP）。',
      category: 'computer-use',
      risk: 'high',
      transport: 'stdio',
      command: 'uvx',
      args: ['windows-mcp'],
      access: 'full',
      runtimeHint: 'uvx',
      setupHint: '需要本机已安装 uv（uvx）。开启后 AI 可截屏并直接操控你的 Windows 桌面与应用，请务必在有人看管时使用。',
      homepage: 'https://github.com/CursorTouch/Windows-MCP',
    });
  } else if (platform === 'darwin') {
    computerUsePresets.push({
      presetId: 'macos-mcp',
      id: 'macos-mcp',
      name: 'macOS Computer Use',
      description: '基于 macOS Accessibility API 与 AppleScript 控制本机桌面应用与窗口（CursorTouch/MacOS-MCP）。',
      category: 'computer-use',
      risk: 'high',
      transport: 'stdio',
      command: 'uvx',
      args: ['macos-mcp'],
      access: 'full',
      runtimeHint: 'uvx',
      setupHint: '需要本机已安装 uv（uvx），并在「系统设置 → 隐私与安全性」中为 Telra 开启「辅助功能」和「屏幕录制」权限。',
      homepage: 'https://github.com/CursorTouch/MacOS-MCP',
    });
  }
  computerUsePresets.push({
    presetId: 'computer-use-mcp',
    id: 'computer-use',
    name: '跨平台 Computer Use (nut.js)',
    description: '开源跨平台桌面键鼠与屏幕控制 MCP（domdomegg/computer-use-mcp），支持 Windows / macOS / Linux。',
    category: 'computer-use',
    risk: 'high',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', 'computer-use-mcp@latest'],
    access: 'full',
    runtimeHint: 'npx',
    setupHint: '开启后 AI 可直接移动鼠标、点击与输入键盘。macOS 需授予辅助功能/屏幕录制权限；Linux 建议在 X11 会话下使用。',
    homepage: 'https://github.com/domdomegg/computer-use-mcp',
  });

  return [
    {
      presetId: 'chrome-devtools-autoconnect',
      id: 'chrome-devtools',
      name: 'Chrome 官方接管（复用登录态）',
      description: 'Google 官方 chrome-devtools-mcp --autoConnect，免装浏览器扩展直接连接你日常已登录的 Chrome（需 Chrome 144+）。',
      category: 'browser',
      risk: 'medium',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', 'chrome-devtools-mcp@latest', '--autoConnect'],
      access: 'full',
      runtimeHint: 'npx',
      setupHint:
        '使用步骤：① 在日常 Chrome 地址栏打开 chrome://inspect/#remote-debugging 并开启远程调试开关；② 启用此插件；③ 首次操作时在 Chrome 弹出的授权提示中点击「允许」即可复用所有已登录标签页。',
      homepage: 'https://github.com/ChromeDevTools/chrome-devtools-mcp',
    },
    {
      presetId: 'playwright-extension',
      id: 'playwright-browser',
      name: 'Playwright 浏览器扩展（复用登录态）',
      description: '通过官方 Playwright MCP Bridge 浏览器扩展接管 Chrome / Edge 真实已登录标签页，绕开调试端口限制。',
      category: 'browser',
      risk: 'medium',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@playwright/mcp@latest', '--extension'],
      access: 'full',
      runtimeHint: 'npx',
      setupHint:
        '使用步骤：① 在日常 Chrome / Edge 安装「Playwright MCP Bridge」扩展；② 启用此插件后，AI 即可直接操作你当前浏览器中已登录的网页。',
      homepage: 'https://github.com/microsoft/playwright-mcp',
    },
    {
      presetId: 'browsermcp',
      id: 'browsermcp',
      name: 'BrowserMCP（标签组隔离复用登录态）',
      description: '配合 Chrome 扩展复用真实浏览器登录态，并将 AI 打开的标签页自动归入独立彩色标签组，不打扰日常浏览。',
      category: 'browser',
      risk: 'medium',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@jackwener/browsermcp@latest'],
      access: 'full',
      runtimeHint: 'npx',
      setupHint: '使用步骤：在日常 Chrome 安装 BrowserMCP Connector 扩展并连接本地服务，随后启用此插件即可。',
      homepage: 'https://github.com/jackwener/browsermcp',
    },
    ...computerUsePresets,
    {
      presetId: 'context7',
      id: 'context7',
      name: 'Context7 实时开源文档',
      description: '为 AI 实时查询最新版开源框架与库文档（@upstash/context7-mcp），通用只读开发插件示例。',
      category: 'general',
      risk: 'low',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@upstash/context7-mcp@latest'],
      access: 'read',
      runtimeHint: 'npx',
      setupHint: '开箱即用，无需额外配置。你也可以通过下方「导入 MCP JSON」或「搜索开源 MCP Registry」安装任意第三方 MCP 插件。',
      homepage: 'https://github.com/upstash/context7',
    },
  ];
}

function registryServerToCandidate(entry: any) {
  const srv = entry?.server ?? entry;
  if (!srv || typeof srv !== 'object' || !srv.name) return null;
  const packages = Array.isArray(srv.packages) ? srv.packages : [];
  const remotes = Array.isArray(srv.remotes) ? srv.remotes : [];
  const rawName = String(srv.name);
  const shortName = rawName.split('/').pop() || rawName;
  const title = String(srv.title || shortName).slice(0, 64);
  const description = String(srv.description || '').slice(0, 220);
  const website =
    typeof srv.websiteUrl === 'string'
      ? srv.websiteUrl
      : typeof srv.repository?.url === 'string'
        ? srv.repository.url
        : '';

  // Prefer npm stdio package, then pypi uvx package, then Streamable HTTP remote.
  const npmPkg = packages.find((p: any) => (p.registryType === 'npm' || p.registry_type === 'npm') && p.identifier);
  if (npmPkg) {
    const idSpec = npmPkg.version ? `${npmPkg.identifier}@${npmPkg.version}` : `${npmPkg.identifier}@latest`;
    return {
      registryName: rawName,
      name: title,
      description,
      homepage: website,
      transport: 'stdio' as const,
      command: 'npx',
      args: ['-y', idSpec],
      runtimeHint: 'npx',
      envKeys: Array.isArray(npmPkg.environmentVariables)
        ? npmPkg.environmentVariables.slice(0, 8).map((e: any) => String(e.name || '')).filter(Boolean)
        : [],
    };
  }
  const pypiPkg = packages.find((p: any) => (p.registryType === 'pypi' || p.registry_type === 'pypi') && p.identifier);
  if (pypiPkg) {
    return {
      registryName: rawName,
      name: title,
      description,
      homepage: website,
      transport: 'stdio' as const,
      command: 'uvx',
      args: [String(pypiPkg.identifier)],
      runtimeHint: 'uvx',
      envKeys: Array.isArray(pypiPkg.environmentVariables)
        ? pypiPkg.environmentVariables.slice(0, 8).map((e: any) => String(e.name || '')).filter(Boolean)
        : [],
    };
  }
  const httpRemote = remotes.find((r: any) => typeof r?.url === 'string' && /^https?:\/\//i.test(r.url));
  if (httpRemote) {
    return {
      registryName: rawName,
      name: title,
      description,
      homepage: website,
      transport: 'http' as const,
      url: httpRemote.url,
      runtimeHint: 'http',
      envKeys: [] as string[],
    };
  }
  return null;
}

export async function searchMcpRegistry(
  query = '',
  { limit = 12, timeoutMs = 10000 }: { limit?: number; timeoutMs?: number } = {},
): Promise<{ ok: boolean; error?: string; items: any[] }> {
  const q = String(query || '').trim().slice(0, 120);
  const url = new URL('https://registry.modelcontextprotocol.io/v0/servers');
  url.searchParams.set('limit', String(Math.min(25, Math.max(1, Number(limit) || 12))));
  if (q) url.searchParams.set('search', q);
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: { Accept: 'application/json', 'User-Agent': 'Telra/0.9' },
      signal: ac.signal,
    });
    if (!res.ok) throw Error(`REGISTRY_HTTP_${res.status}`);
    const json: any = await res.json();
    const list = Array.isArray(json?.servers) ? json.servers : [];
    const seen = new Set<string>();
    const items: any[] = [];
    for (const entry of list) {
      const item = registryServerToCandidate(entry);
      if (!item || seen.has(item.registryName)) continue;
      seen.add(item.registryName);
      items.push(item);
    }
    return { ok: true, items };
  } catch (err: any) {
    return {
      ok: false,
      error: err?.name === 'AbortError' ? 'REGISTRY_TIMEOUT' : err?.message || 'REGISTRY_UNAVAILABLE',
      items: [],
    };
  } finally {
    clearTimeout(timer);
  }
}

export function probeSpawnVersion(cmd: string, args: string[], pathStr: string): boolean {
  try {
    const r = spawnSync(cmd, args, {
      encoding: 'utf8',
      timeout: 2500,
      windowsHide: true,
      env: { ...process.env, PATH: pathStr },
    });
    return r.status === 0;
  } catch {
    return false;
  }
}
