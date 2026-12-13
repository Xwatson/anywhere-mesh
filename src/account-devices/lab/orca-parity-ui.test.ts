import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const uiDir = fileURLToPath(new URL('../ui/', import.meta.url));
const indexHtml = readFileSync(uiDir + 'index.html', 'utf8');
const styleCss = readFileSync(uiDir + 'style.css', 'utf8');
const appTs = readFileSync(uiDir + 'app.ts', 'utf8');

test('Orca parity UI includes Command Palette, shortcuts dialog, rail filters, attention inbox, status bar, Files/Git dock, thread search, and appearance controls', () => {
  // Command Palette & Shortcuts
  assert.match(indexHtml, /id="palette-tabs"/);
  assert.match(indexHtml, /id="shortcuts-dialog"/);
  assert.match(indexHtml, /data-shortcut="Mod\+K"/);
  assert.match(indexHtml, /data-shortcut="Mod\+N"/);
  assert.match(styleCss, /--jump-palette-selected:/);

  // Rail filters, pinning, attention inbox & 24px status bar
  assert.match(indexHtml, /id="rail-filter-bar"/);
  assert.match(indexHtml, /id="titlebar-attention-btn"/);
  assert.match(indexHtml, /id="attention-popover"/);
  assert.match(indexHtml, /id="status-bar"/);
  assert.match(indexHtml, /id="sb-git-btn"/);
  assert.match(styleCss, /--activity-bell-dot:/);
  assert.match(styleCss, /--status-bar-height:\s*24px/);

  // 4-tab right dock with Files & Git Diff + In-thread search + Appearance + Composer popup
  assert.match(indexHtml, /id="dock-tab-files"/);
  assert.match(indexHtml, /id="dock-panel-files"/);
  assert.match(indexHtml, /id="dock-file-preview"/);
  assert.match(indexHtml, /id="thread-search-bar"/);
  assert.match(indexHtml, /id="composer-popup"/);
  assert.match(indexHtml, /id="appearance-dialog"/);
  assert.match(indexHtml, /id="export-session-btn"/);

  // Orca styleguide tokens & reduced motion
  assert.match(styleCss, /--git-added:/);
  assert.match(styleCss, /--git-modified:/);
  assert.match(styleCss, /--chat-font-size:/);
  assert.match(styleCss, /@media \(prefers-reduced-motion: reduce\)/);

  // Wiring in app.ts
  assert.match(appTs, /case 'workspaceInspect':/);
  assert.match(appTs, /function openAppearanceDialog\(/);
  assert.match(appTs, /async function exportCurrentSessionMarkdown\(/);
  assert.match(appTs, /action\('saveTextFile',/);
  assert.match(appTs, /function submitComposer\(/);
  assert.match(appTs, /let dockSearchOverride:/);
  assert.match(appTs, /function openThreadSearch\(/);
  assert.match(appTs, /function loadDockFilesPanel\(/);
  assert.match(appTs, /function updateComposerPopup\(/);

  // v0.12.0: Orca MCP parity (OAuth, smart paste, workspace scope, project .mcp.json) & local project Skills
  assert.match(indexHtml, /id="dock-project-mcp-section"/);
  assert.match(indexHtml, /id="dock-project-mcp-import-all"/);
  assert.match(indexHtml, /id="dock-skills-card"/);
  assert.match(indexHtml, /id="dock-skills-list"/);
  assert.match(indexHtml, /id="plugin-f-oauth-client-id"/);
  assert.match(appTs, /function renderDockSkillsPanel\(/);
  assert.match(appTs, /function applyProjectSkillToDraft\(/);
  assert.match(appTs, /action\('pluginsOAuthStart'/);
  assert.match(appTs, /action\('pluginsSetWorkspaceScope'/);
  assert.match(appTs, /action\('pluginsImportProjectMcp'/);
});
