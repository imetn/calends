// 插件接口：全部在 /api/plugins/* 下（天然绕开 Service Worker 的页面缓存，兼容部署前缀与旧域名）。
// 登录前只开放两个：计算沙箱的引导页（不含任何账本数据）与公开页插件快照（只在开了公开页时，且只回复核过的静态卡片）。
// 其余都在 worker/index.ts 的登录、同源与写守卫之后进入 pluginRoutes，响应带 x-calends-plugin-rev。
import { t } from '../../shared/i18n.ts';
import { todayIn } from '../../shared/billing.ts';
import type { Env } from '../env.ts';
import { HttpError, readJson } from '../http.ts';
import type { Digest } from '../notify.ts';
import { sandboxBootCsp, sandboxPageCsp } from '../security-headers.ts';
import { getSettings } from '../store.ts';
import { officialBundle, officialCatalog } from './catalog.ts';
import { clearOutbox, retryOutbox, viewOutbox } from './outbox.ts';
import { confirmProposal, createProposal, rejectProposal } from './proposals.ts';
import { putPublicSnapshot, readPublicPlugins } from './public.ts';
import { fetchCuratedRegistry, fetchRegistryBundle, registrySource } from './registry.ts';
import { BATCH_MAX_BODY_BYTES, batchRecords, deleteRecord, getRecord, putRecord, queryRecords, recordQueryFrom } from './records.ts';
import { fetchPluginFxRates, parsePluginImport, rollbackPluginFx } from './remote.ts';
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
 * 计算沙箱引导页：宿主自写的极简页面，放进 sandbox="allow-scripts" 的 iframe（不透明来源）。
 * 只认父窗口发来的 run / abort：用 blob: 地址起一个 Web Worker 跑插件源码，500 ms 由父窗口计时，超时发 abort 立即 terminate。
 * Worker 继承本页 connect-src 'none'，再把联网入口删掉；拿不到 DOM、Cookie 与同源缓存。
 */
const BOOT_SCRIPT = `(() => {
  'use strict';
  const MAX_REPLY = 65536;
  const PRELUDE = "'use strict';const __cards=Object.create(null);" +
    "for(const k of ['fetch','XMLHttpRequest','WebSocket','EventSource','importScripts','indexedDB','caches','BroadcastChannel']){try{Object.defineProperty(self,k,{value:undefined,configurable:false})}catch(e){}}" +
    "self.calends=Object.freeze({card(id,fn){if(typeof id==='string'&&typeof fn==='function')__cards[id]=fn;}});" +
    "self.onmessage=async(e)=>{const m=e.data||{};try{const fn=__cards[m.cardId];if(!fn)throw new Error('unknown card');const out=await fn(m.input);const raw=JSON.stringify(out===undefined?null:out);if(raw.length>65536)throw new Error('output too large');postMessage({callId:m.callId,ok:true,raw});}catch(err){postMessage({callId:m.callId,ok:false,error:String(err&&err.message||err).slice(0,200)});}};\\n";
  const runs = new Map();
  const reply = (msg) => parent.postMessage(msg, '*');
  const cleanup = (callId) => {
    const entry = runs.get(callId);
    if (!entry) return;
    runs.delete(callId);
    try { entry.worker.terminate(); } catch {}
    try { URL.revokeObjectURL(entry.url); } catch {}
  };
  addEventListener('message', (ev) => {
    if (ev.source !== parent) return;
    const m = ev.data;
    if (!m || typeof m !== 'object' || typeof m.callId !== 'string' || typeof m.nonce !== 'string') return;
    if (m.type === 'abort') {
      cleanup(m.callId);
      return;
    }
    if (m.type !== 'run' || typeof m.source !== 'string') return;
    cleanup(m.callId);
    const callId = m.callId;
    const nonce = m.nonce;
    try {
      const url = URL.createObjectURL(new Blob([PRELUDE, m.source], { type: 'text/javascript' }));
      const worker = new Worker(url);
      runs.set(callId, { worker, url });
      worker.onerror = (e) => {
        e.preventDefault();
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
  reply({ type: 'ready' });
})();`;

export const SANDBOX_BOOT_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>sandbox</title></head><body><script>${BOOT_SCRIPT}</script></body></html>`;

/**
 * 独立插件页（nav.page）的引导页：同样是 sandbox="allow-scripts" 的不透明来源。只认父窗口的第一条 init：
 * 带来宿主核对过 SHA-256 的页面源码（html 或 js）与上下文。先装好冻结的 window.calends 桥，再把 HTML 里的样式与内联脚本
 * 逐个插入执行（外链脚本、样式表与 <base> 一律丢弃，CSP 也不放行）。桥上每个调用都发给父窗口，由宿主按插件授权处理；
 * ⌘K 与 Esc 转给父窗口，键盘焦点在插件页里时快捷键照常可用。
 */
const PAGE_BOOT_SCRIPT = `(() => {
  'use strict';
  const MAX_CALL = 65536;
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
  let context = null;
  const bridge = Object.freeze({
    getContext: () => Promise.resolve(context),
    getData: () => call('getData'),
    kvGet: (key) => call('kvGet', { key: String(key) }),
    kvSet: (key, value) => call('kvSet', { key: String(key), value }),
    propose: (action, args) => call('propose', { action: String(action), args }),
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
      context = Object.freeze(m.context && typeof m.context === 'object' ? JSON.parse(JSON.stringify(m.context)) : {});
      try { mount(m.entry); send({ type: 'mounted', nonce }); } catch { send({ type: 'error', nonce }); }
      return;
    }
    if (m.nonce !== nonce || m.type !== 'reply' || typeof m.callId !== 'string') return;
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
    return json({ rev, plugins: await Promise.all(plugins.map((p) => pluginView(env, p))), activeTheme: (await getActiveTheme(env)) ?? null }, 200, rev);
  }
  if (sub === '/rev' && method === 'GET') return json({ rev: await getPluginRev(env) });
  if (sub === '/preview' && method === 'POST') return json(await previewBundle(env, (await asObject(req)) as unknown as PluginBundle, { sourceType: 'local' }));
  if (sub === '/install' && method === 'POST') {
    // 直接安装一律算本地包：请求体里的 sourceType / sourceRef 不采信
    const b = await asObject(req);
    const p = await installBundle(env, b as unknown as PluginBundle, { sourceType: 'local' }, installOptions(b));
    return json({ plugin: await pluginView(env, p) }, 201);
  }
  if (sub === '/catalog' && method === 'GET') {
    return json({ official: officialCatalog(), registryConfigured: !!(env.PLUGIN_REGISTRY_URL && env.PLUGIN_REGISTRY_PUBLIC_KEY) });
  }
  const official = /^\/catalog\/([a-z0-9][a-z0-9.-]{1,62}[a-z0-9])\/(preview|install)$/.exec(sub);
  if (official && method === 'POST') {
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
    return json({ plugin: await pluginView(env, p) }, 201);
  }
  if (sub === '/active-theme' && method === 'PUT') {
    const b = await asObject(req);
    const v = b.pluginId === null || b.pluginId === undefined ? null : { pluginId: String(b.pluginId), themeId: String(b.themeId ?? '') };
    return json({ activeTheme: (await setActiveTheme(env, v)) ?? null });
  }
  if (sub === '/registry/fetch' && method === 'POST') {
    const src = registrySource(env, await asObject(req));
    const reg = await fetchCuratedRegistry(env, src.url, src.keys);
    return json({ registry: { ...reg, entries: reg.entries.map((e) => ({ ...e, origin: 'third-party' as const })) } });
  }
  // 目录里的插件由服务端下载并核对签名与 SHA-256，再走与本地包相同的预览与安装；
  // 预览返回 bundleSha256，安装时必须原样回传并严格比对，防目录方在预览和安装之间偷换高风险包绕过风险确认卡
  if ((sub === '/registry/preview' || sub === '/registry/install') && method === 'POST') {
    const b = await asObject(req);
    const src = registrySource(env, b);
    const { bundle, entry } = await fetchRegistryBundle(env, src.url, src.keys, b.id);
    if (sub === '/registry/preview')
      return json({ ...(await previewBundle(env, bundle as PluginBundle, { sourceType: 'registry', sourceRef: src.url })), bundleSha256: entry.bundleSha256 });
    if (typeof b.expectedBundleSha256 !== 'string' || b.expectedBundleSha256 !== entry.bundleSha256)
      throw new HttpError(409, 'registry bundle changed since preview', 'registry_changed');
    const p = await installBundle(
      env,
      { ...(bundle as PluginBundle), acceptRiskExpansion: b.acceptRiskExpansion === true },
      { sourceType: 'registry', sourceRef: src.url },
      { ...installOptions(b), allowReinstall: false },
    );
    return json({ plugin: await pluginView(env, p) }, 201);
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
  const [, id, rest = ''] = m;
  if (rest === '' && method === 'DELETE') {
    await uninstallPlugin(env, id);
    return json({ ok: true });
  }
  if (rest === 'rollback/preview' && method === 'GET') return json(await previewRollback(env, id));
  if (rest === 'rollback' && method === 'POST') return json({ plugin: await pluginView(env, await rollbackPlugin(env, id, await asObject(req))) });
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
    return json({ plugin: await pluginView(env, await setPluginEnabled(env, id, b.enabled)) });
  }
  if (rest === 'config' && method === 'PUT') {
    const b = await asObject(req);
    return json({ plugin: await pluginView(env, await setPluginConfig(env, id, { config: b.config, secrets: b.secrets })) });
  }
  if (rest.startsWith('assets/') && method === 'GET') return assetResponse(req, env, id, rest.slice('assets/'.length));
  if (rest === 'kv' && method === 'GET') return json({ kv: await listKv(env, id) });
  const kv = /^kv\/([A-Za-z0-9_.:-]{1,128})$/.exec(rest);
  if (kv && method === 'PUT') {
    await putKvValue(env, id, kv[1], (await asObject(req)).value);
    return json({ ok: true });
  }
  if (kv && method === 'DELETE') {
    await deleteKvValue(env, id, kv[1]);
    return json({ ok: true });
  }
  if (rest === 'public-snapshot' && method === 'PUT') {
    const b = await asObject(req);
    return json(await putPublicSnapshot(env, id, b));
  }
  if (rest === 'proposals' && method === 'POST') return json(await createProposal(env, id, await asObject(req)), 201);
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
      const { outboxEnabled: _prev, ...rest } = p.userConfig;
      const updated = await setPluginConfig(env, id, { config: b.enabled ? { ...rest, outboxEnabled: true } : rest });
      // 关闭投递时清掉尚未发出的待投递快照，防止日后重新打开时把旧数据发出去
      if (!b.enabled) await env.DB.prepare("DELETE FROM plugin_outbox WHERE plugin_id = ?1 AND status = 'pending'").bind(id).run();
      return json({ plugin: await pluginView(env, updated) });
    }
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
