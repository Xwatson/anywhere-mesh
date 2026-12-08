import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import vm from 'node:vm';
import { SessionStore } from '../../session-host/store.mjs';
import { fmtDuration, formatTokenCount, formatTurnEndFullTime, formatTurnEndTime, highlightCode, renderLive, renderThread } from '../ui/thread.js';

test('SessionStore.pageBefore loads tail 16 messages aligned on user_message and paginates backward losslessly', t => {
  const dir = mkdtempSync(join(tmpdir(), 'anywhere-paginate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new SessionStore(join(dir, 'history.sqlite'));
  t.after(() => store.close());

  const wsId = randomUUID();
  const s = store.create({ requestId: randomUUID(), workspaceId: wsId, title: 'Long thread' }, { accountId: '1', deviceId: randomUUID() });

  // Append 30 turns (60 messages + tool_call & turn_end = 150 events total)
  for (let turn = 1; turn <= 30; turn++) {
    store.append(s.id, { type: 'user_message', text: `User turn ${turn}` });
    store.append(s.id, { type: 'thinking', id: `th-${turn}`, text: `Thinking ${turn}` });
    store.append(s.id, { type: 'tool_call', id: `tc-${turn}`, name: 'workspace_read_file', input: { path: 'a.js' }, status: 'completed', output: 'ok' });
    store.append(s.id, { type: 'assistant_text', id: `msg-${turn}-0`, text: `Assistant reply ${turn}` });
    store.append(s.id, { type: 'turn_end', ok: true, durationMs: 100 });
  }

  const latest = store.session(s.id);
  assert.equal(latest.lastSeq, 150);

  // Initial tail load (like opening a session)
  const tail = store.pageBefore(s.id, latest.lastSeq + 1);
  assert.equal(tail.throughSeq, 150);
  assert.equal(tail.hasMore, true);
  // First event of tail page MUST be a user_message (turn-boundary aligned, never mid-turn)
  assert.equal(tail.events[0].event.type, 'user_message');
  const tailMsgCount = tail.events.filter(r => r.event.type === 'user_message' || r.event.type === 'assistant_text').length;
  assert.equal(tailMsgCount, 16);
  assert.equal(tail.events[0].event.text, 'User turn 23');

  // Walk backward page by page until seq 1
  let collected = [...tail.events];
  let cursor = tail.firstSeq;
  let pages = 1;
  while (cursor > 1) {
    const older = store.pageBefore(s.id, cursor);
    assert.ok(older.events.length > 0);
    assert.equal(older.events[0].event.type, 'user_message');
    assert.equal(older.events.at(-1).seq, cursor - 1);
    collected = older.events.concat(collected);
    cursor = older.firstSeq;
    pages++;
  }
  assert.equal(pages, 4);
  assert.equal(collected.length, 150);
  assert.deepEqual(collected.map(r => r.seq), Array.from({ length: 150 }, (_, i) => i + 1));
});

test('renderThread renders Markdown file:// links, web links, bold links, hr and GitHub alerts cleanly without raw URLs', () => {
  class MiniNode {
    constructor(tag) {
      this.localName = tag;
      this.className = '';
      this.dataset = {};
      this.attributes = {};
      this.children = [];
      this._text = '';
    }
    set textContent(v) { this._text = String(v); this.children = []; }
    get textContent() { return this._text + this.children.map(c => (typeof c === 'string' ? c : c.textContent)).join(''); }
    setAttribute(k, v) { this.attributes[k] = String(v); }
    append(...items) {
      for (const it of items) {
        if (typeof it === 'string') {
          if (it) this.children.push(it);
        } else if (it?.localName === '#fragment') {
          this.children.push(...it.children);
        } else if (it) {
          this.children.push(it);
        }
      }
    }
    replaceChildren(...items) { this.children = []; this._text = ''; this.append(...items); }
    querySelectorAll(pred) {
      const out = [];
      const visit = n => {
        if (!n || typeof n === 'string') return;
        if (typeof pred === 'function' && pred(n)) out.push(n);
        for (const c of n.children || []) visit(c);
      };
      // Also preserve basic selector string call used by renderThread at start
      if (typeof pred === 'string') return [];
      visit(this);
      return out;
    }
  }
  const prevDoc = globalThis.document;
  globalThis.document = {
    createElement: tag => new MiniNode(tag),
    createElementNS: (_ns, tag) => new MiniNode(tag),
    createTextNode: str => String(str),
    createDocumentFragment: () => new MiniNode('#fragment'),
  };
  try {
    const container = new MiniNode('div');
    const md = [
      '已从 [AnywhereMesh-0.4.8-linux-x64.tar.gz](file:///vol1/1000/workspace/coding/anywhere-crossborder-lab/releases/AnywhereMesh-0.4.8-linux-x64.tar.gz) 升级安装。',
      '',
      '- **[index.html](file:///vol1/1000/source/index.html#L130-L148)** 与 [`v0.4.8`](https://github.com/Xwatson/anywhere-mesh/releases/tag/v0.4.8)',
      '- 安全过滤 [恶意链接](javascript:alert(1))',
      '',
      '---',
      '',
      '> [!TIP]',
      '> 等待约 **10 秒**后刷新页面。',
    ].join('\n');

    renderThread(container, [{ seq: 1, event: { type: 'assistant_text', id: 'm1', engine: 'antigravity', text: md } }], { isWeb: true });

    const renderedText = container.textContent;
    assert.ok(!renderedText.includes('file:///'), 'Should not render raw file:/// URL: ' + renderedText);
    assert.ok(renderedText.includes('AnywhereMesh-0.4.8-linux-x64.tar.gz'));
    assert.ok(renderedText.includes('index.html:130-148'));
    assert.ok(!renderedText.includes('[!TIP]'), 'Should transform [!TIP] alert tag');
    assert.ok(renderedText.includes('提示'));

    const fileChips = container.querySelectorAll(n => n.className === 'md-file');
    assert.equal(fileChips.length, 2);
    assert.equal(fileChips[0].dataset.copyText, '/vol1/1000/workspace/coding/anywhere-crossborder-lab/releases/AnywhereMesh-0.4.8-linux-x64.tar.gz');
    assert.equal(fileChips[0].dataset.rawUrl, 'file:///vol1/1000/workspace/coding/anywhere-crossborder-lab/releases/AnywhereMesh-0.4.8-linux-x64.tar.gz');
    assert.equal(fileChips[1].dataset.copyText, '/vol1/1000/source/index.html');
    assert.equal(fileChips[1].dataset.lineRange, '130-148');

    const webLinks = container.querySelectorAll(n => n.className === 'md-link');
    assert.equal(webLinks.length, 1);
    assert.equal(webLinks[0].href, 'https://github.com/Xwatson/anywhere-mesh/releases/tag/v0.4.8');
    assert.equal(webLinks[0].textContent, 'v0.4.8');

    const hrs = container.querySelectorAll(n => n.localName === 'hr');
    assert.equal(hrs.length, 1);

    const quotes = container.querySelectorAll(n => n.localName === 'blockquote' && n.className.includes('md-alert'));
    assert.equal(quotes.length, 1);
  } finally {
    globalThis.document = prevDoc;
  }
});

test('fmtDuration formats sub-second, seconds, minutes, and hours concisely without 60.0s overflow', () => {
  assert.equal(fmtDuration(0), '');
  assert.equal(fmtDuration(null), '');
  assert.equal(fmtDuration(-1), '');
  assert.equal(fmtDuration(420), '420ms');
  assert.equal(fmtDuration(1000), '1s');
  assert.equal(fmtDuration(1200), '1.2s');
  assert.equal(fmtDuration(59940), '59.9s');
  assert.equal(fmtDuration(59950), '1m');
  assert.equal(fmtDuration(60000), '1m');
  assert.equal(fmtDuration(1863500), '31m4s');
  assert.equal(fmtDuration(3600000), '1h');
  assert.equal(fmtDuration(3630000), '1h30s');
  assert.equal(fmtDuration(3905000), '1h5m');
  assert.equal(fmtDuration(3905000, { precise: true }), '1h5m5s');
});

test('formatTurnEndTime and formatTurnEndFullTime convert server UTC timestamps to client local timezone', () => {
  const threadUrl = new URL('../ui/thread.js', import.meta.url).href;
  const runInTz = tz => {
    const script = `
      const { formatTurnEndTime, formatTurnEndFullTime } = await import(process.argv[1]);
      const endTs = Date.UTC(2026, 11, 2, 2, 19, 51);
      const sameDayNow = Date.UTC(2026, 11, 2, 5, 0, 0);
      const nextDayNow = Date.UTC(2026, 11, 3, 5, 0, 0);
      const nextYearNow = Date.UTC(2027, 0, 2, 5, 0, 0);
      console.log(JSON.stringify({
        sameDay: formatTurnEndTime(endTs, sameDayNow),
        nextDay: formatTurnEndTime(endTs, nextDayNow),
        nextYear: formatTurnEndTime(endTs, nextYearNow),
        iso: formatTurnEndTime('2026-12-02T02:19:51Z', sameDayNow),
        sec: formatTurnEndTime(Math.floor(endTs / 1000), sameDayNow),
        full: formatTurnEndFullTime(endTs),
        invalid: formatTurnEndTime(null, sameDayNow),
      }));
    `;
    const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', script, threadUrl], {
      env: { ...process.env, TZ: tz },
      encoding: 'utf8',
    });
    return JSON.parse(stdout.trim());
  };

  assert.deepEqual(runInTz('Asia/Shanghai'), {
    sameDay: '10:19',
    nextDay: '12-02 10:19',
    nextYear: '2026-12-02 10:19',
    iso: '10:19',
    sec: '10:19',
    full: '2026-12-02 10:19:51 (UTC+8)',
    invalid: '',
  });

  assert.deepEqual(runInTz('America/Los_Angeles'), {
    sameDay: '18:19',
    nextDay: '12-01 18:19',
    nextYear: '2026-12-01 18:19',
    iso: '18:19',
    sec: '18:19',
    full: '2026-12-01 18:19:51 (UTC-8)',
    invalid: '',
  });
});

test('renderThread renders client-local end time followed by compact duration in turn-meta for succeeded and failed turns', () => {
  class MiniNode {
    constructor(tag) {
      this.localName = tag;
      this.className = '';
      this.dataset = {};
      this.attributes = {};
      this.children = [];
      this._text = '';
    }
    set textContent(v) { this._text = String(v); this.children = []; }
    get textContent() { return this._text + this.children.map(c => (typeof c === 'string' ? c : c.textContent)).join(''); }
    setAttribute(k, v) { this.attributes[k] = String(v); }
    append(...items) {
      for (const it of items) {
        if (typeof it === 'string') { if (it) this.children.push(it); }
        else if (it?.localName === '#fragment') this.children.push(...it.children);
        else if (it) this.children.push(it);
      }
    }
    replaceChildren(...items) { this.children = []; this._text = ''; this.append(...items); }
    querySelectorAll(pred) {
      if (typeof pred === 'string') return [];
      const out = [];
      const visit = n => {
        if (!n || typeof n === 'string') return;
        if (pred(n)) out.push(n);
        for (const c of n.children || []) visit(c);
      };
      visit(this);
      return out;
    }
  }
  const prevDoc = globalThis.document;
  globalThis.document = {
    createElement: tag => new MiniNode(tag),
    createElementNS: (_ns, tag) => new MiniNode(tag),
    createTextNode: str => String(str),
    createDocumentFragment: () => new MiniNode('#fragment'),
  };
  try {
    const container = new MiniNode('div');
    const endTs = Date.UTC(2026, 11, 2, 2, 19, 51);
    const now = Date.UTC(2026, 11, 2, 5, 0, 0);
    const expectedEnd = formatTurnEndTime(endTs, now);
    const expectedFull = formatTurnEndFullTime(endTs);

    renderThread(container, [
      {
        seq: 1,
        ts: endTs,
        event: {
          type: 'turn_end',
          ok: true,
          model: 'gemini-pro-orchestrator-neon',
          durationMs: 1863500,
          toolCalls: { total: 97 },
          usage: { inputTokens: 1462704, outputTokens: 73140 },
        },
      },
      {
        seq: 2,
        ts: endTs,
        event: { type: 'turn_end', ok: false, error: '连接超时', model: 'gpt-5.4', durationMs: 3905000 },
      },
      { seq: 3, event: { type: 'turn_end', ok: true, durationMs: 1200 } },
      { seq: 4, ts: endTs, event: { type: 'turn_end', ok: true } },
    ], { isWeb: true, hasActiveTurn: false, now });

    const errors = container.querySelectorAll(n => n.className === 'turn-error').map(n => n.textContent);
    assert.deepEqual(errors, ['连接超时']);

    const metas = container.querySelectorAll(n => n.className === 'turn-meta');
    assert.equal(metas.length, 4);
    assert.equal(
      metas[0].textContent,
      `gemini-pro-orchestrator-neon · 97 次工具 · in 1462704 / out 73140 · 结束 ${expectedEnd} · 用时 31m4s`,
    );
    assert.ok(!metas[0].textContent.includes('1863.5s'));
    assert.equal(metas[0].title, `结束 ${expectedFull} · 用时 31m4s`);

    assert.equal(metas[1].textContent, `gpt-5.4 · 结束 ${expectedEnd} · 用时 1h5m`);
    assert.equal(metas[1].title, `结束 ${expectedFull} · 用时 1h5m5s`);

    assert.equal(metas[2].textContent, '用时 1.2s');
    assert.equal(metas[2].title, '用时 1.2s');

    assert.equal(metas[3].textContent, `结束 ${expectedEnd}`);
    assert.equal(metas[3].title, `结束 ${expectedFull}`);
  } finally {
    globalThis.document = prevDoc;
  }
});

test('cached-session history sync indicator is rendered at the bottom of #timeline below #events', () => {
  const html = readFileSync(new URL('../ui/index.html', import.meta.url), 'utf8');
  const appJs = readFileSync(new URL('../ui/app.js', import.meta.url), 'utf8');

  const timelineIdx = html.indexOf('id="timeline"');
  const loadOlderIdx = html.indexOf('id="load-older"');
  const eventsIdx = html.indexOf('id="events"');
  const liveIdx = html.indexOf('id="live"');
  const historySyncIdx = html.indexOf('id="history-sync"');
  const workingIdx = html.indexOf('id="working"');

  assert.ok(timelineIdx >= 0 && loadOlderIdx > timelineIdx, 'load-older should stay inside timeline');
  assert.ok(eventsIdx > loadOlderIdx, 'events should follow load-older');
  assert.ok(liveIdx > eventsIdx, 'live area should follow events');
  assert.ok(historySyncIdx > liveIdx, 'history-sync indicator must appear below events/live at the bottom of the thread');
  assert.ok(workingIdx > historySyncIdx, 'working indicator should remain after history-sync');
  assert.match(html, /id="history-sync-spinner" class="spinner"/);
  assert.match(appJs, /正在加载最新消息…/);
  assert.match(appJs, /pendingScrollBottom/);
});

test('renderThread supports GFM tables, headings h1-h6, emphasis/del, nested/task lists, code blocks with copy, autolinks, escapes and context_compacted', () => {
  class MiniNode {
    constructor(tag) {
      this.localName = tag;
      this.className = '';
      this.dataset = {};
      this.attributes = {};
      this.style = {};
      this.children = [];
      this._text = '';
    }
    set textContent(v) { this._text = String(v); this.children = []; }
    get textContent() { return this._text + this.children.map(c => (typeof c === 'string' ? c : c.textContent)).join(''); }
    setAttribute(k, v) { this.attributes[k] = String(v); }
    append(...items) {
      for (const it of items) {
        if (typeof it === 'string') { if (it) this.children.push(it); }
        else if (it?.localName === '#fragment') this.children.push(...it.children);
        else if (it) this.children.push(it);
      }
    }
    replaceChildren(...items) { this.children = []; this._text = ''; this.append(...items); }
    querySelectorAll(pred) {
      if (typeof pred === 'string') return [];
      const out = [];
      const visit = n => {
        if (!n || typeof n === 'string') return;
        if (pred(n)) out.push(n);
        for (const c of n.children || []) visit(c);
      };
      visit(this);
      return out;
    }
  }
  const prevDoc = globalThis.document;
  globalThis.document = {
    createElement: tag => new MiniNode(tag),
    createElementNS: (_ns, tag) => new MiniNode(tag),
    createTextNode: str => String(str),
    createDocumentFragment: () => new MiniNode('#fragment'),
  };
  try {
    const container = new MiniNode('div');
    const md = [
      '# 一级标题',
      '## 二级标题 ##',
      '#### 四级标题',
      '',
      '| 模块 | 说明 | 数量 |',
      '| :--- | :---: | ---: |',
      '| `a | b` | **支持** ~~旧版~~ *斜体* | 12 |',
      '| 转义\\|竖线 | `foo_bar_baz` 与 2 * 3 * 4 | 99 |',
      '',
      '- [x] 已完成任务',
      '- [ ] 待办任务',
      '  1. 子有序第一项',
      '  2. 子有序第二项',
      '',
      '3. 保留起始编号',
      '',
      '***粗斜体***、__下划线粗体__、``含 `反引号` 代码``、\\*转义星号\\*、![图](https://example.com/a.png)',
      '*斜体含 **加粗** 内容* 与 **加粗含 *斜体***',
      '自动链接 https://example.com/path(1)/docs。 以及 <https://example.com/auto>',
      '',
      '```ts title="demo.ts"',
      'const x = 1;',
      '```',
      '',
      '> [!WARNING]',
      '> 第一段说明',
      '>',
      '> - 引用内列表项',
    ].join('\n');

    renderThread(container, [
      { seq: 1, event: { type: 'assistant_text', id: 'm1', engine: 'antigravity', text: md } },
      { seq: 2, event: { type: 'context_compacted', engine: 'antigravity', before: { used: 183400, window: 1048576 }, after: { used: 24100, window: 1048576 } } },
    ], { isWeb: true });

    // Headings h1, h2, h4
    assert.equal(container.querySelectorAll(n => n.localName === 'h1').length, 1);
    assert.equal(container.querySelectorAll(n => n.localName === 'h2')[0].textContent, '二级标题');
    assert.equal(container.querySelectorAll(n => n.localName === 'h4').length, 1);

    // GFM table with alignments, pipe in code span, escaped pipe
    const tables = container.querySelectorAll(n => n.localName === 'table' && n.className === 'md-table');
    assert.equal(tables.length, 1);
    const ths = tables[0].querySelectorAll(n => n.localName === 'th');
    assert.equal(ths.length, 3);
    assert.equal(ths[0].style.textAlign, 'left');
    assert.equal(ths[1].style.textAlign, 'center');
    assert.equal(ths[2].style.textAlign, 'right');
    const tds = tables[0].querySelectorAll(n => n.localName === 'td');
    assert.equal(tds.length, 6);
    assert.equal(tds[0].textContent, 'a | b');
    assert.equal(tds[3].textContent, '转义|竖线');
    assert.equal(tds[4].querySelectorAll(n => n.localName === 'em').length, 0, 'foo_bar_baz and 2 * 3 * 4 must not become <em>');

    // Task lists & nested ordered list & start attribute
    const checkboxes = container.querySelectorAll(n => n.localName === 'input' && n.className === 'md-task-box');
    assert.equal(checkboxes.length, 2);
    assert.equal(checkboxes[0].checked, true);
    assert.equal(checkboxes[1].checked, undefined);
    const ols = container.querySelectorAll(n => n.localName === 'ol');
    assert.equal(ols.length, 2);
    assert.equal(ols[1].attributes.start, '3');

    // Inline del, em, strong, multi-backtick code, escape, image, autolinks
    assert.equal(container.querySelectorAll(n => n.localName === 'del').length, 1);
    assert.ok(container.querySelectorAll(n => n.localName === 'em').some(n => n.textContent === '斜体'));
    assert.ok(container.querySelectorAll(n => n.localName === 'em').some(n => n.textContent === '粗斜体'));
    assert.ok(container.querySelectorAll(n => n.localName === 'strong').some(n => n.textContent === '下划线粗体'));
    assert.ok(container.querySelectorAll(n => n.localName === 'em').some(n => n.textContent === '斜体含 加粗 内容' && n.querySelectorAll(c => c.localName === 'strong' && c.textContent === '加粗').length === 1));
    assert.ok(container.querySelectorAll(n => n.localName === 'strong').some(n => n.textContent === '加粗含 斜体' && n.querySelectorAll(c => c.localName === 'em' && c.textContent === '斜体').length === 1));
    assert.ok(container.querySelectorAll(n => n.localName === 'code').some(n => n.textContent === '含 `反引号` 代码'));
    assert.ok(container.textContent.includes('*转义星号*'));
    assert.ok(!container.textContent.includes('![图]'));
    const links = container.querySelectorAll(n => n.localName === 'a' && n.className === 'md-link');
    assert.ok(links.some(a => a.href === 'https://example.com/path(1)/docs'));
    assert.ok(links.some(a => a.href === 'https://example.com/auto'));
    assert.ok(links.some(a => a.href === 'https://example.com/a.png' && a.textContent === '图'));

    // Fenced code block with info string + language badge + copy button
    const codeBlocks = container.querySelectorAll(n => n.className === 'md-code-block');
    assert.equal(codeBlocks.length, 1);
    assert.equal(codeBlocks[0].querySelectorAll(n => n.className === 'md-code-lang')[0].textContent, 'ts');
    assert.equal(codeBlocks[0].querySelectorAll(n => n.className === 'md-code-copy').length, 1);
    assert.equal(codeBlocks[0].querySelectorAll(n => n.localName === 'code')[0].textContent, 'const x = 1;');

    // Nested list inside GitHub warning alert blockquote
    const warnQuote = container.querySelectorAll(n => n.localName === 'blockquote' && n.className.includes('warn'))[0];
    assert.ok(warnQuote);
    assert.equal(warnQuote.querySelectorAll(n => n.localName === 'li').length, 1);

    // Context compacted divider
    const compacted = container.querySelectorAll(n => n.className === 'context-compacted');
    assert.equal(compacted.length, 1);
    assert.match(compacted[0].textContent, /183\.4k → 24\.1k tokens/);
    assert.equal(formatTokenCount(1048576), '1M');
    assert.equal(formatTokenCount(183400), '183.4k');
    assert.equal(formatTokenCount(200000), '200k');
    assert.equal(formatTokenCount(850), '850');
  } finally {
    globalThis.document = prevDoc;
  }
});

test('highlightCode tokenizes TS, JSON, Bash, HTML and Diff while preserving verbatim code text', () => {
  class MiniNode {
    constructor(tag) { this.localName = tag; this.className = ''; this.children = []; this._text = ''; }
    set textContent(v) { this._text = String(v); this.children = []; }
    get textContent() { return this._text + this.children.map(c => (typeof c === 'string' ? c : c.textContent)).join(''); }
    append(...items) { for (const it of items) if (it) this.children.push(it); }
    tokens(cls) { return this.children.filter(c => typeof c !== 'string' && c.className === cls).map(c => c.textContent); }
  }
  const prevDoc = globalThis.document;
  globalThis.document = { createElement: tag => new MiniNode(tag) };
  try {
    const tsSrc = [
      '// pc-wiki-sky/common/plugins/toggle-list/toggle-list.plugin.ts',
      'toolbarItems: [',
      '  {',
      '    key: WikiPluginTypes.toggleList,',
      "    icon: 'list-toggle',",
      "    name: translate.instant<NestedKey<typeof i18nSourceDefinition>>('wiki.plugin.toggleList'),",
      '    execute: (editor: TheEditor) => ToggleListEditor.insertToggleList(editor),',
      '  }',
      ']',
    ].join('\n');
    const tsEl = new MiniNode('code');
    highlightCode(tsEl, tsSrc, 'ts');
    assert.equal(tsEl.textContent, tsSrc);
    assert.ok(tsEl.tokens('tok-comment').some(s => s.startsWith('// pc-wiki-sky')));
    assert.ok(tsEl.tokens('tok-prop').includes('toolbarItems'));
    assert.ok(tsEl.tokens('tok-prop').includes('key'));
    assert.ok(tsEl.tokens('tok-type').includes('WikiPluginTypes'));
    assert.ok(tsEl.tokens('tok-type').includes('TheEditor'));
    assert.ok(tsEl.tokens('tok-string').includes("'list-toggle'"));
    assert.ok(tsEl.tokens('tok-keyword').includes('typeof'));
    assert.ok(tsEl.tokens('tok-fn').includes('instant'));
    assert.ok(tsEl.tokens('tok-fn').includes('insertToggleList'));
    assert.ok(tsEl.tokens('tok-op').includes('=>'));

    const jsonSrc = '{\n  "version": "0.4.14",\n  "count": 42,\n  "ok": true\n}';
    const jsonEl = new MiniNode('code');
    highlightCode(jsonEl, jsonSrc, 'json');
    assert.equal(jsonEl.textContent, jsonSrc);
    assert.deepEqual(jsonEl.tokens('tok-prop'), ['"version"', '"count"', '"ok"']);
    assert.deepEqual(jsonEl.tokens('tok-string'), ['"0.4.14"']);
    assert.deepEqual(jsonEl.tokens('tok-number'), ['42', 'true']);

    const shSrc = '# deploy\nexport PORT=8080\nssh root@203.0.113.10 "systemctl restart $SVC"';
    const shEl = new MiniNode('code');
    highlightCode(shEl, shSrc, 'bash');
    assert.equal(shEl.textContent, shSrc);
    assert.ok(shEl.tokens('tok-comment').includes('# deploy'));
    assert.ok(shEl.tokens('tok-keyword').includes('export'));
    assert.ok(shEl.tokens('tok-prop').includes('PORT'));

    const htmlSrc = '<!-- tip --><div class="box">Hi</div>';
    const htmlEl = new MiniNode('code');
    highlightCode(htmlEl, htmlSrc, 'html');
    assert.equal(htmlEl.textContent, htmlSrc);
    assert.ok(htmlEl.tokens('tok-comment').includes('<!-- tip -->'));
    assert.deepEqual(htmlEl.tokens('tok-tag'), ['div', 'div']);
    assert.deepEqual(htmlEl.tokens('tok-prop'), ['class']);
    assert.deepEqual(htmlEl.tokens('tok-string'), ['"box"']);

    const diffSrc = '@@ -1,2 +1,2 @@\n-old line\n+new line\n context';
    const diffEl = new MiniNode('code');
    highlightCode(diffEl, diffSrc, 'diff');
    assert.equal(diffEl.textContent, diffSrc);
    assert.equal(diffEl.tokens('tok-hunk').length, 1);
    assert.equal(diffEl.tokens('tok-del').length, 1);
    assert.equal(diffEl.tokens('tok-add').length, 1);
  } finally {
    globalThis.document = prevDoc;
  }
});

test('renderThread renders turn_notice banner with latest-only continue button and toolCalls metadata in turn_end', () => {
  class MiniNode {
    constructor(tag) {
      this.localName = tag;
      this.className = '';
      this.dataset = {};
      this.attributes = {};
      this.children = [];
      this._text = '';
    }
    set textContent(v) { this._text = String(v); this.children = []; }
    get textContent() { return this._text + this.children.map(c => (typeof c === 'string' ? c : c.textContent)).join(''); }
    setAttribute(k, v) { this.attributes[k] = String(v); }
    append(...items) {
      for (const it of items) {
        if (typeof it === 'string') { if (it) this.children.push(it); }
        else if (it?.localName === '#fragment') this.children.push(...it.children);
        else if (it) this.children.push(it);
      }
    }
    replaceChildren(...items) { this.children = []; this._text = ''; this.append(...items); }
    querySelectorAll(pred) {
      if (typeof pred === 'string') return [];
      const out = [];
      const visit = n => {
        if (!n || typeof n === 'string') return;
        if (pred(n)) out.push(n);
        for (const c of n.children || []) visit(c);
      };
      visit(this);
      return out;
    }
  }
  const prevDoc = globalThis.document;
  globalThis.document = {
    createElement: tag => new MiniNode(tag),
    createElementNS: (_ns, tag) => new MiniNode(tag),
    createTextNode: str => String(str),
    createDocumentFragment: () => new MiniNode('#fragment'),
  };
  try {
    const container = new MiniNode('div');
    renderThread(container, [
      { seq: 1, event: { type: 'user_message', text: '旧回合' } },
      { seq: 2, event: { type: 'turn_notice', code: 'tool_limit', title: '旧上限提示', detail: '旧详情', canContinue: true } },
      { seq: 3, event: { type: 'turn_end', ok: true, model: 'gpt-5.4', durationMs: 1200, toolCalls: { total: 75, mutations: 12 } } },
      { seq: 4, event: { type: 'user_message', text: '新回合' } },
      { seq: 5, event: { type: 'turn_notice', code: 'mutation_limit', title: '写/执行调用已达本回合上限', detail: '已执行 120/120 次写/执行调用', canContinue: true } },
      { seq: 6, event: { type: 'turn_end', ok: true, model: 'gemini-4-neon', durationMs: 2500, toolCalls: { total: 130, mutations: 120 } } },
    ], { isWeb: true, hasActiveTurn: false });

    const notices = container.querySelectorAll(n => n.className === 'turn-notice');
    assert.equal(notices.length, 2);
    // Older turn notice has a subsequent user_message, so it must NOT render a continue button
    assert.equal(notices[0].querySelectorAll(n => n.className.includes('turn-continue-btn')).length, 0);
    // Latest turn notice renders an enabled continue button
    const latestBtns = notices[1].querySelectorAll(n => n.className.includes('turn-continue-btn'));
    assert.equal(latestBtns.length, 1);
    assert.equal(latestBtns[0].disabled, undefined);
    assert.match(latestBtns[0].dataset.continuePrompt, /继续/);

    const metas = container.querySelectorAll(n => n.className === 'turn-meta').map(n => n.textContent);
    assert.ok(metas[0].includes('75 次工具'));
    assert.ok(metas[1].includes('130 次工具'));

    // While turn is still active (no trailing turn_end), button is disabled
    renderThread(container, [
      { seq: 1, event: { type: 'user_message', text: '进行中' } },
      { seq: 2, event: { type: 'turn_notice', code: 'tool_limit', title: '上限', detail: '详情', canContinue: true } },
    ], { isWeb: true, hasActiveTurn: true });
    const activeBtn = container.querySelectorAll(n => n.className.includes('turn-continue-btn'))[0];
    assert.equal(activeBtn.disabled, true);

    // Auto-resume notice renders recovery variant with refresh icon, no continue button, and supersedes older continue buttons
    renderThread(container, [
      { seq: 1, event: { type: 'user_message', text: '长任务' } },
      { seq: 2, event: { type: 'turn_notice', code: 'tool_limit', title: '旧提示', detail: '旧详情', canContinue: true } },
      { seq: 3, event: { type: 'turn_end', ok: false, error: 'Antigravity 回合中断：长时间无响应（ANTIGRAVITY_IDLE_TIMEOUT）' } },
      { seq: 4, event: { type: 'turn_notice', code: 'auto_resume', title: '中断后系统已自动恢复继续（第 1/2 次）', detail: '服务端已自动发起续跑。', canContinue: false } },
    ], { isWeb: true, hasActiveTurn: true });
    const recoveryNotices = container.querySelectorAll(n => n.className.includes('turn-notice-recovery'));
    assert.equal(recoveryNotices.length, 1);
    assert.equal(recoveryNotices[0].dataset.noticeCode, 'auto_resume');
    const iconUses = recoveryNotices[0].querySelectorAll(n => n.localName === 'use');
    assert.equal(iconUses[0].attributes.href, '#i-refresh');
    assert.equal(container.querySelectorAll(n => n.className.includes('turn-continue-btn')).length, 0);
  } finally {
    globalThis.document = prevDoc;
  }
});

test('new chat requires explicit engine, model, and effort selection while preserving legacy existing-session defaults', () => {
  const html = readFileSync(new URL('../ui/index.html', import.meta.url), 'utf8');
  const appSrc = readFileSync(new URL('../ui/app.js', import.meta.url), 'utf8');

  assert.ok(!html.includes('发给 Codex'), 'index.html should not hardcode 发给 Codex');
  assert.match(html, /<span id="engine" class="engine" hidden>.*<span id="engine-name">AI<\/span><\/span>/);

  const helperStart = appSrc.indexOf('function availableEngines()');
  const helperEnd = appSrc.indexOf('function notify(text = \'\')');
  const renderStart = appSrc.indexOf('function renderModelControls()');
  const renderEnd = appSrc.indexOf('const CTX_RING_CIRCUMFERENCE');
  assert.ok(helperStart > 0 && helperEnd > helperStart, 'engine/pending helper block must exist in ui/app.js');
  assert.ok(renderStart > 0 && renderEnd > renderStart, 'renderModelControls block must exist in ui/app.js');

  const snippet = appSrc.slice(helperStart, helperEnd) + '\n' + appSrc.slice(renderStart, renderEnd) +
    '\n;({ availableEngines, resetPendingSelection, activeEngine, engineLabel, modelsForEngine, pendingSelectionMissing, renderModelControls });';

  const makeSelect = () => {
    const classes = new Set();
    return {
      hidden: true,
      disabled: false,
      value: '',
      options: [],
      replaceChildren(...opts) {
        this.options = opts;
      },
      classList: {
        toggle(name, force) {
          if (force === undefined) {
            if (classes.has(name)) classes.delete(name);
            else classes.add(name);
          } else if (force) classes.add(name);
          else classes.delete(name);
        },
        remove(name) { classes.delete(name); },
        contains(name) { return classes.has(name); },
      },
    };
  };

  const makeHarness = ({ state, currentThread = null }) => {
    const els = {
      engine: { hidden: true },
      'engine-select': makeSelect(),
      'model-select': makeSelect(),
      'effort-select': makeSelect(),
    };
    let activeThread = currentThread;
    const ctx = vm.createContext({
      $: id => els[id],
      Option: function (text, value) { return { textContent: String(text), value: String(value) }; },
      EFFORT_LABELS: { minimal: '极简', low: '低', medium: '中', high: '高', xhigh: '极高', max: '最大' },
      ENGINE_LABELS: { codex: 'Codex', antigravity: 'Antigravity', mock: '项目助手' },
      state,
      pendingAgent: null,
      pendingModel: null,
      pendingEffort: null,
      busy: false,
      online: true,
      thread: () => activeThread,
      fitAllModelSelects: () => {},
      renderContextMeter: () => {},
    });
    const fns = vm.runInContext(snippet, ctx);
    return {
      els,
      ctx,
      fns,
      setThread(next) { activeThread = next; },
      setPending(agent, model, effort) {
        ctx.pendingAgent = agent;
        ctx.pendingModel = model;
        ctx.pendingEffort = effort;
      },
    };
  };

  const multiState = {
    chatEngine: 'codex',
    engines: ['codex', 'antigravity'],
    engineModels: {
      codex: [
        { id: 'gpt-5.4', name: 'GPT-5.4', efforts: ['low', 'medium', 'high', 'xhigh'], isDefault: true },
      ],
      antigravity: [
        { id: 'gemini-4-neon', name: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'], isDefault: true },
        { id: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)', efforts: [] },
      ],
    },
  };

  // 1. Fresh multi-engine new chat: nothing preselected
  const h = makeHarness({ state: multiState });
  h.fns.renderModelControls();
  assert.equal(h.fns.activeEngine(), null);
  assert.equal(h.els.engine.hidden, true);
  assert.equal(h.els['engine-select'].hidden, false);
  assert.equal(h.els['engine-select'].value, '');
  assert.equal(h.els['engine-select'].options[0].textContent, '选择引擎');
  assert.equal(h.els['engine-select'].classList.contains('unselected'), true);
  assert.equal(h.els['model-select'].hidden, true);
  assert.equal(h.els['effort-select'].hidden, true);
  assert.equal(h.fns.pendingSelectionMissing()?.field, 'engine');

  // 2. Pick engine 'antigravity': model selector opens unselected, effort stays hidden
  h.setPending('antigravity', null, null);
  h.fns.renderModelControls();
  assert.equal(h.els['engine-select'].value, 'antigravity');
  assert.equal(h.els['engine-select'].classList.contains('unselected'), false);
  assert.equal(h.els['model-select'].hidden, false);
  assert.equal(h.els['model-select'].value, '');
  assert.equal(h.els['model-select'].options[0].textContent, '选择模型');
  assert.equal(h.els['model-select'].classList.contains('unselected'), true);
  assert.equal(h.els['effort-select'].hidden, true);
  assert.equal(h.fns.pendingSelectionMissing()?.field, 'model');

  // 3. Pick model 'gemini-4-neon': effort selector opens unselected
  h.setPending('antigravity', 'gemini-4-neon', null);
  h.fns.renderModelControls();
  assert.equal(h.els['model-select'].value, 'gemini-4-neon');
  assert.equal(h.els['model-select'].classList.contains('unselected'), false);
  assert.equal(h.els['effort-select'].hidden, false);
  assert.equal(h.els['effort-select'].value, '');
  assert.equal(h.els['effort-select'].options[0].textContent, '选择推理');
  assert.equal(h.els['effort-select'].classList.contains('unselected'), true);
  assert.equal(h.fns.pendingSelectionMissing()?.field, 'effort');

  // 4. Pick effort 'high': ready to send
  h.setPending('antigravity', 'gemini-4-neon', 'high');
  h.fns.renderModelControls();
  assert.equal(h.els['effort-select'].value, 'high');
  assert.equal(h.els['effort-select'].classList.contains('unselected'), false);
  assert.equal(h.fns.pendingSelectionMissing(), null);

  // 5. Pick Orchestrator (efforts: []): effort selector hidden and ready to send
  h.setPending('antigravity', 'gemini-pro-orchestrator-neon', null);
  h.fns.renderModelControls();
  assert.equal(h.els['effort-select'].hidden, true);
  assert.equal(h.fns.pendingSelectionMissing(), null);

  // 6. Single-engine new chat: engine auto-bound, model still requires explicit selection
  const singleH = makeHarness({
    state: {
      chatEngine: 'codex',
      engines: ['codex'],
      engineModels: { codex: multiState.engineModels.codex },
    },
  });
  singleH.fns.renderModelControls();
  assert.equal(singleH.fns.activeEngine(), 'codex');
  assert.equal(singleH.els.engine.hidden, false);
  assert.equal(singleH.els['engine-select'].hidden, true);
  assert.equal(singleH.els['model-select'].hidden, false);
  assert.equal(singleH.els['model-select'].value, '');
  assert.equal(singleH.els['model-select'].options[0].textContent, '选择模型');
  assert.equal(singleH.els['effort-select'].hidden, true);
  assert.equal(singleH.fns.pendingSelectionMissing()?.field, 'model');

  // 7. Existing legacy session with empty options falls back to first engine and allows sending
  h.setPending(null, null, null);
  h.setThread({ id: 'legacy-1', options: {} });
  h.fns.renderModelControls();
  assert.equal(h.fns.activeEngine(), 'codex');
  assert.equal(h.els['engine-select'].value, 'codex');
  assert.equal(h.els['engine-select'].options[0].value, 'codex');
  assert.equal(h.els['model-select'].options[0].textContent, '默认模型');
  assert.equal(h.els['effort-select'].hidden, false);
  assert.equal(h.els['effort-select'].options[0].textContent, '推理: 默认');
  assert.equal(h.fns.pendingSelectionMissing(), null);

  // Existing Orchestrator session hides effort selector
  h.setThread({ id: 'orch-1', options: { agent: 'antigravity', model: 'gemini-pro-orchestrator-neon' } });
  h.fns.renderModelControls();
  assert.equal(h.els['effort-select'].hidden, true);
  assert.equal(h.fns.pendingSelectionMissing(), null);

  // 8. Mock mode: no AI engines -> nothing missing and controls hidden
  const mockH = makeHarness({ state: { chatEngine: 'mock', engines: [] } });
  mockH.fns.renderModelControls();
  assert.equal(mockH.fns.activeEngine(), 'mock');
  assert.equal(mockH.els.engine.hidden, true);
  assert.equal(mockH.els['engine-select'].hidden, true);
  assert.equal(mockH.els['model-select'].hidden, true);
  assert.equal(mockH.els['effort-select'].hidden, true);
  assert.equal(mockH.fns.pendingSelectionMissing(), null);
});

test('renderLive keeps thinking-body pinned to bottom during streaming while respecting manual scroll-up and collapse', () => {
  class ScrollMockNode {
    constructor(tag) {
      this.localName = tag;
      this.className = '';
      this.dataset = {};
      this.attributes = {};
      this.children = [];
      this.parentNode = null;
      this.hidden = false;
      this.open = false;
      this._text = '';
      this._scrollTop = 0;
      this._listeners = new Map();
    }
    _isThinkingBody() {
      return this.localName === 'div' && String(this.className || '').includes('thinking-body');
    }
    _isCollapsedThinking() {
      return this._isThinkingBody() && (!this.parentNode || this.parentNode.open === false);
    }
    get clientHeight() {
      if (!this._isThinkingBody()) return 0;
      return this._isCollapsedThinking() ? 0 : 220;
    }
    get scrollHeight() {
      if (!this._isThinkingBody()) return 0;
      if (this._isCollapsedThinking()) return 0;
      const lines = this.textContent ? this.textContent.split('\n').length : 0;
      return Math.max(220, lines * 24);
    }
    get scrollTop() {
      return this._scrollTop;
    }
    set scrollTop(v) {
      const maxTop = Math.max(0, this.scrollHeight - this.clientHeight);
      this._scrollTop = Math.max(0, Math.min(Number(v) || 0, maxTop));
    }
    set textContent(v) {
      this._text = String(v);
      for (const c of this.children) {
        if (c && typeof c === 'object') c.parentNode = null;
      }
      this.children = [];
    }
    get textContent() {
      return this._text + this.children.map(c => (typeof c === 'string' ? c : c.textContent)).join('');
    }
    setAttribute(k, v) {
      this.attributes[k] = String(v);
    }
    addEventListener(type, fn) {
      const list = this._listeners.get(type) ?? [];
      list.push(fn);
      this._listeners.set(type, list);
    }
    dispatchEvent(type) {
      for (const fn of this._listeners.get(type) ?? []) fn({ type, target: this });
    }
    _attach(child) {
      if (child && typeof child === 'object') child.parentNode = this;
    }
    append(...items) {
      for (const it of items) {
        if (typeof it === 'string') {
          if (it) this.children.push(it);
        } else if (it?.localName === '#fragment') {
          for (const fc of it.children) {
            this._attach(fc);
            this.children.push(fc);
          }
          it.children = [];
        } else if (it) {
          this._attach(it);
          this.children.push(it);
        }
      }
    }
    insertBefore(node, refChild) {
      const idx = refChild ? this.children.indexOf(refChild) : -1;
      this._attach(node);
      if (idx >= 0) this.children.splice(idx, 0, node);
      else this.children.push(node);
    }
    replaceWith(newNode) {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx >= 0) {
        this.parentNode._attach(newNode);
        this.parentNode.children.splice(idx, 1, newNode);
        this.parentNode = null;
      }
    }
    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx >= 0) this.parentNode.children.splice(idx, 1);
      this.parentNode = null;
    }
    replaceChildren(...items) {
      for (const c of this.children) {
        if (c && typeof c === 'object') c.parentNode = null;
      }
      this.children = [];
      this._text = '';
      this.append(...items);
    }
  }

  const prevDoc = globalThis.document;
  globalThis.document = {
    createElement: tag => new ScrollMockNode(tag),
    createElementNS: (_ns, tag) => new ScrollMockNode(tag),
    createTextNode: str => String(str),
    createDocumentFragment: () => new ScrollMockNode('#fragment'),
  };
  try {
    const lines = n => Array.from({ length: n }, (_, i) => `Thinking line ${i + 1}`).join('\n');
    const container = new ScrollMockNode('div');

    // 1. First tall chunk pins scrollbar to bottom (15 * 24 - 220 = 140)
    renderLive(container, { thinking: lines(15), text: '' }, 'Antigravity');
    assert.equal(container.hidden, false);
    const details = container.children[0];
    const body = details.children[1];
    assert.equal(details.open, true);
    assert.equal(body.scrollHeight, 360);
    assert.equal(body.scrollTop, 140);

    // 2. Subsequent deltas reuse the exact same DOM nodes and keep scrolling to bottom
    renderLive(container, { thinking: lines(20), text: '' }, 'Antigravity');
    assert.strictEqual(container.children[0], details);
    assert.strictEqual(details.children[1], body);
    assert.equal(body.scrollTop, 260);

    // 3. Manual scroll-up pauses auto-scroll across further deltas
    body.scrollTop = 20;
    body.dispatchEvent('scroll');
    renderLive(container, { thinking: lines(25), text: '' }, 'Antigravity');
    assert.equal(body.scrollTop, 20);

    // 4. Scrolling back near bottom (within 28px) resumes auto-scroll
    body.scrollTop = body.scrollHeight - body.clientHeight - 20;
    body.dispatchEvent('scroll');
    renderLive(container, { thinking: lines(30), text: '' }, 'Antigravity');
    assert.equal(body.scrollTop, 500);

    // 5. Collapsing details stays collapsed across updates and re-pins upon reopening
    details.open = false;
    details.dispatchEvent('toggle');
    renderLive(container, { thinking: lines(35), text: '' }, 'Antigravity');
    assert.equal(details.open, false);
    assert.equal(body.textContent.split('\n').length, 35);
    details.open = true;
    details.dispatchEvent('toggle');
    assert.equal(body.scrollTop, 620);

    // 6. Streaming assistant text alongside thinking preserves thinking DOM & scrollTop
    renderLive(container, { thinking: lines(35), text: '回答开始' }, 'Antigravity');
    assert.strictEqual(container.children[0], details);
    assert.equal(body.scrollTop, 620);
    renderLive(container, { thinking: lines(38), text: '回答继续' }, 'Antigravity');
    assert.strictEqual(container.children[0], details);
    assert.strictEqual(details.children[1], body);
    assert.equal(body.scrollTop, 38 * 24 - 220);

    // Clearing live empties container so next turn starts open & pinned
    renderLive(container, { thinking: '', text: '' }, 'Antigravity');
    assert.equal(container.hidden, true);
    assert.equal(container.children.length, 0);
    renderLive(container, { thinking: lines(15), text: '' }, 'Antigravity');
    const nextDetails = container.children[0];
    const nextBody = nextDetails.children[1];
    assert.notStrictEqual(nextDetails, details);
    assert.equal(nextDetails.open, true);
    assert.equal(nextBody.scrollTop, 140);
  } finally {
    globalThis.document = prevDoc;
  }
});

