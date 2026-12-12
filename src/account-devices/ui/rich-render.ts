// Zero-dependency rich rendering helpers for Telra UI:
// - Line-level Diff & Codex/Unified patch parsing
// - Safe SVG preview encoding (rendered inside <img> so scripts never execute)
// - Native MathML LaTeX renderer (inline & display)
// - Lightweight Mermaid SVG renderer (flowchart/graph, sequenceDiagram, stateDiagram, pie)

const MATHML_NS = 'http://www.w3.org/1998/Math/MathML';

export function utf8ToBase64(text) {
  const str = String(text ?? '');
  const B = (globalThis as any).Buffer;
  if (typeof B !== 'undefined') return B.from(str, 'utf8').toString('base64');
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

export function svgToDataUrl(svgText) {
  let src = String(svgText ?? '').trim();
  if (!/<svg[\s>]/i.test(src)) return null;
  // Ensure xmlns is present so browsers render the standalone SVG data URI.
  src = src.replace(/<svg\b([^>]*)>/i, (m, attrs) => {
    if (/\bxmlns\s*=/i.test(attrs)) return m;
    return `<svg xmlns="http://www.w3.org/2000/svg"${attrs}>`;
  });
  try {
    return 'data:image/svg+xml;base64,' + utf8ToBase64(src);
  } catch {
    return null;
  }
}

/* ============================================================================
 * 1. Line Diff & Patch Parser
 * ========================================================================== */

export function buildLineDiff(oldText, newText, { contextLines = 3, maxRows = 400 } = {}) {
  const a = String(oldText ?? '').replace(/\r\n/g, '\n').split('\n');
  const b = String(newText ?? '').replace(/\r\n/g, '\n').split('\n');
  if (oldText === '' && a.length === 1 && a[0] === '') a.length = 0;
  if (newText === '' && b.length === 1 && b[0] === '') b.length = 0;

  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < a.length - prefix && suffix < b.length - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;

  const aMid = a.slice(prefix, a.length - suffix);
  const bMid = b.slice(prefix, b.length - suffix);
  const rawOps: any[] = [];

  for (let i = 0; i < prefix; i++) rawOps.push({ kind: 'ctx', oldLine: i + 1, newLine: i + 1, text: a[i] });

  if (aMid.length * bMid.length <= 80000) {
    const m = aMid.length, n = bMid.length;
    const dp = Array.from({ length: m + 1 }, () => new Int32Array(n + 1));
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        dp[i][j] = aMid[i] === bMid[j] ? dp[i + 1][j + 1] + 1 : (dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1]);
      }
    }
    let i = 0, j = 0;
    while (i < m && j < n) {
      if (aMid[i] === bMid[j]) {
        rawOps.push({ kind: 'ctx', oldLine: prefix + i + 1, newLine: prefix + j + 1, text: aMid[i] });
        i++; j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        rawOps.push({ kind: 'del', oldLine: prefix + i + 1, newLine: null, text: aMid[i] });
        i++;
      } else {
        rawOps.push({ kind: 'add', oldLine: null, newLine: prefix + j + 1, text: bMid[j] });
        j++;
      }
    }
    while (i < m) { rawOps.push({ kind: 'del', oldLine: prefix + i + 1, newLine: null, text: aMid[i] }); i++; }
    while (j < n) { rawOps.push({ kind: 'add', oldLine: null, newLine: prefix + j + 1, text: bMid[j] }); j++; }
  } else {
    for (let i = 0; i < aMid.length; i++) rawOps.push({ kind: 'del', oldLine: prefix + i + 1, newLine: null, text: aMid[i] });
    for (let j = 0; j < bMid.length; j++) rawOps.push({ kind: 'add', oldLine: null, newLine: prefix + j + 1, text: bMid[j] });
  }

  for (let k = 0; k < suffix; k++) {
    const ai = a.length - suffix + k;
    const bi = b.length - suffix + k;
    rawOps.push({ kind: 'ctx', oldLine: ai + 1, newLine: bi + 1, text: a[ai] });
  }

  let additions = 0, deletions = 0;
  const changed = new Uint8Array(rawOps.length);
  for (let idx = 0; idx < rawOps.length; idx++) {
    if (rawOps[idx].kind === 'add') { additions++; changed[idx] = 1; }
    else if (rawOps[idx].kind === 'del') { deletions++; changed[idx] = 1; }
  }

  const keep = new Uint8Array(rawOps.length);
  for (let idx = 0; idx < rawOps.length; idx++) {
    if (!changed[idx]) continue;
    const lo = Math.max(0, idx - contextLines);
    const hi = Math.min(rawOps.length - 1, idx + contextLines);
    for (let k = lo; k <= hi; k++) keep[k] = 1;
  }

  const rows: any[] = [];
  let skipping = false;
  for (let idx = 0; idx < rawOps.length; idx++) {
    if (additions === 0 && deletions === 0 ? idx < 20 : keep[idx]) {
      if (skipping) {
        rows.push({ kind: 'sep', text: '···' });
        skipping = false;
      }
      rows.push(rawOps[idx]);
      if (rows.length >= maxRows) {
        rows.push({ kind: 'sep', text: `… 已省略其余 ${rawOps.length - idx - 1} 行` });
        break;
      }
    } else if (rows.length > 0) {
      skipping = true;
    }
  }
  return { rows, additions, deletions };
}

export function parsePatchSections(patchText, { maxRows = 450 } = {}) {
  const lines = String(patchText ?? '').replace(/\r\n/g, '\n').split('\n');
  const files: any[] = [];
  let current: any = null;
  let totalAdd = 0, totalDel = 0, totalRows = 0;
  let truncated = false;

  const ensureFile = (action, path) => {
    current = { action, path, rows: [], additions: 0, deletions: 0 };
    files.push(current);
  };

  for (const line of lines) {
    if (line === '*** Begin Patch' || line === '*** End Patch') continue;
    const upd = line.match(/^\*\*\* (Update|Add|Delete) File:\s*(.+)$/);
    if (upd) {
      ensureFile(upd[1].toLowerCase(), upd[2].trim());
      continue;
    }
    const moveTo = line.match(/^\*\*\* Move to:\s*(.+)$/);
    if (moveTo && current) {
      current.moveTo = moveTo[1].trim();
      continue;
    }
    const gitDiff = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
    if (gitDiff) {
      ensureFile('update', gitDiff[2].trim());
      continue;
    }
    if (/^(?:index [0-9a-f]+\.\.[0-9a-f]+|--- |\+\+\+ )/.test(line)) {
      if (!current && line.startsWith('+++ ')) {
        const p = line.slice(4).replace(/^b\//, '').trim();
        if (p && p !== '/dev/null') ensureFile('update', p);
      }
      continue;
    }
    if (!current) ensureFile('update', 'patch');
    if (line.startsWith('@@')) {
      if (totalRows < maxRows) { current.rows.push({ kind: 'hunk', text: line }); totalRows++; }
      else truncated = true;
    } else if (line.startsWith('+')) {
      current.additions++; totalAdd++;
      if (totalRows < maxRows) { current.rows.push({ kind: 'add', text: line.slice(1) }); totalRows++; }
      else truncated = true;
    } else if (line.startsWith('-')) {
      current.deletions++; totalDel++;
      if (totalRows < maxRows) { current.rows.push({ kind: 'del', text: line.slice(1) }); totalRows++; }
      else truncated = true;
    } else if (line.startsWith(' ')) {
      if (totalRows < maxRows) { current.rows.push({ kind: 'ctx', text: line.slice(1) }); totalRows++; }
      else truncated = true;
    }
  }
  return { files, additions: totalAdd, deletions: totalDel, truncated };
}

/* ============================================================================
 * 2. Native MathML LaTeX Renderer (Safe DOM construction, zero innerHTML)
 * ========================================================================== */

const MATH_SYMBOLS = {
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ϵ', varepsilon: 'ε',
  zeta: 'ζ', eta: 'η', theta: 'θ', vartheta: 'ϑ', iota: 'ι', kappa: 'κ',
  lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π', varpi: 'ϖ', rho: 'ρ',
  varrho: 'ϱ', sigma: 'σ', varsigma: 'ς', tau: 'τ', upsilon: 'υ', phi: 'ϕ',
  varphi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω',
  Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Xi: 'Ξ', Pi: 'Π',
  Sigma: 'Σ', Upsilon: 'Υ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
  infty: '∞', partial: '∂', nabla: '∇', hbar: 'ℏ', ell: 'ℓ', wp: '℘',
  Re: 'ℜ', Im: 'ℑ', aleph: 'ℵ', emptyset: '∅', varnothing: '∅',
  pm: '±', mp: '∓', times: '×', div: '÷', cdot: '·', ast: '∗', star: '⋆',
  circ: '∘', bullet: '•', oplus: '⊕', otimes: '⊗', odot: '⊙',
  le: '≤', leq: '≤', ge: '≥', geq: '≥', ne: '≠', neq: '≠',
  approx: '≈', equiv: '≡', sim: '∼', simeq: '≃', cong: '≅', propto: '∝',
  ll: '≪', gg: '≫', prec: '≺', succ: '≻',
  in: '∈', notin: '∉', ni: '∋', subset: '⊂', subseteq: '⊆', supset: '⊃', supseteq: '⊇',
  cup: '∪', cap: '∩', setminus: '∖', uplus: '⊎',
  forall: '∀', exists: '∃', nexists: '∄', neg: '¬', lnot: '¬',
  land: '∧', wedge: '∧', lor: '∨', vee: '∨', top: '⊤', bot: '⊥', perp: '⊥',
  vdash: '⊢', models: '⊨', therefore: '∴', because: '∵',
  to: '→', rightarrow: '→', leftarrow: '←', leftrightarrow: '↔',
  Rightarrow: '⇒', Leftarrow: '⇐', Leftrightarrow: '⇔', iff: '⟺', implies: '⟹',
  mapsto: '↦', longrightarrow: '⟶', longleftarrow: '⟵', uparrow: '↑', downarrow: '↓',
  ldots: '…', dots: '…', cdots: '⋯', vdots: '⋮', ddots: '⋱',
  angle: '∠', triangle: '△', degree: '°', prime: '′',
  sum: '∑', prod: '∏', coprod: '∐', int: '∫', iint: '∬', iiint: '∭', oint: '∮',
  bigcup: '⋃', bigcap: '⋂', bigoplus: '⨁', bigotimes: '⨂',
  langle: '⟨', rangle: '⟩', lceil: '⌈', rceil: '⌉', lfloor: '⌊', rfloor: '⌋',
  mid: '∣', parallel: '∥', '{': '{', '}': '}', '%': '%', '_': '_', '#': '#', '&': '&', '$': '$',
  ',': '\u2009', ';': '\u2005', ':': '\u2004', '!': '', quad: '\u2001', qquad: '\u2001\u2001', ' ': '\u00a0',
};
const BIG_OPS = new Set(['sum', 'prod', 'coprod', 'int', 'iint', 'iiint', 'oint', 'bigcup', 'bigcap', 'bigoplus', 'bigotimes', 'lim', 'max', 'min', 'sup', 'inf', 'arg']);
const FUNC_NAMES = new Set(['sin', 'cos', 'tan', 'cot', 'sec', 'csc', 'arcsin', 'arccos', 'arctan', 'sinh', 'cosh', 'tanh', 'log', 'ln', 'exp', 'lim', 'limsup', 'liminf', 'max', 'min', 'sup', 'inf', 'det', 'dim', 'gcd', 'lcm', 'Pr', 'mod', 'bmod', 'pmod', 'arg', 'deg', 'hom', 'ker', 'rank']);
const BLACKBOARD = { R: 'ℝ', N: 'ℕ', Z: 'ℤ', Q: 'ℚ', C: 'ℂ', F: '𝔽', E: '𝔼', P: 'ℙ', H: 'ℍ' };

function ml(tag: string, text?: any, attrs?: any): any {
  const node = document.createElementNS(MATHML_NS, tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  }
  if (text !== undefined) node.textContent = text;
  return node;
}

function tokenizeLatex(src) {
  const tokens: any[] = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (/\s/.test(ch)) { i++; continue; }
    if (ch === '\\') {
      if (i + 1 < src.length) {
        const next = src[i + 1];
        if (next === '\\') { tokens.push({ type: 'nl' }); i += 2; continue; }
        if (/[A-Za-z]/.test(next)) {
          let j = i + 2;
          while (j < src.length && /[A-Za-z]/.test(src[j])) j++;
          tokens.push({ type: 'cmd', val: src.slice(i + 1, j) });
          i = j;
          continue;
        }
        tokens.push({ type: 'cmd', val: next });
        i += 2;
        continue;
      }
      i++;
      continue;
    }
    if ('{}[]^_&'.includes(ch)) { tokens.push({ type: ch, val: ch }); i++; continue; }
    if (/[0-9]/.test(ch)) {
      let j = i + 1;
      while (j < src.length && /[0-9.]/.test(src[j])) j++;
      tokens.push({ type: 'num', val: src.slice(i, j) });
      i = j;
      continue;
    }
    if (/[A-Za-z]/.test(ch)) { tokens.push({ type: 'id', val: ch }); i++; continue; }
    tokens.push({ type: 'op', val: ch });
    i++;
  }
  return tokens;
}

function parseLatexExpr(tokens, state, displayMode, stopPred: any = null) {
  const items: any[] = [];
  while (state.i < tokens.length) {
    const tok = tokens[state.i];
    if (stopPred && stopPred(tok)) break;
    if (tok.type === '}') break;
    let atom = parseLatexAtom(tokens, state, displayMode);
    if (!atom) continue;
    let sub = null, sup = null;
    while (state.i < tokens.length && (tokens[state.i].type === '_' || tokens[state.i].type === '^')) {
      const kind = tokens[state.i++].type;
      const script = parseLatexAtom(tokens, state, false) ?? ml('mrow');
      if (kind === '_') sub = script;
      else sup = script;
    }
    if (sub || sup) {
      const isBig = atom._bigOp && displayMode;
      if (sub && sup) atom = wrapScripts(isBig ? 'munderover' : 'msubsup', atom, sub, sup);
      else if (sub) atom = wrapScripts(isBig ? 'munder' : 'msub', atom, sub);
      else atom = wrapScripts(isBig ? 'mover' : 'msup', atom, sup);
    }
    items.push(atom);
  }
  if (items.length === 1) return items[0];
  const row = ml('mrow');
  for (const it of items) row.append(it);
  return row;
}

function wrapScripts(tag: string, base: any, a: any, b?: any): any {
  const el = ml(tag);
  el.append(base, a);
  if (b) el.append(b);
  return el;
}

function readRawGroupText(tokens, state) {
  if (state.i >= tokens.length) return '';
  if (tokens[state.i].type !== '{') {
    const t = tokens[state.i++];
    return t.type === 'cmd' ? (MATH_SYMBOLS[t.val] ?? t.val) : (t.val ?? '');
  }
  state.i++;
  let depth = 1;
  const parts: any[] = [];
  while (state.i < tokens.length && depth > 0) {
    const t = tokens[state.i++];
    if (t.type === '{') depth++;
    else if (t.type === '}') { depth--; if (depth === 0) break; }
    else if (t.type === 'cmd') parts.push(MATH_SYMBOLS[t.val] ?? t.val);
    else parts.push(t.val ?? '');
  }
  return parts.join('');
}

function parseLatexAtom(tokens, state, displayMode) {
  if (state.i >= tokens.length) return null;
  const tok = tokens[state.i++];
  if (tok.type === '{') {
    const inner = parseLatexExpr(tokens, state, displayMode, t => t.type === '}');
    if (tokens[state.i]?.type === '}') state.i++;
    return inner;
  }
  if (tok.type === 'num') return ml('mn', tok.val);
  if (tok.type === 'id') return ml('mi', tok.val);
  if (tok.type === 'op' || tok.type === '[' || tok.type === ']') return ml('mo', tok.val);
  if (tok.type === 'nl' || tok.type === '&') return ml('mo', tok.type === '&' ? '' : '\u2003');
  if (tok.type !== 'cmd') return ml('mtext', tok.val ?? '');

  const cmd = tok.val;
  if (cmd === 'frac' || cmd === 'dfrac' || cmd === 'tfrac' || cmd === 'cfrac') {
    const num = parseLatexAtom(tokens, state, false) ?? ml('mrow');
    const den = parseLatexAtom(tokens, state, false) ?? ml('mrow');
    const f = ml('mfrac');
    f.append(num, den);
    return f;
  }
  if (cmd === 'binom' || cmd === 'dbinom') {
    const n = parseLatexAtom(tokens, state, false) ?? ml('mrow');
    const k = parseLatexAtom(tokens, state, false) ?? ml('mrow');
    const row = ml('mrow');
    const f = ml('mfrac', undefined, { linethickness: '0' });
    f.append(n, k);
    row.append(ml('mo', '('), f, ml('mo', ')'));
    return row;
  }
  if (cmd === 'sqrt') {
    let idx: any = null;
    if (tokens[state.i]?.type === '[') {
      state.i++;
      idx = parseLatexExpr(tokens, state, false, t => t.type === ']');
      if (tokens[state.i]?.type === ']') state.i++;
    }
    const rad = parseLatexAtom(tokens, state, false) ?? ml('mrow');
    if (idx) {
      const r = ml('mroot');
      r.append(rad, idx);
      return r;
    }
    const r = ml('msqrt');
    r.append(rad);
    return r;
  }
  if (cmd === 'text' || cmd === 'textrm' || cmd === 'mbox' || cmd === 'operatorname') {
    const txt = readRawGroupText(tokens, state);
    return ml('mtext', txt);
  }
  if (cmd === 'mathbf' || cmd === 'boldsymbol' || cmd === 'bm' || cmd === 'mathrm' || cmd === 'mathit' || cmd === 'mathcal' || cmd === 'mathsf' || cmd === 'mathtt') {
    const variantMap = { mathbf: 'bold', boldsymbol: 'bold-italic', bm: 'bold-italic', mathrm: 'normal', mathit: 'italic', mathcal: 'script', mathsf: 'sans-serif', mathtt: 'monospace' };
    const inner = parseLatexAtom(tokens, state, displayMode) ?? ml('mrow');
    const style = ml('mstyle', undefined, { mathvariant: variantMap[cmd] });
    style.append(inner);
    return style;
  }
  if (cmd === 'mathbb') {
    const raw = readRawGroupText(tokens, state);
    const mapped = [...raw].map(c => BLACKBOARD[c] ?? c).join('');
    return ml('mi', mapped, { mathvariant: 'double-struck' });
  }
  if (cmd === 'hat' || cmd === 'bar' || cmd === 'overline' || cmd === 'tilde' || cmd === 'vec' || cmd === 'dot' || cmd === 'ddot') {
    const acc = { hat: '^', bar: '¯', overline: '¯', tilde: '˜', vec: '→', dot: '˙', ddot: '¨' }[cmd];
    const base = parseLatexAtom(tokens, state, false) ?? ml('mrow');
    const ov = ml('mover', undefined, { accent: 'true' });
    ov.append(base, ml('mo', acc));
    return ov;
  }
  if (cmd === 'underline') {
    const base = parseLatexAtom(tokens, state, false) ?? ml('mrow');
    const un = ml('munder');
    un.append(base, ml('mo', '_'));
    return un;
  }
  if (cmd === 'left') {
    const openTok = tokens[state.i++];
    const openCh = openTok ? (openTok.type === 'cmd' ? (MATH_SYMBOLS[openTok.val] ?? openTok.val) : openTok.val) : '';
    const inner = parseLatexExpr(tokens, state, displayMode, t => t.type === 'cmd' && t.val === 'right');
    let closeCh = '';
    if (tokens[state.i]?.type === 'cmd' && tokens[state.i].val === 'right') {
      state.i++;
      const closeTok = tokens[state.i++];
      closeCh = closeTok ? (closeTok.type === 'cmd' ? (MATH_SYMBOLS[closeTok.val] ?? closeTok.val) : closeTok.val) : '';
    }
    const row = ml('mrow');
    if (openCh && openCh !== '.') row.append(ml('mo', openCh, { stretchy: 'true' }));
    row.append(inner);
    if (closeCh && closeCh !== '.') row.append(ml('mo', closeCh, { stretchy: 'true' }));
    return row;
  }
  if (cmd === 'begin') {
    const env = readRawGroupText(tokens, state).trim();
    const fenceMap = { pmatrix: ['(', ')'], bmatrix: ['[', ']'], Bmatrix: ['{', '}'], vmatrix: ['|', '|'], Vmatrix: ['‖', '‖'], cases: ['{', ''], matrix: ['', ''], aligned: ['', ''], align: ['', ''], gathered: ['', ''], array: ['', ''] };
    const table = ml('mtable');
    while (state.i < tokens.length) {
      if (tokens[state.i].type === 'cmd' && tokens[state.i].val === 'end') {
        state.i++;
        readRawGroupText(tokens, state);
        break;
      }
      const tr = ml('mtr');
      while (state.i < tokens.length) {
        if (tokens[state.i].type === 'cmd' && tokens[state.i].val === 'end') break;
        const cell = parseLatexExpr(tokens, state, false, t => t.type === '&' || t.type === 'nl' || (t.type === 'cmd' && t.val === 'end'));
        const td = ml('mtd');
        td.append(cell);
        tr.append(td);
        if (tokens[state.i]?.type === '&') { state.i++; continue; }
        if (tokens[state.i]?.type === 'nl') { state.i++; break; }
        break;
      }
      table.append(tr);
    }
    const [open, close] = fenceMap[env] ?? ['', ''];
    if (!open && !close) return table;
    const row = ml('mrow');
    if (open) row.append(ml('mo', open, { stretchy: 'true' }));
    row.append(table);
    if (close) row.append(ml('mo', close, { stretchy: 'true' }));
    return row;
  }
  if (cmd === 'displaystyle' || cmd === 'textstyle' || cmd === 'limits' || cmd === 'nolimits' || cmd === 'big' || cmd === 'Big' || cmd === 'bigg' || cmd === 'Bigg') {
    return null;
  }
  if (FUNC_NAMES.has(cmd)) {
    const el = ml('mi', cmd, { mathvariant: 'normal' });
    if (BIG_OPS.has(cmd)) el._bigOp = true;
    return el;
  }
  if (Object.hasOwn(MATH_SYMBOLS, cmd)) {
    const sym = MATH_SYMBOLS[cmd];
    if (!sym) return null;
    const isGreek = /^[α-ωΑ-Ωϵϑϖϱςϕℏℓ]$/.test(sym);
    const el = ml(isGreek ? 'mi' : 'mo', sym);
    if (BIG_OPS.has(cmd)) { el.setAttribute('largeop', 'true'); el._bigOp = true; }
    return el;
  }
  return ml('mi', cmd, { mathvariant: 'normal' });
}

export function renderMathNode(tex, displayMode = false) {
  const raw = String(tex ?? '').trim();
  const wrap = document.createElement(displayMode ? 'div' : 'span');
  wrap.className = displayMode ? 'md-math-block' : 'md-math-inline';
  if (!raw) return wrap;
  try {
    const tokens = tokenizeLatex(raw);
    const state = { i: 0 };
    const body = parseLatexExpr(tokens, state, displayMode);
    const mathEl = ml('math', undefined, { display: displayMode ? 'block' : 'inline' });
    mathEl.append(body);
    wrap.append(mathEl);
    wrap.dataset.tex = raw;
  } catch {
    const code = document.createElement('code');
    code.textContent = raw;
    wrap.append(code);
  }
  return wrap;
}

/* ============================================================================
 * 3. Lightweight Mermaid -> SVG Renderer
 * Supports: flowchart/graph (TD/TB/LR/RL/BT), sequenceDiagram,
 *           stateDiagram(-v2), pie
 * ========================================================================== */

function escXml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function measureTextPx(text, fontSize = 13) {
  let width = 0;
  for (const ch of String(text || '')) {
    width += ch.charCodeAt(0) > 255 ? fontSize * 1.02 : fontSize * 0.62;
  }
  return Math.max(24, Math.ceil(width));
}

function wrapLabelLines(label, maxChars = 22) {
  const raw = String(label || '').replace(/<br\s*\/?>/gi, '\n').replace(/\\n/g, '\n');
  const out: any[] = [];
  for (const seg of raw.split('\n')) {
    const s = seg.trim();
    if (!s) continue;
    let cur = '';
    let units = 0;
    for (const ch of s) {
      const u = ch.charCodeAt(0) > 255 ? 2 : 1;
      if (units + u > maxChars && cur) {
        out.push(cur);
        cur = ch;
        units = u;
      } else {
        cur += ch;
        units += u;
      }
    }
    if (cur) out.push(cur);
  }
  return out.length ? out.slice(0, 4) : [''];
}

function parseNodeToken(raw) {
  const s = raw.trim();
  if (!s) return null;
  if (s === '[*]') return { id: '__start_end__', label: '', shape: 'dot' };
  const patterns = [
    [/^([A-Za-z0-9_.-]+)\(\((.+)\)\)$/, 'circle'],
    [/^([A-Za-z0-9_.-]+)\(\[(.+)\]\)$/, 'stadium'],
    [/^([A-Za-z0-9_.-]+)\[\((.+)\)\]$/, 'cylinder'],
    [/^([A-Za-z0-9_.-]+)\[\[(.+)\]\]$/, 'subroutine'],
    [/^([A-Za-z0-9_.-]+)\{\{(.+)\}\}$/, 'hex'],
    [/^([A-Za-z0-9_.-]+)\{(.+)\}$/, 'diamond'],
    [/^([A-Za-z0-9_.-]+)\((.+)\)$/, 'round'],
    [/^([A-Za-z0-9_.-]+)\[(.+)\]$/, 'rect'],
    [/^([A-Za-z0-9_.-]+)$/, 'auto'],
  ];
  for (const [re, shape] of patterns) {
    const m = s.match(re);
    if (m) {
      let label = (m[2] ?? m[1]).trim();
      if ((label.startsWith('"') && label.endsWith('"')) || (label.startsWith("'") && label.endsWith("'"))) {
        label = label.slice(1, -1);
      }
      return { id: m[1], label, shape };
    }
  }
  return null;
}

function layoutAndRenderGraph({ nodes, edges, subgraphs = [], direction = 'TD' }: any) {
  if (!nodes.size) return null;
  const horiz = direction === 'LR' || direction === 'RL';
  const reversed = direction === 'RL' || direction === 'BT';

  // Compute node sizes
  for (const n of nodes.values()) {
    if (n.shape === 'dot') {
      n.w = 24; n.h = 24; n.lines = [];
    } else {
      n.lines = wrapLabelLines(n.label, 22);
      const maxW = Math.max(...n.lines.map(l => measureTextPx(l, 13)));
      const padX = n.shape === 'diamond' ? 46 : n.shape === 'circle' ? 32 : 34;
      const padY = n.shape === 'diamond' ? 28 : 20;
      n.w = Math.max(n.shape === 'circle' ? 56 : 92, Math.min(240, maxW + padX));
      n.h = Math.max(n.shape === 'diamond' ? 56 : 42, n.lines.length * 18 + padY);
      if (n.shape === 'circle') { const d = Math.max(n.w, n.h); n.w = d; n.h = d; }
    }
  }

  // Assign layers (DAG longest path with cycle protection)
  const ids = [...nodes.keys()];
  const adj = new Map<any, any[]>(ids.map(id => [id, []]));
  const indeg = new Map(ids.map(id => [id, 0]));
  for (const e of edges) {
    if (e.from === e.to) continue;
    adj.get(e.from)?.push(e.to);
    indeg.set(e.to, (indeg.get(e.to) ?? 0) + 1);
  }
  const layer = new Map(ids.map(id => [id, 0]));
  const queue = ids.filter(id => (indeg.get(id) ?? 0) === 0);
  if (!queue.length) queue.push(ids[0]);
  const visited = new Set();
  const order: any[] = [];
  while (queue.length) {
    const u = queue.shift();
    if (visited.has(u)) continue;
    visited.add(u);
    order.push(u);
    for (const v of adj.get(u) ?? []) {
      if (!visited.has(v)) {
        layer.set(v, Math.max(layer.get(v) ?? 0, (layer.get(u) ?? 0) + 1));
        indeg.set(v, (indeg.get(v) ?? 1) - 1);
        if ((indeg.get(v) ?? 0) <= 0) queue.push(v);
      }
    }
  }
  for (const id of ids) {
    if (!visited.has(id)) {
      order.push(id);
      let maxPrev = -1;
      for (const e of edges) {
        if (e.to === id && visited.has(e.from)) maxPrev = Math.max(maxPrev, layer.get(e.from) ?? 0);
      }
      layer.set(id, maxPrev + 1);
      visited.add(id);
    }
  }

  const maxLayer = Math.max(0, ...layer.values());
  if (reversed) {
    for (const id of ids) layer.set(id, maxLayer - (layer.get(id) ?? 0));
  }

  const groups: any[][] = Array.from({ length: maxLayer + 1 }, () => []);
  for (const id of order) groups[layer.get(id) ?? 0].push(nodes.get(id));

  const GAP_MAJOR = horiz ? 72 : 58;
  const GAP_MINOR = horiz ? 34 : 36;
  const PAD = 32;

  // Measure each layer's primary/secondary span
  const layerDepth = groups.map(g => Math.max(40, ...g.map(n => (horiz ? n.w : n.h))));
  const layerBreadth = groups.map(g => g.reduce((s, n) => s + (horiz ? n.h : n.w), 0) + Math.max(0, g.length - 1) * GAP_MINOR);
  const maxBreadth = Math.max(120, ...layerBreadth);

  let majorCursor = PAD;
  for (let li = 0; li < groups.length; li++) {
    const g = groups[li];
    const span = layerBreadth[li];
    let minorCursor = PAD + (maxBreadth - span) / 2;
    for (const n of g) {
      if (horiz) {
        n.x = majorCursor + (layerDepth[li] - n.w) / 2;
        n.y = minorCursor;
        minorCursor += n.h + GAP_MINOR;
      } else {
        n.x = minorCursor;
        n.y = majorCursor + (layerDepth[li] - n.h) / 2;
        minorCursor += n.w + GAP_MINOR;
      }
      n.cx = n.x + n.w / 2;
      n.cy = n.y + n.h / 2;
    }
    majorCursor += layerDepth[li] + GAP_MAJOR;
  }

  const totalW = Math.ceil((horiz ? majorCursor - GAP_MAJOR + PAD : maxBreadth + PAD * 2));
  const totalH = Math.ceil((horiz ? maxBreadth + PAD * 2 : majorCursor - GAP_MAJOR + PAD));

  const parts = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${totalW} ${totalH}" width="${totalW}" height="${totalH}" font-family="-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'PingFang SC','Microsoft YaHei',sans-serif">`,
    `<defs>`,
    `<linearGradient id="m-bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#f7fbf9"/><stop offset="100%" stop-color="#eef5f1"/></linearGradient>`,
    `<linearGradient id="m-node" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#ffffff"/><stop offset="100%" stop-color="#f3f8f5"/></linearGradient>`,
    `<marker id="m-arrow" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="#2d6e58"/></marker>`,
    `</defs>`,
    `<rect x="0" y="0" width="${totalW}" height="${totalH}" rx="12" fill="url(#m-bg)"/>`,
  ];

  // Subgraphs
  for (const sg of subgraphs) {
    const members = sg.nodes.map(id => nodes.get(id)).filter(Boolean);
    if (!members.length) continue;
    const x1 = Math.min(...members.map(n => n.x)) - 16;
    const y1 = Math.min(...members.map(n => n.y)) - 28;
    const x2 = Math.max(...members.map(n => n.x + n.w)) + 16;
    const y2 = Math.max(...members.map(n => n.y + n.h)) + 14;
    parts.push(`<rect x="${x1}" y="${y1}" width="${x2 - x1}" height="${y2 - y1}" rx="10" fill="#186049" fill-opacity="0.05" stroke="#2d6e58" stroke-opacity="0.32" stroke-dasharray="5 4"/>`);
    if (sg.title) {
      parts.push(`<text x="${x1 + 10}" y="${y1 + 17}" font-size="11.5" font-weight="600" fill="#1c5945">${escXml(sg.title)}</text>`);
    }
  }

  // Edges
  for (const e of edges) {
    const a = nodes.get(e.from), b = nodes.get(e.to);
    if (!a || !b) continue;
    const strokeDash = e.style === 'dashed' ? ' stroke-dasharray="5 4"' : '';
    const strokeW = e.style === 'thick' ? '2.6' : '1.7';
    const marker = e.arrow === false ? '' : ' marker-end="url(#m-arrow)"';

    let d, lx, ly;
    if (a === b) {
      const rx = a.x + a.w, ry = a.cy;
      d = `M ${rx} ${ry - 8} C ${rx + 36} ${ry - 28}, ${rx + 36} ${ry + 28}, ${rx} ${ry + 8}`;
      lx = rx + 30; ly = ry;
    } else if (horiz) {
      const forward = b.cx >= a.cx;
      const sx = forward ? a.x + a.w : a.x;
      const sy = a.cy;
      const tx = forward ? b.x : b.x + b.w;
      const ty = b.cy;
      const dx = Math.max(26, Math.abs(tx - sx) * 0.45);
      const c1x = forward ? sx + dx : sx - dx;
      const c2x = forward ? tx - dx : tx + dx;
      const bump = !forward ? -36 : 0;
      d = `M ${sx} ${sy} C ${c1x} ${sy + bump}, ${c2x} ${ty + bump}, ${tx} ${ty}`;
      lx = (sx + tx) / 2; ly = (sy + ty) / 2 + bump * 0.7 - 6;
    } else {
      const forward = b.cy >= a.cy;
      const sx = a.cx;
      const sy = forward ? a.y + a.h : a.y;
      const tx = b.cx;
      const ty = forward ? b.y : b.y + b.h;
      const dy = Math.max(22, Math.abs(ty - sy) * 0.45);
      const c1y = forward ? sy + dy : sy - dy;
      const c2y = forward ? ty - dy : ty + dy;
      const bump = !forward ? 44 : 0;
      d = `M ${sx} ${sy} C ${sx + bump} ${c1y}, ${tx + bump} ${c2y}, ${tx} ${ty}`;
      lx = (sx + tx) / 2 + bump * 0.7; ly = (sy + ty) / 2 - 4;
    }
    parts.push(`<path d="${d}" fill="none" stroke="#2d6e58" stroke-width="${strokeW}"${strokeDash}${marker}/>`);
    if (e.label) {
      const lw = measureTextPx(e.label, 11.5) + 12;
      parts.push(`<rect x="${lx - lw / 2}" y="${ly - 10}" width="${lw}" height="20" rx="6" fill="#ffffff" fill-opacity="0.94" stroke="#cde0d7" stroke-width="1"/>`);
      parts.push(`<text x="${lx}" y="${ly + 4}" text-anchor="middle" font-size="11.5" fill="#1d4034">${escXml(e.label)}</text>`);
    }
  }

  // Nodes
  for (const n of nodes.values()) {
    if (n.shape === 'dot') {
      parts.push(`<circle cx="${n.cx}" cy="${n.cy}" r="9" fill="#1b5e47" stroke="#ffffff" stroke-width="2.5"/>`);
      continue;
    }
    const stroke = n.shape === 'diamond' ? '#256c54' : '#2f725b';
    if (n.shape === 'diamond') {
      const pts = `${n.cx},${n.y} ${n.x + n.w},${n.cy} ${n.cx},${n.y + n.h} ${n.x},${n.cy}`;
      parts.push(`<polygon points="${pts}" fill="#edf8f3" stroke="${stroke}" stroke-width="1.6"/>`);
    } else if (n.shape === 'circle') {
      parts.push(`<circle cx="${n.cx}" cy="${n.cy}" r="${n.w / 2}" fill="url(#m-node)" stroke="${stroke}" stroke-width="1.6"/>`);
    } else if (n.shape === 'stadium') {
      parts.push(`<rect x="${n.x}" y="${n.y}" width="${n.w}" height="${n.h}" rx="${n.h / 2}" fill="url(#m-node)" stroke="${stroke}" stroke-width="1.6"/>`);
    } else if (n.shape === 'cylinder') {
      parts.push(`<path d="M ${n.x} ${n.y + 8} A ${n.w / 2} 8 0 0 1 ${n.x + n.w} ${n.y + 8} L ${n.x + n.w} ${n.y + n.h - 8} A ${n.w / 2} 8 0 0 1 ${n.x} ${n.y + n.h - 8} Z" fill="url(#m-node)" stroke="${stroke}" stroke-width="1.6"/>`);
      parts.push(`<ellipse cx="${n.cx}" cy="${n.y + 8}" rx="${n.w / 2}" ry="8" fill="#e5f4ed" stroke="${stroke}" stroke-width="1.4"/>`);
    } else {
      const rx = n.shape === 'round' ? 12 : 7;
      parts.push(`<rect x="${n.x}" y="${n.y}" width="${n.w}" height="${n.h}" rx="${rx}" fill="url(#m-node)" stroke="${stroke}" stroke-width="1.6"/>`);
      if (n.shape === 'subroutine') {
        parts.push(`<line x1="${n.x + 8}" y1="${n.y}" x2="${n.x + 8}" y2="${n.y + n.h}" stroke="${stroke}" stroke-width="1.2"/>`);
        parts.push(`<line x1="${n.x + n.w - 8}" y1="${n.y}" x2="${n.x + n.w - 8}" y2="${n.y + n.h}" stroke="${stroke}" stroke-width="1.2"/>`);
      }
    }
    const startY = n.cy - ((n.lines.length - 1) * 17) / 2 + 4.5;
    n.lines.forEach((line, idx) => {
      parts.push(`<text x="${n.cx}" y="${startY + idx * 17}" text-anchor="middle" font-size="13" font-weight="550" fill="#132620">${escXml(line)}</text>`);
    });
  }

  parts.push('</svg>');
  return parts.join('');
}

function renderMermaidFlowchart(lines) {
  const header = lines[0].match(/^(?:flowchart|graph)\s+(TD|TB|BT|RL|LR)\b/i);
  const direction = (header?.[1] || 'TD').toUpperCase();
  const nodes = new Map();
  const edges: any[] = [];
  const subgraphs: any[] = [];
  const sgStack: any[] = [];

  const upsert = tok => {
    if (!tok) return null;
    const prev = nodes.get(tok.id);
    if (!prev) {
      const item = { id: tok.id, label: tok.label || tok.id, shape: tok.shape === 'auto' ? 'round' : tok.shape };
      nodes.set(tok.id, item);
      if (sgStack.length) sgStack[sgStack.length - 1].nodes.push(tok.id);
      return item;
    }
    if (tok.shape !== 'auto') {
      prev.shape = tok.shape;
      if (tok.label) prev.label = tok.label;
    }
    if (sgStack.length && !sgStack[sgStack.length - 1].nodes.includes(tok.id)) {
      sgStack[sgStack.length - 1].nodes.push(tok.id);
    }
    return prev;
  };

  // Match arrows with optional inline label: -->|lbl|, -- lbl -->, -.->, ==>, ---
  const EDGE_RE = /\s+(-->|==>|-\.->|-\.-|---|--)\s*(?:\|([^|]+)\|)?\s*|\s+--\s+([^-\n]+?)\s+(-->|==>)\s+/;

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i].replace(/%%.*$/, '').trim();
    if (!line || /^(?:classDef|class|style|linkStyle|click|direction)\b/i.test(line)) continue;
    const sgMatch = line.match(/^subgraph\s+(.+)$/i);
    if (sgMatch) {
      let title = sgMatch[1].trim();
      const bracketTitle = title.match(/^[A-Za-z0-9_-]+\s*\[(.+)\]$/);
      if (bracketTitle) title = bracketTitle[1];
      title = title.replace(/^["']|["']$/g, '');
      const sg = { title, nodes: [] };
      subgraphs.push(sg);
      sgStack.push(sg);
      continue;
    }
    if (/^end$/i.test(line)) { sgStack.pop(); continue; }

    // Split chained edges on a single line (e.g. A[Start] --> B{Check} -->|Yes| C[Done])
    let rest = line;
    const segments: any[] = [];
    while (rest) {
      const m = rest.match(EDGE_RE);
      if (!m) { segments.push({ node: rest.trim() }); break; }
      const left = rest.slice(0, m.index).trim();
      const op = m[1] || m[4] || '-->';
      const label = (m[2] ?? m[3] ?? '').trim();
      segments.push({ node: left, op, label });
      rest = rest.slice(m.index + m[0].length).trim();
    }
    if (segments.length === 1) {
      const tok = parseNodeToken(segments[0].node);
      if (tok) upsert(tok);
      continue;
    }
    for (let s = 0; s < segments.length - 1; s++) {
      const leftNodes = segments[s].node.split('&').map(x => parseNodeToken(x)).filter(Boolean);
      const rightNodes = segments[s + 1].node.split('&').map(x => parseNodeToken(x)).filter(Boolean);
      const op = segments[s].op;
      const label = segments[s].label;
      const style = op.includes('.') ? 'dashed' : op.includes('=') ? 'thick' : 'solid';
      const arrow = op.includes('>');
      for (const ln of leftNodes) {
        const a = upsert(ln);
        for (const rn of rightNodes) {
          const b = upsert(rn);
          if (a && b) edges.push({ from: a.id, to: b.id, label, style, arrow });
        }
      }
    }
  }
  return layoutAndRenderGraph({ nodes, edges, subgraphs, direction });
}

function renderMermaidSequence(lines) {
  const actors: any[] = [];
  const actorById = new Map();
  const events: any[] = [];

  const ensureActor = (id: any, label?: any) => {
    const cleanId = id.trim();
    if (!cleanId) return null;
    if (!actorById.has(cleanId)) {
      const a = { id: cleanId, label: (label || cleanId).trim() };
      actorById.set(cleanId, a);
      actors.push(a);
    } else if (label) {
      actorById.get(cleanId).label = label.trim();
    }
    return actorById.get(cleanId);
  };

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i].replace(/%%.*$/, '').trim();
    if (!line || /^(?:autonumber|activate|deactivate|loop|alt|else|opt|par|and|end)\b/i.test(line)) continue;
    const part = line.match(/^(?:participant|actor)\s+([^\s:]+)(?:\s+as\s+(.+))?$/i);
    if (part) { ensureActor(part[1], part[2] || part[1]); continue; }
    const note = line.match(/^Note\s+(?:left of|right of|over)\s+([^:]+):\s*(.+)$/i);
    if (note) {
      const ids = note[1].split(',').map(s => s.trim()).filter(Boolean);
      ids.forEach(id => ensureActor(id));
      events.push({ kind: 'note', targets: ids, text: note[2].trim() });
      continue;
    }
    const msg = line.match(/^([^\s-]+)\s*(-->>|->>|-->|->|-x|--x)\s*([^\s:]+)\s*:\s*(.*)$/);
    if (msg) {
      ensureActor(msg[1]);
      ensureActor(msg[3]);
      events.push({ kind: 'msg', from: msg[1].trim(), op: msg[2], to: msg[3].trim(), text: msg[4].trim() });
    }
  }
  if (!actors.length || !events.length) return null;

  const colW = Math.max(138, ...actors.map(a => measureTextPx(a.label, 13) + 34));
  const gapX = 28;
  const padX = 28;
  const topY = 24;
  const headH = 38;
  const stepH = 44;
  const totalW = padX * 2 + actors.length * colW + Math.max(0, actors.length - 1) * gapX;
  const bodyH = events.length * stepH + 28;
  const botY = topY + headH + bodyH;
  const totalH = botY + headH + 24;

  const xOf = id => {
    const idx = actors.findIndex(a => a.id === id);
    return padX + idx * (colW + gapX) + colW / 2;
  };

  const parts = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${totalW} ${totalH}" width="${totalW}" height="${totalH}" font-family="-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'PingFang SC','Microsoft YaHei',sans-serif">`,
    `<defs>`,
    `<linearGradient id="s-bg" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#f7fbf9"/><stop offset="100%" stop-color="#eef5f1"/></linearGradient>`,
    `<marker id="s-arrow" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="#1e664f"/></marker>`,
    `</defs>`,
    `<rect x="0" y="0" width="${totalW}" height="${totalH}" rx="12" fill="url(#s-bg)"/>`,
  ];

  // Lifelines & boxes
  for (let i = 0; i < actors.length; i++) {
    const a = actors[i];
    const bx = padX + i * (colW + gapX);
    const cx = bx + colW / 2;
    parts.push(`<line x1="${cx}" y1="${topY + headH}" x2="${cx}" y2="${botY}" stroke="#9dbcb0" stroke-width="1.5" stroke-dasharray="5 4"/>`);
    for (const y of [topY, botY]) {
      parts.push(`<rect x="${bx}" y="${y}" width="${colW}" height="${headH}" rx="8" fill="#ffffff" stroke="#2d6e58" stroke-width="1.6"/>`);
      parts.push(`<text x="${cx}" y="${y + 23}" text-anchor="middle" font-size="13" font-weight="600" fill="#132620">${escXml(a.label)}</text>`);
    }
  }

  // Events
  events.forEach((ev, idx) => {
    const y = topY + headH + 26 + idx * stepH;
    if (ev.kind === 'note') {
      const xs = ev.targets.map(xOf);
      const cx = (Math.min(...xs) + Math.max(...xs)) / 2;
      const nw = Math.max(110, measureTextPx(ev.text, 12) + 22);
      parts.push(`<rect x="${cx - nw / 2}" y="${y - 14}" width="${nw}" height="26" rx="6" fill="#fffbeb" stroke="#d4b464" stroke-width="1.2"/>`);
      parts.push(`<text x="${cx}" y="${y + 3}" text-anchor="middle" font-size="12" fill="#5b4514">${escXml(ev.text)}</text>`);
      return;
    }
    const x1 = xOf(ev.from), x2 = xOf(ev.to);
    const dashed = ev.op.startsWith('--') ? ' stroke-dasharray="5 4"' : '';
    if (x1 === x2) {
      parts.push(`<path d="M ${x1} ${y - 6} H ${x1 + 36} V ${y + 12} H ${x1 + 2}" fill="none" stroke="#1e664f" stroke-width="1.6"${dashed} marker-end="url(#s-arrow)"/>`);
      if (ev.text) parts.push(`<text x="${x1 + 42}" y="${y + 7}" font-size="12" fill="#17342a">${escXml(ev.text)}</text>`);
    } else {
      parts.push(`<line x1="${x1}" y1="${y}" x2="${x2}" y2="${y}" stroke="#1e664f" stroke-width="1.7"${dashed} marker-end="url(#s-arrow)"/>`);
      if (ev.text) {
        const mx = (x1 + x2) / 2;
        const tw = measureTextPx(ev.text, 12) + 10;
        parts.push(`<rect x="${mx - tw / 2}" y="${y - 20}" width="${tw}" height="17" rx="4" fill="#f7fbf9" fill-opacity="0.9"/>`);
        parts.push(`<text x="${mx}" y="${y - 7}" text-anchor="middle" font-size="12" fill="#17342a">${escXml(ev.text)}</text>`);
      }
    }
  });

  parts.push('</svg>');
  return parts.join('');
}

function renderMermaidState(lines) {
  const nodes = new Map();
  const edges: any[] = [];
  let dotCount = 0;

  const upsert = (rawId: any, label?: any) => {
    const id = rawId.trim();
    if (id === '[*]') {
      const dotId = `__dot_${++dotCount}`;
      nodes.set(dotId, { id: dotId, label: '', shape: 'dot' });
      return dotId;
    }
    if (!nodes.has(id)) nodes.set(id, { id, label: label || id, shape: 'round' });
    else if (label) nodes.get(id).label = label;
    return id;
  };

  for (let i = 1; i < lines.length; i++) {
    const line = lines[i].replace(/%%.*$/, '').trim();
    if (!line || line === '{' || line === '}') continue;
    const def = line.match(/^state\s+"([^"]+)"\s+as\s+([A-Za-z0-9_.-]+)$/i);
    if (def) { upsert(def[2], def[1]); continue; }
    const tr = line.match(/^(\[\*\]|[A-Za-z0-9_.-]+)\s*-->\s*(\[\*\]|[A-Za-z0-9_.-]+)(?:\s*:\s*(.+))?$/);
    if (tr) {
      const from = upsert(tr[1]);
      const to = upsert(tr[2]);
      edges.push({ from, to, label: (tr[3] || '').trim(), style: 'solid', arrow: true });
    }
  }
  return layoutAndRenderGraph({ nodes, edges, direction: 'TD' });
}

function renderMermaidPie(lines) {
  let title = '';
  const slices: any[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/%%.*$/, '').trim();
    if (!line) continue;
    const tm = line.match(/^(?:pie\s+(?:showData\s+)?)?title\s+(.+)$/i);
    if (tm) { title = tm[1].trim(); continue; }
    const sm = line.match(/^"([^"]+)"\s*:\s*([0-9]+(?:\.[0-9]+)?)$/);
    if (sm) slices.push({ label: sm[1], value: Number(sm[2]) });
  }
  const total = slices.reduce((s, x) => s + x.value, 0);
  if (!slices.length || total <= 0) return null;

  const palette = ['#1f7a5c', '#3ea683', '#68c4a3', '#2e6f95', '#5c9ec4', '#d99a3a', '#c96f53', '#7c6fb0'];
  const cx = 135, cy = title ? 156 : 132, r = 92;
  const legendX = 264;
  const maxLegendW = Math.max(120, ...slices.map(s => measureTextPx(`${s.label} (${Math.round((s.value / total) * 100)}%)`, 12.5)));
  const totalW = Math.ceil(legendX + maxLegendW + 32);
  const totalH = Math.ceil(Math.max(cy + r + 28, (title ? 58 : 34) + slices.length * 26 + 24));

  const parts = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${totalW} ${totalH}" width="${totalW}" height="${totalH}" font-family="-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'PingFang SC','Microsoft YaHei',sans-serif">`,
    `<rect x="0" y="0" width="${totalW}" height="${totalH}" rx="12" fill="#f7fbf9"/>`,
  ];
  if (title) {
    parts.push(`<text x="${totalW / 2}" y="28" text-anchor="middle" font-size="14.5" font-weight="650" fill="#132620">${escXml(title)}</text>`);
  }

  let angle = -Math.PI / 2;
  slices.forEach((s, idx) => {
    const frac = s.value / total;
    const sweep = frac * Math.PI * 2;
    const color = palette[idx % palette.length];
    if (slices.length === 1 || frac >= 0.9999) {
      parts.push(`<circle cx="${cx}" cy="${cy}" r="${r}" fill="${color}" stroke="#f7fbf9" stroke-width="2"/>`);
    } else {
      const x1 = cx + r * Math.cos(angle), y1 = cy + r * Math.sin(angle);
      const x2 = cx + r * Math.cos(angle + sweep), y2 = cy + r * Math.sin(angle + sweep);
      const large = sweep > Math.PI ? 1 : 0;
      parts.push(`<path d="M ${cx} ${cy} L ${x1.toFixed(2)} ${y1.toFixed(2)} A ${r} ${r} 0 ${large} 1 ${x2.toFixed(2)} ${y2.toFixed(2)} Z" fill="${color}" stroke="#f7fbf9" stroke-width="2"/>`);
    }
    const pct = Math.round(frac * 100);
    if (pct >= 7) {
      const mid = angle + sweep / 2;
      parts.push(`<text x="${(cx + r * 0.62 * Math.cos(mid)).toFixed(1)}" y="${(cy + r * 0.62 * Math.sin(mid) + 4).toFixed(1)}" text-anchor="middle" font-size="11.5" font-weight="650" fill="#ffffff">${pct}%</text>`);
    }
    const ly = (title ? 62 : 40) + idx * 26;
    parts.push(`<rect x="${legendX}" y="${ly - 10}" width="12" height="12" rx="3" fill="${color}"/>`);
    parts.push(`<text x="${legendX + 18}" y="${ly}" font-size="12.5" fill="#1c3028">${escXml(s.label)} (${pct}%)</text>`);
    angle += sweep;
  });

  parts.push('</svg>');
  return parts.join('');
}

export function renderMermaidToSvg(code) {
  const raw = String(code ?? '').replace(/\r\n/g, '\n').trim();
  if (!raw) return null;
  const lines = raw.split('\n').map(l => l.trim()).filter(Boolean);
  if (!lines.length) return null;
  const first = lines[0];
  try {
    if (/^(?:flowchart|graph)\b/i.test(first)) return renderMermaidFlowchart(lines);
    if (/^sequenceDiagram\b/i.test(first)) return renderMermaidSequence(lines);
    if (/^stateDiagram(?:-v2)?\b/i.test(first)) return renderMermaidState(lines);
    if (/^pie\b/i.test(first)) return renderMermaidPie(lines);
  } catch {
    return null;
  }
  return null;
}
