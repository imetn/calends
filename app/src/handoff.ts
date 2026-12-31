import { AVATAR_INPUT_MAX_BYTES, avatarCrop, prepareAvatarThumbnail } from '../../shared/avatar.ts';
import type { AssistantConfigView } from '../../shared/deepseek.ts';
import { t } from '../../shared/i18n.ts';
import { ICON_UPLOAD_SIZE, iconFit, iconInput, isDataIcon } from '../../shared/icon.ts';
import type { Subscription } from '../../shared/types.ts';
// 从别的页面（新建订阅表单）把文字、图片交给 AI 助手：先存进 sessionStorage，助手页打开时取走
import { HANDOFF_KEY } from './auth.ts';
import { loadPdfJs } from './pdf.ts';
import { go } from './router.ts';

const KEY = HANDOFF_KEY;

// Only the exact draft handed to the editor can complete its proposal. Never persist the callback on a subscription.
export const onDraftCreated = new WeakMap<Subscription, (saved: Subscription) => void>();

export interface HandoffReturn {
  /** 离开新建订阅弹窗前所在路由，返回时先切回原页面再重开表单 */
  route: string;
  /** 离开前的表单快照（保留合租/代付模板和刚填的字段） */
  draft: Subscription;
}

export interface HandoffPayload {
  text: string;
  images: string[];
  returnTo?: HandoffReturn;
}

let assistantConfigured: boolean | null = null;
let assistantConfiguredInflight: Promise<boolean | null> | null = null;

export function cachedAssistantConfigured(): boolean | null {
  return assistantConfigured;
}

export function setAssistantConfigured(v: boolean | null) {
  assistantConfigured = v;
}

export function loadAssistantConfigured(fetcher: () => Promise<AssistantConfigView>): Promise<boolean | null> {
  if (assistantConfigured !== null) return Promise.resolve(assistantConfigured);
  if (!assistantConfiguredInflight) {
    assistantConfiguredInflight = fetcher()
      .then((c) => {
        assistantConfigured = !!c?.configured;
        return assistantConfigured;
      })
      .catch(() => null)
      .finally(() => {
        assistantConfiguredInflight = null;
      });
  }
  return assistantConfiguredInflight;
}

/** 压缩成长边不超过 1600px 的 JPEG（data URL）：截图够清晰，请求体也不大 */
export async function compressImage(file: Blob): Promise<string> {
  const bmp = await createImageBitmap(file);
  const k = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(bmp.width * k));
  c.height = Math.max(1, Math.round(bmp.height * k));
  const g = c.getContext('2d')!;
  g.fillStyle = '#fff';
  g.fillRect(0, 0, c.width, c.height);
  g.drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close();
  return c.toDataURL('image/jpeg', 0.86);
}

/** 将 PDF 账单/收据的前几页按需渲染为清晰 JPEG data URL，供视觉模型直接识别 */
export async function renderPdfToImages(file: Blob, maxPages = 2): Promise<{ images: string[]; pages: number }> {
  const { pdfjs, options } = await loadPdfJs();
  const task = pdfjs.getDocument({ ...options, data: new Uint8Array(await file.arrayBuffer()) });
  try {
    const doc = await task.promise;
    const take = Math.min(doc.numPages, Math.max(1, maxPages));
    const images: string[] = [];
    for (let i = 1; i <= take; i++) {
      const page = await doc.getPage(i);
      const unit = page.getViewport({ scale: 1 });
      const scale = Math.min(2, 1600 / Math.max(unit.width, unit.height));
      const viewport = page.getViewport({ scale });
      const canvas = document.createElement('canvas');
      canvas.width = Math.ceil(viewport.width);
      canvas.height = Math.ceil(viewport.height);
      const ctx = canvas.getContext('2d')!;
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvas, viewport }).promise;
      images.push(canvas.toDataURL('image/jpeg', 0.86));
    }
    return { images, pages: doc.numPages };
  } finally {
    void task.destroy();
  }
}

export function handoff(text: string, images: string[] = [], returnTo?: HandoffReturn) {
  const payload: HandoffPayload = { text, images, ...(returnTo ? { returnTo } : {}) };
  try {
    sessionStorage.setItem(KEY, JSON.stringify(payload));
  } catch {
    /* 存不下（图片太大）就只带文字与返回信息 */
    try {
      sessionStorage.setItem(KEY, JSON.stringify({ ...payload, images: [] }));
    } catch {
      /* 隐私模式：直接跳过去 */
    }
  }
  go('assistant');
}

export function takeHandoff(): HandoffPayload | null {
  try {
    const raw = sessionStorage.getItem(KEY);
    if (!raw) return null;
    sessionStorage.removeItem(KEY);
    const parsed = JSON.parse(raw) as Partial<HandoffPayload> | null;
    if (!parsed || typeof parsed !== 'object') return null;
    const ret = parsed.returnTo;
    const returnTo = ret && typeof ret.route === 'string' && ret.draft && typeof ret.draft === 'object' ? { route: ret.route, draft: ret.draft } : undefined;
    return {
      text: typeof parsed.text === 'string' ? parsed.text : '',
      images: Array.isArray(parsed.images) ? parsed.images.filter((x): x is string => typeof x === 'string') : [],
      ...(returnTo ? { returnTo } : {}),
    };
  } catch {
    return null;
  }
}

const LOCAL_ICON_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const REMOTE_ICON_TYPES = new Set([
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
const UPSCALE_ICON_TYPES = new Set(['image/svg+xml', 'image/x-icon', 'image/vnd.microsoft.icon']);
const IMG_ELEMENT_ONLY_TYPES = new Set(['image/svg+xml', 'image/x-icon', 'image/vnd.microsoft.icon']);

export function normalizeImageMime(raw: string): string {
  const mime = raw.split(';')[0].trim().toLowerCase();
  return mime === 'image/jpg' ? 'image/jpeg' : mime;
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => (typeof reader.result === 'string' ? resolve(reader.result) : reject(new Error('read failed')));
    reader.onerror = () => reject(reader.error ?? new Error('read failed'));
    reader.readAsDataURL(blob);
  });
}

function loadHtmlImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error('decode failed'));
    el.src = src;
  });
}

/** 计算归一化像素尺寸（把任意正数 viewBox 映射到 maxEdge，兼顾小数与超大坐标系） */
function normalizedSvgPixels(svgTag: string, maxEdge = 256): { width: number; height: number } {
  const m = /viewBox\s*=\s*["']\s*[\d.eE+-]+[\s,]+[\d.eE+-]+[\s,]+([\d.eE+-]+)[\s,]+([\d.eE+-]+)\s*["']/i.exec(svgTag);
  const w = m ? Number(m[1]) : 0;
  const h = m ? Number(m[2]) : 0;
  if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
    const k = maxEdge / Math.max(w, h);
    return { width: Math.max(1, Math.round(w * k)), height: Math.max(1, Math.round(h * k)) };
  }
  return { width: maxEdge, height: maxEdge };
}

/** 给缺省或百分比宽高的 <svg> 补写显式像素 width/height，避免 Firefox/Safari 在 drawImage 时画出全透明空图 */
async function patchSvgDimensions(file: Blob): Promise<string | undefined> {
  const text = await file.text();
  const openTag = /<svg\b[^>]*>/i.exec(text);
  if (!openTag) return undefined;
  const { width, height } = normalizedSvgPixels(openTag[0]);
  const cleaned = openTag[0].replace(/\s+(?:width|height)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  const patched = `${text.slice(0, openTag.index)}${cleaned.slice(0, -1)} width="${width}" height="${height}">${text.slice(openTag.index + openTag[0].length)}`;
  return blobToDataUrl(new Blob([patched], { type: 'image/svg+xml' }));
}

export function safeToDataUrl(canvas: HTMLCanvasElement, type: string, quality?: number): string | undefined {
  try {
    const url = canvas.toDataURL(type, quality);
    return isDataIcon(url) ? url : undefined;
  } catch {
    return undefined;
  }
}

/** 在浏览器内把图片 Blob 解码成可画进 canvas 的图像：优先 createImageBitmap，SVG/ICO 回落 data URL + Image（不依赖 blob: CSP） */
export async function decodeImage(file: Blob, mime: string): Promise<{ source: CanvasImageSource; width: number; height: number; close?: () => void }> {
  if (!IMG_ELEMENT_ONLY_TYPES.has(mime) && typeof createImageBitmap === 'function') {
    try {
      const bmp = await createImageBitmap(file);
      return { source: bmp, width: bmp.width, height: bmp.height, close: () => bmp.close() };
    } catch {
      /* 部分格式（如动态 GIF/特殊编码）由 Image 回落尝试 */
    }
  }
  let img = await loadHtmlImage(await blobToDataUrl(file));
  const badSize = !img.naturalWidth || !img.naturalHeight || img.naturalWidth < 1 || img.naturalHeight < 1 || img.naturalWidth * img.naturalHeight > 40_000_000;
  if (badSize && mime === 'image/svg+xml') {
    const patchedSrc = await patchSvgDimensions(file);
    if (patchedSrc) img = await loadHtmlImage(patchedSrc);
  }
  if (!img.naturalWidth || !img.naturalHeight) throw new Error('decode failed');
  return { source: img, width: img.naturalWidth, height: img.naturalHeight };
}

/** 把 128×128 图标画布按 64 KB 上限编码为 WebP（不支持时回落 PNG）并过一遍 iconInput */
export function encodeIconCanvas(canvas: HTMLCanvasElement): string {
  const invalid = () => new Error(t('editor.field.iconUploadInvalid'));
  let encodedAny = false;
  for (const q of [0.9, 0.8, 0.65, 0.5]) {
    const webp = safeToDataUrl(canvas, 'image/webp', q);
    const data = webp ?? safeToDataUrl(canvas, 'image/png');
    if (!data) throw invalid();
    encodedAny = true;
    try {
      const icon = iconInput(data);
      if (icon) return icon;
    } catch {
      /* 超出大小上限：降低质量再试；PNG 没有质量可调，直接失败 */
    }
    if (!webp) break;
  }
  if (!encodedAny) throw invalid();
  throw new Error(t('editor.field.iconUploadTooLarge'));
}

/** 把支付方式 Logo 画布按 200 KB 字符上限编码为 WebP（回落 PNG） */
export function encodeLogoCanvas(canvas: HTMLCanvasElement): string {
  const invalid = () => new Error(t('editor.field.iconUploadInvalid'));
  for (const q of [0.9, 0.8, 0.65, 0.5]) {
    const webp = safeToDataUrl(canvas, 'image/webp', q);
    const data = webp ?? safeToDataUrl(canvas, 'image/png');
    if (!data) throw invalid();
    if (data.length <= 200_000) return data;
    if (!webp) break;
  }
  throw new Error(t('editor.field.iconUploadTooLarge'));
}

/**
 * 本地或在线拉取的图片 → 订阅图标：等比缩进 128 见方、保留透明，重新编码（丢掉原图元数据与 SVG 脚本），
 * 优先 WebP，浏览器不支持时回落 PNG；结果再过一遍 iconInput，保证与导入、MCP 写入的约束一致。
 */
export async function compressIcon(file: Blob, opts: { remote?: boolean } = {}): Promise<string> {
  const invalid = () => new Error(t('editor.field.iconUploadInvalid'));
  const mime = normalizeImageMime(file.type);
  const allowed = opts.remote ? REMOTE_ICON_TYPES : LOCAL_ICON_TYPES;
  if (!allowed.has(mime) || !file.size || file.size > AVATAR_INPUT_MAX_BYTES) throw invalid();
  let decoded: Awaited<ReturnType<typeof decodeImage>>;
  try {
    decoded = await decodeImage(file, mime);
  } catch {
    throw invalid();
  }
  try {
    const fit = iconFit(decoded.width, decoded.height, ICON_UPLOAD_SIZE, !!opts.remote && UPSCALE_ICON_TYPES.has(mime));
    if (!fit) throw invalid();
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = ICON_UPLOAD_SIZE;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw invalid();
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(decoded.source, fit.x, fit.y, fit.w, fit.h);
    return encodeIconCanvas(canvas);
  } finally {
    decoded.close?.();
  }
}

/** 支付方式自定义 Logo：等比缩至长边 ≤ 160px 并转为内嵌图片（保留透明与宽标比例），不依赖 blob: URL */
export async function compressLogo(file: Blob): Promise<string> {
  const invalid = () => new Error(t('editor.field.iconUploadInvalid'));
  const mime = normalizeImageMime(file.type);
  if ((mime && !REMOTE_ICON_TYPES.has(mime)) || !file.size || file.size > AVATAR_INPUT_MAX_BYTES) throw invalid();
  let decoded: Awaited<ReturnType<typeof decodeImage>>;
  try {
    decoded = await decodeImage(file, mime);
  } catch {
    throw invalid();
  }
  try {
    if (
      !Number.isFinite(decoded.width) ||
      !Number.isFinite(decoded.height) ||
      decoded.width < 1 ||
      decoded.height < 1 ||
      decoded.width * decoded.height > 40_000_000
    )
      throw invalid();
    const max = 160;
    const k = UPSCALE_ICON_TYPES.has(mime) ? max / Math.max(decoded.width, decoded.height) : Math.min(1, max / Math.max(decoded.width, decoded.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(decoded.width * k));
    canvas.height = Math.max(1, Math.round(decoded.height * k));
    const ctx = canvas.getContext('2d');
    if (!ctx) throw invalid();
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(decoded.source, 0, 0, canvas.width, canvas.height);
    return encodeLogoCanvas(canvas);
  } finally {
    decoded.close?.();
  }
}

/** 站点/公开页头像：居中裁成 256×256 WebP（回落 PNG），确保不超过服务端 300 KB 字符上限 */
export async function compressSiteAvatar(file: Blob): Promise<string> {
  const invalid = () => new Error(t('server.invalidAvatar'));
  const mime = normalizeImageMime(file.type);
  if ((mime && !REMOTE_ICON_TYPES.has(mime)) || !file.size || file.size > AVATAR_INPUT_MAX_BYTES) throw invalid();
  let decoded: Awaited<ReturnType<typeof decodeImage>>;
  try {
    decoded = await decodeImage(file, mime);
  } catch {
    throw invalid();
  }
  try {
    if (
      !Number.isFinite(decoded.width) ||
      !Number.isFinite(decoded.height) ||
      decoded.width < 1 ||
      decoded.height < 1 ||
      decoded.width * decoded.height > 40_000_000
    )
      throw invalid();
    const n = 256;
    const side = Math.min(decoded.width, decoded.height);
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = n;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw invalid();
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(decoded.source, (decoded.width - side) / 2, (decoded.height - side) / 2, side, side, 0, 0, n, n);
    for (const q of [0.9, 0.8, 0.65, 0.5]) {
      const webp = safeToDataUrl(canvas, 'image/webp', q);
      const data = webp ?? safeToDataUrl(canvas, 'image/png');
      if (!data) throw invalid();
      if (data.length <= 300_000) return data;
      if (!webp) break;
    }
    throw invalid();
  } finally {
    decoded.close?.();
  }
}

/** Private roster thumbnail: center-crop and re-encode to strip source metadata. */
export async function compressAvatar(file: Blob): Promise<string> {
  if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || !file.size || file.size > AVATAR_INPUT_MAX_BYTES)
    throw new Error(t('server.avatarInvalid'));
  let bmp: ImageBitmap;
  try {
    bmp = await createImageBitmap(file);
  } catch {
    throw new Error(t('server.avatarInvalid'));
  }
  try {
    const crop = avatarCrop(bmp.width, bmp.height);
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = crop.size;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error(t('server.avatarInvalid'));
    ctx.drawImage(bmp, crop.x, crop.y, crop.side, crop.side, 0, 0, crop.size, crop.size);
    // PNG fallback covers browsers without a WebP encoder.
    return prepareAvatarThumbnail(canvas.toDataURL('image/webp', 0.82));
  } finally {
    bmp.close();
  }
}
