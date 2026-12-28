import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chargesBetween, myShareFactor, runwayFor, type Charge } from './billing.ts';
import { chargeTotal, sumTotals } from './fx-total.ts';
import { bookBalance, resolveChargeFunding } from './funding-resolve.ts';
import { DEFAULT_SETTINGS, type AppState, type Subscription } from './types.ts';
import { list_charges, spending_stats } from '../worker/ai/read-tools.ts';
const date = '2026-01-01';
const today = '2026-02-20';
const sub: Subscription = {
  id: 'fee',
  name: 'Fee',
  price: 500,
  currency: 'TRY',
  start: date,
  cycle: { unit: 'month', every: 1 },
  category: 'Home',
  tags: [],
  status: 'active',
  methodId: 'store',
};
const st: AppState = {
  settings: { ...DEFAULT_SETTINGS, baseCurrency: 'USD' },
  fx: { base: 'USD', rates: { TRY: 40, USD: 1 }, fetchedAt: date },
  subscriptions: [sub],
  methods: ['store', 'card'].map((id) => ({ id, kind: 'prepaid', name: id, currency: 'USD' })),
};
const gross = { scope: 'gross', currency: 'USD' } as const;
const charge: Charge = { sub, date, currency: 'TRY', amount: 500, projected: false };
test('regular, recorded, inferred and projected funding are independent of missing rates', () => {
  const [normal] = resolveChargeFunding(st, charge, gross);
  assert.equal(normal.methodId, 'store');
  assert.equal(normal.evidence, 'inferred');
  assert.equal(normal.total.value, 12.5);
  assert.equal(resolveChargeFunding(st, { ...charge, projected: true }, gross)[0].evidence, 'projected');
  const [missing] = resolveChargeFunding(st, { ...charge, currency: 'ZZZ', methodId: 'card' }, gross);
  assert.equal(missing.evidence, 'recorded');
  assert.equal(missing.total.incomplete, true);
  assert.deepEqual(missing.total.unconverted, { ZZZ: 500 });
});
test('split funding scales my share once, including settled amounts', () => {
  const c = {
    ...charge,
    sub: { ...sub, share: { role: 'owner', members: [{ share: 250 }] } },
    settled: { amount: 15, currency: 'USD' },
    funding: [
      { methodId: 'a', amount: 100 },
      { methodId: 'b', amount: 400 },
    ],
  } as Charge;
  const all = resolveChargeFunding(st, c, gross);
  assert.deepEqual(
    all.map((x) => x.total.value),
    [3, 12],
  );
  assert.deepEqual(sumTotals(all.map((x) => x.total)), chargeTotal(st, c));
  const mine = resolveChargeFunding(st, c, { ...gross, scope: 'mine' });
  assert.deepEqual(
    mine.map((x) => [x.amount, x.settled?.amount, x.total.value]),
    [
      [50, 1.5, 1.5],
      [200, 6, 6],
    ],
  );
});
test('multi-period pieces retain allocated shares and settlement remainders', () => {
  const s: Subscription = {
    ...sub,
    settlement: 'separate',
    payments: [
      {
        date,
        amount: 750,
        settled: { amount: 10, currency: 'USD' },
        funding: [
          { methodId: 'store', amount: 300 },
          { methodId: 'card', amount: 450 },
        ],
      },
      { date: today, amount: 250, methodId: 'card' },
    ],
  };
  const cs = chargesBetween(s, date, today, today);
  assert.equal(cs.length, 2);
  const rows = cs.flatMap((c) => resolveChargeFunding(st, c, gross));
  assert.deepEqual(
    rows.map((r) => r.amount),
    [200, 300, 100, 150, 250],
  );
  assert.equal(sumTotals(rows.map((r) => r.total)).value, 16.25);
  assert.deepEqual(cs[1].valuationParts?.[0].settled, { amount: 3.33, currency: 'USD' });
});
test('separate bills preserve per-card paid dates and actual settlement through spending_stats', async () => {
  const s: Subscription = {
    ...sub,
    settlement: 'separate',
    payments: [
      { date: '2026-01-05', amount: 200, methodId: 'store' },
      { date: '2026-02-12', amount: 300, methodId: 'card', settled: { amount: 9.42, currency: 'USD' } },
    ],
  };
  const state = { ...st, subscriptions: [s], fxHistory: { '2026-01-05': { TRY: 40 }, '2026-02-12': { TRY: 50 } } };
  const c = chargesBetween(s, date, date, today)[0];
  const rows = resolveChargeFunding(state, c, gross);
  assert.deepEqual(
    rows.map((r) => [r.methodId, r.total.value]),
    [
      ['store', 5],
      ['card', 9.42],
    ],
  );
  assert.deepEqual(sumTotals(rows.map((r) => r.total)), chargeTotal(state, c));
  const result = await spending_stats.run({ group_by: 'method', scope: 'gross', period: 'custom', from: date, to: '2026-01-31' }, {
    store: { loadState: async () => state },
    today,
  } as never);
  assert.equal(result.total, 14.42);
  assert.deepEqual(
    result.groups.map((g) => [g.key, g.total]),
    [
      ['card', 9.42],
      ['store', 5],
    ],
  );
});
test('bookBalance is the runway balance, including incomplete totals and expiry', () => {
  assert.equal(bookBalance(st, st.methods[0], today), undefined);
  for (const rates of [{ TRY: 40 }, {}]) {
    const state = { ...st, fx: { ...st.fx, rates } };
    const m = { ...st.methods[0], balance: 17, balanceAsOf: '2025-12-31', balanceExpires: '2026-01-15' };
    const runway = runwayFor(m, state, today)!;
    assert.deepEqual(bookBalance(state, m, today), { current: runway.current, partial: runway.partial.current, asOf: today, expires: m.balanceExpires });
  }
});

test('three-way split funding with missing FX conserves exact unconverted total', () => {
  const c: Charge = {
    ...charge,
    currency: 'ZZZ',
    amount: 3,
    funding: [
      { methodId: 'a', amount: 1 },
      { methodId: 'b', amount: 1 },
      { methodId: 'c', amount: 1 },
    ],
  };
  const rows = resolveChargeFunding(st, c, gross);
  assert.deepEqual(sumTotals(rows.map((r) => r.total)), chargeTotal(st, c));
});

test('three even shares conserve a missing settlement through method statistics', async () => {
  const settled = { amount: 0.01, currency: 'ZZZ' };
  const payment = { date, amount: 3, settled, funding: ['a', 'b', 'c'].map((methodId) => ({ methodId, amount: 1 })) };
  const s = { ...sub, price: 3, payments: [payment] };
  const state = { ...st, subscriptions: [s], methods: payment.funding.map((f) => ({ ...st.methods[0], id: f.methodId })) };
  const rows = resolveChargeFunding(state, { ...charge, ...payment, sub: s }, gross);
  assert.equal(rows.length, 3);
  assert.equal(
    rows.reduce((v, r) => v + r.settled!.amount, 0),
    settled.amount,
  );
  assert.deepEqual(sumTotals(rows.map((r) => r.total)).unconverted, { ZZZ: 0.01 });
  const result = await spending_stats.run({ group_by: 'method', scope: 'gross', period: 'custom', from: date, to: date }, {
    store: { loadState: async () => state },
    today,
  } as never);
  assert.deepEqual(result.groups.map((g) => g.key).sort(), ['a', 'b', 'c']);
  assert.equal(result.total, null);
  assert.deepEqual(result.fx_missing, ['ZZZ']);
  assert.deepEqual(result.unconverted, { ZZZ: 0.01 });
});

test('missing FX on failed or zero cash does not invalidate method or category totals', async () => {
  for (const p of [
    { date, amount: 10, kind: 'failed' as const },
    { date, amount: 0 },
  ]) {
    const s = { ...sub, currency: 'ZZZ', price: 0, payments: [p] };
    for (const group_by of ['method', 'category']) {
      const result = await spending_stats.run({ group_by, scope: 'gross', period: 'custom', from: date, to: date }, {
        store: { loadState: async () => ({ ...st, subscriptions: [s] }) },
        today,
      } as never);
      assert.equal(result.groups.length, 1);
      assert.equal(result.groups[0].total, 0);
      assert.equal(result.total, 0);
      assert.equal(result.incomplete, false);
      assert.deepEqual(result.fx_missing, []);
    }
  }
});

test('four installments allocate small positive funding and settlement without a negative tail', () => {
  const s: Subscription = {
    ...sub,
    price: 10,
    settlement: 'separate',
    payments: [
      {
        date,
        amount: 40,
        settled: { currency: 'USD', amount: 0.02 },
        funding: [
          { methodId: 'store', amount: 0.02 },
          { methodId: 'card', amount: 39.98 },
        ],
      },
    ],
  };
  const cs = chargesBetween(s, date, '2026-04-30', '2026-04-30');
  assert.equal(cs.length, 4);
  for (const [amounts, total] of [
    [cs.map((c) => c.settled!.amount), 2],
    [cs.map((c) => c.funding![0].amount), 2],
    [cs.map((c) => c.funding![1].amount), 3998],
  ] as const) {
    assert.ok(
      amounts.every((v) => v >= 0),
      JSON.stringify(amounts),
    );
    assert.equal(
      amounts.reduce((sum, v) => sum + Math.round(v * 100), 0),
      total,
    );
  }
});

test('large owner shares ignore floating point residue but retain a one-cent shortfall', () => {
  const s = { ...sub, price: 10000000.06, share: { role: 'owner', members: [{ share: 5000000.01 }, { share: 5000000.05 }] } } as Subscription;
  assert.equal(myShareFactor(s, date), 0);
  s.share!.members[1].share = 5000000.04;
  assert.ok(myShareFactor(s, date) > 0);
  assert.equal(Math.round(myShareFactor(s, date) * s.price * 100), 1);
  s.price = 20000000000.06;
  s.share!.members[0].share = 10000000000.01;
  s.share!.members[1].share = 10000000000.04;
  assert.ok(myShareFactor(s, date) > 0);
  assert.equal(Math.round(myShareFactor(s, date) * s.price * 100), 1);
  s.share!.members[0].share = 10000000000.02;
  assert.equal(myShareFactor(s, date), 0);
});

test('a fully covered 9.99 charge has zero owner cost even without FX', async () => {
  const s = { ...sub, price: 9.99, currency: 'ZZZ', share: { role: 'owner', members: [{ share: 4.1 }, { share: 5.89 }] } } as Subscription;
  const ctx = { store: { loadState: async () => ({ ...st, subscriptions: [s] }) }, today } as never;
  const range = { scope: 'mine', period: 'custom', from: date, to: date };
  assert.equal(myShareFactor(s, date), 0);
  for (const group_by of ['method', 'category']) {
    const stats = await spending_stats.run({ ...range, group_by }, ctx);
    assert.equal(stats.total, 0);
    assert.equal(stats.incomplete, false);
    assert.deepEqual(stats.fx_missing, []);
  }
  const list = await list_charges.run(range, ctx);
  assert.equal(list.count, 1);
  assert.equal(list.items[0].my_amount, 0);
  assert.equal(list.my_total, 0);
  assert.equal(list.incomplete, false);
  assert.deepEqual(list.fx_missing, []);
  const gross = await list_charges.run({ ...range, scope: 'gross' }, ctx);
  assert.equal(gross.total, null);
  assert.equal(gross.incomplete, true);
  assert.deepEqual(gross.fx_missing, ['ZZZ']);
});

test('zero settlement, failed cash and zero owner share never require a conversion', async () => {
  const m = { ...st.methods[0], balance: 50, balanceAsOf: '2025-12-31' };
  for (const p of [
    { date, amount: 10, settled: { amount: 0, currency: 'ZZZ' } },
    { date, amount: 10, kind: 'failed' as const },
    { date, amount: 0 },
  ]) {
    const s = { ...sub, price: 0, currency: 'ZZZ', payments: [p] };
    const state = { ...st, subscriptions: [s], methods: [m] };
    const r = runwayFor(m, state, today)!;
    assert.equal(r.current, 50);
    assert.equal(r.incomplete, false);
    assert.equal(r.partial.current.incomplete, false);
    for (const group_by of ['method', 'category']) {
      const stats = await spending_stats.run({ group_by, scope: 'gross', period: 'custom', from: date, to: date }, {
        store: { loadState: async () => state },
        today,
      } as never);
      assert.equal(stats.total, 0);
      assert.equal(stats.incomplete, false);
      assert.deepEqual(stats.fx_missing, []);
      assert.deepEqual(stats.unconverted ?? {}, {});
    }
  }
  const s = { ...sub, currency: 'ZZZ', share: { role: 'owner', members: [{ share: 500 }] } } as Subscription;
  const state = { ...st, subscriptions: [s] };
  const mine = resolveChargeFunding(state, { ...charge, sub: s, currency: 'ZZZ' }, { ...gross, scope: 'mine' });
  assert.deepEqual(mine[0].total, { value: 0, incomplete: false, known: false, unconverted: {} });
  for (const group_by of ['method', 'category']) {
    const stats = await spending_stats.run({ group_by, scope: 'mine', period: 'custom', from: date, to: date }, {
      store: { loadState: async () => state },
      today,
    } as never);
    assert.equal(stats.total, 0);
    assert.equal(stats.incomplete, false);
    assert.deepEqual(stats.fx_missing, []);
  }
  const split = resolveChargeFunding(
    st,
    {
      ...charge,
      currency: 'ZZZ',
      funding: [
        { methodId: 'store', amount: 500 },
        { methodId: 'card', amount: 0 },
      ],
    },
    gross,
  );
  assert.equal(split[1].total.incomplete, false);
  assert.deepEqual(split[1].total.unconverted, {});
  assert.deepEqual(split[0].total.unconverted, { ZZZ: 500 });
});

test('period and funding margins both balance in cents, including tied half cents', () => {
  for (const [price, columns] of [
    [10, [999, 1001]],
    [0.03, [1, 3, 2, 3]],
    [0.05, [1, 1, 1, 17]],
    [0.07, [6, 11, 2, 9, 7]],
  ] as const) {
    const total = columns.reduce((n, v) => n + v, 0);
    const s: Subscription = {
      ...sub,
      price,
      settlement: 'separate',
      payments: [{ date, amount: total / 100, funding: columns.map((n, i) => ({ amount: n / 100, methodId: 'm' + i })) }],
    };
    const cs = chargesBetween(s, date, '2026-05-31', '2026-05-31').filter((c) => c.funding);
    const rows = cs.map((c) => c.funding!.map((f) => Math.round(f.amount * 100)));
    if (price === 10)
      assert.deepEqual(rows, [
        [499, 501],
        [500, 500],
      ]);
    for (const row of rows) {
      assert.ok(row.every((n) => n >= 0));
      assert.equal(
        row.reduce((a, b) => a + b, 0),
        Math.round(price * 100),
      );
    }
    assert.deepEqual(
      columns.map((_, k) => rows.reduce((sum, row) => sum + row[k], 0)),
      columns,
    );
  }
});
