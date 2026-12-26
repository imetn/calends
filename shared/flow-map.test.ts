import assert from 'node:assert/strict';
import test from 'node:test';
import { bandScale, flowGraph, tallFlow, wideFlow, type FlowGraph, type FlowLayout, type FlowRow } from './flow-map.ts';
import type { PaymentMethod } from './types.ts';

const m = (id: string, kind: PaymentMethod['kind'], x: Partial<PaymentMethod> = {}): PaymentMethod => ({ id, name: id, kind, currency: 'CNY', ...x });
const methods = [
  m('visa', 'prepaid'),
  m('gate', 'prepaid'),
  m('wx', 'wechat'),
  m('cash', 'wechat', { parentId: 'wx' }),
  m('ali', 'alipay'),
  m('cmb', 'credit'),
  m('us', 'appstore'),
  m('cn', 'appstore'),
  m('jp', 'googleplay'),
  m('tr', 'appstore'),
];
const row = (key: string, value: number, methodId: string, fundingMethodId?: string, viaMethodId?: string): FlowRow => ({
  key,
  value,
  route: { methodId, viaMethodId, fundingMethodId },
});
const rows = [
  row('claude', 142, 'us', 'visa'),
  row('gemini', 35, 'us', 'visa'),
  row('gpt', 142, 'visa'),
  row('proxy', 15, 'gate'),
  row('domain', 0.5, 'gate'),
  row('student', 34, 'jp', 'gate'),
  row('phone', 49, 'wx', 'cash'),
  row('bike', 19, 'wx', 'cash'),
  row('icloud', 6, 'cn', 'cash', 'wx'),
  row('music', 5, 'cn', 'cash', 'wx'),
  row('notes', 4, 'cn', 'cmb', 'wx'),
  row('jd', 8, 'wx', 'cmb'),
  row('vps', 23, 'ali', 'cmb'),
  row('yt', 14, 'tr'),
];
const wide = (g: FlowGraph, width = 1080) =>
  wideFlow(g, {
    width,
    colWidths: [...Array.from({ length: g.cols }, () => 170), 260],
    heights: new Map([...g.nodes.map((n) => [n.key, 84] as const), ...g.strands.map((s) => [s.key, 44] as const)]),
    bandWidth: bandScale(g, 30, 150),
    gap: 6,
    groupGap: 16,
  });
const tall = (g: FlowGraph) =>
  tallFlow(g, {
    width: 330,
    heights: new Map([...g.nodes.map((n) => [n.key, 84] as const), ...g.strands.map((s) => [s.key, 48] as const)]),
    bandWidth: bandScale(g, 30, 150),
    maxGutter: 70,
    gap: 6,
    groupGap: 20,
  });

/** 沿路径取点：只有 M/L/C 三种命令 */
function sample(d: string): [number, number][] {
  const out: [number, number][] = [];
  for (const [, cmd, args] of d.matchAll(/([MLC])([^MLCZ]*)/g)) {
    const n = args.match(/-?[\d.]+/g)!.map(Number);
    const p = out.at(-1);
    if (cmd !== 'C') {
      const steps = cmd === 'L' && p ? 16 : 1;
      for (let i = 1; i <= steps; i++) out.push(p ? [p[0] + ((n[0] - p[0]) * i) / steps, p[1] + ((n[1] - p[1]) * i) / steps] : [n[0], n[1]]);
    } else
      for (let i = 1; i <= 24; i++) {
        const u = i / 24;
        const at = (k: 0 | 1) => (1 - u) ** 3 * p![k] + 3 * (1 - u) ** 2 * u * n[k] + 3 * (1 - u) * u * u * n[2 + k] + u ** 3 * n[4 + k];
        out.push([at(0), at(1)]);
      }
  }
  return out;
}
function assertClear(l: FlowLayout) {
  for (const a of l.boxes)
    for (const b of l.boxes)
      if (a !== b) assert.ok(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y + 0.2 || b.y + b.h <= a.y + 0.2, `${a.key} 与 ${b.key} 重叠`);
  for (const band of l.bands)
    for (const [x, y] of sample(band.d))
      for (const b of l.boxes) assert.ok(!(x > b.x + 0.5 && x < b.x + b.w - 0.5 && y > b.y + 0.5 && y < b.y + b.h - 0.5), `${band.key} 穿过 ${b.key}`);
}
const segCross = (a: [number, number][], b: [number, number][]) => {
  const side = (p: number[], q: number[], r: number[]) => Math.sign((q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]));
  for (let i = 1; i < a.length; i++)
    for (let j = 1; j < b.length; j++) {
      const [p, q, r, s] = [a[i - 1], a[i], b[j - 1], b[j]];
      if (side(p, q, r) * side(p, q, s) < 0 && side(r, s, p) * side(r, s, q) < 0) return true;
    }
  return false;
};
const crossed = (l: FlowLayout) => {
  const lines = l.traces.flatMap((x) => x.parts.map((p) => ({ key: x.key, pts: sample(p.line) })));
  return lines.flatMap((a, i) =>
    lines
      .slice(i + 1)
      .filter((b) => a.key !== b.key && segCross(a.pts, b.pts))
      .map((b) => `${a.key}×${b.key}`),
  );
};

test('every account is one node: a wallet holds its own balance and the cards bound to it', () => {
  const g = flowGraph(methods, rows);
  const ids = g.nodes.map((n) => n.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(!ids.includes('cash'), '零钱画在微信支付里');
  assert.equal(g.cols, 3);
  const notes = g.strands.find((s) => s.key === 'notes')!;
  const icloud = g.strands.find((s) => s.key === 'icloud')!;
  assert.deepEqual([notes.origin, ...notes.stops], ['cmb', 'cmb@0', 'wx@1', 'cn@2']);
  assert.deepEqual([icloud.origin, ...icloud.stops], ['cash', 'wx@1', 'cn@2']);
  // 微信支付有两路来源：招行列完才轮到它
  assert.ok(g.order.indexOf('wx@1') > g.order.indexOf('cmb@0'));
  assert.equal(g.order.length, g.nodes.length + rows.length);
});

test('bands never run under a card and do not cross in a typical ledger, wide or tall', () => {
  const g = flowGraph(methods, rows);
  for (const l of [wide(g), wide(g, 900), tall(g)]) {
    assertClear(l);
    assert.deepEqual(crossed(l), []);
  }
});

test('band width follows the monthly amount and adds up along the way', () => {
  const g = flowGraph(methods, rows);
  const l = wide(g);
  const w = (key: string) => l.traces.find((x) => x.key === key)!.w;
  assert.equal(w('claude'), 30);
  assert.ok(Math.abs(w('phone') / w('claude') - 49 / 142) < 1e-9);
  assert.equal(w('domain'), 2, '太小的也看得见');
  const into = l.bands.find((b) => b.from === 'visa@0' && b.to === 'us@2')!;
  assert.ok(Math.abs(into.w - w('claude') - w('gemini')) < 1e-9);
  // 每股从出钱处一直画到订阅
  for (const s of g.strands) assert.equal(l.traces.find((x) => x.key === s.key)!.parts.length, s.stops.length);
});

test('missing rates, deleted methods, direct-only ledgers and odd routes still lay out', () => {
  const unknown = flowGraph(methods, [row('a', NaN, 'visa'), row('b', 0, 'us', 'visa'), row('gone', 5, 'deleted')]);
  assert.deepEqual(unknown.strands.map((s) => s.key).sort(), ['a', 'b']);
  assert.ok(wide(unknown).traces.every((x) => x.w === 2));
  assertClear(tall(unknown));

  const direct = flowGraph(methods, [row('a', 5, 'visa'), row('b', 9, 'gate')]);
  assert.equal(direct.cols, 1);
  assertClear(wide(direct));

  // 钱包从另一个钱包扣，两边方向相反也不成环
  const odd = flowGraph(methods, [row('a', 5, 'wx', 'ali'), row('b', 5, 'ali', 'wx'), row('c', 5, 'visa', 'us'), row('d', 3, 'wx', 'cn')]);
  assert.equal(odd.strands.length, 4);
  for (const s of odd.strands) {
    const cols = s.stops.map((k) => odd.nodes.find((n) => n.key === k)!.col);
    assert.ok(cols.every((c, i) => !i || c > cols[i - 1]));
  }
  assertClear(wide(odd));
  assertClear(tall(odd));
  assert.deepEqual(flowGraph(methods, []).order, []);
});

test('a tangled ledger still keeps every band off the cards', () => {
  const entries = ['us', 'cn', 'jp', 'tr', 'wx', 'ali'];
  const cards = ['visa', 'gate', 'cmb', 'cash'];
  const many = Array.from({ length: 60 }, (_, i) => {
    const entry = entries[(i * 7) % entries.length];
    const card = cards[(i * 5 + 1) % cards.length];
    const store = entry !== 'wx' && entry !== 'ali';
    if (i % 6 === 5) return row(`s${i}`, i, 'visa');
    return row(
      `s${i}`,
      (i * 13) % 97,
      entry,
      entry === 'ali' && card === 'cash' ? 'cmb' : card,
      store ? (card === 'cash' ? 'wx' : i % 3 ? undefined : 'ali') : undefined,
    );
  });
  const g = flowGraph(methods, many);
  assertClear(wide(g));
  assertClear(tall(g));
});

test('columns are the three account layers; a wallet spending its own balance reaches back to the first column', () => {
  const g = flowGraph(methods, rows);
  assert.deepEqual(g.layers, ['fund', 'wallet', 'store']);
  const node = (x: FlowGraph, id: string) => x.nodes.find((n) => n.id === id)!;
  // 招行也往微信支付里流：左边已经有带子进来，只占自己那一列
  assert.equal(node(g, 'wx').from, 1);
  // 没绑来源的商城自己出钱，从第一列占起
  assert.equal(node(g, 'tr').from, 0);

  const own = flowGraph(methods, [
    row('domain', 1, 'gate'),
    row('student', 34, 'jp', 'gate'),
    row('phone', 49, 'wx', 'cash'),
    row('icloud', 6, 'cn', 'cash', 'wx'),
    row('claude', 142, 'us', 'visa'),
    row('vps', 23, 'ali', 'cmb'),
    row('yt', 14, 'tr'),
  ]);
  for (const width of [820, 1080]) {
    const l = wide(own, width);
    const box = (id: string) => l.boxes.find((b) => b.key === node(own, id).key)!;
    assert.equal(box('wx').x, 0);
    assert.ok(Math.abs(box('wx').x + box('wx').w - (box('ali').x + box('ali').w)) < 0.2, '右边仍对齐钱包这一列');
    assert.equal(box('tr').x, 0);
    assertClear(l);
    assert.deepEqual(crossed(l), []);
  }
});
