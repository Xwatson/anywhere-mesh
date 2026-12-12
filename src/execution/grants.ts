import { exact, string, integer, fail, hash, canonical } from './protocol.ts';
import type { PermissionMode, WorkspaceGrant } from './protocol.ts';
import type { Journal } from './journal.ts';

export interface GrantIdentity {
  accountId: string;
  deviceId: string;
  workspaceId: string;
}

export interface ManagedGrant extends WorkspaceGrant {
  mode: PermissionMode;
  revoked: boolean;
}

export interface GrantChangeParams {
  requestId: string;
  expectedVersion: number;
  mode: PermissionMode;
}

const capabilities: Record<PermissionMode, string[]> = {
  revoked: [],
  read: ['dc.tool', 'dc.search'],
  edit: ['dc.tool', 'dc.search', 'workspace.write'],
  execute: ['dc.tool', 'dc.search', 'workspace.write', 'dc.run', 'workspace.exec'],
};

export const modes = Object.keys(capabilities) as PermissionMode[];

export function identityOf(grant: Record<string, any>): GrantIdentity {
  return {
    accountId: string(grant.accountId),
    deviceId: string(grant.deviceId),
    workspaceId: string(grant.workspaceId),
  };
}

export function assertIdentity(grant: Record<string, any> | undefined | null, expected: Record<string, any>): void {
  for (const [key, value] of Object.entries(identityOf(expected))) {
    if (grant?.[key] !== value) fail('SCOPE_DENIED');
  }
}

export function grantFor(identity: Record<string, any>, mode: PermissionMode | string, version: number): ManagedGrant {
  if (!Object.hasOwn(capabilities, mode)) fail('INVALID_PERMISSION_MODE');
  integer(version, 1, 1e9);
  const typedMode = mode as PermissionMode;
  return {
    ...identityOf(identity),
    grantVersion: version,
    mode: typedMode,
    revoked: typedMode === 'revoked',
    capabilities: [...capabilities[typedMode]],
  };
}

export function validateGrant(grant: unknown, identity: Record<string, any>): ManagedGrant {
  exact(grant, ['accountId', 'deviceId', 'workspaceId', 'grantVersion', 'mode', 'revoked', 'capabilities']);
  assertIdentity(grant, identity);
  if (canonical(grant) !== canonical(grantFor(identity, grant.mode, grant.grantVersion))) fail('INVALID_GRANT');
  return grant as ManagedGrant;
}

// Authority lives only on the domestic device. Remote MCP has no grant endpoint.
export class GrantAuthority {
  journal: Journal;
  identity: GrantIdentity;

  constructor(journal: Journal, identity: Record<string, any>) {
    this.journal = journal;
    this.identity = identityOf(identity);
    if (!journal.get('meta', 'workspaceGrant')) {
      journal.tx(() => {
        const initial = grantFor(identity, 'revoked', 1);
        journal.put('grants', '1', initial);
        journal.put('meta', 'workspaceGrant', initial);
      });
    }
    validateGrant(this.current, identity);
  }

  get current(): ManagedGrant {
    return this.journal.get<ManagedGrant>('meta', 'workspaceGrant')!;
  }

  historical(version: number): ManagedGrant {
    integer(version, 1, 1e9);
    return this.journal.get<ManagedGrant>('grants', String(version)) ?? fail('GRANT_UNKNOWN');
  }

  change(params: unknown): ManagedGrant {
    exact(params, ['requestId', 'expectedVersion', 'mode']);
    string(params.requestId);
    integer(params.expectedVersion, 1, 1e9);
    if (!modes.includes(params.mode)) fail('INVALID_PERMISSION_MODE');
    return this.journal.tx(() => {
      const prior = this.journal.get<{ digest: string; grant: ManagedGrant }>('grantChanges', params.requestId);
      if (prior) {
        if (prior.digest !== hash(params)) fail('GRANT_CHANGE_CONFLICT');
        return prior.grant;
      }
      if (params.expectedVersion !== this.current.grantVersion) fail('GRANT_VERSION_CONFLICT');
      // Storage limits block new authority, never revocation or old retries.
      if (params.mode !== 'revoked') this.journal.ensureCapacity();
      const next = grantFor(this.identity, params.mode, this.current.grantVersion + 1);
      this.journal.put('grants', String(next.grantVersion), next);
      this.journal.put('meta', 'workspaceGrant', next);
      this.journal.put('grantChanges', params.requestId, { digest: hash(params), grant: next });
      for (const r of this.journal.entries<ManagedGrant>('grants')) {
        if (r.value.grantVersion <= next.grantVersion - 32) this.journal.archive('grants', r.key);
      }
      for (const r of this.journal.entries<{ grant: ManagedGrant }>('grantChanges')) {
        if (r.value.grant.grantVersion <= next.grantVersion - 32) this.journal.archive('grantChanges', r.key);
      }
      return next;
    });
  }
}
