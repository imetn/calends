import assert from 'node:assert/strict';
import test from 'node:test';
import { nextCharge, nextChargeBalanceState, routeBalanceHealth, runwaysFor } from './billing.ts';
import type { AppState, PaymentMethod, Subscription } from './types.ts';

const TODAY = '2026-12-26';

function mkState(methods: PaymentMethod[], subscriptions: Subscription[]): AppState {
  return {
    version: 1,
    settings: { baseCurrency: 'CNY', timezone: 'Asia/Shanghai' },
    methods,
    subscriptions,
    categories: [],
    fx: { base: 'USD', date: TODAY, rates: { CNY: 7.0 } },
    fxHistory: {},
  };
}

const baseMethods = (balance: number, mode: 'whole' | 'split'): PaymentMethod[] => [
  { id: 'm-cmb', name: '星光银行', kind: 'credit', currency: 'CNY', last4: '8842' },
  { id: 'm-wechat', name: '微信支付', kind: 'wechat', currency: 'CNY', defaultFundingId: 'm-cash' },
  {
    id: 'm-cash',
    name: '零钱',
    kind: 'wechat',
    currency: 'CNY',
    parentId: 'm-wechat',
    poolRole: 'stored',
    balanceShortfallMode: mode,
    defaultFundingId: 'm-cmb',
    balance,
    balanceAsOf: TODAY,
  },
  { id: 'm-cn', name: '国区 App Store', kind: 'appstore', currency: 'CNY', region: 'CN', defaultFundingId: 'm-cash' },
];

const icloudSub: Subscription = {
  id: 's-icloud',
  name: '云空间 50GB',
  category: '云存储',
  tags: [],
  price: 6,
  currency: 'CNY',
  cycle: { unit: 'month', every: 1 },
  start: '2026-01-10',
  status: 'active',
  methodId: 'm-cn',
  viaMethodId: 'm-wechat',
  fundingMethodId: 'm-cash',
};

const bigSub: Subscription = {
  id: 's-big',
  name: '笔记 Pro',
  category: '效率',
  tags: [],
  price: 49.9,
  currency: 'CNY',
  cycle: { unit: 'year', every: 1 },
  start: '2026-03-08',
  status: 'active',
  methodId: 'm-cn',
  viaMethodId: 'm-wechat',
  fundingMethodId: 'm-cash',
};

const mobileSub: Subscription = {
  id: 's-mobile',
  name: '手机流量套餐',
  category: '通讯',
  tags: [],
  price: 49,
  currency: 'CNY',
  cycle: { unit: 'month', every: 1 },
  start: '2026-02-01',
  status: 'active',
  methodId: 'm-wechat',
  fundingMethodId: 'm-cash',
};

test('nextChargeBalanceState: ¥0 balance with fallback card reports spills in both whole and split modes (never ok)', () => {
  for (const mode of ['whole', 'split'] as const) {
    const state = mkState(baseMethods(0, mode), [icloudSub]);
    const r = runwaysFor(state, TODAY).get('m-cash');
    const due = nextCharge(icloudSub, TODAY);
    assert.deepEqual(nextChargeBalanceState(r, icloudSub.id, due, icloudSub.price, TODAY), { kind: 'spills', fallbackId: 'm-cmb' }, mode);
  }
});

test('nextChargeBalanceState: whole mode with ¥3 balance where another sub skips earlier still reports spills for ¥6 sub', () => {
  const state = mkState(baseMethods(3, 'whole'), [mobileSub, icloudSub]);
  const r = runwaysFor(state, TODAY).get('m-cash');
  const due = nextCharge(icloudSub, TODAY);
  assert.deepEqual(nextChargeBalanceState(r, icloudSub.id, due, icloudSub.price, TODAY), { kind: 'spills', fallbackId: 'm-cmb' });
});

test('nextChargeBalanceState: whole mode with ¥180 balance covers ¥6 sub even when ¥49.90 sub skips later', () => {
  const state = mkState(baseMethods(180, 'whole'), [mobileSub, icloudSub, bigSub]);
  const r = runwaysFor(state, TODAY).get('m-cash');
  const due = nextCharge(icloudSub, TODAY);
  assert.deepEqual(nextChargeBalanceState(r, icloudSub.id, due, icloudSub.price, TODAY), { kind: 'ok', fallbackId: 'm-cmb' });
});

test('nextChargeBalanceState: shortfall detects multi-sub 30d top-up need and ignores $0 free subscription', () => {
  const nova: PaymentMethod = {
    id: 'm-nova',
    name: 'Nova 卡',
    kind: 'crypto',
    currency: 'USD',
    balance: 7.01,
    balanceAsOf: TODAY,
    lowRunwayDays: 30,
  };
  const cloud: Subscription = {
    id: 's-cloud',
    name: 'Cloud AI',
    category: 'AI',
    tags: [],
    price: 4.99,
    currency: 'USD',
    cycle: { unit: 'month', every: 1 },
    start: '2026-08-29',
    status: 'active',
    methodId: 'm-nova',
  };
  const pro: Subscription = {
    id: 's-pro',
    name: 'Pro AI',
    category: 'AI',
    tags: [],
    price: 20,
    currency: 'USD',
    cycle: { unit: 'month', every: 1 },
    start: '2026-06-15',
    status: 'active',
    methodId: 'm-nova',
  };
  const freeDom: Subscription = {
    id: 's-free',
    name: 'free-demo.com',
    category: '域名',
    tags: [],
    price: 0,
    currency: 'USD',
    cycle: { unit: 'year', every: 1 },
    start: '2026-04-12',
    status: 'active',
    methodId: 'm-nova',
  };
  const state = mkState([nova], [cloud, pro, freeDom]);
  const r = runwaysFor(state, TODAY).get('m-nova');
  const proStatus = nextChargeBalanceState(r, pro.id, nextCharge(pro, TODAY), pro.price, TODAY);
  assert.equal(proStatus?.kind, 'short');
  if (proStatus?.kind === 'short') {
    assert.equal(proStatus.hasOtherSoon, true);
    assert.ok(Math.abs(proStatus.need - 17.98) < 0.01, `expected ~17.98, got ${proStatus.need}`);
  }
  assert.equal(nextChargeBalanceState(r, freeDom.id, nextCharge(freeDom, TODAY), freeDom.price, TODAY), undefined);
});

test('nextChargeBalanceState: charge due today on same-day calibrated balance is covered (not falsely spills)', () => {
  const dueTodaySub: Subscription = { ...icloudSub, id: 's-today', start: '2026-01-26' };
  const okState = mkState(baseMethods(300, 'whole'), [dueTodaySub]);
  const rOk = runwaysFor(okState, TODAY).get('m-cash');
  assert.deepEqual(nextChargeBalanceState(rOk, dueTodaySub.id, TODAY, dueTodaySub.price, TODAY), { kind: 'ok', fallbackId: 'm-cmb' });

  const depleteState = mkState(baseMethods(100, 'whole'), [dueTodaySub]);
  const rDep = runwaysFor(depleteState, TODAY).get('m-cash');
  assert.equal(nextChargeBalanceState(rDep, dueTodaySub.id, TODAY, dueTodaySub.price, TODAY)?.kind, 'depletes');
});

test('nextChargeBalanceState: multi-layer balances do not falsely flag untouched downstream balance as spills', () => {
  const methods: PaymentMethod[] = baseMethods(180, 'whole').map((m) => (m.id === 'm-cn' ? { ...m, balance: 300, balanceAsOf: TODAY } : m));
  const state = mkState(methods, [icloudSub]);
  const runways = runwaysFor(state, TODAY);
  const due = nextCharge(icloudSub, TODAY);
  assert.deepEqual(nextChargeBalanceState(runways.get('m-cn'), icloudSub.id, due, icloudSub.price, TODAY), { kind: 'ok', fallbackId: 'm-cash' });
  assert.equal(nextChargeBalanceState(runways.get('m-cash'), icloudSub.id, due, icloudSub.price, TODAY), undefined);

  // 同日校准且今日到期时，未触及的下游零钱池同样保持静默
  const dueTodaySub: Subscription = { ...icloudSub, id: 's-today-store', start: '2026-01-26' };
  const todayRunways = runwaysFor(mkState(methods, [dueTodaySub]), TODAY);
  assert.equal(nextChargeBalanceState(todayRunways.get('m-cn'), dueTodaySub.id, TODAY, dueTodaySub.price, TODAY)?.kind, 'ok');
  assert.equal(nextChargeBalanceState(todayRunways.get('m-cash'), dueTodaySub.id, TODAY, dueTodaySub.price, TODAY), undefined);
});

test('nextChargeBalanceState: due today with balanceAsOf < today in whole mode reports spills even after another sub skips first', () => {
  const methods: PaymentMethod[] = baseMethods(3, 'whole').map((m) => (m.id === 'm-cash' ? { ...m, balanceAsOf: '2026-12-25' } : m));
  const earlyTodaySub: Subscription = { ...mobileSub, id: 's-early-today', start: '2026-01-26' };
  const icloudTodaySub: Subscription = { ...icloudSub, id: 's-icloud-today', start: '2026-01-26' };
  const state = mkState(methods, [earlyTodaySub, icloudTodaySub]);
  const r = runwaysFor(state, TODAY).get('m-cash');
  assert.deepEqual(nextChargeBalanceState(r, earlyTodaySub.id, TODAY, earlyTodaySub.price, TODAY), { kind: 'spills', fallbackId: 'm-cmb' });
  assert.deepEqual(nextChargeBalanceState(r, icloudTodaySub.id, TODAY, icloudTodaySub.price, TODAY), { kind: 'spills', fallbackId: 'm-cmb' });
});

test('routeBalanceHealth: cascading multi-tier spills resolve ultimate fallback payee (and catch downstream shortfall)', () => {
  const due = nextCharge(icloudSub, TODAY);
  const chargeIds = ['m-cn', 'm-cash'];

  const run = (storeBal: number, cashBal: number, mode: 'whole' | 'split', cashHasCard = true) => {
    const methods: PaymentMethod[] = baseMethods(cashBal, mode).map((m) => {
      if (m.id === 'm-cn') return { ...m, balance: storeBal, balanceAsOf: TODAY, balanceShortfallMode: mode };
      if (m.id === 'm-cash' && !cashHasCard) return { ...m, defaultFundingId: undefined };
      return m;
    });
    const runways = runwaysFor(mkState(methods, [icloudSub]), TODAY);
    return routeBalanceHealth(runways, chargeIds, icloudSub.id, due, icloudSub.price, TODAY);
  };

  // Store ¥0 / Cash ¥180 -> spills to Cash
  const s0c180 = run(0, 180, 'whole');
  assert.equal(s0c180?.targetId, 'm-cn');
  assert.deepEqual(s0c180?.status, { kind: 'spills', fallbackId: 'm-cash' });

  // Store ¥0 / Cash ¥0 -> spills through Cash all the way to Card
  const s0c0 = run(0, 0, 'whole');
  assert.equal(s0c0?.targetId, 'm-cn');
  assert.deepEqual(s0c0?.status, { kind: 'spills', fallbackId: 'm-cmb' });

  // Store ¥0 / Cash ¥3 (whole) -> Cash skips whole ¥6 too, ultimate payee is Card
  const s0c3 = run(0, 3, 'whole');
  assert.equal(s0c3?.targetId, 'm-cn');
  assert.deepEqual(s0c3?.status, { kind: 'spills', fallbackId: 'm-cmb' });

  // Store ¥2 / Cash ¥2 (split) -> ¥2 from Store + ¥2 from Cash + ¥2 from Card -> ultimate fallback is Card
  const s2c2 = run(2, 2, 'split');
  assert.equal(s2c2?.targetId, 'm-cn');
  assert.deepEqual(s2c2?.status, { kind: 'spills', fallbackId: 'm-cmb' });

  // Store ¥0 / Cash ¥1 (no fallback card) -> surfaces Cash shortfall directly
  const s0c1Short = run(0, 1, 'split', false);
  assert.equal(s0c1Short?.targetId, 'm-cash');
  assert.equal(s0c1Short?.status.kind, 'short');

  // Implicit defaultFundingId hop: Store ¥0 -> Cash ¥0 -> LQT ¥0 -> Card
  const implicitMethods: PaymentMethod[] = [
    ...baseMethods(0, 'whole').map((m) => {
      if (m.id === 'm-cn') return { ...m, balance: 0, balanceAsOf: TODAY };
      if (m.id === 'm-cash') return { ...m, defaultFundingId: 'm-lqt' };
      return m;
    }),
    {
      id: 'm-lqt',
      name: '零钱通',
      kind: 'wechat',
      currency: 'CNY',
      parentId: 'm-wechat',
      poolRole: 'stored',
      balanceShortfallMode: 'whole',
      defaultFundingId: 'm-cmb',
      balance: 0,
      balanceAsOf: TODAY,
    },
  ];
  const impRes = routeBalanceHealth(runwaysFor(mkState(implicitMethods, [icloudSub]), TODAY), chargeIds, icloudSub.id, due, icloudSub.price, TODAY);
  assert.equal(impRes?.targetId, 'm-cn');
  assert.deepEqual(impRes?.status, { kind: 'spills', fallbackId: 'm-cmb' });
});
