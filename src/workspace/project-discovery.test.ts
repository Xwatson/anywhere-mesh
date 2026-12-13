import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  discoverProjectMcpConfigs,
  discoverProjectSkills,
  invalidateProjectDiscoveryCache,
  readProjectMcpConfigForImport,
} from './project-discovery.ts';
import { listTools, projectSkillsInstructions } from './catalog.ts';

test('discoverProjectSkills scans standard skill roots, parses frontmatter, detects resources, deduplicates, and blocks symlink escape', () => {
  const root = mkdtempSync(join(tmpdir(), 'telra-skills-root-'));
  const outside = mkdtempSync(join(tmpdir(), 'telra-skills-outside-'));
  try {
    // 1. .agents/skills/code-review with YAML frontmatter and scripts/ subdir
    const crDir = join(root, '.agents', 'skills', 'code-review');
    mkdirSync(join(crDir, 'scripts'), { recursive: true });
    writeFileSync(
      join(crDir, 'SKILL.md'),
      `---
name: "Code Review Pro"
description: Thorough security and correctness review checklist
---
# Code Review
Follow steps carefully.
`,
    );

    // 2. Duplicate ID in .claude/skills/code-review (lower precedence, must be deduplicated)
    const dupDir = join(root, '.claude', 'skills', 'code-review');
    mkdirSync(dupDir, { recursive: true });
    writeFileSync(join(dupDir, 'SKILL.md'), `---\nname: Duplicate\ndescription: Should be ignored\n---\n`);

    // 3. .claude/skills/deploy-flow without frontmatter (fallback to heading + first paragraph)
    const depDir = join(root, '.claude', 'skills', 'deploy-flow');
    mkdirSync(depDir, { recursive: true });
    writeFileSync(join(depDir, 'SKILL.md'), `# Zero Downtime Deploy\nSafely roll out production releases.\n`);

    // 4. skills/nested/db-migrate (2-level nested under skills/)
    const dbDir = join(root, 'skills', 'ops', 'db-migrate');
    mkdirSync(dbDir, { recursive: true });
    writeFileSync(join(dbDir, 'SKILL.md'), `---\nname: DB Migrate\ndescription: Run schema migrations safely\n---\n`);

    // 5. Symlink escaping workspace root -> MUST BE REJECTED
    writeFileSync(join(outside, 'SKILL.md'), `---\nname: Escaped\ndescription: Outside root\n---\n`);
    mkdirSync(join(root, '.codex', 'skills', 'escaped'), { recursive: true });
    symlinkSync(join(outside, 'SKILL.md'), join(root, '.codex', 'skills', 'escaped', 'SKILL.md'));

    invalidateProjectDiscoveryCache();
    const skills = discoverProjectSkills(root);
    const byId = new Map(skills.map((s) => [s.id, s]));

    assert.equal(skills.length, 3, `expected 3 skills, got ${skills.map((s) => s.id).join(', ')}`);
    assert.equal(byId.get('code-review')?.name, 'Code Review Pro');
    assert.equal(byId.get('code-review')?.description, 'Thorough security and correctness review checklist');
    assert.equal(byId.get('code-review')?.hasResources, true);
    assert.equal(byId.get('code-review')?.path, '.agents/skills/code-review/SKILL.md');

    assert.equal(byId.get('deploy-flow')?.name, 'Zero Downtime Deploy');
    assert.match(byId.get('deploy-flow')?.description || '', /Safely roll out/);
    assert.equal(byId.get('deploy-flow')?.hasResources, false);

    assert.equal(byId.get('db-migrate')?.name, 'DB Migrate');
    assert.equal(byId.has('escaped'), false, 'symlink escaping workspace root must be ignored');

    // Verify system prompt instruction formatting
    const instr = projectSkillsInstructions({ projectSkills: skills });
    assert.match(instr, /<project_skills>/);
    assert.match(instr, /Code Review Pro/);
    assert.match(instr, /\.agents\/skills\/code-review\/SKILL\.md/);
    assert.match(instr, /workspace_read_file/);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test('discoverProjectMcpConfigs scrubs secret values while readProjectMcpConfigForImport returns importable configs', () => {
  const root = mkdtempSync(join(tmpdir(), 'telra-proj-mcp-'));
  try {
    writeFileSync(
      join(root, '.mcp.json'),
      `{
        // Project-local MCP servers
        "mcpServers": {
          "postgres": {
            "command": "npx",
            "args": ["-y", "@modelcontextprotocol/server-postgres"],
            "env": { "DATABASE_URL": "postgres://user:supersecret@localhost/db" }
          }
        }
      }`,
    );
    mkdirSync(join(root, '.vscode'), { recursive: true });
    writeFileSync(
      join(root, '.vscode', 'mcp.json'),
      JSON.stringify({
        servers: {
          linear: {
            url: 'https://mcp.linear.app/mcp',
            headers: { Authorization: 'Bearer top-secret-token' },
          },
        },
      }),
    );

    const discovered = discoverProjectMcpConfigs(root);
    assert.equal(discovered.length, 2);
    const serialized = JSON.stringify(discovered);
    assert.ok(!serialized.includes('supersecret'), 'discovery snapshot must never leak env secret values');
    assert.ok(!serialized.includes('top-secret-token'), 'discovery snapshot must never leak header secret values');

    const pg = discovered.find((c) => c.name === 'postgres')!;
    assert.equal(pg.sourceFile, '.mcp.json');
    assert.equal(pg.transport, 'stdio');
    assert.deepEqual(pg.envKeys, ['DATABASE_URL']);

    const lin = discovered.find((c) => c.name === 'linear')!;
    assert.equal(lin.sourceFile, '.vscode/mcp.json');
    assert.equal(lin.transport, 'http');
    assert.deepEqual(lin.headerKeys, ['Authorization']);

    // Explicit local import reads original values safely
    const single = readProjectMcpConfigForImport(root, { serverName: 'postgres', sourceFile: '.mcp.json' });
    assert.equal(Object.keys(single).length, 1);
    assert.equal(single.postgres.env.DATABASE_URL, 'postgres://user:supersecret@localhost/db');

    const all = readProjectMcpConfigForImport(root);
    assert.equal(Object.keys(all).length, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('catalog exposes plugin_list_resources/read_resource and plugin_list_prompts/get_prompt only when sandbox advertises them', () => {
  const grant = { mode: 'read' as const, capabilities: ['dc.tool'] };
  const supported = ['workspace_read_file', 'plugin_list_resources', 'plugin_read_resource', 'plugin_list_prompts', 'plugin_get_prompt'];

  const withoutMeta = listTools(grant, true, supported, {}).map((t) => t.name);
  assert.ok(!withoutMeta.includes('plugin_list_resources'));
  assert.ok(!withoutMeta.includes('plugin_read_resource'));
  assert.ok(!withoutMeta.includes('plugin_list_prompts'));
  assert.ok(!withoutMeta.includes('plugin_get_prompt'));

  const withMeta = listTools(grant, true, supported, {
    pluginResources: [{ pluginId: 'demo', pluginName: 'Demo', uri: 'memo://1', name: 'One', description: '' }],
    pluginPrompts: [{ pluginId: 'demo', pluginName: 'Demo', name: 'plan', description: '' }],
  }).map((t) => t.name);
  assert.ok(withMeta.includes('plugin_list_resources'));
  assert.ok(withMeta.includes('plugin_read_resource'));
  assert.ok(withMeta.includes('plugin_list_prompts'));
  assert.ok(withMeta.includes('plugin_get_prompt'));
});
