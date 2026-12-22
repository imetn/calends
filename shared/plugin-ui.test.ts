import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseUITree, UI_LIMITS, validateUITree } from './plugin-ui.ts';

const stack = (...children: unknown[]) => ({ type: 'Stack', children });
const text = (value = 'a') => ({ type: 'Text', text: value });
const rejected = (tree: unknown) => {
  const r = validateUITree(tree);
  assert.equal(r.ok, false, JSON.stringify(tree)?.slice(0, 120));
  return r.ok ? '' : r.issues.map((i) => i.code).join();
};

test('未知节点整棵拒绝，未知属性丢弃并告警', () => {
  rejected(stack(text(), { type: 'Iframe' }));
  const r = validateUITree(stack({ type: 'Text', text: 'a', dangerouslySetInnerHTML: '<b>', style: 'x' }));
  assert.ok(r.ok);
  assert.deepEqual(r.tree, stack(text()));
  assert.equal(r.warnings.length, 2);
});

test('超限：节点数、深度、文本长度与字节数', () => {
  assert.ok(validateUITree(stack(...Array.from({ length: 900 }, () => text()))).ok);
  rejected(stack(...Array.from({ length: 5 }, () => stack(...Array.from({ length: 900 }, () => text())))));
  let deep: unknown = text();
  for (let i = 0; i < UI_LIMITS.depth + 1; i++) deep = stack(deep);
  rejected(deep);
  rejected(text('x'.repeat(UI_LIMITS.text + 1)));
  const big = parseUITree(JSON.stringify(stack(...Array.from({ length: 700 }, () => text('汉'.repeat(200))))));
  assert.equal(big.ok, false);
});

test('原型键与控制字符拒绝', () => {
  for (const key of ['__proto__', 'constructor', 'prototype']) {
    assert.equal(parseUITree(`{"type":"Stack","${key}":{}}`).ok, false, key);
    assert.equal(parseUITree(`{"type":"Form","id":"f","initial":{"${key}":1},"children":[]}`).ok, false, `initial.${key}`);
  }
  for (const bad of ['a\u0000b', 'a\u202eb', 'a\u0007']) rejected(text(bad));
});

test('可交互的列表行必须有 key，没有就丢掉该行', () => {
  const r = validateUITree(
    stack({ type: 'Cell', label: 'kept', key: 'k', onPress: 'h1' }, { type: 'Cell', label: 'dropped', onPress: 'h2' }, { type: 'Cell', label: 'plain' }),
  );
  assert.ok(r.ok);
  assert.deepEqual(
    r.tree.children?.map((n) => (n as { label?: string }).label),
    ['kept', 'plain'],
  );
  assert.ok(r.warnings.length);
});
