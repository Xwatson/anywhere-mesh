import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build, transform } from 'esbuild';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const SRC = join(ROOT, 'src');
const DIST = join(ROOT, 'dist');
const args = new Set(process.argv.slice(2));
const doClient = args.has('--client') || (!args.has('--ui'));

const REL_TS_IMPORT_RE = /(from\s+['"]|import\s*\(\s*['"]|import\s+['"]|new\s+URL\(\s*['"])(\.\.?\/[^'"\n]+?)\.ts(['"])/g;

function rewriteImports(code: string, ext: '.mjs' | '.js'): string {
  return code.replace(REL_TS_IMPORT_RE, `$1$2${ext}$3`);
}

function ensureDir(p: string): void {
  mkdirSync(p, { recursive: true });
}

async function compileTsFile(srcPath: string, outPath: string, ext: '.mjs' | '.js', target: string): Promise<void> {
  const source = readFileSync(srcPath, 'utf8');
  const result = await transform(source, {
    loader: 'ts',
    format: 'esm',
    target,
    sourcefile: relative(ROOT, srcPath),
  });
  ensureDir(dirname(outPath));
  writeFileSync(outPath, rewriteImports(result.code, ext), 'utf8');
}

async function buildUi(): Promise<void> {
  const uiSrc = join(SRC, 'account-devices', 'ui');
  const uiOut = join(DIST, 'ui');
  rmSync(uiOut, { recursive: true, force: true });
  ensureDir(uiOut);
  let compiled = 0;
  for (const entry of readdirSync(uiSrc, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const srcPath = join(uiSrc, entry.name);
    if (entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts') && !entry.name.endsWith('.test.ts')) {
      const outPath = join(uiOut, entry.name.replace(/\.ts$/, '.js'));
      if (entry.name === 'app.ts') {
        // Bundle private UI modules into app.js, keeping the existing desktop and WAN asset lists.
        const result = await build({
          entryPoints: [srcPath], write: false, bundle: true, format: 'esm', target: 'es2022',
          external: ['./thread.ts', './session-cache.ts'],
        });
        writeFileSync(outPath, rewriteImports(result.outputFiles[0]!.text, '.js'), 'utf8');
      } else {
        await compileTsFile(srcPath, outPath, '.js', 'es2022');
      }
      compiled++;
    } else if (!entry.name.endsWith('.d.ts') && !entry.name.endsWith('.test.ts')) {
      copyFileSync(srcPath, join(uiOut, entry.name));
    }
  }
  console.log(`build:ui -> ${relative(ROOT, uiOut)} (${compiled} ts compiled)`);
}

const CLIENT_DIRS = [
  'desktop',
  'desktop-commander',
  'execution',
  'workspace',
  'browser',
  'plugins',
  'account-devices',
  'session-host',
  'reliability',
];

async function walkAndBuild(dir: string, outRoot: string, stats: { ts: number; copied: number }): Promise<void> {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'vendor' || entry.name === '__pycache__' || entry.name === 'lab' || entry.name === 'test') continue;
    const full = join(dir, entry.name);
    const rel = relative(SRC, full);
    if (entry.isDirectory()) {
      if (rel === join('account-devices', 'ui')) continue;
      await walkAndBuild(full, outRoot, stats);
      continue;
    }
    if (!entry.isFile() || entry.name.endsWith('.test.ts') || entry.name.endsWith('.test.mjs') || entry.name.endsWith('.d.ts')) continue;
    const ext = extname(entry.name);
    if (ext === '.ts') {
      const outPath = join(outRoot, rel.replace(/\.ts$/, '.mjs'));
      await compileTsFile(full, outPath, '.mjs', 'node24');
      stats.ts++;
    } else if (ext === '.mjs' || ext === '.cjs' || ext === '.json' || ext === '.sh' || ext === '.py' || ext === '.cs' || ext === '.ps1' || ext === '.nsi' || ext === '.png' || ext === '.example') {
      const outPath = join(outRoot, rel);
      ensureDir(dirname(outPath));
      copyFileSync(full, outPath);
      stats.copied++;
    }
  }
}

async function buildClient(): Promise<void> {
  const srcOut = join(DIST, 'src');
  rmSync(srcOut, { recursive: true, force: true });
  const stats = { ts: 0, copied: 0 };
  for (const sub of CLIENT_DIRS) {
    await walkAndBuild(join(SRC, sub), srcOut, stats);
  }
  // Mirror compiled UI into dist/src/account-devices/ui
  const uiOut = join(DIST, 'ui');
  const mirrorUi = join(srcOut, 'account-devices', 'ui');
  ensureDir(mirrorUi);
  for (const entry of readdirSync(uiOut, { withFileTypes: true })) {
    if (entry.isFile()) copyFileSync(join(uiOut, entry.name), join(mirrorUi, entry.name));
  }
  console.log(`build:client -> ${relative(ROOT, srcOut)} (${stats.ts} ts compiled, ${stats.copied} files copied)`);
}

await buildUi();
if (doClient) await buildClient();
