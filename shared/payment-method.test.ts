import { missingMethods, missingMethodPhases, hasMethodHistory } from './payment-methods.ts';
import { insights } from './metrics.ts';
import { listScope } from './list-scope.ts';
import { fileMethod } from './files.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FALLBACK_FX, chargeMethodId, chargesBetween, phaseSubs, runwayFor } from './billing.ts';
import { deleteMethodData } from './ledger-edit.ts';
import { savePayment, setPhaseMethod, stopSubscription, switchPlan } from './phases.ts';
import { DEFAULT_SETTINGS, type AppState, type Subscription } from './types.ts';

// 虚构月付：两张卡 A、B，三笔已记录的扣款
const today = '2026-04-10';
const base: Subscription = {
  id: 'fictional-pay-method',
  name: 'Fictional monthly',
  price: 10,
  currency: 'USD',
  cycle: { unit: 'month', every: 1 },
  start: '2026-01-05',
  status: 'active',
  category: 'tools',
  tags: [],
  methodId: 'card-a',
  payments: [
    { date: '2026-01-05', amount: 10 },
    { date: '2026-02-05', amount: 10 },
    { date: '2026-03-05', amount: 10 },
  ],
};
const methods = (s: Subscription) =>
  chargesBetween(s, s.start, today, today)
    .filter((c) => !c.projected)
    .map(chargeMethodId);

test('a single charge can use another card without changing the rest of the plan', () => {
  const s = savePayment(base, today, { date: '2026-02-05', amount: 10, methodId: 'card-b' }, { date: '2026-02-05', index: 0 });
  assert.equal(s.methodId, 'card-a');
  assert.deepEqual(methods(s), ['card-a', 'card-b', 'card-a', 'card-a']);
});

test('changing the plan method moves every charge in that plan and drops overrides that now match', () => {
  let s = savePayment(base, today, { date: '2026-02-05', amount: 10, methodId: 'card-b' }, { date: '2026-02-05', index: 0 });
  s = setPhaseMethod(s, s.start, 'card-b', today);
  assert.equal(s.methodId, 'card-b');
  assert.equal(s.payments!.find((p) => p.date === '2026-02-05')!.methodId, undefined);
  assert.ok(methods(s).every((m) => m === 'card-b'));
});

test('with several plans only the chosen plan changes', () => {
  const two = switchPlan(base, '2026-03-05', { price: 12, currency: 'USD', cycle: base.cycle, methodId: 'card-a' });
  const s = setPhaseMethod(two, '2026-01-05', undefined, today);
  assert.equal(s.phases![0].methodId, undefined);
  assert.equal(s.phases![1].methodId, 'card-a');
});

test('deleting a card migrates single-charge overrides too, never leaving a dangling reference', () => {
  const s = savePayment(base, today, { date: '2026-02-05', amount: 10, methodId: 'card-b' }, { date: '2026-02-05', index: 0 });
  const st: AppState = {
    settings: DEFAULT_SETTINGS,
    fx: FALLBACK_FX,
    methods: [
      { id: 'card-a', name: 'A', kind: 'credit', currency: 'USD' },
      { id: 'card-b', name: 'B', kind: 'credit', currency: 'USD' },
    ],
    subscriptions: [s],
  };
  const out = deleteMethodData(st, 'card-b', 'card-a');
  assert.ok(out.references.some((r) => (r as { kind: string }).kind === 'payment'));
  assert.ok(out.subscriptions[0].payments!.every((p) => p.methodId !== 'card-b'));
});

test('#62 keeps seven unassigned filters without a single actionable warning', () => {
  const { subscriptions, ...rest } = methodLedger();
  assert.equal(listScope({ ...rest, subscriptions }, today, { method: 'none' }).length, 7);
  assert.deepEqual(insights({ ...rest, subscriptions }, today).find((i) => i.id === 'nomethod')?.subs ?? [], []);
});

function methodLedger(): AppState {
  const free = (id: string): Subscription => ({ ...base, id, methodId: undefined, price: 0, payments: undefined });
  const parent = { ...base, id: 'parent' };
  return {
    methods: [{ id: 'card-a', name: 'Visa', kind: 'credit', currency: 'USD' }],
    settings: { ...DEFAULT_SETTINGS, defaultMethodId: 'card-a' },
    fx: FALLBACK_FX,
    subscriptions: [
      parent,
      ...['a', 'b', 'c'].map((id) => ({ ...free(id), cycle: { unit: 'lifetime' as const, every: 1 } })),
      free('gift'),
      { ...free('manual'), renewal: 'manual', price: 20, nextDue: '2026-05-05' },
      { ...free('included'), bundle: { parentId: parent.id } },
      switchPlan(free('future'), '2026-05-05', { price: 10, currency: 'USD', cycle: base.cycle, methodId: 'card-a' }),
    ],
  };
}

const unpaid = { ...base, methodId: undefined, payments: undefined };
const missing = (s: Subscription) => missingMethodPhases(s, today, methodLedger().methods);

test('#62 counts a subscription once, checks simultaneous and upcoming phases independently and assigns only the chosen phase', () => {
  const next = { price: 15, currency: 'AUD', cycle: base.cycle };
  const two = switchPlan(unpaid, '2026-04-01', next, '2026-06-30');
  const st = { ...methodLedger(), subscriptions: [two] };
  const rows = missingMethods(st, today);
  assert.equal(rows.length, 1);
  assert.deepEqual(
    rows[0].phases.map((p) => [p.start, p.date, p.amount, p.currency]),
    [
      ['2026-04-01', '2026-05-01', 15, 'AUD'],
      [base.start, '2026-05-05', 10, 'USD'],
    ],
  );
  assert.equal(insights(st, today).find((i) => i.id === 'nomethod')?.subs?.length, 1);
  const assigned = setPhaseMethod(two, base.start, 'card-a', today, { preserveOverrides: true });
  assert.deepEqual(
    missing(assigned).map((p) => p.start),
    ['2026-04-01'],
  );
  assert.equal(assigned.methodId, undefined);
  assert.equal(two.phases?.[0].methodId, undefined);
  const future = switchPlan(base, '2026-06-05', next);
  assert.deepEqual(
    missing(future).map((p) => p.start),
    ['2026-06-05'],
  );
  assert.deepEqual(missing(switchPlan(base, '2026-06-05', { ...next, planned: true })), []);
  const paidLater = switchPlan(unpaid, '2026-06-05', { ...next, methodId: 'card-a' });
  assert.deepEqual(
    missing(paidLater).map((p) => p.start),
    [base.start],
  );
});

test('#62 checks the schedule beyond free offers, including later price changes and postpaid final bills', () => {
  const until = '2031-01-05';
  const intro = { ...unpaid, intro: { price: 0, until } };
  assert.equal(missing(intro)[0]?.date, until);
  assert.deepEqual(missing({ ...intro, end: '2030-12-28' }), []);
  assert.equal(missing({ ...unpaid, status: 'trial', trialEnd: until })[0]?.date, until);
  assert.equal(missing({ ...unpaid, bonus: { from: base.start, until } })[0]?.date, until);
  assert.equal(
    missing({
      ...unpaid,
      price: 0,
      priceHistory: [
        { from: base.start, amount: 0 },
        { from: until, amount: 50 },
      ],
    })[0]?.amount,
    50,
  );
  assert.equal(missing({ ...unpaid, billing: 'postpaid', end: '2026-04-07' })[0]?.date, '2026-05-05');
  assert.deepEqual(missing({ ...unpaid, end: '2026-04-07' }), []);
  assert.deepEqual(missing({ ...unpaid, status: 'paused', pausedAt: '2026-03-04' }), []);
  assert.deepEqual(missing({ ...unpaid, settlement: 'separate' }), []);
  assert.deepEqual(missing({ ...unpaid, proxy: { forName: 'Someone' } }), []);
  assert.deepEqual(missing({ ...unpaid, status: 'cancelled' }), []);
  assert.deepEqual(missing({ ...unpaid, cycle: { unit: 'lifetime', every: 1 } }), []);
});

test('#62 completed payments do not trigger assignment and history warnings respect individual funding', () => {
  const single = { ...unpaid, start: today, end: '2026-04-30' };
  assert.equal(missing(single)[0]?.date, today);
  assert.equal(hasMethodHistory(single, today), false);
  const paid = { ...single, payments: [{ date: today, amount: 10 }] };
  assert.deepEqual(missing(paid), []);
  assert.equal(hasMethodHistory(paid, today), true);
  assert.equal(missing({ ...unpaid, payments: [{ date: '2027-03-05', amount: 10 }] })[0]?.date, '2027-04-05');
  assert.equal(hasMethodHistory({ ...paid, payments: [{ date: today, amount: 10, methodId: 'card-b' }] }, today), false);
  assert.equal(
    hasMethodHistory(
      {
        ...paid,
        payments: [
          {
            date: today,
            amount: 10,
            funding: [
              { methodId: 'card-a', amount: 5 },
              { methodId: 'card-b', amount: 5 },
            ],
          },
        ],
      },
      today,
    ),
    false,
  );
  assert.equal(hasMethodHistory(unpaid, today), true);
  assert.deepEqual(missing({ ...unpaid, nextDue: '2027-03-01', end: '2027-02-28', payments: [{ date: base.start, amount: 140 }] }), []);
});

test('#62 invalid method references are unassigned without rewriting old receipts', () => {
  const sub = { ...base, methodId: 'removed', payments: [{ date: base.start, amount: 10, methodId: 'card-a' }] };
  const st = { ...methodLedger(), subscriptions: [sub] };
  assert.deepEqual(listScope(st, today, { method: 'none', needsPaymentMethod: true }), [sub]);
  assert.equal(fileMethod({ kind: 'sub' }, sub, today, st.methods), 'none');
  assert.equal(fileMethod({ kind: 'charge', date: base.start }, sub, today, st.methods), 'card-a');
  assert.equal(sub.methodId, 'removed');
  const updated = setPhaseMethod(sub, sub.start, 'card-a', today, { preserveOverrides: true });
  assert.deepEqual(updated.payments, sub.payments);
  assert.equal(updated.methodId, 'card-a');
});

test('#62 assigning a new phase validates the earlier stop against its paused parent', () => {
  const parent = { ...base, id: 'parent', payments: undefined, pauses: [{ from: '2026-02-01', to: '2026-03-15' }] };
  const addon = { ...unpaid, price: 5, bundle: { parentId: parent.id, follow: true } };
  const stopped = stopSubscription(addon, '2026-02-20', 'cancel', '2026-02-20', undefined, undefined, [parent, addon]);
  const resumed = switchPlan(stopped, '2026-04-01', { price: 5, currency: 'USD', cycle: base.cycle });
  const subs = [parent, resumed];
  const rows = missingMethods({ ...methodLedger(), subscriptions: subs }, today);
  assert.deepEqual(
    rows.map((r) => [r.sub.id, ...r.phases.map((p) => p.start)]),
    [[addon.id, '2026-04-01']],
  );
  const assigned = setPhaseMethod(resumed, '2026-04-01', 'card-a', today, { preserveOverrides: true, subs });
  assert.deepEqual(assigned.phases?.[0], resumed.phases?.[0]);
  assert.equal(assigned.phases?.[1].methodId, 'card-a');
  assert.deepEqual(missingMethods({ ...methodLedger(), subscriptions: [parent, assigned] }, today), []);
});

test('#62 preview warns about a future phase prepaid more than one cycle early when its source will change', () => {
  const stage = '2026-06-01';
  const plans = switchPlan({ ...base, payments: undefined }, stage, { price: 15, currency: 'USD', cycle: base.cycle });
  const paid = savePayment(plans, today, { date: today, amount: 15 }, undefined, stage);
  const phase = phaseSubs(paid)[1];
  assert.equal(missing(paid)[0]?.date, '2026-07-01');
  assert.equal(hasMethodHistory(phase, today), true);
  assert.equal(hasMethodHistory(phase, '2026-04-09'), false);
  const assigned = setPhaseMethod(paid, stage, 'card-a', today, { preserveOverrides: true });
  const ledger = methodLedger();
  const card = { ...ledger.methods[0], balance: 100, balanceAsOf: '2026-04-01' };
  const balance = (s: Subscription) => runwayFor(card, { ...ledger, methods: [card], subscriptions: [s] }, today)?.current;
  assert.equal(balance(paid), 90);
  assert.equal(balance(assigned), 75);
  const ownCard = savePayment(plans, today, { date: today, amount: 15, methodId: 'card-b' }, undefined, stage);
  assert.equal(hasMethodHistory(phaseSubs(ownCard)[1], today), false);
});

test('separate settlement history matches the cash that moves between wallets on reassignment', () => {
  const ledger = methodLedger();
  const card = { ...ledger.methods[0], balance: 100, balanceAsOf: '2026-04-01' };
  const balance = (s: Subscription) => runwayFor(card, { ...ledger, methods: [card], subscriptions: [s] }, today)?.current;
  const from = '2026-04-02';
  const subscription: Subscription = { ...base, start: from, settlement: 'separate', settledBefore: from, payments: [] };
  const fixtures: [string, NonNullable<Subscription['payments']>, number][] = [
    ['unpaid bill', [], 0],
    [
      'future bill paid early',
      [
        { date: from, methodId: 'card-b', amount: 10, periods: [from] },
        { date: '2026-04-08', amount: 10, periods: ['2026-05-02'] },
      ],
      10,
    ],
    [
      'two payments on the same bill',
      [
        { date: from, methodId: 'card-b', amount: 6, periods: [from] },
        { date: '2026-04-08', amount: 4, periods: [from] },
      ],
      4,
    ],
    ['prepaid on the current date', [{ date: today, amount: 10, periods: ['2026-05-02'] }], 10],
    ['already attributed', [{ date: from, methodId: 'card-b', amount: 10, periods: [from] }], 0],
  ];
  for (const [name, payments, amount] of fixtures) {
    const s = { ...subscription, payments };
    const moved = setPhaseMethod(s, from, 'card-b', today, { preserveOverrides: true });
    assert.equal(balance(s), 100 - amount, name);
    assert.equal(balance(moved), 100, name);
    assert.equal(hasMethodHistory(s, today), amount > 0, name);
  }
});
