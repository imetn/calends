import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { transformSync } from 'oxc-transform-react';
import * as billing from '../shared/billing.ts';
import * as bundle from '../shared/bundle.ts';
import * as phases from '../shared/phases.ts';
import * as paymentChain from '../shared/payment-chain.ts';
import { settlementCurrencyOf, toBaseOrNaN } from '../shared/fx.ts';
import { DEFAULT_SETTINGS } from '../shared/types.ts';
import { fileStubs } from './ui-test-file-stubs.ts';

test('compiled new payment initializes settlement without an edit record', () => {
  const source = readFileSync(new URL('../app/src/views/PaymentSheet.tsx', import.meta.url), 'utf8');
  const compiled = transformSync('PaymentSheet.tsx', source, { lang: 'tsx', jsx: { runtime: 'classic' }, reactCompiler: true });
  assert.equal(compiled.fatal, false);
  const code = compiled.code.replace(/^import .*;$/gm, '').replace('export function PaymentSheet', 'function PaymentSheet');
  const initialized = Symbol('settlement initialized');
  let states = 0;
  const PaymentSheet = new Function('_c', 'useState', 'currentPhase', 'priceAt', 'isManual', 'effectiveStatus', code + '; return PaymentSheet;')(
    (n) => Array(n).fill(Symbol.for('react.memo_cache_sentinel')),
    (initial) => {
      if (++states === 6) {
        assert.equal(initial, '');
        throw initialized;
      }
      return [initial, () => {}];
    },
    (s) => s,
    billing.priceAt,
    () => false,
    () => 'active',
  );
  assert.throws(
    () => PaymentSheet({ sub: { price: 10, currency: 'USD', start: '2026-10-01' }, today: '2026-10-25', onClose() {} }),
    (e) => e === initialized,
  );
});

test('compiled payment renders the whole new form including its unused delete callback', () => {
  const source = readFileSync(new URL('../app/src/views/PaymentSheet.tsx', import.meta.url), 'utf8');
  const code = transformSync('PaymentSheet.tsx', source, { lang: 'tsx', jsx: { runtime: 'classic' }, reactCompiler: true })
    .code.replace(/^import .*;$/gm, '')
    .replace('export function PaymentSheet', 'function PaymentSheet');
  const deps = {
    React: { createElement: (type, props, ...children) => ({ type, props, children }) },
    _c: (n) => Array(n).fill(Symbol.for('react.memo_cache_sentinel')),
    useState: (v) => [v, () => {}],
    currentPhase: (s) => s,
    priceAt: billing.priceAt,
    effectiveStatus: () => 'active',
    isManual: () => false,
    chargesBetween: () => [],
    isSeparate: () => false,
    nextChargeHorizon: (_s, d) => d,
    settleBills: () => ({ bills: [], allocated: new Map(), credit: [] }),
    earlyRenewalEffect: () => undefined,
    multiPrepayStart: () => undefined,
    currencyDecimals: () => 2,
    useSubmit: () => [false, () => {}],
    phaseSubs: (s) => [s],
    ...bundle,
    ...paymentChain,
    getState: () => ({ methods: [], settings: { baseCurrency: 'CNY' } }),
    settlementCurrencyOf: () => 'CNY',
    toBaseOrNaN: () => Number.NaN,
    t: String,
    money: String,
  };
  for (const name of [
    'ConfirmButton',
    'Sheet',
    'MoneyInput',
    'NoteInput',
    'Seg',
    'Cell',
    'Group',
    'IconButton',
    'Icon',
    'DatePicker',
    'CurrencySelect',
    'CurrencyTag',
    'Picker',
    'MethodPicker',
    'SourceField',
  ])
    deps[name] = name;
  const PaymentSheet = new Function(...Object.keys({ ...fileStubs, ...deps }), code + ';return PaymentSheet;')(...Object.values({ ...fileStubs, ...deps }));
  assert.doesNotThrow(() => PaymentSheet({ sub: { price: 10, currency: 'USD', start: '2026-10-01' }, today: '2026-10-25', onClose() {} }));
});

test('editing an early payment keeps its owning phase unassigned and saves without changing methodId', async () => {
  const pay = { date: '2026-09-25', amount: 30 };
  const sub = {
    id: 'early-payment',
    name: 'Fictional',
    category: 'tools',
    tags: [],
    status: 'active',
    start: '2026-01-01',
    price: 30,
    currency: 'USD',
    cycle: { unit: 'month', every: 3 },
    phases: [
      { start: '2026-01-01', end: '2026-09-30', price: 10, currency: 'USD', cycle: { unit: 'month', every: 1 }, methodId: 'previous-card' },
      { start: '2026-10-01', price: 30, currency: 'USD', cycle: { unit: 'month', every: 3 }, payments: [pay], nextDue: '2027-01-01' },
    ],
  };
  let saved;
  let closed = false;
  const deps = {
    ...billing,
    ...bundle,
    ...phases,
    ...paymentChain,
    settlementCurrencyOf,
    toBaseOrNaN,
    React: { createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }) },
    _c: (n) => Array(n).fill(Symbol.for('react.memo_cache_sentinel')),
    useState: (v) => [v, () => {}],
    useSubmit: () => [false, (fn) => fn()],
    getState: () => ({ methods: [{ id: 'previous-card', name: 'Fictional card', currency: 'USD' }], settings: DEFAULT_SETTINGS }),
    saveSub: async (s) => {
      saved = s;
    },
    run: (fn) => fn(),
    currencyDecimals: () => 2,
    money: String,
    t: String,
  };
  for (const name of [
    'ConfirmButton',
    'Sheet',
    'MoneyInput',
    'NoteInput',
    'Seg',
    'Cell',
    'Group',
    'IconButton',
    'Icon',
    'DatePicker',
    'CurrencySelect',
    'CurrencyTag',
    'Picker',
    'MethodPicker',
    'SourceField',
  ])
    deps[name] = name;
  const source = readFileSync(new URL('../app/src/views/PaymentSheet.tsx', import.meta.url), 'utf8');
  const compiled = transformSync('PaymentSheet.tsx', source, { lang: 'tsx', jsx: { runtime: 'classic' }, reactCompiler: true });
  assert.equal(compiled.fatal, false);
  const code = compiled.code.replace(/^import .*;$/gm, '').replace('export function PaymentSheet', 'function PaymentSheet');
  const PaymentSheet = new Function(...Object.keys({ ...fileStubs, ...deps }), code + ';return PaymentSheet;')(...Object.values({ ...fileStubs, ...deps }));
  const tree = PaymentSheet({
    sub,
    today: '2026-10-26',
    edit: { pay, index: 0, phase: '2026-10-01' },
    onClose: () => {
      closed = true;
    },
  });
  const all = (node) =>
    Array.isArray(node) ? node.flatMap(all) : node && typeof node === 'object' ? [node, ...all(node.children), ...all(node.props?.foot)] : [];
  const nodes = all(tree);
  assert.equal(nodes.find((n) => n.type === 'MethodPicker').props.value, undefined, 'the form must show Unassigned, not the previous phase card');
  await nodes.find((n) => n.type === 'button' && n.props.className === 'btn primary').props.onClick();
  assert.equal(closed, true);
  assert.equal(saved.phases[0].methodId, 'previous-card');
  assert.equal(saved.phases[1].methodId, undefined);
  assert.equal(saved.phases[1].payments.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(saved.phases[1].payments[0])), { ...pay, currency: 'USD', serviceDate: '2026-10-01' });
  assert.deepEqual(sub.phases[1].payments, [pay], 'input records remain unchanged');
});

test('separate settlement payment preselects the oldest unpaid bills the amount covers and saves without fixed periods', async () => {
  const sub = {
    id: 'separate-fee',
    name: 'Fictional fee',
    category: 'home',
    tags: [],
    status: 'active',
    start: '2026-01-01',
    billingStart: '2026-07-01',
    settlement: 'separate',
    price: 100,
    currency: 'USD',
    cycle: { unit: 'month', every: 1 },
    payments: [{ date: '2026-07-03', amount: 100 }],
  };
  let saved;
  const deps = {
    ...billing,
    ...bundle,
    ...phases,
    ...paymentChain,
    settlementCurrencyOf,
    toBaseOrNaN,
    React: { createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }) },
    _c: (n) => Array(n).fill(Symbol.for('react.memo_cache_sentinel')),
    useState: (v) => [v, () => {}],
    useSubmit: () => [false, (fn) => fn()],
    getState: () => ({ methods: [], settings: DEFAULT_SETTINGS }),
    saveSub: async (s) => {
      saved = s;
    },
    run: (fn) => fn(),
    currencyDecimals: () => 2,
    cnDateAuto: String,
    money: (n) => String(n),
    t: String,
  };
  for (const name of [
    'ConfirmButton',
    'Sheet',
    'MoneyInput',
    'NoteInput',
    'NumInput',
    'Seg',
    'Cell',
    'Group',
    'IconButton',
    'Icon',
    'DatePicker',
    'CurrencySelect',
    'CurrencyTag',
    'Picker',
    'MethodPicker',
    'SourceField',
  ])
    deps[name] = name;
  const source = readFileSync(new URL('../app/src/views/PaymentSheet.tsx', import.meta.url), 'utf8');
  const code = transformSync('PaymentSheet.tsx', source, { lang: 'tsx', jsx: { runtime: 'classic' }, reactCompiler: true })
    .code.replace(/^import .*;$/gm, '')
    .replace('export function PaymentSheet', 'function PaymentSheet');
  const PaymentSheet = new Function(...Object.keys({ ...fileStubs, ...deps }), code + ';return PaymentSheet;')(...Object.values({ ...fileStubs, ...deps }));
  // 8、9、10 月未缴（另列下一期 11 月），金额 100 只够最早的 8 月
  const tree = PaymentSheet({ sub, today: '2026-10-15', onClose() {} });
  const all = (node) =>
    Array.isArray(node) ? node.flatMap(all) : node && typeof node === 'object' ? [node, ...all(node.children), ...all(node.props?.foot)] : [];
  const nodes = all(tree);
  const rows = nodes.filter((n) => n.type === 'label' && String(n.props.className).includes('rv-period'));
  assert.equal(rows.length, 4);
  const checked = rows.map((r) => all(r.children).find((n) => n.type === 'input').props.checked);
  assert.deepEqual(checked, [true, false, false, false]);
  assert.equal(
    nodes.some((n) => n.props?.foot && String(n.props.foot).includes('earlyHint')),
    false,
  );
  await nodes.find((n) => n.type === 'button' && n.props.className === 'btn primary').props.onClick();
  const pay = saved.payments.find((p) => p.date === '2026-10-15');
  assert.equal(pay.periods, undefined);
  assert.equal(saved.nextDue, sub.nextDue);
  assert.deepEqual(
    billing.overdueBills(saved, '2026-10-15').map((c) => c.date),
    ['2026-09-01', '2026-10-01'],
  );
});

/** 能重画的付款弹窗：状态留在 spots 里，改完再调用一次 render 就是下一次渲染 */
function livePaymentSheet(props, methods) {
  const spots = [];
  let cursor = 0;
  const out = { saved: undefined };
  const deps = {
    ...billing,
    ...bundle,
    ...phases,
    ...paymentChain,
    settlementCurrencyOf,
    toBaseOrNaN,
    React: { createElement: (type, p, ...children) => ({ type, props: p ?? {}, children }) },
    _c: (n) => Array(n).fill(Symbol.for('react.memo_cache_sentinel')),
    useState: (v) => {
      const i = cursor++;
      if (!(i in spots)) spots[i] = typeof v === 'function' ? v() : v;
      return [spots[i], (next) => (spots[i] = typeof next === 'function' ? next(spots[i]) : next)];
    },
    useSubmit: () => [false, (fn) => fn()],
    getState: () => ({ methods, subscriptions: [props.sub], settings: DEFAULT_SETTINGS }),
    saveSub: async (s) => {
      out.saved = s;
    },
    run: (fn) => fn(),
    currencyDecimals: () => 2,
    cnDateAuto: String,
    money: String,
    t: (key, vars) => (vars?.count == null ? key : `${key}:${vars.count}`),
  };
  for (const name of 'ConfirmButton Sheet MoneyInput NoteInput Seg Cell Group IconButton Icon DatePicker CurrencySelect CurrencyTag Picker MethodPicker SourceField'.split(
    ' ',
  ))
    deps[name] = name;
  const source = readFileSync(new URL('../app/src/views/PaymentSheet.tsx', import.meta.url), 'utf8');
  const code = transformSync('PaymentSheet.tsx', source, { lang: 'tsx', jsx: { runtime: 'classic' }, reactCompiler: true })
    .code.replace(/^import .*;$/gm, '')
    .replace('export function PaymentSheet', 'function PaymentSheet');
  const all = { ...fileStubs, ...deps };
  const PaymentSheet = new Function(...Object.keys(all), code + ';return PaymentSheet;')(...Object.values(all));
  const flat = (node) =>
    Array.isArray(node) ? node.flatMap(flat) : node && typeof node === 'object' ? [node, ...flat(node.children), ...flat(node.props?.foot)] : [];
  out.nodes = () => {
    cursor = 0;
    return flat(PaymentSheet({ onClose() {}, ...props }));
  };
  out.find = (type) => out.nodes().find((n) => n.type === type);
  out.save = () =>
    out
      .nodes()
      .find((n) => n.type === 'button' && n.props.className === 'btn primary')
      .props.onClick();
  return out;
}
const switchedSub = (extra = {}) => ({
  id: 'switched',
  name: 'Fictional switched',
  category: 'tools',
  tags: [],
  status: 'active',
  start: '2026-01-10',
  price: 10,
  currency: 'USD',
  cycle: { unit: 'month', every: 1 },
  methodId: 'B',
  paymentHistory: [
    { from: '2026-01-10', methodId: 'A' },
    { from: '2026-06-01', methodId: 'B' },
  ],
  ...extra,
});
const cards = ['A', 'B', 'C', 'D'].map((id) => ({ id, name: `Fictional ${id}`, kind: 'debit', currency: 'USD' }));
const routeOn = (s, date) => {
  const pay = s.payments.find((p) => p.date === date);
  return paymentChain.resolveChargeRoute(s, date, pay).methodId;
};

test('补记换卡前的扣款只改日期：支付方式跟着日期走，不记成现在这张卡', async () => {
  const sheet = livePaymentSheet({ sub: switchedSub(), today: '2026-12-20' }, cards);
  assert.equal(sheet.find('MethodPicker').props.value, 'B');
  sheet.find('DatePicker').props.onChange('2026-05-10');
  assert.equal(sheet.find('MethodPicker').props.value, 'A');
  await sheet.save();
  assert.equal(routeOn(sheet.saved, '2026-05-10'), 'A');
  assert.equal(sheet.saved.payments.find((p) => p.date === '2026-05-10').methodId, undefined, '没选过支付方式就不写单笔覆盖');

  // 亲手选过的，改日期后仍然是选的那张
  const picked = livePaymentSheet({ sub: switchedSub(), today: '2026-12-20' }, cards);
  picked.find('MethodPicker').props.onChange('C');
  picked.find('DatePicker').props.onChange('2026-05-10');
  await picked.save();
  assert.equal(routeOn(picked.saved, '2026-05-10'), 'C');
});

test('从旧扣款选「这一段」改卡：改的是那天生效的那次，笔数也只数那次管着的', async () => {
  const pay = { date: '2026-03-10', amount: 10 };
  const sub = switchedSub({ payments: ['2026-01-10', '2026-02-10', '2026-03-10'].map((date) => ({ ...pay, date })) });
  const sheet = livePaymentSheet({ sub, today: '2026-12-20', edit: { pay, index: 0 } }, cards);
  sheet.find('MethodPicker').props.onChange('D');
  const scope = sheet.nodes().find((n) => n.type === 'Seg' && n.props.options.some(([k]) => k === 'phase'));
  assert.equal(scope.props.options.find(([k]) => k === 'phase')[1], 'editor.payment.scopePhase:5');
  scope.props.onChange('phase');
  await sheet.save();
  assert.equal(routeOn(sheet.saved, '2026-03-10'), 'D');
  assert.deepEqual(
    ['2026-02-10', '2026-06-10', '2026-12-10'].map((d) => paymentChain.paymentRouteAt(sheet.saved, d).methodId),
    ['D', 'B', 'B'],
  );
});
