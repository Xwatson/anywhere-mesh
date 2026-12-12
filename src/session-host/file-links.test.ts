import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { grantFor } from '../execution/grants.ts';
import { SessionHost } from './runtime.ts';
import { AntigravityTurns } from './antigravity-turns.ts';
import { sanitizeHostPlaceholderLinks } from './file-links.ts';
import { renderLive, renderThread } from '../account-devices/ui/thread.js';

class MiniNode {
  localName: string;
  className = '';
  dataset: Record<string, any> = {};
  attributes: Record<string, string> = {};
  style: Record<string, string> = {};
  children: any[] = [];
  _text = '';

  constructor(tag: string) {
    this.localName = tag;
  }
  set textContent(v: any) { this._text = String(v); this.children = []; }
  get textContent(): string { return this._text + this.children.map((c) => (typeof c === 'string' ? c : c.textContent)).join(''); }
  setAttribute(k: string, v: any) { this.attributes[k] = String(v); }
  append(...items: any[]) {
    for (const it of items) {
      if (typeof it === 'string') { if (it) this.children.push(it); }
      else if (it?.localName === '#fragment') this.children.push(...it.children);
      else if (it) this.children.push(it);
    }
  }
  replaceChildren(...items: any[]) { this.children = []; this._text = ''; this.append(...items); }
  querySelectorAll(pred: any): any[] {
    if (typeof pred === 'string') return [];
    const out: any[] = [];
    const visit = (n: any) => {
      if (!n || typeof n === 'string') return;
      if (pred(n)) out.push(n);
      for (const c of n.children || []) visit(c);
    };
    visit(this);
    return out;
  }
}

async function waitFor<T>(pred: () => Promise<T | null | undefined | false> | T | null | undefined | false, timeoutMs = 5000, stepMs = 20): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await pred();
    if (val) return val;
    await delay(stepMs);
  }
  throw Error('WAIT_FOR_TIMEOUT');
}

test('sanitizeHostPlaceholderLinks strips server placeholder roots from markdown & bare file links without touching code or real paths', () => {
  const input = [
    '👉 **[pingcode-com-redesign-architecture.md](file:///var/lib/anywhere-wan-agy/docs/pingcode-com-redesign-architecture.md)**',
    '- 行号与空格：[my doc.md](file:///var/lib/anywhere-wan-agy/docs/my%20doc.md#L10-L20)',
    '- 标签本身带占位前缀：[/var/lib/anywhere-wan-agy/docs/a.md](file:///var/lib/anywhere-wan-agy/docs/a.md)',
    '- 无协议绝对占位路径：[b.md](/var/lib/anywhere-wan-agy/docs/b.md#L3)',
    '- 根目录：[root](file:///var/lib/anywhere-wan-agy/) 与 [codex](file:///var/lib/anywhere-wan-codex/src/app.js#L5)',
    '- 裸链：file:///var/lib/anywhere-wan-agy/docs/bare.md#L12。',
    '- 尖括号：<file:///var/lib/anywhere-wan-agy/docs/angle.md>',
    '- 自定义 cwd：[custom.txt](file:///tmp/custom-host-cwd/sub/custom.txt)',
    '- 前缀边界不误伤：[other.md](file:///var/lib/anywhere-wan-agy-other/foo.md)',
    '- 真实设备路径不误伤：[real.md](file:///vol1/1000/workspace/real.md#L2)',
    '- 行内代码不误伤：`[stay.md](file:///var/lib/anywhere-wan-agy/stay.md)` 与 `WorkingDirectory=/var/lib/anywhere-wan-agy`',
    '',
    '```md',
    '[fenced.md](file:///var/lib/anywhere-wan-agy/fenced.md)',
    'file:///var/lib/anywhere-wan-agy/raw.md',
    '```',
  ].join('\n');

  const out = sanitizeHostPlaceholderLinks(input, '/tmp/custom-host-cwd');
  const lines = out.split('\n');

  assert.equal(lines[0], '👉 **[pingcode-com-redesign-architecture.md](docs/pingcode-com-redesign-architecture.md)**');
  assert.equal(lines[1], '- 行号与空格：[my doc.md](docs/my%20doc.md#L10-L20)');
  assert.equal(lines[2], '- 标签本身带占位前缀：[docs/a.md](docs/a.md)');
  assert.equal(lines[3], '- 无协议绝对占位路径：[b.md](docs/b.md#L3)');
  assert.equal(lines[4], '- 根目录：[root](.) 与 [codex](src/app.js#L5)');
  assert.equal(lines[5], '- 裸链：[bare.md](docs/bare.md#L12)。');
  assert.equal(lines[6], '- 尖括号：[angle.md](docs/angle.md)');
  assert.equal(lines[7], '- 自定义 cwd：[custom.txt](sub/custom.txt)');
  assert.equal(lines[8], '- 前缀边界不误伤：[other.md](file:///var/lib/anywhere-wan-agy-other/foo.md)');
  assert.equal(lines[9], '- 真实设备路径不误伤：[real.md](file:///vol1/1000/workspace/real.md#L2)');
  assert.equal(lines[10], '- 行内代码不误伤：`[stay.md](file:///var/lib/anywhere-wan-agy/stay.md)` 与 `WorkingDirectory=/var/lib/anywhere-wan-agy`');
  assert.equal(lines[13], '[fenced.md](file:///var/lib/anywhere-wan-agy/fenced.md)');
  assert.equal(lines[14], 'file:///var/lib/anywhere-wan-agy/raw.md');
});

test('renderThread & renderLive strip server placeholder roots, resolve local workspaceRoot, parse relative #L ranges, and sanitize copy button', () => {
  const prevDoc = (globalThis as any).document;
  (globalThis as any).document = {
    createElement: (tag: string) => new MiniNode(tag),
    createElementNS: (_ns: string, tag: string) => new MiniNode(tag),
    createTextNode: (str: string) => String(str),
    createDocumentFragment: () => new MiniNode('#fragment'),
  };
  try {
    const md = [
      '👉 **[pingcode-com-redesign-architecture.md](file:///var/lib/anywhere-wan-agy/docs/pingcode-com-redesign-architecture.md)**',
      '- 相对带行号：[notes.md](docs/my%20notes.md#L10-L20)',
      '- Codex 裸链：file:///var/lib/anywhere-wan-codex/src/index.mjs#L42',
      '- 真实路径：[real.txt](file:///vol1/1000/workspace/real.txt#L5)',
      '',
      '```ini',
      'WorkingDirectory=/var/lib/anywhere-wan-agy',
      '```',
    ].join('\n');

    const webBox = new MiniNode('div');
    renderThread(webBox as any, [{ seq: 1, event: { type: 'assistant_text', id: 'm1', engine: 'antigravity', text: md } }], { isWeb: true } as any);
    const webChips = webBox.querySelectorAll((n: any) => n.className === 'md-file');
    assert.equal(webChips.length, 4);
    assert.equal(webChips[0].dataset.copyText, 'docs/pingcode-com-redesign-architecture.md');
    assert.equal(webChips[0].dataset.rawUrl, undefined);
    assert.equal(webChips[1].dataset.copyText, 'docs/my notes.md');
    assert.equal(webChips[1].dataset.lineRange, '10-20');
    assert.equal(webChips[1].dataset.rawUrl, undefined);
    assert.equal(webChips[1].textContent, 'notes.md:10-20');
    assert.equal(webChips[2].dataset.copyText, 'src/index.mjs');
    assert.equal(webChips[2].dataset.lineRange, '42');
    assert.equal(webChips[2].dataset.rawUrl, undefined);
    assert.equal(webChips[3].dataset.copyText, '/vol1/1000/workspace/real.txt');
    assert.equal(webChips[3].dataset.rawUrl, 'file:///vol1/1000/workspace/real.txt#L5');

    const copyBtn = webBox.querySelectorAll((n: any) => n.className.includes('msg-copy-btn'))[0];
    assert.ok(copyBtn.dataset.copyText.includes('(docs/pingcode-com-redesign-architecture.md)'));
    assert.ok(!copyBtn.dataset.copyText.includes('file:///var/lib/anywhere-wan-agy'));
    assert.ok(copyBtn.dataset.copyText.includes('WorkingDirectory=/var/lib/anywhere-wan-agy'));

    const posixBox = new MiniNode('div');
    renderThread(posixBox as any, [{ seq: 1, event: { type: 'assistant_text', id: 'm2', engine: 'antigravity', text: md } }], {
      isWeb: false,
      workspaceRoot: '/Users/walker/Documents/pingcode',
    } as any);
    const posixChips = posixBox.querySelectorAll((n: any) => n.className === 'md-file');
    assert.equal(posixChips[0].dataset.copyText, '/Users/walker/Documents/pingcode/docs/pingcode-com-redesign-architecture.md');
    assert.equal(posixChips[1].dataset.copyText, '/Users/walker/Documents/pingcode/docs/my notes.md');
    assert.equal(posixChips[1].dataset.lineRange, '10-20');
    assert.equal(posixChips[2].dataset.copyText, '/Users/walker/Documents/pingcode/src/index.mjs');
    assert.equal(posixChips[3].dataset.copyText, '/vol1/1000/workspace/real.txt');

    const winBox = new MiniNode('div');
    renderThread(winBox as any, [{ seq: 1, event: { type: 'assistant_text', id: 'm3', engine: 'antigravity', text: md } }], {
      isWeb: false,
      workspaceRoot: 'D:\\Projects\\pingcode',
    } as any);
    const winChips = winBox.querySelectorAll((n: any) => n.className === 'md-file');
    assert.equal(winChips[0].dataset.copyText, 'D:\\Projects\\pingcode\\docs\\pingcode-com-redesign-architecture.md');
    assert.equal(winChips[1].dataset.copyText, 'D:\\Projects\\pingcode\\docs\\my notes.md');

    const liveBox = new MiniNode('div');
    renderLive(
      liveBox as any,
      { thinking: '', text: '正在输出 [arch.md](file:///var/lib/anywhere-wan-agy/docs/arch.md#L8)' },
      'Antigravity',
      { workspaceRoot: '/Users/walker/Documents/pingcode' } as any,
    );
    const liveChips = liveBox.querySelectorAll((n: any) => n.className === 'md-file');
    assert.equal(liveChips.length, 1);
    assert.equal(liveChips[0].dataset.copyText, '/Users/walker/Documents/pingcode/docs/arch.md');
    assert.equal(liveChips[0].dataset.lineRange, '8');
    assert.equal(liveChips[0].dataset.rawUrl, undefined);
  } finally {
    (globalThis as any).document = prevDoc;
  }
});

test('AntigravityTurns instructs relative file links and strips placeholder cwd links before persisting assistant_text', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'anywhere-agy-links-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const wsId = randomUUID();
  const deviceId = randomUUID();
  const grant = grantFor({ accountId: '1', deviceId, workspaceId: wsId }, 'execute', 1);
  const host = new SessionHost({
    stateDir: dir,
    accountId: '1',
    requireDeviceBinding: true,
    workspaces: [{ id: wsId, label: 'pingcode-repo', brokerDir: join(dir, 'broker'), grant }],
    launchLimiterOptions: { minDelayMs: 0, maxDelayMs: 0 },
  });
  host.broker = async (_w, method) =>
    method === 'workspace'
      ? { phase: 'ready', confirmed: true, label: 'pingcode-repo', grant, blockers: [], unknownOperations: [], activeOperations: [], sandbox: { network: true, readOnly: false } }
      : { ok: true };
  host.preloadProjectDocs = async () => [];
  t.after(() => host.close());

  let capturedSystemPrompt = '';
  const agySock = join(dir, 'agy.sock');
  const server = createNetServer((sock) => {
    sock.on('error', () => {});
    const rl = createInterface({ input: sock });
    const send = (obj: unknown) => { if (!sock.destroyed) sock.write(JSON.stringify({ jsonrpc: '2.0', ...(obj as any) }) + '\n'); };
    let sid: string | null = null;
    rl.on('line', (line) => {
      const m = JSON.parse(line);
      if (m.method === 'initialize') { send({ id: m.id, result: { protocolVersion: 1 } }); return; }
      if (m.method === 'session/new') {
        sid = 'agy-links-1';
        capturedSystemPrompt = m.params?._meta?.antigravity?.systemPrompt?.append ?? '';
        send({ id: m.id, result: { sessionId: sid, models: { currentModelId: 'gemini-4-neon-high', availableModels: [] } } });
        return;
      }
      if (m.method === 'session/prompt') {
        const reply = [
          '文档已保存：',
          '👉 **[pingcode-com-redesign-architecture.md](file:///var/lib/anywhere-wan-agy/docs/pingcode-com-redesign-architecture.md)**',
          `以及 [local.md](file://${dir}/docs/local.md#L5-L9)`,
        ].join('\n');
        send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } } } });
        send({ id: m.id, result: { stopReason: 'end_turn' } });
      }
    });
  });
  await new Promise<void>((r) => server.listen(agySock, r));
  t.after(() => server.close());

  host.antigravity = new AntigravityTurns(host, agySock, dir, { mcpDir: dir });
  const session = host.create({ requestId: randomUUID(), workspaceId: wsId, title: 'link-test', options: { agent: 'antigravity' } });
  await host.send(session.id, { requestId: randomUUID(), text: '生成架构文档' });

  const endRow = await waitFor(() => host.store.page(session.id, 0).events.find((r) => r.event.type === 'turn_end'));
  assert.equal(endRow.event.ok, true);

  assert.match(capturedSystemPrompt, /workspace-relative markdown links/);
  assert.ok(capturedSystemPrompt.includes(dir), 'system prompt should explicitly name the host placeholder cwd');
  assert.ok(capturedSystemPrompt.includes('internal reasoning / thinking summaries'));
  assert.ok(capturedSystemPrompt.includes('简体中文'));

  const persistedText = host.store.page(session.id, 0).events
    .filter((r) => r.event.type === 'assistant_text')
    .map((r) => r.event.text)
    .join('');
  assert.ok(persistedText.includes('[pingcode-com-redesign-architecture.md](docs/pingcode-com-redesign-architecture.md)'), persistedText);
  assert.ok(persistedText.includes('[local.md](docs/local.md#L5-L9)'), persistedText);
  assert.ok(!persistedText.includes('/var/lib/anywhere-wan-agy'), persistedText);
  assert.ok(!persistedText.includes(dir), persistedText);
});
