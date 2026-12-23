// 浏览器端图标规整工作台管线：支持已有内嵌图、站内矢量图、公网外链（经 /api/img 同源拉取）与本地文件，
// 保持工作画布分辨率清晰（最长边 ≤ 512px），导出时复用 compressIcon / compressLogo 的体积与格式约束。
import { AVATAR_INPUT_MAX_BYTES } from '../../shared/avatar.ts';
import { t } from '../../shared/i18n.ts';
import { ICON_UPLOAD_SIZE, isDataIcon } from '../../shared/icon.ts';
import {
  analyzeIcon,
  computePlacement,
  floodFillRemoveBackground,
  type IconAnalysis,
  type IconAspect,
  type IconFormatState,
} from '../../shared/icon-format.ts';
import { base } from './base.ts';
import { decodeImage, encodeIconCanvas, encodeLogoCanvas, normalizeImageMime } from './handoff.ts';
import { fetchRemoteImage } from './remote-icon.ts';

const WORK_MAX_EDGE = 512;
const VECTOR_MIMES = new Set(['image/svg+xml', 'image/x-icon', 'image/vnd.microsoft.icon']);

export type StudioInput = { kind: 'blob'; blob: Blob } | { kind: 'src'; src: string };

export interface LoadedStudioSource {
  width: number;
  height: number;
  rawCanvas: HTMLCanvasElement;
  rgba: Uint8ClampedArray;
  analysis: IconAnalysis;
  /** 缓存最近一次去底后的离屏画布，避免拖缩放/平移时重复跑 BFS */
  bgCache?: { tolerance: number; canvas: HTMLCanvasElement };
}

/** 将 data:image/... 还原为 Blob，不依赖 fetch(data:...)，兼容严格 CSP */
function dataUrlToBlob(dataUrl: string): Blob {
  const comma = dataUrl.indexOf(',');
  if (comma < 0) throw new Error(t('editor.field.iconUploadInvalid'));
  const head = dataUrl.slice(5, comma);
  const mime = head.split(';')[0] || 'image/png';
  const raw = atob(dataUrl.slice(comma + 1));
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

/** 把本地文件、data URL、站内路径或公网 URL 统一加载成可读取像素的 Blob */
async function resolveInputBlob(input: StudioInput, signal?: AbortSignal): Promise<Blob> {
  if (input.kind === 'blob') {
    if (!input.blob.size || input.blob.size > AVATAR_INPUT_MAX_BYTES) throw new Error(t('editor.field.iconUploadInvalid'));
    return input.blob;
  }
  const src = input.src.trim();
  if (!src) throw new Error(t('editor.field.iconUploadInvalid'));
  if (isDataIcon(src)) return dataUrlToBlob(src);
  if (src.startsWith('/') && !src.startsWith('//')) {
    const res = await fetch(base(src), { credentials: 'same-origin', signal });
    if (!res.ok) throw new Error(t('editor.field.iconFetchFailed'));
    const blob = await res.blob();
    if (!blob.size) throw new Error(t('editor.field.iconFetchFailed'));
    return blob;
  }
  if (/^https?:\/\//i.test(src)) {
    return fetchRemoteImage(src, signal);
  }
  throw new Error(t('editor.field.iconUploadInvalid'));
}

/** 解码输入图片到工作画布（最长边 ≤ 512px，矢量/小图标放大至 256px 保证清晰）并运行自动分析 */
export async function loadStudioSource(input: StudioInput, defaultAspect: IconAspect = 'square', signal?: AbortSignal): Promise<LoadedStudioSource> {
  const blob = await resolveInputBlob(input, signal);
  const mime = normalizeImageMime(blob.type);
  let decoded: Awaited<ReturnType<typeof decodeImage>>;
  try {
    decoded = await decodeImage(blob, mime);
  } catch {
    throw new Error(t('editor.field.iconUploadInvalid'));
  }
  try {
    const maxDim = Math.max(decoded.width, decoded.height);
    if (
      !Number.isFinite(decoded.width) ||
      !Number.isFinite(decoded.height) ||
      decoded.width < 1 ||
      decoded.height < 1 ||
      decoded.width * decoded.height > 40_000_000
    ) {
      throw new Error(t('editor.field.iconUploadInvalid'));
    }
    const targetMax = VECTOR_MIMES.has(mime) ? Math.max(256, Math.min(WORK_MAX_EDGE, maxDim)) : Math.min(WORK_MAX_EDGE, maxDim);
    const scale = targetMax / maxDim;
    const width = Math.max(1, Math.round(decoded.width * scale));
    const height = Math.max(1, Math.round(decoded.height * scale));
    const rawCanvas = document.createElement('canvas');
    rawCanvas.width = width;
    rawCanvas.height = height;
    const ctx = rawCanvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error(t('editor.field.iconUploadInvalid'));
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(decoded.source, 0, 0, width, height);
    const rgba = ctx.getImageData(0, 0, width, height).data;
    const analysis = analyzeIcon(rgba, width, height, defaultAspect);
    return { width, height, rawCanvas, rgba, analysis };
  } finally {
    decoded.close?.();
  }
}

function getSourceCanvas(source: LoadedStudioSource, state: IconFormatState): HTMLCanvasElement {
  if (state.mode !== 'remove-bg') return source.rawCanvas;
  if (source.bgCache && source.bgCache.tolerance === state.tolerance) return source.bgCache.canvas;
  const cleaned = floodFillRemoveBackground(source.rgba, source.width, source.height, source.analysis.bgSeedColor, state.tolerance);
  const canvas = document.createElement('canvas');
  canvas.width = source.width;
  canvas.height = source.height;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    const img = ctx.createImageData(source.width, source.height);
    img.data.set(cleaned);
    ctx.putImageData(img, 0, 0);
  }
  source.bgCache = { tolerance: state.tolerance, canvas };
  return canvas;
}

/** 将当前规整参数渲染到指定画布（预览画布与最终导出共用同一管线） */
export function renderStudioCanvas(canvas: HTMLCanvasElement, source: LoadedStudioSource, state: IconFormatState, maxSize: number) {
  const { outW, outH, src, dst } = computePlacement(source.analysis, state, maxSize);
  if (canvas.width !== outW) canvas.width = outW;
  if (canvas.height !== outH) canvas.height = outH;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.clearRect(0, 0, outW, outH);
  if (state.mode === 'bleed') {
    ctx.fillStyle = state.fillColor || '#ffffff';
    ctx.fillRect(0, 0, outW, outH);
  }
  ctx.imageSmoothingQuality = 'high';
  const srcCanvas = getSourceCanvas(source, state);
  ctx.drawImage(srcCanvas, src.x, src.y, src.w, src.h, dst.x, dst.y, dst.w, dst.h);
}

/** 导出最终内嵌图标 data URL（订阅/权益 128×128 ≤ 64 KB；钱包 Logo ≤ 160px ≤ 200 KB） */
export function exportStudioIcon(source: LoadedStudioSource, state: IconFormatState, target: 'icon' | 'logo'): string {
  const canvas = document.createElement('canvas');
  const maxSize = target === 'logo' ? 160 : ICON_UPLOAD_SIZE;
  const effectiveState: IconFormatState = target === 'icon' ? { ...state, aspect: 'square' } : state;
  renderStudioCanvas(canvas, source, effectiveState, maxSize);
  return target === 'logo' ? encodeLogoCanvas(canvas) : encodeIconCanvas(canvas);
}
