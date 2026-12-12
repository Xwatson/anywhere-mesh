import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { renderThread, renderLive } from '../ui/thread.js';
import { buildLineDiff, parsePatchSections, renderMathNode, renderMermaidToSvg, svgToDataUrl } from '../ui/rich-render.js';
import { SessionHost } from '../../session-host/runtime.ts';
import { linuxWorkspace } from '../linux-workspace.ts';

const require = createRequire(import.meta.url);
const contract = require('../contract.cjs');

function makeCert(dir) {
  const certPath = join(dir, 'cert.pem');
  const keyPath = join(dir, 'key.pem');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes',
    '-keyout', keyPath, '-out', certPath, '-days', '1',
    '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1',
  ], { stdio: 'ignore' });
  return { certPath, keyPath };
}

function withMiniDom(fn) {
  class MiniNode {
    [key: string]: any;
    constructor(tag) {
      this.localName = tag;
      this.className = '';
      this.dataset = {};
      this.attributes = {};
      this.style = {};
      this.children = [];
      this._text = '';
      this.hidden = false;
    }
    set textContent(v) { this._text = String(v); this.children = []; }
    get textContent() { return this._text + this.children.map(c => (typeof c === 'string' ? c : c.textContent)).join(''); }
    setAttribute(k, v) { this.attributes[k] = String(v); if (k === 'class') this.className = String(v); }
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
      const out: any[] = [];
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
    return fn(MiniNode);
  } finally {
    globalThis.document = prevDoc;
  }
}

test('contract strictly validates openExternal, fetchAttachment, fetchWorkspaceImage, and saveImageFile', () => {
  const sid = randomUUID();
  const aid = randomUUID();

  // openExternal allows http, https, mailto and denies dangerous schemes
  assert.doesNotThrow(() => contract.validate('openExternal', { url: 'https://example.com/docs?q=1' }));
  assert.doesNotThrow(() => contract.validate('openExternal', { url: 'http://127.0.0.1:8080' }));
  assert.doesNotThrow(() => contract.validate('openExternal', { url: 'mailto:dev@example.com' }));
  for (const bad of ['javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,hi', 'ftp://example.com', 'https://a.com\nfoo', '']) {
    assert.throws(() => contract.validate('openExternal', { url: bad }));
  }

  // fetchAttachment & fetchWorkspaceImage
  assert.doesNotThrow(() => contract.validate('fetchAttachment', { sessionId: sid, attachmentId: aid }));
  assert.throws(() => contract.validate('fetchAttachment', { sessionId: sid, attachmentId: 'not-a-uuid' }));
  assert.doesNotThrow(() => contract.validate('fetchWorkspaceImage', { sessionId: sid, path: 'assets/icon.png' }));
  assert.throws(() => contract.validate('fetchWorkspaceImage', { sessionId: sid, path: 'bad\npath.png' }));

  // saveImageFile restricts to safe image MIME allowlist
  assert.doesNotThrow(() => contract.validate('saveImageFile', { name: 'logo.svg', mime: 'image/svg+xml', dataBase64: 'PHN2Zz48L3N2Zz4=' }));
  assert.throws(() => contract.validate('saveImageFile', { name: 'evil.html', mime: 'text/html', dataBase64: 'PGgxPmhpPC9oMT4=' }));
});

test('rich-render computes line diffs, parses patches, builds MathML, and renders Mermaid & SVG', () => {
  const diff = buildLineDiff('line1\noldLine\nline3', 'line1\nnewLineA\nnewLineB\nline3');
  assert.equal(diff.deletions, 1);
  assert.equal(diff.additions, 2);
  assert.ok(diff.rows.some(r => r.kind === 'del' && r.text === 'oldLine'));
  assert.ok(diff.rows.some(r => r.kind === 'add' && r.text === 'newLineB'));

  const patch = parsePatchSections([
    '*** Begin Patch',
    '*** Update File: src/app.js',
    '@@',
    ' const a = 1;',
    '-const b = 2;',
    '+const b = 3;',
    '+const c = 4;',
    '*** End Patch',
  ].join('\n'));
  assert.equal(patch.files.length, 1);
  assert.equal(patch.files[0].path, 'src/app.js');
  assert.equal(patch.additions, 2);
  assert.equal(patch.deletions, 1);

  const flowSvg = renderMermaidToSvg('flowchart LR\n  A[用户] --> B{Telra}\n  B -->|工具| C[(本地设备)]');
  assert.ok(flowSvg && flowSvg.startsWith('<svg') && flowSvg.includes('Telra') && flowSvg.includes('本地设备'));

  const seqSvg = renderMermaidToSvg('sequenceDiagram\n  participant U as 用户\n  participant A as Agent\n  U->>A: 生成图标\n  A-->>U: 展示图片');
  assert.ok(seqSvg && seqSvg.includes('生成图标') && seqSvg.includes('展示图片'));

  const stateSvg = renderMermaidToSvg('stateDiagram-v2\n  [*] --> Idle\n  Idle --> Running : start\n  Running --> [*]');
  assert.ok(stateSvg && stateSvg.includes('Running'));

  const pieSvg = renderMermaidPieCheck();
  assert.ok(pieSvg && pieSvg.includes('占比'));

  const svgUrl = svgToDataUrl('<svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/></svg>');
  assert.ok(svgUrl && svgUrl.startsWith('data:image/svg+xml;base64,'));

  withMiniDom(() => {
    const mathEl = renderMathNode('\\frac{\\alpha + \\sqrt{x^2 + 1}}{2}', true);
    assert.equal(mathEl.className, 'md-math-block');
    const tags = mathEl.querySelectorAll(n => true).map(n => n.localName);
    assert.ok(tags.includes('math'));
    assert.ok(tags.includes('mfrac'));
    assert.ok(tags.includes('msqrt'));
    assert.ok(tags.includes('msup'));
  });
});

function renderMermaidPieCheck() {
  return renderMermaidToSvg('pie title 占比\n  "前端" : 60\n  "后端" : 40');
}

test('renderThread renders images, external links, SVG/Mermaid previews, MathML, diffs, footnotes, details, and desktop deferred attachments', () => {
  const sid = randomUUID();
  const attId = randomUUID();
  const toolImgId = randomUUID();
  const mediaImgId = randomUUID();

  withMiniDom(MiniNode => {
    const webBox = new MiniNode('div');
    const md = [
      '外链 [Telra Docs](https://example.com/docs) 与联系 <mailto:hi@example.com> 和引用链接 [OpenCode][oc]。',
      '',
      '工作区图片：![新图标](src/account-devices/ui/icon.svg)',
      '外部图片：![远程图](https://cdn.example.com/demo.png)',
      '行内公式：$E = mc^2$，价格 $5 到 $10 不应误判，按键 <kbd>Ctrl+K</kbd> 与 ==高亮文本==[^1]。',
      '',
      '$$',
      '\\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}',
      '$$',
      '',
      '<details>',
      '<summary>点击展开架构说明</summary>',
      '',
      '- 支持全平台渲染',
      '</details>',
      '',
      '```mermaid',
      'flowchart TD',
      '  A[输入] --> B[渲染]',
      '```',
      '',
      '```svg',
      '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="10" fill="#10b981"/></svg>',
      '```',
      '',
      '[oc]: https://opencode.ai',
      '[^1]: 这是脚注说明。',
    ].join('\n');

    const rows = [
      {
        seq: 1,
        event: {
          type: 'user_message',
          text: '给我看看图标和改动',
          attachments: [{ id: attId, name: 'ref.png', mime: 'image/png', size: 1234 }],
        },
      },
      {
        seq: 2,
        event: {
          type: 'tool_call',
          id: 'call-edit',
          name: 'workspace_edit_file',
          input: { path: 'src/app.js', oldText: 'const x = 1;', newText: 'const x = 2;\nconst y = 3;' },
          status: 'completed',
          output: 'Updated src/app.js',
        },
      },
      {
        seq: 3,
        event: {
          type: 'tool_call',
          id: 'call-shot',
          name: 'browser_screenshot',
          input: { target: 'builtin' },
          status: 'completed',
          output: 'Captured screenshot',
          images: [{ id: toolImgId, name: 'browser_screenshot-1.png', mime: 'image/png', size: 4096 }],
        },
      },
      {
        seq: 4,
        event: {
          type: 'assistant_media',
          engine: 'antigravity',
          caption: '新设计的 Telra 图标预览',
          images: [{ id: mediaImgId, name: 'icon.svg', path: 'src/account-devices/ui/icon.svg', mime: 'image/svg+xml', size: 8000 }],
        },
      },
      {
        seq: 5,
        event: { type: 'assistant_text', id: 'm1', engine: 'antigravity', text: md },
      },
    ];

    renderThread(webBox, rows, { sessionId: sid, isWeb: true, workspaceRoot: '/repo' });

    // Workspace & HTTPS images rendered as interactive figures
    const inlineImgs = webBox.querySelectorAll(n => n.localName === 'img' && n.className === 'md-inline-img');
    assert.equal(inlineImgs.length, 2);
    assert.equal(inlineImgs[0].src, `/api/sessions/${sid}/workspace-image?path=src%2Faccount-devices%2Fui%2Ficon.svg`);
    assert.equal(inlineImgs[1].src, 'https://cdn.example.com/demo.png');
    assert.equal(inlineImgs[1].attributes.referrerpolicy, 'no-referrer');

    // Tool screenshot & assistant_media galleries
    const galleryImgs = webBox.querySelectorAll(n => n.localName === 'img' && n.className === 'media-gallery-img');
    assert.equal(galleryImgs.length, 2);
    assert.ok(galleryImgs.some(i => i.src === `/api/sessions/${sid}/attachments/${toolImgId}`));
    assert.ok(galleryImgs.some(i => i.src === `/api/sessions/${sid}/attachments/${mediaImgId}`));

    // Diff tool card renders colored add/del rows and +2/-1 badge
    assert.ok(webBox.querySelectorAll(n => n.className === 'tool-diff-row add').length >= 2);
    assert.ok(webBox.querySelectorAll(n => n.className === 'tool-diff-row del').length >= 1);
    assert.ok(webBox.querySelectorAll(n => n.className === 'stat-add').some(n => n.textContent === '+2'));

    // Mermaid & SVG diagrams render visual preview stages with toggle buttons
    const diagramImgs = webBox.querySelectorAll(n => n.localName === 'img' && n.className === 'md-diagram-img');
    assert.equal(diagramImgs.length, 2);
    assert.ok(diagramImgs.every(i => i.src.startsWith('data:image/svg+xml;base64,')));

    // MathML inline + block (and $5..$10 not misparsed as math)
    assert.equal(webBox.querySelectorAll(n => n.className === 'md-math-inline').length, 1);
    assert.equal(webBox.querySelectorAll(n => n.className === 'md-math-block').length, 1);
    assert.ok(webBox.textContent.includes('价格 $5 到 $10'));

    // Reference links, mailto, kbd, mark, details, footnotes
    const links = webBox.querySelectorAll(n => n.localName === 'a' && n.className === 'md-link');
    assert.ok(links.some(a => a.href === 'https://opencode.ai/' && a.textContent === 'OpenCode'));
    assert.ok(links.some(a => a.href === 'mailto:hi@example.com'));
    assert.equal(webBox.querySelectorAll(n => n.localName === 'kbd' && n.textContent === 'Ctrl+K').length, 1);
    assert.equal(webBox.querySelectorAll(n => n.localName === 'mark' && n.textContent === '高亮文本').length, 1);
    assert.equal(webBox.querySelectorAll(n => n.localName === 'details' && n.className === 'md-details').length, 1);
    assert.equal(webBox.querySelectorAll(n => n.className === 'md-footnotes').length, 1);

    // Desktop mode (isWeb: false) emits deferred media attributes so history images load via IPC!
    const desktopBox = new MiniNode('div');
    renderThread(desktopBox, rows, { sessionId: sid, isWeb: false, workspaceRoot: '/repo' });
    const deferredAtts = desktopBox.querySelectorAll(n => n.localName === 'img' && n.dataset.deferredMedia === 'attachment');
    assert.equal(deferredAtts.length, 3); // user attachment + tool image + assistant_media
    const deferredWs = desktopBox.querySelectorAll(n => n.localName === 'img' && n.dataset.deferredMedia === 'workspace');
    assert.equal(deferredWs.length, 1);
    assert.equal(deferredWs[0].dataset.wsImgPath, 'src/account-devices/ui/icon.svg');

    // renderLive also passes sessionId/isWeb for streaming workspace images
    const liveBox = new MiniNode('div');
    renderLive(liveBox, { text: '![实时图](assets/logo.png)', thinking: '' }, 'Telra', { sessionId: sid, isWeb: true });
    assert.equal(liveBox.querySelectorAll(n => n.localName === 'img' && n.src.includes('workspace-image')).length, 1);
  });
});

test('SessionHost & HTTP host serve workspace PNG/SVG images securely and presentWorkspaceImages persists attachments', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'omni-media-e2e-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const projectRoot = join(dir, 'project');
  mkdirSync(join(projectRoot, 'assets'), { recursive: true });
  // Minimal valid 1x1 PNG
  const pngBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  const svgText = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#10b981"/></svg>';
  writeFileSync(join(projectRoot, 'assets/dot.png'), pngBytes);
  writeFileSync(join(projectRoot, 'assets/logo.svg'), svgText, 'utf8');
  writeFileSync(join(projectRoot, 'secret.txt'), 'not an image', 'utf8');

  // Full HTTP server + DeviceClient E2E for workspace-image, fetchAttachment, presentWorkspaceImages, and saveToolImages
  const authDir = join(dir, 'auth');
  const srvState = join(dir, 'srv-state');
  const devState = join(dir, 'dev-state');
  mkdirSync(authDir, { recursive: true });
  mkdirSync(srvState, { recursive: true });
  const { certPath, keyPath } = makeCert(dir);
  process.env.DATA_DIR = authDir;
  const { createUser } = await import('../auth.ts');
  const { db } = await import('../auth-db.ts');
  const { startServer } = await import('../host.ts');
  const { DeviceClient } = await import('../client.ts');

  createUser('media-tester', 'StrongPass123!', true);
  const srv = await startServer({
    host: '127.0.0.1', port: 0, cert: certPath, key: keyPath,
    stateDir: srvState,
    mcpPath: join(import.meta.dirname, '../wan/mcp.mjs'),
  });
  t.after(async () => { await srv.close(); db.close(); });

  const url = `https://127.0.0.1:${srv.port}`;
  const client = new DeviceClient({ name: 'Media Dev', url, ca: certPath, stateDir: devState, projects: [{ label: 'Proj', path: projectRoot }] }, linuxWorkspace());
  t.after(async () => { await client.suspend(); });
  await client.control('login', { username: 'media-tester', password: 'StrongPass123!' });

  let st;
  for (let i = 0; i < 30; i++) {
    st = await client.control('state');
    if (st.projects[0]?.ready) break;
    await new Promise(r => setTimeout(r, 100));
  }
  assert.ok(st.projects[0]?.ready);
  const pid = st.projects[0].id;

  const httpSession = await client.control('create', { workspaceId: pid, requestId: randomUUID(), title: 'HTTP Media' });

  // Revoked workspace must refuse workspace image read
  await assert.rejects(() => client.control('fetchWorkspaceImage', { sessionId: httpSession.id, path: 'assets/dot.png' }), /LOCAL_PERMISSION_REQUIRED/);

  // Grant read permission -> wait for broker sync -> PNG and SVG work end-to-end
  await client.control('permission', { workspaceId: pid, mode: 'read' });
  for (let i = 0; i < 30; i++) {
    st = await client.control('state');
    if (st.projects[0]?.mode === 'read') break;
    await new Promise(r => setTimeout(r, 50));
  }
  assert.equal(st.projects[0]?.mode, 'read');
  const fetchedPng = await client.control('fetchWorkspaceImage', { sessionId: httpSession.id, path: 'assets/dot.png' });
  assert.equal(fetchedPng.mime, 'image/png');
  assert.deepEqual(Buffer.from(fetchedPng.dataBase64, 'base64'), pngBytes);

  const fetchedSvg = await client.control('fetchWorkspaceImage', { sessionId: httpSession.id, path: 'assets/logo.svg' });
  assert.equal(fetchedSvg.mime, 'image/svg+xml');
  assert.ok(Buffer.from(fetchedSvg.dataBase64, 'base64').toString('utf8').includes('<svg'));

  // Path traversal and non-image file rejected
  await assert.rejects(() => client.control('fetchWorkspaceImage', { sessionId: httpSession.id, path: '../etc/passwd' }), /INVALID_IMAGE_PATH/);
  await assert.rejects(() => client.control('fetchWorkspaceImage', { sessionId: httpSession.id, path: 'secret.txt' }), /UNSUPPORTED_IMAGE_FORMAT/);

  // Upload & fetchAttachment roundtrip for desktop history image hydration
  const uploaded = await client.control('uploadAttachment', {
    sessionId: httpSession.id,
    name: 'icon.svg',
    mime: 'image/svg+xml',
    dataBase64: Buffer.from(svgText, 'utf8').toString('base64'),
  });
  const fetchedAtt = await client.control('fetchAttachment', { sessionId: httpSession.id, attachmentId: uploaded.id });
  assert.equal(fetchedAtt.mime, 'image/svg+xml');
  assert.equal(Buffer.from(fetchedAtt.dataBase64, 'base64').toString('utf8'), svgText);

  // Direct SessionHost.saveToolImages check on isolated host
  const fakeWsId = randomUUID();
  const directHost = new SessionHost({
    stateDir: join(dir, 'direct-host'),
    workspaces: [{ id: fakeWsId, accountId: '1', deviceId: randomUUID(), label: 'fake', brokerDir: dir }],
  });
  t.after(() => directHost.close());
  const directSession = directHost.create({ requestId: randomUUID(), workspaceId: fakeWsId, title: 'ToolImg' });
  const savedToolImgs = await directHost.saveToolImages(directSession.id, [
    { type: 'image', mimeType: 'image/png', data: pngBytes.toString('base64') },
    { type: 'text', text: 'ok' },
  ], 'browser_screenshot');
  assert.equal(savedToolImgs.length, 1);
  assert.match(savedToolImgs[0].name, /^browser_screenshot-1\.png$/);
});
