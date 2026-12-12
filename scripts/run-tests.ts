import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const SRC = join(ROOT, 'src');
const filters = process.argv.slice(2);

function collectTests(dir: string, out: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'vendor' || entry.name === '__pycache__') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectTests(full, out);
    } else if (entry.isFile() && /\.test\.(?:ts|mjs)$/.test(entry.name)) {
      const rel = relative(ROOT, full);
      if (!filters.length || filters.some(f => rel.includes(f))) {
        out.push(rel);
      }
    }
  }
}

const files: string[] = [];
collectTests(SRC, files);
files.sort();

if (!files.length) {
  console.error('No test files matched.');
  process.exit(1);
}

const res = spawnSync(process.execPath, ['--test', ...files], {
  cwd: ROOT,
  stdio: 'inherit',
  env: process.env,
});
process.exit(res.status ?? 1);
