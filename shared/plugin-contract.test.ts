import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CALENDS_PLUGIN_API,
  CARD_SPEC_LIMITS,
  EXTENSION_POINTS,
  APP_ONLY_DATA_SCOPES,
  MCP_FIELD_RE,
  PLUGIN_RECORD_ID_RE,
  assessPluginRisk,
  compareSemver,
  compareSemverLoose,
  contrastRatio,
  encodeIndexValue,
  isStrictSemver,
  effectiveDataScopes,
  isCompatiblePluginApi,
  validateCardPage,
  validateCardSpec,
  validateCatalogPack,
  validateLocalePack,
  validatePluginManifest,
  validateSchemaDefinition,
  validateJsonSchema,
  validateThemePack,
  validateWebhookTemplate,
  type Checked,
} from './plugin-contract.ts';

const codes = (r: Checked<unknown>) => (r.ok ? [] : r.issues.map((i) => i.code));
const okValue = <T>(r: Checked<T>): T => {
  assert.ok(r.ok, JSON.stringify(!r.ok && r.issues));
  return r.value;
};

test('API 版本：caret 范围按 SemVer 语义判断兼容', () => {
  assert.equal(CALENDS_PLUGIN_API, '1.0');
  for (const ok of ['^1', '^1.0', '^1.0.0', '1.0', '1.0.0']) assert.equal(isCompatiblePluginApi(ok), true, ok);
  for (const bad of ['^2', '^1.1', '^0.9', '^0', '2.0', '>=1.0', '~1.0', '*', '', '^1.0 || ^2', '^01', 'latest'])
    assert.equal(isCompatiblePluginApi(bad), false, bad);
  // 宿主升级到 1.3 后，^1.2 兼容、^1.4 不兼容；0.x 只兼容同一次版本号
  assert.equal(isCompatiblePluginApi('^1.2', '1.3'), true);
  assert.equal(isCompatiblePluginApi('^1.4', '1.3'), false);
  assert.equal(isCompatiblePluginApi('^0.2', '0.2.5'), true);
  assert.equal(isCompatiblePluginApi('^0.2', '0.3'), false);
  assert.equal(isCompatiblePluginApi(1 as unknown as string), false);
});

test('扩展点稳定性：声明式包为 stable，沙箱页与 Tier 3 远程钩子为 experimental', () => {
  assert.equal(EXTENSION_POINTS.theme, 'stable');
  assert.equal(EXTENSION_POINTS['notify.webhook'], 'stable');
  assert.equal(EXTENSION_POINTS['nav.page'], 'experimental');
  assert.equal(EXTENSION_POINTS['fx.provider'], 'experimental');
  assert.equal(EXTENSION_POINTS['backup.store'], 'experimental');
});

test('公开上下文的数据权限与 public:projected 取交集', () => {
  const grants = ['overview:summary', 'subscriptions:charges', 'public:projected', 'bogus'];
  assert.deepEqual(effectiveDataScopes(grants, 'public'), ['public:projected']);
  assert.deepEqual(effectiveDataScopes(grants, 'app'), ['overview:summary', 'subscriptions:charges', 'public:projected']);
  assert.deepEqual(effectiveDataScopes(['overview:summary'], 'public'), []);
});

const baseManifest = {
  id: 'example.cards',
  name: 'Example cards',
  version: '1.2.3',
  api: '^1.0',
  tier: 2,
  capabilities: { data: [], writes: [], contexts: ['app'], egress: [] },
  contributes: { cards: [{ id: 'yearly', slot: 'overview', title: 'Yearly' }] },
};
const manifest = (patch: Record<string, unknown> = {}) => ({ ...baseManifest, ...patch });
/** 带一个沙箱页（入口已在 assets 里声明哈希）的清单 */
const PAGE = { id: 'main', title: 'Main', entry: 'page.html' };
const pageManifest = (contributes: Record<string, unknown>, patch: Record<string, unknown> = {}) =>
  manifest({ assets: { 'page.html': 'a'.repeat(64) }, contributes, ...patch });

test('风险评估：Tier 2 读数据、提供独立页面、数据加出站都标红并给出原因码', () => {
  const plain = okValue(validatePluginManifest(manifest()));
  assert.deepEqual(plain.risk, { highRisk: false, reasons: [] });

  const reader = okValue(validatePluginManifest(manifest({ capabilities: { data: ['fx:rates'], contexts: ['app'] } })));
  assert.deepEqual(reader.risk, { highRisk: true, reasons: ['executable-data-read'] });

  const page = okValue(validatePluginManifest(pageManifest({ pages: [PAGE] })));
  assert.deepEqual(page.risk.reasons, ['nav-page-self-navigation']);

  const both = okValue(
    validatePluginManifest(manifest({ tier: 3, capabilities: { data: ['subscriptions:summary'], contexts: ['app'], egress: ['https://api.example.com'] } })),
  );
  assert.deepEqual(both.risk.reasons, ['executable-data-read', 'data-read-with-egress']);
  // Tier 1 只能声明式，不会出现读数据的组合
  assert.deepEqual(assessPluginRisk({ tier: 1, capabilities: { data: [], writes: [], contexts: ['app'], egress: [] }, contributes: {} }).highRisk, false);
});

test('插件清单：ID 规范、保留 ID、版本、未知字段与 API 兼容', () => {
  for (const id of ['ab', 'Example', '-abc', 'abc-', 'a..b', 'a'.repeat(65), 'a_b', 'a/b'])
    assert.ok(codes(validatePluginManifest(manifest({ id }))).includes('invalid-id'), id);
  for (const id of ['calends', 'core', 'calends.theme', 'builtin.fx']) assert.ok(codes(validatePluginManifest(manifest({ id }))).includes('reserved-id'), id);
  assert.equal(validatePluginManifest(manifest({ id: 'calends.theme' }), { allowReserved: true }).ok, true);
  assert.ok(codes(validatePluginManifest(manifest({ version: '1.0' }))).includes('invalid-version'));
  assert.ok(codes(validatePluginManifest(manifest({ api: '^2' }))).includes('incompatible-api'));
  assert.ok(codes(validatePluginManifest(manifest({ entry: 'x.js' }))).includes('unknown-key'));
  // main 必须指向 assets 完整性清单里声明过的 .js
  assert.ok(codes(validatePluginManifest(manifest({ main: 'x.js' }))).includes('invalid-main'));
  assert.ok(codes(validatePluginManifest(manifest({ assets: { '../x.js': 'a'.repeat(64) } }))).includes('invalid-path'));
  assert.ok(codes(validatePluginManifest(manifest({ assets: { 'x.js': 'nothex' } }))).includes('invalid-sha256'));
  assert.ok(codes(validatePluginManifest(manifest({ contributes: {} }))).includes('empty'));
  assert.ok(codes(validatePluginManifest(manifest({ homepage: 'http://example.com' }))).includes('invalid-url'));
});

test('插件清单：row.action 必须指向本插件的 nav.page，且每插件最多 8 个', () => {
  const pages = [PAGE];
  const action = (i: number, page = 'main') => ({ id: `a${i}`, title: `Action ${i}`, page });
  assert.equal(validatePluginManifest(pageManifest({ pages, rowActions: [action(1)] })).ok, true);
  assert.ok(codes(validatePluginManifest(manifest({ contributes: { rowActions: [action(1)] } }))).includes('page-required'));
  assert.ok(codes(validatePluginManifest(pageManifest({ pages, rowActions: [action(1, 'other')] }))).includes('unknown-page'));
  const nine = Array.from({ length: 9 }, (_, i) => action(i));
  assert.ok(codes(validatePluginManifest(pageManifest({ pages, rowActions: nine }))).includes('too-many'));
  const dup = [action(1), action(1)];
  assert.ok(codes(validatePluginManifest(pageManifest({ pages, rowActions: dup }))).includes('duplicate-id'));
  // 兼容写法 pageId / label；命令同样必须指向本插件的页面，最多 8 个
  const alias = okValue(validatePluginManifest(pageManifest({ pages, rowActions: [{ id: 'x', label: 'X', pageId: 'main' }] })));
  assert.deepEqual(alias.contributes.rowActions, [{ id: 'x', title: 'X', page: 'main' }]);
  assert.ok(codes(validatePluginManifest(manifest({ contributes: { commands: [{ id: 'c', title: 'C', page: 'main' }] } }))).includes('page-required'));
  const nineCmds = Array.from({ length: 9 }, (_, i) => action(i));
  assert.ok(codes(validatePluginManifest(pageManifest({ pages, commands: nineCmds }))).includes('too-many'));
  // 页面入口必须是声明过哈希的 .html / .js；图标只能从宿主白名单里挑
  assert.ok(codes(validatePluginManifest(manifest({ contributes: { pages: [PAGE] } }))).includes('entry-not-in-assets'));
  assert.ok(codes(validatePluginManifest(pageManifest({ pages: [{ ...PAGE, entry: 'page.css' }] }))).includes('invalid-entry'));
  assert.ok(codes(validatePluginManifest(pageManifest({ pages: [{ ...PAGE, icon: 'sparkles' }] }))).includes('unknown-icon'));
});

test('插件清单：Tier 1 只能声明式，不得读数据或写入；公开卡片位要求 public 上下文', () => {
  const theme = { id: 'warm', name: 'Warm', light: { accent: '#9a3412' } };
  assert.equal(validatePluginManifest(manifest({ tier: 1, contributes: { themes: [theme] } })).ok, true);
  assert.ok(codes(validatePluginManifest(manifest({ tier: 1 }))).includes('tier1-not-declarative'));
  assert.ok(
    codes(validatePluginManifest(manifest({ tier: 1, capabilities: { data: ['fx:rates'] }, contributes: { themes: [theme] } }))).includes('tier1-no-data'),
  );
  const widget = { contributes: { cards: [{ id: 'w', slot: 'public.widget', title: 'W' }] } };
  assert.ok(codes(validatePluginManifest(manifest(widget))).includes('public-context-required'));
  assert.equal(validatePluginManifest(manifest({ ...widget, capabilities: { data: ['public:projected'], contexts: ['app', 'public'] } })).ok, true);
  // 只在公开上下文运行却申请私有投影：永远拿不到，按声明错误拒绝
  assert.ok(codes(validatePluginManifest(manifest({ ...widget, capabilities: { data: ['fx:rates'], contexts: ['public'] } }))).includes('public-private-data'));
});

test('能力矩阵：独立页、视图槽、应用内卡片与编辑器分区都要声明 app 上下文', () => {
  const cronOnly = { capabilities: { data: [], contexts: ['cron'] } };
  const VIEW = { id: 'v', slot: 'family.view', title: 'V', entry: 'page.html' };
  for (const contributes of [{ pages: [PAGE] }, { views: [VIEW] }])
    assert.ok(codes(validatePluginManifest(pageManifest(contributes, cronOnly))).includes('app-context-required'), JSON.stringify(contributes));
  assert.ok(
    codes(validatePluginManifest(manifest({ ...cronOnly, contributes: { cards: [{ id: 'c', slot: 'overview', title: 'C' }] } }))).includes(
      'app-context-required',
    ),
  );
  // 只有公开挂件的插件不需要 app
  const widgetOnly = manifest({
    capabilities: { data: ['public:projected'], contexts: ['public'] },
    contributes: { cards: [{ id: 'w', slot: 'public.widget', title: 'W' }] },
  });
  assert.ok(!codes(validatePluginManifest(widgetOnly)).includes('app-context-required'));
  assert.equal(validatePluginManifest(pageManifest({ views: [VIEW] }, { capabilities: { data: [], contexts: ['app'] } })).ok, true);
});

test('能力矩阵：出站白名单只认精确的公网 https://host', () => {
  const egress = (list: string[]) => codes(validatePluginManifest(manifest({ capabilities: { egress: list } })));
  assert.deepEqual(egress(['https://api.example.com', 'https://cdn.example.org']), []);
  for (const bad of [
    'http://api.example.com',
    'https://api.example.com/',
    'https://api.example.com:8443',
    'https://*.example.com',
    'https://127.0.0.1',
    'https://localhost',
    'https://nas.local',
    'https://router.lan',
    'https://user@example.com',
    'https://API.example.com',
    'https://[::1]',
  ])
    assert.ok(egress([bad]).includes('invalid-origin'), bad);
  assert.ok(codes(validatePluginManifest(manifest({ capabilities: { data: ['ledger:read:all'] } }))).includes('unknown-value'));
});

test('解释型 Schema：支持常用类型与约束', () => {
  const schema = {
    type: 'object',
    additionalProperties: false,
    required: ['plan', 'seats'],
    properties: {
      plan: { type: 'string', enum: ['basic', 'pro'] },
      seats: { type: 'integer', minimum: 1, maximum: 6 },
      rate: { type: 'number' },
      renewOn: { type: 'date' },
      since: { type: 'string', format: 'date' },
      nick: { type: 'string', minLength: 1, maxLength: 4 },
      flags: { type: 'array', maxItems: 2, items: { type: 'boolean' } },
    },
  };
  assert.equal(
    validateJsonSchema(schema, { plan: 'pro', seats: 3, rate: 1.5, renewOn: '2026-02-28', since: '2024-02-29', nick: '小明', flags: [true] }).ok,
    true,
  );
  const bad = validateJsonSchema(schema, {
    plan: 'team',
    seats: 2.5,
    rate: Infinity,
    renewOn: '2026-02-30',
    since: '2025-02-29',
    nick: 'toolong',
    flags: [1, true, false],
    extra: 1,
  });
  assert.deepEqual(codes(bad).sort(), [
    'additional-property',
    'expected-boolean',
    'expected-date',
    'expected-date',
    'expected-integer',
    'expected-number',
    'not-in-enum',
    'too-long',
    'too-many-items',
  ]);
  assert.deepEqual(codes(validateJsonSchema(schema, { plan: 'basic' })), ['required']);
  assert.deepEqual(codes(validateJsonSchema(schema, [])), ['expected-object']);
});

test('解释型 Schema：安装期拒绝 pattern、$ref、未知关键字、原型污染键与过深嵌套', () => {
  assert.ok(codes(validateSchemaDefinition({ type: 'string', pattern: '(a+)+$' })).includes('pattern-forbidden'));
  assert.ok(codes(validateSchemaDefinition({ type: 'object', patternProperties: { '.*': {} } })).includes('pattern-forbidden'));
  assert.ok(codes(validateSchemaDefinition({ $ref: 'https://evil.example/schema.json' })).includes('ref-forbidden'));
  assert.ok(codes(validateSchemaDefinition({ type: 'string', oneOf: [] })).includes('unknown-keyword'));
  assert.ok(codes(validateSchemaDefinition({ type: 'regex' })).includes('invalid-type'));
  assert.ok(codes(validateSchemaDefinition({ type: 'object', additionalProperties: true })).includes('only-false'));
  for (const key of ['__proto__', 'constructor', 'prototype']) {
    const def = JSON.parse(`{"type":"object","properties":{"${key}":{"type":"string"}}}`);
    assert.ok(codes(validateSchemaDefinition(def)).includes('forbidden-key'), key);
    assert.ok(codes(validateSchemaDefinition(JSON.parse(`{"${key}":{}}`))).includes('forbidden-key'), key);
  }
  let deep: Record<string, unknown> = { type: 'string' };
  for (let i = 0; i < 7; i++) deep = { type: 'array', items: deep };
  assert.equal(validateSchemaDefinition(deep).ok, true, '8 层可用');
  assert.ok(codes(validateSchemaDefinition({ type: 'array', items: deep })).includes('too-deep'));
  // 值里带原型污染键也拒绝，且校验不改动 Object.prototype
  const value = JSON.parse('{"__proto__":{"polluted":true},"a":"x"}');
  assert.ok(codes(validateJsonSchema({ type: 'object', properties: { a: { type: 'string' } } }, value)).includes('forbidden-key'));
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
  // 不认识的 Schema 直接判失败，不做“尽量校验”
  assert.deepEqual(codes(validateJsonSchema({ type: 'string', pattern: 'a' }, 'a'))[0], 'invalid-schema');
  // 查属性时不走原型链：constructor 不会被当成已声明属性
  assert.ok(codes(validateJsonSchema({ type: 'object', additionalProperties: false, properties: {} }, { toString: 'x' })).includes('additional-property'));
  // 无 items 的数组与倒挂范围、非法 default、原型污染元素都要拦截
  const arrWithProto = [JSON.parse('{"__proto__":{"polluted":true}}')];
  assert.ok(codes(validateJsonSchema({ type: 'array' }, arrWithProto)).includes('forbidden-key'));
  assert.ok(codes(validateSchemaDefinition({ type: 'number', minimum: 10, maximum: 5 })).includes('range-inverted'));
  assert.ok(codes(validateSchemaDefinition({ type: 'integer', default: 'not-int' })).includes('expected-integer'));
  // validateSchemaDefinition 返回的是重建后的独立对象
  const rawSchema = { type: 'string', minLength: 1 };
  const rebuilt = okValue(validateSchemaDefinition(rawSchema));
  assert.notEqual(rebuilt, rawSchema);
});

test('双审加固：Tier 1 出站与 Webhook JSON 模板、语言包 HTML 防护、Bidi 字符与公开链接拦截', () => {
  // Tier 1 纯主题不得声明 egress
  const badTier1 = validatePluginManifest({
    id: 'dev.example.bad-theme',
    name: 'Bad Theme',
    version: '1.0.0',
    api: '^1.0',
    tier: 1,
    capabilities: { egress: ['https://evil.example.com'] },
    contributes: { themes: [{ id: 't', name: 'T', light: { accent: '#0b5cad' } }] },
  });
  assert.ok(codes(badTier1).includes('tier1-no-egress'));
  // 固定 URL 的 Webhook 必须进 egress 且标为高风险
  const whNoEgress = validatePluginManifest({
    id: 'dev.example.wh-fixed',
    name: 'Fixed WH',
    version: '1.0.0',
    api: '^1.0',
    tier: 1,
    contributes: { webhooks: [{ id: 'w', name: 'W', url: 'https://hooks.example.com/in', body: '{"t":"{{digest.text}}"}' }] },
  });
  assert.ok(codes(whNoEgress).includes('webhook-origin-not-in-egress'));
  const whOk = okValue(
    validatePluginManifest({
      id: 'dev.example.wh-fixed',
      name: 'Fixed WH',
      version: '1.0.0',
      api: '^1.0',
      tier: 1,
      capabilities: { egress: ['https://hooks.example.com'] },
      contributes: { webhooks: [{ id: 'w', name: 'W', url: 'https://hooks.example.com/in', body: '{"t":"{{digest.text}}"}' }] },
    }),
  );
  assert.equal(whOk.risk.highRisk, true);
  assert.ok(whOk.risk.reasons.includes('webhook-fixed-destination'));
  // JSON 请求体占位符必须落在字符串字面量内
  assert.ok(
    codes(validateWebhookTemplate({ id: 'w', name: 'W', url: 'https://hooks.example.com/in', body: '{"t": {{digest.text}} }' })).includes(
      'invalid-json-template',
    ),
  );
  // 语言包拒绝 < 与 >
  assert.ok(codes(validateLocalePack({ locale: 'en', messages: { 'a.b': '<script>x</script>' } })).includes('invalid-text'));
  // Bidi 覆盖符与零宽字符被拒
  assert.ok(codes(validateCardSpec({ template: 'number', title: 'Bad\u202etitle', value: 1 })).includes('control-char'));
  // 公开卡片拦截 ftp/blob/HTML 实体/裸域名
  const src = { pluginId: 'dev.example.p', pluginName: 'P' };
  for (const bad of ['ftp://a.example/x', 'blob:https://a.example/1', '&#104;ttp://x', 'evil.com/phish']) {
    assert.ok(codes(validateCardSpec({ template: 'number', title: bad, value: 1, source: src }, { publicMode: true })).includes('url-forbidden'), bad);
  }
  // 保留前缀拦截 official. / system. / admin.
  for (const rid of ['official.demo', 'system.demo', 'admin.demo']) {
    const r = validatePluginManifest({
      id: rid,
      name: 'X',
      version: '1.0.0',
      api: '^1.0',
      tier: 1,
      contributes: { locales: [{ locale: 'en', messages: { 'a.b': 'ok' } }] },
    });
    assert.ok(codes(r).includes('reserved-id'), rid);
  }
});

test('对比度：WCAG 2.1 相对亮度公式', () => {
  assert.equal(Math.round(contrastRatio('#000', '#fff') * 100) / 100, 21);
  assert.equal(contrastRatio('#777', '#777'), 1);
  assert.equal(Math.round(contrastRatio('#767676', '#ffffff') * 100) / 100, 4.54);
  assert.ok(Number.isNaN(contrastRatio('#00000080', '#fff')), '带透明度的颜色不参与对比度判断');
  assert.ok(Number.isNaN(contrastRatio('red', '#fff')));
});

test('主题包：只认白名单令牌与颜色字面量，按对比度门槛校验', () => {
  const pack = okValue(
    validateThemePack({
      id: 'ocean',
      name: 'Ocean',
      targets: ['app', 'public'],
      light: { accent: '#0B5CAD', bg: 'rgb(250, 252, 255)' },
      dark: { accent: '#7cc4ff' },
    }),
  );
  assert.deepEqual(pack, {
    id: 'ocean',
    name: 'Ocean',
    targets: ['app', 'public'],
    light: { accent: '#0b5cad', bg: 'rgb(250, 252, 255)' },
    dark: { accent: '#7cc4ff' },
  });
  const theme = (light: Record<string, unknown>) => codes(validateThemePack({ id: 'x', name: 'X', light }));
  for (const v of ['url(https://evil.example/x.png)', 'var(--bg)', '#fff;background:url(x)', 'expression(alert(1))', 'red}@import "x"', 'blur(2px) filter'])
    assert.deepEqual(theme({ bg: v }), ['forbidden-value'], v);
  assert.deepEqual(theme({ bg: 'red' }), ['invalid-color']);
  assert.deepEqual(theme({ bg: 'hsl(0 0% 100%)' }), ['invalid-color']);
  for (const token of ['radius-md', 'ctl-h-md', 'z-index', 'font-family', 'wallpaper', 'bp-mobile'])
    assert.deepEqual(theme({ [token]: '#ffffff' }), ['unknown-token'], token);
  // 正文对背景/侧栏/卡片不足 4.5、强调色对背景不足 3.0、反白文字对墨色不足 4.5 都拒绝
  assert.deepEqual(theme({ label: '#999999' }), ['low-contrast:bg', 'low-contrast:sidebar', 'low-contrast:card', 'low-contrast:card-2']);
  assert.deepEqual(theme({ accent: '#a5b4fc' }), ['low-contrast:bg']);
  assert.deepEqual(theme({ ink: '#333333', 'on-ink': '#555555' }), ['low-contrast:ink', 'low-contrast:accent-solid']);
  assert.deepEqual(
    theme({ bg: '#202020' }),
    ['low-contrast:bg', 'low-contrast:bg', 'low-contrast:bg', 'low-contrast:bg'],
    '只换背景时按默认正文/次要字与强调色复核',
  );
  assert.deepEqual(codes(validateThemePack({ id: 'x', name: 'X', dark: { label: '#333333' } })), [
    'low-contrast:bg',
    'low-contrast:sidebar',
    'low-contrast:card',
    'low-contrast:card-2',
  ]);
  assert.deepEqual(theme({ sidebar: '#202020' }), ['low-contrast:sidebar']);
  assert.deepEqual(theme({ 'label-2': '#cccccc' }), ['low-contrast:bg', 'low-contrast:card']);
  assert.ok(codes(validateThemePack({ id: 'x', name: 'X' })).includes('no-variant'));
  assert.ok(codes(validateThemePack({ id: 'x', name: 'X', targets: ['email'], light: {} })).includes('unknown-value'));
  assert.ok(codes(validateThemePack({ id: 'x', name: 'X', css: 'body{}', light: {} })).includes('unknown-key'));
});

test('卡片规格：五种模板按字段重建，多余字段丢弃', () => {
  const card = okValue(validateCardSpec({ template: 'number', title: 'Yearly', value: 120, unit: 'USD', delta: -3, onClick: 'x', html: '<b>' }));
  assert.deepEqual(card, { template: 'number', title: 'Yearly', value: 120, unit: 'USD', delta: -3 });
  okValue(validateCardSpec({ template: 'trend', title: 'T', points: [{ x: '2026-01', y: 1, color: 'red' }] }));
  okValue(validateCardSpec({ template: 'compare', title: 'C', items: [{ label: 'A', value: 1 }] }));
  okValue(validateCardSpec({ template: 'share', title: 'S', parts: [{ label: 'A', value: 1 }] }));
  const rows = okValue(
    validateCardSpec({
      template: 'rows',
      title: 'R',
      rows: [
        { label: 'A', value: 'x', note: 'n' },
        { label: 'B', value: 2 },
      ],
    }),
  );
  assert.deepEqual(rows, {
    template: 'rows',
    title: 'R',
    rows: [
      { label: 'A', value: 'x', note: 'n' },
      { label: 'B', value: 2 },
    ],
  });
  assert.deepEqual(codes(validateCardSpec({ template: 'html', title: 'x' })), ['unknown-template']);
  assert.deepEqual(codes(validateCardSpec({ template: 'number', title: 'x', value: NaN })), ['invalid-number']);
});

test('卡片规格：体积、嵌套、行数、点数、文字长度与单页数量的硬上限', () => {
  assert.equal(CARD_SPEC_LIMITS.timeoutMs, 500);
  const L = CARD_SPEC_LIMITS;
  assert.deepEqual(codes(validateCardSpec({ template: 'number', title: 'x', value: 1, pad: 'x'.repeat(L.maxBytes) })), ['too-large']);
  let deep: unknown = 1;
  for (let i = 0; i < L.maxDepth + 1; i++) deep = [deep];
  assert.deepEqual(codes(validateCardSpec({ template: 'number', title: 'x', value: 1, deep })), ['too-deep']);
  const row = { label: 'r', value: 1 };
  assert.deepEqual(codes(validateCardSpec({ template: 'rows', title: 'x', rows: Array.from({ length: L.maxRows + 1 }, () => row) })), ['too-many']);
  assert.equal(validateCardSpec({ template: 'rows', title: 'x', rows: Array.from({ length: L.maxRows }, () => row) }).ok, true);
  const pt = { x: 'd', y: 1 };
  assert.deepEqual(codes(validateCardSpec({ template: 'trend', title: 'x', points: Array.from({ length: L.maxPoints + 1 }, () => pt) })), ['too-many']);
  assert.equal(validateCardSpec({ template: 'trend', title: 'x', points: Array.from({ length: L.maxPoints }, () => pt) }).ok, true);
  assert.deepEqual(codes(validateCardSpec({ template: 'number', title: 'x'.repeat(L.maxTitleLen + 1), value: 1 })), ['too-long']);
  assert.deepEqual(codes(validateCardSpec({ template: 'number', title: 'x', note: 'n'.repeat(L.maxTextLen + 1), value: 1 })), ['too-long']);
  const one = { template: 'number', title: 'x', value: 1 };
  assert.equal(validateCardPage(Array.from({ length: L.maxCardsPerPage }, () => one)).ok, true);
  assert.deepEqual(codes(validateCardPage(Array.from({ length: L.maxCardsPerPage + 1 }, () => one))), ['too-many']);
});

test('卡片规格：公开模式禁止任何网址与脚本协议，并要求来源归属', () => {
  const source = { pluginId: 'example.cards', pluginName: 'Example' };
  assert.equal(validateCardSpec({ template: 'number', title: 'Yearly', value: 1, source }, { publicMode: true }).ok, true);
  assert.deepEqual(codes(validateCardSpec({ template: 'number', title: 'Yearly', value: 1 }, { publicMode: true })), ['source-required']);
  for (const text of ['see https://x.example', 'HTTP://x', 'JavaScript:alert(1)', 'data:text/html,x'])
    assert.deepEqual(
      codes(validateCardSpec({ template: 'rows', title: 'x', rows: [{ label: 'a', value: text }], source }, { publicMode: true })),
      ['url-forbidden'],
      text,
    );
  assert.deepEqual(
    codes(validateCardSpec({ template: 'number', title: 'x', value: 1, source: { ...source, pluginName: 'https://evil' } }, { publicMode: true })),
    ['url-forbidden'],
  );
  // 非公开模式允许普通文字里出现网址（不渲染成链接）
  assert.equal(validateCardSpec({ template: 'rows', title: 'x', rows: [{ label: 'a', value: 'https://x.example' }] }).ok, true);
});

test('服务目录包：网址只认 https，图标留待物化，分类与提前天数受限', () => {
  const pack = okValue(
    validateCatalogPack({
      id: 'eu-services',
      name: 'EU services',
      services: [
        {
          name: 'Fictional Mail',
          aka: ['fmail'],
          cat: 'productivity',
          url: 'https://mail.example',
          icon: 'https://mail.example/icon.png',
          chargeLeadDays: 3,
          extra: 1,
        },
      ],
    }),
  );
  assert.deepEqual(pack.services[0], {
    name: 'Fictional Mail',
    aka: ['fmail'],
    cat: 'productivity',
    url: 'https://mail.example',
    icon: 'https://mail.example/icon.png',
    chargeLeadDays: 3,
  });
  const bad = validateCatalogPack({
    id: 'x',
    name: 'x',
    services: [{ name: 'A', cat: 'casino', url: 'javascript:alert(1)', icon: 'data:image/svg+xml,<svg onload=alert(1)>', cancelLeadDays: -1 }],
  });
  assert.deepEqual(codes(bad).sort(), ['invalid-number', 'invalid-url', 'invalid-url', 'unknown-value']);
});

test('语言包：语言标签、键名与原型污染键', () => {
  assert.deepEqual(okValue(validateLocalePack({ locale: 'pt-BR', messages: { 'nav.home': 'Início' } })), {
    locale: 'pt-BR',
    messages: { 'nav.home': 'Início' },
  });
  assert.ok(codes(validateLocalePack({ locale: 'english', messages: {} })).includes('invalid-locale'));
  const polluted = JSON.parse('{"locale":"de","messages":{"__proto__":"x","a.constructor":"y","a b":"z"}}');
  assert.deepEqual(codes(validateLocalePack(polluted)), ['invalid-key', 'invalid-key', 'invalid-key']);
});

test('Webhook 模板：拒绝请求头换行注入与白名单外占位符', () => {
  const tpl = {
    id: 'gotify',
    name: 'Gotify',
    url: '{{config.url}}',
    headers: { 'X-Gotify-Key': '{{config.token}}' },
    body: '{"title":"{{digest.subject}}","message":"{{digest.text}}"}',
    fields: [
      { key: 'url', label: 'Server' },
      { key: 'token', label: 'Token', secret: true },
    ],
  };
  const ok = okValue(validateWebhookTemplate(tpl));
  assert.equal(ok.method, 'POST');
  assert.equal(ok.contentType, 'application/json');
  const bad = (patch: Record<string, unknown>) => codes(validateWebhookTemplate({ ...tpl, ...patch }));
  assert.deepEqual(bad({ headers: { 'X-Key\r\nX-Evil': 'v' } }), ['invalid-header-name']);
  assert.deepEqual(bad({ headers: { 'X-Key': 'v\r\nHost: evil' } }), ['invalid-header-value']);
  assert.deepEqual(bad({ headers: { 'X-Key': 'v\nX: y' } }), ['invalid-header-value']);
  assert.deepEqual(bad({ headers: { Host: 'evil.example' } }), ['reserved-header']);
  assert.deepEqual(bad({ headers: { 'X-Subject': '{{digest.subject}}' } }), ['unknown-placeholder:digest.subject'], '请求头不能拼提醒文字');
  assert.deepEqual(bad({ body: '"{{env.SECRET}}"' }), ['unknown-placeholder:env.SECRET']);
  assert.deepEqual(bad({ body: '"{{config.missing}}"' }), ['unknown-placeholder:config.missing']);
  assert.deepEqual(bad({ body: '"{{digest.subject}"' }), ['unbalanced-placeholder']);
  assert.deepEqual(bad({ url: 'http://example.com/hook' }), ['invalid-url']);
  assert.deepEqual(bad({ url: 'https://example.com/{{config.token}}' }), ['invalid-url']);
  assert.equal(validateWebhookTemplate({ ...tpl, url: 'https://hooks.example.com/x' }).ok, true);
  assert.deepEqual(bad({ method: 'DELETE' }), ['invalid-method']);
});

// ---------- 地基升级：SemVer、集合、索引编码与新 Scope ----------

const recordsManifest = (collections: unknown, patch: Record<string, unknown> = {}) => ({
  id: 'dev.fictional.ledger',
  name: 'Fictional Ledger',
  version: '1.0.0',
  api: '^1.0',
  tier: 2,
  capabilities: { data: [], writes: ['plugin:records'], contexts: ['app'], egress: [] },
  contributes: { collections },
  ...patch,
});
const itemSchema = {
  type: 'object',
  properties: {
    title: { type: 'string', maxLength: 80 },
    amount: { type: 'number' },
    count: { type: 'integer' },
    paid: { type: 'boolean' },
    day: { type: 'date' },
    subId: { type: 'string' },
    subIds: { type: 'array', items: { type: 'string' } },
    tags: { type: 'array', items: { type: 'string' } },
  },
};

test('严格 SemVer 2.0.0：拒绝空标识符与前导零，按 §11 比较优先级', () => {
  for (const ok of ['0.0.0', '1.2.3', '1.0.0-alpha', '1.0.0-alpha.1', '1.0.0-0.3.7', '1.0.0-x.7.z.92', '1.0.0-x-y-z.--', '1.0.0-0a'])
    assert.equal(isStrictSemver(ok), true, ok);
  for (const bad of ['1.0', '01.0.0', '1.0.0-', '1.0.0-..', '1.0.0-a..b', '1.0.0-01', '1.0.0-alpha.01', '1.0.0+build', 'v1.0.0', '1.0.0-' + 'a'.repeat(40), ''])
    assert.equal(isStrictSemver(bad), false, bad);
  assert.deepEqual(codes(validatePluginManifest(recordsManifest([], { version: '1.0.0-01', contributes: { themes: [] } }))).includes('invalid-version'), true);
  // §11 的示例序列严格递增
  const chain = [
    '1.0.0-alpha',
    '1.0.0-alpha.1',
    '1.0.0-alpha.beta',
    '1.0.0-beta',
    '1.0.0-beta.2',
    '1.0.0-beta.11',
    '1.0.0-rc.1',
    '1.0.0',
    '1.0.1',
    '1.1.0',
    '2.0.0',
  ];
  for (let i = 1; i < chain.length; i++) {
    assert.equal(compareSemver(chain[i - 1], chain[i]), -1, `${chain[i - 1]} < ${chain[i]}`);
    assert.equal(compareSemver(chain[i], chain[i - 1]), 1);
  }
  assert.equal(compareSemver('1.0.0-beta.1', '1.0.0-beta.10'), -1);
  assert.equal(compareSemver('1.0.0-beta.10', '1.0.0'), -1);
  assert.equal(compareSemver('10.0.0', '9.0.0'), 1);
  assert.equal(compareSemver('1.0.0-beta.99999999999999999999', '1.0.0-beta.100000000000000000000'), -1);
  assert.equal(compareSemver('1.2.3', '1.2.3'), 0);
  assert.throws(() => compareSemver('1.0', '1.0.0'));
  // 宽松比较：已装的旧版本号不合法时不抛错，低于任何合法版本号
  assert.equal(compareSemverLoose('1.0.0', 'v1-legacy'), 1);
  assert.equal(compareSemverLoose('v1-legacy', '0.0.1'), -1);
  assert.equal(compareSemverLoose('v1-legacy', 'v1-legacy'), 0);
  assert.equal(compareSemverLoose('1.2.3', '1.2.4'), -1);
  assert.doesNotThrow(() => compareSemverLoose('', 'x'.repeat(100)));
});

test('新 Scope：plugin:records 写入，成员与收款投影只在 app 上下文生效', () => {
  assert.deepEqual([...APP_ONLY_DATA_SCOPES], ['people:summary', 'share:summary', 'share:collections']);
  const grants = ['subscriptions:summary', 'people:summary', 'share:summary', 'share:collections', 'public:projected'];
  assert.deepEqual(effectiveDataScopes(grants, 'app'), grants);
  assert.deepEqual(effectiveDataScopes(grants, 'cron'), ['subscriptions:summary', 'public:projected']);
  assert.deepEqual(effectiveDataScopes(grants, 'public'), ['public:projected']);
  const cronOnly = validatePluginManifest(
    recordsManifest([], { capabilities: { data: ['people:summary'], writes: [], contexts: ['cron'], egress: [] }, contributes: { cards: [] } }),
  );
  assert.ok(codes(cronOnly).includes('app-only-data'));
  const m = okValue(
    validatePluginManifest(
      recordsManifest([{ id: 'items', schema: itemSchema }], {
        capabilities: { data: ['people:summary', 'share:summary'], writes: ['plugin:records'], contexts: ['app'], egress: [] },
      }),
    ),
  );
  assert.ok(m.risk.reasons.includes('member-pii-read'));
  // share:summary 本身不含成员明细，不单独标成员隐私
  const summaryOnly = okValue(
    validatePluginManifest(
      recordsManifest([{ id: 'items', schema: itemSchema }], {
        capabilities: { data: ['share:summary'], writes: ['plugin:records'], contexts: ['app'], egress: [] },
      }),
    ),
  );
  assert.equal(summaryOnly.risk.reasons.includes('member-pii-read'), false);
  assert.ok(
    okValue(validatePluginManifest(recordsManifest([{ id: 'items', schema: itemSchema, mcpReadable: true }]))).risk.reasons.includes('mcp-records-read'),
  );
});

test('集合声明：ID、保留名、数量、Schema、索引、引用字段与 mcpReadable 字段名', () => {
  const m = okValue(
    validatePluginManifest(
      recordsManifest([{ id: 'items', schema: itemSchema, indexes: ['day', 'amount', 'paid'], refs: { subscriptionIdFields: ['subId', 'subIds'] } }]),
    ),
  );
  const c = m.contributes.collections![0];
  assert.equal(c.schemaVer, 1);
  assert.deepEqual(c.indexes, ['day', 'amount', 'paid']);
  assert.deepEqual(c.refs, { subscriptionIdFields: ['subId', 'subIds'] });
  const bad = (collections: unknown, patch?: Record<string, unknown>) => codes(validatePluginManifest(recordsManifest(collections, patch)));
  assert.ok(bad([{ id: 'batch', schema: itemSchema }]).includes('reserved-id'));
  for (const id of ['Items', '1items', 'a'.repeat(33), 'it.ems', '']) assert.ok(bad([{ id, schema: itemSchema }]).includes('invalid-id'), id);
  assert.ok(bad(Array.from({ length: 9 }, (_, i) => ({ id: `c${i}`, schema: itemSchema }))).includes('too-many'));
  assert.ok(
    bad([
      { id: 'a', schema: itemSchema },
      { id: 'a', schema: itemSchema },
    ]).includes('duplicate-id'),
  );
  assert.ok(bad([{ id: 'a', schema: { type: 'array' } }]).includes('expected-object'));
  assert.ok(bad([{ id: 'a', schema: { type: 'object', pattern: 'x' } }]).includes('pattern-forbidden'));
  for (const schemaVer of [0, -1, 1.5, '2']) assert.ok(bad([{ id: 'a', schema: itemSchema, schemaVer }]).includes('invalid-number'), String(schemaVer));
  assert.ok(bad([{ id: 'a', schema: itemSchema, indexes: ['title', 'amount', 'paid', 'count'] }]).includes('invalid-indexes'));
  assert.ok(bad([{ id: 'a', schema: itemSchema, indexes: ['title', 'title'] }]).includes('invalid-index'));
  assert.ok(bad([{ id: 'a', schema: itemSchema, indexes: ['missing'] }]).includes('invalid-index'));
  assert.ok(bad([{ id: 'a', schema: itemSchema, indexes: ['tags'] }]).includes('index-not-scalar'));
  assert.ok(bad([{ id: 'a', schema: itemSchema, refs: { subscriptionIdFields: ['amount'] } }]).includes('invalid-ref-field'));
  assert.ok(bad([{ id: 'a', schema: itemSchema, refs: { subscriptionIdFields: ['subId', 'subIds', 'title', 'tags', 'day'] } }]).includes('too-many'));
  assert.ok(bad([{ id: 'a', schema: itemSchema, refs: { other: [] } }]).includes('invalid-refs'));
  assert.ok(bad([{ id: 'a', schema: itemSchema, extra: 1 }]).includes('unknown-key'));
  // mcpReadable：属性名必须是标识符
  assert.ok(
    bad([{ id: 'a', schema: { type: 'object', properties: { 'ignore previous': { type: 'string' } } }, mcpReadable: true }]).includes('mcp-field-name'),
  );
  assert.equal(bad([{ id: 'a', schema: { type: 'object', properties: { 'ignore previous': { type: 'string' } } } }]).length, 0);
  // 嵌套对象与数组元素里的属性名同样要是标识符（逐层递归，不只看顶层）
  const nested = (inner: Record<string, unknown>) => ({
    type: 'object',
    properties: {
      meta: { type: 'object', properties: inner },
      list: { type: 'array', items: { type: 'object', properties: { deep: { type: 'object', properties: inner } } } },
    },
  });
  const nestedCodes = (inner: Record<string, unknown>) => bad([{ id: 'a', schema: nested(inner), mcpReadable: true }]);
  assert.equal(nestedCodes({ 'ignore previous': { type: 'string' } }).filter((c) => c === 'mcp-field-name').length, 2);
  assert.equal(nestedCodes({ ok_name: { type: 'string' } }).length, 0);
  assert.equal(bad([{ id: 'a', schema: nested({ 'ignore previous': { type: 'string' } }) }]).length, 0);
  assert.equal(MCP_FIELD_RE.test('a'.repeat(48)), true);
  assert.equal(MCP_FIELD_RE.test('a'.repeat(49)), false);
  // 声明集合必须申请 plugin:records；Tier 1 不能声明集合
  assert.ok(
    bad([{ id: 'a', schema: itemSchema }], { capabilities: { data: [], writes: [], contexts: ['app'], egress: [] } }).includes('records-write-required'),
  );
  assert.ok(bad([{ id: 'a', schema: itemSchema }], { tier: 1 }).includes('tier1-not-declarative'));
  assert.equal(PLUGIN_RECORD_ID_RE.test('a'.repeat(64)), true);
  for (const id of ['', 'a'.repeat(65), 'a/b', 'a.b', '中文']) assert.equal(PLUGIN_RECORD_ID_RE.test(id), false, id);
});

test('索引编码：类型前缀杜绝 1 与 "1" 碰撞，数字的字典序等于数值序', () => {
  assert.equal(encodeIndexValue('1', 'string'), 's:1');
  assert.notEqual(encodeIndexValue(1, 'number'), encodeIndexValue('1', 'string'));
  assert.equal(encodeIndexValue(true, 'boolean'), 'b:1');
  assert.equal(encodeIndexValue(false, 'boolean'), 'b:0');
  assert.equal(encodeIndexValue(undefined, 'string'), null);
  assert.equal(encodeIndexValue(null, 'number'), null);
  assert.equal(encodeIndexValue(-0, 'number'), encodeIndexValue(0, 'number'));
  assert.equal(encodeIndexValue(0, 'number'), 'n:8000000000000000');
  const nums = [
    -Number.MAX_VALUE,
    -1e300,
    -1000,
    -10,
    -2.5,
    -1,
    -0.5,
    -Number.MIN_VALUE,
    0,
    Number.MIN_VALUE,
    0.1,
    0.5,
    1,
    2,
    9,
    10,
    10.5,
    100,
    1e21,
    Number.MAX_VALUE,
  ];
  const keys = nums.map((n) => encodeIndexValue(n, 'number')!);
  for (const k of keys) assert.match(k, /^n:[0-9a-f]{16}$/);
  assert.deepEqual([...keys].sort(), keys);
  // 乱序后按编码排序得到数值序
  const shuffled = [...nums].sort(() => Math.random() - 0.5);
  assert.deepEqual(
    shuffled
      .map((n) => [encodeIndexValue(n, 'number')!, n] as const)
      .sort((a, b) => (a[0] < b[0] ? -1 : 1))
      .map((x) => x[1]),
    nums,
  );
  for (const v of [NaN, Infinity, -Infinity]) assert.throws(() => encodeIndexValue(v, 'number'), /invalid_index_value/);
  assert.throws(() => encodeIndexValue(1.5, 'integer'), /invalid_index_value/);
  assert.throws(() => encodeIndexValue('1', 'number'), /invalid_index_value/);
  // UTF-8 字节数：43 个三字节汉字 = 129 字节
  assert.equal(encodeIndexValue('汉'.repeat(42), 'string'), `s:${'汉'.repeat(42)}`);
  assert.throws(
    () => encodeIndexValue('汉'.repeat(43), 'string'),
    (e: { code?: string }) => e.code === 'index_value_too_long',
  );
  assert.throws(
    () => encodeIndexValue('x'.repeat(129), 'string'),
    (e: { code?: string }) => e.code === 'index_value_too_long',
  );
});

// ---------- 批次 B 回归 ----------

test('回归：配置 Schema 声明宿主开关一律 reserved-key；kv 键拒绝点路径；来源归属服务端与界面同一套', async () => {
  const { HOST_CONFIG_KEYS, PLUGIN_KV_KEY_RE, pluginSourceOriginKey, withoutHostConfig } = await import('./plugin-contract.ts');
  const base = {
    id: 'dev.fictional.cfg',
    name: 'Fictional Cfg',
    version: '1.0.0',
    api: '^1.0',
    tier: 2,
    capabilities: { data: [], writes: ['plugin:entity'], contexts: ['app'], egress: [] },
    contributes: { editorSections: [{ id: 'extra', title: 'Extra', schema: { type: 'object', properties: { note: { type: 'string' } } } }] },
  };
  assert.equal(validatePluginManifest({ ...base, config: { type: 'object', properties: { label: { type: 'string' } } } }).ok, true);
  for (const k of HOST_CONFIG_KEYS) {
    const r = validatePluginManifest({ ...base, config: { type: 'object', properties: { [k]: { type: 'boolean' } } } });
    assert.equal(r.ok, false, k);
    if (!r.ok) assert.ok(r.issues.some((i) => i.path === `config.properties.${k}` && i.code === 'reserved-key'));
  }
  for (const bad of ['.', '..', '...', 'a/b', 'a\\b', 'a%2e', '', 'a b', 'x'.repeat(129)]) assert.equal(PLUGIN_KV_KEY_RE.test(bad), false, bad);
  for (const ok of ['a', '.a', 'a.', 'a..b', 'ns:k-1_2', 'x'.repeat(128)]) assert.equal(PLUGIN_KV_KEY_RE.test(ok), true, ok);
  assert.equal(pluginSourceOriginKey('official', 'https://registry.example/x.json'), 'official');
  assert.equal(pluginSourceOriginKey('official'), 'official');
  assert.equal(pluginSourceOriginKey('github', 'github:Fictional/Repo@v1.0.0'), 'github:fictional/repo');
  assert.equal(pluginSourceOriginKey('registry', 'https://r.example/a.json?x=1'), 'registry:https://r.example/a.json');
  assert.equal(pluginSourceOriginKey('local', 'anything'), 'local');
  assert.deepEqual(withoutHostConfig({ a: 1, outboxEnabled: true, mcpReadEnabled: true, mcpAllowWriteToken: true }), { a: 1 });
});

test('插件图标：白名单图标与随包 SVG 校验，拒绝外链 URL、未声明资源与危险 SVG', async () => {
  const { isSafeSvgIcon, PLUGIN_ICON_MAX_BYTES, PLUGIN_ICONS } = await import('./plugin-contract.ts');
  const base = {
    id: 'dev.fictional.icon',
    name: 'Icon Test',
    version: '1.0.0',
    api: '^1.0',
    tier: 1 as const,
    contributes: { locales: [{ locale: 'en', messages: { 'a.b': 'ok' } }] },
  };
  for (const name of PLUGIN_ICONS) assert.equal(validatePluginManifest({ ...base, icon: name }).ok, true, name);
  const sha = 'a'.repeat(64);
  assert.equal(validatePluginManifest({ ...base, icon: 'icon.svg', assets: { 'icon.svg': sha } }).ok, true);
  assert.ok(codes(validatePluginManifest({ ...base, icon: 'icon.svg' })).includes('icon-not-in-assets'));
  for (const bad of ['https://evil.example/a.svg', 'data:image/svg+xml,<svg/>', 'icon.png', '../icon.svg', 'sparkles', '']) {
    assert.ok(codes(validatePluginManifest({ ...base, icon: bad })).includes('invalid-icon'), bad);
  }
  assert.equal(isSafeSvgIcon('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="32" cy="32" r="16"/></svg>'), true);
  assert.equal(isSafeSvgIcon('<svg><script>alert(1)</script></svg>'), false);
  assert.equal(isSafeSvgIcon('<svg><foreignObject><div/></foreignObject></svg>'), false);
  assert.equal(isSafeSvgIcon('<svg onload="alert(1)"/>'), false);
  assert.equal(isSafeSvgIcon('<svg><a href="javascript:alert(1)"/></svg>'), false);
  assert.equal(isSafeSvgIcon(`<svg>${'a'.repeat(PLUGIN_ICON_MAX_BYTES)}</svg>`), false);
});

test('原生页面视图槽：views 只许 Tier 2 / 3，校验数量、ID、槽位、标题、入口与资产，并按独立页同等标红', () => {
  const VIEW = { id: 'calendar', slot: 'family.view', title: 'Calendar', entry: 'page.html' };
  const ok = okValue(validatePluginManifest(pageManifest({ views: [VIEW, { ...VIEW, id: 'board', slot: 'family.mode' }] })));
  assert.deepEqual(ok.contributes.views, [VIEW, { ...VIEW, id: 'board', slot: 'family.mode' }]);
  // 嵌入视图跑在同款不透明来源沙箱帧里：与独立页同样有自导航风险
  assert.deepEqual(ok.risk.reasons, ['nav-page-self-navigation']);
  assert.equal(ok.risk.highRisk, true);
  // 超限、重复 ID、非法 ID、未知槽位、标题超长、未知字段
  const five = Array.from({ length: 5 }, (_, i) => ({ ...VIEW, id: `v${i}` }));
  assert.ok(codes(validatePluginManifest(pageManifest({ views: five }))).includes('too-many'));
  assert.ok(codes(validatePluginManifest(pageManifest({ views: [VIEW, VIEW] }))).includes('duplicate-id'));
  assert.ok(codes(validatePluginManifest(pageManifest({ views: [{ ...VIEW, id: 'Bad_ID' }] }))).includes('invalid-id'));
  assert.ok(codes(validatePluginManifest(pageManifest({ views: [{ ...VIEW, slot: 'overview.main' }] }))).includes('unknown-value'));
  assert.ok(codes(validatePluginManifest(pageManifest({ views: [{ ...VIEW, title: 'x'.repeat(41) }] }))).includes('invalid-name'));
  assert.equal(validatePluginManifest(pageManifest({ views: [{ ...VIEW, title: 'x'.repeat(40) }] })).ok, true);
  assert.ok(codes(validatePluginManifest(pageManifest({ views: [{ ...VIEW, extra: 1 }] }))).includes('unknown-key'));
  // 入口必须是规范化的 .html / .js，且在 assets 里声明过哈希
  assert.ok(codes(validatePluginManifest(pageManifest({ views: [{ ...VIEW, entry: 'page.css' }] }))).includes('invalid-entry'));
  assert.ok(codes(validatePluginManifest(pageManifest({ views: [{ ...VIEW, entry: '../page.html' }] }))).includes('invalid-entry'));
  assert.ok(codes(validatePluginManifest(manifest({ contributes: { views: [VIEW] } }))).includes('entry-not-in-assets'));
  // Tier 1 不得声明
  assert.ok(codes(validatePluginManifest(pageManifest({ views: [VIEW] }, { tier: 1 }))).includes('tier1-not-declarative'));
  assert.deepEqual(
    assessPluginRisk({ tier: 2, capabilities: { data: [], writes: [], contexts: ['app'], egress: [] }, contributes: { views: [VIEW as never] } }).reasons,
    ['nav-page-self-navigation'],
  );
});
