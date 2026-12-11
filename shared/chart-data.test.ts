import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OTHER, flowGraph, flowLayout, flowLevels, flowShares, netByItem, roundShares, shareProfile, streamLayers, waterfallDomain } from './chart-data.ts';

const row = (from: string, to: string, value: number) => ({ from, fromLabel: from, to, toLabel: to, value });

test('flowGraph 合并同一对节点，左右合计相等，非正数丢弃', () => {
  const g = flowGraph([
    row('Visa', '影音', 10),
    row('Visa', '影音', 5),
    row('Visa', 'AI', 20),
    row('PayPal', 'AI', 8),
    row('PayPal', '工具', -3),
    row('PayPal', '工具', 0),
  ]);
  assert.deepEqual(
    g.left.map((n) => [n.key, n.value]),
    [
      ['Visa', 35],
      ['PayPal', 8],
    ],
  );
  assert.deepEqual(
    g.right.map((n) => [n.key, n.value]),
    [
      ['AI', 28],
      ['影音', 15],
    ],
  );
  assert.equal(g.total, 43);
  assert.equal(
    g.links.reduce((a, l) => a + l.value, 0),
    43,
  );
  assert.deepEqual(g.links.find((l) => l.from === 'Visa' && l.to === '影音')?.value, 15);
});

test('flowGraph 超过上限的小项并进其他，恰好多一项时不合并', () => {
  const rows = ['a', 'b', 'c', 'd'].map((k, i) => row(k, 'x', 10 - i));
  const folded = flowGraph(rows, 3);
  assert.deepEqual(
    folded.left.map((n) => n.key),
    ['a', 'b', OTHER],
  );
  assert.equal(folded.left[2].value, 8 + 7);
  assert.equal(folded.links.find((l) => l.from === OTHER)?.value, 15);
  assert.equal(flowGraph(rows, 4).left.length, 4);
});

test('shareProfile 按各期占比，少于 3 条轴或一期为空时不画', () => {
  const axes = shareProfile(
    [
      { key: 'AI', value: 60 },
      { key: '影音', value: 30 },
      { key: '工具', value: 10 },
    ],
    [
      { key: 'AI', value: 10 },
      { key: '影音', value: 10 },
    ],
  );
  assert.deepEqual(
    axes.map((x) => x.key),
    ['AI', '影音', '工具'],
  );
  assert.equal(axes[0].a, 0.6);
  assert.equal(axes[0].b, 0.5);
  assert.equal(axes[2].b, 0);
  assert.deepEqual(shareProfile([{ key: 'AI', value: 1 }], [{ key: 'AI', value: 1 }]), []);
  assert.deepEqual(shareProfile([], [{ key: 'AI', value: 1 }]), []);
});

test('shareProfile 轴超过上限时其余并进其他，占比合计仍为 1', () => {
  const xs = Array.from({ length: 9 }, (_, i) => ({ key: `c${i}`, value: 9 - i }));
  const axes = shareProfile(xs, xs, 7);
  assert.equal(axes.length, 7);
  assert.equal(axes[6].key, OTHER);
  assert.ok(Math.abs(axes.reduce((a, x) => a + x.a, 0) - 1) < 1e-9);
});

test('streamLayers 每列对称于 0，层厚等于数值', () => {
  const s = streamLayers([
    new Map([
      ['a', 4],
      ['b', 2],
    ]),
    new Map([['b', 6]]),
  ]);
  assert.deepEqual(s.keys, ['b', 'a']);
  assert.equal(s.peak, 6);
  assert.equal(s.y0[0][0], -3);
  assert.equal(s.y1[1][0], 3);
  assert.equal(s.y1[1][1] - s.y0[1][1], 0);
  assert.equal(s.y0[0][1], -3);
});

test('waterfallDomain 截断纵轴让变化量可见，且包住所有累计值', () => {
  const { lo, hi } = waterfallDomain([2000, 2100, 2080, 2150]);
  assert.ok(lo > 1700 && lo < 2000);
  assert.ok(hi > 2150);
  assert.deepEqual(waterfallDomain([]), { lo: 0, hi: 1 });
  assert.equal(waterfallDomain([0.5, 0.6]).lo, 0);
});

test('netByItem 退款只抵本订阅，不冲减同组其他订阅（与构成卡同口径）', () => {
  const rows = netByItem([
    { id: 'a', from: 'visa', to: 'AI', value: 100 },
    { id: 'b', from: 'visa', to: 'AI', value: -30 },
    { id: 'c', from: 'visa', to: 'AI', value: 50 },
    { id: 'c', from: 'visa', to: 'AI', value: -20 },
  ]);
  assert.deepEqual(
    rows.map((r) => [r.id, r.value]),
    [
      ['a', 100],
      ['c', 30],
    ],
  );
  const g = flowGraph(rows.map((r) => ({ ...r, fromLabel: r.from, toLabel: r.to })));
  assert.equal(g.right[0].value, 130);
});

test('flowLevels 三层：每层合计相等，订阅只留前几名，其余并进各自分类下的其他', async () => {
  const { flowLevels } = await import('./chart-data.ts');
  const r = (m: string, c: string, s: string, v: number) => ({ path: [m, c, s], labels: [m, c, s], value: v });
  const g = flowLevels(
    [
      r('visa', 'AI', 'a', 50),
      r('visa', 'AI', 'b', 5),
      r('visa', 'AI', 'c', 4),
      r('pp', '影音', 'd', 30),
      r('pp', '影音', 'e', 3),
      r('visa', '工具', 'f', 2),
      r('pp', 'AI', 'a', 10),
      r('pp', 'AI', 'x', -9),
    ],
    [6, 7, 2],
  );
  const sum = (lv: number) => g.levels[lv].reduce((a, n) => a + n.value, 0);
  assert.equal(g.total, 104);
  assert.deepEqual([sum(0), sum(1), sum(2)], [104, 104, 104]);
  // 前两名 a、d 保留；AI 下 b、c 并成其他；影音下只并 e 一项、工具下只并 f 一项，直接显示
  assert.deepEqual(
    g.levels[2].map((n) => [n.key, n.value]),
    [
      ['a', 60],
      [OTHER + 'AI', 9],
      ['d', 30],
      ['e', 3],
      ['f', 2],
    ],
  );
  assert.equal(
    g.links.filter((l) => l.level === 0).reduce((a, l) => a + l.value, 0),
    104,
  );
  assert.equal(
    g.links.filter((l) => l.level === 1).reduce((a, l) => a + l.value, 0),
    104,
  );
  assert.equal(g.links.find((l) => l.level === 0 && l.from === 'pp' && l.to === 'AI')?.value, 10);
});

test('roundShares 取整后相加正好 100，同额的项显示同一个数', () => {
  assert.deepEqual(roundShares([2, 1, 1], 4), [50, 25, 25]);
  assert.deepEqual(roundShares([0.4, 99.6], 100), [0, 100]);
  assert.deepEqual(roundShares([0.1, 0.2], 0.3), [33, 67]);
  assert.deepEqual(roundShares([5, 0], 0), [0, 0]);
  // 两笔同额抢一个余数：都不补，宁可合计差 1，也不让同额显示不同、或让小项越过大项
  assert.deepEqual(roundShares([1, 1, 1], 3), [33, 33, 33]);
  assert.deepEqual(roundShares([5.5, 5.5, 89], 100), [5, 5, 89]);
  assert.deepEqual(roundShares([5.6, 5.6, 5.4, 83.4], 100), [6, 6, 5, 83]);
});

test('flowShares 每层节点合计 100%，节点唯一的出线或入线与节点同数，同额节点同数', () => {
  const g = flowLevels(
    [
      { path: ['a', 'x', '1'], labels: ['A', 'X', 'S1'], value: 50.5 },
      { path: ['b', 'x', '2'], labels: ['B', 'X', 'S2'], value: 24.75 },
      { path: ['b', 'y', '3'], labels: ['B', 'Y', 'S3'], value: 24.75 },
    ],
    [5, 6, 8],
  );
  const s = flowShares(g);
  g.levels.forEach((nodes, lv) =>
    assert.equal(
      nodes.reduce((a, n) => a + s.get(`${lv}\u0001${n.key}`)!, 0),
      100,
    ),
  );
  // A 只有一条出线，S3 只有一条入线：同一笔钱同一个数
  assert.equal(s.get('0\u0001a\u0001x'), s.get('0\u0001a'));
  assert.equal(s.get('1\u0001y\u00013'), s.get('2\u00013'));
  assert.equal(s.get('2\u00012'), s.get('2\u00013'));
});

function assertFlowLayoutInvariants(g: ReturnType<typeof flowLevels>, layout: ReturnType<typeof flowLayout>, barGap = 8, labelGap = 36) {
  assert.ok(layout.k > 0);
  assert.ok(layout.height >= 320);
  g.levels.forEach((nodes, lv) => {
    const pos = nodes.map((nd) => {
      const p = layout.nodes[lv].get(nd.key)!;
      assert.ok(p, `missing pos lv=${lv} key=${nd.key}`);
      assert.ok(Math.abs(p.len - nd.value * layout.k) < 1e-9, '条高严格按金额比例');
      assert.ok(Math.abs(p.mid - (p.o + p.len / 2)) < 1e-9, '标签中点与色条中点严格重合');
      return p;
    });
    if (!pos.length) return;
    assert.ok(pos[0].o >= -1e-6, '首个色条不越上界');
    assert.ok(pos[0].mid >= labelGap / 2 - 1e-6, '首个标签不越上界');
    const last = pos[pos.length - 1];
    assert.ok(last.o + last.len <= layout.height + 1e-6, '末个色条不越下界');
    assert.ok(last.mid + labelGap / 2 <= layout.height + 1e-6, '末个标签不越下界');
    for (let i = 1; i < pos.length; i++) {
      assert.ok(pos[i].mid - pos[i - 1].mid >= labelGap - 1e-6, `同层标签间距不足 lv=${lv} i=${i}`);
      assert.ok(pos[i].o - (pos[i - 1].o + pos[i - 1].len) >= barGap - 1e-6, `同层色条间距不足 lv=${lv} i=${i}`);
    }
  });
}

test('flowLayout：Issue #45 大额分支叠加多个小额节点时，标签与色条严格对齐且不跨分类错位', () => {
  const r = (m: string, c: string, s: string, v: number) => ({ path: [m, c, s], labels: [m, c, s], value: v });
  const g = flowLevels(
    [
      r('m1', '健康', '乐刻运动', 2000),
      r('m1', '健康', '练练健身', 87),
      r('m1', 'AI', 'ChatGPT Plus', 393),
      r('m2', 'AI', 'ChatGPT Plus', 107),
      r('m2', 'AI', 'Google Gemini', 300),
      r('m2', 'AI', 'X Premium', 70),
      r('m1', '效率', 'WPS', 350),
      r('m1', '效率', '滴答清单', 120),
      r('m1', '效率', 'Notion', 180),
      r('m1', '效率', 'Raycast', 100),
      r('m1', '媒体', 'A', 300),
      r('m1', '媒体', 'B', 100),
      r('m1', '媒体', 'C', 50),
      r('m1', '工具', 'IDM', 180),
      r('m1', '工具', '小工具', 40),
      r('m1', '影音', 'Spotify', 120),
      r('m1', '云服务', 'iCloud', 80),
    ],
    [5, 6, 8],
  );
  const layout = flowLayout(g);
  assertFlowLayoutInvariants(g, layout);
  // 「健康」下最后一个色条必须完全位于「AI」首个订阅的标签之上，不会把 AI 标签推到健康色条旁边
  const healthEnd = layout.nodes[2].get('练练健身')!;
  const aiFirst = layout.nodes[2].get('ChatGPT Plus')!;
  assert.ok(aiFirst.mid > healthEnd.o + healthEnd.len);
  // 中间层「健康」「AI」应对齐各自子项区间附近（不缩在图中央）
  const healthCat = layout.nodes[1].get('健康')!;
  const aiCat = layout.nodes[1].get('AI')!;
  const gym = layout.nodes[2].get('乐刻运动')!;
  assert.ok(Math.abs(healthCat.mid - gym.mid) < 20);
  assert.ok(Math.abs(aiCat.mid - layout.nodes[2].get('Google Gemini')!.mid) < 30);
});

test('flowLayout：极端偏斜（95% 单项）、均等 14 项、左层最长与空图都保持不变式', () => {
  const r = (m: string, c: string, s: string, v: number) => ({ path: [m, c, s], labels: [m, c, s], value: v });
  // 极端偏斜：1 个大项 + 13 个极小项
  const skewed = flowLevels(
    [r('m1', 'c1', 's0', 9500), ...Array.from({ length: 13 }, (_, i) => r(i % 2 ? 'm2' : 'm1', `c${(i % 5) + 2}`, `s${i + 1}`, 38))],
    [5, 6, 8],
  );
  const skewedLayout = flowLayout(skewed);
  assertFlowLayoutInvariants(skewed, skewedLayout);
  assert.ok(skewed.total * skewedLayout.k >= 239.9, '极端偏斜时保底带子总厚度');

  // 14 个均等项：保持标准高度不额外拉长
  const even = flowLevels(
    Array.from({ length: 14 }, (_, i) => r(`m${i % 2}`, `c${i % 6}`, `s${i}`, 100)),
    [5, 6, 8],
  );
  const evenLayout = flowLayout(even);
  assertFlowLayoutInvariants(even, evenLayout);
  assert.equal(evenLayout.height, 14 * 36);

  // 第一层节点最多（左层定锚、向右对齐）
  const leftAnchor = flowLevels(
    [r('m1', 'c1', 's1', 900), r('m2', 'c1', 's1', 10), r('m3', 'c2', 's2', 10), r('m4', 'c2', 's2', 10), r('m5', 'c2', 's2', 10)],
    [5, 6, 8],
  );
  const leftLayout = flowLayout(leftAnchor);
  assertFlowLayoutInvariants(leftAnchor, leftLayout);
  // c2 与 s2 只接底部的 m3–m5，向右对齐后应落在图下半区而非贴顶
  assert.ok(leftLayout.nodes[1].get('c2')!.mid > leftLayout.nodes[1].get('c1')!.mid);
  assert.ok(Math.abs(leftLayout.nodes[2].get('s2')!.mid - leftLayout.nodes[1].get('c2')!.mid) < 1);

  // 小而均衡的图走 kMax 快速分支，保持最小高度 320
  const balanced = flowLevels([r('m1', 'c1', 's1', 50), r('m2', 'c2', 's2', 50)], [5, 6, 8]);
  const balancedLayout = flowLayout(balanced);
  assertFlowLayoutInvariants(balanced, balancedLayout);
  assert.equal(balancedLayout.height, 320);
  assert.ok(Math.abs(balanced.total * balancedLayout.k - (320 - 8)) < 1e-6);

  // 中间层定锚：同时向左和向右松弛对齐
  const midAnchor = flowLayout({
    levels: [
      [
        { key: 'm1', label: 'M1', value: 80 },
        { key: 'm2', label: 'M2', value: 20 },
      ],
      [
        { key: 'c1', label: 'C1', value: 70 },
        { key: 'c2', label: 'C2', value: 10 },
        { key: 'c3', label: 'C3', value: 10 },
        { key: 'c4', label: 'C4', value: 10 },
      ],
      [
        { key: 's1', label: 'S1', value: 80 },
        { key: 's2', label: 'S2', value: 20 },
      ],
    ],
    links: [
      { level: 0, from: 'm1', to: 'c1', value: 70 },
      { level: 0, from: 'm1', to: 'c2', value: 10 },
      { level: 0, from: 'm2', to: 'c3', value: 10 },
      { level: 0, from: 'm2', to: 'c4', value: 10 },
      { level: 1, from: 'c1', to: 's1', value: 70 },
      { level: 1, from: 'c2', to: 's1', value: 10 },
      { level: 1, from: 'c3', to: 's2', value: 10 },
      { level: 1, from: 'c4', to: 's2', value: 10 },
    ],
    total: 100,
  });
  assert.ok(midAnchor.nodes[0].get('m2')!.mid > midAnchor.nodes[1].get('c2')!.mid);
  assert.ok(midAnchor.nodes[2].get('s2')!.mid > midAnchor.nodes[1].get('c2')!.mid);

  // 单节点层、混有空层、孤立节点、无效连线以及 barGap > labelGap 自定义参数都能安全排布
  const mixed = flowLayout(
    {
      levels: [
        [{ key: 'only', label: 'Only', value: 100 }],
        [],
        [
          { key: 'a', label: 'A', value: 60 },
          { key: 'b', label: 'B', value: 40 },
        ],
      ],
      links: [
        { level: 0, from: 'only', to: 'missing', value: 50 },
        { level: 0, from: 'only', to: 'a', value: -10 },
      ],
      total: 100,
    },
    { barGap: 40, labelGap: 20, minHeight: 200, minBody: 120 },
  );
  assert.ok(mixed.k > 0);
  assert.equal(mixed.nodes[1].size, 0);
  assert.ok(mixed.nodes[2].get('b')!.o - (mixed.nodes[2].get('a')!.o + mixed.nodes[2].get('a')!.len) >= 40 - 1e-6);

  // 空图和非有限合计不崩溃
  const empty = flowLayout({ levels: [[], [], []], links: [], total: 0 });
  assert.equal(empty.k, 0);
  assert.equal(empty.height, 320);
  assert.equal(flowLayout({ levels: [[{ key: 'a', label: 'A', value: 1 }]], links: [], total: Number.POSITIVE_INFINITY }).k, 0);
});
