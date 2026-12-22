// 插件组件与插槽：实体只来自投影、when.refs 的授权与缓存、插槽上限与空渲染，以及陈列示例走真实渲染器。全部使用虚构数据。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { openD1 } from '../docker/d1.mjs';
import { openR2 } from '../docker/r2.mjs';
import { NODE_TYPES, validateUITree } from '../shared/plugin-ui.ts';
import { DEFAULT_SETTINGS } from '../shared/types.ts';
import { ensureMigrated } from '../worker/migrate.ts';
import { upsert, writePeople } from '../worker/store.ts';
import { installBundle, setPluginEnabled } from '../worker/plugins/store.ts';
import { writeMetaJson } from '../worker/plugins/registry.ts';
import { pluginRoutes } from '../worker/plugins/routes.ts';
import { putRecord } from '../worker/plugins/records.ts';
import { createRefCache } from '../app/src/plugins/slot-refs.ts';
import { fieldsOf, FormState } from '../app/src/plugins/form-state.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const out = mkdtempSync(join(tmpdir(), 'calends-plugin-components-'));
after(() => rmSync(out, { recursive: true, force: true }));

/** 渲染器与浏览器侧模块按应用的写法打包一份，服务端渲染用；useSyncExternalStore 读当前快照 */
let app;
before(async () => {
  const file = join(out, 'app.mjs');
  const src = join(root, 'app/src');
  await build({
    stdin: {
      resolveDir: root,
      contents: `
        export { NativeSurface } from './app/src/plugins/NativeRenderer.tsx';
        export { pluginEntities, resolveEntity } from './app/src/plugins/entities.ts';
        export { pickSections, sectionCandidates } from './app/src/plugins/runtime.ts';
        export { entityPayload } from './app/src/plugins/EditorSchemaSection.tsx';
        export { createElement } from 'react';
        export { renderToStaticMarkup } from 'react-dom/server';
        export { flatten, setLocale, setLocaleOverlay } from './shared/i18n.ts';
        export { StepRows } from './app/src/plugins/ProposalSheet.tsx';
      `,
    },
    bundle: true,
    format: 'esm',
    platform: 'node',
    jsx: 'automatic',
    outfile: file,
    logLevel: 'error',
    loader: { '.css': 'empty', '.png': 'empty', '.svg': 'empty' },
    define: { 'import.meta.env.BASE_URL': '"/"', 'import.meta.env.DEV': 'false', 'import.meta.env.PROD': 'true' },
    banner: { js: "import{createRequire}from'node:module';const require=createRequire(import.meta.url);" },
    plugins: [
      {
        name: 'shims',
        setup(b) {
          b.onResolve({ filter: /^react$/ }, (a) => (a.importer.startsWith(src) ? { path: 'react', namespace: 'shim' } : undefined));
          b.onResolve({ filter: /^react-original$/ }, () => b.resolve('react', { resolveDir: root, kind: 'import-statement' }));
          b.onResolve({ filter: /\?(url|raw)$/ }, () => ({ path: 'asset', namespace: 'shim' }));
          b.onResolve({ filter: /^\.\.?\/i18n\.ts$/ }, (a) => (a.importer.startsWith(src) ? { path: 'i18n', namespace: 'shim' } : undefined));
          b.onLoad({ filter: /.*/, namespace: 'shim' }, (a) => ({
            resolveDir: root,
            contents:
              a.path === 'react'
                ? "export * from 'react-original'; export const useSyncExternalStore = (s, get) => get();"
                : a.path === 'i18n'
                  ? "export const initialLocale = () => 'en', preferredLocale = () => 'en'; export const loadLocale = async () => {}; export const tx = (k) => [k]; export const setLocaleOverlay = () => {};"
                  : "export default '';",
          }));
        },
      },
    ],
  });
  globalThis.location ??= { search: '', pathname: '/' };
  globalThis.matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  app = await import(pathToFileURL(file));
  const messages = {};
  for (const ns of ['plugins', 'family', 'picker', 'common', 'ui', 'calendar'])
    app.flatten(ns, JSON.parse(readFileSync(join(root, `shared/locales/en/${ns}.json`), 'utf8')), messages);
  app.setLocale('en', [messages]);
});

const today = '2026-06-15';
const sub = (id, extra = {}) => ({
  id,
  name: `Fictional ${id}`,
  category: 'Software',
  tags: [],
  price: 10,
  currency: 'USD',
  cycle: { unit: 'month', every: 1 },
  start: '2020-01-01',
  status: 'active',
  ...extra,
});
const member = (id, personId) => ({ id, name: id, personId, share: 1, fee: 1, joined: '2026-01-01', receipts: [] });
const person = (id) => ({ id, name: `Person ${id}`, contactVia: 'mail', contact: `${id}@example.test`, note: `note ${id}` });
const ledger = () => ({
  subscriptions: [
    sub('live', { share: { role: 'owner', seats: 3, members: [member('m1', 'p1')] } }),
    sub('paid', { proxy: { personId: 'p2', forName: 'Person p2' } }),
  ],
  people: [person('p1'), person('p2')],
  methods: [],
  categories: [],
  events: [],
  settings: { ...DEFAULT_SETTINGS, baseCurrency: 'USD', timezone: 'UTC' },
  fx: { base: 'USD', rates: { USD: 1, CNY: 7 }, fetchedAt: today },
  readonly: false,
});
const ALL = ['subscriptions:summary', 'subscriptions:charges', 'people:summary'];

test('实体只来自投影：代付订阅与只在代付里的人解析不到，也不进选择器和时间线；不带联系方式', () => {
  const entities = app.pluginEntities(ledger(), ALL, today);
  assert.equal(app.resolveEntity(entities, 'subscription', 'paid'), undefined);
  assert.equal(app.resolveEntity(entities, 'person', 'p2'), undefined);
  assert.deepEqual(
    entities.list('subscription').map((s) => s.id),
    ['live'],
  );
  assert.deepEqual(
    entities.list('person').map((p) => p.id),
    ['p1'],
  );
  assert.doesNotMatch(JSON.stringify([entities.list('person'), entities.list('subscription')]), /example\.test|note p1|"price"|share/);
  assert.equal(entities.charges('paid', { start: '2026-01-01', end: '2026-12-31' }), undefined);
  assert.equal(entities.charges('unknown', { start: '2026-01-01', end: '2026-12-31' }), undefined);
  const none = app.pluginEntities(ledger(), [], today);
  assert.deepEqual([none.list('subscription'), none.list('person')], [[], []]);
});

test('自动扣款分段要扣款授权，且不超出三年窗口', () => {
  const win = { start: '2015-01-01', end: '2040-01-01' };
  assert.equal(app.pluginEntities(ledger(), ['subscriptions:summary'], today).charges('live', win), undefined);
  const segments = app.pluginEntities(ledger(), ALL, today).charges('live', win);
  assert.ok(segments.length > 24);
  assert.ok(segments.every((g) => g.from >= '2023-06-13' && g.until <= '2029-06-17'));
  assert.equal(segments.filter((g) => g.kind === 'future').length, 1);
});

test('多币种合计按本位币折算，缺金额或缺汇率时不当 0', () => {
  const entities = app.pluginEntities(ledger(), ALL, today);
  const ok = entities.total([
    { value: 1, currency: 'USD' },
    { value: 7, currency: 'CNY' },
  ]);
  assert.deepEqual([ok.value, ok.incomplete], [2, false]);
  assert.equal(entities.total([{ value: null, currency: 'USD' }]).incomplete, true);
  assert.equal(entities.total([{ value: 1, currency: 'XXX' }]).incomplete, true);
});

test('新增字段的提交值：画面上显示什么就提交什么', () => {
  const tree = {
    type: 'Form',
    id: 'f',
    children: [
      { type: 'NumberField', name: 'n' },
      { type: 'StepperField', name: 'step', min: 2 },
      { type: 'ToggleField', name: 'on' },
      { type: 'CurrencyField', name: 'ccy' },
      { type: 'ChipsField', name: 'many', options: [], multiple: true },
      { type: 'ChipsField', name: 'one', options: [] },
      { type: 'SubPicker', name: 'sub' },
    ],
  };
  const fields = fieldsOf(tree, 'f', 'USD');
  const form = new FormState('', {});
  assert.deepEqual(form.snapshot(fields), { step: 2, on: false, ccy: 'USD', many: [] });
  const ref = (name) => fields.find((f) => f.name === name);
  form.write(ref('n'), '-3.5');
  form.write(ref('on'), true);
  form.write(ref('one'), 'a');
  form.write(ref('sub'), 'live');
  assert.deepEqual(form.snapshot(fields), { n: -3.5, step: 2, on: true, ccy: 'USD', many: [], one: 'a', sub: 'live' });
  form.write(ref('n'), '-');
  assert.equal(form.markInvalid(fields), true);
});

// ---------- when.refs ----------
const MAIN = "calends.surface('block', { render: () => null });\n";
const sha = (s) => createHash('sha256').update(s).digest('hex');
const manifest = (id, data) => ({
  id,
  name: `Fictional ${id}`,
  version: '1.0.0',
  api: '^1.0',
  tier: 2,
  capabilities: { data, writes: ['plugin:records'], contexts: ['app'], egress: [] },
  contributes: {
    collections: [
      {
        id: 'bundles',
        schemaVer: 1,
        schema: {
          type: 'object',
          properties: {
            subs: { type: 'array', items: { type: 'string' } },
            who: { type: 'string' },
            nested: { type: 'object', properties: { subs: { type: 'string' } } },
          },
        },
        indexes: [],
        refs: { subscriptionIdFields: ['subs'], personIdFields: ['who'] },
      },
    ],
    surfaces: [{ id: 'block', slot: 'subscription.section', title: 'Block', when: { refs: 'bundles' } }],
  },
  main: 'main.js',
  assets: { 'main.js': sha(MAIN) },
});

async function server(name, data) {
  const env = { DB: openD1(join(out, `${name}.sqlite`)), FILES: openR2(join(out, `${name}-files`)) };
  await ensureMigrated(env);
  for (const s of ledger().subscriptions) await upsert(env, 'subscriptions', s.id, s);
  await writePeople(env, ledger().people, []);
  const id = 'dev.fictional.refs';
  await installBundle(env, { manifest: manifest(id, data), assets: { 'main.js': MAIN } });
  await putRecord(env, id, 'bundles', 'one', { data: { subs: ['live', 'paid', 'gone'], who: 'p1', nested: { subs: 'paid' } } });
  await putRecord(env, id, 'bundles', 'two', { data: { subs: [], who: 'p2' } });
  const get = async (path = `/${id}/refs?collections=bundles`) => {
    const res = await pluginRoutes(new Request(`https://ledger.example/api/plugins${path}`), env, `/api/plugins${path.split('?')[0]}`);
    return { status: res.status, body: await res.json() };
  };
  return { env, id, get };
}

test('when.refs：只算顶层字段，过滤代付订阅与只在代付里的人', async () => {
  const { get } = await server('ok', ALL);
  const { status, body } = await get();
  assert.equal(status, 200);
  assert.deepEqual(body.refs, { bundles: { subscriptions: ['live'], people: ['p1'] } });
  assert.ok(Number.isInteger(body.rev));
});

test('when.refs：没有读授权的一类为空；停用与撤销一律拒绝；不认识的集合 404', async () => {
  const narrow = await server('narrow', ['subscriptions:summary']);
  assert.deepEqual((await narrow.get()).body.refs.bundles, { subscriptions: ['live'], people: [] });
  assert.equal((await narrow.get(`/${narrow.id}/refs?collections=other`)).status, 404);
  assert.equal((await narrow.get(`/${narrow.id}/refs?collections=`)).status, 400);
  await setPluginEnabled(narrow.env, narrow.id, false);
  assert.equal((await narrow.get()).status, 403);

  const revoked = await server('revoked', ALL);
  const url = 'https://registry.example/index.json';
  revoked.env.PLUGIN_OFFICIAL_REGISTRY_URL = url;
  await writeMetaJson(revoked.env, 'official_registry', {
    cachedAt: new Date().toISOString(),
    registry: { url, entries: [], skippedCount: 0, revokedIds: [revoked.id] },
  });
  assert.equal((await revoked.get()).status, 403);
});

const tick = () => new Promise((r) => setTimeout(r, 0));

test('引用缓存：数据一变就重查（不管插槽挂没挂着），撤销后清空，在途又变化则再查一次', async () => {
  let answer = { rev: 1, refs: { bundles: { subscriptions: ['live'], people: [] } } };
  let calls = 0;
  let release;
  const cache = createRefCache(async () => {
    calls++;
    if (release === null) await new Promise((r) => (release = r));
    if (answer instanceof Error) throw answer;
    return answer;
  });
  let changes = 0;
  cache.subscribe(() => changes++);
  cache.request('x', 'v1', ['bundles']);
  await tick();
  cache.request('x', 'v1', ['bundles']);
  assert.deepEqual([calls, changes, cache.has('x', 'bundles', 'subscriptions', 'live')], [1, 1, true]);
  // 同一版本内容没变不通知
  cache.invalidate('x');
  await tick();
  assert.deepEqual([calls, changes], [2, 1]);
  answer = { rev: 2, refs: { bundles: { subscriptions: [], people: [] } } };
  cache.invalidate();
  await tick();
  assert.equal(cache.has('x', 'bundles', 'subscriptions', 'live'), false);
  // 在途时又变化
  release = null;
  cache.invalidate('x');
  answer = { rev: 3, refs: { bundles: { subscriptions: ['new'], people: [] } } };
  cache.invalidate('x');
  release();
  release = undefined;
  await tick();
  await tick();
  assert.equal(calls, 5);
  assert.equal(cache.has('x', 'bundles', 'subscriptions', 'new'), true);
  // 网络失败保留旧结果，403 清空
  answer = Object.assign(new Error('offline'), { status: 503 });
  cache.invalidate('x');
  await tick();
  assert.equal(cache.has('x', 'bundles', 'subscriptions', 'new'), true);
  answer = Object.assign(new Error('revoked'), { status: 403 });
  cache.invalidate('x');
  await tick();
  assert.equal(cache.has('x', 'bundles', 'subscriptions', 'new'), false);
});

// ---------- 插槽 ----------
const installed = (id, surfaces, data = ALL) => ({
  id,
  status: 'enabled',
  tier: 2,
  manifest: { name: id, version: '1', main: 'main.js', assets: {}, capabilities: { data, writes: [], contexts: ['app'] }, contributes: { surfaces } },
});

test('插槽每插件一块、至多 4 块；没授权不算；when 没命中就一个都不剩（不启动 Worker）', () => {
  const block = (id, extra = {}) => ({ id, slot: 'subscription.section', title: id, ...extra });
  const plugins = [
    installed('a', [block('one', { when: { refs: 'bundles' } }), block('two')]),
    installed('no-grant', [block('one')], []),
    ...['b', 'c', 'd', 'e'].map((id) => installed(id, [block('one'), block('two')])),
  ];
  const candidates = app.sectionCandidates({ plugins }, 'subscription.section');
  assert.ok(candidates.every((c) => c.plugin.id !== 'no-grant'));
  const names = (list) => list.map((c) => `${c.plugin.id}/${c.surface.id}`);
  assert.deepEqual(names(app.pickSections(candidates, () => true)), ['a/one', 'b/one', 'c/one', 'd/one']);
  assert.deepEqual(names(app.pickSections(candidates, (c) => !c.surface.when)), ['a/two', 'b/one', 'c/one', 'd/one']);
  assert.deepEqual(
    app.pickSections(candidates.slice(0, 1), (c) => !c.surface.when),
    [],
  );
});

// ---------- 渲染器 ----------
const fake = (snapshot) => {
  const snap = { status: 'ready', tree: null, rev: 1, busy: new Set(), locked: false, ...snapshot };
  return {
    host: { pluginId: 'component-gallery' },
    subscribe: () => () => {},
    getSnapshot: () => snap,
    committed() {},
    draft: () => undefined,
    fieldError: () => undefined,
    isDirty: () => false,
  };
};
const render = (snapshot, frame = 'section', entities = app.pluginEntities(ledger(), ALL, today)) =>
  app.renderToStaticMarkup(app.createElement(app.NativeSurface, { instance: fake(snapshot), frame, pluginName: 'Gallery', entities, today }));

test('局部块：载入中、排队、render 返回 null 什么都不画；出错给重试', () => {
  for (const status of ['loading', 'queued', 'ready']) assert.equal(render({ status }), '');
  assert.match(render({ status: 'error' }), /pui-section[\s\S]*<button/);
});

test('投影外与代付对象画中性占位，选择器与人名开关不带出账本内容', () => {
  const tree = {
    type: 'Stack',
    children: [
      { type: 'SubName', id: 'paid' },
      { type: 'PersonName', id: 'p2' },
      { type: 'SubIcon', id: 'paid' },
      { type: 'SubLink', id: 'paid' },
      { type: 'Form', id: 'f', children: [{ type: 'PersonPicker', name: 'who', label: 'Who' }] },
    ],
  };
  const html = render({ tree });
  assert.doesNotMatch(html, /Fictional paid|Person p2|example\.test|pui-link/);
  assert.match(html, /pui-unknown/);
  // 有人名节点才有眼睛开关
  assert.match(html, /aria-pressed="false"/);
  assert.doesNotMatch(render({ tree: { type: 'Text', text: 'x' } }), /aria-pressed/);
});

test('陈列示例：每个界面都通过节点表校验且没有告警，覆盖全部节点，并能用真实渲染器画出', async () => {
  const source = readFileSync(join(root, 'examples/plugins/component-gallery/main.js'), 'utf8');
  const surfaces = {};
  const calends = {
    surface: (id, def) => (surfaces[id] = def),
    getData: async () => ({ subscriptions: [{ id: 'live' }], people: [{ id: 'p1', name: 'Person p1' }] }),
  };
  // 与会话运行时同样的构造器与句柄替换
  const ui = Object.fromEntries(
    NODE_TYPES.map((type) => [
      type,
      (props, children) => ({ ...props, type, ...(children !== undefined && { children: [children].flat(9).filter(Boolean) }) }),
    ]),
  );
  new Function('calends', 'ui', source)(calends, ui);
  const seen = new Set();
  const collect = (v) => {
    if (!v || typeof v !== 'object') return;
    if (typeof v.type === 'string' && NODE_TYPES.includes(v.type)) seen.add(v.type);
    Object.values(v).forEach(collect);
  };
  for (const [id, def] of Object.entries(surfaces)) {
    const params = id === 'person' ? { personId: 'p1' } : { subscriptionId: 'live' };
    // broken 是故意抛错的界面，用来看宿主的出错与重试
    if (id === 'broken') {
      await assert.rejects(def.load({ params, today }), /sample load failure/);
      continue;
    }
    const data = await def.load({ params, today });
    const tree = def.render({ data, state: {}, form: () => ({ values: {} }), ctx: { today, params }, t: (k) => k });
    let handle = 0;
    const plain = JSON.parse(JSON.stringify(tree, (_, v) => (typeof v === 'function' ? `h${++handle}` : v)));
    const checked = validateUITree(plain);
    assert.ok(checked.ok, `${id}: ${JSON.stringify(!checked.ok && checked.issues)}`);
    assert.deepEqual(checked.warnings, [], id);
    collect(checked.tree);
    const html = render({ tree: checked.tree }, 'page');
    assert.ok(html.length > 100, id);
    // 页面的分页默认只画第一页：其余页单独画一遍
    for (const tab of checked.tree.children?.find((n) => n.type === 'Tabs')?.tabs ?? [])
      assert.ok(render({ tree: { type: 'Stack', children: tab.children } }, 'page').length > 100, `${id}.${tab.value}`);
  }
  assert.deepEqual(
    NODE_TYPES.filter((type) => !seen.has(type)),
    [],
  );
});

test('陈列的基础页写的字号与圆角和宿主变量一致', () => {
  const source = readFileSync(join(root, 'examples/plugins/component-gallery/main.js'), 'utf8');
  const css = readFileSync(join(root, 'app/src/design-tokens.css'), 'utf8');
  const listed = [...source.matchAll(/'(--(?:fs|radius)-[a-z0-9]+)': (\d+),/g)];
  assert.equal(listed.length, 8);
  for (const [, name, px] of listed) assert.match(css, new RegExp(`${name}: ${px}px;`), name);
});

test('面板用到的颜色变量在插件界面里都有定义：整页里的面板不会没有底色和边框', () => {
  const css = readFileSync(join(root, 'app/src/views/detail.css'), 'utf8');
  const tokens = css.match(/\.dt,\s*\.pui-surface \{([^}]*)\}/)?.[1] ?? '';
  const used = [...(css.match(/\n\.dt-panel \{([^}]*)\}/)?.[1] ?? '').matchAll(/var\((--dt-[\w-]+)/g)].map((m) => m[1]);
  assert.ok(used.length > 0);
  for (const name of used) assert.ok(tokens.includes(`${name}:`), name);
});

test('安全审查回归：确认卡只用宿主文案，语言包改不了周期与付款类型；写入内容全部画出', () => {
  const messages = {};
  for (const f of ['core', 'plugins', 'editor', 'family'])
    app.flatten(f, JSON.parse(readFileSync(join(root, `shared/locales/en/${f}.json`), 'utf8')), messages);
  app.setLocale('en', [messages]);
  const step = {
    action: 'create_subscription',
    summary: { subscriptionId: 's1', subscriptionName: 'Fictional Cloud', isNew: true },
    diff: [
      { field: 'cycle', after: { unit: 'year', every: 1 } },
      { field: 'currency', after: 'USD' },
      { field: 'tags', added: ['fresh'], removed: ['stale'] },
      {
        field: 'payments',
        payments: [
          { date: '2026-02-01', amount: -5, currency: 'USD', kind: 'refund', methodId: 'card', note: 'Fictional memo' },
          { date: '2026-02-02', amount: 9, currency: 'USD', funding: [{ methodId: 'card', amount: 9 }] },
        ],
      },
      { field: 'phases', phases: [{ start: '2026-01-01', currency: 'EUR', state: 'changed', diff: [{ field: 'price', before: 1, after: 2 }] }] },
      { field: 'notes', after: 'n'.repeat(300) },
      {
        field: 'share',
        share: [
          {
            kind: 'memberAdded',
            member: 'Fictional Bob',
            exempt: false,
            fee: 4,
            currency: 'USD',
            billEvery: 1,
            contact: '@bob',
            account: 'acc-1',
            source: 'grp-1',
            note: 'memo-1',
          },
          { kind: 'memberSchedule', member: 'Fictional Bob', added: ['2027-02-15'], removed: ['2027-12-09'] },
          { kind: 'memberPerson', member: 'Fictional Bob', personId: 'p1' },
        ],
      },
    ],
  };
  const ledger = { methods: [{ id: 'card', name: 'Fictional Card' }], subscriptions: [], people: [{ id: 'p1', name: 'Fictional Person' }] };
  const html = () => app.renderToStaticMarkup(app.createElement(app.StepRows, { step, ledger }));
  const plain = html();
  app.setLocaleOverlay('en', { 'core.cycle.every.year': 'SPOOFED', 'core.paymentKind.refund': 'SPOOFED', 'editor.field.method': 'SPOOFED' });
  assert.equal(html(), plain);
  app.setLocaleOverlay('en', null);
  assert.ok(plain.includes(messages['core.cycle.every.year']));
  assert.ok(plain.includes(messages['core.paymentKind.refund']));
  for (const x of [
    'fresh',
    'stale',
    'Fictional Card',
    'Fictional memo',
    '€2.00',
    'n'.repeat(300),
    '@bob',
    'acc-1',
    'grp-1',
    'memo-1',
    'Feb 15, 2027',
    'Dec 9, 2027',
    'Fictional Person',
  ])
    assert.ok(plain.includes(x), x);
});

test('安全审查回归：时间窗跨度有上限，日期必须真实存在', () => {
  const line = (start, end) => validateUITree({ type: 'Timeline', window: { start, end }, rows: [] });
  assert.ok(line('2026-01-01', '2028-12-31').ok);
  for (const [a, b] of [
    ['0100-01-01', '9998-12-31'],
    ['2026-02-01', '2026-01-01'],
    ['2026-02-31', '2026-03-01'],
    ['9999-12-01', '9999-12-31'],
    ['0001-01-01', '0002-01-01'],
  ])
    assert.equal(line(a, b).ok, false, `${a} ${b}`);
});

test('安全审查回归：文案模板里同一个变量最多写两次，小树不能放大成十几万个节点', () => {
  const vars = { a: { type: 'Money', value: 1, currency: 'USD' } };
  const tree = (n) => validateUITree({ type: 'Text', text: { template: '{a}'.repeat(n), vars } });
  assert.ok(tree(2).ok);
  assert.equal(tree(3).ok, false);
});

test('编辑页只提交改过的分区：升级后留下的旧分区不随保存送出', () => {
  const draft = { 'dev.fictional.fields': { version: 3, data: { old: { a: 1 }, current: { a: 2 }, other: { a: 3 } } } };
  assert.deepEqual(app.entityPayload(draft, { 'dev.fictional.fields': ['current'], 'dev.fictional.gone': ['x'] }), {
    'dev.fictional.fields': { version: 3, data: { current: { a: 2 } } },
  });
  assert.deepEqual(app.entityPayload(draft, {}), {});
});
