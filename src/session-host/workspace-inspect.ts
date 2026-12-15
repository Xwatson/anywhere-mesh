import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { TERMINAL, fail } from '../execution/protocol.ts';
import { WorkspaceExecutor } from '../workspace/executor.ts';

export type WorkspaceInspectAction = 'tree' | 'read' | 'searchFiles' | 'gitStatus' | 'gitDiff';

export interface WorkspaceInspectParams {
  action: WorkspaceInspectAction;
  path?: string;
  query?: string;
  depth?: number;
  offset?: number;
  length?: number;
  staged?: boolean;
}

export interface WorkspaceTreeEntry {
  name: string;
  path: string;
  kind: 'dir' | 'file';
  depth: number;
}

export interface GitStatusFile {
  path: string;
  origPath?: string;
  indexStatus: string;
  worktreeStatus: string;
  status: 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked' | 'conflict';
  staged: boolean;
  unstaged: boolean;
}

const SKIP_DIRS = new Set(['.git', 'node_modules', '__pycache__', '.next', '.nuxt', '.turbo', '.cache']);
const SHELL_UNSAFE_RE = /["`$;&|<>%!\r\n\0]/;
const MAX_DIFF_CHARS = 240_000;
const MAX_READ_CHARS = 160_000;

export function normalizeInspectPath(raw: unknown, { allowRoot = false }: { allowRoot?: boolean } = {}): string {
  if (raw === undefined || raw === null || raw === '') {
    if (allowRoot) return '.';
    fail('INVALID_PATH');
  }
  if (typeof raw !== 'string') fail('INVALID_PATH');
  const trimmed = raw.trim().replace(/\\/g, '/').replace(/\/+/g, '/');
  if (!trimmed || trimmed === '.' || trimmed === './') {
    if (allowRoot) return '.';
    fail('INVALID_PATH');
  }
  if (trimmed.length > 512 || /[\0\r\n]/.test(trimmed)) fail('INVALID_PATH');
  if (trimmed.startsWith('/') || /^[a-zA-Z]:/.test(trimmed)) fail('INVALID_PATH');
  const clean = trimmed.replace(/^\.\//, '').replace(/\/$/, '');
  if (!clean) {
    if (allowRoot) return '.';
    fail('INVALID_PATH');
  }
  const parts = clean.split('/');
  if (parts.some((seg) => !seg || seg === '.' || seg === '..')) fail('INVALID_PATH');
  return clean;
}

export function assertSafeGitPath(relPath: string): string {
  const clean = normalizeInspectPath(relPath, { allowRoot: false });
  if (clean.startsWith('-') || SHELL_UNSAFE_RE.test(clean)) fail('INVALID_PATH');
  return clean;
}

function joinRel(base: string, child: string): string {
  const cleanChild = child.replace(/^\/+/, '').replace(/\/+$/, '');
  if (!base || base === '.') return cleanChild;
  if (cleanChild === base || cleanChild.startsWith(base + '/')) return cleanChild;
  return `${base}/${cleanChild}`;
}

export function parseDirectoryEntries(rawText: string, basePath = '.'): { entries: WorkspaceTreeEntry[]; truncated: boolean } {
  const lines = String(rawText || '').replace(/\r\n/g, '\n').split('\n');
  let truncated = false;
  const entries: WorkspaceTreeEntry[] = [];
  const seen = new Set<string>();
  const prefixStack: Array<{ indent: number; path: string }> = [];
  const normBase = basePath === '.' ? '' : basePath.replace(/\/+$/, '');

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (/^\[results truncated\]/i.test(trimmed) || /^\[truncated/i.test(trimmed) || /^\.\.\.\s*truncated/i.test(trimmed)) {
      truncated = true;
      continue;
    }
    if (/^File versions \(expectedRevision\):/i.test(trimmed)) continue;

    // Format A: "[DIR] foo" or "  [FILE] bar.ts"
    const dcMatch = rawLine.match(/^(\s*)\[(DIR|FILE)\]\s+(.+?)\s*$/);
    if (dcMatch) {
      const indent = dcMatch[1]!.length;
      const kind: 'dir' | 'file' = dcMatch[2] === 'DIR' ? 'dir' : 'file';
      const rawName = dcMatch[3]!.replace(/\\/g, '/').replace(/\/+$/, '');
      if (!rawName || SKIP_DIRS.has(rawName)) continue;
      while (prefixStack.length && prefixStack[prefixStack.length - 1]!.indent >= indent) {
        prefixStack.pop();
      }
      const parentPath = prefixStack.length ? prefixStack[prefixStack.length - 1]!.path : normBase;
      const fullPath = joinRel(parentPath, rawName);
      const name = fullPath.split('/').pop() || rawName;
      const depth = fullPath.split('/').length - (normBase ? normBase.split('/').length : 0);
      if (!seen.has(`${kind}:${fullPath}`)) {
        seen.add(`${kind}:${fullPath}`);
        entries.push({ name, path: fullPath, kind, depth: Math.max(1, depth) });
      }
      if (kind === 'dir') prefixStack.push({ indent, path: fullPath });
      continue;
    }

    // Format B: relative paths ("src/app.ts" or "src/docs/")
    const normalized = trimmed.replace(/\\/g, '/').replace(/^\.\//, '');
    if (
      !normalized ||
      normalized.startsWith('[') ||
      normalized.startsWith('--- ') ||
      /^\((?:empty directory|no matches)\)$/i.test(normalized)
    ) continue;
    const isDir = normalized.endsWith('/');
    const cleanPath = isDir ? normalized.slice(0, -1) : normalized;
    if (!cleanPath) continue;
    const fullPath = joinRel(normBase, cleanPath);
    const segs = fullPath.split('/');
    if (segs.some((s) => SKIP_DIRS.has(s))) continue;
    const kind: 'dir' | 'file' = isDir ? 'dir' : 'file';
    const name = segs[segs.length - 1] || fullPath;
    const baseDepth = normBase ? normBase.split('/').length : 0;
    const depth = Math.max(1, segs.length - baseDepth);
    if (!seen.has(`${kind}:${fullPath}`)) {
      seen.add(`${kind}:${fullPath}`);
      entries.push({ name, path: fullPath, kind, depth });
    }
  }

  entries.sort((a, b) => {
    if (a.depth !== b.depth) return a.depth - b.depth;
    if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1;
    return a.path.localeCompare(b.path);
  });

  return { entries, truncated };
}

export function parseReadFileOutput(
  rawText: string,
  requestedOffset = 0,
): { content: string; startLine: number; endLine: number; totalLines: number | null; truncated: boolean } {
  const lines = String(rawText || '').replace(/\r\n/g, '\n').split('\n');
  let startLine = Math.max(1, requestedOffset + 1);
  let endLine = startLine;
  let totalLines: number | null = null;

  // Strip trailing metadata footer(s)
  while (lines.length) {
    const tail = lines[lines.length - 1]!.trim();
    if (!tail) {
      lines.pop();
      continue;
    }
    if (/^File versions \(expectedRevision\):/i.test(tail)) {
      lines.pop();
      continue;
    }
    const footerMatch = tail.match(/^---\s+.*\(lines\s+(\d+)-(\d+)\s+of\s+(\d+)/);
    if (footerMatch) {
      startLine = Number(footerMatch[1]);
      endLine = Number(footerMatch[2]);
      totalLines = Number(footerMatch[3]);
      lines.pop();
      continue;
    }
    break;
  }

  // Strip Desktop Commander header line if present
  if (lines.length && /^\[Reading\s+\d+\s+lines\s+from\s+/i.test(lines[0]!.trim())) {
    const hdr = lines.shift()!;
    const totalMatch = hdr.match(/total:\s*(\d+)\s+lines/i);
    if (totalMatch && totalLines === null) totalLines = Number(totalMatch[1]);
    if (lines.length && lines[0] === '') lines.shift();
  }

  const nonEmpty = lines.filter((l) => l.length > 0);
  const allNumbered = nonEmpty.length > 0 && nonEmpty.every((l) => /^\d+\t/.test(l));
  let cleaned = lines;
  if (allNumbered) {
    const firstNum = lines.find((l) => /^\d+\t/.test(l))?.match(/^(\d+)\t/);
    if (firstNum) startLine = Number(firstNum[1]);
    cleaned = lines.map((l) => l.replace(/^\d+\t/, ''));
  }

  let content = cleaned.join('\n');
  let truncated = false;
  if (content.length > MAX_READ_CHARS) {
    content = content.slice(0, MAX_READ_CHARS);
    truncated = true;
  }
  const lineCount = cleaned.length;
  if (endLine < startLine + Math.max(0, lineCount - 1)) {
    endLine = startLine + Math.max(0, lineCount - 1);
  }
  if (totalLines !== null && endLine < totalLines) truncated = true;

  return { content, startLine, endLine, totalLines, truncated };
}

export function parseGitStatusOutput(rawText: string): {
  isGitRepo: boolean;
  branch: string | null;
  files: GitStatusFile[];
} {
  const text = String(rawText || '').replace(/\r\n/g, '\n');
  if (text.includes('__NOT_GIT__')) {
    return { isGitRepo: false, branch: null, files: [] };
  }
  const branchMatch = text.match(/__BRANCH_START__\n([^\n]*)/);
  const branchRaw = branchMatch ? branchMatch[1]!.trim() : '';
  const branch = branchRaw && branchRaw !== '__STATUS_START__' ? branchRaw : null;

  const statusIdx = text.indexOf('__STATUS_START__\n');
  const statusBlock = statusIdx >= 0 ? text.slice(statusIdx + '__STATUS_START__\n'.length) : '';
  const endIdx = statusBlock.indexOf('__STATUS_END__');
  const body = endIdx >= 0 ? statusBlock.slice(0, endIdx) : statusBlock;

  const files: GitStatusFile[] = [];
  for (const line of body.split('\n')) {
    if (line.length < 4) continue;
    const x = line[0]!;
    const y = line[1]!;
    if (line[2] !== ' ') continue;
    let rawPath = line.slice(3).trim();
    if (!rawPath) continue;
    // Strip surrounding quotes if git quoted a path
    const unquote = (s: string) => (s.startsWith('"') && s.endsWith('"') ? s.slice(1, -1) : s);
    let origPath: string | undefined;
    if ((x === 'R' || x === 'C') && rawPath.includes(' -> ')) {
      const [fromPart, toPart] = rawPath.split(' -> ');
      origPath = unquote(fromPart!.trim());
      rawPath = unquote(toPart!.trim());
    } else {
      rawPath = unquote(rawPath);
    }

    let status: GitStatusFile['status'] = 'modified';
    if (x === '?' && y === '?') status = 'untracked';
    else if (x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D')) status = 'conflict';
    else if (x === 'R' || y === 'R') status = 'renamed';
    else if (x === 'A' || y === 'A') status = 'added';
    else if (x === 'D' || y === 'D') status = 'deleted';

    files.push({
      path: rawPath,
      ...(origPath ? { origPath } : {}),
      indexStatus: x,
      worktreeStatus: y,
      status,
      staged: x !== ' ' && x !== '?',
      unstaged: y !== ' ',
    });
  }

  return { isGitRepo: true, branch, files };
}

export function extractMarkedBlock(
  rawText: string,
  startMarker: string,
  endMarker: string,
  { allowMissingStart = false }: { allowMissingStart?: boolean } = {},
): string {
  const text = String(rawText || '').replace(/\r\n/g, '\n');
  const start = text.indexOf(startMarker);
  if (start < 0) {
    if (!allowMissingStart) return '';
    const endOnly = text.indexOf(endMarker);
    return endOnly >= 0 ? text.slice(0, endOnly) : '';
  }
  let after = start + startMarker.length;
  if (text[after] === '\n') after += 1;
  const end = text.indexOf(endMarker, after);
  return end >= 0 ? text.slice(after, end) : text.slice(after);
}

export function buildUntrackedUnifiedDiff(relPath: string, content: string): string {
  const normalized = content.replace(/\r\n/g, '\n');
  const lines = normalized.length ? normalized.split('\n') : [];
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  const header = [
    `diff --git a/${relPath} b/${relPath}`,
    'new file mode 100644',
    '--- /dev/null',
    `+++ b/${relPath}`,
    `@@ -0,0 +1,${Math.max(1, lines.length)} @@`,
  ];
  const body = lines.map((l) => `+${l}`);
  return [...header, ...body].join('\n');
}

export async function settleAbandonedEphemeralOp(
  executor: WorkspaceExecutor,
  operationId: string,
  receiptId: string,
  initialTask: any = null,
  drainMs = 8000,
): Promise<boolean> {
  let task = initialTask;
  if (task?.state === 'unknown') return false;
  if (task?.resultReady) {
    try {
      await executor.consumeAfterPersist({
        operationId,
        resultDigest: task.resultDigest,
        receiptId,
      });
      return true;
    } catch {
      return false;
    }
  }
  try {
    const cancelled = await executor.cancel(operationId);
    task = cancelled?.structuredContent?.task ?? task;
  } catch {}
  if (task?.state === 'unknown') return false;
  if (task?.resultReady) {
    try {
      await executor.consumeAfterPersist({
        operationId,
        resultDigest: task.resultDigest,
        receiptId,
      });
      return true;
    } catch {}
  }
  const drainUntil = Date.now() + drainMs;
  while (Date.now() < drainUntil) {
    try {
      const st = await executor.status(operationId);
      task = st?.structuredContent?.task;
      if (task?.resultReady) {
        await executor.consumeAfterPersist({
          operationId,
          resultDigest: task.resultDigest,
          receiptId,
        });
        return true;
      }
      if (task?.state === 'unknown') return false;
      if (task && !task.cancelRequested && !TERMINAL.has(task.state)) {
        await executor.cancel(operationId).catch(() => {});
      }
    } catch {}
    await delay(100);
  }
  return false;
}

export async function runEphemeralToolCall(
  executor: WorkspaceExecutor,
  {
    prefix,
    toolName,
    args,
    timeoutMs,
    timeoutError,
    invokeWaitMs = Math.min(8000, timeoutMs),
    expiresAt = Date.now() + Math.max(15000, timeoutMs + 5000),
    drainMs = 8000,
  }: {
    prefix: string;
    toolName: string;
    args: Record<string, any>;
    timeoutMs: number;
    timeoutError: string;
    invokeWaitMs?: number;
    expiresAt?: number;
    drainMs?: number;
  },
): Promise<{ result: any; task: any }> {
  const callId = prefix + randomUUID();
  const ticket = await executor.issue(callId, toolName, args, { expiresAt });
  const receiptId = prefix + ticket.operationId;
  const deadline = Date.now() + timeoutMs;
  let result: any = null;
  let task: any = null;
  let pendingError: any = null;

  try {
    result = await executor.invoke(toolName, args, ticket.ticket, { waitMs: invokeWaitMs });
    task = result?.structuredContent?.task;
  } catch (err) {
    pendingError = err;
    try {
      result = await executor.status(ticket.operationId);
      task = result?.structuredContent?.task;
    } catch {}
  }

  if (task?.state === 'unknown') fail('WORKSPACE_RESULT_PENDING');

  if (!pendingError) {
    while (task && !task.resultReady && Date.now() < deadline) {
      if (task.state === 'unknown') fail('WORKSPACE_RESULT_PENDING');
      await delay(80);
      try {
        result = await executor.status(ticket.operationId);
        task = result?.structuredContent?.task;
      } catch (err) {
        pendingError = err;
        break;
      }
    }
    if (task?.state === 'unknown') fail('WORKSPACE_RESULT_PENDING');
  }

  if (!task?.resultReady) {
    await settleAbandonedEphemeralOp(executor, ticket.operationId, receiptId, task, drainMs);
    if (pendingError) throw pendingError;
    fail(timeoutError);
  }

  await executor.consumeAfterPersist({
    operationId: ticket.operationId,
    resultDigest: task.resultDigest,
    receiptId,
  });
  return { result, task };
}

export async function runInspectToolCall(
  executor: WorkspaceExecutor,
  toolName: string,
  args: Record<string, any>,
  timeoutMs = 12000,
): Promise<{ content: any[]; text: string; isError: boolean }> {
  const { result, task } = await runEphemeralToolCall(executor, {
    prefix: 'ws-inspect:',
    toolName,
    args,
    timeoutMs,
    timeoutError: 'WORKSPACE_INSPECT_TIMEOUT',
  });
  const content = result.content ?? result.structuredContent?.result?.response?.content ?? [];
  const text = content
    .filter((x: any) => x && x.type === 'text' && typeof x.text === 'string')
    .map((x: any) => x.text)
    .join('\n');
  return { content, text, isError: Boolean(result.isError || task.state !== 'succeeded') };
}

export async function inspectWorkspaceWithExecutor({
  executor,
  info,
  params,
}: {
  executor: WorkspaceExecutor;
  info: any;
  params: WorkspaceInspectParams;
}): Promise<Record<string, any>> {
  const mode = String(info?.grant?.mode || '');
  const isWin = info?.sandbox?.platform === 'win32' || info?.sandbox?.shell === 'cmd.exe';

  if (params.action === 'tree') {
    const relPath = normalizeInspectPath(params.path ?? '.', { allowRoot: true });
    const depth = Math.min(3, Math.max(1, Number(params.depth ?? 2) || 2));
    const res = await runInspectToolCall(executor, 'workspace_list_directory', { path: relPath, depth });
    if (res.isError) fail((res.text || 'LIST_FAILED').slice(0, 140));
    const parsed = parseDirectoryEntries(res.text, relPath);
    return { action: 'tree', path: relPath, ...parsed };
  }

  if (params.action === 'read') {
    const relPath = normalizeInspectPath(params.path, { allowRoot: false });
    const offset = Math.max(0, Number(params.offset ?? 0) || 0);
    const length = Math.min(400, Math.max(1, Number(params.length ?? 260) || 260));
    const res = await runInspectToolCall(executor, 'workspace_read_file', { path: relPath, offset, length });
    if (res.isError) fail((res.text || 'READ_FAILED').slice(0, 140));
    const imgItem = res.content.find((x: any) => x && x.type === 'image' && typeof x.data === 'string');
    if (imgItem) {
      return {
        action: 'read',
        path: relPath,
        image: true,
        mime: imgItem.mimeType || 'image/png',
        dataBase64: imgItem.data,
        content: '',
        startLine: 1,
        endLine: 1,
        totalLines: 1,
        truncated: false,
      };
    }
    const parsed = parseReadFileOutput(res.text, offset);
    return { action: 'read', path: relPath, image: false, ...parsed };
  }

  if (params.action === 'searchFiles') {
    const query = String(params.query ?? '').trim();
    if (!query || query.length > 120) fail('INVALID_FIELDS');
    const res = await runInspectToolCall(executor, 'workspace_search', {
      path: '.',
      pattern: query,
      searchType: 'files',
      literal: true,
      maxResults: 80,
    });
    if (res.isError) fail((res.text || 'SEARCH_FAILED').slice(0, 140));
    const files: string[] = [];
    const seen = new Set<string>();
    for (const rawLine of res.text.replace(/\r\n/g, '\n').split('\n')) {
      const line = rawLine.trim().replace(/\\/g, '/').replace(/^\.\//, '');
      if (
        !line ||
        line.startsWith('[') ||
        line.startsWith('--- ') ||
        /^No matches/i.test(line) ||
        /^\((?:no matches|empty directory)\)$/i.test(line)
      ) continue;
      if (line.split('/').some((seg) => SKIP_DIRS.has(seg))) continue;
      if (!seen.has(line)) {
        seen.add(line);
        files.push(line);
      }
      if (files.length >= 60) break;
    }
    return { action: 'searchFiles', query, files };
  }

  if (params.action === 'gitStatus') {
    if (mode !== 'execute') {
      return {
        action: 'gitStatus',
        available: false,
        reason: 'EXECUTE_PERMISSION_REQUIRED',
        isGitRepo: false,
        branch: null,
        files: [],
      };
    }
    const command = isWin
      ? [
          'git rev-parse --is-inside-work-tree >nul 2>&1 || (echo __NOT_GIT__ & exit /b 0)',
          'echo __BRANCH_START__',
          'git rev-parse --abbrev-ref HEAD 2>nul',
          'echo __STATUS_START__',
          'git -c core.quotepath=false status --porcelain=v1 -uall',
          'echo __STATUS_END__',
        ].join('\n')
      : [
          'if ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then echo "__NOT_GIT__"; exit 0; fi',
          'echo "__BRANCH_START__"',
          'git rev-parse --abbrev-ref HEAD 2>/dev/null || echo HEAD',
          'echo "__STATUS_START__"',
          'git -c core.quotepath=false status --porcelain=v1 -uall | head -n 401',
          'echo "__STATUS_END__"',
        ].join('\n');
    const res = await runInspectToolCall(executor, 'workspace_run', { command }, 12000);
    if (res.isError && !res.text.includes('__STATUS_START__') && !res.text.includes('__NOT_GIT__')) {
      return { action: 'gitStatus', available: false, reason: 'GIT_UNAVAILABLE', isGitRepo: false, branch: null, files: [] };
    }
    const parsed = parseGitStatusOutput(res.text);
    const truncated = parsed.files.length > 400 || (parsed.isGitRepo &&
      (!res.text.includes('__STATUS_START__') || !res.text.includes('__STATUS_END__')));
    return { action: 'gitStatus', available: true, ...parsed, files: parsed.files.slice(0, 400), truncated };
  }

  if (params.action === 'gitDiff') {
    const relPath = assertSafeGitPath(String(params.path ?? ''));
    if (mode !== 'execute') {
      return {
        action: 'gitDiff',
        available: false,
        reason: 'EXECUTE_PERMISSION_REQUIRED',
        path: relPath,
        diff: '',
        truncated: false,
      };
    }
    if (params.staged !== undefined && typeof params.staged !== 'boolean') fail('INVALID_FIELDS');
    const stagedFlag = params.staged === undefined ? 'HEAD' : params.staged ? '--cached' : '';
    const posixPath = relPath.replace(/'/g, "'\\''");
    const SHELL_DIFF_LIMIT = 26000;
    const quotedPath = isWin ? '"' + relPath + '"' : "'" + posixPath + "'";
    const git = 'git --literal-pathspecs -c core.quotepath=false --no-pager';
    const diffCommand = git + ' diff ' + stagedFlag + ' --no-color --no-ext-diff -- ' + quotedPath;
    const command = isWin
      ? ['echo __DIFF_START__', diffCommand + ' 2>nul', 'echo __DIFF_END__'].join('\n')
      : ['echo "__DIFF_START__"', diffCommand + ' 2>/dev/null | head -c ' + (SHELL_DIFF_LIMIT + 1),
         'printf "\\n__DIFF_END__\\n"'].join('\n');
    const res = await runInspectToolCall(executor, 'workspace_run', { command }, 15000);
    const missingStart = !res.text.includes('__DIFF_START__') && res.text.includes('__DIFF_END__');
    let diff = extractMarkedBlock(res.text, '__DIFF_START__', '__DIFF_END__', { allowMissingStart: true }).trimEnd();
    let truncated = false;
    if (missingStart && diff) {
      diff = '... [diff head truncated due to output size limit]\n' + diff;
      truncated = true;
    } else if (!isWin && Buffer.byteLength(diff, 'utf8') > SHELL_DIFF_LIMIT) {
      diff = diff.slice(0, SHELL_DIFF_LIMIT) + '\n... [diff truncated]';
      truncated = true;
    }
    let untracked = false;
    if (!diff && !params.staged) {
      // Empty diffs are common for tracked files (including index-only edits).
      const check = await runInspectToolCall(executor, 'workspace_run', {
        command: git + ' ls-files --others --exclude-standard -- ' + quotedPath,
      }, 10000);
      if (!check.isError && check.text.replace(/\r\n/g, '\n').split('\n').includes(relPath)) try {
        const readRes = await runInspectToolCall(executor, 'workspace_read_file', { path: relPath, offset: 0, length: 300 }, 10000);
        if (!readRes.isError && readRes.text) {
          const parsed = parseReadFileOutput(readRes.text, 0);
          diff = buildUntrackedUnifiedDiff(relPath, parsed.content);
          untracked = true;
          truncated ||= parsed.truncated;
        }
      } catch {}
    }
    if (diff.length > MAX_DIFF_CHARS) {
      diff = diff.slice(0, MAX_DIFF_CHARS) + '\n... [diff truncated]';
      truncated = true;
    }
    return { action: 'gitDiff', available: true, path: relPath, staged: Boolean(params.staged), untracked, diff, truncated };
  }

  fail('INVALID_FIELDS');
}
