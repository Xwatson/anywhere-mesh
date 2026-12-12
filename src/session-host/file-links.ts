const DEFAULT_PLACEHOLDER_ROOTS = [
  '/var/lib/anywhere-wan-agy',
  '/var/lib/anywhere-wan-codex',
  '/var/lib/anywhere-wan-claude',
];

function normalizeRoot(root: unknown): string {
  if (typeof root !== 'string') return '';
  let s = root.trim().replace(/\\/g, '/');
  if (!s) return '';
  if (/^\/[A-Za-z]:\//.test(s)) s = s.slice(1);
  s = s.replace(/\/+$/, '');
  if (!s || s === '/' || /^[A-Za-z]:$/.test(s)) return '';
  return s;
}

function collectRoots(cwd: unknown): string[] {
  const seen = new Set<string>();
  const list: string[] = [];
  for (const raw of [...DEFAULT_PLACEHOLDER_ROOTS, cwd]) {
    const norm = normalizeRoot(raw);
    if (!norm) continue;
    for (const candidate of [norm, encodeURI(norm)]) {
      if (candidate && !seen.has(candidate)) {
        seen.add(candidate);
        list.push(candidate);
      }
    }
  }
  list.sort((a, b) => b.length - a.length);
  return list;
}

function stripRootFromPath(rawPath: string, roots: string[]): string | null {
  let path = String(rawPath || '').replace(/\\/g, '/');
  if (/^\/[A-Za-z]:\//.test(path)) path = path.slice(1);
  const pathCmp = /^[A-Za-z]:\//.test(path) ? path[0]!.toLowerCase() + path.slice(1) : path;
  for (const root of roots) {
    const rootCmp = /^[A-Za-z]:\//.test(root) ? root[0]!.toLowerCase() + root.slice(1) : root;
    if (pathCmp === rootCmp || pathCmp === rootCmp + '/') {
      return '.';
    }
    if (pathCmp.startsWith(rootCmp + '/')) {
      const rel = path.slice(root.length + 1).replace(/^\/+/, '');
      return rel || '.';
    }
  }
  return null;
}

function rewriteLinkTarget(rawTarget: string, roots: string[]): string | null {
  const target = String(rawTarget || '').trim();
  if (!target) return null;
  if (/^file:\/\//i.test(target)) {
    try {
      const u = new URL(target);
      if (u.protocol !== 'file:') return null;
      if (u.hostname && u.hostname.toLowerCase() !== 'localhost') return null;
      const rel = stripRootFromPath(u.pathname || '', roots);
      if (rel === null) return null;
      return rel + (u.hash || '');
    } catch {
      return null;
    }
  }
  if (target.startsWith('/') || /^[A-Za-z]:[\\/]/.test(target)) {
    const hashIdx = target.indexOf('#');
    const pathPart = hashIdx >= 0 ? target.slice(0, hashIdx) : target;
    const hashPart = hashIdx >= 0 ? target.slice(hashIdx) : '';
    const rel = stripRootFromPath(pathPart, roots);
    if (rel === null) return null;
    return rel + hashPart;
  }
  return null;
}

function rewriteLinkLabel(rawLabel: string, roots: string[]): string {
  const trimmed = rawLabel.trim();
  const isCode = trimmed.length >= 2 && trimmed.startsWith('`') && trimmed.endsWith('`') && !trimmed.slice(1, -1).includes('`');
  const inner = isCode ? trimmed.slice(1, -1) : trimmed;
  const rewritten = rewriteLinkTarget(inner, roots);
  if (rewritten === null) return rawLabel;
  let display = rewritten;
  try { display = decodeURIComponent(rewritten); } catch {}
  return isCode ? '`' + display + '`' : display;
}

function findInlineCodeClose(line: string, startIdx: number, ticks: number): number {
  let i = startIdx;
  while (i < line.length) {
    if (line[i] === '`') {
      let run = 1;
      while (line[i + run] === '`') run++;
      if (run === ticks) return i;
      i += run;
      continue;
    }
    i++;
  }
  return -1;
}

function findMarkdownLinkInLine(
  line: string,
  startIdx: number,
): { rawLabel: string; rawTarget: string; endIdx: number } | null {
  let i = startIdx + 1;
  let inCode = false;
  while (i < line.length) {
    const ch = line[i];
    if (ch === '\\' && !inCode && i + 1 < line.length) { i += 2; continue; }
    if (ch === '`') inCode = !inCode;
    else if (!inCode && ch === ']') break;
    i++;
  }
  if (i >= line.length || line[i] !== ']' || line[i + 1] !== '(') return null;
  const rawLabel = line.slice(startIdx + 1, i);
  if (!rawLabel.trim()) return null;
  let j = i + 2;
  let depth = 0;
  while (j < line.length) {
    const ch = line[j]!;
    if (depth === 0 && /\s/.test(ch)) return null;
    if (ch === '(') depth++;
    else if (ch === ')') {
      if (depth === 0) break;
      depth--;
    }
    j++;
  }
  if (j >= line.length || line[j] !== ')') return null;
  const rawTarget = line.slice(i + 2, j).trim();
  if (!rawTarget) return null;
  return { rawLabel, rawTarget, endIdx: j + 1 };
}

function sanitizeLine(line: string, roots: string[]): string {
  let out = '';
  let cursor = 0;
  let plainStart = 0;
  const flush = (end: number) => {
    if (end > plainStart) out += line.slice(plainStart, end);
  };
  while (cursor < line.length) {
    const ch = line[cursor];
    if (ch === '\\' && cursor + 1 < line.length) {
      cursor += 2;
      continue;
    }
    if (ch === '`') {
      let ticks = 1;
      while (line[cursor + ticks] === '`') ticks++;
      const close = findInlineCodeClose(line, cursor + ticks, ticks);
      if (close >= 0) {
        cursor = close + ticks;
        continue;
      }
      cursor += ticks;
      continue;
    }
    if (ch === '[') {
      const link = findMarkdownLinkInLine(line, cursor);
      if (link) {
        const rewritten = rewriteLinkTarget(link.rawTarget, roots);
        if (rewritten !== null) {
          flush(cursor);
          const cleanLabel = rewriteLinkLabel(link.rawLabel, roots);
          out += `[${cleanLabel}](${rewritten})`;
          cursor = plainStart = link.endIdx;
          continue;
        }
        cursor = link.endIdx;
        continue;
      }
    }
    if (ch === '<' && /^<file:\/\/(?:localhost)?\/[^\s<>]+>/i.test(line.slice(cursor))) {
      const endAngle = line.indexOf('>', cursor + 1);
      if (endAngle > cursor) {
        const rawUrl = line.slice(cursor + 1, endAngle);
        const rewritten = rewriteLinkTarget(rawUrl, roots);
        if (rewritten !== null) {
          flush(cursor);
          const pathOnly = rewritten.split('#')[0]!;
          let decoded = pathOnly;
          try { decoded = decodeURIComponent(pathOnly); } catch {}
          const base = decoded.split('/').filter(Boolean).at(-1) || decoded;
          out += `[${base}](${rewritten})`;
          cursor = plainStart = endAngle + 1;
          continue;
        }
        cursor = endAngle + 1;
        continue;
      }
    }
    if ((ch === 'f' || ch === 'F') && /^file:\/\/(?:localhost)?\//i.test(line.slice(cursor))) {
      const m = line.slice(cursor).match(/^file:\/\/(?:localhost)?\/[^\s<>()`"'\]]+/i);
      if (m) {
        const rawUrl = m[0].replace(/[.,;:!?。，；：！？]+$/, '');
        const rewritten = rewriteLinkTarget(rawUrl, roots);
        if (rewritten !== null) {
          flush(cursor);
          const pathOnly = rewritten.split('#')[0]!;
          let decoded = pathOnly;
          try { decoded = decodeURIComponent(pathOnly); } catch {}
          const base = decoded.split('/').filter(Boolean).at(-1) || decoded;
          out += `[${base}](${rewritten})`;
          cursor = plainStart = cursor + rawUrl.length;
          continue;
        }
        cursor += rawUrl.length;
        continue;
      }
    }
    cursor++;
  }
  flush(line.length);
  return out;
}

/**
 * Strip placeholder server working directories (such as /var/lib/anywhere-wan-agy
 * or the runtime cwd) from Markdown file links and bare file:// autolinks while
 * leaving fenced code blocks, inline code spans, and real device paths untouched.
 */
export function sanitizeHostPlaceholderLinks(text: string, cwd = ''): string {
  if (typeof text !== 'string' || !text) return text;
  const roots = collectRoots(cwd);
  if (!roots.length) return text;
  const lower = text.toLowerCase();
  if (!roots.some((r) => lower.includes(r.toLowerCase()))) return text;

  const parts = text.split(/(\r?\n)/);
  let fenceChar = '';
  let fenceLen = 0;
  for (let i = 0; i < parts.length; i += 2) {
    const line = parts[i]!;
    if (fenceChar) {
      const trimmed = line.trim();
      if (trimmed.length >= fenceLen && trimmed === fenceChar.repeat(trimmed.length)) {
        fenceChar = '';
        fenceLen = 0;
      }
      continue;
    }
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (fenceMatch && !(fenceMatch[1]![0] === '`' && fenceMatch[2]!.includes('`'))) {
      fenceChar = fenceMatch[1]![0]!;
      fenceLen = fenceMatch[1]!.length;
      continue;
    }
    const lineLower = line.toLowerCase();
    if (roots.some((r) => lineLower.includes(r.toLowerCase()))) {
      parts[i] = sanitizeLine(line, roots);
    }
  }
  return parts.join('');
}
