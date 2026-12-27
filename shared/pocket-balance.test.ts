// 钱包余额搬进新建的子余额：搬完之后剩多少、下一笔扣多少、哪天不够都不能变。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runwaysFor, subError } from './billing.ts';
import { resolveDefaultRoute, routeHops } from './payment-chain.ts';
import { savePayment } from './phases.ts';
import { moveBalanceToPocket } from './pocket-balance.ts';
import { DEFAULT_SETTINGS, type AppState, type PaymentMethod, type Subscription } from './types.ts';

const TODAY = '2026-04-10';
const method = (id: string, kind: PaymentMethod['kind'], extra: Partial<PaymentMethod> = {}): PaymentMethod => ({
  id,
  name: id,
  kind,
  currency: 'USD',
  ...extra,
});
const sub = (id: string, price: number, extra: Partial<Subscription>): Subscription => ({
  id,
  name: id,
  category: '工具',
  tags: [],
  price,
  currency: 'USD',
  cycle: { unit: 'month', every: 1 },
  start: '2026-01-15',
  status: 'active',
  ...extra,
});
const ledger = (methods: PaymentMethod[], subscriptions: Subscription[]): AppState => ({
  settings: DEFAULT_SETTINGS,
  subscriptions,
  methods,
  people: [],
  fx: { base: 'USD', date: TODAY, rates: { USD: 1 } },
  fxHistory: {},
});
const view = (st: AppState, id: string) => {
  const r = runwaysFor(st, TODAY).get(id)!;
  return { current: r.current, short: r.shortfall?.date, next: r.forecast.slice(0, 6).map((c) => [c.date, c.sub.id, c.amountInMethod]) };
};
const apply = (st: AppState, edit: ReturnType<typeof moveBalanceToPocket>): AppState => ({
  ...st,
  methods: [...st.methods.filter((m) => !edit.methods.some((x) => x.id === m.id)), ...edit.methods],
  subscriptions: st.subscriptions.map((s) => edit.subscriptions.find((x) => x.id === s.id) ?? s),
});

test('钱包余额搬进零钱后，已扣的、将扣的和不够的日子与搬之前一样', () => {
  const wallet = method('W', 'wechat', { balance: 45, balanceAsOf: '2026-03-01' });
  const direct = sub('direct', 20, { methodId: 'W' });
  const store = sub('store', 5, { start: '2026-01-20', methodId: 'S', fundingMethodId: 'W' });
  const card = sub('card', 9, { methodId: 'C' });
  // 三月那笔单独记成由钱包付，另一笔由钱包和卡合付：都在校准日之后，归属要一起搬
  const once = savePayment(card, TODAY, { date: '2026-03-15', amount: 9, methodId: 'W' }, { date: '2026-03-15', index: 0 });
  const split = savePayment(sub('split', 6, { start: '2026-01-18', methodId: 'C' }), TODAY, {
    date: '2026-04-02',
    amount: 6,
    funding: [
      { methodId: 'W', amount: 2 },
      { methodId: 'C', amount: 4 },
    ],
  });
  const before = ledger([wallet, method('S', 'appstore', { defaultFundingId: 'W' }), method('C', 'debit')], [direct, store, once, split]);
  const pocket = method('P', 'wechat', { parentId: 'W', poolRole: 'stored', balanceShortfallMode: 'whole', balance: 45, balanceAsOf: '2026-03-01' });
  const edit = moveBalanceToPocket(before, pocket, TODAY);
  const after = apply(before, edit);

  assert.deepEqual(view(after, 'P'), view(before, 'W'));
  assert.equal(after.methods.find((m) => m.id === 'W')!.balance, undefined);
  assert.deepEqual(edit.subscriptions.map((s) => s.id).sort(), ['card', 'direct', 'split', 'store']);
  for (const s of after.subscriptions) assert.equal(subError(s, after.subscriptions), undefined, s.id);
  // 校准日之前的扣款仍记在钱包上
  assert.deepEqual(after.subscriptions[0].paymentHistory, [
    { from: '2026-01-15', methodId: 'W' },
    { from: '2026-03-02', methodId: 'W', fundingMethodId: 'P' },
  ]);
  assert.deepEqual(routeHops(resolveDefaultRoute(after.methods, 'W')), ['W', 'P']);
  assert.deepEqual(routeHops(resolveDefaultRoute(after.methods, 'S')), ['S', 'W', 'P']);
});

test('先用钱包余额、不够再走卡的订阅，搬完仍是这个顺序', () => {
  const wallet = method('W', 'paypal', { balance: 25, balanceAsOf: '2026-04-01', defaultFundingId: 'C' });
  const both = sub('both', 20, { methodId: 'W', fundingMethodId: 'C' });
  const other = sub('other', 7, { methodId: 'W', fundingMethodId: 'D' });
  const before = ledger([wallet, method('C', 'debit', { balance: 100, balanceAsOf: '2026-04-01' }), method('D', 'debit')], [both]);
  const pocket = method('P', 'paypal', { parentId: 'W', poolRole: 'stored', balance: 25, balanceAsOf: '2026-04-01', defaultFundingId: 'C' });
  const after = apply(before, moveBalanceToPocket(before, pocket, TODAY));
  assert.deepEqual(view(after, 'P'), view(before, 'W'));
  assert.deepEqual(view(after, 'C'), view(before, 'C'));
  // 明确走另一张卡的订阅，新余额接不上那张卡，路径不动
  assert.deepEqual(moveBalanceToPocket({ ...before, subscriptions: [other] }, pocket, TODAY).subscriptions, []);
});

test('钱包没有余额可搬时只新建这一项', () => {
  const st = ledger([method('W', 'wechat')], [sub('s', 20, { methodId: 'W' })]);
  const pocket = method('P', 'wechat', { parentId: 'W', poolRole: 'stored', balance: 5, balanceAsOf: TODAY });
  assert.deepEqual(moveBalanceToPocket(st, pocket, TODAY), { methods: [pocket], subscriptions: [] });
});
