import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  FALLBACK_FX,
  chargeFundingMethodId,
  chargeMethodId,
  chargeShort,
  chargesBetween,
  chargeViaMethodId,
  fundingError,
  runwayFor,
  runwaysFor,
  shortWithin,
  subError,
} from './billing.ts';
import { deleteMethodData, methodReferences, validateBinding, validateMethod } from './ledger-edit.ts';
import { inListScope, listHaystack, listMatchesMethod, listMethodKeys } from './list-scope.ts';
import { maskForPublic } from './mask.ts';
import {
  channelsDefaultingTo,
  compactRouteHistory,
  defaultFundingError,
  defaultFundingOptions,
  defaultFundingFor,
  accountLayers,
  isChannelKind,
  layerError,
  layerLinks,
  layerOf,
  stopLabel,
  storeTag,
  methodLabel,
  parentIdError,
  paymentRouteAt,
  paymentRouteError,
  pickEntry,
  replaceSource,
  rerouteChannel,
  resolveDefaultRoute,
  routeLabel,
  sourceOptions,
  type PaymentRoute,
} from './payment-chain.ts';
import {
  changePaymentRoute,
  editPhase,
  movePhaseStart,
  renewManual,
  replacePaymentRoute,
  rerouteSubs,
  savePayment,
  setPhaseMethod,
  switchPlan,
  toEditForm,
  syncPhase,
} from './phases.ts';
import { pieceSourceId, spendPiecesBetween } from './scope-report.ts';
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
  assert.equal(rx.upcoming[0].fromChannelId, 'apple-pay');
  // card-y 余额 50，每期 25：04-15 (剩 25)、05-15 (剩 0)、06-15 不足
  assert.equal(ry.coveredCharges, 2);
  assert.equal(ry.shortfall?.date, '2026-06-15');
  assert.equal(ry.upcoming[0].fromChannelId, 'apple-pay');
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
  assert.equal(rCard.upcoming[0].fromChannelId, 'store-us');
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
  assert.equal(rCardY.upcoming[0].fromChannelId, 'wechat');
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
  const bySource = new Map<string, number>();
  for (const p of pieces) bySource.set(pieceSourceId(p), (bySource.get(pieceSourceId(p)) ?? 0) + p.amount);
  assert.deepEqual([...bySource].sort(), [
    ['card-x', 60],
    ['card-y', 60],
  ]);
});

test('rerouteSubs updates selected subs from effective date without mutating unselected or history', () => {
  const s1 = baseSub({ id: 's1', methodId: 'store-us', fundingMethodId: 'card-x' });
  const s2 = baseSub({ id: 's2', methodId: 'card-x', fundingMethodId: undefined });
  const s3 = baseSub({ id: 's3', methodId: 'store-us', fundingMethodId: 'card-x' });
  const updated = rerouteSubs(
    [s1, s2, s3],
    new Set(['s1', 's2']),
    '2026-05-01',
    (r) => replaceSource([cardX, cardY, appleUs], r, 'card-x', 'card-y'),
    '2026-05-01',
  );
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

  const cardZ: PaymentMethod = { id: 'card-z', name: 'Virtual Card Z', kind: 'prepaid', currency: 'USD', last4: '1111' };
  const stWithZ = mkState([cardX, cardY, cardZ, appleUs], [rebound]);

  const moved = deleteMethodData(st, 'card-x', 'card-y');
  assert.equal(moved.methods[0].defaultFundingId, 'card-y');
  // 两个连续节点合并为同一路由后自动压缩，不留冗余 paymentHistory
  assert.equal(moved.subscriptions[0].fundingMethodId, 'card-y');
  assert.equal(moved.subscriptions[0].paymentHistory, undefined);

  const movedToZ = deleteMethodData(stWithZ, 'card-x', 'card-z');
  assert.equal(movedToZ.subscriptions[0].paymentHistory?.[0].fundingMethodId, 'card-z');
  assert.equal(movedToZ.subscriptions[0].paymentHistory?.[1].fundingMethodId, 'card-y');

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

test('3-level DAG waterfall is order-independent, reports shortfallAmount, and propagates missing FX', () => {
  const chA: PaymentMethod = {
    id: 'ch-a',
    name: 'App Store',
    kind: 'appstore',
    currency: 'USD',
    balance: 10,
    balanceAsOf: '2026-04-10',
    defaultFundingId: 'ch-b',
  };
  const chB: PaymentMethod = {
    id: 'ch-b',
    name: 'PayPal',
    kind: 'paypal',
    currency: 'USD',
    balance: 10,
    balanceAsOf: '2026-04-10',
    defaultFundingId: 'card-c',
  };
  const cardC: PaymentMethod = { id: 'card-c', name: 'Prepaid C', kind: 'prepaid', currency: 'USD', balance: 15, balanceAsOf: '2026-04-10' };
  const sub = baseSub({ id: 's-dag', price: 25, start: '2026-04-15', methodId: 'ch-a', fundingMethodId: 'ch-b' });
  const sub2 = baseSub({ id: 's-b', price: 10, start: '2026-04-20', methodId: 'ch-b', fundingMethodId: 'card-c' });

  // Reverse declaration order (cardC before chB before chA) must produce identical results
  const stRev = mkState([cardC, chB, chA], [sub, sub2]);
  const stFwd = mkState([chA, chB, cardC], [sub, sub2]);
  const rRev = runwaysFor(stRev, '2026-04-10');
  const rFwd = runwaysFor(stFwd, '2026-04-10');

  assert.equal(rRev.get('ch-a')!.depletesOn, '2026-04-15');
  assert.equal(rRev.get('ch-b')!.depletesOn, '2026-04-15');
  assert.equal(rRev.get('card-c')!.shortfall?.date, rFwd.get('card-c')!.shortfall?.date);
  assert.equal(rRev.get('card-c')!.shortfallAmount, rFwd.get('card-c')!.shortfallAmount);
  // 2026-04-15: ch-a pays 10, spills 15 to ch-b; ch-b pays 10, spills 5 to card-c (card-c left 10)
  // 2026-04-20: ch-b balance 0, spills 10 to card-c (card-c left 0)
  // 2026-05-15: spills 25 to card-c -> shortfallAmount 25
  assert.equal(rRev.get('card-c')!.shortfall?.date, '2026-05-15');
  assert.equal(rRev.get('card-c')!.shortfallAmount, 25);

  // Missing FX on upstream channel must mark downstream funding card incomplete
  const weirdSub = baseSub({ id: 's-fx', price: 100, currency: 'ZZZ', start: '2026-04-15', methodId: 'ch-a', fundingMethodId: 'card-c' });
  const stMissingFx = mkState([cardC, chA], [weirdSub]);
  const rFx = runwaysFor(stMissingFx, '2026-04-10');
  assert.equal(rFx.get('ch-a')!.incomplete, true);
  assert.equal(rFx.get('card-c')!.incomplete, true);
});

test('replacePaymentRoute, toEditForm/syncPhase, and multi-phase rebind preserve route history invariants', () => {
  const s0 = baseSub({ id: 's-hist', start: '2026-01-15', methodId: 'store-us', fundingMethodId: 'card-x' });
  const s1 = changePaymentRoute(s0, '2026-03-01', { methodId: 'store-us', fundingMethodId: 'card-y' }, '2026-04-10');
  // Correct current route (card-y -> card-x) collapses history back to undefined
  const collapsed = replacePaymentRoute(s1, { methodId: 'store-us', fundingMethodId: 'card-x' }, '2026-04-10');
  assert.equal(collapsed.fundingMethodId, 'card-x');
  assert.equal(collapsed.paymentHistory, undefined);

  // Future scheduled switch: toEditForm shows today's route, syncPhase preserves future switch when route untouched
  const sFuture = changePaymentRoute(s0, '2026-06-01', { methodId: 'store-us', fundingMethodId: 'card-y' }, '2026-04-10');
  const form = toEditForm(sFuture, '2026-04-10');
  assert.equal(form.fundingMethodId, 'card-x');
  const synced = syncPhase({ ...form, notes: 'edited note' }, '2026-04-10');
  assert.equal(synced.fundingMethodId, 'card-y');
  assert.equal(paymentRouteAt(synced, '2026-04-10').fundingMethodId, 'card-x');
  assert.equal(paymentRouteAt(synced, '2026-06-01').fundingMethodId, 'card-y');

  // maskForPublic hides future scheduled route switch
  const pub = maskForPublic(mkState([cardX, cardY, appleUs], [sFuture]), '2026-04-10');
  assert.equal(pub.subscriptions[0].methodId, 'store-us');

  // switchPlan inherits fundingMethodId when keeping same channel
  const switched = switchPlan(s0, '2026-05-01', { price: 30, currency: 'USD', cycle: { unit: 'month', every: 1 }, methodId: 'store-us' });
  assert.equal(switched.phases?.[1].fundingMethodId, 'card-x');

  // rerouteSubs updates both active phase and future scheduled phase
  const toCardY = (r: PaymentRoute) => replaceSource([cardX, cardY, appleUs], r, 'card-x', 'card-y');
  const [reboundPhased] = rerouteSubs([switched], new Set(['s-hist']), '2026-04-10', toCardY, '2026-04-10');
  assert.equal(paymentRouteAt(reboundPhased.phases![0], '2026-04-10').fundingMethodId, 'card-y');
  assert.equal(paymentRouteAt(reboundPhased.phases![0], '2026-02-01').fundingMethodId, 'card-x');
  assert.equal(reboundPhased.phases![1].fundingMethodId, 'card-y');

  // movePhaseStart migrates paymentHistory initial point
  const movedStart = movePhaseStart(s1, '2026-01-15', '2026-02-01');
  assert.equal(movedStart.paymentHistory?.[0].from, '2026-02-01');

  // renewManual inherits fundingMethodId on same channel and splits phase when funding card changes
  const manual = baseSub({ id: 's-man', renewal: 'manual', nextDue: '2026-04-15', methodId: 'store-us', fundingMethodId: 'card-x' });
  const renewedSame = renewManual(
    manual,
    { payDate: '2026-04-15', price: 20, currency: 'USD', cycle: { unit: 'month', every: 1 }, methodId: 'store-us' },
    '2026-04-15',
  );
  assert.equal(renewedSame.phases, undefined);
  assert.equal(renewedSame.fundingMethodId, 'card-x');
  const renewedNewCard = renewManual(
    manual,
    { payDate: '2026-04-15', price: 20, currency: 'USD', cycle: { unit: 'month', every: 1 }, methodId: 'store-us', fundingMethodId: 'card-y' },
    '2026-04-15',
  );
  assert.equal(renewedNewCard.phases?.length, 2);
  assert.equal(renewedNewCard.phases?.[1].fundingMethodId, 'card-y');
});

test('validation, savePayment, setPhaseMethod, editPhase, and deleteMethodData prevent self-refs and orphan funding', () => {
  const st = mkState([cardX, cardY, appleUs], []);
  // Non-channel methods cannot hold defaultFundingId or balanceShortfallMode
  assert.throws(() => validateMethod(st, { ...cardX, defaultFundingId: 'card-y' }));
  assert.throws(() => validateMethod(st, { ...cardX, balanceShortfallMode: 'whole' }));

  // Split funding cannot coexist with fundingMethodId
  assert.ok(
    fundingError({
      date: '2026-04-10',
      amount: 20,
      fundingMethodId: 'card-x',
      funding: [
        { methodId: 'card-x', amount: 10 },
        { methodId: 'card-y', amount: 10 },
      ],
    }),
  );

  // subError rejects malformed paymentHistory
  const badSub = baseSub({ paymentHistory: [{ from: 'not-a-date', methodId: 'store-us' }] });
  assert.ok(subError(badSub));

  // savePayment preserves fundingMethodId when editing only amount
  const withPay = savePayment(baseSub({}), '2026-04-15', { date: '2026-04-15', amount: 20, methodId: 'store-us', fundingMethodId: 'card-y' });
  const editedAmount = savePayment(withPay, '2026-04-15', { date: '2026-04-15', amount: 25 }, { date: '2026-04-15', index: 0 });
  assert.equal(editedAmount.payments?.find((p) => p.date === '2026-04-15')?.fundingMethodId, 'card-y');

  // setPhaseMethod clears stale fundingMethodId when switching to direct card and syncs paymentHistory
  const withHist = changePaymentRoute(baseSub({}), '2026-03-01', { methodId: 'store-us', fundingMethodId: 'card-y' }, '2026-04-10');
  const clearedPhase = setPhaseMethod(withHist, '2026-01-15', 'card-x', { today: '2026-04-10' });
  assert.equal(clearedPhase.fundingMethodId, undefined);
  assert.equal(paymentRouteAt(clearedPhase, '2026-04-10').methodId, 'card-x');

  // editPhase clears stale fundingMethodId when methodId changes without explicit fundingMethodId
  const editedPhase = editPhase(baseSub({}), '2026-01-15', { methodId: 'card-x' });
  assert.equal(editedPhase.fundingMethodId, undefined);

  // deleteMethodData: migrating a channel into its own funding card avoids self-ref on Payment & Subscription
  const subWithPay = savePayment(baseSub({}), '2026-04-15', { date: '2026-04-15', amount: 20, methodId: 'store-us', fundingMethodId: 'card-x' });
  const migrated = deleteMethodData(mkState([cardX, appleUs], [subWithPay]), 'store-us', 'card-x');
  assert.equal(migrated.subscriptions[0].methodId, 'card-x');
  assert.equal(migrated.subscriptions[0].fundingMethodId, undefined);
  assert.equal(migrated.subscriptions[0].payments?.find((p) => p.date === '2026-04-15')?.fundingMethodId, undefined);

  // compactRouteHistory collapses consecutive duplicates
  assert.equal(
    compactRouteHistory([
      { from: '2026-01-01', methodId: 'store-us', fundingMethodId: 'card-x' },
      { from: '2026-02-01', methodId: 'store-us', fundingMethodId: 'card-x' },
    ]),
    undefined,
  );
});

test('spendPiecesBetween preserves fundingMethodId on side-cash resale fallback', () => {
  const s = baseSub({
    id: 's-resale',
    price: 20,
    start: '2026-01-15',
    methodId: 'store-us',
    fundingMethodId: 'card-x',
    perks: [{ id: 'pk-1', name: 'Bonus', used: false }],
    resales: [{ id: 'rs-1', date: '2026-04-05', amount: 5, currency: 'USD', perkId: 'pk-1', buyer: 'Bob' }],
  });
  const st = mkState([cardX, appleUs], [s]);
  const pieces = spendPiecesBetween(st, '2026-04-01', '2026-04-30', '2026-04-20');
  assert.ok(pieces.length > 0);
  assert.equal(pieces[0].fundingMethodId, 'card-x');
  assert.equal(pieceSourceId(pieces[0]), 'card-x');
});

// 商店、钱包（含零钱）、银行卡各一，覆盖 1–3 站
const chain: PaymentMethod[] = [
  { id: 'cmb', name: 'CMB', kind: 'debit', currency: 'CNY', last4: '7466' },
  { id: 'wx', name: '微信支付', kind: 'wechat', currency: 'CNY', defaultFundingId: 'wx-cash' },
  { id: 'cn-store', name: '国区 App Store', kind: 'appstore', currency: 'CNY', defaultFundingId: 'wx' },
  { id: 'visa', name: 'Visa', kind: 'credit', currency: 'USD', last4: '4821' },
  { id: 'wx-cash', name: '零钱', kind: 'wechat', currency: 'CNY', parentId: 'wx', poolRole: 'stored', balance: 120, balanceAsOf: '2026-04-10' },
];
const direct = { viaMethodId: undefined, fundingMethodId: undefined };

test('labels name a wallet balance after its wallet and never list the wallet twice', () => {
  const by = (id: string) => chain.find((m) => m.id === id)!;
  assert.equal(methodLabel(chain, by('wx-cash')), '微信支付 零钱');
  assert.equal(methodLabel(chain, by('visa')), 'Visa •••• 4821');
  assert.equal(routeLabel(chain, { methodId: 'cn-store', viaMethodId: 'wx', fundingMethodId: 'wx-cash' }), '国区 App Store › 微信支付 零钱');
  assert.equal(routeLabel(chain, { methodId: 'cn-store', viaMethodId: 'wx', fundingMethodId: 'cmb' }), '国区 App Store › 微信支付 › CMB •••• 7466');
  assert.equal(routeLabel(chain, { methodId: 'wx-cash' }), '微信支付 零钱');
  assert.equal(routeLabel(chain, {}), '');
});

test('source choices are flat, cover the current route, and picking an entry brings its usual source', () => {
  assert.deepEqual(sourceOptions(chain, 'visa'), [], '直接刷卡没有来源可选');
  const keys = (id: string) => sourceOptions(chain, id).map((o) => o.key);
  assert.deepEqual(keys('wx'), ['wx>wx-cash', 'wx>cmb', 'wx>visa', 'wx']);
  assert.deepEqual(keys('cn-store'), ['cn-store>cmb', 'cn-store>visa', 'cn-store>wx>wx-cash', 'cn-store>wx>cmb', 'cn-store>wx>visa', 'cn-store']);
  // 旧数据里只记到钱包的路径也要能显示
  assert.ok(sourceOptions(chain, 'cn-store', { methodId: 'cn-store', fundingMethodId: 'wx' }).some((o) => o.key === 'cn-store>wx'));

  const picked = pickEntry(chain, { methodId: 'visa' }, 'cn-store');
  assert.deepEqual(picked, { methodId: 'cn-store', viaMethodId: 'wx', fundingMethodId: 'wx-cash' });
  const custom = { methodId: 'cn-store', fundingMethodId: 'visa' };
  assert.equal(pickEntry(chain, custom, 'cn-store'), custom, '选回同一个入口不丢已选的来源');
  assert.deepEqual(pickEntry(chain, custom, 'visa'), { methodId: 'visa' });
});

test('accounts fall into three layers by kind, and a wallet balance stays inside its wallet', () => {
  assert.deepEqual(
    accountLayers(chain).map((g) => [g.layer, ...g.accounts.map((m) => m.id)]),
    [
      ['fund', 'cmb', 'visa'],
      ['wallet', 'wx'],
      ['store', 'cn-store'],
    ],
  );
  assert.equal(layerOf(chain.find((m) => m.id === 'wx-cash')!), 'wallet');
  // 钱包被删后留下的余额仍要能看到
  assert.deepEqual(
    accountLayers([{ id: 'lost', kind: 'other', parentId: 'gone' }]).map((g) => g.accounts.length),
    [1],
  );
});

test('each account links only to the layer in front of it, the usual source first', () => {
  const links = layerLinks(chain, [
    { methodId: 'cn-store', viaMethodId: 'wx', fundingMethodId: 'cmb' },
    { methodId: 'cn-store', fundingMethodId: 'visa' },
    { methodId: 'cn-store', viaMethodId: 'wx', fundingMethodId: 'wx-cash' },
    { methodId: 'visa' },
  ]);
  const show = (id: string) => (links.get(id) ?? []).map((l) => `${stopLabel(l.stop)}${l.usual ? '*' : ''}`);
  assert.deepEqual(show('cn-store'), ['微信支付 零钱*', '微信支付', 'Visa •••• 4821']);
  assert.deepEqual(show('wx'), ['CMB •••• 7466'], '自己的零钱不算绑定');
  assert.deepEqual(show('visa'), []);
});

test('a new binding must point to an earlier layer; bindings already stored are left alone', () => {
  const by = (id: string) => chain.find((m) => m.id === id)!;
  assert.equal(layerError(by('visa'), by('wx')), false);
  assert.equal(layerError(by('wx-cash'), by('cn-store')), false);
  assert.equal(layerError(by('cn-store'), by('wx')), true);
  const wrong = { ...by('wx'), defaultFundingId: 'cn-store' };
  const methods = chain.map((m) => (m.id === 'cn-store' ? { ...m, defaultFundingId: undefined } : m));
  assert.throws(() => validateBinding(methods, wrong, by('wx')));
  validateBinding(methods, { ...wrong, name: '改个名' }, wrong);
  // 分层以前导出的备份里可能有这样的绑定：恢复时没有旧记录可比，仍要收下，不能整本拒掉
  validateMethod({ fx: FALLBACK_FX, methods }, wrong);
});

test('store names shrink to what tells accounts apart', () => {
  assert.equal(storeTag({ name: '国区 App Store (8613)' }), '国区 8613');
  assert.equal(storeTag({ name: 'Google Play 日区' }), '日区');
  assert.equal(storeTag({ name: 'App Store' }), 'App Store');
});

test('a free subscription is never short of balance, even after a paid one has drained it', () => {
  const today = '2026-12-26';
  const card: PaymentMethod = { id: 'card', name: 'Card', kind: 'prepaid', currency: 'USD', balance: 7, balanceAsOf: today };
  const sub = (id: string, price: number, start: string): Subscription => ({
    id,
    name: id,
    category: '',
    tags: [],
    price,
    currency: 'USD',
    cycle: { unit: 'month', every: 1 },
    start,
    status: 'active',
    methodId: 'card',
  });
  const r = runwaysFor(mkState([card], [sub('small', 5, '2026-11-29'), sub('big', 20, '2026-11-30'), sub('free', 0, '2026-12-01')]), today).get('card')!;
  assert.equal(chargeShort(r, 'small', '2026-12-29'), false);
  assert.equal(chargeShort(r, 'big', '2026-12-30'), true);
  assert.equal(chargeShort(r, 'free', '2027-01-01'), false);
  assert.equal(chargeShort(r, 'big', undefined), false);
});

test('rerouting a channel keeps what is in front of it; replacing a source keeps the way to it', () => {
  const viaWx = { methodId: 'cn-store', viaMethodId: 'wx', fundingMethodId: 'wx-cash' };
  assert.deepEqual(rerouteChannel(viaWx, { methodId: 'wx', fundingMethodId: 'cmb' }), { methodId: 'cn-store', viaMethodId: 'wx', fundingMethodId: 'cmb' });
  assert.deepEqual(rerouteChannel(viaWx, { methodId: 'cn-store', fundingMethodId: 'visa' }), { methodId: 'cn-store', ...direct, fundingMethodId: 'visa' });
  assert.equal(rerouteChannel({ methodId: 'visa' }, { methodId: 'wx', fundingMethodId: 'cmb' }), undefined);

  assert.deepEqual(replaceSource(chain, viaWx, 'wx-cash', 'visa'), { methodId: 'cn-store', viaMethodId: 'wx', fundingMethodId: 'visa' });
  // 换成钱包里的余额时一定经过它的钱包，不留下「卡 → 零钱」这种走不通的路径
  assert.deepEqual(replaceSource(chain, { methodId: 'visa' }, 'visa', 'wx-cash'), { methodId: 'wx', ...direct, fundingMethodId: 'wx-cash' });
  assert.deepEqual(replaceSource(chain, { methodId: 'cn-store', fundingMethodId: 'visa' }, 'visa', 'wx-cash'), viaWx);
  assert.deepEqual(replaceSource(chain, { methodId: 'visa' }, 'visa', 'cmb'), { methodId: 'cmb', ...direct });
  assert.equal(replaceSource(chain, viaWx, 'cmb', 'visa'), undefined, '不是由它出钱的不动');

  // 设为默认来源后，新订阅预填的正是选中的路径；写不出来的组合不给选
  for (const o of sourceOptions(chain, 'cn-store')) {
    const id = defaultFundingFor(chain, o.route);
    if (id === undefined) continue;
    const saved = chain.map((m) => (m.id === 'cn-store' ? { ...m, defaultFundingId: id ?? undefined } : m));
    assert.equal(routeLabel(saved, resolveDefaultRoute(saved, 'cn-store')), routeLabel(chain, o.route));
  }
  assert.equal(defaultFundingFor(chain, viaWx), 'wx', '现在的设置已经得出这条路径时不改');
  assert.equal(defaultFundingFor(chain, { methodId: 'cn-store', viaMethodId: 'wx', fundingMethodId: 'visa' }), undefined);
});

test('a charge keeps the wallet it went through, and one charge can be paid by the entry itself', () => {
  const s = baseSub({ id: 's-3', price: 6, currency: 'CNY', methodId: 'cn-store', viaMethodId: 'wx', fundingMethodId: 'wx-cash' });
  const [c] = chargesBetween(s, '2026-04-01', '2026-04-30', '2026-04-30');
  assert.deepEqual([chargeMethodId(c), chargeViaMethodId(c), chargeFundingMethodId(c)], ['cn-store', 'wx', 'wx-cash']);

  // 这一笔由商店余额自己付：来源写成入口自己，不再沿用方案的来源
  const own = { ...s, payments: [{ date: '2026-04-15', amount: 6, methodId: 'cn-store', fundingMethodId: 'cn-store' }] };
  assert.equal(subError(own, [own]), undefined);
  const paid = chargesBetween(own, '2026-04-01', '2026-05-31', '2026-05-31');
  assert.deepEqual(
    paid.map((x) => chargeFundingMethodId(x)),
    [undefined, 'wx-cash'],
  );
  // 把商店并到另一张卡时，这一笔仍是「由入口自己付」，不会冒出方案的来源
  const moved = deleteMethodData(mkState(chain, [own]), 'cn-store', 'visa').subscriptions[0];
  const [after] = chargesBetween(moved, '2026-04-01', '2026-04-30', '2026-04-30');
  assert.deepEqual([chargeMethodId(after), chargeFundingMethodId(after)], ['visa', undefined]);
});

test('shortWithin reports the deepest gap inside the window only', () => {
  const card: PaymentMethod = { id: 'card', name: 'Card', kind: 'prepaid', currency: 'USD', balance: 25, balanceAsOf: '2026-04-10' };
  const st = mkState([card], [baseSub({ methodId: 'card', fundingMethodId: undefined })]);
  const r = runwaysFor(st, '2026-04-10').get('card')!;
  assert.equal(shortWithin(r, '2026-04-10', 30), 0);
  assert.equal(shortWithin(r, '2026-04-10', 60), 15);
});

test('Plan A: 3-hop double-no-balance passthrough lands charges and monthlyDrain on terminal sub-pocket with viaChain', () => {
  const cnStore: PaymentMethod = { id: 'cn-store', name: 'App Store CN', kind: 'appstore', currency: 'CNY', region: 'CN', defaultFundingId: 'wx' };
  const wx: PaymentMethod = { id: 'wx', name: 'WeChat Pay', kind: 'wechat', currency: 'CNY', defaultFundingId: 'wx-lqt' };
  const wxLqt: PaymentMethod = {
    id: 'wx-lqt',
    name: 'LQT',
    kind: 'wechat',
    currency: 'CNY',
    parentId: 'wx',
    poolRole: 'stored',
    balance: 100,
    balanceAsOf: '2026-04-10',
  };
  const s3 = baseSub({ id: 's-icloud', name: 'iCloud+', price: 40, currency: 'CNY', methodId: 'cn-store', viaMethodId: 'wx', fundingMethodId: 'wx-lqt' });
  const st = mkState([cnStore, wx, wxLqt], [s3]);
  const rLqt = runwaysFor(st, '2026-04-10').get('wx-lqt')!;

  assert.equal(rLqt.monthlyDrain, 40);
  assert.equal(rLqt.coveredCharges, 2);
  assert.equal(rLqt.shortfall?.date, '2026-06-15');
  assert.equal(rLqt.upcoming[0].fromChannelId, 'cn-store');
  assert.deepEqual(rLqt.upcoming[0].viaChain, ['cn-store', 'wx']);
});

test('Plan A: sub-pocket serial waterfall (whole mode) follows Kahn DAG order and reports depletesMode', () => {
  const wx: PaymentMethod = { id: 'wx', name: 'WeChat Pay', kind: 'wechat', currency: 'CNY', defaultFundingId: 'wx-cash' };
  const wxCash: PaymentMethod = {
    id: 'wx-cash',
    name: 'Balance',
    kind: 'wechat',
    currency: 'CNY',
    parentId: 'wx',
    poolRole: 'stored',
    balance: 30,
    balanceAsOf: '2026-04-10',
    balanceShortfallMode: 'whole',
    defaultFundingId: 'wx-lqt',
  };
  const wxLqt: PaymentMethod = {
    id: 'wx-lqt',
    name: 'LQT',
    kind: 'wechat',
    currency: 'CNY',
    parentId: 'wx',
    poolRole: 'stored',
    balance: 100,
    balanceAsOf: '2026-04-10',
    balanceShortfallMode: 'whole',
    defaultFundingId: 'cmb',
  };
  const cmb: PaymentMethod = { id: 'cmb', name: 'CMB', kind: 'debit', currency: 'CNY', balance: 120, balanceAsOf: '2026-04-10' };
  const sub = baseSub({ id: 's-mobile', name: 'Mobile Plan', price: 60, currency: 'CNY', methodId: 'wx', fundingMethodId: 'wx-cash' });

  // 故意倒序声明，验证 Kahn DAG 顺序无关
  const st = mkState([cmb, wxLqt, wxCash, wx], [sub]);
  const map = runwaysFor(st, '2026-04-10');
  const rCash = map.get('wx-cash')!;
  const rLqt = map.get('wx-lqt')!;
  const rCmb = map.get('cmb')!;

  // 零钱 30 < 60，whole 模式整笔跳过，30 不动，标 depletesMode='whole' → wx-lqt
  assert.equal(rCash.current, 30);
  assert.equal(rCash.shortfall, undefined);
  assert.equal(rCash.depletesOn, '2026-04-15');
  assert.equal(rCash.depletesMode, 'whole');
  assert.equal(rCash.depletesToMethodId, 'wx-lqt');

  // 零钱通 100：04-15 扣 60 剩 40；05-15 不够 60，whole 模式整笔跳过转 cmb
  assert.equal(rLqt.upcoming[0].date, '2026-04-15');
  assert.equal(rLqt.upcoming[0].balanceAfter, 40);
  assert.equal(rLqt.depletesOn, '2026-05-15');
  assert.equal(rLqt.depletesMode, 'whole');
  assert.equal(rLqt.depletesToMethodId, 'cmb');
  assert.equal(rLqt.shortfall, undefined);

  // 招行卡 120：05-15 扣 60 剩 60，06-15 扣 60 剩 0，07-15 断供
  assert.equal(rCmb.upcoming[0].date, '2026-05-15');
  assert.equal(rCmb.upcoming[0].balanceAfter, 60);
  assert.equal(rCmb.shortfall?.date, '2026-07-15');
});

test('Plan A: credit pools excluded from runwaysFor; parentIdError, defaultFundingError, deleteMethodData, resolveDefaultRoute & maskForPublic', () => {
  const cnStore: PaymentMethod = { id: 'cn-store', name: 'App Store CN', kind: 'appstore', currency: 'CNY', region: 'CN', defaultFundingId: 'wx' };
  const wx: PaymentMethod = { id: 'wx', name: 'WeChat Pay', kind: 'wechat', currency: 'CNY', defaultFundingId: 'wx-cash' };
  const wxCash: PaymentMethod = {
    id: 'wx-cash',
    name: 'Balance',
    kind: 'wechat',
    currency: 'CNY',
    parentId: 'wx',
    poolRole: 'stored',
    balance: 50,
    balanceAsOf: '2026-04-10',
    defaultFundingId: 'cmb',
  };
  const wxFenfu: PaymentMethod = {
    id: 'wx-fenfu',
    name: 'Fenfu',
    kind: 'credit',
    currency: 'CNY',
    parentId: 'wx',
    poolRole: 'credit',
    balance: 500, // 即使异常写入余额，信用池也绝不进入储值续航
    balanceAsOf: '2026-04-10',
  };
  const cmb: PaymentMethod = { id: 'cmb', name: 'CMB', kind: 'debit', currency: 'CNY', last4: '1234' };
  const ms = [cnStore, wx, wxCash, wxFenfu, cmb];

  // 1. 信用池排除出 runwaysFor
  const subCredit = baseSub({ id: 's-ff', price: 30, currency: 'CNY', methodId: 'wx', fundingMethodId: 'wx-fenfu' });
  const rMap = runwaysFor(mkState(ms, [subCredit]), '2026-04-10');
  assert.equal(rMap.has('wx-fenfu'), false);
  assert.equal(rMap.has('wx-cash'), true);

  // 2. parentIdError 与子池禁指回母钱包
  assert.equal(parentIdError(ms, { id: 'wx-cash', parentId: 'wx-cash' }), 'self');
  assert.equal(parentIdError(ms, { id: 'wx-cash', parentId: 'nope' }), 'missing');
  assert.equal(parentIdError(ms, { id: 'sub-nested', parentId: 'wx-cash' }), 'nested');
  assert.equal(parentIdError(ms, { id: 'wx', parentId: 'cmb' }), 'has_children');
  assert.equal(defaultFundingError(ms, { id: 'wx-cash', parentId: 'wx', defaultFundingId: 'wx' }), 'parent');
  assert.equal(paymentRouteError({ methodId: 'cn-store', viaMethodId: 'wx', fundingMethodId: undefined }), 'orphan_via');
  assert.equal(paymentRouteError({ methodId: 'cn-store', viaMethodId: 'wx', fundingMethodId: 'wx-cash' }), undefined);

  // 3. resolveDefaultRoute：商店 -> 微信 -> 零钱（三跳预填停在子池，不跨到零钱的兜底招行卡）
  assert.deepEqual(resolveDefaultRoute(ms, 'cn-store'), { methodId: 'cn-store', viaMethodId: 'wx', fundingMethodId: 'wx-cash' });
  assert.deepEqual(resolveDefaultRoute(ms, 'wx'), { methodId: 'wx', viaMethodId: undefined, fundingMethodId: 'wx-cash' });

  // 4. listMatchesMethod 与 spendPiecesBetween 对 3 跳及母钱包的匹配与保留
  const s3 = baseSub({ id: 's-3hop', price: 20, currency: 'CNY', methodId: 'cn-store', viaMethodId: 'wx', fundingMethodId: 'wx-cash' });
  const st3 = mkState(ms, [s3]);
  assert.equal(listMatchesMethod(s3, '2026-04-10', 'cn-store', ms), true);
  assert.equal(listMatchesMethod(s3, '2026-04-10', 'wx', ms), true);
  assert.equal(listMatchesMethod(s3, '2026-04-10', 'wx-cash', ms), true);
  assert.equal(listMatchesMethod(s3, '2026-04-10', 'cmb', ms), false);
  const pieces = spendPiecesBetween(st3, '2026-04-01', '2026-04-30', '2026-04-20');
  assert.equal(pieces[0].methodId, 'cn-store');
  assert.equal(pieces[0].viaMethodId, 'wx');
  assert.equal(pieces[0].fundingMethodId, 'wx-cash');

  // 5. deleteMethodData：删除中间钱包 wx 时，3 跳干净塌缩为 2 跳且子池解除 parentId
  const delWx = deleteMethodData(st3, 'wx', null);
  assert.equal(delWx.subscriptions[0].methodId, 'cn-store');
  assert.equal(delWx.subscriptions[0].viaMethodId, undefined);
  assert.equal(delWx.subscriptions[0].fundingMethodId, 'wx-cash');
  assert.equal(delWx.methods.find((m) => m.id === 'wx-cash')?.parentId, undefined);

  // 6. maskForPublic 绝不泄露 parentId / poolRole / viaMethodId
  const pubJson = JSON.stringify(maskForPublic(st3, '2026-04-10'));
  assert.ok(!pubJson.includes('parentId'));
  assert.ok(!pubJson.includes('poolRole'));
  assert.ok(!pubJson.includes('viaMethodId'));
});

test('list filter counts and matches agree, and a wallet covers its balances and pass-through charges', () => {
  const sub = (id: string, route: PaymentRoute): Subscription => ({
    id,
    name: id,
    category: 'x',
    tags: [],
    price: 5,
    currency: 'CNY',
    cycle: { unit: 'month', every: 1 },
    start: '2026-01-05',
    status: 'active',
    ...route,
  });
  const subs = [
    sub('three-cash', { methodId: 'cn-store', viaMethodId: 'wx', fundingMethodId: 'wx-cash' }),
    sub('three-card', { methodId: 'cn-store', viaMethodId: 'wx', fundingMethodId: 'cmb' }),
    sub('two-cash', { methodId: 'wx', fundingMethodId: 'wx-cash' }),
    sub('pocket-only', { methodId: 'wx-cash' }),
    sub('none', {}),
  ];
  const count = (id: string) => subs.filter((s) => listMethodKeys(s, '2026-04-10', chain).has(id)).length;
  assert.equal(count('wx'), 4, '零钱和三站路径里的微信支付都算');
  assert.equal(count('wx-cash'), 3);
  assert.equal(count('cn-store'), 2);
  assert.equal(count('none'), 1);
  for (const id of ['wx', 'wx-cash', 'cn-store', 'cmb', 'visa', 'none'])
    assert.equal(subs.filter((s) => listMatchesMethod(s, '2026-04-10', id, chain)).length, count(id), id);
});
