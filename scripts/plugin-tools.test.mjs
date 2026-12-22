// 插件操作（list / describe / run_plugin_tool）：授权与渐进式披露、预览与写入一致、原子提交、同一计划只写一次、
// 与网页拆账结果一致、助手同一轮草稿相连、清单校验与风险扩大。全部使用虚构数据。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { splitByCost, splitByWeight } from '../shared/split.ts';
import { TOOL_LEDGER_ACTIONS } from '../shared/plugin-tools.ts';
import { validatePluginManifest } from '../shared/plugin-contract.ts';
import { remainingFailures } from '../shared/assistant-result.ts';
import { mcpHandler } from '../worker/ai/mcp.ts';
import { TOOLS } from '../worker/ai/mcp-tools.ts';
import { apply, confirmationArgs } from '../worker/ai/assistant.ts';
import { getRev, loadState, putKv, upsert } from '../worker/store.ts';
import { pluginMcpTools } from '../worker/plugins/mcp.ts';
import { PROPOSAL_ACTIONS, confirmProposal } from '../worker/plugins/proposals.ts';
import { putRecord } from '../worker/plugins/records.ts';
import { writeMetaJson } from '../worker/plugins/registry.ts';
import { getPlugin, installBundle, setPluginConfig, setPluginEnabled } from '../worker/plugins/store.ts';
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

  await setPluginEnabled(env, PID, false);
  assert.equal((await names(env, 'write')).length, TOOLS.length);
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
  const rnd = (n) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
  const currencies = ['USD', 'CNY', 'JPY', 'KRW', 'XYZ'];
  const fx = { base: 'USD', rates: { USD: 1, CNY: 7.13, JPY: 151.7 } };
  for (let i = 0; i < 3000; i++) {
    const ids = Array.from({ length: 1 + rnd(6) }, (_, k) => `s${k}`);
    const cur = currencies[rnd(5)];
    const total = rnd(200000) / 100;
    const list = ids.map((id) => ({
      id,
      price: rnd(5000) / 100,
      currency: currencies[rnd(5)],
      cycle: { unit: ['month', 'year', 'week', 'day', 'lifetime'][rnd(5)], every: 1 + rnd(4) },
    }));
    const subs = new Map(list.map((s) => [s.id, s]));
    const plain = (x) => Object.fromEntries(x.map((p) => [p.subscriptionId, p.amount]));
    const mine = splitByCost(total, ids, subs, cur, fx);
    assert.deepEqual(plain(mine), web.autoSplit({ fx, subs }, total, ids, cur).parts);
    const w = ids.map(() => rnd(900) / 100);
    assert.deepEqual(
      plain(splitByWeight(total, ids, w, cur)),
      web.split(total, ids, (id) => w[ids.indexOf(id)], cur),
    );
  }
});

test('手动拆账、改套餐、归档：只改给到的字段，合计不对就拒绝，成员原价不动', async () => {
  const L = await setup();
  const { env } = L;
  await denied(env, { tool: 'create-bundle', dry_run: true, input: { ...BUNDLE, splits: [{ subscription: 'sa', amount: 5 }] } }, /adds up to 5, not 9 USD/);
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
