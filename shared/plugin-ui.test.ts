import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NODE_TYPES, parseUITree, UI_LIMITS, validateUITree, type NodeType } from './plugin-ui.ts';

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

/** 每种节点一个合法样例和几个必须整棵拒绝的写法；新增节点不补这里，下面的覆盖断言会失败 */
const money = (patch = {}) => ({ type: 'Money', value: 1, currency: 'CNY', ...patch });
const field = (type: string, patch = {}) => ({ type, name: 'f', ...patch });
const options = [{ value: 'a', label: 'A' }];
const SAMPLES: Record<NodeType, { ok: object; bad: object[] }> = {
  Page: { ok: { type: 'Page', title: 'T', toolbar: [] }, bad: [{ type: 'Page', toolbar: 'x' }] },
  Sheet: { ok: { type: 'Sheet', size: 'narrow' }, bad: [{ type: 'Sheet', size: 'full' }] },
  Panel: { ok: { type: 'Panel', title: 'T', aside: [] }, bad: [{ type: 'Panel', title: 1 }] },
  Group: { ok: { type: 'Group', children: [] }, bad: [{ type: 'Group', foot: [] }] },
  Cell: { ok: { type: 'Cell', label: 'L' }, bad: [{ type: 'Cell' }] },
  Stack: { ok: { type: 'Stack' }, bad: [{ type: 'Stack', children: ['x'] }] },
  Row: { ok: { type: 'Row' }, bad: [{ type: 'Row', onPress: 'alert(1)', key: 'k' }] },
  Grid: { ok: { type: 'Grid', children: [] }, bad: [{ type: 'Grid', children: [null] }] },
  Text: { ok: text(), bad: [{ type: 'Text' }, { type: 'Text', text: 'a', tone: 'pink' }] },
  Badge: { ok: { type: 'Badge', text: 'a', tone: 'warn' }, bad: [{ type: 'Badge' }] },
  Hint: {
    ok: { type: 'Hint', title: 'T', text: 'why' },
    bad: [
      { type: 'Hint', text: 'why' },
      { type: 'Hint', title: 'T', text: {} },
    ],
  },
  Money: {
    ok: money(),
    bad: [
      { type: 'Money', value: 1 },
      { type: 'Money', currency: 'CNY' },
      money({ parts: [] }),
      money({ value: '1' }),
      money({ currency: 'cny' }),
      { type: 'Money', parts: [{ value: 1 }] },
    ],
  },
  Date: { ok: { type: 'Date', value: null }, bad: [{ type: 'Date', value: '2026/1/1' }, { type: 'Date' }] },
  SubIcon: { ok: { type: 'SubIcon', id: 's' }, bad: [{ type: 'SubIcon' }] },
  SubIcons: {
    ok: { type: 'SubIcons', ids: ['s'] },
    bad: [
      { type: 'SubIcons', ids: 's' },
      { type: 'SubIcons', ids: Array(101).fill('s') },
    ],
  },
  SubName: { ok: { type: 'SubName', id: 's' }, bad: [{ type: 'SubName', id: 1 }] },
  SubLink: { ok: { type: 'SubLink', id: 's', text: 'open' }, bad: [{ type: 'SubLink' }] },
  PersonName: { ok: { type: 'PersonName', name: 'N' }, bad: [{ type: 'PersonName', name: 1 }] },
  PersonAvatar: { ok: { type: 'PersonAvatar', id: 'p' }, bad: [{ type: 'PersonAvatar', id: {} }] },
  PersonAvatars: { ok: { type: 'PersonAvatars', people: [{ name: 'N' }] }, bad: [{ type: 'PersonAvatars', people: ['N'] }] },
  Button: { ok: { type: 'Button', label: 'b', onPress: 'h1', key: 'b' }, bad: [{ type: 'Button', label: 'b', onPress: 'javascript:1' }] },
  IconButton: {
    ok: { type: 'IconButton', icon: 'tag', label: 'l' },
    bad: [
      { type: 'IconButton', icon: 'sparkles', label: 'l' },
      { type: 'IconButton', icon: 'tag' },
    ],
  },
  ConfirmButton: { ok: { type: 'ConfirmButton', label: 'l' }, bad: [{ type: 'ConfirmButton' }] },
  Menu: { ok: { type: 'Menu', label: 'm', items: [{ key: 'a', label: 'A' }] }, bad: [{ type: 'Menu', items: [] }] },
  Seg: { ok: { type: 'Seg', value: 'a', options }, bad: [{ type: 'Seg', value: 'a', options: Array(9).fill(options[0]) }] },
  Tabs: { ok: { type: 'Tabs', tabs: [{ value: 'a', label: 'A', children: [] }] }, bad: [{ type: 'Tabs', tabs: [{ value: 'a', label: 'A' }] }] },
  Form: { ok: { type: 'Form', id: 'f' }, bad: [{ type: 'Form', id: 'a b' }] },
  MoneyField: { ok: field('MoneyField', { currency: 'CNY' }), bad: [field('MoneyField')] },
  DateField: { ok: field('DateField'), bad: [{ type: 'DateField' }] },
  TextField: { ok: field('TextField'), bad: [field('TextField', { placeholder: 1 })] },
  NoteField: { ok: field('NoteField'), bad: [field('NoteField', { item: '__proto__' })] },
  NumberField: { ok: field('NumberField'), bad: [field('NumberField', { name: 'constructor' })] },
  CurrencyField: { ok: field('CurrencyField'), bad: [{ type: 'CurrencyField' }] },
  SelectField: { ok: field('SelectField', { options }), bad: [field('SelectField'), field('SelectField', { options: [{ value: '', label: 'x' }] })] },
  ToggleField: { ok: field('ToggleField'), bad: [field('ToggleField', { label: 1 })] },
  StepperField: { ok: field('StepperField', { min: 0, max: 3 }), bad: [field('StepperField', { max: -1 }), field('StepperField', { min: 1.5 })] },
  ChipsField: { ok: field('ChipsField', { options, multiple: true }), bad: [field('ChipsField', { options, multiple: 'yes' })] },
  SubPicker: { ok: field('SubPicker'), bad: [{ type: 'SubPicker' }] },
  PersonPicker: { ok: field('PersonPicker'), bad: [{ type: 'PersonPicker', name: 'a.b' }] },
  CheckList: {
    ok: { type: 'CheckList', name: 'c', items: [{ key: 'a', value: 'a', label: 'A' }] },
    bad: [{ type: 'CheckList', name: 'c', items: [{ key: 'a', value: 'a', label: 'A', trailing: field('MoneyField', { currency: 'CNY' }) }] }],
  },
  Timeline: {
    ok: { type: 'Timeline', window: { start: '2026-01-01', end: '2026-02-01' }, rows: [{ key: 'r', kind: 'item', track: { subscriptionId: 's' } }] },
    bad: [
      { type: 'Timeline', rows: [] },
      { type: 'Timeline', window: { start: '2026-01-01', end: '2026-02-01' }, rows: [{ key: 'r', kind: 'other' }] },
    ],
  },
  MonthGrid: {
    ok: { type: 'MonthGrid', month: '2026-12', selected: '2026-12-01', days: [{ date: '2026-12-31', lines: [money(), text()] }], onSelect: 'h1' },
    bad: [
      { type: 'MonthGrid', month: '2026-13' },
      { type: 'MonthGrid' },
      { type: 'MonthGrid', month: '2026-12', days: [{ date: '2026/12/1', lines: [] }] },
      { type: 'MonthGrid', month: '2026-12', days: [{ date: '2026-12-01', lines: [money(), money(), money()] }] },
      { type: 'MonthGrid', month: '2026-12', days: [{ date: '2026-12-01', lines: [{ type: 'Button', label: 'b' }] }] },
      { type: 'MonthGrid', month: '2026-12', weekStart: 1, onSelect: 'alert(1)' },
    ],
  },
  Table: {
    ok: { type: 'Table', columns: [{ label: 'a', align: 'end' }], rows: [{ key: 'r', cells: [text()] }] },
    bad: [
      { type: 'Table', columns: Array.from({ length: 7 }, () => ({ label: 'a' })), rows: [] },
      { type: 'Table', columns: [], rows: [{ key: 'r', cells: ['x'] }] },
    ],
  },
  EntityCard: {
    ok: { type: 'EntityCard', title: 'T', icon: { type: 'SubIcon', id: 's' }, badge: { type: 'Badge', text: 'b' } },
    bad: [
      { type: 'EntityCard', title: 'T', icon: text() },
      { type: 'EntityCard', title: 'T', badge: text() },
    ],
  },
  Empty: { ok: { type: 'Empty', title: 'T', kind: 'search' }, bad: [{ type: 'Empty', title: 'T', kind: 'sparkle' }] },
  Metrics: { ok: { type: 'Metrics', items: [{ label: 'a', value: '1' }] }, bad: [{ type: 'Metrics', items: [{ label: 'a' }] }] },
  Notice: { ok: { type: 'Notice', text: 'n' }, bad: [{ type: 'Notice' }] },
};

test('节点表的每种节点：合法写法原样通过，不合法写法整棵拒绝', () => {
  assert.deepEqual(Object.keys(SAMPLES).sort(), [...NODE_TYPES].sort());
  for (const [type, { ok, bad }] of Object.entries(SAMPLES)) {
    const r = validateUITree(stack(ok));
    assert.ok(r.ok, `${type}: ${JSON.stringify(!r.ok && r.issues)}`);
    assert.deepEqual(r.warnings, [], type);
    assert.deepEqual(r.tree, stack(ok), type);
    for (const tree of bad) rejected(stack(tree));
  }
});
