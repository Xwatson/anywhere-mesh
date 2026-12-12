import { createHash, randomUUID } from 'node:crypto';

export const VERSION = 1;
export const CAPABILITIES: string[] = ['mock.task.v1', 'journal.v1', 'cancel.v1', 'output.v1'];

export type PermissionMode = 'revoked' | 'read' | 'edit' | 'execute';

export interface Scope {
  accountId: string;
  deviceId: string;
  workspaceId: string;
  sessionId: string;
  turnId: string;
  turnEpoch: number;
  grantVersion: number;
}

export interface WorkspaceGrant {
  accountId: string;
  deviceId: string;
  workspaceId: string;
  grantVersion: number;
  mode?: PermissionMode;
  revoked?: boolean;
  capabilities: string[];
}

export interface ExecutionRequest {
  scope: Scope;
  toolCallId: string;
  kind: string;
  args: Record<string, any>;
  cwdRelative: string;
  expiresAt: number;
}

export interface OperationEnvelope {
  operationId: string;
  requestHash: string;
  request: ExecutionRequest;
}

export type OperationState =
  | 'prepared'
  | 'dispatching'
  | 'not_received'
  | 'accepted'
  | 'running'
  | 'cancelling'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'rejected'
  | 'reviewed'
  | 'unknown';

export interface OperationSummary {
  operationId: string;
  taskId: string | null;
  requestHash: string;
  state: OperationState;
  lastSeq: number;
  result: any;
  reason: string | null;
  starts: number;
  cancelId: string | null;
  pid: number | null;
}

export interface OperationRecord extends OperationEnvelope {
  taskId: string | null;
  state: OperationState;
  lastSeq: number;
  result: any;
  reason: string | null;
  pid: number | null;
  starts: number;
  cancelId: string | null;
  acknowledgedSeq?: number;
  receivedSeq?: number;
  gaps?: Array<{ from: number; through: number }>;
  cancelConfirmed?: boolean;
  delivery?: 'pending' | 'presented' | 'consumed';
  consumeConfirmed?: boolean;
  resultConsumed?: boolean;
  resultDigest?: string;
  transportError?: string;
}

export type ExecutorValidator = (request: ExecutionRequest, grant: WorkspaceGrant) => void;

const executors = new Map<string, ExecutorValidator>();

// Registration is local bootstrap code, never a module/path supplied by a caller.
export function registerExecutor(kind: string, validate: ExecutorValidator): void {
  if (executors.has(kind)) throw new Error('EXECUTOR_ALREADY_REGISTERED');
  executors.set(kind, validate);
  CAPABILITIES.push(`${kind}.v1`);
}

export const TERMINAL = new Set<string>(['succeeded', 'failed', 'cancelled', 'rejected', 'reviewed']);
export const id = (): string => randomUUID();

export class ProtocolError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

export function fail(code: string): never {
  throw new ProtocolError(code);
}

export function exact(value: unknown, keys: readonly string[]): asserts value is Record<string, any> {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).some((k) => !keys.includes(k))
  ) {
    fail('INVALID_FIELDS');
  }
}

export function string(value: unknown, max = 128): string {
  if (typeof value !== 'string' || !value.length || value.length > max) fail('INVALID_STRING');
  return value;
}

export function integer(value: unknown, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    fail('INVALID_INTEGER');
  }
  return value;
}

export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(obj[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

export const hash = (value: unknown): string => createHash('sha256').update(canonical(value)).digest('hex');

export const scopeKeys = [
  'accountId',
  'deviceId',
  'workspaceId',
  'sessionId',
  'turnId',
  'turnEpoch',
  'grantVersion',
] as const;

export function validateScope(scope: unknown, grant: WorkspaceGrant): asserts scope is Scope {
  exact(scope, scopeKeys);
  for (const k of scopeKeys.slice(0, 5)) string(scope[k]);
  integer(scope.turnEpoch, 1, 1e9);
  integer(scope.grantVersion, 1, 1e9);
  for (const k of ['accountId', 'deviceId', 'workspaceId', 'grantVersion'] as const) {
    if (scope[k] !== grant[k]) fail('SCOPE_DENIED');
  }
  if (grant.revoked) fail('GRANT_REVOKED');
}

export function validateRequest(request: unknown, grant: WorkspaceGrant): string {
  exact(request, ['scope', 'toolCallId', 'kind', 'args', 'cwdRelative', 'expiresAt']);
  validateScope(request.scope, grant);
  string(request.toolCallId);
  if (!grant.capabilities.includes(request.kind)) fail('CAPABILITY_DENIED');
  integer(request.expiresAt, 1, Number.MAX_SAFE_INTEGER);
  if (request.expiresAt > Date.now() + 24 * 3600_000) fail('DEADLINE_TOO_FAR');
  const validator = executors.get(request.kind);
  if (validator) {
    validator(request as ExecutionRequest, grant);
    return hash(request);
  }
  if (request.kind !== 'mock.task') fail('CAPABILITY_DENIED');
  // A fixed mock program is the entire advertised execution capability in B1.
  // Neither a command, path, environment nor arbitrary file operation is accepted.
  if (request.cwdRelative !== '.') fail('CWD_DENIED');
  integer(request.expiresAt, 1, Number.MAX_SAFE_INTEGER);
  if (request.expiresAt > Date.now() + 24 * 3600_000) fail('DEADLINE_TOO_FAR');
  exact(request.args, ['steps', 'intervalMs', 'bytesPerStep', 'exitCode', 'spawnChild']);
  integer(request.args.steps, 1, 5000);
  integer(request.args.intervalMs, 5, 1000);
  integer(request.args.bytesPerStep, 1, 2048);
  integer(request.args.exitCode, 0, 9);
  if (typeof request.args.spawnChild !== 'boolean') fail('INVALID_BOOLEAN');
  if (request.args.steps * request.args.intervalMs > 120_000) fail('RUNTIME_LIMIT');
  return hash(request);
}

export const callKey = (r: { scope: Pick<Scope, 'sessionId' | 'turnId' | 'turnEpoch'>; toolCallId: string }): string =>
  canonical([r.scope.sessionId, r.scope.turnId, r.scope.turnEpoch, r.toolCallId]);

export const turnKey = (s: Pick<Scope, 'sessionId' | 'turnId' | 'turnEpoch'>): string =>
  canonical([s.sessionId, s.turnId, s.turnEpoch]);

export const sameTurn = (
  a: Pick<Scope, 'sessionId' | 'turnId' | 'turnEpoch'>,
  b: Pick<Scope, 'sessionId' | 'turnId' | 'turnEpoch'>,
): boolean => turnKey(a) === turnKey(b);

export function summary(op: OperationRecord): OperationSummary {
  return {
    operationId: op.operationId,
    taskId: op.taskId,
    requestHash: op.requestHash,
    state: op.state,
    lastSeq: op.lastSeq,
    result: op.result,
    reason: op.reason,
    starts: op.starts,
    cancelId: op.cancelId,
    pid: op.pid,
  };
}

export const resultDigest = (op: Pick<OperationRecord, 'operationId' | 'taskId' | 'state' | 'result' | 'lastSeq' | 'reason'>): string =>
  hash({
    operationId: op.operationId,
    taskId: op.taskId,
    state: op.state,
    result: op.result,
    lastSeq: op.lastSeq,
    reason: op.reason,
  });
