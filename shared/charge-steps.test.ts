// 下一笔扣款在支付路径每个账户上的去处：虚构账本，日期固定。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { currentPrice, nextCharge, runwaysFor } from './billing.ts';
import { chargeSteps } from './charge-steps.ts';
import { paymentRouteAt, routeStops } from './payment-chain.ts';
import { DEFAULT_SETTINGS, type AppState, type PaymentMethod, type Subscription } from './types.ts';

const TODAY = '2026-04-10';
const card = (id: string, extra: Partial<PaymentMethod> = {}): PaymentMethod => ({ id, name: id, kind: 'debit', currency: 'USD', ...extra });
const wallet = (id: string, extra: Partial<PaymentMethod> = {}) => card(id, { kind: 'wechat', ...extra });
const store = (id: string, extra: Partial<PaymentMethod> = {}) => card(id, { kind: 'appstore', ...extra });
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
function steps(methods: PaymentMethod[], subscriptions: Subscription[], rates: Record<string, number> = { USD: 1, CNY: 7 }) {
  const state: AppState = { settings: DEFAULT_SETTINGS, subscriptions, methods, people: [], fx: { base: 'USD', date: TODAY, rates }, fxHistory: {} };
  const s = subscriptions[0];
  const list = chargeSteps(
    methods,
    routeStops(methods, paymentRouteAt(s, TODAY)),
    runwaysFor(state, TODAY),
    { subId: s.id, due: nextCharge(s, TODAY), price: currentPrice(s, TODAY), currency: s.currency },
    TODAY,
    state.fx,
  );
  return list.map((x) => {
    const n = (v?: number) => (v == null ? undefined : Math.round(v * 100) / 100);
    return [
      (x.stop.pocket ?? x.stop.method).id,
      x.backup ? `${x.role}+` : x.role,
      ...(x.amount == null ? [] : [`付 ${n(x.amount)} ${x.currency}`]),
      ...(x.after == null ? [] : [`剩 ${n(x.after)}`]),
      ...(x.lack == null ? [] : [`差 ${n(x.lack)}`]),
    ].join(' ');
  });
}
const bal = (balance: number, extra: Partial<PaymentMethod> = {}): Partial<PaymentMethod> => ({ balance, balanceAsOf: '2026-04-01', ...extra });

test('都没记余额：最后一张卡付整笔，前面的只经过', () => {
  assert.deepEqual(steps([store('A'), wallet('W'), card('C')], [sub({ viaMethodId: 'W', fundingMethodId: 'C' })]), [
    'A passes',
    'W passes',
    'C pays 付 20 USD',
  ]);
});

test('前面的余额够：后面的账户轮不到', () => {
  assert.deepEqual(steps([store('A', bal(50)), card('C')], [sub({ fundingMethodId: 'C' })]), ['A pays 付 20 USD 剩 30', 'C idle']);
});

test('差额补足：先把余额用完，剩下的由下一个账户付', () => {
  const methods = [store('A', bal(5, { balanceShortfallMode: 'split' })), card('C', bal(100, { currency: 'CNY' }))];
  assert.deepEqual(steps(methods, [sub({ fundingMethodId: 'C' })]), ['A pays 付 5 USD 剩 0', 'C short 付 105 CNY 差 5']);
});

test('整笔转扣：不够的账户一分不出', () => {
  const methods = [store('A', bal(5, { balanceShortfallMode: 'whole' })), card('C')];
  assert.deepEqual(steps(methods, [sub({ fundingMethodId: 'C' })]), ['A skipped', 'C pays 付 20 USD']);
});

test('最后一个账户不够：写差多少，不写付完剩多少', () => {
  assert.deepEqual(steps([wallet('A', bal(12))], [sub()]), ['A short 付 20 USD 差 8']);
});

test('零钱不够、路径里没写备用：接手的账户补在后面', () => {
  const methods = [wallet('A'), wallet('P', { parentId: 'A', defaultFundingId: 'Q', ...bal(2) }), wallet('Q', { parentId: 'A', ...bal(300) })];
  const got = steps(methods, [sub({ methodId: 'A', fundingMethodId: 'P' })]);
  assert.equal(got.length, 2);
  assert.match(got[0], /^P (skipped|pays 付 2)/);
  assert.match(got[1], /^Q pays\+/);
});

test('缺汇率：不编造金额', () => {
  const got = steps([store('A', bal(50, { currency: 'XTS' })), card('C')], [sub({ fundingMethodId: 'C' })], { USD: 1 });
  assert.deepEqual(got, ['A pays', 'C pays']);
});

test('已停止、没有下一笔：只列账户', () => {
  assert.deepEqual(steps([card('A')], [sub({ status: 'cancelled', end: '2026-03-01' })]), ['A none']);
});
