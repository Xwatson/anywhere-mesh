import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyToolForRun,
  formatToolCallBrief,
  renderLive,
  renderThread,
  summarizeWorkRun,
} from '../ui/thread.ts';

class MockNode {
  localName: string;
  className = '';
  children: any[] = [];
  dataset: Record<string, string> = {};
  attributes: Record<string, string> = {};
  listeners = new Map<string, Array<(...args: any[]) => void>>();
  open = false;
  hidden = false;
  disabled = false;
  type = '';
  title = '';
  href = '';
  target = '';
  rel = '';
  src = '';
  alt = '';
  loading = '';
  scrollTop = 0;
  clientHeight = 200;
  _text = '';

  constructor(tag: string) {
    this.localName = tag;
  }

  get scrollHeight() {
    const lines = String(this.textContent || '').split('\n').length;
    return Math.max(this.clientHeight, lines * 24);
  }

  get textContent(): string {
    if (this.children.length === 0) return this._text;
    return this.children.map(c => (typeof c === 'string' ? c : c.textContent)).join('');
  }

  set textContent(v: any) {
    this._text = String(v ?? '');
    this.children = [];
  }

  setAttribute(k: string, v: string) {
    if (k === 'class') this.className = v;
    else this.attributes[k] = v;
  }

  append(...nodes: any[]) {
    for (const n of nodes) {
      if (n === null || n === undefined) continue;
      if (n.localName === '#fragment') this.children.push(...n.children);
      else this.children.push(n);
    }
  }

  replaceChildren(...nodes: any[]) {
    this.children = [];
    this.append(...nodes);
  }

  addEventListener(evt: string, fn: (...args: any[]) => void) {
    const list = this.listeners.get(evt) || [];
    list.push(fn);
    this.listeners.set(evt, list);
  }

  dispatchEvent(evt: string) {
    for (const fn of this.listeners.get(evt) || []) fn({ target: this });
  }

  querySelectorAll(predOrSel: any): MockNode[] {
    const out: MockNode[] = [];
    const match = (n: MockNode): boolean => {
      if (typeof predOrSel === 'function') return Boolean(predOrSel(n));
      if (typeof predOrSel === 'string') {
        const m = predOrSel.match(/^details\.([a-z0-9-]+)\[open\]$/);
        if (m) return n.localName === 'details' && n.className.split(/\s+/).includes(m[1]!) && Boolean(n.open);
        if (predOrSel.startsWith('.')) return n.className.split(/\s+/).includes(predOrSel.slice(1));
      }
      return false;
    };
    const walk = (node: MockNode) => {
      for (const c of node.children) {
        if (typeof c === 'string') continue;
        if (match(c)) out.push(c);
        walk(c);
      }
    };
    walk(this);
    return out;
  }
}

function withMockDocument<T>(fn: () => T): T {
  const prev = (globalThis as any).document;
  (globalThis as any).document = {
    createElement: (tag: string) => new MockNode(tag),
    createElementNS: (_ns: string, tag: string) => new MockNode(tag),
    createTextNode: (str: string) => String(str),
    createDocumentFragment: () => new MockNode('#fragment'),
  };
  try {
    return fn();
  } finally {
    (globalThis as any).document = prev;
  }
}

test('classifyToolForRun and summarizeWorkRun group tool categories into concise Orca-style labels', () => {
  assert.equal(classifyToolForRun('workspace_read_file'), 'read');
  assert.equal(classifyToolForRun('workspace_edit_file'), 'edit');
  assert.equal(classifyToolForRun('workspace_run'), 'run');
  assert.equal(classifyToolForRun('browser_screenshot'), 'browser');
  assert.equal(classifyToolForRun('plug_linear__search_issues'), 'plugin');
  assert.equal(classifyToolForRun('plugin_read_resource'), 'read');

  const events = [
    { name: 'workspace_read_file', input: { path: 'src/a.ts' }, status: 'completed' },
    { name: 'workspace_read_file', input: { path: 'src/b.ts' }, status: 'completed' },
    { name: 'workspace_edit_file', input: { path: 'src/a.ts' }, status: 'completed' },
    { name: 'workspace_run', input: { command: 'npm test' }, status: 'running' },
  ];

  const liveSum = summarizeWorkRun(events, { live: true });
  assert.equal(liveSum.text, '正在读取 2 个文件、修改 1 个文件、运行 1 条命令');
  assert.equal(liveSum.iconName, 'file');

  const settledSum = summarizeWorkRun(events, { live: false });
  assert.equal(settledSum.text, '读取 2 个文件、修改 1 个文件、运行 1 条命令');
  assert.match(formatToolCallBrief(events[3]), /执行命令 · npm test/);
});

test('renderThread collapses active contiguous tools+thinking into Work Run and folds entire settled turn into a single Turn Fold', () => {
  withMockDocument(() => {
    const container = new MockNode('div');
    const disclosureState = {
      turns: new Set<string>(),
      runs: new Set<string>(),
      tools: new Set<string>(),
      thinks: new Set<string>(),
    };

    const inProgressRows = [
      { seq: 1, ts: 1000, event: { type: 'user_message', requestId: 'req-1', text: '修复登录并跑测试' } },
      { seq: 2, ts: 1100, event: { type: 'thinking', id: 'th-1', text: '先读一下认证模块代码' } },
      { seq: 3, ts: 1200, event: { type: 'tool_call', id: 'c1', name: 'workspace_read_file', input: { path: 'src/auth.ts' }, status: 'completed', output: 'ok' } },
      { seq: 4, ts: 1300, event: { type: 'tool_call', id: 'c2', name: 'workspace_edit_file', input: { path: 'src/auth.ts', oldText: 'a', newText: 'b\nc' }, status: 'completed', output: 'edited' } },
      { seq: 5, ts: 1400, event: { type: 'tool_call', id: 'c3', name: 'workspace_run', input: { command: 'npm test' }, status: 'running' } },
    ];

    // 1. Active turn: no turn-fold yet; contiguous thinking + 3 tools are grouped into 1 live work-run (default collapsed)
    renderThread(container, inProgressRows, { hasActiveTurn: true, disclosureState });
    assert.equal(container.querySelectorAll('.turn-fold').length, 0);
    const liveRuns = container.querySelectorAll('.work-run');
    assert.equal(liveRuns.length, 1);
    assert.equal(liveRuns[0]!.open, false);
    assert.ok(liveRuns[0]!.className.includes('is-live'));
    const liveSummary = liveRuns[0]!.children[0]!.textContent;
    assert.match(liveSummary, /正在读取 1 个文件、修改 1 个文件、运行 1 条命令/);
    assert.match(liveSummary, /执行命令 · npm test/);

    // 2. Settled turn (including intermediate prose + auto_continue recovery + final answer):
    //    Everything before final answer collapses into a single Turn Fold line!
    const settledRows = [
      ...inProgressRows.slice(0, 4),
      { seq: 5, ts: 1400, event: { type: 'tool_call', id: 'c3', name: 'workspace_run', input: { command: 'npm test' }, status: 'completed', output: 'pass' } },
      { seq: 6, ts: 1500, event: { type: 'assistant_text', id: 'm-mid', engine: 'antigravity', text: '已完成第一阶段修改，继续核验。' } },
      { seq: 7, ts: 1600, event: { type: 'turn_end', ok: true, durationMs: 12000, toolCalls: { total: 3 } } },
      { seq: 8, ts: 1650, event: { type: 'turn_notice', code: 'auto_continue', title: '无人值守续跑', detail: '继续下一步' } },
      { seq: 9, ts: 1700, event: { type: 'thinking', id: 'th-2', text: '检查最终结果' } },
      { seq: 10, ts: 1800, event: { type: 'tool_call', id: 'c4', name: 'workspace_search', input: { pattern: 'login' }, status: 'completed', output: 'found' } },
      { seq: 11, ts: 1900, event: { type: 'assistant_text', id: 'm-final', engine: 'antigravity', text: '已彻底修复登录问题，所有测试通过。' } },
      { seq: 12, ts: 2000, event: { type: 'turn_end', ok: true, model: 'gemini-3-pro', durationMs: 8000, toolCalls: { total: 1 } } },
    ];

    renderThread(container, settledRows, { hasActiveTurn: false, disclosureState });

    // Top-level structure: [user-message, turn-fold (collapsed), final assistant-message, turn-meta]
    assert.equal(container.children.length, 4);
    assert.ok(container.children[0]!.className.includes('user-message'));
    assert.ok(container.children[1]!.className.includes('turn-fold'));
    assert.equal(container.children[1]!.open, false);
    assert.ok(container.children[2]!.className.includes('assistant-message'));
    assert.match(container.children[2]!.textContent, /已彻底修复登录问题/);
    assert.equal(container.children[3]!.className, 'turn-meta');
    assert.match(container.children[3]!.textContent, /4 次工具/);
    assert.match(container.children[3]!.textContent, /用时 20s/);

    const foldSummary = container.children[1]!.children[0]!.textContent;
    assert.match(foldSummary, /已工作 20s/);
    assert.match(foldSummary, /读取 1 个文件、修改 1 个文件、运行 1 条命令/);
    assert.match(foldSummary, /\+2/);

    // Intermediate prose is tucked inside the fold body, not cluttering top-level
    const foldNotes = container.children[1]!.querySelectorAll('.turn-fold-note');
    assert.equal(foldNotes.length, 1);
    assert.match(foldNotes[0]!.textContent, /第一阶段修改/);

    // 3. Expanding Turn Fold persists across re-renders via disclosureState
    container.children[1]!.open = true;
    container.children[1]!.dispatchEvent('toggle');
    assert.equal(disclosureState.turns.size, 1);

    const freshContainer = new MockNode('div');
    renderThread(freshContainer, settledRows, { hasActiveTurn: false, disclosureState });
    assert.equal(freshContainer.children[1]!.open, true, 'expanded turn state should survive switching sessions');
  });
});

test('prepending older tools and the user message keeps a partially loaded turn expanded', () => {
  withMockDocument(() => {
    const container = new MockNode('div');
    const disclosureState = { turns: new Set<string>(), runs: new Set<string>() };
    const rows = [
      { type: 'user_message', requestId: 'req', text: '查一下' },
      ...['a', 'b', 'c'].map(id => ({ type: 'tool_call', id, name: 'workspace_search', status: 'completed' })),
      { type: 'assistant_text', id: 'reply', text: '已查到' },
      { type: 'turn_end', ok: true },
    ].map((event, i) => ({ seq: i + 1, event }));
    renderThread(container, rows.slice(2), { disclosureState });
    for (const selector of ['.turn-fold', '.work-run']) {
      const node = container.querySelectorAll(selector)[0]!;
      node.open = true;
      node.dispatchEvent('toggle');
    }
    for (const start of [1, 0]) {
      renderThread(container, rows.slice(start), { disclosureState });
      assert.equal(container.querySelectorAll('.turn-fold')[0]!.open, true);
      assert.equal(container.querySelectorAll('.work-run')[0]!.open, true);
    }
  });
});

test('renderThread keeps plain Q&A unfold-free and keeps questions, media, and failures visible outside Turn Fold', () => {
  withMockDocument(() => {
    const container = new MockNode('div');
    const rows = [
      // Turn 1: Plain Q&A without tools or thinking -> zero turn-fold noise
      { seq: 1, ts: 1000, event: { type: 'user_message', requestId: 'qa-1', text: '你好' } },
      { seq: 2, ts: 1100, event: { type: 'assistant_text', id: 'a1', engine: 'codex', text: '你好！有什么可以帮您？' } },
      { seq: 3, ts: 1200, event: { type: 'turn_end', ok: true, durationMs: 500 } },

      // Turn 2: Tool work + interactive question_prompt + assistant_media -> question & media stay visible outside fold
      { seq: 4, ts: 2000, event: { type: 'user_message', requestId: 'qa-2', text: '帮我确认部署范围' } },
      { seq: 5, ts: 2100, event: { type: 'thinking', id: 'th-q', text: '看看配置' } },
      { seq: 6, ts: 2200, event: { type: 'tool_call', id: 'cq1', name: 'workspace_read_file', input: { path: 'package.json' }, status: 'completed', output: '{}' } },
      { seq: 7, ts: 2300, event: { type: 'assistant_text', id: 'a-preq', engine: 'codex', text: '部署前请确认：' } },
      {
        seq: 8,
        ts: 2400,
        event: {
          type: 'question_prompt',
          id: 'q1',
          engine: 'codex',
          questions: [{ id: 'scope', question: '部署范围？', options: [{ label: '全部' }, { label: '仅客户端' }] }],
        },
      },
      { seq: 9, ts: 2500, event: { type: 'turn_end', ok: true, durationMs: 3000 } },
    ];

    renderThread(container, rows, { hasActiveTurn: false });
    const folds = container.querySelectorAll('.turn-fold');
    assert.equal(folds.length, 1, 'only Turn 2 (which ran tools/thinking) should have a turn-fold');
    // Question card and its leading prose stay top-level (direct children of container)
    assert.ok(container.children.some(c => c.className.includes('ai-question-card')));
    assert.ok(container.children.some(c => c.className.includes('assistant-message') && c.textContent.includes('部署前请确认')));
  });
});

test('renderLive compactThinking starts collapsed with single-line live preview and updates dynamically', () => {
  withMockDocument(() => {
    const container = new MockNode('div');
    renderLive(container, { thinking: '## 第一步\n正在分析 thread.ts 里的事件结构', text: '' }, 'Antigravity', {
      compactThinking: true,
    });
    assert.equal(container.hidden, false);
    const details = container.children[0]!;
    assert.equal(details.open, false, 'compactThinking must start collapsed to avoid vertical clutter');
    assert.ok(details.className.includes('is-live-compact'));
    const summary = details.children[0]!;
    assert.match(summary.textContent, /思考中…/);
    assert.match(summary.textContent, /正在分析 thread\.ts 里的事件结构/);

    // Subsequent thinking delta updates preview in place while keeping collapsed state
    renderLive(
      container,
      { thinking: '## 第一步\n正在分析 thread.ts\n- 准备合并连续工具调用', text: '' },
      'Antigravity',
      { compactThinking: true },
    );
    assert.strictEqual(container.children[0], details);
    assert.equal(details.open, false);
    assert.match(details.children[0]!.textContent, /准备合并连续工具调用/);
  });
});
