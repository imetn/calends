// 收款日历与资源台账的原生界面：节点校验与渲染（有数据、空数据、缺汇率或缺金额）、记收款与凭证、记录读写。全部使用虚构数据。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validateUITree } from '../shared/plugin-ui.ts';
import { createProposal } from '../worker/plugins/proposals.ts';
import { ledger, renderTree, sub, today, installHarness } from './plugin-official-harness.mjs';

installHarness();

async function shared(rates) {
  const L = await ledger('carpool-calendar', { subs: [sub('sa', { price: 20 })], rates });
  const view = await createProposal(L.env, 'carpool-calendar', {
    steps: [{ action: 'record_receivable', args: { subscription: 'sa', member: 'm1', count: 1, date: '2026-12-05' } }],
  }).catch(() => null);
  assert.equal(view, null, 'nothing to record yet');
  return L;
}

test('日历：空账本可画；有数据、缺汇率；记收款走提案且重复点击只提一次；凭证失败不改结果', async () => {
  const empty = await ledger('carpool-calendar', { subs: [sub('sa')] });
  assert.match(await (await empty.open('calendar')).html(), /No shared plans organized by you yet/);

  for (const rates of [{ USD: 1, CNY: 7 }, { CNY: 1 }]) {
    const L = await shared(rates);
    const { upsert } = await import('../worker/store.ts');
    await upsert(
      L.env,
      'subscriptions',
      'sa',
      sub('sa', {
        price: 20,
        share: {
          role: 'owner',
          seats: 4,
          members: [{ id: 'm1', name: 'Fictional Ann', share: 1, fee: 5, feeCurrency: 'USD', billEvery: 1, joined: '2026-10-01', receipts: [], waived: [] }],
        },
      }),
    );
    const page = await L.open('calendar');
    // 逾期来自更早的月份：默认停在今天，点「整月」才列出
    await page.button('Whole month')();
    let html = await page.html();
    assert.match(html, /Due and overdue/);
    assert.match(html, /Fictional Ann/);
    assert.match(html, /cal-grid/);
    const seg = page.find((n) => n.type === 'Seg')[0];
    await page.run(seg.onChange, { value: 'base' });
    html = await page.html();
    // 缺汇率时不能把折合金额画成 0
    if (!rates.USD) assert.doesNotMatch(html, /¥0(?![.\d])/);

    page.attachResult = () => {
      throw new Error('file_failed');
    };
    const click = page.find((n) => n.type === 'Button' && n.label === 'Record payment')[0].onPress;
    await Promise.all([page.run(click, {}), page.run(click, {})]);
    assert.equal(page.log.proposals.length, 1);
    assert.equal(page.state.flash, 'recorded', page.state.code);
    await page.button('Add receipt')();
    assert.equal(page.state.flash, 'attachFailed');
    const state = await L.state();
    assert.equal(state.subscriptions[0].share.members[0].receipts.length, 1);

    const grid = page.find((n) => n.type === 'MonthGrid')[0];
    await page.run(grid.onMonthChange, { month: '2027-01' });
    assert.match(await page.html(), /January/);
    await page.html();
  }
});

test('资源台账：示例数据、缺金额标明、新建编辑记账删除，记录内容与旧字段保留', async () => {
  const L = await ledger('resource-ledger', { subs: [sub('sa')], people: [{ id: 'p1', name: 'Fictional Ann' }] });
  const page = await L.open('ledger');
  assert.match(await page.html(), /No packages yet/);
  await page.button('Add fictional demo data')();
  let html = await page.html();
  assert.match(html, /Fictional family plan/);
  assert.match(html, /1 without amount/);
  assert.match(html, /—/);

  const create = await L.open('package');
  await create.submit('package', { name: ' Fictional box ', budget: 12, subs: ['sa'] });
  assert.equal(create.log.closed.length, 1, JSON.stringify(create.state));
  const made = (await L.records('packages')).find((r) => r.data.name === 'Fictional box');
  assert.deepEqual(made.data, { name: 'Fictional box', currency: 'USD', status: 'active', subscriptionIds: ['sa'], monthlyBudget: 12 });

  await L.put('packages', made.id, { ...made.data, note: 'keep me' }, made.version);
  const edit = await L.open('package', { id: made.id });
  await edit.submit('package', { budget: undefined, status: 'paused' });
  const edited = (await L.records('packages')).find((r) => r.id === made.id);
  assert.equal(edited.data.note, 'keep me');
  assert.equal(edited.data.monthlyBudget, undefined);

  const add = await L.open('entry', { packageId: made.id });
  await add.html('sheet');
  await add.submit('entry', { kind: 'income', date: today, person: 'p1' });
  const entry = (await L.records('entries')).find((r) => r.data.packageId === made.id);
  assert.deepEqual(entry.data, { packageId: made.id, kind: 'income', date: today, currency: 'USD', personId: 'p1' });

  await page.reload();
  const before = (await L.records('entries')).length;
  await page.run(page.find((n) => n.type === 'ConfirmButton' && n.key === `del-${entry.id}`)[0].onPress, {});
  assert.equal((await L.records('entries')).length, before - 1);
  await page.run(page.find((n) => n.type === 'Button' && n.key === `sub-${made.id}`)[0].onPress, {});
  assert.equal(page.state.flash, 'needBudget');
  await page.run(page.find((n) => n.type === 'ConfirmButton' && n.key === 'rm-demo-pkg-1')[0].onPress, {});
  assert.ok(!(await L.records('entries')).some((r) => r.data.packageId === 'demo-pkg-1'));
  await page.run(page.find((n) => n.type === 'Button' && n.key === 'sub-demo-pkg-2')[0].onPress, {});
  await page.html();
  assert.equal(page.log.proposals.length, 0, 'a package without budget never proposes');
});

test('MonthGrid：周起始日与语言跟随宿主，跨月的补位日不画内容也不可点', async () => {
  const tree = {
    type: 'MonthGrid',
    month: '2026-12',
    onSelect: 'h1',
    onMonthChange: 'h2',
    days: [
      { date: '2026-11-30', lines: [{ type: 'Text', text: 'outside' }] },
      { date: '2026-12-31', lines: [{ type: 'Money', value: 1234.5, currency: 'CNY', tone: 'gain' }] },
    ],
  };
  const monday = await renderTree(tree);
  assert.deepEqual([...monday.matchAll(/class="cal-dow">([^<]+)/g)].map((x) => x[1]).slice(0, 1), ['Mon']);
  assert.match(monday, /aria-label="Nov 30 Mon"[^>]*disabled/);
  assert.doesNotMatch(monday, /outside/);
  assert.match(monday, /pui-month-line pui-tone-gain/);
  assert.match(monday, /¥1,235|¥1,234/);
  assert.equal(monday.match(/class="cal-cell/g).length, 35);

  const sunday = await renderTree(tree, { weekStart: 0 });
  assert.equal(sunday.match(/class="cal-dow">([^<]+)/)[1], 'Sun');
  const zh = await renderTree(tree, { locale: 'zh-CN' });
  assert.match(zh, /2026年12月/);
  assert.match(zh, /今天/);
});

test('三个官方插件的每个界面在真实会话运行时里都能载入并给出合法的树', async () => {
  const { runInNewContext } = await import('node:vm');
  const { SESSION_PRELUDE } = await import('../worker/plugins/session-runtime.ts');
  const { readFileSync } = await import('node:fs');
  const data = {
    overview: { baseCurrency: 'CNY' },
    subscriptions: [sub('sa')],
    shares: [],
    shareCollections: [],
    people: [],
    fx: { base: 'USD', rates: { USD: 1, CNY: 7 } },
  };
  for (const id of ['carpool-bundle', 'carpool-calendar', 'resource-ledger']) {
    const { manifest, assets } = JSON.parse(readFileSync(new URL(`../examples/plugins/${id}/bundle.json`, import.meta.url), 'utf8'));
    for (const surface of manifest.contributes.surfaces) {
      const sent = [];
      let listener;
      const self = {
        origin: 'null',
        setTimeout,
        postMessage: (m) => sent.push(JSON.parse(JSON.stringify(m))),
        addEventListener: (_, fn) => (listener = fn),
      };
      self.self = self;
      runInNewContext(`${SESSION_PRELUDE}\n${assets['main.js']}`, self);
      const emit = (m) => listener({ data: m });
      emit({ type: 'strings', sid: 's', strings: JSON.parse(assets['strings/zh-CN.json']) });
      emit({
        type: 'open',
        sid: 's',
        iid: 'i',
        surface: surface.id,
        params: { id: 'none', bundleId: 'none', packageId: 'none', subscriptionId: 'sa', personId: 'p1' },
        ctx: { today, locale: 'zh-CN', slot: surface.slot },
      });
      let answered = 0;
      for (let turn = 0; turn < 50 && !sent.some((m) => m.type === 'tree' || m.type === 'error'); turn++) {
        for (const call of sent.filter((m) => m.type === 'call').slice(answered)) {
          answered++;
          emit({ type: 'reply', sid: 's', cid: call.cid, ok: true, value: call.method === 'getData' ? data : { records: [], nextCursor: null } });
        }
        await new Promise((resolve) => setImmediate(resolve));
      }
      const tree = sent.find((m) => m.type === 'tree');
      assert.ok(tree, `${id}/${surface.id}: ${JSON.stringify(sent.find((m) => m.type === 'error'))}`);
      if (tree.raw !== 'null') {
        const checked = validateUITree(JSON.parse(tree.raw));
        assert.ok(checked.ok && !checked.warnings.length, `${id}/${surface.id}: ${JSON.stringify(checked)}`);
      }
    }
  }
});

test('资源台账：条目分批展开并写明还剩几笔；建订阅结果未知后不重提', async () => {
  const L = await ledger('resource-ledger', { subs: [sub('sa')] });
  const pkg = { name: 'Fictional box', status: 'active', currency: 'USD', subscriptionIds: [], monthlyBudget: 5 };
  await L.put('packages', 'p1', pkg, 0);
  for (let i = 0; i < 30; i++) await L.put('entries', `e${i}`, { packageId: 'p1', kind: 'cost', date: today, currency: 'USD', amount: 1 }, 0);
  const page = await L.open('ledger');
  const rows = () => page.find((n) => n.type === 'Table')[0].rows.length;
  assert.equal(rows(), 10);
  await page.button('20 older')();
  assert.equal(rows(), 30);

  page.outcome = 'unknown';
  const create = () => page.run(page.find((n) => n.key === 'sub-p1')[0].onPress, {});
  await create();
  await create();
  assert.equal(page.log.proposals.length, 1);
  assert.equal(page.state.flash, 'unknown');
});

test('日历：记收款结果未知后不重提同一期', async () => {
  const member = { id: 'm1', name: 'Fictional Ann', share: 1, fee: 5, feeCurrency: 'USD', billEvery: 1, joined: '2026-12-01', receipts: [], waived: [] };
  const L = await ledger('carpool-calendar', { subs: [sub('sa', { share: { role: 'owner', seats: 4, members: [member] } })] });
  const page = await L.open('calendar');
  await page.button('Whole month')();
  page.outcome = 'unknown';
  const click = () => page.run(page.find((n) => n.type === 'Button' && n.label === 'Record payment')[0].onPress, {});
  await click();
  await click();
  assert.equal(page.log.proposals.length, 1);
  assert.equal(page.state.flash, 'unknown');
});
