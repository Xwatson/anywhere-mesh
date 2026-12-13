// Zero-dependency MCP OAuth 2.0 + PKCE (S256) discovery, dynamic client registration (RFC 7591),
// loopback callback server, token refresh, and revocation (aligned with MCP Authorization Spec 2025-06-18).
import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface PluginOAuthRecord {
  accessToken: string;
  refreshToken?: string;
  tokenType?: string;
  expiresAt?: number;
  scope?: string;
  issuer: string;
  resource: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  revocationEndpoint?: string;
  registrationEndpoint?: string;
  clientId: string;
  clientSecret?: string;
  updatedAt: number;
}

export interface DiscoveredOAuthMetadata {
  issuer: string;
  resource: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  revocationEndpoint?: string;
  registrationEndpoint?: string;
  scope?: string;
  scopesSupported?: string[];
  codeChallengeMethodsSupported?: string[];
}

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

const OAUTH_FETCH_TIMEOUT_MS = 15_000;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

export function isSecureOAuthUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    if (u.username || u.password) return false;
    if (u.protocol === 'https:') return true;
    if (u.protocol === 'http:' && LOOPBACK_HOSTS.has(u.hostname.toLowerCase())) return true;
    return false;
  } catch {
    return false;
  }
}

export function parseWwwAuthenticate(header: string | null | undefined): {
  resourceMetadata?: string;
  scope?: string;
  error?: string;
  errorDescription?: string;
} {
  if (!header || typeof header !== 'string') return {};
  const out: Record<string, string> = {};
  const re = /([a-zA-Z0-9_-]+)\s*=\s*(?:"((?:\\.|[^"\\])*)"|([^\s,]+))/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(header)) !== null) {
    const k = m[1]!.toLowerCase();
    const v = (m[2] !== undefined ? m[2].replace(/\\(.)/g, '$1') : m[3] || '').trim();
    if (v) out[k] = v;
  }
  return {
    ...(out['resource_metadata'] ? { resourceMetadata: out['resource_metadata'] } : {}),
    ...(out['scope'] ? { scope: out['scope'] } : {}),
    ...(out['error'] ? { error: out['error'] } : {}),
    ...(out['error_description'] ? { errorDescription: out['error_description'] } : {}),
  };
}

export function generatePkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(48).toString('base64url');
  const challenge = createHash('sha256').update(verifier, 'ascii').digest('base64url');
  return { verifier, challenge };
}

async function fetchJsonSafe(
  url: string,
  {
    fetchFn = fetch,
    method = 'GET',
    headers = {},
    body,
    timeoutMs = OAUTH_FETCH_TIMEOUT_MS,
  }: {
    fetchFn?: FetchLike;
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    timeoutMs?: number;
  } = {},
): Promise<{ ok: boolean; status: number; data: any; headers: Headers }> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetchFn(url, {
      method,
      headers: { Accept: 'application/json', ...headers },
      ...(body !== undefined ? { body } : {}),
      signal: ac.signal,
    });
    const text = await res.text();
    let data: any = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    return { ok: res.ok, status: res.status, data, headers: res.headers };
  } finally {
    clearTimeout(timer);
  }
}

export async function discoverOAuthMetadata(
  mcpUrl: string,
  {
    fetchFn = fetch,
    wwwAuthenticate,
  }: { fetchFn?: FetchLike; wwwAuthenticate?: string | null } = {},
): Promise<DiscoveredOAuthMetadata> {
  if (!isSecureOAuthUrl(mcpUrl)) {
    throw Error('OAUTH_INSECURE_URL');
  }
  const parsedMcp = new URL(mcpUrl);
  const canonicalResource = `${parsedMcp.origin}${parsedMcp.pathname === '/' ? '' : parsedMcp.pathname.replace(/\/+$/, '')}`;
  const challenge = parseWwwAuthenticate(wwwAuthenticate);

  // Step 1: Protected Resource Metadata (RFC 9728)
  const prmCandidates: string[] = [];
  if (challenge.resourceMetadata && isSecureOAuthUrl(challenge.resourceMetadata)) {
    prmCandidates.push(challenge.resourceMetadata);
  }
  const cleanPath = parsedMcp.pathname.replace(/\/+$/, '');
  if (cleanPath && cleanPath !== '/') {
    prmCandidates.push(`${parsedMcp.origin}/.well-known/oauth-protected-resource${cleanPath}`);
  }
  prmCandidates.push(`${parsedMcp.origin}/.well-known/oauth-protected-resource`);

  let resource = canonicalResource;
  let authServerBase = parsedMcp.origin;
  let prmScopes: string[] | undefined;

  for (const candidate of prmCandidates) {
    try {
      const r = await fetchJsonSafe(candidate, { fetchFn });
      if (r.ok && r.data && typeof r.data === 'object') {
        if (typeof r.data.resource === 'string' && r.data.resource.trim()) {
          resource = r.data.resource.trim();
        }
        if (Array.isArray(r.data.authorization_servers) && typeof r.data.authorization_servers[0] === 'string') {
          const firstServer = r.data.authorization_servers[0].trim();
          if (isSecureOAuthUrl(firstServer)) authServerBase = firstServer;
        }
        if (Array.isArray(r.data.scopes_supported)) {
          prmScopes = r.data.scopes_supported.filter((s: unknown) => typeof s === 'string' && s.trim());
        }
        break;
      }
    } catch {}
  }

  // Step 2: Authorization Server Metadata (RFC 8414 -> OIDC fallback)
  const asUrl = new URL(authServerBase);
  const asPath = asUrl.pathname.replace(/\/+$/, '');
  const asCandidates = asPath && asPath !== '/'
    ? [
        `${asUrl.origin}/.well-known/oauth-authorization-server${asPath}`,
        `${asUrl.origin}/.well-known/openid-configuration${asPath}`,
        `${asUrl.origin}${asPath}/.well-known/openid-configuration`,
        `${asUrl.origin}/.well-known/oauth-authorization-server`,
      ]
    : [
        `${asUrl.origin}/.well-known/oauth-authorization-server`,
        `${asUrl.origin}/.well-known/openid-configuration`,
      ];

  let meta: any = null;
  for (const candidate of asCandidates) {
    try {
      const r = await fetchJsonSafe(candidate, { fetchFn });
      if (
        r.ok &&
        r.data &&
        typeof r.data === 'object' &&
        typeof r.data.authorization_endpoint === 'string' &&
        typeof r.data.token_endpoint === 'string'
      ) {
        meta = r.data;
        break;
      }
    } catch {}
  }

  if (!meta) {
    throw Error('OAUTH_METADATA_NOT_FOUND');
  }

  const issuer = typeof meta.issuer === 'string' && meta.issuer.trim() ? meta.issuer.trim() : authServerBase;
  const authorizationEndpoint = String(meta.authorization_endpoint).trim();
  const tokenEndpoint = String(meta.token_endpoint).trim();
  if (!isSecureOAuthUrl(authorizationEndpoint) || !isSecureOAuthUrl(tokenEndpoint)) {
    throw Error('OAUTH_INSECURE_ENDPOINT');
  }

  const registrationEndpoint =
    typeof meta.registration_endpoint === 'string' && isSecureOAuthUrl(meta.registration_endpoint.trim())
      ? meta.registration_endpoint.trim()
      : undefined;
  const revocationEndpoint =
    typeof meta.revocation_endpoint === 'string' && isSecureOAuthUrl(meta.revocation_endpoint.trim())
      ? meta.revocation_endpoint.trim()
      : undefined;
  const scopesSupported = Array.isArray(meta.scopes_supported)
    ? meta.scopes_supported.filter((s: unknown) => typeof s === 'string' && s.trim())
    : prmScopes;
  const scope = challenge.scope || (prmScopes?.length ? prmScopes.join(' ') : undefined);

  return {
    issuer,
    resource,
    authorizationEndpoint,
    tokenEndpoint,
    ...(registrationEndpoint ? { registrationEndpoint } : {}),
    ...(revocationEndpoint ? { revocationEndpoint } : {}),
    ...(scope ? { scope } : {}),
    ...(scopesSupported?.length ? { scopesSupported } : {}),
    ...(Array.isArray(meta.code_challenge_methods_supported)
      ? { codeChallengeMethodsSupported: meta.code_challenge_methods_supported }
      : {}),
  };
}

export async function registerDynamicOAuthClient(
  registrationEndpoint: string,
  redirectUri: string,
  { fetchFn = fetch, clientName = 'Telra Desktop' }: { fetchFn?: FetchLike; clientName?: string } = {},
): Promise<{ clientId: string; clientSecret?: string }> {
  if (!isSecureOAuthUrl(registrationEndpoint)) throw Error('OAUTH_INSECURE_ENDPOINT');
  const res = await fetchJsonSafe(registrationEndpoint, {
    fetchFn,
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: clientName,
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    }),
  });
  if (!res.ok || !res.data || typeof res.data.client_id !== 'string' || !res.data.client_id.trim()) {
    throw Error(`OAUTH_CLIENT_REGISTRATION_FAILED:${res.status}`);
  }
  return {
    clientId: res.data.client_id.trim(),
    ...(typeof res.data.client_secret === 'string' && res.data.client_secret.trim()
      ? { clientSecret: res.data.client_secret.trim() }
      : {}),
  };
}

function escapeHtml(s: string): string {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function callbackHtml(title: string, body: string, ok: boolean): string {
  const accent = ok ? '#15803d' : '#b91c1c';
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>
<style>body{font-family:system-ui,-apple-system,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;background:#f7f8fa;color:#111827}
.card{max-width:420px;padding:28px 30px;border-radius:14px;background:#fff;border:1px solid #e5e7eb;box-shadow:0 8px 30px rgba(0,0,0,.06);text-align:center}
h1{margin:0 0 10px;font-size:18px;color:${accent}}p{margin:0;font-size:14px;line-height:1.6;color:#4b5563}</style></head>
<body><div class="card"><h1>${escapeHtml(title)}</h1><p>${escapeHtml(body)}</p></div></body></html>`;
}

export interface LoopbackOAuthFlowHandle {
  authUrl: string;
  redirectUri: string;
  completion: Promise<PluginOAuthRecord>;
  cancel: () => void;
}

export async function startLoopbackOAuthFlow({
  mcpUrl,
  wwwAuthenticate,
  manualClientId,
  fetchFn = fetch,
  timeoutMs = 180_000,
}: {
  mcpUrl: string;
  wwwAuthenticate?: string | null;
  manualClientId?: string | null;
  fetchFn?: FetchLike;
  timeoutMs?: number;
}): Promise<LoopbackOAuthFlowHandle> {
  const meta = await discoverOAuthMetadata(mcpUrl, { fetchFn, wwwAuthenticate });
  const pkce = generatePkcePair();
  const state = randomBytes(24).toString('base64url');

  let resolveCode!: (code: string) => void;
  let rejectCode!: (err: Error) => void;
  const codePromise = new Promise<string>((resolve, reject) => {
    resolveCode = resolve;
    rejectCode = reject;
  });

  let closed = false;
  const server = http.createServer((req, res) => {
    try {
      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
      if (reqUrl.pathname !== '/callback') {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not found');
        return;
      }
      const errParam = reqUrl.searchParams.get('error');
      const errDesc = reqUrl.searchParams.get('error_description');
      const gotState = reqUrl.searchParams.get('state');
      const code = reqUrl.searchParams.get('code');
      if (errParam) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(callbackHtml('授权未完成', errDesc || errParam, false));
        rejectCode(Error(`OAUTH_DENIED:${errParam}`));
        return;
      }
      if (!code || gotState !== state) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(callbackHtml('授权校验失败', '回调参数不完整或 state 不匹配，请返回 Telra 重试。', false));
        rejectCode(Error('OAUTH_STATE_MISMATCH'));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(callbackHtml('授权成功', 'Telra 已完成该 MCP 服务的登录授权，现在可以关闭此页面并返回应用。', true));
      resolveCode(code);
    } catch (e: any) {
      res.writeHead(500);
      res.end('Error');
      rejectCode(Error(e?.message || 'OAUTH_CALLBACK_ERROR'));
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const cleanup = () => {
    if (closed) return;
    closed = true;
    try {
      server.close();
    } catch {}
  };

  const addr = server.address() as AddressInfo;
  const redirectUri = `http://127.0.0.1:${addr.port}/callback`;

  let clientId = (manualClientId || '').trim();
  let clientSecret: string | undefined;
  try {
    if (!clientId) {
      if (!meta.registrationEndpoint) {
        cleanup();
        throw Error('OAUTH_NO_CLIENT_REGISTRATION');
      }
      const reg = await registerDynamicOAuthClient(meta.registrationEndpoint, redirectUri, { fetchFn });
      clientId = reg.clientId;
      clientSecret = reg.clientSecret;
    }
  } catch (err) {
    cleanup();
    throw err;
  }

  const authUrlObj = new URL(meta.authorizationEndpoint);
  authUrlObj.searchParams.set('response_type', 'code');
  authUrlObj.searchParams.set('client_id', clientId);
  authUrlObj.searchParams.set('redirect_uri', redirectUri);
  authUrlObj.searchParams.set('code_challenge', pkce.challenge);
  authUrlObj.searchParams.set('code_challenge_method', 'S256');
  authUrlObj.searchParams.set('state', state);
  authUrlObj.searchParams.set('resource', meta.resource);
  if (meta.scope) authUrlObj.searchParams.set('scope', meta.scope);

  const timer = setTimeout(() => {
    cleanup();
    rejectCode(Error('OAUTH_TIMEOUT'));
  }, timeoutMs);
  timer.unref?.();

  const completion = (async (): Promise<PluginOAuthRecord> => {
    try {
      const code = await codePromise;
      const bodyParams = new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: pkce.verifier,
        resource: meta.resource,
      });
      if (clientSecret) bodyParams.set('client_secret', clientSecret);

      const tokenRes = await fetchJsonSafe(meta.tokenEndpoint, {
        fetchFn,
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: bodyParams.toString(),
      });
      if (!tokenRes.ok || !tokenRes.data || typeof tokenRes.data.access_token !== 'string') {
        throw Error(`OAUTH_TOKEN_EXCHANGE_FAILED:${tokenRes.status}`);
      }
      const expiresIn = Number(tokenRes.data.expires_in);
      const expiresAt = Number.isFinite(expiresIn) && expiresIn > 0 ? Date.now() + expiresIn * 1000 : undefined;
      return {
        accessToken: tokenRes.data.access_token,
        ...(typeof tokenRes.data.refresh_token === 'string' && tokenRes.data.refresh_token
          ? { refreshToken: tokenRes.data.refresh_token }
          : {}),
        tokenType: typeof tokenRes.data.token_type === 'string' ? tokenRes.data.token_type : 'Bearer',
        ...(expiresAt ? { expiresAt } : {}),
        ...(typeof tokenRes.data.scope === 'string' ? { scope: tokenRes.data.scope } : meta.scope ? { scope: meta.scope } : {}),
        issuer: meta.issuer,
        resource: meta.resource,
        authorizationEndpoint: meta.authorizationEndpoint,
        tokenEndpoint: meta.tokenEndpoint,
        ...(meta.revocationEndpoint ? { revocationEndpoint: meta.revocationEndpoint } : {}),
        ...(meta.registrationEndpoint ? { registrationEndpoint: meta.registrationEndpoint } : {}),
        clientId,
        ...(clientSecret ? { clientSecret } : {}),
        updatedAt: Date.now(),
      };
    } finally {
      clearTimeout(timer);
      cleanup();
    }
  })();

  return {
    authUrl: authUrlObj.toString(),
    redirectUri,
    completion,
    cancel: () => {
      clearTimeout(timer);
      cleanup();
      rejectCode(Error('OAUTH_CANCELLED'));
    },
  };
}

export async function refreshOAuthToken(
  record: PluginOAuthRecord,
  { fetchFn = fetch }: { fetchFn?: FetchLike } = {},
): Promise<PluginOAuthRecord> {
  if (!record.refreshToken || !isSecureOAuthUrl(record.tokenEndpoint)) {
    throw Error('OAUTH_REFRESH_UNAVAILABLE');
  }
  const params = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: record.refreshToken,
    client_id: record.clientId,
    resource: record.resource,
  });
  if (record.clientSecret) params.set('client_secret', record.clientSecret);
  if (record.scope) params.set('scope', record.scope);

  const res = await fetchJsonSafe(record.tokenEndpoint, {
    fetchFn,
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params.toString(),
  });
  if (!res.ok || !res.data || typeof res.data.access_token !== 'string') {
    throw Error(`OAUTH_REFRESH_FAILED:${res.status}`);
  }
  const expiresIn = Number(res.data.expires_in);
  const expiresAt = Number.isFinite(expiresIn) && expiresIn > 0 ? Date.now() + expiresIn * 1000 : undefined;
  return {
    ...record,
    accessToken: res.data.access_token,
    refreshToken:
      typeof res.data.refresh_token === 'string' && res.data.refresh_token
        ? res.data.refresh_token
        : record.refreshToken,
    tokenType: typeof res.data.token_type === 'string' ? res.data.token_type : (record.tokenType || 'Bearer'),
    ...(expiresAt ? { expiresAt } : {}),
    ...(typeof res.data.scope === 'string' ? { scope: res.data.scope } : {}),
    updatedAt: Date.now(),
  };
}

export async function revokeOAuthToken(
  record: PluginOAuthRecord,
  { fetchFn = fetch }: { fetchFn?: FetchLike } = {},
): Promise<void> {
  if (!record.revocationEndpoint || !isSecureOAuthUrl(record.revocationEndpoint)) return;
  const targets = [record.refreshToken, record.accessToken].filter((t): t is string => Boolean(t));
  for (const tok of targets) {
    try {
      const params = new URLSearchParams({ token: tok, client_id: record.clientId });
      if (record.clientSecret) params.set('client_secret', record.clientSecret);
      await fetchJsonSafe(record.revocationEndpoint, {
        fetchFn,
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: params.toString(),
        timeoutMs: 6000,
      });
    } catch {}
  }
}

export function summarizeOAuthState(record: PluginOAuthRecord | null | undefined, authRequired = false): {
  state: 'none' | 'signed-in' | 'expired' | 'needed';
  issuer?: string;
  scope?: string;
  expiresAt?: number;
  hasRefreshToken?: boolean;
} {
  if (!record || !record.accessToken) {
    return { state: authRequired ? 'needed' : 'none' };
  }
  const expired = Boolean(record.expiresAt && record.expiresAt <= Date.now() + 30_000 && !record.refreshToken);
  return {
    state: authRequired || expired ? 'expired' : 'signed-in',
    issuer: record.issuer,
    ...(record.scope ? { scope: record.scope } : {}),
    ...(record.expiresAt ? { expiresAt: record.expiresAt } : {}),
    hasRefreshToken: Boolean(record.refreshToken),
  };
}
