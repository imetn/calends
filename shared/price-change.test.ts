import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { currentPrice, monthlyGross, upcomingPriceChange } from './billing.ts';
import { carRule } from './carpool.ts';
import { flatten, setLocale } from './i18n.ts';
import { formatChangePct, priceChangeDeltaText, priceChangePctText, priceChangeTooltip } from './price-change.ts';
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

  // Upcoming phase has regular price $30 but starts with $5 intro for 3 months ->
  // nextPrice reflects $5 while the 12-month impact reflects 3*$5 + 9*$30 = $285 vs $240 (+$45/yr, +18.75%).
  const phaseIntro = sub({
    start: '2026-01-01',
    currency: 'USD',
    cycle: { unit: 'month', every: 1 },
    price: 30,
    phases: [
      { start: '2026-01-01', end: '2027-05-31', price: 20, currency: 'USD', cycle: { unit: 'month', every: 1 } },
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
  assert.equal(chIntro.direction, 1);
  assert.ok(Math.abs((chIntro.annualDiff ?? 0) - 45) < 1e-9);
  assert.ok(Math.abs((chIntro.pct ?? 0) - 45 / 240) < 1e-9);

  // Full-year $5 intro on the upcoming phase keeps -75% (-$180/yr).
  const phaseYearIntro = sub({
    start: '2026-01-01',
    currency: 'USD',
    cycle: { unit: 'month', every: 1 },
    price: 30,
    phases: [
      { start: '2026-01-01', end: '2027-05-31', price: 20, currency: 'USD', cycle: { unit: 'month', every: 1 } },
      {
        start: '2027-06-01',
        price: 30,
        currency: 'USD',
        cycle: { unit: 'month', every: 1 },
        intro: { price: 5, until: '2028-06-01' },
      },
    ],
  });
  const chYearIntro = upcomingPriceChange(phaseYearIntro, '2027-01-10');
  assert.ok(chYearIntro);
  assert.equal(chYearIntro.direction, -1);
  assert.ok(Math.abs((chYearIntro.annualDiff ?? 0) - -180) < 1e-9);
  assert.ok(Math.abs((chYearIntro.pct ?? 0) - -0.75) < 1e-9);
});

test('multiple scheduled price changes within the next 12 months compute actual 12-month annualDiff (issue #60)', () => {
  loadLocale('en');
  const today = '2026-12-23';

  // Car insurance: A$139.33/mo currently, A$145.12 first renewal instalment, A$145.08 for remaining 11 instalments.
  // Actual 12-month total = 145.12 + 11 * 145.08 = 1741.00; baseline = 12 * 139.33 = 1671.96; diff = +69.04.
  const carInsurance = sub({
    name: 'Car Insurance',
    start: '2026-01-15',
    currency: 'AUD',
    cycle: { unit: 'month', every: 1 },
    price: 145.08,
    priceHistory: [
      { from: '2026-01-15', amount: 139.33 },
      { from: '2027-01-15', amount: 145.12 },
      { from: '2027-02-15', amount: 145.08 },
    ],
  });
  const chCar = upcomingPriceChange(carInsurance, today);
  assert.ok(chCar);
  assert.equal(chCar.kind, 'price');
  assert.equal(chCar.date, '2027-01-15');
  assert.equal(chCar.currentPrice, 139.33);
  assert.equal(chCar.nextPrice, 145.12);
  assert.equal(chCar.direction, 1);
  assert.ok(Math.abs((chCar.annualDiff ?? 0) - 69.04) < 1e-9, `expected 69.04, got ${chCar.annualDiff}`);
  assert.ok(Math.abs((chCar.pct ?? 0) - 69.04 / (139.33 * 12)) < 1e-9);
  const tip = priceChangeTooltip(chCar);
  assert.match(tip, /Current: A\$139\.33\/mo/);
  assert.match(tip, /Renews at: A\$145\.12\/mo/);
  assert.match(tip, /\+4\.1% \(\+A\$69\.04\/yr\)/);

  // Price effective dates set slightly before billing dates still sum exact scheduled instalments (1 x 145.12 + 11 x 145.08).
  const earlyEffective = sub({
    start: '2026-01-15',
    currency: 'AUD',
    cycle: { unit: 'month', every: 1 },
    price: 145.08,
    priceHistory: [
      { from: '2026-01-15', amount: 139.33 },
      { from: '2027-01-01', amount: 145.12 },
      { from: '2027-02-01', amount: 145.08 },
    ],
  });
  const chEarly = upcomingPriceChange(earlyEffective, today);
  assert.ok(chEarly);
  assert.ok(Math.abs((chEarly.annualDiff ?? 0) - 69.04) < 1e-9);

  // Seamless multi-phase schedule within 12 months: Feb-May $20 (4 mo) + Jun-Jan $30 (8 mo) = $320 vs $180 -> +$140/yr.
  const multiPhase = sub({
    start: '2026-01-01',
    currency: 'USD',
    cycle: { unit: 'month', every: 1 },
    price: 30,
    phases: [
      {
        start: '2026-01-01',
        end: '2027-05-31',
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
  const chMulti = upcomingPriceChange(multiPhase, '2027-01-10');
  assert.ok(chMulti);
  assert.equal(chMulti.nextPrice, 20);
  assert.ok(Math.abs((chMulti.annualDiff ?? 0) - 140) < 1e-9);
  assert.ok(Math.abs((chMulti.pct ?? 0) - 140 / 180) < 1e-9);

  // Mid-year cycle switch from monthly to annual prorates the annual charge to the remaining 9 months: 3*$12 + 9/12*$120 = $126 vs $120 -> +$6/yr.
  const cycleSwitch = sub({
    start: '2026-02-01',
    currency: 'USD',
    cycle: { unit: 'month', every: 1 },
    price: 120,
    phases: [
      {
        start: '2026-02-01',
        end: '2027-04-30',
        price: 12,
        currency: 'USD',
        cycle: { unit: 'month', every: 1 },
        priceHistory: [
          { from: '2026-02-01', amount: 10 },
          { from: '2027-02-01', amount: 12 },
        ],
      },
      { start: '2027-05-01', price: 120, currency: 'USD', cycle: { unit: 'year', every: 1 } },
    ],
  });
  const chSwitch = upcomingPriceChange(cycleSwitch, '2027-01-10');
  assert.ok(chSwitch);
  assert.ok(Math.abs((chSwitch.annualDiff ?? 0) - 6) < 1e-9);

  // Postpaid monthly schedule with multiple price changes uses service dates.
  const postpaid = sub({
    start: '2026-01-15',
    currency: 'AUD',
    cycle: { unit: 'month', every: 1 },
    billing: 'postpaid',
    price: 145.08,
    priceHistory: [
      { from: '2026-01-15', amount: 139.33 },
      { from: '2027-01-15', amount: 145.12 },
      { from: '2027-02-15', amount: 145.08 },
    ],
  });
  const chPost = upcomingPriceChange(postpaid, today);
  assert.ok(chPost);
  assert.ok(Math.abs((chPost.annualDiff ?? 0) - 69.04) < 1e-9);

  // Weekly subscription with first-week surcharge: exact annualized rate + $3 surcharge.
  const weekly = sub({
    start: '2026-01-02',
    currency: 'USD',
    cycle: { unit: 'week', every: 1 },
    price: 12,
    priceHistory: [
      { from: '2026-01-02', amount: 10 },
      { from: '2027-01-01', amount: 15 },
      { from: '2027-01-08', amount: 12 },
    ],
  });
  const chWeekly = upcomingPriceChange(weekly, today);
  assert.ok(chWeekly);
  const expectedWeeklyDiff = (12 * 365.25) / 7 + 3 - (10 * 365.25) / 7;
  assert.ok(Math.abs((chWeekly.annualDiff ?? 0) - expectedWeeklyDiff) < 1e-9);

  // Ending before 12 months completes falls back to annualized first price instead of undercounting as fake savings.
  const endingSoon = sub({
    start: '2026-01-15',
    end: '2027-05-15',
    currency: 'AUD',
    cycle: { unit: 'month', every: 1 },
    price: 145.08,
    priceHistory: [
      { from: '2026-01-15', amount: 139.33 },
      { from: '2027-01-15', amount: 145.12 },
      { from: '2027-02-15', amount: 145.08 },
    ],
  });
  const chEnding = upcomingPriceChange(endingSoon, today);
  assert.ok(chEnding);
  assert.equal(chEnding.direction, 1);
  assert.ok(Math.abs((chEnding.annualDiff ?? 0) - (145.12 - 139.33) * 12) < 1e-9);

  // A 12-month policy ending on the exact last day of the renewal year still computes the exact 12-month impact.
  const exactYearPolicy = sub({
    start: '2026-01-15',
    end: '2028-01-14',
    currency: 'AUD',
    cycle: { unit: 'month', every: 1 },
    price: 145.08,
    priceHistory: [
      { from: '2026-01-15', amount: 139.33 },
      { from: '2027-01-15', amount: 145.12 },
      { from: '2027-02-15', amount: 145.08 },
    ],
  });
  const chPolicy = upcomingPriceChange(exactYearPolicy, today);
  assert.ok(chPolicy);
  assert.ok(Math.abs((chPolicy.annualDiff ?? 0) - 69.04) < 1e-9);

  // Later phase inside 12 months switching to another currency falls back cleanly to single-rate annualization.
  const laterCrossCcy = sub({
    start: '2026-01-01',
    currency: 'EUR',
    cycle: { unit: 'month', every: 1 },
    price: 15,
    phases: [
      {
        start: '2026-01-01',
        end: '2027-05-31',
        price: 12,
        currency: 'USD',
        cycle: { unit: 'month', every: 1 },
        priceHistory: [
          { from: '2026-01-01', amount: 10 },
          { from: '2027-02-01', amount: 12 },
        ],
      },
      { start: '2027-06-01', price: 15, currency: 'EUR', cycle: { unit: 'month', every: 1 } },
    ],
  });
  const chLaterCcy = upcomingPriceChange(laterCrossCcy, '2027-01-10');
  assert.ok(chLaterCcy);
  assert.ok(Math.abs((chLaterCcy.annualDiff ?? 0) - 24) < 1e-9);

  // Mid-period seamless phase switch (postpaid prorated and prepaid annual->monthly) falls back instead of miscounting covered days.
  const midPostpaid = sub({
    start: '2026-01-01',
    currency: 'USD',
    cycle: { unit: 'month', every: 1 },
    price: 20,
    phases: [
      {
        start: '2026-01-01',
        end: '2027-04-15',
        price: 12,
        currency: 'USD',
        cycle: { unit: 'month', every: 1 },
        billing: 'postpaid',
        priceHistory: [
          { from: '2026-01-01', amount: 10 },
          { from: '2027-02-01', amount: 12 },
        ],
      },
      { start: '2027-04-16', price: 20, currency: 'USD', cycle: { unit: 'month', every: 1 } },
    ],
  });
  const chMidPost = upcomingPriceChange(midPostpaid, '2027-01-10');
  assert.ok(chMidPost);
  assert.ok(Math.abs((chMidPost.annualDiff ?? 0) - 24) < 1e-9);

  // Mid-period prepaid quarterly phase ending after 1 month into monthly phase falls back instead of consuming 3 months of covered days.
  const midQuarterlyToMonthly = sub({
    start: '2026-01-01',
    currency: 'USD',
    cycle: { unit: 'month', every: 1 },
    price: 30,
    phases: [
      {
        start: '2026-01-01',
        end: '2027-01-31',
        price: 36,
        currency: 'USD',
        cycle: { unit: 'month', every: 3 },
        priceHistory: [
          { from: '2026-01-01', amount: 30 },
          { from: '2027-01-01', amount: 36 },
        ],
      },
      { start: '2027-02-01', price: 30, currency: 'USD', cycle: { unit: 'month', every: 1 } },
    ],
  });
  const chMidQtr = upcomingPriceChange(midQuarterlyToMonthly, today);
  assert.ok(chMidQtr);
  assert.ok(Math.abs((chMidQtr.annualDiff ?? 0) - 24) < 1e-9);

  // Manual renewal phase followed by a longer auto-renew phase falls back instead of letting the annual charge absorb unprojected manual months.
  const manualThenAnnual = sub({
    start: '2026-01-01',
    currency: 'USD',
    cycle: { unit: 'year', every: 1 },
    price: 120,
    phases: [
      {
        start: '2026-01-01',
        end: '2027-05-31',
        price: 12,
        currency: 'USD',
        cycle: { unit: 'month', every: 1 },
        renewal: 'manual',
        nextDue: '2027-04-01',
        priceHistory: [
          { from: '2026-01-01', amount: 10 },
          { from: '2027-02-01', amount: 12 },
        ],
      },
      { start: '2027-06-01', price: 120, currency: 'USD', cycle: { unit: 'year', every: 1 } },
    ],
  });
  const chManual = upcomingPriceChange(manualThenAnnual, '2027-01-10');
  assert.ok(chManual);
  assert.ok(Math.abs((chManual.annualDiff ?? 0) - 24) < 1e-9);

  // Scheduled prepaid pause inside the 12-month window falls back instead of letting a later annual phase absorb paused months.
  const pausedThenAnnual = sub({
    start: '2026-01-01',
    currency: 'USD',
    cycle: { unit: 'year', every: 1 },
    price: 120,
    pauses: [{ from: '2027-03-01', to: '2027-05-01' }],
    phases: [
      {
        start: '2026-01-01',
        end: '2027-05-31',
        price: 12,
        currency: 'USD',
        cycle: { unit: 'month', every: 1 },
        priceHistory: [
          { from: '2026-01-01', amount: 10 },
          { from: '2027-02-01', amount: 12 },
        ],
      },
      { start: '2027-06-01', price: 120, currency: 'USD', cycle: { unit: 'year', every: 1 } },
    ],
  });
  const chPaused = upcomingPriceChange(pausedThenAnnual, '2027-01-10');
  assert.ok(chPaused);
  assert.ok(Math.abs((chPaused.annualDiff ?? 0) - 24) < 1e-9);

  // Separate settlement with a partially prepaid future bill does not double-count that month in covered days.
  const separatePartial = sub({
    start: '2026-01-15',
    currency: 'AUD',
    cycle: { unit: 'month', every: 1 },
    settlement: 'separate',
    settledBefore: '2026-12-15',
    price: 145.08,
    priceHistory: [
      { from: '2026-01-15', amount: 139.33 },
      { from: '2027-01-15', amount: 145.12 },
      { from: '2027-02-15', amount: 145.08 },
    ],
    payments: [{ date: '2026-12-20', amount: 200 }],
  });
  const chSeparate = upcomingPriceChange(separatePartial, today);
  assert.ok(chSeparate);
  assert.ok(Math.abs((chSeparate.annualDiff ?? 0) - 69.04) < 1e-9);

  // Prepaid pauses or bonus periods inside the 12-month window fall back instead of distorting coverage.
  const withBonus = sub({
    start: '2026-01-15',
    currency: 'AUD',
    cycle: { unit: 'month', every: 1 },
    price: 145.08,
    bonus: { from: '2027-03-01', until: '2027-03-12' },
    priceHistory: [
      { from: '2026-01-15', amount: 139.33 },
      { from: '2027-01-15', amount: 145.12 },
      { from: '2027-02-15', amount: 145.08 },
    ],
  });
  const chBonus = upcomingPriceChange(withBonus, today);
  assert.ok(chBonus);
  assert.ok(Math.abs((chBonus.annualDiff ?? 0) - (145.12 - 139.33) * 12) < 1e-9);

  // Confirmed same-phase price hike does not absorb a tentative planned: true future phase.
  const confirmedPlusPlanned = sub({
    start: '2026-01-01',
    currency: 'USD',
    cycle: { unit: 'month', every: 1 },
    price: 30,
    phases: [
      {
        start: '2026-01-01',
        end: '2027-05-31',
        price: 12,
        currency: 'USD',
        cycle: { unit: 'month', every: 1 },
        priceHistory: [
          { from: '2026-01-01', amount: 10 },
          { from: '2027-02-01', amount: 12 },
        ],
      },
      { start: '2027-06-01', price: 30, currency: 'USD', cycle: { unit: 'month', every: 1 }, planned: true },
    ],
  });
  const chPlanned = upcomingPriceChange(confirmedPlusPlanned, '2027-01-10');
  assert.ok(chPlanned);
  assert.equal(chPlanned.planned, undefined);
  assert.ok(Math.abs((chPlanned.annualDiff ?? 0) - 24) < 1e-9);

  // Postpaid with chargeLeadDays > 0 detects real changes on service dates and ignores uncharged spikes.
  const postpaidLead = sub({
    start: '2026-01-15',
    currency: 'AUD',
    cycle: { unit: 'month', every: 1 },
    billing: 'postpaid',
    chargeLeadDays: 5,
    price: 145.08,
    priceHistory: [
      { from: '2026-01-15', amount: 139.33 },
      { from: '2027-01-15', amount: 145.12 },
      { from: '2027-02-05', amount: 145.08 },
    ],
  });
  const chPostLead = upcomingPriceChange(postpaidLead, today);
  assert.ok(chPostLead);
  assert.equal(chPostLead.date, '2027-01-15');
  assert.equal(chPostLead.nextPrice, 145.12);
  assert.ok(Math.abs((chPostLead.annualDiff ?? 0) - 69.04) < 1e-9);

  const postpaidUnchargedSpike = sub({
    start: '2026-01-15',
    currency: 'AUD',
    cycle: { unit: 'month', every: 1 },
    billing: 'postpaid',
    chargeLeadDays: 5,
    price: 139.33,
    priceHistory: [
      { from: '2026-01-15', amount: 139.33 },
      { from: '2027-01-08', amount: 200 },
      { from: '2027-01-12', amount: 139.33 },
    ],
  });
  assert.equal(upcomingPriceChange(postpaidUnchargedSpike, today), undefined);

  // Month-end clamping across a leap year (Jan 31 / Feb 28 / Feb 29) still sums exactly 12 monthly instalments.
  const monthEndLeap = sub({
    start: '2026-01-31',
    currency: 'AUD',
    cycle: { unit: 'month', every: 1 },
    price: 145.08,
    priceHistory: [
      { from: '2026-01-31', amount: 139.33 },
      { from: '2027-02-28', amount: 145.12 },
      { from: '2027-03-31', amount: 145.08 },
    ],
  });
  const chLeap = upcomingPriceChange(monthEndLeap, today);
  assert.ok(chLeap);
  assert.ok(Math.abs((chLeap.annualDiff ?? 0) - 69.04) < 1e-9);

  // Daily cycle in a non-leap year tops up the 0.25-day leap remainder cleanly from the 12-month boundary charge.
  const daily = sub({
    start: '2026-01-01',
    currency: 'USD',
    cycle: { unit: 'day', every: 1 },
    price: 2,
    priceHistory: [
      { from: '2026-01-01', amount: 1 },
      { from: '2027-01-01', amount: 3 },
      { from: '2027-01-02', amount: 2 },
    ],
  });
  const chDaily = upcomingPriceChange(daily, today);
  assert.ok(chDaily);
  assert.ok(Math.abs((chDaily.annualDiff ?? 0) - (2 * 365.25 + 1 - 1 * 365.25)) < 1e-9);

  // Canceling multi-step changes (net annualDiff = 0) and sub-0.05% changes never render (-0%) or (+0%).
  const netZero = sub({
    start: '2026-01-15',
    currency: 'USD',
    cycle: { unit: 'month', every: 1 },
    price: 10,
    priceHistory: [
      { from: '2026-01-15', amount: 10 },
      { from: '2027-01-15', amount: 15 },
      { from: '2027-02-15', amount: 5 },
      { from: '2027-03-15', amount: 10 },
    ],
  });
  const chZero = upcomingPriceChange(netZero, today);
  assert.ok(chZero);
  assert.equal(chZero.annualDiff, 0);
  assert.equal(chZero.direction, 0);
  assert.equal(priceChangePctText(chZero), undefined);
  assert.equal(priceChangeDeltaText(chZero), undefined);

  const tinyPct = sub({
    start: '2026-01-15',
    currency: 'USD',
    cycle: { unit: 'year', every: 1 },
    price: 1000.4,
    priceHistory: [
      { from: '2026-01-15', amount: 1000 },
      { from: '2027-01-15', amount: 1000.4 },
    ],
  });
  const chTiny = upcomingPriceChange(tinyPct, today);
  assert.ok(chTiny);
  assert.equal(priceChangePctText(chTiny), undefined);
  assert.equal(priceChangeDeltaText(chTiny), '+$0.40/yr');

  // Extreme future dates near 9999-12-31 stay bounded and fall back cleanly.
  const farFuture = sub({
    start: '9997-01-15',
    currency: 'USD',
    cycle: { unit: 'month', every: 1 },
    price: 20,
    priceHistory: [
      { from: '9997-01-15', amount: 10 },
      { from: '9998-06-15', amount: 15 },
      { from: '9998-07-15', amount: 20 },
    ],
  });
  const chFar = upcomingPriceChange(farFuture, '9997-12-23');
  assert.ok(chFar);
  assert.ok(Math.abs((chFar.annualDiff ?? 0) - 60) < 1e-9);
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
