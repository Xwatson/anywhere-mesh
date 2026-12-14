// Safe, read-only local project discovery for Agent Skills (SKILL.md) and project MCP configs (.mcp.json).
// Runs locally on the user's device; never follows symlinks outside workspaceRoot and never leaks secret env/header values.
import { createHash } from 'node:crypto';
import { Worker, parentPort, workerData } from 'node:worker_threads';
import { openSync, closeSync, readSync, existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { basename, join, relative, sep } from 'node:path';

export interface DiscoveredProjectSkill {
  id: string;
  name: string;
  description: string;
  path: string;
  source: string;
  hasResources: boolean;
}

export interface DiscoveredProjectMcpServer {
  name: string;
  sourceFile: string;
  transport: 'stdio' | 'http';
  commandPreview: string;
  url: string;
  envKeys: string[];
  headerKeys: string[];
}

export interface ProjectDiscoverySnapshot {
  skills: DiscoveredProjectSkill[];
  mcpConfigs: DiscoveredProjectMcpServer[];
  scannedAt: number;
}

export const PROJECT_SKILL_ROOTS: readonly string[] = Object.freeze([
  '.agents/skills',
  '.claude/skills',
  '.codex/skills',
  '.cursor/skills',
  '.gemini/skills',
  'skills',
]);

export const PROJECT_MCP_FILES: readonly string[] = Object.freeze([
  '.mcp.json',
  '.cursor/mcp.json',
  '.vscode/mcp.json',
]);

const MAX_SKILLS = 64;
const MAX_MCP_CONFIGS = 32;
const MAX_SKILL_HEAD_BYTES = 12 * 1024;
const MAX_MCP_FILE_BYTES = 128 * 1024;
const CACHE_TTL_MS = 10_000;
const SKIP_SUBDIRS = new Set(['.git', 'node_modules', '__pycache__', 'dist', 'build', '.next']);
const RESOURCE_SUBDIRS = new Set(['scripts', 'references', 'examples', 'resources', 'assets']);

const discoveryCache = new Map<string, ProjectDiscoverySnapshot>();

function toPosixRel(rootReal: string, fullPath: string): string {
  return relative(rootReal, fullPath).split(sep).join('/');
}

function isInsideRoot(rootReal: string, targetPath: string): string | null {
  try {
    const targetReal = realpathSync(targetPath);
    const normRoot = process.platform === 'win32' ? rootReal.toLowerCase() : rootReal;
    const normTarget = process.platform === 'win32' ? targetReal.toLowerCase() : targetReal;
    if (normTarget === normRoot || normTarget.startsWith(normRoot.endsWith(sep) ? normRoot : normRoot + sep)) {
      return targetReal;
    }
    return null;
  } catch {
    return null;
  }
}

export function parseSkillFrontmatter(markdown: string, fallbackName: string): { name: string; description: string } {
  const normalized = String(markdown || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  let name = '';
  let description = '';
  let body = normalized;

  const fmMatch = normalized.match(/^---\s*\n([\s\S]*?)\n---(?:\s*\n|$)/);
  if (fmMatch) {
    const fm = fmMatch[1] || '';
    body = normalized.slice(fmMatch[0].length);
    const lines = fm.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const kv = line.match(/^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/);
      if (!kv) continue;
      const key = kv[1]!.toLowerCase();
      let val = kv[2]!.trim();
      if (val === '|' || val === '>' || val === '|-' || val === '>-') {
        const blockLines: string[] = [];
        while (i + 1 < lines.length && (/^\s+/.test(lines[i + 1]!) || !lines[i + 1]!.trim())) {
          i++;
          blockLines.push(lines[i]!.trim());
        }
        val = blockLines.filter(Boolean).join(' ').trim();
      } else if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1).trim();
      }
      if (key === 'name' && val) name = val;
      if (key === 'description' && val) description = val;
    }
  }

  if (!name) {
    const h1 = body.match(/^#\s+(.+)$/m);
    name = (h1 ? h1[1]!.trim() : fallbackName) || fallbackName;
  }

  if (!description) {
    for (const rawLine of body.split('\n')) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#') || line.startsWith('```') || line.startsWith('---')) continue;
      description = line.replace(/^[-*>\s]+/, '').trim();
      if (description) break;
    }
  }

  return {
    name: name.slice(0, 80) || fallbackName.slice(0, 80),
    description: description.replace(/\s+/g, ' ').slice(0, 260),
  };
}

function stripJsonc(raw: string): string {
  let out = '';
  let inStr = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    const next = raw[i + 1];
    if (inStr) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < raw.length && raw[i] !== '\n') i++;
      if (i < raw.length) out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < raw.length - 1 && !(raw[i] === '*' && raw[i + 1] === '/')) i++;
      i += 1;
      continue;
    }
    out += ch;
  }
  return out.replace(/,\s*([}\]])/g, '$1');
}

export function discoverProjectSkills(workspaceRoot: string): DiscoveredProjectSkill[] {
  if (!workspaceRoot || !existsSync(workspaceRoot)) return [];
  let rootReal: string;
  try {
    rootReal = realpathSync(workspaceRoot);
  } catch {
    return [];
  }

  const out: DiscoveredProjectSkill[] = [];
  const seenPaths = new Set<string>();
  const seenNames = new Set<string>();
  const seenIds = new Set<string>();

  const inspectSkillDir = (dirPath: string, sourceRoot: string, depth: number) => {
    if (out.length >= MAX_SKILLS || depth > 2) return;
    const realDir = isInsideRoot(rootReal, dirPath);
    if (!realDir) return;

    const skillFile = join(realDir, 'SKILL.md');
    let hasSkillFile = false;
    try {
      const st = lstatSync(skillFile);
      if (st.isFile() && isInsideRoot(rootReal, skillFile)) hasSkillFile = true;
    } catch {}

    if (hasSkillFile) {
      const relPath = toPosixRel(rootReal, skillFile);
      if (!seenPaths.has(relPath)) {
        seenPaths.add(relPath);
        try {
          const fd = openSync(skillFile, 'r');
          const buffer = Buffer.alloc(MAX_SKILL_HEAD_BYTES);
          let buf: Buffer;
          try {
            buf = buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, 0));
          } finally { closeSync(fd); }
          if (!buf.subarray(0, 1024).includes(0)) {
            const head = buf.toString('utf8');
            const dirName = basename(realDir);
            const meta = parseSkillFrontmatter(head, dirName);
            const slug = dirName.normalize('NFKC').toLowerCase();
            const id = /^[a-z0-9_-]{1,48}$/.test(slug) ? slug
              : /^[a-z0-9][a-z0-9_-]{0,47}$/i.test(meta.name) ? meta.name.toLowerCase()
              : 'skill-' + createHash('sha256').update(relPath).digest('hex').slice(0, 10);
            const nameKey = meta.name.toLowerCase();
            if (!seenIds.has(id) && !seenNames.has(nameKey)) {
              seenIds.add(id);
              seenNames.add(nameKey);
              let hasResources = false;
              try {
                const siblings = readdirSync(realDir, { withFileTypes: true });
                hasResources = siblings.some((e) => e.isDirectory() && RESOURCE_SUBDIRS.has(e.name.toLowerCase()));
              } catch {}
              out.push({
                id,
                name: meta.name,
                description: meta.description,
                path: relPath,
                source: sourceRoot,
                hasResources,
              });
            }
          }
        } catch {}
      }
      return;
    }

    if (depth >= 2) return;
    let entries: any[];
    try {
      entries = readdirSync(realDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return;
    }
    for (const ent of entries) {
      if (out.length >= MAX_SKILLS) break;
      if (ent.name.startsWith('.') || SKIP_SUBDIRS.has(ent.name)) continue;
      if (ent.isDirectory() || ent.isSymbolicLink()) {
        inspectSkillDir(join(realDir, ent.name), sourceRoot, depth + 1);
      }
    }
  };

  for (const relRoot of PROJECT_SKILL_ROOTS) {
    if (out.length >= MAX_SKILLS) break;
    const absRoot = join(rootReal, ...relRoot.split('/'));
    if (!existsSync(absRoot)) continue;
    const realRoot = isInsideRoot(rootReal, absRoot);
    if (!realRoot) continue;
    let entries: any[];
    try {
      entries = readdirSync(realRoot, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (out.length >= MAX_SKILLS) break;
      if (ent.name.startsWith('.') || SKIP_SUBDIRS.has(ent.name)) continue;
      if (ent.isDirectory() || ent.isSymbolicLink()) {
        inspectSkillDir(join(realRoot, ent.name), relRoot, 1);
      }
    }
  }

  return out;
}

function parseProjectMcpFileRaw(rootReal: string, relFile: string): Record<string, any> | null {
  const abs = join(rootReal, ...relFile.split('/'));
  if (!existsSync(abs)) return null;
  const realFile = isInsideRoot(rootReal, abs);
  if (!realFile) return null;
  try {
    const st = lstatSync(realFile);
    if (!st.isFile() || st.size > MAX_MCP_FILE_BYTES) return null;
    const text = readFileSync(realFile, 'utf8');
    const parsed = JSON.parse(stripJsonc(text));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const block =
      parsed.mcpServers && typeof parsed.mcpServers === 'object' && !Array.isArray(parsed.mcpServers)
        ? parsed.mcpServers
        : parsed.servers && typeof parsed.servers === 'object' && !Array.isArray(parsed.servers)
          ? parsed.servers
          : null;
    return block;
  } catch {
    return null;
  }
}

export function discoverProjectMcpConfigs(workspaceRoot: string): DiscoveredProjectMcpServer[] {
  if (!workspaceRoot || !existsSync(workspaceRoot)) return [];
  let rootReal: string;
  try {
    rootReal = realpathSync(workspaceRoot);
  } catch {
    return [];
  }

  const out: DiscoveredProjectMcpServer[] = [];
  const seen = new Set<string>();

  for (const relFile of PROJECT_MCP_FILES) {
    if (out.length >= MAX_MCP_CONFIGS) break;
    const block = parseProjectMcpFileRaw(rootReal, relFile);
    if (!block) continue;
    for (const [name, entry] of Object.entries<any>(block)) {
      if (out.length >= MAX_MCP_CONFIGS) break;
      if (!name || !entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const dedupeKey = `${relFile}:${name}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      const rawUrl = typeof entry.url === 'string' ? entry.url.trim() : typeof entry.serverUrl === 'string' ? entry.serverUrl.trim() : '';
      const rawCmd = typeof entry.command === 'string' ? entry.command.trim() : '';
      if (!rawUrl && !rawCmd) continue;
      const transport: 'stdio' | 'http' =
        rawUrl || entry.type === 'http' || entry.type === 'streamable-http' || entry.type === 'sse' ? 'http' : 'stdio';
      let origin = '';
      if (transport === 'http') {
        try { origin = new URL(rawUrl).origin; } catch { /* invalid config */ }
      }
      out.push({
        name: String(name).slice(0, 64),
        sourceFile: relFile,
        transport,
        commandPreview: transport === 'stdio' ? basename(rawCmd).slice(0, 80) : '',
        url: origin,
        envKeys: entry.env && typeof entry.env === 'object' ? Object.keys(entry.env).slice(0, 24) : [],
        headerKeys: entry.headers && typeof entry.headers === 'object' ? Object.keys(entry.headers).slice(0, 24) : [],
      });
    }
  }
  return out;
}

export function readProjectMcpConfigForImport(
  workspaceRoot: string,
  { serverName, sourceFile }: { serverName?: string | null; sourceFile?: string | null } = {},
): Record<string, any> {
  if (!workspaceRoot || !existsSync(workspaceRoot)) return {};
  const rootReal = realpathSync(workspaceRoot);
  const targets = sourceFile && PROJECT_MCP_FILES.includes(sourceFile) ? [sourceFile] : [...PROJECT_MCP_FILES];
  const collected: Record<string, any> = {};
  for (const relFile of targets) {
    const block = parseProjectMcpFileRaw(rootReal, relFile);
    if (!block) continue;
    for (const [name, entry] of Object.entries<any>(block)) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      if (serverName && name !== serverName) continue;
      if (!(name in collected)) collected[name] = entry;
    }
  }
  return collected;
}

export function discoverProjectContext(
  workspaceRoot: string,
  { force = false }: { force?: boolean } = {},
): ProjectDiscoverySnapshot {
  if (!workspaceRoot) return { skills: [], mcpConfigs: [], scannedAt: Date.now() };
  const cached = discoveryCache.get(workspaceRoot);
  if (!force && cached && Date.now() - cached.scannedAt < CACHE_TTL_MS) {
    return cached;
  }
  const snap: ProjectDiscoverySnapshot = {
    skills: discoverProjectSkills(workspaceRoot),
    mcpConfigs: discoverProjectMcpConfigs(workspaceRoot),
    scannedAt: Date.now(),
  };
  rememberSnapshot(workspaceRoot, snap);
  return snap;
}

function rememberSnapshot(workspaceRoot: string, snap: ProjectDiscoverySnapshot) {
  discoveryCache.set(workspaceRoot, snap);
  if (discoveryCache.size > 48) {
    const oldest = discoveryCache.keys().next().value;
    if (oldest) discoveryCache.delete(oldest);
  }
}

// Filesystem walks (including network-mounted directories) must not block RPC or heartbeats.
// Serialize background scans across projects and discard results invalidated during a scan.
type DiscoveryJob = { allowed: () => boolean; changed: () => void };
const pendingScans = new Map<string, DiscoveryJob>();
let activeScan: { root: string; worker: Worker } | undefined;
const emptySnapshot: ProjectDiscoverySnapshot = { skills: [], mcpConfigs: [], scannedAt: 0 };

export function cachedProjectContext(root: string): ProjectDiscoverySnapshot {
  return discoveryCache.get(root) ?? emptySnapshot;
}

export function scheduleProjectDiscovery(root: string, allowed: () => boolean, changed: () => void) {
  const cached = cachedProjectContext(root);
  if (Date.now() - cached.scannedAt >= CACHE_TTL_MS && !pendingScans.has(root)) {
    pendingScans.set(root, { allowed, changed });
    startNextScan();
  }
  return cachedProjectContext(root);
}

function startNextScan() {
  if (activeScan) return;
  for (const [root, job] of pendingScans) {
    if (!job.allowed()) { pendingScans.delete(root); discoveryCache.delete(root); continue; }
    let worker: Worker;
    try {
      worker = new Worker(new URL(import.meta.url), {
        // A file worker cannot inherit stdin-only Node flags such as --input-type.
        workerData: { job: 'telra-project-discovery', root }, env: {}, execArgv: [],
      });
    } catch { pendingScans.delete(root); continue; }
    activeScan = { root, worker };
    const timeout = setTimeout(() => void worker.terminate(), 15000);
    timeout.unref();
    worker.once('message', (snap: ProjectDiscoverySnapshot) => {
      if (pendingScans.get(root) !== job) return;
      if (!job.allowed()) { discoveryCache.delete(root); return; }
      const prev = cachedProjectContext(root);
      rememberSnapshot(root, snap);
      if (JSON.stringify(prev.skills) !== JSON.stringify(snap.skills) ||
          JSON.stringify(prev.mcpConfigs) !== JSON.stringify(snap.mcpConfigs)) job.changed();
    });
    worker.once('error', () => { /* retry on the next authorized poll */ });
    worker.once('exit', () => {
      clearTimeout(timeout);
      if (pendingScans.get(root) === job) pendingScans.delete(root);
      activeScan = undefined;
      startNextScan();
    });
    worker.unref();
    break;
  }
}

export function invalidateProjectDiscoveryCache(workspaceRoot?: string): void {
  if (workspaceRoot) {
    discoveryCache.delete(workspaceRoot);
    pendingScans.delete(workspaceRoot);
  } else {
    discoveryCache.clear();
    pendingScans.clear();
  }
  if (activeScan && (!workspaceRoot || activeScan.root === workspaceRoot)) void activeScan.worker.terminate();
}

if (parentPort && workerData?.job === 'telra-project-discovery') {
  parentPort.postMessage(discoverProjectContext(workerData.root));
}
