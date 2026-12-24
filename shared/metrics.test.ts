import { flatten, setLocale } from './i18n.ts';
import core from './locales/en/core.json' with { type: 'json' };
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cancelAtEnd, stopSubscription, stopUndated, switchPlan } from './phases.ts';
import { DAYS_PER_MONTH, FALLBACK_FX, nextRenewals } from './billing.ts';
import {
  cancelSavings,
  cashVsAccrual,
  chartMonths,
  contributionOn,
  events,
  insights,
  monthMovement,
  mrrChangeSinceLastMonth,
  movement,
  mrrOn,
  prepaidValue,
  subscriptionRates,
  spendingFocus,
  spendingMonths,
  spendingYearMark,
  isSpendingPeriod,
  subShareMetrics,
  topUpPlan,
} from './metrics.ts';
import { DEFAULT_SETTINGS, type AppState, type Subscription } from './types.ts';

const sub = (o: Partial<Subscription>): Subscription => ({
  id: Math.random().toString(36).slice(2),
  name: 'X',
  category: '工具',
  tags: [],
  price: 120,
  currency: 'USD',
  cycle: { unit: 'year', every: 1 },
  start: '2026-01-01',
  status: 'active',
  ...o,
});
const state = (subs: Subscription[], extra: Partial<AppState> = {}): AppState => ({
  subscriptions: subs,
  methods: [],
  settings: { ...DEFAULT_SETTINGS, baseCurrency: 'USD' },
  fx: FALLBACK_FX,
  ...extra,
});

test('年付的现金是尖峰，权责是平的', () => {
  const st = state([sub({})]);
  const rows = cashVsAccrual(st, '2026-06-15', 5, 0);
  const jan = rows.find((r) => r.month === '2026-01')!;
  const mar = rows.find((r) => r.month === '2026-03')!;
  assert.equal(jan.cash, 120);
  assert.equal(mar.cash, 0);
  assert.ok(Math.abs(mar.accrual - (120 * 31) / 365) < 0.01);
});

test('MRR 变动：新增与退订', () => {
  const a = sub({ price: 10, cycle: { unit: 'month', every: 1 }, start: '2026-03-10' });
  const b = sub({ price: 20, cycle: { unit: 'month', every: 1 }, start: '2025-01-01', end: '2026-03-20' });
  const st = state([a, b]);
  const mv = movement(st, '2026-02-28', '2026-03-31');
  assert.ok(Math.abs(mv.added - 10) < 1e-6);
  assert.ok(Math.abs(mv.churned - 20) < 1e-6);
  assert.ok(Math.abs(mrrOn(st, '2026-03-31') - 10) < 1e-6);
});

test('涨价进入变更日志', () => {
  const s = sub({
    price: 15,
    cycle: { unit: 'month', every: 1 },
    priceHistory: [
      { from: '2026-01-01', amount: 10 },
      { from: '2026-05-01', amount: 15 },
    ],
  });
  const ev = events(state([s]), '2026-06-01');
  const p = ev.find((e) => e.kind === 'price')!;
  assert.ok(Math.abs(p.delta - 5) < 1e-6);
});

test('预付余值与退订省钱', () => {
  const y = sub({});
  const c = sub({ price: 10, cycle: { unit: 'month', every: 1 }, start: '2025-01-01', end: '2026-01-01' });
  const st = state([y, c]);
  const pv = prepaidValue(st, '2026-07-02');
  assert.ok(Math.abs(pv.total - (120 * 182) / 365) < 0.5);
  const sv = cancelSavings(st, '2026-07-01');
  assert.ok(Math.abs(sv.total - (10 * 181) / 30.4375) < 0.01);
});

test('充值计划凑面额', () => {
  const s = sub({ price: 100, currency: 'TRY', cycle: { unit: 'month', every: 1 }, start: '2026-01-05', methodId: 'tr' });
  const st = state([s], { methods: [{ id: 'tr', name: 'TR', kind: 'appstore', currency: 'TRY', balance: 120, balanceAsOf: '2026-06-01' }] });
  const [p] = topUpPlan(st, '2026-06-01', 6);
  assert.equal(p.need, 480);
  assert.deepEqual(p.cards, [250, 100, 100, 100]);
});

test('历史扣款按当天汇率，预测按当前汇率，缺失币种取最近日期', async () => {
  const { chargeValue } = await import('./fx.ts');
  const st = state([], {
    settings: { ...DEFAULT_SETTINGS, baseCurrency: 'CNY' },
    fx: { base: 'USD', fetchedAt: '2026-10-19', rates: { USD: 1, CNY: 7, TRY: 40 } },
    fxHistory: { '2021-07-26': { USD: 1, CNY: 6.48, TRY: 8.57 }, '2024-03-06': { USD: 1, CNY: 7.2, TRY: 31.7 } },
  });
  const past = chargeValue(st, { amount: 85.7, currency: 'TRY', date: '2021-07-26', projected: false });
  assert.ok(Math.abs(past - 64.8) < 0.01); // 85.7 / 8.57 * 6.48
  const between = chargeValue(st, { amount: 31.7, currency: 'TRY', date: '2025-01-01', projected: false });
  assert.ok(Math.abs(between - 7.2) < 1e-9); // 取 2024-03-06
  const future = chargeValue(st, { amount: 40, currency: 'TRY', date: '2027-01-01', projected: true });
  assert.ok(Math.abs(future - 7) < 1e-9);
});

test('汇率影响单独成一项，各项加总等于期末', () => {
  const s = sub({ price: 400, currency: 'TRY', cycle: { unit: 'month', every: 1 }, start: '2025-01-01' });
  const st = state([s], {
    settings: { ...DEFAULT_SETTINGS, baseCurrency: 'USD' },
    fx: { base: 'USD', fetchedAt: '', rates: { USD: 1, TRY: 40 } },
    fxHistory: { '2026-02-28': { USD: 1, TRY: 40 }, '2026-03-31': { USD: 1, TRY: 50 } },
  });
  const mv = movement(st, '2026-02-28', '2026-03-31', '2026-03-31');
  assert.ok(Math.abs(mv.from - 10) < 1e-9);
  assert.ok(Math.abs(mv.fx + 2) < 1e-9);
  assert.ok(Math.abs(mv.from + mv.fx + mv.added + mv.expansion - mv.contraction - mv.churned - mv.to) < 1e-9);
});

test('换区：两个阶段分别计费，变更日志合并为一次换区', async () => {
  const { chargesBetween, effectiveStatus } = await import('./billing.ts');
  const s = sub({
    name: 'iCloud+',
    price: 2.99,
    currency: 'USD',
    cycle: { unit: 'month', every: 1 },
    start: '2021-08-06',
    phases: [
      {
        start: '2021-08-06',
        price: 249,
        currency: 'TRY',
        cycle: { unit: 'month', every: 1 },
        region: 'TR',
        priceHistory: [
          { from: '2021-08-06', amount: 39.99 },
          { from: '2024-03-01', amount: 249 },
        ],
      },
      { start: '2026-10-25', price: 2.99, currency: 'USD', cycle: { unit: 'month', every: 1 }, region: 'US' },
    ],
  });
  const st = state([s], { fx: { base: 'USD', fetchedAt: '', rates: { USD: 1, TRY: 40 } } });
  const cs = chargesBetween(s, '2026-09-01', '2026-12-31', '2026-10-19');
  assert.deepEqual(
    cs.map((c) => [c.date, c.amount, c.currency]),
    [
      ['2026-09-06', 249, 'TRY'],
      ['2026-10-06', 249, 'TRY'],
      ['2026-10-25', 2.99, 'USD'],
      ['2026-11-25', 2.99, 'USD'],
      ['2026-12-25', 2.99, 'USD'],
    ],
  );
  const ev = events(st, '2026-11-01');
  const sw = ev.find((e) => e.kind === 'switch')!;
  assert.equal(sw.date, '2026-10-25');
  assert.ok(Math.abs(sw.delta - (2.99 - 249 / 40)) < 1e-6);
  assert.equal(ev.filter((e) => e.kind === 'price').length, 1);
  assert.equal(effectiveStatus(s, '2026-11-01'), 'active');
});

test('断更后续订', async () => {
  const { effectiveStatus } = await import('./billing.ts');
  const s = sub({
    price: 10,
    cycle: { unit: 'month', every: 1 },
    start: '2024-01-01',
    phases: [
      { start: '2024-01-01', end: '2024-06-01', price: 10, currency: 'USD', cycle: { unit: 'month', every: 1 } },
      { start: '2025-03-01', price: 12, currency: 'USD', cycle: { unit: 'month', every: 1 } },
    ],
  });
  const st = state([s]);
  assert.equal(effectiveStatus(s, '2024-10-01'), 'paused'); // 断更中，之后有续订
  assert.equal(mrrOn(st, '2024-10-01'), 0);
  assert.ok(Math.abs(mrrOn(st, '2025-04-01') - 12) < 1e-9);
  const kinds = events(st, '2026-01-01').map((e) => e.kind);
  assert.deepEqual(kinds.sort(), ['end', 'resume', 'start']);
});

test('历程操作：调价 → 换区 → 撤回', async () => {
  const { changePrice, switchPlan, removePhase } = await import('./phases.ts');
  const { chargesBetween } = await import('./billing.ts');
  let s = sub({ price: 39.99, currency: 'TRY', cycle: { unit: 'month', every: 1 }, start: '2021-08-06', region: 'TR' });
  s = changePrice(s, '2024-03-06', 249);
  assert.equal(s.price, 249);
  assert.equal(
    chargesBetween(s, '2024-02-01', '2024-03-31', '2026-10-19')
      .map((c) => c.amount)
      .join(),
    '39.99,249',
  );
  s = switchPlan(s, '2026-10-25', { price: 2.99, currency: 'USD', cycle: { unit: 'month', every: 1 }, region: 'US' });
  assert.equal(s.currency, 'USD');
  assert.equal(s.phases!.length, 2);
  assert.equal(s.phases![0].priceHistory!.length, 2);
  const back = removePhase(s, 1);
  assert.equal(back.phases, undefined);
  assert.equal(back.currency, 'TRY');
  assert.equal(back.end, undefined);
});

test('公开数据不包含任何真实域名', async () => {
  const { maskForPublic } = await import('./mask.ts');
  const s = sub({
    id: 'cf-example-org',
    name: 'example-domain.org',
    category: '域名',
    url: 'https://example-domain.org',
    icon: 'https://x/example-domain.org.png',
    notes: '到期 2027',
  });
  const out = JSON.stringify(maskForPublic(state([s])));
  assert.ok(!out.includes('example-domain'), out);
});

test('换区前的阶段不显示为到期不续', async () => {
  const { effectiveStatus } = await import('./billing.ts');
  const s = sub({
    price: 9.99,
    cycle: { unit: 'month', every: 1 },
    start: '2021-08-06',
    phases: [
      { start: '2021-08-06', price: 249, currency: 'TRY', cycle: { unit: 'month', every: 1 } },
      { start: '2026-10-26', price: 9.99, currency: 'USD', cycle: { unit: 'month', every: 1 } },
    ],
  });
  assert.equal(effectiveStatus(s, '2026-10-19'), 'active');
});

test('已上线的域名可在公开页显示，未上线的打码', async () => {
  const { maskForPublic } = await import('./mask.ts');
  const live = sub({ id: 'cf-doc2md-org', name: 'doc2md.org', category: '域名', url: 'https://doc2md.org', showOnPublic: true });
  const hidden = sub({ id: 'cf-larkcli-app', name: 'larkcli.app', category: '域名', url: 'https://larkcli.app' });
  const out = maskForPublic(state([live, hidden]));
  assert.equal(out.subscriptions[0].name, 'doc2md.org');
  assert.ok(!JSON.stringify(out.subscriptions[1]).includes('larkcli'));
});

test('代付不计入我的月成本，公开页也不出现', async () => {
  const { maskForPublic } = await import('./mask.ts');
  const mine = sub({ price: 10, cycle: { unit: 'month', every: 1 } });
  const proxy = sub({ id: 'proxy-x', price: 200, cycle: { unit: 'month', every: 1 }, proxy: { forName: '朋友', entries: [] } });
  const st = state([mine, proxy]);
  assert.ok(Math.abs(mrrOn(st, '2026-06-15') - (10 * 365.25) / 12 / 30.4375) < 0.5);
  const out = maskForPublic(st);
  assert.equal(out.subscriptions.length, 1);
  assert.ok(!JSON.stringify(out).includes('朋友'));
});

test('公开页仅带出所有者收支符号设置，旧设置缺省开启', async () => {
  const { maskForPublic } = await import('./mask.ts');
  const { flow, setSignedAmounts } = await import('./format.ts');
  try {
    for (const signedAmounts of [undefined, true, false]) {
      const st = state([sub({ payments: [{ date: '2026-10-16', amount: 3 }] })]);
      st.settings = { ...st.settings, signedAmounts, notifyEmail: 'private@example.test' };
      const pub = maskForPublic(st);
      assert.equal(pub.settings.signedAmounts, signedAmounts !== false);
      assert.equal(pub.settings.notifyEmail, '');
      setSignedAmounts(pub.settings.signedAmounts !== false);
      assert.equal(flow(-15, 'USD'), signedAmounts === false ? '$15.00' : '−$15.00');
      assert.equal(flow(-pub.subscriptions[0].payments![0].amount, 'USD'), signedAmounts === false ? '$3.00' : '−$3.00');
    }
  } finally {
    setSignedAmounts(true);
  }
});

test('#12 公开页带出主人的语言与涨跌配色；未选语言时用后台最近实际用的语言', async () => {
  const { maskForPublic } = await import('./mask.ts');
  const st = state([sub({})]);
  st.settings = { ...st.settings, language: 'zh-CN', languageSeen: 'en', gainColor: 'red' };
  assert.equal(maskForPublic(st).settings.language, 'zh-CN');
  assert.equal(maskForPublic(st).settings.gainColor, 'red');
  st.settings = { ...st.settings, language: undefined, gainColor: undefined };
  assert.equal(maskForPublic(st).settings.language, 'en');
  assert.equal(maskForPublic(st).settings.gainColor, undefined);
  // 脏值不下发，回退到后台最近实际用的语言
  assert.equal(maskForPublic({ ...st, settings: { ...st.settings, language: '' as never } }).settings.language, st.settings.languageSeen);
});

test('#12 合租成员付满整价时，公开页仍显示订阅本身的价格而不是 0', async () => {
  const { maskForPublic } = await import('./mask.ts');
  const { contributionOn } = await import('./metrics.ts');
  const s = sub({
    price: 30,
    cycle: { unit: 'month', every: 1 },
    share: {
      role: 'owner',
      seats: 4,
      members: [
        { id: 'a', name: 'A', share: 20 },
        { id: 'b', name: 'B', share: 15 },
      ],
    },
  });
  const st = state([s]);
  assert.equal(contributionOn(st, s, '2026-06-15'), 0);
  const pub = maskForPublic(st);
  assert.equal(pub.subscriptions[0].share, undefined);
  assert.ok(contributionOn(pub, pub.subscriptions[0], '2026-06-15') > 29);
});

test('概览与月度变动报告比较上月末时包含相同的汇率影响', () => {
  const st = state([sub({ price: 10, cycle: { unit: 'month', every: 1 } })], {
    settings: { ...DEFAULT_SETTINGS, baseCurrency: 'CNY' },
    fx: { base: 'USD', fetchedAt: '2026-10-22', rates: { USD: 1, CNY: 6.7 } },
    fxHistory: { '2026-09-30': { USD: 1, CNY: 6.8 }, '2026-08-31': { USD: 1, CNY: 6.9 } },
  });
  const report = monthMovement(st, '2026-10-22');
  assert.equal(report.from, 68);
  assert.equal(report.to, 67);
  assert.equal(report.fx, -1);
  assert.equal(mrrChangeSinceLastMonth(st, '2026-10-22'), -1);
  assert.equal(mrrChangeSinceLastMonth(st, '2026-10-22'), report.to - report.from);
  const historical = monthMovement(st, '2026-09-30', true);
  assert.equal(historical.to, 68);
  assert.equal(historical.from, 69);
});

test('annual review and net service counts exclude proxy, refund and failed rows and use my share', async () => {
  const { yearReview } = await import('./metrics.ts');
  const { netCost } = await import('./transfers.ts');
  const s = sub({
    start: '2026-10-01',
    price: 100,
    cycle: { unit: 'month', every: 1 },
    share: { role: 'owner', seats: 4, since: '2026-10-01', members: [{ id: 'm', name: 'Fictional member', share: 25, joined: '2026-10-01' }] },
    payments: [
      { date: '2026-10-01', amount: 100 },
      { date: '2026-10-05', amount: -20, kind: 'refund' },
      { date: '2026-10-12', amount: 5, kind: 'failed' },
    ],
  });
  const proxy = sub({ start: '2026-10-01', end: '2026-10-10', status: 'cancelled', proxy: { forName: 'Fictional recipient' } });
  const st = state([s, proxy]);
  const r = yearReview(st, '2026-10-25');
  assert.equal(r.charges, 1);
  assert.equal(netCost(st, s, '2026-10-25').charges, 1);
  assert.equal(r.total, 60);
  assert.equal(r.items[0].sum, 60);
  assert.deepEqual(
    r.newSubs.map((x) => x.id),
    [s.id],
  );
  assert.equal(r.ended.length, 0);
});

test('图表区间不早于账本第一笔数据所在月，至少 2 个月', () => {
  // 账本从 2026-05 开始，选 3 年也只画 2026-05..2026-10
  assert.equal(chartMonths('2026-05-20', '2026-10-27', 36), 6);
  assert.equal(chartMonths('2026-05-20', '2026-10-27'), 6);
  // 数据比区间长时按区间
  assert.equal(chartMonths('2020-01-01', '2026-10-27', 36), 36);
  assert.equal(chartMonths('2020-01-01', '2026-10-27'), 82);
  // 跨年按自然月计：2025-10 到 2026-10 共 13 个月，含一年前的点，月中日期不多算一个月
  assert.equal(chartMonths('2025-10-31', '2026-10-27', 36), 13);
  assert.equal(chartMonths('2025-10-01', '2026-10-01', 36), 13);
  // 本月才开始的账本也保留 2 个月
  assert.equal(chartMonths('2026-10-27', '2026-10-27', 36), 2);
});

test('合租全额口径不受成员分担影响，代付仍不计入', () => {
  const st: AppState = {
    subscriptions: [],
    payments: [],
    settings: { ...DEFAULT_SETTINGS, baseCurrency: 'USD' },
    fx: { base: 'USD', date: '2026-10-01', rates: { USD: 1 } },
  } as unknown as AppState;
  const base = { price: 30, currency: 'USD', cycle: { unit: 'month', every: 1 }, startDate: '2026-01-01' } as Partial<Subscription>;
  const carpool = sub({ ...base, share: { role: 'owner', seats: 2, members: [{ id: 'm', name: 'A', share: 30 }] } });
  const proxy = sub({ ...base, proxy: { forName: 'B' } } as Partial<Subscription>);
  assert.equal(contributionOn(st, carpool, '2026-10-15', undefined, true), 30);
  assert.equal(contributionOn(st, carpool, '2026-10-15'), 0);
  assert.equal(contributionOn(st, proxy, '2026-10-15', undefined, true), 0);
  const phased = sub({ ...carpool, phases: [{ ...carpool, phases: undefined, startDate: '2026-01-01' }] } as unknown as Partial<Subscription>);
  assert.equal(contributionOn(st, phased, '2026-10-15', undefined, true), 30);
  assert.equal(contributionOn(st, phased, '2026-10-15'), 0);
});

test('月度支出图窗口：六种范围的起止月（#15）', () => {
  const edges = (today: string, period: Parameters<typeof spendingMonths>[1]) => {
    const months = spendingMonths(today, period);
    return [months.length, months[0], months[months.length - 1]];
  };
  assert.deepEqual(edges('2026-11-09', 'extended'), [18, '2025-12-01', '2027-05-01']);
  assert.deepEqual(edges('2026-11-09', 'year'), [12, '2026-01-01', '2026-12-01']);
  assert.deepEqual(edges('2026-11-09', 'past12'), [12, '2025-12-01', '2026-11-01']);
  assert.deepEqual(edges('2026-11-09', 'next12'), [12, '2026-11-01', '2027-10-01']);
  assert.deepEqual(edges('2026-11-09', 'lastYear'), [12, '2025-01-01', '2025-12-01']);
  assert.deepEqual(edges('2026-11-09', 'nextYear'), [12, '2027-01-01', '2027-12-01']);
  // 记住的是相对含义：跨年后「今年」自动变成新的一年
  assert.deepEqual(edges('2027-01-01', 'year'), [12, '2027-01-01', '2027-12-01']);
  assert.deepEqual(edges('2027-01-01', 'lastYear'), [12, '2026-01-01', '2026-12-01']);
  // 月末不漂移，跨年不重复不跳月
  assert.deepEqual(edges('2027-01-31', 'past12'), [12, '2026-02-01', '2027-01-01']);
  assert.deepEqual(edges('2026-12-31', 'next12'), [12, '2026-12-01', '2027-11-01']);
  for (const period of ['extended', 'year', 'past12', 'next12'] as const) assert.ok(spendingMonths('2028-02-29', period).includes('2028-02-01'), period);
  for (const period of ['extended', 'past12', 'next12', 'lastYear', 'year', 'nextYear'] as const) {
    assert.ok(isSpendingPeriod(period), period);
    const months = spendingMonths('2028-02-29', period);
    assert.equal(new Set(months).size, months.length, period);
    assert.deepEqual([...months].sort(), months, period);
  }
});

test('月度支出图默认选中：含当月选当月，去年选 12 月，明年选 1 月，存值无效不当范围（#15）', () => {
  const keys = (today: string, period: Parameters<typeof spendingMonths>[1]) => spendingMonths(today, period).map((m) => m.slice(0, 7));
  assert.equal(spendingFocus(keys('2026-11-09', 'past12'), '2026-11'), '2026-11');
  assert.equal(spendingFocus(keys('2026-11-09', 'lastYear'), '2026-11'), '2025-12');
  assert.equal(spendingFocus(keys('2026-11-09', 'nextYear'), '2026-11'), '2027-01');
  assert.equal(isSpendingPeriod('2026'), false);
  assert.equal(isSpendingPeriod(''), false);
});

test('月度支出横轴：年份只写在显示出来的第一格和跨年后第一格，当月不另带年份', () => {
  // 用户反馈：「今年」范围里 26/1、2月…10月、26/11、12月，当月格式与左右不一致
  const marked = (today: string, period: Parameters<typeof spendingMonths>[1], shown?: (i: number) => boolean) => {
    const months = spendingMonths(today, period);
    const marks = spendingYearMark(months, shown);
    return months.filter((_, i) => marks[i]).map((m) => m.slice(0, 7));
  };
  assert.deepEqual(marked('2026-11-10', 'year'), ['2026-01']);
  assert.deepEqual(marked('2026-11-10', 'extended'), ['2025-12', '2026-01', '2027-01']);
  assert.deepEqual(marked('2026-11-10', 'next12'), ['2026-11', '2027-01']);
  // 手机抽稀（每 3 格显示一个）抽掉了一月：年份落在跨年后显示的第一格，不能整排都没有年份
  assert.deepEqual(
    marked('2026-11-10', 'extended', (i) => (17 - i) % 3 === 0),
    ['2026-02', '2027-02'],
  );
});

test('订阅分享指标：当天起订已扣款时按已覆盖期均摊，不归零也不掩盖缺汇率 NaN', () => {
  const today = '2026-12-15';
  const baseState = (s: Subscription, fx = FALLBACK_FX) => state([s], { settings: { ...DEFAULT_SETTINGS, baseCurrency: 'CNY' }, fx });

  // 当天起订的年付订阅（已扣 ¥74.94）：active=0、paid=365，月均与日均按 365 天均摊而非 0
  const yearly = sub({ name: 'CloudBox Yearly', price: 74.94, currency: 'CNY', cycle: { unit: 'year', every: 1 }, start: today });
  const yRes = subShareMetrics(baseState(yearly), yearly, today);
  assert.equal(yRes.active, 0);
  assert.equal(yRes.paid, 365);
  assert.equal(yRes.times, 1);
  assert.ok(Math.abs(yRes.perMonth - 74.94 / (365 / DAYS_PER_MONTH)) < 1e-6);
  assert.ok(Math.abs(yRes.perDay - 74.94 / 365) < 1e-6);

  // 当天起订的月付订阅（已扣 ¥74.94）：paid=31，按 31 天均摊
  const monthly = sub({ name: 'CloudBox Monthly', price: 74.94, currency: 'CNY', cycle: { unit: 'month', every: 1 }, start: today });
  const mRes = subShareMetrics(baseState(monthly), monthly, today);
  assert.equal(mRes.active, 0);
  assert.equal(mRes.paid, 31);
  assert.ok(Math.abs(mRes.perMonth - 74.94 / (31 / DAYS_PER_MONTH)) < 1e-6);
  assert.ok(Math.abs(mRes.perDay - 74.94 / 31) < 1e-6);

  // 当天买断（active=0 且 paid=0）：按最少 1 个月 / 1 天计算，不归零
  const lifetime = sub({ name: 'Lifetime App', price: 74.94, currency: 'CNY', cycle: { unit: 'lifetime', every: 1 }, start: today });
  const lRes = subShareMetrics(baseState(lifetime), lifetime, today);
  assert.equal(lRes.perMonth, 74.94);
  assert.equal(lRes.perDay, 74.94);

  // 当天起订但缺少汇率：total/perMonth/perDay 保持 NaN，不静默显示 0
  const missingFx = sub({ name: 'Unknown CCY', price: 10, currency: 'ZZZ', cycle: { unit: 'month', every: 1 }, start: today });
  const fRes = subShareMetrics(baseState(missingFx, { base: 'CNY', updated: today, rates: { CNY: 1 } }), missingFx, today);
  assert.ok(Number.isNaN(fRes.total));
  assert.ok(Number.isNaN(fRes.perMonth));
  assert.ok(Number.isNaN(fRes.perDay));

  // 尚未开始的订阅：无扣款时总额与均摊均为 0
  const upcoming = sub({ name: 'Future Sub', price: 74.94, currency: 'CNY', cycle: { unit: 'month', every: 1 }, start: '2026-12-20' });
  const uRes = subShareMetrics(baseState(upcoming), upcoming, today);
  assert.equal(uRes.status, 'upcoming');
  assert.equal(uRes.total, 0);
  assert.equal(uRes.perMonth, 0);
  assert.equal(uRes.perDay, 0);
});

test('settings exchange rates reflect live phases and base currency, without guessing missing quotes (#64)', () => {
  const day = '2026-12-01';
  const aud = state(
    [
      sub({ currency: 'AUD' }),
      sub({ currency: 'USD' }),
      sub({ currency: 'USD' }),
      sub({ currency: 'JPY', status: 'paused' }),
      sub({ currency: 'CHF', end: '2026-11-30' }),
      sub({ currency: 'XXX' }),
      sub({
        currency: 'CNY',
        phases: [
          { ...sub({ currency: 'CAD' }), end: '2026-06-30' },
          { ...sub({ currency: 'EUR', start: '2026-07-01' }), end: '2026-12-31' },
          { ...sub({ currency: 'GBP', start: '2026-11-01' }), end: '2026-12-31' },
          sub({ currency: 'CNY', start: '2027-01-01' }),
        ],
      }),
    ],
    {
      settings: { ...DEFAULT_SETTINGS, baseCurrency: 'AUD' },
      fx: { base: 'USD', rates: { USD: 1, AUD: 1.5, EUR: 0.75, GBP: 0.6 }, fetchedAt: day },
    },
  );
  assert.deepEqual(subscriptionRates(aud, day), [
    { currency: 'EUR', rate: 2 },
    { currency: 'GBP', rate: 2.5 },
    { currency: 'USD', rate: 1.5 },
    { currency: 'XXX', rate: null },
  ]);
  aud.settings.baseCurrency = 'USD';
  assert.deepEqual(subscriptionRates(aud, day)[0], { currency: 'AUD', rate: 1 / 1.5 });
  aud.settings.baseCurrency = 'JPY';
  assert.ok(subscriptionRates(aud, day).every((q) => q.rate === null));
  assert.deepEqual(subscriptionRates(state([sub({})]), day), []);
  assert.deepEqual(subscriptionRates(state([]), day), []);
});

test('60-day checkup separates optional renewals from automatic charges (#63)', (ctx) => {
  setLocale('en-AU', [flatten('core', core)]);
  ctx.after(() => setLocale('en', []));
  const day = '2026-12-01';
  const auto = sub({ name: 'Auto', currency: 'AUD', price: 134.28 });
  const other = sub({ name: 'Second', currency: 'AUD', price: 175 });
  const manual = sub({ name: 'Manual', currency: 'AUD', renewal: 'manual', nextDue: '2027-01-01', price: 18 });
  const window = (...subs: Subscription[]) =>
    insights(state(subs, { settings: { ...DEFAULT_SETTINGS, baseCurrency: 'AUD' } }), day).find((i) => i.id === 'yearly-window');
  const mixed = window(auto, manual, other)!;
  assert.equal(mixed.subs?.length, 3);
  assert.match(mixed.body, /Automatic charges \(2\).*309\.28/);
  assert.match(mixed.body, /Manual renewals \(1\).*18\.00/);
  assert.match(mixed.body, /If all renewed.*327\.28/);
  assert.deepEqual(
    mixed.renewals?.map((row) => row.kind),
    ['auto', 'manual', 'all'],
  );
  assert.deepEqual(
    mixed.renewals?.map((row) => row.count),
    [2, 1, undefined],
  );
  const lines = mixed.body.split('\n');
  mixed.renewals?.forEach((row, index) => assert.ok(row.amount && lines[index].endsWith(row.amount)));
  assert.deepEqual(
    window(manual)?.renewals?.map((row) => row.kind),
    ['manual'],
  );
  assert.match(window(auto, { ...manual, currency: 'XYZ' })!.renewals!.at(-1)!.amount, /XYZ/);
  assert.doesNotMatch(window(auto)!.body, /Manual|If all/);
  assert.doesNotMatch(window(manual)!.body, /Automatic|If all/);
  assert.match(window({ ...manual, nextDue: day })!.body, /Manual/);
  assert.match(window({ ...manual, nextDue: '2027-01-30' })!.body, /Manual/);
  assert.equal(window({ ...manual, nextDue: '2027-01-31' }), undefined);
  assert.equal(window({ ...manual, nextDue: '2026-11-30' }), undefined);
  assert.equal(window({ ...manual, cycle: { unit: 'month', every: 1 } }), undefined);
  assert.match(window(auto, { ...manual, currency: 'XYZ' })!.body, /XYZ/);
  assert.match(window({ ...auto, settlement: 'separate' })!.body, /Bills due/);
  const phased = sub({
    phases: [
      { start: '2026-01-01', price: 18, currency: 'AUD', cycle: manual.cycle, renewal: 'manual', nextDue: '2027-01-01' },
      { start: '2027-04-01', price: 999, currency: 'USD', cycle: { unit: 'month', every: 1 } },
    ],
  });
  assert.equal(window(phased), undefined, 'a scheduled plan change closes the old manual phase');
});

test('checkup uses outstanding amounts through the last bill and ignores free renewals (#63)', (ctx) => {
  setLocale('en-AU', [flatten('core', core)]);
  ctx.after(() => setLocale('en', []));
  const today = '2026-12-01';
  const body = (...subs: Subscription[]) => insights(state(subs), today).find((i) => i.id === 'yearly-window')?.body ?? '';
  const manual = sub({ renewal: 'manual', price: 18, nextDue: '2027-01-01' });
  const bill = sub({ price: 100, settlement: 'separate' });
  const prepaid = (period: string, amount: number) => ({ ...bill, payments: [{ date: '2026-11-01', amount, periods: [period] }] });
  assert.equal(body(prepaid('2028-01-01', 100), manual), body(manual), 'inferred paid before tracking');
  assert.equal(body(prepaid('2027-01-01', 100)), '');
  assert.match(body(prepaid('2027-01-01', 40)), /Bills due \(1\).*60\.00/);
  assert.match(body({ ...bill, end: '2027-01-31' }), /Bills due \(1\).*100\.00/);
  assert.equal(body({ ...manual, price: 0 }, bill), body(bill));
  assert.equal(body({ ...manual, price: 0 }), '');
  assert.equal(body({ ...bill, end: '2026-12-20' }), '');
  const late = sub({ start: '2025-12-05', price: 100, cancelLeadDays: 7 });
  assert.match(body(cancelAtEnd(late, '2027-12-04', today)), /Automatic charges \(1\).*100\.00/);
  assert.match(body(sub({ billing: 'postpaid', price: 365, end: '2026-12-20' })), /Automatic charges \(1\).*354\.00/);
  const ended = sub({ billing: 'postpaid', price: 365, end: '2026-11-29' });
  assert.match(body(ended), /Automatic charges \(1\).*333\.00/);
  assert.equal(body({ ...ended, proxy: { forName: 'Fictional' } }), '');
  assert.equal(body(sub({ start: '2027-01-01' })), '');
  assert.match(body(sub({ status: 'trial', trialEnd: '2026-12-15', price: 199 })), /Automatic charges \(1\).*199\.00/);
  assert.equal(body(sub({ status: 'trial', trialEnd: '2026-12-15', end: '2026-12-14' })), '');
});

test('current FX is shared by all pending renewals today, without changing historical valuation (#63)', (ctx) => {
  setLocale('en-AU', [flatten('core', core)]);
  ctx.after(() => setLocale('en', []));
  const today = '2026-12-01';
  const auto = sub({ start: '2025-12-01', price: 100 });
  const manual = sub({ ...auto, id: 'manual', renewal: 'manual', nextDue: today });
  const st = state([auto, manual], {
    settings: { ...DEFAULT_SETTINGS, baseCurrency: 'AUD' },
    fx: { base: 'USD', fetchedAt: today, rates: { USD: 1, AUD: 1.5 } },
    fxHistory: { '2026-11-30': { USD: 1, AUD: 2 } },
  });
  const body = () => insights(st, today).find((i) => i.id === 'yearly-window')!.body;
  assert.match(body(), /Automatic charges \(1\).*150\.00\nManual renewals \(1\).*150\.00\nIf all renewed.*300\.00/);
  auto.payments = [{ date: today, amount: 100 }];
  assert.doesNotMatch(body(), /Automatic|If all/);
});

test('a scheduled change to a manual annual plan appears once and never as automatic (#63)', (ctx) => {
  setLocale('en-AU', [flatten('core', core)]);
  ctx.after(() => setLocale('en', []));
  const s = sub({
    phases: [
      { start: '2026-01-01', end: '2026-12-31', price: 8, currency: 'USD', cycle: { unit: 'month', every: 1 } },
      { start: '2027-01-01', price: 200, currency: 'USD', cycle: { unit: 'year', every: 1 }, renewal: 'manual', nextDue: '2028-01-01' },
    ],
  });
  const window = (day: string) => insights(state([s]), day).find((i) => i.id === 'yearly-window');
  assert.match(window('2026-12-01')!.body, /^Manual renewals \(1\).*200\.00$/);
  assert.equal(window('2027-01-01'), undefined, 'first period already in effect');
});

test('foreign quotes drop stopped overlaps and included services (#64)', () => {
  const today = '2026-12-01';
  const parent = sub({ id: 'parent' });
  const gift = sub({ price: 0, currency: 'JPY', bundle: { parentId: parent.id } });
  const overlap = switchPlan(sub({ currency: 'EUR' }), '2026-11-01', { price: 20, currency: 'GBP', cycle: parent.cycle }, '2027-01-31');
  const codes = (s: Subscription) => subscriptionRates(state([parent, gift, s]), today).map((q) => q.currency);
  assert.deepEqual(codes(overlap), ['EUR', 'GBP']);
  assert.deepEqual(codes(stopSubscription(overlap, today, 'cancel')), []);
  assert.deepEqual(codes(stopUndated(overlap, 'terminate', today)), []);
});

test('parallel phases keep the earlier charge and a distinct same-day manual renewal (#63)', () => {
  const today = '2026-12-01';
  const overlap = (nextDue: string) =>
    sub({
      phases: [
        { start: '2025-12-15', end: '2027-01-31', price: 150, currency: 'USD', cycle: { unit: 'year', every: 1 } },
        { start: '2026-02-01', price: 18, currency: 'USD', cycle: { unit: 'year', every: 1 }, renewal: 'manual', nextDue },
      ],
    });
  const events = (due: string, until?: string, overdue = false) => nextRenewals(overlap(due), today, until, overdue).map(({ date, kind }) => [date, kind]);
  const charge = ['2026-12-15', 'auto'];
  assert.deepEqual(events('2027-02-01', '2027-01-15'), [charge]);
  assert.deepEqual(events('2027-02-01'), [charge, ['2027-02-01', 'manual']]);
  assert.deepEqual(events('2026-12-15'), [charge, ['2026-12-15', 'manual']]);
  assert.deepEqual(events('2026-11-30'), [charge]);
  assert.deepEqual(events('2026-11-30', undefined, true), [['2026-11-30', 'manual'], charge]);
  const same = insights(state([overlap('2026-12-15')]), today).find((i) => i.id === 'yearly-window')!;
  assert.equal(same.subs?.length, 1);
  assert.equal(same.body.split('\n').length, 3);
});
