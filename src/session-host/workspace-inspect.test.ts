import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import {
  assertSafeGitPath,
  buildUntrackedUnifiedDiff,
  extractMarkedBlock,
  inspectWorkspaceWithExecutor,
  normalizeInspectPath,
  parseDirectoryEntries,
  parseGitStatusOutput,
  parseReadFileOutput,
  runInspectToolCall,
} from './workspace-inspect.ts';

const require = createRequire(import.meta.url);
const contract = require('../account-devices/contract.cjs');

test('normalizeInspectPath and assertSafeGitPath block traversal and shell metacharacters', () => {
  assert.equal(normalizeInspectPath('', { allowRoot: true }), '.');
  assert.equal(normalizeInspectPath('.', { allowRoot: true }), '.');
  assert.equal(normalizeInspectPath('./src/app.ts'), 'src/app.ts');
  assert.equal(normalizeInspectPath('src\\ui\\app.ts'), 'src/ui/app.ts');

  assert.throws(() => normalizeInspectPath(''), /INVALID_PATH/);
  assert.throws(() => normalizeInspectPath('../etc/passwd'), /INVALID_PATH/);
  assert.throws(() => normalizeInspectPath('src/../../secret'), /INVALID_PATH/);
  assert.throws(() => normalizeInspectPath('/etc/passwd'), /INVALID_PATH/);
  assert.throws(() => normalizeInspectPath('C:\\Windows\\system.ini'), /INVALID_PATH/);

  assert.equal(assertSafeGitPath('src/foo bar/baz.ts'), 'src/foo bar/baz.ts');
  assert.throws(() => assertSafeGitPath('-rf'), /INVALID_PATH/);
  assert.throws(() => assertSafeGitPath('src/a;rm -rf /'), /INVALID_PATH/);
  assert.throws(() => assertSafeGitPath('src/$(whoami).ts'), /INVALID_PATH/);
  assert.throws(() => assertSafeGitPath('src/`id`.ts'), /INVALID_PATH/);
});

test('parseDirectoryEntries handles both trailing-slash and [DIR]/[FILE] formats while filtering noise dirs', () => {
  const slashOut = [
    'src/',
    'src/app.ts',
    'node_modules/',
    'node_modules/ws/index.js',
    '.git/config',
    'README.md',
    '[results truncated]',
  ].join('\n');
  const a = parseDirectoryEntries(slashOut, '.');
  assert.equal(a.truncated, true);
  assert.deepEqual(
    a.entries.map((e) => `${e.kind}:${e.path}:${e.depth}`),
    ['dir:src:1', 'file:README.md:1', 'file:src/app.ts:2'],
  );

  const dcOut = [
    '[DIR] src',
    '  [FILE] main.ts',
    '  [DIR] ui',
    '    [FILE] style.css',
    '[DIR] node_modules',
    '[FILE] package.json',
  ].join('\n');
  const b = parseDirectoryEntries(dcOut, '.');
  assert.equal(b.truncated, false);
  assert.deepEqual(
    b.entries.map((e) => `${e.kind}:${e.path}`),
    ['dir:src', 'file:package.json', 'dir:src/ui', 'file:src/main.ts', 'file:src/ui/style.css'],
  );
});

test('parseReadFileOutput strips numbering and metadata headers/footers cleanly', () => {
  const raw = [
    '10\tconst a = 1;',
    '11\tconst b = 2;',
    '--- src/demo.ts (lines 10-11 of 42, revision: file-v1:abc) ---',
    'File versions (expectedRevision): [{"path":"src/demo.ts"}]',
  ].join('\n');
  const res = parseReadFileOutput(raw, 9);
  assert.equal(res.content, 'const a = 1;\nconst b = 2;');
  assert.equal(res.startLine, 10);
  assert.equal(res.endLine, 11);
  assert.equal(res.totalLines, 42);
  assert.equal(res.truncated, true);
});

test('parseGitStatusOutput parses branch and all porcelain statuses', () => {
  const notGit = parseGitStatusOutput('__NOT_GIT__\n');
  assert.equal(notGit.isGitRepo, false);
  assert.equal(notGit.branch, null);

  const raw = [
    '__BRANCH_START__',
    'feat/orca-parity',
    '__STATUS_START__',
    ' M src/ui/app.ts',
    'A  src/new-file.ts',
    'D  src/old.ts',
    'R  src/a.ts -> src/b.ts',
    '?? notes.md',
    'UU src/conflict.ts',
    '__STATUS_END__',
  ].join('\n');
  const parsed = parseGitStatusOutput(raw);
  assert.equal(parsed.isGitRepo, true);
  assert.equal(parsed.branch, 'feat/orca-parity');
  assert.deepEqual(
    parsed.files.map((f) => ({ path: f.path, status: f.status, staged: f.staged, unstaged: f.unstaged, origPath: f.origPath })),
    [
      { path: 'src/ui/app.ts', status: 'modified', staged: false, unstaged: true, origPath: undefined },
      { path: 'src/new-file.ts', status: 'added', staged: true, unstaged: false, origPath: undefined },
      { path: 'src/old.ts', status: 'deleted', staged: true, unstaged: false, origPath: undefined },
      { path: 'src/b.ts', status: 'renamed', staged: true, unstaged: false, origPath: 'src/a.ts' },
      { path: 'notes.md', status: 'untracked', staged: false, unstaged: true, origPath: undefined },
      { path: 'src/conflict.ts', status: 'conflict', staged: true, unstaged: true, origPath: undefined },
    ],
  );
});

test('extractMarkedBlock and buildUntrackedUnifiedDiff format diff cleanly', () => {
  const block = extractMarkedBlock('noise\n__DIFF_START__\n@@ -1 +1 @@\n-old\n+new\n__DIFF_END__\ndone', '__DIFF_START__', '__DIFF_END__');
  assert.equal(block, '@@ -1 +1 @@\n-old\n+new\n');
  const synth = buildUntrackedUnifiedDiff('hello.txt', 'line 1\nline 2\n');
  assert.match(synth, /new file mode 100644/);
  assert.match(synth, /\+line 1\n\+line 2/);
});

test('inspectWorkspaceWithExecutor degrades gitStatus gracefully when workspace mode is read/edit', async () => {
  const fakeExecutor: any = {
    issue: async () => { throw new Error('should not be called'); },
  };
  const statusRes = await inspectWorkspaceWithExecutor({
    executor: fakeExecutor,
    info: { grant: { mode: 'read' }, sandbox: { platform: 'linux' } },
    params: { action: 'gitStatus' },
  });
  assert.equal(statusRes.available, false);
  assert.equal(statusRes.reason, 'EXECUTE_PERMISSION_REQUIRED');

  const diffRes = await inspectWorkspaceWithExecutor({
    executor: fakeExecutor,
    info: { grant: { mode: 'edit' }, sandbox: { platform: 'win32' } },
    params: { action: 'gitDiff', path: 'src/app.ts' },
  });
  assert.equal(diffRes.available, false);
  assert.equal(diffRes.reason, 'EXECUTE_PERMISSION_REQUIRED');
});

test('account-devices contract validates workspaceInspect parameters strictly', () => {
  const wid = '11111111-1111-4111-8111-111111111111';
  assert.doesNotThrow(() => contract.validate('workspaceInspect', { workspaceId: wid, action: 'tree', path: '.', depth: 2 }));
  assert.doesNotThrow(() => contract.validate('workspaceInspect', { workspaceId: wid, action: 'read', path: 'README.md', offset: 0, length: 120 }));
  assert.doesNotThrow(() => contract.validate('workspaceInspect', { workspaceId: wid, action: 'searchFiles', query: 'app' }));
  assert.doesNotThrow(() => contract.validate('workspaceInspect', { workspaceId: wid, action: 'gitStatus' }));
  assert.doesNotThrow(() => contract.validate('workspaceInspect', { workspaceId: wid, action: 'gitDiff', path: 'src/a.ts', staged: false }));

  assert.throws(() => contract.validate('workspaceInspect', { workspaceId: wid, action: 'delete' }), /INVALID_FIELDS/);
  assert.throws(() => contract.validate('workspaceInspect', { workspaceId: wid, action: 'read' }), /INVALID_FIELDS/);
  assert.throws(() => contract.validate('workspaceInspect', { workspaceId: wid, action: 'searchFiles' }), /INVALID_FIELDS/);
  assert.throws(() => contract.validate('workspaceInspect', { workspaceId: wid, action: 'tree', depth: 5 }), /INVALID_FIELDS/);

  // saveTextFile contract validation
  assert.doesNotThrow(() => contract.validate('saveTextFile', { name: 'session.md', data: '# Hello\n', ext: 'md' }));
  assert.throws(() => contract.validate('saveTextFile', { name: 'session.md', data: 'abc\0def', ext: 'md' }), /INVALID_TEXT/);
  assert.throws(() => contract.validate('saveTextFile', { name: 'session.md', data: '# hi', ext: 'exe' }), /INVALID_FIELDS/);
});

test('parseDirectoryEntries and searchFiles ignore empty/no-match placeholders and handle head-trimmed diff', async () => {
  assert.deepEqual(parseDirectoryEntries('(empty directory)\n').entries, []);
  assert.deepEqual(parseDirectoryEntries('(no matches)\n').entries, []);

  const headTrimmed = extractMarkedBlock('+lineA\n+lineB\n__DIFF_END__\n', '__DIFF_START__', '__DIFF_END__', { allowMissingStart: true });
  assert.equal(headTrimmed, '+lineA\n+lineB\n');

  const fakeExecutor: any = {
    issue: async (_callId: string, _tool: string, _args: any) => ({ ticket: 't1', operationId: 'op1' }),
    invoke: async (toolName: string) => ({
      structuredContent: { task: { resultReady: true, state: 'succeeded', resultDigest: 'd1' } },
      content: [{ type: 'text', text: toolName === 'workspace_search' ? '(no matches)' : '+tailLine\n__DIFF_END__\n' }],
    }),
    consumeAfterPersist: async () => {},
  };

  const searchRes = await inspectWorkspaceWithExecutor({
    executor: fakeExecutor,
    info: { grant: { mode: 'read' }, sandbox: { platform: 'linux' } },
    params: { action: 'searchFiles', query: 'nonexistent' },
  });
  assert.deepEqual(searchRes.files, []);

  const diffRes = await inspectWorkspaceWithExecutor({
    executor: fakeExecutor,
    info: { grant: { mode: 'execute' }, sandbox: { platform: 'win32' } },
    params: { action: 'gitDiff', path: 'src/big.ts' },
  });
  assert.equal(diffRes.truncated, true);
  assert.match(diffRes.diff, /diff head truncated/);
  assert.match(diffRes.diff, /\+tailLine/);
});

test('runInspectToolCall drains and consumes cancelled op on timeout instead of leaving an unconsumed blocker', async () => {
  let cancelCalls = 0;
  let statusPollsAfterCancel = 0;
  const consumed: any[] = [];

  const fakeExecutor: any = {
    issue: async () => ({ ticket: 't-timeout', operationId: 'op-timeout' }),
    invoke: async () => ({
      structuredContent: { task: { resultReady: false, state: 'running', cancelRequested: false } },
    }),
    cancel: async (opId: string) => {
      cancelCalls += 1;
      assert.equal(opId, 'op-timeout');
      return {
        structuredContent: { task: { resultReady: false, state: 'running', cancelRequested: true } },
      };
    },
    status: async () => {
      if (cancelCalls === 0) {
        return { structuredContent: { task: { resultReady: false, state: 'running', cancelRequested: false } } };
      }
      statusPollsAfterCancel += 1;
      if (statusPollsAfterCancel < 2) {
        return { structuredContent: { task: { resultReady: false, state: 'running', cancelRequested: true } } };
      }
      return {
        structuredContent: { task: { resultReady: true, state: 'cancelled', resultDigest: 'digest-cancelled' } },
      };
    },
    consumeAfterPersist: async (receipt: any) => {
      consumed.push(receipt);
    },
  };

  await assert.rejects(() => runInspectToolCall(fakeExecutor, 'workspace_run', { command: 'git status' }, 60), /WORKSPACE_INSPECT_TIMEOUT/);
  assert.equal(cancelCalls, 1);
  assert.equal(statusPollsAfterCancel, 2);
  assert.deepEqual(consumed, [{
    operationId: 'op-timeout',
    resultDigest: 'digest-cancelled',
    receiptId: 'ws-inspect:op-timeout',
  }]);
});

test('runInspectToolCall recovers or drains after invoke error and preserves unknown review fence', async () => {
  // 1. invoke throws CONTROL_TIMEOUT but status reveals result already completed -> consume and return result.
  const consumedRecovered: any[] = [];
  const recoveredExecutor: any = {
    issue: async () => ({ ticket: 't-rec', operationId: 'op-rec' }),
    invoke: async () => { throw new Error('CONTROL_TIMEOUT'); },
    status: async () => ({
      isError: false,
      content: [{ type: 'text', text: 'RECOVERED_OK' }],
      structuredContent: { task: { resultReady: true, state: 'succeeded', resultDigest: 'digest-rec' } },
    }),
    cancel: async () => { throw new Error('should not cancel completed op'); },
    consumeAfterPersist: async (receipt: any) => { consumedRecovered.push(receipt); },
  };
  const recRes = await runInspectToolCall(recoveredExecutor, 'workspace_read_file', { path: 'a.txt' }, 200);
  assert.equal(recRes.text, 'RECOVERED_OK');
  assert.equal(recRes.isError, false);
  assert.deepEqual(consumedRecovered, [{ operationId: 'op-rec', resultDigest: 'digest-rec', receiptId: 'ws-inspect:op-rec' }]);

  // 2. invoke throws CONTROL_TIMEOUT while op still pending -> cancel, drain, consume, then rethrow error.
  const consumedAborted: any[] = [];
  let abortedCancels = 0;
  const abortedExecutor: any = {
    issue: async () => ({ ticket: 't-abort', operationId: 'op-abort' }),
    invoke: async () => { throw new Error('CONTROL_TIMEOUT'); },
    status: async () => ({
      structuredContent: { task: { resultReady: false, state: 'dispatching', cancelRequested: false } },
    }),
    cancel: async () => {
      abortedCancels += 1;
      return { structuredContent: { task: { resultReady: true, state: 'cancelled', resultDigest: 'digest-abort' } } };
    },
    consumeAfterPersist: async (receipt: any) => { consumedAborted.push(receipt); },
  };
  await assert.rejects(() => runInspectToolCall(abortedExecutor, 'workspace_run', { command: 'git status' }, 200), /CONTROL_TIMEOUT/);
  assert.equal(abortedCancels, 1);
  assert.deepEqual(consumedAborted, [{ operationId: 'op-abort', resultDigest: 'digest-abort', receiptId: 'ws-inspect:op-abort' }]);

  // 3. unknown state must never cancel or consume (preserves review fence).
  const unknownExecutor: any = {
    issue: async () => ({ ticket: 't-unk', operationId: 'op-unk' }),
    invoke: async () => ({ structuredContent: { task: { resultReady: false, state: 'unknown' } } }),
    cancel: async () => { throw new Error('must not cancel unknown op'); },
    consumeAfterPersist: async () => { throw new Error('must not consume unknown op'); },
  };
  await assert.rejects(() => runInspectToolCall(unknownExecutor, 'workspace_run', { command: 'git status' }, 200), /WORKSPACE_RESULT_PENDING/);
});
