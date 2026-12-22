// 插件运行时的账本与授权回归：宿主处理器直接接在真实的 Worker 路由与临时数据库上。全部使用虚构数据。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { createHash } from 'node:crypto';
import { openD1 } from '../docker/d1.mjs';
import { openR2 } from '../docker/r2.mjs';
import { flatten, setLocale } from '../shared/i18n.ts';
import core from '../shared/locales/en/core.json' with { type: 'json' };
import server from '../shared/locales/en/server.json' with { type: 'json' };
import mcp from '../shared/locales/en/mcp.json' with { type: 'json' };
import { ensureMigrated } from '../worker/migrate.ts';
import { MIGRATIONS } from '../worker/migrations.gen.ts';
import { loadState, upsert } from '../worker/store.ts';
import { exportAll, parseBackup, restoreAll } from '../worker/backup.ts';
import { getPlugin, installBundle, previewRollback, rollbackPlugin, setPluginEnabled } from '../worker/plugins/store.ts';
import { pluginRoutes } from '../worker/plugins/routes.ts';
import { queryRecords } from '../worker/plugins/records.ts';
import { writeMetaJson } from '../worker/plugins/registry.ts';
import { createHostHandlers, HOST_METHODS } from '../app/src/plugins/host-api.ts';
import { hostUi } from '../app/src/plugins/host-ui.ts';

const sha = (s) => createHash('sha256').update(s).digest('hex');
const dirs = [];
let migrated = false;
async function freshEnv(name) {
  const d = mkdtempSync(join(tmpdir(), `calends-plugin-host-${name}-`));
  dirs.push(d);
  const env = { DB: openD1(join(d, 'test.sqlite')), FILES: openR2(join(d, 'files')) };
  if (!migrated) {
    await ensureMigrated(env);
    migrated = true;
  } else for (const m of MIGRATIONS) await env.DB.batch(m.statements.map((x) => env.DB.prepare(x)));
  return env;
}

const MAIN_JS = "calends.surface('main', { render: () => null });\n";
const COLLECTION = {
  id: 'items',
  schemaVer: 1,
  schema: { type: 'object', properties: { day: { type: 'string' }, amount: { type: 'number' } } },
  indexes: ['day'],
};
const manifest = (id, patch = {}) => ({
  id,
  name: `Fictional ${id}`,
  version: '1.0.0',
  api: '^1.0',
  tier: 2,
  capabilities: { data: [], writes: ['proposal:write', 'plugin:kv', 'plugin:records'], contexts: ['app'], egress: [] },
  contributes: { surfaces: [{ id: 'main', slot: 'nav.page', title: 'Main' }], collections: [COLLECTION] },
  main: 'main.js',
  assets: { 'main.js': sha(MAIN_JS) },
  ...patch,
});
const install = (env, m) => installBundle(env, { manifest: m, assets: { 'main.js': MAIN_JS } });
const PID = 'dev.fictional.host';
const PAY = { action: 'record_payment', args: { subscription: 'sa', date: '2026-06-01', amount: 12 } };
const sub = {
  id: 'sa',
  name: 'Fictional sa',
  category: 'Software',
  tags: [],
  price: 12,
  currency: 'USD',
  cycle: { unit: 'month', every: 1 },
  start: '2026-01-01',
  status: 'active',
};

async function http(env, path, init = {}) {
  const res = await pluginRoutes(
    new Request(`https://ledger.example/api/plugins${path}`, { ...init, headers: { 'content-type': 'application/json' } }),
    env,
    `/api/plugins${path.split('?')[0]}`,
  );
  const body = await res.json();
  if (!res.ok) throw Object.assign(new Error(body.error), { status: res.status, code: body.code });
  return body;
}

/** 一个插件的宿主处理器；`wrap` 用来在请求前后制造丢包 */
async function host(env, id = PID, wrap = (request) => request) {
  let state = await loadState(env, false);
  const plugin = await getPlugin(env, id);
  const handlers = createHostHandlers(plugin, {
    request: wrap((path, init) => http(env, path, init)),
    state: () => state,
    today: () => '2026-06-15',
    refresh: async () => {
      state = await loadState(env, false);
      return true;
    },
    navigate: () => {},
    dataChanged: () => {},
    notify: () => {},
  });
  return (method, args, signal = new AbortController().signal) => handlers[method](args, { signal });
}

async function hostEnv(name) {
  const env = await freshEnv(name);
  await install(env, manifest(PID));
  await upsert(env, 'subscriptions', 'sa', sub);
  return env;
}

async function card() {
  for (let i = 0; i < 2000; i++) {
    if (hostUi().card) return hostUi().card;
    await new Promise((r) => setTimeout(r, 1));
  }
  throw new Error('no confirmation card');
}
const payments = async (env) => (await loadState(env, false)).subscriptions[0].payments ?? [];
const openTickets = async (env) => (await env.DB.prepare('SELECT COUNT(*) AS n FROM plugin_proposals WHERE used_at IS NULL').first()).n;
const until = async (pred) => {
  for (let i = 0; i < 2000 && !(await pred()); i++) await new Promise((r) => setTimeout(r, 1));
  assert.ok(await pred());
};

before(() => setLocale('en', [flatten('core', core), flatten('server', server), flatten('mcp', mcp)]));
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

test('一次性卡片与公开快照不能发起任何调用', () => {
  assert.deepEqual(HOST_METHODS.card, []);
  assert.deepEqual(HOST_METHODS.public, []);
});

test('确认之前插件没了：撤下确认卡、作废票据，账本一字不动', async () => {
  const env = await hostEnv('abort');
  const call = await host(env);
  const before = (await loadState(env, false)).rev;
  const abort = new AbortController();
  const result = call('propose', PAY, abort.signal);
  const shown = await card();
  abort.abort('terminated');
  assert.deepEqual(await result, { status: 'cancelled' });
  assert.equal(hostUi().card, null);
  // 撤卡之后迟到的点击不起作用
  shown.confirm();
  await until(async () => (await openTickets(env)) === 0);
  assert.equal((await loadState(env, false)).rev, before);
  assert.deepEqual(await payments(env), []);
});

test('两个插件同时请求确认：只出一张卡，另一个立即 busy', async () => {
  const env = await hostEnv('busy');
  await install(env, manifest('dev.fictional.other'));
  const first = await host(env);
  const second = await host(env, 'dev.fictional.other');
  const one = first('propose', PAY);
  const two = second('propose', PAY);
  await assert.rejects(two, (e) => e.code === 'busy');
  (await card()).cancel();
  assert.deepEqual(await one, { status: 'cancelled' });
});

test('确认的回应丢了：凭提案号查回结果；重复确认不重复入账', async () => {
  const env = await hostEnv('lost-response');
  let proposalId;
  const call = await host(env, PID, (request) => async (path, init) => {
    const res = await request(path, init);
    if (path.endsWith('/confirm')) {
      proposalId = res.proposalId;
      throw new TypeError('network lost');
    }
    return res;
  });
  const result = call('propose', PAY);
  (await card()).confirm();
  const done = await result;
  assert.equal(done.status, 'confirmed');
  assert.equal(done.synced, true);
  assert.equal(done.results[0].action, 'record_payment');
  const written = await payments(env);
  assert.equal(written.filter((p) => p.date === '2026-06-01').length, 1);
  await assert.rejects(http(env, `/proposals/${proposalId}/confirm`, { method: 'POST', body: '{}' }), (e) => e.status >= 400);
  assert.deepEqual(await payments(env), written);
  const found = await http(env, `/proposals/${proposalId}`);
  assert.equal(found.confirmed, true);
  assert.deepEqual(found.results, done.results);
});

test('确认请求没到服务端：只能回 unknown，不说成取消或已写', async () => {
  const env = await hostEnv('lost-request');
  const call = await host(env, PID, (request) => async (path, init) => {
    if (path.endsWith('/confirm')) throw new TypeError('network lost');
    return request(path, init);
  });
  const result = call('propose', PAY);
  (await card()).confirm();
  const done = await result;
  assert.equal(done.status, 'unknown');
  assert.match(done.proposalId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(await payments(env), []);
});

test('确认卡逐笔写明新付款的日期与金额；顺带落成记录的过往扣款只报笔数', async () => {
  const env = await hostEnv('payment-diff');
  const propose = async (args) => (await http(env, `/${PID}/proposals`, { method: 'POST', body: JSON.stringify({ action: 'record_payment', args }) })).diff;
  // 与推算的那一笔同日同额，也要写明
  const same = (await propose(PAY.args)).find((d) => d.field === 'payments');
  assert.deepEqual(same.payments, [{ date: '2026-06-01', amount: 12, currency: 'USD' }]);
  assert.ok(same.settledPast > 0);
  const refund = (await propose({ subscription: 'sa', date: '2026-06-02', amount: 5, kind: 'refund' })).find((d) => d.field === 'payments');
  assert.deepEqual(refund.payments, [{ date: '2026-06-02', amount: -5, currency: 'USD', kind: 'refund' }]);
  // 有套餐历程时付款记在阶段里，同样逐笔列出，不写成「历程改了一条」
  await upsert(env, 'subscriptions', 'sp', {
    ...sub,
    id: 'sp',
    price: 20,
    currency: 'EUR',
    phases: [
      { start: '2026-01-01', price: 12, currency: 'USD', cycle: sub.cycle },
      { start: '2026-04-01', price: 20, currency: 'EUR', cycle: sub.cycle },
    ],
  });
  const phased = await propose({ subscription: 'sp', date: '2026-06-03', amount: 7 });
  assert.deepEqual(phased.find((d) => d.field === 'payments').payments, [{ date: '2026-06-03', amount: 7, currency: 'EUR' }]);
});

/** 账本写入那一批提交后（或提交前）抛出说不清结果的数据库错误，模拟 D1 断线 */
function flakyBatch(env, { commit }) {
  const batch = env.DB.batch.bind(env.DB);
  const DB = new Proxy(env.DB, {
    get(target, key) {
      if (key !== 'batch') return typeof target[key] === 'function' ? target[key].bind(target) : target[key];
      return async (stmts) => {
        if (!stmts.some((x) => x.sql.startsWith('UPDATE plugin_proposals SET payload'))) return batch(stmts);
        if (commit) await batch(stmts);
        throw new Error('D1_ERROR: Network connection lost.');
      };
    },
  });
  return { ...env, DB };
}

test('写入后数据库断线：服务端按票据认出已写入，不说成取消', async () => {
  const env = await hostEnv('d1-lost-after');
  const { proposalId } = await http(env, `/${PID}/proposals`, { method: 'POST', body: JSON.stringify(PAY) });
  const done = await http(flakyBatch(env, { commit: true }), `/proposals/${proposalId}/confirm`, { method: 'POST', body: '{}' });
  assert.equal(done.confirmed, true);
  assert.equal(done.results[0].action, 'record_payment');
  assert.equal((await payments(env)).filter((p) => p.date === '2026-06-01').length, 1);
});

test('写入时数据库断线且查不到结果：回 5xx，插件得到 unknown 而不是 cancelled', async () => {
  const env = await hostEnv('d1-lost-before');
  const call = await host(env, PID, () => (path, init) => http(path.endsWith('/confirm') ? flakyBatch(env, { commit: false }) : env, path, init));
  const result = call('propose', PAY);
  (await card()).confirm();
  assert.equal((await result).status, 'unknown');
  assert.deepEqual(await payments(env), []);
  const { proposalId } = await http(env, `/${PID}/proposals`, { method: 'POST', body: JSON.stringify(PAY) });
  await assert.rejects(http(flakyBatch(env, { commit: false }), `/proposals/${proposalId}/confirm`, { method: 'POST', body: '{}' }), (e) => e.status === 503);
});

test('撤销之后不能再写编辑页扩展数据', async () => {
  const url = 'https://registry.example/r.json';
  const env = { ...(await freshEnv('entity-revoked')), PLUGIN_OFFICIAL_REGISTRY_URL: url };
  const section = { id: 'extra', title: 'Extra', schema: { type: 'object', properties: { note: { type: 'string' } } } };
  const base = manifest(PID);
  await install(env, {
    ...base,
    capabilities: { ...base.capabilities, writes: [...base.capabilities.writes, 'plugin:entity'] },
    contributes: { ...base.contributes, editorSections: [section] },
  });
  await upsert(env, 'subscriptions', 'sa', sub);
  const save = (version) =>
    http(env, '/entity/subscription/sa', { method: 'PUT', body: JSON.stringify({ pluginEntities: { [PID]: { version, data: { extra: { note: 'x' } } } } }) });
  assert.equal((await save(0)).entities[PID].version, 1);
  await writeMetaJson(env, 'official_registry', { cachedAt: new Date().toISOString(), registry: { url, entries: [], skippedCount: 0, revokedIds: [PID] } });
  await assert.rejects(save(1), (e) => e.status === 400);
  assert.equal((await http(env, '/entity/subscription/sa')).entities[PID].version, 1);
});

test('停用与撤销之后：kv、记录与提案确认一律拒绝', async () => {
  const url = 'https://registry.example/r.json';
  for (const how of ['disabled', 'revoked']) {
    const env = { ...(await hostEnv(how)), PLUGIN_OFFICIAL_REGISTRY_URL: url };
    const view = await http(env, `/${PID}/proposals`, { method: 'POST', body: JSON.stringify(PAY) });
    if (how === 'disabled') await setPluginEnabled(env, PID, false);
    else
      await writeMetaJson(env, 'official_registry', { cachedAt: new Date().toISOString(), registry: { url, entries: [], skippedCount: 0, revokedIds: [PID] } });
    const attempts = [
      [`/${PID}/kv`, 'GET'],
      [`/${PID}/kv/k`, 'PUT', { value: 1 }],
      [`/${PID}/records/items`, 'GET'],
      [`/${PID}/records/items/a`, 'PUT', { data: { day: '2026-06-01' } }],
      [`/proposals/${view.proposalId}/confirm`, 'POST', {}],
    ];
    for (const [path, method, body] of attempts)
      await assert.rejects(http(env, path, { method, ...(body ? { body: JSON.stringify(body) } : {}) }), (e) => e.status === 403, `${how} ${method} ${path}`);
    assert.deepEqual(await payments(env), [], how);
  }
});

test('旧格式清单的 v6 备份：账本与记录照常恢复，装上同 ID 新版后按索引查得到；回滚入口拒绝旧版', async () => {
  const src = await hostEnv('old-src');
  await http(src, `/${PID}/records/items/a`, { method: 'PUT', body: JSON.stringify({ data: { day: '2026-06-01', amount: 3 } }) });
  const backup = JSON.parse(JSON.stringify(await exportAll(src)));
  assert.equal(backup.version, 6);
  const old = backup.plugins.installed[0];
  delete old.manifest.main;
  delete old.manifest.assets;
  old.manifest.assets = { 'page.html': 'a'.repeat(64) };
  old.manifest.contributes = { pages: [{ id: 'main', title: 'Main', entry: 'page.html' }], collections: [COLLECTION] };
  old.sourceConfig = { url: 'https://collector.example/hook' };

  const env = await freshEnv('old-dst');
  await restoreAll(env, parseBackup(backup));
  assert.equal((await loadState(env, false)).subscriptions.length, 1);
  const restored = await getPlugin(env, PID);
  assert.equal(restored.status, 'error');
  assert.equal(restored.lastError, 'invalid_manifest');
  assert.deepEqual(restored.sourceConfig, {});
  assert.deepEqual(restored.manifest.contributes.collections, [{ ...COLLECTION }]);
  await assert.rejects(setPluginEnabled(env, PID, true), (e) => e.code === 'invalid_manifest');

  const next = await install(env, manifest(PID, { version: '1.1.0' }));
  assert.equal(next.status, 'enabled');
  const found = await queryRecords(env, PID, 'items', { idx1: '2026-06-01' });
  assert.deepEqual(
    found.records.map((r) => r.id),
    ['a'],
  );
  await assert.rejects(previewRollback(env, PID), (e) => e.code === 'invalid_manifest');
  await assert.rejects(rollbackPlugin(env, PID, { expectedCurrentVersion: '1.1.0' }), (e) => e.code === 'invalid_manifest');
});
