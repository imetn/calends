import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  cashChargesBetween,
  estimateFeeAdded,
  estimateMethodSettlement,
  fromPoints,
  phaseSubs,
  runwayFor,
  subscriptionsViaMethod,
  toPoints,
  walletCashRows,
} from './billing.ts';
import { formatMethodAmount } from './format.ts';
import { resolveChargeFunding, paymentEstimate } from './funding-resolve.ts';
import { deleteMethodData, validateMethod } from './ledger-edit.ts';
import { maskForPublic } from './mask.ts';
import { topUpPlan } from './metrics.ts';
import { spendPiecesBetween } from './scope-report.ts';
import { balanceBasisHash, EMPTY_CAPABILITIES, SERVER_CAPABILITIES } from './sync-check.ts';
import { hasUnsupportedFields, liftWrite, projectDoc } from './sync-projection.ts';
import { DEFAULT_SETTINGS, type AppState, type PaymentMethod, type Subscription } from './types.ts';

const today = '2026-01-01';
const date = '2026-01-02';
const store: PaymentMethod = { id: 'store', name: 'Store', kind: 'prepaid', currency: 'USD', balance: 15, balanceAsOf: today, fallbackMethodId: 'card' };
const card: PaymentMethod = { id: 'card', name: 'Card', kind: 'credit', currency: 'USD', balance: 10, balanceAsOf: today };
const other = { ...card, id: 'other', name: 'Other' };
const sub: Subscription = {
  id: 'order',
  name: 'Order',
  start: date,
  price: 10,
  currency: 'USD',
  cycle: { unit: 'month', every: 1 },
  status: 'active',
  methodId: store.id,
  category: 'Film',
  tags: [],
};
const state = (methods = [store, card, other], subscriptions = [sub]): AppState => ({
  settings: { ...DEFAULT_SETTINGS, baseCurrency: 'USD' },
  subscriptions,
  methods,
  fx: { base: 'USD', rates: { USD: 1, NGN: 2200 / 1.57, EUR: 0.8 }, fetchedAt: today },
});
const approx = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-8, a + ' != ' + b);
const opts = { currency: 'USD', scope: 'gross', today } as const;
test('only one fallback hop, valid fees and positive point conversions', () => {
  const st = state();
  validateMethod(st, { ...store });
  for (const invalid of [
    { ...store, fallbackMethodId: 'missing' },
    { ...store, fallbackMethodId: 'store' },
    { ...card, fallbackMethodId: 'other' },
    { ...other, fallbackMethodId: 'store' },
    ...[{ percent: -1 }, { percent: 101 }, { percent: NaN }, { fixed: -1 }, { fixed: Infinity }, { currency: 'ZZZ' }, { foreignOnly: 'false' }].map((fee) => ({
      ...card,
      fee,
    })),
    ...[
      { rate: 0, unit: 'pt' },
      { rate: NaN, unit: 'pt' },
      { rate: Infinity, unit: 'pt' },
      { rate: 1, unit: ' ' },
      { rate: 1, unit: 'a'.repeat(17) },
    ].map((points) => ({ ...card, points })),
  ])
    assert.throws(() => validateMethod(st, invalid as PaymentMethod));
  const m = { ...store, fee: { percent: 0, fixed: 0 }, points: { rate: 100, unit: ' pt ' } };
  validateMethod(st, m);
  assert.equal(m.fee, undefined);
  assert.equal(m.points.unit, 'pt');
  assert.throws(() => deleteMethodData(st, 'card'));
  assert.equal(deleteMethodData(st, 'card', null).methods[0].fallbackMethodId, undefined);
  assert.equal(deleteMethodData(st, 'card', 'store').methods[0].fallbackMethodId, undefined);
  assert.equal(deleteMethodData(st, 'card', 'other').methods[0].fallbackMethodId, 'other');
  assert.throws(() => deleteMethodData(state([store, card, other, { ...store, id: 'two', fallbackMethodId: 'other' }]), 'card', 'two'));
});

test('direct, pass-through and overflow draws share one card runway and recharge deadline', () => {
  const pass = { ...store, id: 'pass', balance: undefined };
  const st = state([store, card, pass], [sub, { ...sub, id: 'direct', price: 2, methodId: 'card' }, { ...sub, id: 'via', price: 1, methodId: 'pass' }]);
  const a = runwayFor(store, st, today)!;
  const b = runwayFor(card, st, today)!;
  assert.equal(a.shortfall, undefined);
  assert.equal(a.fallbackSwitch?.date, '2026-02-02');
  assert.equal(a.fallbackSwitch?.beforeSwitch, 5);
  assert.equal(a.fallbackSwitch?.methodId, 'card');
  assert.equal(a.topUp12m, 0);
  assert.equal(a.forecast.at(-1)?.balanceAfter, 0);
  assert.equal(b.shortfall?.date, '2026-02-02');
  assert.equal(b.topUp12m, 131);
  assert.equal(topUpPlan(st, today, 2).find((x) => x.method.id === 'card')?.need, 1);
  assert.deepEqual(
    subscriptionsViaMethod(st, 'card').map((x) => x.id),
    ['order', 'via'],
  );
  assert.equal(walletCashRows(card, st, today).charges.filter((x) => x.c.date === date).length, 2);
  const c = cashChargesBetween(sub, '2026-02-02', '2026-02-02', today)[0];
  assert.deepEqual(
    resolveChargeFunding(st, c, opts).map((x) => [x.methodId, x.total.value]),
    [
      ['store', 5],
      ['card', 5],
    ],
  );
  assert.deepEqual(
    spendPiecesBetween(st, c.date, c.date, today)
      .filter((x) => x.sub.id === 'order')
      .map((x) => [x.methodId, x.amount]),
    [
      ['store', 5],
      ['card', 5],
    ],
  );
  assert.equal(runwayFor(card, st, c.date)?.current, -1);
  assert.equal(runwayFor(store, st, c.date)?.current, 0);
});

test('expiry is inclusive, a split budgets fees per source and missing FX stays incomplete', () => {
  const m = { ...store, balance: 6, fee: { fixed: 1 } };
  const f = { ...card, fee: { fixed: 0.5, percent: 2 } };
  const st = state([m, f]);
  const c = cashChargesBetween(sub, date, date, today)[0];
  const split = resolveChargeFunding(st, c, opts);
  assert.deepEqual(
    split.map((x) => x.amount),
    [5, 5],
  );
  approx(split[0].total.value, 6);
  approx(split[1].total.value, 5.6);
  assert.equal(runwayFor(m, st, date)?.current, 0);
  approx(runwayFor(f, st, date)!.current, 4.4);
  const exp = { ...store, balanceExpires: date };
  assert.equal(runwayFor(exp, state([exp, card]), today)?.fallbackSwitch?.beforeSwitch, 0);
  assert.equal(runwayFor(exp, state([exp, card]), today)?.expiring?.amount, 5);
  const missing = state([m, f], [{ ...sub, currency: 'ZZZ' }]);
  for (const x of [m, f]) assert.ok(Number.isNaN(runwayFor(x, missing, date)?.current));
});
test('NGN purchase, fixed and percentage fees, actual settlements and refunds', async () => {
  const m = { ...card, fee: { fixed: 0.5, currency: 'USD', percent: 2 } };
  const order = { ...sub, currency: 'NGN', price: 2200, methodId: m.id };
  const st = state([m], [order]);
  approx(estimateMethodSettlement(st, m, 2200, 'NGN', date), 2.1014);
  assert.equal(estimateFeeAdded(st, { ...m, fee: { fixed: 2, foreignOnly: true } }, 10, 'USD', date), 0);
  approx(estimateFeeAdded(st, { ...m, fee: { fixed: 1, currency: 'EUR' } }, 10, 'USD', date), 1.25);
  assert.equal(estimateFeeAdded(st, m, -10, 'NGN', date), 0);
  approx(runwayFor(m, st, today)!.forecast[0].amountInMethod, 2.1014);
  assert.notEqual(await balanceBasisHash(st, m.id, date), await balanceBasisHash(state([card], [order]), m.id, date));
  const c = cashChargesBetween(order, date, date, today)[0];
  approx(resolveChargeFunding(st, c, opts)[0].total.value, 2.1014);
  for (const paid of [
    { ...order, payments: [{ date, amount: 2200, settled: { amount: 2.1, currency: 'USD' } }] },
    { ...order, proxy: { charged: [{ charge: date, amount: 2.1, currency: 'USD' }] } },
  ]) {
    const actual = state([m], [paid]);
    approx(runwayFor(m, actual, date)!.current, 7.9);
    approx(resolveChargeFunding(actual, cashChargesBetween(paid, date, date, date)[0], opts)[0].total.value, 2.1);
  }
  assert.equal(resolveChargeFunding(st, { ...c, kind: 'failed' }, opts)[0].total.value, 0);
  approx(resolveChargeFunding(st, { ...c, kind: 'refund', amount: -2200 }, opts)[0].total.value, -1.57);
});
test('rebinding preserves recorded funding and overrides, including a later scheduled charge', () => {
  const payments = [
    { date, amount: 10, methodId: 'store' },
    {
      date: '2026-02-02',
      amount: 10,
      funding: [
        { methodId: 'store', amount: 4 },
        { methodId: 'card', amount: 6 },
      ],
    },
  ];
  const s = { ...sub, payments };
  const before = structuredClone(payments);
  for (const fallbackMethodId of ['card', 'other']) {
    const m = { ...store, balance: 0, fallbackMethodId };
    const st = state([m, card, other], [s]);
    const rows = cashChargesBetween(s, date, '2026-03-02', today).map((c) => resolveChargeFunding(st, c, opts).map((x) => x.methodId));
    assert.deepEqual(rows, [['store'], ['store', 'card'], [fallbackMethodId]]);
  }
  assert.deepEqual(s.payments, before);
});
test('points stay fiat on old clients, private projections preserve unknown nested fields', () => {
  const points = { unit: 'pt', rate: 100 };
  const m = { ...store, balance: 50, points, fee: { fixed: 1 }, topUps: [{ date, amount: 50 }] };
  const st = state([m, card]);
  assert.equal(toPoints(50, points), 5000);
  assert.equal(fromPoints(5000, points), 50);
  assert.match(formatMethodAmount(50, m), /pt$/);
  assert.equal(st.fx.rates.pt, undefined);
  const ctx = { view: 'ledger.v1', capabilities: EMPTY_CAPABILITIES } as const;
  const key = 'method/store';
  const visible = projectDoc(key, m, ctx) as PaymentMethod;
  assert.equal(visible.balance, 50);
  assert.equal(visible.topUps?.[0].amount, 50);
  for (const field of ['fee', 'points', 'fallbackMethodId']) {
    assert.ok(!(field in visible));
    assert.ok(!(field in maskForPublic(st, { untrimmed: true }).methods[0]));
  }
  assert.deepEqual(liftWrite(key, m, { ...visible, name: 'Rename' }, ctx), { ok: true, doc: { ...m, name: 'Rename' } });
  assert.equal(liftWrite(key, m, { ...visible, currency: 'EUR' }, ctx).ok, false);
  const modern = { ...ctx, capabilities: SERVER_CAPABILITIES };
  for (const field of ['fee', 'points'] as const) {
    const rich = { ...m, [field]: { ...m[field], future: 5 } };
    assert.ok(hasUnsupportedFields(key, rich, modern));
    assert.deepEqual(liftWrite(key, rich, { ...m, name: 'Edit' }, modern), { ok: true, doc: { ...rich, name: 'Edit' } });
    assert.equal(liftWrite(key, rich, { ...m, [field]: undefined }, modern).ok, false);
  }
  assert.deepEqual(paymentEstimate(state([store, card]), store, 20, 'USD', today, today).suggested_funding, [
    { method: 'store', amount: 15 },
    { method: 'card', amount: 5 },
  ]);
});

test('preview includes other same-day draws without counting its own schedule twice or suggesting a one-part split', () => {
  const detached = state([store, card], []);
  const c = { sub, date, amount: 20, currency: 'USD', projected: true };
  assert.deepEqual(
    resolveChargeFunding(detached, c, opts).map((x) => x.amount),
    [15, 5],
  );
  const earlier = { ...sub, id: 'earlier', price: 8, payments: [{ date, amount: 8, methodId: store.id }] };
  const st = state([store, card], [earlier, sub]);
  assert.deepEqual(paymentEstimate(st, store, 10, 'USD', date, date, sub.id).suggested_funding, [
    { method: store.id, amount: 7 },
    { method: card.id, amount: 3 },
  ]);
  const pass = { ...store, balance: undefined };
  const preview = paymentEstimate(state([pass, card]), pass, 10, 'USD', date, date, sub.id);
  assert.equal(preview.suggested_funding, undefined);
  assert.deepEqual(preview.estimated_settled, { amount: 10, currency: 'USD', method_id: card.id });
});

test('pointsMethodOf, roundPointsInput and formatMethodFlow match points wallet contract', async () => {
  const { pointsMethodOf, roundPointsInput } = await import('./billing.ts');
  const { formatMethodFlow, setSignedAmounts } = await import('./format.ts');
  const pts: PaymentMethod = {
    id: 'pts',
    name: 'Reward Points',
    kind: 'prepaid',
    currency: 'USD',
    balance: 130,
    balanceAsOf: today,
    points: { unit: 'pt', rate: 100 },
  };
  assert.equal(pointsMethodOf([pts, card], 'pts')?.id, 'pts');
  assert.equal(pointsMethodOf([pts, card], 'pts', 'USD')?.id, 'pts');
  assert.equal(pointsMethodOf([pts, card], 'pts', 'CNY'), undefined);
  assert.equal(pointsMethodOf([pts, card], 'card'), undefined);
  assert.equal(roundPointsInput(5.0000000001, pts.points!), 500);
  setSignedAmounts(true);
  assert.equal(formatMethodFlow(-5, pts), '−500 pt');
  assert.equal(formatMethodFlow(5, pts), '+500 pt');
  setSignedAmounts(false);
  assert.equal(formatMethodFlow(-5, pts), '500 pt');
  setSignedAmounts(true);
});

test('MCP points subscription tools create, read, reprice, switch and renew via points_price / points_amount', async () => {
  const { TOOLS } = await import('../worker/ai/mcp-tools.ts');
  const { flatten, setLocale } = await import('./i18n.ts');
  const { readFileSync } = await import('node:fs');
  const msgs: Record<string, string> = {};
  flatten('mcp', JSON.parse(readFileSync(new URL('./locales/en/mcp.json', import.meta.url), 'utf8')), msgs);
  setLocale('en', [msgs]);
  const pts: PaymentMethod = {
    id: 'pts',
    name: 'Reward Points Wallet',
    kind: 'prepaid',
    currency: 'USD',
    balance: 130,
    balanceAsOf: today,
    points: { unit: 'pt', rate: 100 },
  };
  let cur: AppState = {
    ...state([pts, card], []),
    settings: { ...DEFAULT_SETTINGS, timezone: 'UTC', baseCurrency: 'USD', categories: [{ name: 'Tools', icon: 'wrench', color: '#444' }] },
  };
  const ctx = {
    env: {} as never,
    today,
    overlay: new Map(),
    access: { client: 'mcp' as const, scope: 'write' as const },
    store: {
      loadState: async () => structuredClone(cur),
      saveLedgerEdit: async (patch: Partial<AppState>, deletedMethods: string[], deletedSubscriptions: string[]) => {
        if (patch.methods) cur.methods = structuredClone(patch.methods);
        if (deletedMethods.length) cur.methods = cur.methods.filter((m) => !deletedMethods.includes(m.id));
        if (patch.subscriptions) {
          for (const s of patch.subscriptions) {
            const idx = cur.subscriptions.findIndex((x) => x.id === s.id);
            if (idx >= 0) cur.subscriptions[idx] = structuredClone(s);
            else cur.subscriptions.push(structuredClone(s));
          }
        }
        if (deletedSubscriptions.length) cur.subscriptions = cur.subscriptions.filter((s) => !deletedSubscriptions.includes(s.id));
      },
    },
    managedProjection: true,
  };
  const call = (name: string, args: Record<string, unknown>) => {
    const tool = TOOLS.find((x) => x.name === name)!;
    return tool.run(args, ctx as never);
  };
  const created = (await call('create_subscription', {
    name: 'Points SaaS',
    points_price: 500,
    cycle: { unit: 'month', every: 1 },
    method: 'pts',
    start: today,
    category: 'Tools',
    renewal: 'manual',
    next_due: '2026-02-01',
    intro: { points_price: 300, until: '2026-03-01' },
  })) as { subscription: { id: string; price: { amount: number; currency: string }; points_price: { amount: number; unit: string } } };
  assert.equal(created.subscription.price.currency, 'USD');
  assert.deepEqual(created.subscription.points_price, { amount: 300, unit: 'pt' });
  const subId = created.subscription.id;
  assert.equal(cur.subscriptions[0].price, 5);
  assert.equal(cur.subscriptions[0].currency, 'USD');
  assert.equal(cur.subscriptions[0].intro?.price, 3);

  const fetched = (await call('get_subscription', { subscription: subId })) as {
    points_price: { amount: number; unit: string };
    intro: { price: number };
  };
  assert.deepEqual(fetched.points_price, { amount: 300, unit: 'pt' });
  assert.equal(fetched.intro.price, 3);

  const phases = (await call('get_subscription', { subscription: subId, section: 'phases' })) as {
    items: Array<{ price: number; points_price?: { amount: number; unit: string } }>;
  };
  assert.deepEqual(phases.items[0].points_price, { amount: 500, unit: 'pt' });

  const methods = (await call('list_payment_methods', {})) as {
    items: Array<{ id: string; balance?: number; points_balance?: number | null; runway?: { points_monthly_drain?: number | null } | null }>;
  };
  const ptsItem = methods.items.find((m) => m.id === 'pts');
  assert.equal(ptsItem?.points_balance, 13000);
  assert.equal(ptsItem?.runway?.points_monthly_drain, 300);

  await assert.rejects(
    () => call('create_subscription', { name: 'Bad Both', price: 5, points_price: 500, cycle: { unit: 'month', every: 1 }, method: 'pts' }),
    /arguments\.price|price or points_price/,
  );
  await assert.rejects(
    () => call('create_subscription', { name: 'Bad Card', points_price: 500, cycle: { unit: 'month', every: 1 }, method: 'card' }),
    /points configured/,
  );
  await assert.rejects(
    () => call('create_subscription', { name: 'Bad Ccy', points_price: 500, currency: 'CNY', cycle: { unit: 'month', every: 1 }, method: 'pts' }),
    /must match USD/,
  );

  await call('change_price', { subscription: subId, points_amount: 600, from: '2026-02-01' });
  assert.equal(cur.subscriptions[0].price, 6);

  await call('change_plan', {
    subscription: subId,
    action: 'renew',
    at: '2026-02-01',
    renew: { points_price: 800, periods: 2, points_paid_amount: 1500 },
  });
  assert.equal(phaseSubs(cur.subscriptions[0]).at(-1)?.price, 8);
  assert.equal(phaseSubs(cur.subscriptions[0]).at(-1)?.payments?.at(-1)?.amount, 15);
  await call('change_plan', {
    subscription: subId,
    action: 'switch',
    at: '2026-04-01',
    plan: { points_price: 900, cycle: { unit: 'month', every: 1 }, method: 'pts' },
  });
  assert.equal(cur.subscriptions[0].phases?.at(-1)?.price, 9);
  assert.equal(cur.subscriptions[0].phases?.at(-1)?.currency, 'USD');

  await assert.rejects(() => call('change_price', { subscription: subId, amount: 5, points_amount: 500 }), /amount or points_amount/);
  await assert.rejects(
    () =>
      call('change_plan', {
        subscription: subId,
        action: 'switch',
        at: '2026-05-01',
        plan: { price: 5, points_price: 500, cycle: { unit: 'month', every: 1 } },
      }),
    /arguments\.plan\.price|price or points_price/,
  );

  const { validateToolInput } = await import('./tool-schema.ts');
  const createTool = TOOLS.find((x) => x.name === 'create_subscription')!;
  const planTool = TOOLS.find((x) => x.name === 'change_plan')!;
  assert.throws(() => validateToolInput(createTool.inputSchema, { name: 'Missing Price' }));
  assert.throws(() => validateToolInput(createTool.inputSchema, { name: 'Both Prices', price: 5, points_price: 500 }));
  validateToolInput(createTool.inputSchema, { name: 'Only Points', points_price: 500 });
  assert.throws(() => validateToolInput(planTool.inputSchema, { subscription: subId, action: 'switch', at: '2026-05-01', plan: { note: 'Missing' } }));
  assert.throws(() =>
    validateToolInput(planTool.inputSchema, { subscription: subId, action: 'switch', at: '2026-05-01', plan: { price: 5, points_price: 500 } }),
  );
  validateToolInput(planTool.inputSchema, { subscription: subId, action: 'switch', at: '2026-05-01', plan: { points_price: 500 } });
});
