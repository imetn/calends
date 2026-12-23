import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { currentPrice, monthlyGross, upcomingPriceChange } from './billing.ts';
import { carRule } from './carpool.ts';
import { flatten, setLocale } from './i18n.ts';
import { formatChangePct, priceChangeDeltaText, priceChangeTooltip } from './price-change.ts';
import { DEFAULT_SETTINGS, type AppState, type Subscription } from './types.ts';

const loadLocale = (loc: 'en' | 'zh-CN') =>
  setLocale(loc, [
    flatten('core', JSON.parse(readFileSync(new URL(`./locales/${loc}/core.json`, import.meta.url), 'utf8'))),
    flatten('list', JSON.parse(readFileSync(new URL(`./locales/${loc}/list.json`, import.meta.url), 'utf8'))),
    flatten('detail', JSON.parse(readFileSync(new URL(`./locales/${loc}/detail.json`, import.meta.url), 'utf8'))),
    flatten('report', JSON.parse(readFileSync(new URL(`./locales/${loc}/report.json`, import.meta.url), 'utf8'))),
  ]);

function sub(overrides: Partial<Subscription>): Subscription {
  return {
    id: 's1',
    name: 'Test Service',
    category: 'Media',
    price: 79,
    currency: 'AUD',
    cycle: { unit: 'year', every: 1 },
    start: '2026-08-25',
    status: 'active',
    ...overrides,
  };
}

test('future priceHistory keeps currentPrice aligned with monthlyGross and reports upcomingPriceChange', () => {
  loadLocale('en');
  const prime = sub({
    name: 'Amazon Prime',
    price: 99,
    priceHistory: [
      { from: '2026-08-25', amount: 79 },
      { from: '2027-08-25', amount: 99 },
    ],
  });

  const today = '2026-12-23';
  assert.equal(currentPrice(prime, today), 79);
  assert.ok(Math.abs(monthlyGross(prime, today) - 79 / 12) < 1e-9);

  const ch = upcomingPriceChange(prime, today);
  assert.ok(ch);
  assert.equal(ch.kind, 'price');
  assert.equal(ch.date, '2027-08-25');
  assert.equal(ch.currentPrice, 79);
  assert.equal(ch.nextPrice, 99);
  assert.equal(ch.direction, 1);
  assert.ok(Math.abs((ch.annualDiff ?? 0) - 20) < 1e-9);
  assert.ok(Math.abs((ch.pct ?? 0) - 20 / 79) < 1e-9);
  assert.equal(formatChangePct(ch.pct!), '25.3%');

  const tip = priceChangeTooltip(ch);
  assert.match(tip, /Current: A\$79\.00\/yr/);
  assert.match(tip, /Renews at: A\$99\.00\/yr/);
  assert.match(tip, /\+25\.3% \(\+A\$20\.00\/yr\)/);

  // On the effective day, the new price is active and no upcoming change remains.
  assert.equal(currentPrice(prime, '2027-08-25'), 99);
  assert.equal(upcomingPriceChange(prime, '2027-08-25'), undefined);
});

test('active intro pricing reports intro price as currentPrice and regular price as upcomingPriceChange', () => {
  loadLocale('en');
  const uber = sub({
    name: 'Uber One',
    price: 96,
    intro: { price: 52.8, until: '2027-08-25' },
  });
  const today = '2026-12-23';
  assert.equal(currentPrice(uber, today), 52.8);
  assert.ok(Math.abs(monthlyGross(uber, today) - 4.4) < 1e-9);

  const ch = upcomingPriceChange(uber, today);
  assert.ok(ch);
  assert.equal(ch.kind, 'intro');
  assert.equal(ch.date, '2027-08-25');
  assert.equal(ch.currentPrice, 52.8);
  assert.equal(ch.nextPrice, 96);
  assert.equal(ch.direction, 1);
  assert.ok(Math.abs((ch.annualDiff ?? 0) - 43.2) < 1e-9);

  // Free intro period avoids divide-by-zero percentage and still reports annual difference.
  const freeIntro = sub({
    price: 15,
    currency: 'USD',
    cycle: { unit: 'month', every: 1 },
    intro: { price: 0, until: '2027-01-25' },
  });
  const freeCh = upcomingPriceChange(freeIntro, today);
  assert.ok(freeCh);
  assert.equal(freeCh.pct, undefined);
  assert.ok(Math.abs((freeCh.annualDiff ?? 0) - 180) < 1e-9);
  assert.equal(priceChangeDeltaText(freeCh), '+$180.00/yr');
});

test('upcomingPhase detects price increases, decreases, and cross-currency switches', () => {
  loadLocale('en');
  const decrease = sub({
    price: 15,
    currency: 'USD',
    cycle: { unit: 'month', every: 1 },
    phases: [
      { start: '2026-01-01', end: '2027-01-01', price: 15, currency: 'USD', cycle: { unit: 'month', every: 1 } },
      { start: '2027-01-01', price: 10, currency: 'USD', cycle: { unit: 'month', every: 1 } },
    ],
  });
  const ch = upcomingPriceChange(decrease, '2026-12-23');
  assert.ok(ch);
  assert.equal(ch.kind, 'phase');
  assert.equal(ch.direction, -1);
  assert.ok(Math.abs((ch.annualDiff ?? 0) - -60) < 1e-9);
  assert.equal(priceChangeDeltaText(ch), '-33.3% (-$60.00/yr)');

  const crossCcy = sub({
    price: 10,
    currency: 'USD',
    cycle: { unit: 'month', every: 1 },
    phases: [
      { start: '2026-01-01', end: '2027-01-01', price: 10, currency: 'USD', cycle: { unit: 'month', every: 1 } },
      { start: '2027-01-01', price: 10, currency: 'EUR', cycle: { unit: 'month', every: 1 } },
    ],
  });
  const ccyCh = upcomingPriceChange(crossCcy, '2026-12-23');
  assert.ok(ccyCh);
  assert.equal(ccyCh.sameCurrency, false);
  assert.equal(ccyCh.direction, 0);
  assert.equal(ccyCh.pct, undefined);
  assert.equal(ccyCh.annualDiff, undefined);
});

test('non-renewing, ended, lifetime, upcoming, and unchanged subscriptions do not report false upcomingPriceChange', () => {
  const today = '2026-12-23';

  // Ending annual plan (last service day 2027-08-24) will not charge on 2027-08-25 even though intro ends that day.
  const ending = sub({
    price: 99,
    intro: { price: 79, until: '2027-08-25' },
    end: '2027-08-24',
  });
  assert.equal(currentPrice(ending, today), 79);
  assert.equal(upcomingPriceChange(ending, today), undefined);

  // Ended subscription uses price effective at end date, not a later priceHistory entry.
  const ended = sub({
    start: '2025-01-01',
    end: '2026-06-01',
    price: 99,
    priceHistory: [
      { from: '2025-01-01', amount: 79 },
      { from: '2026-09-01', amount: 99 },
    ],
  });
  assert.equal(currentPrice(ended, today), 79);
  assert.equal(upcomingPriceChange(ended, today), undefined);

  // Upcoming subscription reports start price and no upcoming change.
  const future = sub({
    start: '2027-02-01',
    price: 99,
    intro: { price: 49, until: '2027-05-01' },
  });
  assert.equal(currentPrice(future, today), 49);
  assert.equal(upcomingPriceChange(future, today), undefined);

  // Plain active subscription has no upcoming change.
  assert.equal(upcomingPriceChange(sub({}), today), undefined);

  // Paused subscription does not show upcoming renewal price changes.
  const paused = sub({
    status: 'paused',
    price: 99,
    priceHistory: [
      { from: '2026-08-25', amount: 79 },
      { from: '2027-08-25', amount: 99 },
    ],
  });
  assert.equal(upcomingPriceChange(paused, today), undefined);

  // Temporary price hike with no scheduled charge inside its window is ignored.
  const unchargedHike = sub({
    start: '2026-08-25',
    cycle: { unit: 'year', every: 1 },
    price: 79,
    priceHistory: [
      { from: '2026-08-25', amount: 79 },
      { from: '2027-01-01', amount: 158 },
      { from: '2027-06-01', amount: 79 },
    ],
  });
  assert.equal(upcomingPriceChange(unchargedHike, today), undefined);
});

test('same-phase price hike before a later upcoming phase and upcoming phase with intro price', () => {
  loadLocale('en');

  // Current $15, Feb hikes to $20, Jun switches to a $30 phase -> upcomingPriceChange reports the earlier Feb $20 hike.
  const both = sub({
    start: '2026-01-01',
    currency: 'USD',
    cycle: { unit: 'month', every: 1 },
    price: 30,
    phases: [
      {
        start: '2026-01-01',
        end: '2027-06-01',
        price: 20,
        currency: 'USD',
        cycle: { unit: 'month', every: 1 },
        priceHistory: [
          { from: '2026-01-01', amount: 15 },
          { from: '2027-02-01', amount: 20 },
        ],
      },
      { start: '2027-06-01', price: 30, currency: 'USD', cycle: { unit: 'month', every: 1 } },
    ],
  });
  const chBoth = upcomingPriceChange(both, '2027-01-10');
  assert.ok(chBoth);
  assert.equal(chBoth.kind, 'price');
  assert.equal(chBoth.date, '2027-02-01');
  assert.equal(chBoth.currentPrice, 15);
  assert.equal(chBoth.nextPrice, 20);

  // Upcoming phase has regular price $30 but starts with $5 intro -> nextPrice and delta reflect $5.
  const phaseIntro = sub({
    start: '2026-01-01',
    currency: 'USD',
    cycle: { unit: 'month', every: 1 },
    price: 30,
    phases: [
      { start: '2026-01-01', end: '2027-06-01', price: 20, currency: 'USD', cycle: { unit: 'month', every: 1 } },
      {
        start: '2027-06-01',
        price: 30,
        currency: 'USD',
        cycle: { unit: 'month', every: 1 },
        intro: { price: 5, until: '2027-09-01' },
      },
    ],
  });
  const chIntro = upcomingPriceChange(phaseIntro, '2027-01-10');
  assert.ok(chIntro);
  assert.equal(chIntro.kind, 'phase');
  assert.equal(chIntro.currentPrice, 20);
  assert.equal(chIntro.nextPrice, 5);
  assert.equal(chIntro.direction, -1);
  assert.ok(Math.abs((chIntro.pct ?? 0) - -0.75) < 1e-9);
});

test('carRule derives default member fee from current phase price, currency, and cycle', () => {
  const baseState: AppState = {
    subscriptions: [],
    payments: [],
    methods: [],
    people: [],
    receivables: [],
    settings: { ...DEFAULT_SETTINGS, baseCurrency: 'USD', collectCurrency: 'USD' },
    fx: { base: 'USD', updatedAt: '2026-12-23', rates: { USD: 1, EUR: 0.9, AUD: 1.5 } },
  };

  // Intro 52.8 / regular 96 / 6 seats -> default fee is 52.8 / 6 = 8.8 (not 96 / 6 = 16).
  const introSub = sub({
    price: 96,
    currency: 'USD',
    cycle: { unit: 'year', every: 1 },
    intro: { price: 52.8, until: '2027-08-25' },
    share: { role: 'owner', seats: 6, members: [] },
  });
  const rIntro = carRule(baseState, introSub, '2026-12-23');
  assert.equal(rIntro.fee, 8.8);
  assert.equal(rIntro.billEvery, 12);

  // Current 20 USD monthly phase, future 30 EUR yearly phase -> default fee uses 20 USD / 4 = 5 USD, billEvery 1.
  const multiPhase = sub({
    price: 30,
    currency: 'EUR',
    cycle: { unit: 'year', every: 1 },
    share: { role: 'owner', seats: 4, members: [] },
    phases: [
      { start: '2026-01-01', end: '2027-06-01', price: 20, currency: 'USD', cycle: { unit: 'month', every: 1 } },
      { start: '2027-06-01', price: 30, currency: 'EUR', cycle: { unit: 'year', every: 1 } },
    ],
  });
  const rPhase = carRule(baseState, multiPhase, '2026-12-23');
  assert.equal(rPhase.fee, 5);
  assert.equal(rPhase.billEvery, 1);
  assert.equal(rPhase.currency, 'USD');
});
