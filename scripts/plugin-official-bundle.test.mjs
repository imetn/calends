// 合租套餐插件的原生界面：节点校验与渲染、套餐记录、拆账、加成员的四种结局、收款与凭证、旧记录兼容。全部使用虚构数据。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { ledger, sub, today, installHarness } from './plugin-official-harness.mjs';

installHarness();

const SUBS = () => [sub('sa', { price: 20 }), sub('sb', { price: 10 }), sub('sc', { price: 70, currency: 'CNY' })];
const bundle = (patch = {}) => ({
  name: 'Fictional media',
  status: 'active',
  subscriptionIds: ['sa', 'sb'],
  seats: 4,
  currency: 'USD',
  billEvery: 1,
  defaultFee: 9,
  splitMode: 'auto',
  ...patch,
});
const setup = async (opts = {}) => {
  const L = await ledger('carpool-bundle', { subs: SUBS(), ...opts });
  return L;
};
const members = (L) => L.records('memberships');
const shareOf = async (L, id) => (await L.state()).subscriptions.find((s) => s.id === id).share;
const sum = (list) => Math.round(list.reduce((a, x) => a + x.amount, 0) * 1000);

test('每个界面：空数据、有数据、缺汇率都通过节点校验并能画出', async () => {
  const L = await setup();
  const empty = await L.open('bundles');
  assert.match(await empty.html(), /No carpool bundles yet/);
  for (const [id, params] of [
    ['detail', { id: 'none' }],
    ['member', { bundleId: 'none' }],
    ['collect', { id: 'none' }],
  ])
    assert.match(await (await L.open(id, params)).html('sheet'), /This bundle is gone/);
  assert.equal((await L.open('subscription', { subscriptionId: 'sa' })).tree, null);
  assert.equal((await L.open('person', { personId: 'p1' })).tree, null);
  assert.match(await (await L.open('edit')).html('sheet'), /Basics/);

  await L.put('bundles', 'b1', bundle(), 0);
  const add = await L.open('member', { bundleId: 'b1' });
  await add.submit('member', { name: 'Fictional Ann' });
  assert.deepEqual(add.log.closed.length, 1, JSON.stringify(add.state));
  const [m] = await members(L);

  for (const rates of [{ USD: 1, CNY: 7 }, { CNY: 1 }]) {
    const M = await setup({ rates });
    await M.put('bundles', 'b1', bundle(), 0);
    await M.put('bundles', 'b2', bundle({ status: 'archived', name: 'Fictional old' }), 0);
    const added = await M.open('member', { bundleId: 'b1' });
    await added.submit('member', { name: 'Fictional Ann' });
    const [row] = await members(M);
    const list = await M.open('bundles');
    assert.match(await list.html(), /Fictional media/);
    list.button('Archived (1)');
    await list.button('Archived (1)')();
    assert.match(await list.html(), /Fictional old/);
    await list.run(list.find((n) => n.type === 'Seg')[0].onChange, { value: 'members' });
    assert.match(await list.html(), /Fictional Ann/);
    const detail = await M.open('detail', { id: 'b1' });
    const html = await detail.html('sheet');
    assert.match(html, /Cost per year/);
    if (!rates.USD) assert.doesNotMatch(html, /¥0(?![.\d])/);
    await detail.run(detail.find((n) => n.type === 'Seg')[0].onChange, { value: 'sub' });
    assert.match(await detail.html('sheet'), /Monthly net/);
    await (await M.open('edit', { id: 'b1' })).html('sheet');
    await (await M.open('member', { bundleId: 'b1' })).html('sheet');
    assert.match(await (await M.open('collect', { id: row.id })).html('sheet'), /Fictional sa/);
    assert.match(await (await M.open('subscription', { subscriptionId: 'sa' })).html('section'), /Fictional media/);
    assert.match(await (await M.open('person', { personId: row.data.personId ?? 'none' })).html('section'), row.data.personId ? /Fictional media/ : /^$/);
  }
  assert.equal(m.data.status, 'active');
});

test('新建与编辑套餐：记录内容、服务历史、手动拆账须等于套餐价', async () => {
  const L = await setup();
  const create = await L.open('edit');
  await create.submit('bundle', { name: ' Fictional media ', subs: ['sa', 'sb'], seats: 4, every: '1', fee: 9, currency: 'USD', manual: false });
  assert.equal(create.log.closed.length, 1, JSON.stringify(create.state));
  let [rec] = await L.records('bundles');
  assert.deepEqual(
    { ...rec.data, services: rec.data.services.map((s) => [s.subscriptionId, s.from, s.until]) },
    {
      ...bundle(),
      services: [
        ['sa', today, undefined],
        ['sb', today, undefined],
      ],
    },
  );

  const bad = await L.open('edit');
  await bad.submit('bundle', { name: '', subs: ['sa'], seats: 4, every: '1', currency: 'USD', manual: false });
  assert.deepEqual(Object.keys(bad.state.errors).sort(), ['fee', 'name', 'subs']);
  const unbalanced = await L.open('edit');
  await unbalanced.submit('bundle', { name: 'x', subs: ['sa', 'sb'], seats: 4, every: '1', fee: 10, currency: 'USD', manual: true, split: { sa: 9, sb: 2 } });
  assert.ok(unbalanced.state.errors._);
  assert.equal((await L.records('bundles')).length, 1);

  const add = await L.open('member', { bundleId: rec.id });
  await add.submit('member', { name: 'Fictional Ann' });
  const edit = await L.open('edit', { id: rec.id });
  await edit.submit('bundle', { swapping: true, swap: { sb: 'sc' }, manual: true, split: { sa: 5, sb: 4 } });
  assert.equal(edit.log.closed.length, 1, JSON.stringify(edit.state));
  [rec] = await L.records('bundles');
  assert.deepEqual(rec.data.subscriptionIds, ['sa', 'sc']);
  assert.deepEqual(rec.data.manualSplits, [
    { subscriptionId: 'sa', amount: 5 },
    { subscriptionId: 'sc', amount: 4 },
  ]);
  assert.deepEqual(
    rec.data.services.map((s) => [s.subscriptionId, s.until ?? null]),
    [
      ['sa', null],
      ['sb', today],
      ['sc', null],
    ],
  );
  assert.equal(rec.data.services[1].serviceId, rec.data.services[2].serviceId, 'the new plan keeps the slot');
  const [m] = await members(L);
  assert.deepEqual(m.data.coveredSubIds, ['sa', 'sc']);
  assert.deepEqual(
    m.data.links.map((l) => l.subscriptionId),
    ['sa'],
  );

  const archive = await L.open('edit', { id: rec.id });
  await archive.button('Archive')();
  assert.equal((await L.records('bundles'))[0].data.status, 'archived');
});

test('拆账按币种最小单位分摊余数，各项之和等于总额', async () => {
  for (const [currency, total] of [
    ['USD', 10],
    ['JPY', 1000],
    ['KRW', 1000],
  ]) {
    const L = await setup({ subs: [sub('sa', { price: 1 }), sub('sb', { price: 1 }), sub('sd', { price: 1 })], rates: { USD: 1, JPY: 150, KRW: 1400 } });
    await L.put('bundles', 'b1', bundle({ subscriptionIds: ['sa', 'sb', 'sd'], currency, defaultFee: total }), 0);
    const add = await L.open('member', { bundleId: 'b1' });
    await add.submit('member', { name: 'Fictional Ann', currency });
    const [m] = await members(L);
    assert.ok(m, `${currency}: ${JSON.stringify(add.state)}`);
    assert.equal(sum(m.data.splits), Math.round(total * 1000), currency);
    if (currency !== 'USD') assert.ok(m.data.splits.every((x) => Number.isInteger(x.amount)));
    const fees = await Promise.all(['sa', 'sb', 'sd'].map(async (id) => ({ amount: (await shareOf(L, id)).members[0].fee })));
    assert.equal(sum(fees), Math.round(total * 1000));
  }
});

test('加成员：确认后回填；取消与出错删除；unknown 留 pending 且核对只认本人本订阅', async () => {
  const L = await setup();
  await L.put('bundles', 'b1', bundle(), 0);
  // 订阅上原有的别人：任何路径都不得认领
  const stranger = await createStranger(L);

  for (const outcome of ['cancelled', 'error']) {
    const add = await L.open('member', { bundleId: 'b1' });
    add.outcome = outcome;
    await add.submit('member', { name: 'Fictional Ann' });
    assert.deepEqual(await members(L), [], outcome);
  }

  const ok = await L.open('member', { bundleId: 'b1' });
  ok.synced = false;
  await ok.submit('member', { name: 'Fictional Ann' });
  assert.equal(ok.log.proposals.length, 1, 'synced:false is never proposed again');
  let [m] = await members(L);
  assert.equal(m.data.status, 'active');
  assert.deepEqual(
    m.data.links.map((l) => l.subscriptionId),
    ['sa', 'sb'],
  );
  assert.ok(!m.data.links.some((l) => l.memberId === stranger));
  // 手填姓名的人由账本建进名册：把人员 id 记下来，人员页的区块才找得到这份套餐
  const ann = (await shareOf(L, 'sa')).members.find((x) => x.name === 'Fictional Ann').personId;
  assert.ok(ann);
  assert.deepEqual([m.data.personId, m.data.personKey], [ann, `p:${ann}`]);

  const dup = await L.open('member', { bundleId: 'b1' });
  await dup.submit('member', { name: 'fictional ann' });
  assert.ok(dup.state.errors.name);
  assert.equal(dup.log.proposals.length, 0);

  // unknown 且账本确实没写：核对不到，不猜；可删除
  const lost = await L.open('member', { bundleId: 'b1' });
  lost.outcome = 'unknown';
  await lost.submit('member', { name: 'Fictional Cy' });
  assert.equal(lost.log.proposals.length, 1);
  let pending = (await members(L)).find((r) => r.data.name === 'Fictional Cy');
  assert.equal(pending.data.status, 'pending');
  // 重开界面后只看到 pending，不自动重放
  const again = await L.open('detail', { id: 'b1' });
  await again.button('Check')();
  assert.equal(again.log.proposals.length, 0);
  assert.equal((await members(L)).find((r) => r.id === pending.id).data.status, 'pending');
  const drop = again.find((n) => n.type === 'ConfirmButton' && n.label === 'Delete')[0];
  await again.run(drop.onPress, {});
  assert.ok(!(await members(L)).some((r) => r.id === pending.id));

  // unknown 但账本已写：核对后转 active，只认本人
  const written = await L.open('member', { bundleId: 'b1' });
  written.outcome = 'unknown-written';
  await written.submit('member', { name: 'Fictional Dee' });
  const reopened = await L.open('bundles');
  await reopened.button('Check')();
  pending = (await members(L)).find((r) => r.data.name === 'Fictional Dee');
  assert.equal(pending.data.status, 'active');
  const dee = (await shareOf(L, 'sa')).members.find((x) => x.name === 'Fictional Dee');
  assert.equal(pending.data.links.find((l) => l.subscriptionId === 'sa').memberId, dee.id);
  assert.equal(pending.data.personId, dee.personId);
});

/** 在 sa 上放一位套餐外的成员 */
async function createStranger(L) {
  const { createProposal, confirmProposal } = await import('../worker/plugins/proposals.ts');
  const view = await createProposal(L.env, 'carpool-bundle', {
    steps: [
      { action: 'set_share', args: { subscription: 'sa', role: 'owner', seats: 4 } },
      { action: 'save_share_member', args: { subscription: 'sa', name: 'Fictional Stranger', fee: 2, fee_currency: 'USD', bill_every: 1 } },
    ],
  });
  const done = await confirmProposal(L.env, view.proposalId);
  return done.results.find((r) => r.action === 'save_share_member').memberId;
}

test('续接：订阅上已有的同一人直接关联，不再加一次', async () => {
  const L = await setup();
  await L.put('bundles', 'b1', bundle(), 0);
  const stranger = await createStranger(L);
  const add = await L.open('member', { bundleId: 'b1' });
  await add.submit('member', { name: 'Fictional Stranger' });
  assert.deepEqual(
    add.log.proposals[0].map((s) => [s.action, s.args.subscription]),
    [
      ['set_share', 'sb'],
      ['save_share_member', 'sb'],
    ],
  );
  const [m] = await members(L);
  assert.equal(m.data.links.find((l) => l.subscriptionId === 'sa').memberId, stranger);
  assert.equal((await shareOf(L, 'sa')).members.length, 1);
});

test('收款：按拆账写入各订阅、重复提交不重复提案、凭证失败不影响已入账', async () => {
  const L = await setup();
  await L.put('bundles', 'b1', bundle(), 0);
  const add = await L.open('member', { bundleId: 'b1' });
  await add.submit('member', { name: 'Fictional Ann' });
  const [m] = await members(L);

  const off = await L.open('collect', { id: m.id });
  await off.submit('collect', { total: 9, rows: ['sa', 'sb'], amounts: { sa: 8 } });
  assert.ok(off.state.errors._);
  assert.equal(off.log.proposals.length, 0);

  const pay = await L.open('collect', { id: m.id });
  pay.attachResult = () => {
    throw new Error('file_failed');
  };
  await Promise.all([
    pay.submit('collect', { total: 9, rows: ['sa', 'sb'], date: today }),
    pay.submit('collect', { total: 9, rows: ['sa', 'sb'], date: today }),
  ]);
  assert.equal(pay.log.proposals.length, 1);
  assert.equal(sum(pay.log.proposals[0].map((s) => s.args)), 9000);
  assert.equal(pay.state.done.count, 2);
  await pay.button('Upload a screenshot')();
  assert.equal(pay.state.attachFailed, true);
  assert.match(await pay.html('sheet'), /The payment is recorded/);
  for (const id of ['sa', 'sb']) assert.equal((await shareOf(L, id)).members[0].receipts.length, 1);
  assert.equal(pay.log.attached[0].length, 2);

  const detail = await L.open('detail', { id: 'b1' });
  assert.match(await detail.html('sheet'), /Recent payments/);
  // 退出、豁免、删收款在核心的成员资料里做，入口在收款弹窗头部
  const again = await L.open('collect', { id: m.id });
  await again.run(again.find((n) => n.type === 'Menu')[0].items[0].onPress, {});
  assert.equal(again.log.core[0][0], 'member');
});

test('补齐：套餐里覆盖但账本缺的订阅', async () => {
  const L = await setup();
  await L.put('bundles', 'b1', bundle(), 0);
  await L.put(
    'memberships',
    'm1',
    {
      bundleId: 'b1',
      personKey: 'n:fictional ann',
      name: 'Fictional Ann',
      coveredSubIds: ['sa', 'sb'],
      fee: 9,
      currency: 'USD',
      billEvery: 1,
      splitMode: 'auto',
      status: 'active',
    },
    0,
  );
  const detail = await L.open('detail', { id: 'b1' });
  await detail.button('Add')();
  assert.deepEqual(
    detail.log.proposals[0].map((s) => s.action),
    ['set_share', 'save_share_member'],
  );
  assert.equal((await members(L))[0].data.links.length, 1);
});

test('旧版记录（无 pending、无 personId、无 links）照常读取；界面版本递增且 bundles 结构未变', async () => {
  const L = await setup();
  assert.equal(L.manifest.version, '1.3.0');
  await L.put('bundles', 'b1', bundle({ services: [{ serviceId: 's1', label: 'x', subscriptionId: 'sa', from: '2026-01-01' }] }), 0);
  await L.put(
    'memberships',
    'm1',
    { bundleId: 'b1', personKey: 'n:ann', name: 'Ann', coveredSubIds: ['sa'], fee: 6, currency: 'USD', billEvery: 1, splitMode: 'auto', status: 'left' },
    0,
  );
  assert.match(await (await L.open('bundles')).html(), /Fictional media/);
  const detail = await L.open('detail', { id: 'b1' });
  assert.doesNotMatch(await detail.html('sheet'), /Ann/);
});

test('1.1.0 的记录经 v6 备份恢复、升级到新版后照常读取；没有记录时区块引用为空', async () => {
  const { exportAll, parseBackup, restoreAll } = await import('../worker/backup.ts');
  const { installBundle } = await import('../worker/plugins/store.ts');
  const { referencedIds } = await import('../worker/plugins/records.ts');
  const fresh = await setup();
  assert.deepEqual((await referencedIds(fresh.env, 'carpool-bundle', ['bundles', 'memberships'])).refs, {
    bundles: { subscriptions: [], people: [] },
    memberships: { subscriptions: [], people: [] },
  });

  // 按 1.1.0 的清单装一份旧版：没有 pending、没有人员引用、只有合租页一个界面
  const current = JSON.parse(readFileSync(new URL('../examples/plugins/carpool-bundle/bundle.json', import.meta.url), 'utf8'));
  const old = structuredClone(current);
  old.manifest.version = '1.1.0';
  old.manifest.contributes.surfaces = old.manifest.contributes.surfaces.slice(0, 1);
  const memberships = old.manifest.contributes.collections[1];
  delete memberships.refs.personIdFields;
  memberships.schema.properties.status.enum = ['active', 'left'];
  const src = await setup({ install: old });
  await src.put('bundles', 'b1', bundle(), 0);
  const record = {
    bundleId: 'b1',
    personKey: 'n:ann',
    name: 'Ann',
    coveredSubIds: ['sa'],
    fee: 6,
    currency: 'USD',
    billEvery: 1,
    splitMode: 'auto',
    status: 'active',
  };
  await src.put('memberships', 'm1', record, 0);
  const backup = JSON.parse(JSON.stringify(await exportAll(src.env)));
  assert.equal(backup.version, 6);

  const dst = await setup();
  await restoreAll(dst.env, parseBackup(backup));
  await installBundle(dst.env, current);
  assert.deepEqual((await dst.records('memberships'))[0].data, record);
  assert.match(await (await dst.open('bundles')).html(), /Fictional media/);
  assert.match(await (await dst.open('detail', { id: 'b1' })).html('sheet'), /Ann/);
});

test('任意账期与买断的订阅都能画：不出现缺失的文案键', async () => {
  const L = await setup({
    subs: [
      sub('sa', { cycle: { unit: 'month', every: 2 } }),
      sub('sb', { cycle: { unit: 'week', every: 1 } }),
      sub('sd', { cycle: { unit: 'lifetime', every: 1 } }),
    ],
  });
  await L.put('bundles', 'b1', bundle({ subscriptionIds: ['sa', 'sb', 'sd'] }), 0);
  assert.match(await (await L.open('edit', { id: 'b1' })).html('sheet'), /2 months/);
  await (await L.open('detail', { id: 'b1' })).html('sheet');
  await (await L.open('bundles')).html();
});

test('结果未知或回填失败后不能再提交同一笔；已退出的成员不显示成已结清', async () => {
  const L = await setup();
  await L.put('bundles', 'b1', bundle(), 0);
  const ann = { bundleId: 'b1', personKey: 'n:fictional ann', name: 'Fictional Ann', coveredSubIds: ['sa', 'sb'], fee: 9, currency: 'USD', billEvery: 1 };
  await L.put('memberships', 'm1', { ...ann, splitMode: 'auto', status: 'active' }, 0);
  const detail = await L.open('detail', { id: 'b1' });
  detail.outcome = 'unknown';
  await detail.button('Add')();
  await detail.button('Add')();
  assert.equal(detail.log.proposals.length, 1);
  assert.equal(detail.state.flash, 'unknown');

  // 账本已写、关联没写成：表单收起提交按钮，待核对记录还在
  const add = await L.open('member', { bundleId: 'b1' });
  const { upsert } = await import('../worker/store.ts');
  const realPut = L.env.DB.prepare.bind(L.env.DB);
  L.env.DB.prepare = (sql) => {
    if (/plugin_data/.test(sql) && !/'!/.test(sql) && /^\s*(insert|update)/i.test(sql) && add.log.proposals.length) throw new Error('fictional failure');
    return realPut(sql);
  };
  await add.submit('member', { name: 'Fictional Bob' });
  L.env.DB.prepare = realPut;
  assert.equal(add.state.outcome, 'unlinked', JSON.stringify(add.state));
  assert.equal(add.render().submit, undefined);
  assert.equal((await members(L)).find((r) => r.data.name === 'Fictional Bob').data.status, 'pending');

  const s = (await L.state()).subscriptions;
  for (const id of ['sa', 'sb']) {
    const x = s.find((v) => v.id === id);
    const gone = { id: `g-${id}`, name: 'Fictional Cat', share: 1, fee: 5, feeCurrency: 'USD', billEvery: 1, joined: '2026-01-01', left: '2026-06-01' };
    await upsert(L.env, 'subscriptions', id, { ...x, share: { ...x.share, members: [...x.share.members, { ...gone, receipts: [], waived: [] }] } });
  }
  const links = ['sa', 'sb'].map((id) => ({ subscriptionId: id, memberId: `g-${id}` }));
  await L.put('memberships', 'm3', { ...ann, personKey: 'n:fictional cat', name: 'Fictional Cat', links, splitMode: 'auto', status: 'active' }, 0);
  const after = await L.open('detail', { id: 'b1' });
  const row = after.find((n) => n.key === 'm3' && n.kind === 'item')[0];
  assert.equal(row.status[0].text, L.strings['status.left']);
});

test('收款总额的占位数只算选中的订阅', async () => {
  const L = await setup();
  await L.put('bundles', 'b1', bundle(), 0);
  await (await L.open('member', { bundleId: 'b1' })).submit('member', { name: 'Fictional Ann' });
  const pay = await L.open('collect', { id: (await members(L))[0].id });
  const total = () => pay.find((n) => n.type === 'MoneyField' && n.name === 'total')[0].placeholder;
  pay.type('collect', { rows: ['sa', 'sb'] });
  assert.equal(total(), 9);
  pay.type('collect', { rows: ['sb'] });
  assert.equal(total(), 3);
  pay.type('collect', { currency: 'CNY' });
  assert.equal(total(), null);
});

test('两个套餐共用同一订阅与成员：顶部合计只算一次；没有待收时不出现待收', async () => {
  const L = await setup();
  await L.put('bundles', 'b1', bundle(), 0);
  await L.put('bundles', 'b2', bundle({ name: 'Fictional tools', subscriptionIds: ['sb', 'sc'] }), 0);
  const list = await L.open('bundles');
  const top = list.find((n) => n.type === 'Metrics')[0].items;
  const net = top[0].value.vars.v.parts;
  const of = (cur) => Math.round(net.filter((x) => x.currency === cur).reduce((a, x) => a + x.value, 0));
  // 20 + 10 每月，10 那条在两个套餐里都有
  assert.deepEqual([of('USD'), of('CNY')], [-360, -840]);
  assert.ok(!top.some((x) => x.label === L.strings['metric.pending']));
});

test('成本池每行写出下次扣款日', async () => {
  const L = await setup();
  await L.put('bundles', 'b1', bundle(), 0);
  const detail = await L.open('detail', { id: 'b1' });
  const next = JSON.stringify(detail.tree ?? detail.find(() => true)).split(JSON.stringify(L.strings['detail.next']).slice(1, -1)).length - 1;
  assert.ok(next >= 2, `rows with a next date: ${next}`);
});

test('首期按天折算时，收款的占位数就是账本要记的数', async () => {
  const L = await setup({
    subs: [sub('sa', { price: 20 }), sub('sb', { price: 10 })].map((s) => ({
      ...s,
      share: { ...s.share, role: 'owner', seats: 4, members: [], since: '2026-12-21', collectFrom: '2026-12-21' },
    })),
  });
  await L.put('bundles', 'b1', bundle(), 0);
  await (await L.open('member', { bundleId: 'b1' })).submit('member', { name: 'Fictional Ann' });
  const pay = await L.open('collect', { id: (await members(L))[0].id });
  const shown = pay.find((n) => n.type === 'MoneyField' && n.name === 'total')[0].placeholder;
  assert.ok(shown > 0 && shown < 9, `prorated: ${shown}`);
  await pay.submit('collect', {});
  const booked = sum((await Promise.all(['sa', 'sb'].map((id) => shareOf(L, id)))).flatMap((x) => x.members.flatMap((m) => m.receipts ?? [])));
  assert.equal(booked, Math.round(shown * 1000));
});
