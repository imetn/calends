// GitHub 插件分发与市场缓存：固定 Tag 解析、零跳转直装、Tag 与清单版本一致、预览后换包 409、指针路径穿越、
// 目录按条目跳过 / serial 防回滚 / 吊销名单、社区搜索词只在内存过滤、零插件定时检查零请求零写库、缓存写入不推进版本号。
// 出站全部用替身 fetch，只用虚构数据与虚构仓库。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, before, test } from 'node:test';
import { openD1 } from '../docker/d1.mjs';
import { flatten, setLocale } from '../shared/i18n.ts';
import core from '../shared/locales/en/core.json' with { type: 'json' };
import server from '../shared/locales/en/server.json' with { type: 'json' };
import { ensureMigrated } from '../worker/migrate.ts';
import { canonicalJson, getPluginDataRev, getPluginRev, installBundle, sourceOriginKey } from '../worker/plugins/store.ts';
import { officialBundle } from '../worker/plugins/catalog.ts';
import {
  fetchOfficialRegistryBundle,
  getOfficialRegistry,
  officialSerialKey,
  parseRegistryPayload,
  registrySource,
  writeMetaJson,
} from '../worker/plugins/registry.ts';
import {
  GITHUB_USER_AGENT,
  checkPluginUpdates,
  fetchGithubBundle,
  filterCommunity,
  getCommunity,
  knownRevokedIds,
  parseGitTags,
  parsePinnedRef,
  pointerBundlePath,
} from '../worker/plugins/github.ts';
import { pluginRoutes } from '../worker/plugins/routes.ts';

const sha = (s) => createHash('sha256').update(s).digest('hex');
const dirs = [];
async function freshEnv(name, extra = {}) {
  const d = mkdtempSync(join(tmpdir(), `calends-github-${name}-`));
  dirs.push(d);
  const env = { DB: openD1(join(d, 'test.sqlite')), ...extra };
  await ensureMigrated(env);
  return env;
}
const realFetch = globalThis.fetch;
before(() => setLocale('en', [flatten('core', core), flatten('server', server)]));
afterEach(() => {
  globalThis.fetch = realFetch;
});
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** 替身 fetch：按地址返回预设响应，记下每次请求的地址、跳转方式与请求头 */
function stubFetch(routes) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), redirect: init.redirect, headers: { ...init.headers } });
    const hit = routes(String(url), init);
    if (!hit) return new Response('not found', { status: 404 });
    return hit;
  };
  return calls;
}
const jsonRes = (v, status = 200, headers = {}) =>
  new Response(typeof v === 'string' ? v : JSON.stringify(v), { status, headers: { 'content-type': 'application/json', ...headers } });
const rejects = async (p, status, code) =>
  assert.rejects(p, (e) => {
    assert.equal(e.status, status, `${e.message}`);
    assert.equal(e.code, code, e.message);
    return true;
  });
const api = async (env, method, path, body) => {
  const res = await pluginRoutes(
    new Request(`https://ledger.example${path}`, {
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
    }),
    env,
    path.split('?')[0],
  );
  return { status: res.status, body: await res.json() };
};

const PID = 'dev.fictional.carpool';
const manifest = (version = '1.2.3', patch = {}) => ({
  id: PID,
  name: 'Fictional Carpool',
  version,
  api: '^1.0',
  tier: 2,
  capabilities: { data: [], writes: ['plugin:records'], contexts: ['app'], egress: [] },
  contributes: { collections: [{ id: 'cars', schema: { type: 'object', properties: { name: { type: 'string' } } }, indexes: [] }] },
  ...patch,
});
const RAW = 'https://raw.githubusercontent.com/Fictional/Carpool/refs/tags/';

test('固定引用：只认 owner/repo@v1.2.3，裸仓库、浮动分支、裸 SHA 一律 400 pin_required', () => {
  assert.deepEqual(parsePinnedRef('github:Fictional/Carpool@v1.2.3'), {
    owner: 'Fictional',
    repo: 'Carpool',
    tag: 'v1.2.3',
    sourceRef: 'github:fictional/carpool@v1.2.3',
  });
  assert.equal(parsePinnedRef('fictional/carpool@1.2.3-beta.1').tag, '1.2.3-beta.1');
  for (const bad of [
    'fictional/carpool',
    'github:fictional/carpool',
    'fictional/carpool@',
    'fictional/carpool@main',
    'fictional/carpool@master',
    'fictional/carpool@latest',
    'fictional/carpool@HEAD',
    'fictional/carpool@0123456789abcdef0123456789abcdef01234567',
    'fictional/carpool@abc1234',
    'fictional/carpool@v1.2',
    'fictional/carpool@release-1',
  ]) {
    assert.throws(
      () => parsePinnedRef(bad),
      (e) => e.status === 400 && e.code === 'pin_required',
      bad,
    );
  }
  for (const bad of ['../x@v1.0.0', 'a/b/c@v1.0.0', 'own er/repo@v1.0.0', 'owner/..@v1.0.0', 42])
    assert.throws(
      () => parsePinnedRef(bad),
      (e) => e.status === 400,
      String(bad),
    );
});

test('指针 calends-plugin.json：bundle 只许最多 4 段、以 .json 结尾的相对路径，拒绝 % .. 与反斜杠', () => {
  assert.equal(pointerBundlePath({}), 'bundle.json');
  assert.equal(pointerBundlePath({ bundle: 'dist/bundle.json' }), 'dist/bundle.json');
  for (const bad of ['../bundle.json', '%2e%2e/bundle.json', 'a/b/c/d/e.json', 'dist/bundle.js', 'a\\b.json', '/abs.json', 'a/../b.json', 'a//b.json', 7]) {
    assert.throws(
      () => pointerBundlePath({ bundle: bad }),
      (e) => e.status === 422 && e.code === 'invalid_pointer',
      String(bad),
    );
  }
});

test('直装：只访问 raw.githubusercontent.com、禁止跳转、带固定 User-Agent，Tag 必须等于清单版本', async () => {
  const env = await freshEnv('fetch', { PLUGIN_OFFICIAL_REGISTRY_URL: 'https://x.example/r.json' });
  const body = JSON.stringify({ manifest: manifest('1.2.3'), config: { x: 1 }, secrets: { y: 2 } });
  const calls = stubFetch((url) => (url === `${RAW}v1.2.3/bundle.json` ? jsonRes(body) : undefined));
  const got = await fetchGithubBundle(env, 'Fictional/Carpool@v1.2.3');
  assert.equal(got.bundleSha256, sha(body));
  assert.equal(got.ref.sourceRef, 'github:fictional/carpool@v1.2.3');
  assert.deepEqual(Object.keys(got.bundle), ['manifest'], '包里的配置与密钥不采信');
  assert.deepEqual(
    calls.map((c) => c.url),
    [`${RAW}v1.2.3/calends-plugin.json`, `${RAW}v1.2.3/bundle.json`],
  );
  for (const c of calls) {
    assert.equal(new URL(c.url).hostname, 'raw.githubusercontent.com');
    assert.equal(c.redirect, 'manual');
    assert.equal(c.headers['user-agent'], GITHUB_USER_AGENT);
  }
  assert.ok(!calls.some((c) => c.url.includes('api.github.com')));

  // 指针改了包路径
  stubFetch((url) =>
    url === `${RAW}v1.2.3/calends-plugin.json` ? jsonRes({ bundle: 'dist/plugin.json' }) : url === `${RAW}v1.2.3/dist/plugin.json` ? jsonRes(body) : undefined,
  );
  assert.equal((await fetchGithubBundle(env, 'Fictional/Carpool@v1.2.3')).bundleSha256, sha(body));
  // 指针要穿越
  stubFetch((url) => (url.endsWith('calends-plugin.json') ? jsonRes({ bundle: '../../other/bundle.json' }) : jsonRes(body)));
  await rejects(fetchGithubBundle(env, 'Fictional/Carpool@v1.2.3'), 422, 'invalid_pointer');

  // maxRedirects: 0：任何跳转都不跟（仓库转让 / 改名后的静默劫持）
  const redirects = stubFetch(
    () => new Response(null, { status: 302, headers: { location: 'https://raw.githubusercontent.com/attacker/x/refs/tags/v1.2.3/bundle.json' } }),
  );
  await rejects(fetchGithubBundle(env, 'Fictional/Carpool@v1.2.3'), 502, 'github_failed');
  assert.equal(redirects.length, 1);

  // Tag 与清单版本不一致
  stubFetch((url) => (url.endsWith('bundle.json') ? jsonRes({ manifest: manifest('9.9.9') }) : undefined));
  await rejects(fetchGithubBundle(env, 'Fictional/Carpool@v1.2.3'), 422, 'tag_version_mismatch');

  // 官方吊销名单（缓存）里的插件不许装
  await writeMetaJson(env, 'official_registry', {
    cachedAt: new Date().toISOString(),
    registry: { url: 'https://x.example/r.json', entries: [], skippedCount: 0, revokedIds: [PID] },
  });
  stubFetch((url) => (url.endsWith('bundle.json') ? jsonRes(body) : undefined));
  await rejects(fetchGithubBundle(env, 'Fictional/Carpool@v1.2.3'), 403, 'plugin_revoked');
});

test('预览与安装：预览返回 Tag、整包哈希与规范来源；安装时内容变了 409 bundle_changed', async () => {
  const env = await freshEnv('install');
  let body = JSON.stringify({ manifest: manifest('1.2.3') });
  stubFetch((url) => (url.endsWith('/bundle.json') ? jsonRes(body) : undefined));
  const pv = await api(env, 'POST', '/api/plugins/github/preview', { ref: 'github:Fictional/Carpool@v1.2.3' });
  assert.equal(pv.status, 200, JSON.stringify(pv.body));
  assert.equal(pv.body.tag, 'v1.2.3');
  assert.equal(pv.body.bundleSha256, sha(body));
  assert.equal(pv.body.sourceRef, 'github:fictional/carpool@v1.2.3');
  assert.equal(pv.body.manifest.id, PID);
  assert.equal((await api(env, 'POST', '/api/plugins/github/preview', { ref: 'fictional/carpool@main' })).body.code, 'pin_required');

  const before = await getPluginRev(env);
  body = JSON.stringify({ manifest: manifest('1.2.3', { description: 'swapped after preview' }) });
  const changed = await api(env, 'POST', '/api/plugins/github/install', {
    ref: 'Fictional/Carpool@v1.2.3',
    expectedTag: 'v1.2.3',
    expectedBundleSha256: pv.body.bundleSha256,
  });
  assert.equal(changed.status, 409);
  assert.equal(changed.body.code, 'bundle_changed');
  assert.equal(await getPluginRev(env), before, '拒绝时不写库');
  const ok = await api(env, 'POST', '/api/plugins/github/install', { ref: 'Fictional/Carpool@v1.2.3', expectedTag: 'v1.2.3', expectedBundleSha256: sha(body) });
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  assert.equal(ok.body.plugin.sourceType, 'github');
  assert.equal(ok.body.plugin.sourceRef, 'github:fictional/carpool@v1.2.3');
  // 少了 expectedTag 同样拒绝
  assert.equal(
    (await api(env, 'POST', '/api/plugins/github/install', { ref: 'Fictional/Carpool@v1.2.3', expectedBundleSha256: sha(body) })).body.code,
    'bundle_changed',
  );
});

const isoDay = (ms) => new Date(ms).toISOString();
const entry = (id, version, patch = {}) => ({
  bundleUrl: `https://cdn.example/${id}.json`,
  bundleSha256: 'a'.repeat(64),
  manifest: { ...manifest(version), id, ...patch },
});

test('目录：不兼容条目逐条跳过并计数，serial / expiresAt / revokedIds 正确解析', () => {
  const now = Date.parse('2026-06-15T00:00:00Z');
  const reg = parseRegistryPayload(
    {
      name: 'Fictional Registry',
      serial: 7,
      expiresAt: '2026-06-01T00:00:00Z',
      revokedIds: ['dev.fictional.bad', 'NOT AN ID'],
      plugins: [
        entry('dev.fictional.one', '1.0.0'),
        entry('dev.fictional.future', '1.0.0', { contributes: { hologram: [{ id: 'x' }] } }),
        { bundleUrl: 'http://insecure.example/x.json', bundleSha256: 'a'.repeat(64), manifest: manifest() },
        entry('dev.fictional.one', '2.0.0'),
        entry('dev.fictional.bad', '1.0.0'),
      ],
    },
    'https://cdn.example/registry.json',
    now,
  );
  assert.deepEqual(
    reg.entries.map((e) => e.id),
    ['dev.fictional.one'],
  );
  assert.equal(reg.skippedCount, 3);
  assert.equal(reg.serial, 7);
  assert.equal(reg.expired, true);
  assert.deepEqual(reg.revokedIds, ['dev.fictional.bad']);
  assert.throws(
    () => parseRegistryPayload({ plugins: [], serial: 0 }, 'https://cdn.example/r.json'),
    (e) => e.code === 'registry_invalid',
  );
  assert.throws(
    () => parseRegistryPayload({ plugins: 'x' }, 'https://cdn.example/r.json'),
    (e) => e.code === 'registry_invalid',
  );
});

async function signer() {
  const kp = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  const pub = Buffer.from(await crypto.subtle.exportKey('raw', kp.publicKey)).toString('hex');
  const sign = async (payload) => ({
    payload,
    signature: Buffer.from(await crypto.subtle.sign({ name: 'Ed25519' }, kp.privateKey, new TextEncoder().encode(canonicalJson(payload)))).toString('base64'),
  });
  return { pub, sign };
}

test('官方目录缓存：写缓存不推进版本号，serial 回退与拉取失败都沿用上次成功的副本并标 stale', async () => {
  const { pub, sign } = await signer();
  const url = 'https://cdn.example/registry.json';
  const env = await freshEnv('official', { PLUGIN_OFFICIAL_REGISTRY_URL: url, PLUGIN_OFFICIAL_REGISTRY_PUBLIC_KEY: pub });
  const revs = async () => [await getPluginRev(env), await getPluginDataRev(env)];
  const before = await revs();
  let doc = await sign({ serial: 5, plugins: [entry('dev.fictional.one', '1.0.0')] });
  const calls = stubFetch((u) => (u === url ? jsonRes(doc) : undefined));
  const t0 = Date.parse('2026-06-15T00:00:00Z');
  const a = await getOfficialRegistry(env, { now: t0 });
  assert.equal(a.stale, false);
  assert.equal(a.registry.serial, 5);
  assert.deepEqual(await revs(), before, '缓存写入不推进 plugin_rev / plugin_data_rev');
  // 30 分钟内直接用缓存
  await getOfficialRegistry(env, { now: t0 + 60_000 });
  assert.equal(calls.length, 1);
  // 序号回退：拒收，沿用缓存
  doc = await sign({ serial: 4, plugins: [] });
  const b = await getOfficialRegistry(env, { now: t0 + 31 * 60_000 });
  assert.equal(b.stale, true);
  assert.equal(b.registry.serial, 5);
  assert.equal(b.registry.entries.length, 1);
  // 签名不对：同样沿用缓存
  doc = { ...(await sign({ serial: 9, plugins: [] })), signature: 'AAAA' };
  assert.equal((await getOfficialRegistry(env, { now: t0 + 62 * 60_000 })).stale, true);
  // 网络失败、没有缓存：stale 且没有目录（界面只剩内置官方插件）
  const env2 = await freshEnv('official2', { PLUGIN_OFFICIAL_REGISTRY_URL: url, PLUGIN_OFFICIAL_REGISTRY_PUBLIC_KEY: pub });
  globalThis.fetch = async () => {
    throw new Error('offline');
  };
  assert.deepEqual(await getOfficialRegistry(env2, { now: t0 }), { configured: true, stale: true });
  const cat = await api(env2, 'GET', '/api/plugins/catalog');
  assert.equal(cat.body.official.length, 4);
  assert.equal(cat.body.officialRegistry.stale, true);
  // 没配置：不发请求
  const env3 = await freshEnv('official3');
  const none = stubFetch(() => undefined);
  assert.deepEqual(await getOfficialRegistry(env3), { configured: false, stale: false });
  assert.equal(none.length, 0);
});

test('社区发现：签名索引缓存，?q= 只在内存里过滤，绝不发给 GitHub', async () => {
  const { pub, sign } = await signer();
  const url = 'https://cdn.example/community-index.json';
  const env = await freshEnv('community', { PLUGIN_COMMUNITY_INDEX_URL: url, PLUGIN_COMMUNITY_INDEX_PUBLIC_KEY: pub });
  const doc = await sign({
    serial: 3,
    revokedIds: ['dev.fictional.revoked'],
    plugins: [
      { repo: 'fictional/carpool', author: 'fictional', stars: 12, description: 'Carpool ledger\u202Eevil', license: 'MIT', latestTag: 'v1.3.0' },
      { repo: 'fictional/servers', author: 'someone', stars: 3, description: 'Server costs', latestTag: 'main' },
      { repo: 'bad repo/x' },
    ],
  });
  const calls = stubFetch((u) => (u === url ? jsonRes(doc) : undefined));
  const before = await getPluginRev(env);
  const res = await api(env, 'GET', '/api/plugins/github/discover?q=CARPOOL');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.items, [
    {
      origin: 'github',
      unreviewed: true,
      repo: 'fictional/carpool',
      author: 'fictional',
      stars: 12,
      description: 'Carpool ledger evil',
      license: 'MIT',
      latestTag: 'v1.3.0',
    },
  ]);
  assert.equal(res.body.source, 'index');
  const all = await api(env, 'GET', '/api/plugins/github/discover?q=');
  assert.equal(all.body.items.length, 2);
  assert.equal(all.body.items[1].latestTag, undefined, '浮动 Tag 不采信');
  assert.equal(calls.length, 1, '1 小时缓存');
  assert.ok(calls.every((c) => !c.url.includes('CARPOOL') && !c.url.toLowerCase().includes('q=carpool')));
  assert.equal(await getPluginRev(env), before);
  assert.deepEqual(
    filterCommunity(all.body.items, 'someone').map((x) => x.repo),
    ['fictional/servers'],
  );

  // 实时 GitHub 搜索兜底：没有令牌、不是 Node 运行时（Cloudflare 共享出口）时不发请求
  const cf = await freshEnv('cf');
  const none = stubFetch(() => undefined);
  assert.deepEqual(await getCommunity(cf), { items: [], source: 'none', stale: false });
  assert.equal(none.length, 0);
  // 独立出口的 Node 运行时：固定查询、带 ETag，用户搜索词不进查询串
  const node = await freshEnv('node', { RUNTIME: 'node' });
  const search = stubFetch((u, init) =>
    u.startsWith('https://api.github.com/search/repositories')
      ? init.headers['if-none-match']
        ? new Response(null, { status: 304 })
        : jsonRes(
            { items: [{ full_name: 'fictional/live', owner: { login: 'fictional' }, stargazers_count: 1, description: 'Live', license: { spdx_id: 'MIT' } }] },
            200,
            { etag: '"e1"' },
          )
      : undefined,
  );
  const live = await api(node, 'GET', '/api/plugins/github/discover?q=live');
  assert.equal(live.body.source, 'search');
  assert.equal(live.body.items[0].repo, 'fictional/live');
  assert.equal(search[0].url, 'https://api.github.com/search/repositories?q=topic:calends-plugin+archived:false+fork:false&sort=stars&per_page=100');
  assert.equal(search[0].redirect, 'manual');
  assert.equal(search[0].headers['user-agent'], GITHUB_USER_AGENT);
  const again = await getCommunity(node, { now: Date.now() + 2 * 3_600_000 });
  assert.equal(again.items[0].repo, 'fictional/live');
  assert.equal(search[1].headers['if-none-match'], '"e1"');
});

test('每日更新检查：零插件实例零请求零写库', async () => {
  const env = await freshEnv('cron-zero', {
    PLUGIN_OFFICIAL_REGISTRY_URL: 'https://cdn.example/r.json',
    PLUGIN_OFFICIAL_REGISTRY_PUBLIC_KEY: 'a'.repeat(64),
    RUNTIME: 'node',
  });
  const calls = stubFetch(() => undefined);
  const dump = async () => JSON.stringify((await env.DB.prepare('SELECT * FROM kv ORDER BY key').all()).results);
  const before = await dump();
  assert.equal(await checkPluginUpdates(env), undefined);
  assert.equal(calls.length, 0);
  assert.equal(await dump(), before);
});

test('每日更新检查：只写 available_updates、不推进版本号，直装仓库走 Git Smart HTTP 且不调 api.github.com', async () => {
  const { pub, sign } = await signer();
  const url = 'https://cdn.example/community-index.json';
  const env = await freshEnv('cron', { PLUGIN_COMMUNITY_INDEX_URL: url, PLUGIN_COMMUNITY_INDEX_PUBLIC_KEY: pub });
  // 两个 GitHub 直装插件：一个在索引里，一个不在
  await installBundle(env, { manifest: manifest('1.2.3') }, { sourceType: 'github', sourceRef: 'github:fictional/carpool@v1.2.3' });
  await installBundle(
    env,
    { manifest: { ...manifest('0.1.0'), id: 'dev.fictional.solo', name: 'Fictional Solo' } },
    { sourceType: 'github', sourceRef: 'github:fictional/solo@v0.1.0' },
  );
  const doc = await sign({ plugins: [{ repo: 'fictional/carpool', author: 'fictional', stars: 1, latestTag: 'v1.3.0' }] });
  const pkt = [
    '001e# service=git-upload-pack\n0000',
    `00a1${'1'.repeat(40)} HEAD\0multi_ack side-band-64k\n`,
    `003f${'2'.repeat(40)} refs/heads/main\n`,
    `0041${'3'.repeat(40)} refs/tags/v0.2.0\n`,
    `0044${'4'.repeat(40)} refs/tags/v0.2.0^{}\n`,
    `0041${'5'.repeat(40)} refs/tags/v0.10.0\n`,
    `0041${'6'.repeat(40)} refs/tags/nightly\n0000`,
  ].join('');
  const calls = stubFetch((u) =>
    u === url ? jsonRes(doc) : u === 'https://github.com/fictional/solo.git/info/refs?service=git-upload-pack' ? new Response(pkt, { status: 200 }) : undefined,
  );
  const revs = [await getPluginRev(env), await getPluginDataRev(env)];
  const t0 = Date.parse('2026-06-15T05:00:00Z');
  const out = await checkPluginUpdates(env, t0);
  assert.deepEqual(out.updates, {
    [PID]: { version: '1.3.0', tag: 'v1.3.0', source: 'github' },
    'dev.fictional.solo': { version: '0.10.0', tag: 'v0.10.0', source: 'github' },
  });
  assert.deepEqual([await getPluginRev(env), await getPluginDataRev(env)], revs, '不推进 plugin_rev / plugin_data_rev');
  assert.ok(!calls.some((c) => c.url.includes('api.github.com')));
  for (const c of calls) assert.equal(c.redirect, 'manual');
  // 同一天不重复检查
  const n = calls.length;
  assert.equal(await checkPluginUpdates(env, t0 + 3_600_000), undefined);
  assert.equal(calls.length, n);
  // 界面拿到可用更新，但插件本身不变（绝不自动升级）
  const list = await api(env, 'GET', '/api/plugins');
  const carpool = list.body.plugins.find((p) => p.id === PID);
  assert.equal(carpool.version, '1.2.3');
  assert.deepEqual(carpool.availableUpdate, { version: '1.3.0', tag: 'v1.3.0', source: 'github' });
  const cat = await api(env, 'GET', '/api/plugins/catalog');
  assert.equal(cat.body.availableUpdates[PID].version, '1.3.0');
  assert.deepEqual(parseGitTags(pkt).sort(), ['nightly', 'v0.10.0', 'v0.2.0']);
});

test('官方目录安装来源：地址与公钥只取服务端配置，请求体夹带的地址与公钥不采信', () => {
  const env = { PLUGIN_OFFICIAL_REGISTRY_URL: 'https://registry.fictional.example/official.json', PLUGIN_OFFICIAL_REGISTRY_PUBLIC_KEY: 'ab'.repeat(32) };
  assert.deepEqual(registrySource(env, { official: true, registryUrl: 'https://evil.example/r.json', publicKey: 'cd'.repeat(32) }), {
    url: env.PLUGIN_OFFICIAL_REGISTRY_URL,
    keys: [env.PLUGIN_OFFICIAL_REGISTRY_PUBLIC_KEY],
  });
  assert.throws(
    () => registrySource({}, { official: true }),
    (e) => e.code === 'registry_untrusted',
  );
});

// ---------- 批次 B 回归：官方来源统一、序号单调、过期拒装、失败退避、签名社区索引、定时任务不搜索 ----------

test('回归：官方签名目录装的插件来源写成 official，与内置官方包互相升级不触发 source_conflict', async () => {
  const { pub, sign } = await signer();
  const url = 'https://registry.fictional.example/official.json';
  const env = await freshEnv('official-identity', { PLUGIN_OFFICIAL_REGISTRY_URL: url, PLUGIN_OFFICIAL_REGISTRY_PUBLIC_KEY: pub });
  // 先装内置的官方包
  assert.equal((await api(env, 'POST', '/api/plugins/catalog/nord-theme/install', {})).status, 201);
  const builtin = officialBundle('nord-theme');
  const next = { ...builtin, manifest: { ...builtin.manifest, version: '9.0.0' } };
  const raw = JSON.stringify(next);
  const doc = await sign({
    serial: 1,
    plugins: [{ bundleUrl: 'https://cdn.fictional.example/nord.json', bundleSha256: sha(raw), manifest: next.manifest }],
  });
  stubFetch((u) => (u === url ? jsonRes(doc) : u === 'https://cdn.fictional.example/nord.json' ? jsonRes(raw) : undefined));
  // 目录里的新版本出现在市场里，可以从官方目录升级
  const cat = await api(env, 'GET', '/api/plugins/catalog');
  assert.equal(cat.body.officialRegistry.entries[0].version, '9.0.0');
  const pv = await api(env, 'POST', '/api/plugins/registry/preview', { official: true, id: 'nord-theme' });
  assert.equal(pv.status, 200);
  assert.equal(pv.body.sourceConflict, undefined, '内置官方与官方签名目录同一来源');
  const inst = await api(env, 'POST', '/api/plugins/registry/install', { official: true, id: 'nord-theme', expectedBundleSha256: pv.body.bundleSha256 });
  assert.equal(inst.status, 201);
  assert.equal(inst.body.plugin.sourceType, 'official');
  assert.equal(inst.body.plugin.version, '9.0.0');
  // 请求体夹带别的地址与公钥：official 只认服务端配置
  const evil = await api(env, 'POST', '/api/plugins/registry/preview', {
    official: true,
    id: 'nord-theme',
    registryUrl: 'https://evil.example/r.json',
    publicKey: 'cd'.repeat(32),
  });
  assert.equal(evil.status, 200);
  // 第三方目录用同一个地址装：来源是 registry，不得冒充官方
  assert.equal(sourceOriginKey('registry', url) === 'official', false);
});

test('回归：官方目录序号单调（缓存被清也拒收回退）、过期按当下计算并拒装、拉取失败退避 2 分钟', async () => {
  const { pub, sign } = await signer();
  const url = 'https://registry.fictional.example/official.json';
  const env = await freshEnv('official-serial', { PLUGIN_OFFICIAL_REGISTRY_URL: url, PLUGIN_OFFICIAL_REGISTRY_PUBLIC_KEY: pub });
  const t0 = Date.parse('2026-06-15T00:00:00Z');
  let doc = await sign({ serial: 5, expiresAt: '2026-06-20T00:00:00Z', plugins: [entry('dev.fictional.one', '1.0.0')] });
  const calls = stubFetch((u) => (u === url ? jsonRes(doc) : undefined));
  assert.equal((await getOfficialRegistry(env, { now: t0 })).registry.serial, 5);
  assert.equal(
    Number(
      (
        await env.DB.prepare('SELECT value FROM kv WHERE key = ?1')
          .bind(`plugins:${officialSerialKey(url)}`)
          .first()
      ).value,
    ),
    5,
  );
  // 缓存行被清掉：序号记录仍在，回退的目录照样拒收
  await env.DB.prepare("DELETE FROM kv WHERE key = 'plugins:official_registry'").run();
  doc = await sign({ serial: 4, plugins: [entry('dev.fictional.one', '0.1.0')] });
  const rolled = await getOfficialRegistry(env, { now: t0 + 1000 });
  assert.equal(rolled.stale, true);
  assert.equal(rolled.registry, undefined);
  // 退避：2 分钟内不再请求
  const n = calls.length;
  await getOfficialRegistry(env, { now: t0 + 60_000, force: true });
  assert.equal(calls.length, n);
  // 2 分钟后、同序号的新目录照常接收
  doc = await sign({ serial: 5, expiresAt: '2026-06-20T00:00:00Z', plugins: [entry('dev.fictional.one', '1.0.0')] });
  assert.equal((await getOfficialRegistry(env, { now: t0 + 3 * 60_000 })).stale, false);
  // 过期按读取时刻计算：缓存里没有 expired，过了 expiresAt 读出来就是 expired
  const later = await getOfficialRegistry(env, { now: t0 + 4 * 60_000 });
  assert.equal(later.registry.expired, undefined);
  // 缓存仍在有效期内，但读取时刻已过 expiresAt：读出来就是 expired（缓存里写的 expired: false 不采信）
  await writeMetaJson(env, 'official_registry', {
    cachedAt: new Date(t0 + 4 * 60_000).toISOString(),
    registry: { ...later.registry, expiresAt: '2026-06-15T00:05:00Z', expired: false },
  });
  const expired = await getOfficialRegistry(env, { now: t0 + 6 * 60_000 });
  assert.equal(expired.stale, false);
  assert.equal(expired.registry.expired, true);
  // 安装与预览走同一个加载入口：过期的目录一律拒装（这里用 Date.now() 读取，早已过了 expiresAt）
  await rejects(fetchOfficialRegistryBundle(env, 'dev.fictional.one'), 409, 'registry_expired');
  const res = await api(env, 'POST', '/api/plugins/registry/install', { official: true, id: 'dev.fictional.one', expectedBundleSha256: 'a'.repeat(64) });
  assert.equal(res.status, 409);
  assert.equal(res.body.code, 'registry_expired');
  // 刚拉到就已过期的目录（旧签名重放）不缓存
  const env2 = await freshEnv('official-expired', { PLUGIN_OFFICIAL_REGISTRY_URL: url, PLUGIN_OFFICIAL_REGISTRY_PUBLIC_KEY: pub });
  doc = await sign({ serial: 9, expiresAt: '2026-01-01T00:00:00Z', plugins: [] });
  assert.deepEqual(await getOfficialRegistry(env2, { now: t0 }), { configured: true, stale: true });
});

test('回归：社区索引必须验签，未签名的索引不填充条目也不填充吊销名单', async () => {
  const url = 'https://cdn.example/community-index.json';
  const plain = { revokedIds: [PID], plugins: [{ repo: 'fictional/carpool', author: 'fictional', stars: 1, latestTag: 'v9.0.0' }] };
  // 只配地址不配公钥：不用索引
  const noKey = await freshEnv('community-nokey', { PLUGIN_COMMUNITY_INDEX_URL: url });
  const none = stubFetch(() => jsonRes(plain));
  assert.deepEqual(await getCommunity(noKey), { items: [], source: 'none', stale: false });
  assert.equal(none.length, 0);
  // 配了公钥，但发来的是明文：整份拒收
  const { pub, sign } = await signer();
  const env = await freshEnv('community-plain', { PLUGIN_COMMUNITY_INDEX_URL: url, PLUGIN_COMMUNITY_INDEX_PUBLIC_KEY: pub });
  stubFetch((u) => (u === url ? jsonRes(plain) : undefined));
  const got = await getCommunity(env);
  assert.deepEqual(got.items, []);
  assert.equal(got.stale, true);
  assert.equal((await knownRevokedIds(env)).size, 0);
  // 旧版留下的明文缓存：既不展示也不采信吊销名单
  await writeMetaJson(env, 'community_index', { cachedAt: new Date().toISOString(), source: 'index', items: [], revokedIds: [PID] });
  assert.equal((await knownRevokedIds(env)).has(PID), false);
  // 缺省用官方目录公钥验签
  const env2 = await freshEnv('community-official-key', { PLUGIN_COMMUNITY_INDEX_URL: url, PLUGIN_OFFICIAL_REGISTRY_PUBLIC_KEY: pub });
  const signed = await sign(plain);
  stubFetch((u) => (u === url ? jsonRes(signed) : undefined));
  assert.equal((await getCommunity(env2)).items.length, 1);
  assert.equal((await knownRevokedIds(env2)).has(PID), true);
});

test('回归：定时更新检查只读签名索引，配了 GITHUB_TOKEN 或运行在 Node 上也绝不调用 GitHub 搜索', async () => {
  const env = await freshEnv('cron-nosearch', { RUNTIME: 'node', GITHUB_TOKEN: 'fictional-token' });
  await installBundle(env, { manifest: manifest('1.2.3') }, { sourceType: 'github', sourceRef: 'github:fictional/carpool@v1.2.3' });
  const calls = stubFetch(() => undefined);
  await checkPluginUpdates(env, Date.parse('2026-06-15T05:00:00Z'));
  assert.ok(calls.length > 0, '直装仓库仍走 Git Smart HTTP');
  assert.ok(!calls.some((c) => c.url.includes('api.github.com')), calls.map((c) => c.url).join(', '));
  assert.deepEqual(await getCommunity(env, { indexOnly: true }), { items: [], source: 'none', stale: false });
});

test('目录里同一插件可以新旧版本并列：旧宿主跳过装不了的新版，拿到还能用的旧版', () => {
  const plugins = [entry('dev.fictional.one', '2.0.0', { api: '^1.1' }), entry('dev.fictional.one', '1.4.0')];
  const reg = parseRegistryPayload({ plugins }, 'https://cdn.example/registry.json');
  assert.deepEqual(
    reg.entries.map((e) => e.version),
    ['1.4.0'],
  );
});
