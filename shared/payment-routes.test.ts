// 支付路径在改写、同步、推算与报表里都不能换主：虚构账本，业务日期固定，不读系统时间。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { addDays, cashChargesBetween, nextCharge, routeBalanceHealth, runwaysFor, todayIn } from './billing.ts';
import { chargeOverride, chargeOverrideError, normalizeRoute, paymentRouteAt, resolveChargeRoute, routeHops, type PaymentRoute } from './payment-chain.ts';
import { exportSubscriptionsCsv } from './csv.ts';
import { flatten, setLocale } from './i18n.ts';
import { deleteMethodData, validateMethod } from './ledger-edit.ts';
import { buildLinkedSubRecord } from './perks.ts';
import { changePaymentRoute, changePrice, rerouteSubs, savePayment, setPhaseMethod, switchPlan, toEditForm } from './phases.ts';
import { spendPiecesBetween } from './scope-report.ts';
import { DEFAULT_SETTINGS, type AppState, type Payment, type PaymentMethod, type Subscription } from './types.ts';

const hook = registerHooks({
  load(url, ctx, next) {
    if (url.endsWith('.json')) return { format: 'module', source: `export default ${readFileSync(new URL(url), 'utf8')}`, shortCircuit: true };
    return next(url, ctx);
  },
});
const { TOOLS } = await import('../worker/ai/mcp-tools.ts');
const { SyncExec } = await import('../worker/sync-ops.ts');
const { BatchStore } = await import('../worker/sync-store.ts');
const { buildDaily } = await import('../worker/notify.ts');
const { buildIcs } = await import('../worker/ics.ts');
const { diffSubscription } = await import('../worker/plugins/proposals.ts');
const { prepareEditorSave, rebuildEditForm } = await import('../app/src/views/editor/save.ts');
hook.deregister();

const TODAY = '2026-04-10';
const card = (id: string, extra: Partial<PaymentMethod> = {}): PaymentMethod => ({ id, name: `卡 ${id}`, kind: 'debit', currency: 'USD', ...extra });
const wallet = (id: string, extra: Partial<PaymentMethod> = {}): PaymentMethod => card(id, { name: `钱包 ${id}`, kind: 'wechat', ...extra });
const store = (id: string, extra: Partial<PaymentMethod> = {}): PaymentMethod => card(id, { name: `商城 ${id}`, kind: 'appstore', ...extra });
const sub = (extra: Partial<Subscription> = {}): Subscription => ({
  id: 's1',
  name: '虚构订阅',
  category: '工具',
  tags: [],
  price: 20,
  currency: 'USD',
  cycle: { unit: 'month', every: 1 },
  start: '2026-01-15',
  status: 'active',
  methodId: 'A',
  ...extra,
});
const ledger = (methods: PaymentMethod[], subscriptions: Subscription[]): AppState => ({
  settings: DEFAULT_SETTINGS,
  subscriptions,
  methods,
  people: [],
  fx: { base: 'USD', date: TODAY, rates: { USD: 1, CNY: 7 } },
  fxHistory: {},
});
const hops = (r: PaymentRoute) => routeHops(r).join('>');
const at = (s: Subscription, day: string) => {
  const phase = s.phases?.findLast((p) => p.start <= day) ?? s;
  return hops(paymentRouteAt(phase, day));
};

/** 内存里的账本：真正的写工具与同步执行器都跑在它上面，回读的是存下来的 JSON */
function memory(methods: PaymentMethod[], subscriptions: Subscription[]) {
  const rows = (results: unknown[]) => ({ results }) as unknown as D1Result;
  const kv = [
    { key: 'settings', value: JSON.stringify(DEFAULT_SETTINGS) },
    { key: 'rev', value: '1' },
    { key: 'fx', value: JSON.stringify({ base: 'USD', date: TODAY, rates: { USD: 1, CNY: 7 } }) },
  ];
  const data = (list: Array<{ id: string }>) => rows(list.map((x) => ({ id: x.id, data: JSON.stringify(x) })));
  const batch = new BatchStore([data(subscriptions), data(methods), rows(kv), rows([])]);
  const ctx = { env: {}, access: { client: 'mcp', scope: 'write' }, store: batch, today: TODAY } as never;
  return {
    call: (name: string, args: object) => TOOLS.find((x) => x.name === name)!.run(args as never, ctx) as Promise<Record<string, unknown>>,
    sync: (op: object) => new SyncExec({} as never, batch).run({ at: { date: TODAY }, ...op } as never),
    sub: (id = 's1') => batch.raw('subscriptions', id) as Subscription,
    state: () => batch.loadState(),
  };
}

test('批量换卡按今天生效的那张比较：早已换过的不再改写历史，真要换时列出受影响的扣款', async () => {
  const switched = changePaymentRoute(sub(), '2026-03-01', { methodId: 'B' }, TODAY);
  const db = memory([card('A'), card('B'), card('C')], [switched]);
  const same = { targets: [{ id: 's1' }], set: { method: 'B' } };
  await db.call('batch_update_subscriptions', same);
  assert.deepEqual([at(db.sub(), '2026-01-15'), at(db.sub(), '2026-03-15')], ['A', 'B']);

  const toC = { targets: [{ id: 's1' }], set: { method: 'C' } };
  const preview = await db.call('batch_update_subscriptions', { ...toC, dry_run: true });
  assert.deepEqual(preview.history, [{ id: 's1', phase: '2026-01-15', previous: 'B' }]);
  await db.call('batch_update_subscriptions', { ...toC, confirm_history: preview.history });
  assert.deepEqual([at(db.sub(), '2026-01-15'), at(db.sub(), '2026-03-15'), at(db.sub(), TODAY)], ['A', 'C', 'C']);
});

test('同步补丁核对当天生效的来源，不拿以后才生效的那张放行', async () => {
  const planned = changePaymentRoute(sub({ methodId: 'S', fundingMethodId: 'A' }), '2026-05-01', { methodId: 'S', fundingMethodId: 'B' }, TODAY);
  const methods = [store('S'), card('A'), card('B'), card('C')];
  const patch = (from: string) => ({ name: 'patch@1', target: 'sub/s1', fields: { fundingMethodId: { from, to: 'C' } } });

  const stale = memory(methods, [planned]);
  assert.equal(((await stale.sync(patch('B'))) as { code?: string }).code, 'field_changed');
  assert.deepEqual(stale.sub(), JSON.parse(JSON.stringify(planned)));

  const db = memory(methods, [planned]);
  assert.deepEqual(await db.sync(patch('A')), { ok: true });
  assert.deepEqual([at(db.sub(), TODAY), at(db.sub(), '2026-05-01')], ['S>C', 'S>B']);

  // 意图操作同样：只带以后那张的期望不放行，冻结了整份安排的才按存储值核对
  const intent = (expect: object) => ({
    name: 'update_subscription@1',
    target: 'sub/s1',
    args: { subscription: 's1', set: { funding_method: 'C' } },
    expect: { fundingMethodId: 'B', ...expect },
  });
  const loose = memory(methods, [planned]);
  assert.equal(((await loose.sync(intent({}))) as { code?: string }).code, 'expect_failed');
  const frozen = { paymentHistory: planned.paymentHistory, phases: null };
  assert.deepEqual(await loose.sync(intent(frozen)), { ok: true });
  assert.deepEqual([at(loose.sub(), TODAY), at(loose.sub(), '2026-05-01')], ['S>C', 'S>B']);
});

test('手工拆分的付款按记下的来源扣，余额不够也不转给没付过钱的卡', () => {
  const methods = [
    wallet('W'),
    wallet('P', { parentId: 'W', poolRole: 'stored', balance: 3, balanceAsOf: '2026-04-01', defaultFundingId: 'A' }),
    card('A', { balance: 100, balanceAsOf: '2026-04-01' }),
    card('B', { balance: 100, balanceAsOf: '2026-04-01' }),
  ];
  const paid = savePayment(sub({ start: '2026-04-08', methodId: 'B' }), TODAY, {
    date: '2026-04-08',
    amount: 20,
    funding: [
      { methodId: 'P', amount: 12 },
      { methodId: 'B', amount: 8 },
    ],
  });
  const runways = runwaysFor(ledger(methods, [paid]), TODAY);
  assert.deepEqual(
    ['P', 'B', 'A'].map((id) => runways.get(id)!.current),
    [-9, 92, 100],
  );
});

test('单笔付款写明不经过中间钱包、由入口自己出钱，存下来再读仍然如此', async () => {
  const methods = [store('S'), wallet('W', { balance: 50, balanceAsOf: '2026-04-01' }), card('A', { balance: 100, balanceAsOf: '2026-04-01' })];
  const base = sub({ start: '2026-04-15', methodId: 'S', viaMethodId: 'W', fundingMethodId: 'A' });
  const pay = { subscription: 's1', date: '2026-04-08', amount: 20, allow_duplicate: true };
  const resolved = (s: Subscription) =>
    hops(
      resolveChargeRoute(
        s,
        '2026-04-08',
        s.payments!.find((p) => p.date === '2026-04-08')!,
      ),
    );

  const direct = memory(methods, [base]);
  await direct.call('record_payment', { ...pay, method: 'S', via_method: null, funding_method: 'A' });
  assert.equal(resolved(direct.sub()), 'S>A');
  const runways = runwaysFor(await direct.state(), TODAY);
  assert.deepEqual([runways.get('W')!.current, runways.get('A')!.current], [50, 80]);

  const own = memory(methods, [base]);
  await own.call('record_payment', { ...pay, funding_method: null });
  assert.equal(resolved(own.sub()), 'S');

  // 只改金额时，这一笔自己的来源原样留着
  const edited = savePayment(direct.sub(), TODAY, { date: '2026-04-08', amount: 25 }, { date: '2026-04-08', index: 0 });
  assert.equal(resolved(edited), 'S>A');

  for (const from of ['S>W>A', 'S>A', 'S', 'A'])
    for (const to of ['S>W>A', 'S>W>B', 'S>A', 'S>B', 'S', 'A', 'W>A']) {
      const [a, b] = [from, to].map((x) => x.split('>')).map(([m, x, y]) => normalizeRoute({ methodId: m, viaMethodId: y && x, fundingMethodId: y ?? x }));
      const written = chargeOverride(a, b);
      assert.equal(hops(resolveChargeRoute(a, TODAY, written)), to, `${from} → ${to}`);
      assert.equal(chargeOverrideError(a, written), undefined, `${from} → ${to}`);
    }
});

test('两条订阅的路径互为上下游时每笔都算到，结果与账户排列顺序无关', () => {
  const x = wallet('X', { balance: 0, balanceAsOf: '2026-04-01' });
  const y = store('Y', { balance: 5, balanceAsOf: '2026-04-01', defaultFundingId: 'X' });
  const subs = [sub({ methodId: 'X', fundingMethodId: 'Y' }), sub({ id: 's2', price: 3, start: '2026-01-20', methodId: 'Y', fundingMethodId: 'X' })];
  const seen = [
    [x, y],
    [y, x],
  ].map((methods) => {
    const r = runwaysFor(ledger(methods, subs), TODAY);
    return ['X', 'Y'].map((id) => [
      r.get(id)!.shortfall?.date,
      r
        .get(id)!
        .forecast.slice(0, 3)
        .map((c) => [c.date, c.sub.id, c.amountInMethod]),
    ]);
  });
  assert.deepEqual(seen[0], seen[1]);
  assert.equal(seen[0][1][0], '2026-04-15');
});

test('分开记账的缴费在报表里算在真正付钱的卡上：换卡后补缴、一期由两张卡合付', () => {
  const settle = { settlement: 'separate' as const, settledBefore: '2026-01-15' };
  const pieces = (s: Subscription, methods: PaymentMethod[]) =>
    spendPiecesBetween(ledger(methods, [s]), '2026-01-01', '2026-03-31', TODAY).map((p) => [
      hops({ methodId: p.methodId, viaMethodId: p.viaMethodId, fundingMethodId: p.fundingMethodId }),
      p.amount,
    ]);
  const bill = ['2026-01-15'];
  const once = { price: 20, cycle: { unit: 'year' as const, every: 1 } };

  const late = changePaymentRoute(sub({ ...once, ...settle }), '2026-02-01', { methodId: 'B' }, TODAY);
  const paidLate = savePayment(late, TODAY, { date: '2026-02-10', amount: 20, periods: bill });
  assert.deepEqual(pieces(paidLate, [card('A'), card('B')]), [['B', 20]]);

  const pays: Payment[] = [
    { date: '2026-01-15', amount: 8, methodId: 'S', fundingMethodId: 'B', periods: bill },
    { date: '2026-01-20', amount: 12, methodId: 'S', fundingMethodId: 'C', periods: bill },
  ];
  const shared = pays.reduce((s, p) => savePayment(s, TODAY, p), sub({ ...once, ...settle, methodId: 'S', fundingMethodId: 'A' }));
  assert.deepEqual(pieces(shared, [store('S'), card('A'), card('B'), card('C')]).sort(), [
    ['S>B', 8],
    ['S>C', 12],
  ]);
  assert.equal(
    cashChargesBetween(shared, '2026-01-01', '2026-03-31', TODAY).reduce((a, c) => a + c.amount, 0),
    20,
  );
});

test('批量换绑只换用到这张卡的安排，已经约好以后改用别的卡不受影响', () => {
  const next = switchPlan(sub(), '2026-05-15', { price: 25, currency: 'USD', cycle: { unit: 'month', every: 1 }, methodId: 'A' });
  const planned = changePaymentRoute(next, '2026-06-15', { methodId: 'C' }, TODAY);
  const swap = (r: PaymentRoute) => (r.methodId === 'A' ? { methodId: 'B' } : undefined);
  const [moved] = rerouteSubs([planned], new Set(['s1']), TODAY, swap);
  assert.deepEqual(
    ['2026-03-15', '2026-04-15', '2026-05-15', '2026-06-15'].map((d) => at(moved, d)),
    ['A', 'B', 'B', 'C'],
  );

  // 同一段里约好以后换成要替换的那张：到时候换成新的，现在用的不动
  const later = changePaymentRoute(sub({ methodId: 'C' }), '2026-06-15', { methodId: 'A' }, TODAY);
  const [only] = rerouteSubs([later], new Set(['s1']), TODAY, swap);
  assert.deepEqual([at(only, TODAY), at(only, '2026-06-15')], ['C', 'B']);
  assert.deepEqual(rerouteSubs([sub({ methodId: 'C' })], new Set(['s1']), TODAY, swap), []);
});

test('删卡后单笔付款仍归原来那条路，不会落到阶段平时的卡上', async () => {
  const methods = [store('S'), wallet('W'), card('A'), card('B')];
  const paid = (pay: Partial<Payment>, base: Partial<Subscription> = {}) =>
    savePayment(sub({ methodId: 'S', fundingMethodId: 'A', ...base }), TODAY, { date: '2026-03-15', amount: 20, ...pay }, { date: '2026-03-15', index: 0 });
  const after = async (s: Subscription, id: string, into: string) => {
    const db = memory(methods, [s]);
    await db.call('update_payment_method', { action: 'delete', method: id, migrate_to: into });
    const x = db.sub();
    return hops(
      resolveChargeRoute(
        x,
        '2026-03-15',
        x.payments!.find((p) => p.date === '2026-03-15')!,
      ),
    );
  };
  assert.equal(await after(paid({ methodId: 'S', fundingMethodId: 'B' }), 'B', 'S'), 'S');
  assert.equal(await after(paid({ fundingMethodId: 'B' }), 'B', 'S'), 'S');
  // 迁移后与阶段只差一个中间钱包，也不能把钱包补回来
  assert.equal(await after(paid({ methodId: 'S', fundingMethodId: 'B' }, { viaMethodId: 'W' }), 'B', 'A'), 'S>A');
  // 拆分合并成一个来源后就是入口自己付的
  const split = [
    { methodId: 'S', amount: 5 },
    { methodId: 'B', amount: 15 },
  ];
  assert.equal(await after(paid({ funding: split }), 'B', 'S'), 'S');
});

test('换套餐时写明不要资金来源或中间钱包，新套餐就没有；没写的照旧沿用', async () => {
  const methods = [store('S'), wallet('W'), card('A')];
  const plan = { price: 30, currency: 'USD', cycle: { unit: 'month', every: 1 } };
  const last = async (extra: object) => {
    const db = memory(methods, [sub({ methodId: 'S', viaMethodId: 'W', fundingMethodId: 'A' })]);
    await db.call('change_plan', { subscription: 's1', action: 'switch', at: '2026-05-15', plan: { ...plan, ...extra } });
    return at(db.sub(), '2026-05-15');
  };
  assert.equal(await last({}), 'S>W>A');
  assert.equal(await last({ funding_method: null }), 'S');
  assert.equal(await last({ via_method: null }), 'S>A');
});

test('今天校准成 0 的账户，提示转去这条订阅自己的下一张卡，不是账户平时的那张', () => {
  const day = '2026-04-15';
  const methods = [store('S', { balance: 0, balanceAsOf: day, defaultFundingId: 'B' }), card('A'), card('B')];
  const health = (s: Subscription) => {
    const st = { ...ledger(methods, [s]), fx: { base: 'USD', date: day, rates: { USD: 1 } } };
    return routeBalanceHealth(runwaysFor(st, day), routeHops(paymentRouteAt(s, day)), 's1', nextCharge(s, day), 20, day)?.status;
  };
  assert.deepEqual(health(sub({ methodId: 'S', fundingMethodId: 'A' })), { kind: 'spills', fallbackId: 'A' });
  // 只用商城余额付的订阅没有下一张卡，不编一张出来
  assert.notEqual(health(sub({ methodId: 'S' }))?.kind, 'spills');
});

test('整段换卡只去掉读回来仍是这张卡的单笔记录', () => {
  const s = sub({
    methodId: 'B',
    paymentHistory: [
      { from: '2026-01-15', methodId: 'A' },
      { from: '2026-03-01', methodId: 'B' },
    ],
    payments: ['2026-02-15', '2026-03-15'].map((date) => ({ date, amount: 20, methodId: 'C' })),
  });
  const next = setPhaseMethod(s, s.start, 'C', TODAY);
  const read = next.payments!.map((p) => hops(resolveChargeRoute(next, p.date, p)));
  assert.deepEqual(read, ['C', 'C']);
  assert.deepEqual(
    next.payments!.map((p) => p.methodId),
    ['C', undefined],
  );
});

test('换卡的生效日早于当前方案：从那天到今天都用新卡，之后排定的更换保留', () => {
  // 早于订阅开始日
  const early = changePaymentRoute(sub(), '2025-12-01', { methodId: 'B' }, TODAY);
  assert.deepEqual([at(early, '2026-01-15'), at(early, TODAY)], ['B', 'B']);
  // 中间已经换过一次、以后还排了一次
  const planned = changePaymentRoute(changePaymentRoute(sub(), '2026-03-01', { methodId: 'C' }, TODAY), '2026-06-01', { methodId: 'D' }, TODAY);
  const moved = changePaymentRoute(planned, '2026-02-01', { methodId: 'B' }, TODAY);
  assert.deepEqual(
    ['2026-01-15', '2026-02-15', TODAY, '2026-06-15'].map((d) => at(moved, d)),
    ['A', 'B', 'B', 'D'],
  );
  // 落在以前的方案里
  const plan = (methodId: string) => ({ price: 30, currency: 'USD', cycle: { unit: 'month' as const, every: 1 }, methodId });
  const three = switchPlan(switchPlan(sub(), '2026-03-15', plan('A')), '2026-07-15', plan('E'));
  const across = changePaymentRoute(three, '2026-02-15', { methodId: 'B' }, TODAY);
  assert.deepEqual(
    ['2026-01-15', '2026-02-15', '2026-03-15', TODAY, '2026-07-15'].map((d) => at(across, d)),
    ['A', 'B', 'B', 'B', 'E'],
  );
  // 以后才生效的照旧只加一条
  const later = changePaymentRoute(three, '2026-05-01', { methodId: 'B' }, TODAY);
  assert.deepEqual(
    [TODAY, '2026-05-15', '2026-07-15'].map((d) => at(later, d)),
    ['A', 'B', 'E'],
  );
});

test('编辑器里刚选的支付方式在调价、换套餐后还在，保存后真的生效', () => {
  const saved = changePaymentRoute(sub(), '2026-03-01', { methodId: 'B' }, TODAY);
  const opened = toEditForm(saved, TODAY);
  const picked = { ...opened, methodId: 'S', viaMethodId: 'W', fundingMethodId: 'C' };
  const repriced = rebuildEditForm(picked, changePrice(picked, TODAY, 25), TODAY);
  assert.equal(hops(repriced), 'S>W>C');
  const out = prepareEditorSave(saved, repriced, TODAY, false, repriced.price, undefined, [saved], { mode: 'from', from: TODAY });
  assert.deepEqual([at(out, '2026-02-15'), at(out, '2026-03-15'), at(out, TODAY)], ['A', 'B', 'S>W>C']);
  // 没动过支付方式时照历史取；当前方案换成新的一段时用那一段自己选的
  assert.equal(hops(rebuildEditForm(opened, changePrice(opened, TODAY, 25), TODAY)), 'B');
  const plan = { price: 30, currency: 'USD', cycle: { unit: 'month' as const, every: 1 }, methodId: 'D' };
  assert.equal(hops(rebuildEditForm(picked, switchPlan(picked, TODAY, plan), TODAY)), 'D');
  assert.equal(hops(rebuildEditForm(picked, switchPlan(picked, '2026-05-15', plan), TODAY)), 'S>W>C');
});

test('删掉钱包并迁到银行卡：卡自己出钱，零钱变成独立账户；迁到另一个钱包时零钱跟过去', () => {
  const methods = [store('S'), wallet('W'), wallet('P', { parentId: 'W', poolRole: 'stored', balance: 100 }), card('V'), wallet('Z')];
  const subs = [
    sub({ methodId: 'W', fundingMethodId: 'P', payments: [{ date: '2026-02-15', amount: 20, methodId: 'S', viaMethodId: 'W', fundingMethodId: 'P' }] }),
    sub({ id: 's2', methodId: 'S', viaMethodId: 'W', fundingMethodId: 'P' }),
    sub({ id: 's3', methodId: 'P' }),
  ];
  const read = (into: string) => {
    const r = deleteMethodData(ledger(methods, subs), 'W', into);
    const [first] = r.subscriptions;
    return {
      parent: r.methods.find((m) => m.id === 'P')?.parentId,
      routes: r.subscriptions.map((s) => at(s, TODAY)),
      paid: hops(resolveChargeRoute(first, '2026-02-15', first.payments![0])),
    };
  };
  assert.deepEqual(read('V'), { parent: undefined, routes: ['V', 'S>V'], paid: 'S>V' });
  assert.deepEqual(read('Z'), { parent: 'Z', routes: ['Z>P', 'S>Z>P'], paid: 'S>Z>P' });
});

test('删掉钱包后独立出来的预付余额仍能通过校验，之后还能充值和排序', () => {
  const pocket = card('P', { kind: 'prepaid', parentId: 'W', poolRole: 'stored', balanceShortfallMode: 'whole', defaultFundingId: 'A' });
  const st = ledger([wallet('W'), pocket, card('A')], []);
  const [left] = deleteMethodData(st, 'W', null).methods;
  assert.deepEqual([left.parentId, left.balanceShortfallMode, left.defaultFundingId], [undefined, undefined, undefined]);
  assert.doesNotThrow(() => validateMethod({ ...st, methods: [left, card('A')] }, { ...left, balance: 5 }, left));
});

test('update_subscription 只换入口：旧入口的钱包和来源不留下，用新入口平时的来源', async () => {
  const methods = [
    store('S'),
    wallet('W'),
    wallet('P', { parentId: 'W', poolRole: 'stored' }),
    wallet('Z', { defaultFundingId: 'A' }),
    wallet('N'),
    card('A'),
    card('B'),
  ];
  const base = sub({ methodId: 'S', viaMethodId: 'W', fundingMethodId: 'P' });
  const to = async (set: object) => {
    const db = memory(methods, [base]);
    await db.call('update_subscription', { subscription: 's1', set });
    return at(db.sub(), TODAY);
  };
  assert.equal(await to({ method: 'N' }), 'N');
  assert.equal(await to({ method: 'Z' }), 'Z>A');
  assert.equal(await to({ method: 'Z', funding_method: null }), 'Z');
  assert.equal(await to({ method: 'Z', funding_method: 'B' }), 'Z>B');
  assert.equal(await to({ method: 'S' }), 'S>W>P');
  assert.equal(await to({ funding_method: 'B' }), 'S>W>B');
});

test('change_plan 编辑当前方案的支付方式：改今天在用的那张，已预约的更换不动', async () => {
  const planned = changePaymentRoute(sub(), '2026-06-01', { methodId: 'B' }, TODAY);
  const db = memory([card('A'), card('B'), card('C')], [planned]);
  await db.call('change_plan', { subscription: 's1', action: 'edit', at: '2026-01-15', set: { method: 'C' } });
  assert.deepEqual([at(db.sub(), TODAY), at(db.sub(), '2026-06-15')], ['C', 'B']);
});

test('付费的关联订阅沿用主订阅整条支付路径；create_subscription 用默认支付方式时带上它平时的来源', async () => {
  const parent = changePaymentRoute(sub({ methodId: 'S', viaMethodId: 'W', fundingMethodId: 'A' }), '2026-06-01', { methodId: 'B' }, TODAY);
  const item = {
    id: 'c',
    name: '虚构加购',
    category: '工具',
    price: 5,
    currency: 'USD',
    cycle: { unit: 'month' as const, every: 1 },
    start: TODAY,
    follow: false,
  };
  assert.equal(at(buildLinkedSubRecord(item, parent, parent, TODAY), TODAY), 'S>W>A');
  const two = buildLinkedSubRecord({ ...item, price: 0, end: '2026-06-30', after: { price: 8 } }, parent, parent, TODAY);
  assert.deepEqual([at(two, TODAY), at(two, '2026-07-01'), hops(two)], ['', 'B', 'B']);

  const db = memory([store('S', { defaultFundingId: 'W' }), wallet('W', { defaultFundingId: 'A' }), card('A')], [sub({ methodId: 'S' })]);
  const make = async (id: string, args: object) => {
    await db.call('create_subscription', {
      id,
      name: `虚构 ${id}`,
      price: 5,
      currency: 'USD',
      cycle: { unit: 'month' },
      category: '工具',
      start: TODAY,
      ...args,
    });
    return at(db.sub(id), TODAY);
  };
  assert.equal(await make('n1', { method: 'S' }), 'S>W>A');
  assert.equal(await make('n2', { method: 'S', funding_method: null }), 'S');
});

test('预约换卡后，换卡前那笔的提醒、日历和导出仍写现在这张卡', () => {
  const methods = [card('A'), card('B')];
  const planned = changePaymentRoute(sub({ remindDays: 5 }), '2026-05-01', { methodId: 'B' }, TODAY);
  assert.equal(planned.methodId, 'B');
  const st = ledger(methods, [planned]);
  const text = JSON.stringify(buildDaily(st, TODAY));
  assert.ok(text.includes('卡 A') && !text.includes('卡 B'), text);
  assert.ok(exportSubscriptionsCsv(st, TODAY).includes('卡 A'));
  assert.ok(!exportSubscriptionsCsv(st, TODAY).includes('卡 B'));
  const after = JSON.stringify(buildDaily(st, '2026-05-10'));
  assert.ok(after.includes('卡 B') && !after.includes('卡 A'), after);

  setLocale('zh-CN', [flatten('server', JSON.parse(readFileSync(new URL('./locales/zh-CN/server.json', import.meta.url), 'utf8')))]);
  // 日历按真实日期生成：手动续订的到期日在换卡之前
  const real = todayIn('UTC');
  const manual = sub({ start: addDays(real, -20), renewal: 'manual', nextDue: addDays(real, 5) });
  const ics = buildIcs(ledger(methods, [changePaymentRoute(manual, addDays(real, 10), { methodId: 'B' }, real)]), 'https://example.test');
  const event = ics.split('BEGIN:VEVENT').find((x) => x.includes('-manual-'))!;
  assert.ok(event.includes('卡 A') && !event.includes('卡 B'), event);
});

test('插件提议记账只写了资金来源时，确认页的差异里看得到这笔从哪张卡出', () => {
  const before = sub({ methodId: 'S', fundingMethodId: 'A', start: '2026-04-08' });
  const pay = { date: '2026-04-08', amount: 20 };
  const shown = (extra: Partial<Payment>) =>
    diffSubscription(before, savePayment(before, TODAY, { ...pay, ...extra }), TODAY, pay).find((d) => d.field === 'payments')!.payments!;
  assert.deepEqual(
    shown({ methodId: 'S', viaMethodId: 'W', fundingMethodId: 'B' }).map((p) => [p.methodId, p.viaMethodId, p.fundingMethodId]),
    [['S', 'W', 'B']],
  );
  assert.deepEqual(
    shown({ fundingMethodId: 'B' }).map((p) => p.fundingMethodId),
    ['B'],
  );
});
