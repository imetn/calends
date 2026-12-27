import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chargesBetween, nextCharge, subError } from './billing.ts';
import { childrenOf } from './bundle.ts';
import { listHaystack } from './list-scope.ts';
import { maskForPublic } from './mask.ts';
import { cashVsAccrual, yearReview } from './metrics.ts';
import { buildLinkedSubRecord, cleanPerks, cleanResales, hasPerksOrBundles, perkStatus, resaleRows, resalesForChild, resolveResaleOwner } from './perks.ts';
import { allOutlook, monthReport, scopeReport, spendPiecesBetween, yearOutlook } from './scope-report.ts';
import { prepareSubWrite } from './sub-write.ts';
import { netCost } from './transfers.ts';
import { DEFAULT_SETTINGS, type AppState, type Subscription } from './types.ts';

const fx = { base: 'USD' as const, rates: { USD: 1, CNY: 7, EUR: 0.9 }, fetchedAt: '2026-01-01' };

const mkSub = (id: string, o: Partial<Subscription> = {}): Subscription => ({
  id,
  name: id,
  category: 'Tools',
  tags: [],
  price: 10,
  currency: 'CNY',
  cycle: { unit: 'month', every: 1 },
  start: '2026-01-01',
  status: 'active',
  ...o,
});

const mkState = (subscriptions: Subscription[], baseCurrency = 'CNY'): AppState => ({
  subscriptions,
  methods: [
    { id: 'c1', name: 'Card A', kind: 'credit', currency: 'CNY' },
    { id: 'c2', name: 'Card B', kind: 'debit', currency: 'CNY' },
  ],
  settings: { ...DEFAULT_SETTINGS, baseCurrency },
  fx,
});

test('88VIP 倒赚 + 多卡负块 + 同卡原路退款：构成图无虚假正块且五视角严格一致', () => {
  const today = '2026-06-01';
  const netflix = mkSub('netflix', {
    name: 'Netflix',
    category: 'Media',
    price: 100,
    currency: 'CNY',
    cycle: { unit: 'year', every: 1 },
    methodId: 'c1',
    payments: [{ date: '2026-01-10', amount: 100, methodId: 'c1' }],
  });
  // 88VIP：两张卡拆付 ¥40 + ¥48，三笔附赠子订阅转卖合计 ¥90 → 净赚 ¥2
  const vip88 = mkSub('vip88', {
    name: '淘宝 88VIP',
    category: 'Shopping',
    price: 88,
    currency: 'CNY',
    cycle: { unit: 'year', every: 1 },
    methodId: 'c1',
    payments: [
      {
        date: '2026-01-05',
        amount: 88,
        funding: [
          { methodId: 'c1', amount: 40 },
          { methodId: 'c2', amount: 48 },
        ],
      },
    ],
    resales: [
      { id: 'r1', date: '2026-01-06', amount: 20, currency: 'CNY', item: '高德地图', subId: 'amap' },
      { id: 'r2', date: '2026-01-07', amount: 30, currency: 'CNY', item: '夸克网盘', subId: 'quark' },
      { id: 'r3', date: '2026-01-08', amount: 40, currency: 'CNY', item: '饿了么', subId: 'eleme' },
    ],
  });
  const amap = mkSub('amap', { name: '高德地图', price: 0, bundle: { parentId: 'vip88' } });
  // 同卡原路退款场景：卡 A 实付 100 原路退 100，卡 B 实付 50 → 卡 A 净额为 0，不能分摊出虚假正支出
  const dual = mkSub('dual', {
    name: 'Dual Card Plan',
    category: 'Cloud',
    price: 50,
    currency: 'CNY',
    cycle: { unit: 'year', every: 1 },
    methodId: 'c2',
    payments: [
      { date: '2026-02-01', amount: 100, methodId: 'c1' },
      { date: '2026-02-05', amount: -100, kind: 'refund', methodId: 'c1' },
      { date: '2026-02-10', amount: 50, methodId: 'c2' },
    ],
  });

  const st = mkState([netflix, vip88, amap, dual]);

  // 1. 详情净成本：88VIP 服务商实付 88，转卖回血 90，净赚 2（net = -2），年付按 12 个月已付期均摊
  const cost = netCost(st, vip88, today, 'CNY');
  assert.equal(cost.service, 88);
  assert.equal(cost.recovered, 90);
  assert.equal(cost.net, -2);
  assert.ok(cost.spreadDays >= 360, 'resale-only sub should keep paidServedDays denominator');
  assert.ok(Math.abs(cost.perMonth - -2 / (cost.spreadDays / 30.4375)) < 1e-6);

  // 2. 反查子订阅回血（不重复计入全账本）
  assert.equal(resalesForChild('amap', st.subscriptions).length, 1);
  assert.equal(resalesForChild('amap', st.subscriptions)[0].owner.id, 'vip88');

  // 3. 全年净花费：Netflix 100 + 88VIP (88 - 90) + Dual 50 = 148
  const outlook = yearOutlook(st, today, 2026);
  assert.equal(outlook.current.total, 148);
  const review = yearReview(st, today, '2026');
  assert.equal(review.total, 148);
  assert.equal(review.charges, 4); // 转卖不增加服务商扣款笔数

  // 4. 构成图：88VIP 整体剔除（无虚假 ¥40 残留），Dual 仅剩卡 B ¥50（无卡 A 错摊），总正净支出严格 = 150
  const pieces = spendPiecesBetween(st, '2026-01-01', '2026-12-31', today);
  assert.equal(
    pieces.reduce((a, p) => a + p.amount, 0),
    150,
  );
  assert.equal(
    pieces.some((p) => p.sub.id === 'vip88'),
    false,
  );
  const dualPieces = pieces.filter((p) => p.sub.id === 'dual');
  assert.deepEqual(
    dualPieces.map((p) => [p.methodId, p.amount]),
    [['c2', 50]],
  );
});

test('spendPieces 边界：零权重纯买入回落 + 缺汇率不扩散 NaN', () => {
  const today = '2026-06-01';
  // 纯二手买入（无扣款块，零权重）
  const buyOnly = mkSub('buy-only', {
    price: 0,
    methodId: 'c1',
    cycle: { unit: 'lifetime', every: 1 },
    transfers: [{ kind: 'buy', date: '2026-02-01', amount: 80, currency: 'CNY' }],
  });
  const st1 = mkState([buyOnly]);
  const p1 = spendPiecesBetween(st1, '2026-01-01', '2026-12-31', today);
  assert.deepEqual(
    p1.map((p) => [p.sub.id, p.methodId, p.amount]),
    [['buy-only', 'c1', 80]],
  );

  // 缺汇率：本位币扣款已知，外币转卖缺汇率（XXX）→ 不把已知块缩放成 NaN
  const partialSub = mkSub('fx-miss', {
    price: 100,
    currency: 'CNY',
    cycle: { unit: 'year', every: 1 },
    methodId: 'c1',
    payments: [{ date: '2026-01-05', amount: 100, methodId: 'c1' }],
    resales: [{ id: 'rx', date: '2026-01-10', amount: 10, currency: 'XXX', item: '未知币种权益' }],
  });
  const st2 = mkState([partialSub]);
  const p2 = spendPiecesBetween(st2, '2026-01-01', '2026-12-31', today);
  assert.equal(p2.length, 1);
  assert.equal(p2[0].partial.incomplete, true);
  assert.equal(p2[0].partial.value, 100);
  assert.equal(p2[0].partial.unconverted.XXX, -10);
});

test('跨年迟收归属解析：12 月免费附赠 → 1 月转全价或解绑，1 月收款按 forDate 准确归父卡且能识别歧义', () => {
  const google = mkSub('google', { name: 'Google AI Ultra', price: 200, currency: 'USD', start: '2025-12-01', end: '2025-12-31' });
  const yt = mkSub('yt', {
    name: 'YouTube Premium',
    price: 14,
    currency: 'USD',
    start: '2025-12-01',
    phases: [
      { start: '2025-12-01', end: '2025-12-31', price: 0, currency: 'USD', cycle: { unit: 'month', every: 1 }, bundle: { parentId: 'google', follow: false } },
      { start: '2026-01-01', price: 14, currency: 'USD', cycle: { unit: 'month', every: 1 } },
    ],
  });
  const subs = [google, yt];

  // 1 月收 12 月转卖款：显式 forDate = 2025-12-15 → 归属 12 月父卡 google，且标记 crossPhase = true
  const resDec = resolveResaleOwner(yt, subs, '2026-01-05', '2025-12-15');
  assert.equal(resDec.kind, 'parent');
  if (resDec.kind === 'parent') {
    assert.equal(resDec.owner.id, 'google');
    assert.equal(resDec.crossPhase, true);
  }

  // 1 月收 1 月自费期款：归属子卡自身
  const resJan = resolveResaleOwner(yt, subs, '2026-01-10', '2026-01-10');
  assert.equal(resJan.kind, 'self');
  if (resJan.kind === 'self') assert.equal(resJan.owner.id, 'yt');

  // 无覆盖阶段日期：返回 ambiguous（禁止静默猜测）
  const resGap = resolveResaleOwner(yt, subs, '2025-11-01');
  assert.equal(resGap.kind, 'ambiguous');
  if (resGap.kind === 'ambiguous') assert.equal(resGap.reason, 'no-phase');
});

test('两阶段关联子卡构造 + prepareSubWrite：订 1 个月送 3 个月半价/免费，期满次日自动转全价脱离关联', () => {
  const today = '2026-02-01';
  const google = mkSub('google', {
    name: 'Google One',
    price: 20,
    currency: 'USD',
    cycle: { unit: 'month', every: 1 },
    start: '2026-01-01',
    end: '2026-01-31',
    methodId: 'c1',
  });
  const yt = buildLinkedSubRecord(
    {
      id: 'yt-promo',
      name: 'YouTube Premium',
      category: 'Media',
      price: 7,
      currency: 'USD',
      cycle: { unit: 'month', every: 1 },
      start: '2026-01-01',
      follow: false,
      end: '2026-03-31',
      after: { price: 14, currency: 'USD', cycle: { unit: 'month', every: 1 } },
    },
    google,
    google,
    '2026-01-10',
  );

  // 顶层镜像最后一段（全价、无 end、无 bundle），start 保留最早开始日
  assert.equal(yt.start, '2026-01-01');
  assert.equal(yt.price, 14);
  assert.equal(yt.end, undefined);
  assert.equal(yt.bundle, undefined);
  assert.equal(yt.phases?.length, 2);
  assert.equal(yt.phases![0].end, '2026-03-31');
  assert.deepEqual(yt.phases![0].bundle, { parentId: 'google', follow: false });
  assert.equal(yt.phases![1].start, '2026-04-01');
  assert.equal(yt.phases![1].bundle, undefined);

  const st = mkState([google], 'USD');
  const write = prepareSubWrite(undefined, yt, today, st);
  assert.equal(write.error, undefined);
  assert.ok(write.sub);

  // 阶段 1 期间 Google 仍能查到关联子卡；阶段 2 开始后自然脱离
  const subsAfter = [google, write.sub!];
  assert.equal(childrenOf('google', subsAfter, '2026-02-15').length, 1);
  assert.equal(childrenOf('google', subsAfter, '2026-04-01').length, 0);

  // 扣款：1-3 月 $7，4 月起自动 $14
  const cs = chargesBetween(write.sub!, '2026-01-01', '2026-05-01', today);
  assert.deepEqual(
    cs.map((c) => [c.date, c.amount]),
    [
      ['2026-01-01', 7],
      ['2026-02-01', 7],
      ['2026-03-01', 7],
      ['2026-04-01', 14],
      ['2026-05-01', 14],
    ],
  );
  assert.equal(nextCharge(write.sub!, '2026-03-15'), '2026-04-01');
});

test('Perk 状态优先级、校验、搜索索引、旧账零侵入与公开页完全脱敏', () => {
  const today = '2026-06-01';
  const activeParent = mkSub('p1', {
    name: 'Ultra',
    perks: [
      { id: 'k1', name: 'Colab 2000h/月', note: '闲鱼可出' },
      { id: 'k2', name: 'YouTube 半价资格', until: '2026-05-01', used: true },
      { id: 'k3', name: '一次性体检券', used: true },
    ],
    resales: [{ id: 'r1', date: '2026-06-01', amount: 50, currency: 'CNY', item: 'Colab 2000h/月', perkId: 'k1' }],
  });
  const pausedParent = mkSub('p2', { status: 'paused', pausedAt: '2026-05-01', perks: [{ id: 'k1', name: '权益' }] });
  const stoppedParent = mkSub('p3', { status: 'cancelled', end: '2026-05-01', perks: [{ id: 'k1', name: '未来过期权益', until: '2026-12-31' }] });

  // 状态优先级：主订阅停用 > 过期 > 主订阅暂停 > 已使用 > 生效中
  assert.equal(perkStatus(activeParent, activeParent.perks![0], today), 'active');
  assert.equal(perkStatus(activeParent, activeParent.perks![1], today), 'expired');
  assert.equal(perkStatus(activeParent, activeParent.perks![2], today), 'used');
  assert.equal(perkStatus(pausedParent, pausedParent.perks![0], today), 'paused');
  assert.equal(perkStatus(stoppedParent, stoppedParent.perks![0], today), 'ended');

  // 校验：perkId 与 subId 互斥、proxy 禁止 perks/resales、from > until 拒绝
  assert.ok(subError(mkSub('bad1', { resales: [{ id: 'r1', date: '2026-01-01', amount: 10, currency: 'CNY', item: 'x', perkId: 'k1', subId: 's1' }] })));
  assert.ok(subError(mkSub('bad2', { proxy: { forName: 'Bob' }, perks: [{ id: 'k1', name: 'x' }] })));
  assert.ok(subError(mkSub('bad3', { proxy: { forName: 'Bob' }, resales: [{ id: 'r1', date: '2026-01-01', amount: 10, currency: 'CNY', item: 'x' }] })));
  assert.ok(subError(mkSub('bad4', { perks: [{ id: 'k1', name: 'x', from: '2026-05-01', until: '2026-04-01' }] })));

  // 清理归一化
  assert.equal(cleanPerks([]), undefined);
  assert.equal(cleanResales([{ id: 'r1', date: '2026-01-01', forDate: '2026-01-01', amount: 10, currency: 'usd', item: ' Colab ' }])?.[0].currency, 'USD');
  assert.equal(cleanResales([{ id: 'r1', date: '2026-01-01', forDate: '2026-01-01', amount: 10, currency: 'usd', item: ' Colab ' }])?.[0].forDate, undefined);

  // 搜索索引覆盖权益名与备注；第 4 格判断准确
  const st = mkState([activeParent]);
  assert.ok(listHaystack(st, activeParent, today).includes('colab 2000h/月'));
  assert.ok(listHaystack(st, activeParent, today).includes('闲鱼可出'));
  assert.equal(hasPerksOrBundles([mkSub('plain')]), false);
  assert.equal(hasPerksOrBundles([activeParent]), true);

  // 当月回血在 selectionCash / cashVsAccrual / monthReport / scopeReport 中可见
  const sr = scopeReport(st, [activeParent], today);
  const trend = sr.blocks.find((b) => b.type === 'trend' && b.mode === 'scope');
  assert.ok(trend && trend.type === 'trend' && trend.mode === 'scope');
  const curMonth = trend.rows.find((r) => r.month === '2026-06');
  assert.equal(curMonth?.cash, 10 - 50); // 当月扣款 10 - 当月回血 50 = -40
  assert.equal(cashVsAccrual(st, today, 2, 0).at(-1)?.cash, -40);
  const mr = monthReport(st, '2026-06', today);
  const mh = mr.blocks.find((b) => b.type === 'headline' && b.mode === 'month');
  assert.ok(mh && mh.type === 'headline' && mh.mode === 'month' && mh.total === -40);

  // 公开页完全脱敏：perks 与 resales 均不下发，且公开统计按原价计算
  const pub = maskForPublic(st);
  assert.equal(pub.subscriptions[0].perks, undefined);
  assert.equal(pub.subscriptions[0].resales, undefined);
  assert.equal(allOutlook(pub, today).total.value, 60); // 1-6 月原价 6 * 10 = 60，不受回血影响
  assert.equal(allOutlook(st, today).total.value, 10); // 私有统计 60 - 50 = 10

  // 仅含 transfers 无 resales 的旧账：cashVsAccrual 不漂移
  const legacySub = mkSub('legacy', {
    price: 100,
    currency: 'CNY',
    cycle: { unit: 'year', every: 1 },
    transfers: [{ kind: 'sell', date: '2026-03-01', amount: 40, currency: 'CNY' }],
  });
  const legacySt = mkState([legacySub]);
  const legacyCa = cashVsAccrual(legacySt, today, 5, 0);
  assert.equal(legacyCa.find((r) => r.month === '2026-03')?.cash, 0);
  assert.equal(resaleRows(legacySt, '2026-01-01', '2026-12-31', today).length, 0);
});

test('旧账本 spendPieces 零漂移（transfers 与异卡退款均并入最大扣款块）+ transfers/resales 共存 + parallel/missing-parent 歧义', () => {
  const today = '2026-06-01';
  // 1. 多卡扣款 c1=100, c2=50 + 转让卖出 30（无 resales）→ 必须保持旧逻辑 c1=70, c2=50（非比例缩放 80/40）
  const transferOnly = mkSub('tr-only', {
    price: 150,
    currency: 'CNY',
    cycle: { unit: 'year', every: 1 },
    methodId: 'c1',
    payments: [
      { date: '2026-01-10', amount: 100, methodId: 'c1' },
      { date: '2026-02-10', amount: 50, methodId: 'c2' },
    ],
    transfers: [{ kind: 'sell', date: '2026-03-01', amount: 30, currency: 'CNY' }],
  });
  const trPieces = spendPiecesBetween(mkState([transferOnly]), '2026-01-01', '2026-12-31', today);
  assert.equal(trPieces.find((p) => p.methodId === 'c1')?.amount, 70);
  assert.equal(trPieces.find((p) => p.methodId === 'c2')?.amount, 50);

  // 2. 异卡退款 c3=-30（无 resales）→ 同样并入最大正块 c1=70, c2=50
  const refundOther = mkSub('rf-other', {
    price: 150,
    currency: 'CNY',
    cycle: { unit: 'year', every: 1 },
    methodId: 'c1',
    payments: [
      { date: '2026-01-10', amount: 100, methodId: 'c1' },
      { date: '2026-02-10', amount: 50, methodId: 'c2' },
      { date: '2026-03-05', amount: -30, kind: 'refund', methodId: 'c3' },
    ],
  });
  const rfPieces = spendPiecesBetween(mkState([refundOther]), '2026-01-01', '2026-12-31', today);
  assert.equal(rfPieces.find((p) => p.methodId === 'c1')?.amount, 70);
  assert.equal(rfPieces.find((p) => p.methodId === 'c2')?.amount, 50);

  // 3. transfers 与 resales 同时存在时的 netCost
  const combo = mkSub('combo', {
    price: 100,
    currency: 'CNY',
    cycle: { unit: 'year', every: 1 },
    payments: [{ date: '2026-01-01', amount: 100 }],
    transfers: [{ kind: 'buy', date: '2026-01-01', amount: 20, currency: 'CNY' }],
    resales: [{ id: 'rs-combo', date: '2026-02-01', amount: 50, currency: 'CNY', item: '权益包' }],
  });
  const nc = netCost(mkState([combo]), combo, today, 'CNY');
  assert.equal(nc.service, 100);
  assert.equal(nc.bought, 20);
  assert.equal(nc.recovered, 50);
  assert.equal(nc.net, 70);

  // 4. resolveResaleOwner 的 parallel 与 missing-parent 歧义分支
  const parentA = mkSub('pa', { price: 88 });
  const parallelChild = mkSub('pchild', {
    price: 10,
    phases: [
      { start: '2026-01-01', end: '2026-06-30', price: 0, currency: 'CNY', cycle: { unit: 'month', every: 1 }, bundle: { parentId: 'pa' } },
      { start: '2026-03-01', price: 10, currency: 'CNY', cycle: { unit: 'month', every: 1 } },
    ],
  });
  const parRes = resolveResaleOwner(parallelChild, [parentA, parallelChild], '2026-04-01');
  assert.equal(parRes.kind, 'ambiguous');
  if (parRes.kind === 'ambiguous') assert.equal(parRes.reason, 'parallel');

  const orphanChild = mkSub('ochild', {
    price: 0,
    bundle: { parentId: 'deleted-parent' },
  });
  const missRes = resolveResaleOwner(orphanChild, [orphanChild], '2026-04-01');
  assert.equal(missRes.kind, 'ambiguous');
  if (missRes.kind === 'ambiguous') assert.equal(missRes.reason, 'missing-parent');
});

test('perk icon 校验、归一化与非法值拦截', () => {
  const valid = mkSub('picon', {
    perks: [
      { id: 'p1', name: '优酷 VIP', icon: ' /brands/youku.webp ' },
      { id: 'p2', name: '电影券', icon: '🎬' },
      { id: 'p3', name: '自定义图标', icon: 'https://example.com/icon.png' },
      { id: 'p4', name: '空图标回落默认', icon: '   ' },
    ],
  });
  assert.equal(subError(valid), undefined);
  const cleaned = cleanPerks(valid.perks)!;
  assert.equal(cleaned[0].icon, '/brands/youku.webp');
  assert.equal(cleaned[1].icon, '🎬');
  assert.equal(cleaned[2].icon, 'https://example.com/icon.png');
  assert.equal('icon' in cleaned[3], false);

  assert.ok(subError(mkSub('bad-scheme', { perks: [{ id: 'p1', name: 'x', icon: 'javascript:alert(1)' }] })));
  assert.ok(subError(mkSub('bad-text', { perks: [{ id: 'p1', name: 'x', icon: 'too-long-text' }] })));
  assert.ok(subError(mkSub('bad-path', { perks: [{ id: 'p1', name: 'x', icon: '//evil.test/a.png' }] })));
});
