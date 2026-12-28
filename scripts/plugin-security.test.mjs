// 插件 Phase 4/5 的安全边界：示例插件、原型污染、改账提案、Tier 3 汇率与备份、事件投递、签名注册表与页面沙箱。
// 全部在临时数据库上跑真实的 Worker 函数，只用虚构数据；远端一律由替换的 fetch 模拟，不发出任何真实请求。
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, before, test } from 'node:test';
import { createHash } from 'node:crypto';
import { openD1 } from '../docker/d1.mjs';
import { flatten, setLocale } from '../shared/i18n.ts';
import { validatePluginManifest } from '../shared/plugin-contract.ts';
import core from '../shared/locales/en/core.json' with { type: 'json' };
import server from '../shared/locales/en/server.json' with { type: 'json' };
import { ensureMigrated } from '../worker/migrate.ts';
import { loadState, putKv, upsert } from '../worker/store.ts';
import { exportAll } from '../worker/backup.ts';
import {
  canonicalJson,
  getPlugin,
  installBundle,
  listKv,
  previewBundle,
  readSecrets,
  setActiveTheme,
  setPluginConfig,
  setPluginEnabled,
} from '../worker/plugins/store.ts';
import { confirmProposal, createProposal, MAX_PROPOSAL_STEPS, PROPOSAL_RATE_LIMIT, PROPOSAL_TTL_MS, rejectProposal } from '../worker/plugins/proposals.ts';
import { fetchPluginFxRates, remoteBackupStore, rollbackPluginFx, screenFxRates, signRemoteRequest, verifyRemoteSignature } from '../worker/plugins/remote.ts';
import {
  OUTBOX_BACKOFF_MS,
  OUTBOX_BUDGET,
  OUTBOX_MAX_ATTEMPTS,
  clearOutbox,
  flushPluginOutbox,
  retryOutbox,
  scheduledPluginEvents,
  viewOutbox,
} from '../worker/plugins/outbox.ts';
import { pluginChannels } from '../worker/plugins/webhook.ts';
import { readPublicPlugins } from '../worker/plugins/public.ts';
import { verifyRegistryPayload, writeMetaJson } from '../worker/plugins/registry.ts';
import { pluginPreAuth, pluginRoutes } from '../worker/plugins/routes.ts';
import { list_plugin_collections, pluginMcpTools, query_plugin_records } from '../worker/plugins/mcp.ts';
import { saveAutoBackup, viewAutoBackup } from '../worker/autobackup.ts';
import { deriveBackupKey } from '../shared/backup-crypto.ts';

const sha = (s) => createHash('sha256').update(s).digest('hex');
const dirs = [];
async function freshEnv(name) {
  const d = mkdtempSync(join(tmpdir(), `calends-plugin-sec-${name}-`));
  dirs.push(d);
  const env = { DB: openD1(join(d, 'test.sqlite')) };
  await ensureMigrated(env);
  return env;
}
const rejects = async (p, status, code) => {
  await assert.rejects(p, (e) => {
    assert.equal(e.status, status, `${e.message} status`);
    if (code) assert.equal(e.code, code, e.message);
    return true;
  });
};
const sub = (id, patch = {}) => ({
  id,
  name: `Fictional ${id}`,
  category: 'Software',
  tags: [],
  price: 9,
  currency: 'USD',
  cycle: { unit: 'month', every: 1 },
  start: '2026-01-01',
  status: 'active',
  ...patch,
});

// 替换 fetch：每个测试自己设定远端行为，结束后还原
const realFetch = globalThis.fetch;
let calls = [];
const mockRemote = (handler) => {
  calls = [];
  globalThis.fetch = async (url, init) => {
    const body = typeof init?.body === 'string' ? init.body : '';
    calls.push({ url: String(url), headers: init?.headers ?? {}, body });
    return handler(JSON.parse(body || '{}'), String(url));
  };
};
const jsonRes = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } });

before(() => setLocale('en', [flatten('core', core), flatten('server', server)]));
afterEach(() => {
  globalThis.fetch = realFetch;
});
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

// ---------- 虚构插件 ----------
const MAIN_JS = "calends.surface('main', { render: () => null });\n";
const proposerManifest = (patch = {}) => ({
  id: 'dev.fictional.proposer',
  name: 'Fictional Proposer',
  version: '1.0.0',
  api: '^1.0',
  tier: 2,
  capabilities: { data: [], writes: ['proposal:write'], contexts: ['app'], egress: [] },
  contributes: { surfaces: [{ id: 'main', slot: 'nav.page', title: 'Main' }] },
  main: 'main.js',
  assets: { 'main.js': sha(MAIN_JS) },
  ...patch,
});
const remoteManifest = (remote, patch = {}) => ({
  id: 'dev.fictional.remote',
  name: 'Fictional Remote',
  version: '1.0.0',
  api: '^1.0',
  tier: 3,
  capabilities: { data: ['overview:summary'], writes: [], contexts: ['cron'], egress: ['https://remote.example.com'] },
  contributes: { remote },
  ...patch,
});
async function installRemote(env, remote, patch) {
  const p = await installBundle(env, { manifest: remoteManifest(remote, patch) });
  await setPluginConfig(env, p.id, { secrets: { signingSecret: 'fictional-signing-secret' } });
  return p;
}

// ---------- 示例插件 ----------
test('示例插件都能通过清单校验、预览与安装，且资源与源文件一致', async () => {
  const root = new URL('../examples/plugins/', import.meta.url);
  const names = readdirSync(root).filter((n) => !n.startsWith('.'));
  assert.deepEqual(names.sort(), [
    'bank-csv-importer',
    'bark-webhook',
    'carpool-bundle',
    'carpool-calendar',
    'component-gallery',
    'fx-provider-adapter',
    'monthly-budget-card',
    'nord-theme',
    'resource-ledger',
  ]);
  const env = await freshEnv('examples');
  for (const n of names) {
    const bundle = JSON.parse(readFileSync(new URL(`${n}/bundle.json`, root), 'utf8'));
    const v = validatePluginManifest(bundle.manifest);
    assert.equal(v.ok, true, `${n}: ${JSON.stringify(v.errors)}`);
    for (const [path, content] of Object.entries(bundle.assets ?? {})) {
      assert.equal(content, readFileSync(new URL(`${n}/${path}`, root), 'utf8'), `${n}/${path} matches source`);
      assert.equal(sha(content), bundle.manifest.assets[path]);
    }
    assert.equal(bundle.secrets, undefined);
    await previewBundle(env, bundle);
    const p = await installBundle(env, bundle);
    assert.equal(p.id, bundle.manifest.id);
    for (const f of readdirSync(new URL(`${n}/`, root))) {
      if (!/\.(md|json|js|mjs|html|svg)$/.test(f)) continue;
      assert.doesNotMatch(readFileSync(new URL(`${n}/${f}`, root), 'utf8'), /\u00b7|\u2728/u, `${n}/${f} has no middle dot or sparkles`);
    }
  }
  // 官方随包 SVG 图标接口：返回 image/svg+xml + sandbox CSP + nosniff，且拒绝 document 直开
  const iconRes = await pluginRoutes(
    new Request('http://local/api/plugins/catalog/monthly-budget-card/icon'),
    env,
    '/api/plugins/catalog/monthly-budget-card/icon',
  );
  assert.equal(iconRes.status, 200);
  assert.equal(iconRes.headers.get('content-type'), 'image/svg+xml');
  assert.equal(iconRes.headers.get('x-content-type-options'), 'nosniff');
  assert.match(iconRes.headers.get('content-security-policy') ?? '', /\bsandbox\b/);
  const blockedIcon = await pluginRoutes(
    new Request('http://local/api/plugins/catalog/monthly-budget-card/icon', { headers: { 'sec-fetch-dest': 'document' } }),
    env,
    '/api/plugins/catalog/monthly-budget-card/icon',
  );
  assert.equal(blockedIcon.status, 403);
  // 随包 SVG 图标：安装时拒绝含脚本或超过 16 KiB 的 SVG
  const badSvg = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>';
  await rejects(
    installBundle(env, {
      manifest: {
        id: 'dev.fictional.bad-svg',
        name: 'Bad SVG',
        version: '1.0.0',
        api: '^1.0',
        tier: 1,
        icon: 'icon.svg',
        contributes: { locales: [{ locale: 'en', messages: { 'a.b': 'ok' } }] },
        assets: { 'icon.svg': sha(badSvg) },
      },
      assets: { 'icon.svg': badSvg },
    }),
    400,
  );
  const bigSvg = `<svg xmlns="http://www.w3.org/2000/svg">${' '.repeat(17 * 1024)}</svg>`;
  await rejects(
    installBundle(env, {
      manifest: {
        id: 'dev.fictional.big-svg',
        name: 'Big SVG',
        version: '1.0.0',
        api: '^1.0',
        tier: 1,
        icon: 'icon.svg',
        contributes: { locales: [{ locale: 'en', messages: { 'a.b': 'ok' } }] },
        assets: { 'icon.svg': sha(bigSvg) },
      },
      assets: { 'icon.svg': bigSvg },
    }),
    413,
  );
});

test('原型污染：清单、配置、页面与提案参数里的 __proto__ 一律无效', async () => {
  const polluted = JSON.parse('{"__proto__":{"polluted":true}}');
  const m = { ...proposerManifest(), ...JSON.parse('{"__proto__":{"tier":3}}') };
  validatePluginManifest(m);
  validatePluginManifest(proposerManifest({ config: JSON.parse('{"type":"object","properties":{"__proto__":{"type":"string"}}}') }));
  const env = await freshEnv('proto');
  await installBundle(env, { manifest: proposerManifest() }).catch(() => undefined);
  await rejects(installBundle(env, { manifest: proposerManifest(), config: polluted }), 400);
  await upsert(env, 'subscriptions', 's1', sub('s1'));
  await createProposal(env, 'dev.fictional.proposer', {
    action: 'update_subscription',
    args: JSON.parse('{"subscription":"s1","set":{"notes":"Fictional"},"__proto__":{"dry_run":false}}'),
  }).catch(() => undefined);
  assert.equal({}.polluted, undefined);
  assert.equal({}.tier, undefined);
  assert.equal({}.dry_run, undefined);
  assert.equal((await loadState(env, false)).subscriptions[0].notes, undefined, 'a proposal never writes before confirmation');
});

// ---------- 改账提案 ----------
async function proposalEnv(name) {
  const env = await freshEnv(name);
  await installBundle(env, { manifest: proposerManifest(), assets: { 'main.js': MAIN_JS } });
  await upsert(env, 'subscriptions', 's1', sub('s1'));
  return env;
}
const noteArgs = (notes = 'Fictional note') => ({ action: 'update_subscription', args: { subscription: 's1', set: { notes } } });

test('提案：确认才写入，差异由宿主生成且与确认时一致，重复确认只执行一次', async () => {
  const env = await proposalEnv('proposal-ok');
  const v = await createProposal(env, 'dev.fictional.proposer', noteArgs());
  assert.equal(v.summary.subscriptionId, 's1');
  assert.deepEqual(
    v.diff.map((d) => d.field),
    ['notes'],
  );
  assert.equal((await loadState(env, false)).subscriptions[0].notes, undefined);
  const again = await createProposal(env, 'dev.fictional.proposer', noteArgs());
  assert.deepEqual(again.diff, v.diff, 'the host diff is deterministic');
  const results = await Promise.allSettled([confirmProposal(env, v.proposalId), confirmProposal(env, v.proposalId)]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  // 并发的第二次要么撞上票据守卫，要么撞上账本修订号；都不会写第二次
  assert.ok(['proposal_used', 'write_conflict'].includes(results.find((r) => r.status === 'rejected').reason.code));
  await rejects(confirmProposal(env, v.proposalId), 409, 'proposal_used');
  assert.equal((await loadState(env, false)).subscriptions[0].notes, 'Fictional note');
  // 另一张基于旧 updatedAt 的票据此时已过时
  await rejects(confirmProposal(env, again.proposalId), 409, 'write_conflict');
});

test('提案：删除与破坏性动作被拒，没有 proposal:write 返回 403', async () => {
  const env = await proposalEnv('proposal-deny');
  await rejects(createProposal(env, 'dev.fictional.proposer', { action: 'delete_subscription', args: { subscription: 's1' } }), 403, 'action_forbidden');
  await rejects(createProposal(env, 'dev.fictional.proposer', { action: 'record_payment', args: { subscription: 's1', replace: 'x' } }), 403);
  await rejects(createProposal(env, 'dev.fictional.proposer', { action: 'record_receivable', args: { subscription: 's1', action: 'delete' } }), 403);
  await rejects(createProposal(env, 'dev.fictional.proposer', { action: 'create_subscription', args: { id: 's1', name: 'X' } }), 403);
  await installBundle(env, {
    manifest: proposerManifest({ id: 'dev.fictional.reader', capabilities: { data: [], writes: [], contexts: ['app'], egress: [] } }),
    assets: { 'main.js': MAIN_JS },
  });
  await rejects(createProposal(env, 'dev.fictional.reader', noteArgs()), 403, 'forbidden');
  // 提出后被停用，确认也随之失效
  const v = await createProposal(env, 'dev.fictional.proposer', noteArgs());
  await setPluginEnabled(env, 'dev.fictional.proposer', false);
  await rejects(confirmProposal(env, v.proposalId), 403, 'forbidden');
  assert.equal((await loadState(env, false)).subscriptions[0].notes, undefined);
});

test('提案：目标改过返回 409，过期返回 410，拒绝后不能再确认，每小时最多 20 个', async () => {
  const env = await proposalEnv('proposal-limits');
  const stale = await createProposal(env, 'dev.fictional.proposer', noteArgs());
  await new Promise((r) => setTimeout(r, 5)); // updatedAt 精确到毫秒
  await upsert(env, 'subscriptions', 's1', { ...sub('s1'), updatedAt: undefined, name: 'Fictional renamed' });
  await rejects(confirmProposal(env, stale.proposalId), 409, 'write_conflict');
  const expired = await createProposal(env, 'dev.fictional.proposer', noteArgs());
  await rejects(confirmProposal(env, expired.proposalId, Date.now() + PROPOSAL_TTL_MS + 1000), 410, 'proposal_expired');
  const rejected = await createProposal(env, 'dev.fictional.proposer', noteArgs());
  await rejectProposal(env, rejected.proposalId);
  await rejects(confirmProposal(env, rejected.proposalId), 409, 'proposal_used');
  for (let i = 3; i < PROPOSAL_RATE_LIMIT; i++) await createProposal(env, 'dev.fictional.proposer', noteArgs(`Fictional ${i}`));
  await rejects(createProposal(env, 'dev.fictional.proposer', noteArgs()), 429, 'rate_limited');
  assert.equal((await loadState(env, false)).subscriptions[0].notes, undefined);
});

// ---------- Tier 3 签名 ----------
test('Tier 3 请求签名：时间窗口内有效，篡改正文或过期都失败', async () => {
  const now = Date.UTC(2026, 5, 1);
  const body = canonicalJson({ type: 'fxProvider', data: { base: 'USD' } });
  const h = await signRemoteRequest('dev.fictional.remote', 'fictional-secret', body, now, 'a1b2c3d4e5f60718');
  const headers = new Headers(h);
  assert.equal(await verifyRemoteSignature('fictional-secret', headers, body, now), true);
  assert.equal(await verifyRemoteSignature('fictional-secret', headers, `${body} `, now), false);
  assert.equal(await verifyRemoteSignature('other-secret', headers, body, now), false);
  assert.equal(await verifyRemoteSignature('fictional-secret', headers, body, now + 301_000), false);
});

// ---------- fx.provider ----------
test('汇率插件：偏差超过 15% 拒收，已有的日期不覆盖，写入带来源标记并可整体撤回', async () => {
  assert.deepEqual(screenFxRates({ EUR: 0.9, JPY: 300, XXX: 1, cny: 7 }, { EUR: 0.92, JPY: 150 }).accepted, ['EUR']);
  const env = await freshEnv('fx');
  await putKv(env, 'fx', { base: 'USD', date: '2026-06-01', rates: { USD: 1, EUR: 0.92, JPY: 150, CNY: 7.2 } });
  const p = await installRemote(env, { fxProvider: { endpoint: 'https://remote.example.com/rates' } });
  mockRemote(() => jsonRes({ base: 'USD', rates: { EUR: 0.93, JPY: 200, CNY: 7.1 } }));
  const r = await fetchPluginFxRates(env, p.id, '2026-06-02');
  assert.deepEqual(r.accepted, ['CNY', 'EUR']);
  assert.deepEqual(r.rejected, [{ currency: 'JPY', reason: 'deviation' }]);
  assert.equal(r.stored, true);
  assert.equal(calls.length, 1);
  assert.match(calls[0].headers['x-calends-signature'], /^sha256=[a-f0-9]{64}$/);
  const row = await env.DB.prepare('SELECT rates, source FROM fx_daily WHERE date = ?1').bind('2026-06-02').first();
  assert.equal(row.source, `plugin:${p.id}`);
  assert.deepEqual(JSON.parse(row.rates), { CNY: 7.1, EUR: 0.93, USD: 1 });
  // 已有内置汇率的日期绝不覆盖
  await env.DB.prepare("INSERT INTO fx_daily (date, rates, source) VALUES ('2026-06-03', '{\"USD\":1,\"EUR\":0.92}', 'frankfurter')").run();
  assert.equal((await fetchPluginFxRates(env, p.id, '2026-06-03')).stored, false);
  assert.equal((await env.DB.prepare("SELECT source FROM fx_daily WHERE date = '2026-06-03'").first()).source, 'frankfurter');
  assert.equal(await rollbackPluginFx(env, p.id), 1);
  assert.equal(await env.DB.prepare("SELECT 1 FROM fx_daily WHERE date = '2026-06-02'").first(), null);
  assert.ok(await env.DB.prepare("SELECT 1 FROM fx_daily WHERE date = '2026-06-03'").first());
});

test('没配签名密钥时不发出任何远端请求', async () => {
  const env = await freshEnv('fx-nosecret');
  await installBundle(env, { manifest: remoteManifest({ fxProvider: { endpoint: 'https://remote.example.com/rates' } }) });
  mockRemote(() => jsonRes({ rates: {} }));
  await rejects(fetchPluginFxRates(env, 'dev.fictional.remote', '2026-06-02'), 409, 'signing_secret_missing');
  assert.equal(calls.length, 0);
});

// ---------- backup.store ----------
test('插件备份位置：只收密文，并强制不带插件密钥', async () => {
  const env = await freshEnv('backup-store');
  const p = await installRemote(env, { backupStore: { endpoint: 'https://remote.example.com/backup' } });
  const key = await deriveBackupKey('fictional pass', undefined, 100_000);
  const saved = await saveAutoBackup(env, { kind: 'plugin', pluginId: p.id, key, keep: 3, includePluginSecrets: true });
  assert.equal(typeof saved, 'object', String(saved));
  assert.equal((await viewAutoBackup(env)).includePluginSecrets, false);
  mockRemote(() => jsonRes({}));
  const store = remoteBackupStore(env, p.id);
  const plain = JSON.stringify(await exportAll(env));
  await rejects(store.put('calends-2026-06-01.json', plain), 400, 'plaintext_backup_refused');
  await rejects(store.put('../escape.json', plain), 400);
  assert.equal(calls.length, 0);
  assert.equal((await readSecrets(env, p.id)).signingSecret, 'fictional-signing-secret');
});

test('安全审查回归：已吊销的远程插件，备份、汇率、提醒渠道与公开主题全部停下', async () => {
  const env = await freshEnv('revoked-remote');
  const at = (x) => ({ endpoint: `https://remote.example.com/${x}` });
  const p = await installRemote(env, { backupStore: at('backup'), fxProvider: at('rates'), notifyChannel: { ...at('notify'), name: 'Fictional' } });
  mockRemote(() => jsonRes({}));
  assert.equal((await pluginChannels(env)).length, 1);
  const theme = { id: 'warm', name: 'Warm', targets: ['app', 'public'], light: { accent: '#9a3412' } };
  const themed = 'dev.fictional.theme';
  await installBundle(env, {
    manifest: { id: themed, name: 'Fictional Theme', version: '1.0.0', api: '^1.0', tier: 1, contributes: { themes: [theme] } },
  });
  await setActiveTheme(env, { pluginId: themed, themeId: 'warm' });
  assert.ok((await readPublicPlugins(env)).theme);
  const url = 'https://registry.example/r.json';
  await writeMetaJson(env, 'official_registry', {
    cachedAt: new Date().toISOString(),
    registry: { url, entries: [], skippedCount: 0, revokedIds: [p.id, themed] },
  });
  const revoked = { ...env, PLUGIN_OFFICIAL_REGISTRY_URL: url };
  assert.deepEqual(await pluginChannels(revoked), []);
  assert.equal((await readPublicPlugins(revoked)).theme, undefined);
  await rejects(fetchPluginFxRates(revoked, p.id, '2026-06-02'), 403, 'plugin_revoked');
  await rejects(remoteBackupStore(revoked, p.id).list(), 403, 'plugin_revoked');
  assert.equal(calls.length, 0);
});

// ---------- outbox ----------
/** 改一次账本再跑一轮定时排队，返回排进的条数 */
let edits = 0;
const editAndEnqueue = async (env, now) => {
  await upsert(env, 'methods', 'fictional-card', { id: 'fictional-card', name: `Fictional ${++edits}` });
  return scheduledPluginEvents(env, now);
};
test('事件投递：没有插件打开投递时一行都不写', async () => {
  const env = await freshEnv('outbox-off');
  assert.equal(await scheduledPluginEvents(env), 0);
  await installRemote(env, { outbox: { endpoint: 'https://remote.example.com/events', events: ['ledger.changed'] } });
  // 装了但用户没亲手打开
  assert.equal(await scheduledPluginEvents(env), 0);
  assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM plugin_outbox').first()).n, 0);
  await rejects(
    installBundle(env, { manifest: remoteManifest({ outbox: { endpoint: 'https://remote.example.com/events' } }), config: { outboxEnabled: true } }),
    400,
    'host_preset_forbidden',
  );
});

test('事件投递：每轮最多 10 次，失败退避，5 次后转死信，可重试与清空', async () => {
  const env = await freshEnv('outbox');
  const p = await installRemote(env, { outbox: { endpoint: 'https://remote.example.com/events', events: ['ledger.changed'] } });
  await setPluginConfig(env, p.id, { grants: { outboxEnabled: true } });
  // 游标与入队同一个事务：游标写入失败时排队也不留，下一轮照常补排且只排一次
  const broken = {
    ...env,
    DB: {
      batch: (st) => env.DB.batch(st),
      prepare: (sql) => env.DB.prepare(/^INSERT INTO kv .*DO UPDATE/s.test(sql) ? 'INSERT INTO no_such_table VALUES (?1, ?2)' : sql),
    },
  };
  await assert.rejects(scheduledPluginEvents(broken), /no_such_table/);
  const queued = async () => (await env.DB.prepare('SELECT COUNT(*) AS n FROM plugin_outbox').first()).n;
  assert.equal(await queued(), 0);
  assert.equal(await scheduledPluginEvents(env), 1);
  assert.equal(await scheduledPluginEvents(env), 0);
  assert.equal(await queued(), 1);
  for (let i = 1; i < 12; i++) assert.equal(await editAndEnqueue(env), 1);
  let t0 = Date.now() + 1000;
  mockRemote(() => jsonRes({ ok: true }));
  const first = await flushPluginOutbox(env, t0);
  assert.equal(first.delivered, OUTBOX_BUDGET);
  assert.equal(calls.length, OUTBOX_BUDGET);
  assert.equal((await flushPluginOutbox(env, t0)).delivered, 2);

  await editAndEnqueue(env, t0);
  mockRemote(() => jsonRes({ error: 'fictional' }, 400));
  for (let attempt = 1; attempt <= OUTBOX_MAX_ATTEMPTS; attempt++) {
    const r = await flushPluginOutbox(env, t0);
    if (attempt < OUTBOX_MAX_ATTEMPTS) {
      assert.equal(r.retried, 1, `attempt ${attempt}`);
      const row = await env.DB.prepare('SELECT next_at, attempts FROM plugin_outbox').first();
      assert.equal(row.attempts, attempt);
      assert.equal(Date.parse(row.next_at) - t0, OUTBOX_BACKOFF_MS[attempt - 1]);
      assert.equal((await flushPluginOutbox(env, t0)).retried, 0, 'not due before the backoff');
      t0 += OUTBOX_BACKOFF_MS[attempt - 1];
    } else assert.equal(r.dead, 1);
  }
  const view = await viewOutbox(env, await getPlugin(env, p.id));
  assert.equal(view.dead, 1);
  assert.equal(await retryOutbox(env, p.id, t0), 1);
  assert.equal((await env.DB.prepare('SELECT attempts, status FROM plugin_outbox').first()).status, 'pending');
  await env.DB.prepare("UPDATE plugin_outbox SET status = 'dead'").run();
  assert.equal(await clearOutbox(env, p.id), 1);
  assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM plugin_outbox').first()).n, 0);
});

test('回归：换来源、关投递、读取失败与两个定时任务并发时，事件不错发、不漏发、不重复', async () => {
  const outbox = { outbox: { endpoint: 'https://remote.example.com/events', events: ['ledger.changed'] } };
  const armed = async (name) => {
    const env = await freshEnv(name);
    const p = await installRemote(env, outbox);
    await setPluginConfig(env, p.id, { grants: { outboxEnabled: true } });
    return { env, p };
  };
  const rows = async (env) => (await env.DB.prepare('SELECT COUNT(*) AS n FROM plugin_outbox').first()).n;
  /** 算好投影、提交之前跑 hook */
  const before = (env, hook) => {
    let fired = false;
    return {
      ...env,
      DB: {
        prepare: (sql) => env.DB.prepare(sql),
        batch: async (st) => {
          if (!fired && st.some((q) => /INSERT INTO plugin_outbox/.test(q.sql))) {
            fired = true;
            await hook();
          }
          return env.DB.batch(st);
        },
      },
    };
  };
  // 换来源：旧授权算出的数据不得进新来源的队列
  const a = await armed('outbox-source');
  const next = { manifest: { ...a.p.manifest, version: '9.0.0' }, acceptRiskExpansion: true };
  const src = { sourceType: 'github', sourceRef: 'github:fictional/remote@v9.0.0' };
  assert.equal(await scheduledPluginEvents(before(a.env, () => installBundle(a.env, next, src, { acceptSourceChange: true }))), 0);
  assert.equal(await rows(a.env), 0);
  // 关投递：不再入队；重新打开后这次改动仍会补排
  const b = await armed('outbox-off-race');
  assert.equal(await scheduledPluginEvents(before(b.env, () => setPluginConfig(b.env, b.p.id, { grants: { outboxEnabled: false } }))), 0);
  assert.equal(await rows(b.env), 0);
  await setPluginConfig(b.env, b.p.id, { grants: { outboxEnabled: true } });
  assert.equal(await scheduledPluginEvents(b.env), 1);
  // 读完投递名单之后另一个插件刚打开投递：游标不能替它往前走，下一轮两个都排到
  const n = await armed('outbox-newcomer');
  const second = await installRemote(n.env, outbox, { id: 'dev.fictional.second' });
  const joining = before(n.env, () => setPluginConfig(n.env, second.id, { grants: { outboxEnabled: true } }));
  assert.equal(await scheduledPluginEvents(joining), 0);
  assert.equal(await scheduledPluginEvents(n.env), 2);
  // 两个定时任务同时跑：同一次改动只排一条
  const c = await armed('outbox-twice');
  assert.equal(await scheduledPluginEvents(before(c.env, () => scheduledPluginEvents(c.env))), 0);
  assert.equal(await rows(c.env), 1);
  // 读插件失败：报错且不推进游标，下一轮补排
  const d = await armed('outbox-read');
  const unreadable = {
    ...d.env,
    DB: {
      batch: (st) => d.env.DB.batch(st),
      prepare: (sql) => {
        if (/plugins:rev/.test(sql)) throw new Error('fictional read failure');
        return d.env.DB.prepare(sql);
      },
    },
  };
  await assert.rejects(scheduledPluginEvents(unreadable), /fictional read failure/);
  assert.equal(await scheduledPluginEvents(d.env), 1);
});

test('回归：关投递后本轮剩下的不再发；游标只往前走；队列满时丢最早的，不丢最新的', async () => {
  const outbox = { outbox: { endpoint: 'https://remote.example.com/events', events: ['ledger.changed'] } };
  const armed = async (name) => {
    const env = await freshEnv(name);
    const p = await installRemote(env, outbox);
    await setPluginConfig(env, p.id, { grants: { outboxEnabled: true } });
    return { env, p };
  };
  const revs = async (env) =>
    (await env.DB.prepare("SELECT json_extract(payload, '$.detail.rev') AS rev FROM plugin_outbox ORDER BY rowid").all()).results.map((x) => x.rev);
  // 第一条在途时经正式接口关掉投递
  const a = await armed('outbox-midway');
  await editAndEnqueue(a.env);
  await editAndEnqueue(a.env);
  let sent = 0;
  mockRemote(async () => {
    sent++;
    const path = `/api/plugins/${a.p.id}/outbox/enabled`;
    const off = new Request(`https://ledger.example${path}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal((await pluginRoutes(off, a.env, path)).status, 200);
    return jsonRes({ ok: true });
  });
  assert.equal((await flushPluginOutbox(a.env, Date.now() + 1000)).delivered, 1);
  assert.equal(sent, 1);
  // 读账本与读游标之间，另一个定时任务排完了更新的版本
  const b = await armed('outbox-back');
  await scheduledPluginEvents(b.env);
  await upsert(b.env, 'methods', 'm1', { id: 'm1', name: 'Fictional A' });
  for (const at of [/plugins:outbox_rev|WHERE key = \?1/, /FROM subscriptions/]) {
    let fired = false;
    const slow = {
      ...b.env,
      DB: {
        prepare: (sql) => b.env.DB.prepare(sql),
        batch: async (st) => {
          const out = await b.env.DB.batch(st);
          if (!fired && st.some((q) => at.test(q.sql))) {
            fired = true;
            await editAndEnqueue(b.env);
          }
          return out;
        },
      },
    };
    await scheduledPluginEvents(slow);
    await scheduledPluginEvents(b.env);
    const got = await revs(b.env);
    assert.deepEqual(
      got,
      [...new Set(got)].sort((x, y) => x - y),
    );
  }
  // 队列满
  const c = await armed('outbox-full');
  await editAndEnqueue(c.env);
  await c.env.DB.prepare(
    `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 499)
     INSERT INTO plugin_outbox (id, plugin_id, event_type, payload, status, attempts, next_at, created_at, updated_at)
     SELECT 'old-' || i, ?1, 'ledger.changed', '{}', 'pending', 0, 'n', '2000-01-01T00:00:00Z', 'u' FROM n`,
  )
    .bind(c.p.id)
    .run();
  assert.equal(await editAndEnqueue(c.env), 1);
  assert.equal((await c.env.DB.prepare('SELECT COUNT(*) AS n FROM plugin_outbox').first()).n, 500);
  assert.equal((await revs(c.env)).at(-1), (await loadState(c.env, false)).rev);
});

test('回归：确认提案途中插件被停用，账本不写入', async () => {
  const env = await proposalEnv('proposal-disabled');
  const p = { id: 'dev.fictional.proposer' };
  const notes = (await loadState(env, false)).subscriptions.find((x) => x.id === 's1').notes;
  const made = await createProposal(env, p.id, { action: 'update_subscription', args: { subscription: 's1', set: { notes: 'Fictional note' } } });
  let fired = false;
  const race = {
    ...env,
    DB: {
      prepare: (sql) => env.DB.prepare(sql),
      batch: async (st) => {
        if (!fired && st.some((q) => /UPDATE plugin_proposals SET used_at/.test(q.sql))) {
          fired = true;
          await setPluginEnabled(env, p.id, false);
        }
        return env.DB.batch(st);
      },
    },
  };
  await rejects(confirmProposal(race, made.proposalId), 409, 'plugin_unavailable');
  assert.equal(fired, true);
  assert.equal((await loadState(env, false)).subscriptions.find((x) => x.id === 's1').notes, notes);
});

// ---------- 注册表签名 ----------
test('注册表：Ed25519 签名正确才通过，篡改内容或换钥都失败', async () => {
  const kp = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  const raw = Buffer.from(await crypto.subtle.exportKey('raw', kp.publicKey));
  const payload = { version: 1, plugins: [{ id: 'dev.fictional.theme', version: '1.0.0' }] };
  const sig = Buffer.from(await crypto.subtle.sign({ name: 'Ed25519' }, kp.privateKey, new TextEncoder().encode(canonicalJson(payload)))).toString('base64');
  assert.equal(await verifyRegistryPayload(payload, sig, raw.toString('hex')), true);
  assert.equal(await verifyRegistryPayload(payload, sig, raw.toString('base64')), true);
  assert.equal(await verifyRegistryPayload({ ...payload, version: 2 }, sig, raw.toString('hex')), false);
  const other = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  const otherRaw = Buffer.from(await crypto.subtle.exportKey('raw', other.publicKey)).toString('hex');
  assert.equal(await verifyRegistryPayload(payload, sig, otherRaw), false);
  assert.equal(await verifyRegistryPayload(payload, 'not-a-signature', raw.toString('hex')), false);
  assert.equal(await verifyRegistryPayload(payload, sig, ''), false);
});

// ---------- 扩展点上限 ----------
test('画布已删除：没有引导页路由', async () => {
  const env = await freshEnv('page-boot');
  await assert.rejects(async () => {
    const res = await pluginPreAuth(new Request('https://ledger.example/api/plugins/page-boot'), env, '/api/plugins/page-boot', false);
    assert.equal(res, undefined);
    throw new Error('not handled');
  }, /not handled/);
});

test('扩展点上限：动作最多 8 个、界面最多 12 个，动作必须打开本插件的页面或弹层', () => {
  const base = proposerManifest().contributes;
  const actions = (n, opens = 'main') => Array.from({ length: n }, (_, i) => ({ id: `a${i}`, on: 'palette', title: `A${i}`, opens }));
  const surfaces = (n) => Array.from({ length: n }, (_, i) => ({ id: `s${i}`, slot: 'sheet', title: `S${i}` }));
  const ok = (contributes) => validatePluginManifest(proposerManifest({ contributes })).ok;
  assert.equal(ok({ ...base, actions: actions(8) }), true);
  assert.equal(ok({ ...base, actions: actions(9) }), false);
  assert.equal(ok({ ...base, actions: actions(1, 'nope') }), false);
  assert.equal(ok({ surfaces: [{ id: 'main', slot: 'family.mode', title: 'Main' }], actions: actions(1) }), false);
  assert.equal(ok({ surfaces: surfaces(12) }), true);
  assert.equal(ok({ surfaces: surfaces(13) }), false);
});

test('双审回归：未授权插件禁读 KV、提案禁改历史锚点、伪造密文信封被拒、空密钥验签失败、关闭投递清待发队列', async () => {
  const env = await freshEnv('review-regressions');
  // 1. listKv 必须校验 plugin:kv 权限与启用状态
  const noKv = await installBundle(env, {
    manifest: proposerManifest({ capabilities: { data: [], writes: ['proposal:write'], contexts: ['app'], egress: [] } }),
    assets: { 'main.js': MAIN_JS },
  });
  await rejects(listKv(env, noKv.id), 403, 'forbidden');

  // 2. update_subscription 禁止 settlement: null（会清空付款结算期）与 shift_billing（平移历史锚点）
  await upsert(env, 'subscriptions', 's1', sub('s1'));
  await rejects(
    createProposal(env, noKv.id, { action: 'update_subscription', args: { subscription: 's1', set: { settlement: null } } }),
    403,
    'action_forbidden',
  );
  await rejects(
    createProposal(env, noKv.id, { action: 'update_subscription', args: { subscription: 's1', set: { start: '2026-02-01', shift_billing: true } } }),
    403,
    'action_forbidden',
  );

  // 3. 伪造 format 字段但缺完整密文信封的备份被 remoteBackupStore 拒绝
  const remote = await installBundle(env, {
    manifest: {
      id: 'dev.fictional.backup',
      name: 'Fictional Backup',
      version: '1.0.0',
      api: '^1.0',
      tier: 3,
      capabilities: { data: [], writes: [], contexts: ['cron'], egress: ['https://backup.example.com'] },
      contributes: {
        remote: {
          backupStore: { endpoint: 'https://backup.example.com/store' },
          outbox: { endpoint: 'https://backup.example.com/events', events: ['ledger.changed'] },
        },
      },
    },
  });
  await setPluginConfig(env, remote.id, { secrets: { signingSecret: 'fictional-key' } });
  const store = remoteBackupStore(env, remote.id);
  await rejects(
    store.put('calends-backup-20260101-000000.json', JSON.stringify({ format: 'calends-encrypted', subscriptions: [] })),
    400,
    'plaintext_backup_refused',
  );
  await rejects(store.put('calends-backup-20260101-000000.json', JSON.stringify({ format: 'calends-encrypted', version: 1 })), 400, 'plaintext_backup_refused');

  // 4. verifyRemoteSignature 空密钥直接返回 false
  assert.equal(await verifyRemoteSignature('', new Headers(), '{}'), false);

  // 5. 关闭 outbox 时清理该插件 pending 待发队列
  await setPluginConfig(env, remote.id, { grants: { outboxEnabled: true } });
  assert.equal(await editAndEnqueue(env), 1);
  assert.equal((await env.DB.prepare("SELECT COUNT(*) AS n FROM plugin_outbox WHERE plugin_id = ?1 AND status = 'pending'").bind(remote.id).first()).n, 1);
  const disableRes = await pluginRoutes(
    new Request(`https://ledger.example/api/plugins/${remote.id}/outbox/enabled`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    }),
    env,
    `/api/plugins/${remote.id}/outbox/enabled`,
  );
  assert.equal(disableRes.status, 200);
  assert.equal((await env.DB.prepare("SELECT COUNT(*) AS n FROM plugin_outbox WHERE plugin_id = ?1 AND status = 'pending'").bind(remote.id).first()).n, 0);
});

test('回归：已吊销的插件不再收到事件投递，也不能重新打开投递', async () => {
  const url = 'https://registry.fictional.example/official.json';
  const env = { ...(await freshEnv('outbox-revoked')), PLUGIN_OFFICIAL_REGISTRY_URL: url };
  const p = await installRemote(env, { outbox: { endpoint: 'https://remote.example.com/events', events: ['ledger.changed'] } });
  await setPluginConfig(env, p.id, { grants: { outboxEnabled: true } });
  assert.equal(await editAndEnqueue(env), 1);
  await writeMetaJson(env, 'official_registry', { cachedAt: new Date().toISOString(), registry: { url, entries: [], skippedCount: 0, revokedIds: [p.id] } });
  // 排队中的事件也不发出
  mockRemote(() => jsonRes({ ok: true }));
  assert.deepEqual(await flushPluginOutbox(env, Date.now() + 1000), { delivered: 0, retried: 0, dead: 0, deferred: 0 });
  assert.equal(calls.length, 0);
  assert.equal(await editAndEnqueue(env), 0);
  // 关掉之后不能再打开
  const put = (enabled) =>
    pluginRoutes(
      new Request(`https://ledger.example/api/plugins/${p.id}/outbox/enabled`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled }),
      }),
      env,
      `/api/plugins/${p.id}/outbox/enabled`,
    );
  assert.equal((await put(false)).status, 200);
  assert.equal((await put(true)).status, 403);
});

// ---------- resource-ledger 参考插件（不进官方目录，只在这里端到端验证） ----------
test('resource-ledger 参考插件：D1 plugin_blobs 安装、原子批量、索引查询、失效引用与 MCP 只读元工具', async () => {
  const dir = new URL('../examples/plugins/resource-ledger/', import.meta.url);
  const bundle = JSON.parse(readFileSync(new URL('bundle.json', dir), 'utf8'));
  const PID = 'resource-ledger';
  const files = ['main.js', ...'en de es fr id ja ko pt-BR ru tr vi zh-CN zh-HK zh-TW'.split(' ').map((l) => `strings/${l}.json`)];
  const file = (f) => readFileSync(new URL(f, dir), 'utf8');

  // 清单与资源：合法、哈希逐字节一致
  const v = validatePluginManifest(bundle.manifest);
  assert.equal(v.ok, true, JSON.stringify(v.issues));
  assert.equal(v.value.id, PID);
  assert.equal(v.value.version, '1.2.0');
  assert.equal(v.value.tier, 2);
  assert.deepEqual(v.value.capabilities.data, ['subscriptions:summary', 'people:summary', 'fx:rates']);
  assert.deepEqual(v.value.capabilities.writes, ['plugin:records', 'proposal:write']);
  assert.deepEqual(
    v.value.contributes.collections.map((c) => [c.id, c.indexes, c.mcpReadable]),
    [
      ['packages', ['status', 'monthlyBudget'], true],
      ['entries', ['packageId', 'kind', 'date'], true],
    ],
  );
  assert.deepEqual(v.value.contributes.collections[0].refs, { subscriptionIdFields: ['subscriptionIds'] });
  assert.deepEqual(v.value.risk.reasons.sort(), ['executable-data-read', 'mcp-records-read', 'member-pii-read', 'proposal-write']);
  assert.deepEqual(Object.keys(bundle.assets).sort(), [...files].sort());
  for (const f of files) {
    assert.equal(bundle.assets[f], file(f));
    assert.equal(bundle.manifest.assets[f], sha(file(f)));
  }

  // 没有 FILES（默认无 R2 的 Cloudflare）：资源走 D1 内容寻址 plugin_blobs
  const env = await freshEnv('resource-ledger');
  assert.equal(env.FILES, undefined);
  await upsert(env, 'subscriptions', 's1', sub('s1'));
  await upsert(env, 'subscriptions', 'sp', sub('sp', { proxy: { forName: 'Fictional Friend' } }));
  await previewBundle(env, bundle);
  const p = await installBundle(env, bundle);
  assert.equal(p.status, 'enabled');
  const blobs = (await env.DB.prepare('SELECT sha256, size FROM plugin_blobs ORDER BY sha256').all()).results;
  assert.deepEqual(
    blobs,
    files.map((f) => ({ sha256: sha(file(f)), size: Buffer.byteLength(file(f)) })).sort((x, y) => x.sha256.localeCompare(y.sha256)),
  );
  const api = (path, init = {}) =>
    pluginRoutes(
      new Request(`https://ledger.example/api/plugins/${path}`, { headers: { 'content-type': 'application/json' }, ...init }),
      env,
      `/api/plugins/${path.split('?')[0]}`,
    );
  const asset = await api(`${PID}/assets/main.js`);
  assert.equal(asset.status, 200);
  assert.equal(await asset.text(), file('main.js'));

  // 一批虚构演示数据：2 个套餐 + 4 条流水，一个原子 batch
  const put = (collection, recordId, data) => ({ op: 'put', collection, recordId, data, expectedVersion: 0 });
  const seed = [
    put('packages', 'demo-pkg-1', {
      name: 'Fictional family plan',
      status: 'active',
      monthlyBudget: 30,
      currency: 'USD',
      subscriptionIds: ['s1', 'demo-missing-sub', 'sp'],
    }),
    put('packages', 'demo-pkg-2', { name: 'Fictional VPS', status: 'paused', currency: 'USD', subscriptionIds: [] }),
    put('entries', 'demo-e-1', { packageId: 'demo-pkg-1', kind: 'cost', date: '2026-03-01', amount: 30, currency: 'USD' }),
    put('entries', 'demo-e-2', { packageId: 'demo-pkg-1', kind: 'income', date: '2026-03-02', amount: 10, currency: 'USD', personId: 'fictional-person' }),
    put('entries', 'demo-e-3', { packageId: 'demo-pkg-1', kind: 'income', date: '2026-03-03', currency: 'USD', note: 'Amount not known yet' }),
    put('entries', 'demo-e-4', { packageId: 'demo-pkg-2', kind: 'cost', date: '2026-04-01', amount: 6, currency: 'USD' }),
  ];
  const coreRev = (await loadState(env, false)).rev;
  const batch = await api(`${PID}/records/batch`, { method: 'POST', body: JSON.stringify({ ops: seed }) });
  assert.equal(batch.status, 200);
  assert.deepEqual((await batch.json()).versions, [1, 1, 1, 1, 1, 1]);
  assert.equal((await loadState(env, false)).rev, coreRev, 'plugin records never bump the core ledger rev');
  // 同一批再来一次：expectedVersion 0 不成立，整批 409 回滚
  const again = await api(`${PID}/records/batch`, { method: 'POST', body: JSON.stringify({ ops: seed }) });
  assert.equal(again.status, 409);
  assert.equal((await again.json()).code, 'write_conflict');
  assert.equal((await env.DB.prepare('SELECT record_rows AS rows FROM plugins WHERE id = ?1').bind(PID).first()).rows, 6);
  // 缺失金额不被写成 0
  const unknown = await api(`${PID}/records/entries/demo-e-3`);
  assert.equal(Object.hasOwn((await unknown.json()).record.data, 'amount'), false);

  // 类型保序索引：字符串精确匹配、数值精确匹配、日期区间
  const q = async (collection, query) => (await (await api(`${PID}/records/${collection}?${new URLSearchParams(query)}`)).json()).records;
  const active = await q('packages', { idx1: 'active' });
  assert.deepEqual(
    active.map((r) => r.id),
    ['demo-pkg-1'],
  );
  // 失效引用：只读实时计算，不存在与代付订阅都算失效
  assert.deepEqual(active[0].danglingRefs.sort(), ['demo-missing-sub', 'sp']);
  assert.deepEqual(
    (await q('packages', { idx2: '30' })).map((r) => r.id),
    ['demo-pkg-1'],
  );
  assert.deepEqual(
    (await q('entries', { idx1: 'demo-pkg-1', sort: 'updated_asc' })).map((r) => r.id),
    ['demo-e-1', 'demo-e-2', 'demo-e-3'],
  );
  assert.deepEqual(
    (await q('entries', { idx3: '2026-03-02' })).map((r) => r.id),
    ['demo-e-2'],
  );
  assert.deepEqual(
    (await q('entries', { idx1Gte: 'demo-pkg-2', idx1Lte: 'demo-pkg-2' })).map((r) => r.id),
    ['demo-e-4'],
  );

  // 行级 CAS：拿旧版本号编辑被拒，拿当前版本号成功
  const stale = await api(`${PID}/records/packages/demo-pkg-2`, {
    method: 'PUT',
    body: JSON.stringify({ data: { name: 'Fictional VPS', status: 'ended', currency: 'USD', subscriptionIds: [] }, expectedVersion: 7 }),
  });
  assert.equal(stale.status, 409);
  const fresh = await api(`${PID}/records/packages/demo-pkg-2`, {
    method: 'PUT',
    body: JSON.stringify({ data: { name: 'Fictional VPS', status: 'ended', currency: 'USD', subscriptionIds: [] }, expectedVersion: 1 }),
  });
  assert.deepEqual(await fresh.json(), { version: 2 });
  // 硬删除释放配额
  const hard = await api(`${PID}/records/entries/demo-e-4?expectedVersion=1&hard=1`, { method: 'DELETE' });
  assert.deepEqual(await hard.json(), { version: 1, deleted: true });
  assert.equal((await env.DB.prepare('SELECT record_rows AS rows FROM plugins WHERE id = ?1').bind(PID).first()).rows, 5);

  // MCP：默认关闭；打开只读授权后两个元工具出现，写令牌仍看不到
  const reader = { env, access: { client: 'mcp', scope: 'read' } };
  assert.deepEqual(await pluginMcpTools(env, reader.access), []);
  const on = await api(`${PID}/mcp`, { method: 'PUT', body: JSON.stringify({ readEnabled: true }) });
  assert.equal(on.status, 200);
  assert.deepEqual(
    (await pluginMcpTools(env, reader.access)).map((t) => t.name),
    ['list_plugin_collections', 'query_plugin_records'],
  );
  assert.deepEqual(await pluginMcpTools(env, { client: 'mcp', scope: 'write' }), []);
  const listed = await list_plugin_collections.run({}, reader);
  assert.equal(listed.untrustedPluginData, true);
  assert.deepEqual(
    listed.collections.map((c) => [c.pluginId, c.collection, c.indexes]),
    [
      [PID, 'packages', ['status', 'monthlyBudget']],
      [PID, 'entries', ['packageId', 'kind', 'date']],
    ],
  );
  assert.deepEqual(
    listed.collections[1].fields.find((f) => f.name === 'date'),
    { name: 'date', type: 'date', indexed: true },
  );
  const read = await query_plugin_records.run({ plugin_id: PID, collection: 'entries', idx1: 'demo-pkg-1', sort: 'updated_asc' }, reader);
  assert.equal(read.untrustedPluginData, true);
  assert.equal(read.source, `plugin:${PID}`);
  assert.equal(read.truncated, false);
  assert.deepEqual(
    read.records.map((r) => r.id),
    ['demo-e-1', 'demo-e-2', 'demo-e-3'],
  );
  await assert.rejects(query_plugin_records.run({ plugin_id: PID, collection: 'entries' }, { env, access: { client: 'mcp', scope: 'write' } }));
});

// ---------- @calends/plugin-sdk 与宿主契约同步 ----------
test('@calends/plugin-sdk：运行时导出可用，词表、令牌与 SemVer 规则和 shared/plugin-contract.ts 一致', async () => {
  const sdk = await import('../packages/plugin-sdk/index.ts');
  const contract = await import('../shared/plugin-contract.ts');
  const { PROPOSAL_ACTIONS } = await import('../worker/plugins/proposals.ts');
  const pkg = JSON.parse(readFileSync(new URL('../packages/plugin-sdk/package.json', import.meta.url), 'utf8'));

  // 可发布：不是 private，零运行时依赖，入口与类型声明都指向构建产物
  assert.equal(pkg.name, '@calends/plugin-sdk');
  assert.equal(pkg.private, undefined);
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.license, 'MIT');
  assert.equal(pkg.dependencies, undefined);
  assert.equal(pkg.exports['.'].import, './dist/index.js');
  assert.equal(pkg.exports['.'].types, './dist/index.d.ts');
  assert.ok(pkg.files.includes('dist'));
  assert.equal(pkg.repository.directory, 'packages/plugin-sdk');
  assert.doesNotMatch(readFileSync(new URL('../packages/plugin-sdk/index.ts', import.meta.url), 'utf8'), /^\s*import\s/m, 'SDK has no imports');

  // 词表与宿主逐项一致
  assert.deepEqual([...sdk.DATA_SCOPES], [...contract.DATA_SCOPES]);
  assert.deepEqual([...sdk.APP_ONLY_DATA_SCOPES], [...contract.APP_ONLY_DATA_SCOPES]);
  assert.deepEqual([...sdk.WRITE_SCOPES], [...contract.WRITE_SCOPES]);
  assert.deepEqual([...sdk.PLUGIN_CONTEXTS], [...contract.PLUGIN_CONTEXTS]);
  assert.deepEqual([...sdk.PAGE_ICONS], [...contract.PLUGIN_PAGE_ICONS]);
  assert.deepEqual([...sdk.PLUGIN_ICONS], [...contract.PLUGIN_ICONS]);
  assert.equal(sdk.PLUGIN_ICON_MAX_BYTES, contract.PLUGIN_ICON_MAX_BYTES);
  assert.deepEqual([...sdk.HOST_CONFIG_KEYS], [...contract.HOST_CONFIG_KEYS]);
  assert.deepEqual([...sdk.TOOL_STEP_USES], Object.keys((await import('../shared/plugin-tools.ts')).TOOL_STEPS));
  assert.deepEqual(sdk.EXTENSION_POINTS, contract.EXTENSION_POINTS);
  assert.deepEqual([...sdk.PROPOSAL_ACTIONS], [...PROPOSAL_ACTIONS]);
  assert.deepEqual([...sdk.SURFACE_SLOTS], [...contract.SURFACE_SLOTS]);
  assert.deepEqual([...sdk.SURFACE_SIZES], [...contract.SURFACE_SIZES]);
  assert.deepEqual([...sdk.ACTION_TARGETS], [...contract.ACTION_TARGETS]);
  assert.deepEqual([...sdk.UI_NODE_TYPES].sort(), [...(await import('../shared/plugin-ui.ts')).NODE_TYPES].sort());
  assert.equal(sdk.MAX_PROPOSAL_STEPS, MAX_PROPOSAL_STEPS);
  assert.equal(contract.isCompatiblePluginApi(sdk.CALENDS_PLUGIN_API), true);

  // SemVer：同一组输入，判定与排序完全一致
  const samples = ['0.0.0', '1.0.0', '1.0.0-alpha', '1.0.0-alpha.1', '1.0.0-alpha.beta', '1.0.0-beta.2', '1.0.0-beta.10', '1.0.0-rc.1', '1.2.3', '10.0.0'];
  const invalid = ['1.0', 'v1.0.0', '1.0.0+build', '1.0.0-01', '1.0.0-..', '01.0.0', '', `1.0.0-${'a'.repeat(40)}`];
  for (const s of [...samples, ...invalid]) assert.equal(sdk.isStrictSemver(s), contract.isStrictSemver(s), s);
  for (const a of samples) for (const b of samples) assert.equal(sdk.compareSemver(a, b), contract.compareSemver(a, b), `${a} vs ${b}`);
  assert.throws(() => sdk.compareSemver('1.0', '1.0.0'));

  // defineManifest 是恒等函数，产出的清单宿主照收
  const m = sdk.defineManifest({
    id: 'dev.fictional.sdk',
    name: 'Fictional SDK',
    version: '1.0.0',
    api: sdk.CALENDS_PLUGIN_API,
    tier: 2,
    capabilities: { data: ['overview:summary'], writes: ['plugin:records'] },
    contributes: {
      cards: [{ id: 'c', slot: 'overview', title: 'Card' }],
      collections: [{ id: 'items', schema: { type: 'object', properties: { n: { type: 'number' } } }, indexes: ['n'] }],
    },
    main: 'main.js',
    assets: { 'main.js': sha('x') },
  });
  assert.equal(contract.validatePluginManifest(m).ok, true);

  // defineCard：沙箱外报错，沙箱里交给宿主的 calends.card
  assert.throws(() => sdk.defineCard('c', () => ({ template: 'number', title: 'x', value: 1 })), /sandbox/);
  const registered = [];
  globalThis.calends = { card: (id, fn) => registered.push([id, fn({ data: {} })]) };
  try {
    sdk.defineCard('c', () => ({ template: 'number', title: 'x', value: 1 }));
  } finally {
    delete globalThis.calends;
  }
  assert.deepEqual(registered, [['c', { template: 'number', title: 'x', value: 1 }]]);

  // verifyCalendsSignature 认宿主 signRemoteRequest 签出的请求，篡改与过期都拒绝
  const body = '{"data":{},"type":"fxProvider"}';
  const now = Date.now();
  const headers = await signRemoteRequest('dev.fictional.sdk', 'fictional-secret', body, now);
  assert.equal(await sdk.verifyCalendsSignature('fictional-secret', headers, body, now), true);
  assert.equal(await sdk.verifyCalendsSignature('fictional-secret', new Headers(headers), body, now), true);
  assert.equal(await sdk.verifyCalendsSignature('fictional-secret', headers, `${body} `, now), false);
  assert.equal(await sdk.verifyCalendsSignature('other-secret', headers, body, now), false);
  assert.equal(await sdk.verifyCalendsSignature('fictional-secret', headers, body, now + 301_000), false);
});

test('plugin FX HTTP retries only the local write after a concurrent ledger edit', async (t) => {
  const { registerHooks } = await import('node:module');
  const hook = registerHooks({
    load(url, ctx, next) {
      if (url.endsWith('.json')) return { format: 'module', source: 'export default ' + readFileSync(new URL(url), 'utf8'), shortCircuit: true };
      return next(url, ctx);
    },
  });
  const { default: worker } = await import('../worker/index.ts');
  hook.deregister();
  const env = { ...(await freshEnv('fx-retry')), DEV_BYPASS_AUTH: '1' };
  await putKv(env, 'fx', { base: 'USD', date: '2026-06-01', rates: { USD: 1, EUR: 0.92 } });
  const p = await installRemote(env, { fxProvider: { endpoint: 'https://remote.example.com/rates' } });
  mockRemote(() => jsonRes({ base: 'USD', rates: { EUR: 0.93 } }));
  const batch = env.DB.batch.bind(env.DB);
  let attempts = 0;
  t.mock.method(env.DB, 'batch', async (stmts) => {
    if (stmts.some((s) => s.sql.startsWith('INSERT INTO fx_daily')) && ++attempts === 1) await upsert(env, 'subscriptions', 'concurrent', sub('concurrent'));
    return batch(stmts);
  });
  const res = await worker.fetch(
    new Request('https://example.test/api/plugins/' + p.id + '/fx/sync', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ date: '2026-06-02' }),
    }),
    env,
  );
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal((await res.json()).stored, true);
  assert.equal(attempts, 2);
  assert.equal(calls.length, 1);
  assert.equal((await loadState(env)).subscriptions[0].id, 'concurrent');
  assert.equal(await env.DB.prepare("SELECT source FROM fx_daily WHERE date='2026-06-02'").first('source'), 'plugin:' + p.id);
});
