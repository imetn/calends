import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { flyName, leave, standing, visit } from '../app/src/trail.ts';

const sub = (id) => ({ kind: 'sub', id });
const method = (id) => ({ kind: 'method', id });

test('账户和订阅弹窗互相点开时逐层叠加；点到已经在路上的那一层就退回去，不重复叠', () => {
  let trail = visit([], method('paypal'));
  trail = visit(trail, sub('chatgpt'));
  trail = visit(trail, method('bybit'));
  assert.deepEqual(trail, [method('paypal'), sub('chatgpt'), method('bybit')]);
  assert.deepEqual(visit(trail, method('paypal')), [method('paypal')]);
  assert.deepEqual(visit(trail, sub('chatgpt')), [method('paypal'), sub('chatgpt')]);
  // 账户和订阅的 id 相同也不是同一层
  assert.deepEqual(visit([method('x')], sub('x')), [method('x'), sub('x')]);
  assert.notEqual(flyName('method', 'x'), flyName('sub', 'x'));
});

test('点开新的一层不改动原来的路径，上一层的状态留着可以返回', () => {
  const before = [method('paypal')];
  const after = visit(before, sub('chatgpt'));
  assert.deepEqual(before, [method('paypal')]);
  assert.equal(after[0], before[0]);
});

test('关掉一层回到上一层；同一层被连着关两次（按住 Esc、连点返回）时不会把下面那层也关掉', () => {
  const [a, b, c] = [method('paypal'), sub('chatgpt'), method('bybit')];
  const once = leave([a, b, c], c);
  assert.deepEqual(once, [a, b]);
  assert.deepEqual(leave(once, c), [a, b]);
  // 关中间一层时，叠在它上面的也一起关
  assert.deepEqual(leave([a, b, c], b), [a]);
  assert.deepEqual(leave([a], a), []);
});

test('在详情里点编辑、把订阅删掉后，回到它的上一层；同名 id 的账户不受影响', () => {
  const trail = [method('paypal'), sub('chatgpt')];
  assert.deepEqual(standing(trail, { subscriptions: [], methods: [{ id: 'paypal' }, { id: 'chatgpt' }] }), [method('paypal')]);
  assert.deepEqual(standing(trail, { subscriptions: [{ id: 'chatgpt' }], methods: [{ id: 'paypal' }] }), trail);
});

test('飞行途中的临时类名不管弹窗的入场动画：飞完摘掉类名，浏览器会从透明重播一遍，弹窗闪一下', () => {
  const css = readFileSync(new URL('../app/src/styles.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = [...css.matchAll(/([^{}]*\.vt-fly[^{}]*)\{([^{}]*)\}/g)];
  assert.ok(rules.length > 0);
  for (const [, selector, body] of rules) assert.doesNotMatch(body, /animation/, selector.trim());
  assert.match(css, /\.scrim\.over\.flown > \.sheet\s*\{\s*animation: none/);
});

test('页面滚下去之后点开弹窗：飞行途中不锁整页滚动，侧栏、遮罩和弹窗才不会被 Chrome 裁掉；整页也不参与过渡，途中的点击才落得到弹窗上', () => {
  const css = readFileSync(new URL('../app/src/styles.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const root = [...css.matchAll(/:root\.vt-fly\s*\{([^{}]*)\}/g)].map((x) => x[1]).join('');
  assert.match(root, /overflow: visible !important/);
  assert.doesNotMatch(root, /view-transition-name/);
});
