// 图片中转：供导出画布同源加载、以及把粘贴的在线图标拉取一次后转存本地。
// 只允许公网 https 地址（每一跳都由 fetchPublic 检查），限制体积与耗时，补齐防脚本执行响应头。
import { edgeCache } from './http.ts';
import { fetchPublic } from './url-guard.ts';

/** 单张在线图片上限：覆盖常见高分 PNG/SVG 图标，同时避免 Worker 内存被大图撑爆 */
export const IMG_MAX_BYTES = 4 * 1024 * 1024;
/** 抓取与读流的合计超时时间（毫秒） */
export const IMG_TIMEOUT_MS = 10_000;

const ALLOWED_IMAGE_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/avif',
  'image/svg+xml',
  'image/x-icon',
  'image/vnd.microsoft.icon',
  'image/bmp',
  'image/apng',
]);

const GENERIC_BINARY_TYPES = new Set(['', 'application/octet-stream', 'binary/octet-stream']);

const IMG_SECURITY_HEADERS = {
  'cache-control': 'private, max-age=86400',
  'x-content-type-options': 'nosniff',
  // 与 worker/files.ts 一致：放行内联样式让带 <style> 的 SVG 品牌标正常显色，脚本与外部子资源仍完全禁止
  'content-security-policy': "sandbox; default-src 'none'; style-src 'unsafe-inline'",
} as const;

const bad = (msg: string, status: number) => Response.json({ error: msg }, { status, headers: { 'cache-control': 'no-store' } });

function normalizeMime(raw: string | null): string {
  const base = (raw ?? '').split(';')[0].trim().toLowerCase();
  return base === 'image/jpg' ? 'image/jpeg' : base;
}

/** 根据响应头或文件魔数识别支持的图片 MIME；对非图片内容返回 undefined */
export function sniffImageType(headerType: string | null, bytes: Uint8Array): string | undefined {
  const mime = normalizeMime(headerType);
  if (ALLOWED_IMAGE_TYPES.has(mime)) return mime;
  if (!GENERIC_BINARY_TYPES.has(mime) || bytes.byteLength < 4) return undefined;
  // PNG
  if (
    bytes.byteLength >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }
  // JPEG
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  // WebP: RIFF....WEBP
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  // AVIF: ....ftypavif / ....ftypavis / mif1+avif brand
  if (bytes.byteLength >= 12 && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
    const boxLen = Math.min(bytes.byteLength, (bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3]);
    const brand = String.fromCharCode(...bytes.subarray(8, Math.max(12, Math.min(boxLen, 64))));
    if (brand.includes('avif') || brand.includes('avis')) return 'image/avif';
  }
  // GIF87a / GIF89a
  if (
    bytes.byteLength >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return 'image/gif';
  }
  // ICO
  if (bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0x01 && bytes[3] === 0x00) return 'image/x-icon';
  // BMP
  if (bytes[0] === 0x42 && bytes[1] === 0x4d) return 'image/bmp';
  // SVG（看前 2048 字节，跳过 BOM、空白、XML 声明、许可证注释与 DOCTYPE）
  const head = new TextDecoder('utf-8', { fatal: false })
    .decode(bytes.subarray(0, 2048))
    .replace(/^\uFEFF/, '')
    .trimStart();
  if (/^(?:<\?xml[\s\S]*?\?>\s*)?(?:<!--[\s\S]*?-->\s*)*(?:<!DOCTYPE\s+svg[^>]*>\s*)?<svg(?=[\s>])/i.test(head)) return 'image/svg+xml';
  return undefined;
}

export async function raceDeadline<T>(promise: Promise<T>, deadline: number): Promise<{ timedOut: true } | { timedOut: false; value: T }> {
  const left = deadline - Date.now();
  if (left <= 0) return { timedOut: true };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<{ timedOut: true }>((resolve) => {
    timer = setTimeout(() => resolve({ timedOut: true }), left);
  });
  try {
    return await Promise.race([promise.then((value) => ({ timedOut: false as const, value })), timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function readBounded(
  res: Response,
  maxBytes: number,
  deadline: number,
): Promise<{ status: 'ok'; bytes: Uint8Array<ArrayBuffer> } | { status: 'tooLarge' } | { status: 'timedOut' }> {
  const reader = res.body?.getReader();
  if (!reader) {
    const ab = await raceDeadline(res.arrayBuffer(), deadline);
    if (ab.timedOut) return { status: 'timedOut' };
    if (ab.value.byteLength > maxBytes) return { status: 'tooLarge' };
    return { status: 'ok', bytes: new Uint8Array(ab.value) };
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const next = await raceDeadline(reader.read(), deadline);
      if (next.timedOut) {
        void reader.cancel().catch(() => {});
        return { status: 'timedOut' };
      }
      const { done, value } = next.value;
      if (done) break;
      if (!value || !value.byteLength) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        void reader.cancel().catch(() => {});
        return { status: 'tooLarge' };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return { status: 'ok', bytes: out };
}

/** 代理抓取一张公网 https 图片，限制体积与耗时并附带隔离安全响应头 */
export async function proxyImage(rawUrl: string, opts: { maxBytes?: number; timeoutMs?: number; signal?: AbortSignal } = {}): Promise<Response> {
  const maxBytes = opts.maxBytes ?? IMG_MAX_BYTES;
  const timeoutMs = opts.timeoutMs ?? IMG_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  const ac = typeof AbortController === 'function' ? new AbortController() : undefined;
  const onCallerAbort = () => ac?.abort();
  if (opts.signal?.aborted) ac?.abort();
  else opts.signal?.addEventListener('abort', onCallerAbort, { once: true });
  try {
    let res: Response | undefined;
    try {
      const pending = fetchPublic(rawUrl, {
        ...edgeCache(86400, true),
        headers: { accept: 'image/webp,image/png,image/jpeg,image/svg+xml,image/*;q=0.8' },
        ...(ac ? { signal: ac.signal } : {}),
      });
      const fetched = await raceDeadline(pending, deadline);
      if (fetched.timedOut) {
        ac?.abort();
        void pending.then((late) => late?.body?.cancel().catch(() => {})).catch(() => {});
        return bad('fetch timeout', 502);
      }
      res = fetched.value;
    } catch {
      return bad('fetch failed', 502);
    }
    if (!res) return bad('bad url', 400);
    const rawType = res.headers.get('content-type');
    const normType = normalizeMime(rawType);
    if (!res.ok || (!ALLOWED_IMAGE_TYPES.has(normType) && !GENERIC_BINARY_TYPES.has(normType))) {
      void res.body?.cancel().catch(() => {});
      return bad('not an image', 502);
    }
    const headerLen = Number(res.headers.get('content-length') ?? '0');
    if (Number.isFinite(headerLen) && headerLen > maxBytes) {
      void res.body?.cancel().catch(() => {});
      ac?.abort();
      return bad('too large', 413);
    }
    let read: Awaited<ReturnType<typeof readBounded>>;
    try {
      read = await readBounded(res, maxBytes, deadline);
    } catch {
      return bad('fetch failed', 502);
    }
    if (read.status === 'timedOut') {
      ac?.abort();
      return bad('fetch timeout', 502);
    }
    if (read.status === 'tooLarge') {
      ac?.abort();
      return bad('too large', 413);
    }
    if (!read.bytes.byteLength) return bad('not an image', 502);
    const contentType = sniffImageType(rawType, read.bytes);
    if (!contentType) return bad('not an image', 502);
    return new Response(read.bytes, {
      headers: {
        'content-type': contentType,
        ...IMG_SECURITY_HEADERS,
      },
    });
  } finally {
    opts.signal?.removeEventListener('abort', onCallerAbort);
  }
}
