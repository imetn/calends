import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { MIGRATIONS } from '../worker/migrations.gen.ts';
import { loadState, putKv, upsert } from '../worker/store.ts';
import type { Env } from '../worker/env.ts';
import {
  FALLBACK_FX,
  billingPeriod,
  cashChargesBetween,
  chargesBetween,
  effectiveStatus,
  isManual,
  manualDue,
  manualDueOf,
  monthlyGross,
  nextCharge,
  priceAt,
  renewalDates,
  runwayFor,
  servedTime,
  subError,
  todayIn,
  totals,
} from './billing.ts';
import { exportSubscriptionsCsv } from './csv.ts';
import { ganttOpenEnd, ganttPaidUntil, yearsTimeline } from './gantt.ts';
import { flatten, setLocale } from './i18n.ts';
import { prepareImport, readImportCsv, readImportTables } from './import-ledger.ts';
import { maskForPublic } from './mask.ts';
import { cashVsAccrual, prepaidValue } from './metrics.ts';
import { deletePayment, manualRenewPreview, renewManual, savePayment } from './phases.ts';
import { validateToolInput } from './tool-schema.ts';
import { prepareSubWrite } from './sub-write.ts';
import { DEFAULT_SETTINGS, type AppState, type PaymentMethod, type Subscription } from './types.ts';
import { buildIcs } from '../worker/ics.ts';
import { buildDaily } from '../worker/notify.ts';
import { get_subscription } from '../worker/ai/read-tools.ts';
import { change_plan, create_subscription, record_payment } from '../worker/ai/subscription-tools.ts';
import { row } from '../worker/ai/tool-views.ts';
import type { ToolCtx } from '../worker/ai/tool-kit.ts';

const messages: Record<string, string> = {};
for (const ns of ['core', 'common', 'notify', 'server', 'mcp', 'detail', 'list', 'editor']) {
  flatten(ns, JSON.parse(readFileSync(new URL(`./locales/en/${ns}.json`, import.meta.url), 'utf8')), messages);
}
setLocale('en', [messages]);

const card: PaymentMethod = { id: 'card-1', name: 'Visa', kind: 'credit', currency: 'USD', balance: 100, balanceAsOf: '2026-01-01' };

const baseState = (subscriptions: Subscription[], methods: PaymentMethod[] = [card]): AppState => ({
  subscriptions,
  methods,
  settings: { ...DEFAULT_SETTINGS, baseCurrency: 'USD', remindDays: 3, monthlyDigest: false },
  fx: FALLBACK_FX,
});

const manualSub = (overrides: Partial<Subscription> = {}): Subscription => ({
  id: 'sub-manual',
  name: 'Cloud VPS',
  category: 'Tools',
  tags: [],
  price: 10,
  currency: 'USD',
  cycle: { unit: 'month', every: 1 },
  start: '2026-01-01',
  status: 'active',
  renewal: 'manual',
  nextDue: '2026-02-01',
  methodId: card.id,
  createdAt: '2026-01-01',
  ...overrides,
});

test('manual renewal emits paid history before due date and never fabricates unpaid charges on or after expiry', () => {
  const s = manualSub();
  const st = baseState([s]);

  // Active before expiry (2026-01-15)
  assert.equal(isManual(s), true);
  assert.equal(manualDueOf(s), '2026-02-01');
  assert.deepEqual(manualDue(s, '2026-01-15'), { date: '2026-02-01', overdueDays: 0, state: 'active' });
  assert.equal(nextCharge(s, '2026-01-15'), '2026-02-01');
  assert.deepEqual(renewalDates(s, '2026-01-15'), { nextCharge: '2026-02-01', serviceExpires: '2026-02-01' });
  assert.equal(billingPeriod(s, '2026-01-15').paidThrough, '2026-01-31');
  assert.ok(monthlyGross(s, '2026-01-15') > 0);
  assert.ok(totals(st, '2026-01-15').mrr > 0);

  // Never fabricates charges on/after 2026-02-01 even far into the future
  assert.deepEqual(
    chargesBetween(s, '2026-01-01', '2026-12-31', '2026-01-15').map((c) => c.date),
    ['2026-01-01'],
  );
  assert.deepEqual(
    cashChargesBetween(s, '2026-01-01', '2026-12-31', '2026-05-01').map((c) => c.date),
    ['2026-01-01'],
  );

  // Wallet runway must NOT deduct phantom future renewals
  const rw = runwayFor(card, st, '2026-01-15');
  assert.ok(rw);
  assert.equal(rw.forecast.length, 0);

  // Exact expiry day (2026-02-01): due today, MRR = 0, still no fabricated charge
  assert.deepEqual(manualDue(s, '2026-02-01'), { date: '2026-02-01', overdueDays: 0, state: 'due' });
  assert.equal(nextCharge(s, '2026-02-01'), '2026-02-01');
  assert.equal(monthlyGross(s, '2026-02-01'), 0);
  assert.equal(totals(st, '2026-02-01').mrr, 0);

  // Overdue (2026-02-11): 10 days overdue, nextCharge undefined, servedTime capped at due date
  assert.equal(effectiveStatus(s, '2026-02-11'), 'active');
  assert.deepEqual(manualDue(s, '2026-02-11'), { date: '2026-02-01', overdueDays: 10, state: 'overdue' });
  assert.equal(nextCharge(s, '2026-02-11'), undefined);
  assert.equal(monthlyGross(s, '2026-02-11'), 0);
  assert.equal(billingPeriod(s, '2026-02-11').paidThrough, '2026-01-31');
  assert.equal(servedTime(s, '2026-02-11').days, 31);
});

test('prepareSubWrite pins nextDue when switching auto to manual and preserves prior history', () => {
  const autoSub = manualSub({ renewal: undefined, nextDue: undefined });
  const refs = baseState([autoSub]);

  // Switch auto -> manual on 2026-06-15 without explicit nextDue: pins 2026-07-01 and preserves Jan-Jun charges
  const switched = prepareSubWrite(autoSub, { ...autoSub, renewal: 'manual' }, '2026-06-15', refs);
  assert.equal(switched.error, undefined);
  assert.equal(switched.sub!.nextDue, '2026-07-01');
  assert.deepEqual(
    chargesBetween(switched.sub!, '2026-01-01', '2026-12-31', '2026-08-01').map((c) => c.date),
    ['2026-01-01', '2026-02-01', '2026-03-01', '2026-04-01', '2026-05-01', '2026-06-01'],
  );

  // Lifetime / postpaid / separate strip manual renewal cleanly
  const asLifetime = prepareSubWrite(undefined, manualSub({ cycle: { unit: 'lifetime', every: 1 }, nextDue: undefined }), '2026-01-10', refs);
  assert.equal(asLifetime.error, undefined);
  assert.equal(asLifetime.sub!.renewal, undefined);

  const asPostpaid = prepareSubWrite(undefined, manualSub({ billing: 'postpaid', nextDue: undefined }), '2026-01-10', refs);
  assert.equal(asPostpaid.error, undefined);
  assert.equal(asPostpaid.sub!.renewal, undefined);

  // Invalid renewal value rejected
  const invalid = manualSub({ renewal: 'invalid' as Subscription['renewal'] });
  assert.ok(subError(invalid));
});

test('renewManual handles same-plan renewal, price change, multi-period, overdue gap vs seamless, and plan/cycle/lifetime switches', () => {
  const s = manualSub({ start: '2026-01-01', nextDue: '2026-02-01', price: 10 });

  // 1. Same plan, early renewal (2026-01-25): materializes Jan 1, appends Jan 25 payment with serviceDate Feb 1, advances nextDue to Mar 1
  const r1 = renewManual(
    s,
    { payDate: '2026-01-25', price: 10, currency: 'USD', cycle: { unit: 'month', every: 1 }, methodId: card.id, renewal: 'manual' },
    '2026-01-25',
  );
  assert.equal(r1.phases, undefined);
  assert.equal(r1.nextDue, '2026-03-01');
  assert.deepEqual(
    r1.payments?.map((p) => ({ date: p.date, amount: p.amount, serviceDate: p.serviceDate })),
    [
      { date: '2026-01-01', amount: 10, serviceDate: undefined },
      { date: '2026-01-25', amount: 10, serviceDate: '2026-02-01' },
    ],
  );
  assert.equal(chargesBetween(r1, '2026-01-01', '2026-12-31', '2026-04-01').length, 2);

  // 2. Same plan with price increase ($10 -> $12) + multi-period (3 months, custom discounted paidAmount $33):
  const r2 = renewManual(
    r1,
    {
      payDate: '2026-03-01',
      price: 12,
      paidAmount: 33,
      periods: 3,
      currency: 'USD',
      cycle: { unit: 'month', every: 1 },
      methodId: card.id,
      renewal: 'manual',
    },
    '2026-03-01',
  );
  assert.equal(r2.phases, undefined);
  assert.equal(r2.price, 12);
  assert.equal(r2.nextDue, '2026-06-01');
  assert.equal(priceAt(r2, '2026-01-01'), 10);
  assert.equal(priceAt(r2, '2026-03-01'), 12);
  assert.equal(r2.payments?.at(-1)?.amount, 33);

  // 3. Overdue renewal WITH GAP (due 2026-06-01, renewed on 2026-07-10 with anchor='payDate'):
  const gapPreview = manualRenewPreview(
    r2,
    { payDate: '2026-07-10', anchor: 'payDate', price: 12, currency: 'USD', cycle: { unit: 'month', every: 1 }, methodId: card.id, renewal: 'manual' },
    '2026-07-10',
  );
  assert.equal(gapPreview.overdue, true);
  assert.equal(gapPreview.hasGap, true);
  assert.equal(gapPreview.gapDays, 39);
  assert.equal(gapPreview.splitsPhase, true);

  const rGap = renewManual(
    r2,
    { payDate: '2026-07-10', anchor: 'payDate', price: 12, currency: 'USD', cycle: { unit: 'month', every: 1 }, methodId: card.id, renewal: 'manual' },
    '2026-07-10',
  );
  assert.equal(rGap.phases?.length, 2);
  assert.equal(rGap.phases![0].end, '2026-05-31');
  assert.equal(rGap.phases![1].start, '2026-07-10');
  assert.equal(rGap.phases![1].nextDue, '2026-08-10');
  assert.equal(rGap.phases![1].renewal, 'manual');
  const served = servedTime(rGap, '2026-07-20');
  assert.equal(served.gaps.length, 1);
  assert.deepEqual(served.gaps[0], { from: '2026-06-01', to: '2026-07-10', days: 39 });

  // 4. Overdue renewal WITHOUT GAP (anchor='due', catching up 2 periods from 2026-06-01):
  const rSeamless = renewManual(
    r2,
    {
      payDate: '2026-07-10',
      anchor: 'due',
      periods: 2,
      price: 12,
      currency: 'USD',
      cycle: { unit: 'month', every: 1 },
      methodId: card.id,
      renewal: 'manual',
    },
    '2026-07-10',
  );
  assert.equal(rSeamless.phases, undefined);
  assert.equal(rSeamless.nextDue, '2026-08-01');
  assert.equal(rSeamless.payments?.at(-1)?.date, '2026-07-10');
  assert.equal(rSeamless.payments?.at(-1)?.serviceDate, '2026-06-01');
  assert.equal(rSeamless.payments?.at(-1)?.amount, 24);
  assert.equal(servedTime(rSeamless, '2026-07-20').gaps.length, 0);

  // 5. Switch cycle (monthly -> yearly) and switch back to auto-renewal:
  const rAutoYearly = renewManual(
    s,
    { payDate: '2026-01-28', price: 99, currency: 'USD', cycle: { unit: 'year', every: 1 }, methodId: card.id, renewal: 'auto' },
    '2026-01-28',
  );
  assert.equal(rAutoYearly.phases?.length, 2);
  assert.equal(rAutoYearly.phases![0].end, '2026-01-31');
  assert.equal(rAutoYearly.phases![1].start, '2026-02-01');
  assert.equal(rAutoYearly.phases![1].renewal, undefined);
  assert.equal(rAutoYearly.phases![1].nextDue, '2027-02-01');
  assert.equal(rAutoYearly.phases![1].payments?.[0]?.date, '2026-01-28');
  assert.equal(rAutoYearly.phases![1].payments?.[0]?.serviceDate, '2026-02-01');
  assert.equal(nextCharge(rAutoYearly, '2026-02-05'), '2027-02-01');

  // 6. Switch to lifetime on renewal:
  const rLifetime = renewManual(
    s,
    { payDate: '2026-02-01', price: 199, currency: 'USD', cycle: { unit: 'lifetime', every: 1 }, methodId: card.id },
    '2026-02-01',
  );
  assert.equal(rLifetime.phases?.length, 2);
  assert.equal(rLifetime.phases![1].cycle.unit, 'lifetime');
  assert.equal(rLifetime.phases![1].renewal, undefined);
  assert.equal(rLifetime.phases![1].nextDue, undefined);
  assert.equal(effectiveStatus(rLifetime, '2026-02-05'), 'lifetime');
});

test('Gantt and maskForPublic handle manual renewal boundaries and history stripping accurately', () => {
  const s = manualSub({ start: '2026-01-01', nextDue: '2026-02-01' });
  assert.equal(ganttOpenEnd(s, '2026-01-15'), '2026-02-01');
  assert.equal(ganttPaidUntil(s, '2026-01-01', '2026-01-15'), '2026-02-01');

  // Expired manual phase clips at paid-through day in yearsTimeline
  const years = yearsTimeline([s], '2026-03-01');
  assert.equal(years.rows[0].bars[0].to, '2026-01-31');
  assert.equal(years.rows[0].bars[0].ongoing, false);

  // maskForPublic keeps renewal and preserves nextDue for manual phases even when history is stripped
  const st = baseState([s]);
  const maskedFull = maskForPublic(st, { untrimmed: true });
  assert.equal(maskedFull.subscriptions[0].renewal, 'manual');
  assert.equal(maskedFull.subscriptions[0].nextDue, '2026-02-01');

  const maskedNoHistory = maskForPublic({
    ...st,
    settings: { ...st.settings, publicPage: { layout: [{ id: 's', type: 'composition' }] } },
  });
  assert.equal(maskedNoHistory.subscriptions[0].renewal, 'manual');
  assert.equal(maskedNoHistory.subscriptions[0].nextDue, '2026-02-01');
  assert.equal(monthlyGross(maskedNoHistory.subscriptions[0], '2026-03-01'), 0);
});

test('Wallos import and Calends CSV preserve manual renewal natively without pausing active subscriptions', () => {
  const source = readImportTables({
    subscriptions: [
      {
        id: 1,
        name: 'Active Manual',
        price: 15,
        cycle: 3,
        frequency: 1,
        currency_id: 1,
        start_date: '2026-01-01',
        next_payment: '2026-02-01',
        inactive: 0,
        auto_renew: 0,
      },
      {
        id: 2,
        name: 'Paused Manual',
        price: 15,
        cycle: 3,
        frequency: 1,
        currency_id: 1,
        start_date: '2026-01-01',
        next_payment: '2026-02-01',
        inactive: 1,
        auto_renew: 0,
      },
    ],
    currencies: [{ id: 1, code: 'USD' }],
  });
  const imported = prepareImport(source, [], '2026-01-15');
  assert.equal(imported.issues.length, 0);
  const [active, paused] = imported.subscriptions;
  assert.equal(active.status, 'active');
  assert.equal(active.renewal, 'manual');
  assert.equal(active.pausedAt, undefined);
  assert.equal(active.nextDue, '2026-02-01');
  assert.equal(active.notes, undefined);

  assert.equal(paused.status, 'paused');
  assert.equal(paused.renewal, 'manual');
  assert.equal(paused.pausedAt, '2026-01-15');

  // Calends CSV round-trip preserves both Renewal and Next Due (even for older start dates)
  const oldManual = manualSub({ name: 'Old Manual', start: '2024-03-01', nextDue: '2026-08-01' });
  const csv = exportSubscriptionsCsv({ subscriptions: [active, oldManual], methods: [] }, '2026-10-01');
  assert.match(csv.split('\n')[0], /,Renewal,Next Due,/);
  const parsed = prepareImport(readImportCsv(csv, [], '2026-06-15'), [], '2026-06-15');
  assert.equal(parsed.subscriptions[0].renewal, 'manual');
  assert.equal(parsed.subscriptions[0].status, 'active');
  assert.equal(parsed.subscriptions[0].nextDue, '2026-02-01');
  assert.equal(parsed.subscriptions[1].renewal, 'manual');
  assert.equal(parsed.subscriptions[1].nextDue, '2026-08-01');

  // Missing Next Due on an older manual subscription defaults to the next boundary of today's active period (NOT start + 1 period)
  const missingDueSource = readImportTables({
    subscriptions: [
      {
        id: 3,
        name: 'Backfilled Manual',
        price: 10,
        cycle: 3,
        frequency: 1,
        currency_id: 1,
        start_date: '2024-03-01',
        next_payment: null,
        inactive: 0,
        auto_renew: 0,
      },
    ],
    currencies: [{ id: 1, code: 'USD' }],
  });
  const backfilled = prepareImport(missingDueSource, [], '2026-06-15');
  assert.equal(backfilled.subscriptions[0].nextDue, '2026-07-01');
});

test('daily reminders fire on remindDays, 1 day before, and once on expiry day — never repeating after expiry', () => {
  const s = manualSub({ start: '2026-01-01', nextDue: '2026-02-10', remindDays: undefined });
  const st = baseState([s]);

  // remindDays = 3:
  assert.equal(buildDaily(st, '2026-02-06'), undefined); // d = 4 -> silent
  const d3 = buildDaily(st, '2026-02-07'); // d = 3 -> fires
  assert.ok(d3);
  assert.match(d3.subject, /manual renewal/i);

  assert.equal(buildDaily(st, '2026-02-08'), undefined); // d = 2 -> silent
  const d1 = buildDaily(st, '2026-02-09'); // d = 1 -> fires
  assert.ok(d1);

  const d0 = buildDaily(st, '2026-02-10'); // d = 0 -> fires once on expiry day with warn tone
  assert.ok(d0);
  assert.match(d0.subject, /today/i);
  assert.equal(d0.sections[0].rows[0].tone, 'warn');

  // Overdue days: ZERO repeated reminders
  assert.equal(buildDaily(st, '2026-02-11'), undefined);
  assert.equal(buildDaily(st, '2026-02-12'), undefined);
  assert.equal(buildDaily(st, '2026-02-17'), undefined);

  // Silenced subscription (remindDays = -1): silent even on expiry day
  const silent = baseState([manualSub({ start: '2026-01-01', nextDue: '2026-02-10', remindDays: -1 })]);
  assert.equal(buildDaily(silent, '2026-02-10'), undefined);
});

test('ICS calendar emits recorded history plus a single manual renewal event without infinite future events', () => {
  // Align today with buildIcs's todayIn(tz) using explicit UTC timezone to avoid midnight flakiness
  const today = todayIn('UTC');
  const year = Number(today.slice(0, 4));
  const nextMonth = `${year}-${String(Math.min(12, Number(today.slice(5, 7)) + 1)).padStart(2, '0')}-15`;
  const dueDate = nextMonth > today ? nextMonth : `${year + 1}-01-15`;
  const live = manualSub({ start: today, nextDue: dueDate });
  const st = baseState([live]);
  st.settings = { ...st.settings, timezone: 'UTC' };
  const ics = buildIcs(st, 'https://calends.example');
  const events = ics.match(/BEGIN:VEVENT/g) ?? [];
  // 1 initial charge event + 1 single manual renewal event (NOT 13 monthly events)
  assert.equal(events.length, 2);
  assert.match(ics, new RegExp(`UID:${live.id}-manual-${dueDate.replace(/-/g, '')}@calends\\.example`));
  assert.match(ics, /manual renewal/i);
});

test('MCP create_subscription and change_plan action=renew support manual renewal with dry_run', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY, name TEXT UNIQUE)');
  for (const m of MIGRATIONS) {
    for (const sql of m.statements) db.exec(sql);
    db.prepare('INSERT INTO d1_migrations (name) VALUES (?)').run(m.name);
  }
  const prepare = (sql: string) => {
    let args: Array<string | number | null> = [];
    const stmt = {
      bind(...values: typeof args) {
        args = values;
        return stmt;
      },
      async first() {
        return db.prepare(sql).get(...args) ?? null;
      },
      async all() {
        return { results: db.prepare(sql).all(...args) };
      },
      async run() {
        db.prepare(sql).run(...args);
        return { success: true };
      },
    };
    return stmt;
  };
  const env = {
    DB: {
      prepare,
      async batch(stmts: Array<ReturnType<typeof prepare>>) {
        const out = [];
        for (const s of stmts) out.push(await s.all().catch(() => s.run()));
        return out;
      },
    },
  } as unknown as Env;
  await putKv(env, 'settings', { ...DEFAULT_SETTINGS, baseCurrency: 'USD' });
  await upsert(env, 'methods', card.id, card);
  await putKv(env, 'fx', FALLBACK_FX);
  const ctx: ToolCtx = { env, today: '2026-01-15' };

  // Create manual subscription via MCP
  const created = (await create_subscription.run(
    {
      name: 'Domain Box',
      price: 12,
      currency: 'USD',
      cycle: { unit: 'month', every: 1 },
      start: '2026-01-01',
      next_due: '2026-02-01',
      renewal: 'manual',
      category: 'Tools',
      method: card.id,
    },
    ctx,
  )) as { after: Subscription };
  assert.equal(created.after.renewal, 'manual');
  assert.equal(created.after.nextDue, '2026-02-01');
  const st1 = await loadState(env);
  const summary = row(st1, created.after, '2026-02-05');
  assert.equal(summary.renewal, 'manual');
  assert.deepEqual(summary.manual_due, { date: '2026-02-01', state: 'overdue', overdue_days: 4 });

  // Dry-run overdue gapped renewal via MCP change_plan action=renew
  const dryCtx: ToolCtx = { env, today: '2026-02-15' };
  const dry = (await change_plan.run(
    {
      subscription: created.after.id,
      action: 'renew',
      at: '2026-02-15',
      plan: { price: 15, currency: 'USD', cycle: { unit: 'month', every: 1 } },
      renew: { anchor: 'payDate', periods: 2, renewal: 'manual' },
      dry_run: true,
    },
    dryCtx,
  )) as { after: Subscription };
  assert.equal((await loadState(env)).subscriptions[0].phases, undefined); // dry_run did NOT mutate state
  assert.equal(dry.after.phases?.length, 2);
  assert.equal(dry.after.phases![0].end, '2026-01-31');
  assert.equal(dry.after.phases![1].start, '2026-02-15');
  assert.equal(dry.after.phases![1].nextDue, '2026-04-15');

  // Commit the renewal
  await change_plan.run(
    {
      subscription: created.after.id,
      action: 'renew',
      at: '2026-02-15',
      plan: { price: 15, currency: 'USD', cycle: { unit: 'month', every: 1 } },
      renew: { anchor: 'payDate', periods: 2, renewal: 'manual' },
    },
    dryCtx,
  );
  const st2 = await loadState(env);
  assert.equal(st2.subscriptions[0].phases?.length, 2);
  assert.equal(st2.subscriptions[0].phases![1].payments?.[0]?.amount, 30);

  // get_subscription exposes per-phase renewal and manual_due
  const detail = (await get_subscription.run({ subscription: created.after.id }, dryCtx)) as {
    renewal?: string;
    phases: Array<{ renewal: string | null; manual_due?: string | null }>;
  };
  assert.equal(detail.renewal, 'manual');
  assert.equal(detail.phases[1].renewal, 'manual');
  assert.equal(detail.phases[1].manual_due, '2026-04-15');

  // Omitting plan on action=renew passes schema validation and defaults to current phase price;
  // plan itself keeps price required for switch/resume/earlier
  validateToolInput(change_plan.inputSchema, {
    subscription: created.after.id,
    action: 'renew',
    at: '2026-04-15',
    renew: { note: 'Same price' },
  });
  assert.throws(() =>
    validateToolInput(change_plan.inputSchema, {
      subscription: created.after.id,
      action: 'switch',
      at: '2026-04-15',
      plan: { note: 'Missing price' },
    }),
  );
  // Changing cycle OR currency in action=renew without providing renew.price is rejected
  await assert.rejects(
    () =>
      change_plan.run(
        {
          subscription: created.after.id,
          action: 'renew',
          at: '2026-04-15',
          renew: { cycle: { unit: 'year', every: 1 } },
        },
        { env, today: '2026-04-15' },
      ),
    /renew\.price/,
  );
  await assert.rejects(
    () =>
      change_plan.run(
        {
          subscription: created.after.id,
          action: 'renew',
          at: '2026-04-15',
          renew: { currency: 'EUR' },
        },
        { env, today: '2026-04-15' },
      ),
    /renew\.price/,
  );
  // MCP record_payment rejects new normal charges on active open manual phases, while allowing refund/adjust/failed
  await assert.rejects(
    () => record_payment.run({ subscription: created.after.id, date: '2026-04-15', amount: 15, kind: 'charge' }, { env, today: '2026-04-15' }),
    /manual renewal/i,
  );
  const refundRes = (await record_payment.run(
    { subscription: created.after.id, date: '2026-03-01', amount: 5, kind: 'refund', dry_run: true },
    { env, today: '2026-04-15' },
  )) as { dry_run: boolean };
  assert.equal(refundRes.dry_run, true);
  // Unsupported settled currency is rejected
  await assert.rejects(
    () =>
      change_plan.run(
        {
          subscription: created.after.id,
          action: 'renew',
          at: '2026-04-15',
          renew: { settled: { amount: 15, currency: 'ZZZ' } },
        },
        { env, today: '2026-04-15' },
      ),
    /ZZZ/,
  );
  db.close();
});

test('editing and deleting manual renewal payments preserve or roll back nextDue accurately', () => {
  // P0-1: editing an overdue anchor='due' renewal keeps serviceDate & nextDue
  const overdueRenewed = renewManual(
    manualSub({ start: '2026-01-01', nextDue: '2026-02-01', price: 10 }),
    { payDate: '2026-02-10', anchor: 'due', price: 10, currency: 'USD', cycle: { unit: 'month', every: 1 }, methodId: card.id, renewal: 'manual' },
    '2026-02-10',
  );
  assert.equal(overdueRenewed.nextDue, '2026-03-01');
  const edited = savePayment(overdueRenewed, '2026-02-10', { date: '2026-02-10', amount: 11, note: 'Updated fee' }, { date: '2026-02-10', index: 0 });
  assert.equal(edited.nextDue, '2026-03-01');
  assert.equal(edited.payments?.at(-1)?.serviceDate, '2026-02-01');
  assert.deepEqual(manualDue(edited, '2026-02-10'), { date: '2026-03-01', overdueDays: 0, state: 'active' });

  // P0-2: deleting an on-time multi-period manual renewal rolls nextDue back cleanly
  const multi = renewManual(
    manualSub({ start: '2026-01-01', nextDue: '2026-02-01', price: 10 }),
    { payDate: '2026-02-01', periods: 3, price: 10, currency: 'USD', cycle: { unit: 'month', every: 1 }, methodId: card.id, renewal: 'manual' },
    '2026-02-01',
  );
  assert.equal(multi.nextDue, '2026-05-01');
  const rolledBack = deletePayment(multi, '2026-02-05', '2026-02-01', 0);
  assert.equal(rolledBack.nextDue, '2026-02-01');
  assert.equal(rolledBack.payments?.length, 1);

  // Deleting an earlier historical payment keeps nextDue at 2026-05-01
  const deletedEarlier = deletePayment(multi, '2026-02-05', '2026-01-01', 0);
  assert.equal(deletedEarlier.nextDue, '2026-05-01');
});

test('accrual, prepaidValue, lead-day switch, bonus guard, public serviceDate, and eligibility checks hold', () => {
  // P1-1: early 3-month manual renewal spreads accrual across Feb-Apr and retains full prepaid value
  const early3 = renewManual(
    manualSub({ start: '2026-01-01', nextDue: '2026-02-01', price: 10 }),
    { payDate: '2026-01-25', periods: 3, price: 10, currency: 'USD', cycle: { unit: 'month', every: 1 }, methodId: card.id, renewal: 'manual' },
    '2026-01-25',
  );
  const pv = prepaidValue(baseState([early3]), '2026-02-15');
  assert.equal(pv.items[0].until, '2026-05-01');
  const cva = cashVsAccrual(baseState([early3]), '2026-04-30', 4, 0);
  const mar = cva.find((m) => m.month === '2026-03');
  const apr = cva.find((m) => m.month === '2026-04');
  assert.ok(mar && mar.accrual > 9, 'March accrual should reflect 3-month manual renewal');
  assert.ok(apr && apr.accrual > 9, 'April accrual should reflect 3-month manual renewal');

  // P1-2: auto->manual switch with chargeLeadDays pins service boundary and billingPeriod honors manualDueOf
  const leadAuto = manualSub({ renewal: undefined, nextDue: undefined, chargeLeadDays: 5 });
  const switched = prepareSubWrite(leadAuto, { ...leadAuto, renewal: 'manual' }, '2026-02-01', baseState([leadAuto]));
  assert.equal(switched.error, undefined);
  assert.equal(switched.sub!.nextDue, '2026-03-01');
  const leadMulti = renewManual(
    switched.sub!,
    { payDate: '2026-02-28', periods: 3, price: 10, currency: 'USD', cycle: { unit: 'month', every: 1 }, methodId: card.id, renewal: 'manual' },
    '2026-02-28',
  );
  assert.equal(billingPeriod(leadMulti, '2026-03-15').paidThrough, '2026-05-31');

  // P1-3: bonus + explicit payments on manual sub never fabricates unrecorded charges after bonus.until
  const withBonus = manualSub({
    payments: [{ date: '2026-01-01', amount: 10 }],
    bonus: { from: '2026-01-15', until: '2026-02-01' },
    nextDue: '2026-02-15',
  });
  assert.deepEqual(
    chargesBetween(withBonus, '2026-01-01', '2026-12-31', '2026-03-01').map((c) => c.date),
    ['2026-01-01'],
  );

  // P1-4: maskForPublic preserves serviceDate on payments
  const masked = maskForPublic(baseState([early3]), { untrimmed: true });
  assert.equal(masked.subscriptions[0].payments?.at(-1)?.serviceDate, '2026-02-01');

  // P1-5 & P1-6: renewManual rejects postpaid/separate/upcoming-phase subs and truncates intro on price change
  assert.throws(() =>
    renewManual(
      manualSub({ renewal: undefined, billing: 'postpaid', nextDue: undefined }),
      { payDate: '2026-02-01', price: 10, currency: 'USD', cycle: { unit: 'month', every: 1 } },
      '2026-02-01',
    ),
  );
  const introSub = manualSub({ intro: { price: 5, until: '2026-04-01' }, price: 10 });
  const renewedIntro = renewManual(
    introSub,
    { payDate: '2026-02-01', price: 12, currency: 'USD', cycle: { unit: 'month', every: 1 }, methodId: card.id, renewal: 'manual' },
    '2026-02-01',
  );
  assert.equal(priceAt(renewedIntro, '2026-03-01'), 12);
});

test('Opus audit regressions: auto<->manual transitions, cycle edits, backfill defaults, deletePayment safety, guardrails and coverage', () => {
  const today = '2026-12-11';

  // P0-1 Path A: auto sub with 1 old payment and stale past nextDue preserves all 24 historical charges on switch to manual
  const staleAuto: Subscription = {
    ...manualSub({
      renewal: undefined,
      start: '2025-01-01',
      nextDue: '2025-02-01',
      payments: [{ date: '2025-01-01', amount: 10 }],
    }),
  };
  const beforeCharges = chargesBetween(staleAuto, '2025-01-01', '2026-12-31', today);
  assert.equal(beforeCharges.length, 24);
  const switchedA = prepareSubWrite(staleAuto, { ...staleAuto, renewal: 'manual' }, today, baseState([staleAuto]));
  assert.equal(switchedA.error, undefined);
  assert.equal(switchedA.sub!.nextDue, '2027-01-01');
  assert.equal(chargesBetween(switchedA.sub!, '2025-01-01', '2027-12-31', today).length, 24);
  assert.ok(monthlyGross(switchedA.sub!, today) > 0);

  // P0-1 Path B: auto sub with NO nextDue and only 1 refund preserves all 24 inferred charges plus the refund
  const refundAuto: Subscription = {
    ...manualSub({
      renewal: undefined,
      start: '2025-01-01',
      nextDue: undefined,
      payments: [{ date: '2025-06-05', amount: -5, kind: 'refund' }],
    }),
  };
  const beforeB = chargesBetween(refundAuto, '2025-01-01', '2026-12-31', today).filter((c) => !c.kind).length;
  const switchedB = prepareSubWrite(refundAuto, { ...refundAuto, renewal: 'manual' }, today, baseState([refundAuto]));
  assert.equal(switchedB.error, undefined);
  assert.equal(switchedB.sub!.nextDue, '2027-01-01');
  const afterB = chargesBetween(switchedB.sub!, '2025-01-01', '2027-12-31', today);
  assert.equal(afterB.filter((c) => !c.kind).length, beforeB);
  assert.equal(afterB.filter((c) => c.kind === 'refund').length, 1);

  // P1-1: overdue/due active manual sub cannot switch directly back to auto without Renew
  const overdueManual = manualSub({ start: '2026-01-01', nextDue: '2026-06-01' });
  const blockedBack = prepareSubWrite(overdueManual, { ...overdueManual, renewal: undefined }, today, baseState([overdueManual]));
  assert.ok(blockedBack.error, 'Direct manual->auto while overdue must be rejected');
  // Non-overdue manual sub CAN switch back to auto cleanly
  const activeManual = manualSub({ start: '2026-01-01', nextDue: '2027-01-01' });
  const okBack = prepareSubWrite(activeManual, { ...activeManual, renewal: undefined }, today, baseState([activeManual]));
  assert.equal(okBack.error, undefined);
  assert.equal(okBack.sub!.renewal, undefined);

  // P1-2: changing cycle or start on a manual sub never rebases explicit nextDue
  const editedCycle = prepareSubWrite(activeManual, { ...activeManual, cycle: { unit: 'year', every: 1 } }, today, baseState([activeManual]));
  assert.equal(editedCycle.error, undefined);
  assert.equal(editedCycle.sub!.nextDue, '2027-01-01');

  // P1-3: newly created backfilled manual sub without nextDue pins to today's active period expiry (not start + 1 cycle)
  const backfilled = prepareSubWrite(undefined, manualSub({ id: 'sub-backfill', start: '2024-03-01', nextDue: undefined }), today, baseState([]));
  assert.equal(backfilled.error, undefined);
  assert.equal(backfilled.sub!.nextDue, '2027-01-01');

  // P1-4: deleting a non-renewal ordinary payment (without serviceDate) never rolls back manual nextDue
  const withNonRenewal = manualSub({
    start: '2026-01-01',
    nextDue: '2026-03-01',
    payments: [
      { date: '2026-01-01', amount: 10 },
      { date: '2026-02-10', amount: 10 }, // no serviceDate -> not a renewManual entry
    ],
  });
  const afterDel = deletePayment(withNonRenewal, '2026-02-15', '2026-02-10', 0);
  assert.equal(afterDel.nextDue, '2026-03-01');

  // P2: manualDueOf extends explicit nextDue falling inside bonus span
  const bonusDue = manualSub({
    start: '2026-01-01',
    nextDue: '2026-02-01',
    bonus: { from: '2026-01-15', until: '2026-03-01' },
  });
  assert.equal(manualDueOf(bonusDue), '2026-03-01');

  // P2: renewManual always writes serviceDate (even when payDate === serviceStart), defaults overdue anchor to 'due',
  // rejects auto-renew and paused subs, preserves bundle on split phase, and preserves ongoing trial status
  const onTime = renewManual(
    manualSub({ start: '2026-01-01', nextDue: '2026-02-01' }),
    { payDate: '2026-02-01', price: 10, currency: 'USD', cycle: { unit: 'month', every: 1 }, methodId: card.id },
    '2026-02-01',
  );
  assert.equal(onTime.payments?.at(-1)?.serviceDate, '2026-02-01');

  const defaultAnchor = manualRenewPreview(
    manualSub({ start: '2026-01-01', nextDue: '2026-02-01' }),
    { payDate: '2026-02-10', price: 10, currency: 'USD', cycle: { unit: 'month', every: 1 }, methodId: card.id },
    '2026-02-10',
  );
  assert.equal(defaultAnchor.anchor, 'due');
  assert.equal(defaultAnchor.hasGap, false);

  assert.throws(() =>
    renewManual(manualSub({ renewal: undefined }), { payDate: '2026-02-01', price: 10, currency: 'USD', cycle: { unit: 'month', every: 1 } }, '2026-02-01'),
  );
  assert.throws(() =>
    renewManual(
      manualSub({ status: 'paused', pausedAt: '2026-01-20' }),
      { payDate: '2026-02-01', price: 10, currency: 'USD', cycle: { unit: 'month', every: 1 } },
      '2026-02-01',
    ),
  );

  const bundledManual = manualSub({ bundle: { parentId: 'parent-1', follow: false }, nextDue: '2026-02-01' });
  const splitBundled = renewManual(
    bundledManual,
    { payDate: '2026-02-01', price: 100, currency: 'USD', cycle: { unit: 'year', every: 1 }, methodId: card.id },
    '2026-02-01',
  );
  assert.deepEqual(splitBundled.phases?.[1].bundle, { parentId: 'parent-1', follow: false });

  // P2: coverage() regression for auto-renew early renewal with serviceDate
  const autoEarly: Subscription = {
    ...manualSub({
      renewal: undefined,
      start: '2026-01-01',
      nextDue: '2026-03-01',
      payments: [
        { date: '2026-01-01', amount: 10 },
        { date: '2026-01-25', amount: 10, serviceDate: '2026-02-01' },
      ],
    }),
  };
  const autoPv = prepaidValue(baseState([autoEarly]), '2026-02-10');
  assert.equal(autoPv.items[0].until, '2026-03-01');

  // Round-2 P1: auto->manual switch NEVER materializes future/projected charges (chargeLeadDays=1, chargeLeadDays=3, explicit future nextDue)
  for (const lead of [1, 3]) {
    const leadSub: Subscription = {
      ...manualSub({ renewal: undefined, start: '2026-01-15', nextDue: undefined, chargeLeadDays: lead }),
    };
    const res = prepareSubWrite(leadSub, { ...leadSub, renewal: 'manual' }, today, baseState([leadSub]));
    assert.equal(res.error, undefined);
    assert.equal(res.sub!.nextDue, '2026-12-15');
    const pays = res.sub!.payments ?? [];
    assert.ok(
      pays.every((p) => p.date <= today && (p.serviceDate ?? p.date) < '2026-12-15'),
      `lead=${lead} must not materialize future or next-cycle charges`,
    );
    assert.equal(nextCharge(res.sub!, today), '2026-12-15');
  }
  const explicitFutureSub: Subscription = {
    ...manualSub({ renewal: undefined, start: '2026-01-01', nextDue: undefined }),
  };
  const resFuture = prepareSubWrite(
    explicitFutureSub,
    { ...explicitFutureSub, renewal: 'manual', nextDue: '2027-06-01' },
    today,
    baseState([explicitFutureSub]),
  );
  assert.equal(resFuture.error, undefined);
  assert.equal(resFuture.sub!.nextDue, '2027-06-01');
  assert.ok(
    (resFuture.sub!.payments ?? []).every((p) => p.date <= today),
    'Explicit future nextDue must not fabricate future payments between today and nextDue',
  );
  assert.equal(nextCharge(resFuture.sub!, today), '2027-06-01');

  // Round-2 P2-2: manualSwitchError cannot be bypassed by editing start simultaneously, and blocks overdue manual -> postpaid
  const bypassStart = prepareSubWrite(overdueManual, { ...overdueManual, start: '2026-01-02', renewal: undefined }, today, baseState([overdueManual]));
  assert.ok(bypassStart.error, 'Simultaneous start edit must not bypass overdue manual->auto guard');
  const bypassPostpaid = prepareSubWrite(overdueManual, { ...overdueManual, renewal: undefined, billing: 'postpaid' }, today, baseState([overdueManual]));
  assert.ok(bypassPostpaid.error, 'Overdue manual->postpaid must be blocked');

  // Round-2 P2-5: changing a manual renewal payment kind to refund/adjust/failed rolls nextDue back
  const changedKind = savePayment(onTime, '2026-02-05', { date: '2026-02-01', amount: 10, kind: 'failed' }, { date: '2026-02-01', index: 0 });
  assert.equal(changedKind.nextDue, '2026-02-01');

  // Round-2 P2-7: CSV export does NOT emit stale nextDue for auto-renew subscriptions
  const autoWithStale = manualSub({ renewal: undefined, start: '2025-01-01', nextDue: '2025-02-01' });
  const csvAuto = exportSubscriptionsCsv({ subscriptions: [autoWithStale], methods: [] }, '2026-10-01');
  assert.doesNotMatch(csvAuto, /2025-02-01/);
});
