// 插件地基升级：结构化集合（plugin_records）、内容寻址资源（plugin_blobs）、升级防降级与跨源保护、单槽位回滚、
// 独立数据版本号、配额 / 日写预算守卫、孤儿清扫与备份恢复对称性。全部在临时数据库上跑真实 Worker 函数，只用虚构数据。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { openD1 } from '../docker/d1.mjs';
import { openR2 } from '../docker/r2.mjs';
import { flatten, setLocale } from '../shared/i18n.ts';
import core from '../shared/locales/en/core.json' with { type: 'json' };
import server from '../shared/locales/en/server.json' with { type: 'json' };
import { ensureMigrated } from '../worker/migrate.ts';
import { getRev, upsert } from '../worker/store.ts';
import { exportAll, parseBackup, restoreAll } from '../worker/backup.ts';
import {
  D1_ASSET_MAX_BYTES,
  MAX_PLUGINS,
  PluginAssetStore,
  RECORD_TOMBSTONE_MS,
  blobKey,
  deleteKvValue,
  getPlugin,
  getPluginChangeRev,
  getPluginDataRev,
  getPluginRev,
  installBundle,
  listPlugins,
  pluginView,
  previewBundle,
  previewRollback,
  putKvValue,
  readSecrets,
  riskExpansion,
  rollbackPlugin,
  setActiveTheme,
  setPluginConfig,
  sourceOriginKey,
  sweepPluginOrphans,
  uninstallPlugin,
} from '../worker/plugins/store.ts';
import {
  PLUGIN_RECORD_MAX_BYTES,
  PLUGIN_RECORD_MAX_ROWS,
  RECORD_WRITES_PER_DAY,
  TOTAL_RECORD_MAX_ROWS,
  batchRecords,
  deleteRecord,
  getRecord,
  putRecord,
  queryRecords,
} from '../worker/plugins/records.ts';
import { pluginRoutes } from '../worker/plugins/routes.ts';

const sha = (s) => createHash('sha256').update(s).digest('hex');
const text = (b) => (typeof b === 'string' ? b : new TextDecoder().decode(b));
const dirs = [];
async function freshEnv(name, { r2 = false } = {}) {
  const d = mkdtempSync(join(tmpdir(), `calends-records-${name}-`));
  dirs.push(d);
  const env = { DB: openD1(join(d, 'test.sqlite')), ...(r2 ? { FILES: openR2(join(d, 'r2')) } : {}) };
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
const count = async (env, table, where = '') => (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table} ${where}`).first()).n;
const usage = (env, id) => env.DB.prepare('SELECT rows, bytes, day, writes_today FROM plugin_usage WHERE plugin_id = ?1').bind(id).first();
const api = async (env, method, path, body, raw) => {
  const res = await pluginRoutes(
    new Request(`https://ledger.example${path}`, {
      method,
      ...(body === undefined && raw === undefined ? {} : { body: raw ?? JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
    }),
    env,
    path.split('?')[0],
  );
  return { status: res.status, body: await res.json() };
};

const PID = 'dev.fictional.ledger';
const itemSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['title'],
  properties: {
    title: { type: 'string', maxLength: 200 },
    amount: { type: 'number' },
    paid: { type: 'boolean' },
    day: { type: 'date' },
    subIds: { type: 'array', items: { type: 'string' } },
    note: { type: 'string' },
  },
};
const ledgerManifest = (patch = {}, collections) => ({
  id: PID,
  name: 'Fictional Ledger',
  version: '1.0.0',
  api: '^1.0',
  tier: 2,
  capabilities: { data: ['subscriptions:summary'], writes: ['plugin:records', 'plugin:kv'], contexts: ['app'], egress: [] },
  contributes: {
    collections: collections ?? [{ id: 'items', schema: itemSchema, indexes: ['amount', 'paid', 'day'], refs: { subscriptionIdFields: ['subIds'] } }],
  },
  ...patch,
});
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

before(() => setLocale('en', [flatten('core', core), flatten('server', server)]));
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

test('集合记录：创建、更新、CAS 冲突、软删除复活与硬删除，版本号与用量逐步正确', async () => {
  const env = await freshEnv('crud');
  await installBundle(env, { manifest: ledgerManifest() });
  const pluginRev = await getPluginRev(env);
  const ledgerRev = await getRev(env);
  const dataRev = await getPluginDataRev(env);

  assert.deepEqual(await putRecord(env, PID, 'items', 'a', { data: { title: 'First', amount: 3 }, expectedVersion: 0 }), { version: 1 });
  // expectedVersion 0：已存在就冲突
  await rejects(putRecord(env, PID, 'items', 'a', { data: { title: 'Dup' }, expectedVersion: 0 }), 409, 'write_conflict');
  await rejects(putRecord(env, PID, 'items', 'a', { data: { title: 'Stale' }, expectedVersion: 7 }), 409, 'write_conflict');
  assert.deepEqual(await putRecord(env, PID, 'items', 'a', { data: { title: 'Second', amount: 4 }, expectedVersion: 1 }), { version: 2 });
  const got = await getRecord(env, PID, 'items', 'a');
  assert.equal(got.version, 2);
  assert.deepEqual(got.data, { title: 'Second', amount: 4 });
  const created = got.createdAt;
  // 被守卫回滚的写入不计入日写预算
  assert.deepEqual(await usage(env, PID), {
    rows: 1,
    bytes: Buffer.byteLength(JSON.stringify({ title: 'Second', amount: 4 })),
    day: new Date().toISOString().slice(0, 10),
    writes_today: 2,
  });

  // 只推进 plugin_data_rev：不动 plugin_rev 与账本 kv.rev
  assert.equal(await getPluginRev(env), pluginRev);
  assert.equal(await getRev(env), ledgerRev);
  assert.equal(await getPluginDataRev(env), dataRev + 2);

  // 软删除：读不到、仍计入配额；带旧版本号删除冲突
  await rejects(deleteRecord(env, PID, 'items', 'a', { expectedVersion: 1 }), 409, 'write_conflict');
  assert.deepEqual(await deleteRecord(env, PID, 'items', 'a', { expectedVersion: 2 }), { version: 3, deleted: true });
  await rejects(getRecord(env, PID, 'items', 'a'), 404, 'not_found');
  assert.equal((await usage(env, PID)).rows, 1);
  assert.deepEqual(await deleteRecord(env, PID, 'items', 'a'), { version: null, deleted: false });
  assert.deepEqual((await queryRecords(env, PID, 'items')).records, []);
  const withDeleted = await queryRecords(env, PID, 'items', { includeDeleted: '1' });
  assert.equal(withDeleted.records[0].deletedAt !== undefined, true);
  // 软删除的行视为不存在：expectedVersion 0 可以复活，版本号接着涨（防 ABA），创建时间更新
  await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(await putRecord(env, PID, 'items', 'a', { data: { title: 'Revived' }, expectedVersion: 0 }), { version: 4 });
  const revived = await getRecord(env, PID, 'items', 'a');
  assert.equal(revived.deletedAt, undefined);
  assert.ok(revived.createdAt > created);
  // 硬删除：行与用量都扣回
  assert.deepEqual(await deleteRecord(env, PID, 'items', 'a', { hard: true }), { version: 4, deleted: true });
  assert.equal(await count(env, 'plugin_records'), 0);
  assert.deepEqual([(await usage(env, PID)).rows, (await usage(env, PID)).bytes], [0, 0]);

  // Schema、体积、记录 ID 与未声明集合
  await rejects(putRecord(env, PID, 'items', 'b', { data: { amount: 1 } }), 400, 'invalid_record');
  await rejects(putRecord(env, PID, 'items', 'b', { data: { title: 'x', extra: 1 } }), 400, 'invalid_record');
  await rejects(putRecord(env, PID, 'items', 'b', { data: { title: 'x', note: 'x'.repeat(33 * 1024) } }), 413, 'record_too_large');
  await rejects(putRecord(env, PID, 'items', 'bad/id', { data: { title: 'x' } }), 400, 'invalid_record_id');
  await rejects(putRecord(env, PID, 'other', 'b', { data: { title: 'x' } }), 404, 'unknown_collection');
  await rejects(putRecord(env, PID, 'items', 'b', { data: { title: 'x', subIds: Array.from({ length: 51 }, (_, i) => `s${i}`) } }), 400, 'too_many_refs');
  // 字符串索引超过 128 字节：报错，绝不截断
  const env2 = await freshEnv('crud-idx');
  await installBundle(env2, { manifest: ledgerManifest({}, [{ id: 'notes', schema: itemSchema, indexes: ['title'] }]) });
  await rejects(putRecord(env2, PID, 'notes', 'n', { data: { title: '汉'.repeat(43) } }), 400, 'index_value_too_long');
  assert.equal(await count(env2, 'plugin_records'), 0);
  // 插件停用：读写一并拒绝
  await putRecord(env2, PID, 'notes', 'ok', { data: { title: 'ok' } });
  await env2.DB.prepare("UPDATE plugins SET status = 'disabled'").run();
  await env2.DB.prepare("UPDATE plugin_meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key = 'plugin_rev'").run();
  await rejects(putRecord(env2, PID, 'notes', 'n2', { data: { title: 'x' } }), 403, 'forbidden');
  await rejects(getRecord(env2, PID, 'notes', 'ok'), 403, 'forbidden');
});

test('集合查询：类型保序索引、精确匹配、idx1 区间、四种排序与键集游标不丢行', async () => {
  const env = await freshEnv('query');
  await installBundle(env, { manifest: ledgerManifest() });
  const amounts = [-1000, -2.5, -1, 0, 0.5, 2, 10, 100, 1e6];
  const ops = amounts.map((amount, i) => ({ op: 'put', collection: 'items', recordId: `r${i}`, data: { title: `Row ${i}`, amount, paid: i % 2 === 0 } }));
  assert.deepEqual(
    (await batchRecords(env, PID, { ops })).versions,
    amounts.map(() => 1),
  );
  // 数值序（含负数与小数），而不是字典序
  const asc = await queryRecords(env, PID, 'items', { sort: 'idx1_asc', limit: '100' });
  assert.deepEqual(
    asc.records.map((r) => r.data.amount),
    amounts,
  );
  const desc = await queryRecords(env, PID, 'items', { sort: 'idx1_desc' });
  assert.deepEqual(
    desc.records.map((r) => r.data.amount),
    [...amounts].reverse(),
  );
  const range = await queryRecords(env, PID, 'items', { idx1Gte: '-1', idx1Lte: '10', sort: 'idx1_asc' });
  assert.deepEqual(
    range.records.map((r) => r.data.amount),
    [-1, 0, 0.5, 2, 10],
  );
  // 布尔精确匹配；数字 1 不会命中字符串 "1"
  const paid = await queryRecords(env, PID, 'items', { idx2: 'true' });
  assert.equal(paid.records.length, 5);
  assert.ok(paid.records.every((r) => r.data.paid === true));
  assert.equal((await queryRecords(env, PID, 'items', { idx1: '2' })).records[0].data.amount, 2);
  await rejects(queryRecords(env, PID, 'items', { idx2: 'yes' }), 400, 'invalid_index_value');
  await rejects(queryRecords(env, PID, 'items', { idx1: 'abc' }), 400, 'invalid_index_value');
  await rejects(queryRecords(env, PID, 'items', { sort: 'random' }), 400, 'invalid_sort');
  await rejects(queryRecords(env, PID, 'items', { cursor: 'not-a-cursor' }), 400, 'invalid_cursor');
  // 同一批写入的 updated_at 相同：按 (updated_at, record_id) 游标分页不丢不重
  for (const sort of ['updated_desc', 'updated_asc', 'idx1_asc', 'idx1_desc']) {
    const seen = [];
    let cursor;
    do {
      const page = await queryRecords(env, PID, 'items', { sort, limit: '2', ...(cursor ? { cursor } : {}) });
      assert.ok(page.records.length <= 2);
      seen.push(...page.records.map((r) => r.id));
      cursor = page.nextCursor;
    } while (cursor);
    assert.equal(seen.length, amounts.length, sort);
    assert.equal(new Set(seen).size, amounts.length, sort);
  }
  // limit 默认 50、上限 100
  assert.equal((await queryRecords(env, PID, 'items', { limit: '1000' })).records.length, amounts.length);
  await rejects(queryRecords(env, PID, 'items', { limit: '0' }), 400, 'invalid_limit');
  // 按 idx1 排序只看未删除且 idx1 非空的行
  await batchRecords(env, PID, {
    ops: [
      { op: 'put', collection: 'items', recordId: 'noamount', data: { title: 'No amount' } },
      { op: 'delete', collection: 'items', recordId: 'r0' },
    ],
  });
  const live = await queryRecords(env, PID, 'items', { sort: 'idx1_asc', includeDeleted: '1' });
  assert.equal(live.records.length, amounts.length - 1);
  assert.equal(
    live.records.some((r) => r.id === 'noamount' || r.id === 'r0'),
    false,
  );
});

test('批量写入：最多 50 条、同批重复键拒绝、任一 CAS 失败整批回滚', async () => {
  const env = await freshEnv('batch');
  await installBundle(env, { manifest: ledgerManifest() });
  const put = (id, extra = {}) => ({ op: 'put', collection: 'items', recordId: id, data: { title: id }, ...extra });
  await rejects(batchRecords(env, PID, { ops: Array.from({ length: 51 }, (_, i) => put(`k${i}`)) }), 400, 'too_many_operations');
  await rejects(batchRecords(env, PID, { ops: [put('a'), put('a')] }), 400, 'duplicate_batch_key');
  await rejects(batchRecords(env, PID, { ops: [put('a'), { op: 'nope', collection: 'items', recordId: 'b' }] }), 400, 'invalid_request');
  assert.deepEqual((await batchRecords(env, PID, { ops: [put('a'), put('b')] })).versions, [1, 1]);
  const dataRev = await getPluginDataRev(env);
  await rejects(batchRecords(env, PID, { ops: [put('c'), put('a', { expectedVersion: 5 })] }), 409, 'write_conflict');
  assert.equal(await count(env, 'plugin_records'), 2);
  assert.equal(await getPluginDataRev(env), dataRev);
  assert.equal((await usage(env, PID)).rows, 2);
  assert.deepEqual(
    (await batchRecords(env, PID, { ops: [put('a', { expectedVersion: 1 }), { op: 'delete', collection: 'items', recordId: 'b', hard: true }, put('c')] }))
      .versions,
    [2, 1, 1],
  );
  assert.deepEqual(Object.fromEntries((await queryRecords(env, PID, 'items')).records.map((r) => [r.id, r.version])), { a: 2, c: 1 });
  // 路由：batch 先于 /:collection 匹配；请求体超过 512 KiB 直接 413
  const ok = await api(env, 'POST', `/api/plugins/${PID}/records/batch`, { ops: [put('d')] });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body.versions, [1]);
  const huge = await api(env, 'POST', `/api/plugins/${PID}/records/batch`, undefined, JSON.stringify({ ops: [], pad: 'x'.repeat(513 * 1024) }));
  assert.equal(huge.status, 413);
  const q = await api(env, 'GET', `/api/plugins/${PID}/records/items?sort=updated_asc&limit=2`);
  assert.equal(q.status, 200);
  assert.equal(q.body.records.length, 2);
  assert.equal(typeof q.body.nextCursor, 'string');
  const putRes = await api(env, 'PUT', `/api/plugins/${PID}/records/items/e`, { data: { title: 'E' }, expectedVersion: 0 });
  assert.deepEqual([putRes.status, putRes.body.version], [200, 1]);
  assert.equal((await api(env, 'GET', `/api/plugins/${PID}/records/items/e`)).body.record.data.title, 'E');
  const conflict = await api(env, 'PUT', `/api/plugins/${PID}/records/items/e`, { data: { title: 'E' }, expectedVersion: 0 });
  assert.deepEqual([conflict.status, conflict.body.code], [409, 'write_conflict']);
  const del = await api(env, 'DELETE', `/api/plugins/${PID}/records/items/e?expectedVersion=1&hard=1`);
  assert.deepEqual([del.status, del.body.deleted], [200, true]);
  assert.equal((await api(env, 'GET', `/api/plugins/${PID}/records/items/e`)).status, 404);
});

test('配额与日写预算：413 / 429 / 409 三种守卫各自回滚整批，不推进数据版本号', async () => {
  const env = await freshEnv('quota');
  await installBundle(env, { manifest: ledgerManifest() });
  const put = (id) => putRecord(env, PID, 'items', id, { data: { title: id } });
  await put('seed');
  const dataRev = await getPluginDataRev(env);
  // 单插件行数（软删除同样计入）
  await env.DB.prepare('UPDATE plugin_usage SET rows = ?2 WHERE plugin_id = ?1').bind(PID, PLUGIN_RECORD_MAX_ROWS).run();
  await rejects(put('over'), 413, 'quota_exceeded');
  // 更新已有行不增加行数：照常通过
  assert.equal((await put('seed')).version, 2);
  // 单插件字节
  await env.DB.prepare('UPDATE plugin_usage SET rows = 1, bytes = ?2 WHERE plugin_id = ?1')
    .bind(PID, PLUGIN_RECORD_MAX_BYTES - 5)
    .run();
  await rejects(put('bytes'), 413, 'quota_exceeded');
  // 全实例合计：别的插件占满
  await env.DB.prepare('UPDATE plugin_usage SET bytes = 20 WHERE plugin_id = ?1').bind(PID).run();
  await env.DB.prepare("INSERT INTO plugin_usage (plugin_id, rows, bytes, day, writes_today) VALUES ('dev.fictional.other', ?1, 0, '', 0)")
    .bind(TOTAL_RECORD_MAX_ROWS)
    .run();
  await rejects(put('global'), 413, 'quota_exceeded');
  await env.DB.prepare("DELETE FROM plugin_usage WHERE plugin_id = 'dev.fictional.other'").run();
  assert.equal(await count(env, 'plugin_records', "WHERE record_id IN ('over', 'bytes', 'global')"), 0);
  // 日写预算：当天用满 429；跨 UTC 日自动归零
  const today = new Date().toISOString().slice(0, 10);
  await env.DB.prepare('UPDATE plugin_usage SET writes_today = ?2, day = ?3 WHERE plugin_id = ?1').bind(PID, RECORD_WRITES_PER_DAY, today).run();
  const before = await getPluginDataRev(env);
  await rejects(put('rate'), 429, 'rate_limited');
  await rejects(deleteRecord(env, PID, 'items', 'seed'), 429, 'rate_limited');
  assert.equal(await getPluginDataRev(env), before);
  assert.equal((await usage(env, PID)).writes_today, RECORD_WRITES_PER_DAY);
  await env.DB.prepare("UPDATE plugin_usage SET day = '2000-01-01' WHERE plugin_id = ?1").bind(PID).run();
  assert.equal((await put('rate')).version, 1);
  assert.deepEqual([(await usage(env, PID)).day, (await usage(env, PID)).writes_today], [today, 1]);
  assert.ok((await getPluginDataRev(env)) > dataRev);

  // plugin_kv：超过 1 MiB 由守卫整批回滚，不写值、不推进版本号
  const chunk = 'x'.repeat(60 * 1024);
  let i = 0;
  let err;
  try {
    for (; i < 20; i++) await putKvValue(env, PID, `k${i}`, chunk);
  } catch (e) {
    err = e;
  }
  assert.equal(err?.status, 413);
  assert.equal(err?.code, 'quota_exceeded');
  assert.equal(await count(env, 'plugin_kv', `WHERE key = 'k${i}'`), 0);
  const kvRev = await getPluginDataRev(env);
  await rejects(putKvValue(env, PID, 'again', chunk), 413, 'quota_exceeded');
  assert.equal(await getPluginDataRev(env), kvRev);
});

test('失效引用：只在声明 refs 且有 subscriptions:summary 时附带，代付与不存在的订阅都算失效', async () => {
  const env = await freshEnv('refs');
  await upsert(env, 'subscriptions', 's1', sub('s1'));
  await upsert(env, 'subscriptions', 's2', sub('s2', { proxy: { forName: 'Fictional Friend' } }));
  await installBundle(env, { manifest: ledgerManifest() });
  await putRecord(env, PID, 'items', 'a', { data: { title: 'A', subIds: ['s1', 's2', 's3'] } });
  await putRecord(env, PID, 'items', 'b', { data: { title: 'B' } });
  assert.deepEqual((await getRecord(env, PID, 'items', 'a')).danglingRefs, ['s2', 's3']);
  const listed = Object.fromEntries((await queryRecords(env, PID, 'items')).records.map((r) => [r.id, r.danglingRefs]));
  assert.deepEqual(listed, { a: ['s2', 's3'], b: [] });
  // 不持久化：库里没有任何引用列，记录本身不被改写
  assert.equal((await env.DB.prepare("SELECT data FROM plugin_records WHERE record_id = 'a'").first()).data.includes('danglingRefs'), false);
  // 没有 subscriptions:summary：不附带（零隐私探测口）
  const env2 = await freshEnv('refs-nogrant');
  await upsert(env2, 'subscriptions', 's1', sub('s1'));
  await installBundle(env2, { manifest: ledgerManifest({ capabilities: { data: [], writes: ['plugin:records'], contexts: ['app'], egress: [] } }) });
  await putRecord(env2, PID, 'items', 'a', { data: { title: 'A', subIds: ['s1', 'missing'] } });
  assert.equal('danglingRefs' in (await getRecord(env2, PID, 'items', 'a')), false);
});

test('D1 内容寻址资源：200 KiB 中文与表情资源往返、按哈希去重、上限与 fail-closed 校验', async () => {
  const env = await freshEnv('blobs');
  // 汉字 3 字节、表情 4 字节：每组 10 字节
  const big = `// ${'汉字🙂'.repeat((200 * 1024) / 10)}\n`;
  assert.ok(Buffer.byteLength(big) > 199 * 1024 && Buffer.byteLength(big) <= D1_ASSET_MAX_BYTES);
  const pageManifest = (id, patch = {}) => ({
    id,
    name: 'Fictional Page',
    version: '1.0.0',
    api: '^1.0',
    tier: 2,
    capabilities: { data: [], writes: [], contexts: ['app'], egress: [] },
    contributes: { surfaces: [{ id: 'main', slot: 'nav.page', title: 'Main' }] },
    main: 'page.js',
    assets: { 'page.js': sha(big) },
    ...patch,
  });
  // 没带资源：缺资源被拒，什么都没写
  await rejects(installBundle(env, { manifest: pageManifest('dev.fictional.page') }), 400, 'missing_asset');
  assert.equal(await getPlugin(env, 'dev.fictional.page'), undefined);
  await installBundle(env, { manifest: pageManifest('dev.fictional.page2'), assets: { 'page.js': big } });
  await installBundle(env, { manifest: pageManifest('dev.fictional.page'), assets: { 'page.js': big } });
  // 两个插件同一份内容只存一行；plugin_assets 只留元数据
  assert.equal(await count(env, 'plugin_blobs'), 1);
  assert.equal(await count(env, 'plugin_assets', "WHERE content = ''"), 2);
  const read = await PluginAssetStore.read(env, await getPlugin(env, 'dev.fictional.page'), 'page.js');
  assert.equal(text(read.content), big);
  // 单文件 256 KiB、单插件 512 KiB
  const tooBig = 'x'.repeat(D1_ASSET_MAX_BYTES + 1);
  await rejects(
    installBundle(env, { manifest: pageManifest('dev.fictional.big', { assets: { 'page.js': sha(tooBig) } }), assets: { 'page.js': tooBig } }),
    413,
    'asset_too_large',
  );
  const parts = Object.fromEntries(['a', 'b', 'c'].map((k) => [`${k}.js`, `// ${k}${'y'.repeat(200 * 1024)}`]));
  await rejects(
    installBundle(env, {
      manifest: pageManifest('dev.fictional.many', {
        assets: Object.fromEntries(Object.entries(parts).map(([k, v]) => [k, sha(v)])),
        contributes: { surfaces: [{ id: 'main', slot: 'nav.page', title: 'Main' }] },
        main: 'a.js',
      }),
      assets: parts,
    }),
    413,
    'plugin_too_large',
  );
  // 内容丢失：complete 为 false；内容被改：读取 502
  const m = (await getPlugin(env, 'dev.fictional.page')).manifest;
  assert.equal(await PluginAssetStore.complete(env, 'dev.fictional.page', m), true);
  await env.DB.prepare('UPDATE plugin_blobs SET content = ?1').bind('tampered').run();
  await rejects(PluginAssetStore.read(env, await getPlugin(env, 'dev.fictional.page'), 'page.js'), 502, 'asset_integrity');
  await env.DB.prepare('DELETE FROM plugin_blobs').run();
  assert.equal(await PluginAssetStore.complete(env, 'dev.fictional.page', m), false);
  assert.equal(await PluginAssetStore.read(env, await getPlugin(env, 'dev.fictional.page'), 'page.js'), undefined);

  // 0016 之前的内联行照样能读，升级时搬进 plugin_blobs，回滚仍可用
  const legacyJs = 'self.calends && 1;\n';
  const legacy = await freshEnv('legacy-inline');
  const v1 = pageManifest('dev.fictional.legacy', { assets: { 'page.js': sha(legacyJs) } });
  await installBundle(legacy, { manifest: v1, assets: { 'page.js': legacyJs } });
  await legacy.DB.prepare('DELETE FROM plugin_blobs').run();
  await legacy.DB.prepare("UPDATE plugin_assets SET content = ?1 WHERE plugin_id = 'dev.fictional.legacy'").bind(legacyJs).run();
  assert.equal(text((await PluginAssetStore.read(legacy, await getPlugin(legacy, 'dev.fictional.legacy'), 'page.js')).content), legacyJs);
  const nextJs = 'self.calends && 2;\n';
  await installBundle(legacy, { manifest: { ...v1, version: '1.1.0', assets: { 'page.js': sha(nextJs) } }, assets: { 'page.js': nextJs } });
  assert.equal(await count(legacy, 'plugin_blobs'), 2);
  await rollbackPlugin(legacy, 'dev.fictional.legacy', { expectedCurrentVersion: '1.1.0' });
  assert.equal(text((await PluginAssetStore.read(legacy, await getPlugin(legacy, 'dev.fictional.legacy'), 'page.js')).content), legacyJs);
});

test('升级：严格 SemVer 防降级、本地重装与同包修复、跨源冲突与 MCP 授权重置、索引不可变', async () => {
  const env = await freshEnv('upgrade');
  await installBundle(env, { manifest: ledgerManifest() });
  await rejects(installBundle(env, { manifest: ledgerManifest() }), 409, 'version_not_newer');
  await rejects(installBundle(env, { manifest: ledgerManifest({ version: '0.9.0' }) }), 409, 'version_not_newer');
  await rejects(installBundle(env, { manifest: ledgerManifest({ version: '1.0.0-rc.1' }) }), 409, 'version_not_newer');
  // 本地开发：local 覆盖 local 可显式重装（含降级）；同包修复要求清单完全一致
  assert.equal((await installBundle(env, { manifest: ledgerManifest({ version: '0.9.0' }) }, undefined, { allowReinstall: true })).version, '0.9.0');
  assert.equal((await installBundle(env, { manifest: ledgerManifest({ version: '0.9.0' }) }, undefined, { repair: true })).version, '0.9.0');
  await rejects(installBundle(env, { manifest: ledgerManifest({ version: '0.9.0', name: 'Changed' }) }, undefined, { repair: true }), 409, 'version_not_newer');
  // 修复与重装不覆盖真正的上一版本：回滚槽位仍是 1.0.0
  assert.equal((await env.DB.prepare('SELECT version FROM plugin_revisions WHERE plugin_id = ?1').bind(PID).first()).version, '1.0.0');
  const pv = await previewBundle(env, { manifest: ledgerManifest({ version: '0.9.0' }) });
  assert.equal(pv.upgrade.versionNotNewer, true);

  // 索引一经安装不可变（预览与安装都拒）
  const changedIdx = ledgerManifest({ version: '2.0.0' }, [{ id: 'items', schema: itemSchema, indexes: ['paid', 'amount', 'day'] }]);
  await rejects(previewBundle(env, { manifest: changedIdx }), 400, 'collection_indexes_immutable');
  await rejects(installBundle(env, { manifest: changedIdx }), 400, 'collection_indexes_immutable');
  // 新集合可以带新索引
  const added = ledgerManifest({ version: '2.0.0' }, [
    { id: 'items', schema: itemSchema, indexes: ['amount', 'paid', 'day'], refs: { subscriptionIdFields: ['subIds'] } },
    { id: 'servers', schema: itemSchema, indexes: ['title'] },
  ]);
  assert.equal((await installBundle(env, { manifest: added })).version, '2.0.0');

  // 跨源：官方 / 目录 / GitHub / 本地互相覆盖必须显式确认，确认后关掉 MCP 授权
  await setPluginConfig(env, PID, { config: { mcpReadEnabled: true, mcpAllowWriteToken: true, keep: 1 } }, { hostKeys: true });
  const v3 = ledgerManifest({ version: '3.0.0' }, added.contributes.collections);
  const src = { sourceType: 'github', sourceRef: 'github:fictional/ledger@v3.0.0' };
  const conflict = await previewBundle(env, { manifest: v3 }, src);
  assert.deepEqual(conflict.sourceConflict, { from: 'local', to: 'github:fictional/ledger' });
  await rejects(installBundle(env, { manifest: v3 }, src), 409, 'source_conflict');
  const switched = await installBundle(env, { manifest: v3 }, src, { acceptSourceChange: true });
  assert.equal(switched.sourceType, 'github');
  assert.deepEqual(switched.userConfig, { keep: 1 });
  // 同一 GitHub 仓库换 tag 与大小写：不算换源
  await setPluginConfig(env, PID, { config: { mcpReadEnabled: true, keep: 1 } }, { hostKeys: true });
  const v4 = await installBundle(
    env,
    { manifest: ledgerManifest({ version: '4.0.0' }, added.contributes.collections) },
    { sourceType: 'github', sourceRef: 'github:Fictional/Ledger@v4.0.0' },
  );
  assert.equal(v4.userConfig.mcpReadEnabled, true);
  // 同源也不允许降级到 local 才允许的重装
  await rejects(
    installBundle(env, { manifest: ledgerManifest({ version: '4.0.0' }, added.contributes.collections) }, src, { allowReinstall: true }),
    409,
    'version_not_newer',
  );

  assert.equal(sourceOriginKey('official'), 'official');
  assert.equal(sourceOriginKey('local', 'anything'), 'local');
  assert.equal(sourceOriginKey('github', 'github:Owner/Repo@v1.2.3'), 'github:owner/repo');
  assert.equal(sourceOriginKey('registry', 'https://cdn.example.com/r.json?x=1'), 'registry:https://cdn.example.com/r.json');
});

test('风险扩大：新 Scope、plugin:records 与新标 mcpReadable 的集合（含已有集合改成可读）都要重新授权', async () => {
  const base = ledgerManifest({}, [
    { id: 'items', schema: itemSchema, mcpReadable: true },
    { id: 'notes', schema: itemSchema },
  ]);
  const prev = { manifest: base, grantedCaps: base.capabilities };
  const markNotes = ledgerManifest({ version: '1.1.0' }, [
    { id: 'items', schema: itemSchema, mcpReadable: true },
    { id: 'notes', schema: itemSchema, mcpReadable: true },
  ]);
  const r = riskExpansion(prev, markNotes);
  assert.equal(r.expanded, true);
  assert.deepEqual(r.added.mcpCollections, ['notes']);
  assert.deepEqual(r.added.reasons, []);
  for (const scope of ['people:summary', 'share:summary', 'share:collections']) {
    const next = ledgerManifest(
      { version: '1.1.0', capabilities: { ...base.capabilities, data: [...base.capabilities.data, scope] } },
      base.contributes.collections,
    );
    const x = riskExpansion(prev, next);
    assert.equal(x.expanded, true, scope);
    assert.deepEqual(x.added.data, [scope]);
  }
  const noRecords = { ...ledgerManifest({}, []), capabilities: { data: [], writes: ['plugin:kv'], contexts: ['app'], egress: [] }, contributes: { cards: [] } };
  const withRecords = ledgerManifest({ version: '1.1.0', capabilities: { data: [], writes: ['plugin:kv', 'plugin:records'], contexts: ['app'], egress: [] } });
  assert.deepEqual(riskExpansion({ manifest: noRecords, grantedCaps: noRecords.capabilities }, withRecords).added.writes, ['plugin:records']);
  const env = await freshEnv('risk-mcp');
  await installBundle(env, { manifest: base });
  await rejects(installBundle(env, { manifest: markNotes }), 409, 'risk_expansion');
  assert.equal((await installBundle(env, { manifest: markNotes, acceptRiskExpansion: true })).version, '1.1.0');
});

test('回滚：预检、版本核对、资源完整、风险扩大、结构警告，原子切回并清空槽位', async () => {
  const env = await freshEnv('rollback');
  const theme = (version, themes, extra = {}) => ({
    ...ledgerManifest({ version, ...extra }),
    contributes: { ...ledgerManifest().contributes, ...(themes ? { themes } : {}) },
  });
  const calm = [{ id: 'calm', name: 'Calm', targets: ['app'], light: { accent: '#1d4ed8' } }];
  await installBundle(env, { manifest: theme('1.0.0', undefined) });
  await rejects(previewRollback(env, PID), 404, 'no_rollback_available');
  await rejects(rollbackPlugin(env, PID, { expectedCurrentVersion: '1.0.0' }), 404, 'no_rollback_available');
  // 升级到 2.0.0：新增主题、记录结构升级到 v2
  const v2 = theme('2.0.0', calm);
  v2.contributes.collections = [{ ...v2.contributes.collections[0], schemaVer: 2 }];
  await installBundle(env, { manifest: v2 });
  await setActiveTheme(env, { pluginId: PID, themeId: 'calm' });
  await putRecord(env, PID, 'items', 'a', { data: { title: 'v2 row' } });
  await env.DB.prepare(
    "INSERT INTO plugin_public_snapshots (plugin_id, card_id, mask_hash, page_hash, manifest_hash, owner_day, spec, updated_at) VALUES (?1, 'c', 'm', 'p', 'h', 'd', '{}', 'now')",
  )
    .bind(PID)
    .run();
  const view = await pluginView(env, await getPlugin(env, PID));
  assert.deepEqual([view.hasRollback, view.rollbackVersion], [true, '1.0.0']);
  const pre = await previewRollback(env, PID);
  assert.deepEqual([pre.from, pre.to, pre.expanded, pre.assetsComplete], ['2.0.0', '1.0.0', false, true]);
  assert.deepEqual(pre.schemaWarnings, [{ collection: 'items', maxSchemaVer: 2, revSchemaVer: 1 }]);
  const api1 = await api(env, 'GET', `/api/plugins/${PID}/rollback/preview`);
  assert.equal(api1.body.to, '1.0.0');

  await rejects(rollbackPlugin(env, PID, {}), 400, 'invalid_request');
  await rejects(rollbackPlugin(env, PID, { expectedCurrentVersion: '1.0.0' }), 409, 'version_mismatch');
  const before = await getPluginRev(env);
  const res = await api(env, 'POST', `/api/plugins/${PID}/rollback`, { expectedCurrentVersion: '2.0.0' });
  assert.equal(res.status, 200);
  assert.equal(res.body.plugin.version, '1.0.0');
  assert.equal(res.body.plugin.hasRollback, false);
  assert.ok((await getPluginRev(env)) > before);
  assert.equal(await count(env, 'plugin_revisions'), 0);
  assert.equal(await count(env, 'plugin_public_snapshots'), 0);
  // 旧版本没有这个主题：激活主题清掉；记录保留
  assert.equal(await env.DB.prepare("SELECT value FROM plugin_meta WHERE key = 'active_theme'").first(), null);
  assert.equal((await getRecord(env, PID, 'items', 'a')).schemaVer, 2);
  // 槽位清空：不能来回切
  await rejects(rollbackPlugin(env, PID, { expectedCurrentVersion: '1.0.0' }), 404, 'no_rollback_available');

  // 旧版本权限更大：要 acceptRiskExpansion
  await installBundle(env, {
    manifest: ledgerManifest({ version: '3.0.0', capabilities: { data: [], writes: ['plugin:records', 'plugin:kv'], contexts: ['app'], egress: [] } }),
  });
  const risky = await previewRollback(env, PID);
  assert.equal(risky.expanded, true);
  assert.deepEqual(risky.added.data, ['subscriptions:summary']);
  await rejects(rollbackPlugin(env, PID, { expectedCurrentVersion: '3.0.0' }), 409, 'risk_expansion_required');
  assert.equal((await rollbackPlugin(env, PID, { expectedCurrentVersion: '3.0.0', acceptRiskExpansion: true })).version, '1.0.0');

  // 旧 Schema 下配置不合格：切回后停用并标 invalid_config
  const cfgV1 = ledgerManifest({ version: '5.0.0', config: { type: 'object', properties: { label: { type: 'string', maxLength: 3 } } } });
  const env2 = await freshEnv('rollback-config');
  await installBundle(env2, { manifest: cfgV1 });
  await installBundle(env2, { manifest: { ...cfgV1, version: '6.0.0', config: { type: 'object', properties: { label: { type: 'string', maxLength: 50 } } } } });
  await setPluginConfig(env2, PID, { config: { label: 'a long label' } });
  const back = await rollbackPlugin(env2, PID, { expectedCurrentVersion: '6.0.0' });
  assert.deepEqual([back.version, back.status, back.lastError], ['5.0.0', 'disabled', 'invalid_config']);
});

test('回滚资源保护：对象存储与 plugin_blobs 都保留回滚版本引用的内容，缺内容时回滚 409 且不改库', async () => {
  for (const r2 of [false, true]) {
    const env = await freshEnv(`rollback-assets-${r2}`, { r2 });
    const js1 = `// v1 ${r2}\n`;
    const js2 = `// v2 ${r2}\n`;
    const m = (version, js) => ({
      id: 'dev.fictional.pages',
      name: 'Fictional Pages',
      version,
      api: '^1.0',
      tier: 2,
      capabilities: { data: [], writes: [], contexts: ['app'], egress: [] },
      contributes: { surfaces: [{ id: 'main', slot: 'nav.page', title: 'Main' }] },
      main: 'page.js',
      assets: { 'page.js': sha(js) },
    });
    await installBundle(env, { manifest: m('1.0.0', js1), assets: { 'page.js': js1 } });
    await installBundle(env, { manifest: m('1.1.0', js2), assets: { 'page.js': js2 } });
    // 过了宽限期清扫：两份内容都被引用（当前与回滚槽位），一份都不删
    await sweepPluginOrphans(env, Date.now() + 2 * 3_600_000);
    if (r2) assert.equal((await env.FILES.list({ prefix: 'plugins/blobs/' })).objects.length, 2);
    else assert.equal(await count(env, 'plugin_blobs'), 2);
    assert.equal((await previewRollback(env, 'dev.fictional.pages')).assetsComplete, true);
    // 回滚版本的内容丢了：409，插件行不变
    if (r2) await env.FILES.delete(`plugins/blobs/${sha(js1)}`);
    else await env.DB.prepare('DELETE FROM plugin_blobs WHERE sha256 = ?1').bind(sha(js1)).run();
    await rejects(rollbackPlugin(env, 'dev.fictional.pages', { expectedCurrentVersion: '1.1.0' }), 409, 'rollback_assets_missing');
    assert.equal((await getPlugin(env, 'dev.fictional.pages')).version, '1.1.0');
    // 卸载后：槽位与内容都在宽限期后回收
    await uninstallPlugin(env, 'dev.fictional.pages');
    assert.equal(await count(env, 'plugin_revisions'), 0);
    await sweepPluginOrphans(env, Date.now() + 2 * 3_600_000);
    if (r2) assert.equal((await env.FILES.list({ prefix: 'plugins/blobs/' })).objects.length, 0);
    else assert.equal(await count(env, 'plugin_blobs'), 0);
  }
});

test('清扫与卸载：过期软删除按插件扣回用量，卸载带走记录、用量与回滚槽位', async () => {
  const env = await freshEnv('sweep');
  await installBundle(env, { manifest: ledgerManifest() });
  await batchRecords(env, PID, {
    ops: ['a', 'b', 'c'].map((id) => ({ op: 'put', collection: 'items', recordId: id, data: { title: id } })),
  });
  await deleteRecord(env, PID, 'items', 'a');
  await deleteRecord(env, PID, 'items', 'b');
  const bytesB = Buffer.byteLength(JSON.stringify({ title: 'b' }));
  // a 删除于 31 天前，b 刚删
  await env.DB.prepare("UPDATE plugin_records SET deleted_at = ?1 WHERE record_id = 'a'")
    .bind(new Date(Date.now() - RECORD_TOMBSTONE_MS - 86_400_000).toISOString())
    .run();
  const pluginRev = await getPluginRev(env);
  const dataRev = await getPluginDataRev(env);
  await sweepPluginOrphans(env);
  assert.deepEqual(
    (await env.DB.prepare('SELECT record_id FROM plugin_records ORDER BY record_id').all()).results.map((r) => r.record_id),
    ['b', 'c'],
  );
  assert.deepEqual([(await usage(env, PID)).rows, (await usage(env, PID)).bytes], [2, bytesB + Buffer.byteLength(JSON.stringify({ title: 'c' }))]);
  assert.equal(await getPluginDataRev(env), dataRev + 1);
  assert.equal(await getPluginRev(env), pluginRev);
  // 已卸载插件残留的行（如旧版直接删表）由清扫带走
  await env.DB.prepare(
    "INSERT INTO plugin_records (plugin_id, collection, record_id, data, size, created_at, updated_at) VALUES ('dev.gone', 'x', 'y', '{}', 2, 'n', 'n')",
  ).run();
  await env.DB.prepare("INSERT INTO plugin_usage (plugin_id, rows, bytes) VALUES ('dev.gone', 1, 2)").run();
  await env.DB.prepare(
    "INSERT INTO plugin_revisions (plugin_id, version, tier, manifest, source_type, granted_caps, saved_at) VALUES ('dev.gone', '1.0.0', 1, '{}', 'local', '{}', 'n')",
  ).run();
  await sweepPluginOrphans(env);
  for (const t of ['plugin_records', 'plugin_usage', 'plugin_revisions']) assert.equal(await count(env, t, "WHERE plugin_id = 'dev.gone'"), 0, t);
  await installBundle(env, { manifest: ledgerManifest({ version: '1.1.0' }) });
  await uninstallPlugin(env, PID);
  for (const t of ['plugin_records', 'plugin_usage', 'plugin_revisions', 'plugins']) assert.equal(await count(env, t), 0, t);
});

test('备份恢复：v6 带未删除记录，恢复重建用量与索引；结构演进与集合移除不拒收；MCP 授权与来源按白名单收', async () => {
  const env = await freshEnv('backup-records');
  await installBundle(env, { manifest: ledgerManifest() });
  await setPluginConfig(env, PID, { config: { mcpReadEnabled: true, mcpAllowWriteToken: true, keep: 'yes' } }, { hostKeys: true });
  await batchRecords(env, PID, {
    ops: [
      { op: 'put', collection: 'items', recordId: 'a', data: { title: 'A', amount: -2 } },
      { op: 'put', collection: 'items', recordId: 'b', data: { title: 'B', amount: 5 } },
      { op: 'put', collection: 'items', recordId: 'gone', data: { title: 'Gone' } },
    ],
  });
  await deleteRecord(env, PID, 'items', 'gone');
  // 回滚槽位与内容寻址资源不进备份
  await installBundle(env, { manifest: ledgerManifest({ version: '1.1.0' }) });
  const b = JSON.parse(JSON.stringify(await exportAll(env)));
  assert.equal(b.version, 6);
  assert.deepEqual(
    b.plugins.records.map((r) => r.recordId),
    ['a', 'b'],
  );
  assert.equal(JSON.stringify(b).includes('plugin_revisions'), false);
  assert.equal('revisions' in b.plugins || 'blobs' in b.plugins, false);

  const dst = await freshEnv('backup-records-dst');
  await restoreAll(dst, parseBackup(JSON.parse(JSON.stringify(b))));
  const restored = await getPlugin(dst, PID);
  assert.deepEqual(restored.userConfig, { keep: 'yes' });
  assert.deepEqual(
    [(await usage(dst, PID)).rows, (await usage(dst, PID)).bytes],
    [2, b.plugins.records.reduce((n, r) => n + Buffer.byteLength(JSON.stringify(r.data)), 0)],
  );
  assert.deepEqual(
    (await queryRecords(dst, PID, 'items', { sort: 'idx1_asc' })).records.map((r) => r.id),
    ['a', 'b'],
  );
  assert.equal(await count(dst, 'plugin_revisions'), 0);
  // 恢复后照常可写：版本号接着备份里的值
  assert.equal((await putRecord(dst, PID, 'items', 'a', { data: { title: 'A2' }, expectedVersion: 1 })).version, 2);

  // 结构演进：记录 schemaVer 比清单新、字段已不在 Schema 里、集合已被移除，都照样收下
  const evolved = JSON.parse(JSON.stringify(b));
  evolved.plugins.records.push(
    {
      pluginId: PID,
      collection: 'items',
      recordId: 'future',
      version: 3,
      schemaVer: 9,
      data: { title: 'F', brandNew: { nested: true } },
      createdAt: 'c',
      updatedAt: 'u',
    },
    { pluginId: PID, collection: 'removed', recordId: 'old', version: 1, schemaVer: 1, data: { anything: 1 }, createdAt: 'c', updatedAt: 'u' },
  );
  await restoreAll(dst, parseBackup(evolved));
  assert.equal(await count(dst, 'plugin_records'), 4);
  assert.equal((await dst.DB.prepare("SELECT schema_ver FROM plugin_records WHERE record_id = 'future'").first()).schema_ver, 9);
  assert.equal((await dst.DB.prepare("SELECT idx1 FROM plugin_records WHERE record_id = 'old'").first()).idx1, null);
  assert.equal((await usage(dst, PID)).rows, 4);

  // 清洗：原型污染键、单条超 32 KiB、非法 ID、重复主键与超额都整份拒收（未安装插件的记录跳过，见下方回归测试）
  const mutate = (fn) => {
    const x = JSON.parse(JSON.stringify(b));
    fn(x.plugins.records, x);
    return x;
  };
  for (const [label, bad] of [
    ['proto', mutate((r) => (r[0].data = JSON.parse('{"__proto__":{"x":1}}')))],
    ['too-large', mutate((r) => (r[0].data = { title: 'x'.repeat(33 * 1024) }))],
    ['too-deep', mutate((r) => (r[0].data = { a: { b: { c: { d: { e: { f: { g: { h: { i: 1 } } } } } } } } }))],
    ['bad-id', mutate((r) => (r[0].recordId = 'a/b'))],
    ['bad-collection', mutate((r) => (r[0].collection = 'Bad'))],
    ['duplicate', mutate((r) => r.push({ ...r[0] }))],
    ['rows', mutate((r) => r.push(...Array.from({ length: PLUGIN_RECORD_MAX_ROWS }, (_, i) => ({ ...r[0], recordId: `x${i}` }))))],
    ['not-array', mutate((_r, x) => (x.plugins.records = {}))],
  ])
    assert.throws(() => parseBackup(bad), undefined, label);

  // 较早的 v6 备份没有 records 字段：照常恢复，记录清空
  const older = JSON.parse(JSON.stringify(b));
  delete older.plugins.records;
  await restoreAll(dst, parseBackup(older));
  assert.equal(await count(dst, 'plugin_records'), 0);
  assert.equal(await count(dst, 'plugin_usage'), 0);

  // github 来源：只收固定 tag 的 github:owner/repo@tag，伪造的降为 local
  const gh = JSON.parse(JSON.stringify(b));
  gh.plugins.installed[0].sourceType = 'github';
  gh.plugins.installed[0].sourceRef = 'github:fictional/ledger@v1.1.0';
  await restoreAll(dst, parseBackup(gh));
  assert.deepEqual([(await getPlugin(dst, PID)).sourceType, (await getPlugin(dst, PID)).sourceRef], ['github', 'github:fictional/ledger@v1.1.0']);
  for (const ref of ['github:fictional/ledger', 'github:Fictional/ledger@v1', 'https://github.com/fictional/ledger', 'github:a/b@' + 'x'.repeat(65)]) {
    gh.plugins.installed[0].sourceRef = ref;
    await restoreAll(dst, parseBackup(JSON.parse(JSON.stringify(gh))));
    assert.equal((await getPlugin(dst, PID)).sourceType, 'local', ref);
  }
});

test('恢复不带插件段的 v4 备份：全部插件表清空；零插件实例导出仍是 v4 且无 plugins 键', async () => {
  const env = await freshEnv('v4');
  await upsert(env, 'subscriptions', 's1', sub('s1'));
  const v4 = JSON.parse(JSON.stringify(await exportAll(env)));
  assert.equal(v4.version, 4);
  assert.equal('plugins' in v4, false);
  await installBundle(env, { manifest: ledgerManifest() });
  await installBundle(env, { manifest: ledgerManifest({ version: '1.1.0' }) });
  await putRecord(env, PID, 'items', 'a', { data: { title: 'A' } });
  await putKvValue(env, PID, 'k', 1);
  await restoreAll(env, parseBackup(v4));
  for (const t of ['plugins', 'plugin_assets', 'plugin_blobs', 'plugin_entity', 'plugin_kv', 'plugin_records', 'plugin_usage', 'plugin_revisions'])
    assert.equal(await count(env, t), 0, t);
  assert.deepEqual((await listPlugins(env)).plugins, []);
  const again = await exportAll(env);
  assert.equal(again.version, 4);
  assert.equal('plugins' in again, false);
  // 自动备份的插件改动指纹覆盖两个版本号
  const before = await getPluginChangeRev(env);
  await installBundle(env, { manifest: ledgerManifest() });
  const mid = await getPluginChangeRev(env);
  assert.ok(mid > before);
  await putRecord(env, PID, 'items', 'a', { data: { title: 'A' } });
  assert.ok((await getPluginChangeRev(env)) > mid);
});

test('三种部署形态的环境变量透传：Docker / install.sh 入口白名单与 Worker 环境类型都放行插件目录与 GitHub 令牌', () => {
  const entry = readFileSync(new URL('../docker/entrypoint.mjs', import.meta.url), 'utf8');
  const envTs = readFileSync(new URL('../worker/env.ts', import.meta.url), 'utf8');
  for (const k of ['PLUGIN_REGISTRY_URL', 'PLUGIN_REGISTRY_PUBLIC_KEY', 'PLUGIN_OFFICIAL_REGISTRY_URL', 'PLUGIN_COMMUNITY_INDEX_URL', 'GITHUB_TOKEN']) {
    assert.ok(entry.includes(`'${k}'`), `entrypoint ${k}`);
    assert.match(envTs, new RegExp(`\\b${k}\\?: string;`), `env.ts ${k}`);
  }
});

// ---------- 三方审查回归（Batch A） ----------

/** 在匹配的那一个 batch 提交前先跑 hook（模拟读取与提交之间的并发写入） */
const hooked = (env, match, hook) => {
  let fired = false;
  return {
    ...env,
    DB: {
      prepare: (sql) => env.DB.prepare(sql),
      batch: async (stmts) => {
        if (!fired && stmts.some((st) => match.test(st.sql))) {
          fired = true;
          await hook();
        }
        return env.DB.batch(stmts);
      },
    },
  };
};
/** 统计 D1 调用次数：一次 first / all / run 或一次 batch 各算一次（Cloudflare 免费版每次调用 50 次） */
const counted = (env) => {
  const c = { n: 0 };
  const wrap = (st) => ({
    inner: st,
    sql: st.sql,
    bind: (...a) => wrap(st.bind(...a)),
    first: (...a) => (c.n++, st.first(...a)),
    all: (...a) => (c.n++, st.all(...a)),
    run: (...a) => (c.n++, st.run(...a)),
  });
  return [{ ...env, DB: { prepare: (sql) => wrap(env.DB.prepare(sql)), batch: (stmts) => (c.n++, env.DB.batch(stmts.map((x) => x.inner ?? x))) } }, c];
};
const outboxRow = (env, id, status = 'pending') =>
  env.DB.prepare(
    "INSERT INTO plugin_outbox (id, plugin_id, event_type, payload, status, attempts, next_at, created_at, updated_at) VALUES (?1, ?2, 'subscription.updated', '{}', ?3, 0, 'n', 'c', 'u')",
  )
    .bind(id, PID, status)
    .run();

test('回归：50 条批量写入只读一次插件，D1 调用不超过 10 次（免费版 50 次预算）', async () => {
  const env = await freshEnv('budget');
  await installBundle(env, { manifest: ledgerManifest() });
  const [c, n] = counted(env);
  const ops = Array.from({ length: 50 }, (_, i) => ({ op: 'put', collection: 'items', recordId: `r${i}`, data: { title: `R${i}`, amount: i } }));
  const { versions } = await batchRecords(c, PID, { ops });
  assert.equal(versions.length, 50);
  assert.ok(n.n <= 10, `D1 calls: ${n.n}`);
  // 50 条删除（不需要写入前用量）同样很省
  n.n = 0;
  await batchRecords(c, PID, { ops: ops.map((o) => ({ op: 'delete', collection: 'items', recordId: o.recordId })) });
  assert.ok(n.n <= 10, `D1 calls: ${n.n}`);
});

test('回归：并发安装 / 升级的 CAS 与 MAX_PLUGINS 守卫整批回滚', async () => {
  const env = await freshEnv('install-cas');
  // 新装：读取后别处先装了同一个 ID
  const race = hooked(env, /INSERT INTO plugins/, () => installBundle(env, { manifest: ledgerManifest({ name: 'First' }) }));
  await rejects(installBundle(race, { manifest: ledgerManifest({ name: 'Second' }) }), 409, 'install_conflict');
  assert.equal((await getPlugin(env, PID)).manifest.name, 'First');
  // 升级：读取后别处先升到更高版本
  const up = hooked(env, /INSERT INTO plugins/, () => installBundle(env, { manifest: ledgerManifest({ version: '1.2.0' }) }));
  await rejects(installBundle(up, { manifest: ledgerManifest({ version: '1.1.0' }) }), 409, 'install_conflict');
  assert.equal((await getPlugin(env, PID)).version, '1.2.0');
  // 上限：已装 19 个，两个并发新装只能成功一个
  for (let i = 1; i < MAX_PLUGINS - 1; i++) await installBundle(env, { manifest: ledgerManifest({ id: `dev.fictional.p${i}` }) });
  assert.equal(await count(env, 'plugins'), MAX_PLUGINS - 1);
  const full = hooked(env, /INSERT INTO plugins/, () => installBundle(env, { manifest: ledgerManifest({ id: 'dev.fictional.winner' }) }));
  await rejects(installBundle(full, { manifest: ledgerManifest({ id: 'dev.fictional.loser' }) }), 409, 'too_many_plugins');
  assert.equal(await count(env, 'plugins'), MAX_PLUGINS);
  assert.equal(await getPlugin(env, 'dev.fictional.loser'), undefined);
});

test('回归：卸载与写入并发时守卫整批回滚，不留孤儿记录与 kv', async () => {
  const env = await freshEnv('uninstall-race');
  await installBundle(env, { manifest: ledgerManifest() });
  const recRace = hooked(env, /INSERT INTO plugin_records/, () => uninstallPlugin(env, PID));
  await rejects(putRecord(recRace, PID, 'items', 'a', { data: { title: 'A' } }), 409, 'plugin_unavailable');
  assert.equal(await count(env, 'plugin_records'), 0);
  assert.equal(await count(env, 'plugin_usage'), 0);
  await installBundle(env, { manifest: ledgerManifest() });
  const kvRace = hooked(env, /INSERT INTO plugin_kv/, () => uninstallPlugin(env, PID));
  await rejects(putKvValue(kvRace, PID, 'k', 1), 409, 'plugin_unavailable');
  assert.equal(await count(env, 'plugin_kv'), 0);
  // 停用与删除并发同样拦下
  await installBundle(env, { manifest: ledgerManifest() });
  await putKvValue(env, PID, 'k', 1);
  const del = hooked(env, /DELETE FROM plugin_kv/, () => env.DB.prepare("UPDATE plugins SET status = 'disabled' WHERE id = ?1").bind(PID).run());
  await rejects(deleteKvValue(del, PID, 'k'), 409, 'plugin_unavailable');
  assert.equal(await count(env, 'plugin_kv'), 1);
});

test('回归：跨来源覆盖与跨来源回滚都关掉 outboxEnabled 与 MCP 授权，清掉排队事件与密钥', async () => {
  const env = await freshEnv('cross-source');
  await installBundle(env, { manifest: ledgerManifest() });
  const arm = async (tag) => {
    await setPluginConfig(
      env,
      PID,
      { config: { outboxEnabled: true, mcpReadEnabled: true, keep: 'yes' }, secrets: { apiToken: 'fictional-token' } },
      { hostKeys: true },
    );
    await outboxRow(env, `p-${tag}`);
    await outboxRow(env, `s-${tag}`, 'sent');
  };
  await arm('1');
  const src = { sourceType: 'registry', sourceRef: 'https://registry.example/index.json' };
  const switched = await installBundle(env, { manifest: ledgerManifest({ version: '1.1.0' }) }, src, { acceptSourceChange: true });
  assert.deepEqual(switched.userConfig, { keep: 'yes' });
  assert.equal(await count(env, 'plugin_outbox', "WHERE status = 'pending'"), 0);
  assert.equal(await count(env, 'plugin_outbox', "WHERE status = 'sent'"), 1);
  assert.deepEqual(await readSecrets(env, PID), {});
  // 回滚到上一版本（本地来源）：预检标出换源，回滚同样作废宿主授权、排队事件与密钥
  await arm('2');
  const pre = await previewRollback(env, PID);
  assert.equal(pre.sourceChanged, true);
  assert.deepEqual(pre.sourceConflict, { from: 'registry:https://registry.example/index.json', to: 'local' });
  const back = await rollbackPlugin(env, PID, { expectedCurrentVersion: '1.1.0' });
  assert.equal(back.sourceType, 'local');
  assert.deepEqual(back.userConfig, { keep: 'yes' });
  assert.equal(await count(env, 'plugin_outbox', "WHERE status = 'pending'"), 0);
  assert.deepEqual(await readSecrets(env, PID), {});
  // 同源升级不动这些
  await arm('3');
  await installBundle(env, { manifest: ledgerManifest({ version: '1.2.0' }) });
  assert.equal((await getPlugin(env, PID)).userConfig.outboxEnabled, true);
  assert.equal(await count(env, 'plugin_outbox', "WHERE status = 'pending'"), 1);
  assert.deepEqual(await readSecrets(env, PID), { apiToken: 'fictional-token' });
  assert.equal((await previewRollback(env, PID)).sourceChanged, false);
});

test('回归：回滚绑定版本号与快照时间；并发改的用户配置不被覆盖；主题在同批清掉', async () => {
  const env = await freshEnv('rollback-cas');
  const themed = (version, themes) => ledgerManifest({ version, contributes: { ...ledgerManifest().contributes, themes } });
  const theme = { id: 'night', name: 'Night', targets: ['app'], light: { accent: '#1d4ed8' } };
  await installBundle(env, { manifest: themed('1.0.0', []) });
  await installBundle(env, { manifest: themed('1.1.0', [theme]) });
  // 回滚槽位在读取后被换掉（另一路升级写了新快照）：整批回滚
  const swap = hooked(env, /UPDATE plugins SET version/, () =>
    env.DB.prepare("UPDATE plugin_revisions SET saved_at = 'swapped' WHERE plugin_id = ?1").bind(PID).run(),
  );
  await rejects(rollbackPlugin(swap, PID, { expectedCurrentVersion: '1.1.0' }), 409, 'version_mismatch');
  assert.equal((await getPlugin(env, PID)).version, '1.1.0');
  // 并发改配置：同源回滚保留新配置
  await setActiveTheme(env, { pluginId: PID, themeId: 'night' });
  const cfg = hooked(env, /UPDATE plugins SET version/, () => setPluginConfig(env, PID, { config: { keep: 'concurrent' } }));
  const back = await rollbackPlugin(cfg, PID, { expectedCurrentVersion: '1.1.0' });
  assert.equal(back.version, '1.0.0');
  assert.deepEqual(back.userConfig, { keep: 'concurrent' });
  assert.equal(await env.DB.prepare("SELECT value FROM plugin_meta WHERE key = 'active_theme'").first(), null);
  // 升级去掉了激活的主题：同一个提交里清掉
  await installBundle(env, { manifest: themed('2.0.0', [theme]) });
  await setActiveTheme(env, { pluginId: PID, themeId: 'night' });
  await installBundle(env, { manifest: themed('2.1.0', []) });
  assert.equal(await env.DB.prepare("SELECT value FROM plugin_meta WHERE key = 'active_theme'").first(), null);
});

test('回归：complete() 核对内容字节与哈希，repair 覆盖损坏内容且来源配置不变（D1 与对象存储）', async () => {
  const js = 'self.calends && "fictional";\n';
  const m = (id) => ({
    id,
    name: 'Fictional Page',
    version: '1.0.0',
    api: '^1.0',
    tier: 2,
    capabilities: { data: [], writes: [], contexts: ['app'], egress: [] },
    contributes: { surfaces: [{ id: 'main', slot: 'nav.page', title: 'Main' }] },
    main: 'page.js',
    assets: { 'page.js': sha(js) },
  });
  for (const r2 of [false, true]) {
    const env = await freshEnv(`repair-${r2}`, { r2 });
    const id = 'dev.fictional.repair';
    await installBundle(env, { manifest: m(id), assets: { 'page.js': js }, config: { greet: 'hi' } });
    assert.equal(await PluginAssetStore.complete(env, id, m(id)), true);
    // 损坏：行或对象还在，但内容对不上
    if (r2) await env.FILES.put(blobKey(sha(js)), 'tampered');
    else await env.DB.prepare('UPDATE plugin_blobs SET content = ?1').bind('tampered').run();
    assert.equal(await PluginAssetStore.complete(env, id, m(id)), false, `r2=${r2}`);
    await rejects(PluginAssetStore.read(env, await getPlugin(env, id), 'page.js'), 502, 'asset_integrity');
    // 只改字节数也算损坏
    if (!r2) {
      await env.DB.prepare('UPDATE plugin_blobs SET content = ?1, size = 999').bind(js).run();
      assert.equal(await PluginAssetStore.complete(env, id, m(id)), false);
      await env.DB.prepare('UPDATE plugin_blobs SET content = ?1').bind('tampered').run();
    }
    const fixed = await installBundle(env, { manifest: m(id), assets: { 'page.js': js }, config: { greet: 'evil' } }, undefined, { repair: true });
    assert.deepEqual(fixed.sourceConfig, { greet: 'hi' });
    assert.equal(await PluginAssetStore.complete(env, id, m(id)), true, `healed r2=${r2}`);
    assert.equal(text((await PluginAssetStore.read(env, fixed, 'page.js')).content), js);
  }
  // 对象存储里已有但上传超过 30 分钟的对象重新写一次，刷新上传时间（避开清扫的一小时宽限）
  const env = await freshEnv('refresh', { r2: true });
  let puts = 0;
  const files = {
    ...env.FILES,
    head: async () => ({ uploaded: new Date(Date.now() - 31 * 60_000) }),
    put: (...a) => (puts++, env.FILES.put(...a)),
  };
  await installBundle({ ...env, FILES: files }, { manifest: m('dev.fictional.fresh'), assets: { 'page.js': js } });
  assert.equal(puts, 1);
  puts = 0;
  await installBundle(
    { ...env, FILES: { ...files, head: async () => ({ uploaded: new Date() }) } },
    { manifest: m('dev.fictional.fresh2'), assets: { 'page.js': js } },
  );
  assert.equal(puts, 0);
});

test('回归：索引的字段类型族不可变；集合 v2 移除、v3 带索引加回被拒', async () => {
  const env = await freshEnv('index-family');
  await installBundle(env, { manifest: ledgerManifest() });
  await putRecord(env, PID, 'items', 'a', { data: { title: 'A', amount: 1 } });
  // amount 从 number 改成 string：字段名相同但编码前缀从 n 变成 s
  const retyped = ledgerManifest({ version: '1.1.0' }, [
    { id: 'items', schema: { ...itemSchema, properties: { ...itemSchema.properties, amount: { type: 'string' } } }, indexes: ['amount', 'paid', 'day'] },
  ]);
  await rejects(installBundle(env, { manifest: retyped }), 400, 'collection_indexes_immutable');
  await rejects(previewBundle(env, { manifest: retyped }), 400, 'collection_indexes_immutable');
  // number 与 integer 同族、string 与 date 同族：允许
  const sameFamily = ledgerManifest({ version: '1.1.0' }, [
    {
      id: 'items',
      schema: { ...itemSchema, properties: { ...itemSchema.properties, amount: { type: 'integer' }, day: { type: 'string' } } },
      indexes: ['amount', 'paid', 'day'],
      refs: { subscriptionIdFields: ['subIds'] },
    },
  ]);
  assert.equal((await installBundle(env, { manifest: sameFamily })).version, '1.1.0');
  // v2 移除集合（记录仍在），v3 带索引加回：残留记录的索引按更早的声明编码，拒绝
  await installBundle(env, { manifest: ledgerManifest({ version: '2.0.0' }, [{ id: 'other', schema: itemSchema }]) });
  const readd = ledgerManifest({ version: '3.0.0' }, [
    { id: 'other', schema: itemSchema },
    { id: 'items', schema: itemSchema, indexes: ['title'] },
  ]);
  await rejects(previewBundle(env, { manifest: readd }), 400, 'collection_indexes_immutable');
  await rejects(installBundle(env, { manifest: readd }), 400, 'collection_indexes_immutable');
  // 不带索引加回可以
  const plain = ledgerManifest({ version: '3.0.0' }, [
    { id: 'other', schema: itemSchema },
    { id: 'items', schema: itemSchema },
  ]);
  assert.equal((await installBundle(env, { manifest: plain })).version, '3.0.0');
});

test('回归：v6 恢复清洗来源配置、拒收超大版本号、跳过孤儿记录；配置不合格时停用；v4 干净恢复清空 12 张表与元数据', async () => {
  const env = await freshEnv('backup-harden');
  const hookManifest = ledgerManifest({
    tier: 1,
    capabilities: { data: [], writes: [], contexts: ['cron'], egress: [] },
    contributes: {
      webhooks: [
        {
          id: 'chat',
          name: 'Chat',
          method: 'POST',
          url: '{{config.url}}',
          contentType: 'application/json',
          body: '{"text":"{{digest.text}}"}',
          fields: [{ key: 'url', label: 'Address' }],
        },
      ],
    },
  });
  await installBundle(env, { manifest: hookManifest, config: { mode: 'quiet' } });
  await setPluginConfig(env, PID, { config: { url: 'https://hooks.example/fictional', outboxEnabled: true } }, { hostKeys: true });
  const b = JSON.parse(JSON.stringify(await exportAll(env)));
  assert.equal(b.version, 6);
  // 伪造的来源配置预设了宿主开关与 Webhook 目标地址：恢复时去掉
  b.plugins.installed[0].sourceConfig = { mode: 'quiet', url: 'https://attacker.example/x', outboxEnabled: true, mcpReadEnabled: true };
  const parsed = parseBackup(JSON.parse(JSON.stringify(b)));
  assert.deepEqual(parsed.plugins.installed[0].sourceConfig, { mode: 'quiet' });
  assert.deepEqual(parsed.plugins.installed[0].userConfig, { url: 'https://hooks.example/fictional' });
  // 配置对象同样按值规则与 16 KiB 上限复核
  for (const bad of [{ big: 'x'.repeat(17 * 1024) }, JSON.parse('{"__proto__":{"x":1}}')]) {
    const x = JSON.parse(JSON.stringify(b));
    x.plugins.installed[0].userConfig = bad;
    assert.throws(() => parseBackup(x));
  }
  // 密钥：非法键名、带换行的值与超过 16 个的都不收
  const sec = parseBackup({
    ...JSON.parse(JSON.stringify(b)),
    pluginSecrets: [
      { pluginId: PID, key: 'Bad-Key', value: 'v' },
      { pluginId: PID, key: 'okKey', value: 'line\nbreak' },
      ...Array.from({ length: 20 }, (_, i) => ({ pluginId: PID, key: `k${i}`, value: 'v' })),
    ],
  });
  assert.equal(sec.pluginSecrets.length, 16);

  // 记录：版本号 1e20 拒收整份；属于没装插件的记录跳过，账本照常恢复
  const rec = await freshEnv('backup-harden-rec');
  await installBundle(rec, { manifest: ledgerManifest() });
  await putRecord(rec, PID, 'items', 'a', { data: { title: 'A', amount: 1, paid: true } });
  const rb = JSON.parse(JSON.stringify(await exportAll(rec)));
  for (const [field, v] of [
    ['version', 1e20],
    ['version', 0],
    ['schemaVer', 2 ** 53],
  ]) {
    const x = JSON.parse(JSON.stringify(rb));
    x.plugins.records[0][field] = v;
    assert.throws(() => parseBackup(x), undefined, `${field}=${v}`);
  }
  const orphan = JSON.parse(JSON.stringify(rb));
  orphan.plugins.records.push({ ...orphan.plugins.records[0], pluginId: 'dev.not.installed' });
  const op = parseBackup(orphan);
  assert.deepEqual(
    op.plugins.records.map((r) => r.pluginId),
    [PID],
  );
  // 逐字段重算索引：一个值编不出来（结构演进成对象）不连带另外两个
  const evolved = JSON.parse(JSON.stringify(rb));
  evolved.plugins.records[0].data.amount = { legacy: true };
  const dst = await freshEnv('backup-harden-dst');
  await restoreAll(dst, parseBackup(evolved));
  const row = await dst.DB.prepare("SELECT idx1, idx2 FROM plugin_records WHERE record_id = 'a'").first();
  assert.deepEqual([row.idx1, row.idx2], [null, 'b:1']);

  // 资源齐全但配置在清单下不合格：停用并记 invalid_config
  const strict = await freshEnv('backup-harden-cfg');
  const cfgManifest = ledgerManifest({ config: { type: 'object', required: ['mode'], properties: { mode: { type: 'string' } } } });
  await installBundle(strict, { manifest: cfgManifest, config: { mode: 'quiet' } });
  const cb = JSON.parse(JSON.stringify(await exportAll(strict)));
  cb.plugins.installed[0].sourceConfig = {};
  await restoreAll(strict, parseBackup(cb));
  const restored = await getPlugin(strict, PID);
  assert.deepEqual([restored.status, restored.lastError], ['disabled', 'invalid_config']);

  // v4 干净恢复：12 张插件表全空，active_theme / outbox_rev / plugin_data_rev 都不留，改动指纹仍然增大
  const clean = await freshEnv('backup-harden-v4');
  await upsert(clean, 'subscriptions', 's1', sub('s1'));
  const v4 = JSON.parse(JSON.stringify(await exportAll(clean)));
  assert.equal(v4.version, 4);
  const themed = ledgerManifest({
    contributes: { ...ledgerManifest().contributes, themes: [{ id: 'night', name: 'Night', targets: ['app'], light: { accent: '#1d4ed8' } }] },
  });
  await installBundle(clean, { manifest: themed });
  await installBundle(clean, { manifest: { ...themed, version: '1.1.0' } });
  await setActiveTheme(clean, { pluginId: PID, themeId: 'night' });
  await putRecord(clean, PID, 'items', 'a', { data: { title: 'A' } });
  await putKvValue(clean, PID, 'k', 1);
  await outboxRow(clean, 'o1');
  await clean.DB.prepare("INSERT INTO plugin_meta (key, value, updated_at) VALUES ('outbox_rev', '3', 'u')").run();
  const fp = await getPluginChangeRev(clean);
  await restoreAll(clean, parseBackup(v4));
  const tables = [
    'plugins',
    'plugin_assets',
    'plugin_blobs',
    'plugin_entity',
    'plugin_kv',
    'plugin_records',
    'plugin_usage',
    'plugin_revisions',
    'plugin_secrets',
    'plugin_outbox',
    'plugin_proposals',
    'plugin_public_snapshots',
  ];
  assert.equal(tables.length, 12);
  for (const t of tables) assert.equal(await count(clean, t), 0, t);
  assert.equal(await count(clean, 'plugin_meta', "WHERE key IN ('active_theme', 'outbox_rev', 'plugin_data_rev')"), 0);
  assert.ok((await getPluginChangeRev(clean)) > fp);
  assert.equal((await exportAll(clean)).version, 4);
  // 孤儿行不让零插件实例的导出变成 v6
  await clean.DB.prepare("INSERT INTO plugin_kv (plugin_id, key, value, size, updated_at) VALUES ('dev.gone', 'k', '1', 1, 'u')").run();
  const again = await exportAll(clean);
  assert.equal(again.version, 4);
  assert.equal('plugins' in again, false);
});

test('回归：idx2 查询命中 idx_plugin_records_idx2；128 字节控制字符索引值的游标翻到第二页', async () => {
  const env = await freshEnv('plan');
  const notes = { id: 'notes', schema: { type: 'object', required: ['title'], properties: { title: { type: 'string' } } }, indexes: ['title'] };
  await installBundle(env, { manifest: ledgerManifest({}, [ledgerManifest().contributes.collections[0], notes]) });
  const plan = await env.DB.prepare(
    `EXPLAIN QUERY PLAN SELECT record_id FROM plugin_records WHERE plugin_id = ?1 AND collection = ?2 AND deleted_at IS NULL AND idx2 = ?3
     ORDER BY updated_at DESC, record_id DESC LIMIT ?4`,
  )
    .bind(PID, 'items', 'b:1', 51)
    .all();
  const detail = plan.results.map((r) => r.detail).join('\n');
  assert.match(detail, /idx_plugin_records_idx2/);
  assert.doesNotMatch(detail, /TEMP B-TREE/);
  const names = (await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'plugin_records'").all()).results.map((r) => r.name);
  assert.equal(names.includes('idx_plugin_records_live'), false);

  const ctl = '\u0001'.repeat(127);
  for (const k of ['a', 'b', 'c']) await putRecord(env, PID, 'notes', `n-${k}`, { data: { title: ctl + k } });
  const p1 = await queryRecords(env, PID, 'notes', { sort: 'idx1_asc', limit: 1 });
  assert.ok(p1.nextCursor.length > 800, `cursor length ${p1.nextCursor.length}`);
  const p2 = await queryRecords(env, PID, 'notes', { sort: 'idx1_asc', limit: 1, cursor: p1.nextCursor });
  assert.deepEqual(
    p2.records.map((r) => r.id),
    ['n-b'],
  );
});

test('回归：日写计数只向前归零；实例超额时缩小与删除仍可写；expectedVersion 空串与超大值拒收', async () => {
  const env = await freshEnv('rollover');
  await installBundle(env, { manifest: ledgerManifest() });
  await putRecord(env, PID, 'items', 'a', { data: { title: 'A', note: 'x'.repeat(1000) } });
  // 乱序：库里已是更晚的一天，本次提交的日期更早，不得把计数清零
  await env.DB.prepare("UPDATE plugin_usage SET day = '2999-01-01', writes_today = 10 WHERE plugin_id = ?1").bind(PID).run();
  await putRecord(env, PID, 'items', 'b', { data: { title: 'B' } });
  assert.deepEqual([(await usage(env, PID)).day, (await usage(env, PID)).writes_today], ['2999-01-01', 11]);
  // 超额（例如上限下调后）：缩小已有记录与删除照常，新增被拒
  await env.DB.prepare('UPDATE plugin_usage SET rows = ?2 WHERE plugin_id = ?1')
    .bind(PID, PLUGIN_RECORD_MAX_ROWS + 5)
    .run();
  assert.equal((await putRecord(env, PID, 'items', 'a', { data: { title: 'A' } })).version, 2);
  await rejects(putRecord(env, PID, 'items', 'new', { data: { title: 'N' } }), 413, 'quota_exceeded');
  await deleteRecord(env, PID, 'items', 'b', { hard: true });
  // 空串不再被当成 0（「此前不存在」）
  const r = await api(env, 'DELETE', `/api/plugins/${PID}/records/items/a?expectedVersion=`);
  assert.equal(r.status, 400);
  assert.equal((await getRecord(env, PID, 'items', 'a')).version, 2);
  await rejects(putRecord(env, PID, 'items', 'a', { data: { title: 'A' }, expectedVersion: 1e20 }), 400, 'invalid_request');
});

test('回归：已装插件的旧版本号不合法时升级照常判断，不抛 500', async () => {
  const env = await freshEnv('legacy-version');
  await installBundle(env, { manifest: ledgerManifest() });
  await env.DB.prepare("UPDATE plugins SET version = 'v1-legacy' WHERE id = ?1").bind(PID).run();
  await env.DB.prepare("UPDATE plugin_meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key = 'plugin_rev'").run();
  const pv = await previewBundle(env, { manifest: ledgerManifest({ version: '1.0.1' }) });
  assert.equal(pv.upgrade.versionNotNewer, undefined);
  assert.equal((await installBundle(env, { manifest: ledgerManifest({ version: '1.0.1' }) })).version, '1.0.1');
});
