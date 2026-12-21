// 官方插件 carpool-bundle（合租套餐）与 carpool-calendar（收款日历）：清单、资源哈希、图标与页面约束，
// 卡片脚本在各语言与缺汇率下的输出，以及在临时库上端到端跑通 安装 -> 建套餐 -> 原子组合提案写回合租 -> 日历投影读取。
// 全部使用虚构订阅、虚构成员与临时数据库。
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { after, before, test } from 'node:test';
import { createHash } from 'node:crypto';
import { openD1 } from '../docker/d1.mjs';
import { flatten, setLocale } from '../shared/i18n.ts';
import { MCP_FIELD_RE, validateCardSpec, validatePluginManifest } from '../shared/plugin-contract.ts';
import { maskForPlugin } from '../shared/plugin-mask.ts';
import core from '../shared/locales/en/core.json' with { type: 'json' };
import server from '../shared/locales/en/server.json' with { type: 'json' };
import mcp from '../shared/locales/en/mcp.json' with { type: 'json' };
import { ensureMigrated } from '../worker/migrate.ts';
import { loadState, remove, upsert } from '../worker/store.ts';
import { officialCatalog } from '../worker/plugins/catalog.ts';
import { pluginRoutes } from '../worker/plugins/routes.ts';
import { confirmProposal, createProposal } from '../worker/plugins/proposals.ts';
import { getPlugin } from '../worker/plugins/store.ts';

const sha = (s) => createHash('sha256').update(s).digest('hex');
const root = new URL('../examples/plugins/', import.meta.url);
const read = (dir, file) => readFileSync(new URL(`${dir}/${file}`, root), 'utf8');
const bundleOf = (dir) => JSON.parse(read(dir, 'bundle.json'));
const PLUGINS = {
  'carpool-bundle': ['main.js', 'page.html', 'icon.svg'],
  'carpool-calendar': ['page.html', 'icon.svg'],
};

const dirs = [];
async function freshEnv(name) {
  const d = mkdtempSync(join(tmpdir(), `calends-plugin-carpool-${name}-`));
  dirs.push(d);
  const env = { DB: openD1(join(d, 'test.sqlite')) };
  await ensureMigrated(env);
  return env;
}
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
const sub = (id, patch = {}) => ({
  id,
  name: `Fictional ${id}`,
  category: 'Software',
  tags: [],
  price: 12,
  currency: 'USD',
  cycle: { unit: 'month', every: 1 },
  start: '2026-01-01',
  status: 'active',
  ...patch,
});

before(() => setLocale('en', [flatten('core', core), flatten('server', server), flatten('mcp', mcp)]));
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** mcpReadable 集合的属性名逐层递归都必须是标识符 */
function fieldNames(schema, out = []) {
  for (const [k, v] of Object.entries(schema.properties ?? {})) {
    out.push(k);
    fieldNames(v, out);
  }
  if (schema.items) fieldNames(schema.items, out);
  return out;
}

test('两款官方合租插件：清单合法、资源与磁盘一致且哈希精确、不联网、图标安全、页面自适应且无禁用符号', () => {
  for (const [dir, files] of Object.entries(PLUGINS)) {
    const bundle = bundleOf(dir);
    const v = validatePluginManifest(bundle.manifest);
    assert.equal(v.ok, true, `${dir}: ${JSON.stringify(v.issues)}`);
    assert.equal(v.value.id, dir);
    assert.equal(v.value.version, '1.0.0');
    assert.equal(v.value.api, '^1.0');
    assert.equal(v.value.tier, 2);
    assert.equal(v.value.author, 'Calends');
    assert.equal(v.value.icon, 'icon.svg');
    assert.deepEqual(v.value.capabilities.contexts, ['app']);
    assert.deepEqual(v.value.capabilities.egress, []);
    assert.deepEqual(Object.keys(bundle.assets).sort(), [...files].sort());
    assert.deepEqual(Object.keys(bundle.manifest.assets).sort(), [...files].sort());
    for (const f of files) {
      const text = read(dir, f);
      assert.equal(bundle.assets[f], text, `${dir}/${f} matches the file on disk`);
      assert.equal(bundle.manifest.assets[f], sha(text), `${dir}/${f} sha256`);
    }
    for (const f of [...files, 'README.md', 'bundle.json'])
      assert.doesNotMatch(read(dir, f), /\u00b7|\u2728|sparkle/iu, `${dir}/${f} has no middle dot or sparkles`);

    const svg = read(dir, 'icon.svg');
    assert.ok(Buffer.byteLength(svg) <= 4096, `${dir} icon is ${Buffer.byteLength(svg)} bytes`);
    assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 64 64"/);
    assert.doesNotMatch(svg, /<script|<foreignObject|\bhref\b|\son[a-z]+=|<image|<use|@import|url\((?!#)/i);

    const html = read(dir, 'page.html');
    assert.doesNotMatch(
      html,
      /<script[^>]*\ssrc=|<link\b|<iframe\b|https?:\/\/(?!www\.w3\.org\/2000\/svg)|localStorage|fetch\(|XMLHttpRequest|WebSocket|100vh|innerHTML|eval\(/,
    );
    for (const call of ['getContext', 'getData', 'ui.resize', 'ui.navigate', 'ui.attachReceiptFiles', 'ResizeObserver'])
      assert.ok(html.includes(call), `${dir} page uses ${call}`);
    // 颜色只走宿主同步的语义令牌：页面里不写死任何十六进制或 rgb 颜色
    assert.doesNotMatch(html.replace(/<script>[\s\S]*<\/script>/, ''), /#[0-9a-f]{3,8}\b|rgba?\(/i, `${dir} hard-codes no colors`);
    for (const token of ['--card', '--label', '--line', '--accent', '--ink', '--on-ink', '--gain', '--loss', '--orange', '--radius-pill', '--font-sans'])
      assert.ok(html.includes(`var(${token}`), `${dir} uses ${token}`);
    assert.match(html, /@media \(max-width: 560px\)/);
  }

  const b = validatePluginManifest(bundleOf('carpool-bundle').manifest).value;
  assert.deepEqual(b.capabilities.writes, ['plugin:records', 'proposal:write']);
  for (const scope of ['subscriptions:summary', 'subscriptions:charges', 'people:summary', 'share:summary', 'share:collections', 'fx:rates'])
    assert.ok(b.capabilities.data.includes(scope), scope);
  assert.deepEqual(b.contributes.views, [{ id: 'bundles', slot: 'family.mode', title: 'Bundles', entry: 'page.html' }]);
  assert.deepEqual(
    b.contributes.cards.map((c) => [c.id, c.slot]),
    [['summary', 'overview']],
  );
  assert.deepEqual(
    b.contributes.collections.map((c) => [c.id, c.schemaVer, c.indexes, c.mcpReadable, c.refs]),
    [
      ['bundles', 1, ['status'], true, { subscriptionIdFields: ['subscriptionIds'] }],
      ['memberships', 1, ['bundleId', 'personKey', 'status'], true, { subscriptionIdFields: ['coveredSubIds'] }],
    ],
  );
  for (const c of b.contributes.collections) for (const k of fieldNames(c.schema)) assert.match(k, MCP_FIELD_RE, `${c.id}.${k}`);
  const page = read('carpool-bundle', 'page.html');
  for (const call of ['records.query', 'records.put', 'records.batch', 'proposeBatch', "'set_share'", "'save_share_member'", "'record_receivable'"])
    assert.ok(page.includes(call), `bundle page uses ${call}`);

  const c = validatePluginManifest(bundleOf('carpool-calendar').manifest).value;
  assert.deepEqual(c.capabilities.writes, ['proposal:write']);
  for (const scope of ['subscriptions:summary', 'share:summary', 'share:collections', 'fx:rates']) assert.ok(c.capabilities.data.includes(scope), scope);
  assert.deepEqual(c.contributes.views, [{ id: 'calendar', slot: 'family.view', title: 'Calendar', entry: 'page.html' }]);
  assert.equal(c.main, undefined);
  assert.ok(read('carpool-calendar', 'page.html').includes("C.propose('record_receivable'"));

  // 默认官方市场共 4 款，全部可装、不联网
  assert.deepEqual(
    officialCatalog()
      .map((x) => x.id)
      .sort(),
    ['carpool-bundle', 'carpool-calendar', 'monthly-budget-card', 'nord-theme'],
  );
});

/** 在隔离的 VM 上下文里加载卡片脚本，模拟宿主 Worker 里的 calends.card 注册表 */
function loadCards() {
  const cards = {};
  // 宿主经 postMessage 拿到的是结构化克隆：这里同样按 JSON 往返，去掉 VM 上下文的原型
  const register = (id, fn) => (cards[id] = (input) => JSON.parse(JSON.stringify(fn(input))));
  runInNewContext(read('carpool-bundle', 'main.js'), { calends: { card: register } }, { timeout: 500 });
  return cards;
}
const cardData = (rates) => ({
  overview: { baseCurrency: 'CNY', today: '2026-12-21', subscriptionCount: 3, activeCount: 3, monthly: 100 },
  subscriptions: [
    { id: 'sa', name: 'Fictional A', price: 20, currency: 'USD', cycle: { unit: 'month', every: 1 }, status: 'active' },
    { id: 'sb', name: 'Fictional B', price: 120, currency: 'CNY', cycle: { unit: 'year', every: 1 }, status: 'active' },
  ],
  shares: [
    { subscriptionId: 'sa', role: 'owner', seats: 4, memberCount: 2, activeMemberCount: 2 },
    { subscriptionId: 'sb', role: 'owner', seats: 4, memberCount: 1, activeMemberCount: 1 },
  ],
  shareCollections: [
    {
      subscriptionId: 'sa',
      memberId: 'm1',
      personId: 'p1',
      name: 'Fictional Ann',
      status: 'owed',
      currency: 'USD',
      pendingAmount: 5,
      paidCount: 1,
      fee: 5,
      feeCurrency: 'USD',
      billEvery: 1,
      receipts: [],
    },
    {
      subscriptionId: 'sa',
      memberId: 'm2',
      name: 'Fictional Bo',
      status: 'settled',
      currency: 'USD',
      pendingAmount: 0,
      paidCount: 2,
      fee: 5,
      feeCurrency: 'USD',
      billEvery: 1,
      receipts: [],
    },
    {
      subscriptionId: 'sb',
      memberId: 'm3',
      personId: 'p1',
      name: 'Fictional Ann',
      status: 'owed',
      currency: 'CNY',
      pendingAmount: 30,
      paidCount: 0,
      fee: 30,
      feeCurrency: 'CNY',
      billEvery: 12,
      receipts: [],
    },
  ],
  fx: { base: 'USD', rates },
});

test('合租套餐卡片：五种语言都产出合法 CardSpec，按本位币聚合；缺汇率时明确提示，绝不静默当 0', () => {
  const cards = loadCards();
  assert.deepEqual(Object.keys(cards), ['summary']);
  const titles = new Set();
  for (const locale of ['zh-CN', 'zh-TW', 'zh-HK', 'en', 'ja', 'ko', 'de']) {
    const out = cards.summary({ slot: 'overview', cardId: 'summary', today: '2026-12-21', locale, config: {}, data: cardData({ USD: 1, CNY: 7 }) });
    const r = validateCardSpec(out);
    assert.equal(r.ok, true, `${locale}: ${JSON.stringify(r.issues)}`);
    assert.equal(out.template, 'rows');
    titles.add(out.title);
    assert.doesNotMatch(JSON.stringify(out), /\u00b7|\u2728/u);
  }
  assert.ok(titles.has('合租回收') && titles.has('Carpool collections') && titles.has('シェア回収') && titles.has('공유 회수'));

  const en = cards.summary({ locale: 'en', data: cardData({ USD: 1, CNY: 7 }) });
  // 待收：5 USD = 35 CNY + 30 CNY = 65 CNY；两人里 Ann（同一名册人员）只算一次
  assert.deepEqual(en.rows[0], { label: 'To collect', value: '65.00 CNY', note: '1 person owes' });
  // 每年约定回收：(5 + 5) USD x 12 = 840 CNY + 30 CNY = 870 CNY；成本：20 USD x 12 = 1680 CNY + 120 CNY = 1800 CNY
  assert.equal(en.rows[1].value, '870.00 CNY');
  assert.equal(en.rows[2].value, '1800.00 CNY');
  assert.equal(en.rows[3].value, '-930.00 CNY');
  assert.deepEqual(en.rows[4], { label: 'Shared plans', value: 2, note: '3 members aboard' });
  assert.equal(en.note, undefined);

  // 缺 USD 汇率：金额一律显示「缺汇率」，不出现 0.00，也不把能算的部分冒充总数
  const missing = cards.summary({ locale: 'zh-CN', data: cardData({ CNY: 7 }) });
  assert.equal(validateCardSpec(missing).ok, true);
  for (const row of missing.rows.slice(0, 4)) assert.equal(row.value, '缺汇率');
  assert.match(missing.note, /缺汇率/);
  assert.doesNotMatch(JSON.stringify(missing), /0\.00/);

  // 宿主算不出的待收（pendingAmount 为 null）：提示部分无法计算，不当成已结清
  const d = cardData({ USD: 1, CNY: 7 });
  d.shareCollections[2].pendingAmount = null;
  d.shareCollections[2].fee = null;
  const partial = cards.summary({ locale: 'en', data: d });
  assert.equal(partial.rows[0].value, '35.00 CNY');
  assert.equal(partial.rows[0].note, '1 person owes');
  assert.match(partial.note, /cannot be computed/);

  // 没有我组织的合租：合法的空卡
  const empty = cards.summary({ locale: 'ko', data: { shares: [], shareCollections: [], fx: { base: 'USD', rates: {} } } });
  assert.equal(validateCardSpec(empty).ok, true);
  assert.equal(empty.note, '직접 운영하는 공유가 아직 없습니다');
});

test('端到端：官方目录安装合租套餐 -> 建套餐 -> 原子组合提案写回各订阅的合租 -> 打包收款 -> 收款日历投影读取', async () => {
  const env = await freshEnv('e2e');
  const triggers = async () => (await env.DB.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'trigger'").first()).n;
  assert.equal(await triggers(), 15);
  await upsert(env, 'subscriptions', 'sa', sub('sa', { price: 20 }));
  await upsert(env, 'subscriptions', 'sb', sub('sb', { price: 10 }));

  // 从官方市场安装：服务端标 official，资源核对哈希后落库
  const ins = await api(env, 'POST', '/api/plugins/catalog/carpool-bundle/install', {});
  assert.equal(ins.status, 201, JSON.stringify(ins.body));
  assert.equal(ins.body.plugin.sourceType, 'official');
  assert.equal((await getPlugin(env, 'carpool-bundle')).status, 'enabled');

  // 建套餐：页面同一份数据结构，乐观锁 expectedVersion 0
  const coreRev = (await loadState(env, false)).rev;
  const bundle = {
    name: 'Fictional media bundle',
    status: 'active',
    subscriptionIds: ['sa', 'sb'],
    seats: 4,
    currency: 'USD',
    billEvery: 1,
    defaultFee: 9,
    splitMode: 'auto',
    services: [
      { serviceId: 'svc1', label: 'Fictional sa', subscriptionId: 'sa', from: '2026-12-01' },
      { serviceId: 'svc2', label: 'Fictional sb', subscriptionId: 'sb', from: '2026-12-01' },
    ],
  };
  const put = await api(env, 'PUT', '/api/plugins/carpool-bundle/records/bundles/b1', { data: bundle, expectedVersion: 0 });
  assert.equal(put.status, 200, JSON.stringify(put.body));
  assert.equal((await loadState(env, false)).rev, coreRev, 'plugin records never bump the core ledger rev');
  // 不合 Schema 的套餐（座位数 1）整条拒绝
  const bad = await api(env, 'PUT', '/api/plugins/carpool-bundle/records/bundles/b2', { data: { ...bundle, seats: 1 }, expectedVersion: 0 });
  assert.equal(bad.status, 400);

  // 添加打包成员：两车先开合租，再各加同一个新成员（按 2:1 成本比例拆 9 = 6 + 3），一次确认、整批写入
  const steps = [
    { action: 'set_share', args: { subscription: 'sa', role: 'owner', seats: 4 } },
    { action: 'set_share', args: { subscription: 'sb', role: 'owner', seats: 4 } },
    { action: 'save_share_member', args: { subscription: 'sa', name: 'Fictional Ann', fee: 6, fee_currency: 'USD', bill_every: 1, joined: '2026-12-01' } },
    { action: 'save_share_member', args: { subscription: 'sb', name: 'Fictional Ann', fee: 3, fee_currency: 'USD', bill_every: 1, joined: '2026-12-01' } },
  ];
  const view = await createProposal(env, 'carpool-bundle', { steps });
  assert.equal(view.steps.length, 4);
  assert.deepEqual(view.createdPeople, ['Fictional Ann']);
  const done = await confirmProposal(env, view.proposalId);
  const added = done.results.filter((r) => r.action === 'save_share_member');
  assert.equal(added.length, 2);
  let st = await loadState(env, false);
  const sa = st.subscriptions.find((s) => s.id === 'sa');
  const sb = st.subscriptions.find((s) => s.id === 'sb');
  assert.equal(sa.share.role, 'owner');
  assert.equal(sb.share.role, 'owner');
  assert.deepEqual([sa.share.members[0].fee, sb.share.members[0].fee], [6, 3]);
  assert.equal(sa.share.members[0].personId, sb.share.members[0].personId, 'one roster person for the whole batch');
  assert.equal(st.people.filter((p) => p.name === 'Fictional Ann').length, 1);

  const membership = {
    bundleId: 'b1',
    personKey: `p:${sa.share.members[0].personId}`,
    personId: sa.share.members[0].personId,
    name: 'Fictional Ann',
    coveredSubIds: ['sa', 'sb'],
    fee: 9,
    currency: 'USD',
    billEvery: 1,
    splitMode: 'auto',
    splits: [
      { subscriptionId: 'sa', amount: 6 },
      { subscriptionId: 'sb', amount: 3 },
    ],
    links: added.map((r) => ({ subscriptionId: r.subscriptionId, memberId: r.memberId })),
    status: 'active',
  };
  assert.equal((await api(env, 'PUT', '/api/plugins/carpool-bundle/records/memberships/m1', { data: membership, expectedVersion: 0 })).status, 200);

  // 打包收款：一笔 9 USD 按拆账拆回两条订阅，各得一个收款 ID
  const collect = await createProposal(env, 'carpool-bundle', {
    steps: added.map((r) => ({
      action: 'record_receivable',
      args: { subscription: r.subscriptionId, member: r.memberId, count: 1, amount: r.subscriptionId === 'sa' ? 6 : 3, currency: 'USD', date: '2026-12-05' },
    })),
  });
  const paid = await confirmProposal(env, collect.proposalId);
  assert.deepEqual(
    paid.results.map((r) => [r.action, r.subscriptionId, r.date, typeof r.receiptId]),
    [
      ['record_receivable', 'sa', '2026-12-05', 'string'],
      ['record_receivable', 'sb', '2026-12-05', 'string'],
    ],
  );

  // 收款日历：从官方市场安装，按自己的授权读到两条合租的收款与待收
  const cal = await api(env, 'POST', '/api/plugins/catalog/carpool-calendar/install', {});
  assert.equal(cal.status, 201, JSON.stringify(cal.body));
  st = await loadState(env, false);
  const grants = (await getPlugin(env, 'carpool-calendar')).grantedCaps.data;
  const proj = maskForPlugin(st, grants, 'app', { today: '2026-12-21' });
  assert.equal(proj.charges, undefined, 'the calendar never reads raw charges');
  assert.equal(proj.people, undefined, 'the calendar never reads the roster');
  assert.deepEqual(proj.shares.map((s) => [s.subscriptionId, s.role, s.activeMemberCount]).sort(), [
    ['sa', 'owner', 1],
    ['sb', 'owner', 1],
  ]);
  const rows = proj.shareCollections.map((c) => [c.subscriptionId, c.name, c.receipts.map((r) => [r.id, r.date, r.amount])]).sort();
  assert.deepEqual(rows, [
    ['sa', 'Fictional Ann', [[paid.results[0].receiptId, '2026-12-05', 6]]],
    ['sb', 'Fictional Ann', [[paid.results[1].receiptId, '2026-12-05', 3]]],
  ]);

  // 套餐记录读取：删掉一条底层订阅后标出失效引用，页面据此温和提示
  await remove(env, 'subscriptions', 'sb');
  const q = await api(env, 'GET', '/api/plugins/carpool-bundle/records/bundles');
  assert.equal(q.status, 200);
  assert.deepEqual(
    q.body.records.map((r) => [r.id, r.danglingRefs]),
    [['b1', ['sb']]],
  );
  assert.equal(await triggers(), 15, 'installing official plugins adds no SQLite triggers');
});
