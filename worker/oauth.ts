// OAuth 2.1 授权服务（RFC 9728 / RFC 8414 / RFC 7591 / RFC 7636 PKCE / RFC 8707 / RFC 7009 / CIMD）。
// 让 Claude.ai、ChatGPT、Cursor 与原生 iOS 应用无需手工复制静态令牌即可接入 /mcp；与静态 Bearer 令牌并行共存。
// 令牌与授权码全部采用不透明随机串，数据库只存 SHA-256 哈希；支持刷新令牌轮换与单连接吊销。
import { constantEqual, randomToken, sha256 } from './auth.ts';
import type { Env } from './env.ts';
import { raceDeadline, readBounded } from './img.ts';
import { getSettings } from './store.ts';
import { fetchPublic } from './url-guard.ts';

export type OAuthScope = 'read' | 'write';

export interface OAuthClientRow {
  id: string;
  name: string;
  uri: string;
  logo_uri: string;
  redirect_uris: string;
  kind: 'dcr' | 'cimd';
  created_at: number;
  last_used_at: number | null;
}

export interface OAuthGrantView {
  id: string;
  clientId: string;
  clientName: string;
  clientUri: string;
  redirectUri: string;
  scope: OAuthScope;
  createdAt: string;
  lastUsedAt?: string;
}

export interface OAuthTokenPrincipal {
  id: string;
  name: string;
  scope: OAuthScope;
  lastUsedAt?: string;
}

const CODE_TTL_MS = 5 * 60_000;
const ACCESS_TTL_S = 3600;
const REFRESH_TTL_MS = 90 * 86_400_000;
const STALE_CLIENT_MS = 24 * 3600_000;
const CIMD_CACHE_MS = 5 * 60_000;
const MAX_UNAPPROVED_CLIENTS = 200;
const DCR_WINDOW_MS = 15 * 60_000;
const DCR_MAX_HITS = 20;
const MAX_REDIRECT_URIS = 10;
const MAX_CIMD_BYTES = 64 * 1024;
const CIMD_TIMEOUT_MS = 10_000;

const BLOCKED_SCHEMES = new Set(['javascript:', 'data:', 'blob:', 'file:', 'vbscript:', 'about:', 'ftp:', 'ws:', 'wss:', 'mailto:', 'tel:', 'http:', 'https:']);
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
/** code_challenge 是 base64url(SHA-256)；code_verifier 按 RFC 7636 可含全部 unreserved 字符 */
const PKCE_RE = /^[A-Za-z0-9_-]{43,128}$/;
const VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;

export const OAUTH_CORS: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'authorization, content-type, mcp-protocol-version',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
};

const oauthJson = (data: unknown, status = 200, extra: Record<string, string> = {}) =>
  Response.json(data, {
    status,
    headers: { ...OAUTH_CORS, 'cache-control': 'no-store', pragma: 'no-cache', ...extra },
  });

const oauthErr = (error: string, description: string, status = 400) => oauthJson({ error, error_description: description }, status);

const b64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');

async function pkceS256(verifier: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return b64url(new Uint8Array(buf));
}

const cleanText = (v: unknown, max = 60) => (typeof v === 'string' ? Array.from(v.trim()).slice(0, max).join('').trim() : '');

const cleanHttpsUrl = (v: unknown): string => {
  if (typeof v !== 'string') return '';
  try {
    const u = new URL(v.trim());
    if (u.protocol !== 'https:' || !u.hostname || u.username || u.password) return '';
    return u.href;
  } catch {
    return '';
  }
};

/** 站点的规范对外地址（不含末尾斜杠，含 BASE_PATH）。优先 SITE_URL，缺省回退请求地址并识别反代 HTTPS。 */
export function canonicalSiteUrl(req: Request, env: Env, prefix = ''): string {
  const base = env.SITE_URL?.trim();
  if (base) return base.replace(/\/+$/, '');
  const u = new URL(req.url);
  const proto = req.headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
  const origin = proto === 'https' && u.protocol === 'http:' ? `https://${u.host}` : u.origin;
  return `${origin}${prefix}`.replace(/\/+$/, '');
}

export function oauthUrls(site: string) {
  const issuer = site.replace(/\/+$/, '');
  return {
    issuer,
    resource: `${issuer}/mcp`,
    protectedResourceMetadata: `${issuer}/.well-known/oauth-protected-resource`,
    authorizationServerMetadata: `${issuer}/.well-known/oauth-authorization-server`,
    authorizationEndpoint: `${issuer}/oauth/authorize`,
    tokenEndpoint: `${issuer}/oauth/token`,
    registrationEndpoint: `${issuer}/oauth/register`,
    revocationEndpoint: `${issuer}/oauth/revoke`,
  };
}

/** 构造 /mcp 401 响应的 WWW-Authenticate 头（RFC 9728 + RFC 6750） */
export function mcpWwwAuthenticate(site: string, opts?: { invalidToken?: boolean }): string {
  const { protectedResourceMetadata } = oauthUrls(site);
  const parts = [`resource_metadata="${protectedResourceMetadata}"`, 'scope="mcp:read mcp:write"'];
  if (opts?.invalidToken) parts.push('error="invalid_token"');
  return `Bearer ${parts.join(', ')}`;
}

/** RFC 9728 Protected Resource Metadata */
export function protectedResourceMetadata(req: Request, env: Env): Response {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: OAUTH_CORS });
  if (req.method !== 'GET') return new Response('Method Not Allowed', { status: 405, headers: { ...OAUTH_CORS, allow: 'GET, OPTIONS' } });
  const urls = oauthUrls(env.SITE_URL || new URL(req.url).origin);
  return oauthJson({
    resource: urls.resource,
    authorization_servers: [urls.issuer],
    scopes_supported: ['mcp:read', 'mcp:write'],
    bearer_methods_supported: ['header'],
    resource_name: 'Calends MCP',
  });
}

/** RFC 8414 Authorization Server Metadata */
export function authorizationServerMetadata(req: Request, env: Env): Response {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: OAUTH_CORS });
  if (req.method !== 'GET') return new Response('Method Not Allowed', { status: 405, headers: { ...OAUTH_CORS, allow: 'GET, OPTIONS' } });
  const urls = oauthUrls(env.SITE_URL || new URL(req.url).origin);
  return oauthJson({
    issuer: urls.issuer,
    authorization_endpoint: urls.authorizationEndpoint,
    token_endpoint: urls.tokenEndpoint,
    registration_endpoint: urls.registrationEndpoint,
    revocation_endpoint: urls.revocationEndpoint,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: ['none'],
    code_challenge_methods_supported: ['S256'],
    scopes_supported: ['mcp:read', 'mcp:write'],
    client_id_metadata_document_supported: true,
  });
}

/** 校验回调地址：允许 https、本机 loopback http、以及合法原生应用自定义 scheme（禁止片段、凭据与脚本 scheme） */
export function validRedirectUri(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048 || trimmed.includes('#')) return undefined;
  let u: URL;
  try {
    u = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (u.hash || u.username || u.password) return undefined;
  const scheme = u.protocol.toLowerCase();
  if (scheme === 'https:') return u.hostname ? trimmed : undefined;
  if (scheme === 'http:') return LOOPBACK_HOSTS.has(u.hostname.toLowerCase()) ? trimmed : undefined;
  if (BLOCKED_SCHEMES.has(scheme)) return undefined;
  // RFC 8252 §7.1 原生应用自定义协议（例如 myapp://oauth/callback 或 com.example.app:/callback）
  return /^[a-z][a-z0-9+.-]*:$/.test(scheme) ? trimmed : undefined;
}

const isLoopbackHttp = (u: URL) => u.protocol === 'http:' && LOOPBACK_HOSTS.has(u.hostname.toLowerCase());

/** 校验请求的 redirect_uri 是否匹配已注册列表；本机 loopback http 按 RFC 8252 §7.3 允许动态端口 */
export function redirectUriMatches(registered: readonly string[], requested: string): boolean {
  if (registered.includes(requested)) return true;
  let reqUrl: URL;
  try {
    reqUrl = new URL(requested);
  } catch {
    return false;
  }
  if (!isLoopbackHttp(reqUrl)) return false;
  for (const item of registered) {
    try {
      const regUrl = new URL(item);
      if (
        isLoopbackHttp(regUrl) &&
        regUrl.hostname.toLowerCase() === reqUrl.hostname.toLowerCase() &&
        regUrl.pathname === reqUrl.pathname &&
        regUrl.search === reqUrl.search
      )
        return true;
    } catch {
      /* 忽略无效历史项 */
    }
  }
  return false;
}

/** 判断 client_id 是否符合 CIMD（Client ID Metadata Document）HTTPS URL 规范 */
export function isCimdClientId(id: string): boolean {
  if (!id || id.length > 512 || !id.startsWith('https://')) return false;
  try {
    const u = new URL(id);
    if (u.protocol !== 'https:' || !u.hostname || u.hash || u.username || u.password) return false;
    if (!u.pathname || u.pathname === '/') return false;
    const rawPath = id.slice(u.origin.length).split(/[?#]/)[0];
    if (rawPath.split('/').some((seg) => seg === '.' || seg === '..')) return false;
    return true;
  } catch {
    return false;
  }
}

export function scopeString(scope: OAuthScope): string {
  return scope === 'write' ? 'mcp:read mcp:write' : 'mcp:read';
}

/** 解析客户端请求的 scope；明确只请求读权限时不允许升级为写权限，其余情况允许用户在授权页选读写或降级为只读 */
export function parseRequestedScope(raw: string | null | undefined): { requested: OAuthScope; allowWrite: boolean } {
  const parts = (raw ?? '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return { requested: 'write', allowWrite: true };
  const hasWrite = parts.some((p) => p === 'mcp:write' || p === 'write');
  const hasRead = parts.some((p) => p === 'mcp:read' || p === 'read');
  if (hasRead && !hasWrite) return { requested: 'read', allowWrite: false };
  return { requested: 'write', allowWrite: true };
}

/** 校验 RFC 8707 resource 参数：缺省时绑定到本站点 /mcp；传入时必须指向本站点 /mcp（或站点根） */
export function validateResource(raw: string | null | undefined, site: string): string | undefined {
  const urls = oauthUrls(site);
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return urls.resource;
  const norm = trimmed.replace(/\/+$/, '');
  if (norm === urls.resource || norm === urls.issuer) return urls.resource;
  return undefined;
}

const clientIp = (req: Request) => req.headers.get('cf-connecting-ip') ?? '';

async function hitDcrRateLimit(req: Request, env: Env): Promise<boolean> {
  const ip = clientIp(req);
  if (!ip) return false;
  const now = Date.now();
  const rec = await env.DB.prepare('SELECT hits, window_start FROM oauth_rate_limits WHERE ip = ?1').bind(ip).first<{ hits: number; window_start: number }>();
  const fresh = !rec || now - rec.window_start >= DCR_WINDOW_MS;
  if (!fresh && rec!.hits >= DCR_MAX_HITS) return true;
  await env.DB.prepare('INSERT INTO oauth_rate_limits (ip, hits, window_start) VALUES (?1, 1, ?2) ON CONFLICT(ip) DO UPDATE SET hits = ?3, window_start = ?4')
    .bind(ip, now, fresh ? 1 : rec!.hits + 1, fresh ? now : rec!.window_start)
    .run();
  return false;
}

function defaultClientName(redirectUri: string): string {
  try {
    const u = new URL(redirectUri);
    if (u.protocol === 'https:' || u.protocol === 'http:') return u.hostname;
    return u.protocol.replace(/:$/, '');
  } catch {
    return 'OAuth Client';
  }
}

/** RFC 7591 动态客户端注册：无需预先配置域名或客户端，任意自托管实例与客户端自动协商 */
export async function registerClient(req: Request, env: Env): Promise<Response> {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: OAUTH_CORS });
  if (req.method !== 'POST') return new Response('Method Not Allowed', { status: 405, headers: { ...OAUTH_CORS, allow: 'POST, OPTIONS' } });
  if ((await getSettings(env)).aiEnabled === false) return oauthErr('access_denied', 'AI access is disabled', 403);
  if (await hitDcrRateLimit(req, env)) return oauthErr('too_many_requests', 'Too many registration requests', 429);

  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return oauthErr('invalid_client_metadata', 'Invalid JSON body', 400);
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return oauthErr('invalid_client_metadata', 'JSON object expected', 400);

  const authMethod = body.token_endpoint_auth_method;
  if (authMethod !== undefined && authMethod !== 'none') {
    return oauthErr('invalid_client_metadata', 'Only public clients (token_endpoint_auth_method=none) with PKCE are supported', 400);
  }
  const rawRedirects = body.redirect_uris;
  if (!Array.isArray(rawRedirects) || rawRedirects.length === 0 || rawRedirects.length > MAX_REDIRECT_URIS) {
    return oauthErr('invalid_redirect_uri', 'redirect_uris must be a non-empty array of valid URIs', 400);
  }
  const redirects: string[] = [];
  for (const r of rawRedirects) {
    const ok = validRedirectUri(r);
    if (!ok) return oauthErr('invalid_redirect_uri', `Invalid redirect_uri: ${String(r).slice(0, 120)}`, 400);
    if (!redirects.includes(ok)) redirects.push(ok);
  }

  const now = Date.now();
  const id = `cl_${randomToken(16)}`;
  const name = cleanText(body.client_name, 60) || defaultClientName(redirects[0]);
  const uri = cleanHttpsUrl(body.client_uri);
  const logoUri = cleanHttpsUrl(body.logo_uri);

  // 清理过期未授权客户端并限制未授权总量，防止公网实例被刷爆
  await env.DB.batch([
    env.DB.prepare('DELETE FROM oauth_clients WHERE created_at < ?1 AND id NOT IN (SELECT client_id FROM oauth_grants)').bind(now - STALE_CLIENT_MS),
    env.DB.prepare('INSERT INTO oauth_clients (id, name, uri, logo_uri, redirect_uris, kind, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)').bind(
      id,
      name,
      uri,
      logoUri,
      JSON.stringify(redirects),
      'dcr',
      now,
    ),
    env.DB.prepare(
      'DELETE FROM oauth_clients WHERE kind = ?1 AND id NOT IN (SELECT client_id FROM oauth_grants) AND id NOT IN (SELECT id FROM oauth_clients WHERE kind = ?1 AND id NOT IN (SELECT client_id FROM oauth_grants) ORDER BY created_at DESC LIMIT ?2)',
    ).bind('dcr', MAX_UNAPPROVED_CLIENTS),
  ]);

  return oauthJson(
    {
      client_id: id,
      client_id_issued_at: Math.floor(now / 1000),
      client_name: name,
      ...(uri ? { client_uri: uri } : {}),
      ...(logoUri ? { logo_uri: logoUri } : {}),
      redirect_uris: redirects,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    },
    201,
  );
}

/** 查询客户端：先查本地表，若是 CIMD HTTPS URL 则通过 fetchPublic 拉取并校验元信息 */
export async function resolveClient(env: Env, clientId: string): Promise<{ client?: OAuthClientRow; redirects?: string[]; error?: string }> {
  const id = clientId.trim();
  if (!id) return { error: 'Missing client_id' };
  const row = await env.DB.prepare('SELECT * FROM oauth_clients WHERE id = ?1').bind(id).first<OAuthClientRow>();
  if (row && (row.kind !== 'cimd' || Date.now() - row.created_at < CIMD_CACHE_MS)) {
    try {
      const redirects = JSON.parse(row.redirect_uris) as string[];
      if (Array.isArray(redirects) && redirects.length) return { client: row, redirects };
    } catch {
      /* 忽略损坏记录 */
    }
  }
  if (!isCimdClientId(id)) {
    if (row) {
      try {
        const redirects = JSON.parse(row.redirect_uris) as string[];
        if (Array.isArray(redirects) && redirects.length) return { client: row, redirects };
      } catch {
        /* fall through */
      }
    }
    return { error: 'Unknown client_id' };
  }
  // 与 /api/img 相同：限时并边读边限大小，慢速或超大的响应不会拖住进程
  const deadline = Date.now() + CIMD_TIMEOUT_MS;
  const ac = new AbortController();
  let read: Awaited<ReturnType<typeof readBounded>>;
  try {
    const fetched = await raceDeadline(fetchPublic(id, { headers: { accept: 'application/json' }, signal: ac.signal }), deadline);
    if (fetched.timedOut) {
      ac.abort();
      return { error: 'Failed to fetch client metadata document' };
    }
    const res = fetched.value;
    if (!res || !res.ok) {
      void res?.body?.cancel().catch(() => {});
      return { error: 'Failed to fetch client metadata document' };
    }
    read = await readBounded(res, MAX_CIMD_BYTES, deadline);
  } catch {
    return { error: 'Failed to fetch client metadata document' };
  }
  if (read.status === 'tooLarge') {
    ac.abort();
    return { error: 'Client metadata document is too large' };
  }
  if (read.status !== 'ok') {
    ac.abort();
    return { error: 'Failed to fetch client metadata document' };
  }
  let doc: Record<string, unknown>;
  try {
    doc = JSON.parse(new TextDecoder().decode(read.bytes)) as Record<string, unknown>;
  } catch {
    return { error: 'Client metadata document is not valid JSON' };
  }
  if (!doc || typeof doc !== 'object' || doc.client_id !== id) return { error: 'Client metadata client_id mismatch' };
  if (doc.token_endpoint_auth_method !== undefined && doc.token_endpoint_auth_method !== 'none') {
    return { error: 'Unsupported token_endpoint_auth_method in client metadata' };
  }
  if (!Array.isArray(doc.redirect_uris) || !doc.redirect_uris.length || doc.redirect_uris.length > MAX_REDIRECT_URIS) {
    return { error: 'Client metadata has no valid redirect_uris' };
  }
  const redirects: string[] = [];
  for (const r of doc.redirect_uris) {
    const ok = validRedirectUri(r);
    if (!ok) return { error: 'Client metadata contains an invalid redirect_uri' };
    if (!redirects.includes(ok)) redirects.push(ok);
  }
  const now = Date.now();
  const host = new URL(id).hostname;
  const cached: OAuthClientRow = {
    id,
    name: cleanText(doc.client_name, 60) || host,
    uri: cleanHttpsUrl(doc.client_uri) || new URL(id).origin,
    logo_uri: cleanHttpsUrl(doc.logo_uri),
    redirect_uris: JSON.stringify(redirects),
    kind: 'cimd',
    created_at: now,
    last_used_at: row?.last_used_at ?? null,
  };
  await env.DB.prepare(
    'INSERT INTO oauth_clients (id, name, uri, logo_uri, redirect_uris, kind, created_at, last_used_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8) ON CONFLICT(id) DO UPDATE SET name = excluded.name, uri = excluded.uri, logo_uri = excluded.logo_uri, redirect_uris = excluded.redirect_uris, created_at = excluded.created_at',
  )
    .bind(cached.id, cached.name, cached.uri, cached.logo_uri, cached.redirect_uris, cached.kind, cached.created_at, cached.last_used_at)
    .run();
  return { client: cached, redirects };
}

function buildRedirect(redirectUri: string, params: Record<string, string | undefined>): string {
  const u = new URL(redirectUri);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== '') u.searchParams.set(k, v);
  }
  return u.href;
}

function describeRedirect(redirectUri: string): { display: string; isCustomScheme: boolean } {
  const u = new URL(redirectUri);
  const scheme = u.protocol.toLowerCase();
  if (scheme === 'https:' || scheme === 'http:') return { display: `${u.origin}${u.pathname}`, isCustomScheme: false };
  return { display: redirectUri, isCustomScheme: true };
}

interface AuthorizeParams {
  responseType: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  scope: string;
  state: string;
  resource: string;
}

async function inspectAuthorize(params: AuthorizeParams, env: Env) {
  if ((await getSettings(env)).aiEnabled === false) {
    return { ok: false as const, status: 403, code: 'ai_disabled', message: 'AI access is disabled in Calends settings.', canRedirect: false };
  }
  const { client, redirects, error } = await resolveClient(env, params.clientId);
  if (!client || !redirects) {
    return { ok: false as const, status: 400, code: 'invalid_client', message: error ?? 'Unknown client', canRedirect: false };
  }
  const validRedirect = validRedirectUri(params.redirectUri);
  if (!validRedirect || !redirectUriMatches(redirects, validRedirect)) {
    return {
      ok: false as const,
      status: 400,
      code: 'invalid_redirect_uri',
      message: 'The callback URL does not match this client’s registered redirect_uris.',
      canRedirect: false,
    };
  }
  const failRedirect = (errCode: string, message: string) => ({
    ok: false as const,
    status: 400,
    code: errCode,
    message,
    canRedirect: true,
    errorRedirectUrl: buildRedirect(validRedirect, { error: errCode, error_description: message, state: params.state }),
  });
  if (params.responseType !== 'code') return failRedirect('unsupported_response_type', 'Only response_type=code is supported.');
  if (params.codeChallengeMethod !== 'S256' || !PKCE_RE.test(params.codeChallenge)) {
    return failRedirect('invalid_request', 'PKCE with code_challenge_method=S256 is required.');
  }
  const resource = validateResource(params.resource, env.SITE_URL || '');
  if (!resource) return failRedirect('invalid_target', 'The requested resource does not match this Calends MCP server.');
  const { requested, allowWrite } = parseRequestedScope(params.scope);
  const { display, isCustomScheme } = describeRedirect(validRedirect);
  return {
    ok: true as const,
    client,
    redirectUri: validRedirect,
    redirectDisplay: display,
    isCustomScheme,
    requestedScope: requested,
    allowWrite,
    state: params.state,
    resource,
    codeChallenge: params.codeChallenge,
    codeChallengeMethod: 'S256' as const,
  };
}

/** 已登录前端调用：校验授权请求参数并返回展示给用户的客户端信息 */
export async function authorizeInspect(req: Request, env: Env): Promise<Response> {
  const q = new URL(req.url).searchParams;
  const r = await inspectAuthorize(
    {
      responseType: q.get('response_type') ?? '',
      clientId: q.get('client_id') ?? '',
      redirectUri: q.get('redirect_uri') ?? '',
      codeChallenge: q.get('code_challenge') ?? '',
      codeChallengeMethod: q.get('code_challenge_method') ?? '',
      scope: q.get('scope') ?? '',
      state: q.get('state') ?? '',
      resource: q.get('resource') ?? '',
    },
    env,
  );
  if (!r.ok) {
    return Response.json(
      { error: r.code, message: r.message, canRedirect: r.canRedirect, errorRedirectUrl: 'errorRedirectUrl' in r ? r.errorRedirectUrl : undefined },
      { status: r.status, headers: { 'cache-control': 'no-store' } },
    );
  }
  return Response.json(
    {
      client: { id: r.client.id, name: r.client.name, uri: r.client.uri, logoUri: r.client.logo_uri, kind: r.client.kind },
      redirectUri: r.redirectUri,
      redirectDisplay: r.redirectDisplay,
      isCustomScheme: r.isCustomScheme,
      requestedScope: r.requestedScope,
      allowWrite: r.allowWrite,
      state: r.state,
      resource: r.resource,
      codeChallenge: r.codeChallenge,
      codeChallengeMethod: r.codeChallengeMethod,
    },
    { headers: { 'cache-control': 'no-store' } },
  );
}

/** 已登录前端提交授权决定（允许或拒绝），返回带 code 或 error 的回调地址 */
export async function authorizeDecide(req: Request, env: Env): Promise<Response> {
  let body: Record<string, unknown>;
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return Response.json({ error: 'invalid_request', message: 'Invalid JSON body' }, { status: 400 });
  }
  const decision = body.decision === 'approve' ? 'approve' : body.decision === 'deny' ? 'deny' : '';
  if (!decision) return Response.json({ error: 'invalid_request', message: 'Missing decision' }, { status: 400 });

  const r = await inspectAuthorize(
    {
      responseType: String(body.responseType ?? 'code'),
      clientId: String(body.clientId ?? ''),
      redirectUri: String(body.redirectUri ?? ''),
      codeChallenge: String(body.codeChallenge ?? ''),
      codeChallengeMethod: String(body.codeChallengeMethod ?? ''),
      scope: String(body.requestedScope ?? ''),
      state: String(body.state ?? ''),
      resource: String(body.resource ?? ''),
    },
    env,
  );
  if (!r.ok) {
    return Response.json(
      { error: r.code, message: r.message, canRedirect: r.canRedirect, errorRedirectUrl: 'errorRedirectUrl' in r ? r.errorRedirectUrl : undefined },
      { status: r.status, headers: { 'cache-control': 'no-store' } },
    );
  }
  if (decision === 'deny') {
    return Response.json(
      { redirectTo: buildRedirect(r.redirectUri, { error: 'access_denied', error_description: 'The owner denied the request.', state: r.state }) },
      { headers: { 'cache-control': 'no-store' } },
    );
  }
  const chosenScope: OAuthScope = r.allowWrite && body.scope === 'write' ? 'write' : 'read';
  const code = `cdo_${randomToken(24)}`;
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM oauth_codes WHERE expires_at <= ?1').bind(now),
    env.DB.prepare(
      'INSERT INTO oauth_codes (code_hash, client_id, client_name, client_uri, redirect_uri, code_challenge, scope, resource, expires_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)',
    ).bind(await sha256(code), r.client.id, r.client.name, r.client.uri, r.redirectUri, r.codeChallenge, chosenScope, r.resource, now + CODE_TTL_MS),
  ]);
  return Response.json({ redirectTo: buildRedirect(r.redirectUri, { code, state: r.state }) }, { headers: { 'cache-control': 'no-store' } });
}

async function readFormOrJson(req: Request): Promise<Record<string, string> | undefined> {
  const ct = (req.headers.get('content-type') ?? '').toLowerCase();
  const raw = await req.text();
  if (!raw.trim()) return {};
  if (ct.includes('application/json')) {
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
      return Object.fromEntries(Object.entries(parsed).map(([k, v]) => [k, v == null ? '' : String(v)]));
    } catch {
      return undefined;
    }
  }
  const sp = new URLSearchParams(raw);
  const out: Record<string, string> = {};
  for (const [k, v] of sp.entries()) out[k] = v;
  return out;
}

/** OAuth 2.1 Token 端点：支持 authorization_code（强制 PKCE S256）与 refresh_token（强制轮换） */
export async function tokenEndpoint(req: Request, env: Env): Promise<Response> {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: OAUTH_CORS });
  if (req.method !== 'POST') return new Response('Method Not Allowed', { status: 405, headers: { ...OAUTH_CORS, allow: 'POST, OPTIONS' } });
  if ((await getSettings(env)).aiEnabled === false) return oauthErr('access_denied', 'AI access is disabled', 403);

  const params = await readFormOrJson(req);
  if (!params) return oauthErr('invalid_request', 'Malformed token request body');
  const grantType = params.grant_type ?? '';
  const now = Date.now();

  if (grantType === 'authorization_code') {
    const code = (params.code ?? '').trim();
    const redirectUri = (params.redirect_uri ?? '').trim();
    const verifier = (params.code_verifier ?? '').trim();
    const clientId = (params.client_id ?? '').trim();
    if (!code || !redirectUri || !verifier || !clientId) {
      return oauthErr('invalid_request', 'code, redirect_uri, code_verifier and client_id are required');
    }
    if (!VERIFIER_RE.test(verifier)) return oauthErr('invalid_grant', 'Invalid code_verifier');
    const codeHash = await sha256(code);
    // 一次性原子取出并销毁授权码，防止并发重放
    const row = await env.DB.prepare(
      'DELETE FROM oauth_codes WHERE code_hash = ?1 RETURNING client_id, client_name, client_uri, redirect_uri, code_challenge, scope, resource, expires_at',
    )
      .bind(codeHash)
      .first<{
        client_id: string;
        client_name: string;
        client_uri: string;
        redirect_uri: string;
        code_challenge: string;
        scope: OAuthScope;
        resource: string;
        expires_at: number;
      }>();
    if (!row || row.expires_at <= now) return oauthErr('invalid_grant', 'Authorization code is invalid or expired');
    if (!constantEqual(row.client_id, clientId) || row.redirect_uri !== redirectUri) {
      return oauthErr('invalid_grant', 'Client or redirect_uri mismatch');
    }
    if (params.resource) {
      const checked = validateResource(params.resource, env.SITE_URL || '');
      if (!checked || checked !== row.resource) return oauthErr('invalid_target', 'Resource mismatch');
    }
    const derived = await pkceS256(verifier);
    if (!constantEqual(derived, row.code_challenge)) return oauthErr('invalid_grant', 'PKCE verification failed');

    const accessToken = `cal_at_${randomToken(24)}`;
    const refreshToken = `cal_rt_${randomToken(24)}`;
    const grantId = `og_${randomToken(8)}`;
    const nowIso = new Date(now).toISOString();
    await env.DB.batch([
      env.DB.prepare(
        'INSERT INTO oauth_grants (id, client_id, client_name, client_uri, redirect_uri, scope, resource, access_hash, access_expires_at, refresh_hash, refresh_expires_at, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)',
      ).bind(
        grantId,
        row.client_id,
        row.client_name,
        row.client_uri,
        row.redirect_uri,
        row.scope,
        row.resource,
        await sha256(accessToken),
        now + ACCESS_TTL_S * 1000,
        await sha256(refreshToken),
        now + REFRESH_TTL_MS,
        nowIso,
      ),
      env.DB.prepare('UPDATE oauth_clients SET last_used_at = ?1 WHERE id = ?2').bind(now, row.client_id),
    ]);
    return oauthJson({
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: ACCESS_TTL_S,
      refresh_token: refreshToken,
      scope: scopeString(row.scope),
    });
  }

  if (grantType === 'refresh_token') {
    const refresh = (params.refresh_token ?? '').trim();
    const clientId = (params.client_id ?? '').trim();
    if (!refresh || !clientId) return oauthErr('invalid_request', 'refresh_token and client_id are required');
    const oldRefreshHash = await sha256(refresh);
    const row = await env.DB.prepare('SELECT id, client_id, scope, resource, refresh_expires_at FROM oauth_grants WHERE refresh_hash = ?1')
      .bind(oldRefreshHash)
      .first<{ id: string; client_id: string; scope: OAuthScope; resource: string; refresh_expires_at: number }>();
    if (!row || row.refresh_expires_at <= now || !constantEqual(row.client_id, clientId)) {
      return oauthErr('invalid_grant', 'Refresh token is invalid or expired');
    }
    if (params.resource) {
      const checked = validateResource(params.resource, env.SITE_URL || '');
      if (!checked || checked !== row.resource) return oauthErr('invalid_target', 'Resource mismatch');
    }
    let nextScope: OAuthScope = row.scope;
    if (params.scope?.trim()) {
      const asked = parseRequestedScope(params.scope);
      if (asked.requested === 'write' && row.scope !== 'write') return oauthErr('invalid_scope', 'Cannot expand granted scope');
      nextScope = asked.requested;
    }
    const accessToken = `cal_at_${randomToken(24)}`;
    const nextRefresh = `cal_rt_${randomToken(24)}`;
    const nowIso = new Date(now).toISOString();
    const updated = await env.DB.prepare(
      'UPDATE oauth_grants SET access_hash = ?1, access_expires_at = ?2, refresh_hash = ?3, refresh_expires_at = ?4, scope = ?5, last_used_at = ?6 WHERE id = ?7 AND refresh_hash = ?8',
    )
      .bind(await sha256(accessToken), now + ACCESS_TTL_S * 1000, await sha256(nextRefresh), now + REFRESH_TTL_MS, nextScope, nowIso, row.id, oldRefreshHash)
      .run();
    if (!updated.meta.changes) return oauthErr('invalid_grant', 'Refresh token has already been used');
    return oauthJson({
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: ACCESS_TTL_S,
      refresh_token: nextRefresh,
      scope: scopeString(nextScope),
    });
  }

  return oauthErr('unsupported_grant_type', 'Only authorization_code and refresh_token are supported');
}

/** RFC 7009 令牌吊销端点：吊销对应的整条授权记录（访问与刷新令牌同时失效） */
export async function revokeEndpoint(req: Request, env: Env): Promise<Response> {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: OAUTH_CORS });
  if (req.method !== 'POST') return new Response('Method Not Allowed', { status: 405, headers: { ...OAUTH_CORS, allow: 'POST, OPTIONS' } });
  const params = await readFormOrJson(req);
  if (!params) return oauthErr('invalid_request', 'Malformed revocation request body');
  const raw = (params.token ?? '').trim();
  const clientId = (params.client_id ?? '').trim();
  if (raw) {
    const hash = await sha256(raw);
    if (clientId) {
      await env.DB.prepare('DELETE FROM oauth_grants WHERE (access_hash = ?1 OR refresh_hash = ?1) AND client_id = ?2').bind(hash, clientId).run();
    } else {
      await env.DB.prepare('DELETE FROM oauth_grants WHERE access_hash = ?1 OR refresh_hash = ?1').bind(hash).run();
    }
  }
  return new Response(null, { status: 200, headers: { ...OAUTH_CORS, 'cache-control': 'no-store' } });
}

/** 校验 /mcp 请求携带的 OAuth Bearer 访问令牌；通过时按小时节流更新最近使用时间 */
export async function authenticateOAuthToken(raw: string, env: Env): Promise<OAuthTokenPrincipal | undefined> {
  if (!raw.startsWith('cal_at_')) return undefined;
  const hash = await sha256(raw);
  const now = Date.now();
  const row = await env.DB.prepare('SELECT id, client_name, scope, access_expires_at, last_used_at FROM oauth_grants WHERE access_hash = ?1')
    .bind(hash)
    .first<{ id: string; client_name: string; scope: string; access_expires_at: number; last_used_at: string | null }>();
  if (!row || row.access_expires_at <= now) return undefined;
  const nowIso = new Date(now).toISOString();
  if (!row.last_used_at || nowIso.slice(0, 13) !== row.last_used_at.slice(0, 13)) {
    await env.DB.prepare('UPDATE oauth_grants SET last_used_at = ?1 WHERE id = ?2').bind(nowIso, row.id).run();
    row.last_used_at = nowIso;
  }
  return {
    id: row.id,
    name: row.client_name,
    scope: row.scope === 'write' ? 'write' : 'read',
    lastUsedAt: row.last_used_at ?? undefined,
  };
}

/** 后台「AI 接入」页：列出当前有效的 OAuth 授权连接（不返回任何令牌哈希） */
export async function listOAuthGrants(env: Env): Promise<OAuthGrantView[]> {
  const rows = await env.DB.prepare(
    'SELECT id, client_id, client_name, client_uri, redirect_uri, scope, created_at, last_used_at FROM oauth_grants WHERE refresh_expires_at > ?1 ORDER BY created_at DESC',
  )
    .bind(Date.now())
    .all<{
      id: string;
      client_id: string;
      client_name: string;
      client_uri: string;
      redirect_uri: string;
      scope: string;
      created_at: string;
      last_used_at: string | null;
    }>();
  return rows.results.map((r) => ({
    id: r.id,
    clientId: r.client_id,
    clientName: r.client_name,
    clientUri: r.client_uri,
    redirectUri: r.redirect_uri,
    scope: r.scope === 'write' ? 'write' : 'read',
    createdAt: r.created_at,
    ...(r.last_used_at ? { lastUsedAt: r.last_used_at } : {}),
  }));
}

/** 后台吊销某一条 OAuth 授权连接，并顺带清理不再被任何授权引用的过期客户端 */
export async function revokeOAuthGrant(env: Env, id: string): Promise<void> {
  await env.DB.batch([
    env.DB.prepare('DELETE FROM oauth_grants WHERE id = ?1').bind(id),
    env.DB.prepare('DELETE FROM oauth_clients WHERE created_at < ?1 AND id NOT IN (SELECT client_id FROM oauth_grants)').bind(Date.now() - STALE_CLIENT_MS),
  ]);
}

/** 定时清理：回收过期授权码、过期授权、过期限流记录与无主客户端 */
export async function sweepOAuth(env: Env): Promise<void> {
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM oauth_codes WHERE expires_at <= ?1').bind(now),
    env.DB.prepare('DELETE FROM oauth_grants WHERE refresh_expires_at <= ?1').bind(now),
    env.DB.prepare('DELETE FROM oauth_rate_limits WHERE window_start <= ?1').bind(now - DCR_WINDOW_MS),
    env.DB.prepare('DELETE FROM oauth_clients WHERE created_at <= ?1 AND id NOT IN (SELECT client_id FROM oauth_grants)').bind(now - STALE_CLIENT_MS),
  ]);
}
