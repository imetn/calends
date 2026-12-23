// 官方插件界面的测试台：插件原文跑在内存里，记录与提案走临时库上的真实路由，画面过节点表校验后用真实渲染器画出。
// 会话协议本身另有测试，这里不重复。全部使用虚构数据。
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, mock } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { openD1 } from '../docker/d1.mjs';
import { flatten, setLocale } from '../shared/i18n.ts';
import core from '../shared/locales/en/core.json' with { type: 'json' };
import server from '../shared/locales/en/server.json' with { type: 'json' };
import mcp from '../shared/locales/en/mcp.json' with { type: 'json' };
import { maskForPlugin } from '../shared/plugin-mask.ts';
import { NODE_TYPES, validateUITree } from '../shared/plugin-ui.ts';
import { DEFAULT_SETTINGS } from '../shared/types.ts';
import { ensureMigrated } from '../worker/migrate.ts';
import { loadState, upsert, writePeople } from '../worker/store.ts';
import { confirmProposal, createProposal } from '../worker/plugins/proposals.ts';
import { pluginRoutes } from '../worker/plugins/routes.ts';
import { getPlugin, installBundle } from '../worker/plugins/store.ts';

export const root = fileURLToPath(new URL('..', import.meta.url));
export const today = '2026-12-22';
// 服务端按系统时钟取当天（如新成员的加入日），与界面的 today 固定在同一天，用例结果不随运行日期变
mock.timers.enable({ apis: ['Date'], now: Date.parse(`${today}T12:00:00Z`) });
const read = (path) => readFileSync(join(root, path), 'utf8');

const dirs = [];
let app;
export function installHarness() {
  const out = mkdtempSync(join(tmpdir(), 'calends-plugin-official-'));
  dirs.push(out);
  after(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });
  before(async () => {
    app = await buildRenderer(out);
    setLocale('en', [flatten('core', core), flatten('server', server), flatten('mcp', mcp)]);
  });
}

/** 按语言直接画一棵节点树，语言与周起始日用例用 */
export async function renderTree(tree, { locale = 'en', weekStart = 1 } = {}) {
  assert.ok(validateUITree(tree).ok, JSON.stringify(validateUITree(tree)));
  const messages = {};
  for (const ns of ['plugins', 'calendar', 'core']) app.flatten(ns, JSON.parse(read(`shared/locales/${locale}/${ns}.json`)), messages);
  app.setLocale(locale, [messages]);
  const snap = { status: 'ready', tree, rev: 1, busy: new Set(), locked: false };
  const instance = {
    host: { pluginId: 'x' },
    subscribe: () => () => {},
    getSnapshot: () => snap,
    committed() {},
    draft: () => undefined,
    fieldError: () => undefined,
    isDirty: () => false,
  };
  const entities = app.pluginEntities(
    { subscriptions: [], people: [], settings: { ...DEFAULT_SETTINGS, weekStart }, fx: { base: 'USD', rates: {} } },
    [],
    today,
  );
  const html = app.renderToStaticMarkup(app.createElement(app.NativeSurface, { instance, frame: 'page', pluginName: 'x', entities, today }));
  const en = {};
  for (const ns of ['plugins', 'family', 'picker', 'common', 'ui', 'calendar', 'core']) app.flatten(ns, JSON.parse(read(`shared/locales/en/${ns}.json`)), en);
  app.setLocale('en', [en]);
  return html;
}

/** 渲染器按应用的写法打包一份做服务端渲染 */
async function buildRenderer(out) {
  const file = join(out, 'app.mjs');
  const src = join(root, 'app/src');
  await build({
    stdin: {
      resolveDir: root,
      contents: `
        export { NativeSurface } from './app/src/plugins/NativeRenderer.tsx';
        export { pluginEntities } from './app/src/plugins/entities.ts';
        export { createElement } from 'react';
        export { renderToStaticMarkup } from 'react-dom/server';
        export { flatten, setLocale } from './shared/i18n.ts';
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
  const mod = await import(pathToFileURL(file));
  const messages = {};
  for (const ns of ['plugins', 'family', 'picker', 'common', 'ui', 'calendar', 'core'])
    mod.flatten(ns, JSON.parse(read(`shared/locales/en/${ns}.json`)), messages);
  mod.setLocale('en', [messages]);
  return mod;
}

export const sub = (id, patch = {}) => ({
  id,
  name: `Fictional ${id}`,
  category: 'Software',
  tags: [],
  price: 12,
  currency: 'USD',
  cycle: { unit: 'month', every: 1 },
  start: '2026-01-01',
  status: 'active',
  ...patch,
});

/** 临时库 + 从官方市场装好的插件 */
export async function ledger(pluginId, { subs = [], people = [], rates = { USD: 1, CNY: 7 }, base = 'CNY', locale = 'en', weekStart = 1, install } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'calends-plugin-official-db-'));
  dirs.push(dir);
  const env = { DB: openD1(join(dir, 'test.sqlite')) };
  await ensureMigrated(env);
  if (people.length) await writePeople(env, people, []);
  for (const s of subs) await upsert(env, 'subscriptions', s.id, s);
  const api = async (method, path, body) => {
    const res = await pluginRoutes(
      new Request(`https://ledger.example${path}`, {
        method,
        ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
      }),
      env,
      path.split('?')[0],
    );
    return { status: res.status, body: await res.json() };
  };
  const { manifest, assets } = JSON.parse(read(`examples/plugins/${pluginId}/bundle.json`));
  // 资源台账不在官方市场里，按本地包装
  await installBundle(env, install ?? { manifest, assets });
  const call = async (method, path, body) => {
    const r = await api(method, path, body);
    if (r.status >= 300) throw Object.assign(new Error(`${method} ${path} ${r.status} ${JSON.stringify(r.body)}`), { code: r.body.code ?? 'failed' });
    return r.body;
  };
  const state = async () => {
    const s = await loadState(env, false);
    return { ...s, fx: { base: 'USD', rates, fetchedAt: today }, settings: { ...DEFAULT_SETTINGS, ...s.settings, baseCurrency: base, locale, weekStart } };
  };
  const grants = (await getPlugin(env, pluginId)).grantedCaps.data;
  const records = async (collection) => (await call('GET', `/api/plugins/${pluginId}/records/${collection}?limit=100`)).records;
  const put = (collection, id, data, expectedVersion) => call('PUT', `/api/plugins/${pluginId}/records/${collection}/${id}`, { data, expectedVersion });

  /** 插件代码：与会话运行时同样的 ui 构造器 */
  const surfaces = {};
  const getData = async (window = {}) => JSON.parse(JSON.stringify(maskForPlugin(await state(), grants, 'app', { today, ...window })));
  const calends = {
    card() {},
    surface: (id, def) => (surfaces[id] = def),
    getData,
    records: { query: async (collection) => ({ records: await records(collection), nextCursor: null }) },
  };
  const ui = Object.fromEntries(
    NODE_TYPES.map((type) => [
      type,
      (props, children) => ({ ...props, type, ...(children !== undefined && { children: [children].flat(9).filter(Boolean) }) }),
    ]),
  );
  new Function('calends', 'ui', assets['main.js'])(calends, ui);
  const strings = JSON.parse(assets[`strings/${locale}.json`] ?? assets['strings/en.json']);
  const t = (key, vars) => {
    assert.ok(Object.hasOwn(strings, key), `missing string ${key}`);
    return strings[key].replace(/\{(\w+)\}/g, (m, k) => (vars && Object.hasOwn(vars, k) ? String(vars[k]) : m));
  };

  /**
   * 打开一个界面。outcome 决定提案结局：confirmed（真的写账本）、cancelled、unknown 或抛错。
   */
  async function open(surfaceId, params = {}) {
    const def = surfaces[surfaceId];
    assert.ok(def, `surface ${surfaceId}`);
    const ctx = { params, today, locale, compact: false, readonly: false, surfaceId };
    const log = { proposals: [], opened: [], core: [], closed: [], attached: [] };
    const drafts = {};
    const forms = {};
    let data = await def.load(ctx);
    let viewState = def.init ? def.init({ ...ctx, data }) : {};
    const form = (id, initial) => {
      forms[id] ??= initial ?? {};
      return { values: { ...forms[id], ...drafts[id] }, formRev: 1 };
    };
    const view = {
      log,
      outcome: 'confirmed',
      attachResult: (targets) => ({ attached: targets.length }),
      get state() {
        return viewState;
      },
      tree: null,
      render() {
        const raw = def.render({ data, state: viewState, form, ctx, t });
        const handlers = [];
        const plain = JSON.parse(JSON.stringify(raw ?? null, (_, v) => (typeof v === 'function' ? `h${handlers.push(v)}` : v)));
        const checked = validateUITree(plain);
        assert.ok(checked.ok, `${surfaceId}: ${JSON.stringify(!checked.ok && checked.issues)}`);
        assert.deepEqual(checked.warnings, [], surfaceId);
        view.tree = checked.tree;
        view.raw = raw;
        return checked.tree;
      },
      async html(frame = 'page') {
        const tree = view.render();
        const snap = { status: 'ready', tree, rev: 1, busy: new Set(), locked: false };
        const instance = {
          host: { pluginId },
          subscribe: () => () => {},
          getSnapshot: () => snap,
          committed() {},
          draft: () => undefined,
          fieldError: () => undefined,
          isDirty: () => false,
        };
        const entities = app.pluginEntities(await state(), grants, today);
        // 弹窗依赖浏览器环境，内容按整页画
        return app.renderToStaticMarkup(
          app.createElement(app.NativeSurface, { instance, frame: frame === 'sheet' ? 'page' : frame, pluginName: manifest.name, entities, today }),
        );
      },
      /** 按条件找节点（含嵌在属性里的），返回未序列化的原节点以便调用处理函数 */
      find(match) {
        const found = [];
        const walk = (v) => {
          if (!v || typeof v !== 'object') return;
          if (match(v)) found.push(v);
          Object.values(v).forEach(walk);
        };
        view.render();
        walk(view.raw);
        return found;
      },
      button(label) {
        const hit = view.find((n) => typeof n.onPress === 'function' && n.label === label)[0];
        assert.ok(hit, `button ${label}`);
        return () => view.run(hit.onPress, {});
      },
      async run(handler, payload) {
        await handler(payload, eventApi);
        data = await def.load(ctx);
      },
      async submit(formId, values) {
        drafts[formId] = { ...drafts[formId], ...values };
        const node = view.find((n) => n.type === 'Form' && n.id === formId)[0];
        assert.ok(node, `form ${formId}`);
        const merged = JSON.parse(JSON.stringify({ ...forms[formId], ...drafts[formId] }));
        await view.run(node.onSubmit, { values: merged, formRev: 1 });
      },
      type(formId, values) {
        view.render();
        drafts[formId] = { ...drafts[formId], ...values };
      },
      async reload() {
        data = await def.load(ctx);
      },
    };
    const propose = async (steps) => {
      log.proposals.push(steps);
      if (view.outcome === 'error') throw Object.assign(new Error('invalid_request'), { code: 'invalid_request' });
      if (view.outcome === 'cancelled') return { status: 'cancelled' };
      const created = await createProposal(env, pluginId, { steps });
      if (view.outcome === 'unknown') return { status: 'unknown', proposalId: created.proposalId };
      if (view.outcome === 'unknown-written') {
        await confirmProposal(env, created.proposalId);
        return { status: 'unknown', proposalId: created.proposalId };
      }
      const done = await confirmProposal(env, created.proposalId);
      return { status: 'confirmed', results: done.results, synced: view.synced ?? true };
    };
    const eventApi = {
      setState: (patch) => (viewState = { ...viewState, ...patch }),
      propose: (action, args) => propose([{ action, args }]),
      proposeBatch: propose,
      records: {
        put: (collection, id, record, expectedVersion) => put(collection, id, JSON.parse(JSON.stringify(record)), expectedVersion),
        delete: (collection, id, o = {}) =>
          call(
            'DELETE',
            `/api/plugins/${pluginId}/records/${collection}/${id}?${new URLSearchParams({
              ...(o.expectedVersion != null && { expectedVersion: o.expectedVersion }),
              ...(o.hard && { hard: '1' }),
            })}`,
          ),
        batch: (ops) => call('POST', `/api/plugins/${pluginId}/records/batch`, { ops }),
      },
      open: async (id, p) => (log.opened.push([id, p]), { status: 'cancelled' }),
      openCore: async (target, ids) => void log.core.push([target, ids]),
      close: async (value) => void log.closed.push(value),
      navigate: async () => {},
      attachReceiptFiles: async (targets) => {
        log.attached.push(targets);
        return view.attachResult(targets);
      },
    };
    view.render();
    return view;
  }
  return { env, api, call, open, records, put, state, surfaces, manifest, strings };
}
