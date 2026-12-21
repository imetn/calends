// 容器对外的 HTTP 层：把 Node 请求转成 Worker 的 Request，把 Response 写回去，并补上 Cloudflare 平台在 Worker 之外做的事。
// - 访客 IP（见 client-ip.mjs）写进 CF-Connecting-IP，客户端自带的同名头作废，避免伪造 IP 绕过登录限速。
// - 文本响应按 Accept-Encoding 压缩；请求体设上限，超大请求不能把进程内存撑爆。
import { createServer } from 'node:http';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { clientIp } from './client-ip.mjs';

/** 备份、导入和助手对话是 Worker 先鉴权、后读请求体，才放得开；各档上限见下 */
export const maxBodyFor = (pathname) => {
  // 恢复要在堆里解析整份账本：实测 192MB 堆下 20MB 能完成、29MB 会崩，超限宁可 413
  // 助手对话可带 8 张压缩后的图片，单条就可能超过 4MB
  if (/\/api\/(backup|import|(sync\/v1\/)?assistant\/chat)$/.test(pathname)) return 20 * 1024 * 1024;
  // 登录与 OAuth 未鉴权端点先读请求体，放小才挡得住并发大包
  if (/\/api\/(login$|auth\/)|\/oauth\/(register|token|revoke)$/.test(pathname)) return 64 * 1024;
  // 文件上传（含打包收款一图多绑）、恢复时补回内容、MCP 的一次性上传链接：单个文件上限 10 MB，留一点余量
  if (pathname.endsWith('/api/sync/v1/files')) return 11 * 1024 * 1024;
  if (/\/api\/files(\/bundle-receipt|\/blob\/[a-f0-9]{64}|\/in\/[\w-]+)?$/.test(pathname)) return 11 * 1024 * 1024;
  // MCP 上传文件时内容按 base64 放进 JSON：10 MB 文件约 13.4 MB
  if (pathname.endsWith('/mcp')) return 15 * 1024 * 1024;
  return 4 * 1024 * 1024;
};
const COMPRESSIBLE = /^(text\/(?!event-stream)|application\/(json|javascript|manifest\+json|xml)|image\/svg\+xml)/i;

/** 请求目标（/path?q 或绝对形式 http://host/path）加 Host 头得到完整地址；以 // 开头的仍当作路径，而不是另一个主机 */
export function requestUrl(req) {
  const raw = String(req.url || '/');
  const { pathname, search } = new URL(raw.startsWith('/') ? `http://front.invalid${raw}` : raw);
  return new URL(`http://${req.headers.host || 'localhost'}${pathname}${search}`);
}

function limitBody(limit) {
  let seen = 0;
  return new Transform({
    transform(chunk, _encoding, done) {
      seen += chunk.length;
      done(seen > limit ? new Error('request body too large') : null, chunk);
    },
  });
}

/** Worker 没读完请求体就响应时接着读掉，连接才能复用，对方也来得及收到响应；最多再读 limit，超过就断开 */
function drain(req, limiter, limit) {
  req.unpipe(limiter);
  limiter.destroy();
  let left = limit;
  req.on('data', (chunk) => {
    left -= chunk.length;
    if (left < 0) req.destroy();
  });
  req.resume();
}

function toRequest(req, res, url, trust, limit) {
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (k === 'cf-connecting-ip') continue;
    for (const item of Array.isArray(v) ? v : [v]) headers.append(k, item);
  }
  const ip = clientIp(req, trust);
  if (ip) headers.set('cf-connecting-ip', ip);
  // 对方断开时通知 Worker：助手停止继续调用模型，实时提醒的 SSE 订阅立即清理
  const aborter = new AbortController();
  res.once('close', () => {
    if (!res.writableFinished) aborter.abort();
  });
  const init = { method: req.method, headers, signal: aborter.signal };
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    const limiter = limitBody(limit);
    // 上传中途断开要让读取方报错，否则 Worker 会一直等下去；截断的请求体也绝不能当成完整数据
    req.once('close', () => {
      if (!req.complete) limiter.destroy(new Error('request aborted'));
    });
    res.once('finish', () => {
      if (!req.readableEnded) drain(req, limiter, limit);
    });
    init.body = Readable.toWeb(req.pipe(limiter));
    init.duplex = 'half';
  }
  return new Request(url, init);
}

const plain = (res, status, text) => res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' }).end(text);
const healthJson = (res, ok, version) =>
  res
    .writeHead(ok ? 200 : 503, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    .end(JSON.stringify(version ? { ok, version } : { ok }));

async function writeResponse(req, res, response) {
  const headers = new Headers(response.headers);
  const compress =
    response.body &&
    req.method !== 'HEAD' &&
    /\bgzip\b/i.test(String(req.headers['accept-encoding'] ?? '')) &&
    COMPRESSIBLE.test(headers.get('content-type') ?? '') &&
    !headers.has('content-encoding') &&
    !/no-transform/i.test(headers.get('cache-control') ?? '');
  if (compress) {
    headers.delete('content-length');
    headers.set('content-encoding', 'gzip');
    headers.append('vary', 'accept-encoding');
  }
  const cookies = headers.getSetCookie();
  headers.delete('set-cookie');
  res.writeHead(response.status, [...headers.entries(), ...cookies.map((c) => ['set-cookie', c])]);
  if (!response.body) return res.end();
  const source = Readable.fromWeb(response.body);
  await (compress ? pipeline(source, createGzip({ level: 6 }), res) : pipeline(source, res));
}

/** handle 是 Worker 的 fetch；healthy 只在进程内查一次数据库，健康检查因此不经过 Worker */
export function createFront({ handle, healthy, version = '', isStopping = () => false, trust = null, maxBody = maxBodyFor }) {
  return createServer(async (req, res) => {
    if (req.url === '/healthz') {
      let ok = false;
      try {
        ok = healthy();
      } catch (e) {
        console.error('[calends] health check failed:', e);
      }
      return healthJson(res, ok, version);
    }
    if (isStopping() && req.method !== 'GET' && req.method !== 'HEAD') {
      return res
        .writeHead(503, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'retry-after': '5' })
        .end(JSON.stringify({ error: 'restarting' }));
    }
    let request;
    try {
      const url = requestUrl(req);
      const limit = maxBody(url.pathname);
      // 手机文件由 Worker 先校验同步令牌，再按声明或已读字节数返回本地化的 file_too_large。
      const syncUpload = req.method === 'POST' && url.pathname.endsWith('/api/sync/v1/files');
      if (!syncUpload && Number(req.headers['content-length']) > limit) return plain(res, 413, 'payload too large');
      request = toRequest(req, res, url, trust, limit);
    } catch {
      return plain(res, 400, 'bad request');
    }
    try {
      await writeResponse(req, res, await handle(request));
    } catch (e) {
      // 客户端中途断开是常态，不算错误
      if (e?.code === 'ERR_STREAM_PREMATURE_CLOSE' || res.destroyed) return;
      console.error('[calends] request failed:', e);
      if (res.headersSent) res.destroy();
      else plain(res, 500, 'server error');
    }
  });
}
