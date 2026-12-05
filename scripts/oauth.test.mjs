// OAuth 2.1 + MCP 授权端到端测试：覆盖多域名/子路径/反代发现、DCR、CIMD、PKCE S256、iOS 自定义协议回调、权限降级、刷新轮换、吊销与 aiEnabled 开关。
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { openD1 } from '../docker/d1.mjs';
import { maxBodyFor } from '../docker/front.mjs';
import { DEFAULT_SETTINGS } from '../shared/types.ts';
import { createToken } from '../worker/ai/mcp.ts';
import { isCimdClientId, redirectUriMatches, sweepOAuth, validRedirectUri } from '../worker/oauth.ts';
import { MIGRATIONS } from '../worker/migrations.gen.ts';
import { putKv } from '../worker/store.ts';

const hook = registerHooks({
  load(url, ctx, next) {
    if (url.endsWith('.json')) return { format: 'module', source: `export default ${readFileSync(new URL(url), 'utf8')}`, shortCircuit: true };
    return next(url, ctx);
  },
});
const { default: worker } = await import('../worker/index.ts');
hook.deregister();

let dir;
let env;

const b64url = (bytes) => Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function makePkce(verifier = 'verifier_0123456789abcdefghijklmnopqrstuvwxyz_ABCDEFG') {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return { verifier, challenge: b64url(new Uint8Array(digest)) };
}

const dummyAssets = {
  async fetch() {
    return new Response('<html>spa</html>', { headers: { 'content-type': 'text/html' } });
  },
};

const makeEnv = (extra = {}) => ({
  ...env,
  ASSETS: dummyAssets,
  ...extra,
});

const fetchWorker = (url, init = {}, extraEnv = {}) => worker.fetch(new Request(url, init), makeEnv(extraEnv));

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'calends-oauth-'));
  env = { DB: openD1(join(dir, 'test.sqlite')), ASSETS: dummyAssets };
  // 直接跑全量迁移（不依赖进程级 ensureMigrated 单例）
  await env.DB.prepare(
    'CREATE TABLE IF NOT EXISTS d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)',
  ).run();
  for (const m of MIGRATIONS) {
    await env.DB.batch([...m.statements.map((s) => env.DB.prepare(s)), env.DB.prepare('INSERT INTO d1_migrations (name) VALUES (?1)').bind(m.name)]);
  }
  await putKv(env, 'settings', { ...DEFAULT_SETTINGS, aiEnabled: true });
});

after(() => {
  env?.DB?.close?.();
  rmSync(dir, { recursive: true, force: true });
});

test('URL 与回调规则：允许 https、loopback http 与原生自定义协议，拦截不安全 scheme 和片段', () => {
  assert.equal(validRedirectUri('https://claude.ai/api/mcp/auth_callback'), 'https://claude.ai/api/mcp/auth_callback');
  assert.equal(validRedirectUri('http://127.0.0.1:49152/callback'), 'http://127.0.0.1:49152/callback');
  assert.equal(validRedirectUri('http://localhost:8080/cb'), 'http://localhost:8080/cb');
  assert.equal(validRedirectUri('calends-ios://oauth/callback'), 'calends-ios://oauth/callback');
  assert.equal(validRedirectUri('com.example.ledger:/oauthredirect'), 'com.example.ledger:/oauthredirect');

  assert.equal(validRedirectUri('http://evil.example/cb'), undefined);
  assert.equal(validRedirectUri('javascript:alert(1)'), undefined);
  assert.equal(validRedirectUri('data:text/html,hi'), undefined);
  assert.equal(validRedirectUri('https://app.example/cb#frag'), undefined);
  assert.equal(validRedirectUri('https://user:pass@app.example/cb'), undefined);

  // RFC 8252 §7.3 loopback 动态端口匹配，非 loopback 必须精确匹配
  assert.equal(redirectUriMatches(['http://127.0.0.1:1234/cb'], 'http://127.0.0.1:5678/cb'), true);
  assert.equal(redirectUriMatches(['https://app.example:8443/cb'], 'https://app.example:9443/cb'), false);
  assert.equal(redirectUriMatches(['calends-ios://oauth/callback'], 'calends-ios://oauth/callback'), true);

  assert.equal(isCimdClientId('https://myapp.example/oauth/client.json'), true);
  assert.equal(isCimdClientId('https://myapp.example/'), false);
  assert.equal(isCimdClientId('http://myapp.example/client.json'), false);
  assert.equal(isCimdClientId('https://myapp.example/a/../client.json'), false);

  // Docker 前置层限制未鉴权 OAuth 端点请求体大小
  assert.equal(maxBodyFor('/oauth/register'), 64 * 1024);
  assert.equal(maxBodyFor('/calends/oauth/token'), 64 * 1024);
  assert.equal(maxBodyFor('/oauth/revoke'), 64 * 1024);
});

test('多域名、子路径（BASE_PATH）与 HTTPS 反代下自动发现正确的 issuer 和 resource', async () => {
  // 1) 未鉴权 POST /mcp 返回 401 + WWW-Authenticate(resource_metadata)
  const unauth = await fetchWorker('https://alice.example.dev/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{"jsonrpc":"2.0","id":1,"method":"ping"}',
  });
  assert.equal(unauth.status, 401);
  assert.match(unauth.headers.get('www-authenticate') ?? '', /resource_metadata="https:\/\/alice\.example\.dev\/\.well-known\/oauth-protected-resource"/);
  assert.equal(unauth.headers.get('access-control-expose-headers'), 'www-authenticate');

  // 未鉴权 GET /mcp（非浏览器 HTML）同样返回 401 方便客户端自动发现
  const unauthGet = await fetchWorker('https://alice.example.dev/mcp', {
    method: 'GET',
    headers: { accept: 'text/event-stream' },
  });
  assert.equal(unauthGet.status, 401);

  // 2) RFC 9728 + RFC 8414 元信息动态跟随当前自托管域名
  const prm = await (await fetchWorker('https://alice.example.dev/.well-known/oauth-protected-resource')).json();
  assert.equal(prm.resource, 'https://alice.example.dev/mcp');
  assert.deepEqual(prm.authorization_servers, ['https://alice.example.dev']);

  const asm = await (await fetchWorker('https://alice.example.dev/.well-known/oauth-authorization-server')).json();
  assert.equal(asm.issuer, 'https://alice.example.dev');
  assert.equal(asm.authorization_endpoint, 'https://alice.example.dev/oauth/authorize');
  assert.equal(asm.token_endpoint, 'https://alice.example.dev/oauth/token');
  assert.equal(asm.registration_endpoint, 'https://alice.example.dev/oauth/register');
  assert.equal(asm.revocation_endpoint, 'https://alice.example.dev/oauth/revoke');
  assert.equal(asm.client_id_metadata_document_supported, true);

  // 3) Docker 在 HTTPS 反代后未设 SITE_URL 时，通过 X-Forwarded-Proto 识别 https
  const proxied = await (
    await fetchWorker('http://subs.home.example/.well-known/oauth-authorization-server', {
      headers: { 'x-forwarded-proto': 'https' },
    })
  ).json();
  assert.equal(proxied.issuer, 'https://subs.home.example');

  // 4) BASE_PATH=/calends 子路径部署：根路径插入形式与子路径挂载形式都工作
  const subRoot = await (await fetchWorker('https://bob.example/.well-known/oauth-protected-resource/calends/mcp', {}, { BASE_PATH: '/calends' })).json();
  assert.equal(subRoot.resource, 'https://bob.example/calends/mcp');
  assert.deepEqual(subRoot.authorization_servers, ['https://bob.example/calends']);

  const subNested = await (await fetchWorker('https://bob.example/calends/.well-known/oauth-authorization-server', {}, { BASE_PATH: '/calends' })).json();
  assert.equal(subNested.issuer, 'https://bob.example/calends');
  assert.equal(subNested.token_endpoint, 'https://bob.example/calends/oauth/token');
});

test('完整 OAuth 2.1 流程：DCR 注册 → 授权页降级只读 → PKCE 换令牌 → MCP 鉴权与权限隔离 → 刷新轮换 → 吊销', async () => {
  const site = 'https://ledger.alice.dev';
  const redirectUri = 'calends-ios://oauth/callback';

  // 1) 动态注册原生 iOS 客户端
  const regRes = await fetchWorker(`${site}/oauth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      client_name: 'Fictional iOS Companion',
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: 'none',
    }),
  });
  assert.equal(regRes.status, 201);
  const client = await regRes.json();
  assert.match(client.client_id, /^cl_/);
  assert.equal(client.client_name, 'Fictional iOS Companion');

  // 非法回调地址注册被拒
  const badReg = await fetchWorker(`${site}/oauth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_name: 'Bad', redirect_uris: ['javascript:alert(1)'] }),
  });
  assert.equal(badReg.status, 400);

  // 2) 未登录访问 /api/oauth/authorize 返回 401
  const pkce = await makePkce();
  const q = new URLSearchParams({
    response_type: 'code',
    client_id: client.client_id,
    redirect_uri: redirectUri,
    code_challenge: pkce.challenge,
    code_challenge_method: 'S256',
    scope: 'mcp:read mcp:write',
    state: 'st_ios_123',
    resource: `${site}/mcp`,
  });
  const unauthedInspect = await fetchWorker(`${site}/api/oauth/authorize?${q}`);
  assert.equal(unauthedInspect.status, 401);

  // 3) 机主登录后校验授权参数（DEV_BYPASS_AUTH 模拟已登录态）
  const inspectRes = await fetchWorker(`${site}/api/oauth/authorize?${q}`, {}, { DEV_BYPASS_AUTH: '1' });
  assert.equal(inspectRes.status, 200);
  const info = await inspectRes.json();
  assert.equal(info.client.name, 'Fictional iOS Companion');
  assert.equal(info.isCustomScheme, true);
  assert.equal(info.allowWrite, true);

  // 4) 机主拒绝时回调带 error=access_denied
  const denyRes = await fetchWorker(
    `${site}/api/oauth/authorize`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        decision: 'deny',
        responseType: 'code',
        clientId: client.client_id,
        redirectUri,
        codeChallenge: pkce.challenge,
        codeChallengeMethod: 'S256',
        requestedScope: 'mcp:read mcp:write',
        state: 'st_ios_123',
        resource: `${site}/mcp`,
      }),
    },
    { DEV_BYPASS_AUTH: '1' },
  );
  assert.equal(denyRes.status, 200);
  const denyUrl = new URL((await denyRes.json()).redirectTo);
  assert.equal(denyUrl.searchParams.get('error'), 'access_denied');
  assert.equal(denyUrl.searchParams.get('state'), 'st_ios_123');

  // 5) 机主批准并降级为只读权限
  const approveRes = await fetchWorker(
    `${site}/api/oauth/authorize`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        decision: 'approve',
        responseType: 'code',
        clientId: client.client_id,
        redirectUri,
        codeChallenge: pkce.challenge,
        codeChallengeMethod: 'S256',
        requestedScope: 'mcp:read mcp:write',
        scope: 'read',
        state: 'st_ios_123',
        resource: `${site}/mcp`,
      }),
    },
    { DEV_BYPASS_AUTH: '1' },
  );
  assert.equal(approveRes.status, 200);
  const callbackUrl = new URL((await approveRes.json()).redirectTo);
  const code = callbackUrl.searchParams.get('code');
  assert.match(code ?? '', /^cdo_/);
  assert.equal(callbackUrl.searchParams.get('state'), 'st_ios_123');

  // 6) 错误 PKCE verifier 换令牌失败，且一次性授权码已被销毁不可重放
  const badExchange = await fetchWorker(`${site}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: code ?? '',
      redirect_uri: redirectUri,
      client_id: client.client_id,
      code_verifier: 'wrong_verifier_0123456789abcdefghijklmnopqrstuvwxyz',
    }),
  });
  assert.equal(badExchange.status, 400);

  // 重新签发一个授权码走正常换取
  const approve2 = await (
    await fetchWorker(
      `${site}/api/oauth/authorize`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          decision: 'approve',
          responseType: 'code',
          clientId: client.client_id,
          redirectUri,
          codeChallenge: pkce.challenge,
          codeChallengeMethod: 'S256',
          requestedScope: 'mcp:read mcp:write',
          scope: 'read',
          state: 'st_ios_456',
          resource: `${site}/mcp`,
        }),
      },
      { DEV_BYPASS_AUTH: '1' },
    )
  ).json();
  const code2 = new URL(approve2.redirectTo).searchParams.get('code');

  const tokenRes = await fetchWorker(`${site}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: code2 ?? '',
      redirect_uri: redirectUri,
      client_id: client.client_id,
      code_verifier: pkce.verifier,
      resource: `${site}/mcp`,
    }),
  });
  assert.equal(tokenRes.status, 200);
  const tokens = await tokenRes.json();
  assert.match(tokens.access_token, /^cal_at_/);
  assert.match(tokens.refresh_token, /^cal_rt_/);
  assert.equal(tokens.token_type, 'Bearer');
  assert.equal(tokens.scope, 'mcp:read');

  // 7) 持 OAuth 只读令牌访问 /mcp：可读、隐藏写工具、调写工具被拒、已鉴权 GET 返回 405
  const listRes = await fetchWorker(`${site}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${tokens.access_token}`, 'content-type': 'application/json' },
    body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}',
  });
  assert.equal(listRes.status, 200);
  const listed = (await listRes.json()).result.tools;
  assert.ok(listed.some((x) => x.name === 'get_overview'));
  assert.equal(
    listed.some((x) => x.name === 'create_subscription'),
    false,
  );

  const writeAttempt = await (
    await fetchWorker(`${site}/mcp`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tokens.access_token}`, 'content-type': 'application/json' },
      body: '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"create_subscription","arguments":{}}}',
    })
  ).json();
  assert.equal(writeAttempt.result.isError, true);

  const authedGet = await fetchWorker(`${site}/mcp`, {
    method: 'GET',
    headers: { authorization: `Bearer ${tokens.access_token}`, accept: 'text/event-stream' },
  });
  assert.equal(authedGet.status, 405);

  // 8) 刷新令牌轮换：尝试升级权限被拒，正常刷新后旧刷新令牌立即失效
  const expandAttempt = await fetchWorker(`${site}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: tokens.refresh_token,
      client_id: client.client_id,
      scope: 'mcp:write',
    }),
  });
  assert.equal(expandAttempt.status, 400);

  const refreshRes = await fetchWorker(`${site}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: tokens.refresh_token,
      client_id: client.client_id,
    }),
  });
  assert.equal(refreshRes.status, 200);
  const rotated = await refreshRes.json();
  assert.notEqual(rotated.access_token, tokens.access_token);
  assert.notEqual(rotated.refresh_token, tokens.refresh_token);

  // 旧刷新令牌重放失败
  const replay = await fetchWorker(`${site}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: tokens.refresh_token,
      client_id: client.client_id,
    }),
  });
  assert.equal(replay.status, 400);

  // 9) 管理接口可见已授权应用（不暴露哈希），吊销后新访问令牌立即失效
  const grants = await (await fetchWorker(`${site}/api/oauth/grants`, {}, { DEV_BYPASS_AUTH: '1' })).json();
  assert.equal(grants.length, 1);
  assert.equal(grants[0].clientName, 'Fictional iOS Companion');
  assert.equal(grants[0].scope, 'read');
  assert.equal('access_hash' in grants[0], false);

  const revokeUi = await fetchWorker(`${site}/api/oauth/grants/${grants[0].id}`, { method: 'DELETE' }, { DEV_BYPASS_AUTH: '1' });
  assert.equal(revokeUi.status, 200);

  const afterRevoke = await fetchWorker(`${site}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${rotated.access_token}`, 'content-type': 'application/json' },
    body: '{"jsonrpc":"2.0","id":3,"method":"ping"}',
  });
  assert.equal(afterRevoke.status, 401);
  assert.match(afterRevoke.headers.get('www-authenticate') ?? '', /error="invalid_token"/);
});

test('CIMD 客户端元信息文档、RFC 7009 吊销、静态令牌共存、aiEnabled 开关与定时清理', async () => {
  const site = 'https://calends.bob.dev';
  const cimdId = 'https://ios-client.example.org/oauth/client.json';
  const cimdRedirect = 'https://ios-client.example.org/oauth/cb';
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    if (String(input) === cimdId) {
      return Response.json({
        client_id: cimdId,
        client_name: 'Verified iOS App',
        client_uri: 'https://ios-client.example.org',
        redirect_uris: [cimdRedirect],
        token_endpoint_auth_method: 'none',
      });
    }
    return origFetch(input, init);
  };
  try {
    const pkce = await makePkce('cimd_verifier_0123456789abcdefghijklmnopqrstuvwxyz');
    const q = new URLSearchParams({
      response_type: 'code',
      client_id: cimdId,
      redirect_uri: cimdRedirect,
      code_challenge: pkce.challenge,
      code_challenge_method: 'S256',
      scope: 'mcp:read mcp:write',
      state: 'cimd_st',
      resource: `${site}/mcp`,
    });
    const inspect = await (await fetchWorker(`${site}/api/oauth/authorize?${q}`, {}, { DEV_BYPASS_AUTH: '1' })).json();
    assert.equal(inspect.client.kind, 'cimd');
    assert.equal(inspect.client.name, 'Verified iOS App');

    const approved = await (
      await fetchWorker(
        `${site}/api/oauth/authorize`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            decision: 'approve',
            responseType: 'code',
            clientId: cimdId,
            redirectUri: cimdRedirect,
            codeChallenge: pkce.challenge,
            codeChallengeMethod: 'S256',
            requestedScope: 'mcp:read mcp:write',
            scope: 'write',
            state: 'cimd_st',
            resource: `${site}/mcp`,
          }),
        },
        { DEV_BYPASS_AUTH: '1' },
      )
    ).json();
    const code = new URL(approved.redirectTo).searchParams.get('code');
    const tok = await (
      await fetchWorker(`${site}/oauth/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'authorization_code',
          code,
          redirect_uri: cimdRedirect,
          client_id: cimdId,
          code_verifier: pkce.verifier,
          resource: `${site}/mcp`,
        }),
      })
    ).json();
    assert.equal(tok.scope, 'mcp:read mcp:write');

    // 静态 Bearer 令牌与 OAuth 令牌共存
    const staticTk = await createToken(env, 'CLI', 'write');
    for (const bearer of [tok.access_token, staticTk.token]) {
      const r = await fetchWorker(`${site}/mcp`, {
        method: 'POST',
        headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
        body: '{"jsonrpc":"2.0","id":1,"method":"ping"}',
      });
      assert.equal(r.status, 200);
    }

    // 关闭 aiEnabled 后，注册、授权、换令牌与 MCP 全部返回 403
    await putKv(env, 'settings', { ...DEFAULT_SETTINGS, aiEnabled: false });
    assert.equal(
      (
        await fetchWorker(`${site}/oauth/register`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ client_name: 'X', redirect_uris: ['https://x.example/cb'] }),
        })
      ).status,
      403,
    );
    assert.equal((await fetchWorker(`${site}/api/oauth/authorize?${q}`, {}, { DEV_BYPASS_AUTH: '1' })).status, 403);
    assert.equal(
      (
        await fetchWorker(`${site}/oauth/token`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: tok.refresh_token, client_id: cimdId }),
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await fetchWorker(`${site}/mcp`, {
          method: 'POST',
          headers: { authorization: `Bearer ${tok.access_token}`, 'content-type': 'application/json' },
          body: '{"jsonrpc":"2.0","id":1,"method":"ping"}',
        })
      ).status,
      403,
    );
    await putKv(env, 'settings', { ...DEFAULT_SETTINGS, aiEnabled: true });

    // RFC 7009 主动吊销
    const rev = await fetchWorker(`${site}/oauth/revoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: tok.refresh_token, client_id: cimdId }),
    });
    assert.equal(rev.status, 200);
    assert.equal(
      (
        await fetchWorker(`${site}/mcp`, {
          method: 'POST',
          headers: { authorization: `Bearer ${tok.access_token}`, 'content-type': 'application/json' },
          body: '{"jsonrpc":"2.0","id":1,"method":"ping"}',
        })
      ).status,
      401,
    );

    // 定时清理不会报错且能清理过期记录
    await sweepOAuth(env);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('loopback 动态端口匹配与 DCR 按 IP 限流', async () => {
  const site = 'https://calends.carol.dev';
  const reg = await (
    await fetchWorker(`${site}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': '198.51.100.10' },
      body: JSON.stringify({ client_name: 'Local CLI', redirect_uris: ['http://127.0.0.1:40000/cb'] }),
    })
  ).json();

  const pkce = await makePkce('loopback_verifier_0123456789abcdefghijklmnopqrstuvwxyz');
  const dynamicCb = 'http://127.0.0.1:51234/cb';
  const approve = await fetchWorker(
    `${site}/api/oauth/authorize`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        decision: 'approve',
        responseType: 'code',
        clientId: reg.client_id,
        redirectUri: dynamicCb,
        codeChallenge: pkce.challenge,
        codeChallengeMethod: 'S256',
        requestedScope: 'mcp:read',
        scope: 'write', // 请求方只申请了只读，即便传 write 也不能提权
        state: 'lb',
        resource: `${site}/mcp`,
      }),
    },
    { DEV_BYPASS_AUTH: '1' },
  );
  assert.equal(approve.status, 200);
  const code = new URL((await approve.json()).redirectTo).searchParams.get('code');
  const tok = await (
    await fetchWorker(`${site}/oauth/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: code ?? '',
        redirect_uri: dynamicCb,
        client_id: reg.client_id,
        code_verifier: pkce.verifier,
      }),
    })
  ).json();
  assert.equal(tok.scope, 'mcp:read');

  // 同一 IP 连续注册超过 20 次触发 429
  let lastStatus = 0;
  for (let i = 0; i < 20; i++) {
    const r = await fetchWorker(`${site}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': '198.51.100.10' },
      body: JSON.stringify({ client_name: `Burst ${i}`, redirect_uris: ['https://burst.example/cb'] }),
    });
    lastStatus = r.status;
  }
  assert.equal(lastStatus, 429);
});
