// Run against the compiled Web UI in a temporary Chrome profile with a loopback-only fake host.
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

async function exercise() {
  const frame = document.querySelector('iframe');
  const win = frame.contentWindow;
  const doc = frame.contentDocument;
  const $ = id => doc.getElementById(id);
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
  const assert = (ok, label) => { if (!ok) throw Error(label); };
  const until = async (ok, label) => {
    for (let i = 0; i < 100; i++) {
      if (ok()) return;
      await sleep(40);
    }
    throw Error('Timed out: ' + label + ' ' + doc.body.innerText.slice(0, 250));
  };
  const click = id => $(id).click();
  const type = (id, text) => {
    $(id).value = text;
    $(id).dispatchEvent(new win.Event('input', { bubbles: true }));
  };
  const slash = command => { type('draft', command); click('send'); };
  await until(() => $('events')?.innerText.includes('TypeScript'), 'open session');
  const view = $('timeline');
  const latest = () => doc.querySelector('[data-request-id="r3"]');
  const top = () => latest().getBoundingClientRect().top;
  assert(view.scrollTop > 0 && !doc.querySelector('[data-request-id="r2"]'), 'start on latest page');
  view.scrollTop = 0;
  const originalTop = top();
  await until(() => doc.querySelector('[data-request-id="r2"]') && !$('load-older').disabled, 'single upward scroll through folded pages');
  assert(Math.abs(top() - originalTop) <= 1, 'prepend moved the current message');
  assert(doc.querySelectorAll('#events > .turn-fold:not([open])').length === 1, 'keep tools folded');
  assert(!$('events').innerText.includes('较早的回答'), 'stop once there is enough history to scroll');
  for (const width of [320, 360, 390, 500]) {
    frame.width = width;
    await sleep(100);
    const title = $('session-title').getBoundingClientRect();
    const menu = $('session-more').getBoundingClientRect();
    assert(title.width > 40 && title.right <= menu.left + 1 && menu.width > 20, 'overlap at ' + width);
    assert(doc.querySelector('.topbar').scrollWidth <= width, 'overflow at ' + width);
  }
  click('session-more');
  const menu = $('session-more-dialog');
  assert(menu.open, 'more menu');
  menu.querySelector('[data-action="search-thread-btn"]').click();
  type('thread-search-input', 'typescript');
  await until(() => doc.querySelector('.assistant-message.thread-search-hit'), 'assistant search');
  type('thread-search-input', '较早的回答');
  await until(() => $('thread-search-count').textContent === '1 / 1', 'search before initial page');
  click('thread-search-close');
  frame.width = 1200;
  await sleep(100);
  let blob;
  const create = win.URL.createObjectURL;
  const anchor = win.HTMLAnchorElement.prototype;
  const download = anchor.click;
  win.URL.createObjectURL = input => { blob = input; return create(input); };
  anchor.click = () => {};
  click('export-session-btn');
  await until(() => blob, 'export');
  win.URL.createObjectURL = create;
  anchor.click = download;
  const markdown = await blob.text();
  assert(markdown.includes('较早的回答') && markdown.includes('用户消息') && markdown.includes('TypeScript'), 'export body');
  slash('/mcp');
  await until(() => $('dock-plugins-list').innerText.includes('Demo MCP'), 'remote MCP');
  assert($('dock-plugins-manage').hidden, 'local settings hidden');
  slash('/skills');
  type('dock-mem-key', 'private-draft');
  type('dock-skills-filter', 'review');
  assert($('dock-skills-count').textContent === '1 / 2', 'filter skills');
  slash('/files');
  click('dock-files-mode-tree');
  const row = () => doc.querySelector('#dock-files-list .dock-file-row:last-child');
  await until(() => row()?.innerText.includes('src'), 'tree');
  row().click();
  await until(() => row()?.innerText.includes('page.txt'), 'enter directory');
  row().click();
  await until(() => $('dock-preview-body').innerText.includes('第一页'), 'file preview');
  doc.querySelector('.dock-preview-pager button:last-child').click();
  await until(() => $('dock-preview-body').innerText.includes('第二页'), 'next page');
  click('dock-preview-close');
  click('tool-dock-toggle');
  type('draft', '保留的草稿');
  click('new-chat');
  await until(() => !$('draft').value, 'new session');
  const transfer = new win.DataTransfer();
  transfer.items.add(new win.File(['hello'], 'fixture.txt', { type: 'text/plain' }));
  $('file-input').files = transfer.files;
  $('file-input').dispatchEvent(new win.Event('change'));
  assert($('pending-attachments').textContent.includes('fixture.txt'), 'stage file');
  type('draft', '账号甲的消息');
  assert(!$('send').disabled, 'send enabled');
  click('send');
  await until(() => !$('draft').value, 'create started');
  doc.querySelector('.thread-row').click();
  await sleep(850);
  assert($('draft').value === '保留的草稿', 'failed creation changed another session');
  assert($('pending-attachments').hidden, 'attachment moved to wrong session');
  click('new-chat');
  assert($('draft').value === '账号甲的消息', 'restore failed draft');
  assert($('pending-attachments').textContent.includes('fixture.txt'), 'restore attachment');
  doc.querySelector('.att-chip-del').click();
  type('draft', '');
  const recall = () => $('draft').dispatchEvent(new win.KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
  recall();
  assert($('draft').value === '账号甲的消息', 'same account recall');
  click('send');
  await until(() => !$('draft').value, 'retry started');
  doc.querySelector('.thread-row').click();
  await until(() => doc.querySelector('.thread-row[data-session="created"]'), 'delayed creation completed');
  const delivery = await (await fetch('/delivered')).json();
  assert(delivery.session === 'created' && delivery.text === '账号甲的消息', 'sent to wrong session');
  assert($('draft').value === '保留的草稿' && $('session-title').textContent.includes('窄屏'), 'creation stole focus');
  click('account-menu');
  click('logout');
  await until(() => $('username').getBoundingClientRect().width && !$('login-submit').disabled, 'logout');
  type('username', 'userB');
  type('password', 'test-only');
  click('login-submit');
  await until(() => !$('app').hidden && $('events').innerText.includes('TypeScript'), 'second login');
  await until(() => latest() && !$('load-older').disabled, 'fill short initial page');
  assert(view.scrollTop > 0 && Math.abs(view.scrollHeight - view.clientHeight - view.scrollTop) <= 1, 'initial fill stays pinned');
  click('new-chat');
  recall();
  assert(!$('draft').value && !$('dock-mem-key').value, 'account isolation');
}

const events = [
  { type: 'user_message', text: '第一条消息', requestId: 'r1' },
  { type: 'assistant_text', text: '较早的回答', id: 'first-0' },
  { type: 'turn_end', ok: true },
  { type: 'user_message', text: '用户消息\n'.repeat(36), requestId: 'r2' },
  ...Array.from({ length: 9 }, (_, i) => ({
    type: 'tool_call', id: 'tool-' + i, name: 'workspace_read_file', status: 'completed', output: 'ok',
  })),
  { type: 'assistant_text', text: '上一次回复', id: 'middle-0' },
  { type: 'turn_end', ok: true },
  { type: 'user_message', text: '最新问题\n'.repeat(36), requestId: 'r3' },
  { type: 'assistant_text', text: '使用 TypeScript 编写', id: 'last-0' },
  { type: 'turn_end', ok: true },
].map((event, i) => ({ event, seq: i + 1, ts: Date.now() }));
const session = {
  id: 'session', title: '窄屏会话标题测试与较早的对话内容', workspaceId: 'demo', deviceId: 'dev1',
  historyEpoch: 'abc', lastSeq: events.length, createdAt: Date.now(), updatedAt: Date.now(), options: { agent: 'codex' },
};
let user = { id: 1, username: 'userA' };
let attempts = 0;
let delivery = null;
let created = null;
const result = Promise.withResolvers();
const server = createServer(async (req, res) => {
  const { pathname, searchParams } = new URL(req.url, 'http://127.0.0.1');
  if (process.env.DEBUG_UI) console.log(req.method, pathname);
  if (pathname === '/errors.js') {
    res.writeHead(200, { 'Content-Type': 'text/javascript' });
    res.end('const reportErrorToTest=e=>fetch("/report",{method:"POST",body:String(e.error?.stack || e.reason?.stack || e.message)}); window.addEventListener("error",reportErrorToTest);window.addEventListener("unhandledrejection",reportErrorToTest);');
    return;
  }
  const json = (data, code = 200) => {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(data));
  };
  if (pathname === '/test') {
    res.writeHead(200, { 'Content-Type': 'text/html;charset=UTF-8' });
    res.end('<iframe width="1200" height="800" src="/"></iframe><script>window.onload=()=>(' + exercise.toString() +
      ')().then(()=>report("OK"),e=>report(e.message+" "+e.stack));function report(body){fetch("/report",{method:"POST",body})}</script>');
    return;
  }
  let body = '';
  for await (const chunk of req) body += chunk;
  if (pathname === '/report') { json({}); result.resolve(body); return; }
  if (pathname === '/api/auth/logout') { user = null; return json({}); }
  if (pathname === '/api/auth/login') { user = { id: 2, username: 'userB' }; return json({}); }
  if (pathname === '/api/state') return json({
    user, appVersion: '0.12.1', chatEngine: 'codex', engines: ['codex'],
    devices: [{ id: 'dev1', name: '远程设备', online: true }],
    projects: [{
      id: 'demo', deviceId: 'dev1', label: '示例项目', ready: true, mode: 'read',
      projectSkills: ['review', 'layout'].map(id => ({ id, name: id, path: 'skills/' + id + '/SKILL.md' })),
      plugins: { active: [{ id: 'demo', name: 'Demo MCP', status: 'ready', toolCount: 2 }], toolCount: 2 },
    }],
    sessions: created && user?.id === 1 ? [session, created] : [session],
  });
  if (pathname.endsWith('/events')) {
    const before = Number(searchParams.get('beforeSeq'));
    const after = Number(searchParams.get('afterSeq'));
    // The second account opens on a tail too short to produce a scroll event.
    const limit = user?.id === 2 && before > events.length ? 2 : 3;
    const page = before ? events.filter(e => e.seq < before).slice(-limit) : events.slice(after, after + 3);
    return json({
      sessionId: session.id, workspaceId: 'demo', historyEpoch: 'abc', events: page,
      firstSeq: page[0]?.seq ?? 0, throughSeq: page.at(-1)?.seq ?? after,
      hasMore: before ? page[0]?.seq > 1 : after + page.length < events.length,
    });
  }
  if (pathname.endsWith('/stream')) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(': ping\n\n');
    return;
  }
  if (pathname === '/api/sessions') {
    await delay(500);
    if (++attempts === 1) return json({ error: 'DEVICE_OFFLINE' }, 503);
    created = { ...session, id: 'created', title: '新会话', lastSeq: 0 };
    return json(created);
  }
  if (pathname.endsWith('/messages')) {
    delivery = { session: pathname.split('/')[3], text: JSON.parse(body).text };
    return json({});
  }
  if (pathname === '/delivered') {
    for (let i = 0; i < 50 && !delivery; i++) await delay(20);
    return json(delivery || {});
  }
  if (pathname.endsWith('/inspect')) {
    const input = JSON.parse(body);
    if (input.action === 'tree') return json({ entries: [input.path === '.'
      ? { kind: 'dir', name: 'src', path: 'src', depth: 1 }
      : { kind: 'file', name: 'page.txt', path: 'src/page.txt', depth: 1 }] });
    if (input.action === 'read') return json({
      content: input.offset === 300 ? '第二页' : '第一页', startLine: input.offset + 1,
      endLine: input.offset + 300, totalLines: 600, truncated: !input.offset,
    });
    return json({ available: false, reason: 'EXECUTE_PERMISSION_REQUIRED' });
  }
  if (pathname.startsWith('/api/')) return json({});
  const name = pathname === '/' ? 'index.html' : pathname.slice(1);
  if (!/^[\w.-]+\.(js|html|css|svg|png|webmanifest)$/.test(name)) return json({}, 404);
  const mime = { js: 'text/javascript', html: 'text/html', css: 'text/css', svg: 'image/svg+xml', png: 'image/png' };
  try {
    const file = readFileSync(new URL('../dist/ui/' + name, import.meta.url));
    res.writeHead(200, { 'Content-Type': mime[name.split('.').pop()] || 'application/json' });
    res.end(name === 'index.html' ? file.toString().replace('<head>', '<head><script src="/errors.js"></script>') : file);
  } catch { json({}, 404); }
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const profile = mkdtempSync(join(tmpdir(), 'telra-ui-'));
const chrome = spawn(process.env.CHROME_BIN || 'google-chrome', [
  '--headless', '--disable-background-networking', '--no-first-run', '--no-default-browser-check',
  '--user-data-dir=' + profile, 'http://127.0.0.1:' + server.address().port + '/test',
], { stdio: ['ignore', 'ignore', 'pipe'] });
let diagnostics = '';
chrome.stderr.on('data', chunk => { diagnostics = (diagnostics + chunk).slice(-700); });
chrome.on('error', error => result.reject(error));
chrome.on('exit', () => result.reject(Error('Chrome exited: ' + diagnostics)));
const timer = setTimeout(() => result.reject(Error('UI test timeout: ' + diagnostics)), 25000);
try {
  const message = await result.promise;
  if (message !== 'OK') throw Error(message);
  console.log('Passed: folded history pagination, narrow layouts, search, export, MCP, skills, file pagination, attachment recovery, delayed creation, account isolation');
} finally {
  clearTimeout(timer);
  if (chrome.pid && chrome.exitCode === null) {
    const exit = once(chrome, 'exit');
    chrome.kill();
    await exit;
  }
  server.closeAllConnections();
  server.close();
  rmSync(profile, { recursive: true, force: true, maxRetries: 4 });
}
