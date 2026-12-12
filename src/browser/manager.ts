import http from 'node:http';
import type { ChildProcess } from 'node:child_process';
import { fail } from '../execution/protocol.ts';
import { BROWSER_TOOL_NAMES } from '../workspace/catalog.ts';
import { buildAccessibilitySnapshot } from './accessibility.ts';
import type { AccessibilityRefInfo } from './accessibility.ts';
import { CdpSession, findBrowserBinary, httpGetJson, launchDebugBrowser } from './cdp-client.ts';
import { BrowserSettingsStore } from './settings.ts';
import type { BrowserSettings } from './settings.ts';

const MAX_IMAGE_BASE64_BYTES = 240000;
const MAX_LOGS = 100;

interface KeyCodeEntry {
  key?: string;
  code: string;
  keyCode: number;
  text?: string;
}

const KEY_CODES: Record<string, KeyCodeEntry> = {
  Enter: { code: 'Enter', keyCode: 13, text: '\r' },
  Tab: { code: 'Tab', keyCode: 9 },
  Escape: { code: 'Escape', keyCode: 27 },
  Backspace: { code: 'Backspace', keyCode: 8 },
  Delete: { code: 'Delete', keyCode: 46 },
  Space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  ArrowUp: { code: 'ArrowUp', keyCode: 38 },
  ArrowDown: { code: 'ArrowDown', keyCode: 40 },
  ArrowLeft: { code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { code: 'ArrowRight', keyCode: 39 },
  Home: { code: 'Home', keyCode: 36 },
  End: { code: 'End', keyCode: 35 },
  PageUp: { code: 'PageUp', keyCode: 33 },
  PageDown: { code: 'PageDown', keyCode: 34 },
};

function parseKeySpec(spec: unknown) {
  const parts = String(spec || '')
    .split('+')
    .map((s) => s.trim())
    .filter(Boolean);
  let modifiers = 0;
  const mainKey = parts.pop() || 'Enter';
  for (const mod of parts) {
    const lower = mod.toLowerCase();
    if (lower === 'alt' || lower === 'option') modifiers |= 1;
    else if (lower === 'control' || lower === 'ctrl') modifiers |= 2;
    else if (lower === 'meta' || lower === 'cmd' || lower === 'command') modifiers |= 4;
    else if (lower === 'shift') modifiers |= 8;
  }
  const known = KEY_CODES[mainKey];
  if (known) {
    return {
      key: known.key ?? mainKey,
      code: known.code,
      windowsVirtualKeyCode: known.keyCode,
      modifiers,
      text: modifiers === 0 ? (known.text ?? '') : '',
    };
  }
  const ch = mainKey.length === 1 ? mainKey : '';
  const upper = ch ? ch.toUpperCase() : mainKey;
  const vk = ch ? upper.charCodeAt(0) : 0;
  return {
    key: mainKey,
    code: /^[A-Z]$/.test(upper) ? `Key${upper}` : /^[0-9]$/.test(upper) ? `Digit${upper}` : mainKey,
    windowsVirtualKeyCode: vk,
    modifiers,
    text: modifiers === 0 && ch ? ch : '',
  };
}

function postLoopbackJson(urlStr: string, token: string, body: unknown, timeoutMs = 25000): Promise<any> {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const raw = JSON.stringify(body);
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: u.pathname,
        method: 'POST',
        timeout: timeoutMs,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(raw),
          Authorization: 'Bearer ' + token,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (res.statusCode && res.statusCode >= 400) {
              const err: any = Error(parsed?.error || `BUILTIN_BRIDGE_${res.statusCode}`);
              err.code = parsed?.code || parsed?.error;
              reject(err);
            } else if (parsed?.error) {
              const err: any = Error(parsed.error);
              err.code = parsed.code || parsed.error;
              reject(err);
            } else {
              resolve(parsed?.result ?? parsed);
            }
          } catch (err) {
            reject(err);
          }
        });
      },
    );
    req.on('error', reject);
    req.on('timeout', () => {
      const err: any = Error('BUILTIN_BRIDGE_TIMEOUT');
      err.code = 'BUILTIN_BRIDGE_TIMEOUT';
      req.destroy(err);
    });
    req.end(raw);
  });
}

interface BuiltinBackend {
  status(): Promise<Record<string, any>>;
  listTabs(): Promise<any[]>;
  newTab(url?: string, autoShow?: boolean): Promise<any>;
  selectTab(tabId: string, autoShow?: boolean): Promise<any>;
  closeTab(tabId: string): Promise<any>;
  show?(): Promise<any>;
  hide?(): Promise<any>;
  reset?(): Promise<any>;
  getLogs(tabId?: string, kind?: string, limit?: number): Promise<any>;
  sendCdp(tabId: string | undefined, method: string, params?: Record<string, any>, opts?: { autoShow?: boolean }): Promise<any>;
  close(): Promise<void>;
}

class ElectronBuiltinBackend implements BuiltinBackend {
  url: string;
  token: string;

  constructor({ url, token }: { url: string; token: string }) {
    this.url = url;
    this.token = token;
  }

  call(action: string, params: Record<string, any> = {}): Promise<any> {
    return postLoopbackJson(this.url, this.token, { action, params });
  }

  async status() {
    return this.call('status');
  }
  async listTabs() {
    return (await this.call('listTabs')).tabs ?? [];
  }
  async newTab(url?: string, autoShow?: boolean) {
    return this.call('newTab', { url, autoShow });
  }
  async selectTab(tabId: string, autoShow?: boolean) {
    return this.call('selectTab', { tabId, autoShow });
  }
  async closeTab(tabId: string) {
    return this.call('closeTab', { tabId });
  }
  async show() {
    return this.call('show');
  }
  async hide() {
    return this.call('hide');
  }
  async reset() {
    return this.call('reset');
  }
  async getLogs(tabId?: string, kind?: string, limit?: number) {
    return this.call('getLogs', { tabId, kind, limit });
  }
  async sendCdp(tabId: string | undefined, method: string, params: Record<string, any> = {}, { autoShow = false } = {}) {
    return this.call('cdp', { tabId, method, params, autoShow });
  }
  async close() {
    await this.hide().catch(() => {});
  }
}

interface CdpTabSession {
  cdp: CdpSession;
  consoleLogs: any[];
  networkLogs: any[];
  reqMap: Map<string, { url: string; method: string; ts: number }>;
}

class CdpHttpBackend implements BuiltinBackend {
  kind: string;
  stateDir: string | null;
  launchHeadless: boolean;
  httpEndpoint: string | null;
  browserName: string | null;
  activeTabId: string | null;
  sessions: Map<string, CdpTabSession>;
  headlessProc: ChildProcess | null;

  constructor({ kind, stateDir = null, launchHeadless = true }: { kind: string; stateDir?: string | null; launchHeadless?: boolean }) {
    this.kind = kind;
    this.stateDir = stateDir;
    this.launchHeadless = launchHeadless;
    this.httpEndpoint = null;
    this.browserName = null;
    this.activeTabId = null;
    this.sessions = new Map();
    this.headlessProc = null;
  }

  async ensureEndpoint(): Promise<string> {
    if (this.httpEndpoint) {
      try {
        const tabs = await httpGetJson(`${this.httpEndpoint}/json/list`, { timeoutMs: 2000 });
        if (Array.isArray(tabs)) return this.httpEndpoint;
      } catch {
        this.httpEndpoint = null;
      }
    }
    const launched = await launchDebugBrowser({
      stateDir: this.stateDir,
      port: 0,
      headless: true,
      profileName: 'builtin-headless-profile',
    });
    this.httpEndpoint = launched.httpEndpoint;
    this.browserName = launched.browser;
    this.headlessProc = launched.child;
    return this.httpEndpoint!;
  }

  async listTabs(): Promise<any[]> {
    const base = await this.ensureEndpoint();
    const list = await httpGetJson(`${base}/json/list`, { timeoutMs: 3000 });
    const pages = (Array.isArray(list) ? list : []).filter((t: any) => t && t.type === 'page' && t.webSocketDebuggerUrl);
    if (pages.length && (!this.activeTabId || !pages.some((p: any) => p.id === this.activeTabId))) {
      this.activeTabId = pages[0].id;
    }
    return pages.map((p: any) => ({
      id: p.id,
      title: p.title || '',
      url: p.url || '',
      wsUrl: p.webSocketDebuggerUrl,
      active: p.id === this.activeTabId,
    }));
  }

  async ensureSession(tabId?: string): Promise<{ entry: CdpTabSession; tab: any }> {
    const tabs = await this.listTabs();
    if (!tabs.length) {
      const created = await this.newTab('about:blank');
      return this.ensureSession(created.id);
    }
    const target = tabId ? tabs.find((t) => t.id === tabId) : (tabs.find((t) => t.id === this.activeTabId) ?? tabs[0]);
    if (!target) fail('BROWSER_TAB_NOT_FOUND');
    this.activeTabId = target.id;
    let entry = this.sessions.get(target.id);
    if (entry && !entry.cdp.closed) return { entry, tab: target };

    const cdp = new CdpSession(target.wsUrl);
    await cdp.connect();
    entry = { cdp, consoleLogs: [], networkLogs: [], reqMap: new Map() };
    const pushBounded = (arr: any[], item: any) => {
      arr.push(item);
      if (arr.length > MAX_LOGS) arr.splice(0, arr.length - MAX_LOGS);
    };
    const captured = entry;
    cdp.on('Runtime.consoleAPICalled', (p) => {
      const text = (p.args ?? [])
        .map((a: any) => (a.value !== undefined ? String(a.value) : a.description || a.type || ''))
        .join(' ');
      pushBounded(captured.consoleLogs, { ts: Date.now(), level: p.type || 'log', text: text.slice(0, 600) });
    });
    cdp.on('Log.entryAdded', (p) => {
      const e = p.entry ?? {};
      pushBounded(captured.consoleLogs, { ts: Date.now(), level: e.level || 'info', text: String(e.text || '').slice(0, 600), url: e.url });
    });
    cdp.on('Runtime.exceptionThrown', (p) => {
      const ex = p.exceptionDetails ?? {};
      const text = ex.exception?.description || ex.text || 'Uncaught exception';
      pushBounded(captured.consoleLogs, { ts: Date.now(), level: 'error', text: String(text).slice(0, 600) });
    });
    cdp.on('Network.requestWillBeSent', (p) => {
      if (p.requestId) {
        captured.reqMap.set(p.requestId, { url: p.request?.url || '', method: p.request?.method || 'GET', ts: Date.now() });
      }
    });
    cdp.on('Network.responseReceived', (p) => {
      const req = captured.reqMap.get(p.requestId);
      const status = p.response?.status ?? 0;
      pushBounded(captured.networkLogs, {
        ts: Date.now(),
        method: req?.method || 'GET',
        status,
        url: String(p.response?.url || req?.url || '').slice(0, 400),
        mimeType: p.response?.mimeType || '',
        ok: status < 400,
      });
    });
    cdp.on('Network.loadingFailed', (p) => {
      const req = captured.reqMap.get(p.requestId);
      pushBounded(captured.networkLogs, {
        ts: Date.now(),
        method: req?.method || 'GET',
        status: 0,
        url: String(req?.url || '').slice(0, 400),
        error: p.errorText || 'Failed',
        ok: false,
      });
    });
    cdp.on('__close__', () => {
      if (this.sessions.get(target.id) === captured) this.sessions.delete(target.id);
    });
    await Promise.allSettled([
      cdp.send('Page.enable'),
      cdp.send('DOM.enable'),
      cdp.send('Runtime.enable'),
      cdp.send('Log.enable'),
      cdp.send('Network.enable'),
      cdp.send('Accessibility.enable'),
    ]);
    this.sessions.set(target.id, captured);
    return { entry: captured, tab: target };
  }

  async sendCdp(tabId: string | undefined, method: string, params: Record<string, any> = {}) {
    const { entry, tab } = await this.ensureSession(tabId);
    const result = await entry.cdp.send(method, params);
    return { tabId: tab.id, result };
  }

  async newTab(url = 'about:blank') {
    const base = await this.ensureEndpoint();
    const targetUrl = encodeURIComponent(url || 'about:blank');
    let created: any;
    try {
      created = await httpGetJson(`${base}/json/new?${targetUrl}`, { method: 'PUT', timeoutMs: 4000 });
    } catch {
      created = await httpGetJson(`${base}/json/new?${targetUrl}`, { method: 'GET', timeoutMs: 4000 });
    }
    if (!created?.id) fail('BROWSER_NEW_TAB_FAILED');
    this.activeTabId = created.id;
    return { id: created.id, title: created.title || '', url: created.url || url, active: true };
  }

  async selectTab(tabId: string) {
    const base = await this.ensureEndpoint();
    const tabs = await this.listTabs();
    const hit = tabs.find((t) => t.id === tabId);
    if (!hit) fail('BROWSER_TAB_NOT_FOUND');
    await httpGetJson(`${base}/json/activate/${encodeURIComponent(tabId)}`, { timeoutMs: 3000 }).catch(() => {});
    this.activeTabId = tabId;
    return { id: hit.id, title: hit.title, url: hit.url, active: true };
  }

  async closeTab(tabId: string) {
    const base = await this.ensureEndpoint();
    const entry = this.sessions.get(tabId);
    if (entry) {
      entry.cdp.close();
      this.sessions.delete(tabId);
    }
    await httpGetJson(`${base}/json/close/${encodeURIComponent(tabId)}`, { timeoutMs: 3000 }).catch(() => {});
    if (this.activeTabId === tabId) this.activeTabId = null;
    return { closed: tabId };
  }

  async getLogs(tabId?: string, kind = 'all', limit = 40) {
    const { entry, tab } = await this.ensureSession(tabId);
    const consoleLogs = kind === 'network' ? [] : entry.consoleLogs.slice(-limit);
    const networkLogs = kind === 'console' ? [] : entry.networkLogs.slice(-limit);
    return { tabId: tab.id, console: consoleLogs, network: networkLogs };
  }

  async status() {
    if (!this.httpEndpoint) {
      return { connected: false, browser: null, tabCount: 0, endpoint: null };
    }
    try {
      const tabs = await this.listTabs();
      return { connected: true, browser: this.browserName || 'Chromium', tabCount: tabs.length, endpoint: this.httpEndpoint };
    } catch {
      return { connected: false, browser: null, tabCount: 0, endpoint: null };
    }
  }

  async close() {
    for (const entry of this.sessions.values()) entry.cdp.close();
    this.sessions.clear();
    this.activeTabId = null;
    if (this.headlessProc) {
      try {
        this.headlessProc.kill('SIGKILL');
      } catch {}
      this.headlessProc = null;
      this.httpEndpoint = null;
    }
  }
}

export interface BrowserManagerOptions {
  stateDir?: string | null;
  builtinBridgeUrl?: string | null;
  builtinBridgeToken?: string | null;
  onSettingsChange?: ((next: BrowserSettings, prev: BrowserSettings) => void) | null;
  initialSettings?: Record<string, any> | null;
}

export class BrowserManager {
  stateDir: string | null;
  onSettingsChange: ((next: BrowserSettings, prev: BrowserSettings) => void) | null;
  hasElectronBuiltin: boolean;
  hasLocalChrome: boolean;
  settingsStore: BrowserSettingsStore;
  builtinBackend: BuiltinBackend | null;
  refCaches: Map<string, Map<string, AccessibilityRefInfo>>;

  constructor({
    stateDir = null,
    builtinBridgeUrl = null,
    builtinBridgeToken = null,
    onSettingsChange = null,
    initialSettings = null,
  }: BrowserManagerOptions = {}) {
    this.stateDir = stateDir;
    this.onSettingsChange = onSettingsChange;
    this.hasElectronBuiltin = Boolean(builtinBridgeUrl && builtinBridgeToken);
    this.hasLocalChrome = Boolean(findBrowserBinary());
    this.settingsStore = new BrowserSettingsStore(stateDir, {
      initial: initialSettings,
      onChange: (next, prev) => {
        if (prev?.builtin?.enabled && !next.builtin.enabled) void this.builtinBackend?.close();
        this.onSettingsChange?.(next, prev);
      },
    });
    this.builtinBackend =
      this.hasElectronBuiltin && builtinBridgeUrl && builtinBridgeToken
        ? new ElectronBuiltinBackend({ url: builtinBridgeUrl, token: builtinBridgeToken })
        : this.hasLocalChrome
          ? new CdpHttpBackend({ kind: 'builtin', stateDir, launchHeadless: true })
          : null;
    this.refCaches = new Map();
  }

  getSettings(): BrowserSettings {
    return this.settingsStore.get();
  }

  updateSettings(patch: unknown): BrowserSettings {
    return this.settingsStore.update(patch);
  }

  builtinKind(): 'electron' | 'headless-chrome' | 'none' {
    if (this.hasElectronBuiltin) return 'electron';
    if (this.hasLocalChrome) return 'headless-chrome';
    return 'none';
  }

  publicState() {
    const s = this.settingsStore.get();
    return {
      builtin: {
        enabled: s.builtin.enabled && Boolean(this.builtinBackend),
        available: Boolean(this.builtinBackend),
        kind: this.builtinKind(),
        autoShow: s.builtin.autoShow,
      },
    };
  }

  supportedTools(): string[] {
    const pub = this.publicState();
    return pub.builtin.enabled ? [...BROWSER_TOOL_NAMES] : [];
  }

  async uiStatus() {
    const settings = this.settingsStore.get();
    const builtinAvailable = Boolean(this.builtinBackend);
    const builtinRuntime =
      builtinAvailable && settings.builtin.enabled
        ? await this.builtinBackend!.status().catch(() => ({ connected: false }))
        : { connected: false, tabCount: 0 };
    return {
      settings,
      builtin: {
        available: builtinAvailable,
        kind: this.builtinKind(),
        ...builtinRuntime,
      },
      chromeInstalled: Boolean(findBrowserBinary()),
    };
  }

  async showBuiltinWindow() {
    if (!this.hasElectronBuiltin || !this.builtinBackend?.show) fail('BUILTIN_WINDOW_UNAVAILABLE');
    return this.builtinBackend.show();
  }

  async hideBuiltinWindow() {
    if (!this.hasElectronBuiltin || !this.builtinBackend?.hide) fail('BUILTIN_WINDOW_UNAVAILABLE');
    return this.builtinBackend.hide();
  }

  async resetBuiltinBrowser() {
    if (!this.builtinBackend) fail('BUILTIN_WINDOW_UNAVAILABLE');
    for (const k of [...this.refCaches.keys()]) if (k.startsWith('builtin:')) this.refCaches.delete(k);
    if (this.hasElectronBuiltin && this.builtinBackend.reset) return this.builtinBackend.reset();
    await this.builtinBackend.close();
    return { ok: true };
  }

  resolveTarget(requestedTarget?: string): { target: 'builtin'; settings: BrowserSettings } {
    const s = this.settingsStore.get();
    const builtinOn = s.builtin.enabled && Boolean(this.builtinBackend);
    if (requestedTarget !== undefined && requestedTarget !== 'builtin') fail('INVALID_BROWSER_TARGET');
    if (!builtinOn) fail('BROWSER_DISABLED');
    return { target: 'builtin', settings: s };
  }

  async resolveElementBox(
    backend: BuiltinBackend,
    target: string,
    tabId: string | undefined,
    { ref, selector }: { ref?: string; selector?: string },
    autoShow: boolean,
  ): Promise<{ objectId: string; box: any }> {
    const send = (method: string, params: Record<string, any>) => backend.sendCdp(tabId, method, params, { autoShow });
    let objectId: string | null = null;
    if (ref) {
      const cache = this.refCaches.get(`${target}:${tabId}`);
      const info = cache?.get(ref);
      if (!info?.backendDOMNodeId) fail('BROWSER_REF_NOT_FOUND');
      await send('DOM.scrollIntoViewIfNeeded', { backendNodeId: info.backendDOMNodeId }).catch(() => {});
      const resolved = await send('DOM.resolveNode', { backendNodeId: info.backendDOMNodeId });
      objectId = resolved.result?.object?.objectId;
    } else if (selector) {
      const evalRes = await send('Runtime.evaluate', {
        expression: `(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (el) el.scrollIntoView({ block: 'center', inline: 'center' }); return el; })()`,
        returnByValue: false,
      });
      objectId = evalRes.result?.result?.objectId;
    }
    if (!objectId) fail('BROWSER_ELEMENT_NOT_FOUND');
    const boxRes = await send('Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: `function() {
        const r = this.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2, width: r.width, height: r.height, left: r.left, top: r.top };
      }`,
      returnByValue: true,
    });
    const box = boxRes.result?.result?.value;
    return { objectId, box };
  }

  async execute(tool: string, args: Record<string, any> = {}): Promise<Record<string, any>> {
    if (tool === 'browser_status') {
      const pub = this.publicState();
      const details = {
        builtin: pub.builtin.enabled
          ? { ...pub.builtin, ...(await this.builtinBackend!.status().catch(() => ({ connected: false }))) }
          : pub.builtin,
      };
      return {
        version: 1,
        ok: true,
        calls: 1,
        response: { content: [{ type: 'text', text: JSON.stringify(details, null, 2) }] },
      };
    }

    const { target, settings } = this.resolveTarget(args.target);
    const backend = this.builtinBackend!;
    const autoShow = Boolean(settings.builtin.autoShow);

    if (tool === 'browser_tabs') {
      const tabs = await backend.listTabs();
      return {
        version: 1,
        ok: true,
        calls: 1,
        response: {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                { target, tabs: tabs.map(({ id, title, url, active }) => ({ id, title, url, active })) },
                null,
                2,
              ),
            },
          ],
        },
      };
    }

    if (tool === 'browser_tab_action') {
      let result: any;
      if (args.action === 'new') result = await backend.newTab(args.url || 'about:blank', autoShow);
      else if (args.action === 'select') result = await backend.selectTab(args.tabId, autoShow);
      else if (args.action === 'close') {
        result = await backend.closeTab(args.tabId);
        this.refCaches.delete(`${target}:${args.tabId}`);
      } else fail('INVALID_FIELDS');
      return {
        version: 1,
        ok: true,
        committed: true,
        calls: 1,
        response: { content: [{ type: 'text', text: JSON.stringify({ target, ...result }, null, 2) }] },
      };
    }

    if (tool === 'browser_logs') {
      const logs = await backend.getLogs(args.tabId, args.kind ?? 'all', args.limit ?? 40);
      return {
        version: 1,
        ok: true,
        calls: 1,
        response: { content: [{ type: 'text', text: JSON.stringify({ target, ...logs }, null, 2) }] },
      };
    }

    const cdp = (method: string, params: Record<string, any> = {}, showNow = false) =>
      backend.sendCdp(args.tabId, method, params, { autoShow: showNow });

    if (tool === 'browser_navigate') {
      const action = args.action ?? 'goto';
      let tabId = args.tabId;
      if (action === 'goto') {
        const nav = await cdp('Page.navigate', { url: args.url }, autoShow);
        tabId = nav.tabId;
        if (nav.result?.errorText) {
          return {
            version: 1,
            ok: false,
            committed: true,
            error: 'NAVIGATION_FAILED',
            response: { isError: true, content: [{ type: 'text', text: `Navigation failed: ${nav.result.errorText}` }] },
          };
        }
      } else if (action === 'reload') {
        tabId = (await cdp('Page.reload', {}, autoShow)).tabId;
      } else if (action === 'back' || action === 'forward') {
        const hist = await cdp('Page.getNavigationHistory', {}, autoShow);
        tabId = hist.tabId;
        const idx = hist.result?.currentIndex ?? 0;
        const entries = hist.result?.entries ?? [];
        const nextIdx = action === 'back' ? idx - 1 : idx + 1;
        if (nextIdx >= 0 && nextIdx < entries.length) {
          await backend.sendCdp(tabId, 'Page.navigateToHistoryEntry', { entryId: entries[nextIdx].id }, { autoShow });
        }
      }
      const wantState = args.waitUntil === 'domcontentloaded' ? ['interactive', 'complete'] : ['complete'];
      const deadline = Date.now() + 10000;
      let pageMeta = { url: args.url || '', title: '' };
      while (Date.now() < deadline) {
        try {
          const check = await backend.sendCdp(tabId, 'Runtime.evaluate', {
            expression: '({ readyState: document.readyState, url: location.href, title: document.title })',
            returnByValue: true,
          });
          const v = check.result?.result?.value;
          if (v) {
            pageMeta = { url: v.url, title: v.title };
            if (wantState.includes(v.readyState)) break;
          }
        } catch {}
        await new Promise((r) => setTimeout(r, 150));
      }
      this.refCaches.delete(`${target}:${tabId}`);
      return {
        version: 1,
        ok: true,
        committed: true,
        calls: 1,
        response: { content: [{ type: 'text', text: JSON.stringify({ target, tabId, action, ...pageMeta }, null, 2) }] },
      };
    }

    if (tool === 'browser_snapshot') {
      const metaRes = await cdp('Runtime.evaluate', {
        expression: '({ url: location.href, title: document.title })',
        returnByValue: true,
      });
      const tabId = metaRes.tabId;
      const meta = metaRes.result?.result?.value ?? { url: '', title: '' };
      const axRes = await backend.sendCdp(tabId, 'Accessibility.getFullAXTree', {});
      const snap = buildAccessibilitySnapshot(axRes.result?.nodes ?? [], {
        maxNodes: args.maxNodes ?? 300,
        url: meta.url,
        title: meta.title,
      });
      this.refCaches.set(`${target}:${tabId}`, snap.refMap);
      return {
        version: 1,
        ok: true,
        calls: 1,
        response: { content: [{ type: 'text', text: `[target=${target} tabId=${tabId} nodes=${snap.nodeCount}]\n${snap.text}` }] },
      };
    }

    if (tool === 'browser_screenshot') {
      const metaRes = await cdp('Runtime.evaluate', {
        expression: '({ url: location.href, title: document.title })',
        returnByValue: true,
      });
      const tabId = metaRes.tabId;
      const meta = metaRes.result?.result?.value ?? { url: '', title: '' };
      let clip: Record<string, number> | undefined;
      if (args.selector) {
        const { box } = await this.resolveElementBox(backend, target, tabId, { selector: args.selector }, false);
        if (box && box.width > 0 && box.height > 0) {
          clip = { x: Math.max(0, box.left), y: Math.max(0, box.top), width: box.width, height: box.height, scale: 1 };
        }
      }
      let data = '';
      for (const quality of [75, 55, 38, 25]) {
        const shot = await backend.sendCdp(tabId, 'Page.captureScreenshot', {
          format: 'jpeg',
          quality,
          ...(args.fullPage && !clip ? { captureBeyondViewport: true } : {}),
          ...(clip ? { clip } : {}),
        });
        data = shot.result?.data || '';
        if (data.length <= MAX_IMAGE_BASE64_BYTES) break;
      }
      if (!data) fail('SCREENSHOT_FAILED');
      if (data.length > MAX_IMAGE_BASE64_BYTES) {
        // Fallback to viewport-only low-quality screenshot if fullPage exceeded frame budget
        const shot = await backend.sendCdp(tabId, 'Page.captureScreenshot', { format: 'jpeg', quality: 35 });
        data = shot.result?.data || '';
      }
      const approxKb = Math.round((data.length * 3) / 4 / 1024);
      return {
        version: 1,
        ok: true,
        calls: 1,
        response: {
          content: [
            { type: 'image', data, mimeType: 'image/jpeg' },
            {
              type: 'text',
              text: `Screenshot captured (${target}, tabId=${tabId}, ~${approxKb} KB): ${meta.title || '(untitled)'} (${meta.url})`,
            },
          ],
        },
      };
    }

    if (tool === 'browser_click') {
      const init = await cdp('Runtime.evaluate', { expression: '1', returnByValue: true }, autoShow);
      const tabId = init.tabId;
      let cx = args.x;
      let cy = args.y;
      if (args.ref || args.selector) {
        const { box } = await this.resolveElementBox(backend, target, tabId, { ref: args.ref, selector: args.selector }, autoShow);
        if (!box || (box.width === 0 && box.height === 0)) fail('BROWSER_ELEMENT_HIDDEN');
        cx = Math.round(box.x);
        cy = Math.round(box.y);
      }
      const button = args.button ?? 'left';
      const clickCount = args.doubleClick ? 2 : 1;
      await backend.sendCdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: cx, y: cy, button: 'none' }, { autoShow });
      for (let i = 1; i <= clickCount; i++) {
        await backend.sendCdp(
          tabId,
          'Input.dispatchMouseEvent',
          { type: 'mousePressed', x: cx, y: cy, button, clickCount: i },
          { autoShow },
        );
        await backend.sendCdp(
          tabId,
          'Input.dispatchMouseEvent',
          { type: 'mouseReleased', x: cx, y: cy, button, clickCount: i },
          { autoShow },
        );
      }
      return {
        version: 1,
        ok: true,
        committed: true,
        calls: 1,
        response: {
          content: [{ type: 'text', text: JSON.stringify({ target, tabId, clicked: args.ref ?? args.selector ?? `${cx},${cy}`, x: cx, y: cy }) }],
        },
      };
    }

    if (tool === 'browser_type') {
      const init = await cdp('Runtime.evaluate', { expression: '1', returnByValue: true }, autoShow);
      const tabId = init.tabId;
      const { objectId } = await this.resolveElementBox(backend, target, tabId, { ref: args.ref, selector: args.selector }, autoShow);
      const clear = args.clear !== false;
      await backend.sendCdp(
        tabId,
        'Runtime.callFunctionOn',
        {
          objectId,
          arguments: [{ value: clear }],
          functionDeclaration: `function(shouldClear) {
          this.focus();
          if (shouldClear) {
            if ('value' in this && typeof this.value === 'string') {
              const proto = Object.getPrototypeOf(this);
              const desc = Object.getOwnPropertyDescriptor(proto, 'value') || Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
              if (desc && desc.set) desc.set.call(this, '');
              else this.value = '';
              this.dispatchEvent(new Event('input', { bubbles: true }));
            } else if (this.isContentEditable) {
              this.textContent = '';
              this.dispatchEvent(new Event('input', { bubbles: true }));
            }
          }
        }`,
          returnByValue: true,
        },
        { autoShow },
      );
      if (args.text) {
        await backend.sendCdp(tabId, 'Input.insertText', { text: args.text }, { autoShow });
      }
      if (args.submit) {
        const enter = parseKeySpec('Enter');
        await backend.sendCdp(tabId, 'Input.dispatchKeyEvent', { type: 'keyDown', ...enter }, { autoShow });
        await backend.sendCdp(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', ...enter }, { autoShow });
      }
      return {
        version: 1,
        ok: true,
        committed: true,
        calls: 1,
        response: {
          content: [{ type: 'text', text: JSON.stringify({ target, tabId, typedLength: args.text.length, cleared: clear, submitted: Boolean(args.submit) }) }],
        },
      };
    }

    if (tool === 'browser_press') {
      const spec = parseKeySpec(args.key);
      const first = await cdp('Input.dispatchKeyEvent', { type: 'keyDown', ...spec }, autoShow);
      await backend.sendCdp(first.tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', ...spec }, { autoShow });
      return {
        version: 1,
        ok: true,
        committed: true,
        calls: 1,
        response: { content: [{ type: 'text', text: JSON.stringify({ target, tabId: first.tabId, key: args.key }) }] },
      };
    }

    if (tool === 'browser_scroll') {
      const init = await cdp('Runtime.evaluate', { expression: '1', returnByValue: true }, autoShow);
      const tabId = init.tabId;
      if (args.ref || args.selector) {
        const { objectId } = await this.resolveElementBox(backend, target, tabId, { ref: args.ref, selector: args.selector }, autoShow);
        await backend.sendCdp(
          tabId,
          'Runtime.callFunctionOn',
          {
            objectId,
            arguments: [{ value: args.deltaX ?? 0 }, { value: args.deltaY ?? 0 }, { value: args.to ?? '' }],
            functionDeclaration: `function(dx, dy, to) {
            if (to === 'top') this.scrollTop = 0;
            else if (to === 'bottom') this.scrollTop = this.scrollHeight;
            else this.scrollBy(dx, dy);
          }`,
            returnByValue: true,
          },
          { autoShow },
        );
      } else {
        const dx = Math.round(args.deltaX ?? 0);
        const dy = Math.round(args.deltaY ?? (args.to ? 0 : 600));
        const expr =
          args.to === 'top'
            ? 'window.scrollTo(0, 0)'
            : args.to === 'bottom'
              ? 'window.scrollTo(0, document.documentElement.scrollHeight)'
              : `window.scrollBy(${dx}, ${dy})`;
        await backend.sendCdp(tabId, 'Runtime.evaluate', { expression: expr, returnByValue: true }, { autoShow });
      }
      return {
        version: 1,
        ok: true,
        committed: true,
        calls: 1,
        response: { content: [{ type: 'text', text: JSON.stringify({ target, tabId, scrolled: true }) }] },
      };
    }

    if (tool === 'browser_wait') {
      const timeoutMs = args.timeoutMs ?? 5000;
      if (!args.text && !args.selector) {
        await new Promise((r) => setTimeout(r, timeoutMs));
        return { version: 1, ok: true, calls: 1, response: { content: [{ type: 'text', text: `Waited ${timeoutMs}ms.` }] } };
      }
      const deadline = Date.now() + timeoutMs;
      let tabId = args.tabId;
      while (Date.now() < deadline) {
        const expr = args.selector
          ? `Boolean(document.querySelector(${JSON.stringify(args.selector)}))`
          : `Boolean(document.body && document.body.innerText && document.body.innerText.includes(${JSON.stringify(args.text)}))`;
        const res = await backend.sendCdp(tabId, 'Runtime.evaluate', { expression: expr, returnByValue: true });
        tabId = res.tabId;
        if (res.result?.result?.value === true) {
          return { version: 1, ok: true, calls: 1, response: { content: [{ type: 'text', text: JSON.stringify({ target, tabId, matched: true }) }] } };
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      return {
        version: 1,
        ok: false,
        error: 'BROWSER_WAIT_TIMEOUT',
        response: { isError: true, content: [{ type: 'text', text: `Timed out after ${timeoutMs}ms waiting for ${args.selector || args.text}` }] },
      };
    }

    if (tool === 'browser_eval') {
      const res = await cdp('Runtime.evaluate', { expression: args.expression, awaitPromise: true, returnByValue: true }, autoShow);
      if (res.result?.exceptionDetails) {
        const msg = res.result.exceptionDetails.exception?.description || res.result.exceptionDetails.text || 'Evaluation failed';
        return {
          version: 1,
          ok: false,
          committed: true,
          error: 'BROWSER_EVAL_ERROR',
          response: { isError: true, content: [{ type: 'text', text: String(msg).slice(0, 4000) }] },
        };
      }
      const rawVal = res.result?.result?.value;
      const out = rawVal === undefined ? 'undefined' : typeof rawVal === 'string' ? rawVal : JSON.stringify(rawVal, null, 2);
      return {
        version: 1,
        ok: true,
        committed: true,
        calls: 1,
        response: { content: [{ type: 'text', text: String(out).slice(0, 16000) }] },
      };
    }

    fail('TOOL_DENIED');
  }

  async close(): Promise<void> {
    await this.builtinBackend?.close?.();
  }
}
