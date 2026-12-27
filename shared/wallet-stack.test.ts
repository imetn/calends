import assert from 'node:assert/strict';
import test from 'node:test';
import type { PaymentMethod } from './types.ts';
import {
  pathUses,
  stackCrowded,
  stackLayout,
  stackMap,
  stackOrder,
  stackOrigin,
  stackPaths,
  stackSources,
  stackSpending,
  type StackNode,
  type StackRow,
} from './wallet-stack.ts';
import { WheelSteps } from '../app/src/views/wallet/stack-motion.ts';

const m = (id: string, kind: PaymentMethod['kind'], x: Partial<PaymentMethod> = {}): PaymentMethod => ({ id, name: id, kind, currency: 'CNY', ...x });
const methods = [
  m('cn', 'appstore', { defaultFundingId: 'wx' }),
  m('us', 'appstore'),
  m('visa', 'prepaid'),
  m('cmb', 'credit'),
  m('boc', 'debit'),
  m('wx', 'wechat', { defaultFundingId: 'cmb' }),
  m('cash', 'wechat', { parentId: 'wx', poolRole: 'stored', defaultFundingId: 'boc' }),
  m('ali', 'alipay', { defaultFundingId: 'cmb' }),
];
const row = (key: string, value: number, methodId: string, fundingMethodId?: string, viaMethodId?: string): StackRow => ({
  key,
  value,
  route: { methodId, viaMethodId, fundingMethodId },
});
const rows = [
  row('phone', 49, 'wx', 'cash'),
  row('music', 5, 'cn', 'cash', 'wx'),
  row('notes', 4, 'cn', 'cmb', 'wx'),
  row('jd', 8, 'wx', 'cmb'),
  row('claude', 142, 'us', 'visa'),
  row('gpt', 142, 'visa'),
];
const paths = stackPaths(methods, rows);
/** 写成一行好比对：子节点在括号里，没有订阅真这样走的带上关系 */
const show = (n: StackNode): string =>
  `${n.id}${n.rel ? `:${n.rel}` : ''}${n.own.length ? `[${n.own}]` : ''}${n.kids.length ? `(${n.kids.map(show).join(' ')})` : ''}`;

test('钱从哪来：零钱跟着钱包，两跳来源一层层往上，余额不够时的卡标成备用', () => {
  assert.deepEqual(paths.map(stackOrigin), ['cash', 'cash', 'cmb', 'cmb', 'visa', 'visa']);
  assert.equal(show(stackSources(methods, paths, 'cn')), 'cn(wx(cmb boc:backup))');
  assert.equal(show(stackSources(methods, paths, 'wx')), 'wx(cmb boc:backup)');
  assert.deepEqual(stackSources(methods, paths, 'cn').kids[0].keys, ['music', 'notes']);
  // 资金账户前面没有别人；还没有订阅用的钱包也写出平时的来源
  assert.equal(show(stackSources(methods, paths, 'cmb')), 'cmb');
  assert.equal(show(stackSources(methods, paths, 'ali')), 'ali(cmb:usual)');
  assert.equal(show(stackSources(methods, paths, 'us')), 'us(visa)');
});

test('付给谁：直接扣的在根上，经过别的账户的收在那个账户下面', () => {
  assert.equal(show(stackSpending(methods, paths, 'wx')), 'wx[phone,jd](cn[music,notes])');
  assert.equal(show(stackSpending(methods, paths, 'visa')), 'visa[gpt](us[claude])');
  assert.equal(show(stackSpending(methods, paths, 'cmb')), 'cmb(wx[jd](cn[notes]) ali:usual)');
  assert.equal(show(stackSpending(methods, paths, 'boc')), 'boc(wx:backup)');
  assert.equal(show(stackSpending(methods, paths, 'cn')), 'cn[music,notes]');
});

test('选中钱包里的一项余额：只看从它出的钱', () => {
  assert.equal(show(stackSpending(methods, paths, 'cash')), 'cash[phone](cn[music])');
  assert.equal(show(stackSources(methods, paths, 'cash')), 'cash(boc:backup)');
  assert.deepEqual(
    paths.filter((p) => pathUses(p, 'cash')).map((p) => p.key),
    ['phone', 'music'],
  );
});

test('总览：每条订阅只在出钱的那张卡下面出现一次，直接扣的在前、途经别处的分段，没用上的单列', () => {
  const { lanes, idle } = stackMap(methods, paths);
  assert.deepEqual(
    lanes.map((l) => [l.id, ...l.chains.map((c) => [c.via.join('>'), ...c.keys])]),
    [
      ['visa', ['', 'gpt'], ['us', 'claude']],
      ['cmb', ['wx', 'jd'], ['wx>cn', 'notes']],
      ['wx', ['', 'phone'], ['cn', 'music']],
    ],
  );
  assert.deepEqual(lanes.flatMap((l) => l.keys).sort(), paths.map((p) => p.key).sort());
  assert.deepEqual(idle, ['boc', 'ali']);
  assert.deepEqual(stackMap(methods, []), { lanes: [], idle: stackOrder(methods).map((x) => x.id) });
});

test('来源按每月金额从大到小，算不出金额的不影响结果，删掉的账户不占位置', () => {
  const many = stackPaths(methods, [row('a', 3, 'ali', 'boc'), row('b', NaN, 'ali', 'visa'), row('c', 9, 'ali', 'cmb'), row('d', 9, 'gone')]);
  assert.equal(show(stackSources(methods, many, 'ali')), 'ali(cmb boc visa)');
  assert.equal(many.length, 3);
});

const layoutOf = (id: string, width: number, list = methods, p = paths) => {
  const down = stackSpending(list, p, id);
  const below = new Set<string>();
  const walk = (n: StackNode) => n.kids.forEach((k) => (below.add(k.id), walk(k)));
  walk(down);
  return stackLayout({ width, order: stackOrder(list).map((x) => x.id), selected: id, sources: stackSources(list, p, id), below });
};

test('每个账户恰好一个位置：居中、来源、两侧或托盘，来源不超出画面、互不遮住卡头', () => {
  const order = stackOrder(methods).map((x) => x.id);
  assert.deepEqual(order, ['visa', 'cmb', 'boc', 'wx', 'ali', 'cn', 'us']);
  for (const width of [340, 390, 720, 1116]) {
    for (const id of order) {
      const l = layoutOf(id, width);
      const down = stackSpending(methods, paths, id);
      const inTray = (n: StackNode): string[] => n.kids.flatMap((k) => [k.id, ...inTray(k)]);
      const tray = inTray(down).filter((x) => !l.boxes.has(x));
      assert.deepEqual([...l.boxes.keys(), ...new Set(tray)].sort(), [...order].sort(), `${id} @${width}`);
      const sources = [...l.boxes.values()].filter((b) => b.mode === 'source');
      for (const b of sources) {
        assert.ok(b.x >= 0 && b.x + b.w <= width + 0.01, `${b.id} 超出 @${width}`);
        assert.ok(b.y >= 0 && b.w >= 120, `${b.id} 太窄 @${width}: ${b.w}`);
        for (const c of sources) if (c !== b && c.y === b.y) assert.ok(c.x >= b.x + b.w || b.x >= c.x + c.w, `${b.id} 和 ${c.id} 重叠 @${width}`);
      }
    }
  }
});

test('来源太多并排放不下时改成一张压一张，每张卡头都露出来', () => {
  const cards = Array.from({ length: 6 }, (_, i) => m(`card${i}`, 'credit'));
  const list = [...cards, m('pp', 'paypal')];
  const p = stackPaths(
    list,
    cards.map((c, i) => row(`s${i}`, i, 'pp', c.id)),
  );
  const phone = layoutOf('pp', 358, list, p);
  assert.equal(phone.tall, true);
  const ys = [...phone.boxes.values()]
    .filter((b) => b.mode === 'source')
    .map((b) => b.y)
    .sort((a, b) => a - b);
  assert.equal(ys.length, 6);
  assert.ok(ys.every((y, i) => !i || y - ys[i - 1] >= 40) && ys[0] >= 0);
  assert.equal(layoutOf('pp', 1116, list, p).tall, false);
});

test('两侧数量平衡，账户再多也留得出认得清图标的宽度，多出来的收起', () => {
  const list = Array.from({ length: 41 }, (_, i) => m(`c${i}`, 'debit'));
  const l = layoutOf('c5', 1116, list, []);
  const rail = [...l.boxes.values()].filter((b) => b.mode === 'rail');
  const side = (s: number) => rail.filter((b) => b.side === s);
  assert.equal(side(1).length, 20);
  assert.equal(side(-1).length, 20);
  const shown = side(1).filter((b) => !b.hidden);
  assert.ok(shown.length >= 4 && shown.length < 20);
  assert.ok(shown.every((b, i) => !i || b.x - shown[i - 1].x >= 44));
  assert.ok(rail.filter((b) => !b.hidden).every((b) => b.x >= 0 && b.x + b.w <= 1116));
  // 首尾相接：选中第一张时左边是最后一张
  const first = layoutOf('c0', 1116, list, []);
  assert.equal([...first.boxes.values()].find((b) => b.side === -1 && !b.sliver)?.id, 'c40');
});

test('图标条出不出现只看宽度和账户数，换选中的卡不会变', () => {
  for (const [width, most] of [
    [390, 3],
    [956, 7],
    [1116, 11],
  ]) {
    assert.equal(stackCrowded(width, most), false, `${width} 站得下 ${most} 个`);
    assert.equal(stackCrowded(width, most + 1), true, `${width} 站不下 ${most + 1} 个`);
    // 没有图标条时，选中哪张都不能有账户被收起来
    const list = Array.from({ length: most }, (_, i) => m(`c${i}`, 'debit'));
    for (const { id } of list)
      assert.ok(
        [...layoutOf(id, width, list, []).boxes.values()].every((b) => !b.hidden),
        `${width} ${id}`,
      );
  }
});

test('滚轮换卡：鼠标滚一格换一张，触控板按距离换，惯性不会一下翻过去好几张', () => {
  const run = (deltas: number[], every: number) => {
    const w = new WheelSteps();
    return deltas.map((d, i) => w.push(d, i * every)).filter(Boolean);
  };
  assert.deepEqual(run([120, 120, -120], 150), [1, 1, -1]);
  assert.deepEqual(run([100], 0), [1]);
  // 飞快地滚十格只用了 200 毫秒：按节奏翻，不全数照搬
  assert.equal(run(Array(10).fill(120), 20).length, 2);
  // 触控板轻轻一碰不换；接着滑够距离才换一张
  assert.deepEqual(run([8, 8, 8], 16), []);
  assert.deepEqual(run(Array(8).fill(16), 16), [1]);
  // 停一下再滑，前面攒的不算数
  assert.deepEqual(run([40, 40, 40], 400), []);
  // 一次用力的滑动（约 1000 像素、0.6 秒）最多翻四张
  assert.ok(run(Array(40).fill(25), 16).length <= 4);
});
