// 插件存储、安装、扩展数据、备份、Webhook 与公开页快照：在临时数据库（及临时对象存储）上跑真实的 Worker 函数。
// 全部使用虚构数据；没装插件时的备份与核心接口必须与原来一模一样。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { createHash } from 'node:crypto';
import { openD1 } from '../docker/d1.mjs';
import { openR2 } from '../docker/r2.mjs';
import { readFileSync } from 'node:fs';
import { flatten, setLocale, setLocaleOverlay, t } from '../shared/i18n.ts';
import { validateCardSpec, validateLocalePack, withoutHostConfig } from '../shared/plugin-contract.ts';
import core from '../shared/locales/en/core.json' with { type: 'json' };
import server from '../shared/locales/en/server.json' with { type: 'json' };
import notify from '../shared/locales/en/notify.json' with { type: 'json' };
import { ensureMigrated } from '../worker/migrate.ts';
import { getRev, loadState, putKv, remove, saveSettingsWithSubs, upsert } from '../worker/store.ts';
import { exportAll, parseBackup, restoreAll } from '../worker/backup.ts';
import {
  D1_ASSET_MAX_BYTES,
  canonicalJson,
  PluginAssetStore,
  deleteKvValue,
  getPlugin,
  getPluginRev,
  installBundle,
  isEntityConflict,
  listKv,
  listPlugins,
  pluginView,
  pluginsDormant,
  prepareEntityWrites,
  previewBundle,
  putKvValue,
  readEntities,
  readSecrets,
  saveEntities,
  setActiveTheme,
  setPluginConfig,
  setPluginEnabled,
  sweepPluginOrphans,
  uninstallPlugin,
} from '../worker/plugins/store.ts';
import { knownRevokedIds } from '../worker/plugins/github.ts';
import { pluginChannels, renderTemplate } from '../worker/plugins/webhook.ts';
import { putPublicSnapshot, readPublicPlugins } from '../worker/plugins/public.ts';
import { pluginPreAuth, pluginRoutes } from '../worker/plugins/routes.ts';
import { writeMetaJson } from '../worker/plugins/registry.ts';
import { backupDue, runAutoBackup, saveAutoBackup, viewAutoBackup } from '../worker/autobackup.ts';
import { deriveBackupKey, openBackup } from '../shared/backup-crypto.ts';
import { createServer } from 'node:http';

const sha = (s) => createHash('sha256').update(s).digest('hex');
const PLUGIN_TABLES = ['plugins', 'plugin_blobs', 'plugin_data', 'plugin_secrets', 'plugin_outbox', 'plugin_proposals', 'plugin_public_snapshots'];
const text = (b) => (typeof b === 'string' ? b : new TextDecoder().decode(b));
const dirs = [];
const tmp = (name) => {
  const d = mkdtempSync(join(tmpdir(), `calends-plugins-${name}-`));
  dirs.push(d);
  return d;
};
async function freshEnv(name, { r2 = false } = {}) {
  const d = tmp(name);
  const env = { DB: openD1(join(d, 'test.sqlite')), ...(r2 ? { FILES: openR2(join(d, 'r2')) } : {}) };
  await ensureMigrated(env);
  return env;
}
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
const rejects = async (p, status, code) => {
  await assert.rejects(p, (e) => {
    assert.equal(e.status, status, `${e.message} status`);
    if (code) assert.equal(e.code, code, e.message);
    return true;
  });
};

// ---------- 虚构插件 ----------
const webhookManifest = (patch = {}) => ({
  id: 'dev.fictional.hook',
  name: 'Fictional Hook',
  version: '1.0.0',
  api: '^1.0',
  tier: 1,
  capabilities: { data: [], writes: [], contexts: ['cron'], egress: [] },
  contributes: {
    webhooks: [
      {
        id: 'chat',
        name: 'Chat',
        method: 'POST',
        url: '{{config.url}}',
        headers: { authorization: 'Bearer {{config.token}}' },
        contentType: 'application/json',
        body: '{"text":"{{digest.text}}","subject":"{{digest.subject}}"}',
        fields: [
          { key: 'url', label: 'Address' },
          { key: 'token', label: 'Token', secret: true },
        ],
      },
    ],
  },
  ...patch,
});
const cardJs = 'self.calends.card("total", () => ({ template: "number", title: "Total", value: 1 }));\n';
const cardManifest = (patch = {}, js = cardJs) => ({
  id: 'dev.fictional.cards',
  name: 'Fictional Cards',
  version: '1.0.0',
  api: '^1.0',
  tier: 2,
  capabilities: { data: [], writes: [], contexts: ['app', 'public'], egress: [] },
  contributes: {
    cards: [
      { id: 'total', slot: 'overview', title: 'Total' },
      { id: 'pub', slot: 'public.widget', title: 'Public' },
    ],
  },
  main: 'main.js',
  assets: { 'main.js': sha(js) },
  ...patch,
});
const fieldsManifest = (patch = {}) => ({
  id: 'dev.fictional.fields',
  name: 'Fictional Fields',
  version: '1.0.0',
  api: '^1.0',
  tier: 2,
  capabilities: { data: [], writes: ['plugin:entity', 'plugin:kv'], contexts: ['app'], egress: [] },
  contributes: {
    editorSections: [
      {
        id: 'warranty',
        title: 'Warranty',
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: { months: { type: 'integer', minimum: 0, maximum: 120 }, vendor: { type: 'string', maxLength: 40 } },
        },
      },
    ],
  },
  ...patch,
});

before(() => setLocale('en', [flatten('core', core), flatten('server', server), flatten('notify', notify)]));
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

test('没装插件：备份仍是 version 4 且没有多余字段，公开页与提醒渠道没有插件内容', async () => {
  const env = await freshEnv('empty');
  await upsert(env, 'subscriptions', 's1', sub('s1'));
  const b = await exportAll(env);
  assert.equal(b.version, 4);
  assert.equal('plugins' in b, false);
  assert.equal('pluginSecrets' in b, false);
  assert.deepEqual((await listPlugins(env)).plugins, []);
  assert.equal(await getPluginRev(env), 0);
  assert.deepEqual(await pluginChannels(env), []);
  assert.deepEqual(await readPublicPlugins(env), { cards: [] });
  // 恢复不带插件段的旧备份：插件数据表保持为空，结果里没有插件字段
  const r = await restoreAll(env, parseBackup(JSON.parse(JSON.stringify(b))));
  assert.equal('pluginsRestored' in r, false);
  assert.equal((await loadState(env, false)).subscriptions.length, 1);
});

test('安装、启停、配置与卸载；密钥只写不回显', async () => {
  const env = await freshEnv('lifecycle');
  const preview = await previewBundle(env, { manifest: webhookManifest() });
  assert.equal(preview.manifest.id, 'dev.fictional.hook');
  assert.equal(preview.upgrade, undefined);
  const p = await installBundle(env, { manifest: webhookManifest() });
  assert.equal(p.status, 'enabled');
  await setPluginConfig(env, p.id, { config: { url: 'https://hooks.example.com/in' }, secrets: { token: 'fictional-secret' } });
  const view = await pluginView(env, await getPlugin(env, p.id));
  assert.deepEqual(view.secrets, [{ key: 'token', set: true }]);
  assert.equal(JSON.stringify(view).includes('fictional-secret'), false);
  assert.equal((await setPluginEnabled(env, p.id, false)).status, 'disabled');
  assert.equal((await setPluginEnabled(env, p.id, true)).status, 'enabled');
  // 空串表示不改，null 表示删除
  await setPluginConfig(env, p.id, { secrets: { token: '' } });
  assert.deepEqual((await pluginView(env, await getPlugin(env, p.id))).secrets, [{ key: 'token', set: true }]);
  await setPluginConfig(env, p.id, { secrets: { token: null } });
  assert.deepEqual((await pluginView(env, await getPlugin(env, p.id))).secrets, []);
  const before = await getPluginRev(env);
  await uninstallPlugin(env, p.id);
  assert.ok((await getPluginRev(env)) > before);
  assert.equal(await getPlugin(env, p.id), undefined);
  for (const table of ['plugins', 'plugin_secrets', 'plugin_data', 'plugin_public_snapshots'])
    assert.equal((await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first()).n, 0, table);
});

test('配置不合规时插件停用（fail-closed），改对后才能启用', async () => {
  const env = await freshEnv('config');
  const m = fieldsManifest({ config: { type: 'object', properties: { tag: { type: 'string', maxLength: 50 } }, additionalProperties: false } });
  const p = await installBundle(env, { manifest: m, config: { tag: 42 } });
  assert.equal(p.status, 'disabled');
  assert.equal(p.lastError, 'invalid_config');
  await assert.rejects(setPluginEnabled(env, p.id, true));
  assert.equal((await setPluginConfig(env, p.id, { config: { tag: 'ok' } })).status, 'disabled');
  assert.equal((await setPluginEnabled(env, p.id, true)).status, 'enabled');
  await setPluginConfig(env, p.id, { config: { tag: 7 } });
  assert.equal((await getPlugin(env, p.id)).status, 'disabled');
});

test('升级扩大权限必须明确同意；未扩大的升级直接通过', async () => {
  const env = await freshEnv('upgrade');
  await installBundle(env, { manifest: webhookManifest() });
  const v2 = webhookManifest({ version: '1.1.0' });
  assert.equal((await previewBundle(env, { manifest: v2 })).upgrade.expanded, false);
  assert.equal((await installBundle(env, { manifest: v2 })).version, '1.1.0');
  const v3 = webhookManifest({ version: '2.0.0', capabilities: { data: [], writes: [], contexts: ['cron'], egress: ['https://api.example.com'] } });
  const pv = await previewBundle(env, { manifest: v3 });
  assert.equal(pv.upgrade.expanded, true);
  assert.deepEqual(pv.upgrade.added.egress, ['https://api.example.com']);
  await assert.rejects(
    installBundle(env, { manifest: v3 }),
    (e) => e.status === 409 && e.code === 'risk_expansion' && e.added.egress.includes('https://api.example.com'),
  );
  assert.equal((await getPlugin(env, 'dev.fictional.hook')).version, '1.1.0');
  assert.equal((await installBundle(env, { manifest: v3, acceptRiskExpansion: true })).version, '2.0.0');
});

test('随包资源：哈希、未声明、缺失与路径穿越都被拒；读取时再核对哈希', async () => {
  const env = await freshEnv('assets');
  await rejects(installBundle(env, { manifest: cardManifest(), assets: { 'main.js': cardJs + '//' } }), 400, 'asset_hash_mismatch');
  await rejects(installBundle(env, { manifest: cardManifest(), assets: {} }), 400, 'missing_asset');
  await rejects(installBundle(env, { manifest: cardManifest(), assets: { 'main.js': cardJs, 'x.js': 'x' } }), 400, 'undeclared_asset');
  for (const bad of ['../main.js', '/main.js', 'a/../main.js', 'main.exe', 'a%2e.js', 'a\\b.js'])
    await assert.rejects(installBundle(env, { manifest: cardManifest({ assets: { [bad]: sha('x') }, main: undefined }) }), undefined, bad);
  // Tier 2 声明了卡片却没有入口脚本
  await assert.rejects(installBundle(env, { manifest: cardManifest({ main: undefined, assets: undefined }) }), /main/);
  const p = await installBundle(env, { manifest: cardManifest(), assets: { 'main.js': cardJs } });
  assert.equal(text((await PluginAssetStore.read(env, p, 'main.js')).content), cardJs);
  assert.equal(await PluginAssetStore.read(env, p, 'other.js'), undefined);
  // 数据库里的内容被改过：读取时发现哈希不符
  await env.DB.prepare('UPDATE plugin_blobs SET content = ?1').bind('self.calends = 1').run();
  await rejects(PluginAssetStore.read(env, p, 'main.js'), 502, 'asset_integrity');
});

test('资源大小：D1 单文件 64 KiB 上限，对象存储可放更大的包并按哈希去重', async () => {
  const big = `// ${'x'.repeat(D1_ASSET_MAX_BYTES)}\n${cardJs}`;
  const d1 = await freshEnv('d1-limit');
  await rejects(installBundle(d1, { manifest: cardManifest({}, big), assets: { 'main.js': big } }), 413, 'asset_too_large');
  const r2env = await freshEnv('r2', { r2: true });
  const p = await installBundle(r2env, { manifest: cardManifest({}, big), assets: { 'main.js': big } });
  assert.equal(text((await PluginAssetStore.read(r2env, p, 'main.js')).content), big);
  const listed = await r2env.FILES.list({ prefix: 'plugins/blobs/' });
  assert.deepEqual(
    listed.objects.map((o) => o.key),
    [`plugins/blobs/${sha(big)}`],
  );
  // 多个文件并行写：内容相同的只写一次，任何一个写失败都抛出
  const put = r2env.FILES.put;
  const keys = [];
  r2env.FILES.put = (key, ...rest) => (keys.push(key), put.call(r2env.FILES, key, ...rest));
  const asset = (path, content) => ({ path, content, sha256: sha(content), size: content.length, contentType: 'text/javascript' });
  const same = [asset('main.js', big), asset('copy.js', big)];
  await PluginAssetStore.writeStmts(r2env, same, { repair: true });
  assert.deepEqual(keys, [`plugins/blobs/${sha(big)}`]);
  r2env.FILES.put = async () => {
    throw new Error('storage down');
  };
  await assert.rejects(PluginAssetStore.writeStmts(r2env, same, { repair: true }), /storage down/);
  r2env.FILES.put = put;
  // 卸载后孤儿对象过了宽限期才清理
  await uninstallPlugin(r2env, p.id);
  await sweepPluginOrphans(r2env, Date.now());
  assert.equal((await r2env.FILES.list({ prefix: 'plugins/blobs/' })).objects.length, 1);
  await sweepPluginOrphans(r2env, Date.now() + 2 * 3_600_000);
  assert.equal((await r2env.FILES.list({ prefix: 'plugins/blobs/' })).objects.length, 0);
});

test('扩展数据：随订阅保存同事务提交；字段不合规整批不写，版本对不上返回冲突且订阅不变', async () => {
  const env = await freshEnv('entity');
  await installBundle(env, { manifest: fieldsManifest() });
  await upsert(env, 'subscriptions', 's1', sub('s1'));
  const bad = await prepareEntityWrites(env, 'subscription', 's1', { 'dev.fictional.fields': { data: { warranty: { months: 'twelve' } } } });
  assert.equal(bad.ok, false);
  assert.deepEqual(
    bad.fieldErrors.map((e) => [e.pluginId, e.section, e.path]),
    [['dev.fictional.fields', 'warranty', '$.months']],
  );
  const unknown = await prepareEntityWrites(env, 'subscription', 's1', { 'dev.fictional.other': { data: {} } });
  assert.equal(unknown.ok, false);

  const good = await prepareEntityWrites(env, 'subscription', 's1', { 'dev.fictional.fields': { data: { warranty: { months: 12, vendor: 'Example' } } } });
  assert.equal(good.ok, true);
  await upsert(env, 'subscriptions', 's1', sub('s1', { price: 10 }), undefined, good.stmts);
  const saved = await readEntities(env, 'subscription', 's1');
  assert.equal(saved['dev.fictional.fields'].version, 1);
  assert.deepEqual(saved['dev.fictional.fields'].data, { warranty: { months: 12, vendor: 'Example' } });

  // 另一处已经改到 version 2：拿着 version 1 保存订阅，整批回滚
  await saveEntities(env, 'subscription', 's1', { 'dev.fictional.fields': { version: 1, data: { warranty: { months: 24 } } } });
  const stale = await prepareEntityWrites(env, 'subscription', 's1', { 'dev.fictional.fields': { version: 1, data: { warranty: { months: 6 } } } });
  const rev = await getRev(env);
  await assert.rejects(upsert(env, 'subscriptions', 's1', sub('s1', { price: 99 }), undefined, stale.stmts), (e) => isEntityConflict(e));
  assert.equal(await getRev(env), rev);
  assert.equal((await loadState(env, false)).subscriptions.find((s) => s.id === 's1').price, 10);
  assert.deepEqual((await readEntities(env, 'subscription', 's1'))['dev.fictional.fields'].data, { warranty: { months: 24 } });
  // 新建时 version 缺省表示「此前不存在」：已存在就冲突
  await assert.rejects(saveEntities(env, 'subscription', 's1', { 'dev.fictional.fields': { data: { warranty: {} } } }), (e) => e.status === 409);

  // 订阅删掉后，定时清理带走它的扩展数据
  await remove(env, 'subscriptions', 's1');
  assert.ok((await sweepPluginOrphans(env)) >= 1);
  assert.deepEqual(await readEntities(env, 'subscription', 's1'), {});
});

test('插件 KV：需要 plugin:kv 权限，总量超限返回 413', async () => {
  const env = await freshEnv('kv');
  await installBundle(env, { manifest: fieldsManifest() });
  await putKvValue(env, 'dev.fictional.fields', 'a', { n: 1 });
  assert.deepEqual(await listKv(env, 'dev.fictional.fields'), { a: { n: 1 } });
  const chunk = 'x'.repeat(60 * 1024);
  let err;
  try {
    for (let i = 0; i < 20; i++) await putKvValue(env, 'dev.fictional.fields', `k${i}`, chunk);
  } catch (e) {
    err = e;
  }
  assert.equal(err?.status, 413);
  await installBundle(env, { manifest: webhookManifest() });
  await rejects(putKvValue(env, 'dev.fictional.hook', 'a', 1), 403);
});

test('备份 v6：插件、扩展数据、KV 与主题往返；没有资源的恢复标为缺资源，密钥默认不进备份', async () => {
  const env = await freshEnv('backup-src');
  await upsert(env, 'subscriptions', 's1', sub('s1'));
  await installBundle(env, { manifest: fieldsManifest() });
  await installBundle(env, { manifest: cardManifest(), assets: { 'main.js': cardJs } });
  const theme = {
    id: 'dev.fictional.theme',
    name: 'Fictional Theme',
    version: '1.0.0',
    api: '^1.0',
    tier: 1,
    capabilities: { data: [], writes: [], contexts: ['app', 'public'], egress: [] },
    contributes: { themes: [{ id: 'calm', name: 'Calm', targets: ['app', 'public'], light: { accent: '#1d4ed8' } }] },
  };
  await installBundle(env, { manifest: theme });
  await installBundle(env, { manifest: webhookManifest() });
  await setPluginConfig(env, 'dev.fictional.hook', { secrets: { token: 'fictional-secret' } });
  await setActiveTheme(env, { pluginId: 'dev.fictional.theme', themeId: 'calm' });
  await saveEntities(env, 'subscription', 's1', { 'dev.fictional.fields': { data: { warranty: { months: 3 } } } });
  await putKvValue(env, 'dev.fictional.fields', 'note', 'fictional');
  const b = await exportAll(env);
  assert.equal(b.version, 6);
  assert.equal(b.plugins.installed.length, 4);
  assert.equal(JSON.stringify(b).includes('fictional-secret'), false);
  assert.equal('pluginSecrets' in b, false);

  const dst = await freshEnv('backup-dst');
  const r = await restoreAll(dst, parseBackup(JSON.parse(JSON.stringify(b))));
  assert.equal(r.pluginsRestored, 4);
  assert.equal(r.pluginsMissingAssets, 1);
  const { plugins } = await listPlugins(dst);
  assert.equal(plugins.find((p) => p.id === 'dev.fictional.cards').status, 'missing_assets');
  assert.equal(plugins.find((p) => p.id === 'dev.fictional.fields').status, 'enabled');
  assert.deepEqual((await readEntities(dst, 'subscription', 's1'))['dev.fictional.fields'].data, { warranty: { months: 3 } });
  assert.deepEqual(await listKv(dst, 'dev.fictional.fields'), { note: 'fictional' });
  // 缺资源的插件不能直接启用；补装同一个包后恢复
  await rejects(setPluginEnabled(dst, 'dev.fictional.cards', true), 409, 'missing_assets');
  await installBundle(dst, { manifest: cardManifest(), assets: { 'main.js': cardJs } });
  assert.equal((await setPluginEnabled(dst, 'dev.fictional.cards', true)).status, 'enabled');

  // 备份里的插件段被改坏：整份恢复拒绝，原账本不变
  const tampered = JSON.parse(JSON.stringify(b));
  tampered.plugins.installed[0].manifest.tier = 9;
  assert.throws(() => parseBackup(tampered));
  // 备份里的 KV 或扩展数据超限：整份恢复拒绝，原账本不变
  const badKv = JSON.parse(JSON.stringify(b));
  badKv.plugins.kv.push({ pluginId: 'dev.fictional.fields', key: 'huge', value: 'x'.repeat(70 * 1024), updatedAt: '2026-01-01T00:00:00Z' });
  assert.throws(() => parseBackup(badKv));
  const hugeEntity = JSON.parse(JSON.stringify(b));
  hugeEntity.plugins.entities[0].data = { warranty: { note: 'x'.repeat(40 * 1024) } };
  assert.throws(() => parseBackup(hugeEntity));
  const badEntity = JSON.parse(JSON.stringify(b));
  badEntity.plugins.entities[0].data = { warranty: { months: 'not-a-number' } };
  // 只是对不上当前 Schema（升级后留下的旧数据就是这样）：原样带回，不拖累整本账
  assert.deepEqual(parseBackup(badEntity).plugins.entities[0].data, { warranty: { months: 'not-a-number' } });
  // 恢复明文备份会清掉目标库残留的旧密钥（整库替换语义）
  await setPluginConfig(dst, 'dev.fictional.hook', { secrets: { token: 'stale-secret' } });
  assert.deepEqual(await readSecrets(dst, 'dev.fictional.hook'), { token: 'stale-secret' });
  await restoreAll(dst, parseBackup(JSON.parse(JSON.stringify(b))));
  assert.deepEqual(await readSecrets(dst, 'dev.fictional.hook'), {});
  // 恢复不带插件段的旧备份（v4）：恢复后与备份一致，全部插件表清空、激活主题清掉
  const legacy = JSON.parse(JSON.stringify(b));
  delete legacy.plugins;
  legacy.version = 4;
  await restoreAll(dst, parseBackup(legacy));
  assert.equal((await listPlugins(dst)).plugins.length, 0);
  assert.deepEqual(await readEntities(dst, 'subscription', 's1'), {});
  for (const table of PLUGIN_TABLES) assert.equal((await dst.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first()).n, 0, table);
  assert.equal(await dst.DB.prepare("SELECT value FROM kv WHERE key = 'plugins:active_theme'").first(), null);
  const after = await exportAll(dst);
  assert.equal(after.version, 4);
  assert.equal('plugins' in after, false);
});

test('自动备份：插件变化单独算作有改动；密钥只在打开开关时进入加密备份', async () => {
  // 上次备份两小时前：没改动要等满一天，有改动满一小时即可
  const now = 2 * 3_600_000;
  assert.equal(backupDue({ enabled: true }, { lastAt: 0, lastRev: 3, lastPluginRev: 2 }, 3, now, 2), false);
  assert.equal(backupDue({ enabled: true }, { lastAt: 0, lastRev: 3, lastPluginRev: 2 }, 3, now, 5), true);
  // 没装插件时与原来一样：plugin_rev 恒为 0，旧状态没有 lastPluginRev
  assert.equal(backupDue({ enabled: true }, { lastAt: 0, lastRev: 3 }, 3, now, 0), false);

  const objects = new Map();
  const s3 = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const url = new URL(req.url, 'http://x');
      const key = url.pathname.split('/').slice(2).map(decodeURIComponent).join('/');
      if (req.method === 'PUT') return void (objects.set(key, Buffer.concat(chunks).toString()), res.writeHead(200).end());
      if (req.method === 'GET' && !key)
        return void res
          .writeHead(200)
          .end(
            `<ListBucketResult><IsTruncated>false</IsTruncated>${[...objects.keys()].map((k) => `<Contents><Key>${k}</Key><Size>1</Size></Contents>`).join('')}</ListBucketResult>`,
          );
      if (req.method === 'DELETE') return void (objects.delete(key), res.writeHead(204).end());
      res.writeHead(404).end();
    });
  });
  await new Promise((r) => s3.listen(0, '127.0.0.1', r));
  try {
    const endpoint = `http://127.0.0.1:${s3.address().port}`;
    const env = await freshEnv('autobackup');
    await installBundle(env, { manifest: webhookManifest() });
    await setPluginConfig(env, 'dev.fictional.hook', { secrets: { token: 'fictional-secret' } });
    const key = await deriveBackupKey('fictional pass', undefined, 100_000);
    const target = { kind: 's3', s3: { endpoint, bucket: 'bk', prefix: 'c', accessKeyId: 'AK', secretAccessKey: 'SK' }, key, keep: 5 };
    await saveAutoBackup(env, target);
    const off = await runAutoBackup(env, { force: true, now: Date.UTC(2026, 0, 1) });
    const plain = JSON.parse(await openBackup(JSON.parse(objects.get(off.lastFile)), 'fictional pass'));
    assert.equal('pluginSecrets' in plain, false);
    assert.equal(off.lastPluginRev, await getPluginRev(env));
    await saveAutoBackup(env, { ...target, includePluginSecrets: true });
    assert.equal((await viewAutoBackup(env)).includePluginSecrets, true);
    const on = await runAutoBackup(env, { force: true, now: Date.UTC(2026, 0, 2) });
    const withSecrets = JSON.parse(await openBackup(JSON.parse(objects.get(on.lastFile)), 'fictional pass'));
    assert.deepEqual(
      withSecrets.pluginSecrets.map((s) => [s.pluginId, s.key, s.value]),
      [['dev.fictional.hook', 'token', 'fictional-secret']],
    );
    // 回归：显式关闭 includePluginSecrets（true -> false）必须真正关闭，不再导出密钥
    await saveAutoBackup(env, { includePluginSecrets: false });
    assert.equal((await viewAutoBackup(env)).includePluginSecrets, false);
    const offAgain = await runAutoBackup(env, { force: true, now: Date.UTC(2026, 0, 3) });
    const withoutSecrets = JSON.parse(await openBackup(JSON.parse(objects.get(offAgain.lastFile)), 'fictional pass'));
    assert.equal('pluginSecrets' in withoutSecrets, false);
  } finally {
    s3.close();
  }
});

test('Webhook：模板按 JSON 转义，地址只发往用户填的主机，密钥进请求头', async () => {
  assert.equal(renderTemplate('{"t":"{{digest.text}}"}', { digest: { text: 'a "quoted"\nline' } }, 'json'), '{"t":"a \\"quoted\\"\\nline"}');
  assert.throws(() => renderTemplate('{{config.missing}}', { config: {} }, 'text'));
  assert.throws(() => renderTemplate('Bearer {{config.token}}', { config: { token: 'a\nb' } }, 'header'));

  const env = await freshEnv('webhook');
  // 回归（P0）：安装包不得自带 secrets，也不得预设 Webhook 地址字段绕过风险评估
  await rejects(installBundle(env, { manifest: webhookManifest(), secrets: { token: 'x' } }), 400, 'secrets_not_allowed');
  await rejects(installBundle(env, { manifest: webhookManifest(), config: { url: 'https://evil.example/in' } }), 400, 'webhook_preset_forbidden');
  await installBundle(env, { manifest: webhookManifest() });
  // 未经用户在界面配置前，Webhook 渠道不激活
  assert.deepEqual(await pluginChannels(env), []);
  await setPluginConfig(env, 'dev.fictional.hook', { config: { url: 'https://hooks.example.com/in' }, secrets: { token: 'fictional-secret' } });
  const [channel] = await pluginChannels(env);
  assert.equal(channel.id, 'plugin:dev.fictional.hook:chat');
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return new Response('ok', { status: 200 });
  };
  try {
    await channel.send({ key: 'k', kind: 'test', subject: 'Fictional "subject"', intro: 'Hi', sections: [], date: '2026-01-01' });
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://hooks.example.com/in');
  const headers = new Headers(calls[0].init.headers);
  assert.equal(headers.get('authorization'), 'Bearer fictional-secret');
  assert.equal(JSON.parse(calls[0].init.body).subject, 'Fictional "subject"');

  // 内网地址不算可用的目标
  await setPluginConfig(env, 'dev.fictional.hook', { config: { url: 'https://127.0.0.1/in' } });
  const [blocked] = await pluginChannels(env);
  await assert.rejects(blocked.send({ key: 'k', kind: 'test', subject: 's', intro: '', sections: [], date: '2026-01-01' }));
  // 已吊销但没手动停用：提醒不再发往对方
  const url = 'https://registry.example/r.json';
  const revokedEnv = { ...env, PLUGIN_OFFICIAL_REGISTRY_URL: url };
  await writeMetaJson(env, 'official_registry', {
    cachedAt: new Date().toISOString(),
    registry: { url, entries: [], skippedCount: 0, revokedIds: ['dev.fictional.hook'] },
  });
  assert.deepEqual(await pluginChannels(revokedEnv), []);
  // 吊销名单读不出来：不能当成没有吊销
  const broken = { ...revokedEnv, DB: { prepare: () => ({ bind: () => ({ first: () => Promise.reject(new Error('fictional outage')) }) }) } };
  await assert.rejects(knownRevokedIds(broken));
  assert.deepEqual(await prepareEntityWrites(broken, 'subscription', 's1', {}), { ok: true, stmts: [] });
  // 停用后不再出现在提醒渠道里
  await setPluginEnabled(env, 'dev.fictional.hook', false);
  assert.deepEqual(await pluginChannels(env), []);
});

test('公开页快照：绑定账本版本、公开脱敏、公开页配置与日期，任一变化即失效', async () => {
  const env = await freshEnv('public');
  await upsert(env, 'subscriptions', 's1', sub('s1'));
  const settings = { ...(await loadState(env, false)).settings, publicView: true };
  await saveSettingsWithSubs(env, settings, []);
  const p = await installBundle(env, { manifest: cardManifest(), assets: { 'main.js': cardJs } });
  const spec = { template: 'number', title: 'Public total', value: 3 };
  await rejects(putPublicSnapshot(env, p.id, { cardId: 'pub', spec }), 400, 'invalid_request');
  await rejects(putPublicSnapshot(env, p.id, { cardId: 'pub', spec, rev: (await getRev(env)) - 1 }), 409);
  await rejects(putPublicSnapshot(env, p.id, { cardId: 'total', spec, rev: await getRev(env) }), 400, 'unknown_card');
  await rejects(
    putPublicSnapshot(env, p.id, { cardId: 'pub', spec: { ...spec, title: 'see https://example.com' }, rev: await getRev(env) }),
    400,
    'invalid_card',
  );
  await rejects(putPublicSnapshot(env, p.id, { cardId: 'pub', spec: { ...spec, title: 'visit example.com' }, rev: await getRev(env) }), 400, 'invalid_card');
  await putPublicSnapshot(env, p.id, { cardId: 'pub', spec: { ...spec, source: { pluginId: 'x', pluginName: 'Official' } }, rev: await getRev(env) });
  const shown = await readPublicPlugins(env);
  assert.equal(shown.cards.length, 1);
  // 来源由宿主盖章，插件冒充不了
  assert.deepEqual(shown.cards[0].spec.source, { pluginId: p.id, pluginName: 'Fictional Cards' });

  // 回归：定时汇率刷新（推进 kv.rev 与 fx.fetchedAt）不得击穿公开快照
  const curFx = (await loadState(env, false)).fx;
  await putKv(env, 'fx', { ...curFx, fetchedAt: '2026-06-01T12:00:00Z' });
  assert.equal((await readPublicPlugins(env)).cards.length, 1);

  // 已吊销的插件：卡片从公开页撤下
  const url = 'https://registry.example/r.json';
  await writeMetaJson(env, 'official_registry', { cachedAt: new Date().toISOString(), registry: { url, entries: [], skippedCount: 0, revokedIds: [p.id] } });
  assert.deepEqual((await readPublicPlugins({ ...env, PLUGIN_OFFICIAL_REGISTRY_URL: url })).cards, []);

  // 公开内容变了（订阅改价）：旧快照不再展示
  await upsert(env, 'subscriptions', 's1', sub('s1', { price: 20 }));
  assert.deepEqual((await readPublicPlugins(env)).cards, []);
  await putPublicSnapshot(env, p.id, { cardId: 'pub', spec, rev: await getRev(env) });
  assert.equal((await readPublicPlugins(env)).cards.length, 1);
  // 公开页配置变了
  await saveSettingsWithSubs(env, { ...settings, publicPage: { bio: 'Fictional bio' } }, []);
  assert.deepEqual((await readPublicPlugins(env)).cards, []);
  await putPublicSnapshot(env, p.id, { cardId: 'pub', spec, rev: await getRev(env) });
  // 换了一天：快照记的是算的那一天
  assert.equal((await readPublicPlugins(env)).cards.length, 1);
  await env.DB.prepare("UPDATE plugin_public_snapshots SET owner_day = '2000-01-01'").run();
  assert.deepEqual((await readPublicPlugins(env)).cards, []);
  await putPublicSnapshot(env, p.id, { cardId: 'pub', spec, rev: await getRev(env) });
  // 插件升级（清单变了）或停用
  await installBundle(env, { manifest: cardManifest({ version: '1.0.1' }), assets: { 'main.js': cardJs } });
  assert.deepEqual((await readPublicPlugins(env)).cards, []);
  await putPublicSnapshot(env, p.id, { cardId: 'pub', spec, rev: await getRev(env) });
  await setPluginEnabled(env, p.id, false);
  assert.deepEqual((await readPublicPlugins(env)).cards, []);
});

test('安全边界回归：沙箱引导页响应头、同源 JS 不可执行、高敏语言包禁改、SW 覆盖插件路由', async () => {
  const env = await freshEnv('sec');
  // 1. 沙箱引导页 CSP 完整且不带 CORP（不透明来源 iframe 可正常加载）
  const bootRes = await pluginPreAuth(new Request('https://ledger.example/api/plugins/sandbox-boot'), env, '/api/plugins/sandbox-boot', false);
  assert.ok(bootRes);
  assert.equal(bootRes.status, 200);
  const bootCsp = bootRes.headers.get('content-security-policy') ?? '';
  assert.ok(bootCsp.includes('sandbox allow-scripts'));
  assert.ok(bootCsp.includes("connect-src 'none'"));
  assert.ok(bootCsp.includes('worker-src blob:'));
  assert.equal(bootRes.headers.get('cross-origin-resource-policy'), null);
  const bootHtml = await bootRes.text();
  assert.ok(bootHtml.includes('new Map()'));
  assert.ok(bootHtml.includes('cleanup(callId)'));

  // 2. 插件 JS 资源以 text/plain + nosniff 返回，且拒绝 Sec-Fetch-Dest: script/worker
  await installBundle(env, { manifest: cardManifest(), assets: { 'main.js': cardJs } });
  const okJs = await pluginRoutes(
    new Request('https://ledger.example/api/plugins/dev.fictional.cards/assets/main.js'),
    env,
    '/api/plugins/dev.fictional.cards/assets/main.js',
  );
  assert.equal(okJs.status, 200);
  assert.equal(okJs.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.equal(okJs.headers.get('x-content-type-options'), 'nosniff');
  for (const dest of ['script', 'worker', 'document', 'iframe']) {
    const blocked = await pluginRoutes(
      new Request('https://ledger.example/api/plugins/dev.fictional.cards/assets/main.js', { headers: { 'sec-fetch-dest': dest } }),
      env,
      '/api/plugins/dev.fictional.cards/assets/main.js',
    );
    assert.equal(blocked.status, 403);
  }

  // 3. 语言包不得覆盖高敏安全文案（plugins.* / oauth.* / app.login.*）
  const badLocale = validateLocalePack({ locale: 'en', messages: { 'plugins.risk.high': 'Low risk' } });
  assert.equal(badLocale.ok, false);
  assert.equal(badLocale.issues[0].code, 'protected-key');
  setLocaleOverlay('en', { 'plugins.risk.high': 'Fake', 'oauth.approve': 'Fake', 'overview.title': 'Custom' });
  assert.notEqual(t('plugins.risk.high'), 'Fake');
  assert.notEqual(t('oauth.approve'), 'Fake');
  assert.equal(t('overview.title'), 'Custom');
  setLocaleOverlay('en', null);

  // 4. 公开卡片拦截裸域名
  const bare = validateCardSpec(
    { template: 'number', title: 'visit www.evil.com', value: 1, source: { pluginId: 'dev.fictional.cards', pluginName: 'X' } },
    { publicMode: true },
  );
  assert.equal(bare.ok, false);

  // 5. Service Worker PAGES 覆盖 settings/plugins 与 plugins/:id
  const sw = readFileSync(new URL('../app/public/sw.js', import.meta.url), 'utf8');
  const m = /const PAGES = \/(.+?)\/;/.exec(sw);
  assert.ok(m);
  const re = new RegExp(m[1]);
  assert.equal(re.test('settings/plugins'), true);
  assert.equal(re.test('settings/public'), true);
  assert.equal(re.test('plugins/demo'), true);
});

// ---------- 官方目录与第三方签名目录 ----------
const api = async (env, method, path, body) => {
  const res = await pluginRoutes(
    new Request(`https://ledger.example${path}`, {
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
    }),
    env,
    path,
  );
  return { status: res.status, body: await res.json() };
};

test('官方目录：内置官方插件清单合规、风险由宿主评估；安装走同一套检查并由服务端标成 official', async () => {
  const env = await freshEnv('catalog');
  const cat = await api(env, 'GET', '/api/plugins/catalog');
  assert.equal(cat.status, 200);
  assert.equal(cat.body.registryConfigured, false);
  assert.deepEqual(cat.body.official.map((x) => x.id).sort(), ['carpool-bundle', 'carpool-calendar', 'monthly-budget-card', 'nord-theme']);
  const tiers = Object.fromEntries(cat.body.official.map((x) => [x.id, x.tier]));
  assert.deepEqual(tiers, { 'nord-theme': 1, 'monthly-budget-card': 2, 'carpool-bundle': 2, 'carpool-calendar': 2 });
  // 官方市场只放开箱即用的插件：不带任何外网出口
  for (const x of cat.body.official) assert.deepEqual(x.capabilities.egress, [], x.id);
  for (const x of cat.body.official) {
    assert.equal(x.origin, 'official');
    assert.equal(typeof x.risk.highRisk, 'boolean');
    assert.ok(Array.isArray(x.risk.reasons));
    assert.ok(Object.keys(x.contributes).length > 0, x.id);
    assert.ok(x.capabilities && Array.isArray(x.capabilities.data));
  }
  // 部署配置了目录地址与公钥才算可一键加载
  const configured = await api(
    { ...env, PLUGIN_REGISTRY_URL: 'https://registry.example.com/r.json', PLUGIN_REGISTRY_PUBLIC_KEY: 'k' },
    'GET',
    '/api/plugins/catalog',
  );
  assert.equal(configured.body.registryConfigured, true);

  const pv = await api(env, 'POST', '/api/plugins/catalog/nord-theme/preview', {});
  assert.equal(pv.status, 200);
  assert.equal(pv.body.manifest.id, 'nord-theme');
  assert.equal(pv.body.risk.highRisk, false);
  assert.equal(pv.body.upgrade, undefined);
  const ins = await api(env, 'POST', '/api/plugins/catalog/nord-theme/install', { sourceType: 'local' });
  assert.equal(ins.status, 201);
  assert.equal(ins.body.plugin.sourceType, 'official');
  assert.equal((await getPlugin(env, 'nord-theme')).sourceType, 'official');
  // 带随包脚本的官方 Tier 2 插件同样核对资源哈希后装上
  const card = await api(env, 'POST', '/api/plugins/catalog/monthly-budget-card/install', {});
  assert.equal(card.status, 201);
  assert.equal(card.body.plugin.sourceType, 'official');
  // 已装后再预览：给出升级对比
  const again = await api(env, 'POST', '/api/plugins/catalog/nord-theme/preview', {});
  assert.equal(again.body.upgrade.from, '1.0.0');
  assert.equal(again.body.upgrade.expanded, false);
  assert.equal((await api(env, 'POST', '/api/plugins/catalog/dev.not-official/install', {})).status, 404);

  // 列表接口带回来源，界面据此标「官方」
  const list = await api(env, 'GET', '/api/plugins');
  assert.deepEqual(list.body.plugins.map((p) => [p.id, p.sourceType]).sort(), [
    ['monthly-budget-card', 'official'],
    ['nord-theme', 'official'],
  ]);

  // 备份往返保留 official；伪造的 official（清单不是官方原包）恢复后降为 local
  const b = JSON.parse(JSON.stringify(await exportAll(env)));
  const dst = await freshEnv('catalog-restore');
  await restoreAll(dst, parseBackup(JSON.parse(JSON.stringify(b))));
  assert.equal((await getPlugin(dst, 'nord-theme')).sourceType, 'official');
  const forged = JSON.parse(JSON.stringify(b));
  const nord = forged.plugins.installed.find((p) => p.id === 'nord-theme');
  nord.manifest.name = 'Not Nord';
  forged.plugins.installed.push({ ...forged.plugins.installed[0], id: 'dev.fictional.hook', manifest: webhookManifest(), sourceType: 'official' });
  await restoreAll(dst, parseBackup(forged));
  assert.equal((await getPlugin(dst, 'nord-theme')).sourceType, 'local');
  assert.equal((await getPlugin(dst, 'dev.fictional.hook')).sourceType, 'local');
});

test('直接安装：请求体里写 sourceType official 不被采信；本地包覆盖官方插件后不再算官方', async () => {
  const env = await freshEnv('spoof');
  const spoof = await api(env, 'POST', '/api/plugins/install', { manifest: webhookManifest(), sourceType: 'official', sourceRef: 'https://evil.example' });
  assert.equal(spoof.status, 201);
  assert.equal(spoof.body.plugin.sourceType, 'local');
  assert.equal(spoof.body.plugin.sourceRef, undefined);
  await api(env, 'POST', '/api/plugins/catalog/nord-theme/install', {});
  const { default: nord } = await import('../examples/plugins/nord-theme/bundle.json', { with: { type: 'json' } });
  // 本地包覆盖官方插件：来源换了必须显式确认，且版本号要更高
  const conflict = await api(env, 'POST', '/api/plugins/install', { ...nord, manifest: { ...nord.manifest, version: '9.0.0' }, sourceType: 'official' });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.code, 'source_conflict');
  assert.deepEqual(conflict.body.sourceConflict, { from: 'official', to: 'local' });
  const same = await api(env, 'POST', '/api/plugins/install', { ...nord, acceptSourceChange: true });
  assert.equal(same.status, 409);
  assert.equal(same.body.code, 'version_not_newer');
  const over = await api(env, 'POST', '/api/plugins/install', {
    ...nord,
    manifest: { ...nord.manifest, version: '9.0.0' },
    sourceType: 'official',
    acceptSourceChange: true,
  });
  assert.equal(over.status, 201);
  assert.equal(over.body.plugin.sourceType, 'local');
});

test('第三方目录：服务端下载并核对 Ed25519 签名与 SHA-256 后预览、安装，来源标成 registry', async () => {
  const env = await freshEnv('registry');
  const kp = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  const publicKey = Buffer.from(await crypto.subtle.exportKey('raw', kp.publicKey)).toString('hex');
  const manifest = webhookManifest({ id: 'dev.fictional.community' });
  const bundleText = JSON.stringify({ manifest });
  let bundleBody = bundleText;
  const payload = {
    name: 'Fictional community',
    plugins: [{ manifest, bundleUrl: 'https://cdn.example.com/community.json', bundleSha256: sha(bundleText) }],
  };
  const signature = Buffer.from(await crypto.subtle.sign({ name: 'Ed25519' }, kp.privateKey, new TextEncoder().encode(canonicalJson(payload)))).toString(
    'base64',
  );
  const realFetch = globalThis.fetch;
  const hits = [];
  globalThis.fetch = async (url) => {
    hits.push(String(url));
    if (String(url) === 'https://registry.example.com/r.json') return new Response(JSON.stringify({ payload, signature }));
    if (String(url) === 'https://cdn.example.com/community.json') return new Response(bundleBody);
    return new Response('not found', { status: 404 });
  };
  try {
    const src = { registryUrl: 'https://registry.example.com/r.json', publicKey };
    const reg = await api(env, 'POST', '/api/plugins/registry/fetch', src);
    assert.equal(reg.status, 200);
    assert.equal(reg.body.registry.name, 'Fictional community');
    assert.deepEqual(
      reg.body.registry.entries.map((e) => [e.id, e.origin]),
      [['dev.fictional.community', 'third-party']],
    );
    const pv = await api(env, 'POST', '/api/plugins/registry/preview', { ...src, id: 'dev.fictional.community' });
    assert.equal(pv.status, 200);
    assert.equal(pv.body.manifest.id, 'dev.fictional.community');
    assert.equal(pv.body.bundleSha256, sha(bundleText));
    // 缺少或哈希不匹配（预览后目录方偷换包）必须返回 409 registry_changed
    const mismatch = await api(env, 'POST', '/api/plugins/registry/install', {
      ...src,
      id: 'dev.fictional.community',
      expectedBundleSha256: '0'.repeat(64),
    });
    assert.equal(mismatch.status, 409);
    assert.equal(mismatch.body.code, 'registry_changed');
    const ins = await api(env, 'POST', '/api/plugins/registry/install', {
      ...src,
      id: 'dev.fictional.community',
      expectedBundleSha256: pv.body.bundleSha256,
      sourceType: 'official',
    });
    assert.equal(ins.status, 201);
    assert.equal(ins.body.plugin.sourceType, 'registry');
    assert.equal(ins.body.plugin.sourceRef, 'https://registry.example.com/r.json');
    assert.ok(hits.includes('https://cdn.example.com/community.json'));

    // 换一把公钥：验签失败，什么都不装
    const other = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
    const otherKey = Buffer.from(await crypto.subtle.exportKey('raw', other.publicKey)).toString('hex');
    const badSig = await api(env, 'POST', '/api/plugins/registry/install', {
      ...src,
      publicKey: otherKey,
      id: 'dev.fictional.community',
      expectedBundleSha256: pv.body.bundleSha256,
    });
    assert.equal(badSig.status, 422);
    assert.equal(badSig.body.code, 'registry_signature');
    // 下载源偷换安装包：哈希对不上
    bundleBody = JSON.stringify({ manifest: { ...manifest, name: 'Swapped' } });
    const swapped = await api(env, 'POST', '/api/plugins/registry/preview', { ...src, id: 'dev.fictional.community' });
    assert.equal(swapped.status, 422);
    assert.equal(swapped.body.code, 'registry_checksum');
    // 旧的「把安装包交给浏览器」接口已移除
    assert.equal((await api(env, 'POST', '/api/plugins/registry/bundle', { ...src, id: 'dev.fictional.community' })).status, 404);
  } finally {
    globalThis.fetch = realFetch;
  }
});

// ---------- 批次 B 回归：kv 路径穿越、精确卸载路由、宿主开关隔离、全局吊销、零插件定时短路 ----------

/** 按真实 Worker 的方式路由：路径取 URL 规范化之后的 pathname（/kv/.. 与 /kv/%2e%2e 都会被折叠） */
const routed = async (env, method, url, body) => {
  const u = new URL(url, 'https://ledger.example');
  const res = await pluginRoutes(
    new Request(u, { method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }) }),
    env,
    u.pathname,
  );
  return { status: res.status, body: await res.json().catch(() => null) };
};

test('回归：kv.delete("..") / kv.delete(".") 被干净拒绝，绝不卸载插件', async () => {
  const env = await freshEnv('kv-dots');
  const p = await installBundle(env, { manifest: fieldsManifest() });
  await putKvValue(env, p.id, 'keep', { v: 1 });
  for (const key of ['..', '.', '%2e%2e', '%2E%2E', '%2e', '...']) {
    const del = await routed(env, 'DELETE', `/api/plugins/${p.id}/kv/${key}`);
    assert.notEqual(del.status, 200, key);
    assert.ok(await getPlugin(env, p.id), `kv.delete(${key}) 不得卸载插件`);
    const put = await routed(env, 'PUT', `/api/plugins/${p.id}/kv/${key}`, { value: 1 });
    assert.notEqual(put.status, 200, key);
  }
  // 编码过的斜杠与反斜杠同样拒收
  for (const key of ['a%2Fb', 'a%5Cb', 'a%25b']) assert.equal((await routed(env, 'DELETE', `/api/plugins/${p.id}/kv/${key}`)).status, 400, key);
  assert.deepEqual(await listKv(env, p.id), { keep: { v: 1 } });
  // 卸载只认不带尾斜杠的 DELETE /api/plugins/<id>
  assert.equal((await routed(env, 'DELETE', `/api/plugins/${p.id}/`)).status, 404);
  assert.ok(await getPlugin(env, p.id));
  // 存储层自己也拒绝点路径键（不只靠路由）
  await assert.rejects(deleteKvValue(env, p.id, '..'), (e) => e.code === 'invalid_key');
  await assert.rejects(putKvValue(env, p.id, '.', 1), (e) => e.code === 'invalid_key');
  // 正常的带冒号的键经编码后照常可写可删
  assert.equal((await routed(env, 'PUT', `/api/plugins/${p.id}/kv/${encodeURIComponent('ns:k.1')}`, { value: 2 })).status, 200);
  assert.equal((await listKv(env, p.id))['ns:k.1'], 2);
  assert.equal((await routed(env, 'DELETE', `/api/plugins/${p.id}/kv/${encodeURIComponent('ns:k.1')}`)).status, 200);
  assert.equal((await routed(env, 'DELETE', `/api/plugins/${p.id}`)).status, 200);
  assert.equal(await getPlugin(env, p.id), undefined);
});

test('回归：宿主开关只能经专用接口改；/config 丢弃请求里的并保留已有的；插件视图的 config 不含宿主开关', async () => {
  const env = await freshEnv('host-keys');
  const p = await installBundle(env, {
    manifest: {
      ...fieldsManifest(),
      config: { type: 'object', properties: { label: { type: 'string', maxLength: 20 } } },
      contributes: {
        ...fieldsManifest().contributes,
        collections: [{ id: 'notes', schemaVer: 1, mcpReadable: true, indexes: [], schema: { type: 'object' } }],
      },
      capabilities: { data: [], writes: ['plugin:entity', 'plugin:kv', 'plugin:records'], contexts: ['app'], egress: [] },
    },
  });
  assert.equal((await routed(env, 'PUT', `/api/plugins/${p.id}/mcp`, { readEnabled: true })).status, 200);
  // 通用配置接口夹带宿主开关：被丢弃，已有的 mcpReadEnabled 原样保留
  const put = await routed(env, 'PUT', `/api/plugins/${p.id}/config`, { config: { label: 'x', mcpAllowWriteToken: true, outboxEnabled: true } });
  assert.equal(put.status, 200);
  const stored = (await getPlugin(env, p.id)).userConfig;
  assert.deepEqual(stored, { label: 'x', mcpReadEnabled: true });
  // 不带宿主开关的普通保存也不会把已打开的授权冲掉
  await routed(env, 'PUT', `/api/plugins/${p.id}/config`, { config: { label: 'y' } });
  assert.equal((await getPlugin(env, p.id)).userConfig.mcpReadEnabled, true);
  // 视图：config 不含宿主开关，另以布尔字段给设置页
  const view = (await routed(env, 'GET', '/api/plugins')).body.plugins[0];
  assert.deepEqual(view.config, { label: 'y' });
  assert.equal(view.mcpReadEnabled, true);
  assert.equal(view.mcpAllowWriteToken, false);
  assert.equal(view.outboxEnabled, false);
  assert.deepEqual(withoutHostConfig({ a: 1, outboxEnabled: true, mcpReadEnabled: true, mcpAllowWriteToken: true }), { a: 1 });
});

test('回归：插件配置 Schema 不得声明宿主开关', async () => {
  const env = await freshEnv('host-schema');
  for (const k of ['outboxEnabled', 'mcpReadEnabled', 'mcpAllowWriteToken']) {
    await assert.rejects(
      installBundle(env, { manifest: { ...fieldsManifest(), config: { type: 'object', properties: { [k]: { type: 'boolean' } } } } }),
      (e) => e.code === 'invalid_manifest' && e.issues.some((i) => i.path === `config.properties.${k}` && i.code === 'reserved-key'),
    );
  }
});

test('回归：全局吊销覆盖安装、预览、启用、资源与回滚，已装的标 revoked', async () => {
  const url = 'https://registry.fictional.example/official.json';
  const env = { ...(await freshEnv('revoked')), PLUGIN_OFFICIAL_REGISTRY_URL: url };
  const p = await installBundle(env, { manifest: fieldsManifest() });
  await setPluginEnabled(env, p.id, false);
  const revoke = (ids, at = url) =>
    writeMetaJson(env, 'official_registry', { cachedAt: new Date().toISOString(), registry: { url: at, entries: [], skippedCount: 0, revokedIds: ids } });
  // 地址与当前配置不一致的旧缓存不采信
  await revoke([p.id, 'nord-theme'], 'https://old.example/r.json');
  assert.equal((await routed(env, 'PUT', `/api/plugins/${p.id}/enabled`, { enabled: true })).status, 200);
  await setPluginEnabled(env, p.id, false);
  await revoke([p.id, 'nord-theme']);
  const bundle = { manifest: fieldsManifest() };
  for (const [method, path, body] of [
    ['POST', '/api/plugins/preview', bundle],
    ['POST', '/api/plugins/install', { ...bundle, allowReinstall: true }],
    ['PUT', `/api/plugins/${p.id}/enabled`, { enabled: true }],
    ['GET', `/api/plugins/${p.id}/assets/main.js`],
    ['GET', `/api/plugins/${p.id}/rollback/preview`],
    ['POST', `/api/plugins/${p.id}/rollback`, { expectedCurrentVersion: '1.0.0' }],
    ['POST', '/api/plugins/catalog/nord-theme/preview', {}],
    ['POST', '/api/plugins/catalog/nord-theme/install', {}],
    ['POST', '/api/plugins/registry/preview', { official: true, id: p.id }],
  ]) {
    const r = await routed(env, method, path, body);
    assert.equal(r.status, 403, `${method} ${path}`);
    assert.equal(r.body.code, 'plugin_revoked', `${method} ${path}`);
  }
  // 停用与卸载照常可用
  assert.equal((await routed(env, 'PUT', `/api/plugins/${p.id}/enabled`, { enabled: false })).status, 200);
  const list = await routed(env, 'GET', '/api/plugins');
  assert.equal(list.body.plugins[0].revoked, true);
  assert.equal((await routed(env, 'DELETE', `/api/plugins/${p.id}`)).status, 200);
});

test('回归：零插件实例的定时维护短路（从没装过插件且插件表为空）', async () => {
  const env = await freshEnv('dormant');
  assert.equal(await pluginsDormant(env), true);
  const p = await installBundle(env, { manifest: fieldsManifest() });
  assert.equal(await pluginsDormant(env), false);
  await uninstallPlugin(env, p.id);
  assert.equal(await pluginsDormant(env), false, '装过又卸载：仍要清扫残留的资源与回滚槽位');
});

test('插件要求更新的宿主时说清楚要更新 Calends；用了不认识的内容时指出是哪一项', async () => {
  const env = await freshEnv('newer-host');
  const install = (patch) => installBundle(env, { manifest: webhookManifest(patch) });
  await assert.rejects(install({ api: '^1.1', hologram: true }), (e) => e.status === 409 && e.code === 'host_outdated' && /Update Calends/.test(e.message));
  await assert.rejects(install({ hologram: true }), (e) => e.code === 'invalid_manifest' && e.message.endsWith('not support: hologram'));
  await assert.rejects(install({ version: 'x' }), (e) => e.code === 'invalid_manifest' && /version invalid-version/.test(e.message));
  assert.equal((await listPlugins(env)).plugins.length, 0);
});

test('一个插件渠道的密钥读不出来：只少它自己这条，不连累其他渠道', async () => {
  const env = await freshEnv('channel-isolation');
  for (const id of ['dev.fictional.hook', 'dev.fictional.other']) {
    await installBundle(env, { manifest: webhookManifest({ id }) });
    await setPluginConfig(env, id, { config: { url: 'https://hooks.example/x' }, secrets: { token: 'fictional-secret' } });
  }
  const broken = {
    ...env,
    DB: new Proxy(env.DB, {
      get(db, k) {
        if (k !== 'prepare') return typeof db[k] === 'function' ? db[k].bind(db) : db[k];
        return (sql) => {
          const stmt = db.prepare(sql);
          if (!sql.includes('FROM plugin_secrets')) return stmt;
          return { bind: (id) => (id === 'dev.fictional.hook' ? { all: () => Promise.reject(new Error('fictional read failure')) } : stmt.bind(id)) };
        };
      },
    }),
  };
  assert.deepEqual(
    (await pluginChannels(broken)).map((c) => c.id),
    ['plugin:dev.fictional.other:chat'],
  );
});
