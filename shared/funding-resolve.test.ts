import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chargesBetween, runwayFor, type Charge } from './billing.ts';
import { chargeTotal, sumTotals } from './fx-total.ts';
import { bookBalance, resolveChargeFunding } from './funding-resolve.ts';
import { DEFAULT_SETTINGS, type AppState, type Subscription } from './types.ts';
import { spending_stats } from '../worker/ai/read-tools.ts';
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
