// 插件操作（list / describe / run_plugin_tool）：授权与渐进式披露、预览与写入一致、原子提交、同一计划只写一次、
// 与网页拆账结果一致、助手同一轮草稿相连、清单校验与风险扩大。全部使用虚构数据。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { memberRate } from '../shared/billing.ts';
import { fitsCurrency, splitByCost, splitByWeight } from '../shared/split.ts';
import { evalExpr, TOOL_LEDGER_ACTIONS } from '../shared/plugin-tools.ts';
import { validatePluginManifest } from '../shared/plugin-contract.ts';
import { remainingFailures } from '../shared/assistant-result.ts';
import { mcpHandler } from '../worker/ai/mcp.ts';
import { TOOLS } from '../worker/ai/mcp-tools.ts';
import { apply, ApplyUncertainError, confirmationArgs } from '../worker/ai/assistant.ts';
import { getRev, loadState, putKv, upsert } from '../worker/store.ts';
import { pluginMcpTools } from '../worker/plugins/mcp.ts';
import { PROPOSAL_ACTIONS, confirmProposal } from '../worker/plugins/proposals.ts';
import { COMMUNITY_INDEX_KEY } from '../worker/plugins/github.ts';
import { putRecord } from '../worker/plugins/records.ts';
import { writeMetaJson } from '../worker/plugins/registry.ts';
import { getPlugin, installBundle, setPluginConfig, setPluginEnabled, riskExpansion, uninstallPlugin } from '../worker/plugins/store.ts';
import { PLUGIN_NAMES_HINT } from '../worker/plugins/discovery.ts';
import { ledger, sub, today, installHarness } from './plugin-official-harness.mjs';

installHarness();

const PID = 'carpool-bundle';
const NAMES = ['list_plugin_tools', 'describe_plugin_tool', 'run_plugin_tool'];
const RATES = { USD: 1, CNY: 7, JPY: 150 };
const SUBS = () => [sub('sa', { price: 20 }), sub('sb', { price: 10 }), sub('sc', { price: 70, currency: 'CNY' })];

let rpcId = 0;
async function rpc(env, scope, method, params = {}) {
  const res = await mcpHandler(
    new Request('https://ledger.example/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
    }),
    env,
    { scope },
  );
  const body = await res.json();
  return body.result ?? body.error;
}
const names = async (env, scope) => (await rpc(env, scope, 'tools/list')).tools.map((x) => x.name);
const call = (env, name, args = {}, scope = 'write') => rpc(env, scope, 'tools/call', { name, arguments: args });
const ok = async (env, args, plugin_id = PID) => {
  const r = await call(env, 'run_plugin_tool', { plugin_id, ...args });
  assert.ok(!r.isError && r.structuredContent, JSON.stringify(r));
  return r.structuredContent;
};
const denied = async (env, args, re, plugin_id = PID) => {
  const r = await call(env, 'run_plugin_tool', { plugin_id, ...args });
  assert.equal(r.isError, true, JSON.stringify(r));
  assert.match(r.content[0].text, re);
};
/** 预览后按计划写入 */
const save = async (env, tool, input, plugin_id) => {
  const pv = await ok(env, { tool, input, dry_run: true }, plugin_id);
  return { pv, done: await ok(env, { tool, plan: pv.plan, dry_run: false }, plugin_id) };
};
const setup = async (opts = {}) => {
  const L = await ledger(PID, { subs: SUBS(), rates: RATES, ...opts });
  await putKv(L.env, 'fx', { base: 'USD', rates: opts.rates ?? RATES, fetchedAt: today });
  await setPluginConfig(L.env, PID, { grants: { mcpToolsEnabled: true } });
  return L;
};
const BUNDLE = { name: 'Fictional media', subscriptions: ['sa', 'Fictional sb'], seats: 4, price: 9, currency: 'usd' };
const shareOf = async (env, id) => (await loadState(env, false)).subscriptions.find((s) => s.id === id).share;

test('渐进式披露：默认一个不加；打开后只加固定三个，只给能写的调用方；停用与吊销后消失', async () => {
  const L = await ledger(PID, { subs: SUBS() });
  const { env } = L;
  assert.deepEqual(TOOL_LEDGER_ACTIONS, [...PROPOSAL_ACTIONS]);
  assert.equal((await names(env, 'write')).length, TOOLS.length);
  assert.equal((await call(env, 'list_plugin_tools')).code, -32602);
  let info = (await call(env, 'get_settings')).structuredContent;
  assert.deepEqual(info.plugins, [{ id: PID, version: L.manifest.version, enabled: true, ai_read: false, ai_tools: false }]);

  const on = await L.call('PUT', `/api/plugins/${PID}/mcp/tools`, { enabled: true });
  assert.equal(on.plugin.mcpToolsEnabled, true);
  assert.equal(on.plugin.mcpReadEnabled, false);
  assert.deepEqual((await names(env, 'write')).slice(TOOLS.length), NAMES);
  assert.ok(!(await names(env, 'read')).some((x) => NAMES.includes(x)));
  assert.equal((await call(env, 'run_plugin_tool', { plugin_id: PID, tool: 'create-bundle', dry_run: true }, 'read')).code, -32602);
  assert.deepEqual(
    (await pluginMcpTools(env, { client: 'assistant', scope: 'write' })).map((x) => x.name),
    NAMES,
  );
  info = (await call(env, 'get_settings')).structuredContent;
  assert.equal(info.plugins[0].ai_tools, true);

  const listed = (await call(env, 'list_plugin_tools')).structuredContent;
  assert.equal(listed.untrustedPluginData, true);
  assert.deepEqual(
    listed.tools.map((x) => x.tool),
    ['create-bundle', 'add-member', 'update-bundle'],
  );
  assert.ok(!JSON.stringify(listed).includes('minLength'), '列表不带输入格式');
  const one = (await call(env, 'describe_plugin_tool', { plugin_id: PID, tool: 'add-member' })).structuredContent;
  assert.deepEqual(one.input_schema.required, ['bundle', 'member']);
  assert.ok(!('steps' in one));

  // 核心工具按名字找不到插件记录：能用时多一句提示，关掉就没有
  const hinted = async (scope) => (await rpc(env, scope, 'initialize')).instructions.includes(PLUGIN_NAMES_HINT);
  assert.deepEqual([await hinted('write'), await hinted('read')], [true, false]);
  await setPluginEnabled(env, PID, false);
  assert.equal((await names(env, 'write')).length, TOOLS.length);
  assert.equal(await hinted('write'), false);
  await setPluginEnabled(env, PID, true);
  const url = 'https://registry.example/index.json';
  const guarded = { ...env, PLUGIN_OFFICIAL_REGISTRY_URL: url };
  const meta = (revokedIds) => ({ cachedAt: new Date().toISOString(), registry: { url, entries: [], skippedCount: 0, revokedIds } });
  await writeMetaJson(guarded, 'official_registry', meta([]));
  assert.equal((await names(guarded, 'write')).length, TOOLS.length + 3);
  await writeMetaJson(guarded, 'official_registry', meta([PID]));
  assert.equal((await names(guarded, 'write')).length, TOOLS.length);
});

test('新建套餐：预览不写入；没有计划不能写；写入与预览一致；同一计划只写一次', async () => {
  const L = await setup();
  const { env } = L;
  const rev = await getRev(env);
  const pv = await ok(env, { tool: 'create-bundle', input: BUNDLE, dry_run: true });
  assert.deepEqual(await L.records('bundles'), []);
  assert.deepEqual(
    pv.summary.map((x) => x.value),
    ['Fictional media', ['Fictional sa', 'Fictional sb'], 4, 9],
  );
  assert.deepEqual([pv.summary[3].currency, pv.summary[3].months], ['USD', 1]);
  assert.deepEqual(pv.steps, []);

  await denied(env, { tool: 'create-bundle', input: BUNDLE, dry_run: false }, /preview first/);
  await denied(env, { tool: 'create-bundle', input: { ...BUNDLE, price: 1 }, plan: pv.plan, dry_run: false }, /differs/);
  await denied(env, { tool: 'add-member', plan: pv.plan, dry_run: false }, /unknown plan/);
  await assert.rejects(confirmProposal(env, pv.plan), '插件页面的确认接口不认操作票据');

  const done = await ok(env, { tool: 'create-bundle', plan: pv.plan, dry_run: false });
  const [rec] = await L.records('bundles');
  assert.equal(rec.id, pv.records[0].id);
  assert.deepEqual(rec.data, pv.records[0].data);
  assert.deepEqual([rec.data.splitMode, rec.data.status, rec.data.services.length], ['auto', 'active', 2]);
  const again = await ok(env, { tool: 'create-bundle', plan: pv.plan, dry_run: false });
  assert.deepEqual(again, { ...done, already_saved: true });
  assert.equal((await L.records('bundles')).length, 1);
  assert.equal(await getRev(env), rev, '只写插件记录，不动账本版本');
  await denied(env, { tool: 'create-bundle', input: BUNDLE, dry_run: true }, /already exists/);
  // 网页能照常打开这份套餐
  assert.match(await (await L.open('bundles')).html(), /Fictional media/);
});

test('添加成员：账本与记录一起写入，结果与网页同样操作一致', async () => {
  for (const [currency, price, seats] of [
    ['USD', 10, 4],
    ['JPY', 1000, 5],
  ]) {
    const web = await setup();
    const ai = await setup();
    const input = { ...BUNDLE, subscriptions: ['sa', 'sb', 'sc'], currency, price, seats };
    const { done } = await save(ai.env, 'create-bundle', input);
    const form = await web.open('edit');
    await form.submit('bundle', { name: BUNDLE.name, subs: ['sa', 'sb', 'sc'], seats, every: '1', fee: price, currency, manual: false });
    const [webBundle] = await web.records('bundles');
    const [aiBundle] = await ai.records('bundles');
    const strip = (d) => ({ ...d, services: d.services.map(({ label, subscriptionId }) => ({ label, subscriptionId })) });
    assert.deepEqual(strip(aiBundle.data), strip(webBundle.data));

    const add = await web.open('member', { bundleId: webBundle.id });
    await add.submit('member', { name: 'Fictional Ann' });
    const some = await web.open('member', { bundleId: webBundle.id });
    await some.submit('member', { name: 'Fictional Bo', all: false, subs: ['sa', 'sc'] });
    const { pv } = await save(ai.env, 'add-member', { bundle: 'fictional MEDIA', member: 'Fictional Ann' });
    assert.deepEqual(pv.created_people, ['Fictional Ann']);
    assert.equal(pv.steps.length, 6, '三条订阅各开合租、各加成员');
    await save(ai.env, 'add-member', { bundle: done.records[0].id, member: 'Fictional Bo', subscriptions: ['sc', 'sa'] });

    const view = async (L) => {
      const ms = (await L.records('memberships')).sort((a, b) => a.data.name.localeCompare(b.data.name));
      const st = await loadState(L.env, false);
      const byId = (a, b) => a.subscriptionId.localeCompare(b.subscriptionId);
      return ms.map(({ data: d }) => ({
        name: d.name,
        fee: d.fee,
        currency: d.currency,
        billEvery: d.billEvery,
        splitMode: d.splitMode,
        status: d.status,
        splits: [...d.splits].sort(byId),
        booked: [...d.links].sort(byId).map((l) => {
          const share = st.subscriptions.find((s) => s.id === l.subscriptionId).share;
          const m = share.members.find((x) => x.id === l.memberId);
          assert.equal(m.personId, d.personId);
          assert.equal(d.personKey, `p:${d.personId}`);
          return [l.subscriptionId, share.role, share.seats, m.name, m.fee, m.feeCurrency, m.billEvery];
        }),
      }));
    };
    assert.deepEqual(await view(ai), await view(web), currency);
  }
});

test('拆账与插件网页代码随机对拍：同样输入得到同样结果，合计等于总额', () => {
  const src = readFileSync(new URL('../examples/plugins/carpool-bundle/main.js', import.meta.url), 'utf8');
  const cut = (from, to) => {
    const i = src.indexOf(from);
    const j = src.indexOf(to, i);
    assert.ok(i >= 0 && j > i, from);
    return src.slice(i, j);
  };
  const code = `${cut('const DAYS_PER_MONTH', 'const BILLING')}\n${cut('const converter', 'const money')}\n${cut('const ZERO_DECIMALS', 'const bundleSplit')}\nreturn { split, autoSplit };`;
  const web = new Function(code)();
  let seed = 7;
  // mulberry32：低位也均匀，6 条订阅、4 倍周期这类组合都要抽得到
  const rnd = (n) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let x = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) % n;
  };
  const drawn = new Set();
  const currencies = ['USD', 'CNY', 'JPY', 'KRW', 'XYZ'];
  const fx = { base: 'USD', rates: { USD: 1, CNY: 7.13, JPY: 151.7 } };
  for (let i = 0; i < 3000; i++) {
    const ids = Array.from({ length: 1 + rnd(6) }, (_, k) => `s${k}`);
    const cur = currencies[rnd(5)];
    drawn.add(`n${ids.length}`);
    const total = rnd(200000) / 100;
    const list = ids.map((id) => ({
      id,
      price: rnd(5000) / 100,
      currency: currencies[rnd(5)],
      cycle: { unit: ['month', 'year', 'week', 'day', 'lifetime'][rnd(5)], every: 1 + rnd(4) },
    }));
    list.forEach((x) => drawn.add(`e${x.cycle.every}`));
    const subs = new Map(list.map((s) => [s.id, s]));
    const plain = (x) => Object.fromEntries(x.map((p) => [p.subscriptionId, p.amount]));
    const mine = splitByCost(total, ids, subs, cur, fx);
    assert.deepEqual(plain(mine), web.autoSplit({ fx, subs }, total, ids, cur).parts);
    const factor = ['JPY', 'KRW'].includes(cur) ? 1 : 100;
    const sum = (xs) => xs.reduce((n, x) => n + Math.round(x.amount * factor), 0);
    assert.equal(sum(mine), Math.round(total * factor), `${total} ${cur}`);
    const w = ids.map(() => rnd(900) / 100);
    assert.equal(sum(splitByWeight(total, ids, w, cur)), Math.round(total * factor));
    assert.deepEqual(
      plain(splitByWeight(total, ids, w, cur)),
      web.split(total, ids, (id) => w[ids.indexOf(id)], cur),
    );
  }
  assert.equal(drawn.size, 10, '1 到 6 条订阅、1 到 4 倍周期都要抽到');
});

test('手动拆账、改套餐、归档：只改给到的字段，合计不对就拒绝，成员原价不动', async () => {
  const L = await setup();
  const { env } = L;
  await denied(
    env,
    {
      tool: 'create-bundle',
      dry_run: true,
      input: {
        ...BUNDLE,
        splits: [
          { subscription: 'sa', amount: 5 },
          { subscription: 'sb', amount: 0 },
        ],
      },
    },
    /adds up to 5, not 9 USD/,
  );
  const splits = [
    { subscription: 'Fictional sa', amount: 5 },
    { subscription: 'sb', amount: 4 },
  ];
  await save(env, 'create-bundle', { ...BUNDLE, splits });
  await save(env, 'add-member', { bundle: BUNDLE.name, member: 'Fictional Ann' });
  const [before] = await L.records('bundles');
  assert.deepEqual(
    [before.data.splitMode, before.data.manualSplits],
    [
      'manual',
      [
        { subscriptionId: 'sa', amount: 5 },
        { subscriptionId: 'sb', amount: 4 },
      ],
    ],
  );
  await denied(env, { tool: 'update-bundle', dry_run: true, input: { bundle: BUNDLE.name } }, /nothing would change/);
  await denied(env, { tool: 'update-bundle', dry_run: true, input: { bundle: BUNDLE.name, price: 12 } }, /adds up to 9, not 12/);
  const { pv } = await save(env, 'update-bundle', { bundle: BUNDLE.name, price: 12, split: 'auto', name: 'Fictional duo' });
  assert.deepEqual(Object.keys(pv.records[0].changes).sort(), ['defaultFee', 'manualSplits', 'name', 'splitMode']);
  const [rec] = await L.records('bundles');
  assert.ok(!('manualSplits' in rec.data));
  assert.deepEqual(rec.data.services, before.data.services);
  assert.equal((await L.records('memberships'))[0].data.fee, 9);
  await save(env, 'update-bundle', { bundle: rec.id, status: 'archived' });
  await denied(env, { tool: 'add-member', dry_run: true, input: { bundle: rec.id, member: 'Fictional Bo' } }, /no bundles record/);
});

test('错误说得清：重复、满座、不在计费、找不到、输入不合格；代付订阅看不见', async () => {
  const L = await setup({
    subs: [
      ...SUBS(),
      sub('gone', { status: 'cancelled', end: '2026-02-01' }),
      sub('px', { name: 'Fictional proxy', proxy: { name: 'Fictional payee', receipts: [] } }),
    ],
    people: [
      { id: 'p1', name: 'Fictional Ann' },
      { id: 'p2', name: 'Fictional Twin' },
      { id: 'p3', name: 'fictional twin' },
    ],
  });
  const { env } = L;
  const create = (patch) => ({ tool: 'create-bundle', dry_run: true, input: { ...BUNDLE, ...patch } });
  await denied(env, create({ subscriptions: ['sa', 'gone'] }), /cannot be shared/);
  await denied(env, create({ subscriptions: ['sa', 'Fictional proxy'] }), /^(?!.*cannot be shared).*Fictional proxy/s);
  await denied(env, create({ subscriptions: ['sa', 'Fictional sa'] }), /at least 2/);
  await denied(env, create({ currency: 'ZZZ' }), /unknown currency/);
  await denied(env, create({ seats: 1 }), /seats below-minimum/);
  await denied(env, create({ extra: 1 }), /extra additional-property/);
  await save(env, 'create-bundle', { ...BUNDLE, seats: 2 });
  await denied(env, { tool: 'add-member', dry_run: true, input: { bundle: 'nope', member: 'x' } }, /Fictional media/);
  await denied(env, { tool: 'add-member', dry_run: true, input: { bundle: BUNDLE.name, member: 'Fictional Twin' } }, /p2.*p3/s);
  await denied(env, { tool: 'add-member', dry_run: true, input: { bundle: BUNDLE.name, member: 'Fictional Ann', currency: 'CNY' } }, /total is required/);
  const { pv } = await save(env, 'add-member', { bundle: BUNDLE.name, member: 'fictional ann' });
  assert.equal(pv.created_people, undefined, '名册里已有的人直接用');
  assert.equal((await L.records('memberships'))[0].data.personId, 'p1');
  await denied(env, { tool: 'add-member', dry_run: true, input: { bundle: BUNDLE.name, member: 'p1' } }, /already exists/);
  await denied(env, { tool: 'add-member', dry_run: true, input: { bundle: BUNDLE.name, member: 'Fictional Bo' } }, /no free seat/);
});

test('预览之后账本或插件数据变了：拒绝写入，两边都不留半截', async () => {
  const L = await setup();
  const { env } = L;
  await save(env, 'create-bundle', BUNDLE);
  const input = { bundle: BUNDLE.name, member: 'Fictional Ann' };
  const pv = await ok(env, { tool: 'add-member', input, dry_run: true });
  const s = (await loadState(env, false)).subscriptions.find((x) => x.id === 'sa');
  await upsert(env, 'subscriptions', 'sa', { ...s, price: 200 });
  await denied(env, { tool: 'add-member', plan: pv.plan, dry_run: false }, /changed since this preview/);
  assert.deepEqual(await L.records('memberships'), []);
  assert.equal(await shareOf(env, 'sb'), undefined);

  // 读完之后、提交之前别处写入了同一个人：第一次整批回滚，重算时查出重复
  const fresh = await ok(env, { tool: 'add-member', input, dry_run: true });
  const [b] = await L.records('bundles');
  const { batch } = env.DB;
  let raced = false;
  env.DB.batch = async function (stmts) {
    // 只在真正提交的那一批之前插进来：此时查重已经做完
    if (!raced && stmts.length >= 8) {
      raced = true;
      await putRecord(env, PID, 'memberships', 'other', {
        data: {
          bundleId: b.id,
          personKey: 'n:fictional ann',
          name: 'Fictional Ann',
          coveredSubIds: ['sa'],
          fee: 1,
          currency: 'USD',
          billEvery: 1,
          splitMode: 'auto',
          status: 'active',
        },
      });
    }
    return batch.call(this, stmts);
  };
  await denied(env, { tool: 'add-member', plan: fresh.plan, dry_run: false }, /already exists/);
  env.DB.batch = batch;
  assert.equal(raced, true);
  assert.equal((await L.records('memberships')).length, 1);
  assert.equal(await shareOf(env, 'sa'), undefined, '账本没有写进去');

  // 提交后回应丢了：按票据取回结果，不报失败
  const other = await ok(env, { tool: 'add-member', input: { ...input, member: 'Fictional Bo' }, dry_run: true });
  let dropped = 0;
  env.DB.batch = async function (stmts) {
    const res = await batch.call(this, stmts);
    // 计数那类小批次照常返回，只丢账本这一批的回应
    if (stmts.length < 8) return res;
    dropped++;
    throw new Error('connection lost');
  };
  const done = await ok(env, { tool: 'add-member', plan: other.plan, dry_run: false });
  env.DB.batch = batch;
  assert.equal(dropped, 1);
  assert.equal(done.saved, true);
  assert.equal((await shareOf(env, 'sa')).members.length, 1);

  // 只写插件记录时账本 rev 不变，一样要按票据取回
  const third = await ok(env, { tool: 'create-bundle', input: { ...BUNDLE, name: 'Fictional more' }, dry_run: true });
  dropped = 0;
  env.DB.batch = async function (stmts) {
    const res = await batch.call(this, stmts);
    const row = await env.DB.prepare('SELECT used_at FROM plugin_proposals WHERE id = ?1').bind(third.plan).first();
    if (dropped || !row.used_at) return res;
    dropped++;
    throw new Error('connection lost');
  };
  const again = await call(env, 'run_plugin_tool', { plugin_id: PID, tool: 'create-bundle', plan: third.plan, dry_run: false });
  env.DB.batch = batch;
  assert.equal(dropped, 1);
  assert.equal(again.structuredContent?.saved, true, JSON.stringify(again));
  assert.equal((await L.records('bundles')).length, 2);
});

test('没授予的能力：用到它的操作不出现，也执行不了', async () => {
  const { env } = await setup();
  const p = await getPlugin(env, PID);
  const caps = { ...p.grantedCaps, writes: p.grantedCaps.writes.filter((x) => x !== 'proposal:write') };
  await env.DB.prepare('UPDATE plugins SET granted_caps = ?2 WHERE id = ?1').bind(PID, JSON.stringify(caps)).run();
  await env.DB.prepare("UPDATE kv SET value = CAST(value AS INTEGER) + 1 WHERE key = 'plugins:rev'").run();
  const listed = (await call(env, 'list_plugin_tools')).structuredContent.tools.map((x) => x.tool);
  assert.deepEqual(listed, ['create-bundle', 'update-bundle']);
  await denied(env, { tool: 'add-member', dry_run: true, input: { bundle: 'x', member: 'y' } }, /unavailable/);
});

test('同一计划并发提交只写一次', async () => {
  const L = await setup();
  await save(L.env, 'create-bundle', BUNDLE);
  const pv = await ok(L.env, { tool: 'add-member', input: { bundle: BUNDLE.name, member: 'Fictional Ann' }, dry_run: true });
  const all = await Promise.all([1, 2, 3].map(() => call(L.env, 'run_plugin_tool', { plugin_id: PID, tool: 'add-member', plan: pv.plan, dry_run: false })));
  assert.ok(
    all.every((r) => r.structuredContent?.saved),
    JSON.stringify(all),
  );
  assert.equal((await L.records('memberships')).length, 1);
  assert.equal((await shareOf(L.env, 'sa')).members.length, 1);
});

test('内置助手：同一轮先建套餐再加两个人，三张卡依次确认；关掉开关后确认不了', async () => {
  const L = await setup();
  const { env } = L;
  const access = { client: 'assistant', scope: 'write' };
  const [, , run] = await pluginMcpTools(env, access);
  const ctx = { env, overlay: new Map(), pluginRecords: new Map(), access };
  const cards = [];
  for (const [tool, input] of [
    ['create-bundle', BUNDLE],
    ['add-member', { bundle: BUNDLE.name, member: 'Fictional Ann' }],
    ['add-member', { bundle: BUNDLE.name, member: 'Fictional Bo' }],
  ]) {
    const args = { plugin_id: PID, tool, input, dry_run: true };
    const preview = await run.run(args, ctx);
    cards.push(confirmationArgs('run_plugin_tool', args, preview));
  }
  assert.equal(cards[2].dry_run, undefined);
  assert.deepEqual(await L.records('bundles'), []);
  await assert.rejects(apply(env, { tool: 'run_plugin_tool', args: cards[1], key: 'k1' }), '前一张没确认，后一张写不了');
  for (const [i, args] of cards.entries()) {
    const r = await apply(env, { tool: 'run_plugin_tool', args, key: `card-${i}` });
    assert.equal(r.saved, true);
    assert.equal(r.verification.status, 'verified');
  }
  assert.equal((await L.records('memberships')).length, 2);
  assert.deepEqual(
    (await shareOf(env, 'sa')).members.map((m) => m.name),
    ['Fictional Ann', 'Fictional Bo'],
  );
  const args = { plugin_id: PID, tool: 'update-bundle', input: { bundle: BUNDLE.name, seats: 6 }, dry_run: true };
  const card = confirmationArgs('run_plugin_tool', args, await run.run(args, { env, access }));
  await setPluginConfig(env, PID, { grants: { mcpToolsEnabled: false } });
  await assert.rejects(apply(env, { tool: 'run_plugin_tool', args: card, key: 'late' }));
  assert.equal((await L.records('bundles'))[0].data.seats, 4);
});

test('一个成员没加成，另一个成功了：不算补上', () => {
  const at = (member, seats) => ({ plugin_id: PID, tool: 'add-member', input: { bundle: 'b', member, seats } });
  const failed = [{ id: '1', name: 'run_plugin_tool', args: at('A', 1), error: 'x' }];
  assert.equal(remainingFailures(failed, 'run_plugin_tool', at('B', 1), {}).length, 1);
  assert.equal(remainingFailures(failed, 'run_plugin_tool', at('A', 2), {}).length, 0);
});

test('先在订阅里按名字没查到、后来用插件操作办成：那次查询不再算未完成；别的名字和写入照旧留着', () => {
  const miss = (name, args) => [{ id: 'c1', name, args, error: 'no match' }];
  const left = (failed, input) => remainingFailures(failed, 'run_plugin_tool', { plugin_id: PID, tool: 'add-member', input }, {}).length;
  const input = { bundle: 'Fictional media', member: 'Fictional Zed' };
  assert.equal(left(miss('get_carpool', { subscription: 'Fictional media' }), input), 0);
  assert.equal(left(miss('get_subscription', { subscription: 'Fictional media' }), input), 0);
  assert.equal(left(miss('get_carpool', { subscription: 'Fictional other' }), input), 1);
  assert.equal(left(miss('get_carpool', {}), input), 1);
  assert.equal(left(miss('set_share', { subscription: 'Fictional media', role: 'owner' }), input), 1);
  assert.equal(remainingFailures(miss('get_carpool', { subscription: 'Fictional media' }), 'save_person', { input }, {}).length, 1);
});

const OTHER = 'dev.fictional.notes';
const tool = (patch = {}) => ({
  id: 'log-payment',
  title: 'Log payment',
  description: 'Record a payment with a note.',
  input: {
    type: 'object',
    additionalProperties: false,
    required: ['subscription', 'amount'],
    properties: { subscription: { type: 'string' }, amount: { type: 'number' }, note: { type: 'string' } },
  },
  steps: [
    { use: 'subscriptions', as: 'subs', refs: [{ $: 'input.subscription' }] },
    {
      use: 'ledger',
      as: 'paid',
      action: 'record_payment',
      args: { subscription: { $: 'input.subscription' }, amount: { $: 'input.amount' }, date: { $: 'today' } },
    },
    { use: 'put', collection: 'notes', data: { sub: { $: 'paid.subscriptionId' }, note: { $: 'input.note', or: 'none' } } },
  ],
  ...patch,
});
const manifest = (tools, patch = {}) => ({
  id: OTHER,
  name: 'Fictional Notes',
  version: '1.0.0',
  api: '^1.0',
  tier: 2,
  capabilities: { data: ['subscriptions:summary'], writes: ['plugin:records', 'proposal:write'], contexts: ['app'], egress: [] },
  contributes: {
    collections: [
      {
        id: 'notes',
        indexes: [],
        schema: { type: 'object', additionalProperties: false, properties: { sub: { type: 'string' }, note: { type: 'string', maxLength: 20 } } },
      },
    ],
    tools,
  },
  ...patch,
});

test('第三方插件：通用的改账步骤加记录；记录不合格时账本也不写；禁止的动作参数照样被挡', async () => {
  const L = await setup();
  const { env } = L;
  await installBundle(env, {
    manifest: manifest([tool(), tool({ id: 'sneaky', steps: [{ use: 'ledger', action: 'set_share', args: { subscription: 'sa', role: 'none' } }] })]),
  });
  await setPluginConfig(env, OTHER, { grants: { mcpToolsEnabled: true } });
  const { pv } = await save(env, 'log-payment', { subscription: 'sa', amount: 3 }, OTHER);
  assert.equal(pv.steps[0].action, 'record_payment');
  assert.equal(pv.records[0].data.note, 'none');
  const rev = await getRev(env);
  await denied(env, { tool: 'log-payment', dry_run: true, input: { subscription: 'sb', amount: 3, note: 'x'.repeat(21) } }, /note too-long/, OTHER);
  await denied(env, { tool: 'sneaky', dry_run: true, input: { subscription: 'sa', amount: 1 } }, /owner role/, OTHER);
  assert.equal(await getRev(env), rev);
  const p = await getPlugin(env, OTHER);
  assert.equal(p.userConfig.mcpToolsEnabled, true);

  // 升级新增操作、或已有操作新用到改账动作：都要重新同意
  const wider = manifest([tool(), tool({ id: 'more' })], { version: '1.1.0' });
  await assert.rejects(installBundle(env, { manifest: wider }), (e) => e.code === 'risk_expansion');
});

test('清单校验：未知步骤、引用、集合、字段、权限与多余键都拒绝', () => {
  const codes = (t, patch) => {
    const r = validatePluginManifest(manifest([t], patch));
    return r.ok ? [] : r.issues.map((x) => x.code);
  };
  assert.deepEqual(codes(tool()), []);
  const step = (s) => codes(tool({ steps: [s, { use: 'put', collection: 'notes', data: {} }] }));
  assert.ok(step({ use: 'eval', code: 'x' }).includes('unknown-value'));
  assert.ok(step({ use: 'ledger', action: 'delete_subscription', args: {} }).includes('unknown-value'));
  assert.ok(step({ use: 'currency', value: { $: 'later.code' } }).includes('unknown-reference'));
  assert.ok(step({ use: 'currency', value: { $: 'input.missing' } }).includes('unknown-reference'));
  assert.ok(step({ use: 'currency', value: { $: 'input.__proto__.x' } }).length > 0);
  assert.ok(step({ use: 'currency', value: { $call: 'x' } }).includes('invalid-expression'));
  assert.ok(step({ use: 'currency', as: 'input', value: 'USD' }).includes('invalid-name'));
  assert.ok(step({ use: 'put', collection: 'elsewhere', data: {} }).includes('unknown-collection'));
  assert.ok(step({ use: 'put', collection: 'notes', data: { nope: 1 } }).includes('unknown-field:nope'));
  assert.ok(step({ use: 'person', ref: 'x' }).includes('tool-needs:people:summary'));
  assert.ok(codes(tool({ steps: [{ use: 'currency', value: 'USD' }] })).includes('no-effect'));
  assert.ok(codes(tool({ input: { type: 'object', properties: {} } })).includes('required'));
  assert.ok(codes(tool({ extra: 1 })).includes('unknown-key'));
  const noWrite = { capabilities: { data: ['subscriptions:summary'], writes: ['plugin:records'], contexts: ['app'], egress: [] } };
  assert.ok(codes(tool(), noWrite).includes('tool-needs:proposal:write'));
  const nested = { $each: { $: 'subs.items' }, value: { $each: { $: 'subs.items' }, value: 1 } };
  assert.ok(codes(tool({ summary: [{ label: 'x', value: nested }] })).includes('nested-each'));
});

// ---------- 独立审核（GPT-6.3 Astra）复现过的问题 ----------

test('提交前一刻被吊销：整批不写；get_settings 不再说它可用', async () => {
  const L = await setup();
  const { env } = L;
  env.PLUGIN_OFFICIAL_REGISTRY_URL = 'https://registry.example.test/index.json';
  const pv = await ok(env, { tool: 'create-bundle', input: BUNDLE, dry_run: true });
  const revoke = () =>
    writeMetaJson(env, 'official_registry', { cachedAt: Date.now(), registry: { url: env.PLUGIN_OFFICIAL_REGISTRY_URL, entries: [], revokedIds: [PID] } });
  // 名单在授权检查之后才更新：只有提交批次里的守卫能拦住
  const { prepare } = env.DB;
  const { batch } = env.DB;
  let hit = 0;
  const sqlOf = new WeakMap();
  env.DB.prepare = function (sql) {
    const st = prepare.call(this, sql);
    sqlOf.set(st, sql);
    const { bind } = st;
    st.bind = function (...a) {
      const out = bind.apply(this, a);
      sqlOf.set(out, sql);
      return out;
    };
    return st;
  };
  env.DB.batch = async function (stmts) {
    if (!hit && stmts.some((x) => /UPDATE plugin_proposals SET payload/.test(sqlOf.get(x) ?? ''))) {
      hit++;
      await revoke();
    }
    return batch.call(this, stmts);
  };
  const res = await call(env, 'run_plugin_tool', { plugin_id: PID, tool: 'create-bundle', plan: pv.plan, dry_run: false });
  env.DB.batch = batch;
  env.DB.prepare = prepare;
  assert.equal(hit, 1);
  assert.equal(res.isError, true, JSON.stringify(res));
  const left = await env.DB.prepare("SELECT COUNT(*) AS n FROM plugin_data WHERE plugin_id = ?1 AND kind = 'record'").bind(PID).first();
  assert.equal(left.n, 0);
  const { plugins } = (await call(env, 'get_settings')).structuredContent;
  assert.deepEqual(plugins, [{ id: PID, version: '1.3.0', enabled: false, revoked: true, ai_read: false, ai_tools: false }]);
});

test('授权变过之后旧计划作废：关掉再打开也一样；已写成的计划仍能取回结果', async () => {
  const L = await setup();
  const { env } = L;
  const pv = await ok(env, { tool: 'create-bundle', input: BUNDLE, dry_run: true });
  await setPluginConfig(env, PID, { grants: { mcpToolsEnabled: false } });
  await setPluginConfig(env, PID, { grants: { mcpToolsEnabled: true } });
  await denied(env, { tool: 'create-bundle', plan: pv.plan, dry_run: false }, /permissions changed/);
  assert.deepEqual(await L.records('bundles'), []);
  const { pv: next } = await save(env, 'create-bundle', BUNDLE);
  await setPluginEnabled(env, PID, false);
  await setPluginEnabled(env, PID, true);
  assert.equal((await ok(env, { tool: 'create-bundle', plan: next.plan, dry_run: false })).already_saved, true);
});

test('金额精度：超过币种小数位、漏写某条订阅都拒绝；存下来的各份之和等于总价', async () => {
  const L = await setup();
  const { env } = L;
  const tryIt = (patch) => ({ tool: 'create-bundle', dry_run: true, input: { ...BUNDLE, ...patch } });
  const two = (a, b) => [
    { subscription: 'sa', amount: a },
    { subscription: 'sb', amount: b },
  ];
  await denied(env, tryIt({ price: 10, currency: 'JPY', splits: two(5.4, 5.4) }), /more decimals than JPY/);
  await denied(env, tryIt({ price: 9.004, splits: two(5.004, 4.004) }), /more decimals than USD/);
  await denied(env, tryIt({ price: 9.005 }), /more decimals than USD/);
  await denied(env, tryIt({ price: 9, splits: [{ subscription: 'sa', amount: 9 }] }), /no amount for Fictional sb/);
  for (const [price, currency] of [
    [0.01, 'USD'],
    [0.03, 'USD'],
    [19.99, 'USD'],
    [1, 'JPY'],
    [1000, 'JPY'],
    [0, 'USD'],
  ]) {
    const name = `Fictional ${price} ${currency}`;
    await save(env, 'create-bundle', { ...BUNDLE, name, price, currency, seats: 9 });
    const { pv } = await save(env, 'add-member', { bundle: name, member: `Fictional ${price}${currency}` });
    const { splits, fee } = pv.records[0].data;
    const f = currency === 'JPY' ? 1 : 100;
    assert.equal(
      splits.reduce((n, x) => n + Math.round(x.amount * f), 0),
      Math.round(price * f),
      name,
    );
    assert.equal(fee, price);
    assert.ok(
      splits.every((x) => Number.isInteger(Math.round(x.amount * f * 1e6) / 1e6)),
      name,
    );
  }
});

test('沿用已有成员：记录写他实际付的钱并在预览列出；币种或周期不同就停下，原约定不动', async () => {
  const L = await setup();
  const { env } = L;
  await save(env, 'create-bundle', { ...BUNDLE, name: 'First' });
  await save(env, 'add-member', { bundle: 'First', member: 'Fictional Ann' });
  const before = [await shareOf(env, 'sa'), await shareOf(env, 'sb')];
  await save(env, 'create-bundle', { ...BUNDLE, name: 'Yearly', price: 90, bill_every: 12 });
  await denied(
    env,
    { tool: 'add-member', dry_run: true, input: { bundle: 'Yearly', member: 'Fictional Ann' } },
    /already on Fictional sa and pays 6 USD every 1 month/,
  );
  await save(env, 'create-bundle', { ...BUNDLE, name: 'Wider', subscriptions: ['sa', 'sb', 'sc'], price: 30 });
  // 说了价格就不能悄悄换成别的数：告诉调用方实际合计
  await denied(
    env,
    { tool: 'add-member', dry_run: true, input: { bundle: 'Wider', member: 'Fictional Ann', price: 30 } },
    /would pay [\d.]+ USD in total, not 30 USD, because they already pay 6 USD on Fictional sa, 3 USD on Fictional sb/,
  );
  const { pv } = await save(env, 'add-member', { bundle: 'Wider', member: 'Fictional Ann' });
  assert.deepEqual(
    pv.kept_members.map((x) => [x.subscription, x.fee, x.currency, x.months]),
    [
      ['Fictional sa', 6, 'USD', 1],
      ['Fictional sb', 3, 'USD', 1],
    ],
  );
  const { fee, splits } = pv.records[0].data;
  assert.equal(pv.summary.find((x) => x.currency).value, fee, '卡片上的价格就是记录里的价格');
  assert.deepEqual(
    splits.slice(0, 2).map((x) => x.amount),
    [6, 3],
  );
  const st = await loadState(env, false);
  const paid = splits.map((x) => st.subscriptions.find((s) => s.id === x.subscriptionId).share.members.find((m) => m.name === 'Fictional Ann'));
  assert.equal(paid[2].fee, splits[2].amount);
  assert.deepEqual([await shareOf(env, 'sa'), await shareOf(env, 'sb')], before);
});

test('助手回读插件记录：别处改过就不说已核对；回应丢了、票据读不到时不说没写，再确认取回结果', async () => {
  const L = await setup();
  const { env } = L;
  const { batch, prepare } = env.DB;
  const draft = async (name) => {
    const args = { plugin_id: PID, tool: 'create-bundle', input: { ...BUNDLE, name } };
    const pv = await ok(env, { tool: args.tool, input: args.input, dry_run: true });
    return confirmationArgs('run_plugin_tool', args, pv);
  };
  assert.deepEqual((await apply(env, { tool: 'run_plugin_tool', args: await draft('A') })).verification, { status: 'verified', fields: [] });

  // 提交成功后、回读之前，别处改了价格
  const b = await draft('B');
  let changed = 0;
  env.DB.batch = async function (stmts) {
    const res = await batch.call(this, stmts);
    const row = await prepare.call(env.DB, 'SELECT used_at FROM plugin_proposals WHERE id = ?1').bind(b.plan).first();
    if (!changed && row.used_at) {
      changed++;
      const rec = (await L.records('bundles')).find((r) => r.data.name === 'B');
      await putRecord(env, PID, 'bundles', rec.id, { data: { ...rec.data, defaultFee: 100 }, expectedVersion: rec.version });
    }
    return res;
  };
  const raced = await apply(env, { tool: 'run_plugin_tool', args: b });
  env.DB.batch = batch;
  assert.equal(changed, 1);
  assert.equal(raced.verification.status, 'unverified');
  assert.match(raced.verification.fields[0], /^records\.bundles\./);

  // 写成了，但回应与随后的票据查询都失败
  const c = await draft('C');
  let lost = false;
  env.DB.batch = async function (stmts) {
    const res = await batch.call(this, stmts);
    const row = await prepare.call(env.DB, 'SELECT used_at FROM plugin_proposals WHERE id = ?1').bind(c.plan).first();
    if (!row.used_at || lost) return res;
    lost = true;
    throw new Error('connection lost');
  };
  env.DB.prepare = function (sql) {
    if (lost && /FROM plugin_proposals WHERE id/.test(sql)) throw new Error('database unavailable');
    return prepare.call(this, sql);
  };
  await assert.rejects(apply(env, { tool: 'run_plugin_tool', args: c, key: 'card-c' }), ApplyUncertainError);
  env.DB.batch = batch;
  env.DB.prepare = prepare;
  assert.equal(lost, true);
  const again = await apply(env, { tool: 'run_plugin_tool', args: c, key: 'card-c' });
  assert.equal(again.saved, true);
  assert.equal((await apply(env, { tool: 'run_plugin_tool', args: c })).already_saved, true);
  assert.equal((await L.records('bundles')).filter((r) => r.data.name === 'C').length, 1);
});

test('外部 MCP：写成后回应与票据查询都失败，说明无法确认；同一计划再提交取回结果', async () => {
  const L = await setup();
  const { env } = L;
  const { batch, prepare } = env.DB;
  const pv = await ok(env, { tool: 'create-bundle', input: BUNDLE, dry_run: true });
  let lost = false;
  env.DB.batch = async function (stmts) {
    const res = await batch.call(this, stmts);
    const row = await prepare.call(env.DB, 'SELECT used_at FROM plugin_proposals WHERE id = ?1').bind(pv.plan).first();
    if (!row.used_at || lost) return res;
    lost = true;
    throw new Error('connection lost');
  };
  env.DB.prepare = function (sql) {
    if (lost && /FROM plugin_proposals WHERE id/.test(sql)) throw new Error('database unavailable');
    return prepare.call(this, sql);
  };
  await denied(env, { tool: 'create-bundle', plan: pv.plan, dry_run: false }, /could not confirm whether this was saved/);
  env.DB.batch = batch;
  env.DB.prepare = prepare;
  assert.equal(lost, true);
  assert.equal((await ok(env, { tool: 'create-bundle', plan: pv.plan, dry_run: false })).already_saved, true);
  assert.equal((await L.records('bundles')).length, 1);
});

test('同一个计划同时提交两次：对方在任何一步抢先写成，都只写一次并说明已经保存过', async () => {
  const notes = manifest([tool()]);
  const MEMBER = { bundle: 'Fictional media', member: 'Fictional Zed', price: 9 };
  for (const [tool, input, plugin = PID] of [
    ['create-bundle', BUNDLE],
    ['add-member', MEMBER],
    ['update-bundle', { bundle: 'Fictional media', price: 12 }],
    ['log-payment', { subscription: 'sa', amount: 3 }, OTHER],
  ]) {
    let hits = 0;
    for (let at = 1; ; at++) {
      const L = await setup();
      const { env } = L;
      if (plugin === OTHER) {
        await installBundle(env, { manifest: notes });
        await setPluginConfig(env, OTHER, { grants: { mcpToolsEnabled: true } });
      } else if (tool !== 'create-bundle') await save(env, 'create-bundle', BUNDLE);
      const pv = await ok(env, { tool, input, dry_run: true }, plugin);
      const run = { tool, plan: pv.plan, dry_run: false };
      const prepare = env.DB.prepare;
      const batch = env.DB.batch;
      let n = 0;
      let first;
      // 第 at 次访问数据库之前，另一次提交完整写成；票据已经读过之后才算撞上
      let read = false;
      const step = async () => {
        if (first || !read || ++n !== at) return;
        Object.assign(env.DB, { prepare, batch });
        first = await ok(env, run, plugin);
      };
      env.DB.batch = async function (stmts) {
        await step();
        return batch.call(this, stmts);
      };
      env.DB.prepare = function (sql) {
        const stmt = prepare.call(this, sql);
        if (/FROM plugin_proposals WHERE id/.test(sql)) read = true;
        else if (/^\s*SELECT/i.test(sql)) {
          const bind = stmt.bind;
          const wrap = (x) => {
            for (const m of ['first', 'all']) {
              const f = x[m];
              x[m] = async function (...a) {
                await step();
                return f.apply(this, a);
              };
            }
            return x;
          };
          stmt.bind = function (...a) {
            return wrap(bind.apply(this, a));
          };
          wrap(stmt);
        }
        return stmt;
      };
      const second = await ok(env, run, plugin);
      Object.assign(env.DB, { prepare, batch });
      if (!first) break;
      hits++;
      assert.equal(first.already_saved, undefined);
      assert.deepEqual(second, { ...first, already_saved: true }, `${tool} @${at}`);
      if (plugin === OTHER) {
        const paid = (await loadState(env, false)).subscriptions.find((x) => x.id === 'sa').payments ?? [];
        assert.equal(paid.filter((x) => x.amount === 3).length, 1, `${tool} @${at}`);
      } else assert.equal((await L.records('bundles')).length, 1);
      if (tool === 'add-member') assert.equal((await L.records('memberships')).length, 1);
    }
    assert.ok(hits >= 3, `${tool} 只撞上 ${hits} 次`);
  }
});

test('16 条订阅加一个新称呼：没有草稿层时预览不留痕，同一上下文接着保存也一致', async () => {
  const subs = Array.from({ length: 16 }, (_, i) => sub(`s${i}`, { price: 5 + i }));
  const { env } = await setup({ subs });
  await save(env, 'create-bundle', { name: 'Big', subscriptions: subs.map((s) => s.id), seats: 5, price: 100 });
  const access = { client: 'mcp', scope: 'write' };
  const { run } = (await pluginMcpTools(env, access)).find((x) => x.name === 'run_plugin_tool');
  const ctx = { env, access };
  const base = { plugin_id: PID, tool: 'add-member' };
  const pv = await run({ ...base, input: { bundle: 'Big', member: 'Fictional Ann' }, dry_run: true }, ctx);
  assert.equal(ctx.draftState, undefined);
  assert.equal((await run({ ...base, plan: pv.plan, dry_run: false }, ctx)).saved, true);
  const st = await loadState(env, false);
  const [ann, ...rest] = st.people.filter((p) => p.name === 'Fictional Ann');
  assert.equal(rest.length, 0);
  assert.ok(st.subscriptions.every((s) => s.share.members.length === 1 && s.share.members[0].personId === ann.id));
});

test('预览后目标订阅改了名：旧计划作废', async () => {
  const { env } = await setup();
  await installBundle(env, { manifest: manifest([tool()]) });
  await setPluginConfig(env, OTHER, { grants: { mcpToolsEnabled: true } });
  const pv = await ok(env, { tool: 'log-payment', input: { subscription: 'sa', amount: 3 }, dry_run: true }, OTHER);
  const s = (await loadState(env, false)).subscriptions.find((x) => x.id === 'sa');
  await upsert(env, 'subscriptions', 'sa', { ...s, name: 'Fictional renamed' });
  await denied(env, { tool: 'log-payment', plan: pv.plan, dry_run: false }, /changed since this preview/, OTHER);
});

test('同名订阅的候选只给名称与 ID，不带登录账号', async () => {
  const { env } = await setup({ subs: [sub('t1', { name: 'Twin', account: 'private@example.test' }), sub('t2', { name: 'Twin' }), sub('sa')] });
  const r = await call(env, 'run_plugin_tool', { plugin_id: PID, tool: 'create-bundle', dry_run: true, input: { ...BUNDLE, subscriptions: ['Twin', 'sa'] } });
  assert.match(r.content[0].text, /more than one subscription matches/);
  assert.doesNotMatch(r.content[0].text, /private@/);
});

test('步骤约束：ledger 参数须是对象；列表过长直接停下，不截断', async () => {
  const bad = validatePluginManifest(manifest([tool({ steps: [{ use: 'ledger', action: 'record_payment', args: 42 }] })]));
  assert.ok(bad.issues.some((x) => x.path.endsWith('.args') && x.code === 'not-object'));
  const scope = { vars: { input: { xs: Array.from({ length: 51 }, (_, i) => i) } }, newId: (p) => p };
  assert.throws(() => evalExpr({ $each: { $: 'input.xs' }, value: { $: 'item' } }, scope), /at most 50/);
});

test('助手草稿：查询插件记录能看到并标明未保存；跳过前一张直接确认后一张会说明要重新预览', async () => {
  const { env } = await setup();
  await setPluginConfig(env, PID, { grants: { mcpReadEnabled: true, mcpAllowWriteToken: true } });
  const access = { client: 'assistant', scope: 'write' };
  const tools = await pluginMcpTools(env, access);
  const run = (name) => tools.find((x) => x.name === name).run;
  const ctx = { env, access, overlay: new Map(), pluginRecords: new Map() };
  const args = (t, input) => ({ plugin_id: PID, tool: t, input });
  const step = async (t, input) => confirmationArgs('run_plugin_tool', args(t, input), await run('run_plugin_tool')({ ...args(t, input), dry_run: true }, ctx));
  const one = await step('create-bundle', BUNDLE);
  const seen = await run('query_plugin_records')({ plugin_id: PID, collection: 'bundles' }, ctx);
  assert.deepEqual(seen.records, []);
  assert.equal(seen.unsavedDrafts[0].data.name, BUNDLE.name);
  await step('add-member', { bundle: BUNDLE.name, member: 'Fictional Ann' });
  const three = await step('add-member', { bundle: BUNDLE.name, member: 'Fictional Bo' });
  await apply(env, { tool: 'run_plugin_tool', args: one });
  await assert.rejects(apply(env, { tool: 'run_plugin_tool', args: three }), /changed since this preview/);
  assert.equal(await shareOf(env, 'sa'), undefined);
});

test('失败判定：同一个人加进另一条订阅，不算补上前一条', () => {
  const at = (subscriptions, price) => ({ plugin_id: PID, tool: 'add-member', input: { bundle: 'b', member: 'A', subscriptions, price } });
  const failed = [{ id: '1', name: 'run_plugin_tool', args: at(['sa'], 9.005), error: 'x' }];
  assert.equal(remainingFailures(failed, 'run_plugin_tool', at(['sb'], 9), {}).length, 1);
  assert.equal(remainingFailures(failed, 'run_plugin_tool', at(['sa'], 9), {}).length, 0);
});

test('没装插件：get_settings 与工具列表都不多查，一次请求只读一次插件版本号', async () => {
  const L = await setup();
  const { env } = L;
  await uninstallPlugin(env, PID);
  await names(env, 'write');
  const { prepare } = env.DB;
  let reads = 0;
  env.DB.prepare = function (sql) {
    if (/plugins:rev/.test(sql)) reads++;
    return prepare.call(this, sql);
  };
  const r = (await call(env, 'get_settings')).structuredContent;
  env.DB.prepare = prepare;
  assert.equal(
    Object.keys(r).some((k) => k.startsWith('plugins')),
    false,
  );
  assert.equal(reads, 1);
});

test('升级风险：已有操作新用到改账动作也要重新同意，并逐项列出', async () => {
  const { env } = await setup();
  const plain = { ...tool(), steps: [{ use: 'put', collection: 'notes', data: { note: 'x' } }] };
  await installBundle(env, { manifest: manifest([plain, tool({ id: 'other' })]) });
  const next = manifest([tool(), tool({ id: 'other' })], { version: '1.1.0' });
  const { expanded, added } = riskExpansion(await getPlugin(env, OTHER), next);
  assert.equal(expanded, true);
  assert.deepEqual(added.mcpTools, ['log-payment:record_payment']);
  assert.deepEqual(added.reasons, [], '原因类型没变，所以界面必须另外列出操作');
});

test('网页与 AI 一致：沿用的人按实际收费入账；手填价格对不上、周期不同、小数过多都不悄悄存', async () => {
  const L = await setup();
  const { env } = L;
  await save(env, 'create-bundle', { ...BUNDLE, name: 'First' });
  await save(env, 'add-member', { bundle: 'First', member: 'Fictional Ann' });
  const wide = await save(env, 'create-bundle', { ...BUNDLE, name: 'Wider', subscriptions: ['sa', 'sb', 'sc'], price: 30 });
  const bundleId = wide.done.records[0].id;
  const { records } = await ok(env, { tool: 'add-member', dry_run: true, input: { bundle: 'Wider', member: 'Fictional Ann' } });

  const typed = await L.open('member', { bundleId });
  await typed.submit('member', { name: 'Fictional Ann', fee: 30 });
  assert.match(typed.state.errors.fee, /USD/);
  const add = await L.open('member', { bundleId });
  await add.submit('member', { name: 'Fictional Ann' });
  assert.equal(add.log.closed.length, 1, JSON.stringify(add.state));
  const mine = (await L.records('memberships')).find((r) => r.data.bundleId === bundleId).data;
  assert.equal(mine.fee, records[0].data.fee);
  assert.deepEqual(mine.splits, records[0].data.splits);

  const yearly = await save(env, 'create-bundle', { ...BUNDLE, name: 'Yearly', price: 90, bill_every: 12 });
  const late = await L.open('member', { bundleId: yearly.done.records[0].id });
  await late.submit('member', { name: 'Fictional Ann' });
  assert.ok(late.state.errors._);
  const yen = await L.open('edit');
  await yen.submit('bundle', { name: 'Yen', subs: ['sa', 'sb'], seats: 4, every: '1', fee: 10, currency: 'JPY', manual: true, split: { sa: 5.4, sb: 5.4 } });
  assert.match(yen.state.errors._, /decimal places for JPY/);

  // 小数位过多与没填金额分开说
  for (const [fee, re] of [
    [10.005, /decimal places for USD/],
    [undefined, /Enter an amount/],
    [-1, /Enter an amount/],
  ]) {
    const form = await L.open('edit');
    await form.submit('bundle', { name: 'Fine', subs: ['sa', 'sb'], seats: 4, every: '1', fee, currency: 'USD' });
    assert.match(form.state.errors.fee, re);
    if (fee === undefined) continue;
    const member = await L.open('member', { bundleId });
    await member.submit('member', { name: 'Fictional Zed', fee });
    assert.match(member.state.errors.fee, re);
  }
});

test('沿用成员的收费比币种最小单位还细：AI 与网页都停下，不取整', async () => {
  const L = await setup({ subs: [sub('ja', { price: 600, currency: 'JPY' }), sub('jb', { price: 300, currency: 'JPY' })] });
  const { env } = L;
  await call(env, 'set_share', { subscription: 'ja', role: 'owner', seats: 4 });
  await call(env, 'save_share_member', { subscription: 'ja', name: 'Fictional Ann', fee: 6.4, fee_currency: 'JPY', bill_every: 1 });
  assert.equal((await shareOf(env, 'ja')).members[0].fee, 6.4);
  const { done } = await save(env, 'create-bundle', { name: 'Yen', subscriptions: ['ja', 'jb'], seats: 4, price: 9, currency: 'JPY' });
  await denied(env, { tool: 'add-member', dry_run: true, input: { bundle: 'Yen', member: 'Fictional Ann', price: 9 } }, /pays 6\.4 JPY on Fictional ja/);
  const web = await L.open('member', { bundleId: done.records[0].id });
  await web.submit('member', { name: 'Fictional Ann' });
  assert.match(web.state.errors._, /decimals than JPY/);
  assert.equal((await L.records('memberships')).length, 0);

  // 账本收费本来就按两位小数算：存成 6.0000001 的，实际每期收 6，记录与它一致
  await call(env, 'save_share_member', { subscription: 'ja', name: 'Fictional Bo', fee: 6.0000001, fee_currency: 'JPY', bill_every: 1 });
  const { pv } = await save(env, 'add-member', { bundle: 'Yen', member: 'Fictional Bo' });
  const plan = (await loadState(env, false)).subscriptions.find((x) => x.id === 'ja');
  const billed = memberRate(plan, plan.share.members.at(-1), today, 'JPY').amount;
  assert.equal(billed, 6);
  assert.equal(pv.records[0].data.splits.find((x) => x.subscriptionId === 'ja').amount, billed);
  for (const n of [0.29, 1.1, 4.35, 19.99, 1.15, 8.2, 999999.99, 0]) assert.ok(fitsCurrency(n, 'USD'), String(n));
  for (const n of [1.005, 0.0000001, 1e15]) assert.ok(!fitsCurrency(n, 'USD'), String(n));
});

const thirdParty = async (env, x) => {
  await installBundle(env, {
    manifest: manifest([tool(x)], {
      capabilities: {
        data: ['subscriptions:summary', 'people:summary', 'share:summary', 'share:collections', 'fx:rates'],
        writes: ['plugin:records', 'proposal:write'],
        contexts: ['app'],
        egress: [],
      },
    }),
  });
  await setPluginConfig(env, OTHER, { grants: { mcpToolsEnabled: true } });
};

for (const action of ['update_subscription', 'create_subscription']) {
  test('run_plugin_tool retains preview perk ids and icons for ' + action, async () => {
    const { env } = await setup();
    const perks = [{ name: 'Netflix' }, { name: 'Spotify', icon: '', id: 'provided' }, { name: 'Extra seats', id: '' }, { name: 'Extra credits', id: '   ' }];
    const args =
      action === 'update_subscription'
        ? { subscription: 'sa', set: { perks } }
        : { name: 'Fictional plan', price: 10, currency: 'USD', cycle: { unit: 'month', every: 1 }, start: today, perks };
    const tool = 'add-perks';
    await thirdParty(env, { id: tool, input: { type: 'object', additionalProperties: false, properties: {} }, steps: [{ use: 'ledger', action, args }] });
    const before = (await loadState(env, false)).subscriptions;
    const pv = await ok(env, { tool, dry_run: true }, OTHER);
    assert.deepEqual((await loadState(env, false)).subscriptions, before);
    const payload = await env.DB.prepare('SELECT payload FROM plugin_proposals WHERE id = ?').bind(pv.plan).first('payload');
    const frozen = JSON.parse(payload).pins.ledger[0].args;
    const [generated, explicit, empty, whitespace] = (frozen.set ?? frozen).perks;
    assert.ok(generated.id && generated.icon);
    assert.equal(explicit.id, 'provided');
    assert.ok(empty.id.trim() && whitespace.id.trim());
    assert.notEqual(empty.id, whitespace.id);
    const result = await ok(env, { tool, plan: pv.plan, dry_run: false }, OTHER);
    assert.equal(result.saved, true);
    const saved = (await loadState(env, false)).subscriptions.find((s) => s.id === pv.steps[0].summary.subscriptionId);
    assert.deepEqual(saved.perks, [
      { name: 'Netflix', id: generated.id, icon: generated.icon },
      { name: 'Spotify', id: 'provided' },
      { name: 'Extra seats', id: empty.id },
      { name: 'Extra credits', id: whitespace.id },
    ]);
  });
}

test('第三方直接用 join、sum：金额同样按币种核对，重复的订阅拒绝', async () => {
  const { env } = await setup();
  const at = (subscriptionId) => ({ subscriptionId, amount: { $: 'input.amount' } });
  const join = (subscriptions, amounts, extra = {}) => ({
    use: 'join',
    as: 'joined',
    subscriptions,
    person: { name: 'Fictional Ann' },
    amounts,
    currency: { $: 'input.currency' },
    billEvery: 1,
    seats: 4,
    ...extra,
  });
  const input = {
    type: 'object',
    additionalProperties: false,
    required: ['amount', 'currency'],
    properties: { amount: { type: 'number' }, currency: { type: 'string' } },
  };
  await thirdParty(env, { id: 'raw', input, steps: [join(['sa', 'sb'], [at('sa'), at('sb')], { total: 10 })] });
  await denied(env, { tool: 'raw', dry_run: true, input: { amount: 5.4, currency: 'JPY' } }, /amounts 5\.4 has more decimals than JPY/, OTHER);
  await denied(env, { tool: 'raw', dry_run: true, input: { amount: 5.4, currency: ' jpy' } }, /amounts 5\.4 has more decimals than JPY/, OTHER);
  await denied(env, { tool: 'raw', dry_run: true, input: { amount: 5, currency: 'nope' } }, /unknown currency "NOPE"/, OTHER);
  assert.equal((await ok(env, { tool: 'raw', dry_run: true, input: { amount: 5, currency: 'jpy' } }, OTHER)).steps.length, 4);
  await uninstallPlugin(env, OTHER);
  await thirdParty(env, { id: 'twice', input, steps: [join(['sa', 'sa'], [at('sa')])] });
  await denied(env, { tool: 'twice', dry_run: true, input: { amount: 5, currency: 'USD' } }, /names a subscription twice/, OTHER);
  await uninstallPlugin(env, OTHER);
  await thirdParty(env, {
    id: 'both',
    input,
    steps: [
      { use: 'sum', as: 'all', of: [at('sa'), at('sb')], currency: { $: 'input.currency' } },
      { use: 'put', collection: 'notes', data: { sub: 'sa' } },
    ],
  });
  for (const currency of ['JPY', 'jpy']) await denied(env, { tool: 'both', dry_run: true, input: { amount: 5.4, currency } }, /more decimals than JPY/, OTHER);
});

test('价格对不上的提示不承诺省略价格后的数字', async () => {
  const { env } = await setup();
  await save(env, 'create-bundle', { ...BUNDLE, name: 'First' });
  await save(env, 'add-member', { bundle: 'First', member: 'Fictional Ann' });
  await save(env, 'create-bundle', { ...BUNDLE, name: 'Wider', subscriptions: ['sa', 'sb', 'sc'], price: 30 });
  const input = { bundle: 'Wider', member: 'Fictional Ann', price: 40 };
  await denied(env, { tool: 'add-member', dry_run: true, input }, /leave the price out and preview again/);
});

test('回应丢失后重试：写成过但没有核对，就不说已核对；当场读得到票据时照常回读', async () => {
  const L = await setup();
  const { env } = L;
  const { batch, prepare } = env.DB;
  const draft = async (name) => {
    const args = { plugin_id: PID, tool: 'create-bundle', input: { ...BUNDLE, name } };
    return confirmationArgs('run_plugin_tool', args, await ok(env, { tool: args.tool, input: args.input, dry_run: true }));
  };
  const lose = (plan, ticketToo, after) => {
    let lost = false;
    env.DB.batch = async function (stmts) {
      const res = await batch.call(this, stmts);
      const row = await prepare.call(env.DB, 'SELECT used_at FROM plugin_proposals WHERE id = ?1').bind(plan).first();
      if (!row.used_at || lost) return res;
      lost = true;
      await after?.();
      throw new Error('connection lost');
    };
    env.DB.prepare = function (sql) {
      if (lost && ticketToo && /FROM plugin_proposals WHERE id/.test(sql)) throw new Error('database unavailable');
      return prepare.call(this, sql);
    };
  };
  const reprice = async (name) => {
    const rec = (await L.records('bundles')).find((r) => r.data.name === name);
    await putRecord(env, PID, 'bundles', rec.id, { data: { ...rec.data, defaultFee: 100 }, expectedVersion: rec.version });
  };
  const a = await draft('A');
  lose(a.plan, true);
  await assert.rejects(apply(env, { tool: 'run_plugin_tool', args: a, key: 'card-a' }), ApplyUncertainError);
  Object.assign(env.DB, { batch, prepare });
  await reprice('A');
  const again = await apply(env, { tool: 'run_plugin_tool', args: a, key: 'card-a' });
  assert.equal(again.replayed, true);
  assert.equal(again.verification.status, 'unverified');
  assert.equal((await apply(env, { tool: 'run_plugin_tool', args: a })).verification.status, 'unverified');

  // 只丢了回应：写入函数自己从票据取回结果，再照常核对
  const b = await draft('B');
  lose(b.plan, false);
  assert.equal((await apply(env, { tool: 'run_plugin_tool', args: b })).verification.status, 'verified');
  Object.assign(env.DB, { batch, prepare });
  const c = await draft('C');
  lose(c.plan, false, () => reprice('C'));
  assert.equal((await apply(env, { tool: 'run_plugin_tool', args: c })).verification.status, 'unverified');
  Object.assign(env.DB, { batch, prepare });
});

test('输出预算：摘要限长，放不下的预览不给计划；查询先放正式记录，草稿放不下就说明少了几条', async () => {
  const L = await setup();
  const { env } = L;
  const text = { type: 'object', additionalProperties: false, required: ['text'], properties: { text: { type: 'string' } } };
  const put = { use: 'put', collection: 'notes', data: { sub: 'sa' } };
  await thirdParty(env, {
    id: 'wordy',
    input: text,
    steps: [put],
    summary: Array.from({ length: 12 }, () => ({ label: 'L', value: { $: 'input.text' } })),
  });
  const pv = await ok(env, { tool: 'wordy', dry_run: true, input: { text: '字'.repeat(5000) } }, OTHER);
  assert.equal(pv.summary[0].value.length, 300);
  assert.ok(new TextEncoder().encode(JSON.stringify(pv, null, 1)).length <= 40 * 1024);
  await uninstallPlugin(env, OTHER);
  const list = { ...text, properties: { text: { type: 'array', items: { type: 'string' } } } };
  await thirdParty(env, {
    id: 'huge',
    input: list,
    steps: [put],
    summary: Array.from({ length: 12 }, () => ({ label: 'L', value: { $: 'input.text' } })),
  });
  await denied(env, { tool: 'huge', dry_run: true, input: { text: Array(50).fill('字'.repeat(100)) } }, /too large to show in full/, OTHER);
  const tickets = await env.DB.prepare('SELECT COUNT(*) AS n FROM plugin_proposals WHERE plugin_id = ?1').bind(OTHER).first();
  assert.equal(tickets.n, 0, '放不下就不留票据');

  await save(env, 'create-bundle', { ...BUNDLE, name: 'Saved' });
  await setPluginConfig(env, PID, { grants: { mcpReadEnabled: true, mcpAllowWriteToken: true, mcpToolsEnabled: true } });
  const access = { client: 'assistant', scope: 'write' };
  const query = (await pluginMcpTools(env, access)).find((x) => x.name === 'query_plugin_records');
  const pluginRecords = new Map([[`${PID}/bundles`, new Map(Array.from({ length: 5 }, (_, i) => [`d${i}`, { name: '字'.repeat(1900) }]))]]);
  const seen = await query.run({ plugin_id: PID, collection: 'bundles' }, { env, access, overlay: new Map(), pluginRecords });
  assert.equal(seen.records[0].data.name, 'Saved');
  assert.ok(new TextEncoder().encode(JSON.stringify(seen)).length <= 20 * 1024);
  assert.ok(seen.unsavedDraftsOmitted > 0 && seen.unsavedDrafts.length + seen.unsavedDraftsOmitted === 5);
});

test('失败判定：原来要做全部，重试只做其中一条不算做成；报错点名缺列表时补上才算', () => {
  const args = (input) => ({ plugin_id: PID, tool: 'add-member', input });
  const left = (error, failed, retry, missing) =>
    remainingFailures([{ id: '1', name: 'run_plugin_tool', args: args(failed), error, missing }], 'run_plugin_tool', args(retry), {}).length;
  const all = { bundle: 'b', member: 'A', price: 9.005 };
  assert.equal(left('total 9.005 has more decimals', all, { ...all, price: 6, subscriptions: ['sa'] }), 1);
  assert.equal(left('total 9.005 has more decimals', all, { ...all, price: 9 }), 0);
  assert.equal(left('invalid input: subscriptions required', { name: 'b' }, { name: 'b', subscriptions: ['sa'] }, ['subscriptions']), 0);
  // 订阅名里碰巧有这个词、嵌套里多出列表，都不算
  assert.equal(left('Fictional subscriptions has no free seat', all, { ...all, subscriptions: ['sa'] }), 1);
  assert.equal(left('x', { scope: { name: 'b' } }, { scope: { name: 'b', only: ['sa'] } }), 1);
  assert.equal(left('x', { scope: { name: 'b' } }, { scope: { name: 'b', only: ['sa'] } }, ['scope.only']), 0);
  assert.equal(left('x', { rows: [{ n: 'b' }] }, { rows: [{ n: 'b', only: ['sa'] }] }, ['rows[0].only']), 0);
});

test('两个吊销来源各自限量：官方名单满了，社区吊销的照样看不见也用不了', async () => {
  const { env } = await setup();
  env.PLUGIN_OFFICIAL_REGISTRY_URL = 'https://registry.example.test/index.json';
  const revokedIds = Array.from({ length: 500 }, (_, i) => `dev.fictional.r${i}`);
  await writeMetaJson(env, 'official_registry', { cachedAt: Date.now(), registry: { url: env.PLUGIN_OFFICIAL_REGISTRY_URL, entries: [], revokedIds } });
  assert.equal((await names(env, 'write')).length, TOOLS.length + 3);
  await writeMetaJson(env, COMMUNITY_INDEX_KEY, { source: 'index', signed: true, revokedIds: [PID] });
  assert.equal((await names(env, 'write')).length, TOOLS.length);
  assert.equal((await call(env, 'get_settings')).structuredContent.plugins[0].revoked, true);
});

test('步骤报错统一标明可能含插件文字；只读连接不指引去用看不到的操作', async () => {
  const { env } = await setup();
  await thirdParty(env, {
    id: 'quote',
    input: { type: 'object', additionalProperties: false, properties: {} },
    steps: [
      { use: 'subscriptions', refs: ['Fictional plugin text'] },
      { use: 'put', collection: 'notes', data: { sub: 'x' } },
    ],
  });
  await denied(env, { tool: 'quote', dry_run: true, input: {} }, /Fictional plugin text.*may quote plugin data/, OTHER);
  const note = async (scope) => (await call(env, 'get_settings', {}, scope)).structuredContent.plugins_note;
  assert.match(await note('read'), /read-only/);
  assert.doesNotMatch(await note('read'), /run_plugin_tool/);
  assert.match(await note('write'), /run_plugin_tool/);
});

test('输入缺字段时，错误带上缺的是哪几项', async () => {
  const { env } = await setup();
  const access = { client: 'assistant', scope: 'write' };
  const { run } = (await pluginMcpTools(env, access)).find((x) => x.name === 'run_plugin_tool');
  const args = { plugin_id: PID, tool: 'create-bundle', dry_run: true, input: { name: 'b', seats: 4, price: 9 } };
  await assert.rejects(run(args, { env, access }), (e) => /subscriptions required/.test(e.message) && e.missing.join() === 'subscriptions');
});

test('查询预算逐字节守住：正好放满时也不多一个字节', async () => {
  const { env } = await setup();
  await setPluginConfig(env, PID, { grants: { mcpReadEnabled: true, mcpAllowWriteToken: true, mcpToolsEnabled: true } });
  await save(env, 'create-bundle', { ...BUNDLE, name: 'One' });
  await save(env, 'create-bundle', { ...BUNDLE, name: 'Two' });
  const access = { client: 'assistant', scope: 'write' };
  const query = (await pluginMcpTools(env, access)).find((x) => x.name === 'query_plugin_records');
  const pluginRecords = new Map([[`${PID}/bundles`, new Map([['d', { name: 'x'.repeat(1900) }]])]]);
  const size = (v) => new TextEncoder().encode(JSON.stringify(v)).length;
  const ask = () => query.run({ plugin_id: PID, collection: 'bundles', limit: 1 }, { env, access, overlay: new Map(), pluginRecords });
  // 直接改库把第一条撑到预算边缘，逐字节越过去
  const id = (await ask()).records[0].id;
  const pad = async (n) => {
    const notes = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`k${i}`, 'x'.repeat(Math.floor((n + i) / 10))]));
    await env.DB.prepare("UPDATE plugin_data SET data = ?2 WHERE plugin_id = ?1 AND kind = 'record' AND record_id = ?3")
      .bind(PID, JSON.stringify(notes), id)
      .run();
  };
  await pad(18000);
  const first = await ask();
  assert.equal(first.records.length, 1);
  const base = 18000 + 20 * 1024 - size({ ...first, unsavedDrafts: [], unsavedDraftsOmitted: 1 });
  let full = 0;
  for (let n = base - 4; n <= base + 4; n++) {
    await pad(n);
    const seen = await ask();
    assert.ok(size(seen) <= 20 * 1024, `${n}: ${size(seen)}`);
    full = Math.max(full, seen.records.length ? size(seen) : 0);
  }
  assert.ok(full >= 20 * 1024 - 2, String(full));
});
