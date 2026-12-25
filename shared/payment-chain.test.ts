import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FALLBACK_FX, chargeFundingMethodId, chargeMethodId, chargesBetween, runwayFor, runwaysFor } from './billing.ts';
import { deleteMethodData, methodReferences, validateMethod } from './ledger-edit.ts';
import { inListScope, listHaystack, listMatchesMethod } from './list-scope.ts';
import { maskForPublic } from './mask.ts';
import {
  channelsDefaultingTo,
  defaultFundingError,
  defaultFundingOptions,
  fundingCandidates,
  hasPaymentChains,
  isChannelKind,
  paymentRouteAt,
  paymentRouteError,
} from './payment-chain.ts';
import { batchRebindFunding, changePaymentRoute } from './phases.ts';
import { pieceMethodId, spendPiecesBetween } from './scope-report.ts';
import { DEFAULT_SETTINGS, type AppState, type PaymentMethod, type Subscription } from './types.ts';

// 虚构测试数据：多卡挂同一通道 + 多区 App Store + Apple Pay
const cardX: PaymentMethod = { id: 'card-x', name: 'Virtual Card X', kind: 'prepaid', currency: 'USD', last4: '6988', balance: 40, balanceAsOf: '2026-04-10' };
const cardY: PaymentMethod = { id: 'card-y', name: 'Virtual Card Y', kind: 'prepaid', currency: 'USD', last4: '2684', balance: 50, balanceAsOf: '2026-04-10' };
const appleUs: PaymentMethod = {
  id: 'store-us',
  name: 'App Store US',
  kind: 'appstore',
  currency: 'USD',
  region: 'US',
  defaultFundingId: 'card-x',
};
const applePay: PaymentMethod = {
  id: 'apple-pay',
  name: 'Apple Pay',
  kind: 'applepay',
  currency: 'USD',
  defaultFundingId: 'card-x',
};
const wechat: PaymentMethod = {
  id: 'wechat',
  name: 'WeChat Pay',
  kind: 'wechat',
  currency: 'USD',
  balance: 12,
  balanceAsOf: '2026-04-10',
  balanceShortfallMode: 'whole',
  defaultFundingId: 'card-y',
};

const baseSub = (patch: Partial<Subscription>): Subscription => ({
  id: 'sub-1',
  name: 'Fictional AI',
  price: 20,
  currency: 'USD',
  cycle: { unit: 'month', every: 1 },
  start: '2026-01-15',
  status: 'active',
  category: 'tools',
  tags: [],
  methodId: 'store-us',
  fundingMethodId: 'card-x',
  ...patch,
});

const mkState = (methods: PaymentMethod[], subscriptions: Subscription[]): AppState => ({
  settings: DEFAULT_SETTINGS,
  fx: FALLBACK_FX,
  methods,
  subscriptions,
});

test('channel kinds, default funding validation, and cycle guards', () => {
  assert.equal(isChannelKind('applepay'), true);
  assert.equal(isChannelKind('appstore'), true);
  assert.equal(isChannelKind('wechat'), true);
  assert.equal(isChannelKind('credit'), false);

  const ms = [cardX, cardY, appleUs, applePay];
  assert.equal(defaultFundingError(ms, appleUs), undefined);
  assert.equal(defaultFundingError(ms, { id: 'store-us', defaultFundingId: 'store-us' }), 'self');
  assert.equal(defaultFundingError(ms, { id: 'store-us', defaultFundingId: 'missing' }), 'missing');
  assert.equal(defaultFundingError(ms, { id: 'card-x', defaultFundingId: 'store-us' }), 'cycle');

  // 终端卡排在通道前面
  assert.deepEqual(
    fundingCandidates(ms, 'apple-pay').map((m) => m.id),
    ['card-x', 'card-y', 'store-us'],
  );
  assert.deepEqual(
    defaultFundingOptions(ms, 'card-x').map((m) => m.id),
    ['card-y'],
  );
  assert.deepEqual(
    channelsDefaultingTo(ms, 'card-x').map((m) => m.id),
    ['store-us', 'apple-pay'],
  );
  assert.equal(paymentRouteError({ methodId: undefined, fundingMethodId: 'card-x' }), 'orphan_funding');
  assert.equal(paymentRouteError({ methodId: 'card-x', fundingMethodId: 'card-x' }), 'same_method');
  assert.equal(paymentRouteError({ methodId: 'store-us', fundingMethodId: 'card-x' }), undefined);
});

test('same channel (Apple Pay / App Store) supports different funding cards per subscription', () => {
  const s1 = baseSub({ id: 's1', name: 'Service One', methodId: 'apple-pay', fundingMethodId: 'card-x', price: 15 });
  const s2 = baseSub({ id: 's2', name: 'Service Two', methodId: 'apple-pay', fundingMethodId: 'card-y', price: 25 });
  const st = mkState([cardX, cardY, applePay], [s1, s2]);

  const map = runwaysFor(st, '2026-04-10');
  const rx = map.get('card-x')!;
  const ry = map.get('card-y')!;
  assert.equal(rx.monthlyDrain, 15);
  assert.equal(ry.monthlyDrain, 25);
  // card-x 余额 40，每期 15：04-15 (剩 25)、05-15 (剩 10)、06-15 不足
  assert.equal(rx.coveredCharges, 2);
  assert.equal(rx.shortfall?.date, '2026-06-15');
  assert.equal(rx.upcoming[0].viaMethodId, 'apple-pay');
  // card-y 余额 50，每期 25：04-15 (剩 25)、05-15 (剩 0)、06-15 不足
  assert.equal(ry.coveredCharges, 2);
  assert.equal(ry.shortfall?.date, '2026-06-15');
  assert.equal(ry.upcoming[0].viaMethodId, 'apple-pay');
});

test('waterfall runway (split mode): gift-card balance drains first, exact remainder spills to funding card without false shortfall', () => {
  // App Store 余额 25，月付 20：04-15 礼品卡全付(剩 5)，05-15 礼品卡抵 5 归零 + 卡 X 扣 15(剩 25)，06-15 卡 X 扣 20(剩 5)，07-15 卡 X 不足
  const giftStore: PaymentMethod = { ...appleUs, balance: 25, balanceAsOf: '2026-04-10', balanceShortfallMode: 'split' };
  const s = baseSub({ id: 's-claude', name: 'Claude Pro', price: 20, methodId: 'store-us', fundingMethodId: 'card-x' });
  const st = mkState([cardX, giftStore], [s]);

  const rStore = runwayFor(giftStore, st, '2026-04-10')!;
  const rCard = runwayFor(cardX, st, '2026-04-10')!;

  // 商店账户有卡兜底：不报断供红灯 shortfall，而是报 depletesOn，且 topUp12m = 0
  assert.equal(rStore.shortfall, undefined);
  assert.equal(rStore.depletesOn, '2026-05-15');
  assert.equal(rStore.depletesToMethodId, 'card-x');
  assert.equal(rStore.topUp12m, 0);
  assert.equal(rStore.upcoming[0].amountInMethod, 20);
  assert.equal(rStore.upcoming[0].balanceAfter, 5);
  assert.equal(rStore.upcoming[1].amountInMethod, 5);
  assert.equal(rStore.upcoming[1].balanceAfter, 0);
  assert.deepEqual(rStore.upcoming[1].spilledTo, { methodId: 'card-x', amount: 15 });

  // 底层虚拟卡 X：04-15 完全不扣(0 重复扣减！)，05-15 仅扣差额 15，06-15 扣 20，07-15 断供
  assert.equal(rCard.upcoming[0].date, '2026-05-15');
  assert.equal(rCard.upcoming[0].amountInMethod, 15);
  assert.equal(rCard.upcoming[0].balanceAfter, 25);
  assert.equal(rCard.upcoming[0].viaMethodId, 'store-us');
  assert.deepEqual(rCard.upcoming[0].channelCovered, { amount: 5, currency: 'USD' });
  assert.equal(rCard.upcoming[1].date, '2026-06-15');
  assert.equal(rCard.upcoming[1].amountInMethod, 20);
  assert.equal(rCard.upcoming[1].balanceAfter, 5);
  assert.equal(rCard.shortfall?.date, '2026-07-15');
});

test('waterfall runway (whole mode): insufficient wallet balance stays untouched and full charge bills funding card', () => {
  // 微信余额 12，whole 模式，订阅 20：微信 12 不动，整笔 20 走卡 Y（余额 50 → 30 → 10 → 断供）
  const s = baseSub({ id: 's-wx', name: 'Cloud Storage', price: 20, methodId: 'wechat', fundingMethodId: 'card-y' });
  const st = mkState([cardY, wechat], [s]);

  const rWx = runwayFor(wechat, st, '2026-04-10')!;
  const rCardY = runwayFor(cardY, st, '2026-04-10')!;

  assert.equal(rWx.shortfall, undefined);
  assert.equal(rWx.depletesOn, '2026-04-15');
  assert.equal(rWx.current, 12);
  assert.equal(rCardY.upcoming[0].date, '2026-04-15');
  assert.equal(rCardY.upcoming[0].amountInMethod, 20);
  assert.equal(rCardY.upcoming[0].channelCovered, undefined);
  assert.equal(rCardY.upcoming[0].viaMethodId, 'wechat');
  assert.equal(rCardY.shortfall?.date, '2026-06-15');
});

test('store account with zero balance still passes charges to funding card; unbacked sub still alerts shortfall', () => {
  const zeroStore: PaymentMethod = { ...appleUs, balance: 0, balanceAsOf: '2026-04-10' };
  const backed = baseSub({ id: 'backed', price: 20, methodId: 'store-us', fundingMethodId: 'card-x' });
  const unbacked = baseSub({ id: 'unbacked', name: 'Gift Only', price: 10, methodId: 'store-us', fundingMethodId: undefined });
  const st = mkState([cardX, zeroStore], [backed, unbacked]);

  const rStore = runwayFor(zeroStore, st, '2026-04-10')!;
  const rCard = runwayFor(cardX, st, '2026-04-10')!;
  // 无兜底卡的订阅依然照常报断供，绝不漏警报
  assert.equal(rStore.shortfall?.sub.id, 'unbacked');
  // 0 余额商店上绑了卡的订阅正常流到虚拟卡 X（解决旧原型 balance == null 一刀切的 bug）
  assert.equal(rCard.monthlyDrain, 20);
  assert.equal(rCard.upcoming[0].sub.id, 'backed');
  assert.equal(rCard.upcoming[0].amountInMethod, 20);
});

test('re-binding funding card with effective date preserves historical attribution in charges and reports', () => {
  const original = baseSub({ id: 's-hist', price: 20, start: '2026-01-15', methodId: 'store-us', fundingMethodId: 'card-x' });
  // 2026-04-01 起把底层卡从 card-x 换绑成 card-y
  const rebound = changePaymentRoute(original, '2026-04-01', { methodId: 'store-us', fundingMethodId: 'card-y' }, '2026-04-01');
  assert.equal(rebound.fundingMethodId, 'card-y');
  assert.equal(paymentRouteAt(rebound, '2026-03-15').fundingMethodId, 'card-x');
  assert.equal(paymentRouteAt(rebound, '2026-04-15').fundingMethodId, 'card-y');

  const cs = chargesBetween(rebound, '2026-01-01', '2026-06-30', '2026-06-30');
  const mar = cs.find((c) => c.date === '2026-03-15')!;
  const apr = cs.find((c) => c.date === '2026-04-15')!;
  assert.equal(chargeMethodId(mar), 'store-us');
  assert.equal(chargeFundingMethodId(mar), 'card-x');
  assert.equal(chargeFundingMethodId(apr), 'card-y');

  // 报告页 SpendPiece 按历史扣款日期分别归属 card-x（1-3月 = 60）和 card-y（4-6月 = 60）
  const st = mkState([cardX, cardY, appleUs], [rebound]);
  const pieces = spendPiecesBetween(st, '2026-01-01', '2026-06-30', '2026-06-30');
  const byFunding = new Map<string, number>();
  const byChannel = new Map<string, number>();
  for (const p of pieces) {
    const f = pieceMethodId(p, 'funding');
    const ch = pieceMethodId(p, 'channel');
    byFunding.set(f, (byFunding.get(f) ?? 0) + p.amount);
    byChannel.set(ch, (byChannel.get(ch) ?? 0) + p.amount);
  }
  assert.equal(byFunding.get('card-x'), 60);
  assert.equal(byFunding.get('card-y'), 60);
  assert.equal(byChannel.get('store-us'), 120);
});

test('batchRebindFunding updates selected subs from effective date without mutating unselected or history', () => {
  const s1 = baseSub({ id: 's1', methodId: 'store-us', fundingMethodId: 'card-x' });
  const s2 = baseSub({ id: 's2', methodId: 'card-x', fundingMethodId: undefined });
  const s3 = baseSub({ id: 's3', methodId: 'store-us', fundingMethodId: 'card-x' });
  const updated = batchRebindFunding([s1, s2, s3], new Set(['s1', 's2']), '2026-05-01', 'card-y', '2026-05-01', new Set(['store-us']));
  assert.equal(updated.length, 2);
  // 经通道订阅保持通道不变、仅换底层资金卡
  assert.equal(updated[0].methodId, 'store-us');
  assert.equal(updated[0].fundingMethodId, 'card-y');
  assert.equal(paymentRouteAt(updated[0], '2026-04-15').fundingMethodId, 'card-x');
  // 直刷卡订阅直接换 methodId
  assert.equal(updated[1].methodId, 'card-y');
  assert.equal(updated[1].fundingMethodId, undefined);
  assert.equal(paymentRouteAt(updated[1], '2026-04-15').methodId, 'card-x');
});

test('list scope filter and search include funding cards and last4', () => {
  const s = baseSub({ id: 's1', methodId: 'store-us', fundingMethodId: 'card-x' });
  const st = mkState([cardX, cardY, appleUs], [s]);
  assert.equal(listMatchesMethod(s, '2026-04-10', 'store-us', st.methods), true);
  assert.equal(listMatchesMethod(s, '2026-04-10', 'card-x', st.methods), true);
  assert.equal(listMatchesMethod(s, '2026-04-10', 'card-y', st.methods), false);
  assert.equal(inListScope(st, s, '2026-04-10', { method: 'card-x' }), true);
  assert.ok(listHaystack(st, s, '2026-04-10').includes('6988'));
  assert.equal(hasPaymentChains(st.methods, st.subscriptions), true);
});

test('deleting a funding card migrates/clears fundingMethodId, paymentHistory and defaultFundingId; maskForPublic strips private chain fields', () => {
  const rebound = changePaymentRoute(
    baseSub({ id: 's1', methodId: 'store-us', fundingMethodId: 'card-x' }),
    '2026-04-01',
    { methodId: 'store-us', fundingMethodId: 'card-y' },
    '2026-04-01',
  );
  const st = mkState([cardX, cardY, appleUs], [rebound]);

  assert.doesNotThrow(() => validateMethod(st, appleUs));
  assert.throws(() => validateMethod(st, { ...cardX, defaultFundingId: 'store-us' }));

  const refsX = methodReferences(st, 'card-x');
  assert.ok(refsX.some((r) => r.kind === 'payment_history'));
  assert.ok(refsX.some((r) => r.kind === 'default_funding'));

  const moved = deleteMethodData(st, 'card-x', 'card-y');
  assert.equal(moved.methods[0].defaultFundingId, 'card-y');
  assert.equal(moved.subscriptions[0].paymentHistory?.[0].fundingMethodId, 'card-y');

  const cleared = deleteMethodData(st, 'card-x', null);
  assert.equal(cleared.methods[0].defaultFundingId, undefined);
  assert.equal(cleared.subscriptions[0].paymentHistory?.[0].fundingMethodId, undefined);

  const pub = maskForPublic(st);
  const pubJson = JSON.stringify(pub);
  assert.ok(!pubJson.includes('fundingMethodId'));
  assert.ok(!pubJson.includes('paymentHistory'));
  assert.ok(!pubJson.includes('defaultFundingId'));
  assert.ok(!pubJson.includes('balanceShortfallMode'));
});
