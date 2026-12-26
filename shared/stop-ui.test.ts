import * as fxTotals from './fx-total.ts';
import { editorMoreKeys, editorMoreOpen } from '../app/src/views/editor/more.ts';
import { readUiSource } from '../scripts/ui-test-source.ts';
import { fileStubs } from '../scripts/ui-test-file-stubs.ts';
import { metricComponents, fxAmountComponent } from '../scripts/ui-test-components.ts';
import * as transfers from './transfers.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { transformSync } from 'oxc-transform-react';
import * as billing from './billing.ts';
import * as paymentChain from './payment-chain.ts';
import { prepareSubWrite } from './sub-write.ts';
import * as bundle from './bundle.ts';
import * as iconMod from './icon.ts';
import * as phases from './phases.ts';
import * as stopForm from './stop-form.ts';
import * as format from './format.ts';
import * as gantt from './gantt.ts';
import * as metrics from './metrics.ts';
import * as fx from './fx.ts';
import * as carpool from './carpool.ts';
import { flatten, intlLocale, setLocale, t } from './i18n.ts';
import { DEFAULT_SETTINGS, REMIND_DAYS, type Subscription } from './types.ts';

const messages = {};
for (const ns of ['core', 'common', 'editor', 'list', 'detail', 'overview', 'report'])
  flatten(ns, JSON.parse(readFileSync(new URL(`./locales/en/${ns}.json`, import.meta.url), 'utf8')), messages);
setLocale('en', [messages]);
const today = '2026-10-19';
const sub: Subscription = {
  id: 's',
  name: 'Service',
  category: 'tools',
  tags: [],
  price: 31,
  currency: 'USD',
  start: '2026-10-05',
  cycle: { unit: 'month', every: 1 },
  status: 'active',
};
type Element = { type: string; props: Record<string, any>; children: unknown[] };
const all = (node: unknown): Element[] =>
  Array.isArray(node) ? node.flatMap(all) : node && typeof node === 'object' && 'type' in node ? [node as Element, ...all((node as Element).children)] : [];
const React = {
  Fragment: 'Fragment',
  createElement(type: string, props: Element['props'], ...children: unknown[]) {
    return { type, props: props ?? {}, children };
  },
};
function runtime(file: string, extra: Record<string, unknown>, names = file.includes('StopPanel') ? 'StopPanel, stopLabel, stopDescription' : 'Gantt') {
  const source = readUiSource(new URL(file, import.meta.url))
    .replace(/^import[\s\S]*?;\n/gm, '')
    .replace(/^export \{.*\};\n/gm, '');
  const copySource = readFileSync(new URL('../app/src/components/copy.tsx', import.meta.url), 'utf8').replace(/^import.*;\n/gm, '');
  // 详情类视图共用的头部、面板与事实项在 DetailKit，与被测文件一起编译
  const kitSource = /DetailKit\.tsx/.test(readUiSource(new URL(file, import.meta.url)))
    ? readFileSync(new URL('../app/src/components/DetailKit.tsx', import.meta.url), 'utf8').replace(/^import[\s\S]*?;\n/gm, '')
    : '';
  const result = transformSync(file, source + '\n' + copySource + '\n' + kitSource, { lang: 'tsx', jsx: { runtime: 'classic' }, reactCompiler: false });
  assert.equal(result.fatal, false);
  const values: unknown[] = [];
  let cursor = 0;
  const deps = {
    React,
    useState(initial: unknown) {
      const i = cursor++;
      if (!(i in values)) values[i] = typeof initial === 'function' ? initial() : initial;
      return [
        values[i],
        (next: unknown) => {
          values[i] = typeof next === 'function' ? next(values[i]) : next;
        },
      ];
    },
    useSnapshotRender() {},
    useRef(initial: unknown) {
      return { current: initial };
    },
    useMemo(fn: () => unknown) {
      return fn();
    },
    useEffect() {},
    useLayoutEffect() {},
    useSyncExternalStore: (_subscribe: unknown, _get: unknown, server: () => unknown) => server(),
    useMedia: () => false,
    useEffectEvent: (fn: unknown) => fn,
    ...billing,
    ...paymentChain,
    ...bundle,
    ...iconMod,
    ...transfers,
    ...phases,
    ...stopForm,
    ...format,
    ...gantt,
    ...metrics,
    ...fx,
    ...fxTotals,
    FxAmount: fxAmountComponent(extra.React ?? React, 'Amount'),
    getState: () => ({ methods: [], settings: DEFAULT_SETTINGS }),
    ...carpool,
    perBill: (key: string) => key,
    toBase: fx.toBaseAt,
    // app/src/derive.ts 的显示合计与排序；ui.tsx 的防重复提交（测试里同步执行）
    sumBaseOrNaN: (st: AppState, rows: billing.Charge[]) => rows.reduce((n, c) => n + fx.chargeBaseOrNaN(st, c), 0),
    sortValue: (v: number) => (Number.isFinite(v) ? v : -Infinity),
    useSubmit: () => [false, (fn: () => unknown) => Promise.resolve(fn())],
    t,
    intlLocale,
    ConfirmButton: 'ConfirmButton',
    Cell: 'Cell',
    Picker: 'Picker',
    CurrencySelect: 'CurrencySelect',
    CurrencyTag: 'CurrencyTag',
    DatePicker: 'DatePicker',
    Fragment: 'Fragment',
    Seg: 'Seg',
    Stepper: 'Stepper',
    NumInput: 'NumInput',
    MoneyInput: 'MoneyInput',
    Icon: 'Icon',
    IconButton: 'button',
    CardTitle: 'h3',
    CopyImageButton: 'CopyImageButton',
    Hint: 'Hint',
    SubIcon: 'SubIcon',
    TailName: 'TailName',
    FlagImg: 'FlagImg',
    ...metricComponents(extra.React ?? React),
    ...fileStubs,
    ...extra,
  };
  const exports = new Function(...Object.keys(deps), `${result.code.replace(/export /g, '')}; return {${names}};`)(...Object.values(deps));
  return {
    exports,
    render(name: string, props: unknown) {
      cursor = 0;
      return exports[name](props);
    },
  };
}

test('真实停止表单：三种模式、日期默认值、币种锁定、按天预填、超额拒绝、实退和恢复权限', () => {
  const applied: Subscription[] = [];
  const errors: string[] = [];
  const r = runtime('../app/src/components/StopPanel.tsx', { React: renderedReact, toast: (message: string) => errors.push(message) });
  const render = (s = sub) => all(r.render('StopPanel', { sub: s, today, onApply: (value: Subscription) => applied.push(value) }));
  let nodes = render();
  const mode = nodes.find((e) => e.type === 'Picker' && e.props.ariaLabel === t('core.stop.method'))!;
  assert.equal(mode.props.options.length, 3);
  assert.equal(nodes.find((e) => e.type === 'DatePicker')!.props.value, '2026-11-04');
  mode.props.onChange('terminate');
  nodes = render();
  assert.equal(nodes.find((e) => e.type === 'DatePicker')!.props.value, today);
  const cell = (label: string) => nodes.find((e) => e.type === 'Cell' && e.props.label === label)!;
  all(cell(t('core.stop.reason')))[1].props.onChange({ target: { value: 'abuse' } });
  nodes = render();
  nodes.find((e) => e.type === 'Picker' && e.props.ariaLabel === t('editor.payment.kind.refund'))!.props.onChange('yes');
  nodes = render();
  const amount = all(cell(t('core.stop.refundAmount'))).find((e) => e.type === 'MoneyInput')!;
  assert.equal(amount.props.value, '16');
  // 唯一可选币种属于卡上实退，订阅退款币种只是标签、没有选择器。
  assert.equal(nodes.filter((e) => e.type === 'CurrencySelect').length, 1);
  assert.equal(all(cell(t('core.stop.refundAmount'))).find((e) => e.type === 'CurrencyTag')!.props.code, 'USD');
  amount.props.onChange({ target: { value: '32' } });
  nodes = render();
  nodes.find((e) => e.type === 'button' && e.children.includes(t('core.stop.title')))!.props.onClick();
  assert.equal(applied.length, 0);
  assert.equal(errors.at(-1), t('mcp.error.refundExceedsPaid'));
  all(cell(t('core.stop.refundAmount')))
    .find((e) => e.type === 'MoneyInput')!
    .props.onChange({ target: { value: '6' } });
  nodes = render();
  all(cell(t('proxy.table.charged')))
    .find((e) => e.type === 'MoneyInput')!
    .props.onChange({ target: { value: '40' } });
  nodes = render();
  nodes.find((e) => e.type === 'CurrencySelect')!.props.onChange('CNY');
  nodes = render();
  nodes.find((e) => e.type === 'button' && e.children.includes(t('core.stop.title')))!.props.onClick();
  const saved = applied[0];
  assert.equal(saved.stop!.reason, 'abuse');
  assert.equal(saved.payments!.at(-1)!.amount, -6);
  assert.deepEqual(saved.payments!.at(-1)!.settled, { amount: -40, currency: 'CNY' });
  // 用户反馈回归：误记的被服务方停用也能一键恢复
  render(saved)
    .find((e) => e.type === 'button' && e.children.includes(t('core.stop.restore')))!
    .props.onClick();
  assert.equal(applied.at(-1)!.stop, undefined);
  const cancelled = phases.stopSubscription(sub, today, 'cancel');
  const restore = render(cancelled).find((e) => e.type === 'button' && e.children.includes(t('core.stop.restore')))!;
  restore.props.onClick();
  assert.equal(applied.at(-1)!.stop, undefined);
  assert.equal(applied.at(-1)!.end, undefined);
});

test('真实甘特结构：未退款段接在实线后、红色停用标记、退款点与公开视图', () => {
  const stop = runtime('../app/src/components/StopPanel.tsx', { toast() {} }).exports;
  const r = runtime('../app/src/views/Gantt.tsx', {
    usePref: (_key: string, initial: unknown) => [initial, () => {}],
    useWidth: () => [() => {}, 600],
    perLabel: () => 'mo',
    stopDescription: stop.stopDescription,
  });
  const render = (s: Subscription, readonly = false) =>
    all(
      r.render('Gantt', {
        rows: [s],
        state: { subscriptions: [s], methods: [], settings: DEFAULT_SETTINGS, fx: billing.FALLBACK_FX, readonly },
        today,
        onOpen() {},
      }),
    );
  const withClass = (nodes: Element[], cls: string) =>
    nodes.filter((e) =>
      String(e.props.className ?? '')
        .split(' ')
        .includes(cls),
    );
  for (const amount of [undefined, 6, 31]) {
    const stopped = phases.stopSubscription(sub, today, 'terminate', today, 'abuse', amount == null ? undefined : { amount });
    const nodes = render(stopped);
    assert.equal(withClass(nodes, 'gt-unused').length, amount === 31 ? 0 : 1);
    assert.equal(withClass(nodes, 'gt-stop').length, 1);
    if (amount !== 31) {
      const unused = withClass(nodes, 'gt-unused')[0];
      assert.equal(unused.props.style.top, withClass(nodes, 'gt-seg')[0].props.style.top);
      // 被服务方停用：彩色段直角铺到停用日中线，灰段从中线开始，与条同高的停用标志以中线为圆心压在两者之上
      assert.equal(withClass(nodes, 'joined').length, 1);
      const stop = withClass(nodes, 'gt-stop')[0];
      const seg = withClass(nodes, 'gt-seg').at(-1);
      assert.equal(stop.props.style.top, unused.props.style.top);
      assert.equal(unused.props.style.left, stop.props.style.left + 11);
      assert.equal(seg.props.style.left + seg.props.style.width, unused.props.style.left);
      assert.ok(unused.props.style.width > 0);
      assert.ok(unused.props.title.includes('abuse'));
    }
    assert.equal(withClass(nodes, 'refund').length, amount == null ? 0 : 1);
    assert.equal(withClass(render(stopped, true), 'gt-unused').length, 0);
  }
  const cancelled = render(phases.stopSubscription(sub, today, 'cancel'));
  // 主动退订不加额外标记，只有服务方停用才有禁止标志
  assert.equal(withClass(cancelled, 'gt-stop').length, 0);
  assert.equal(withClass(cancelled, 'gt-unused').length, 1);
  // 主动退订：实线最后一截改直角，与未退款段拼成一根
  assert.equal(withClass(cancelled, 'joined').length, 1);
});

const text = (node: unknown): string => {
  if (Array.isArray(node)) return node.map(text).join('');
  if (node == null || typeof node === 'boolean') return '';
  return typeof node === 'object' ? text((node as Element).children) : String(node);
};
const renderedReact = {
  ...React,
  createElement(type: string | ((props: any) => unknown), props: Element['props'], ...children: unknown[]) {
    return typeof type === 'function' ? type({ ...props, children }) : React.createElement(type, props, ...children);
  },
};
const withClass = (node: unknown, cls: string) =>
  all(node).filter((e) =>
    String(e.props.className ?? '')
      .split(' ')
      .includes(cls),
  );

// 使用真实 Outcome / Statement，执行组件树；仅替换宿主、Hooks 和不相关的可视化。
test('详情停止卡片：无 stop 完全不渲染；仅正损失显示红色金额；全额退款、零损失隐藏损失', () => {
  const r = runtime(
    '../app/src/views/Detail.tsx',
    {
      React: renderedReact,
      catColor: () => '#777',
      CatIcon: 'CatIcon',
      PayBadge: 'PayBadge',
      RegionTag: 'RegionTag',
      subRegion: (s: { region?: string }) => s.region,
    },
    'Outcome',
  );
  const render = (s: Subscription) =>
    r.render('Outcome', {
      sub: s,
      today,
      state: { subscriptions: [s], methods: [], settings: DEFAULT_SETTINGS, fx: billing.FALLBACK_FX },
    });
  for (const s of [sub, { ...sub, status: 'cancelled' as const, end: today }]) {
    assert.equal(withClass(render(s), 'dt-outcome').length, 0);
  }
  for (const kind of ['cancel', 'terminate'] as const) {
    for (const amount of [undefined, 6, 16, 31]) {
      const s = phases.stopSubscription(
        sub,
        today,
        kind,
        today,
        kind === 'terminate' ? 'Provider closure' : undefined,
        amount == null ? undefined : { amount },
      );
      const tree = render(s);
      const section = withClass(tree, 'dt-outcome');
      assert.equal(section.length, 1);
      const summary = billing.stopSummary(s, today)!;
      assert.ok(text(section).includes(format.cnDateFull(today)));
      assert.ok(text(section).includes(format.cnDateFull(summary.paidThrough)));
      assert.ok(text(section).includes(t(kind === 'terminate' ? 'core.stop.terminate' : 'report.stops.cancel')));
      assert.equal(text(section).includes('Provider closure'), kind === 'terminate');
      assert.equal(withClass(section, 'dt-oc-loss').length, summary.unusedValue > 0 ? 1 : 0);
      if (summary.unusedValue > 0) {
        assert.ok(text(section).includes(t('core.stop.lossTitle')));
        assert.ok(text(section).includes(`−${format.money(summary.unusedValue, 'USD')}`));
        assert.ok(text(section).includes(t('core.stop.lossDays', { count: summary.wastedDays })));
      } else {
        assert.ok(text(section).includes(t('core.stop.fullyRefunded')));
        assert.ok(!text(section).includes(t('core.stop.lossTitle')));
      }
      if (amount == null) assert.ok(text(section).includes(t('core.stop.refundNo')));
      else {
        assert.ok(text(section).includes(t(summary.refundStatus === 'full' ? 'core.stop.fullyRefunded' : 'core.stop.partial', { money: '' }).trim()));
        assert.ok(!text(section).includes(format.flow(amount, 'USD')), 'a single refund amount is owned by the charge record');
      }
    }
  }
  const free = phases.stopSubscription({ ...sub, price: 0 }, today, 'cancel');
  assert.equal(withClass(render(free), 'dt-outcome').length, 1);
  assert.equal(withClass(render(free), 'dt-oc-loss').length, 0);
  assert.ok(!text(render(free)).includes(t('core.stop.fullyRefunded')));
});

test('详情历史阶段：各停止阶段使用自己的退款、币种、停止日期，当前未停止的阶段不混入', () => {
  const r = runtime('../app/src/views/Detail.tsx', { React: renderedReact }, 'Outcome');
  const first = phases.stopSubscription(sub, today, 'terminate', today, 'Provider closure', { amount: 6 });
  const second = phases.stopSubscription({ ...sub, start: '2026-11-05', currency: 'EUR', price: 60 }, '2026-11-19', 'cancel', '2026-11-19', undefined, {
    amount: 32,
  });
  const multi = { ...sub, phases: [first, second, { ...sub, start: '2026-12-05', currency: 'JPY', price: 3000 }] };
  const tree = r.render('Outcome', {
    sub: multi,
    today: '2026-12-10',
    state: { subscriptions: [multi], methods: [], settings: DEFAULT_SETTINGS, fx: billing.FALLBACK_FX },
  });
  assert.equal(withClass(tree, 'dt-outcome').length, 2);
  assert.equal(withClass(tree, 'dt-oc-loss').length, 1);
  assert.ok(text(tree).includes(`−${format.money(10, 'USD')}`));
  assert.ok(!text(tree).includes(format.flow(32, 'EUR')), 'a single historical refund is not repeated in the outcome card');
  assert.ok(text(tree).includes(t('core.stop.fullyRefunded')));
  assert.ok(text(tree).includes(format.cnDateFull('2026-11-19')));
  assert.ok(!text(tree).includes(format.cnDateFull('2026-12-05')));
});

test('概览首卡当月实扣：1 号到月底已扣加待扣，较上月整月，今天后的累计画虚线，星图无常驻说明', () => {
  const charge = (date: string, amount: number, projected: boolean) =>
    ({ sub: { ...sub, currency: 'CNY' }, date, amount, currency: 'CNY', projected }) as unknown as billing.Charge;
  const charges = [charge('2026-09-05', 20, false), charge('2026-10-03', 30, false), charge('2026-10-25', 12, true)];
  const r = runtime(
    '../app/src/views/Overview.tsx',
    {
      React: renderedReact,
      allCharges: (_: unknown, from: string, to: string) => charges.filter((c) => c.date >= from && c.date <= to),
      packCircles: () => [],
      TipTable: 'TipTable',
      Amount: 'Amount',
    },
    'Statement',
  );
  const state = { subscriptions: [], methods: [], settings: { ...DEFAULT_SETTINGS, baseCurrency: 'CNY' }, fx: billing.FALLBACK_FX };
  const tree = r.render('Statement', { state, today, onOpen() {} });
  assert.equal(text(tree).includes(t('overview.stmt.kicker')), true);
  assert.ok(JSON.stringify(withClass(tree, 'stmt-num')[0]).includes('"value":-42'));
  // 较上月：42 − 20
  assert.ok(text(withClass(tree, 'stmt-delta')[0]).includes(format.money(22, 'CNY', { compact: true })));
  const cells = withClass(withClass(tree, 'metric-cards')[0], 'metric');
  assert.equal(cells.length, 4);
  const [due, count, perDay] = cells;
  assert.ok(text(due).includes(t('scope.pending')) && text(due).includes(format.money(12, 'CNY', { compact: true })));
  assert.ok(text(count).includes(t('scope.count')) && text(count).includes('2'));
  assert.ok(text(perDay).includes(format.money(42 / 31, 'CNY')));
  assert.equal(text(withClass(tree, 'stmt-cap')[0]).trim(), '');
});

test('概览每月花了多少：默认全部，点分类先单选再多选，全选或取消到空时回到全部', () => {
  const charge = (id: string, category: string, amount: number) =>
    ({ sub: { ...sub, id, category, currency: 'CNY' }, date: today, amount, currency: 'CNY', projected: false }) as unknown as billing.Charge;
  const charges = [charge('a', 'AI', 30), charge('b', 'Tools', 20), charge('c', 'Music', 10)];
  const r = runtime(
    '../app/src/views/Overview.tsx',
    {
      React: renderedReact,
      usePref: (_key: string, initial: unknown) => [initial, () => {}],
      allCharges: () => charges,
      firstStart: () => today,
      Activity: 'Activity',
      TipTable: 'TipTable',
      CatIcon: 'CatIcon',
      Layers: 'Layers',
      ChartColumnStacked: 'ChartColumnStacked',
      Waves: 'Waves',
      catColor: () => '',
    },
    'Spending',
  );
  const state = { subscriptions: [], methods: [], settings: { ...DEFAULT_SETTINGS, baseCurrency: 'CNY' }, fx: billing.FALLBACK_FX };
  const chips = () => withClass(r.render('Spending', { state, today, onOpen() {} }), 'lc');
  const off = () => chips().map((c) => String(c.props.className).includes('off'));
  const click = (label: string) =>
    chips()
      .find((c) => text(c).includes(label))!
      .props.onClick();
  assert.ok(text(chips()[0]).includes(t('list.all')));
  assert.deepEqual(off(), [false, false, false, false]);
  click('Tools');
  assert.deepEqual(off(), [true, true, false, true]);
  click('Music');
  assert.deepEqual(off(), [true, true, false, false]);
  click('AI');
  assert.deepEqual(off(), [false, false, false, false]);
  click('Tools');
  click('Tools');
  assert.deepEqual(off(), [false, false, false, false]);
  click('Music');
  click(t('list.all'));
  assert.deepEqual(off(), [false, false, false, false]);
});

test('概览月度支出图的范围：去年默认选 12 月、明年选 1 月，没有去年扣款时隐藏去年且不改写记住的选择（#15）', () => {
  const charge = (date: string, amount: number) =>
    ({ sub: { ...sub, id: date, category: 'AI', currency: 'CNY' }, date, amount, currency: 'CNY', projected: false }) as unknown as billing.Charge;
  const open = (charges: billing.Charge[], stored: string) => {
    const writes: string[] = [];
    const r = runtime(
      '../app/src/views/Overview.tsx',
      {
        React: renderedReact,
        usePref: () => [stored, (v: string) => writes.push(v)],
        allCharges: (_: unknown, from: string, to: string) => charges.filter((c) => c.date >= from && c.date <= to),
        firstStart: () => today,
        Activity: 'Activity',
        TipTable: 'TipTable',
        CatIcon: 'CatIcon',
        Layers: 'Layers',
        ChartColumnStacked: 'ChartColumnStacked',
        Waves: 'Waves',
        catColor: () => '',
      },
      'Spending',
    );
    const state = { subscriptions: [], methods: [], settings: { ...DEFAULT_SETTINGS, baseCurrency: 'CNY' }, fx: billing.FALLBACK_FX };
    const nodes = all(r.render('Spending', { state, today, onOpen() {} }));
    const picker = nodes.find((e) => e.type === 'Picker')!;
    const chart = nodes.find((e) => e.type === 'Activity')!;
    const edges = chart.props.buckets as { key: string }[];
    return {
      value: picker.props.value,
      options: picker.props.options as { value: string; label: string }[],
      current: chart.props.current,
      first: edges[0].key,
      last: edges[edges.length - 1].key,
      writes,
    };
  };
  const paid = [charge('2025-06-01', 30)];
  const all6 = open(paid, 'extended');
  assert.deepEqual(
    all6.options.map((o) => o.value),
    ['extended', 'past12', 'next12', 'lastYear', 'year', 'nextYear'],
  );
  for (const o of all6.options) assert.ok(o.label && o.label !== `overview.spending.period.${o.value}`, o.value);
  assert.deepEqual([open(paid, 'lastYear').first, open(paid, 'lastYear').last, open(paid, 'lastYear').current], ['2025-01', '2025-12', '2025-12']);
  assert.deepEqual([open(paid, 'nextYear').first, open(paid, 'nextYear').last, open(paid, 'nextYear').current], ['2027-01', '2027-12', '2027-01']);
  assert.equal(open(paid, 'year').current, today.slice(0, 7));
  // 去年只有 0 元记录（失败付款、免费账期）也算没有扣款
  for (const empty of [[], [charge('2025-06-01', 0)]]) {
    const fallback = open(empty, 'lastYear');
    assert.equal(fallback.value, 'extended');
    assert.equal(
      fallback.options.some((o) => o.value === 'lastYear'),
      false,
    );
    assert.deepEqual(fallback.writes, []);
  }
});

test('时间轴金额：宽段显示紧凑负金额，窄段仅保留悬停说明，停用半圆避让且公开隐藏', () => {
  let width = 600;
  const stop = runtime('../app/src/components/StopPanel.tsx', { toast() {} }).exports;
  const r = runtime('../app/src/views/Gantt.tsx', {
    usePref: (_key: string, initial: unknown) => [initial, () => {}],
    useWidth: () => [() => {}, width],
    perLabel: () => 'mo',
    stopDescription: stop.stopDescription,
  });
  const render = (s: Subscription, readonly = false) =>
    r.render('Gantt', {
      rows: [s],
      state: { subscriptions: [s], methods: [], settings: DEFAULT_SETTINGS, fx: billing.FALLBACK_FX, readonly },
      today,
      onOpen() {},
    });
  for (const kind of ['cancel', 'terminate'] as const) {
    const s = phases.stopSubscription(sub, today, kind, today, kind === 'terminate' ? 'Provider closure' : undefined);
    width = 390;
    let tree = render(s);
    assert.equal(withClass(tree, 'gt-unused-amount').length, 0);
    assert.ok(withClass(tree, 'gt-unused')[0].props.title.includes(t('core.stop.lossTitle')));
    width = 2000;
    tree = render(s);
    assert.equal(withClass(tree, 'gt-unused-amount').length, 1);
    assert.equal(text(withClass(tree, 'gt-unused-amount')), `−${format.money(16, 'USD', { compact: true })}`);
    assert.equal(withClass(tree, 'gt-unused')[0].props.style.paddingLeft, kind === 'terminate' ? 11 : 0);
    assert.equal(withClass(render(s, true), 'gt-unused-amount').length, 0);
    // 同样宽度下，超长金额仍应隐藏而不是压到标志或被裁掉。
    assert.equal(withClass(render(phases.stopSubscription({ ...sub, price: 1234567890123 }, today, kind)), 'gt-unused-amount').length, 0);
    const full = phases.stopSubscription(sub, today, kind, today, undefined, { amount: 16 });
    assert.equal(withClass(render(full), 'gt-unused-amount').length, 0);
  }
  assert.ok(text(render(phases.stopSubscription(sub, today, 'cancel'))).includes(t('core.stop.unusedTitle')));
});

test('详情与报告的停止损失采用同一份额和停止日汇率；缺失汇率不变成零', () => {
  const r = runtime('../app/src/views/Detail.tsx', { React: renderedReact }, 'Outcome');
  const stopped = phases.stopSubscription(sub, today, 'cancel', today, undefined, { amount: 6 });
  for (const [rates, history] of [
    [{ USD: 1, CNY: 7 }, { [today]: { USD: 1, CNY: 6.8 } }],
    [{ USD: 1 }, { [today]: { USD: 1, CNY: 6.8 } }],
    [{ USD: 1 }, {}],
  ]) {
    const state = {
      subscriptions: [stopped],
      methods: [],
      settings: { ...DEFAULT_SETTINGS, baseCurrency: 'CNY' },
      fx: { base: 'USD', fetchedAt: today, rates },
      fxHistory: history,
    };
    const expected = metrics.stopLosses(state, today).items[0];
    const tree = r.render('Outcome', { sub: stopped, state, today });
    assert.ok(text(tree).includes(`≈ ${format.flow(-expected.lossBase, 'CNY')}`));
    assert.ok(!text(tree).includes(format.flow(-expected.loss * 7, 'CNY')));
  }
});

// Execute the editor and its real form together; replace only unrelated widgets and persistence.
function editorRuntime(
  original: Subscription,
  day = today,
  ask: (message: string) => Promise<boolean> = async () => assert.fail('Unexpected confirmation'),
  isNew = false,
) {
  const saved: Subscription[] = [];
  const errors: string[] = [];
  const storage = new Map<string, string>();
  let closed = 0;
  const state = { subscriptions: isNew ? [] : [original], methods: [], settings: DEFAULT_SETTINGS, fx: billing.FALLBACK_FX };
  const stops = runtime('../app/src/components/StopPanel.tsx', {}, 'StopFields').exports;
  const r = runtime(
    '../app/src/views/Editor.tsx',
    {
      React: renderedReact,
      StopFields: stops.StopFields,
      onDraftCreated: new WeakMap(),
      localStorage: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => storage.set(key, value),
        removeItem: (key: string) => storage.delete(key),
      },
      structuredClone,
      Sheet: 'Sheet',
      Group: 'Group',
      CategorySheet: 'CategorySheet',
      Toggle: 'Toggle',
      NumInput: 'NumInput',
      RegionSelect: 'RegionSelect',
      MethodPicker: 'MethodPicker',
      SourceField: 'SourceField',
      ContactField: 'ContactField',
      PersonPicker: 'PersonPicker',
      ChangePanel: 'ChangePanel',
      CatIcon: 'CatIcon',
      Pencil: 'Pencil',
      Plus: 'Plus',
      REMIND_DAYS,
      ClearablePreview: 'ClearablePreview',
      LinkInput: 'LinkInput',
      isDataIcon: () => false,
      ReceiptText: 'ReceiptText',
      ArrowUpRight: 'ArrowUpRight',
      cachedAssistantConfigured: () => null,
      loadAssistantConfigured: async () => null,
      currentRoute: () => 'list',
      api: async () => ({ configured: false }),
      searchCatalog: () => [],
      base: (path: string) => path,
      RENEW_CYCLES: [['m1', { unit: 'month', every: 1 }]],
      cycleName: (cycle: any) => cycle.unit,
      categories: () => [],
      presetCat: (name: string) => name,
      isDomainCat: () => false,
      editorMoreKeys,
      editorMoreOpen,
      ask: (message: () => string) => ask(message()),
      toast: (message: string) => errors.push(message),
      saveSub: async (value: Subscription) => saved.push(value),
      mergeEdits: (_old: Subscription, next: Subscription) => next,
      getState: () => state,
      run: async (fn: () => Promise<void>) => {
        try {
          await fn();
        } catch (e) {
          errors.push(String(e));
        }
      },
    },
    'Editor',
  );
  const render = () => {
    const tree = r.render('Editor', { sub: original, state, today: day, onClose: () => closed++ });
    return [...all(tree), ...all(tree.props.foot)];
  };
  return { render, saved, errors, storage, closed: () => closed };
}
const statusControl = (nodes: Element[]) => nodes.find((e) => e.type === 'Seg' && e.props.options.some(([value]: string[]) => value === 'stop'))!;
const button = (nodes: Element[], key: string) => nodes.find((e) => e.type === 'button' && e.children.includes(t(key)))!;

const dateField = (nodes: Element[], key: string) => all(nodes.find((n) => n.type === 'Cell' && n.props.label === t(key))).find((n) => n.type === 'DatePicker');
const changePanel = (nodes: Element[]) => nodes.find((n) => n.type === 'ChangePanel')!;

test('新建订阅仍在计费里填写开始日期或购买日期', () => {
  for (const unit of ['month', 'lifetime'] as const) {
    const r = editorRuntime({ ...sub, cycle: { unit, every: 1 } }, today, undefined, true);
    const label = unit === 'lifetime' ? 'editor.field.purchased' : 'editor.field.start';
    assert.equal(changePanel(r.render()), undefined);
    dateField(r.render(), label)!.props.onChange('2026-09-15');
    assert.equal(dateField(r.render(), label)?.props.value, '2026-09-15');
  }
});

test('#58 计费与历程同步更正开始日，保存并重开后扣款和本期均从 15 日起算', async () => {
  const day = '2026-12-17';
  const start = '2026-11-15';
  for (const path of ['billing', 'history', 'legacy', 'manual']) {
    const original = path === 'legacy' ? { ...sub, start, billingStart: day, nextDue: '2027-01-17' } : { ...sub, start: day };
    const questions: string[] = [];
    const r = editorRuntime(original, day, async (message) => {
      questions.push(message);
      return true;
    });
    const field = dateField(r.render(), 'editor.field.start');
    assert.equal(field?.props.value, original.start);
    if (path === 'history') await changePanel(r.render()).props.onStart(original.start, start);
    else await field!.props.onChange(start);
    assert.equal(dateField(r.render(), 'editor.field.start')?.props.value, start);
    assert.equal(questions.length, path === 'legacy' ? 1 : 0);
    assert.equal(changePanel(r.render()).props.f.start, start);
    assert.equal(changePanel(r.render()).props.f.billingStart, undefined);
    if (path === 'manual') {
      r.render()
        .find((n) => n.type === 'Seg' && n.props.value === 'auto')!
        .props.onChange('manual');
      assert.equal(dateField(r.render(), 'editor.field.manualDue')?.props.value, '2027-01-15');
    }
    await button(r.render(), 'common.done').props.onClick();
    assert.deepEqual(r.errors, []);
    const written = prepareSubWrite(original, JSON.parse(JSON.stringify(r.saved[0])), day, { subscriptions: [original], methods: [], fx: billing.FALLBACK_FX });
    assert.equal(written.error, undefined);
    const saved = written.sub!;
    assert.equal(saved.billingStart, undefined);
    const reopened = editorRuntime(saved, day).render();
    assert.equal(changePanel(reopened).props.f.start, start);
    assert.equal(dateField(reopened, 'editor.field.start')?.props.value, start);
    assert.deepEqual(
      billing.chargesBetween(saved, start, day, day).map((c) => c.date),
      [start, '2026-12-15'],
    );
    const period = billing.billingPeriod(saved, day);
    assert.equal(period.from, '2026-12-15');
    assert.equal(period.paidThrough, '2027-01-14');
    assert.equal(billing.nextCharge(saved, day), '2027-01-15');
    const state = { subscriptions: [saved], methods: [], settings: { ...DEFAULT_SETTINGS, baseCurrency: 'USD' }, fx: billing.FALLBACK_FX };
    assert.equal(metrics.yearCost(state, saved, day), 2 * original.price);
    if (path === 'manual')
      assert.deepEqual(
        saved.payments?.map((p) => p.date),
        [start, '2026-12-15'],
      );
    else assert.equal(saved.payments, undefined);
  }
});

test('计费和历程连续改日共用草稿，下一次扣款和取消截止日随之重算，取消表单不落账', async () => {
  const original = { ...sub, nextDue: '2026-11-05', cancelLeadDays: 2, notes: 'Example' };
  const r = editorRuntime(original);
  await dateField(r.render(), 'editor.field.start')!.props.onChange('2026-09-12');
  assert.equal(changePanel(r.render()).props.f.start, '2026-09-12');
  assert.equal(dateField(r.render(), 'core.renewal.nextDue')?.props.value, '2026-11-12');
  await changePanel(r.render()).props.onStart('2026-09-12', '2026-09-15');
  assert.equal(dateField(r.render(), 'editor.field.start')?.props.value, '2026-09-15');
  assert.equal(dateField(r.render(), 'core.renewal.nextDue')?.props.value, '2026-11-15');
  const draft = changePanel(r.render()).props.f;
  const projected = billing.preserveRenewalHistory(original, draft, today);
  assert.equal(billing.renewalDates(projected, today).cancelBy, '2026-11-13');
  await button(r.render(), 'common.cancel').props.onClick();
  assert.deepEqual(r.saved, []);
  assert.equal(original.start, sub.start);
  assert.equal(original.nextDue, '2026-11-05');
});

test('重选历程开始日只在推算日期不一致时确认，取消和普通保存均保留旧规则', async () => {
  const original = { ...sub, billingStart: '2026-10-17', nextDue: '2026-11-17' };
  const questions: string[] = [];
  const r = editorRuntime(original, today, async (message) => {
    questions.push(message);
    return false;
  });
  await changePanel(r.render()).props.onStart(sub.start, sub.start);
  assert.equal(questions.length, 1);
  assert.ok(questions[0].includes(format.cnDateFull(original.billingStart)));
  assert.ok(questions[0].includes(format.cnDateFull(sub.start)));
  await button(r.render(), 'common.done').props.onClick();
  assert.equal(r.saved[0].billingStart, original.billingStart);
  assert.equal(r.saved[0].nextDue, original.nextDue);
  for (const record of [sub, { ...sub, billingStart: sub.start }, { ...original, payments: [{ date: sub.start, amount: 12 }] }]) {
    const editor = editorRuntime(record);
    await changePanel(editor.render()).props.onStart(sub.start, sub.start);
    assert.equal(changePanel(editor.render()).props.f.billingStart, record.billingStart);
    assert.deepEqual(editor.errors, []);
  }
});

test('更正购买日期、已有实付的确认与取消，以及同次调价保留原价', async () => {
  const start = '2026-09-15';
  const lifetime = editorRuntime({ ...sub, cycle: { unit: 'lifetime', every: 1 } });
  await dateField(lifetime.render(), 'editor.field.purchased')!.props.onChange(start);
  assert.equal(changePanel(lifetime.render()).props.f.start, start);
  await button(lifetime.render(), 'common.done').props.onClick();
  assert.deepEqual(
    billing.chargesBetween(lifetime.saved[0], start, today, today).map((c) => c.date),
    [start],
  );
  const paid = { ...sub, payments: [{ date: sub.start, amount: 12 }] };
  let asked = 0;
  const r = editorRuntime(paid, today, async () => ++asked === 2);
  await dateField(r.render(), 'editor.field.start')!.props.onChange('2026-10-15');
  assert.equal(dateField(r.render(), 'editor.field.start')?.props.value, sub.start);
  assert.equal(changePanel(r.render()).props.f.start, sub.start);
  await changePanel(r.render()).props.onStart(sub.start, '2026-10-15');
  assert.equal(dateField(r.render(), 'editor.field.start')?.props.value, '2026-10-15');
  assert.equal(asked, 2);
  await button(r.render(), 'common.done').props.onClick();
  assert.equal(r.saved[0].billingStart, sub.start);
  assert.deepEqual(r.saved[0].payments, paid.payments);
  const price = editorRuntime(sub);
  price
    .render()
    .find((n) => n.type === 'NumInput' && n.props.value === sub.price)!
    .props.onValue(42);
  await changePanel(price.render()).props.onStart(sub.start, start);
  await button(price.render(), 'common.done').props.onClick();
  assert.equal(billing.priceAt(price.saved[0], start), sub.price);
  assert.equal(billing.priceAt(price.saved[0], today), 42);
});

test('多阶段的订阅开始日期与首段双向同步，不移动后续套餐或越过阶段边界', async () => {
  const early = { ...sub, start: '2026-01-05' };
  const original = phases.switchPlan(early, sub.start, { price: 19, cycle: sub.cycle, currency: 'EUR' });
  const r = editorRuntime(original);
  const field = () => dateField(r.render(), 'editor.field.subscriptionStart')!.props;
  assert.equal(field().value, early.start);
  await field().onChange('2026-01-10');
  assert.equal(changePanel(r.render()).props.f.phases[0].start, '2026-01-10');
  await changePanel(r.render()).props.onStart('2026-01-10', '2026-01-15');
  assert.equal(field().value, '2026-01-15');
  await field().onChange(sub.start);
  assert.deepEqual(r.errors, [t('core.phase.startOrder')]);
  assert.equal(field().value, '2026-01-15');
  await button(r.render(), 'common.done').props.onClick();
  assert.equal(r.saved[0].start, '2026-01-15');
  assert.deepEqual(
    r.saved[0].phases!.map((p) => p.start),
    ['2026-01-15', sub.start],
  );
});

test('多阶段在历程校正中间段，保留前一段实付、后续计划和手动到期日', async () => {
  const early = { ...sub, start: '2026-01-05', payments: [{ date: '2026-01-05', amount: 31 }] };
  const middle = phases.switchPlan(early, sub.start, { price: 19, cycle: sub.cycle, currency: 'EUR' });
  const original = phases.switchPlan(middle, '2027-01-01', { price: 20, cycle: sub.cycle, currency: 'USD', planned: true });
  const r = editorRuntime(original);
  await changePanel(r.render()).props.onStart(sub.start, '2026-09-15');
  assert.equal(dateField(r.render(), 'editor.field.subscriptionStart')?.props.value, early.start);
  r.render()
    .find((n) => n.type === 'Seg' && n.props.value === 'auto')!
    .props.onChange('manual');
  await button(r.render(), 'common.done').props.onClick();
  assert.deepEqual(r.errors, []);
  const saved = r.saved[0].phases!;
  assert.deepEqual(saved[0].payments, early.payments);
  assert.equal(saved[0].end, '2026-09-14');
  assert.equal(saved[1].nextDue, '2026-11-15');
  assert.deepEqual(
    saved[1].payments?.map((p) => [p.date, p.amount]),
    [
      ['2026-09-15', 19],
      ['2026-10-15', 19],
    ],
  );
  assert.deepEqual(JSON.parse(JSON.stringify(saved[2])), JSON.parse(JSON.stringify(original.phases![2])));
});

test('历程更正非当前阶段，已存自动扣款日跟随更正，手动到期日不动', async () => {
  for (const renewal of [undefined, 'manual'] as const) {
    const old = { ...sub, start: '2026-05-17', nextDue: '2026-07-17', renewal };
    const original = phases.switchPlan(old, '2026-10-01', { price: 20, currency: 'USD', cycle: sub.cycle });
    const r = editorRuntime(original);
    await changePanel(r.render()).props.onStart(old.start, '2026-05-15');
    await button(r.render(), 'common.done').props.onClick();
    const written = prepareSubWrite(original, JSON.parse(JSON.stringify(r.saved[0])), today, {
      subscriptions: [original],
      methods: [],
      fx: billing.FALLBACK_FX,
    });
    assert.equal(written.error, undefined);
    const first = billing.phaseSubs(written.sub!)[0];
    assert.equal(first.nextDue, renewal ? old.nextDue : '2026-07-15');
    if (!renewal)
      assert.deepEqual(
        billing.chargesBetween(first, first.start, today, today).map((c) => c.date),
        ['2026-05-15', '2026-06-15', '2026-07-15', '2026-08-15', '2026-09-15'],
      );
  }
});

test('把当前阶段移到将来时保留同次手填的下次扣款日', async () => {
  const old = { ...sub, start: '2026-01-05', notes: 'Example' };
  const original = phases.switchPlan(old, sub.start, { price: 20, currency: 'USD', cycle: sub.cycle });
  const r = editorRuntime(original);
  dateField(r.render(), 'core.renewal.nextDue')!.props.onChange('2026-12-09');
  await changePanel(r.render()).props.onStart(sub.start, '2026-11-10');
  await button(r.render(), 'common.done').props.onClick();
  assert.deepEqual(r.errors, []);
  assert.equal(r.saved[0].phases![1].nextDue, '2026-12-09');
});

test('未保存的调价遇到开始日跨阶段，提示先保存，不把新价格追溯到历史', async () => {
  const old = { ...sub, start: '2026-05-17' };
  const original = phases.switchPlan(old, '2027-01-10', { price: 20, currency: 'USD', cycle: sub.cycle });
  const r = editorRuntime(original);
  r.render()
    .find((n) => n.type === 'NumInput' && n.props.value === old.price)!
    .props.onValue(42);
  await changePanel(r.render()).props.onStart('2027-01-10', '2026-10-15');
  assert.deepEqual(r.errors, [t('editor.history.savePriceFirst')]);
  assert.equal(changePanel(r.render()).props.f.phases[1].start, '2027-01-10');
  await button(r.render(), 'common.done').props.onClick();
  assert.equal(billing.priceAt(r.saved[0], '2026-07-17'), old.price);
  assert.equal(billing.priceAt(r.saved[0], today), 42);
});

test('编辑状态：唯一控件，选择停止不写入，完成才保存到期不续；取消丢弃草稿', async () => {
  const r = editorRuntime(sub);
  let nodes = r.render();
  assert.ok(statusControl(nodes), 'Status must offer a single Stop option');
  assert.equal(statusControl(nodes).props.value, 'active');
  assert.equal(nodes.filter((n) => n.type === 'Picker' && n.props.ariaLabel === t('core.stop.method')).length, 0);
  statusControl(nodes).props.onChange('stop');
  nodes = r.render();
  assert.equal(statusControl(nodes).props.value, 'stop');
  assert.equal(r.saved.length, 0);
  assert.ok(!nodes.some((n) => n.type === 'button' && n.children.includes(t('common.apply'))));
  await button(nodes, 'common.done').props.onClick();
  assert.equal(r.saved[0].status, 'cancelled');
  assert.equal(r.saved[0].end, '2026-11-04');
  assert.equal(r.saved[0].stop, undefined);
  assert.equal(r.errors.length, 0);
  const cancelled = editorRuntime(sub);
  statusControl(cancelled.render()).props.onChange('stop');
  button(cancelled.render(), 'common.cancel').props.onClick();
  assert.equal(cancelled.saved.length, 0);
  assert.equal(cancelled.closed(), 1);
  assert.equal(cancelled.storage.size, 0);
});

test('编辑状态：立即停止及退款随完成保存，错误不关闭，改回计费中清除停止信息', async () => {
  const r = editorRuntime(sub);
  statusControl(r.render()).props.onChange('stop');
  let nodes = r.render();
  nodes.find((n) => n.type === 'Picker' && n.props.ariaLabel === t('core.stop.method'))!.props.onChange('cancel');
  nodes = r.render();
  nodes.find((n) => n.type === 'Picker' && n.props.ariaLabel === t('editor.payment.kind.refund'))!.props.onChange('yes');
  nodes = r.render();
  const refundAmount = () => all(nodes.find((n) => n.type === 'Cell' && n.props.label === t('core.stop.refundAmount'))).find((n) => n.type === 'MoneyInput')!;
  refundAmount().props.onChange({ target: { value: '32' } });
  await button(r.render(), 'common.done').props.onClick();
  assert.equal(r.saved.length, 0);
  assert.equal(r.closed(), 0);
  nodes = r.render();
  refundAmount().props.onChange({ target: { value: '6' } });
  await button(r.render(), 'common.done').props.onClick();
  assert.equal(r.saved[0].stop!.kind, 'cancel');
  assert.equal(r.saved[0].payments!.filter((p) => p.kind === 'refund')[0].amount, -6);
  const restore = editorRuntime(r.saved[0]);
  assert.equal(statusControl(restore.render()).props.value, 'stop');
  assert.equal(restore.render().find((n) => n.type === 'Picker' && n.props.ariaLabel === t('core.stop.method'))!.props.value, 'cancel');
  statusControl(restore.render()).props.onChange('active');
  assert.equal(restore.saved.length, 0);
  await button(restore.render(), 'common.done').props.onClick();
  assert.equal(restore.saved[0].status, 'active');
  assert.equal(restore.saved[0].stop, undefined);
  assert.equal(restore.saved[0].end, undefined);
  assert.deepEqual(restore.saved[0].payments, r.saved[0].payments);
});

test('编辑状态：已有到期不续、试用、暂停、服务方停用及买断', async () => {
  for (const original of [phases.cancelAtEnd(sub, '2026-11-04', today), { ...sub, status: 'cancelled' as const, end: '2026-10-10' }]) {
    const r = editorRuntime(original);
    assert.equal(statusControl(r.render()).props.value, 'stop');
    assert.ok(r.render().some((n) => n.type === 'Picker' && n.props.value === 'nonrenew'));
  }
  const trial = editorRuntime(sub);
  statusControl(trial.render()).props.onChange('trial');
  let nodes = trial.render();
  all(nodes.find((n) => n.type === 'Cell' && n.props.label === t('editor.field.trialEnd')))
    .find((n) => n.type === 'DatePicker')!
    .props.onChange('2026-10-30');
  await button(trial.render(), 'common.done').props.onClick();
  assert.equal(trial.saved[0].trialEnd, '2026-10-30');
  assert.equal(trial.saved[0].status, 'trial');
  const paused = editorRuntime(sub);
  statusControl(paused.render()).props.onChange('paused');
  nodes = paused.render();
  all(nodes.find((n) => n.type === 'Cell' && n.props.label === t('editor.field.pausedAt')))
    .find((n) => n.type === 'DatePicker')!
    .props.onChange('2026-10-18');
  await button(paused.render(), 'common.done').props.onClick();
  assert.equal(paused.saved[0].pausedAt, '2026-10-18');
  assert.equal(paused.saved[0].status, 'paused');
  const terminated = editorRuntime(phases.stopSubscription(sub, today, 'terminate'));
  assert.equal(statusControl(terminated.render()).props.disabledKeys, undefined);
  assert.deepEqual(
    terminated
      .render()
      .find((n) => n.type === 'Picker' && n.props.ariaLabel === t('core.stop.method'))!
      .props.options.map((o: any) => o.value),
    ['terminate'],
  );
  const lifetime = editorRuntime({ ...sub, cycle: { unit: 'lifetime', every: 1 } });
  assert.equal(statusControl(lifetime.render()), undefined);
});

test('编辑停止字段：延期到续费日仍提示扣款；已有退款金额随日期修改保留', () => {
  const scheduled = editorRuntime(phases.cancelAtEnd(sub, '2026-11-04', today));
  let nodes = scheduled.render();
  nodes.find((n) => n.type === 'DatePicker' && n.props.value === '2026-11-04')!.props.onChange('2026-11-05');
  nodes = scheduled.render();
  const warning = nodes.find((n) => n.type === 'Cell' && n.props.label === t('core.stop.date'))!.props.sub;
  assert.equal(text(warning), t('core.stop.chargeOnEnd'));
  const refunded = editorRuntime(phases.stopSubscription(sub, today, 'cancel', today, undefined, { amount: 6 }));
  nodes = refunded.render();
  nodes.find((n) => n.type === 'DatePicker' && n.props.value === today)!.props.onChange('2026-10-18');
  nodes = refunded.render();
  const amount = all(nodes.find((n) => n.type === 'Cell' && n.props.label === t('core.stop.refundAmount'))).find((n) => n.type === 'MoneyInput')!;
  assert.equal(amount.props.value, '6');
});

test('编辑状态跟随既有历程操作：停用后新增阶段续订不会再次提交旧停止草稿', async () => {
  const original = phases.stopSubscription(sub, '2026-10-18', 'terminate', '2026-10-18', 'Closure', { amount: 6 });
  const r = editorRuntime(original);
  const resumed = phases.resume(original, today, { price: 40, currency: 'EUR', cycle: sub.cycle });
  r.render()
    .find((n) => n.type === 'ChangePanel')!
    .props.setF(resumed);
  const nodes = r.render();
  assert.equal(statusControl(nodes).props.value, 'active');
  assert.ok(!nodes.some((n) => n.type === 'Picker' && n.props.ariaLabel === t('core.stop.method')));
  await button(nodes, 'common.done').props.onClick();
  assert.equal(r.errors.length, 0);
  assert.equal(r.saved[0].stop, undefined);
  assert.equal(r.saved[0].phases!.length, 2);
  assert.equal(r.saved[0].phases![0].stop!.kind, 'terminate');
  assert.equal(r.saved[0].phases![0].payments!.filter((p) => p.kind === 'refund').length, 1);
});

test('all-history timeline omits today for stopped-only scopes even in the current month or with future unused service', () => {
  const stop = runtime('../app/src/components/StopPanel.tsx', { toast() {} }).exports;
  const r = runtime('../app/src/views/Gantt.tsx', {
    usePref: (key: string, initial: unknown) => [key === 'gantt-zoom' ? 'all' : initial, () => {}],
    useWidth: () => [() => {}, 600],
    perLabel: () => 'mo',
    stopDescription: stop.stopDescription,
  });
  const render = (subs: Subscription[]) =>
    all(
      r.render('Gantt', {
        rows: subs,
        state: { subscriptions: subs, methods: [], settings: DEFAULT_SETTINGS, fx: billing.FALLBACK_FX },
        today,
        onOpen() {},
      }),
    );
  const countToday = (nodes: Element[]) => nodes.filter((e) => e.props.className === 'gt-today').length;
  const stopped = phases.stopSubscription(sub, today, 'terminate', '2026-10-10');
  assert.equal(countToday(render([stopped])), 0);
  const fullyRefunded = phases.stopSubscription(sub, today, 'terminate', '2026-10-10', undefined, { amount: 31 });
  assert.equal(countToday(render([fullyRefunded])), 0);
  assert.equal(countToday(render([stopped, { ...sub, id: 'fictional-active' }])), 1);
});

test('narrow unused service keeps a full 22px display segment behind the termination mark', () => {
  const stop = runtime('../app/src/components/StopPanel.tsx', { toast() {} }).exports;
  const r = runtime('../app/src/views/Gantt.tsx', {
    usePref: (_key: string, initial: unknown) => [initial, () => {}],
    useWidth: () => [() => {}, 180],
    perLabel: () => 'week',
    stopDescription: stop.stopDescription,
  });
  const short = phases.stopSubscription({ ...sub, cycle: { unit: 'week', every: 1 }, price: 7 }, today, 'terminate', '2026-10-06');
  const nodes = all(
    r.render('Gantt', {
      rows: [short],
      state: { subscriptions: [short], methods: [], settings: DEFAULT_SETTINGS, fx: billing.FALLBACK_FX },
      today,
      onOpen() {},
    }),
  );
  const unused = nodes.find((e) => e.props.className === 'gt-unused')!;
  const mark = nodes.find((e) => e.props.className === 'gt-stop')!;
  assert.ok(unused);
  assert.ok(unused.props.style.width >= 22);
  assert.equal(unused.props.style.left, mark.props.style.left + 11);
  assert.equal(
    all(unused).some((e) => e.props.className === 'gt-unused-amount'),
    false,
  );
});

test('订阅详情表头不放官网和停用：停用只走编辑表单，停用后仍可恢复', () => {
  const detail = readFileSync(new URL('../app/src/views/Detail.tsx', import.meta.url), 'utf8');
  for (const removed of ['StopPanel', 'CircleStop', 'ExternalLink', 'setStopping', 'detail.action.website', 'core.stop.title']) {
    assert.equal(detail.includes(removed), false, removed);
  }
  assert.equal(detail.includes('sub.url'), false);
  assert.ok(detail.includes("t('core.stop.restore')"));
  assert.ok(detail.includes("t('detail.action.edit')"));
  const editor = readUiSource(new URL('../app/src/views/editor/Sections.tsx', import.meta.url));
  assert.ok(editor.includes('<StopFields'));
  // 退款结算币种默认值取自账本设置，编辑器和停用弹窗要一致
  assert.ok(editor.includes('stopForm(syncPhase(f, today), today, state)'));
});

test('纯免费附赠详情不放扣款记录和记一笔；跟随主订阅的免费附赠不单独暂停，已暂停的仍可恢复', () => {
  const detail = readFileSync(new URL('../app/src/views/Detail.tsx', import.meta.url), 'utf8');
  assert.ok(detail.includes('const charges = pureFreePerk ? null : ('));
  assert.ok(detail.includes('(paused || !(freeBundle && followsParent(cur)))'));
});

test('#58 已有付款或手动到期日才展示可选日期，可切换、恢复或自己指定，保存后不重复出现', async () => {
  const day = '2026-12-17';
  const start = '2026-11-15';
  const originalDue = '2027-01-17';
  const aligned = '2027-01-15';
  const presets = (nodes: Element[]) => nodes.find((n) => n.type === 'DatePicker' && n.props.presets)?.props.presets;
  for (const renewal of [undefined, 'manual'] as const) {
    for (const pick of [originalDue, aligned, '2027-01-26']) {
      const original = { ...sub, start: day, nextDue: originalDue, renewal, payments: renewal ? undefined : [{ date: day, amount: 31 }] };
      const r = editorRuntime(original, day);
      const field = () => dateField(r.render(), renewal ? 'editor.field.manualDue' : 'core.renewal.nextDue')!;
      assert.equal(presets(r.render()), undefined);
      await dateField(r.render(), 'editor.field.start')!.props.onChange(start);
      assert.equal(field().props.value, originalDue);
      assert.deepEqual(presets(r.render()), [
        { label: t('editor.field.originalDue'), date: originalDue },
        { label: t('editor.field.alignedDue'), date: aligned },
      ]);
      field().props.onChange(presets(r.render())[1].date);
      assert.equal(field().props.value, aligned);
      if (pick === originalDue) field().props.onChange(presets(r.render())[0].date);
      if (pick === '2027-01-26') field().props.onChange(pick);
      assert.equal(field().props.value, pick);
      await button(r.render(), 'common.done').props.onClick();
      assert.deepEqual(r.errors, []);
      const saved = prepareSubWrite(original, JSON.parse(JSON.stringify(r.saved[0])), day, {
        subscriptions: [original],
        methods: [],
        fx: billing.FALLBACK_FX,
      }).sub!;
      assert.equal(billing.nextCharge(saved, day), pick);
      assert.deepEqual(saved.payments, original.payments);
      assert.equal(presets(editorRuntime(saved, day).render()), undefined);
    }
  }
  for (const original of [
    { ...sub, start: day },
    { ...sub, start: day, renewal: 'manual' as const, nextDue: aligned },
  ]) {
    const r = editorRuntime(original, day);
    await changePanel(r.render()).props.onStart(day, start);
    assert.equal(presets(r.render()), undefined);
  }
});

test('#58 只提醒尚未确认的日期分歧，直接保存保留原日期，重新指定开始日后按新结果提醒', async () => {
  const day = '2026-12-17';
  const originalDue = '2027-01-17';
  for (const renewal of [undefined, 'manual'] as const) {
    const original = { ...sub, start: day, nextDue: originalDue, renewal, payments: renewal ? undefined : [{ date: day, amount: 31 }] };
    const key = renewal ? 'editor.field.manualDue' : 'core.renewal.nextDue';
    const r = editorRuntime(original, day);
    const due = () => dateField(r.render(), key);
    const start = (date: string) => dateField(r.render(), 'editor.field.start')!.props.onChange(date);
    assert.equal(due()?.props.reviewHint, undefined);
    await start('2026-11-15');
    assert.equal(due()!.props.value, originalDue);
    assert.ok(due()!.props.reviewHint?.includes(format.cnDateFull('2027-01-15')));
    due()!.props.onChange(originalDue);
    assert.equal(due()!.props.reviewHint, undefined);
    await changePanel(r.render()).props.onStart('2026-11-15', '2026-11-14');
    assert.ok(due()!.props.reviewHint?.includes(format.cnDateFull('2027-01-14')));
    due()!.props.onChange('2027-01-14');
    assert.equal(due()!.props.reviewHint, undefined);
    due()!.props.onChange('2027-01-24');
    assert.equal(due()!.props.reviewHint, undefined);
    due()!.props.onChange(originalDue);
    assert.equal(due()!.props.reviewHint, undefined);
    await start('2026-11-17');
    assert.equal(due()?.props.reviewHint, undefined);
    await start('2026-11-12');
    assert.ok(due()!.props.reviewHint);
    await button(r.render(), 'common.done').props.onClick();
    assert.deepEqual(r.errors, []);
    assert.equal(r.saved[0].nextDue, originalDue);
    assert.equal(dateField(editorRuntime(r.saved[0], day).render(), key)?.props.reviewHint, undefined);
  }
});
