// 插件接口：全部在 /api/plugins/* 下（天然绕开 Service Worker 的页面缓存，兼容部署前缀与旧域名）。
// 登录前只开放两个：计算沙箱的引导页（不含任何账本数据）与公开页插件快照（只在开了公开页时，且只回复核过的静态卡片）。
// 其余都在 worker/index.ts 的登录、同源与写守卫之后进入 pluginRoutes，响应带 x-calends-plugin-rev。
import { t } from '../../shared/i18n.ts';
import { PAGE_THEME_TOKENS, PLUGIN_KV_KEY_RE } from '../../shared/plugin-contract.ts';
import { todayIn } from '../../shared/billing.ts';
import type { Env } from '../env.ts';
import { HttpError, readJson } from '../http.ts';
import type { Digest } from '../notify.ts';
import { sandboxBootCsp, sandboxPageCsp, workerHostCsp } from '../security-headers.ts';
import { getSettings } from '../store.ts';
import { officialBundle, officialCatalog, officialIconSvg } from './catalog.ts';
import { clearOutbox, retryOutbox, viewOutbox } from './outbox.ts';
import { PROPOSAL_BODY_MAX_BYTES, confirmProposal, createProposal, rejectProposal } from './proposals.ts';
import { putPublicSnapshot, readPublicPlugins } from './public.ts';
import { fetchCuratedRegistry, fetchOfficialRegistryBundle, fetchRegistryBundle, getOfficialRegistry, registrySource } from './registry.ts';
import { assertNotRevoked, fetchGithubBundle, filterCommunity, getCommunity, knownRevokedIds, readAvailableUpdates, updatesFor } from './github.ts';
import { BATCH_MAX_BODY_BYTES, batchRecords, deleteRecord, getRecord, putRecord, queryRecords, recordQueryFrom } from './records.ts';
import { fetchPluginFxRates, parsePluginImport, rollbackPluginFx } from './remote.ts';
import { ORIGIN_ASSERT, SESSION_CORE, SESSION_PRELUDE, STRIP_GLOBALS } from './session-runtime.ts';
import {
  PluginAssetStore,
  deleteKvValue,
  getActiveTheme,
  getPlugin,
  getPluginRev,
  installBundle,
  listKv,
  listPlugins,
  pluginView,
  previewBundle,
  previewRollback,
  putKvValue,
  readEntities,
  rollbackPlugin,
  saveEntities,
  setActiveTheme,
  setPluginConfig,
  setPluginEnabled,
  uninstallPlugin,
  type InstalledPlugin,
  type InstallOptions,
  type PluginBundle,
} from './store.ts';
import { pluginChannels } from './webhook.ts';

const PREFIX = '/api/plugins';
export const isPluginPath = (path: string) => path === PREFIX || path.startsWith(`${PREFIX}/`);

const noStore = { 'cache-control': 'no-store' };
const json = (data: unknown, status = 200, rev?: number) =>
  Response.json(data, { status, headers: { ...noStore, ...(rev === undefined ? {} : { 'x-calends-plugin-rev': String(rev) }) } });

/**
 * 一次性卡片 Worker 里先于插件代码运行的前置脚本（两个 Worker 宿主共用）：第一步断言自己是不透明来源（self.origin === 'null'），
 * 否则立即抛错、插件代码一行都不跑；再删掉联网入口与嵌套 Worker 构造器（防插件自己起一个不带前置脚本的 Worker），
 * 只留 calends.card 注册与一问一答的消息处理；surface 注册在这种 Worker 里安全忽略（同一个 main 可以两者都写）。
 */
export const WORKER_PRELUDE =
  `${ORIGIN_ASSERT}const __cards=Object.create(null);${STRIP_GLOBALS}` +
  "self.calends=Object.freeze({card(id,fn){if(typeof id==='string'&&typeof fn==='function')__cards[id]=fn;},surface(){}});" +
  "self.onmessage=async(e)=>{const m=e.data||{};try{const fn=__cards[m.cardId];if(!fn)throw new Error('unknown card');const out=await fn(m.input);const raw=JSON.stringify(out===undefined?null:out);if(raw.length>65536)throw new Error('output too large');postMessage({callId:m.callId,ok:true,raw});}catch(err){postMessage({callId:m.callId,ok:false,error:String(err&&err.message||err).slice(0,200)});}};\n";

/** 启动探测用的 Worker 源码：跑完整的前置脚本（含不透明来源断言）后回一个 1 */
const PROBE_SOURCE = `${WORKER_PRELUDE}postMessage(1);`;

/**
 * 计算沙箱引导页：宿主自写的极简页面，放进 sandbox="allow-scripts" 的 iframe（不透明来源）。
 * 启动时真实探测一次：先起 blob: Worker 等它回 1，起不来、报错或 2 秒没回再试 data: Worker（不透明来源，继承 connect-src 'none'），
 * 结果（blob / data / none）随 ready 告诉父窗口；none 时父窗口换到 /api/plugins/worker-host。之后的 run 只用探测到的那一种。
 * 500 ms 由父窗口计时，超时发 abort 立即 terminate。Worker 再把联网入口删掉；拿不到 DOM、Cookie 与同源缓存。
 * 任何情况下插件代码都不在任何页面的主线程上执行。
 */
const BOOT_SCRIPT = `(() => {
  'use strict';
  const MAX_REPLY = 65536;
  const PRELUDE = ${JSON.stringify(WORKER_PRELUDE)};
  const PROBE = ${JSON.stringify(PROBE_SOURCE)};
  const SESSION = ${JSON.stringify(SESSION_PRELUDE)};
  const DATA_PREFIX = 'data:text/javascript;charset=utf-8,';
  let kind = 'none';
  const runs = new Map();
  const reply = (msg) => parent.postMessage(msg, '*');
  const spawn = (how, source) => {
    if (how === 'blob') {
      const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
      try { return { worker: new Worker(url), url }; } catch (e) { try { URL.revokeObjectURL(url); } catch {} throw e; }
    }
    if (how === 'data') return { worker: new Worker(DATA_PREFIX + encodeURIComponent(source)), url: null };
    throw new Error('no worker');
  };
  const probe = (how) => new Promise((resolve) => {
    let timer = null;
    let started = null;
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      try { if (started) started.worker.terminate(); } catch {}
      try { if (started && started.url) URL.revokeObjectURL(started.url); } catch {}
      resolve(ok);
    };
    try { started = spawn(how, PROBE); } catch { finish(false); return; }
    timer = setTimeout(() => finish(false), 2000);
    started.worker.onmessage = (e) => finish(e.data === 1);
    started.worker.onerror = (e) => { try { e.preventDefault(); } catch {} finish(false); };
  });
  const cleanup = (callId) => {
    const entry = runs.get(callId);
    if (!entry) return;
    runs.delete(callId);
    try { entry.worker.terminate(); } catch {}
    try { if (entry.url) URL.revokeObjectURL(entry.url); } catch {}
  };
  ${SESSION_CORE}
  const session = createSessionCore((source) => spawn(kind, SESSION + source), reply);
  addEventListener('message', (ev) => {
    if (ev.source !== parent) return;
    const m = ev.data;
    if (m && typeof m === 'object' && typeof m.type === 'string' && m.type.startsWith('session-')) return session(m);
    if (!m || typeof m !== 'object' || typeof m.callId !== 'string' || typeof m.nonce !== 'string' || !m.nonce) return;
    if (m.type === 'abort') {
      cleanup(m.callId);
      return;
    }
    if (m.type !== 'run' || typeof m.source !== 'string') return;
    cleanup(m.callId);
    const callId = m.callId;
    const nonce = m.nonce;
    let started = null;
    if (kind === 'blob' || kind === 'data') {
      try { started = spawn(kind, PRELUDE + m.source); } catch { started = null; }
    }
    if (!started) {
      reply({ type: 'result', callId, nonce, ok: false, blocked: true, error: 'worker blocked' });
      return;
    }
    const worker = started.worker;
    try {
      runs.set(callId, started);
      worker.onerror = (e) => {
        try { e.preventDefault(); } catch {}
        cleanup(callId);
        reply({ type: 'result', callId, nonce, ok: false, error: 'worker error' });
      };
      worker.onmessage = (e) => {
        const r = e.data || {};
        if (r.callId !== callId) return;
        cleanup(callId);
        if (!r.ok) {
          reply({ type: 'result', callId, nonce, ok: false, error: typeof r.error === 'string' ? r.error : 'plugin error' });
          return;
        }
        if (typeof r.raw !== 'string' || r.raw.length > MAX_REPLY) {
          reply({ type: 'result', callId, nonce, ok: false, error: 'output too large' });
          return;
        }
        try {
          reply({ type: 'result', callId, nonce, ok: true, out: JSON.parse(r.raw) });
        } catch {
          reply({ type: 'result', callId, nonce, ok: false, error: 'invalid json' });
        }
      };
      worker.postMessage({ callId, cardId: m.cardId, input: m.input });
    } catch {
      cleanup(callId);
      reply({ type: 'result', callId, nonce, ok: false, error: 'boot failed' });
    }
  });
  (async () => {
    if (await probe('blob')) kind = 'blob';
    else if (await probe('data')) kind = 'data';
    reply({ type: 'ready', worker: kind });
  })();
})();`;

export const SANDBOX_BOOT_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>sandbox</title></head><body><script>${BOOT_SCRIPT}</script></body></html>`;

/**
 * 独立插件页（nav.page）的引导页：同样是 sandbox="allow-scripts" 的不透明来源。只认父窗口的第一条 init：
 * 带来宿主核对过 SHA-256 的页面源码（html 或 js）、上下文与计算好的主题令牌。先删掉 WebRTC 入口、装好冻结的 window.calends 桥，
 * 再把 HTML 里的样式与内联脚本逐个插入执行（外链脚本、样式表与 <base> 一律丢弃，CSP 也不放行）。
 * 桥上每个调用都发给父窗口，由宿主按插件授权、超时、并发与频控处理（这里的检查只为早报错，宿主不信任它）；
 * 主题令牌只认白名单里的名字与安全的值，逐个 style.setProperty 写入，绝不拼接样式文本。⌘K 与 Esc 转给父窗口。
 */
const PAGE_BOOT_SCRIPT = `(() => {
  'use strict';
  const MAX_CALL = 65536;
  // WebRTC 能绕过 connect-src 直连外部：在插件代码运行前删掉并锁死
  for (const k of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel', 'RTCSessionDescription', 'RTCIceCandidate']) {
    try { delete window[k]; } catch {}
    try { Object.defineProperty(window, k, { value: undefined, writable: false, configurable: false }); } catch {}
  }
  // 纵深防御：插件脚本不得再嵌一层 iframe（<iframe srcdoc> 里是一份全新的 window，带着完整的 WebRTC）。
  // createElement / createElementNS 拒绝框架类标签，innerHTML 等途径插入的同类节点由 MutationObserver 立即摘掉，
  // 且 iframe 的 contentWindow / contentDocument 一律读成 null
  const FRAME_TAGS = new Set(['iframe', 'frame', 'frameset', 'object', 'embed', 'portal', 'fencedframe']);
  const isFrameTag = (name) => FRAME_TAGS.has(String(name).toLowerCase().split(':').pop());
  for (const [proto, method, tagArg] of [[Document.prototype, 'createElement', 0], [Document.prototype, 'createElementNS', 1]]) {
    const orig = proto[method];
    try {
      Object.defineProperty(proto, method, {
        value: function (...args) {
          if (isFrameTag(args[tagArg])) throw new DOMException('frames are not allowed', 'NotSupportedError');
          return orig.apply(this, args);
        },
        writable: false,
        configurable: false,
      });
    } catch {}
  }
  if (typeof HTMLIFrameElement === 'function') {
    for (const k of ['contentWindow', 'contentDocument']) {
      try { Object.defineProperty(HTMLIFrameElement.prototype, k, { get: () => null, configurable: false }); } catch {}
    }
  }
  const dropFrames = (root) => {
    if (root.nodeType !== 1) return;
    if (isFrameTag(root.tagName)) { root.remove(); return; }
    for (const el of root.querySelectorAll('iframe, frame, frameset, object, embed, portal, fencedframe')) el.remove();
  };
  new MutationObserver((list) => {
    for (const r of list) for (const n of r.addedNodes) dropFrames(n);
  }).observe(document.documentElement, { childList: true, subtree: true });
  const TOKENS = new Set(${JSON.stringify(PAGE_THEME_TOKENS)});
  const BAD_VALUE = /url\\(|var\\(|@import|expression\\(|[;{}<>\\\\]|[\\u0000-\\u001f\\u007f]/i;
  let nonce = null;
  let seq = 0;
  const pending = new Map();
  const send = (msg) => parent.postMessage(msg, '*');
  const call = (method, args) => new Promise((resolve, reject) => {
    if (!nonce) return reject(new Error('not ready'));
    let raw;
    try { raw = JSON.stringify(args === undefined ? null : args); } catch { return reject(new Error('arguments must be JSON')); }
    if (raw.length > MAX_CALL) return reject(new Error('arguments too large'));
    const callId = 'c' + (++seq);
    pending.set(callId, { resolve, reject });
    send({ type: 'call', nonce, callId, method, args: JSON.parse(raw) });
  });
  let context = Object.freeze({});
  const applyTokens = (raw) => {
    const out = {};
    if (!raw || typeof raw !== 'object') return out;
    const root = document.documentElement.style;
    for (const k of Object.keys(raw)) {
      const v = raw[k];
      if (!TOKENS.has(k) || typeof v !== 'string' || v.length > 300 || BAD_VALUE.test(v)) continue;
      root.setProperty(k, v);
      out[k] = v;
    }
    return out;
  };
  const setTheme = (theme, tokens, notify) => {
    const applied = applyTokens(tokens);
    context = Object.freeze({ ...context, theme: theme === 'dark' ? 'dark' : 'light', tokens: Object.freeze(applied) });
    if (notify) dispatchEvent(new CustomEvent('calends:theme', { detail: { theme: context.theme, tokens: { ...applied } } }));
  };
  const str = (v) => String(v);
  const records = Object.freeze({
    query: (collection, filter) => call('records.query', { collection: str(collection), filter: filter && typeof filter === 'object' ? filter : {} }),
    get: (collection, id) => call('records.get', { collection: str(collection), id: str(id) }),
    put: (collection, id, data, expectedVersion) => call('records.put', { collection: str(collection), id: str(id), data, ...(expectedVersion === undefined ? {} : { expectedVersion }) }),
    delete: (collection, id, opts) => call('records.delete', { collection: str(collection), id: str(id), ...(opts && typeof opts === 'object' ? { expectedVersion: opts.expectedVersion, hard: opts.hard === true } : {}) }),
    batch: (ops) => call('records.batch', { ops }),
  });
  const kv = Object.freeze({
    get: (key) => call('kvGet', { key: str(key) }),
    set: (key, value) => call('kvSet', { key: str(key), value }),
    delete: (key) => call('kvDelete', { key: str(key) }),
  });
  const ui = Object.freeze({
    resize: (height) => call('ui.resize', { height: Number(height) }),
    toast: (message, tone) => call('ui.toast', { message: str(message), ...(tone === undefined ? {} : { tone: str(tone) }) }),
    navigate: (target) => call('ui.navigate', { subscriptionId: target && typeof target === 'object' ? str(target.subscriptionId) : '' }),
    attachReceiptFiles: (targets) =>
      call('ui.attachReceiptFiles', {
        targets: Array.isArray(targets) ? targets.map((x) => (x && typeof x === 'object' ? { subId: str(x.subId), date: str(x.date), receiptId: str(x.receiptId) } : {})) : [],
      }),
    setModal: (open) => call('ui.setModal', { open: open === true }),
    onModalDismiss: (fn) => {
      if (typeof fn !== 'function') return () => {};
      const h = () => { try { fn(); } catch {} };
      addEventListener('calends:modal-dismiss', h);
      return () => removeEventListener('calends:modal-dismiss', h);
    },
  });
  const stepsOf = (steps) => (Array.isArray(steps) ? steps.map((x) => (x && typeof x === 'object' ? { action: str(x.action), args: x.args } : {})) : []);
  const bridge = Object.freeze({
    getContext: () => Promise.resolve(context),
    getData: (opts) => call('getData', opts && typeof opts === 'object' ? { from: opts.from, to: opts.to } : {}),
    kvGet: kv.get,
    kvSet: kv.set,
    kv,
    records,
    ui,
    propose: (action, args) =>
      action && typeof action === 'object'
        ? call('propose', action.steps !== undefined ? { steps: stepsOf(action.steps) } : { action: str(action.action), args: action.args })
        : call('propose', { action: str(action), args }),
    proposeBatch: (steps) => call('propose', { steps: stepsOf(steps) }),
  });
  Object.defineProperty(window, 'calends', { value: bridge, writable: false, configurable: false });
  const mount = (entry) => {
    if (entry.kind === 'js') {
      const s = document.createElement('script');
      s.textContent = entry.source;
      document.body.appendChild(s);
      return;
    }
    const doc = new DOMParser().parseFromString(entry.source, 'text/html');
    for (const el of doc.querySelectorAll('script[src], link, base, meta[http-equiv], iframe, object, embed, form')) el.remove();
    for (const st of doc.head.querySelectorAll('style')) document.head.appendChild(document.importNode(st, true));
    // 只执行插件页面自己的脚本：DOMParser 解析出的脚本不会运行，逐个换成新建的内联脚本
    const scripts = [];
    for (const node of [...doc.body.childNodes]) {
      const n = document.importNode(node, true);
      if (n.nodeType === 1) {
        if (n.tagName === 'SCRIPT') scripts.push(n);
        else scripts.push(...n.querySelectorAll('script'));
      }
      document.body.appendChild(n);
    }
    for (const st of doc.head.querySelectorAll('script')) {
      const n = document.importNode(st, true);
      document.body.appendChild(n);
      scripts.push(n);
    }
    for (const old of scripts) {
      const s = document.createElement('script');
      s.textContent = old.textContent;
      old.replaceWith(s);
    }
  };
  addEventListener('message', (ev) => {
    if (ev.source !== parent) return;
    const m = ev.data;
    if (!m || typeof m !== 'object' || typeof m.nonce !== 'string') return;
    if (m.type === 'init') {
      if (nonce) return;
      if (!m.entry || (m.entry.kind !== 'html' && m.entry.kind !== 'js') || typeof m.entry.source !== 'string') return;
      nonce = m.nonce;
      const c = m.context && typeof m.context === 'object' ? JSON.parse(JSON.stringify(m.context)) : {};
      delete c.tokens;
      context = Object.freeze(c);
      setTheme(c.theme, m.tokens, false);
      try { mount(m.entry); send({ type: 'mounted', nonce }); } catch { send({ type: 'error', nonce }); }
      return;
    }
    if (m.nonce !== nonce) return;
    if (m.type === 'theme') {
      setTheme(m.theme, m.tokens, true);
      return;
    }
    if (m.type === 'modal-dismiss') {
      dispatchEvent(new CustomEvent('calends:modal-dismiss'));
      return;
    }
    if (m.type !== 'reply' || typeof m.callId !== 'string') return;
    const p = pending.get(m.callId);
    if (!p) return;
    pending.delete(m.callId);
    if (m.ok) p.resolve(m.value);
    else p.reject(new Error(typeof m.error === 'string' ? m.error : 'failed'));
  });
  addEventListener('keydown', (e) => {
    const k = (e.metaKey || e.ctrlKey) && String(e.key).toLowerCase() === 'k' ? 'k' : e.key === 'Escape' ? 'Escape' : '';
    if (!k || !nonce) return;
    e.preventDefault();
    send({ type: 'shortcut', nonce, key: k, metaKey: e.metaKey, ctrlKey: e.ctrlKey });
  }, true);
  send({ type: 'ready' });
})();`;

export const PAGE_BOOT_HTML = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>plugin</title><style>html,body{margin:0;background:transparent;font:14px/1.5 system-ui,sans-serif;color-scheme:light dark}</style></head><body><script>${PAGE_BOOT_SCRIPT}</script></body></html>`;

/**
 * 第三级 Worker 宿主：只在沙箱帧里任何 Worker 都起不来时（实测 WebKit）使用。页面本身不带 sandbox（否则同样起不来），
 * 但锁死 CSP：只许内联脚本与 data: Worker、不许联网、不许嵌页面与提交表单。页面上只跑下面这段宿主代码，绝不执行插件代码：
 * 插件源码只交给 data: Worker（不透明来源、继承 connect-src 'none'，前置脚本再断言一次），500 ms 到点自己也 terminate。
 * 父窗口在 ready 之后先发一次 init 绑定随机 nonce（空串与非字符串拒收，只认第一次）；之后的 run 与 abort 都必须带同一个 nonce。
 */
const WORKER_HOST_SCRIPT = `(() => {
  'use strict';
  const PRELUDE = ${JSON.stringify(WORKER_PRELUDE)};
  const PROBE = ${JSON.stringify(PROBE_SOURCE)};
  const SESSION = ${JSON.stringify(SESSION_PRELUDE)};
  const DATA_PREFIX = 'data:text/javascript;charset=utf-8,';
  const runs = new Map();
  const reply = (msg) => parent.postMessage(msg, location.origin);
  let ok = false;
  let boundNonce = null;
  ${SESSION_CORE}
  const session = createSessionCore((source) => {
    if (!ok) throw new Error('no worker');
    return { worker: new Worker(DATA_PREFIX + encodeURIComponent(SESSION + source)), url: null };
  }, reply);
  const stop = (id) => { const r = runs.get(id); if (!r) return; runs.delete(id); clearTimeout(r.timer); try { r.worker.terminate(); } catch {} };
  addEventListener('message', (ev) => {
    if (ev.source !== parent || ev.origin !== location.origin) return;
    const m = ev.data;
    if (!m || typeof m !== 'object' || typeof m.nonce !== 'string' || !m.nonce) return;
    if (m.type === 'init') {
      if (boundNonce === null) boundNonce = m.nonce;
      return;
    }
    if (boundNonce === null || m.nonce !== boundNonce) return;
    if (typeof m.type === 'string' && m.type.startsWith('session-')) return session(m);
    if (typeof m.callId !== 'string') return;
    if (m.type === 'abort') return stop(m.callId);
    if (m.type !== 'run' || typeof m.source !== 'string') return;
    stop(m.callId);
    const { callId, nonce } = m;
    let worker;
    if (!ok) return reply({ type: 'result', callId, nonce, ok: false, blocked: true, error: 'worker blocked' });
    try { worker = new Worker(DATA_PREFIX + encodeURIComponent(PRELUDE + m.source)); }
    catch { return reply({ type: 'result', callId, nonce, ok: false, blocked: true, error: 'worker blocked' }); }
    runs.set(callId, { worker, timer: setTimeout(() => stop(callId), 500) });
    worker.onerror = (e) => { try { e.preventDefault(); } catch {} stop(callId); reply({ type: 'result', callId, nonce, ok: false, error: 'worker error' }); };
    worker.onmessage = (e) => {
      const r = e.data || {};
      if (r.callId !== callId) return;
      stop(callId);
      if (!r.ok || typeof r.raw !== 'string' || r.raw.length > 65536) return reply({ type: 'result', callId, nonce, ok: false, error: r.ok ? 'output too large' : String(r.error || 'plugin error').slice(0, 200) });
      try { reply({ type: 'result', callId, nonce, ok: true, out: JSON.parse(r.raw) }); } catch { reply({ type: 'result', callId, nonce, ok: false, error: 'invalid json' }); }
    };
    worker.postMessage({ callId, cardId: m.cardId, input: m.input });
  });
  let p;
  try { p = new Worker(DATA_PREFIX + encodeURIComponent(PROBE)); } catch { return reply({ type: 'ready', worker: 'none' }); }
  const t = setTimeout(() => { try { p.terminate(); } catch {} reply({ type: 'ready', worker: 'none' }); }, 2000);
  p.onmessage = (e) => { clearTimeout(t); try { p.terminate(); } catch {} ok = e.data === 1; reply({ type: 'ready', worker: ok ? 'data' : 'none' }); };
  p.onerror = (e) => { try { e.preventDefault(); } catch {} clearTimeout(t); try { p.terminate(); } catch {} reply({ type: 'ready', worker: 'none' }); };
})();`;

export const WORKER_HOST_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>worker</title></head><body><script>${WORKER_HOST_SCRIPT}</script></body></html>`;

/** 两个引导页共用的响应头：不带 Cross-Origin-Resource-Policy（不透明来源的 iframe 要能加载） */
const bootHeaders = (csp: string) => ({
  'content-type': 'text/html; charset=utf-8',
  'content-security-policy': csp,
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-store',
});

/** 登录前的插件接口：引导页与公开快照；其他路径返回 undefined 交给后面的登录检查 */
export async function pluginPreAuth(req: Request, env: Env, path: string, dev: boolean): Promise<Response | undefined> {
  if (req.method !== 'GET') return undefined;
  if (path === `${PREFIX}/sandbox-boot`) return new Response(SANDBOX_BOOT_HTML, { headers: bootHeaders(sandboxBootCsp()) });
  if (path === `${PREFIX}/page-boot`) return new Response(PAGE_BOOT_HTML, { headers: bootHeaders(sandboxPageCsp()) });
  if (path === `${PREFIX}/worker-host`)
    return new Response(WORKER_HOST_HTML, { headers: { ...bootHeaders(workerHostCsp()), 'x-frame-options': 'SAMEORIGIN' } });
  if (path === `${PREFIX}/public`) {
    if (!(await getSettings(env)).publicView && !dev) return json({ error: t('server.notPublic') }, 404);
    return json(await readPublicPlugins(env));
  }
  return undefined;
}

const asObject = async (req: Request): Promise<Record<string, unknown>> => {
  const b = await readJson<unknown>(req);
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw new HttpError(400, 'invalid request body', 'invalid_request');
  return b as Record<string, unknown>;
};

/** 限长读取 JSON 对象：先看 Content-Length，再按实际字节数核对 */
async function asSmallObject(req: Request, max: number): Promise<Record<string, unknown>> {
  if (Number(req.headers.get('content-length') ?? 0) > max) throw new HttpError(413, 'request body too large', 'too_large');
  const text = await req.text();
  if (new TextEncoder().encode(text).byteLength > max) throw new HttpError(413, 'request body too large', 'too_large');
  let b: unknown;
  try {
    b = JSON.parse(text);
  } catch {
    throw new HttpError(400, 'invalid JSON', 'invalid_request');
  }
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw new HttpError(400, 'invalid request body', 'invalid_request');
  return b as Record<string, unknown>;
}

/** 升级确认项只认布尔 true */
const installOptions = (b: Record<string, unknown>): InstallOptions => ({
  acceptSourceChange: b.acceptSourceChange === true,
  allowReinstall: b.allowReinstall === true,
  repair: b.repair === true,
});

/** 带结构化字段的错误（字段错误、清单问题、新增权限）原样回给界面 */
function errorResponse(e: HttpError): Response {
  const extra = e as HttpError & { issues?: unknown; fieldErrors?: unknown; added?: unknown; sourceConflict?: unknown };
  return json(
    {
      error: e.message,
      code: e.code,
      ...(extra.issues ? { issues: extra.issues } : {}),
      ...(extra.fieldErrors ? { fieldErrors: extra.fieldErrors } : {}),
      ...(extra.added ? { added: extra.added } : {}),
      ...(extra.sourceConflict ? { sourceConflict: extra.sourceConflict } : {}),
    },
    e.status,
  );
}

const FORBIDDEN_ASSET_DEST = new Set(['script', 'worker', 'sharedworker', 'serviceworker', 'document', 'iframe', 'embed', 'object']);

async function assetResponse(req: Request, env: Env, id: string, path: string): Promise<Response> {
  const dest = req.headers.get('sec-fetch-dest')?.toLowerCase();
  if (dest && FORBIDDEN_ASSET_DEST.has(dest)) return json({ error: 'forbidden' }, 403);
  const p = await getPlugin(env, id);
  if (!p) return json({ error: 'not found' }, 404);
  const a = await PluginAssetStore.read(env, p, path);
  if (!a) return json({ error: 'not found' }, 404);
  // JS 源码在主站同源只供宿主 fetch 读文本，以 text/plain + nosniff 返回，阻断 <script src> / new Worker(同源 URL) 执行
  const contentType = a.contentType.startsWith('application/javascript') ? 'text/plain; charset=utf-8' : a.contentType;
  const headers: Record<string, string> = {
    'content-type': contentType,
    'x-content-type-options': 'nosniff',
    'cross-origin-resource-policy': 'same-origin',
    // 顶层直接打开插件资源也不能执行脚本或读同源数据：一律按沙箱文档对待
    'content-security-policy': "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:",
    'cache-control': 'private, no-store',
    etag: `"${a.sha256}"`,
  };
  return new Response(a.content as Uint8Array<ArrayBuffer>, { headers });
}

/** 插件视图：带上已知吊销名单（调用方没传时现读一次缓存） */
const view = async (env: Env, p: InstalledPlugin, revoked?: ReadonlySet<string>) => pluginView(env, p, revoked ?? (await knownRevokedIds(env)));

/** 请求体里清单的插件 ID（只为吊销检查；清单本身照常由安装流程校验） */
const manifestIdOf = (b: Record<string, unknown>): unknown =>
  b.manifest && typeof b.manifest === 'object' && !Array.isArray(b.manifest) ? (b.manifest as Record<string, unknown>).id : undefined;

/** 已吊销的插件在这些子路径上一律 403：资源（卡片脚本与页面源码）、重新启用、宿主授权与一切会让插件代码再跑起来的入口 */
const REVOKED_BLOCKED = /^(?:assets\/|rollback(?:\/preview)?$|proposals$|fx\/sync$|import\/parse$|webhook\/test$|public-snapshot$)/;

/** 已登录的插件接口；调用前已通过登录、同源与写守卫 */
export async function pluginRoutes(req: Request, env: Env, path: string): Promise<Response> {
  try {
    const res = await route(req, env, path);
    if (res.headers.has('x-calends-plugin-rev') || !res.headers.get('content-type')?.includes('json')) return res;
    const headers = new Headers(res.headers);
    headers.set('x-calends-plugin-rev', String(await getPluginRev(env)));
    return new Response(res.body, { status: res.status, headers });
  } catch (e) {
    if (e instanceof HttpError) return errorResponse(e);
    throw e;
  }
}

async function route(req: Request, env: Env, path: string): Promise<Response> {
  const method = req.method;
  const sub = path.slice(PREFIX.length);
  if (sub === '' && method === 'GET') {
    const { rev, plugins } = await listPlugins(env);
    // 可用更新与吊销名单只在装了插件时读一次缓存；没有插件时响应与原来逐字节一致
    const updates = plugins.length ? updatesFor(plugins, await readAvailableUpdates(env)) : {};
    const revoked = plugins.length ? await knownRevokedIds(env) : new Set<string>();
    const views = await Promise.all(
      plugins.map(async (p) => ({ ...(await pluginView(env, p, revoked)), ...(updates[p.id] ? { availableUpdate: updates[p.id] } : {}) })),
    );
    return json({ rev, plugins: views, activeTheme: (await getActiveTheme(env)) ?? null }, 200, rev);
  }
  if (sub === '/rev' && method === 'GET') return json({ rev: await getPluginRev(env) });
  if (sub === '/preview' && method === 'POST') {
    const b = await asObject(req);
    await assertNotRevoked(env, manifestIdOf(b));
    return json(await previewBundle(env, b as unknown as PluginBundle, { sourceType: 'local' }));
  }
  if (sub === '/install' && method === 'POST') {
    // 直接安装一律算本地包：请求体里的 sourceType / sourceRef 不采信
    const b = await asObject(req);
    await assertNotRevoked(env, manifestIdOf(b));
    const p = await installBundle(env, b as unknown as PluginBundle, { sourceType: 'local' }, installOptions(b));
    return json({ plugin: await view(env, p) }, 201);
  }
  if (sub === '/catalog' && method === 'GET') {
    const [{ plugins }, remote, revoked] = await Promise.all([listPlugins(env), getOfficialRegistry(env), knownRevokedIds(env)]);
    const updates = plugins.length ? updatesFor(plugins, await readAvailableUpdates(env)) : {};
    return json({
      official: officialCatalog().filter((x) => !revoked.has(x.id)),
      registryConfigured: !!(env.PLUGIN_REGISTRY_URL && env.PLUGIN_REGISTRY_PUBLIC_KEY),
      // 官方签名目录（可选）：拉取失败沿用上次成功的副本并标 stale；没配置时只有上面内置的官方插件
      officialRegistry: remote.configured
        ? {
            stale: remote.stale,
            ...(remote.cachedAt ? { cachedAt: remote.cachedAt } : {}),
            ...(remote.registry
              ? {
                  url: remote.registry.url,
                  skippedCount: remote.registry.skippedCount,
                  ...(remote.registry.expired ? { expired: true } : {}),
                  entries: remote.registry.entries.map((e) => ({ ...e, origin: 'official' as const })),
                }
              : { entries: [] }),
          }
        : null,
      revokedInstalled: plugins.filter((p) => revoked.has(p.id)).map((p) => p.id),
      availableUpdates: updates,
    });
  }
  // GitHub 固定 Tag 直装：预览返回 Tag 与整包 SHA-256，安装时必须原样回传，防预览与安装之间仓库换了内容
  if ((sub === '/github/preview' || sub === '/github/install') && method === 'POST') {
    const b = await asObject(req);
    // fetchGithubBundle 已按包里的清单 ID 核对吊销名单
    const { bundle, ref, bundleSha256 } = await fetchGithubBundle(env, b.ref);
    const source = { sourceType: 'github' as const, sourceRef: ref.sourceRef };
    if (sub === '/github/preview')
      return json({ ...(await previewBundle(env, bundle as PluginBundle, source)), tag: ref.tag, bundleSha256, sourceRef: ref.sourceRef });
    if (b.expectedTag !== ref.tag || b.expectedBundleSha256 !== bundleSha256) throw new HttpError(409, 'GitHub bundle changed since preview', 'bundle_changed');
    const p = await installBundle(env, { ...(bundle as PluginBundle), acceptRiskExpansion: b.acceptRiskExpansion === true }, source, {
      ...installOptions(b),
      allowReinstall: false,
    });
    return json({ plugin: await view(env, p) }, 201);
  }
  if (sub === '/github/discover' && method === 'GET') {
    const c = await getCommunity(env);
    return json({
      items: filterCommunity(c.items, new URL(req.url).searchParams.get('q')),
      source: c.source,
      stale: c.stale,
      ...(c.cachedAt ? { cachedAt: c.cachedAt } : {}),
    });
  }
  const officialIcon = /^\/catalog\/([a-z0-9][a-z0-9.-]{1,62}[a-z0-9])\/icon$/.exec(sub);
  if (officialIcon && method === 'GET') {
    const dest = req.headers.get('sec-fetch-dest')?.toLowerCase();
    if (dest && FORBIDDEN_ASSET_DEST.has(dest)) return json({ error: 'forbidden' }, 403);
    await assertNotRevoked(env, officialIcon[1]);
    const svg = officialIconSvg(officialIcon[1]);
    if (!svg) return json({ error: 'not found' }, 404);
    return new Response(svg.content, {
      headers: {
        'content-type': 'image/svg+xml',
        'x-content-type-options': 'nosniff',
        'cross-origin-resource-policy': 'same-origin',
        'content-security-policy': "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:",
        'cache-control': 'private, max-age=3600',
        etag: `"${svg.sha256}"`,
      },
    });
  }
  const official = /^\/catalog\/([a-z0-9][a-z0-9.-]{1,62}[a-z0-9])\/(preview|install)$/.exec(sub);
  if (official && method === 'POST') {
    await assertNotRevoked(env, official[1]);
    const bundle = officialBundle(official[1]);
    if (!bundle) throw new HttpError(404, 'plugin not found in catalog', 'not_found');
    if (official[2] === 'preview') return json(await previewBundle(env, bundle, { sourceType: 'official' }));
    const b = await asObject(req);
    // 官方包同样走清单、资源哈希与风险扩大检查；只有这里会把来源写成 official
    const p = await installBundle(
      env,
      { ...bundle, acceptRiskExpansion: b.acceptRiskExpansion === true },
      { sourceType: 'official' },
      { ...installOptions(b), allowReinstall: false },
    );
    return json({ plugin: await view(env, p) }, 201);
  }
  if (sub === '/active-theme' && method === 'PUT') {
    const b = await asObject(req);
    const v = b.pluginId === null || b.pluginId === undefined ? null : { pluginId: String(b.pluginId), themeId: String(b.themeId ?? '') };
    return json({ activeTheme: (await setActiveTheme(env, v)) ?? null });
  }
  if (sub === '/registry/fetch' && method === 'POST') {
    const body = await asObject(req);
    const revoked = await knownRevokedIds(env);
    if (body.official === true) {
      // 官方签名目录只经统一的加载入口（验签、序号单调、过期按当下计算），不另起一条直连路径
      const state = await getOfficialRegistry(env);
      if (!state.configured) throw new HttpError(400, 'official registry is not configured', 'registry_untrusted');
      if (!state.registry) throw new HttpError(502, 'official registry is unavailable', 'registry_failed');
      return json({
        registry: { ...state.registry, entries: state.registry.entries.filter((e) => !revoked.has(e.id)).map((e) => ({ ...e, origin: 'official' as const })) },
      });
    }
    const src = registrySource(env, body);
    const reg = await fetchCuratedRegistry(env, src.url, src.keys);
    return json({ registry: { ...reg, entries: reg.entries.filter((e) => !revoked.has(e.id)).map((e) => ({ ...e, origin: 'third-party' as const })) } });
  }
  // 目录里的插件由服务端下载并核对签名与 SHA-256，再走与本地包相同的预览与安装；
  // 预览返回 bundleSha256，安装时必须原样回传并严格比对，防目录方在预览和安装之间偷换高风险包绕过风险确认卡
  // 官方签名目录（official: true）：地址与公钥只取服务端配置，经统一加载入口验签、序号单调、拒收过期目录；
  // 来源写成 official（与内置官方包同一来源归属），内置与目录之间互相升级不触发 source_conflict
  if ((sub === '/registry/preview' || sub === '/registry/install') && method === 'POST') {
    const b = await asObject(req);
    await assertNotRevoked(env, b.id);
    const isOfficial = b.official === true;
    const got = isOfficial
      ? await fetchOfficialRegistryBundle(env, b.id)
      : await (async () => {
          const src = registrySource(env, b);
          return { ...(await fetchRegistryBundle(env, src.url, src.keys, b.id)), url: src.url };
        })();
    const { bundle, entry } = got;
    await assertNotRevoked(env, entry.id);
    const source = isOfficial ? { sourceType: 'official' as const, sourceRef: got.url } : { sourceType: 'registry' as const, sourceRef: got.url };
    if (sub === '/registry/preview') return json({ ...(await previewBundle(env, bundle as PluginBundle, source)), bundleSha256: entry.bundleSha256 });
    if (typeof b.expectedBundleSha256 !== 'string' || b.expectedBundleSha256 !== entry.bundleSha256)
      throw new HttpError(409, 'registry bundle changed since preview', 'registry_changed');
    const p = await installBundle(env, { ...(bundle as PluginBundle), acceptRiskExpansion: b.acceptRiskExpansion === true }, source, {
      ...installOptions(b),
      allowReinstall: false,
    });
    return json({ plugin: await view(env, p) }, 201);
  }
  const proposal = /^\/proposals\/([0-9a-f-]{36})\/(confirm|reject)$/.exec(sub);
  if (proposal && method === 'POST') return json(proposal[2] === 'confirm' ? await confirmProposal(env, proposal[1]) : await rejectProposal(env, proposal[1]));
  const entity = /^\/entity\/([a-z]+)\/([\w-]{1,100})$/.exec(sub);
  if (entity) {
    if (method === 'GET') return json({ entities: await readEntities(env, entity[1], entity[2]) });
    if (method === 'PUT') return json({ entities: await saveEntities(env, entity[1], entity[2], (await asObject(req)).pluginEntities) });
  }
  const m = /^\/([a-z0-9][a-z0-9.-]{1,62}[a-z0-9])(?:\/(.*))?$/.exec(sub);
  if (!m) return json({ error: 'not found' }, 404);
  const [, id, tail] = m;
  // 卸载只认 DELETE /api/plugins/<id> 本身：带尾斜杠（/kv/.. 被 URL 规范化后的样子）一律 404，绝不卸载
  if (tail === undefined && method === 'DELETE') {
    await uninstallPlugin(env, id);
    return json({ ok: true });
  }
  if (tail === undefined || tail === '') return json({ error: 'not found' }, 404);
  const rest = tail;
  if (REVOKED_BLOCKED.test(rest)) await assertNotRevoked(env, id);
  if (rest === 'rollback/preview' && method === 'GET') return json(await previewRollback(env, id));
  if (rest === 'rollback' && method === 'POST') return json({ plugin: await view(env, await rollbackPlugin(env, id, await asObject(req))) });
  // 集合记录：batch 必须先于 /:collection 匹配（batch 是保留的集合名）
  if (rest === 'records/batch' && method === 'POST') return json(await batchRecords(env, id, await asSmallObject(req, BATCH_MAX_BODY_BYTES)));
  const rec = /^records\/([a-z][a-z0-9_-]{0,31})(?:\/([A-Za-z0-9_-]{1,64}))?$/.exec(rest);
  if (rec) {
    const [, collection, recordId] = rec;
    if (!recordId && method === 'GET') return json(await queryRecords(env, id, collection, recordQueryFrom(new URL(req.url).searchParams)));
    if (recordId && method === 'GET') return json({ record: await getRecord(env, id, collection, recordId) });
    if (recordId && method === 'PUT') return json(await putRecord(env, id, collection, recordId, await asSmallObject(req, 128 * 1024)));
    if (recordId && method === 'DELETE') {
      const q = new URL(req.url).searchParams;
      const ev = q.get('expectedVersion');
      return json(
        await deleteRecord(env, id, collection, recordId, {
          // 空串不能被 Number 当成 0（「此前不存在」）：按非法值拒绝
          expectedVersion: ev === null ? undefined : ev.trim() === '' ? NaN : Number(ev),
          hard: q.get('hard') === '1' || q.get('hard') === 'true',
        }),
      );
    }
  }
  if (rest === 'enabled' && method === 'PUT') {
    const b = await asObject(req);
    if (typeof b.enabled !== 'boolean') throw new HttpError(400, 'invalid enabled', 'invalid_request');
    // 已吊销的插件只能停用，不能重新启用
    if (b.enabled) await assertNotRevoked(env, id);
    return json({ plugin: await view(env, await setPluginEnabled(env, id, b.enabled)) });
  }
  if (rest === 'config' && method === 'PUT') {
    const b = await asObject(req);
    // 通用配置接口：请求里的宿主开关被丢弃，已有的原样保留（只有 /outbox/enabled 与 /mcp 能改）
    return json({ plugin: await view(env, await setPluginConfig(env, id, { config: b.config, secrets: b.secrets })) });
  }
  if (rest.startsWith('assets/') && method === 'GET') return assetResponse(req, env, id, rest.slice('assets/'.length));
  if (rest === 'kv' && method === 'GET') return json({ kv: await listKv(env, id) });
  // kv 键：路径段解码后再按白名单核对（. 与 .. 以及含 / \\ % 的一律 400），绝不让键变成路径段
  const kvm = /^kv\/(.+)$/.exec(rest);
  if (kvm && (method === 'PUT' || method === 'DELETE')) {
    let key = '';
    try {
      key = decodeURIComponent(kvm[1]);
    } catch {
      key = '';
    }
    if (!PLUGIN_KV_KEY_RE.test(key)) throw new HttpError(400, 'invalid key', 'invalid_key');
    if (method === 'PUT') await putKvValue(env, id, key, (await asObject(req)).value);
    else await deleteKvValue(env, id, key);
    return json({ ok: true });
  }
  if (rest === 'public-snapshot' && method === 'PUT') {
    const b = await asObject(req);
    return json(await putPublicSnapshot(env, id, b));
  }
  if (rest === 'proposals' && method === 'POST') return json(await createProposal(env, id, await asSmallObject(req, PROPOSAL_BODY_MAX_BYTES)), 201);
  if (rest === 'fx/sync' && method === 'POST') {
    const b = await asObject(req);
    return json(await fetchPluginFxRates(env, id, typeof b.date === 'string' ? b.date : undefined));
  }
  if (rest === 'fx/rollback' && method === 'POST') return json({ removed: await rollbackPluginFx(env, id) });
  if (rest === 'import/parse' && method === 'POST') return json(await parsePluginImport(env, id, (await asObject(req)).text));
  if (rest.startsWith('outbox')) {
    const p = await getPlugin(env, id);
    if (!p) throw new HttpError(404, 'plugin not found', 'not_found');
    if (rest === 'outbox' && method === 'GET') return json(await viewOutbox(env, p));
    if (rest === 'outbox' && method === 'DELETE') return json({ removed: await clearOutbox(env, id) });
    if (rest === 'outbox/retry' && method === 'POST') return json({ retried: await retryOutbox(env, id) });
    if (rest === 'outbox/enabled' && method === 'PUT') {
      const b = await asObject(req);
      if (typeof b.enabled !== 'boolean') throw new HttpError(400, 'invalid enabled', 'invalid_request');
      if (b.enabled && !p.manifest.contributes.remote?.outbox) throw new HttpError(409, 'plugin does not provide outbox', 'hook_unavailable');
      if (b.enabled) await assertNotRevoked(env, id);
      const { outboxEnabled: _prev, ...rest } = p.userConfig;
      const updated = await setPluginConfig(env, id, { config: b.enabled ? { ...rest, outboxEnabled: true } : rest }, { hostKeys: true });
      // 关闭投递时清掉尚未发出的待投递快照，防止日后重新打开时把旧数据发出去
      if (!b.enabled) await env.DB.prepare("DELETE FROM plugin_outbox WHERE plugin_id = ?1 AND status = 'pending'").bind(id).run();
      return json({ plugin: await view(env, updated) });
    }
  }
  // MCP 只读授权：两个开关都只存在用户配置里，缺省关闭；只有声明了 mcpReadable 集合的插件能打开，写令牌放行以只读授权为前提
  if (rest === 'mcp' && method === 'PUT') {
    const p = await getPlugin(env, id);
    if (!p) throw new HttpError(404, 'plugin not found', 'not_found');
    const b = await asObject(req);
    if (typeof b.readEnabled !== 'boolean' || (b.allowWriteToken !== undefined && typeof b.allowWriteToken !== 'boolean'))
      throw new HttpError(400, 'invalid mcp settings', 'invalid_request');
    if (b.readEnabled && !p.manifest.contributes.collections?.some((c) => c.mcpReadable))
      throw new HttpError(409, 'plugin has no MCP-readable collections', 'hook_unavailable');
    if (b.readEnabled) await assertNotRevoked(env, id);
    const { mcpReadEnabled: _r, mcpAllowWriteToken: _w, ...rest } = p.userConfig;
    const allowWrite = b.readEnabled && (b.allowWriteToken ?? p.userConfig.mcpAllowWriteToken === true) === true;
    const config = { ...rest, ...(b.readEnabled ? { mcpReadEnabled: true } : {}), ...(allowWrite ? { mcpAllowWriteToken: true } : {}) };
    return json({ plugin: await view(env, await setPluginConfig(env, id, { config }, { hostKeys: true })) });
  }
  if (rest === 'webhook/test' && method === 'POST') {
    const b = await asObject(req);
    const p = await getPlugin(env, id);
    if (!p) throw new HttpError(404, 'plugin not found', 'not_found');
    const tpl = typeof b.webhookId === 'string' ? b.webhookId : p.manifest.contributes.webhooks?.[0]?.id;
    const [channel] = await pluginChannels(env, `plugin:${id}:${tpl}`);
    if (!channel) return json({ sent: false, reason: t('notify.send.noChannel') });
    const today = todayIn((await getSettings(env)).timezone);
    const digest: Digest = {
      key: `test:${today}`,
      kind: 'test',
      subject: t('notify.test.sampleSubject'),
      intro: t('notify.test.sampleIntro'),
      sections: [],
      date: today,
    };
    try {
      await channel.send(digest);
      return json({ sent: true });
    } catch (e) {
      return json({ sent: false, reason: e instanceof Error ? e.message : String(e) });
    }
  }
  return json({ error: 'not found' }, 404);
}
