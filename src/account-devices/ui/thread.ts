import { buildLineDiff, parsePatchSections, renderMathNode, renderMermaidToSvg, svgToDataUrl } from './rich-render.ts';

export function element(tag: string, text?: any, className?: string): any {
  const result = document.createElement(tag);
  if (text !== undefined) result.textContent = text;
  if (className) result.className = className;
  return result;
}

export function formatTokenCount(n) {
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return '0';
  if (n >= 999500) {
    if (n >= 1000000 && n <= 1055000) return '1M';
    return (n / 1000000).toFixed(1).replace(/\.0$/, '') + 'M';
  }
  if (n >= 1000) return (n / 1000).toFixed(1).replace(/\.0$/, '') + 'k';
  return String(Math.round(n));
}

export function icon(name) {
  const ns = 'http://www.w3.org/2000/svg';
  const graphic = document.createElementNS(ns, 'svg');
  graphic.setAttribute('class', 'icon');
  graphic.setAttribute('aria-hidden', 'true');
  const shape = document.createElementNS(ns, 'use');
  shape.setAttribute('href', '#i-' + name);
  graphic.append(shape);
  return graphic;
}

// Construct text nodes even when model output or a file contains HTML.
const ALERT_LABELS = { NOTE: '说明', TIP: '提示', IMPORTANT: '重要', WARNING: '注意', CAUTION: '警告' };

const SERVER_PLACEHOLDER_ROOTS = [
  '/var/lib/anywhere-wan-agy',
  '/var/lib/anywhere-wan-codex',
];

function stripServerPlaceholderRoot(rawPath) {
  const path = String(rawPath || '').replace(/\\/g, '/');
  for (const root of SERVER_PLACEHOLDER_ROOTS) {
    if (path === root || path === root + '/') return { path: '.', stripped: true };
    if (path.startsWith(root + '/')) {
      const rel = path.slice(root.length + 1).replace(/^\/+/, '');
      return { path: rel || '.', stripped: true };
    }
  }
  return { path: rawPath, stripped: false };
}

function resolveWorkspacePath(relPath, workspaceRoot) {
  const root = typeof workspaceRoot === 'string' ? workspaceRoot.trim() : '';
  if (!root || !relPath) return relPath;
  if (
    relPath.startsWith('/') ||
    relPath.startsWith('\\') ||
    relPath.startsWith('#') ||
    /^[A-Za-z]:[\\/]/.test(relPath) ||
    /^[a-z][a-z0-9+.-]*:/i.test(relPath)
  ) {
    return relPath;
  }
  const cleaned = relPath.replace(/^(?:\.\/)+/, '').replace(/\\/g, '/');
  if (!cleaned || cleaned === '.') return root;
  const parts = cleaned.split('/').filter(Boolean);
  if (parts.includes('..')) return relPath;
  const winStyle = /^[A-Za-z]:[\\/]/.test(root) || root.includes('\\');
  const sep = winStyle ? '\\' : '/';
  const base = root.replace(/[\\/]+$/, '');
  return base + sep + parts.join(sep);
}

function parseFileUrl(rawUrl, ctx: any = null) {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'file:') return null;
    let path = decodeURIComponent(u.pathname || '');
    if (/^\/[A-Za-z]:\//.test(path)) path = path.slice(1);
    const hashMatch = (u.hash || '').match(/^#L(\d+)(?:-L?(\d+))?$/i);
    const lineRange = hashMatch ? (hashMatch[2] ? `${hashMatch[1]}-${hashMatch[2]}` : hashMatch[1]) : '';
    const hostOk = !u.hostname || u.hostname.toLowerCase() === 'localhost';
    const { path: strippedPath, stripped } = hostOk ? stripServerPlaceholderRoot(path) : { path, stripped: false };
    const finalPath = stripped
      ? resolveWorkspacePath(strippedPath, ctx?.workspaceRoot)
      : (strippedPath || rawUrl);
    return { path: finalPath, lineRange, stripped, rawUrl: stripped ? '' : rawUrl };
  } catch {
    return null;
  }
}

function parseRelativeFileTarget(rawTarget, ctx: any = null) {
  if (/^conversation:\/\//i.test(rawTarget) || rawTarget.startsWith('#')) {
    return { path: rawTarget, lineRange: '', stripped: false, rawUrl: '' };
  }
  const hashIdx = rawTarget.indexOf('#');
  let pathPart = rawTarget;
  let lineRange = '';
  if (hashIdx > 0) {
    const hashMatch = rawTarget.slice(hashIdx).match(/^#L(\d+)(?:-L?(\d+))?$/i);
    if (hashMatch) {
      pathPart = rawTarget.slice(0, hashIdx);
      lineRange = hashMatch[2] ? `${hashMatch[1]}-${hashMatch[2]}` : hashMatch[1];
    }
  }
  let decoded = pathPart;
  try { decoded = decodeURIComponent(pathPart); } catch {}
  const { path: strippedPath, stripped } = stripServerPlaceholderRoot(decoded);
  const finalPath = resolveWorkspacePath(strippedPath, ctx?.workspaceRoot);
  return { path: finalPath, lineRange, stripped, rawUrl: '' };
}

function cleanPlaceholderLabel(label) {
  const trimmed = String(label || '').trim();
  if (!trimmed) return label;
  if (/^file:\/\//i.test(trimmed)) {
    const info = parseFileUrl(trimmed);
    if (info?.stripped) return info.lineRange ? `${info.path}:${info.lineRange}` : info.path;
  }
  const stripped = stripServerPlaceholderRoot(trimmed);
  return stripped.stripped ? stripped.path : label;
}

function makeFileChip(label, copyPath, lineRange = '', rawUrl = '') {
  const btn = element('button', undefined, 'md-file');
  btn.type = 'button';
  btn.dataset.copyText = copyPath;
  if (rawUrl && rawUrl !== copyPath) btn.dataset.rawUrl = rawUrl;
  if (lineRange) btn.dataset.lineRange = lineRange;
  const showRange = lineRange && !label.includes(lineRange) && !/#L\d+/i.test(label);
  btn.append(icon('file'), element('span', label));
  if (showRange) btn.append(element('small', ':' + lineRange));
  return btn;
}

function unwrapCodeLabel(rawLabel) {
  const trimmed = rawLabel.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('`') && trimmed.endsWith('`') && !trimmed.slice(1, -1).includes('`')) {
    return trimmed.slice(1, -1);
  }
  return rawLabel;
}

function findMarkdownLink(text, startIdx) {
  let i = startIdx + 1;
  let inCode = false;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\n') return null;
    if (ch === '`') inCode = !inCode;
    else if (!inCode && ch === ']') break;
    i++;
  }
  if (i >= text.length || text[i] !== ']' || text[i + 1] !== '(') return null;
  const rawLabel = text.slice(startIdx + 1, i);
  if (!rawLabel.trim()) return null;
  let j = i + 2;
  let depth = 0;
  while (j < text.length) {
    const ch = text[j];
    if (ch === '\n' || (depth === 0 && /\s/.test(ch))) return null;
    if (ch === '(') depth++;
    else if (ch === ')') {
      if (depth === 0) break;
      depth--;
    }
    j++;
  }
  if (j >= text.length || text[j] !== ')') return null;
  const rawTarget = text.slice(i + 2, j).trim();
  if (!rawTarget) return null;
  return { rawLabel, rawTarget, endIdx: j + 1 };
}

const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|svg|ico|bmp|avif)$/i;

function extractWorkspaceRelativeImagePath(rawTarget, ctx: any = null) {
  let target = String(rawTarget || '').trim();
  if (!target) return null;
  target = target.split('#')[0].split('?')[0];
  if (/^file:\/\//i.test(target)) {
    const info = parseFileUrl(target, null);
    if (!info?.path) return null;
    target = info.path;
  }
  try { target = decodeURIComponent(target); } catch {}
  const { path: stripped } = stripServerPlaceholderRoot(target);
  let p = String(stripped || '').replace(/\\/g, '/');
  const wsRoot = typeof ctx?.workspaceRoot === 'string' ? ctx.workspaceRoot.trim().replace(/\\/g, '/').replace(/\/+$/, '') : '';
  if (wsRoot && (p === wsRoot || p.startsWith(wsRoot + '/'))) {
    p = p.slice(wsRoot.length + 1);
  }
  p = p.replace(/^(?:\.\/)+/, '').replace(/\/{2,}/g, '/');
  if (!p || p.startsWith('/') || /^[A-Za-z]:\//.test(p)) return null;
  const segs = p.split('/');
  if (segs.some(seg => !seg || seg === '.' || seg === '..')) return null;
  if (!IMAGE_EXT_RE.test(p)) return null;
  return p;
}

function renderLinkNode(rawLabel, rawTarget, ctx: any = null) {
  const cleanLabel = unwrapCodeLabel(rawLabel);
  if (/^file:\/\//i.test(rawTarget)) {
    const info = parseFileUrl(rawTarget, ctx);
    const filePath = info?.path || rawTarget.replace(/^file:\/\//i, '');
    const label = info?.stripped ? cleanPlaceholderLabel(cleanLabel) : cleanLabel;
    return makeFileChip(label, filePath, info?.lineRange || '', info?.rawUrl ?? rawTarget);
  }
  if (/^(?:https?|mailto):/i.test(rawTarget)) {
    try {
      const u = new URL(rawTarget);
      if (u.protocol === 'http:' || u.protocol === 'https:' || u.protocol === 'mailto:') {
        const a = element('a', undefined, 'md-link');
        a.href = u.href;
        if (u.protocol !== 'mailto:') {
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
        }
        inline(a, cleanLabel, false, ctx);
        const extIcon = icon('ext');
        extIcon.setAttribute('class', 'icon md-link-ext');
        a.append(extIcon);
        return a;
      }
    } catch {}
  }
  if (/^conversation:\/\//i.test(rawTarget) || !/^[a-z][a-z0-9+.-]*:/i.test(rawTarget)) {
    const info = parseRelativeFileTarget(rawTarget, ctx);
    const label = cleanPlaceholderLabel(cleanLabel);
    return makeFileChip(label, info.path, info.lineRange, info.rawUrl);
  }
  return document.createTextNode(cleanLabel);
}

function makeInteractiveImageFigure({ src, alt, name, size = 0, mime = '', wsImgPath = '', attId = '', sessionId = '', externalHref = '', fileChip = null }) {
  const fig = element('figure', undefined, 'md-img-card');
  const btn = element('button', undefined, 'md-img-btn');
  btn.type = 'button';
  btn.dataset.previewName = name || alt || '图片';
  if (size) btn.dataset.previewSize = String(size);
  if (mime) btn.dataset.previewMime = mime;
  if (src) btn.dataset.previewUrl = src;
  if (attId) btn.dataset.attId = attId;
  if (wsImgPath) btn.dataset.wsImgPath = wsImgPath;
  if (sessionId) btn.dataset.sessionId = sessionId;
  btn.title = `点击查看大图：${name || alt || '图片'}`;
  btn.setAttribute('aria-label', `预览图片 ${name || alt || '图片'}`);

  const img = element('img', undefined, 'md-inline-img');
  img.alt = alt || name || '图片';
  img.loading = 'lazy';
  if (externalHref) img.setAttribute('referrerpolicy', 'no-referrer');
  if (src) {
    img.src = src;
  } else {
    img.dataset.deferredMedia = attId ? 'attachment' : 'workspace';
    if (attId) img.dataset.attId = attId;
    if (wsImgPath) img.dataset.wsImgPath = wsImgPath;
    if (sessionId) img.dataset.sessionId = sessionId;
  }
  btn.append(img);
  fig.append(btn);

  if (externalHref || fileChip || (alt && alt !== '图片')) {
    const cap = element('figcaption', undefined, 'md-img-cap');
    if (externalHref) {
      const a = element('a', undefined, 'md-link');
      a.href = externalHref;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.append(alt || name || externalHref);
      const extIcon = icon('ext');
      extIcon.setAttribute('class', 'icon md-link-ext');
      a.append(extIcon);
      cap.append(a);
    } else if (fileChip) {
      if (alt && alt !== '图片' && alt !== name) cap.append(element('span', alt, 'md-img-cap-text'));
      cap.append(fileChip);
    } else {
      cap.append(element('span', alt, 'md-img-cap-text'));
    }
    fig.append(cap);
  }
  return fig;
}

function renderImageNode(rawAlt, rawTarget, ctx: any = null) {
  const alt = rawAlt.trim() || '图片';
  if (/^data:image\/(?:png|jpeg|jpg|gif|webp|bmp|avif|x-icon|svg\+xml);base64,[A-Za-z0-9+/=]+$/i.test(rawTarget)) {
    const mime = rawTarget.slice(5, rawTarget.indexOf(';')).toLowerCase();
    return makeInteractiveImageFigure({ src: rawTarget, alt, name: alt, mime });
  }
  const attRef = rawTarget.match(/^(?:attachment:|\/api\/sessions\/[a-f0-9-]{36}\/attachments\/)([a-f0-9-]{36})$/i);
  if (attRef && ctx?.sessionId) {
    const attId = attRef[1];
    const webSrc = ctx.isWeb ? `/api/sessions/${ctx.sessionId}/attachments/${attId}` : '';
    return makeInteractiveImageFigure({ src: webSrc, alt, name: alt, attId, sessionId: ctx.sessionId });
  }
  if (/^https?:\/\//i.test(rawTarget)) {
    try {
      const u = new URL(rawTarget);
      if (u.protocol === 'https:') {
        const baseName = decodeURIComponent(u.pathname.split('/').filter(Boolean).at(-1) || alt);
        return makeInteractiveImageFigure({ src: u.href, alt, name: baseName, externalHref: u.href });
      }
    } catch {}
    return renderLinkNode(alt, rawTarget, ctx);
  }
  if (/^file:\/\//i.test(rawTarget) || !/^[a-z][a-z0-9+.-]*:/i.test(rawTarget)) {
    const wsRel = extractWorkspaceRelativeImagePath(rawTarget, ctx);
    if (wsRel && ctx?.sessionId) {
      const baseName = wsRel.split('/').filter(Boolean).at(-1) || wsRel;
      const resolved = resolveWorkspacePath(wsRel, ctx.workspaceRoot);
      const fileChip = makeFileChip(baseName, resolved);
      const webSrc = ctx.isWeb ? `/api/sessions/${ctx.sessionId}/workspace-image?path=${encodeURIComponent(wsRel)}` : '';
      return makeInteractiveImageFigure({ src: webSrc, alt, name: baseName, wsImgPath: wsRel, sessionId: ctx.sessionId, fileChip });
    }
    return renderLinkNode(alt, rawTarget, ctx);
  }
  return document.createTextNode(alt);
}

const ESCAPABLE_RE = /^[\\`*_{}[\]()#+\-.!|~<>]/;
const WORD_CHAR_RE = /[A-Za-z0-9_]/;

function findDelimClose(text, from, delim, requireBoundary = false) {
  let i = from;
  while (i < text.length) {
    if (text[i] === '\\' && i + 1 < text.length) { i += 2; continue; }
    if (text[i] === '\n') return -1;
    if (text[i] === '`') {
      let ticks = 1;
      while (text[i + ticks] === '`') ticks++;
      const close = findCodeSpanClose(text, i + ticks, ticks);
      if (close >= 0) { i = close + ticks; continue; }
    }
    if (text.startsWith(delim, i)) {
      const prev = text[i - 1];
      const next = text[i + delim.length];
      const okInner = prev && !/\s/.test(prev);
      const okOuter = !requireBoundary || !next || !WORD_CHAR_RE.test(next);
      if (delim.length === 1 && (prev === delim || next === delim)) { i++; continue; }
      if (delim.length === 2 && next === delim[0]) { i++; continue; }
      if (okInner && okOuter) return i;
    }
    i++;
  }
  return -1;
}

function findCodeSpanClose(text, startIdx, ticks) {
  let i = startIdx;
  while (i < text.length) {
    if (text[i] === '\n') return -1;
    if (text[i] === '`') {
      let run = 1;
      while (text[i + run] === '`') run++;
      if (run === ticks) return i;
      i += run;
      continue;
    }
    i++;
  }
  return -1;
}

function trimAutolinkUrl(raw) {
  let url = raw;
  while (url.length) {
    const last = url[url.length - 1];
    if (/[.,;:!?。，；：！？、'"»》）】]/.test(last)) {
      url = url.slice(0, -1);
      continue;
    }
    if (last === ')') {
      const opens = (url.match(/\(/g) || []).length;
      const closes = (url.match(/\)/g) || []).length;
      if (closes > opens) { url = url.slice(0, -1); continue; }
    }
    break;
  }
  return url;
}

function findInlineMathClose(text, startIdx) {
  if (startIdx >= text.length || /\s/.test(text[startIdx]) || text[startIdx] === '$') return -1;
  let i = startIdx;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\n') return -1;
    if (ch === '\\' && i + 1 < text.length) { i += 2; continue; }
    if (ch === '`') return -1;
    if (ch === '$') {
      if (i > startIdx && !/\s/.test(text[i - 1]) && text[i + 1] !== '$' && !/[0-9]/.test(text[i + 1] || '')) {
        return i;
      }
      return -1;
    }
    i++;
  }
  return -1;
}

function findRefLink(text, startIdx, linkDefs) {
  if (!linkDefs || !linkDefs.size) return null;
  let i = startIdx + 1;
  let inCode = false;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\n') return null;
    if (ch === '`') inCode = !inCode;
    else if (!inCode && ch === ']') break;
    i++;
  }
  if (i >= text.length || text[i] !== ']') return null;
  const rawLabel = text.slice(startIdx + 1, i);
  if (!rawLabel.trim()) return null;
  if (text[i + 1] === '[') {
    const closeRef = text.indexOf(']', i + 2);
    if (closeRef > i + 1 && !text.slice(i + 2, closeRef).includes('\n')) {
      const refKey = (text.slice(i + 2, closeRef).trim() || rawLabel.trim()).toLowerCase();
      const target = linkDefs.get(refKey);
      if (target) return { rawLabel, rawTarget: target, endIdx: closeRef + 1 };
    }
  }
  return null;
}

function inline(parent, text, allowLinks = true, ctx: any = null) {
  let cursor = 0;
  let plainStart = 0;
  const flushPlain = end => {
    if (end > plainStart) parent.append(text.slice(plainStart, end));
  };
  while (cursor < text.length) {
    const ch = text[cursor];
    if (ch === '\\' && cursor + 1 < text.length && ESCAPABLE_RE.test(text[cursor + 1])) {
      flushPlain(cursor);
      parent.append(text[cursor + 1]);
      cursor = plainStart = cursor + 2;
      continue;
    }
    if (ch === '`') {
      let ticks = 1;
      while (text[cursor + ticks] === '`') ticks++;
      const close = findCodeSpanClose(text, cursor + ticks, ticks);
      if (close >= 0) {
        flushPlain(cursor);
        let inner = text.slice(cursor + ticks, close);
        if (inner.length >= 2 && inner.startsWith(' ') && inner.endsWith(' ') && inner.trim().length > 0) {
          inner = inner.slice(1, -1);
        }
        parent.append(element('code', inner));
        cursor = plainStart = close + ticks;
        continue;
      }
    }
    if (allowLinks && ch === '!' && text[cursor + 1] === '[') {
      const img = findMarkdownLink(text, cursor + 1);
      if (img) {
        flushPlain(cursor);
        parent.append(renderImageNode(img.rawLabel, img.rawTarget, ctx));
        cursor = plainStart = img.endIdx;
        continue;
      }
    }
    if ((ch === '*' || ch === '_') && text.startsWith(ch.repeat(3), cursor)) {
      const prev = text[cursor - 1];
      const next = text[cursor + 3];
      const needBoundary = ch === '_';
      if (next && !/\s/.test(next) && (!needBoundary || !prev || !WORD_CHAR_RE.test(prev))) {
        const close = findDelimClose(text, cursor + 3, ch.repeat(3), needBoundary);
        if (close > cursor + 3) {
          flushPlain(cursor);
          const strong = element('strong');
          const em = element('em');
          inline(em, text.slice(cursor + 3, close), allowLinks, ctx);
          strong.append(em);
          parent.append(strong);
          cursor = plainStart = close + 3;
          continue;
        }
      }
    }
    if ((ch === '*' && text[cursor + 1] === '*') || (ch === '_' && text[cursor + 1] === '_')) {
      const delim = ch + ch;
      const prev = text[cursor - 1];
      const next = text[cursor + 2];
      const needBoundary = ch === '_';
      if (next && !/\s/.test(next) && (!needBoundary || !prev || !WORD_CHAR_RE.test(prev))) {
        const close = findDelimClose(text, cursor + 2, delim, needBoundary);
        if (close > cursor + 2) {
          flushPlain(cursor);
          const strong = element('strong');
          inline(strong, text.slice(cursor + 2, close), allowLinks, ctx);
          parent.append(strong);
          cursor = plainStart = close + 2;
          continue;
        }
      }
    }
    if (ch === '~' && text[cursor + 1] === '~') {
      const next = text[cursor + 2];
      if (next && !/\s/.test(next)) {
        const close = findDelimClose(text, cursor + 2, '~~', false);
        if (close > cursor + 2) {
          flushPlain(cursor);
          const del = element('del');
          inline(del, text.slice(cursor + 2, close), allowLinks, ctx);
          parent.append(del);
          cursor = plainStart = close + 2;
          continue;
        }
      }
    }
    if ((ch === '*' && text[cursor + 1] !== '*') || (ch === '_' && text[cursor + 1] !== '_')) {
      const prev = text[cursor - 1];
      const next = text[cursor + 1];
      const needBoundary = ch === '_';
      if (next && !/\s/.test(next) && (!needBoundary || !prev || !WORD_CHAR_RE.test(prev))) {
        const close = findDelimClose(text, cursor + 1, ch, needBoundary);
        if (close > cursor + 1) {
          flushPlain(cursor);
          const em = element('em');
          inline(em, text.slice(cursor + 1, close), allowLinks, ctx);
          parent.append(em);
          cursor = plainStart = close + 1;
          continue;
        }
      }
    }
    if (ch === '\\' && text[cursor + 1] === '(') {
      const close = text.indexOf('\\)', cursor + 2);
      if (close > cursor + 2 && !text.slice(cursor + 2, close).includes('\n')) {
        flushPlain(cursor);
        parent.append(renderMathNode(text.slice(cursor + 2, close), false));
        cursor = plainStart = close + 2;
        continue;
      }
    }
    if (ch === '$' && text[cursor + 1] !== '$' && (!text[cursor - 1] || text[cursor - 1] !== '\\')) {
      const close = findInlineMathClose(text, cursor + 1);
      if (close > cursor + 1) {
        const expr = text.slice(cursor + 1, close);
        if (!/^\d+(?:[.,]\d+)?$/.test(expr)) {
          flushPlain(cursor);
          parent.append(renderMathNode(expr, false));
          cursor = plainStart = close + 1;
          continue;
        }
      }
    }
    if (ch === '=' && text[cursor + 1] === '=') {
      const next = text[cursor + 2];
      if (next && !/\s/.test(next)) {
        const close = findDelimClose(text, cursor + 2, '==', false);
        if (close > cursor + 2) {
          flushPlain(cursor);
          const mark = element('mark', undefined, 'md-mark');
          inline(mark, text.slice(cursor + 2, close), allowLinks, ctx);
          parent.append(mark);
          cursor = plainStart = close + 2;
          continue;
        }
      }
    }
    if (ch === '<' && /^<kbd>/i.test(text.slice(cursor, cursor + 5))) {
      const closeMatch = text.slice(cursor + 5).match(/^([^<\n]{1,40})<\/kbd>/i);
      if (closeMatch) {
        flushPlain(cursor);
        parent.append(element('kbd', closeMatch[1].trim(), 'md-kbd'));
        cursor = plainStart = cursor + 5 + closeMatch[0].length;
        continue;
      }
    }
    if (allowLinks && ch === '<') {
      const m = text.slice(cursor).match(/^<(https?:\/\/[^\s<>]+)>/i);
      if (m) {
        flushPlain(cursor);
        parent.append(renderLinkNode(m[1], m[1], ctx));
        cursor = plainStart = cursor + m[0].length;
        continue;
      }
      const mm = text.slice(cursor).match(/^<(mailto:[^\s<>]+)>/i);
      if (mm) {
        flushPlain(cursor);
        parent.append(renderLinkNode(mm[1].slice(7), mm[1], ctx));
        cursor = plainStart = cursor + mm[0].length;
        continue;
      }
      const fm = text.slice(cursor).match(/^<(file:\/\/(?:localhost)?\/[^\s<>]+)>/i);
      if (fm) {
        const info = parseFileUrl(fm[1], ctx);
        if (info?.path) {
          flushPlain(cursor);
          const base = info.path.split(/[\\/]/).filter(Boolean).at(-1) || info.path;
          parent.append(makeFileChip(base, info.path, info.lineRange, info.rawUrl));
          cursor = plainStart = cursor + fm[0].length;
          continue;
        }
      }
    }
    if (allowLinks && ch === '[') {
      if (text[cursor + 1] === '^' && ctx?.footnotes?.size) {
        const fnMatch = text.slice(cursor).match(/^\[\^([A-Za-z0-9_-]{1,24})\]/);
        if (fnMatch && ctx.footnotes.has(fnMatch[1])) {
          flushPlain(cursor);
          const sup = element('sup', fnMatch[1], 'md-fn-ref');
          sup.title = ctx.footnotes.get(fnMatch[1]);
          parent.append(sup);
          cursor = plainStart = cursor + fnMatch[0].length;
          continue;
        }
      }
      const link = findMarkdownLink(text, cursor);
      if (link) {
        flushPlain(cursor);
        parent.append(renderLinkNode(link.rawLabel, link.rawTarget, ctx));
        cursor = plainStart = link.endIdx;
        continue;
      }
      const refLink = findRefLink(text, cursor, ctx?.linkDefs);
      if (refLink) {
        flushPlain(cursor);
        parent.append(renderLinkNode(refLink.rawLabel, refLink.rawTarget, ctx));
        cursor = plainStart = refLink.endIdx;
        continue;
      }
    }
    if (allowLinks && (ch === 'f' || ch === 'F') && /^file:\/\/(?:localhost)?\//i.test(text.slice(cursor, cursor + 18))) {
      const m = text.slice(cursor).match(/^file:\/\/(?:localhost)?\/[^\s<>()`"'\]]+/i);
      if (m) {
        const rawUrl = m[0].replace(/[.,;:!?。，；：！？]+$/, '');
        const info = parseFileUrl(rawUrl, ctx);
        if (info?.path) {
          flushPlain(cursor);
          const base = info.path.split(/[\\/]/).filter(Boolean).at(-1) || info.path;
          parent.append(makeFileChip(base, info.path, info.lineRange, info.rawUrl));
          cursor = plainStart = cursor + rawUrl.length;
          continue;
        }
      }
    }
    if (allowLinks && (ch === 'h' || ch === 'H') && /^https?:\/\//i.test(text.slice(cursor, cursor + 8))) {
      const prev = text[cursor - 1];
      if (!prev || /[\s([{"'（【《：:，,。;]/.test(prev)) {
        const m = text.slice(cursor).match(/^https?:\/\/[^\s<>`"'）\]】》]+/i);
        if (m) {
          const url = trimAutolinkUrl(m[0]);
          if (url.length > 8) {
            flushPlain(cursor);
            parent.append(renderLinkNode(url, url, ctx));
            cursor = plainStart = cursor + url.length;
            continue;
          }
        }
      }
    }
    cursor++;
  }
  flushPlain(text.length);
}

function splitTableRow(line) {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  const cells: any[] = [];
  let cur = '';
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (ch === '\\' && s[i + 1] === '|') {
      cur += '|';
      i += 2;
      continue;
    }
    if (ch === '`') {
      let ticks = 1;
      while (s[i + ticks] === '`') ticks++;
      const close = findCodeSpanClose(s, i + ticks, ticks);
      if (close >= 0) {
        cur += s.slice(i, close + ticks);
        i = close + ticks;
        continue;
      }
    }
    if (ch === '|') {
      cells.push(cur.trim());
      cur = '';
      i++;
      continue;
    }
    cur += ch;
    i++;
  }
  cells.push(cur.trim());
  return cells;
}

function parseTableSeparator(line) {
  if (!line || !line.includes('|')) return null;
  const cells = splitTableRow(line);
  if (!cells.length) return null;
  const aligns: any[] = [];
  for (const cell of cells) {
    if (!/^:?-{1,}:?$/.test(cell)) return null;
    const left = cell.startsWith(':');
    const right = cell.endsWith(':');
    aligns.push(left && right ? 'center' : right ? 'right' : left ? 'left' : '');
  }
  return aligns;
}

const SYN_JS_KW = new Set([
  'abstract', 'as', 'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger',
  'declare', 'default', 'delete', 'do', 'else', 'enum', 'export', 'extends', 'finally', 'for', 'from',
  'function', 'get', 'if', 'implements', 'import', 'in', 'infer', 'instanceof', 'interface', 'is', 'keyof',
  'let', 'module', 'namespace', 'new', 'of', 'override', 'package', 'private', 'protected', 'public',
  'readonly', 'return', 'satisfies', 'set', 'static', 'super', 'switch', 'this', 'throw', 'try', 'type',
  'typeof', 'var', 'void', 'while', 'with', 'yield',
]);
const SYN_PY_KW = new Set([
  'and', 'as', 'assert', 'async', 'await', 'break', 'class', 'continue', 'def', 'del', 'elif', 'else',
  'except', 'finally', 'for', 'from', 'global', 'if', 'import', 'in', 'is', 'lambda', 'match', 'nonlocal',
  'not', 'or', 'pass', 'raise', 'return', 'try', 'while', 'with', 'yield',
]);
const SYN_CLAN_KW = new Set([
  'auto', 'bool', 'break', 'byte', 'case', 'catch', 'chan', 'char', 'class', 'const', 'continue', 'crate',
  'default', 'defer', 'do', 'double', 'dyn', 'else', 'enum', 'extern', 'fallthrough', 'final', 'finally',
  'float', 'fn', 'for', 'func', 'go', 'goto', 'if', 'impl', 'import', 'in', 'inline', 'int', 'interface',
  'internal', 'let', 'long', 'loop', 'map', 'match', 'mod', 'move', 'mut', 'namespace', 'new', 'operator',
  'out', 'override', 'package', 'private', 'protected', 'pub', 'public', 'range', 'readonly', 'ref',
  'return', 'sealed', 'select', 'short', 'signed', 'sizeof', 'static', 'string', 'struct', 'super',
  'switch', 'template', 'this', 'throw', 'throws', 'trait', 'try', 'type', 'typedef', 'typename', 'uint',
  'union', 'unsafe', 'unsigned', 'use', 'using', 'var', 'virtual', 'void', 'volatile', 'where', 'while',
]);
const SYN_SQL_KW = new Set([
  'select', 'from', 'where', 'join', 'left', 'right', 'inner', 'outer', 'on', 'group', 'by', 'order',
  'having', 'limit', 'offset', 'insert', 'into', 'values', 'update', 'set', 'delete', 'create', 'table',
  'alter', 'drop', 'index', 'primary', 'key', 'not', 'null', 'and', 'or', 'as', 'in', 'is', 'like',
  'distinct', 'union', 'all', 'case', 'when', 'then', 'else', 'end', 'exists', 'with', 'asc', 'desc',
]);
const SYN_SH_KW = new Set([
  'if', 'then', 'else', 'elif', 'fi', 'for', 'in', 'do', 'done', 'while', 'until', 'case', 'esac',
  'function', 'local', 'export', 'unset', 'set', 'return', 'exit', 'exec', 'source', 'readonly', 'shift',
  'echo', 'printf', 'cd', 'pwd', 'mkdir', 'rm', 'cp', 'mv', 'ln', 'cat', 'grep', 'sed', 'awk', 'find',
  'tar', 'chmod', 'chown', 'sudo', 'ssh', 'scp', 'curl', 'git', 'npm', 'npx', 'node', 'python3', 'python',
  'systemctl', 'journalctl', 'docker', 'systemd-run',
]);
const SYN_CONST = new Set(['true', 'false', 'null', 'undefined', 'NaN', 'Infinity', 'None', 'True', 'False', 'nil']);
const SYN_GENERIC_KW = new Set([...SYN_JS_KW, ...SYN_PY_KW, ...SYN_CLAN_KW]);

function appendTok(parent, cls, text) {
  if (!text) return;
  if (!cls) parent.append(text);
  else parent.append(element('span', text, cls));
}

function scanQuoted(text, start, quote, allowMultiline = false) {
  let i = start + 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\' && i + 1 < text.length) { i += 2; continue; }
    if (!allowMultiline && ch === '\n') return i;
    if (ch === quote) return i + 1;
    i++;
  }
  return text.length;
}

function hasGenericCall(text, start) {
  let depth = 0;
  let i = start;
  while (i < text.length && i < start + 160) {
    const ch = text[i];
    if (ch === '\n' || ch === ';' || ch === '{' || ch === '}') return false;
    if (ch === '<') depth++;
    else if (ch === '>') {
      depth--;
      if (depth === 0) {
        let k = i + 1;
        while (k < text.length && (text[k] === ' ' || text[k] === '\t')) k++;
        return text[k] === '(';
      }
    }
    i++;
  }
  return false;
}

function highlightDiff(codeEl, text) {
  const lines = text.split('\n');
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    const suffix = idx < lines.length - 1 ? '\n' : '';
    if (/^(?:\+\+\+|---|diff --git |index )/.test(line)) appendTok(codeEl, 'tok-comment', line + suffix);
    else if (line.startsWith('@@')) appendTok(codeEl, 'tok-hunk', line + suffix);
    else if (line.startsWith('+')) appendTok(codeEl, 'tok-add', line + suffix);
    else if (line.startsWith('-')) appendTok(codeEl, 'tok-del', line + suffix);
    else appendTok(codeEl, '', line + suffix);
  }
}

function highlightMarkup(codeEl, text) {
  let i = 0;
  let plain = 0;
  const flush = end => { if (end > plain) codeEl.append(text.slice(plain, end)); };
  while (i < text.length) {
    if (text.startsWith('<!--', i)) {
      const end = text.indexOf('-->', i + 4);
      const stop = end >= 0 ? end + 3 : text.length;
      flush(i);
      appendTok(codeEl, 'tok-comment', text.slice(i, stop));
      i = plain = stop;
      continue;
    }
    if (text[i] === '<' && /^<\/?[A-Za-z!?]/.test(text.slice(i, i + 3))) {
      const m = text.slice(i).match(/^(\<\/?)([A-Za-z!?][A-Za-z0-9:._-]*)/);
      if (m) {
        flush(i);
        appendTok(codeEl, 'tok-op', m[1]);
        appendTok(codeEl, 'tok-tag', m[2]);
        i += m[0].length;
        while (i < text.length && text[i] !== '>') {
          if (/\s/.test(text[i])) {
            let j = i + 1;
            while (j < text.length && /\s/.test(text[j])) j++;
            codeEl.append(text.slice(i, j));
            i = j;
          } else if (text[i] === '/' && text[i + 1] === '>') {
            break;
          } else if (text[i] === '"' || text[i] === "'") {
            const stop = scanQuoted(text, i, text[i], true);
            appendTok(codeEl, 'tok-string', text.slice(i, stop));
            i = stop;
          } else if (/[A-Za-z_:@-]/.test(text[i])) {
            let j = i + 1;
            while (j < text.length && /[A-Za-z0-9_:@.-]/.test(text[j])) j++;
            appendTok(codeEl, 'tok-prop', text.slice(i, j));
            i = j;
          } else {
            appendTok(codeEl, 'tok-op', text[i]);
            i++;
          }
        }
        if (text.startsWith('/>', i)) { appendTok(codeEl, 'tok-op', '/>'); i += 2; }
        else if (text[i] === '>') { appendTok(codeEl, 'tok-op', '>'); i++; }
        plain = i;
        continue;
      }
    }
    i++;
  }
  flush(text.length);
}

function highlightJson(codeEl, text) {
  let i = 0;
  let plain = 0;
  const flush = end => { if (end > plain) codeEl.append(text.slice(plain, end)); };
  while (i < text.length) {
    const ch = text[i];
    if (ch === '/' && text[i + 1] === '/') {
      const nl = text.indexOf('\n', i + 2);
      const stop = nl >= 0 ? nl : text.length;
      flush(i); appendTok(codeEl, 'tok-comment', text.slice(i, stop)); i = plain = stop; continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      const stop = end >= 0 ? end + 2 : text.length;
      flush(i); appendTok(codeEl, 'tok-comment', text.slice(i, stop)); i = plain = stop; continue;
    }
    if (ch === '"') {
      const stop = scanQuoted(text, i, '"', false);
      let k = stop;
      while (k < text.length && (text[k] === ' ' || text[k] === '\t')) k++;
      flush(i);
      appendTok(codeEl, text[k] === ':' ? 'tok-prop' : 'tok-string', text.slice(i, stop));
      i = plain = stop;
      continue;
    }
    if ((ch === '-' && /\d/.test(text[i + 1] || '')) || /\d/.test(ch)) {
      const m = text.slice(i).match(/^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/);
      if (m) { flush(i); appendTok(codeEl, 'tok-number', m[0]); i = plain = i + m[0].length; continue; }
    }
    if (/[a-z]/.test(ch)) {
      const m = text.slice(i).match(/^(?:true|false|null)\b/);
      if (m) { flush(i); appendTok(codeEl, 'tok-number', m[0]); i = plain = i + m[0].length; continue; }
    }
    i++;
  }
  flush(text.length);
}

function highlightCss(codeEl, text) {
  let i = 0;
  let plain = 0;
  const flush = end => { if (end > plain) codeEl.append(text.slice(plain, end)); };
  while (i < text.length) {
    const ch = text[i];
    if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      const stop = end >= 0 ? end + 2 : text.length;
      flush(i); appendTok(codeEl, 'tok-comment', text.slice(i, stop)); i = plain = stop; continue;
    }
    if (ch === '/' && text[i + 1] === '/') {
      const nl = text.indexOf('\n', i + 2);
      const stop = nl >= 0 ? nl : text.length;
      flush(i); appendTok(codeEl, 'tok-comment', text.slice(i, stop)); i = plain = stop; continue;
    }
    if (ch === '"' || ch === "'") {
      const stop = scanQuoted(text, i, ch, false);
      flush(i); appendTok(codeEl, 'tok-string', text.slice(i, stop)); i = plain = stop; continue;
    }
    if (ch === '@') {
      const m = text.slice(i).match(/^@[A-Za-z-]+/);
      if (m) { flush(i); appendTok(codeEl, 'tok-keyword', m[0]); i = plain = i + m[0].length; continue; }
    }
    if (ch === '-' && text[i + 1] === '-') {
      const m = text.slice(i).match(/^--[A-Za-z0-9_-]+/);
      if (m) { flush(i); appendTok(codeEl, 'tok-prop', m[0]); i = plain = i + m[0].length; continue; }
    }
    if (ch === '#') {
      const m = text.slice(i).match(/^#[0-9A-Fa-f]{3,8}\b/);
      if (m) { flush(i); appendTok(codeEl, 'tok-number', m[0]); i = plain = i + m[0].length; continue; }
    }
    if (/\d/.test(ch) && !/[A-Za-z_-]/.test(text[i - 1] || '')) {
      const m = text.slice(i).match(/^\d+(?:\.\d+)?(?:px|rem|em|vh|vw|dvh|%|ms|s|deg|fr|ch)?\b/);
      if (m) { flush(i); appendTok(codeEl, 'tok-number', m[0]); i = plain = i + m[0].length; continue; }
    }
    if (/[A-Za-z-]/.test(ch) && !/[A-Za-z0-9_-]/.test(text[i - 1] || '')) {
      const m = text.slice(i).match(/^[A-Za-z][A-Za-z0-9-]*/);
      if (m) {
        let k = i + m[0].length;
        while (k < text.length && (text[k] === ' ' || text[k] === '\t')) k++;
        if (text[k] === ':' && text[k + 1] !== ':') {
          flush(i); appendTok(codeEl, 'tok-prop', m[0]); i = plain = i + m[0].length; continue;
        }
        if (text[k] === '(') {
          flush(i); appendTok(codeEl, 'tok-fn', m[0]); i = plain = i + m[0].length; continue;
        }
      }
    }
    i++;
  }
  flush(text.length);
}

function highlightShell(codeEl, text) {
  let i = 0;
  let plain = 0;
  const flush = end => { if (end > plain) codeEl.append(text.slice(plain, end)); };
  while (i < text.length) {
    const ch = text[i];
    if (ch === '#' && (!text[i - 1] || /[\s;(]/.test(text[i - 1]))) {
      const nl = text.indexOf('\n', i + 1);
      const stop = nl >= 0 ? nl : text.length;
      flush(i); appendTok(codeEl, 'tok-comment', text.slice(i, stop)); i = plain = stop; continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const stop = scanQuoted(text, i, ch, true);
      flush(i); appendTok(codeEl, 'tok-string', text.slice(i, stop)); i = plain = stop; continue;
    }
    if (ch === '$') {
      const m = text.slice(i).match(/^\$(?:\{[^}\n]+\}|[A-Za-z_][A-Za-z0-9_]*|[0-9@#?$!*])/);
      if (m) { flush(i); appendTok(codeEl, 'tok-prop', m[0]); i = plain = i + m[0].length; continue; }
    }
    if (ch === '-' && (!text[i - 1] || /\s/.test(text[i - 1]))) {
      const m = text.slice(i).match(/^--?[A-Za-z0-9][A-Za-z0-9_-]*/);
      if (m) { flush(i); appendTok(codeEl, 'tok-type', m[0]); i = plain = i + m[0].length; continue; }
    }
    if (/[A-Za-z_]/.test(ch) && !/[A-Za-z0-9_/-]/.test(text[i - 1] || '')) {
      const m = text.slice(i).match(/^[A-Za-z_][A-Za-z0-9_-]*/);
      if (m) {
        const next = text[i + m[0].length];
        if (next === '=') {
          flush(i); appendTok(codeEl, 'tok-prop', m[0]); i = plain = i + m[0].length; continue;
        }
        if (SYN_SH_KW.has(m[0])) {
          flush(i); appendTok(codeEl, 'tok-keyword', m[0]); i = plain = i + m[0].length; continue;
        }
      }
    }
    if (/\d/.test(ch) && !/[A-Za-z0-9_.-]/.test(text[i - 1] || '')) {
      const m = text.slice(i).match(/^\d+(?:\.\d+)?\b/);
      if (m) { flush(i); appendTok(codeEl, 'tok-number', m[0]); i = plain = i + m[0].length; continue; }
    }
    i++;
  }
  flush(text.length);
}

function highlightConfig(codeEl, text, isDockerfile) {
  let i = 0;
  let plain = 0;
  const flush = end => { if (end > plain) codeEl.append(text.slice(plain, end)); };
  while (i < text.length) {
    const ch = text[i];
    const lineStart = i === 0 || text[i - 1] === '\n';
    if (ch === '#' && (lineStart || /\s/.test(text[i - 1] || ''))) {
      const nl = text.indexOf('\n', i + 1);
      const stop = nl >= 0 ? nl : text.length;
      flush(i); appendTok(codeEl, 'tok-comment', text.slice(i, stop)); i = plain = stop; continue;
    }
    if (lineStart && ch === '[') {
      const end = text.indexOf(']', i + 1);
      if (end > i && !text.slice(i, end).includes('\n')) {
        flush(i); appendTok(codeEl, 'tok-type', text.slice(i, end + 1)); i = plain = end + 1; continue;
      }
    }
    if (lineStart && isDockerfile) {
      const m = text.slice(i).match(/^(?:FROM|RUN|CMD|LABEL|EXPOSE|ENV|ADD|COPY|ENTRYPOINT|VOLUME|USER|WORKDIR|ARG|ONBUILD|STOPSIGNAL|HEALTHCHECK|SHELL)\b/i);
      if (m) { flush(i); appendTok(codeEl, 'tok-keyword', m[0]); i = plain = i + m[0].length; continue; }
    }
    if (lineStart) {
      const m = text.slice(i).match(/^([ \t]*(?:-\s+)?)([A-Za-z0-9_.-]+)(?=\s*[:=])/);
      if (m) {
        flush(i + m[1].length);
        appendTok(codeEl, 'tok-prop', m[2]);
        i = plain = i + m[0].length;
        continue;
      }
    }
    if (ch === '"' || ch === "'") {
      const stop = scanQuoted(text, i, ch, false);
      flush(i); appendTok(codeEl, 'tok-string', text.slice(i, stop)); i = plain = stop; continue;
    }
    if (/\d/.test(ch) && !/[A-Za-z0-9_.-]/.test(text[i - 1] || '')) {
      const m = text.slice(i).match(/^\d+(?:\.\d+)?\b/);
      if (m) { flush(i); appendTok(codeEl, 'tok-number', m[0]); i = plain = i + m[0].length; continue; }
    }
    if (/[a-zA-Z]/.test(ch) && !/[A-Za-z0-9_-]/.test(text[i - 1] || '')) {
      const m = text.slice(i).match(/^(?:true|false|null|yes|no|on|off)\b/i);
      if (m) { flush(i); appendTok(codeEl, 'tok-number', m[0]); i = plain = i + m[0].length; continue; }
    }
    i++;
  }
  flush(text.length);
}

function highlightGeneralCode(codeEl, text, lang) {
  const isPy = lang === 'py' || lang === 'python';
  const isSql = lang === 'sql';
  const isJs = ['js', 'javascript', 'mjs', 'cjs', 'ts', 'typescript', 'jsx', 'tsx'].includes(lang);
  const kwSet = isPy ? SYN_PY_KW : isSql ? SYN_SQL_KW : isJs ? SYN_JS_KW : lang ? SYN_CLAN_KW : SYN_GENERIC_KW;
  const allowHashComment = isPy || lang === 'rb' || lang === 'ruby' || lang === 'r';
  const allowSlashComment = !isPy && !isSql;
  const allowBacktickStr = isJs || lang === 'go' || !lang;
  let i = 0;
  let plain = 0;
  const flush = end => { if (end > plain) codeEl.append(text.slice(plain, end)); };
  while (i < text.length) {
    const ch = text[i];
    if (allowSlashComment && ch === '/' && text[i + 1] === '/') {
      const nl = text.indexOf('\n', i + 2);
      const stop = nl >= 0 ? nl : text.length;
      flush(i); appendTok(codeEl, 'tok-comment', text.slice(i, stop)); i = plain = stop; continue;
    }
    if ((allowSlashComment || isSql) && ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      const stop = end >= 0 ? end + 2 : text.length;
      flush(i); appendTok(codeEl, 'tok-comment', text.slice(i, stop)); i = plain = stop; continue;
    }
    if (isSql && ch === '-' && text[i + 1] === '-') {
      const nl = text.indexOf('\n', i + 2);
      const stop = nl >= 0 ? nl : text.length;
      flush(i); appendTok(codeEl, 'tok-comment', text.slice(i, stop)); i = plain = stop; continue;
    }
    if (allowHashComment && ch === '#') {
      const nl = text.indexOf('\n', i + 1);
      const stop = nl >= 0 ? nl : text.length;
      flush(i); appendTok(codeEl, 'tok-comment', text.slice(i, stop)); i = plain = stop; continue;
    }
    if (!allowHashComment && ch === '#' && (i === 0 || text[i - 1] === '\n')) {
      const m = text.slice(i).match(/^#(?:include|define|ifdef|ifndef|endif|pragma|if|else|elif|region|endregion)\b/);
      if (m) { flush(i); appendTok(codeEl, 'tok-keyword', m[0]); i = plain = i + m[0].length; continue; }
    }
    if (isPy && (text.startsWith('"""', i) || text.startsWith("'''", i))) {
      const delim = text.slice(i, i + 3);
      const end = text.indexOf(delim, i + 3);
      const stop = end >= 0 ? end + 3 : text.length;
      flush(i); appendTok(codeEl, 'tok-string', text.slice(i, stop)); i = plain = stop; continue;
    }
    if (ch === '"' || ch === "'" || (allowBacktickStr && ch === '`')) {
      const stop = scanQuoted(text, i, ch, ch === '`');
      flush(i); appendTok(codeEl, 'tok-string', text.slice(i, stop)); i = plain = stop; continue;
    }
    if (ch === '@' && /[A-Za-z_]/.test(text[i + 1] || '')) {
      const m = text.slice(i).match(/^@[A-Za-z_][A-Za-z0-9_.]*/);
      if (m) { flush(i); appendTok(codeEl, 'tok-type', m[0]); i = plain = i + m[0].length; continue; }
    }
    if (/\d/.test(ch) && !/[A-Za-z_$]/.test(text[i - 1] || '')) {
      const m = text.slice(i).match(/^(?:0[xX][0-9a-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|\d[\d_]*(?:\.[\d_]+)?(?:[eE][+-]?\d+)?n?)/);
      if (m) { flush(i); appendTok(codeEl, 'tok-number', m[0]); i = plain = i + m[0].length; continue; }
    }
    if (/[A-Za-z_$]/.test(ch)) {
      const m = text.slice(i).match(/^[A-Za-z_$][A-Za-z0-9_$]*/);
      if (m) {
        const word = m[0];
        const end = i + word.length;
        let k = end;
        while (k < text.length && (text[k] === ' ' || text[k] === '\t')) k++;
        const nextCh = text[k];
        const prevCh = text[i - 1];
        let cls = '';
        if (SYN_CONST.has(word)) cls = 'tok-number';
        else if (isSql ? kwSet.has(word.toLowerCase()) : kwSet.has(word)) cls = 'tok-keyword';
        else if (nextCh === '(') cls = 'tok-fn';
        else if (nextCh === '<' && hasGenericCall(text, k)) cls = 'tok-fn';
        else if (nextCh === ':' && text[k + 1] !== ':' && prevCh !== '.') {
          const linePrefix = text.slice(text.lastIndexOf('\n', i - 1) + 1, i).trim();
          if (!linePrefix || /[{,(]$/.test(linePrefix)) cls = 'tok-prop';
        }
        if (!cls && /^[A-Z][A-Za-z0-9_]*$/.test(word) && /[a-z]/.test(word)) cls = 'tok-type';
        if (cls) { flush(i); appendTok(codeEl, cls, word); i = plain = end; continue; }
        i = end;
        continue;
      }
    }
    const op = text.slice(i).match(/^(?:=>|===|!==|==|!=|<=|>=|&&|\|\||\?\?|\?\.|\.\.\.|->|::)/);
    if (op) {
      flush(i); appendTok(codeEl, 'tok-op', op[0]); i = plain = i + op[0].length; continue;
    }
    i++;
  }
  flush(text.length);
}

export function highlightCode(codeEl, text, rawLang = '') {
  const lang = String(rawLang || '').toLowerCase().trim();
  if (!text || text.length > 65536 || lang === 'text' || lang === 'txt' || lang === 'plain') {
    codeEl.textContent = text;
    return;
  }
  if (lang === 'diff' || lang === 'patch') { highlightDiff(codeEl, text); return; }
  if (lang === 'html' || lang === 'htm' || lang === 'xml' || lang === 'svg') { highlightMarkup(codeEl, text); return; }
  if (lang === 'json' || lang === 'jsonc') { highlightJson(codeEl, text); return; }
  if (lang === 'css' || lang === 'scss' || lang === 'less') { highlightCss(codeEl, text); return; }
  if (['sh', 'bash', 'zsh', 'shell', 'ps1', 'powershell', 'cmd', 'bat'].includes(lang)) { highlightShell(codeEl, text); return; }
  if (['yaml', 'yml', 'toml', 'ini', 'conf', 'nginx', 'dockerfile'].includes(lang)) { highlightConfig(codeEl, text, lang === 'dockerfile'); return; }
  highlightGeneralCode(codeEl, text, lang);
}

function makeCodeBlock(codeLines, lang = '', infoMeta = '') {
  const rawCode = codeLines.join('\n');
  const normLang = String(lang || '').toLowerCase().trim();
  let previewDataUrl: any = null;
  let previewKind = '';
  if (normLang === 'svg') {
    previewDataUrl = svgToDataUrl(rawCode);
    if (previewDataUrl) previewKind = 'svg';
  } else if (normLang === 'mermaid') {
    const mermaidSvg = renderMermaidToSvg(rawCode);
    previewDataUrl = mermaidSvg ? svgToDataUrl(mermaidSvg) : null;
    if (previewDataUrl) previewKind = 'mermaid';
  }

  const wrap = element('div', undefined, 'md-code-block');
  if (previewDataUrl) wrap.dataset.previewMode = 'visual';
  const head = element('div', undefined, 'md-code-head');
  const metaGroup = element('div', undefined, 'md-code-meta');
  metaGroup.append(element('span', lang || 'code', 'md-code-lang'));
  if (infoMeta) {
    const titleMatch = infoMeta.match(/(?:title|file)=["']?([^"'\s]+)["']?/i);
    if (titleMatch) metaGroup.append(element('span', titleMatch[1], 'md-code-file'));
  }
  if (codeLines.length > 1) {
    metaGroup.append(element('span', `${codeLines.length} 行`, 'md-code-lines'));
  }
  head.append(metaGroup);

  const actions = element('div', undefined, 'md-code-actions');
  if (previewDataUrl) {
    const toggleBtn = element('button', undefined, 'md-code-action md-diagram-toggle');
    toggleBtn.type = 'button';
    toggleBtn.dataset.mode = 'visual';
    toggleBtn.setAttribute('aria-label', '切换预览与源码');
    toggleBtn.append(icon('code'), element('span', '源码'));
    actions.append(toggleBtn);
  } else {
    const wrapBtn = element('button', undefined, 'md-code-action md-code-wrap-btn');
    wrapBtn.type = 'button';
    wrapBtn.setAttribute('aria-label', '切换自动换行');
    wrapBtn.title = '切换自动换行';
    wrapBtn.append(icon('wrap'), element('span', '换行'));
    actions.append(wrapBtn);
    if (codeLines.length > 36) {
      wrap.dataset.collapsible = '1';
      wrap.dataset.collapsed = '1';
      const foldBtn = element('button', undefined, 'md-code-action md-code-fold-btn');
      foldBtn.type = 'button';
      foldBtn.setAttribute('aria-label', '展开或收起长代码');
      foldBtn.append(icon('down'), element('span', `展开 (${codeLines.length} 行)`));
      actions.append(foldBtn);
    }
  }
  const copyBtn = element('button', undefined, 'md-code-copy');
  copyBtn.type = 'button';
  copyBtn.setAttribute('aria-label', '复制代码');
  copyBtn.append(icon('copy'), element('span', '复制'));
  actions.append(copyBtn);
  head.append(actions);

  const pre = element('pre');
  const codeEl = element('code');
  highlightCode(codeEl, rawCode, lang);
  if (lang) codeEl.className = 'language-' + lang.replace(/[^a-zA-Z0-9_+-]/g, '');
  pre.append(codeEl);
  wrap.append(head);

  if (previewDataUrl) {
    const stage = element('div', undefined, 'md-diagram-stage' + (previewKind === 'svg' ? ' checkered' : ''));
    const previewBtn = element('button', undefined, 'md-img-btn md-diagram-img-btn');
    previewBtn.type = 'button';
    previewBtn.dataset.previewUrl = previewDataUrl;
    previewBtn.dataset.previewName = previewKind === 'mermaid' ? 'mermaid-diagram.svg' : 'graphic.svg';
    previewBtn.dataset.previewMime = 'image/svg+xml';
    previewBtn.title = '点击放大查看矢量图';
    const img = element('img', undefined, 'md-diagram-img');
    img.src = previewDataUrl;
    img.alt = previewKind === 'mermaid' ? 'Mermaid 图表' : 'SVG 图形';
    img.loading = 'lazy';
    previewBtn.append(img);
    stage.append(previewBtn);
    pre.hidden = true;
    wrap.append(stage, pre);
  } else {
    wrap.append(pre);
  }
  return wrap;
}

function isBlockBoundary(line, nextLine) {
  if (!line.trim()) return true;
  const fenceOpen = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
  if (fenceOpen && !(fenceOpen[1][0] === '`' && fenceOpen[2].includes('`'))) return true;
  if (/^\s*(?:\$\$|\\\[)/.test(line)) return true;
  if (/^\s*<details(?:\s+open)?\s*>/i.test(line)) return true;
  if (/^\s*(?:-\s*){3,}$|^\s*(?:\*\s*){3,}$|^\s*(?:_\s*){3,}$/.test(line)) return true;
  if (/^\s*#{1,6}\s+.+$/.test(line)) return true;
  if (/^\s*>/.test(line)) return true;
  if (/^\s*(?:[-*+]|\d+[.)])\s+/.test(line)) return true;
  if (line.includes('|') && parseTableSeparator(nextLine)) return true;
  return false;
}

function indentWidth(ws) {
  let width = 0;
  for (const ch of ws) width += ch === '\t' ? 2 : 1;
  return width;
}

function extractDefinitions(rawText) {
  const rawLines = rawText.split(/\r?\n/);
  const linkDefs = new Map();
  const footnotes = new Map();
  const kept: any[] = [];
  let fenceChar = '', fenceLen = 0;
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    if (fenceChar) {
      const trimmed = line.trim();
      if (trimmed.length >= fenceLen && trimmed === fenceChar.repeat(trimmed.length)) { fenceChar = ''; fenceLen = 0; }
      kept.push(line);
      continue;
    }
    const fm = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (fm && !(fm[1][0] === '`' && fm[2].includes('`'))) {
      fenceChar = fm[1][0]; fenceLen = fm[1].length;
      kept.push(line);
      continue;
    }
    const fnDef = line.match(/^\s*\[\^([A-Za-z0-9_-]{1,24})\]:\s+(.+)$/);
    if (fnDef) {
      footnotes.set(fnDef[1], fnDef[2].trim());
      continue;
    }
    const refDef = line.match(/^\s*\[([^\]]{1,120})\]:\s*<?(\S+?)>?(?:\s+["'(].*["')])?\s*$/);
    if (refDef && /^(?:https?:\/\/|mailto:|file:\/\/|\/|\.\.?\/|[A-Za-z0-9_.-]+\/)/i.test(refDef[2])) {
      linkDefs.set(refDef[1].trim().toLowerCase(), refDef[2].trim());
      continue;
    }
    kept.push(line);
  }
  return { lines: kept, linkDefs, footnotes };
}

function renderBlocks(container, text, ctx: any = null, isRoot = true) {
  let lines;
  let effectiveCtx = ctx;
  if (isRoot) {
    const extracted = extractDefinitions(text);
    lines = extracted.lines;
    if (extracted.linkDefs.size || extracted.footnotes.size) {
      effectiveCtx = { ...(ctx || {}), linkDefs: extracted.linkDefs, footnotes: extracted.footnotes };
    }
  } else {
    lines = text.split(/\r?\n/);
  }
  let i = 0;
  let paragraph: any[] = [];
  let listStack: any[] = [];

  function flushParagraph() {
    if (!paragraph.length) return;
    const p = element('p');
    inline(p, paragraph.join('\n'), true, effectiveCtx);
    container.append(p);
    paragraph = [];
  }
  function closeLists() {
    listStack = [];
  }

  while (i < lines.length) {
    const line = lines[i];
    const nextLine = lines[i + 1];

    // 1. Fenced code block (supports info strings with args and closing fence >= open length)
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (fenceMatch && !(fenceMatch[1][0] === '`' && fenceMatch[2].includes('`'))) {
      flushParagraph();
      closeLists();
      const fenceChar = fenceMatch[1][0];
      const fenceLen = fenceMatch[1].length;
      const infoParts = fenceMatch[2].trim().split(/\s+/);
      const lang = infoParts[0] || '';
      const infoMeta = infoParts.slice(1).join(' ');
      const codeLines: any[] = [];
      i++;
      while (i < lines.length) {
        const trimmed = lines[i].trim();
        if (trimmed.length >= fenceLen && trimmed === fenceChar.repeat(trimmed.length)) {
          i++;
          break;
        }
        codeLines.push(lines[i]);
        i++;
      }
      container.append(makeCodeBlock(codeLines, lang, infoMeta));
      continue;
    }

    // 1b. Display Math Block ($$ ... $$ or \[ ... \])
    const mathSingle = line.match(/^\s*\$\$(.+?)\$\$\s*$/) || line.match(/^\s*\\\[(.+?)\\\]\s*$/);
    if (mathSingle) {
      flushParagraph();
      closeLists();
      container.append(renderMathNode(mathSingle[1], true));
      i++;
      continue;
    }
    if (/^\s*(?:\$\$|\\\[)\s*$/.test(line)) {
      const closeRe = line.trim().startsWith('$$') ? /^\s*\$\$\s*$/ : /^\s*\\\]\s*$/;
      let j = i + 1;
      while (j < lines.length && !closeRe.test(lines[j])) j++;
      if (j < lines.length) {
        flushParagraph();
        closeLists();
        container.append(renderMathNode(lines.slice(i + 1, j).join('\n'), true));
        i = j + 1;
        continue;
      }
    }

    // 1c. Native HTML <details><summary>...</summary>...</details> collapsible block
    const detailsOpen = line.match(/^\s*<details(\s+open)?\s*>\s*$/i);
    if (detailsOpen) {
      let depth = 1;
      let j = i + 1;
      while (j < lines.length && depth > 0) {
        if (/^\s*<details(?:\s+open)?\s*>/i.test(lines[j])) depth++;
        else if (/^\s*<\/details>\s*$/i.test(lines[j])) depth--;
        if (depth > 0) j++;
      }
      if (depth === 0) {
        flushParagraph();
        closeLists();
        const innerLines = lines.slice(i + 1, j);
        let summaryText = '详情';
        if (innerLines.length) {
          const sm = innerLines[0].match(/^\s*<summary>(.*?)<\/summary>\s*$/i);
          if (sm) {
            summaryText = sm[1].trim() || '详情';
            innerLines.shift();
          }
        }
        const det = element('details', undefined, 'md-details');
        if (detailsOpen[1]) det.open = true;
        const sum = element('summary');
        inline(sum, summaryText, true, effectiveCtx);
        const body = element('div', undefined, 'md-details-body');
        renderBlocks(body, innerLines.join('\n'), effectiveCtx, false);
        det.append(sum, body);
        container.append(det);
        i = j + 1;
        continue;
      }
    }

    // 2. Blank line
    if (!line.trim()) {
      flushParagraph();
      closeLists();
      i++;
      continue;
    }

    // 3. GFM Table
    const tableAligns = line.includes('|') ? parseTableSeparator(nextLine) : null;
    if (tableAligns) {
      const headerCells = splitTableRow(line);
      if (headerCells.length === tableAligns.length || headerCells.length > 0) {
        flushParagraph();
        closeLists();
        const colCount = Math.max(headerCells.length, tableAligns.length);
        const wrap = element('div', undefined, 'md-table-wrap');
        const table = element('table', undefined, 'md-table');
        const tsvRows = [headerCells.slice(0, colCount).join('\t')];
        const thead = element('thead');
        const htr = element('tr');
        for (let c = 0; c < colCount; c++) {
          const th = element('th');
          if (tableAligns[c]) th.style.textAlign = tableAligns[c];
          inline(th, headerCells[c] ?? '', true, effectiveCtx);
          htr.append(th);
        }
        thead.append(htr);
        table.append(thead);
        const tbody = element('tbody');
        i += 2;
        while (i < lines.length) {
          const rowLine = lines[i];
          if (!rowLine.trim() || !rowLine.includes('|')) break;
          if (isBlockBoundary(rowLine, lines[i + 1]) && !parseTableSeparator(lines[i + 1])) {
            // Headings / quotes / fences / hrs break out of table
            if (/^\s*(?:#{1,6}\s|>|`{3,}|~{3,}|(?:-\s*){3,}$|(?:\*\s*){3,}$|(?:_\s*){3,}$)/.test(rowLine)) break;
          }
          const rowCells = splitTableRow(rowLine);
          tsvRows.push(rowCells.slice(0, colCount).join('\t'));
          const tr = element('tr');
          for (let c = 0; c < colCount; c++) {
            const td = element('td');
            if (tableAligns[c]) td.style.textAlign = tableAligns[c];
            inline(td, rowCells[c] ?? '', true, effectiveCtx);
            tr.append(td);
          }
          tbody.append(tr);
          i++;
        }
        if (tbody.childNodes?.length || tbody.children?.length) table.append(tbody);
        const copyTblBtn = element('button', undefined, 'md-table-copy');
        copyTblBtn.type = 'button';
        copyTblBtn.dataset.copyText = tsvRows.join('\n');
        copyTblBtn.setAttribute('aria-label', '复制表格');
        copyTblBtn.title = '复制表格数据';
        copyTblBtn.append(icon('copy'), element('span', '复制表格'));
        wrap.append(copyTblBtn, table);
        container.append(wrap);
        continue;
      }
    }

    // 4. Horizontal rule
    if (/^\s*(?:-\s*){3,}$|^\s*(?:\*\s*){3,}$|^\s*(?:_\s*){3,}$/.test(line)) {
      flushParagraph();
      closeLists();
      container.append(element('hr', undefined, 'md-hr'));
      i++;
      continue;
    }

    // 5. ATX Headings h1-h6
    const headingMatch = line.match(/^\s*(#{1,6})\s+(.+?)(?:\s+#+\s*)?$/);
    if (headingMatch) {
      flushParagraph();
      closeLists();
      const level = headingMatch[1].length;
      const h = element('h' + level, undefined, 'md-h md-h' + level);
      inline(h, headingMatch[2], true, effectiveCtx);
      container.append(h);
      i++;
      continue;
    }

    // 6. Blockquote & GitHub Alerts (recursively renders nested blocks!)
    if (/^\s*>/.test(line)) {
      flushParagraph();
      closeLists();
      const quoteLines: any[] = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ''));
        i++;
      }
      let kind = '';
      const alertMatch = quoteLines[0]?.match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(.*)$/i);
      if (alertMatch) {
        kind = alertMatch[1].toUpperCase();
        if (alertMatch[2]) quoteLines[0] = alertMatch[2];
        else quoteLines.shift();
      }
      const warn = kind === 'WARNING' || kind === 'CAUTION';
      const q = element('blockquote', undefined, 'md-quote' + (kind ? ' md-alert' + (warn ? ' warn' : '') : ''));
      if (kind && ALERT_LABELS[kind]) q.append(element('span', ALERT_LABELS[kind], 'md-alert-title'));
      if (quoteLines.length) {
        const content = element('div', undefined, 'md-quote-body');
        renderBlocks(content, quoteLines.join('\n'), effectiveCtx, false);
        q.append(content);
      }
      container.append(q);
      continue;
    }

    // 7. Nested lists & GFM task lists
    const itemMatch = line.match(/^(\s*)(?:([-*+])|(\d+)[.)])\s+(.*)$/);
    if (itemMatch) {
      flushParagraph();
      const ind = indentWidth(itemMatch[1]);
      const tag = itemMatch[3] ? 'ol' : 'ul';
      const startNum = itemMatch[3] ? Number(itemMatch[3]) : 1;
      const itemText = itemMatch[4];
      while (listStack.length > 1 && ind < listStack[listStack.length - 1].indent) {
        listStack.pop();
      }
      let top = listStack[listStack.length - 1];
      if (!top) {
        const el = element(tag);
        if (tag === 'ol' && startNum !== 1) el.setAttribute('start', String(startNum));
        container.append(el);
        top = { indent: ind, tag, el, lastLi: null };
        listStack.push(top);
      } else if (ind > top.indent && top.lastLi) {
        const el = element(tag);
        if (tag === 'ol' && startNum !== 1) el.setAttribute('start', String(startNum));
        top.lastLi.append(el);
        top = { indent: ind, tag, el, lastLi: null };
        listStack.push(top);
      } else if (top.tag !== tag) {
        listStack.pop();
        const parent = listStack[listStack.length - 1]?.lastLi ?? container;
        const el = element(tag);
        if (tag === 'ol' && startNum !== 1) el.setAttribute('start', String(startNum));
        parent.append(el);
        top = { indent: ind, tag, el, lastLi: null };
        listStack.push(top);
      }
      const taskMatch = itemText.match(/^\[([ xX])\]\s+(.*)$/);
      let li;
      if (taskMatch) {
        const checked = taskMatch[1].toLowerCase() === 'x';
        li = element('li', undefined, checked ? 'md-task-item done' : 'md-task-item');
        const box = element('input', undefined, 'md-task-box');
        box.type = 'checkbox';
        box.disabled = true;
        box.setAttribute('disabled', '');
        if (checked) { box.checked = true; box.setAttribute('checked', ''); }
        const span = element('span', undefined, 'md-task-text');
        inline(span, taskMatch[2], true, effectiveCtx);
        li.append(box, span);
      } else {
        li = element('li');
        inline(li, itemText, true, effectiveCtx);
      }
      top.el.append(li);
      top.lastLi = li;
      i++;
      continue;
    }

    // Indented continuation of an active list item
    if (listStack.length && /^\s{2,}\S/.test(line)) {
      const lastLi = listStack[listStack.length - 1].lastLi;
      if (lastLi) {
        lastLi.append(element('br'));
        inline(lastLi, line.trim(), true, effectiveCtx);
        i++;
        continue;
      }
    }

    // 8. Normal paragraph line
    closeLists();
    paragraph.push(line);
    i++;
  }
  flushParagraph();
  if (isRoot && effectiveCtx?.footnotes?.size) {
    const fnSec = element('section', undefined, 'md-footnotes');
    const ol = element('ol');
    for (const [key, val] of effectiveCtx.footnotes.entries()) {
      const li = element('li');
      li.append(element('span', `[${key}] `, 'md-fn-key'));
      inline(li, val, true, effectiveCtx);
      ol.append(li);
    }
    fnSec.append(ol);
    container.append(fnSec);
  }
}

function formatted(text, ctx: any = null) {
  const body = element('div', undefined, 'answer');
  renderBlocks(body, text, ctx);
  return body;
}

const toolLabels = {
  workspace_read_file: '读取文件', workspace_read_files: '批量读取', workspace_list_directory: '查看目录',
  workspace_file_info: '文件信息', workspace_search: '搜索项目', workspace_create_directory: '创建目录',
  workspace_write_file: '写入文件', workspace_edit_file: '编辑文件', workspace_delete_file: '删除文件',
  workspace_move_file: '移动文件', workspace_apply_patch: '应用补丁', workspace_run: '执行命令',
  workspace_bg_start: '启动后台进程', workspace_bg_list: '查看后台进程', workspace_bg_output: '读取进程输出',
  workspace_bg_input: '发送进程输入', workspace_bg_stop: '停止后台进程',
  browser_status: '浏览器状态', browser_tabs: '查看标签页', browser_snapshot: '网页结构快照',
  browser_screenshot: '网页截图', browser_logs: '控制台/网络日志', browser_wait: '等待网页元素',
  browser_navigate: '打开网页', browser_click: '点击网页元素', browser_type: '输入网页内容',
  browser_press: '网页按键', browser_scroll: '滚动网页', browser_eval: '执行网页脚本',
  browser_tab_action: '管理标签页',
  session_read_attachment: '读取附件', session_send_attachment: '写入附件', session_show_image: '展示图片',
  memory_save: '保存记忆', memory_list: '查看记忆', memory_delete: '删除记忆',
  plugin_list_resources: '列出插件资源', plugin_read_resource: '读取插件资源',
  plugin_list_prompts: '列出插件提示词', plugin_get_prompt: '获取插件提示词',
};

function fmtSize(bytes) {
  if (bytes >= 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
  if (bytes >= 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return bytes + ' B';
}
function normalizeTimestampMs(raw) {
  if (raw === null || raw === undefined || raw === false || raw === '') return null;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) return null;
    return raw >= 1e9 && raw < 1e12 ? raw * 1000 : raw;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const num = Number(trimmed);
      if (!Number.isFinite(num) || num <= 0) return null;
      return num >= 1e9 && num < 1e12 ? num * 1000 : num;
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  return null;
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function formatTimezoneOffset(date) {
  const offsetMin = -date.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  const h = Math.floor(abs / 60);
  const m = abs % 60;
  return m ? `UTC${sign}${h}:${pad2(m)}` : `UTC${sign}${h}`;
}

export function formatTurnEndTime(rawTs, nowMs = Date.now()) {
  const ts = normalizeTimestampMs(rawTs);
  if (ts === null) return '';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  const nowTs = normalizeTimestampMs(nowMs) ?? Date.now();
  const now = new Date(nowTs);
  const timePart = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  if (d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()) {
    return timePart;
  }
  const datePart = `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  if (d.getFullYear() === now.getFullYear()) {
    return `${datePart} ${timePart}`;
  }
  return `${d.getFullYear()}-${datePart} ${timePart}`;
}

export function formatTurnEndFullTime(rawTs) {
  const ts = normalizeTimestampMs(rawTs);
  if (ts === null) return '';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())} (${formatTimezoneOffset(d)})`;
}

export function fmtDuration(ms, { precise = false } = {}) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 59950) return `${(ms / 1000).toFixed(1).replace(/\.0$/, '')}s`;
  const totalSec = Math.round(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) {
    if (precise) return `${h}h${m ? `${m}m` : ''}${s ? `${s}s` : ''}`;
    if (m > 0) return `${h}h${m}m`;
    return s > 0 ? `${h}h${s}s` : `${h}h`;
  }
  return s > 0 ? `${m}m${s}s` : `${m}m`;
}

function renderMediaGallery(images, { sessionId = '', isWeb = false, compact = false } = {}) {
  const list = Array.isArray(images) ? images.filter(img => img && (img.id || img.previewUrl)) : [];
  if (!list.length) return null;
  const grid = element('div', undefined, 'media-gallery' + (compact ? ' compact' : '') + (list.length === 1 ? ' single' : ''));
  for (const img of list) {
    const url = img.previewUrl || (isWeb && sessionId && img.id ? `/api/sessions/${sessionId}/attachments/${img.id}` : '');
    const btn = element('button', undefined, 'media-gallery-btn');
    btn.type = 'button';
    btn.dataset.previewName = img.name || '图片';
    btn.dataset.previewSize = String(img.size ?? 0);
    if (img.mime) btn.dataset.previewMime = img.mime;
    if (url) btn.dataset.previewUrl = url;
    if (img.id) btn.dataset.attId = img.id;
    if (sessionId) btn.dataset.sessionId = sessionId;
    if (img.path) btn.dataset.mediaPath = img.path;
    btn.title = `点击查看大图：${img.name || img.path || '图片'}${img.size ? ` (${fmtSize(img.size)})` : ''}`;
    btn.setAttribute('aria-label', `预览图片 ${img.name || '图片'}`);
    const imgEl = element('img', undefined, 'media-gallery-img');
    imgEl.alt = img.name || img.path || '图片';
    imgEl.loading = 'lazy';
    if (url) {
      imgEl.src = url;
    } else if (img.id && sessionId) {
      imgEl.dataset.deferredMedia = 'attachment';
      imgEl.dataset.attId = img.id;
      imgEl.dataset.sessionId = sessionId;
    }
    btn.append(imgEl);
    const metaLabel = img.path || img.name || '';
    if (metaLabel) {
      const cap = element('span', metaLabel, 'media-gallery-cap');
      btn.append(cap);
    }
    grid.append(btn);
  }
  return grid;
}

function renderStructuredDiffRows(rows) {
  const box = element('div', undefined, 'tool-diff');
  for (const r of rows) {
    if (r.kind === 'sep') {
      box.append(element('div', r.text, 'tool-diff-row sep'));
      continue;
    }
    if (r.kind === 'hunk') {
      box.append(element('div', r.text, 'tool-diff-row hunk'));
      continue;
    }
    const row = element('div', undefined, 'tool-diff-row ' + r.kind);
    const sign = r.kind === 'add' ? '+' : r.kind === 'del' ? '-' : ' ';
    if (r.oldLine !== undefined || r.newLine !== undefined) {
      row.append(
        element('span', r.oldLine != null ? String(r.oldLine) : '', 'tool-diff-ln'),
        element('span', r.newLine != null ? String(r.newLine) : '', 'tool-diff-ln'),
      );
    }
    row.append(element('span', sign, 'tool-diff-sign'), element('span', r.text, 'tool-diff-code'));
    box.append(row);
  }
  return box;
}

function toolStep(event, expanded, liveOutput, { sessionId = '', isWeb = false, suppressImages = false } = {}) {
  const statusCls = event.status === 'failed' ? ' is-failed' : event.status === 'running' ? ' is-running' : ' is-done';
  const step = element('details', undefined, 'tool-step' + statusCls);
  step.dataset.call = event.id;
  step.open = expanded.has(event.id);
  const summary = element('summary');
  const isPlugin = typeof event.name === 'string' && event.name.startsWith('plug_') && event.name.includes('__');
  let label = toolLabels[event.name] ?? event.name;
  let pluginBadge = '';
  if (isPlugin) {
    const rest = event.name.slice(5);
    const sepIdx = rest.indexOf('__');
    if (sepIdx > 0) {
      pluginBadge = '插件 · ' + rest.slice(0, sepIdx);
      label = rest.slice(sepIdx + 2);
    }
  }
  const targetBadge = event.name?.startsWith('browser_') ? '内置浏览器' : pluginBadge;
  const subject = event.input?.path ?? (Array.isArray(event.input?.paths) ? event.input.paths.join(', ').slice(0, 56) : null) ?? event.input?.fromPath ?? event.input?.url ?? event.input?.ref ?? event.input?.selector ?? event.input?.processId ?? event.input?.attachment ?? event.input?.key ?? event.input?.pattern ?? event.input?.command?.slice(0, 56) ?? '';
  const status = event.status === 'failed' ? '失败' : event.status === 'running' ? '进行中' : '';

  let editDiff: any = null;
  let patchParsed: any = null;
  let diffBadge: any = null;
  if (event.name === 'workspace_edit_file' && typeof event.input?.oldText === 'string' && typeof event.input?.newText === 'string') {
    editDiff = buildLineDiff(event.input.oldText, event.input.newText);
    if (editDiff.additions || editDiff.deletions) diffBadge = { add: editDiff.additions, del: editDiff.deletions };
  } else if (event.name === 'workspace_apply_patch' && typeof event.input?.patch === 'string') {
    patchParsed = parsePatchSections(event.input.patch);
    if (patchParsed.additions || patchParsed.deletions) diffBadge = { add: patchParsed.additions, del: patchParsed.deletions };
  }

  const iconName = isPlugin
    ? 'plug'
    : event.name === 'session_show_image' || event.name === 'browser_screenshot'
      ? 'image'
      : event.name?.startsWith('memory_')
        ? 'spark'
        : event.name?.startsWith('browser_')
          ? 'globe'
          : event.name?.includes('read')
            ? 'file'
            : 'terminal';
  summary.append(
    element('span', '', 'tool-dot'),
    icon(iconName),
    element('span', [label, targetBadge, subject, status].filter(Boolean).join(' · '), 'tool-summary-text'),
  );
  if (diffBadge) {
    const stats = element('span', undefined, 'tool-diff-stats');
    if (diffBadge.add) stats.append(element('span', `+${diffBadge.add}`, 'stat-add'));
    if (diffBadge.del) stats.append(element('span', `-${diffBadge.del}`, 'stat-del'));
    summary.append(stats);
  }
  summary.append(icon('down'));
  step.append(summary);

  const outputText = event.output ?? (event.status === 'running' && liveOutput ? liveOutput : null);
  const body = element('div', undefined, 'tool-step-body');

  if ((event.name === 'workspace_run' || event.name === 'workspace_bg_start') && event.input?.command) {
    const cmdBar = element('div', undefined, 'tool-cmd-bar');
    cmdBar.append(element('span', '$', 'tool-cmd-prompt'), element('code', event.input.command, 'tool-cmd-text'));
    const copyCmdBtn = element('button', undefined, 'tool-mini-copy');
    copyCmdBtn.type = 'button';
    copyCmdBtn.dataset.copyText = event.input.command;
    copyCmdBtn.title = '复制命令';
    copyCmdBtn.append(icon('copy'));
    cmdBar.append(copyCmdBtn);
    body.append(cmdBar);
  }

  if (editDiff && editDiff.rows.length) {
    body.append(renderStructuredDiffRows(editDiff.rows));
  } else if (patchParsed && patchParsed.files.length) {
    for (const pf of patchParsed.files) {
      const fileHead = element('div', undefined, 'tool-diff-file');
      const actLabel = pf.action === 'add' ? '新增' : pf.action === 'delete' ? '删除' : '修改';
      fileHead.append(element('span', actLabel, 'tool-diff-tag ' + pf.action), element('code', pf.path));
      if (pf.additions || pf.deletions) {
        const st = element('span', undefined, 'tool-diff-stats');
        if (pf.additions) st.append(element('span', `+${pf.additions}`, 'stat-add'));
        if (pf.deletions) st.append(element('span', `-${pf.deletions}`, 'stat-del'));
        fileHead.append(st);
      }
      body.append(fileHead);
      if (pf.rows.length) body.append(renderStructuredDiffRows(pf.rows));
    }
    if (patchParsed.truncated) body.append(element('div', '… 补丁内容较长，已截断预览', 'tool-diff-note'));
  }

  const preWrap = element('div', undefined, 'tool-out-wrap');
  preWrap.append(element('pre', outputText ?? (event.status === 'running' ? '等待设备返回结果…' : '本次操作已结束。')));
  if (outputText) {
    const copyOutBtn = element('button', undefined, 'tool-mini-copy tool-out-copy');
    copyOutBtn.type = 'button';
    copyOutBtn.dataset.copyText = outputText;
    copyOutBtn.title = '复制工具输出';
    copyOutBtn.append(icon('copy'));
    preWrap.append(copyOutBtn);
  }
  body.append(preWrap);
  step.append(body);

  if (!suppressImages && Array.isArray(event.images) && event.images.length && event.name !== 'session_show_image') {
    const wrap = element('div', undefined, 'tool-step-group');
    const strip = renderMediaGallery(event.images, { sessionId, isWeb, compact: true });
    wrap.append(step);
    if (strip) wrap.append(strip);
    return wrap;
  }
  return step;
}

function thinkingStep(id, text, expanded, openDefault = false) {
  const details = element('details', undefined, 'thinking-step');
  details.dataset.think = id;
  details.open = expanded.has(id) || openDefault;
  const summary = element('summary');
  const charCount = String(text || '').trim().length;
  const label = charCount > 0 ? `思考过程 · ${charCount} 字` : '思考过程';
  summary.append(icon('spark'), element('span', label), icon('down'));
  const body = element('div', undefined, 'thinking-body formatted');
  renderBlocks(body, text, null, true);
  details.append(summary, body);
  return details;
}

const Q_REC_PREFIX_RE = /^\s*\(Recommended\)\s*/i;
const Q_REC_SUFFIX_RE = /\s*\(Recommended\)\s*$/i;
const LEGACY_OPT_RE = /^\s*-\s+\[(\d+)\]\s+(.+?)\s*$/;

function parseLegacyOption(raw) {
  const rawLabel = String(raw ?? '').trim();
  const recommended = Q_REC_PREFIX_RE.test(rawLabel) || Q_REC_SUFFIX_RE.test(rawLabel);
  const label = rawLabel.replace(Q_REC_PREFIX_RE, '').replace(Q_REC_SUFFIX_RE, '').trim() || rawLabel;
  return { label, rawLabel, ...(recommended ? { recommended: true } : {}) };
}

export function extractLegacyQuestionPrompt(text) {
  const raw = String(text ?? '').replace(/\r\n/g, '\n');
  if (!raw.includes('- [1] ')) return null;
  const lines = raw.split('\n');
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  const runs: any[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (fence) {
      if (!inFence && !(fence[1][0] === '`' && fence[2].includes('`'))) {
        inFence = true; fenceChar = fence[1][0]; fenceLen = fence[1].length;
        continue;
      } else if (inFence && fence[1][0] === fenceChar && fence[1].length >= fenceLen && !fence[2].trim()) {
        inFence = false;
        continue;
      }
    }
    if (inFence) continue;
    const m = line.match(LEGACY_OPT_RE);
    if (m && Number(m[1]) === 1) {
      const options = [parseLegacyOption(m[2])];
      let j = i + 1;
      let expected = 2;
      while (j < lines.length) {
        const nm = lines[j].match(LEGACY_OPT_RE);
        if (!nm || Number(nm[1]) !== expected) break;
        options.push(parseLegacyOption(nm[2]));
        expected++;
        j++;
      }
      if (options.length >= 2) {
        let qEnd = i - 1;
        while (qEnd >= 0 && !lines[qEnd].trim()) qEnd--;
        let qStart = qEnd;
        const prevLimit = runs.length ? runs[runs.length - 1].optEnd : -1;
        while (qStart > prevLimit && lines[qStart].trim() && !/^\s*(?:#{1,6}\s|>|[-*+]\s|\d+[.)]\s|```|~~~)/.test(lines[qStart])) {
          qStart--;
        }
        qStart++;
        if (qStart <= qEnd) {
          const question = lines.slice(qStart, qEnd + 1).map(s => s.trim()).join(' ').trim();
          if (question) {
            runs.push({ qStart, optStart: i, optEnd: j - 1, question, options });
            i = j - 1;
            continue;
          }
        }
      }
    }
  }
  if (!runs.length) return null;
  const trailing = lines.slice(runs[runs.length - 1].optEnd + 1).join('').trim();
  if (trailing) return null;
  for (let k = 1; k < runs.length; k++) {
    const gap = lines.slice(runs[k - 1].optEnd + 1, runs[k].qStart).join('').trim();
    if (gap) return null;
  }
  const introText = lines.slice(0, runs[0].qStart).join('\n').trim();
  const questions = runs.map((r, idx) => ({
    id: `legacy_q${idx + 1}`,
    question: r.question,
    multiSelect: false,
    allowOther: true,
    options: r.options,
  }));
  return { introText, questions };
}

function sanitizePlaceholderTargetForCopy(rawTarget) {
  const target = String(rawTarget || '').trim();
  if (!target) return null;
  if (/^file:\/\//i.test(target)) {
    try {
      const u = new URL(target);
      if (u.protocol !== 'file:') return null;
      if (u.hostname && u.hostname.toLowerCase() !== 'localhost') return null;
      const { path, stripped } = stripServerPlaceholderRoot(u.pathname || '');
      if (!stripped) return null;
      return path + (u.hash || '');
    } catch {
      return null;
    }
  }
  if (target.startsWith('/')) {
    const hashIdx = target.indexOf('#');
    const pathPart = hashIdx >= 0 ? target.slice(0, hashIdx) : target;
    const hashPart = hashIdx >= 0 ? target.slice(hashIdx) : '';
    const { path, stripped } = stripServerPlaceholderRoot(pathPart);
    if (!stripped) return null;
    return path + hashPart;
  }
  return null;
}

function sanitizeCopiedMarkdown(text) {
  if (typeof text !== 'string' || !text) return text;
  if (!SERVER_PLACEHOLDER_ROOTS.some(r => text.includes(r))) return text;
  const parts = text.split(/(\r?\n)/);
  let fenceChar = '';
  let fenceLen = 0;
  for (let i = 0; i < parts.length; i += 2) {
    const line = parts[i];
    if (fenceChar) {
      const trimmed = line.trim();
      if (trimmed.length >= fenceLen && trimmed === fenceChar.repeat(trimmed.length)) {
        fenceChar = '';
        fenceLen = 0;
      }
      continue;
    }
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (fenceMatch && !(fenceMatch[1][0] === '`' && fenceMatch[2].includes('`'))) {
      fenceChar = fenceMatch[1][0];
      fenceLen = fenceMatch[1].length;
      continue;
    }
    if (!SERVER_PLACEHOLDER_ROOTS.some(r => line.includes(r))) continue;
    let out = '';
    let cursor = 0;
    let plainStart = 0;
    const flush = end => { if (end > plainStart) out += line.slice(plainStart, end); };
    while (cursor < line.length) {
      const ch = line[cursor];
      if (ch === '\\' && cursor + 1 < line.length) { cursor += 2; continue; }
      if (ch === '`') {
        let ticks = 1;
        while (line[cursor + ticks] === '`') ticks++;
        const close = findCodeSpanClose(line, cursor + ticks, ticks);
        if (close >= 0) { cursor = close + ticks; continue; }
        cursor += ticks;
        continue;
      }
      if (ch === '[') {
        const link = findMarkdownLink(line, cursor);
        if (link) {
          const rewritten = sanitizePlaceholderTargetForCopy(link.rawTarget);
          if (rewritten !== null) {
            flush(cursor);
            const trimmedLabel = link.rawLabel.trim();
            const isCode = trimmedLabel.length >= 2 && trimmedLabel.startsWith('`') && trimmedLabel.endsWith('`') && !trimmedLabel.slice(1, -1).includes('`');
            const innerLabel = isCode ? trimmedLabel.slice(1, -1) : trimmedLabel;
            const cleanedLabel = cleanPlaceholderLabel(innerLabel);
            const finalLabel = cleanedLabel === innerLabel ? link.rawLabel : (isCode ? '`' + cleanedLabel + '`' : cleanedLabel);
            out += `[${finalLabel}](${rewritten})`;
            cursor = plainStart = link.endIdx;
            continue;
          }
          cursor = link.endIdx;
          continue;
        }
      }
      if ((ch === 'f' || ch === 'F') && /^file:\/\/(?:localhost)?\//i.test(line.slice(cursor, cursor + 18))) {
        const m = line.slice(cursor).match(/^file:\/\/(?:localhost)?\/[^\s<>()`"'\]]+/i);
        if (m) {
          const rawUrl = m[0].replace(/[.,;:!?。，；：！？]+$/, '');
          const rewritten = sanitizePlaceholderTargetForCopy(rawUrl);
          if (rewritten !== null) {
            flush(cursor);
            const pathOnly = rewritten.split('#')[0];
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
    parts[i] = out;
  }
  return parts.join('');
}

function makeAssistantActions(text) {
  const bar = element('div', undefined, 'assistant-actions');
  const cleanMd = sanitizeCopiedMarkdown(text);
  const btn = element('button', undefined, 'msg-action-btn msg-copy-btn');
  btn.type = 'button';
  btn.dataset.copyText = cleanMd;
  btn.dataset.tooltip = '复制回答';
  btn.setAttribute('aria-label', '复制回答');
  btn.append(icon('copy'));
  bar.append(btn);

  const plainBtn = element('button', undefined, 'msg-action-btn msg-copy-plain-btn');
  plainBtn.type = 'button';
  plainBtn.dataset.tooltip = '复制纯文本';
  plainBtn.setAttribute('aria-label', '复制纯文本');
  plainBtn.append(icon('file'));
  bar.append(plainBtn);
  return bar;
}

function engineDisplayName(engine) {
  return engine === 'antigravity' ? 'Antigravity' : engine === 'codex' ? 'Codex' : engine === 'claude' ? 'Claude' : '助手';
}

function isQuestionComplete(questions, draft) {
  const picked = draft?.picked ?? {};
  const other = draft?.other ?? {};
  return questions.every(q => {
    const p = picked[q.id];
    const o = typeof other[q.id] === 'string' ? other[q.id].trim() : '';
    return (Array.isArray(p) && p.length > 0) || Boolean(o);
  });
}

function makeQuestionCard(prompt: any, { answerEvent = null, superseded = false, hasActiveTurn = false, draft = null }: any = {}) {
  const questions = Array.isArray(prompt?.questions) ? prompt.questions : [];
  const mode = prompt?.mode || (prompt?.engine === 'codex' ? 'live' : 'next_turn');
  const resolved = Boolean(answerEvent) || (mode !== 'live' && superseded) || (mode === 'live' && !hasActiveTurn);
  const card = element('section', undefined, 'ai-question-card' + (resolved ? ' resolved' : ' active'));
  card.dataset.questionId = prompt.id;
  card.dataset.questionMode = mode;
  card.setAttribute('aria-label', 'AI 交互式提问');

  if (resolved) {
    const head = element('div', undefined, 'q-card-head');
    const titleWrap = element('div', undefined, 'q-card-title-wrap');
    const isAnswered = Boolean(answerEvent && !answerEvent.skipped);
    titleWrap.append(icon(isAnswered ? 'check' : 'info'));
    const statusText = answerEvent?.cancelled
      ? '已取消提问'
      : answerEvent?.skipped
        ? '已跳过提问'
        : answerEvent
          ? '已回答提问'
          : superseded
            ? '已通过对话回复'
            : '提问已结束';
    titleWrap.append(element('span', statusText, 'q-card-title'));
    head.append(titleWrap);
    if (prompt.engine) head.append(element('span', engineDisplayName(prompt.engine), 'q-badge'));
    card.append(head);

    if (questions.length) {
      const list = element('div', undefined, 'q-resolved-list');
      for (let qi = 0; qi < questions.length; qi++) {
        const q = questions[qi];
        const row = element('div', undefined, 'q-resolved-row');
        const qLabel = questions.length > 1 ? `${qi + 1}. ${q.question}` : q.question;
        row.append(element('div', qLabel, 'q-resolved-q'));
        const ansWrap = element('div', undefined, 'q-resolved-answers');
        const rawVals = answerEvent?.answers?.[q.id] ?? answerEvent?.answers?.[q.question];
        const vals = Array.isArray(rawVals) ? rawVals : (typeof rawVals === 'string' && rawVals ? [rawVals] : []);
        if (answerEvent?.skipped) {
          ansWrap.append(element('span', answerEvent.cancelled ? '已取消' : '已跳过', 'q-resolved-chip muted'));
        } else if (vals.length) {
          for (const val of vals) {
            const matchedOpt = (q.options ?? []).find(o => (o.rawLabel ?? o.label) === val || o.label === val);
            const display = q.secret ? '••••••' : (matchedOpt?.label ?? val);
            ansWrap.append(element('span', display, 'q-resolved-chip'));
          }
        } else if (superseded) {
          ansWrap.append(element('span', '已在下方消息中回复', 'q-resolved-chip muted'));
        } else {
          ansWrap.append(element('span', '未作答', 'q-resolved-chip muted'));
        }
        row.append(ansWrap);
        list.append(row);
      }
      card.append(list);
    }
    return card;
  }

  const picked = draft?.picked ?? {};
  const other = draft?.other ?? {};
  const submitting = Boolean(draft?.submitting);
  const complete = isQuestionComplete(questions, draft);

  const head = element('div', undefined, 'q-card-head');
  const titleWrap = element('div', undefined, 'q-card-title-wrap');
  const dot = element('span', undefined, 'q-live-dot');
  dot.setAttribute('aria-hidden', 'true');
  titleWrap.append(dot, element('span', 'AI 需要你确认以下问题', 'q-card-title'));
  const badges = element('div', undefined, 'q-head-badges');
  if (questions.length > 1) badges.append(element('span', `共 ${questions.length} 题`, 'q-badge'));
  if (prompt.engine) badges.append(element('span', engineDisplayName(prompt.engine), 'q-badge'));
  head.append(titleWrap, badges);
  card.append(head);

  const body = element('div', undefined, 'q-card-body');
  for (let qi = 0; qi < questions.length; qi++) {
    const q = questions[qi];
    const item = element('div', undefined, 'q-item');
    item.dataset.qid = q.id;
    item.dataset.multi = q.multiSelect ? '1' : '0';

    const itemHead = element('div', undefined, 'q-item-head');
    if (q.header) itemHead.append(element('span', q.header, 'q-header-chip'));
    const qTitle = element('div', questions.length > 1 ? `${qi + 1}. ${q.question}` : q.question, 'q-title');
    itemHead.append(qTitle);
    itemHead.append(element('span', q.multiSelect ? '可多选' : '单选', 'q-mode-tag'));
    item.append(itemHead);

    const optList = element('div', undefined, 'q-options');
    const pickedForQ = Array.isArray(picked[q.id]) ? picked[q.id] : [];
    const options = Array.isArray(q.options) ? q.options : [];
    for (let oi = 0; oi < options.length; oi++) {
      const opt = options[oi];
      const value = opt.rawLabel ?? opt.label;
      const selected = pickedForQ.includes(value);
      const btn = element('button', undefined, 'q-option' + (selected ? ' selected' : ''));
      btn.type = 'button';
      btn.dataset.qid = q.id;
      btn.dataset.value = value;
      btn.dataset.index = String(oi + 1);
      btn.setAttribute('aria-pressed', selected ? 'true' : 'false');
      if (submitting) btn.disabled = true;

      const indicator = element('span', undefined, 'q-opt-indicator' + (q.multiSelect ? ' multi' : ' single'));
      if (selected) indicator.append(icon('check'));
      else indicator.textContent = String(oi + 1);

      const content = element('span', undefined, 'q-opt-content');
      const labelRow = element('span', undefined, 'q-opt-label-row');
      labelRow.append(element('span', opt.label, 'q-opt-label'));
      if (opt.recommended) labelRow.append(element('span', '推荐', 'q-rec-badge'));
      content.append(labelRow);
      if (opt.description) content.append(element('span', opt.description, 'q-opt-desc'));

      btn.append(indicator, content);
      optList.append(btn);
    }

    if (q.allowOther !== false || !options.length) {
      const otherVal = typeof other[q.id] === 'string' ? other[q.id] : '';
      const otherWrap = element('div', undefined, 'q-other-wrap' + (otherVal.trim() ? ' filled' : ''));
      const input = element('input', undefined, 'q-other-input');
      input.type = q.secret ? 'password' : 'text';
      input.autocomplete = 'off';
      input.dataset.qid = q.id;
      input.placeholder = q.secret
        ? '输入私密内容（不会明文显示）'
        : options.length
          ? '其他（自己填写）'
          : '输入你的回答';
      input.value = otherVal;
      if (submitting) input.disabled = true;
      otherWrap.append(input);
      optList.append(otherWrap);
    }

    item.append(optList);
    body.append(item);
  }
  card.append(body);

  const foot = element('div', undefined, 'q-card-foot');
  const actions = element('div', undefined, 'q-foot-actions');
  const submitBtn = element('button', submitting ? '正在提交…' : '提交回答', 'primary q-submit-btn');
  submitBtn.type = 'button';
  if (!complete || submitting) submitBtn.disabled = true;
  const skipBtn = element('button', '跳过', 'secondary q-skip-btn');
  skipBtn.type = 'button';
  if (submitting) skipBtn.disabled = true;
  actions.append(submitBtn, skipBtn);
  const hint = element('span', complete ? '已选择完成，点击提交继续' : '请选择选项或填写自定义回答', 'q-foot-hint');
  foot.append(actions, hint);
  card.append(foot);

  return card;
}

export type WorkRunToolCategory = 'read' | 'list' | 'search' | 'edit' | 'run' | 'browser' | 'plugin' | 'memory' | 'other';

export function classifyToolForRun(name: unknown): WorkRunToolCategory {
  const n = String(name || '');
  if (!n) return 'other';
  if (n.startsWith('browser_')) return 'browser';
  if (n.startsWith('plug_') || n === 'plugin_list_prompts' || n === 'plugin_get_prompt') return 'plugin';
  if (n === 'plugin_list_resources' || n === 'plugin_read_resource') return 'read';
  if (n.startsWith('memory_')) return 'memory';
  if (n === 'workspace_read_file' || n === 'workspace_read_files' || n === 'workspace_file_info' || n === 'session_read_attachment') return 'read';
  if (n === 'workspace_list_directory') return 'list';
  if (n === 'workspace_search') return 'search';
  if (
    n === 'workspace_write_file' ||
    n === 'workspace_edit_file' ||
    n === 'workspace_apply_patch' ||
    n === 'workspace_delete_file' ||
    n === 'workspace_move_file' ||
    n === 'workspace_create_directory' ||
    n === 'session_send_attachment'
  ) return 'edit';
  if (n === 'workspace_run' || n.startsWith('workspace_bg_')) return 'run';
  return 'other';
}

function workRunCategoryIcon(cat: WorkRunToolCategory): string {
  switch (cat) {
    case 'read': return 'file';
    case 'list': return 'folder';
    case 'search': return 'search';
    case 'edit': return 'edit';
    case 'run': return 'terminal';
    case 'browser': return 'globe';
    case 'plugin': return 'plug';
    case 'memory': return 'spark';
    default: return 'terminal';
  }
}

function workRunCategoryClause(cat: WorkRunToolCategory, count: number): string {
  switch (cat) {
    case 'read': return `读取 ${count} 个文件`;
    case 'list': return `查看 ${count} 个目录`;
    case 'search': return `搜索 ${count} 次`;
    case 'edit': return `修改 ${count} 个文件`;
    case 'run': return `运行 ${count} 条命令`;
    case 'browser': return `操作浏览器 ${count} 次`;
    case 'plugin': return `调用插件 ${count} 次`;
    case 'memory': return `读写记忆 ${count} 次`;
    default: return `执行 ${count} 次工具`;
  }
}

export function formatToolCallBrief(event: any): string {
  if (!event) return '';
  const isPlugin = typeof event.name === 'string' && event.name.startsWith('plug_') && event.name.includes('__');
  let label = toolLabels[event.name] ?? event.name ?? '工具';
  if (isPlugin) {
    const rest = event.name.slice(5);
    const sepIdx = rest.indexOf('__');
    if (sepIdx > 0) label = `${rest.slice(0, sepIdx)}:${rest.slice(sepIdx + 2)}`;
  }
  const rawSubject =
    event.input?.path ??
    (Array.isArray(event.input?.paths) ? event.input.paths[0] : null) ??
    event.input?.fromPath ??
    event.input?.url ??
    event.input?.pattern ??
    event.input?.command ??
    event.input?.key ??
    '';
  const subject = String(rawSubject || '').trim();
  if (!subject) return String(label);
  const shortSubject = subject.length > 44 ? subject.slice(0, 42) + '…' : subject;
  return `${label} · ${shortSubject}`;
}

export function summarizeWorkRun(
  toolEvents: readonly any[],
  { live = false, thoughtCount = 0 }: { live?: boolean; thoughtCount?: number } = {},
): { text: string; iconName: string } {
  const counts = new Map<WorkRunToolCategory, number>();
  const order: WorkRunToolCategory[] = [];
  for (const ev of toolEvents) {
    const cat = classifyToolForRun(ev?.name);
    if (!counts.has(cat)) order.push(cat);
    counts.set(cat, (counts.get(cat) ?? 0) + 1);
  }
  if (!order.length) {
    return {
      text: thoughtCount > 0 ? (live ? '正在思考' : '已思考') : (live ? '正在处理' : '已完成步骤'),
      iconName: 'spark',
    };
  }
  let primaryCat = order[0]!;
  let primaryCount = counts.get(primaryCat) ?? 0;
  for (const cat of order) {
    const c = counts.get(cat) ?? 0;
    if (c > primaryCount) {
      primaryCat = cat;
      primaryCount = c;
    }
  }
  const clauses = order.slice(0, 3).map(cat => workRunCategoryClause(cat, counts.get(cat) ?? 0));
  let body = clauses.join('、');
  if (order.length > 3) body += `等 ${toolEvents.length} 项操作`;
  const text = live ? `正在${body}` : body;
  return { text, iconName: workRunCategoryIcon(primaryCat) };
}

function computeToolsDiffTotals(toolEvents: readonly any[]): { add: number; del: number } {
  let add = 0;
  let del = 0;
  for (const ev of toolEvents) {
    if (ev?.name === 'workspace_edit_file' && typeof ev.input?.oldText === 'string' && typeof ev.input?.newText === 'string') {
      const d = buildLineDiff(ev.input.oldText, ev.input.newText);
      add += d.additions || 0;
      del += d.deletions || 0;
    } else if (ev?.name === 'workspace_apply_patch' && typeof ev.input?.patch === 'string') {
      const p = parsePatchSections(ev.input.patch);
      add += p.additions || 0;
      del += p.deletions || 0;
    }
  }
  return { add, del };
}

function bindDisclosureToggle(details: any, bucket: Set<string> | undefined, key: string) {
  if (!bucket || !key || typeof details?.addEventListener !== 'function') return;
  details.addEventListener('toggle', () => {
    if (details.open) bucket.add(key);
    else bucket.delete(key);
  });
}

function readOpenAttrSet(container: any, selector: string, attr: string): Set<string> {
  try {
    const list = container?.querySelectorAll?.(selector);
    if (!list) return new Set();
    const out = new Set<string>();
    for (const node of list) {
      const v = node?.dataset?.[attr];
      if (v) out.add(v);
    }
    return out;
  } catch {
    return new Set();
  }
}

function buildUserMessageNode(event: any, { sessionId = '', isWeb = false } = {}) {
  const optStatus = event._optimistic?.status || '';
  const cls = 'user-message'
    + (event.steered ? ' steered' : '')
    + (optStatus === 'sending' ? ' optimistic' : optStatus === 'failed' ? ' optimistic-failed' : '');
  const bubble = element('article', undefined, cls);
  bubble.setAttribute('aria-label', event.steered ? '你的引导消息' : '你的消息');
  if (event.requestId) bubble.dataset.requestId = event.requestId;
  if (event.steered) {
    const badge = element('span', event.steerMode === 'native' ? '引导' : '插队', 'steer-badge');
    badge.title = event.steerMode === 'native' ? '在回复过程中实时注入的引导指令' : '中断上一条回复并插队发送的指令';
    bubble.append(badge);
  }
  bubble.append(element('div', event.text));
  if (event.text && !optStatus) {
    const uCopy = element('button', undefined, 'user-copy-btn');
    uCopy.type = 'button';
    uCopy.dataset.copyText = event.text;
    uCopy.setAttribute('aria-label', '复制消息');
    uCopy.title = '复制消息';
    uCopy.append(icon('copy'));
    bubble.append(uCopy);
  }
  const hasAtts = Array.isArray(event.attachments) && event.attachments.length > 0;
  const hasLocalFiles = Array.isArray(event.localFiles) && event.localFiles.length > 0;
  if (hasAtts || hasLocalFiles) {
    const list = element('div', undefined, 'msg-atts');
    for (const att of event.attachments ?? []) {
      const url = isWeb && sessionId && att.id ? `/api/sessions/${sessionId}/attachments/${att.id}` : (att.previewUrl || null);
      const isImg = /^image\//.test(att.mime || '');
      if (isImg && (url || (sessionId && att.id))) {
        const btn = element('button', undefined, 'msg-att-img-btn');
        btn.type = 'button';
        if (url) btn.dataset.previewUrl = url;
        btn.dataset.previewName = att.name;
        btn.dataset.previewSize = String(att.size ?? 0);
        if (att.mime) btn.dataset.previewMime = att.mime;
        if (att.id) btn.dataset.attId = att.id;
        if (sessionId) btn.dataset.sessionId = sessionId;
        btn.title = `点击查看大图：${att.name} (${fmtSize(att.size)})`;
        btn.setAttribute('aria-label', `预览图片 ${att.name}`);
        const img = element('img', undefined, 'msg-att-img');
        img.alt = att.name; img.loading = 'lazy';
        if (url) {
          img.src = url;
        } else {
          img.dataset.deferredMedia = 'attachment';
          img.dataset.attId = att.id;
          img.dataset.sessionId = sessionId;
        }
        btn.append(img, element('span', att.name, 'msg-att-img-cap'));
        list.append(btn);
      } else {
        const chip = element(url ? 'a' : 'span', undefined, 'msg-att');
        if (url) { chip.href = url; chip.target = '_blank'; chip.rel = 'noopener'; }
        chip.append(icon('paperclip'), element('span', `${att.name}${att.size ? ` (${fmtSize(att.size)})` : ''}`));
        list.append(chip);
      }
    }
    for (const lf of event.localFiles ?? []) {
      const chip = element('button', undefined, 'msg-att local-ref md-file');
      chip.type = 'button';
      chip.dataset.copyText = lf.path;
      chip.title = `本地路径（点击复制）：${lf.path}`;
      const detail = lf.isDirectory ? '目录' : (typeof lf.size === 'number' && lf.size > 0 ? fmtSize(lf.size) : '本地路径');
      chip.append(icon(lf.isDirectory ? 'folder' : 'paperclip'), element('span', `${lf.name} (${detail})`));
      list.append(chip);
    }
    bubble.append(list);
  }
  if (optStatus === 'sending') {
    const bar = element('div', undefined, 'optimistic-bar');
    bar.append(element('span', '', 'spinner tiny'), element('span', event._optimistic.label || '发送中…'));
    bubble.append(bar);
  } else if (optStatus === 'failed') {
    const bar = element('div', undefined, 'optimistic-bar failed');
    bar.append(element('span', event._optimistic.error || '发送失败', 'optimistic-err'));
    const retryBtn = element('button', '重试', 'optimistic-btn');
    retryBtn.type = 'button';
    retryBtn.dataset.optRetry = event.requestId || '';
    const revertBtn = element('button', '退回编辑', 'optimistic-btn');
    revertBtn.type = 'button';
    revertBtn.dataset.optRevert = event.requestId || '';
    const dismissBtn = element('button', '取消', 'optimistic-btn');
    dismissBtn.type = 'button';
    dismissBtn.dataset.optDismiss = event.requestId || '';
    bar.append(retryBtn, revertBtn, dismissBtn);
    bubble.append(bar);
  }
  return bubble;
}

function buildTurnEndNodes(
  event: any,
  ts: any,
  now: number,
  { includeErrors = true, totalDurationMs = null, totalToolCalls = null }: { includeErrors?: boolean; totalDurationMs?: number | null; totalToolCalls?: number | null } = {},
) {
  const nodes: any[] = [];
  if (includeErrors && !event.ok) {
    if (event.steered) {
      nodes.push(element('p', `↳ ${event.error || '已转向处理新指令。'}`, 'turn-steered'));
    } else {
      nodes.push(element('p', event.error || '本次回复中断。', 'turn-error'));
    }
  }
  const parts: any[] = [];
  if (event.model) parts.push(event.model);
  const toolsTotal = typeof totalToolCalls === 'number' && totalToolCalls > 0 ? totalToolCalls : (event.toolCalls?.total || 0);
  if (toolsTotal) parts.push(`${toolsTotal} 次工具`);
  if (event.usage?.inputTokens || event.usage?.outputTokens) {
    parts.push(`in ${event.usage.inputTokens ?? 0} / out ${event.usage.outputTokens ?? 0}`);
  }
  const endTs = normalizeTimestampMs(event.endedAt ?? event.completedAt ?? ts);
  const endText = endTs ? formatTurnEndTime(endTs, now) : '';
  const effDurMs = typeof totalDurationMs === 'number' && totalDurationMs > 0 ? totalDurationMs : (event.durationMs || 0);
  const durText = effDurMs ? fmtDuration(effDurMs) : '';
  if (endText) parts.push(`结束 ${endText}`);
  if (durText) parts.push(`用时 ${durText}`);
  if (parts.length) {
    const metaEl = element('p', parts.join(' · '), 'turn-meta');
    const titleParts: any[] = [];
    if (endTs) titleParts.push(`结束 ${formatTurnEndFullTime(endTs)}`);
    if (effDurMs) {
      const fullDur = fmtDuration(effDurMs, { precise: true });
      if (fullDur) titleParts.push(`用时 ${fullDur}`);
    }
    if (titleParts.length) metaEl.title = titleParts.join(' · ');
    nodes.push(metaEl);
  }
  return nodes;
}

function buildWorkRunNode(
  runKey: string,
  items: any[],
  {
    isLive = false,
    expandedRuns,
    expandedTools,
    expandedThink,
    disclosureState,
    liveToolOutput,
    sessionId = '',
    isWeb = false,
    suppressOuterImages = false,
  }: any,
) {
  const toolEvents = items.filter(it => it.type === 'tool_call').map(it => it.event);
  const thoughtCount = items.filter(it => it.type === 'thinking').length;
  const hasRunning = toolEvents.some(e => e.status === 'running');
  const failedCount = toolEvents.filter(e => e.status === 'failed').length;
  const live = isLive || hasRunning;
  const { text, iconName } = summarizeWorkRun(toolEvents, { live, thoughtCount });
  const diffTotals = computeToolsDiffTotals(toolEvents);
  const latestTool = live && toolEvents.length ? toolEvents[toolEvents.length - 1] : null;
  const latestBrief = latestTool ? formatToolCallBrief(latestTool) : '';

  const det = element(
    'details',
    undefined,
    'work-run' + (live ? ' is-live' : ' is-settled') + (failedCount > 0 ? ' has-failed' : ''),
  );
  det.dataset.run = runKey;
  det.open = expandedRuns.has(runKey);
  bindDisclosureToggle(det, disclosureState?.runs, runKey);

  const summary = element('summary', undefined, 'work-run-summary');
  if (live) {
    summary.append(element('span', '', 'work-run-dot'));
  } else {
    summary.append(icon(iconName));
  }
  summary.append(element('span', text, 'work-run-label'));
  if (failedCount > 0) {
    summary.append(element('span', `${failedCount} 项失败`, 'work-run-fail-badge'));
  } else if (!live && toolEvents.length > 0) {
    summary.append(icon('check'));
  }
  if (diffTotals.add || diffTotals.del) {
    const stats = element('span', undefined, 'tool-diff-stats');
    if (diffTotals.add) stats.append(element('span', `+${diffTotals.add}`, 'stat-add'));
    if (diffTotals.del) stats.append(element('span', `-${diffTotals.del}`, 'stat-del'));
    summary.append(stats);
  }
  if (latestBrief) {
    summary.append(element('span', latestBrief, 'work-run-latest'));
  }
  summary.append(icon('down'));
  det.append(summary);

  const body = element('div', undefined, 'work-run-body');
  const outerImages: any[] = [];
  for (const it of items) {
    if (it.type === 'thinking') {
      const thinkId = it.event.id ?? String(it.seq);
      const tNode = thinkingStep(thinkId, it.event.text, expandedThink);
      bindDisclosureToggle(tNode, disclosureState?.thinks, thinkId);
      body.append(tNode);
    } else if (it.type === 'tool_call') {
      const hasToolImgs = Array.isArray(it.event.images) && it.event.images.length > 0 && it.event.name !== 'session_show_image';
      if (hasToolImgs && !suppressOuterImages) {
        outerImages.push(...it.event.images);
      }
      const stepNode = toolStep(it.event, expandedTools, liveToolOutput.get(it.event.id), {
        sessionId,
        isWeb,
        suppressImages: hasToolImgs && !suppressOuterImages,
      });
      if (stepNode?.localName === 'details') {
        bindDisclosureToggle(stepNode, disclosureState?.tools, it.event.id);
      }
      body.append(stepNode);
    }
  }
  det.append(body);

  if (outerImages.length > 0) {
    const wrap = element('div', undefined, 'work-run-wrap');
    wrap.append(det);
    const strip = renderMediaGallery(outerImages, { sessionId, isWeb, compact: true });
    if (strip) wrap.append(strip);
    return wrap;
  }
  return det;
}

function renderSequenceItems(
  target: any,
  items: any[],
  rows: any[],
  ctx: {
    renderCtx: any;
    sessionId: string;
    isWeb: boolean;
    liveToolOutput: Map<string, string>;
    hasActiveTurn: boolean;
    isActiveSegment: boolean;
    questionAnswers: Map<string, any>;
    questionDrafts: Map<string, any>;
    questionMeta: any;
    expandedTools: Set<string>;
    expandedThink: Set<string>;
    expandedRuns: Set<string>;
    disclosureState: any;
    compactProse?: boolean;
    suppressOuterImages?: boolean;
  },
) {
  let idx = 0;
  while (idx < items.length) {
    const cur = items[idx];

    // Group contiguous tool_call + thinking items into a single Orca-style Work Run
    if (cur.type === 'tool_call' || cur.type === 'thinking') {
      let end = idx;
      let hasTool = false;
      while (end < items.length && (items[end].type === 'tool_call' || items[end].type === 'thinking')) {
        if (items[end].type === 'tool_call') hasTool = true;
        end++;
      }
      const span = items.slice(idx, end);
      const isTrailingActive = ctx.isActiveSegment && end === items.length;
      if (span.length >= 2 && hasTool) {
        // Pagination prepends to settled runs, while live runs grow at the end.
        const anchor = ctx.compactProse ? span[span.length - 1] : span[0];
        const anchorSeq = anchor.seq ?? idx;
        const runKey = `run-${anchorSeq}-${anchor.event?.id ?? anchorSeq}`;
        target.append(buildWorkRunNode(runKey, span, {
          isLive: isTrailingActive,
          expandedRuns: ctx.expandedRuns,
          expandedTools: ctx.expandedTools,
          expandedThink: ctx.expandedThink,
          disclosureState: ctx.disclosureState,
          liveToolOutput: ctx.liveToolOutput,
          sessionId: ctx.sessionId,
          isWeb: ctx.isWeb,
          suppressOuterImages: Boolean(ctx.suppressOuterImages),
        }));
      } else {
        for (const it of span) {
          if (it.type === 'thinking') {
            const thinkId = it.event.id ?? String(it.seq);
            const tNode = thinkingStep(thinkId, it.event.text, ctx.expandedThink);
            bindDisclosureToggle(tNode, ctx.disclosureState?.thinks, thinkId);
            target.append(tNode);
          } else if (it.type === 'tool_call') {
            const sNode = toolStep(it.event, ctx.expandedTools, ctx.liveToolOutput.get(it.event.id), {
              sessionId: ctx.sessionId,
              isWeb: ctx.isWeb,
              suppressImages: Boolean(ctx.suppressOuterImages),
            });
            if (sNode?.localName === 'details') {
              bindDisclosureToggle(sNode, ctx.disclosureState?.tools, it.event.id);
            }
            target.append(sNode);
          }
        }
      }
      idx = end;
      continue;
    }

    const { event, seq, endRowIdx } = cur;
    if (cur.type === 'assistant_text') {
      const text = cur.text;
      if (ctx.compactProse) {
        const note = element('div', undefined, 'turn-fold-note');
        note.append(formatted(text, ctx.renderCtx));
        target.append(note);
      } else {
        const laterRows = rows.slice(endRowIdx + 1);
        const hasLaterInteraction = laterRows.some(r => ['user_message', 'question_prompt', 'question_answer'].includes(r?.event?.type));
        const legacyParsed = (!hasLaterInteraction && !ctx.hasActiveTurn) ? extractLegacyQuestionPrompt(text) : null;
        const message = element('article', undefined, 'assistant-message');
        const author = element('div', undefined, 'author'), mark = element('span', undefined, 'brand-mark');
        mark.append(icon('brand'));
        author.append(mark, element('span', engineDisplayName(event.engine)));
        if (legacyParsed) {
          if (legacyParsed.introText) {
            message.append(author, formatted(legacyParsed.introText, ctx.renderCtx), makeAssistantActions(text));
            target.append(message);
          }
          const legacyId = `legacy-${cur.group || seq}`;
          const legacyPrompt = { id: legacyId, engine: event.engine, mode: 'legacy_text', questions: legacyParsed.questions };
          ctx.questionMeta?.set?.(legacyId, legacyPrompt);
          target.append(makeQuestionCard(legacyPrompt, { hasActiveTurn: ctx.hasActiveTurn, draft: ctx.questionDrafts.get(legacyId) }));
        } else {
          message.append(author, formatted(text, ctx.renderCtx));
          if (text && text.trim()) message.append(makeAssistantActions(text));
          target.append(message);
        }
      }
    } else if (cur.type === 'assistant_media') {
      const message = element('article', undefined, 'assistant-message assistant-media-message');
      const author = element('div', undefined, 'author'), mark = element('span', undefined, 'brand-mark');
      mark.append(icon('brand'));
      author.append(mark, element('span', engineDisplayName(event.engine)));
      message.append(author);
      if (event.caption) {
        message.append(element('p', event.caption, 'media-caption'));
      }
      const gallery = renderMediaGallery(event.images, { sessionId: ctx.sessionId, isWeb: ctx.isWeb, compact: false });
      if (gallery) message.append(gallery);
      target.append(message);
    } else if (cur.type === 'question_prompt') {
      const laterRows = rows.slice(endRowIdx + 1);
      const superseded = laterRows.some(r => r?.event?.type === 'user_message');
      const answerEvent = ctx.questionAnswers.get(event.id) ?? null;
      ctx.questionMeta?.set?.(event.id, event);
      target.append(makeQuestionCard(event, { answerEvent, superseded, hasActiveTurn: ctx.hasActiveTurn, draft: ctx.questionDrafts.get(event.id) }));
    } else if (cur.type === 'context_compacted') {
      const div = element('div', undefined, 'context-compacted');
      div.setAttribute('role', 'status');
      let label = '上下文已压缩';
      if (typeof event.before?.used === 'number' && typeof event.after?.used === 'number') {
        label += ` · ${formatTokenCount(event.before.used)} → ${formatTokenCount(event.after.used)} tokens`;
      } else if (typeof event.after?.used === 'number') {
        label += ` · 当前 ${formatTokenCount(event.after.used)} tokens`;
      }
      div.append(icon('compress'), element('span', label));
      target.append(div);
    } else if (cur.type === 'turn_notice') {
      const isRecovery = event.code === 'auto_resume' || event.code === 'auto_continue' || event.code === 'auto_compact';
      const div = element('div', undefined, isRecovery ? 'turn-notice turn-notice-recovery' : 'turn-notice');
      div.setAttribute('role', 'status');
      if (event.code) div.dataset.noticeCode = event.code;
      const body = element('div', undefined, 'turn-notice-body');
      body.append(element('strong', event.title || '回合提示'));
      if (event.detail) body.append(element('span', event.detail));
      div.append(icon(isRecovery ? 'refresh' : 'alert'), body);
      const laterRows = rows.slice(endRowIdx + 1);
      const hasLaterUserMessage = laterRows.some(r => r?.event?.type === 'user_message' || (r?.event?.type === 'turn_notice' && (r?.event?.code === 'auto_resume' || r?.event?.code === 'auto_continue')));
      const hasLaterTurnEnd = laterRows.some(r => r?.event?.type === 'turn_end');
      if (event.canContinue && !hasLaterUserMessage) {
        const btn = element('button', '继续执行', 'secondary turn-continue-btn');
        btn.type = 'button';
        btn.dataset.continuePrompt = event.continuePrompt || '请从上次暂停的位置继续完成剩余任务。';
        if (ctx.hasActiveTurn && !hasLaterTurnEnd) btn.disabled = true;
        div.append(btn);
      }
      target.append(div);
    }
    idx++;
  }
}

export function renderThread(
  container: any,
  rows: any,
  {
    sessionId = '',
    isWeb = false,
    liveToolOutput = new Map(),
    hasActiveTurn = false,
    questionDrafts = new Map(),
    questionMeta = null,
    workspaceRoot = '',
    now = Date.now(),
    disclosureState = null,
  }: any = {},
) {
  const renderCtx = (workspaceRoot || sessionId || isWeb) ? { workspaceRoot, sessionId, isWeb } : null;
  const latest = new Map();
  const questionAnswers = new Map();

  const domTools = readOpenAttrSet(container, 'details.tool-step[open]', 'call');
  const domThink = readOpenAttrSet(container, 'details.thinking-step[open]', 'think');
  const domRuns = readOpenAttrSet(container, 'details.work-run[open]', 'run');
  const domTurns = readOpenAttrSet(container, 'details.turn-fold[open]', 'turn');

  const expandedTools = disclosureState?.tools ? new Set([...disclosureState.tools, ...domTools]) : domTools;
  const expandedThink = disclosureState?.thinks ? new Set([...disclosureState.thinks, ...domThink]) : domThink;
  const expandedRuns = disclosureState?.runs ? new Set([...disclosureState.runs, ...domRuns]) : domRuns;
  const expandedTurns = disclosureState?.turns ? new Set([...disclosureState.turns, ...domTurns]) : domTurns;

  for (const row of rows) {
    if (row.event.type === 'tool_call') latest.set(row.event.id, row.seq);
    else if (row.event.type === 'question_answer' && row.event.id) questionAnswers.set(row.event.id, row.event);
  }
  questionMeta?.clear?.();

  // 1. Normalize raw rows into logical timeline entries and segment into turns by user_message
  type LogicalItem = { type: string; event: any; seq: any; ts: any; endRowIdx: number; text?: string; group?: string };
  type TurnSegment = { userItem: LogicalItem | null; body: LogicalItem[]; turnEnds: LogicalItem[] };

  const segments: TurnSegment[] = [];
  let currentSeg: TurnSegment | null = null;
  const ensureSeg = (): TurnSegment => {
    if (!currentSeg) {
      currentSeg = { userItem: null, body: [], turnEnds: [] };
      segments.push(currentSeg);
    }
    return currentSeg;
  };

  for (let i = 0; i < rows.length; i++) {
    const { event, seq, ts } = rows[i];
    if (event.type === 'user_message') {
      currentSeg = {
        userItem: { type: 'user_message', event, seq, ts, endRowIdx: i },
        body: [],
        turnEnds: [],
      };
      segments.push(currentSeg);
    } else if (event.type === 'thinking' && event.text) {
      ensureSeg().body.push({ type: 'thinking', event, seq, ts, endRowIdx: i });
    } else if (event.type === 'assistant_text') {
      let text = event.text;
      const group = String(event.id).replace(/-\d+$/, '');
      let endIdx = i;
      while (rows[endIdx + 1]?.event.type === 'assistant_text' && String(rows[endIdx + 1].event.id).replace(/-\d+$/, '') === group) {
        text += rows[++endIdx].event.text;
      }
      ensureSeg().body.push({ type: 'assistant_text', event, seq, ts, endRowIdx: endIdx, text, group });
      i = endIdx;
    } else if (event.type === 'assistant_media' && Array.isArray(event.images) && event.images.length) {
      ensureSeg().body.push({ type: 'assistant_media', event, seq, ts, endRowIdx: i });
    } else if (event.type === 'question_prompt' && Array.isArray(event.questions) && event.questions.length) {
      ensureSeg().body.push({ type: 'question_prompt', event, seq, ts, endRowIdx: i });
    } else if (event.type === 'question_answer') {
      // Rendered inline inside the matching question_prompt card.
    } else if (event.type === 'tool_call' && latest.get(event.id) === seq) {
      ensureSeg().body.push({ type: 'tool_call', event, seq, ts, endRowIdx: i });
    } else if (event.type === 'context_compacted') {
      ensureSeg().body.push({ type: 'context_compacted', event, seq, ts, endRowIdx: i });
    } else if (event.type === 'turn_notice') {
      ensureSeg().body.push({ type: 'turn_notice', event, seq, ts, endRowIdx: i });
    } else if (event.type === 'turn_end') {
      const seg = ensureSeg();
      seg.turnEnds.push({ type: 'turn_end', event, seq, ts, endRowIdx: i });
    }
  }

  const output = document.createDocumentFragment();
  const baseRenderCtx = {
    renderCtx,
    sessionId,
    isWeb,
    liveToolOutput,
    hasActiveTurn,
    questionAnswers,
    questionDrafts,
    questionMeta,
    expandedTools,
    expandedThink,
    expandedRuns,
    disclosureState,
  };

  for (let sIdx = 0; sIdx < segments.length; sIdx++) {
    const seg = segments[sIdx]!;
    if (seg.userItem) {
      output.append(buildUserMessageNode(seg.userItem.event, { sessionId, isWeb }));
    }

    const isLastSeg = sIdx === segments.length - 1;
    const isActiveSeg = isLastSeg && hasActiveTurn;
    const lastTurnEnd = seg.turnEnds.length ? seg.turnEnds[seg.turnEnds.length - 1]! : null;
    const hasRunningTool = seg.body.some(it => it.type === 'tool_call' && it.event.status === 'running');
    const isSettled = lastTurnEnd && !isActiveSeg && !hasRunningTool;

    if (!isSettled) {
      // Active / unsettled turn: show intermediate prose & group contiguous tools+thoughts into Work Runs
      renderSequenceItems(output, seg.body, rows, { ...baseRenderCtx, isActiveSegment: isActiveSeg });
      for (const te of seg.turnEnds) {
        output.append(...buildTurnEndNodes(te.event, te.ts, now));
      }
      continue;
    }

    // Settled turn (Orca Turn Fold): identify final answer & durable items that must stay visible outside the fold
    const keptIndexes = new Set<number>();
    let lastProseIdx = -1;
    for (let j = seg.body.length - 1; j >= 0; j--) {
      if (seg.body[j]!.type === 'assistant_text' && String(seg.body[j]!.text || '').trim()) {
        lastProseIdx = j;
        break;
      }
    }
    if (lastProseIdx >= 0) keptIndexes.add(lastProseIdx);

    for (let j = 0; j < seg.body.length; j++) {
      const it = seg.body[j]!;
      if (it.type === 'question_prompt') {
        keptIndexes.add(j);
        for (let k = j - 1; k >= 0; k--) {
          if (seg.body[k]!.type === 'assistant_text') {
            keptIndexes.add(k);
            break;
          }
          if (seg.body[k]!.type === 'question_prompt') break;
        }
      } else if (it.type === 'assistant_media') {
        keptIndexes.add(j);
      } else if (it.type === 'turn_notice') {
        const code = it.event.code;
        const isRecovery = code === 'auto_resume' || code === 'auto_continue' || code === 'auto_compact';
        if (!isRecovery || it.event.canContinue) {
          keptIndexes.add(j);
        }
      }
    }

    const foldedItems: LogicalItem[] = [];
    const keptItems: LogicalItem[] = [];
    for (let j = 0; j < seg.body.length; j++) {
      if (keptIndexes.has(j)) keptItems.push(seg.body[j]!);
      else foldedItems.push(seg.body[j]!);
    }

    const foldedTools = foldedItems.filter(it => it.type === 'tool_call').map(it => it.event);
    const foldedThoughts = foldedItems.filter(it => it.type === 'thinking');
    const foldedProseCount = foldedItems.filter(it => it.type === 'assistant_text').length;
    const totalDurationMs = seg.turnEnds.reduce((sum, te) => sum + (Number(te.event.durationMs) || 0), 0);
    const reportedToolTotal = seg.turnEnds.reduce((sum, te) => sum + (Number(te.event.toolCalls?.total) || 0), 0);
    const effectiveToolCount = Math.max(foldedTools.length, reportedToolTotal);
    const hasFoldableWork = foldedTools.length > 0 || foldedThoughts.length > 0 || foldedProseCount > 0;

    if (hasFoldableWork) {
      const failedCount = foldedTools.filter(e => e.status === 'failed').length;
      const diffTotals = computeToolsDiffTotals(foldedTools);
      const durText = totalDurationMs ? fmtDuration(totalDurationMs) : '';
      const turnFailed = lastTurnEnd && !lastTurnEnd.event.ok && !lastTurnEnd.event.steered;
      const turnSteered = Boolean(lastTurnEnd?.event?.steered);

      const det = element(
        'details',
        undefined,
        'turn-fold' + (turnFailed || failedCount > 0 ? ' has-issue' : ''),
      );
      // The turn's beginning can change as older pages arrive.
      const turnKey = `turn-end-${lastTurnEnd.seq}`;
      det.dataset.turn = turnKey;
      det.open = expandedTurns.has(turnKey);
      bindDisclosureToggle(det, disclosureState?.turns, turnKey);

      const summary = element('summary', undefined, 'turn-fold-summary');
      const leadIcon = foldedTools.length > 0
        ? summarizeWorkRun(foldedTools, { live: false, thoughtCount: foldedThoughts.length }).iconName
        : 'spark';
      summary.append(icon(leadIcon));

      let headline = '';
      if (foldedTools.length > 0) {
        const workDesc = summarizeWorkRun(foldedTools, { live: false, thoughtCount: foldedThoughts.length }).text;
        const prefix = turnFailed
          ? (durText ? `工作中断（${durText}）` : '工作中断')
          : turnSteered
            ? (durText ? `已转向（${durText}）` : '已转向')
            : (durText ? `已工作 ${durText}` : '已完成工作');
        headline = `${prefix} · ${workDesc}`;
      } else if (foldedThoughts.length > 0) {
        headline = durText ? `已思考 · 用时 ${durText}` : `已思考（${foldedThoughts.length} 段）`;
      } else {
        headline = durText ? `查看中间步骤 · 用时 ${durText}` : `查看 ${foldedItems.length} 条中间步骤`;
      }
      summary.append(element('span', headline, 'turn-fold-label'));

      if (failedCount > 0) {
        summary.append(element('span', `${failedCount} 项失败`, 'work-run-fail-badge'));
      }
      if (diffTotals.add || diffTotals.del) {
        const stats = element('span', undefined, 'tool-diff-stats');
        if (diffTotals.add) stats.append(element('span', `+${diffTotals.add}`, 'stat-add'));
        if (diffTotals.del) stats.append(element('span', `-${diffTotals.del}`, 'stat-del'));
        summary.append(stats);
      }
      summary.append(icon('down'));
      det.append(summary);

      const foldBody = element('div', undefined, 'turn-fold-body');
      renderSequenceItems(foldBody, foldedItems, rows, {
        ...baseRenderCtx,
        isActiveSegment: false,
        compactProse: true,
        suppressOuterImages: true,
      });
      det.append(foldBody);
      output.append(det);

      // Keep tool-captured screenshots visible right beneath the collapsed turn fold
      const capturedImgs: any[] = [];
      for (const ev of foldedTools) {
        if (Array.isArray(ev.images) && ev.images.length && ev.name !== 'session_show_image') {
          capturedImgs.push(...ev.images);
        }
      }
      if (capturedImgs.length > 0) {
        const strip = renderMediaGallery(capturedImgs, { sessionId, isWeb, compact: true });
        if (strip) output.append(strip);
      }
    } else if (foldedItems.length > 0) {
      renderSequenceItems(output, foldedItems, rows, { ...baseRenderCtx, isActiveSegment: false });
    }

    // Render kept final answer / question cards / media / notices outside the fold
    if (keptItems.length > 0) {
      renderSequenceItems(output, keptItems, rows, { ...baseRenderCtx, isActiveSegment: false });
    }

    // Render turn_end meta (aggregate across auto-continue sub-turns only when foldable work was collapsed)
    if (hasFoldableWork && lastTurnEnd) {
      const multiEnd = seg.turnEnds.length > 1;
      output.append(
        ...buildTurnEndNodes(lastTurnEnd.event, lastTurnEnd.ts, now, {
          includeErrors: true,
          totalDurationMs: multiEnd ? totalDurationMs : null,
          totalToolCalls: multiEnd ? effectiveToolCount : null,
        }),
      );
    } else {
      for (const te of seg.turnEnds) {
        output.append(...buildTurnEndNodes(te.event, te.ts, now));
      }
    }
  }

  container.replaceChildren(output);
}

const THINKING_PIN_THRESHOLD_PX = 28;

function extractLiveThinkingPreview(text: string): string {
  const lines = String(text || '').split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const cleaned = lines[i]!
      .replace(/^\s*(?:#{1,6}\s+|[-*+]\s+|\d+\.\s+|>\s+)/, '')
      .replace(/[*_`]+/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (cleaned.length >= 2) {
      return cleaned.length > 72 ? cleaned.slice(0, 70) + '…' : cleaned;
    }
  }
  return '';
}

function findChild(parent, pred) {
  const kids = parent?.children;
  if (!kids) return null;
  for (let i = 0; i < kids.length; i++) {
    if (pred(kids[i])) return kids[i];
  }
  return null;
}

function removeNode(parent, child) {
  if (!child) return;
  if (typeof child.remove === 'function') {
    child.remove();
    return;
  }
  if (Array.isArray(parent?.children)) {
    const idx = parent.children.indexOf(child);
    if (idx >= 0) parent.children.splice(idx, 1);
  }
}

function insertChildBefore(parent, node, refChild) {
  if (!refChild) {
    parent.append(node);
    return;
  }
  if (typeof parent.insertBefore === 'function') {
    parent.insertBefore(node, refChild);
    return;
  }
  if (Array.isArray(parent?.children)) {
    const idx = parent.children.indexOf(refChild);
    if (idx >= 0) {
      parent.children.splice(idx, 0, node);
      return;
    }
  }
  parent.append(node);
}

function replaceChildNode(parent, oldChild, newChild) {
  if (typeof oldChild?.replaceWith === 'function') {
    oldChild.replaceWith(newChild);
    return;
  }
  if (Array.isArray(parent?.children)) {
    const idx = parent.children.indexOf(oldChild);
    if (idx >= 0) {
      parent.children.splice(idx, 1, newChild);
      return;
    }
  }
  removeNode(parent, oldChild);
  parent.append(newChild);
}

function isThinkingBodyPinned(body) {
  const sh = Number(body?.scrollHeight);
  const ch = Number(body?.clientHeight);
  const st = Number(body?.scrollTop);
  if (!Number.isFinite(sh) || !Number.isFinite(ch) || !Number.isFinite(st)) return true;
  return sh - ch - st <= THINKING_PIN_THRESHOLD_PX;
}

function pinThinkingBodyToBottom(body) {
  if (body && typeof body.scrollHeight === 'number' && Number.isFinite(body.scrollHeight)) {
    body.scrollTop = body.scrollHeight;
  }
}

export function renderLive(container, live, engineLabel = 'Codex', { workspaceRoot = '', sessionId = '', isWeb = false, compactThinking = false } = {}) {
  const hasContent = Boolean(live.thinking || live.text);
  container.hidden = !hasContent;
  if (!hasContent) { container.replaceChildren(); return; }
  const renderCtx = (workspaceRoot || sessionId || isWeb) ? { workspaceRoot, sessionId, isWeb } : null;
  const existingDetails = findChild(container, n => n?.localName === 'details' && String(n.className || '').includes('thinking-step'));
  const existingMsg = findChild(container, n => n?.localName === 'article' && String(n.className || '').includes('assistant-message'));

  if (live.thinking) {
    const previewText = compactThinking ? extractLiveThinkingPreview(live.thinking) : '';
    if (!existingDetails) {
      const details = element('details', undefined, compactThinking ? 'thinking-step is-live-compact' : 'thinking-step');
      details.open = !compactThinking;
      if (details.dataset) {
        details.dataset.pinned = '1';
        details.dataset.lastScrollHeight = '0';
      }
      const summary = element('summary');
      const labelSpan = element('span', '思考中…', 'thinking-live-label');
      summary.append(icon('spark'), labelSpan);
      if (compactThinking) {
        summary.append(element('span', previewText, 'thinking-live-preview'));
      }
      summary.append(icon('down'));
      const body = element('div', live.thinking, 'thinking-body');
      if (typeof body.addEventListener === 'function') {
        body.addEventListener('scroll', () => {
          if (details.open !== false && Number(body.clientHeight) > 0 && details.dataset) {
            details.dataset.pinned = isThinkingBodyPinned(body) ? '1' : '0';
          }
        }, { passive: true });
      }
      if (typeof details.addEventListener === 'function') {
        details.addEventListener('toggle', () => {
          if (details.open && details.dataset?.pinned !== '0') {
            pinThinkingBodyToBottom(body);
            if (details.dataset && typeof body.scrollHeight === 'number' && Number.isFinite(body.scrollHeight)) {
              details.dataset.lastScrollHeight = String(body.scrollHeight);
            }
          }
        });
      }
      details.append(summary, body);
      insertChildBefore(container, details, existingMsg);
      if (details.open !== false) {
        pinThinkingBodyToBottom(body);
        if (details.dataset && typeof body.scrollHeight === 'number' && Number.isFinite(body.scrollHeight)) {
          details.dataset.lastScrollHeight = String(body.scrollHeight);
        }
      }
    } else {
      if (compactThinking) {
        const sum = findChild(existingDetails, n => n?.localName === 'summary');
        const prevSpan = sum ? findChild(sum, n => String(n?.className || '').includes('thinking-live-preview')) : null;
        if (prevSpan && prevSpan.textContent !== previewText) prevSpan.textContent = previewText;
      }
      const body = findChild(existingDetails, n => String(n?.className || '').includes('thinking-body'));
      if (body && body.textContent !== live.thinking) {
        const prevHeight = Number(existingDetails.dataset?.lastScrollHeight || 0);
        const bodyClientHeight = Number(body.clientHeight);
        const isVisible = existingDetails.open !== false && (!Number.isFinite(bodyClientHeight) || bodyClientHeight > 0);
        const wasPinned = !isVisible
          ? existingDetails.dataset?.pinned !== '0'
          : (prevHeight === 0 && existingDetails.dataset?.pinned !== '0') || isThinkingBodyPinned(body);
        body.textContent = live.thinking;
        if (existingDetails.dataset) existingDetails.dataset.pinned = wasPinned ? '1' : '0';
        if (wasPinned && existingDetails.open !== false) pinThinkingBodyToBottom(body);
        if (existingDetails.dataset && typeof body.scrollHeight === 'number' && Number.isFinite(body.scrollHeight)) {
          existingDetails.dataset.lastScrollHeight = String(body.scrollHeight);
        }
      }
    }
  } else if (existingDetails) {
    removeNode(container, existingDetails);
  }

  if (live.text) {
    const prevState = existingMsg?._liveState;
    if (!prevState || prevState.text !== live.text || prevState.engineLabel !== engineLabel || prevState.workspaceRoot !== workspaceRoot || prevState.sessionId !== sessionId || prevState.isWeb !== isWeb) {
      const msg = element('article', undefined, 'assistant-message');
      const author = element('div', undefined, 'author'), mark = element('span', undefined, 'brand-mark');
      mark.append(icon('brand'));
      author.append(mark, element('span', engineLabel));
      msg.append(author, formatted(live.text, renderCtx));
      msg._liveState = { text: live.text, engineLabel, workspaceRoot, sessionId, isWeb };
      if (existingMsg) replaceChildNode(container, existingMsg, msg);
      else container.append(msg);
    }
  } else if (existingMsg) {
    removeNode(container, existingMsg);
  }
}

const TIMELINE_UNPIN_GAP_PX = 4;
const TIMELINE_REPIN_GAP_PX = 16;
const TIMELINE_UP_INTENT_COOLDOWN_MS = 220;

function hasScrollableAncestorInDirection(target, boundary, direction) {
  let el = target;
  while (el && el !== boundary) {
    if (el.nodeType === 1 || typeof el.scrollHeight === 'number') {
      const sh = Number(el.scrollHeight);
      const ch = Number(el.clientHeight);
      const st = Number(el.scrollTop);
      if (Number.isFinite(sh) && Number.isFinite(ch) && Number.isFinite(st) && sh > ch + 1) {
        let canOverflowY = true;
        if (typeof globalThis.getComputedStyle === 'function' && el.nodeType === 1) {
          const ovY = globalThis.getComputedStyle(el)?.overflowY;
          canOverflowY = ovY === 'auto' || ovY === 'scroll' || ovY === 'overlay';
        } else if (el.style?.overflowY === 'hidden' || el.style?.overflowY === 'visible') {
          canOverflowY = false;
        }
        if (canOverflowY) {
          if (direction === 'up' && st > 0) return true;
          if (direction === 'down' && sh - ch - st > 1) return true;
        }
      }
    }
    el = el.parentElement ?? el.parentNode ?? null;
  }
  return false;
}

export function createTimelineAutoScroll(view, {
  isVisible = el => Boolean(el && !el.hidden && Number(el.clientHeight) > 0),
  onFollowChange = null,
  onScroll = null,
  unpinGapPx = TIMELINE_UNPIN_GAP_PX,
  repinGapPx = TIMELINE_REPIN_GAP_PX,
  upIntentCooldownMs = TIMELINE_UP_INTENT_COOLDOWN_MS,
  now = () => Date.now(),
}: any = {}) {
  let followBottom = true;
  let pendingScrollBottom = false;
  let lastScrollTop = 0;
  let lastScrollDirection = 'none';
  let draggingScrollbar = false;
  let touchActive = false;
  let touchLastY: any = null;
  let lastUpIntentAt = 0;
  let smoothToBottom = false;

  function metrics() {
    const sh = Number(view?.scrollHeight);
    const ch = Number(view?.clientHeight);
    const st = Number(view?.scrollTop);
    if (!Number.isFinite(sh) || !Number.isFinite(ch) || !Number.isFinite(st)) {
      return { valid: false, scrollHeight: 0, clientHeight: 0, scrollTop: 0, maxScrollTop: 0, gap: 0 };
    }
    const maxScrollTop = Math.max(0, sh - ch);
    const clampedTop = Math.max(0, Math.min(st, maxScrollTop));
    const gap = Math.max(0, maxScrollTop - clampedTop);
    return { valid: true, scrollHeight: sh, clientHeight: ch, scrollTop: clampedTop, maxScrollTop, gap };
  }

  function setFollow(next) {
    const val = Boolean(next);
    if (followBottom === val) return;
    followBottom = val;
    onFollowChange?.(followBottom);
  }

  function visible() {
    if (!view || !isVisible(view)) return false;
    const m = metrics();
    return m.valid && m.clientHeight > 0;
  }

  function applyScrollBottom({ smooth = false } = {}) {
    if (!view) return false;
    if (!visible()) {
      pendingScrollBottom = true;
      return false;
    }
    if (draggingScrollbar || touchActive) return false;
    pendingScrollBottom = false;
    const m = metrics();
    if (smooth && typeof view.scrollTo === 'function' && m.gap > repinGapPx) {
      smoothToBottom = true;
      view.scrollTo({ top: m.scrollHeight, behavior: 'smooth' });
      lastScrollTop = metrics().scrollTop;
      return true;
    }
    smoothToBottom = false;
    view.scrollTop = m.scrollHeight;
    lastScrollTop = metrics().scrollTop;
    return true;
  }

  function pinToBottom({ smooth = false } = {}) {
    lastUpIntentAt = 0;
    lastScrollDirection = 'down';
    setFollow(true);
    return applyScrollBottom({ smooth });
  }

  function syncIfFollowing({ force = false } = {}) {
    if (!followBottom && !pendingScrollBottom && !force) return false;
    if (force) {
      lastUpIntentAt = 0;
      lastScrollDirection = 'down';
      setFollow(true);
    }
    if (!visible()) {
      pendingScrollBottom = true;
      return false;
    }
    if (draggingScrollbar || touchActive) return false;
    const m = metrics();
    if (!pendingScrollBottom && !force && !smoothToBottom && m.gap <= 0) {
      lastScrollTop = m.scrollTop;
      return true;
    }
    return applyScrollBottom({ smooth: false });
  }

  function unpin() {
    smoothToBottom = false;
    pendingScrollBottom = false;
    lastScrollDirection = 'up';
    lastUpIntentAt = now();
    setFollow(false);
    if (visible()) lastScrollTop = metrics().scrollTop;
  }

  function syncPosition() {
    if (visible()) lastScrollTop = metrics().scrollTop;
  }

  function reset() {
    const changed = !followBottom;
    followBottom = true;
    pendingScrollBottom = false;
    lastScrollTop = 0;
    lastScrollDirection = 'none';
    draggingScrollbar = false;
    touchActive = false;
    touchLastY = null;
    lastUpIntentAt = 0;
    smoothToBottom = false;
    if (changed) onFollowChange?.(true);
  }

  function handleUserScrollUpIntent(target) {
    if (!visible()) return false;
    const m = metrics();
    if (m.maxScrollTop <= 1 || m.scrollTop <= 0) return false;
    if (target && hasScrollableAncestorInDirection(target, view, 'up')) return false;
    lastUpIntentAt = now();
    lastScrollDirection = 'up';
    smoothToBottom = false;
    pendingScrollBottom = false;
    setFollow(false);
    return true;
  }

  function handleWheel(e) {
    if (!e || typeof e.deltaY !== 'number') return;
    if (e.deltaY < 0) {
      handleUserScrollUpIntent(e.target);
    } else if (e.deltaY > 0) {
      lastUpIntentAt = 0;
      lastScrollDirection = 'down';
      if (!followBottom && visible()) {
        const m = metrics();
        if (m.gap <= repinGapPx && (!e.target || !hasScrollableAncestorInDirection(e.target, view, 'down'))) {
          setFollow(true);
          if (m.gap > 0) applyScrollBottom({ smooth: false });
        }
      }
    }
  }

  function handleTouchStart(e) {
    touchActive = true;
    touchLastY = e?.touches?.[0]?.clientY ?? null;
  }

  function handleTouchMove(e) {
    const y = e?.touches?.[0]?.clientY;
    if (typeof y === 'number' && typeof touchLastY === 'number') {
      const dy = y - touchLastY;
      if (dy > 3) {
        handleUserScrollUpIntent(e.target);
      } else if (dy < -3) {
        lastUpIntentAt = 0;
        lastScrollDirection = 'down';
      }
    }
    if (typeof y === 'number') touchLastY = y;
  }

  function handleTouchEnd() {
    if (!touchActive) return;
    touchActive = false;
    touchLastY = null;
    if (!visible()) return;
    const m = metrics();
    if (followBottom && m.gap > 0) {
      applyScrollBottom({ smooth: false });
    } else if (!followBottom && lastScrollDirection === 'down' && m.gap <= repinGapPx) {
      setFollow(true);
      if (m.gap > 0) applyScrollBottom({ smooth: false });
    }
  }

  function handlePointerDown(e) {
    if (!e || e.button !== 0 || e.target !== view || !visible()) return;
    const m = metrics();
    if (m.maxScrollTop <= 1) return;
    const rect = typeof view.getBoundingClientRect === 'function' ? view.getBoundingClientRect() : null;
    if (rect) {
      const scrollbarWidth = Math.max(0, (Number(view.offsetWidth) || 0) - (Number(view.clientWidth) || 0));
      const hitRight = e.clientX >= rect.left + Number(view.clientWidth) - (scrollbarWidth === 0 ? 18 : 0);
      const hitLeft = scrollbarWidth > 0 && e.clientX <= rect.left + scrollbarWidth;
      if (hitRight || hitLeft) draggingScrollbar = true;
    } else if (e.onScrollbar) {
      draggingScrollbar = true;
    }
  }

  function handlePointerUp() {
    if (!draggingScrollbar) return;
    draggingScrollbar = false;
    if (!visible()) return;
    const m = metrics();
    if (followBottom && m.gap > 0) {
      applyScrollBottom({ smooth: false });
    } else if (!followBottom && lastScrollDirection === 'down' && m.gap <= repinGapPx) {
      setFollow(true);
      if (m.gap > 0) applyScrollBottom({ smooth: false });
    }
  }

  function handleKeyDown(e) {
    if (!e || !visible()) return;
    const tag = String(e.target?.tagName || '').toUpperCase();
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.target?.isContentEditable) return;
    const key = e.key;
    if (key === 'ArrowUp' || key === 'PageUp' || key === 'Home' || (key === ' ' && e.shiftKey)) {
      handleUserScrollUpIntent(e.target);
    } else if (key === 'End') {
      lastUpIntentAt = 0;
      lastScrollDirection = 'down';
      setFollow(true);
    }
  }

  function handleScroll() {
    if (!visible()) return null;
    const m = metrics();
    const delta = m.scrollTop - lastScrollTop;
    const scrollingUp = delta < -0.5;
    const scrollingDown = delta > 0.5;
    lastScrollTop = m.scrollTop;

    if (m.maxScrollTop <= 1) {
      smoothToBottom = false;
      if (!followBottom && now() - lastUpIntentAt >= upIntentCooldownMs) {
        setFollow(true);
      }
      const info = { ...m, scrollingUp, scrollingDown, followBottom };
      onScroll?.(info);
      return info;
    }

    if (scrollingUp) {
      lastScrollDirection = 'up';
      if (m.gap > unpinGapPx) {
        lastUpIntentAt = now();
        smoothToBottom = false;
        pendingScrollBottom = false;
        setFollow(false);
      }
    } else if (scrollingDown) {
      lastScrollDirection = 'down';
      lastUpIntentAt = 0;
      if (m.gap <= repinGapPx) {
        smoothToBottom = false;
        setFollow(true);
      }
    } else if (!followBottom && m.gap <= 2 && lastScrollDirection !== 'up' && now() - lastUpIntentAt >= upIntentCooldownMs) {
      smoothToBottom = false;
      setFollow(true);
    }

    if (smoothToBottom && m.gap <= 2) {
      smoothToBottom = false;
    }

    const info = { ...m, scrollingUp, scrollingDown, followBottom };
    onScroll?.(info);
    return info;
  }

  function handleResize() {
    if (!visible()) return;
    if (followBottom || pendingScrollBottom) {
      syncIfFollowing();
    } else {
      const m = metrics();
      lastScrollTop = m.scrollTop;
      onScroll?.({ ...m, scrollingUp: false, scrollingDown: false, followBottom });
    }
  }

  return {
    isFollowing: () => followBottom,
    hasPendingScrollBottom: () => pendingScrollBottom,
    pinToBottom,
    syncIfFollowing,
    unpin,
    syncPosition,
    reset,
    handleScroll,
    handleWheel,
    handleTouchStart,
    handleTouchMove,
    handleTouchEnd,
    handlePointerDown,
    handlePointerUp,
    handleKeyDown,
    handleResize,
  };
}

