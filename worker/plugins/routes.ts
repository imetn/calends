// 插件接口：全部在 /api/plugins/* 下（天然绕开 Service Worker 的页面缓存，兼容部署前缀与旧域名）。
// 登录前只开放两个：计算沙箱的引导页（不含任何账本数据）与公开页插件快照（只在开了公开页时，且只回复核过的静态卡片）。
// 其余都在 worker/index.ts 的登录、同源与写守卫之后进入 pluginRoutes，响应带 x-calends-plugin-rev。
import { t } from '../../shared/i18n.ts';
import { todayIn } from '../../shared/billing.ts';
import type { Env } from '../env.ts';
import { HttpError, readJson } from '../http.ts';
import type { Digest } from '../notify.ts';
import { sandboxBootCsp } from '../security-headers.ts';
import { getSettings } from '../store.ts';
import { putPublicSnapshot, readPublicPlugins } from './public.ts';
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
  putKvValue,
  readEntities,
  saveEntities,
  setActiveTheme,
  setPluginConfig,
  setPluginEnabled,
  uninstallPlugin,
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

/** 登录前的插件接口：引导页与公开快照；其他路径返回 undefined 交给后面的登录检查 */
export async function pluginPreAuth(req: Request, env: Env, path: string, dev: boolean): Promise<Response | undefined> {
  if (req.method !== 'GET') return undefined;
  if (path === `${PREFIX}/sandbox-boot`) {
    // 不带 Cross-Origin-Resource-Policy：不透明来源的 iframe 要能加载它
    return new Response(SANDBOX_BOOT_HTML, {
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': sandboxBootCsp(),
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
        'cache-control': 'no-store',
      },
    });
  }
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

/** 带结构化字段的错误（字段错误、清单问题、新增权限）原样回给界面 */
function errorResponse(e: HttpError): Response {
  const extra = e as HttpError & { issues?: unknown; fieldErrors?: unknown; added?: unknown };
  return json(
    {
      error: e.message,
      code: e.code,
      ...(extra.issues ? { issues: extra.issues } : {}),
      ...(extra.fieldErrors ? { fieldErrors: extra.fieldErrors } : {}),
      ...(extra.added ? { added: extra.added } : {}),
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
  if (sub === '/preview' && method === 'POST') return json(await previewBundle(env, (await asObject(req)) as unknown as PluginBundle));
  if (sub === '/install' && method === 'POST') {
    const p = await installBundle(env, (await asObject(req)) as unknown as PluginBundle);
    return json({ plugin: await pluginView(env, p) }, 201);
  }
  if (sub === '/active-theme' && method === 'PUT') {
    const b = await asObject(req);
    const v = b.pluginId === null || b.pluginId === undefined ? null : { pluginId: String(b.pluginId), themeId: String(b.themeId ?? '') };
    return json({ activeTheme: (await setActiveTheme(env, v)) ?? null });
  }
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
