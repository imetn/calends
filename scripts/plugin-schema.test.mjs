// 插件表按需建：不用插件的库一张插件表都没有；首次安装与恢复在同一个事务里建表，失败、并发都不留半套；
// 以及评审里复现的三个并发 / 上限问题的回归。全部虚构数据。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerHooks } from 'node:module';
import { after, before, test } from 'node:test';
import { openD1 } from '../docker/d1.mjs';
import { openR2 } from '../docker/r2.mjs';
import { flatten, setLocale } from '../shared/i18n.ts';
import core from '../shared/locales/en/core.json' with { type: 'json' };
import server from '../shared/locales/en/server.json' with { type: 'json' };
import { exportAll, parseBackup, restoreAll } from '../worker/backup.ts';
import { ensureMigrated } from '../worker/migrate.ts';
import { PLUGIN_MIGRATIONS } from '../worker/migrations.gen.ts';
import { exportPluginSecrets } from '../worker/plugins/backup.ts';
import { pluginMcpTools } from '../worker/plugins/mcp.ts';
import { retryOutbox } from '../worker/plugins/outbox.ts';
import { readPublicPlugins } from '../worker/plugins/public.ts';
import { writeMetaJson } from '../worker/plugins/registry.ts';
import { pluginRoutes } from '../worker/plugins/routes.ts';
import { getPluginRev, upgradePluginSchema } from '../worker/plugins/schema.ts';
import {
  PluginAssetStore,
  SECRET_MAX,
  getActiveTheme,
  getPlugin,
  installBundle,
  isEntityConflict,
  listPlugins,
  pluginsDormant,
  prepareEntityWrites,
  previewBundle,
  readEntities,
  readSecrets,
  rollbackPlugin,
  setActiveTheme,
  setPluginConfig,
  setPluginEnabled,
  sweepPluginOrphans,
  uninstallPlugin,
} from '../worker/plugins/store.ts';
import { pluginChannels } from '../worker/plugins/webhook.ts';
import { getRev, loadState, putKv, upsert } from '../worker/store.ts';

const hook = registerHooks({
  load(url, ctx, next) {
    if (url.endsWith('.json') && !ctx.importAttributes?.type)
      return { format: 'module', source: `export default ${readFileSync(new URL(url), 'utf8')}`, shortCircuit: true };
    return next(url, ctx);
  },
});
const { default: worker } = await import('../worker/index.ts');
hook.deregister();

const dirs = [];
const freshEnv = async (name, { r2 = false } = {}) => {
  const d = mkdtempSync(join(tmpdir(), `calends-schema-${name}-`));
  dirs.push(d);
  const env = { DB: openD1(join(d, 'test.sqlite')), ...(r2 ? { FILES: openR2(join(d, 'r2')) } : {}) };
  await ensureMigrated(env);
  return env;
};
before(() => setLocale('en', [flatten('core', core), flatten('server', server)]));
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const sha = (s) => createHash('sha256').update(s).digest('hex');
const js = 'self.calends && "fictional";\n';
const manifest = (patch = {}) => ({
  id: 'dev.fictional.page',
  name: 'Fictional Page',
  version: '1.0.0',
  api: '^1.0',
  tier: 2,
  capabilities: { data: [], writes: ['plugin:kv'], contexts: ['app'], egress: [] },
  contributes: { surfaces: [{ id: 'main', slot: 'nav.page', title: 'Main' }] },
  main: 'page.js',
  assets: { 'page.js': sha(js) },
  ...patch,
});
const bundle = (patch) => ({ manifest: manifest(patch), assets: { 'page.js': js } });
const sub = (id) => ({
  id,
  name: `Fictional ${id}`,
  category: 'Software',
  tags: [],
  price: 9,
  currency: 'USD',
  cycle: { unit: 'month', every: 1 },
  start: '2026-01-01',
  status: 'active',
});
/** 库里的插件表、索引与 plugins:* 键（排除市场缓存等运行时键时由调用方过滤） */
const traces = async (env) => {
  const objects = (await env.DB.prepare("SELECT name FROM sqlite_master WHERE name LIKE '%plugin%' ORDER BY name").all()).results;
  const keys = (await env.DB.prepare("SELECT key FROM kv WHERE key LIKE 'plugins:%' ORDER BY key").all()).results;
  return [...objects.map((r) => r.name), ...keys.map((r) => r.key)];
};
const tables = async (env) =>
  (await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'plugin%' ORDER BY name").all()).results.map((r) => r.name);
/** 在匹配的那一个 batch 提交前先跑 hook */
const hooked = (env, match, hook) => {
  let fired = false;
  return {
    ...env,
    DB: {
      prepare: (sql) => env.DB.prepare(sql),
      batch: async (stmts) => {
        if (!fired && stmts.some((st) => match.test(st.sql))) {
          fired = true;
          await hook(stmts);
        }
        return env.DB.batch(stmts);
      },
    },
  };
};
const rejects = (p, status, code) =>
  assert.rejects(p, (e) => {
    assert.deepEqual([e.status, e.code], [status, code], e.message);
    return true;
  });

test('不用插件：读写账本、每个插件接口、备份、恢复、定时任务之后仍没有任何插件表、索引与键', async () => {
  const env = await freshEnv('zero', { r2: true });
  await upsert(env, 'subscriptions', 's1', sub('s1'));
  assert.deepEqual(await listPlugins(env), { rev: 0, plugins: [] });
  assert.equal(await pluginsDormant(env), true);
  assert.deepEqual(await readPublicPlugins(env), { cards: [] });
  assert.deepEqual(await pluginChannels(env), []);
  assert.deepEqual(await pluginMcpTools(env, { client: 'mcp', scope: 'write' }), []);
  assert.deepEqual(await exportPluginSecrets(env), []);
  assert.deepEqual(await readEntities(env, 'subscription', 's1'), {});
  assert.equal(await sweepPluginOrphans(env), 0);
  assert.equal(await setActiveTheme(env, null), undefined);
  assert.equal((await previewBundle(env, bundle())).manifest.id, 'dev.fictional.page');

  // 每个登录后的插件接口都给正常的 4xx / 200，绝不因为缺表抛 500
  const id = 'dev.fictional.page';
  const ticket = '00000000-0000-4000-8000-000000000000';
  const call = async (method, path, body) => {
    const full = `/api/plugins${path}`;
    const res = await pluginRoutes(
      new Request(`https://ledger.example${full}`, {
        method,
        ...(body ? { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } } : {}),
      }),
      env,
      full.split('?')[0],
    );
    return res.status;
  };
  for (const [method, path, body, want] of [
    ['GET', '', undefined, 200],
    ['GET', '/rev', undefined, 200],
    ['GET', '/catalog', undefined, 200],
    ['PUT', '/active-theme', { pluginId: null }, 200],
    ['PUT', '/active-theme', { pluginId: id, themeId: 'x' }, 404],
    ['GET', '/entity/subscription/s1', undefined, 200],
    ['PUT', '/entity/subscription/s1', { pluginEntities: {} }, 200],
    ['PUT', '/entity/subscription/s1', { pluginEntities: { [id]: { data: { a: {} } } } }, 400],
    ['GET', `/proposals/${ticket}`, undefined, 404],
    ['POST', `/proposals/${ticket}/confirm`, undefined, 404],
    ['POST', `/proposals/${ticket}/reject`, undefined, 200],
    ['DELETE', `/${id}`, undefined, 404],
    ['GET', `/${id}/rollback/preview`, undefined, 404],
    ['POST', `/${id}/rollback`, { expectedCurrentVersion: '1.0.0' }, 404],
    ['GET', `/${id}/refs?collections=a`, undefined, 404],
    ['GET', `/${id}/records/items`, undefined, 404],
    ['PUT', `/${id}/records/items/a`, { data: {} }, 404],
    ['POST', `/${id}/records/batch`, { ops: [{ op: 'put', collection: 'items', recordId: 'a', data: {} }] }, 404],
    ['PUT', `/${id}/enabled`, { enabled: true }, 404],
    ['PUT', `/${id}/config`, { config: {}, secrets: { token: 'fictional' } }, 404],
    ['GET', `/${id}/assets/page.js`, undefined, 404],
    ['GET', `/${id}/kv`, undefined, 404],
    ['PUT', `/${id}/kv/k`, { value: 1 }, 404],
    ['DELETE', `/${id}/kv/k`, undefined, 404],
    ['PUT', `/${id}/public-snapshot`, { cardId: 'c' }, 404],
    ['POST', `/${id}/proposals`, { action: 'update_subscription', args: {} }, 403],
    ['POST', `/${id}/fx/rollback`, undefined, 200],
    ['GET', `/${id}/outbox`, undefined, 404],
    ['PUT', `/${id}/mcp`, { readEnabled: true }, 404],
    ['POST', `/${id}/webhook/test`, {}, 404],
  ])
    assert.equal(await call(method, path, body), want, `${method} ${path}`);

  // 导出仍是 v4；恢复不带插件的备份不建表、不把库标成「装过插件」
  const b = JSON.parse(JSON.stringify(await exportAll(env)));
  assert.equal(b.version, 4);
  assert.equal('plugins' in b, false);
  await restoreAll(env, parseBackup(b));
  assert.equal(await getPluginRev(env), 0);

  const jobs = [];
  // 定时任务：一条 SQL 也不碰插件表，插件相关步骤没有报错
  const touched = [];
  const watched = {
    ...env,
    DB: {
      batch: (st) => env.DB.batch(st),
      prepare: (sql) => {
        if (/\b(FROM|INTO|UPDATE|TABLE)\s+plugin/i.test(sql)) touched.push(sql);
        return env.DB.prepare(sql);
      },
    },
  };
  const errors = [];
  const realError = console.error;
  console.error = (...a) => errors.push(a.map(String).join(' '));
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error('offline');
  };
  try {
    await worker.scheduled({ scheduledTime: Date.parse('2026-06-15T05:00:00Z'), cron: '0 * * * *' }, watched, { waitUntil: (p) => jobs.push(p) });
    await Promise.allSettled(jobs);
  } finally {
    globalThis.fetch = realFetch;
    console.error = realError;
  }
  assert.deepEqual(touched, []);
  assert.deepEqual(
    errors.filter((e) => /plugin|no such table/i.test(e)),
    [],
  );
  assert.deepEqual(await traces(env), []);

  // 市场缓存存核心 kv：逛过市场也不建表，不算装过插件
  await writeMetaJson(env, 'community_index', { cachedAt: 'x' });
  assert.deepEqual(await traces(env), ['plugins:community_index']);
  assert.equal(await pluginsDormant(env), true);
});

test('首次安装：同一个事务里建 7 张表；中途失败什么都不留；不动账本 rev', async () => {
  const env = await freshEnv('first');
  const rev = await getRev(env);
  const failing = hooked(env, /INSERT INTO plugins/, (stmts) => void stmts.push(env.DB.prepare('INSERT INTO no_such_table VALUES (1)')));
  await assert.rejects(installBundle(failing, bundle()), /no_such_table/);
  assert.deepEqual(await traces(env), []);
  assert.equal((await installBundle(env, bundle())).status, 'enabled');
  assert.deepEqual(await tables(env), [
    'plugin_blobs',
    'plugin_data',
    'plugin_outbox',
    'plugin_proposals',
    'plugin_public_snapshots',
    'plugin_secrets',
    'plugins',
  ]);
  assert.ok((await getPluginRev(env)) > 0);
  assert.equal(await getRev(env), rev);
  // 全部卸载：数据清掉，表留着，再装照常
  await uninstallPlugin(env, 'dev.fictional.page');
  assert.equal((await tables(env)).length, 7);
  assert.equal(await pluginsDormant(env), false);
  assert.equal((await installBundle(env, bundle())).status, 'enabled');
});

test('首次安装并发：不同插件都装上；同一插件后到的按已安装处理', async () => {
  const env = await freshEnv('race');
  const other = { ...bundle({ id: 'dev.fictional.other', name: 'Fictional Other' }) };
  const race = hooked(env, /CREATE TABLE plugins/, () => installBundle(env, other));
  assert.equal((await installBundle(race, bundle())).id, 'dev.fictional.page');
  assert.deepEqual((await listPlugins(env)).plugins.map((p) => p.id).sort(), ['dev.fictional.other', 'dev.fictional.page']);

  const same = await freshEnv('race-same');
  const dup = hooked(same, /CREATE TABLE plugins/, () => installBundle(same, bundle({ name: 'First' })));
  await rejects(installBundle(dup, bundle({ name: 'Second' })), 409, 'version_not_newer');
  assert.equal((await getPlugin(same, 'dev.fictional.page')).manifest.name, 'First');
});

test('备份：带插件的备份恢复到从没装过插件的库（有无对象存储）；与首次安装并发时不丢、不混', async () => {
  const src = await freshEnv('backup-src');
  await upsert(src, 'subscriptions', 's1', sub('s1'));
  await installBundle(src, bundle());
  const v6 = JSON.parse(JSON.stringify(await exportAll(src)));
  assert.equal(v6.version, 6);
  for (const r2 of [false, true]) {
    const dst = await freshEnv(`backup-dst-${r2}`, { r2 });
    const out = await restoreAll(dst, parseBackup(JSON.parse(JSON.stringify(v6))));
    assert.deepEqual([out.pluginsRestored, out.pluginsMissingAssets], [1, 1]);
    assert.equal((await getPlugin(dst, 'dev.fictional.page')).status, 'missing_assets');
    assert.equal((await tables(dst)).length, 7);
    // 补装同一个包即恢复可用
    assert.equal((await installBundle(dst, bundle())).status, 'enabled');
    assert.equal(await PluginAssetStore.complete(dst, manifest()), true);
  }
  // 插件段是空的：等同没有插件，不建表
  const empty = await freshEnv('backup-empty');
  await restoreAll(empty, parseBackup({ ...v6, plugins: { installed: [], entities: [], kv: [], activeTheme: null } }));
  assert.deepEqual(await traces(empty), []);

  // 恢复 v4 途中别处首次安装：恢复后与备份一致，不留下新装的插件
  const v4 = { ...v6, version: 4 };
  delete v4.plugins;
  const env = await freshEnv('backup-race');
  const race = hooked(env, /DELETE FROM subscriptions/, () => installBundle(env, bundle()));
  await restoreAll(race, parseBackup(v4));
  assert.deepEqual((await listPlugins(env)).plugins, []);
  assert.equal((await loadState(env, false)).subscriptions.length, 1);
  // 导出途中别处首次安装：重新导出，不产出缺插件的备份
  const exp = await freshEnv('export-race');
  const during = hooked(exp, /SELECT data FROM subscriptions/, () => installBundle(exp, bundle()));
  assert.equal((await exportAll(during)).plugins.installed.length, 1);
});

test('结构升级：没有插件表的库跳过；有的按顺序补，失败不推进版本', async () => {
  const next = [...PLUGIN_MIGRATIONS, { name: '9998_fictional.sql', statements: ['ALTER TABLE plugin_blobs ADD COLUMN fictional TEXT'] }];
  const none = await freshEnv('upgrade-none');
  await upgradePluginSchema(none, next);
  assert.deepEqual(await traces(none), []);
  const env = await freshEnv('upgrade');
  await installBundle(env, bundle());
  const version = async () => Number((await env.DB.prepare("SELECT value FROM kv WHERE key = 'plugins:schema'").first()).value);
  await assert.rejects(upgradePluginSchema(env, [...next, { name: '9999_broken.sql', statements: ['ALTER TABLE missing ADD COLUMN x TEXT'] }]));
  assert.equal(await version(), next.length);
  await upgradePluginSchema(env, next);
  assert.equal(await version(), next.length);
  assert.equal((await env.DB.prepare('SELECT fictional FROM plugin_blobs').all()).results.length, 1);
});

test('回归：保存密钥途中插件被卸载（或又重装）时整批不写，同一 ID 的新安装读不到旧密钥', async (t) => {
  const id = 'dev.fictional.page';
  // 冻结时钟：同一毫秒里卸载重装也要认得出来
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-06-15T00:00:00Z') });
  for (const again of [false, true]) {
    const env = await freshEnv(`secret-race-${again}`);
    await installBundle(env, bundle());
    const race = hooked(env, /INSERT INTO plugin_secrets/, async () => {
      await uninstallPlugin(env, id);
      if (again) await installBundle(env, bundle());
    });
    await rejects(setPluginConfig(race, id, { secrets: { token: 'fictional-secret' } }), 409, 'write_conflict');
    if (!again) await installBundle(env, bundle());
    assert.deepEqual(await readSecrets(env, id), {});
  }
});

test('回归：分多次写入的密钥也不能超过上限，超出的整批回滚', async () => {
  const id = 'dev.fictional.page';
  const env = await freshEnv('secret-cap');
  await installBundle(env, bundle());
  for (let i = 0; i < SECRET_MAX; i++) await setPluginConfig(env, id, { secrets: { [`k${i}`]: 'fictional' } });
  await rejects(setPluginConfig(env, id, { secrets: { extra: 'fictional' } }), 400, 'invalid_secrets');
  // 改已有的、删一个再加一个都可以
  await setPluginConfig(env, id, { secrets: { k0: 'fictional-2' } });
  await setPluginConfig(env, id, { secrets: { k1: null, extra: 'fictional' } });
  assert.equal((await exportPluginSecrets(env)).length, SECRET_MAX);
});

test('回归：换来源后旧死信不能再被重试', async () => {
  const id = 'dev.fictional.page';
  const env = await freshEnv('dead-letter');
  await installBundle(env, bundle());
  await env.DB.prepare(
    "INSERT INTO plugin_outbox (id, plugin_id, event_type, payload, status, attempts, next_at, created_at, updated_at) VALUES ('o1', ?1, 'ledger.changed', '{}', 'dead', 5, 'n', 'c', 'u')",
  )
    .bind(id)
    .run();
  await installBundle(env, bundle({ version: '1.1.0' }), { sourceType: 'github', sourceRef: 'github:fictional/page@v1.1.0' }, { acceptSourceChange: true });
  assert.equal(await retryOutbox(env, id), 0);
});

test('回归：恢复已提交但响应丢失时不再重跑，不盖掉别处的新改动；安装提交后读取失败也不误报', async () => {
  const src = await freshEnv('lost-src');
  await upsert(src, 'subscriptions', 's1', sub('s1'));
  await installBundle(src, bundle());
  const b = parseBackup(JSON.parse(JSON.stringify(await exportAll(src))));
  const env = await freshEnv('lost-dst');
  const lost = {
    ...env,
    DB: {
      prepare: (sql) => env.DB.prepare(sql),
      batch: async (st) => {
        const out = await env.DB.batch(st);
        if (!st.some((q) => /CREATE TABLE plugins/.test(q.sql))) return out;
        await upsert(env, 'subscriptions', 's2', sub('s2'));
        throw new Error('fictional connection lost');
      },
    },
  };
  await assert.rejects(restoreAll(lost, b), /connection lost/);
  assert.deepEqual((await loadState(env, false)).subscriptions.map((x) => x.id).sort(), ['s1', 's2']);

  const fresh = await freshEnv('lost-install');
  let done = false;
  const flaky = {
    ...fresh,
    DB: {
      prepare: (sql) => {
        if (done && /plugins:rev/.test(sql)) throw new Error('fictional read failure');
        return fresh.DB.prepare(sql);
      },
      batch: async (st) => {
        const out = await fresh.DB.batch(st);
        done = true;
        return out;
      },
    },
  };
  await assert.rejects(installBundle(flaky, bundle()), /fictional read failure/);
  assert.equal((await listPlugins(fresh)).plugins.length, 1);
});

test('回归：旧请求不能把刚关掉的授权写回来，也不能把密钥写进恢复后的插件', async () => {
  const id = 'dev.fictional.page';
  const env = await freshEnv('grant-race');
  await installBundle(env, bundle());
  await setPluginConfig(env, id, { config: { a: 1 }, grants: { outboxEnabled: true } });
  const off = hooked(env, /UPDATE plugins SET user_config/, () => setPluginConfig(env, id, { grants: { outboxEnabled: false } }));
  await rejects(setPluginConfig(off, id, { config: { a: 2 } }), 409, 'write_conflict');
  assert.deepEqual((await getPlugin(env, id)).userConfig, { a: 1 });
  // 配置接口写不到授权，也不影响现有授权
  await setPluginConfig(env, id, { grants: { mcpReadEnabled: true } });
  await setPluginConfig(env, id, { config: { a: 3, outboxEnabled: true, mcpReadEnabled: false } });
  assert.deepEqual((await getPlugin(env, id)).userConfig, { a: 3, mcpReadEnabled: true });

  const b = parseBackup(JSON.parse(JSON.stringify(await exportAll(env))));
  assert.equal(JSON.stringify(b).includes('etag'), false);
  const restoring = hooked(env, /INSERT INTO plugin_secrets/, () => restoreAll(env, b));
  await rejects(setPluginConfig(restoring, id, { secrets: { token: 'fictional-secret' } }), 409, 'write_conflict');
  assert.deepEqual(await readSecrets(env, id), {});
});

test('回归：订阅扩展数据提交前插件被卸载或重装，订阅与扩展数据都不写', async () => {
  const id = 'dev.fictional.page';
  const ext = {
    capabilities: { data: [], writes: ['plugin:entity'], contexts: ['app'], egress: [] },
    contributes: {
      surfaces: [{ id: 'main', slot: 'nav.page', title: 'Main' }],
      editorSections: [
        { id: 'warranty', title: 'Warranty', schema: { type: 'object', properties: { months: { type: 'integer' } }, additionalProperties: false } },
      ],
    },
  };
  for (const again of [false, true]) {
    const env = await freshEnv(`entity-race-${again}`);
    await upsert(env, 'subscriptions', 's1', sub('s1'));
    await installBundle(env, bundle(ext));
    const w = await prepareEntityWrites(env, 'subscription', 's1', { [id]: { data: { warranty: { months: 3 } } } });
    assert.equal(w.ok, true, JSON.stringify(w));
    await uninstallPlugin(env, id);
    if (again) await installBundle(env, bundle(ext));
    await assert.rejects(upsert(env, 'subscriptions', 's1', sub('s1x'), undefined, w.stmts), isEntityConflict);
    assert.equal((await loadState(env, false)).subscriptions[0].name, 'Fictional s1');
    assert.equal((await env.DB.prepare('SELECT COUNT(*) AS n FROM plugin_data').first()).n, 0);
  }
});

test('回归：导出途中整本被恢复或插件换来源时重读，不产出混着两个状态的备份', async () => {
  const make = async (name, tz) => {
    const e = await freshEnv(name);
    await upsert(e, 'subscriptions', name, sub(name));
    await putKv(e, 'settings', { ...(await loadState(e, false)).settings, timezone: tz });
    await installBundle(e, bundle());
    return e;
  };
  const other = parseBackup(JSON.parse(JSON.stringify(await exportAll(await make('ledger-b', 'Asia/Tokyo')))));
  const env = await make('ledger-a', 'Europe/Paris');
  /** 第一次读完订阅后跑 hook */
  const afterRead = (hook) => {
    let fired = false;
    return {
      ...env,
      DB: {
        prepare: (sql) => env.DB.prepare(sql),
        batch: async (st) => {
          const out = await env.DB.batch(st);
          if (!fired && st.some((q) => /SELECT data FROM subscriptions/.test(q.sql))) {
            fired = true;
            await hook();
          }
          return out;
        },
      },
    };
  };
  const mixed = await exportAll(afterRead(() => restoreAll(env, other)));
  assert.deepEqual([mixed.subscriptions[0].id, mixed.settings.timezone, mixed.plugins.installed.length], ['ledger-b', 'Asia/Tokyo', 1]);
  // 密钥与插件清单同属一次核对
  const id = 'dev.fictional.page';
  await setPluginConfig(env, id, { secrets: { token: 'fictional-old' } });
  const swapped = await exportAll(
    afterRead(async () => {
      await installBundle(env, bundle({ version: '2.0.0' }), { sourceType: 'github', sourceRef: 'github:fictional/page@v2.0.0' }, { acceptSourceChange: true });
      await setPluginConfig(env, id, { secrets: { token: 'fictional-new' } });
    }),
    { secrets: true },
  );
  assert.deepEqual([swapped.plugins.installed[0].version, swapped.pluginSecrets[0].value], ['2.0.0', 'fictional-new']);
  // 一直有人在写：明确失败，不给出不一致的备份
  let n = 0;
  const busy = {
    ...env,
    DB: {
      prepare: (sql) => env.DB.prepare(sql),
      batch: async (st) => {
        const out = await env.DB.batch(st);
        await upsert(env, 'methods', 'm', { id: 'm', name: `Fictional ${n++}` });
        return out;
      },
    },
  };
  await assert.rejects(exportAll(busy), (e) => e.code === 'write_conflict');
});

test('回归：两个冷启动同时升级插件结构，同一条数据迁移只执行一次', async () => {
  const env = await freshEnv('upgrade-race');
  await installBundle(env, bundle());
  const next = [...PLUGIN_MIGRATIONS, { name: '0002_fictional.sql', statements: ['UPDATE plugins SET record_rows = record_rows + 1'] }];
  const race = hooked(env, /record_rows = record_rows \+ 1/, () => upgradePluginSchema(env, next));
  await upgradePluginSchema(race, next);
  assert.equal((await env.DB.prepare('SELECT record_rows AS n FROM plugins').first()).n, 1);
});

/** 登录后的插件接口 */
const put = async (env, path, body) => {
  const full = `/api/plugins/${path}`;
  const res = await pluginRoutes(
    new Request(`https://ledger.example${full}`, { method: 'PUT', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
    env,
    full,
  );
  return { status: res.status, body: await res.json(), rev: res.headers.get('x-calends-plugin-rev') };
};

test('回归：打开授权或升级改了分区结构之后，备份仍能恢复；存得进去的配置一定恢复得回来', async () => {
  const id = 'dev.fictional.page';
  const reparse = async (env) => parseBackup(JSON.parse(JSON.stringify(await exportAll(env))));
  const env = await freshEnv('restorable');
  await installBundle(env, bundle());
  // 正好顶到配置上限，再打开授权
  const pad = 16 * 1024 - JSON.stringify({ note: '' }).length;
  await setPluginConfig(env, id, { config: { note: 'x'.repeat(pad) } });
  await setPluginConfig(env, id, { grants: { outboxEnabled: true, mcpReadEnabled: true } });
  assert.equal((await reparse(env)).plugins.installed[0].userConfig.note.length, pad);
  let deep = 1;
  for (let i = 0; i < 40; i++) deep = { a: deep };
  await rejects(setPluginConfig(env, id, { config: { deep } }), 400, 'invalid_config');

  const section = (type) => ({
    capabilities: { data: [], writes: ['plugin:entity'], contexts: ['app'], egress: [] },
    contributes: {
      surfaces: [{ id: 'main', slot: 'nav.page', title: 'Main' }],
      editorSections: [{ id: 'warranty', title: 'Warranty', schema: { type: 'object', properties: { months: { type } }, additionalProperties: false } }],
    },
  });
  const e2 = await freshEnv('restorable-entity');
  await upsert(e2, 'subscriptions', 's1', sub('s1'));
  await installBundle(e2, bundle(section('integer')));
  const write = async (months) => (await prepareEntityWrites(e2, 'subscription', 's1', { [id]: { data: { warranty: { months } } } })).stmts;
  await e2.DB.batch(await write(3));
  const stale = await write(4);
  await installBundle(e2, bundle({ ...section('string'), version: '2.0.0' }));
  // 按旧清单准备的写入不得在升级后落库
  await assert.rejects(e2.DB.batch(stale), isEntityConflict);
  const b = await reparse(e2);
  const dst = await freshEnv('restorable-dst');
  await restoreAll(dst, b);
  assert.deepEqual((await readEntities(dst, 'subscription', 's1'))[id].data, { warranty: { months: 3 } });
});

test('回归：旧页面的配置、密钥与授权不会交给换了来源的插件', async () => {
  const id = 'dev.fictional.page';
  const env = await freshEnv('stale-page');
  const read = {
    collections: [{ id: 'items', schema: { type: 'object', properties: { title: { type: 'string' } } }, schemaVer: 1, indexes: [], mcpReadable: true }],
  };
  const withRecords = (version) =>
    bundle({
      version,
      capabilities: { data: [], writes: ['plugin:records'], contexts: ['app'], egress: [] },
      contributes: { surfaces: [{ id: 'main', slot: 'nav.page', title: 'Main' }], ...read },
    });
  await installBundle(env, withRecords('1.0.0'));
  const seen = (await getPlugin(env, id)).etag;
  const swap = () =>
    installBundle(env, withRecords('2.0.0'), { sourceType: 'github', sourceRef: 'github:fictional/page@v2.0.0' }, { acceptSourceChange: true });
  await swap();
  for (const [path, body] of [
    ['config', { config: {}, secrets: { token: 'fictional-secret' } }],
    ['mcp', { readEnabled: true }],
    ['enabled', { enabled: true }],
  ]) {
    const res = await put(env, `${id}/${path}`, { ...body, etag: seen });
    assert.deepEqual([res.status, res.body.code], [409, 'write_conflict'], path);
  }
  assert.deepEqual(await readSecrets(env, id), {});
  assert.deepEqual((await getPlugin(env, id)).userConfig, {});
  // 带着现在的版本戳就能改；停用不受版本戳限制
  const now = (await getPlugin(env, id)).etag;
  const ok = await put(env, `${id}/mcp`, { readEnabled: true, etag: now });
  assert.equal(ok.status, 200);
  assert.notEqual(ok.body.plugin.etag, now);
  assert.equal((await put(env, `${id}/enabled`, { enabled: false, etag: seen })).status, 200);
});

test('回归：升级、回滚、卸载与选主题不会盖掉刚做的停用、恢复与卸载', async () => {
  const id = 'dev.fictional.page';
  const env = await freshEnv('lifecycle');
  await installBundle(env, bundle());
  const off = () => setPluginEnabled(env, id, false);
  await rejects(installBundle(hooked(env, /INSERT INTO plugins/, off), bundle({ version: '1.1.0' })), 409, 'install_conflict');
  assert.equal((await getPlugin(env, id)).status, 'disabled');
  assert.equal((await installBundle(env, bundle({ version: '1.1.0' }))).status, 'disabled');
  await setPluginEnabled(env, id, true);
  await rejects(rollbackPlugin(hooked(env, /UPDATE plugins SET version/, off), id, { expectedCurrentVersion: '1.1.0' }), 409, 'version_mismatch');
  assert.equal((await getPlugin(env, id)).status, 'disabled');
  // 卸载途中整本恢复：恢复出来的那份不被删掉
  const b = parseBackup(JSON.parse(JSON.stringify(await exportAll(env))));
  await rejects(
    uninstallPlugin(
      hooked(env, /DELETE FROM plugins/, () => restoreAll(env, b)),
      id,
    ),
    409,
    'write_conflict',
  );
  assert.equal((await listPlugins(env)).plugins.length, 1);
  // 选主题途中卸载：不留下指向已卸载插件的主题
  const theme = { id: 'night', name: 'Night', targets: ['app'], light: { accent: '#1d4ed8' } };
  const themed = {
    id: 'dev.fictional.theme',
    name: 'Fictional Theme',
    version: '1.0.0',
    api: '^1.0',
    tier: 1,
    capabilities: { data: [], writes: [], contexts: ['app'], egress: [] },
    contributes: { themes: [theme] },
  };
  await installBundle(env, { manifest: themed });
  const race = hooked(env, /plugins:active_theme/, () => uninstallPlugin(env, themed.id));
  await rejects(setActiveTheme(race, { pluginId: themed.id, themeId: 'night' }), 409, 'write_conflict');
  assert.equal(await getActiveTheme(env), undefined);
});

test('回归：备份冲突回 409；自动备份判断不了改动时记失败，不中断其余定时任务', async () => {
  const env = await freshEnv('backup-http', { r2: true });
  let n = 0;
  const busy = {
    ...env,
    DB: {
      prepare: (sql) => env.DB.prepare(sql),
      batch: async (st) => {
        const out = await env.DB.batch(st);
        if (st.some((q) => /SELECT data FROM subscriptions/.test(q.sql))) await upsert(env, 'methods', 'm', { id: 'm', name: `Fictional ${n++}` });
        return out;
      },
    },
    DEV_BYPASS_AUTH: '1',
  };
  for (const path of ['/api/backup', '/api/backup?files=1']) {
    const res = await worker.fetch(new Request(`http://localhost${path}`), busy, { waitUntil() {}, passThroughOnException() {} });
    assert.deepEqual([res.status, (await res.json()).code], [409, 'write_conflict'], path);
  }

  const { scheduledAutoBackup } = await import('../worker/autobackup.ts');
  await putKv(env, 'autobackup', { enabled: true, kind: 's3', keep: 3 });
  const unreadable = {
    ...env,
    DB: {
      batch: (st) => env.DB.batch(st),
      prepare: (sql) => {
        if (/plugins:rev/.test(sql)) throw new Error('fictional read failure');
        return env.DB.prepare(sql);
      },
    },
  };
  await scheduledAutoBackup(unreadable, Date.now());
  const status = JSON.parse(
    (await env.DB.prepare("SELECT value FROM kv WHERE key LIKE 'autobackup%' AND value LIKE '%fictional read failure%'").first()).value,
  );
  assert.equal(status.failures, 1);
});

test('回归：能存进去的扩展数据一定恢复得回来；升级后不再声明的旧分区不挡住保存，也不丢', async () => {
  const id = 'dev.fictional.page';
  const nest = (n, leaf) => (n ? { type: 'object', properties: { a: nest(n - 1, leaf) } } : leaf);
  const value = (n) => (n ? { a: value(n - 1) } : 1);
  const withSections = (version, sections) =>
    bundle({
      version,
      capabilities: { data: [], writes: ['plugin:entity'], contexts: ['app'], egress: [] },
      contributes: { surfaces: [{ id: 'main', slot: 'nav.page', title: 'Main' }], editorSections: sections.map((x) => ({ title: 'Fictional', ...x })) },
    });
  const env = await freshEnv('sections');
  await upsert(env, 'subscriptions', 's1', sub('s1'));
  // 分区 ID 是扩展数据的键：原型相关的名字安装时就拒绝
  for (const bad of ['constructor', 'prototype'])
    await assert.rejects(installBundle(env, withSections('1.0.0', [{ id: bad, schema: nest(1, { type: 'integer' }) }])), (e) => e.status === 400, bad);
  // Schema 允许的最深一层
  await installBundle(env, withSections('1.0.0', [{ id: 'old', schema: nest(7, { type: 'integer' }) }]));
  const save = (body, name = 'Fictional s1') =>
    worker.fetch(
      new Request('http://localhost/api/subscriptions/s1', {
        method: 'PUT',
        body: JSON.stringify({ ...sub('s1'), name, pluginEntities: { [id]: body } }),
        headers: { 'content-type': 'application/json' },
      }),
      { ...env, DEV_BYPASS_AUTH: '1' },
      { waitUntil() {}, passThroughOnException() {} },
    );
  assert.equal((await save({ version: 0, data: { old: value(7) } })).status, 200);
  await installBundle(env, withSections('2.0.0', [{ id: 'current', schema: nest(1, { type: 'integer' }) }]));
  await restoreAll(env, parseBackup(JSON.parse(JSON.stringify(await exportAll(env)))));
  const { version, data } = (await readEntities(env, 'subscription', 's1'))[id];
  assert.deepEqual(data, { old: value(7) });
  assert.equal((await save({ version, data: { current: { a: 5 } } }, 'Fictional renamed')).status, 200);
  assert.deepEqual((await readEntities(env, 'subscription', 's1'))[id].data, { old: value(7), current: { a: 5 } });
  assert.equal((await loadState(env, false)).subscriptions[0].name, 'Fictional renamed');
  // 旧页面拿旧版本号来存：照样冲突，不会合并进别处刚改的数据
  assert.equal((await save({ version, data: { current: { a: 6 } } })).status, 409);
  // 直接改不再声明的分区仍然拒绝
  assert.equal((await save({ version: version + 1, data: { old: value(7) } })).status, 400);
});

test('回归：配置不全时点启用失败，接着填好配置能一次存上', async () => {
  const id = 'dev.fictional.page';
  const env = await freshEnv('enable-invalid');
  const required = { config: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] } };
  await installBundle(env, bundle(required));
  const shown = await getPlugin(env, id);
  assert.deepEqual([shown.status, shown.lastError], ['disabled', 'invalid_config']);
  const failed = await put(env, `${id}/enabled`, { etag: shown.etag, enabled: true });
  assert.deepEqual([failed.status, failed.body.code], [400, 'invalid_config']);
  assert.equal(failed.rev, String(await getPluginRev(env)));
  assert.equal((await put(env, `${id}/config`, { etag: shown.etag, config: { key: 'fictional' } })).status, 200);
  assert.equal((await put(env, `${id}/enabled`, { etag: (await getPlugin(env, id)).etag, enabled: true })).status, 200);
});

test('回归：自动备份读配置、读上次状态失败时也记一次失败；一直读不到就不动原状态', async () => {
  const { scheduledAutoBackup } = await import('../worker/autobackup.ts');
  for (const [key, times, failures] of [
    ['autobackup', 1, 1],
    ['autobackupStatus', 1, 1],
    ['autobackupStatus', 9, 0],
  ]) {
    const env = await freshEnv('autobackup-preflight');
    await putKv(env, 'autobackup', { enabled: true, kind: 's3', keep: 3 });
    await putKv(env, 'autobackupStatus', { lastAt: 1, failures: 0 });
    let left = times;
    const flaky = {
      ...env,
      DB: {
        batch: (st) => env.DB.batch(st),
        prepare: (sql) => {
          const st = env.DB.prepare(sql);
          return {
            bind: (...a) => {
              if (sql.startsWith('SELECT value') && a[0] === key && left-- > 0) throw new Error('fictional read failure');
              return st.bind(...a);
            },
          };
        },
      },
    };
    await scheduledAutoBackup(flaky, Date.now());
    const status = JSON.parse((await env.DB.prepare("SELECT value FROM kv WHERE key = 'autobackupStatus'").first()).value);
    assert.deepEqual([status.failures, status.lastAt], [failures, 1], `${key} x${times}`);
  }
});
