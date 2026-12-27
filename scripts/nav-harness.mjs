// 把真实的 app/src/app.tsx 打包后在 node 里渲染：只替换页面视图、数据来源与浏览器接口，导航、路由、快捷键都走原代码。
// 供导航对照测试使用；不依赖 app.tsx 内部怎么组织这些列表。
import { build } from 'esbuild';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const src = join(root, 'app/src');

/** 被替换的页面视图：文件名 -> 导出名。渲染成 <view>，props 留给测试读取 */
const VIEWS = {
  'views/Overview.tsx': ['Overview'],
  'views/List.tsx': ['List'],
  'views/Calendar.tsx': ['Calendar'],
  'views/Report.tsx': ['Report'],
  'views/Wallet.tsx': ['Wallet', 'AccountSheet'],
  'views/Carpool.tsx': ['Carpool'],
  'views/Proxy.tsx': ['ProxyPage'],
  'views/People.tsx': ['PeopleView'],
  'views/Files.tsx': ['Files'],
  'views/Assistant.tsx': ['Assistant'],
  'views/Ai.tsx': ['Ai'],
  'views/PublicPageEditor.tsx': ['PublicPageEditor'],
  'views/PluginsSettings.tsx': ['PluginsSettings'],
  'views/FamilyPluginMode.tsx': ['FamilyPluginMode'],
  'views/OAuthAuthorize.tsx': ['OAuthAuthorize'],
  'views/Detail.tsx': ['Detail'],
  'views/Editor.tsx': ['Editor'],
  'views/Review.tsx': ['Review'],
  'plugins/PluginPage.tsx': ['PluginPage'],
  'plugins/PluginHostLayer.tsx': ['PluginHostLayer'],
};

/** 源码里的 react：服务端渲染时读当前快照，App 的状态可由测试改写，副作用收集起来按需执行 */
const REACT_SHIM = `
import * as R from 'react-original';
export * from 'react-original';
export const useSyncExternalStore = (subscribe, get) => get();
export function useState(initial) {
  const t = globalThis.navHarness;
  const i = t.cursor++;
  const [value] = R.useState(initial);
  // 每个用例换一张新表：上一个用例里迟到的 setState 写进旧表，不会串过来
  const states = t.states;
  return [states.has(i) ? states.get(i) : value, (next) => states.set(i, typeof next === 'function' ? next(states.get(i) ?? value) : next)];
}
export function useEffect(fn) {
  globalThis.navHarness.effects.push(fn);
}
`;

/** 原模块靠 Vite 的 import.meta.glob 分语言打包，这里直接装英文 */
function englishI18n() {
  const files = readdirSync(join(root, 'shared/locales/en')).filter((f) => f.endsWith('.json'));
  return `
    import { flatten, setLocale } from ${JSON.stringify(join(root, 'shared/i18n.ts'))};
    ${files.map((f, i) => `import m${i} from ${JSON.stringify(join(root, 'shared/locales/en', f))};`).join('\n')}
    const messages = {};
    ${files.map((f, i) => `flatten('${f.slice(0, -5)}', m${i}, messages);`).join('\n')}
    export const initialLocale = () => 'en';
    export const preferredLocale = () => 'en';
    export const loadLocale = async () => setLocale('en', [messages]);
    export const tx = (key) => [key];
  `;
}

const stubs = {
  name: 'nav-stubs',
  setup(b) {
    const virtual = (contents, resolveDir = src) => ({ contents, resolveDir, loader: 'js' });
    b.onResolve({ filter: /\?url$/ }, () => ({ path: 'asset-url', namespace: 'shim' }));
    b.onResolve({ filter: /^react$/ }, (a) =>
      a.importer.startsWith(src) || a.importer.startsWith(join(root, 'shared')) ? { path: 'react-shim', namespace: 'shim' } : undefined,
    );
    b.onResolve({ filter: /^react-original$/ }, () => b.resolve('react', { resolveDir: root, kind: 'import-statement' }));
    b.onResolve({ filter: /^react-dom\/client$/ }, () => ({ path: 'react-dom-client', namespace: 'shim' }));
    b.onResolve({ filter: /\/i18n\.ts$/ }, (a) =>
      a.path.includes('shared') || !a.importer.startsWith(src)
        ? undefined
        : a.path === './i18n.ts' || a.path === '../i18n.ts'
          ? { path: 'app-i18n', namespace: 'shim' }
          : undefined,
    );
    b.onResolve({ filter: /\/store\.ts$/ }, (a) => (a.namespace === 'shim' ? undefined : { path: 'store', namespace: 'shim' }));
    b.onResolve({ filter: /plugins\/runtime\.ts$|^\.\/runtime\.ts$/ }, (a) =>
      a.namespace === 'shim' ? undefined : { path: 'plugin-runtime', namespace: 'shim' },
    );
    // 手机底栏照常渲染，只把传给它的 props 记下来，测试靠它展开「更多」
    b.onResolve({ filter: /components\/MobileNav\.tsx$/ }, (a) =>
      a.importer.endsWith('/app/src/app.tsx') || a.importer.endsWith('/app/src/modules.tsx') ? { path: 'dock', namespace: 'shim' } : undefined,
    );
    b.onLoad({ filter: /.*/, namespace: 'shim' }, (a) => {
      if (a.path === 'dock')
        return virtual(
          `import { createElement } from 'react-original';
           import { Dock as Real } from ${JSON.stringify(join(src, 'components/MobileNav.tsx'))};
           export * from ${JSON.stringify(join(src, 'components/MobileNav.tsx'))};
           export const Dock = (props) => { globalThis.navHarness.views.Dock = props; return createElement(Real, props); };`,
        );
      if (a.path === 'app-i18n') return virtual(englishI18n(), root);
      if (a.path === 'asset-url') return virtual("export default '/asset';");
      if (a.path === 'react-shim') return virtual(REACT_SHIM);
      if (a.path === 'react-dom-client') return virtual('export const createRoot = () => ({ render: (el) => (globalThis.navHarness.root = el) });');
      if (a.path === 'store')
        return virtual(
          `export * from ${JSON.stringify(join(src, 'store.ts'))};
           export const useStore = () => ({ phase: 'ready', state: globalThis.navHarness.state, error: undefined });
           export const today = () => '2026-06-15';
           export const boot = () => {};
           export const saveSettings = async (patch) => void globalThis.navHarness.saved.push(patch);
           export const useSyncTokens = () => undefined;`,
        );
      return virtual(
        `export * from ${JSON.stringify(join(src, 'plugins/runtime.ts'))};
         export const usePlugins = () => globalThis.navHarness.plugins;
         export const loadPlugins = async () => {};`,
      );
    });
    b.onLoad({ filter: /app\/src\/(views\/[A-Za-z]+|plugins\/(PluginPage|PluginHostLayer))\.tsx$/ }, (a) => {
      const file = a.path.slice(src.length + 1);
      if (!VIEWS[file]) return;
      return virtual(
        `import { createElement } from 'react-original';
         ${VIEWS[file].map((name) => `export const ${name} = (props) => { globalThis.navHarness.views.${name} = props; return createElement('view', { 'data-name': '${name}' }, props.switcher); };`).join('\n')}
         ${file === 'views/Overview.tsx' ? 'export const OVERVIEW_SECTIONS = [];' : ''}`,
      );
    });
    b.onLoad({ filter: /app\/src\/update-check\.ts$/ }, () =>
      virtual(`
        export const APP_VERSION = '1.0.0';
        export const useUpdateState = () => ({});
        export const availableUpdate = () => globalThis.navHarness.update;
        export const autoCheckUpdate = () => {}, checkUpdateNow = async () => {}, clearUpdateCache = () => {};
      `),
    );
    b.onLoad({ filter: /app\/src\/telemetry\.ts$/ }, () => virtual('export const countPage = () => {}, startTelemetry = () => {};'));
  },
};

/** 浏览器接口的最小替身：地址、历史、事件监听与存储 */
function fakeBrowser(t) {
  const storage = () => {
    const map = new Map();
    return {
      getItem: (k) => map.get(k) ?? null,
      setItem: (k, v) => void map.set(k, String(v)),
      removeItem: (k) => void map.delete(k),
      clear: () => map.clear(),
    };
  };
  const listeners = (target) => ({
    addEventListener: (type, fn) => void t.listeners.push({ target, type, fn }),
    removeEventListener: () => {},
    dispatchEvent: () => true,
  });
  const location = { pathname: '/', search: '', origin: 'http://localhost', hostname: 'localhost', reload() {}, replace() {} };
  const move = (kind) => (_, __, url) => {
    t.history.push([kind, url]);
    location.pathname = url;
  };
  const element = () => ({ style: {}, dataset: {}, classList: { add() {}, remove() {}, toggle() {} }, setAttribute() {}, appendChild() {}, append() {} });
  const globals = {
    location,
    history: { pushState: move('push'), replaceState: move('replace') },
    localStorage: storage(),
    sessionStorage: storage(),
    navigator: { platform: 'MacIntel', language: 'en', languages: ['en'], userAgent: 'node' },
    matchMedia: (query) => ({ matches: t.media(query), addEventListener() {}, removeEventListener() {} }),
    window: { ...listeners('window'), scrollTo() {}, matchMedia: (query) => globalThis.matchMedia(query), location },
    document: {
      ...listeners('document'),
      title: '',
      documentElement: { ...element(), addEventListener() {}, getAttribute: () => null },
      body: element(),
      head: element(),
      visibilityState: 'visible',
      createElement: element,
      createTextNode: element,
      getElementsByTagName: () => [element()],
      querySelector: () => null,
      querySelectorAll: () => [],
      getElementById: () => ({}),
    },
    requestAnimationFrame: () => 0,
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
    cancelAnimationFrame: () => {},
    fetch: () => new Promise(() => {}),
  };
  class Element {
    focus() {}
  }
  Object.assign(globals.window, { document: globals.document, HTMLElement: Element, screen: {}, getComputedStyle: () => ({ direction: 'ltr' }) });
  globals.HTMLElement = globals.Element = Element;
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
}

export async function loadApp() {
  const t = {
    cursor: 0,
    states: new Map(),
    effects: [],
    listeners: [],
    history: [],
    saved: [],
    views: {},
    narrow: false,
    wide: false,
    state: undefined,
    plugins: undefined,
    update: undefined,
    root: undefined,
    media: (query) => (query === '(max-width: 860px)' ? t.narrow : query === '(min-width: 640px)' ? t.wide : false),
  };
  globalThis.navHarness = t;
  fakeBrowser(t);

  const dir = mkdtempSync(join(tmpdir(), 'calends-nav-'));
  try {
    const outfile = join(dir, 'app.mjs');
    await build({
      stdin: {
        contents: `import ${JSON.stringify(join(src, 'app.tsx'))};
          export { renderToStaticMarkup } from 'react-dom/server';`,
        resolveDir: root,
        loader: 'js',
      },
      bundle: true,
      outfile,
      format: 'esm',
      platform: 'node',
      jsx: 'automatic',
      logLevel: 'silent',
      loader: { '.css': 'empty' },
      alias: { '@': src },
      define: { 'import.meta.env.BASE_URL': '"/"', 'import.meta.env.DEV': 'false', __APP_VERSION__: '"1.0.0"', 'process.env.NODE_ENV': '"production"' },
      banner: { js: "import { createRequire as navRequire } from 'node:module'; const require = navRequire(import.meta.url);" },
      plugins: [stubs],
    });
    const { renderToStaticMarkup } = await import(pathToFileURL(outfile).href);
    // 语言包是异步加载的，加载完 app.tsx 才会交出根元素
    for (let i = 0; i < 200 && !t.root; i++) await new Promise((r) => setTimeout(r, 10));
    if (!t.root) throw new Error('app.tsx did not mount');
    t.render = () => {
      t.cursor = 0;
      t.effects = [];
      t.views = {};
      return renderToStaticMarkup(t.root);
    };
    return t;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
