import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  FALLBACK_FX,
  billingPeriod,
  cashChargesBetween,
  chargesBetween,
  overdueBills,
  settleBills,
  subError,
  trackingStart,
  todayIn,
  addDays,
  addMonths,
  lastCharge,
  nextCharge,
  nonrenewalDate,
  renewalDates,
} from './billing.ts';
import { prepareSubWrite } from './sub-write.ts';
import { cashVsAccrual, prepaidValue } from './metrics.ts';
import { spendPiecesBetween, yearDays, yearOutlook } from './scope-report.ts';
import { netCost } from './transfers.ts';
import { deletePayment, savePayment } from './phases.ts';
import { applyStopForm, stopForm } from './stop-form.ts';
import { DEFAULT_SETTINGS, type Payment, type Subscription } from './types.ts';

// 虚构的物业费：每月 1 日出账单，2026-01 起降价；记账从 2025-06 开始，之前的视为已缴
const fee = (payments: Payment[] = [], extra: Partial<Subscription> = {}): Subscription => ({
  id: 'fee',
  name: 'Fictional property fee',
  category: 'Home',
  tags: [],
  price: 400,
  currency: 'CNY',
  cycle: { unit: 'month', every: 1 },
  start: '2025-01-01',
  settledBefore: '2025-06-01',
  priceHistory: [
    { from: '2025-01-01', amount: 500 },
    { from: '2026-01-01', amount: 400 },
  ],
  status: 'active',
  settlement: 'separate',
  payments,
  ...extra,
});
const TODAY = '2026-02-15';
const sum = (cs: { amount: number }[]) => Math.round(cs.reduce((a, c) => a + c.amount, 0) * 100) / 100;

test('合并缴：一笔结清多期，按账单日各记一份，缴费日记在 paidOn', () => {
  const s = fee([{ date: '2025-07-26', amount: 1500, periods: ['2025-06-01', '2025-07-01', '2025-08-01'] }]);
  const cs = chargesBetween(s, '2025-06-01', '2025-08-31', TODAY);
  assert.deepEqual(
    cs.map((c) => [c.date, c.amount, c.paidOn, c.projected]),
    [
      ['2025-06-01', 500, '2025-07-26', false],
      ['2025-07-01', 500, '2025-07-26', false],
      ['2025-08-01', 500, '2025-07-26', false],
    ],
  );
  // 现金口径只有一笔，记在缴费日
  assert.deepEqual(
    cashChargesBetween(s, '2025-06-01', '2025-08-31', TODAY).map((c) => [c.date, c.amount]),
    [['2025-07-26', 1500]],
  );
});

test('提前预缴多期后仍能找到下次扣款与服务到期日', async () => {
  const { nextCharge, renewalDates, setSettlement } = await import('./billing.ts');
  const today = '2026-04-15';
  for (const [cycle, start, periods, expected] of [
    [{ unit: 'month' as const, every: 1 }, '2026-01-31', ['2026-04-30', '2026-05-31', '2026-06-30'], '2026-07-31'],
    [{ unit: 'year' as const, every: 1 }, '2025-01-31', ['2027-01-31', '2028-01-31', '2029-01-31'], '2030-01-31'],
  ] as const) {
    const original: Subscription = {
      id: 'fictional-prepay',
      name: 'Fictional',
      category: 'Tools',
      tags: [],
      price: 10,
      currency: 'USD',
      cycle,
      start,
      status: 'active',
    };
    for (const count of [1, 2, 3]) {
      const selected = periods.slice(0, count);
      const separate = { ...original, ...setSettlement(original, true, today, selected[0]) };
      const saved = savePayment(separate, today, { date: today, amount: count * 10, periods: selected });
      const due = count === 3 ? expected : periods[count];
      assert.equal(nextCharge(saved, today), due);
      assert.equal(renewalDates(saved, today).serviceExpires, due);
      const reloaded: Subscription = JSON.parse(JSON.stringify(saved));
      assert.equal(renewalDates(reloaded, today).serviceExpires, due);
      const automatic = savePayment(separate, selected[0], { date: selected[0], amount: count * 10 });
      assert.equal(renewalDates(automatic, selected[0]).serviceExpires, due);
      assert.equal(renewalDates(deletePayment(saved, today, today, 0), today).serviceExpires, selected[0]);
    }
  }
});

test('自动预缴跨过两年周期和长赠送期', async () => {
  const { nextCharge, renewalDates } = await import('./billing.ts');
  const today = '2026-01-01';
  for (const [cycle, bonus, expectedBills, next] of [
    [{ unit: 'year' as const, every: 2 }, undefined, ['2026-01-01', '2028-01-01', '2030-01-01'], '2032-01-01'],
    [{ unit: 'year' as const, every: 1 }, { from: '2027-01-01', until: '2030-01-01' }, ['2026-01-01', '2030-01-01', '2031-01-01'], '2032-01-01'],
  ] as const) {
    const s: Subscription = {
      id: 'fictional',
      name: 'Fictional',
      category: 'Tools',
      tags: [],
      price: 10,
      currency: 'USD',
      cycle,
      start: today,
      status: 'active',
      settlement: 'separate',
      settledBefore: today,
      bonus,
      payments: [{ date: today, amount: 30 }],
    };
    const result = settleBills(s, today);
    assert.deepEqual(
      result.bills.filter((b) => b.paid === 10).map((b) => b.date),
      expectedBills,
    );
    assert.equal(result.credit.length, 0);
    assert.equal(nextCharge(s, today), next);
    assert.equal(renewalDates(s, today).serviceExpires, next);
  }
});

test('年付一次预缴五年时可以切换到分开记', async () => {
  const { earlyRenewalEffect, multiPrepayStart } = await import('./phases.ts');
  const s: Subscription = {
    id: 'fictional',
    name: 'Fictional',
    category: 'Tools',
    tags: [],
    price: 10,
    currency: 'USD',
    cycle: { unit: 'year', every: 1 },
    start: '2025-01-01',
    status: 'active',
  };
  const today = '2026-10-01';
  const effect = earlyRenewalEffect(s, today, { date: today, amount: 50 });
  assert.equal(multiPrepayStart(s, today, effect, 50, s), '2027-01-01');
});

test('拆开缴与部分缴：一期收到多笔，未缴满的显示部分已缴', () => {
  const s = fee([
    { date: '2025-06-03', amount: 200, periods: ['2025-06-01'] },
    { date: '2025-06-20', amount: 300, periods: ['2025-06-01'] },
    { date: '2025-07-05', amount: 120, periods: ['2025-07-01'] },
  ]);
  const { bills } = settleBills(s, TODAY);
  const june = bills.find((b) => b.date === '2025-06-01')!;
  const july = bills.find((b) => b.date === '2025-07-01')!;
  assert.equal(june.status, 'paid');
  assert.deepEqual(
    june.pieces.map((p) => p.amount),
    [200, 300],
  );
  assert.equal(july.status, 'partial');
  assert.equal(july.paid, 120);
  // 部分缴的余额已过账单日：不算扣款，算欠缴
  const owed = overdueBills(s, TODAY);
  assert.equal(owed[0].date, '2025-07-01');
  assert.equal(owed[0].amount, 380);
  assert.equal(owed[0].unpaid, 'overdue');
  assert.equal(owed[0].projected, true);
});

test('逾期后缴：成本与报告月柱归账单所属年月（跨年合并缴）', () => {
  const s = fee([{ date: '2026-02-10', amount: 3700, periods: ['2025-10-01', '2025-11-01', '2025-12-01', '2026-01-01', '2026-02-01'] }], {
    settledBefore: '2025-10-01',
  });
  const y2025 = chargesBetween(s, '2025-01-01', '2025-12-31', TODAY).filter((c) => c.paidOn);
  const y2026 = chargesBetween(s, '2026-01-01', '2026-12-31', TODAY).filter((c) => c.paidOn);
  assert.equal(sum(y2025), 1500);
  // 剩下 1400 按最早未缴依次抵扣：已经没有过去的欠缴，抵到 2026-03 起的未来账单，也归 2026
  const prepaid = chargesBetween(s, '2026-03-01', '2026-12-31', TODAY).filter((c) => c.paidOn);
  assert.equal(sum(prepaid), 1400);
  assert.equal(sum(y2026), 2200);
  const cash = cashVsAccrual({ subscriptions: [s], methods: [], settings: { ...DEFAULT_SETTINGS, baseCurrency: 'CNY' }, fx: FALLBACK_FX }, TODAY, 6, 0);
  // 报告的月柱按账单月，与年度已扣款同一口径；钱包与扣款记录仍按缴费日（见 cashChargesBetween）
  assert.equal(cash.find((r) => r.month === '2026-02')!.cash, 400);
  assert.equal(cash.find((r) => r.month === '2025-10')!.cash, 500);
  assert.equal(Math.round(cash.find((r) => r.month === '2025-10')!.accrual), 500);
});

test('提前缴：预缴的未来账单不再预测扣款，之后的照常', () => {
  const s = fee([{ date: '2026-02-10', amount: 1200, periods: ['2026-02-01', '2026-03-01', '2026-04-01'] }], { settledBefore: '2026-02-01' });
  const { bills } = settleBills(s, TODAY, '2026-05-31');
  assert.deepEqual(
    bills.filter((b) => b.date >= '2026-02-01' && b.date <= '2026-05-01').map((b) => [b.date, b.status]),
    [
      ['2026-02-01', 'paid'],
      ['2026-03-01', 'prepaid'],
      ['2026-04-01', 'prepaid'],
      ['2026-05-01', 'due'],
    ],
  );
  const future = chargesBetween(s, '2026-02-16', '2026-05-31', TODAY);
  assert.deepEqual(
    future.map((c) => [c.date, c.projected, c.unpaid ?? null]),
    [
      ['2026-03-01', false, null],
      ['2026-04-01', false, null],
      ['2026-05-01', true, 'due'],
    ],
  );
});

test('没写 periods 的缴费从最早未缴的账单开始抵扣，删掉后释放', () => {
  let s = fee([], { settledBefore: '2025-12-01' });
  s = savePayment(s, TODAY, { date: '2026-02-10', amount: 900 });
  assert.deepEqual(
    settleBills(s, TODAY)
      .bills.filter((b) => b.date >= '2025-12-01' && b.date <= '2026-02-01')
      .map((b) => [b.date, b.status, b.paid]),
    [
      ['2025-12-01', 'paid', 500],
      ['2026-01-01', 'paid', 400],
      ['2026-02-01', 'overdue', 0],
    ],
  );
  assert.equal(s.nextDue, undefined);
  s = deletePayment(s, TODAY, '2026-02-10', 0);
  assert.equal(overdueBills(s, TODAY).length, 3);
});

test('settledBefore 之前的账单视为已缴（推算），之后没缴的是欠缴；本期只看账单周期', () => {
  const s = fee([{ date: '2025-06-05', amount: 500, periods: ['2025-06-01'] }]);
  const past = chargesBetween(s, '2025-01-01', '2025-05-31', TODAY);
  assert.equal(past.length, 5);
  assert.ok(past.every((c) => !c.projected && !c.paidOn));
  assert.equal(overdueBills(s, TODAY).length, 8);
  assert.equal(overdueBills(s, TODAY)[0].date, '2025-07-01');
  assert.equal(billingPeriod(s, TODAY).from, '2026-02-01');
});

test('调价跨分配：每期按各自价格应缴，比例分配不越过应缴', () => {
  const s = fee([{ date: '2026-01-20', amount: 900, periods: ['2025-12-01', '2026-01-01'] }], { settledBefore: '2025-12-01' });
  const cs = chargesBetween(s, '2025-12-01', '2026-01-31', TODAY);
  assert.deepEqual(
    cs.map((c) => [c.date, c.amount]),
    [
      ['2025-12-01', 500],
      ['2026-01-01', 400],
    ],
  );
});

test('不完整的指定：多出来的钱继续抵扣最早未缴，校验拒绝错误的 periods', () => {
  const s = fee([{ date: '2026-02-10', amount: 700, periods: ['2026-01-01'] }], { settledBefore: '2025-12-01' });
  const { bills } = settleBills(s, TODAY);
  assert.equal(bills.find((b) => b.date === '2026-01-01')!.paid, 400);
  assert.equal(bills.find((b) => b.date === '2025-12-01')!.paid, 300);
  assert.ok(subError(fee([{ date: '2026-02-10', amount: 1, periods: ['bad'] }])));
  assert.ok(subError(fee([{ date: '2026-02-10', amount: -1, kind: 'refund', periods: ['2026-01-01'] }])));
  assert.ok(subError({ ...fee(), settlement: 'other' as 'separate' }));
});

test('非分开记的订阅行为不变', () => {
  const s = fee([{ date: '2025-07-26', amount: 1500, periods: ['2025-06-01'] }], { settlement: undefined });
  assert.deepEqual(
    chargesBetween(s, '2025-07-01', '2025-07-31', TODAY).map((c) => [c.date, c.amount, c.paidOn ?? null]),
    [['2025-07-26', 1500, null]],
  );
});

// ---------- 审查回归（H1–H3、M1–M3、L1、L2、L4、L6） ----------

test('H1 分配与查询窗口无关：指定远期账单的钱不会挪到别的账单', () => {
  const s = fee(
    [
      { date: '2025-10-02', amount: 500 },
      { date: '2026-02-10', amount: 400, periods: ['2027-06-01'] },
    ],
    { settledBefore: '2025-10-01' },
  );
  const paid = (until?: string) =>
    settleBills(s, TODAY, until)
      .bills.filter((b) => b.pieces.length)
      .map((b) => [b.date, b.paid]);
  assert.deepEqual(paid(), [
    ['2025-10-01', 500],
    ['2027-06-01', 400],
  ]);
  assert.deepEqual(paid('2027-12-31'), paid());
  assert.deepEqual(
    overdueBills(s, TODAY).map((c) => c.date),
    ['2025-11-01', '2025-12-01', '2026-01-01', '2026-02-01'],
  );
});

test('H2 逾期账单出现在权责口径里，按待缴（预测）记，不算已付', () => {
  const s = fee([{ date: '2025-10-02', amount: 500 }], { settledBefore: '2025-10-01' });
  const cs = chargesBetween(s, '2025-12-01', '2026-03-31', TODAY);
  assert.deepEqual(
    cs.map((c) => [c.date, c.amount, c.projected, c.unpaid ?? null]),
    [
      ['2025-12-01', 500, true, 'overdue'],
      ['2026-01-01', 400, true, 'overdue'],
      ['2026-02-01', 400, true, 'overdue'],
      ['2026-03-01', 400, true, 'due'],
    ],
  );
  // 与 overdueBills 一致
  assert.deepEqual(
    cs.filter((c) => c.unpaid === 'overdue').map((c) => c.date),
    overdueBills(s, '2026-02-15')
      .filter((c) => c.date >= '2025-12-01')
      .map((c) => c.date),
  );
});

test('H3 追踪起点之前的缴费只抵推算期，不重复计入，也不挪到之后的账单', () => {
  const s = fee([{ date: '2025-09-01', amount: 500 }], { settledBefore: '2025-10-01' });
  assert.deepEqual(
    cashChargesBetween(s, '2025-08-01', '2025-10-31', TODAY).map((c) => [c.date, c.amount]),
    [
      ['2025-08-01', 500],
      ['2025-09-01', 500],
    ],
  );
  const sep = chargesBetween(s, '2025-09-01', '2025-09-30', TODAY);
  assert.deepEqual(
    sep.map((c) => [c.date, c.amount, c.paidOn ?? null]),
    [['2025-09-01', 500, '2025-09-01']],
  );
  const oct = settleBills(s, TODAY).bills.find((b) => b.date === '2025-10-01')!;
  assert.equal(oct.paid, 0);
  assert.equal(oct.status, 'overdue');
});

test('M1 多阶段：缴费记在指定账单所在的段，不带 phase 也能删改', () => {
  const s: Subscription = {
    ...fee([], { settledBefore: '2025-10-01', priceHistory: undefined, price: 300 }),
    phases: [
      { start: '2025-01-01', price: 300, currency: 'CNY', cycle: { unit: 'month', every: 1 } },
      { start: '2026-01-01', price: 400, currency: 'CNY', cycle: { unit: 'month', every: 1 } },
    ],
  };
  const a = savePayment(s, TODAY, { date: '2026-02-10', amount: 900, periods: ['2025-10-01', '2025-11-01', '2025-12-01'] });
  assert.equal(a.phases![0].payments?.length, 1);
  const b = savePayment(a, TODAY, { date: '2026-02-10', amount: 600 }, { date: '2026-02-10', index: 0 });
  assert.equal(b.phases!.flatMap((p) => p.payments ?? []).length, 1);
  const c = deletePayment(b, TODAY, '2026-02-10', 0);
  assert.equal(c.phases!.flatMap((p) => p.payments ?? []).length, 0);
});

test('M2 现金口径：真实缴费按缴费日，推算期按账单日计入（与普通订阅记账起点前一样），今天没缴的账单不算', () => {
  const s = fee([{ date: '2026-01-03', amount: 400 }], { settledBefore: '2026-01-01' });
  const today = '2026-02-01';
  assert.deepEqual(
    cashChargesBetween(s, s.start, today, today).map((c) => [c.date, c.amount]),
    [...Array.from({ length: 12 }, (_, k) => [`2025-${String(k + 1).padStart(2, '0')}-01`, 500]), ['2026-01-03', 400]],
  );
});

test('M3 追踪起点另存，不改账单锚点；缺省是第一笔缴费对应的那期', () => {
  const s: Subscription = {
    ...fee([{ date: '2025-03-05', amount: 100 }], { priceHistory: undefined }),
    price: 100,
    start: '2025-01-31',
    settledBefore: undefined,
  };
  assert.equal(trackingStart(s, '2025-03-10'), '2025-02-28');
  const { bills } = settleBills(s, '2025-03-10', '2025-07-31');
  assert.deepEqual(
    bills.map((b) => [b.date, b.status]),
    [
      ['2025-01-31', 'inferred'],
      ['2025-02-28', 'paid'],
      ['2025-03-31', 'due'],
      ['2025-04-30', 'due'],
      ['2025-05-31', 'due'],
      ['2025-06-30', 'due'],
      ['2025-07-31', 'due'],
    ],
  );
});

test('L1 L2 periods 校验：不存在的账单日、非分开记的订阅都拒绝；指定推算期按指定分配', () => {
  assert.ok(subError(fee([{ date: '2026-02-10', amount: 400, periods: ['2025-07-15'] }])));
  assert.ok(subError(fee([{ date: '2026-02-10', amount: 400, periods: ['2026-01-01'] }], { settlement: undefined })));
  assert.equal(subError(fee([{ date: '2026-02-10', amount: 400, periods: ['2026-01-01'] }])), undefined);
  const s = fee([{ date: '2026-02-01', amount: 500, periods: ['2025-05-01'] }]);
  const may = settleBills(s, TODAY).bills.find((b) => b.date === '2025-05-01')!;
  assert.equal(may.paid, 500);
  assert.equal(may.status, 'inferred');
});

test('L4 L6 一期多笔合成一条；卡上实扣与资金来源拆开后合计不变', () => {
  const s = fee([
    { date: '2025-06-03', amount: 200, periods: ['2025-06-01'] },
    { date: '2025-06-20', amount: 300, periods: ['2025-06-01'] },
  ]);
  assert.deepEqual(
    chargesBetween(s, '2025-06-01', '2025-06-30', TODAY).map((c) => [c.date, c.amount, c.paidOn]),
    [['2025-06-01', 500, '2025-06-20']],
  );
  const t = fee(
    [
      {
        date: '2025-07-01',
        amount: 1000,
        periods: ['2025-07-01', '2025-08-01'],
        settled: { amount: 33.33, currency: 'USD' },
        funding: [
          { methodId: 'a', amount: 333.33 },
          { methodId: 'b', amount: 666.67 },
        ],
      },
    ],
    { price: 500, priceHistory: undefined },
  );
  // 三期各 333.33：缴 1000 指定前两期，剩下的抵第三期
  const cs = chargesBetween(t, '2025-07-01', '2025-09-30', TODAY).filter((c) => c.paidOn);
  assert.equal(sum(cs.map((c) => c.settled!)), 33.33);
  assert.equal(sum(cs.flatMap((c) => c.funding ?? [])), 1000);
});

test('L4 H2 日历订阅：一期一个事件，逾期账单不再提醒', async () => {
  const { buildIcs } = await import('../worker/ics.ts');
  const today = todayIn('UTC');
  const month = `${today.slice(0, 7)}-01`;
  const tracked = addMonths(month, -2);
  const s: Subscription = {
    ...fee([{ date: tracked, amount: 50, periods: [tracked] }], { priceHistory: undefined, settledBefore: tracked }),
    price: 100,
    start: addMonths(month, -6),
  };
  const ics = buildIcs(
    { fx: FALLBACK_FX, settings: { ...DEFAULT_SETTINGS, timezone: 'UTC', remindDays: 1 }, subscriptions: [s], methods: [] },
    'https://calends.test',
  );
  const events = ics.split('BEGIN:VEVENT').slice(1);
  const day = (d: string) => events.filter((e) => e.includes(`DTSTART;VALUE=DATE:${d.replace(/-/g, '')}`));
  assert.equal(day(tracked).length, 1);
  assert.ok(!day(tracked)[0].includes('VALARM'));
  assert.ok(!day(addMonths(month, -1))[0].includes('VALARM'));
  assert.ok(day(addMonths(month, 1))[0].includes('VALARM'));
});

const ledger = (s: Subscription) => ({ subscriptions: [s], methods: [], settings: { ...DEFAULT_SETTINGS, baseCurrency: 'CNY' }, fx: FALLBACK_FX });
const flat = { start: '2025-10-01', settledBefore: '2025-10-01', priceHistory: undefined };

test('UI-1 实际每月按账单：截至今天的各期应缴 ÷ 到本期结束的月数，预缴的未来账单不摊进来；累计仍按实付', () => {
  const s = fee(
    [
      { date: '2025-10-01', amount: 2000 },
      { date: '2026-02-10', amount: 1200 },
    ],
    flat,
  );
  const c = netCost(ledger(s), s, TODAY, 'CNY');
  assert.equal(c.net, 3200);
  assert.ok(Math.abs(c.perMonth - 400) < 6, String(c.perMonth));
  assert.equal(c.spread.value, 2000);
  // 欠着的那期照样算进每月：缴没缴不改变每月花多少
  const owe = fee([{ date: '2025-10-01', amount: 1600 }], flat);
  assert.ok(Math.abs(netCost(ledger(owe), owe, TODAY, 'CNY').perMonth - 400) < 6);
});

test('UI-4 年度报告按账单归属：跨年合并缴各算各的年份，没缴的（含逾期）是其账单月的待扣款；月柱也按账单月', () => {
  const s = fee([{ date: '2026-02-10', amount: 400, periods: ['2025-12-01'] }], { start: '2025-11-01', settledBefore: '2025-12-01', priceHistory: undefined });
  const y25 = yearOutlook(ledger(s), TODAY, 2025);
  assert.equal(y25.current.paid, 800);
  assert.equal(y25.current.pending, 0);
  assert.deepEqual(
    y25.months.slice(10).map((m) => m.total),
    [400, 400],
  );
  const y26 = yearOutlook(ledger(s), TODAY);
  assert.equal(y26.current.paid, 0);
  assert.equal(y26.current.pending, 2 * 400 + 10 * 400);
  assert.deepEqual(
    y26.months.slice(0, 2).map((m) => [m.paid, m.pending]),
    [
      [0, 400],
      [0, 400],
    ],
  );
  const cash = cashVsAccrual(ledger(s), TODAY, 3, 0);
  assert.deepEqual(
    cash.map((m) => [m.month, m.cash]),
    [
      ['2025-11', 400],
      ['2025-12', 400],
      ['2026-01', 400],
      ['2026-02', 400],
    ],
  );
  // 往年没缴的账单是那一年的待扣款
  const owe = fee([], { start: '2025-11-01', settledBefore: '2025-12-01', priceHistory: undefined });
  const past = yearOutlook(ledger(owe), TODAY, 2025);
  assert.equal(past.current.paid, 400);
  assert.equal(past.current.pending, 400);
  assert.equal(past.months[11].pending, 400);
});

test('UI-5 预付余值：预缴的未来账单整期计入，没缴的账单不算', () => {
  const s = fee(
    [
      { date: '2025-10-01', amount: 2000 },
      { date: '2026-02-10', amount: 1200 },
    ],
    flat,
  );
  const pv = prepaidValue(ledger(s), TODAY);
  assert.equal(Math.round(pv.total), 1200 + 200);
  assert.equal(pv.items[0].until, '2026-06-01');
  const owe = fee([{ date: '2025-10-01', amount: 1600 }], flat);
  assert.deepEqual(prepaidValue(ledger(owe), TODAY).items, []);
});

test('UI-8 追踪起点之前的推算期与普通订阅推算扣款一样：计入累计、报告与现金，按账单日', () => {
  const s = fee([{ date: '2025-06-03', amount: 500 }]);
  assert.deepEqual(
    cashChargesBetween(s, s.start, '2025-06-30', TODAY).map((c) => [c.date, c.amount]),
    [
      ['2025-01-01', 500],
      ['2025-02-01', 500],
      ['2025-03-01', 500],
      ['2025-04-01', 500],
      ['2025-05-01', 500],
      ['2025-06-03', 500],
    ],
  );
  const r = yearOutlook(ledger(s), TODAY, 2025);
  assert.deepEqual(
    r.months.slice(0, 6).map((m) => [m.paid, m.pending]),
    Array.from({ length: 6 }, () => [500, 0]),
  );
  const cash = cashVsAccrual(ledger(s), TODAY, 13, 0).filter((m) => m.month < '2025-07');
  assert.deepEqual(
    cash.map((m) => m.cash),
    [500, 500, 500, 500, 500, 500],
  );
  assert.equal(netCost(ledger(s), s, TODAY, 'CNY').net, 3000);
});

test('部分已缴且账单日已过的期：状态是部分已缴，同时列入逾期（剩余部分）', () => {
  const s = fee([{ date: '2026-01-05', amount: 150, periods: ['2026-01-01'] }], { settledBefore: '2026-01-01', priceHistory: undefined });
  const jan = settleBills(s, '2026-02-01').bills.find((b) => b.date === '2026-01-01')!;
  assert.equal(jan.status, 'partial');
  assert.deepEqual(
    overdueBills(s, '2026-02-01').map((c) => [c.date, c.amount, c.unpaid]),
    [['2026-01-01', 250, 'overdue']],
  );
  const owed = chargesBetween(s, '2026-01-01', '2026-01-31', '2026-02-01').find((c) => c.unpaid);
  assert.equal(owed?.unpaid, 'overdue');
});

test('R2-A 早于追踪起点的缴费：分配起点与查询窗口无关，不会落到第一期', () => {
  const s = fee([{ date: '2026-01-20', amount: 400 }], { start: '2025-06-01', settledBefore: '2026-02-01', priceHistory: undefined });
  for (const to of ['2026-01-31', TODAY, '2026-12-31']) {
    const r = settleBills(s, TODAY, to);
    assert.deepEqual(
      r.bills.filter((b) => b.pieces.length).map((b) => b.date),
      ['2026-01-01'],
    );
    assert.equal(r.credit.length, 0);
  }
});

test('R2-B 缴费日在账单后不到半个周期：追踪起点与分配取缴费日当天或之前的那期，不重复计入', () => {
  // R1：没写 settledBefore，1-20 缴的是 1 月账单
  const a = fee([{ date: '2026-01-20', amount: 400 }], { start: '2025-06-01', settledBefore: undefined, priceHistory: undefined });
  assert.equal(trackingStart(a, TODAY), '2026-01-01');
  const r = settleBills(a, TODAY);
  assert.equal(r.credit.length, 0);
  assert.equal(r.bills.find((b) => b.date === '2026-01-01')!.status, 'paid');
  assert.equal(r.bills.find((b) => b.date === '2026-02-01')!.status, 'overdue');
  assert.equal(sum(cashChargesBetween(a, '2026-01-01', '2026-01-31', TODAY)), 400);
  assert.equal(netCost(ledger(a), a, TODAY, 'CNY').net, 8 * 400);
  // R2：12-25 缴的是 12 月（推算期），不另记余额
  const b = fee([{ date: '2025-12-25', amount: 400 }], { start: '2025-06-01', settledBefore: '2026-01-01', priceHistory: undefined });
  assert.equal(settleBills(b, TODAY).credit.length, 0);
  assert.equal(sum(cashChargesBetween(b, '2025-12-01', '2025-12-31', TODAY)), 400);
  // 早缴的钱超过从它那期到追踪起点的推算期时，先补更早的推算期，再记余额
  const c = fee([{ date: '2025-12-25', amount: 1200 }], { start: '2025-06-01', settledBefore: '2026-01-01', priceHistory: undefined });
  const rc = settleBills(c, TODAY);
  assert.equal(rc.credit.length, 0);
  assert.deepEqual(
    rc.bills.filter((x) => x.pieces.length).map((x) => x.date),
    ['2025-10-01', '2025-11-01', '2025-12-01'],
  );
  assert.equal(netCost(ledger(c), c, TODAY, 'CNY').net, 7 * 400);
});

test('R2-C 追踪起点不随今天移动：没写 settledBefore 也没缴费时按建档日或第一期；整条写入时存下', () => {
  const s = fee([], { start: '2025-06-01', settledBefore: undefined, priceHistory: undefined });
  const overdue = (d: string) => overdueBills(s, d).map((c) => c.date);
  assert.deepEqual(overdue('2026-02-15').slice(0, 1), ['2025-06-01']);
  assert.deepEqual(overdue('2026-06-20').slice(0, 9), overdue('2026-02-15'));
  const made = { ...s, createdAt: '2025-12-10' };
  assert.equal(settleBills(made, '2026-06-20').track, '2025-12-01');
  assert.equal(settleBills(made, '2026-09-20').track, '2025-12-01');
  const w = prepareSubWrite(undefined, s, '2026-02-15', { subscriptions: [], methods: [], fx: FALLBACK_FX });
  assert.ok(!w.error);
  assert.equal(w.sub!.settledBefore, '2026-02-01');
});

test('R2-L1 追踪之后的缴费指定推算期时拒绝，不静默丢弃', () => {
  assert.ok(subError(fee([{ date: '2026-01-05', amount: 500, periods: ['2025-03-01'] }])));
  // 早缴可以预缴追踪起点及之后的账单（见 R3-N1）
  assert.equal(subError(fee([{ date: '2025-03-05', amount: 400, periods: ['2026-01-01'] }])), undefined);
  assert.equal(subError(fee([{ date: '2025-03-05', amount: 500, periods: ['2025-03-01'] }])), undefined);
});

test('R2 最后一次扣款不算没缴的账单', () => {
  const s = fee([{ date: '2026-01-05', amount: 400, periods: ['2026-01-01'] }], { settledBefore: '2026-01-01' });
  assert.equal(lastCharge(s, TODAY), '2026-01-01');
});

test('R2 年度报告各数同一口径：全年合计＝已扣＋待扣＝月柱合计＝构成合计＝每日合计＝报告月柱（跨年合并缴、逾期、预缴）', () => {
  const s = fee(
    [
      { date: '2026-01-10', amount: 800, periods: ['2025-12-01', '2026-01-01'] },
      { date: '2026-02-10', amount: 800, periods: ['2026-03-01', '2026-04-01'] },
    ],
    { start: '2025-06-01', settledBefore: '2025-12-01', priceHistory: undefined },
  );
  const st = ledger(s);
  const r = yearOutlook(st, TODAY);
  const round = (n: number) => Math.round(n * 100) / 100;
  // 2026：1 月已缴，2 月逾期待扣，3–4 月预缴（已扣），5–12 月待扣
  assert.equal(r.current.paid, 400 + 800);
  assert.equal(r.current.pending, 400 + 8 * 400);
  assert.equal(r.current.total, 12 * 400);
  assert.equal(round(r.months.reduce((a, m) => a + m.total, 0)), r.current.total);
  assert.equal(round(spendPiecesBetween(st, '2026-01-01', '2026-12-31', TODAY).reduce((a, p) => a + p.amount, 0)), r.current.total);
  assert.equal(round(yearDays(st, TODAY, 2026).reduce((a, d) => a + d.total, 0)), r.current.total);
  const bars = cashVsAccrual(st, TODAY, 1, 10);
  assert.equal(round(bars.reduce((a, m) => a + m.cash, 0)), r.current.total);
  assert.deepEqual(
    bars.map((m) => m.cash),
    r.months.map((m) => m.total),
  );
  // 2025 年 12 月的账单 2026 年才缴，仍算 2025 年的已扣款
  assert.equal(yearOutlook(st, TODAY, 2025).months[11].paid, 400);
});

test('R3-N1 早于追踪起点的缴费可以预缴追踪起点那期：不重复计入，与窗口无关', () => {
  const s = fee([{ date: '2026-01-25', amount: 400, periods: ['2026-02-01'] }], { start: '2025-06-01', settledBefore: '2026-02-01', priceHistory: undefined });
  assert.equal(subError(s), undefined);
  for (const to of ['2026-01-31', TODAY, '2026-12-31']) {
    const r = settleBills(s, TODAY, to);
    assert.equal(r.credit.length, 0);
    assert.deepEqual(
      r.bills
        .filter((b) => b.date >= '2026-01-01')
        .slice(0, 2)
        .map((b) => [b.date, b.status, b.paid]),
      [
        ['2026-01-01', 'inferred', 0],
        ['2026-02-01', 'paid', 400],
      ],
    );
  }
  assert.deepEqual(overdueBills(s, TODAY), []);
  assert.equal(sum(cashChargesBetween(s, '2026-01-01', '2026-02-28', TODAY)), 800);
  assert.equal(netCost(ledger(s), s, TODAY, 'CNY').net, 9 * 400);
});

test('R3-N1 P1 新建时第一笔是预缴并指定下一期：能写入，从指定期起追踪，缴费当期不变成逾期', () => {
  const s = fee([{ date: '2026-01-25', amount: 400, periods: ['2026-02-01'] }], { start: '2025-06-01', settledBefore: undefined, priceHistory: undefined });
  assert.equal(trackingStart(s, TODAY), '2026-02-01');
  const w = prepareSubWrite(undefined, s, TODAY, { subscriptions: [], methods: [], fx: FALLBACK_FX });
  assert.ok(!w.error);
  assert.equal(w.sub!.settledBefore, '2026-02-01');
  const bills = settleBills(w.sub!, TODAY).bills;
  assert.equal(bills.find((b) => b.date === '2026-01-01')!.status, 'inferred');
  assert.equal(bills.find((b) => b.date === '2026-02-01')!.status, 'paid');
  // 补缴旧账：从指定的旧账单起追踪，之后没缴的逾期
  const back = fee([{ date: '2026-01-25', amount: 400, periods: ['2025-12-01'] }], { start: '2025-06-01', settledBefore: undefined, priceHistory: undefined });
  assert.equal(trackingStart(back, TODAY), '2025-12-01');
  assert.equal(overdueBills(back, TODAY)[0]?.date, '2026-01-01');
});

test('R3-N2 旧记录保存时存下读取时的追踪起点，改名不改变欠款', () => {
  const old = fee([], { start: '2025-06-01', settledBefore: undefined, priceHistory: undefined, createdAt: '2025-10-05' });
  const before = overdueBills(old, TODAY).map((c) => c.date);
  const w = prepareSubWrite(old, { ...old, name: 'Renamed' }, TODAY, { subscriptions: [old], methods: [], fx: FALLBACK_FX });
  assert.ok(!w.error);
  assert.equal(w.sub!.settledBefore, '2025-10-01');
  assert.deepEqual(
    overdueBills(w.sub!, TODAY).map((c) => c.date),
    before,
  );
});

test('split bill payments retain each payment date and actual settlement currency in reports', async () => {
  const { chargeBaseOrNaN } = await import('./fx.ts');
  const { chargeTotal } = await import('./fx-total.ts');
  const s = fee(
    [
      { date: '2026-01-03', amount: 50, periods: ['2026-01-01'] },
      { date: '2026-01-20', amount: 50, periods: ['2026-01-01'] },
    ],
    { currency: 'EUR', price: 100, priceHistory: undefined, settledBefore: '2026-01-01' },
  );
  const state = {
    subscriptions: [s],
    methods: [],
    settings: { ...DEFAULT_SETTINGS, baseCurrency: 'USD' },
    fx: { base: 'USD' as const, fetchedAt: TODAY, rates: { USD: 1, EUR: 0.5 } },
    fxHistory: { '2026-01-03': { USD: 1, EUR: 1 }, '2026-01-20': { USD: 1, EUR: 0.5, GBP: 0.8 } },
  };
  const bill = () => chargesBetween(s, '2026-01-01', '2026-01-31', TODAY);
  assert.equal(bill().length, 1, 'one bill remains one chart bar');
  assert.equal(chargeBaseOrNaN(state, bill()[0]), 150);
  assert.equal(
    cashChargesBetween(s, '2026-01-01', '2026-01-31', TODAY).reduce((n, c) => n + chargeBaseOrNaN(state, c), 0),
    150,
  );
  s.payments![0].settled = { amount: 60, currency: 'USD' };
  s.payments![1].settled = { amount: 80, currency: 'GBP' };
  state.fxHistory['2026-01-20'] = { USD: 1, EUR: 0.5, GBP: 0.8 };
  assert.equal(chargeBaseOrNaN(state, bill()[0]), 160, 'different card currencies retain their actual amounts');
  s.payments![1].settled = { amount: 80, currency: 'XXX' };
  assert.ok(Number.isNaN(chargeBaseOrNaN(state, bill()[0])), 'missing one payment rate remains incomplete');
  assert.deepEqual(chargeTotal(state, bill()[0]), { value: 60, incomplete: true, known: true, unconverted: { XXX: 80 } });
});

test('prepaid future bill retains value even when the first tracked bill is unpaid', () => {
  const s = fee([{ date: '2026-01-10', amount: 100, periods: ['2026-02-01'] }], {
    start: '2026-01-01',
    settledBefore: '2026-01-01',
    currency: 'USD',
    price: 100,
    priceHistory: undefined,
  });
  const result = prepaidValue({ subscriptions: [s], methods: [], settings: { ...DEFAULT_SETTINGS, baseCurrency: 'USD' }, fx: FALLBACK_FX }, '2026-01-15');
  assert.equal(result.total, 100);
  assert.equal(result.items[0].until, '2026-03-01');
});

test('分开记忽略导入边界 estimateFrom：边界前的账单照常生成，缴费不被推成远期预缴', () => {
  const s = fee(
    [
      { date: '2025-07-03', amount: 800, periods: ['2025-06-01', '2025-07-01'] },
      { date: '2025-08-02', amount: 400 },
    ],
    { start: '2025-06-01', settledBefore: '2025-06-01', priceHistory: undefined, estimateFrom: '2026-12-01' },
  );
  const r = settleBills(s, TODAY);
  assert.equal(r.bills[0].date, '2025-06-01');
  assert.deepEqual(
    r.bills.filter((b) => b.status === 'paid').map((b) => b.date),
    ['2025-06-01', '2025-07-01', '2025-08-01'],
  );
  assert.equal(r.bills.find((b) => b.date === '2025-09-01')!.status, 'overdue');
});

test('#30 一起记的月付一次续三期：记一笔时改为分开记，追踪起点取原本结清的那期，三期都结清，下次扣款顺延三期', async () => {
  const { earlyRenewalEffect, multiPrepayStart } = await import('./phases.ts');
  const { nextCharge, setSettlement } = await import('./billing.ts');
  const today = '2026-11-26';
  const monthly: Subscription = {
    id: 'm',
    name: 'Fictional monthly',
    category: 'Other',
    tags: [],
    price: 30,
    currency: 'CNY',
    cycle: { unit: 'month', every: 1 },
    start: '2026-08-01',
    status: 'active',
    payments: [{ date: '2026-11-01', amount: 30 }],
  };
  const pay = { date: '2026-11-25', amount: 90 };
  // 一起记：一笔只结清一期（既有口径）
  const early = earlyRenewalEffect(monthly, today, pay)!;
  assert.deepEqual(early, { settles: '2026-12-01', next: '2027-01-01' });
  assert.equal(nextCharge(savePayment(monthly, today, pay), today), '2027-01-01');
  // 记一笔里切到分开记（与 PaymentSheet 相同）：按金额从最早未缴的账单往后勾，写进 periods
  assert.equal(multiPrepayStart(monthly, today, early, 30, monthly), undefined);
  assert.equal(multiPrepayStart(monthly, today, early, pay.amount, monthly), '2026-12-01');
  const sep = { ...monthly, ...setSettlement(monthly, true, today, early.settles) };
  const open = settleBills(sep, today, addMonths(today, 36)).bills.filter((b) => b.status === 'due' || b.status === 'overdue' || b.status === 'partial');
  let rest = pay.amount;
  const periods: string[] = [];
  for (const b of open) {
    if (rest <= 0.004) break;
    periods.push(b.date);
    rest -= b.due - b.paid;
  }
  assert.deepEqual(periods, ['2026-12-01', '2027-01-01', '2027-02-01']);
  const saved = savePayment(sep, today, { ...pay, periods });
  assert.equal(saved.settlement, 'separate');
  assert.equal(nextCharge(saved, today), '2027-03-01');
  const twice = savePayment(saved, '2026-12-01', { date: '2026-12-01', amount: 90 });
  const allocated = settleBills(twice, '2026-12-01');
  assert.deepEqual(
    allocated.bills.filter((b) => b.paid > 0 && b.date >= '2026-12-01').map((b) => b.date),
    ['2026-12-01', '2027-01-01', '2027-02-01', '2027-03-01', '2027-04-01', '2027-05-01'],
  );
  assert.deepEqual(allocated.credit, []);
  assert.equal(nextCharge(twice, '2026-12-01'), '2027-06-01');
  assert.equal((await import('./billing.ts')).renewalDates(twice, '2026-12-01').serviceExpires, '2027-06-01');
  // 切换前的期照旧算已缴，不冒出逾期；实付仍是一笔 90
  assert.deepEqual(overdueBills(saved, today), []);
  assert.deepEqual(
    cashChargesBetween(saved, '2026-11-01', '2027-03-31', today)
      .filter((c) => !c.projected)
      .map((c) => [c.date, c.amount]),
    [
      ['2026-11-01', 30],
      ['2026-11-25', 90],
    ],
  );
});

test('极端周期及零价不应导致分配器越界或无限扩账单', () => {
  const daily = fee([{ date: '2026-01-01', amount: 1_000_000 }], {
    start: '2026-01-01',
    settledBefore: '2026-01-01',
    cycle: { unit: 'day', every: 1 },
    price: 0,
    priceHistory: undefined,
  });
  const zero = settleBills(daily, '2026-01-01');
  assert.ok(zero.bills.length <= 370);
  assert.equal(zero.credit[0].amount, 1_000_000);
  for (const cycle of [
    { unit: 'lifetime' as const, every: 1 },
    { unit: 'year' as const, every: 100_000_000 },
  ]) {
    assert.doesNotThrow(() => settleBills({ ...daily, cycle, price: 10 }, '2026-01-01'));
  }
  assert.doesNotThrow(() =>
    settleBills({ ...daily, start: '9999-01-01', settledBefore: '9999-01-01', payments: [{ date: '9999-01-01', amount: 100 }] }, '9999-01-01'),
  );
});

test('保存日付预缴 20,000 期后能读到第一笔未缴账单，并保留现金与权责口径', () => {
  const today = '2026-01-01';
  const s = fee([], {
    start: today,
    settledBefore: today,
    cycle: { unit: 'day', every: 1 },
    price: 1,
    priceHistory: undefined,
  });
  const amount = 20_000;
  const saved: Subscription = JSON.parse(JSON.stringify(savePayment(s, today, { date: today, amount })));
  const due = addDays(today, amount);
  assert.equal(nextCharge(saved, today), due);
  assert.equal(renewalDates(saved, today).serviceExpires, due);
  assert.deepEqual(settleBills(saved, today).credit, []);
  assert.deepEqual(
    chargesBetween(saved, addDays(due, -1), due, today).map((c) => [c.date, c.amount, c.paidOn, c.unpaid]),
    [
      [addDays(due, -1), 1, today, undefined],
      [due, 1, undefined, 'due'],
    ],
  );
  assert.deepEqual(
    cashChargesBetween(saved, today, today, today).map((c) => c.amount),
    [amount],
  );
});

test('超出排期的预缴保留原付款和未分配额，有限阶段的真实余额照常计算', () => {
  const today = '2026-01-01';
  const amount = 100_000_000;
  const pay = { date: today, amount };
  const s = fee([pay], {
    start: today,
    settledBefore: today,
    cycle: { unit: 'day', every: 1 },
    price: 1,
    priceHistory: undefined,
  });
  const result = settleBills(s, today);
  assert.deepEqual(result.credit, []);
  assert.ok(result.truncatedThrough);
  assert.deepEqual(result.pending, [{ payment: pay, amount: amount - sum(result.bills.map((b) => ({ amount: b.paid }))) }]);
  assert.deepEqual(
    cashChargesBetween(s, today, today, today).map((c) => [c.amount, c.allocationPending]),
    [[amount, result.pending[0].amount]],
  );
  assert.deepEqual(
    chargesBetween(s, today, today, today).map((c) => c.amount),
    [1],
  );
  assert.deepEqual(renewalDates(s, today), { allocationPending: true });
  assert.equal(nonrenewalDate(s, today), undefined);
  const form = stopForm(s, today);
  assert.equal(form.dateUnset, true);
  assert.throws(() => applyStopForm(s, form, today));
  const ended = settleBills({ ...s, end: '2026-01-03' }, today);
  assert.deepEqual(ended.pending, []);
  assert.deepEqual(ended.credit, [{ payment: pay, amount: amount - 3 }]);
});

test('远期指定账单仍可正常抵扣，已分完的预缴可以查到计算范围外的首笔未缴账单', () => {
  const today = '2026-01-01';
  const s = fee([], {
    start: today,
    settledBefore: today,
    cycle: { unit: 'day', every: 1 },
    price: 1,
    priceHistory: undefined,
  });
  const last = addDays(today, 25_000);
  const later = addDays(last, 10);
  const saved = savePayment(s, today, { date: today, amount: 25_002, periods: [later] });
  const firstUnpaid = addDays(last, 1);
  assert.equal(nextCharge(saved, today), firstUnpaid);
  assert.deepEqual(
    chargesBetween(saved, later, later, today).map((c) => [c.date, c.paidOn, c.unpaid]),
    [[later, today, undefined]],
  );
});

test('零价以后明确调价时，预缴款仍可抵扣未来收费账单', () => {
  const s = fee([{ date: '2026-01-01', amount: 20 }], {
    start: '2026-01-01',
    settledBefore: '2026-01-01',
    price: 10,
    priceHistory: [
      { from: '2026-01-01', amount: 0 },
      { from: '2028-01-01', amount: 10 },
    ],
  });
  const result = settleBills(s, '2026-01-01');
  assert.deepEqual(
    result.bills.filter((b) => b.paid > 0).map((b) => b.date),
    ['2028-01-01', '2028-02-01'],
  );
  assert.deepEqual(result.credit, []);
});

test('预缴款可以跨过已排定的长期暂停，抵扣恢复后的账单', () => {
  const s = fee([{ date: '2026-01-01', amount: 30 }], {
    start: '2026-01-01',
    settledBefore: '2026-01-01',
    price: 10,
    priceHistory: undefined,
    pauses: [{ from: '2026-02-01', to: '2029-01-01' }],
  });
  const result = settleBills(s, '2026-01-01');
  assert.deepEqual(
    result.bills.filter((b) => b.paid > 0).map((b) => b.date),
    ['2026-01-01', '2029-01-01', '2029-02-01'],
  );
  assert.deepEqual(result.credit, []);
});

test('预缴款可以跨过主订阅的长期暂停，抵扣恢复后的账单', () => {
  const s = fee([{ date: '2026-01-01', amount: 30 }], {
    start: '2026-01-01',
    settledBefore: '2026-01-01',
    price: 10,
    priceHistory: undefined,
    bundleAvail: { spans: [{ from: '2026-01-01' }], pauses: [{ from: '2026-02-01', to: '2029-01-01' }], cycles: [] },
  });
  const result = settleBills(s, '2026-01-01');
  assert.deepEqual(
    result.bills.filter((b) => b.paid > 0).map((b) => b.date),
    ['2026-01-01', '2029-01-01', '2029-02-01'],
  );
  assert.deepEqual(result.credit, []);
});

test('#30 结清的那期落在下一段（排好的调价）时不提供改为分开记，避免预付落到已缴的推算期', async () => {
  const { earlyRenewalEffect, multiPrepayStart } = await import('./phases.ts');
  const { currentPhase } = await import('./billing.ts');
  const today = '2026-11-26';
  const s: Subscription = {
    id: 'p',
    name: 'Fictional phased',
    category: 'Other',
    tags: [],
    price: 40,
    currency: 'CNY',
    cycle: { unit: 'month', every: 1 },
    start: '2026-08-01',
    status: 'active',
    phases: [
      { start: '2026-08-01', price: 30, currency: 'CNY', cycle: { unit: 'month', every: 1 }, payments: [{ date: '2026-11-01', amount: 30 }] },
      { start: '2026-12-01', price: 40, currency: 'CNY', cycle: { unit: 'month', every: 1 } },
    ],
  };
  const pay = { date: '2026-11-25', amount: 120 };
  const early = earlyRenewalEffect(s, today, pay);
  assert.equal(early?.settles, '2026-12-01');
  assert.equal(multiPrepayStart(s, today, early, pay.amount, currentPhase(s, pay.date)), undefined);
  // 结清的那期在本段，但本段只剩两期、付了三期：同样不提供
  const short: Subscription = {
    ...s,
    phases: [{ ...s.phases![0] }, { start: '2027-02-01', price: 40, currency: 'CNY', cycle: { unit: 'month', every: 1 } }],
  };
  const shortEarly = earlyRenewalEffect(short, today, { date: '2026-11-25', amount: 90 });
  assert.equal(shortEarly?.settles, '2026-12-01');
  assert.equal(multiPrepayStart(short, today, shortEarly, 90, currentPhase(short, '2026-11-25')), undefined);
  assert.equal(multiPrepayStart(short, today, shortEarly, 60, currentPhase(short, '2026-11-25')), '2026-12-01');
});

test('无截止年付预缴触及 9999-12-31 时，未分完金额记作待分配而非余额，到期日标记待定', () => {
  const today = '2026-01-01';
  const amount = 100_000_000;
  const pay = { date: today, amount };
  const s = fee([pay], {
    start: today,
    settledBefore: today,
    cycle: { unit: 'year', every: 1 },
    price: 1,
    priceHistory: undefined,
  });
  const result = settleBills(s, today);
  assert.deepEqual(result.credit, []);
  assert.equal(result.truncatedThrough, '9999-12-31');
  assert.equal(result.pending.length, 1);
  assert.equal(result.pending[0].amount, amount - result.bills.length);
  assert.deepEqual(renewalDates(s, today), { allocationPending: true });
  assert.equal(nonrenewalDate(s, today), undefined);
  // 已设截止日的年付不受影响，多出部分仍是明确余额
  const ended = settleBills({ ...s, end: '2028-01-01' }, today);
  assert.deepEqual(ended.pending, []);
  assert.deepEqual(ended.credit, [{ payment: pay, amount: amount - 3 }]);
  // 父订阅无限暂停的跟随子项同样不算未分配
  const parentPaused = settleBills({ ...s, bundleAvail: { spans: [{ from: today }], pauses: [{ from: '2027-01-01' }], cycles: [] } }, today, '9999-12-31');
  assert.deepEqual(parentPaused.pending, []);
  assert.equal(parentPaused.credit[0].amount, amount - 1);
});

test('存在超限待分配金额时，现金口径同样不把计算范围外未缴余款当作预测扣款', () => {
  const today = '2026-01-01';
  const later = addDays(today, 25_010);
  const s = fee(
    [
      { date: today, amount: 100_000_000 },
      { date: '2026-01-02', amount: 5, periods: [later] },
    ],
    {
      start: today,
      settledBefore: today,
      cycle: { unit: 'day', every: 1 },
      price: 10,
      priceHistory: undefined,
    },
  );
  assert.deepEqual(
    cashChargesBetween(s, later, later, today).filter((c) => c.unpaid),
    [],
  );
  assert.deepEqual(
    chargesBetween(s, later, later, today).filter((c) => c.unpaid),
    [],
  );
});
