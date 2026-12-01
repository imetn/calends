// pdf.js 按需加载与字体/CMap/WASM 资源地址：供文件详情预览、PDF 首页缩略图与助手转图共用，
// 避免未内嵌字体或 CID/CJK 字体（如常见 WHMCS/TCPDF 账单）在应用内只画出边框和图片、文字全空。
import { normalizeBasePath, withBase } from '../../shared/base.ts';

export const PDFJS_ASSET_DIRS = ['cmaps', 'standard_fonts', 'wasm'] as const;

export function pdfAssetPrefix(version: string, basePath = normalizeBasePath(import.meta.env?.BASE_URL)): string {
  return withBase(`/assets/pdfjs-${version}`, basePath);
}

/** 传给 react-pdf `<Document options={...}>` 与 `pdfjs.getDocument()` 的共享资源参数 */
export function pdfDocumentOptions(
  version: string,
  basePath = normalizeBasePath(import.meta.env?.BASE_URL),
  origin = typeof location === 'object' && location.origin && location.origin !== 'null' ? location.origin : '',
) {
  const prefix = `${origin}${pdfAssetPrefix(version, basePath)}`;
  return {
    cMapUrl: `${prefix}/cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${prefix}/standard_fonts/`,
    wasmUrl: `${prefix}/wasm/`,
  };
}

/** 按需加载 pdf.js 与 worker，避免把 PDF 运行时打进主包 */
export async function loadPdfJs() {
  const [pdfjs, worker] = await Promise.all([import('pdfjs-dist'), import('pdfjs-dist/build/pdf.worker.min.mjs?url')]);
  pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
  return { pdfjs, options: pdfDocumentOptions(pdfjs.version) };
}
