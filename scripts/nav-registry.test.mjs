// 导航对照：侧栏、手机底栏与「更多」、命令面板、设置里的模块列表、路由、快捷键与启动页各自显示什么。
// 从渲染结果与浏览器接口观察，不依赖 app.tsx 内部怎样组织这些列表。
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { FALLBACK_FX } from '../shared/billing.ts';
import { DEFAULT_SETTINGS } from '../shared/types.ts';
import { loadApp } from './nav-harness.mjs';

const t = await loadApp();
after(() => setImmediate(() => process.exit()));

const ALL = ['overview', 'list', 'calendar', 'report', 'wallet', 'family', 'behalf', 'files', 'assistant', 'connect'];
const NAMES = ['Overview', 'Subscriptions', 'Calendar', 'Reports', 'Wallet', 'Shared plans', 'Paid for others', 'Files', 'Assistant', 'AI access'];
const SHORT = { list: 'Subs', family: 'Shared', behalf: 'Fronted', assistant: 'Assistant', connect: 'AI' };

const sub = {
  id: 'fictional',
  name: 'Fictional plan',
  category: 'tools',
  tags: [],
  price: 20,
  currency: 'USD',
  start: '2026-01-01',
  status: 'active',
  cycle: { unit: 'month', every: 1 },
};
const plugin = (id, extra = {}) => ({
  id,
  status: 'enabled',
  tier: 2,
  manifest: {
    name: `Name ${id}`,
    version: '1.0.0',
    main: 'main.js',
    capabilities: { data: [], writes: [], contexts: ['app'], egress: [] },
    contributes: {
      surfaces: [
        { id: 'board', slot: 'nav.page', title: `Board ${id}`, icon: 'chart' },
        { id: 'extra', slot: 'nav.page', title: `Extra ${id}` },
      ],
      actions: [
        { id: 'go', on: 'palette', title: `Command ${id}`, opens: 'board' },
        { id: 'lost', on: 'palette', title: 'Missing target', opens: 'nope' },
      ],
    },
  },
  ...extra,
});
const PLUGINS = [plugin('demo'), plugin('off', { status: 'disabled' }), plugin('low', { tier: 1 }), plugin('gone', { revoked: true })];

function setup(route, { settings = {}, readonly = false, plugins = [], narrow = false, wide = false, safe = false } = {}) {
  t.states = new Map();
  t.history.length = 0;
  t.saved.length = 0;
  t.narrow = narrow;
  t.wide = wide;
  sessionStorage.clear();
  location.search = safe ? '?safe=1' : '';
  location.pathname = `/${route}`;
  t.plugins = { loaded: true, rev: 0, plugins, activeTheme: null, overlayKey: '' };
  t.state = { subscriptions: [sub], methods: [], categories: [], events: [], settings: { ...DEFAULT_SETTINGS, ...settings }, fx: FALLBACK_FX, readonly };
}

/** 渲染两遍：第一遍让按需加载的页面开始加载，第二遍拿到内容 */
async function render() {
  t.render();
  await new Promise((r) => setTimeout(r, 0));
  return t.render();
}
const page = async (route, opts) => {
  setup(route, opts);
  return render();
};

const text = (html) =>
  html
    .replace(/<svg[\s\S]*?<\/svg>/g, '')
    .replace(/<[^>]+>/g, '|')
    .split('|')
    .filter(Boolean);
const links = (html, cls) =>
  [...html.matchAll(new RegExp(`<a[^>]*class="${cls}( [^"]*)?"[^>]*href="/([^"]*)"[^>]*>([\\s\\S]*?)</a>`, 'g'))].map((m) => ({
    path: m[2],
    on: /\b(active|on)\b/.test(m[1] ?? ''),
    label: text(m[3])[0],
  }));
const aside = (html) => html.split('<aside')[1].split('</aside>')[0];
const sidebar = (html) => links(aside(html), 'side-item');
const paths = (items) => items.map((x) => x.path);
const active = (items) => items.filter((x) => x.on).map((x) => x.path);
const dock = (html) => links(html, 'tab');
// 「更多」里内圈固定项（设置）在前，外圈模块在后
const arc = (html) => links(html, 'arc-item');

/** 运行 App 的副作用并返回它们装上的按键处理 */
function runEffects() {
  t.listeners.length = 0;
  for (const fn of t.effects) fn();
  return t.listeners.filter((l) => l.target === 'document' && l.type === 'keydown').map((l) => l.fn);
}
function press(key, mods = {}) {
  const handlers = runEffects();
  const event = { key, keyCode: 0, defaultPrevented: false, target: { closest: () => null, ownerDocument: document }, preventDefault() {}, ...mods };
  t.history.length = 0;
  for (const fn of handlers) fn(event);
}
async function palette(opts) {
  await page('overview', opts);
  press('k', { metaKey: true });
  const html = await render();
  const list = html.split('class="palette-list">')[1].split('</div></div></div>')[0];
  return [...list.matchAll(/<button class="pal-item[^"]*">([\s\S]*?)<\/button>/g)].map((m) => text(m[1]).join(' / '));
}
async function settingsRows(opts) {
  const html = await page('settings', opts);
  const group = html.slice(html.indexOf('>Sidebar<'), html.indexOf('>Look ahead<'));
  return group
    .split(/(?=<div[^>]*class="cell)/)
    .slice(1, -1)
    .map((row) => ({
      label: text(row)[0],
      drag: row.includes('cat-grip'),
      toggle: row.includes('class="toggle"') ? row.includes('data-selected="true"') : undefined,
    }));
}

test('路由：每个地址渲染的页面、传入的数据，以及哪些页面随首屏、哪些按需加载', async () => {
  const cases = [
    ['overview', 'Overview', ['onAdd', 'onOpen', 'sections', 'state', 'today'], true],
    ['list', 'List', ['onAdd', 'onOpen', 'state', 'today'], true],
    ['cat/AI', 'List', ['category', 'onAdd', 'onOpen', 'state', 'today'], true],
    ['calendar', 'Calendar', ['onIcs', 'onOpen', 'state', 'today'], false],
    ['report', 'Report', ['onOpen', 'onReview', 'state', 'today'], true],
    ['wallet', 'Wallet', ['onOpen', 'onOpenMethod', 'state', 'today'], false],
    ['family', 'Carpool', ['onOpen', 'state', 'today'], true],
    ['family/people', 'PeopleView', ['onOpen', 'state', 'today'], true],
    ['family/view/demo/x', 'FamilyPluginMode', ['route', 'state'], false],
    ['behalf', 'ProxyPage', ['onOpen', 'state', 'today'], true],
    ['files', 'Files', ['onOpen', 'state', 'today'], false],
    ['assistant', 'Assistant', ['onOpen', 'state', 'switcher', 'today'], false],
    ['connect', 'Ai', ['state', 'switcher'], false],
    ['settings/public', 'PublicPageEditor', ['state'], true],
    ['settings/plugins', 'PluginsSettings', [], false],
    ['plugins/demo/board', 'PluginPage', ['route', 'state'], false],
    ['oauth/authorize', 'OAuthAuthorize', ['state'], false],
  ];
  for (const [route, name, props, eager] of cases) {
    setup(route);
    const first = t.render();
    assert.equal(first.includes(`data-name="${name}"`), eager, `${route}: ${eager ? 'eager' : 'lazy'}`);
    await render();
    assert.deepEqual(Object.keys(t.views), [name], route);
    assert.deepEqual(Object.keys(t.views[name]).sort(), props, route);
    const got = t.views[name];
    if (got.state) assert.equal(got.state, t.state);
    if (got.today) assert.equal(got.today, '2026-06-15');
    if (got.route) assert.equal(got.route, route);
    if (route === 'cat/AI') assert.equal(got.category, 'AI');
  }
  assert.ok((await page('settings')).includes('>Sidebar<'));
  assert.ok(!(await page('oauth/authorize')).includes('<aside'), '授权页不带外壳');
});

test('路由：只读时的回退与隐藏页面', async () => {
  for (const route of ['assistant', 'settings', 'settings/public', 'settings/plugins', 'login', '']) {
    const html = await page(route, { readonly: true });
    assert.deepEqual(Object.keys(t.views), [], route);
    assert.ok(!html.includes('>Look ahead<'), route);
  }
  await page('family/people', { readonly: true });
  assert.deepEqual(Object.keys(t.views), ['Carpool']);
  // 侧栏里藏起来的页面，直接打开地址照样可用
  await page('wallet', { settings: { hiddenNav: ['wallet'] } });
  assert.deepEqual(Object.keys(t.views), ['Wallet']);
  await page('connect', { settings: { aiEnabled: false } });
  assert.deepEqual(Object.keys(t.views), ['Ai']);
  await page('nowhere');
  assert.deepEqual(t.history, [['replace', '/overview']]);
});

test('页面回调接到 App 级弹窗', async () => {
  await page('overview');
  t.views.Overview.onOpen(sub);
  await render();
  assert.equal(t.views.Detail.sub, sub);
  await page('list');
  t.views.List.onAdd();
  await render();
  assert.equal(t.views.Editor.sub.name, '');
  await page('report');
  t.views.Report.onReview(2025);
  await render();
  assert.equal(t.views.Review.year, '2025');
  await page('calendar');
  t.views.Calendar.onIcs();
  assert.ok([...t.states.values()].includes(true));
});

test('桌面侧栏：顺序、隐藏、只读与名称', async () => {
  const nav = async (opts) => sidebar(await page('overview', opts)).filter((x) => x.path !== 'settings');
  assert.deepEqual(
    (await nav()).map((x) => [x.path, x.label]),
    ALL.map((p, i) => [p, NAMES[i]]),
  );
  assert.deepEqual(paths(await nav({ settings: { hiddenNav: ['calendar', 'overview'] } })), ['list', ...ALL.slice(3)]);
  assert.deepEqual(
    paths(await nav({ settings: { aiEnabled: false } })),
    ALL.filter((p) => p !== 'connect'),
  );
  assert.deepEqual(paths(await nav({ settings: { navOrder: ['connect', 'wallet'] } })), [
    'connect',
    'wallet',
    ...ALL.filter((p) => p !== 'connect' && p !== 'wallet'),
  ]);
  // 只读时桌面侧栏仍列出助手，没有设置入口
  const ro = sidebar(await page('overview', { readonly: true }));
  assert.deepEqual(paths(ro), ALL);
  assert.ok(paths(sidebar(await page('overview'))).includes('settings'));
});

test('当前页高亮：桌面', async () => {
  const cases = {
    overview: ['overview'],
    'cat/AI': ['list'],
    'family/people': ['family'],
    'family/view/demo/x': ['family'],
    connect: ['connect'],
    assistant: ['assistant'],
    settings: ['settings'],
    'settings/public': ['settings'],
    'settings/plugins': ['settings'],
  };
  for (const [route, want] of Object.entries(cases)) assert.deepEqual(active(sidebar(await page(route))), want, route);
});

test('插件页：桌面分组、隐藏、安全模式', async () => {
  const html = await page('plugins/demo', { plugins: PLUGINS });
  const items = sidebar(html).filter((x) => x.path.startsWith('plugins/'));
  assert.deepEqual(
    items.map((x) => [x.path, x.label, x.on]),
    [
      ['plugins/demo/board', 'Board demo', true],
      ['plugins/demo/extra', 'Extra demo', false],
    ],
  );
  // 分组排在核心模块之后、设置之前
  assert.deepEqual(paths(sidebar(html)), [...ALL, 'plugins/demo/board', 'plugins/demo/extra', 'settings']);
  assert.match(aside(html), /<div class="side-label">Plugins<\/div>/);
  assert.deepEqual(active(sidebar(await page('plugins/demo/extra', { plugins: PLUGINS }))), ['plugins/demo/extra']);
  const hidden = await page('overview', { plugins: PLUGINS, settings: { hiddenNav: ['plugins/demo/board', 'plugins/demo/extra'] } });
  assert.doesNotMatch(aside(hidden), />Plugins</);
  for (const opts of [{ plugins: PLUGINS, safe: true }, { plugins: PLUGINS.slice(1) }, {}]) {
    const out = await page('overview', opts);
    assert.deepEqual(paths(sidebar(out)), [...ALL, 'settings']);
    assert.doesNotMatch(aside(out), />Plugins</);
  }
});

async function phone(route, opts = {}) {
  await page(route, { narrow: true, ...opts });
  t.views.Dock.onOpen(true);
  const html = await render();
  return { bar: dock(html), more: arc(html), html };
}

test('手机底栏与「更多」：同序、合并助手与连接、短名、宽屏全部上底栏', async () => {
  const base = await phone('overview');
  assert.deepEqual(paths(base.bar), ALL.slice(0, 4));
  assert.deepEqual(
    base.bar.map((x) => x.label),
    ['Overview', 'Subs', 'Calendar', 'Reports'],
  );
  assert.deepEqual(paths(base.more), ['settings', 'wallet', 'family', 'behalf', 'files', 'assistant']);
  assert.deepEqual(
    base.more.map((x) => x.label),
    ['Settings', 'Wallet', SHORT.family, SHORT.behalf, 'Files', SHORT.assistant],
  );
  const wide = await phone('overview', { wide: true });
  assert.deepEqual(paths(wide.bar), ALL.slice(0, 9));
  assert.deepEqual(paths(wide.more), ['settings']);
  const reorder = await phone('overview', { settings: { navOrder: ['connect', 'wallet'], hiddenNav: ['list'] } });
  assert.deepEqual(paths(reorder.bar), ['assistant', 'wallet', 'overview', 'calendar']);
  const ro = await phone('overview', { readonly: true });
  assert.deepEqual(paths(ro.more), ['wallet', 'family', 'behalf', 'files', 'connect']);
  assert.equal(ro.more.at(-1).label, SHORT.connect);
  const noAssistant = await phone('overview', { settings: { hiddenNav: ['assistant'] } });
  assert.equal(noAssistant.more.at(-1).path, 'connect');
  const none = await phone('overview', { readonly: true, settings: { aiEnabled: false } });
  assert.deepEqual(paths(none.more), ['wallet', 'family', 'behalf', 'files']);
});

test('手机高亮、插件页只进「更多」、助手与连接切换', async () => {
  for (const [route, bar, more] of [
    ['cat/AI', ['list'], []],
    ['family/view/demo/x', [], ['family']],
    ['family/people', [], ['family']],
    ['connect', [], ['assistant']],
    ['assistant', [], ['assistant']],
    ['settings/plugins', [], ['settings']],
    ['plugins/demo/extra', [], ['plugins/demo/extra']],
    // 插件的简写地址只在桌面高亮第一页，手机上不高亮
    ['plugins/demo', [], []],
  ]) {
    const got = await phone(route, { plugins: PLUGINS });
    assert.deepEqual([active(got.bar), active(got.more)], [bar, more], route);
    assert.equal(got.html.includes('dock-more on'), !bar.length, route);
  }
  const wide = await phone('overview', { plugins: PLUGINS, wide: true });
  assert.deepEqual(paths(wide.more), ['settings', 'plugins/demo/board', 'plugins/demo/extra']);
  const hidden = await phone('overview', { plugins: PLUGINS, settings: { hiddenNav: ['plugins/demo/board'] } });
  assert.deepEqual(paths(hidden.more).slice(-2), ['assistant', 'plugins/demo/extra']);
  await phone('connect');
  assert.ok(t.views.Ai.switcher);
  await phone('connect', { readonly: true });
  assert.equal(t.views.Ai.switcher, undefined);
  await phone('connect', { settings: { hiddenNav: ['assistant'] } });
  assert.equal(t.views.Ai.switcher, undefined);
  await page('connect');
  assert.equal(t.views.Ai.switcher, undefined);
});

test('命令面板：订阅、页面、插件命令、新建', async () => {
  const pages = (names) => names.map((n) => `${n} / Page`);
  const base = await palette();
  assert.match(base[0], / \/ Fictional plan \/ /);
  assert.deepEqual(base.slice(1), [...pages([...NAMES, 'Settings']), 'New subscription / N']);
  // 只读仍列出设置与助手，没有新建
  assert.deepEqual((await palette({ readonly: true })).slice(1), pages([...NAMES, 'Settings']));
  const custom = await palette({ settings: { hiddenNav: ['list'], aiEnabled: false, navOrder: ['wallet'] } });
  assert.deepEqual(
    custom.slice(1, -1),
    pages(['Wallet', 'Overview', 'Calendar', 'Reports', 'Shared plans', 'Paid for others', 'Files', 'Assistant', 'Settings']),
  );
  // 插件命令不受侧栏显隐影响，插件页本身不单独列出
  const withPlugins = await palette({ plugins: PLUGINS, settings: { hiddenNav: ['plugins/demo/board'] } });
  assert.deepEqual(withPlugins.slice(-3), ['Settings / Page', 'Command demo / Name demo', 'New subscription / N']);
  assert.equal(withPlugins.length, base.length + 1);
  assert.equal((await palette({ plugins: PLUGINS, safe: true })).length, base.length);
});

test('设置里的模块列表：全部核心模块按顺序、哪些能隐藏，插件页排在后面且不能拖动', async () => {
  const names = (rows) => rows.map((r) => r.label);
  const rows = await settingsRows({ plugins: PLUGINS, settings: { aiEnabled: false, hiddenNav: ['wallet', 'plugins/demo/extra'] } });
  assert.deepEqual(names(rows), [...NAMES, 'Board demo', 'Extra demo', 'Upcoming charges']);
  assert.deepEqual(
    rows.map((r) => r.drag),
    [...ALL.map(() => true), false, false, false],
  );
  assert.deepEqual(
    rows.map((r) => r.toggle),
    [undefined, undefined, true, true, false, true, true, true, true, true, true, false, true],
  );
  assert.deepEqual(names(await settingsRows({ settings: { navOrder: ['files', 'list'] } })).slice(0, 3), ['Files', 'Subscriptions', 'Overview']);
  assert.deepEqual(names(await settingsRows({ plugins: PLUGINS, safe: true })), [...NAMES, 'Upcoming charges']);
});

test('启动页：可选项，以及只有侧栏里可见的页面才生效', async () => {
  await page('settings');
  const start = async (opts) => {
    await page('', opts);
    runEffects();
    return t.history.at(-1);
  };
  assert.deepEqual(await start(), ['replace', '/overview']);
  assert.deepEqual(await start({ settings: { startPage: 'wallet' } }), ['replace', '/wallet']);
  assert.deepEqual(await start({ settings: { startPage: 'files' } }), ['replace', '/files']);
  assert.deepEqual(await start({ settings: { startPage: 'wallet', hiddenNav: ['wallet'] } }), ['replace', '/overview']);
  assert.deepEqual(await start({ settings: { startPage: 'connect', aiEnabled: false } }), ['replace', '/overview']);
  assert.deepEqual(await start({ readonly: true, settings: { startPage: 'assistant' } }), ['replace', '/assistant']);
  assert.deepEqual(await start({ plugins: PLUGINS, settings: { startPage: 'plugins/demo/board' } }), ['replace', '/overview']);
});

test('数字快捷键只数可见的核心模块', async () => {
  const hit = async (key, opts) => {
    await page('settings/plugins', opts);
    press(key);
    return t.history.at(-1)?.[1];
  };
  for (let i = 1; i <= 9; i++) assert.equal(await hit(String(i), { plugins: PLUGINS }), `/${ALL[i - 1]}`, `key ${i}`);
  assert.equal(await hit('1', { settings: { navOrder: ['report'] } }), '/report');
  assert.equal(await hit('3', { settings: { hiddenNav: ['calendar'] } }), '/report');
  assert.equal(await hit('9', { settings: { hiddenNav: ['list', 'calendar'] }, plugins: PLUGINS }), undefined);
  assert.equal(await hit('9', { readonly: true }), '/assistant');
});
