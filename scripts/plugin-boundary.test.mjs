// 插件化边界守卫：依赖方向、主题令牌、内置渠道出站等价与页面内联脚本哈希。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { capture } from './channel-egress-cases.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(root, p), 'utf8');
const IMPORT_RE = /(?:^|\n)\s*(?:import|export)\s[^'"]*?from\s*['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g;

/** 一个源文件里所有相对导入解析成仓库内路径 */
function importsOf(file) {
  const src = read(file);
  const out = [];
  for (const m of src.matchAll(IMPORT_RE)) {
    const spec = m[1] ?? m[2];
    if (spec.startsWith('.')) out.push(relative(root, resolve(root, dirname(file), spec)));
  }
  return out;
}

const tsIn = (dir) =>
  readdirSync(join(root, dir))
    .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && !f.endsWith('.d.ts'))
    .map((f) => join(dir, f));

test('依赖方向：shared 与 worker/store.ts 不导入集成适配器或插件层', () => {
  const files = [...tsIn('shared'), 'worker/store.ts'];
  assert.ok(files.length > 50, '应扫描到 shared 下的源文件');
  for (const f of files) {
    for (const dep of importsOf(f)) {
      assert.ok(!dep.startsWith('worker/integrations/') && !dep.startsWith('worker/plugins/'), `${f} 不应导入 ${dep}`);
    }
  }
});

test('依赖方向：worker/integrations 下各适配器之间不互相导入', () => {
  const files = tsIn('worker/integrations');
  assert.deepEqual(files.map((f) => f.split('/').pop()).sort(), ['backup.ts', 'channels.ts', 'fx.ts']);
  for (const f of files) {
    for (const dep of importsOf(f)) assert.ok(!dep.startsWith('worker/integrations/'), `${f} 不应直接导入 ${dep}`);
  }
});

test('主题令牌：styles.css 除钱包卡面例外区块外没有硬编码色值', () => {
  const lines = read('app/src/styles.css').split('\n');
  const start = lines.findIndex((l) => l.includes('/* 钱包卡面：'));
  const end = lines.findIndex((l) => l.includes('/* 钱包卡面例外区块结束'));
  assert.ok(start >= 0 && end > start, '找不到钱包卡面例外区块的起止注释');
  const color = /#[0-9a-fA-F]{3,8}\b|rgba?\(/;
  const outside = lines.map((l, i) => [i + 1, l]).filter(([n, l]) => color.test(l) && (n - 1 < start || n - 1 > end));
  assert.deepEqual(outside, [], '新的颜色请加进 design-tokens.css 并引用变量');
  // 例外区块确实在用：防止起止注释漂移后守卫形同虚设
  assert.ok(lines.slice(start, end).some((l) => color.test(l)));
});

test('渠道出站：11 个内置渠道的 URL、请求头与请求体与适配器化前逐字节一致', async () => {
  const { sendTo } = await import('../worker/channels.ts');
  const { CHANNEL_ADAPTERS } = await import('../worker/integrations/channels.ts');
  assert.deepEqual(Object.keys(CHANNEL_ADAPTERS).sort(), [
    'bark',
    'dingtalk',
    'discord',
    'email',
    'lark',
    'ntfy',
    'serverchan',
    'slack',
    'telegram',
    'webhook',
    'wecom',
  ]);
  for (const [kind, a] of Object.entries(CHANNEL_ADAPTERS)) assert.equal(a.kind, kind);
  const got = JSON.parse(JSON.stringify(await capture(sendTo)));
  const want = JSON.parse(read('shared/fixtures/channel-egress.json'));
  assert.deepEqual(Object.keys(got), Object.keys(want));
  for (const name of Object.keys(want)) assert.deepEqual(got[name], want[name], name);
});

test('渠道出站：未知渠道类型不发送，也不按原型链误取适配器', async () => {
  const { sendTo } = await import('../worker/channels.ts');
  const realFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => (calls++, new Response('{}'));
  try {
    for (const kind of ['sms', 'constructor', '__proto__', 'toString']) {
      await sendTo({ SITE_URL: 'https://calends.example.test' }, { id: 'x', name: 'x', kind, enabled: true, config: {} }, { sections: [] });
    }
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(calls, 0);
});

test('页面安全头：app/index.html 内联脚本的 SHA-256 与 worker/security-headers.ts 一致', async () => {
  const { INLINE_SCRIPT_HASHES, appCsp } = await import('../worker/security-headers.ts');
  const html = read('app/index.html');
  const inline = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  assert.ok(inline.length >= 1, '应找到首屏防闪烁内联脚本');
  const hashes = inline.map((s) => `sha256-${createHash('sha256').update(s, 'utf8').digest('base64')}`);
  assert.deepEqual([...INLINE_SCRIPT_HASHES].sort(), hashes.sort());
  for (const h of hashes) assert.ok(appCsp().includes(`'${h}'`));
});

test('零插件界面：设置页「插件」分组紧跟「通用」、只读时隐藏，没装插件时只有一行「浏览插件」，侧边栏不加插件分组，插槽没有插件时不渲染', () => {
  const settings = read('app/src/views/Settings.tsx');
  assert.equal(settings.split("t('plugins.title')").length, 2, '设置页只有一处插件分组');
  // 分组位置：在「通用」之后、「侧边栏」之前，整组只读时不渲染
  const general = settings.indexOf("<Group title={t('settings.general.title')}>");
  const group = settings.indexOf("{!state.readonly && (\n          <Group title={t('plugins.title')}>");
  const sidebar = settings.indexOf("<Group title={t('settings.sidebar.title')}>");
  assert.ok(general >= 0 && group > general && sidebar > group, '插件分组应在通用与侧边栏之间，并受只读守卫');
  const body = settings.slice(group, sidebar);
  // 分组没有 foot 脚注；固定行只有「浏览插件」一行，其余行全部来自已装插件（没装时为空数组，不加任何 DOM）
  assert.doesNotMatch(body.split('\n')[1], /foot=/);
  assert.match(body, /\{installedPlugins\.map\(\(p\) => \{/);
  assert.match(
    body,
    /<Cell label=\{<span style=\{\{ color: 'var\(--accent\)' \}\}>\{t\('plugins\.browse'\)\}<\/span>\} onClick=\{\(\) => go\('settings\/plugins'\)\} \/>/,
  );
  assert.equal(body.split('<Cell').length - 1, 2, '只有已装插件行与浏览插件两种行');
  // 副标题只在异常（文件缺失、出错）时出现，正常时没有任何说明小字
  assert.match(body, /sub=\{abnormal \? t\(`plugins\.status\.\$\{p\.status\}`\) : undefined\}/);
  assert.match(body, /const abnormal = p\.status === 'missing_assets' \|\| p\.status === 'error';/);
  assert.match(body, /go\(`settings\/plugins\?plugin=\$\{encodeURIComponent\(p\.id\)\}`\)/);
  // 「开放」分组里不再有旧的插件入口
  const open = settings.slice(settings.indexOf("title={t('settings.open.title')}"));
  assert.doesNotMatch(open.slice(0, open.indexOf('</Group>')), /plugins\./);
  for (const f of ['app/src/views/Settings.tsx', 'app/src/views/PluginsSettings.tsx']) assert.doesNotMatch(read(f), /\u00b7|\u2728|sparkle/iu, f);
  const app = read('app/src/app.tsx');
  assert.doesNotMatch(app.split('function Sidebar')[1]?.split('\nfunction ')[0] ?? '', /plugins\.title|settings\/plugins'\)/);
  // 插槽：没有插件卡片时直接返回 null；编辑页分区没有分区时返回 null
  assert.match(read('app/src/plugins/CardSpecRenderer.tsx'), /const list = cardsFor\(snap, slot\);\n\s*if \(!list\.length\) return null;/);
  assert.match(read('app/src/plugins/EditorSchemaSection.tsx'), /if \(!ctx\.sections\.length \|\| !ctx\.ready\) return null;/);
  // 编辑页只在改过插件字段时才在请求体里带 pluginEntities
  assert.match(
    read('app/src/ledger-writes.ts'),
    /opts\.pluginEntities \? \{ \.\.\.sub, updatedAt: undefined, pluginEntities: opts\.pluginEntities \} : \{ \.\.\.sub, updatedAt: undefined \}/,
  );
  // 运行时：没装插件时不写本机主题镜像
  assert.match(read('app/src/plugins/runtime.ts'), /if \(!next\.plugins\.length\) \{/);
});

test('零插件零 DOM：插件导航、手机更多、详情行操作与 ⌘K 命令在没有贡献时什么都不加', () => {
  const runtime = read('app/src/plugins/runtime.ts');
  for (const fn of ['pagesFor', 'rowActionsFor', 'commandsFor']) {
    const at = runtime.indexOf(`export function ${fn}(`);
    assert.ok(at >= 0, fn);
    assert.equal(runtime.slice(at).split('\n')[1].trim(), 'if (!s.plugins.length || safeMode()) return [];', fn);
  }
  assert.match(runtime, /const pageHost = \(p: ClientPlugin\) => enabled\(p\) && p\.tier >= 2 && !!p\.manifest\.contributes\.pages\?\.length;/);
  const nav = read('app/src/plugins/PluginNav.tsx');
  assert.match(nav, /const shown = shownPluginNav\(usePlugins\(\), hiddenNav\);\n\s*if \(!shown\.length\) return null;/);
  const app = read('app/src/app.tsx');
  // 插件页只进「更多」，底栏胶囊始终是核心的 mobile.bar
  assert.match(app, /const mobileMore = mobile && pluginMore\.length \? \[\.\.\.mobile\.more, \.\.\.pluginMore\] : mobile\?\.more;/);
  assert.match(app, /bar=\{mobile\.bar\}/);
  assert.doesNotMatch(app, /bar=\{[^}]*plugin/i);
  assert.match(app, /<PluginNav route=\{route\}\s/);
  assert.match(app, /\.\.\.commands\.map\(\(c\) => c\.label\)/);
  const detail = read('app/src/views/Detail.tsx');
  assert.match(detail, /\{rowActions\.map\(\(a\) => \(/);
});

test('插件页面与提案界面：沙箱 iframe 只许脚本，消息校验来源、opaque origin 与 nonce', () => {
  const page = read('app/src/plugins/PluginPageView.tsx');
  assert.match(page, /sandbox="allow-scripts"/);
  assert.doesNotMatch(page, /allow-same-origin/);
  assert.match(page, /ev\.origin !== 'null'/);
  assert.match(page, /ev\.source !== /);
  assert.match(page, /nonce/);
  const sheet = read('app/src/plugins/ProposalSheet.tsx');
  assert.match(sheet, /CONFIRM_COOLDOWN_MS = 500/);
  for (const f of ['PluginPageView.tsx', 'ProposalSheet.tsx', 'PluginNav.tsx', 'AttachReceiptSheet.tsx'])
    assert.doesNotMatch(read(`app/src/plugins/${f}`), /\u00b7|\u2728|sparkle/iu, f);
  // 嵌入视图与独立页同一个沙箱帧；选图卡同样有防点击劫持冷却，上传只由宿主发起
  assert.match(page, /export function PluginSandboxFrame\(/);
  assert.match(read('app/src/plugins/AttachReceiptSheet.tsx'), /CONFIRM_COOLDOWN_MS/);
  assert.match(page, /caps\.writes\.includes\('proposal:write'\) \|\| !caps\.data\.includes\('share:collections'\)/);
});

test('零插件零变化：原生视图槽在没有贡献时短路，合租页切换器与顶部分段与原来逐字一致', () => {
  const runtime = read('app/src/plugins/runtime.ts');
  const at = runtime.indexOf('export function viewsFor(');
  assert.ok(at >= 0);
  assert.equal(runtime.slice(at).split('\n')[1].trim(), 'if (!s.plugins.length || safeMode()) return [];');
  // FamilyTabs：没有 family.mode 时原样渲染「合租 / 人」两段
  const tabs = read('app/src/views/person-fields.tsx');
  assert.match(
    tabs,
    /const modes = viewsFor\(usePlugins\(\), 'family\.mode'\);\n\s*if \(!modes\.length\)\n\s*return \(\n\s*<Seg\n\s*small\n\s*value=\{tab\}\n\s*onChange=\{\(v\) => go\(v === 'people' \? 'family\/people' : 'family'\)\}\n\s*options=\{\[\n\s*\['plans', t\('people\.tab\.plans'\)\],\n\s*\['people', t\('people\.tab\.people'\)\],\n\s*\]\}\n\s*\/>\n\s*\);/,
  );
  // Carpool：没有 family.view 时卡片 / 列表切换与原来一样，插件切换器与沙箱帧都不渲染
  const car = read('app/src/views/Carpool.tsx');
  assert.match(car, /const pluginViews = viewsFor\(usePlugins\(\), 'family\.view'\);/);
  assert.match(
    car,
    /\{!empty && !phone && !pluginViews\.length && \(\n\s*<Seg\n\s*small\n\s*value=\{view\}\n\s*onChange=\{setView\}\n\s*options=\{\[\n\s*\['grid', t\('list\.view\.grid'\)\],\n\s*\['list', t\('list\.view\.list'\)\],\n\s*\]\}\n\s*\/>\n\s*\)\}/,
  );
  assert.match(car, /\{!empty && pluginViews\.length > 0 && \(/);
  assert.match(car, /\{picked && \(/);
  // 沙箱帧按需加载：没选中插件视图时不会拉取插件页代码
  assert.match(car, /const PluginSandboxFrame = lazy\(\(\) => import\('\.\.\/plugins\/PluginPageView\.tsx'\)/);
  assert.doesNotMatch(car, /^import .*PluginPageView/m);
  const app = read('app/src/app.tsx');
  const modules = read('app/src/modules.tsx');
  assert.match(modules, /match: 'family\/view\/\*', eager: false, render: \(app\) => <FamilyPluginMode /);
  assert.match(modules, /const FamilyPluginMode = lazy\(/);
  for (const f of ['app/src/views/FamilyPluginMode.tsx', 'app/src/views/Carpool.tsx', 'app/src/views/person-fields.tsx'])
    assert.doesNotMatch(read(f), /\u00b7|\u2728|sparkle/iu, f);
});

test('三方审查回归：提案确认先刷新再结算、读最新快照、错误只回码、确认在途禁关、只读模式跳回、手机底栏高亮', () => {
  const page = read('app/src/plugins/PluginPageView.tsx');
  // 先 await 最新快照再告诉插件「已确认」
  assert.match(page, /await refreshNow\(\);\n\s*settle\(\{ confirmed: true, results: /);
  assert.doesNotMatch(page, /void refresh\(\)/);
  // getData、选图目标与跳转都读 store 里最新的一份
  assert.match(page, /const latest = \(\) => currentState\(\) \?\? live\.current\.state;/);
  assert.match(page, /return maskForPlugin\(latest\(\), caps\.data, 'app'/);
  assert.match(page, /attachTargets\(a\.targets, latest\(\), caps\.data, live\.current\.today\)/);
  assert.match(page, /const sub = latest\(\)\.subscriptions\.find/);
  assert.match(page, /if \(!caps\.contexts\.includes\('app'\)\) throw new Error\('plugin may not read data here'\);/);
  // 选图只认投影里看得到的收款，排除期初结清与参与的合租
  assert.match(page, /maskForPlugin\(state, grants, 'app', \{ today \}\)\.shareCollections/);
  assert.match(page, /sub\.share\?\.role === 'owner' && visible\.has\(key\)/);
  assert.match(page, /\.opening \|\| owner\.receipt\.date !== date/);
  // propose 失败只回固定错误码
  assert.match(page, /SAFE_PROPOSAL_ERRORS\.has\(e\.code\) \? e\.code : 'proposal_failed'/);
  assert.match(page, /if \(readonly \|\| \(snap\.loaded && !hit\)\) replaceRoute\('overview'\);/);
  const sheet = read('app/src/plugins/ProposalSheet.tsx');
  assert.match(sheet, /onClose=\{\(\) => !busy && onReject\(\)\}/);
  // share 在进入截断 JSON 预览之前就按结构化差异渲染
  assert.match(sheet, /function DiffRow\(\{ d \}: \{ d: ProposalDiff \}\) \{\n\s*if \(d\.share\) return [^\n]*<ShareRow /);
  assert.match(sheet, /proposal\.createdPeople\?\.length/);
  const store = read('app/src/store.ts');
  assert.match(store, /export async function refreshNow\(\): Promise<void>/);
  assert.match(store, /export function currentState\(\): AppState \| undefined/);
  const mode = read('app/src/views/FamilyPluginMode.tsx');
  assert.match(mode, /if \(readonly \|\| \(snap\.loaded && !hit\)\) replaceRoute\('family'\);/);
  // 成员页与插件视图都登记在合租模块下，手机底栏按所属模块高亮
  assert.match(read('app/src/modules.tsx'), /id: 'family',[\s\S]*?match: 'family\/people',[\s\S]*?match: 'family\/view\/\*',[\s\S]*?id: 'behalf',/);
  assert.match(read('app/src/app.tsx'), /active=\{owner \? mobileKey\(owner\.id\) : route\}/);
  const car = read('app/src/views/Carpool.tsx');
  assert.match(car, /const picked = empty \? undefined : found;/);
  assert.match(car, /\{!empty && !picked && \(\n\s*<Seg\n\s*small\n\s*value=\{filter\}/);
  // 嵌入视图标明来源插件；来源标识在按需加载的帧里，零插件时不进主包
  assert.match(page, /settings\/plugins\?plugin=\$\{encodeURIComponent\(plugin\.id\)\}/);
  assert.match(car, /showSource/);
  assert.match(mode, /showSource/);
  const files = read('app/src/files.ts');
  assert.match(files, /void refreshNow\(\);\n\s*return res;/);
});
