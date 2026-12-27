import * as fxTotals from '../shared/fx-total.ts';
import * as bundle from '../shared/bundle.ts';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { transformSync } from 'oxc-transform-react';
import { extractUiFunction } from './ui-test-source.ts';
import { currentPhase, currentPrice, priceAt } from '../shared/billing.ts';
import * as perks from '../shared/perks.ts';
import * as formatMod from '../shared/format.ts';
import * as paymentChain from '../shared/payment-chain.ts';

const React = { createElement: (type, props, ...children) => ({ type, props: { ...props, children } }), Fragment: 'fragment' };
function component(file, name, deps) {
  deps = { ...fxTotals, ...paymentChain, ...deps };
  const base = file.startsWith('../') ? new URL(file, new URL('../app/src/views/', import.meta.url)) : new URL('../app/src/views/' + file, import.meta.url);
  const code = transformSync(name + '.tsx', extractUiFunction(base, name), {
    lang: 'tsx',
    jsx: { runtime: 'classic' },
    reactCompiler: false,
  }).code.replace(/export /g, '');
  return new Function('React', ...Object.keys(deps), code + ';return ' + name)(React, ...Object.values(deps));
}

test('proxy card price stays in the current phase when a future plan is scheduled', () => {
  const amounts = [];
  const noop = () => null;
  const deps = {
    currentPhase,
    currentPrice,
    useState: (v) => [v, noop],
    todayIn: () => '2026-10-25',
    rows: () => [],
    proxyAhead: noop,
    nextCharge: noop,
    addDays: noop,
    proxyTotals: () => ({
      open: [],
      charged: 0,
      received: 0,
      partial: { charged: fxTotals.emptyTotal(), received: fxTotals.emptyTotal(), diff: fxTotals.emptyTotal() },
    }),
    moneyDecimals: () => 0,
    effectiveStatus: () => 'active',
    isStopped: () => false,
    proxyStatus: () => ['', ''],
    money: (v, c) => {
      amounts.push([v, c]);
      return String(v);
    },
    flow: String,
    cycleLabel: () => '',
    copyParts: String,
    cnDate: String,
    t: String,
    personFor: noop,
    contactText: noop,
  };
  for (const key of ['SubIcon', 'NameLink', 'StatusPill', 'PersonAvatar', 'PayBadge', 'MetricCards', 'Metric', 'OwedOrNet', 'LedgerSheet']) deps[key] = key;
  const ProxyCard = component('Proxy.tsx', 'ProxyCard', deps);
  ProxyCard({
    state: { settings: { baseCurrency: 'CNY' }, methods: [] },
    s: {
      id: 's',
      name: 'Fictional future plan',
      start: '2026-01-01',
      price: 999,
      currency: 'EUR',
      cycle: { unit: 'month', every: 1 },
      proxy: {},
      phases: [
        { start: '2026-01-01', price: 10, currency: 'USD', cycle: { unit: 'month', every: 1 } },
        { start: '2026-12-01', price: 999, currency: 'EUR', cycle: { unit: 'month', every: 1 }, planned: true },
      ],
    },
  });
  assert.deepEqual(amounts, [[10, 'USD']]);
});

test('proxy card metrics share one precision: a cents-only profit keeps the large totals to the cent too', () => {
  const noop = () => null;
  const cny = (v) => fxTotals.amountTotal(v, 'CNY', v);
  const render = (charged, received) => {
    const deps = {
      currentPhase,
      currentPrice,
      useState: (v) => [v, noop],
      todayIn: () => '2026-10-25',
      rows: () => [],
      proxyAhead: noop,
      nextCharge: noop,
      proxyTotals: () => ({ open: [], partial: { charged: cny(charged), received: cny(received), diff: cny(received - charged) } }),
      moneyDecimals: formatMod.moneyDecimals,
      effectiveStatus: () => 'active',
      isStopped: () => false,
      proxyStatus: () => ['', ''],
      money: String,
      flow: String,
      cycleLabel: () => '',
      copyParts: String,
      cnDate: String,
      t: String,
      personFor: noop,
      contactText: noop,
    };
    for (const key of ['SubIcon', 'NameLink', 'StatusPill', 'PersonAvatar', 'PayBadge', 'MetricCards', 'Metric', 'OwedOrNet', 'LedgerSheet']) deps[key] = key;
    const found = [];
    const walk = (n) => {
      if (!n || typeof n !== 'object') return;
      if (n.type === 'Metric') found.push(n.props.value);
      if (n.type === 'OwedOrNet') found.push(n.props.compact);
      (Array.isArray(n) ? n : [].concat(n.props?.children ?? [])).forEach(walk);
    };
    walk(
      component(
        'Proxy.tsx',
        'ProxyCard',
        deps,
      )({
        state: { settings: { baseCurrency: 'CNY' }, methods: [] },
        s: { id: 's', name: 'Fictional', start: '2026-01-01', price: 10, currency: 'CNY', cycle: { unit: 'month', every: 1 }, proxy: {} },
      }),
    );
    return found;
  };
  // 盈亏 −¥15.20 要写到分：已代付、已收也写到分，不再是 −¥3,567 / +¥3,552 配 −¥15.20
  const [charged, received, compact] = render(3567.31, 3552.11);
  assert.match(charged, /3,567\.31/);
  assert.match(received, /3,552\.11/);
  assert.equal(compact, false);
  // 三格都是整数或都过千且没有零头要写时仍然去掉小数
  assert.deepEqual(render(20, 20), ['−¥20', '+¥20', true]);
});

test('card and row badge rules distinguish empty owners, joined members and scheduled starts', () => {
  const SubBadges = component('List.tsx', 'SubBadges', {
    ...bundle,
    ...perks,
    currentPhase: (s) => s,
    effectiveStatus: (s) => s.testStatus ?? 'active',
    isManual: (s) => s.renewal === 'manual',
    manualDue: (s) => s.testManualDue,
    upcomingPhase: (s) => s.testUp,
    linkedBenefits: (s, subs, today) => {
      const kids = bundle.childrenOf(s.id, subs, today);
      const kidIds = new Set(kids.map((k) => k.sub.id));
      const ps = perks.perksOf(s).filter((pk) => !pk.linkedSubId || !kidIds.has(pk.linkedSubId));
      return { kids, perks: ps, count: kids.length + ps.length };
    },
    benefitsTitle: () => '',
    Tag: 'Tag',
    t: String,
    StatusBadges: 'status',
    ProxyBadge: 'proxy',
  });
  const render = (s) => JSON.stringify(SubBadges({ state: {}, s, today: '2026-10-25' }));
  assert.ok(!render({ share: { role: 'owner', members: [] } }).includes('list.badge.share'));
  assert.ok(render({ share: { role: 'owner', members: [{}] } }).includes('list.badge.share'));
  assert.ok(render({ share: { role: 'member' } }).includes('list.badge.joined'));
  assert.ok(render({ proxy: {} }).includes('"type":"proxy"'));
  assert.ok(render({ testStatus: 'upcoming' }).includes('list.status.upcoming'));
  assert.ok(!render({ testStatus: 'upcoming', testUp: {} }).includes('list.status.upcoming'));
});

test('incomplete annual totals keep finite receipt decoration and unavailable percentages', () => {
  const r = { partial: { total: fxTotals.emptyTotal(), bySub: {}, byMonth: {} }, total: NaN, charges: 3, items: [], newSubs: [], ended: [] };
  const Receipt = component('Review.tsx', 'Receipt', {
    copyParts: (v) => v,
    t: String,
    numericDate: formatMod.numericDate,
    Line: 'line',
    ReviewLoss: 'loss',
    location: { host: 'fictional.invalid' },
  });
  const tree = Receipt({
    r,
    year: '2026',
    whose: '',
    ongoing: true,
    m: (v) => (Number.isFinite(v) ? String(v) : '—'),
    hide: false,
    pct: () => '—',
    byMethod: [],
    today: '2026-10-25',
  });
  const nodes = [];
  const walk = (n) => {
    if (!n || typeof n !== 'object') return;
    nodes.push(n);
    for (const child of n.props?.children?.flat(Infinity) ?? []) walk(child);
  };
  walk(tree);
  const bars = nodes.find((n) => n.props?.className === 'rp-bars');
  assert.ok(bars.props.children.flat(Infinity).every((n) => Number.isFinite(n.props.style.width)));
  for (const total of [-100, 0]) {
    const other = Receipt({
      r: { ...r, total },
      year: '2026',
      whose: '',
      ongoing: true,
      m: String,
      hide: false,
      pct: String,
      byMethod: [],
      today: '2026-10-25',
    });
    nodes.length = 0;
    walk(other);
    const code = nodes.find((n) => n.props?.className === 'rp-bars');
    assert.ok(code.props.children.flat(Infinity).every((n) => n.props.style.width >= 1));
  }

  const Review = component('Review.tsx', 'Review', {
    useState: (v) => [v, () => {}],
    useMemo: (fn) => fn(),
    yearReview: () => r,
    totals: () => ({ mrr: NaN, partial: { mrr: fxTotals.emptyTotal() } }),
    cancelSavings: () => ({ items: [] }),
    firstStart: () => '2026-01-01',
    paymentMethodGroups: () => [],
    allCharges: () => [],
    t: String,
    STYLES: () => [],
    ShareSheet: 'share',
    Seg: 'seg',
    Receipt: 'receipt',
    Poster: 'poster',
    Card: 'card',
    Stars: 'stars',
  });
  const shared = Review({ state: { methods: [], settings: { baseCurrency: 'USD' } }, today: '2026-10-25', onClose() {} });
  const poster = shared.props.render('poster', { hide: true, m: String });
  assert.equal(poster.props.pct(10), '—');
});

test('issue #18: a subscription that has not started has no current period or cancel-by date', async () => {
  const { effectiveStatus } = await import('../shared/billing.ts');
  const periodLive = component('Detail.tsx', 'periodLive', { effectiveStatus });
  const sub = { id: 's', name: 'Gift', price: 0, currency: 'AUD', cycle: { n: 1, unit: 'year' }, start: '2026-12-07', end: '2027-12-06', status: 'active' };
  assert.equal(periodLive(sub, '2026-11-19'), false);
  assert.equal(periodLive(sub, '2026-12-07'), true);
  const held = extractUiFunction(new URL('../app/src/views/Detail.tsx', import.meta.url), 'heldTime');
  assert.match(held, /const duration = upcoming\s*\?\s*'—'/);
});

test('issue #18: non-renewing tiles label the stop date as the last day of service', () => {
  const src = readFileSync(new URL('../app/src/views/List.tsx', import.meta.url), 'utf8');
  assert.equal(src.match(/list\.serviceUntil/g)?.length, 2);
});

test('issue #60: PlanPrice renders current active price rather than future priceHistory amount', () => {
  const amounts = [];
  const PlanPrice = component('../components/LtHead.tsx', 'PlanPrice', {
    currentPhase,
    currentPrice,
    yearCost: () => 79,
    perLabel: () => 'yr',
    money: (v, c) => {
      amounts.push([v, c]);
      return `${c} ${v}`;
    },
    t: String,
  });
  PlanPrice({
    state: { settings: { baseCurrency: 'AUD' } },
    today: '2026-12-23',
    s: {
      id: 's1',
      name: 'Prime',
      start: '2026-08-25',
      price: 99,
      currency: 'AUD',
      cycle: { unit: 'year', every: 1 },
      status: 'active',
      priceHistory: [
        { from: '2026-08-25', amount: 79 },
        { from: '2027-08-25', amount: 99 },
      ],
    },
  });
  assert.deepEqual(amounts[0], [79, 'AUD']);
});

test('issue #60: changeSummary compares currentPrice against priceAt(up, up.start) for intro phases', () => {
  const changeSummary = component('List.tsx', 'changeSummary', {
    currentPrice,
    priceAt,
    nearDate: (d) => d,
    perLabel: () => 'mo',
    money: (v, c) => `${c}${v}`,
    priceChangeDeltaText: () => '-75%',
    t: (k, p) => (p?.when ? `${k}:${p.when}` : k),
  });
  // Next phase has regular price $30 but starts with $5 intro -> summary shows $5 (matching -75%), not $30.
  const cur = { id: 's1', name: 'Plan', start: '2026-01-01', price: 20, currency: 'USD', cycle: { unit: 'month', every: 1 }, status: 'active' };
  const up = {
    id: 's1',
    name: 'Plan',
    start: '2027-06-01',
    price: 30,
    currency: 'USD',
    cycle: { unit: 'month', every: 1 },
    intro: { price: 5, until: '2027-09-01' },
    status: 'active',
  };
  const summaryIntro = changeSummary(cur, up, 'active', '2027-01-10', { methods: [] }, { kind: 'phase' });
  assert.ok(summaryIntro.full.includes('USD5/mo'), summaryIntro.full);
  assert.ok(!summaryIntro.full.includes('USD30/mo'), summaryIntro.full);

  // Active intro ($10) moving to next phase whose regular price equals cur.price ($20) still prints USD20/mo.
  const curIntro = { ...cur, intro: { price: 10, until: '2027-06-01' } };
  const upSameNominal = { ...up, price: 20, intro: undefined };
  const summaryNominal = changeSummary(curIntro, upSameNominal, 'active', '2027-01-10', { methods: [] }, { kind: 'phase' });
  assert.ok(summaryNominal.full.includes('USD20/mo'), summaryNominal.full);
});

test('issue #59: icon studio enforces pixel limit and invalidates stale source session', () => {
  const studioSrc = readFileSync(new URL('../app/src/icon-studio.ts', import.meta.url), 'utf8');
  assert.match(studioSrc, /40_000_000/);

  const uploadSrc = readFileSync(new URL('../app/src/views/editor/icon-upload.tsx', import.meta.url), 'utf8');
  assert.match(uploadSrc, /clean === prev\.sourceKey \|\| clean === prev\.appliedValue/);
  assert.match(uploadSrc, /if \(restoredOriginal && cur\)/);

  const walletSrc = readFileSync(new URL('../app/src/views/Wallet.tsx', import.meta.url), 'utf8');
  const compressIdx = walletSrc.indexOf('await compressLogo(blob)');
  const sessionAssignIdx = walletSrc.indexOf("sessionRef.current = { original: { kind: 'blob', blob }");
  assert.ok(compressIdx > 0 && sessionAssignIdx > compressIdx, 'Wallet sessionRef must only be assigned after compressLogo succeeds');

  const convertSrc = readFileSync(new URL('../app/src/views/carpool/ConvertSheet.tsx', import.meta.url), 'utf8');
  assert.match(convertSrc, /money\(perHead, cur\.currency\)/);

  const paymentSrc = readFileSync(new URL('../app/src/views/PaymentSheet.tsx', import.meta.url), 'utf8');
  assert.match(paymentSrc, /setAmount\(String\(priceAt\(p, date\)\)\)/);
  assert.match(paymentSrc, /money\(priceAt\(v, date\), v\.currency\)/);
});
