// 合并前安全审查的回归：同步令牌不能借助手改服务器私有设置、页面不许跨来源嵌入、CIMD 超大响应边读边拒、PKCE verifier 接受 RFC 7636 全部字符。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { openD1 } from '../docker/d1.mjs';
import { DEFAULT_SETTINGS } from '../shared/types.ts';
import { ensureMigrated } from '../worker/migrate.ts';
import { getSettings, putKv } from '../worker/store.ts';
import { createSyncToken } from '../worker/sync-auth.ts';

const hook = registerHooks({
  load(url, ctx, next) {
    if (url.endsWith('.json')) return { format: 'module', source: `export default ${readFileSync(new URL(url), 'utf8')}`, shortCircuit: true };
    return next(url, ctx);
  },
});
const { default: worker } = await import('../worker/index.ts');
hook.deregister();

const site = 'https://calends.fictional.test';
const html = { fetch: async () => new Response('<html>spa</html>', { headers: { 'content-type': 'text/html; charset=utf-8' } }) };

async function fixture(t) {
  const env = { DB: openD1(':memory:'), ASSETS: html };
  t.after(() => env.DB.close());
  await ensureMigrated(env);
  await putKv(env, 'settings', { ...DEFAULT_SETTINGS, aiEnabled: true });
  const call = (path, init = {}, extra = {}) => worker.fetch(new Request(site + path, init), { ...env, ...extra });
  return { env, call };
}

const b64url = (bytes) => Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

test('/assets/ 下找不到的文件回 404，不把首页当脚本返回；页面路由照常回首页', async (t) => {
  const { call } = await fixture(t);
  const missing = await call('/assets/index-gone.js');
  assert.equal(missing.status, 404);
  assert.equal(missing.headers.get('cache-control'), 'no-store');
  assert.equal((await call('/list')).status, 200);
  const js = { fetch: async () => new Response('ok()', { headers: { 'content-type': 'text/javascript' } }) };
  assert.equal((await call('/assets/index-here.js', {}, { ASSETS: js })).status, 200);
});

test('#65: page requests never redirect, expired cookies get a 401 and only the public endpoint follows the sharing switch', async (t) => {
  const { env, call } = await fixture(t);
  const setupToken = 'fictional-setup';
  const setup = await call(
    '/api/auth/setup',
    { method: 'POST', headers: { origin: site, 'content-type': 'application/json' }, body: JSON.stringify({ setupToken, password: 'fixture-only-65' }) },
    { SETUP_TOKEN: setupToken },
  );
  assert.equal(setup.status, 200);
  const headers = { cookie: setup.headers.get('set-cookie').split(';')[0] };
  assert.equal((await call('/api/state', { headers })).status, 200);
  await env.DB.prepare('UPDATE sessions SET expires_at = 0').run();
  for (const publicView of [false, true]) {
    await putKv(env, 'settings', { ...DEFAULT_SETTINGS, publicView });
    for (const credentials of [{}, { headers }]) {
      for (const path of ['/', '/login', '/overview']) {
        const page = await call(path, credentials);
        assert.equal(page.status, 200);
        assert.equal(page.headers.get('location'), null);
      }
      assert.equal((await call('/api/state', credentials)).status, 401);
      assert.equal((await (await call('/api/auth/status', credentials)).json()).publicView, publicView);
      assert.equal((await call('/api/public', credentials)).status, publicView ? 200 : 404);
    }
  }
});

test('同步令牌经助手 apply 不能改公开页、通知渠道和偏好', async (t) => {
  const { env, call } = await fixture(t);
  const { token } = await createSyncToken(env, 'Fictional phone');
  const apply = (args) =>
    call('/api/sync/v1/assistant/apply', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ tool: 'update_settings', args }),
    });
  for (const args of [{ set: { publicView: true } }, { channel_enabled: { email: false } }, { prefs: {} }, 'x', ['prefs']]) {
    const r = await apply(args);
    assert.equal(r.status, 400, JSON.stringify(args));
  }
  assert.notEqual((await getSettings(env)).publicView, true);
  assert.equal((await call('/api/public')).status, 404);
});

test('页面带同源嵌入限制，接口响应不受影响', async (t) => {
  const { call } = await fixture(t);
  const page = await call('/oauth/authorize');
  assert.equal(page.headers.get('content-security-policy'), "frame-ancestors 'self'; frame-src 'self'");
  assert.equal(page.headers.get('x-frame-options'), 'SAMEORIGIN');
  // 全站内容安全策略其余指令仍以 Report-Only 试运行：强制策略只有 frame-ancestors 与 frame-src（子帧只能是同源的插件引导页）
  const report = page.headers.get('content-security-policy-report-only') ?? '';
  for (const part of ["script-src 'self' 'sha256-", "'wasm-unsafe-eval'", "object-src 'none'", "base-uri 'self'"]) assert.ok(report.includes(part), part);
  assert.doesNotMatch(report, /fonts\.(googleapis|gstatic)\.com/);
  for (const rel of ['../app/index.html', '../app/public/sw.js', '../worker/email.ts']) {
    assert.doesNotMatch(readFileSync(new URL(rel, import.meta.url), 'utf8'), /fonts\.(googleapis|gstatic)\.com/, rel);
  }
  const api = await call('/api/sync/v1/hello');
  assert.equal(api.headers.get('x-frame-options'), null);
  assert.equal(api.headers.get('content-security-policy-report-only'), null);
  // 只让部分路径先跑 Worker 的 Cloudflare 部署，页面直接由静态资源返回，靠 _headers 带上同样的头
  const rules = readFileSync(new URL('../app/public/_headers', import.meta.url), 'utf8');
  assert.match(rules, /^\/\*$/m);
  assert.match(rules, /Content-Security-Policy: frame-ancestors 'self'; frame-src 'self'$/m);
  assert.match(rules, /X-Frame-Options: SAMEORIGIN/);
});

test('CIMD 文档超过上限：没有 content-length 的流式响应也在读到上限时拒绝', { timeout: 5000 }, async (t) => {
  const { call } = await fixture(t);
  const cimdId = 'https://huge-client.fictional.test/client.json';
  let pulled = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    if (String(input) !== cimdId) return origFetch(input, init);
    const chunk = new Uint8Array(16 * 1024).fill(32);
    return new Response(
      new ReadableStream({
        pull(c) {
          pulled++;
          c.enqueue(chunk);
        },
      }),
      { headers: { 'content-type': 'application/json' } },
    );
  };
  t.after(() => {
    globalThis.fetch = origFetch;
  });
  const q = new URLSearchParams({
    response_type: 'code',
    client_id: cimdId,
    redirect_uri: 'https://huge-client.fictional.test/cb',
    code_challenge: 'a'.repeat(43),
    code_challenge_method: 'S256',
    resource: `${site}/mcp`,
  });
  const r = await call(`/api/oauth/authorize?${q}`, {}, { DEV_BYPASS_AUTH: '1' });
  assert.ok(r.status >= 400, `status ${r.status}`);
  assert.match(JSON.stringify(await r.json()), /too large/i);
  assert.ok(pulled <= 8, `读了 ${pulled} 块才停`);
});

test('PKCE verifier 含 . 和 ~（RFC 7636 unreserved）可以换到令牌', async (t) => {
  const { call } = await fixture(t);
  const verifier = 'fictional.verifier~0123456789abcdefghijklmnopqrstuvwxyz';
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
  const reg = await (
    await call('/oauth/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'Fictional CLI', redirect_uris: ['http://127.0.0.1:43123/cb'], token_endpoint_auth_method: 'none' }),
    })
  ).json();
  const approved = await (
    await call(
      '/api/oauth/authorize',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          decision: 'approve',
          responseType: 'code',
          clientId: reg.client_id,
          redirectUri: 'http://127.0.0.1:43123/cb',
          codeChallenge: challenge,
          codeChallengeMethod: 'S256',
          requestedScope: 'mcp:read',
          scope: 'read',
          state: 'st',
          resource: `${site}/mcp`,
        }),
      },
      { DEV_BYPASS_AUTH: '1' },
    )
  ).json();
  const code = new URL(approved.redirectTo).searchParams.get('code');
  const tok = await (
    await call('/oauth/token', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        code,
        redirect_uri: 'http://127.0.0.1:43123/cb',
        client_id: reg.client_id,
        code_verifier: verifier,
        resource: `${site}/mcp`,
      }),
    })
  ).json();
  assert.ok(tok.access_token, JSON.stringify(tok));
});
