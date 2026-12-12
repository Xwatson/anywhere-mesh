import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { stripTypeScriptTypes } from 'node:module';

const indexHtml = readFileSync(new URL('../ui/index.html', import.meta.url), 'utf8');
const styleCss = readFileSync(new URL('../ui/style.css', import.meta.url), 'utf8');
const appSrc = stripTypeScriptTypes(readFileSync(new URL('../ui/app.ts', import.meta.url), 'utf8'));

class FakeClassList {
  el: any;
  set: Set<string>;
  constructor(el: any) {
    this.el = el;
    this.set = new Set();
  }
  syncFrom(str: any) {
    this.set = new Set(String(str || '').split(/\s+/).filter(Boolean));
  }
  add(...names: any[]) { names.forEach(n => n && this.set.add(n)); this.el._className = [...this.set].join(' '); }
  remove(...names: any[]) { names.forEach(n => n && this.set.delete(n)); this.el._className = [...this.set].join(' '); }
  contains(name: string) { return this.set.has(name); }
  toggle(name: string, force?: boolean) {
    const next = force === undefined ? !this.set.has(name) : Boolean(force);
    if (next) this.add(name); else this.remove(name);
    return next;
  }
}

class FakeElement {
  [key: string]: any;
  tagName: string;
  localName: string;
  id: string;
  _className: string;
  classList: FakeClassList;
  dataset: Record<string, any>;
  attributes: Record<string, string>;
  children: any[];
  parentNode: any;
  hidden: boolean;
  value: string;
  title: string;
  type: string;
  maxLength: number;
  _text: string;
  listeners: Map<string, any[]>;
  focused: boolean;
  selectedAll: boolean;
  rect: { left: number; top: number; right: number; bottom: number; width: number; height: number };
  styleProps: Map<string, string>;
  style: { setProperty: (k: string, v: any) => any; getPropertyValue: (k: string) => string };
  _ownerDoc: any = null;
  open = false;

  constructor(tag: string, id = '') {
    this.tagName = tag.toUpperCase();
    this.localName = tag.toLowerCase();
    this.id = id;
    this._className = '';
    this.classList = new FakeClassList(this);
    this.dataset = {};
    this.attributes = {};
    this.children = [];
    this.parentNode = null;
    this.hidden = false;
    this.value = '';
    this.title = '';
    this.type = '';
    this.maxLength = -1;
    this._text = '';
    this.listeners = new Map();
    this.focused = false;
    this.selectedAll = false;
    this.rect = { left: 0, top: 0, right: 252, bottom: 600, width: 252, height: 600 };
    this.styleProps = new Map();
    this.style = {
      setProperty: (k, v) => this.styleProps.set(k, String(v)),
      getPropertyValue: k => this.styleProps.get(k) || '',
    };
  }
  get className() { return this._className; }
  set className(v) { this._className = String(v || ''); this.classList.syncFrom(this._className); }
  get isConnected() { return Boolean(this.parentNode) || this.tagName === 'HTML' || this.tagName === 'BODY'; }
  get childNodes() { return this.children; }
  closest() { return null; }
  get textContent() {
    if (this.children.length) return this.children.map(c => (typeof c === 'string' ? c : c.textContent)).join('');
    return this._text;
  }
  set textContent(v) { this._text = String(v ?? ''); this.children = []; }
  setAttribute(k, v) { this.attributes[k] = String(v); }
  getAttribute(k) { return this.attributes[k] ?? null; }
  getBoundingClientRect() { return { ...this.rect }; }
  setPointerCapture() {}
  focus() { this.focused = true; if (this._ownerDoc) this._ownerDoc.activeElement = this; }
  select() { this.selectedAll = true; }
  addEventListener(type: string, fn: any) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type)!.push(fn);
  }
  removeEventListener(type: string, fn: any) {
    const arr = this.listeners.get(type);
    if (!arr) return;
    const idx = arr.indexOf(fn);
    if (idx >= 0) arr.splice(idx, 1);
  }
  dispatch(type: string, event: Record<string, any> = {}) {
    const ev: Record<string, any> = {
      type,
      target: this,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() { this.propagationStopped = true; },
      ...event,
    };
    const prop = this['on' + type];
    if (typeof prop === 'function') prop.call(this, ev);
    for (const fn of [...(this.listeners.get(type) || [])]) fn.call(this, ev);
    return ev;
  }
  append(...nodes) {
    for (const n of nodes) {
      if (n == null) continue;
      if (typeof n === 'string') { this.children.push(n); continue; }
      if (n.localName === '#fragment') {
        this.append(...n.children);
        continue;
      }
      n.parentNode = this;
      if (this._ownerDoc) n._ownerDoc = this._ownerDoc;
      this.children.push(n);
    }
  }
  replaceChildren(...nodes) {
    for (const c of this.children) if (c && typeof c === 'object') c.parentNode = null;
    this.children = [];
    this.append(...nodes);
  }
  replaceWith(node) {
    if (!this.parentNode) return;
    const siblings = this.parentNode.children;
    const idx = siblings.indexOf(this);
    if (idx < 0) return;
    node.parentNode = this.parentNode;
    node._ownerDoc = this.parentNode._ownerDoc || this._ownerDoc;
    siblings.splice(idx, 1, node);
    this.parentNode = null;
  }
  after(node) {
    if (!this.parentNode) return;
    const siblings = this.parentNode.children;
    const idx = siblings.indexOf(this);
    if (idx < 0) return;
    node.parentNode = this.parentNode;
    node._ownerDoc = this.parentNode._ownerDoc || this._ownerDoc;
    siblings.splice(idx + 1, 0, node);
  }
  remove() {
    if (!this.parentNode) return;
    const siblings = this.parentNode.children;
    const idx = siblings.indexOf(this);
    if (idx >= 0) siblings.splice(idx, 1);
    this.parentNode = null;
  }
  querySelector(selector) {
    const match = selector.match(/^button\.thread-row\[data-session="(.+)"\]$/);
    const visit = node => {
      for (const child of node.children) {
        if (!child || typeof child !== 'object') continue;
        if (match && child.localName === 'button' && child.classList.contains('thread-row') && child.dataset.session === match[1]) {
          return child;
        }
        const found = visit(child);
        if (found) return found;
      }
      return null;
    };
    return visit(this);
  }
}

function createHarness({ initialStorage = {}, viewportWidth = 1280, actionImpl }: any = {}) {
  const storage = new Map(Object.entries(initialStorage));
  const byId = new Map();
  const doc = {
    documentElement: new FakeElement('html'),
    body: new FakeElement('body'),
    activeElement: null,
    getElementById: id => byId.get(id) ?? null,
    createElement: tag => {
      const el = new FakeElement(tag);
      el._ownerDoc = doc;
      return el;
    },
    createDocumentFragment: () => {
      const el = new FakeElement('#fragment');
      el._ownerDoc = doc;
      return el;
    },
  };
  doc.documentElement._ownerDoc = doc;
  doc.body._ownerDoc = doc;

  const reg = (id, tag = 'div', parent = doc.body) => {
    const el = new FakeElement(tag, id);
    el._ownerDoc = doc;
    byId.set(id, el);
    if (parent) parent.append(el);
    return el;
  };
  const app = reg('app', 'main');
  const rail = reg('rail', 'aside', app);
  const railResizer = reg('rail-resizer', 'div', rail);
  const sessionsEl = reg('sessions', 'nav', rail);
  const crumb = new FakeElement('div');
  crumb._ownerDoc = doc;
  app.append(crumb);
  const sessionTitle = reg('session-title', 'span', crumb);
  const renameSessionBtn = reg('rename-session', 'button', app);
  const renameInput = reg('rename-input', 'input', app);
  const searchDialog = reg('search-dialog', 'dialog', app);
  searchDialog.open = false;

  const win = { innerWidth: viewportWidth };
  const calls: Record<string, any> = {
    actions: [],
    openThreads: [],
    notifications: [],
    refreshes: 0,
    renders: 0,
    fitSelects: 0,
    dockSyncs: 0,
    dialogs: [],
  };

  const startMarker = 'function maxRailWidthForViewport(';
  const endMarker = '\nfunction sidebar() {';
  const startIdx = appSrc.indexOf(startMarker);
  const endIdx = appSrc.indexOf(endMarker);
  assert.ok(startIdx > 0 && endIdx > startIdx, 'rail resize + inline rename helpers must exist before sidebar()');
  const helperBlock = appSrc.slice(startIdx, endIdx);

  const sidebarStart = appSrc.indexOf('function sidebar() {');
  const sidebarEnd = appSrc.indexOf('\nfunction searchResults() {');
  assert.ok(sidebarStart > 0 && sidebarEnd > sidebarStart, 'sidebar() block must exist');
  const sidebarBlock = appSrc.slice(sidebarStart, sidebarEnd);

  const state = {
    deviceId: 'dev-1',
    devices: [{ id: 'dev-1', name: 'MacBook', online: true }],
    projects: [{ id: 'proj-1', label: 'anywhere-mesh', deviceId: 'dev-1' }],
    sessions: [
      { id: 'sess-1', workspaceId: 'proj-1', title: '初始会话一', activeTurn: null },
      { id: 'sess-2', workspaceId: 'proj-1', title: '初始会话二', activeTurn: null },
    ],
  };

  const sandbox: Record<string, any> = {
    console,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Map,
    Set,
    Date,
    JSON,
    CSS: { escape: s => String(s) },
    setTimeout,
    clearTimeout,
    document: doc,
    window: win,
    localStorage: {
      getItem: k => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
    },
    $: id => byId.get(id) ?? null,
    element: (tag, text, cls) => {
      const el = doc.createElement(tag);
      if (cls) el.className = cls;
      if (text !== undefined) el.textContent = text;
      return el;
    },
    icon: () => doc.createElement('svg'),
    narrow: { matches: false },
    native: true,
    state,
    selected: 'sess-1',
    projectId: 'proj-1',
    tab: 'chat',
    busy: false,
    online: true,
    sidebarKey: null,
    searchKey: null,
    groups: new Map([['proj-1', true]]),
    unfolded: new Set(),
    RAIL_WIDTH_KEY: 'anywhere-rail-width',
    RAIL_DEFAULT_WIDTH: 252,
    RAIL_MIN_WIDTH: 200,
    RAIL_MAX_WIDTH: 480,
    railResizing: false,
    preferredRailWidth: 252,
    RENAME_MAX_LENGTH: 80,
    DBLCLICK_WINDOW_MS: 380,
    DBLCLICK_MAX_DISTANCE: 8,
    inlineRename: null,
    lastThreadClick: { id: null, ts: 0, x: 0, y: 0 },
    renameRequestSeq: 0,
    pendingRenameTitles: new Map(),
    sessionById: id => state.sessions.find(s => s.id === id),
    thread: () => state.sessions.find(s => s.id === sandbox.selected),
    deviceById: id => state.devices.find(d => d.id === id),
    deviceName: d => d?.name || '设备',
    isLocal: () => true,
    canUseProject: () => true,
    isRemoteAuthorized: () => false,
    queuedSecondsLeft: () => 5,
    sessionSidebarIndicator: s => (s.activeTurn ? (s.activeTurn.queued ? 'queued' : 'loading') : (s._indicator || 'idle')),
    fitAllModelSelects: () => { calls.fitSelects++; },
    scheduleBrowserDockSync: () => { calls.dockSyncs++; },
    showDialog: id => { calls.dialogs.push(id); },
    searchResults: () => {},
    message: e => e?.message || String(e),
    notify: msg => { if (msg) calls.notifications.push(msg); },
    refresh: async () => { calls.refreshes++; },
    render: () => {
      calls.renders++;
      sandbox.sidebar();
    },
    openThread: id => {
      calls.openThreads.push(id);
      sandbox.selected = id;
      // Simulate real openThread rebuilding sidebar immediately on first click
      sandbox.sidebar();
    },
    action: async (method, payload) => {
      calls.actions.push({ method, payload });
      if (actionImpl) return actionImpl(method, payload);
      return { id: payload.sessionId, title: payload.title };
    },
  };

  vm.createContext(sandbox);
  vm.runInContext(`${helperBlock}\n${sidebarBlock}`, sandbox);
  return { sandbox, doc, win, storage, calls, els: { app, rail, railResizer, sessionsEl, sessionTitle, renameSessionBtn, renameInput } };
}

test('index.html and style.css include rail-resizer handle and inline rename styles', () => {
  assert.match(indexHtml, /<aside id="rail"[\s\S]*<div id="rail-resizer" class="rail-resizer" role="separator" aria-orientation="vertical"/);
  assert.match(styleCss, /\.rail-resizer\s*\{[^}]*cursor:\s*col-resize/);
  assert.match(styleCss, /body\.resizing-rail,\s*body\.resizing-rail \*\s*\{[^}]*cursor:\s*col-resize !important/);
  assert.match(styleCss, /@media \(max-width: 720px\)[\s\S]*#rail-resizer\s*\{\s*display:\s*none;\s*\}/);
  assert.match(styleCss, /\.thread-row\.editing\s*\{/);
  assert.match(styleCss, /\.inline-rename-input\s*\{/);
  assert.match(styleCss, /#session-title\.editable\s*\{/);
  assert.match(styleCss, /\.topbar-rename-input\s*\{/);
});

test('rail resizer clamps widths, persists drags, resets on double-click, and adapts to viewport resize without losing preference', () => {
  const { sandbox, doc, win, storage, calls, els } = createHarness({
    initialStorage: { 'anywhere-rail-width': '340' },
    viewportWidth: 1280,
  });

  sandbox.initRailResizer();
  assert.equal(doc.documentElement.style.getPropertyValue('--rail-width'), '340px');
  assert.equal(els.railResizer.getAttribute('aria-valuenow'), '340');
  assert.equal(els.railResizer.getAttribute('aria-valuemax'), '480');

  // Drag wider from 340px by +80px -> 420px
  els.rail.rect.width = 340;
  els.railResizer.dispatch('pointerdown', { button: 0, clientX: 340, pointerId: 1 });
  assert.equal(sandbox.railResizing, true);
  assert.equal(els.railResizer.classList.contains('dragging'), true);
  assert.equal(doc.body.classList.contains('resizing-rail'), true);

  els.railResizer.dispatch('pointermove', { clientX: 420 });
  assert.equal(doc.documentElement.style.getPropertyValue('--rail-width'), '420px');

  // Drag beyond max (480px) -> clamped to 480px
  els.railResizer.dispatch('pointermove', { clientX: 700 });
  assert.equal(doc.documentElement.style.getPropertyValue('--rail-width'), '480px');

  els.railResizer.dispatch('pointerup', { clientX: 700 });
  assert.equal(sandbox.railResizing, false);
  assert.equal(els.railResizer.classList.contains('dragging'), false);
  assert.equal(doc.body.classList.contains('resizing-rail'), false);
  assert.equal(storage.get('anywhere-rail-width'), '480');
  assert.ok(calls.dockSyncs >= 2);
  assert.ok(calls.fitSelects >= 1);

  // Narrow viewport clamps visual width without overwriting saved preference (480)
  win.innerWidth = 760;
  sandbox.syncRailWidthToViewport();
  assert.equal(doc.documentElement.style.getPropertyValue('--rail-width'), '342px');
  assert.equal(storage.get('anywhere-rail-width'), '480');

  // Widening viewport restores preferred width (480)
  win.innerWidth = 1440;
  sandbox.syncRailWidthToViewport();
  assert.equal(doc.documentElement.style.getPropertyValue('--rail-width'), '480px');

  // Keyboard resize
  els.railResizer.dispatch('keydown', { key: 'ArrowLeft', shiftKey: true });
  assert.equal(doc.documentElement.style.getPropertyValue('--rail-width'), '432px');
  assert.equal(storage.get('anywhere-rail-width'), '432');

  // Double-click resets to default (252px)
  els.railResizer.dispatch('dblclick');
  assert.equal(doc.documentElement.style.getPropertyValue('--rail-width'), '252px');
  assert.equal(storage.get('anywhere-rail-width'), '252');
});

test('double-clicking an unselected sidebar session still enters inline rename even after first click rebuilds DOM', async () => {
  const { sandbox, els, calls } = createHarness();
  sandbox.sidebar();

  const row2Before = els.sessionsEl.querySelector('button.thread-row[data-session="sess-2"]');
  assert.ok(row2Before);

  // First click selects sess-2 and rebuilds sidebar DOM
  row2Before.dispatch('click', { detail: 1, clientX: 80, clientY: 120 });
  assert.equal(sandbox.selected, 'sess-2');
  const row2After = els.sessionsEl.querySelector('button.thread-row[data-session="sess-2"]');
  assert.ok(row2After && row2After !== row2Before, 'first click rebuilt the sidebar row node');

  // Second click within window enters inline rename instead of re-opening thread
  row2After.dispatch('click', { detail: 1, clientX: 81, clientY: 120 });
  assert.ok(sandbox.inlineRename, 'should enter inline rename on second click');
  assert.equal((sandbox.inlineRename as any).sessionId, 'sess-2');
  assert.equal((sandbox.inlineRename as any).source, 'sidebar');
  assert.equal((sandbox.inlineRename as any).input.focused, true);
  assert.equal((sandbox.inlineRename as any).input.selectedAll, true);
  assert.equal(calls.openThreads.length, 1);

  // Background sidebar() poll while editing must NOT destroy the active input
  const activeInput = (sandbox.inlineRename as any).input;
  sandbox.sidebarKey = '';
  sandbox.sidebar();
  assert.equal((sandbox.inlineRename as any).input, activeInput);
  assert.equal(activeInput.isConnected, true);

  // IME composition Enter/Escape must be ignored
  activeInput.value = '新标题草稿';
  activeInput.dispatch('compositionstart');
  activeInput.dispatch('keydown', { key: 'Enter', isComposing: true });
  assert.ok(sandbox.inlineRename, 'IME Enter must not commit');
  activeInput.dispatch('keydown', { key: 'Escape', isComposing: true });
  assert.ok(sandbox.inlineRename, 'IME Escape must not cancel');
  activeInput.dispatch('compositionend');

  // Real Enter commits rename optimistically and calls renameSession action
  activeInput.value = '  架构设计评审  ';
  activeInput.dispatch('keydown', { key: 'Enter', isComposing: false });
  assert.equal(sandbox.inlineRename, null);
  assert.equal(sandbox.state.sessions.find(s => s.id === 'sess-2').title, '架构设计评审');
  assert.equal(els.sessionTitle.textContent, '架构设计评审');

  await new Promise(r => setTimeout(r, 10));
  assert.equal(calls.actions.length, 1);
  assert.equal(calls.actions[0].method, 'renameSession');
  assert.equal(calls.actions[0].payload.sessionId, 'sess-2');
  assert.equal(calls.actions[0].payload.title, '架构设计评审');
});

test('inline rename Escape cancels, blank input cancels silently, blur preserves sibling DOM nodes, and failed request rolls back', async () => {
  let failRename = false;
  const { sandbox, els, calls } = createHarness({
    actionImpl: async (method, payload) => {
      if (failRename) throw new Error('NETWORK_DOWN');
      return { id: payload.sessionId, title: payload.title };
    },
  });
  sandbox.sidebar();

  // Keyboard click (detail === 0) must not trigger double-click rename; F2 triggers rename
  const row1 = els.sessionsEl.querySelector('button.thread-row[data-session="sess-1"]');
  row1.dispatch('click', { detail: 0, clientX: 0, clientY: 0 });
  row1.dispatch('click', { detail: 0, clientX: 0, clientY: 0 });
  assert.equal(sandbox.inlineRename, null);

  row1.dispatch('keydown', { key: 'F2' });
  assert.equal((sandbox.inlineRename as any)?.sessionId, 'sess-1');
  (sandbox.inlineRename as any).input.value = '临时修改';
  (sandbox.inlineRename as any).input.dispatch('keydown', { key: 'Escape' });
  assert.equal(sandbox.inlineRename, null);
  assert.equal(sandbox.state.sessions[0].title, '初始会话一');
  assert.equal(calls.actions.length, 0);

  // Blank value on blur cancels without network call, and does NOT replace sibling row2 synchronously
  sandbox.startInlineRename('sess-1', 'sidebar');
  const siblingBeforeBlur = els.sessionsEl.querySelector('button.thread-row[data-session="sess-2"]');
  (sandbox.inlineRename as any).input.value = '    ';
  (sandbox.inlineRename as any).input.dispatch('blur');
  assert.equal(sandbox.inlineRename, null);
  assert.equal(els.sessionsEl.querySelector('button.thread-row[data-session="sess-2"]'), siblingBeforeBlur);
  assert.equal(calls.actions.length, 0);

  // Topbar inline rename + server failure rollback + stale poll protection
  failRename = true;
  sandbox.startInlineRename('sess-1', 'topbar');
  assert.equal(els.sessionTitle.hidden, true);
  (sandbox.inlineRename as any).input.value = '将失败的新标题';
  (sandbox.inlineRename as any).input.dispatch('keydown', { key: 'Enter' });

  // Immediately optimistic
  assert.equal(sandbox.state.sessions[0].title, '将失败的新标题');
  // Simulate stale poll arriving while request in flight
  const staleSessions = [{ id: 'sess-1', title: '初始会话一' }];
  sandbox.applyPendingRenameTitles(staleSessions);
  assert.equal(staleSessions[0].title, '将失败的新标题');

  await new Promise(r => setTimeout(r, 10));
  // Rolled back after failure and notified user
  assert.equal(sandbox.state.sessions[0].title, '初始会话一');
  assert.equal(els.sessionTitle.hidden, false);
  assert.equal(calls.notifications.at(-1), 'NETWORK_DOWN');
});

test('Phase 5 UI includes frameless 36px titlebar, Orca shell-frame card tokens, theme switcher, and unified 3-tab right tool dock', () => {
  assert.match(indexHtml, /id="window-titlebar"/);
  assert.match(indexHtml, /id="win-minimize"/);
  assert.match(indexHtml, /id="win-maximize"/);
  assert.match(indexHtml, /id="win-close"/);
  assert.match(indexHtml, /id="titlebar-theme-btn"/);
  assert.match(indexHtml, /id="tool-dock-toggle"/);
  assert.match(indexHtml, /id="dock-tab-browser"/);
  assert.match(indexHtml, /id="dock-tab-plugins"/);
  assert.match(indexHtml, /id="dock-tab-memory"/);
  assert.match(indexHtml, /id="dock-panel-browser"/);
  assert.match(indexHtml, /id="dock-panel-plugins"/);
  assert.match(indexHtml, /id="dock-panel-memory"/);

  assert.match(styleCss, /--shell-frame:/);
  assert.match(styleCss, /--shell-card-radius:/);
  assert.match(styleCss, /--titlebar-height:\s*36px/);
  assert.match(styleCss, /\.window-titlebar\b/);
  assert.match(styleCss, /-webkit-app-region:\s*drag/);
  assert.match(styleCss, /\[data-theme="dark"\]/);
  assert.match(styleCss, /\.dock-tabs-bar\b/);
  assert.match(styleCss, /\.thread-engine-pill\b/);

  assert.match(appSrc, /windowControl/);
  assert.match(appSrc, /applyWindowState/);
  assert.match(appSrc, /setToolDockTab/);
  assert.match(appSrc, /renderDockContextCard/);
  assert.match(appSrc, /renderDockPluginsPanel/);
  assert.match(appSrc, /loadDockMemoryPanel/);
  assert.match(appSrc, /initThemeControls/);
});

