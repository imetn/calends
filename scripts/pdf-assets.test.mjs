// PDF 预览 / 缩略图 / 助手转图资源回归：确保未内嵌 CID/CJK 字体（如 WHMCS/TCPDF 账单）与标准字体不会丢失文字
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { PDFJS_ASSET_DIRS, pdfAssetPrefix, pdfDocumentOptions } from '../app/src/pdf.ts';
import { createAssets } from '../docker/assets.mjs';

const ROOT = new URL('..', import.meta.url).pathname;
const PDFJS_ROOT = join(ROOT, 'node_modules/pdfjs-dist');

/** 构造最小的有效 CIDFont PDF（使用预定义 CMap UniGB-UCS2-H，不内嵌字形流） */
function buildCidPdf(asciiText) {
  const hex = [...asciiText].map((ch) => ch.charCodeAt(0).toString(16).padStart(4, '0')).join('');
  const stream = `BT /F1 18 Tf 10 50 Td <${hex}> Tj ET`;
  const objs = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Resources << /Font << /F1 4 0 R >> >> /Contents 6 0 R >>\nendobj\n',
    '4 0 obj\n<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /UniGB-UCS2-H /DescendantFonts [5 0 R] >>\nendobj\n',
    '5 0 obj\n<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 2 >> /DW 1000 >>\nendobj\n',
    `6 0 obj\n<< /Length ${stream.length} >>\nstream\n${stream}\nendstream\nendobj\n`,
  ];
  let out = '%PDF-1.4\n';
  const offsets = [0];
  for (const obj of objs) {
    offsets.push(Buffer.byteLength(out, 'latin1'));
    out += obj;
  }
  const xref = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objs.length; i++) out += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new Uint8Array(Buffer.from(out, 'latin1'));
}

test('pdfDocumentOptions builds versioned trailing-slash URLs for root and subpath installs', () => {
  const pkg = JSON.parse(readFileSync(join(PDFJS_ROOT, 'package.json'), 'utf8'));
  assert.equal(pdfjs.version, pkg.version);

  const root = pdfDocumentOptions(pdfjs.version, '', 'https://subs.example.com');
  assert.deepEqual(root, {
    cMapUrl: `https://subs.example.com/assets/pdfjs-${pdfjs.version}/cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `https://subs.example.com/assets/pdfjs-${pdfjs.version}/standard_fonts/`,
    wasmUrl: `https://subs.example.com/assets/pdfjs-${pdfjs.version}/wasm/`,
  });

  const sub = pdfDocumentOptions(pdfjs.version, '/calends/', 'https://example.com');
  assert.equal(sub.cMapUrl, `https://example.com/calends/assets/pdfjs-${pdfjs.version}/cmaps/`);
  assert.equal(sub.standardFontDataUrl, `https://example.com/calends/assets/pdfjs-${pdfjs.version}/standard_fonts/`);
  assert.equal(sub.wasmUrl, `https://example.com/calends/assets/pdfjs-${pdfjs.version}/wasm/`);
  assert.equal(sub.cMapPacked, true);
});

test('non-embedded CIDFont PDF text is blank without cMapUrl and recovers with bundled pdf.js assets', async () => {
  const data = buildCidPdf('PAID 2021');
  const origWarn = console.warn;
  console.warn = () => {};
  try {
    const bareTask = pdfjs.getDocument({ data: new Uint8Array(data) });
    try {
      const bareDoc = await bareTask.promise;
      const barePage = await bareDoc.getPage(1);
      const bareText = (await barePage.getTextContent()).items.map((item) => ('str' in item ? item.str : '')).join('');
      assert.equal(bareText, '');
    } finally {
      await bareTask.destroy();
    }

    const wiredTask = pdfjs.getDocument({
      data: new Uint8Array(data),
      cMapUrl: `${join(PDFJS_ROOT, 'cmaps')}/`,
      cMapPacked: true,
      standardFontDataUrl: `${join(PDFJS_ROOT, 'standard_fonts')}/`,
      wasmUrl: `${join(PDFJS_ROOT, 'wasm')}/`,
    });
    try {
      const doc = await wiredTask.promise;
      const page = await doc.getPage(1);
      const text = (await page.getTextContent()).items.map((item) => ('str' in item ? item.str : '')).join('');
      assert.equal(text, 'PAID 2021');
    } finally {
      await wiredTask.destroy();
    }
  } finally {
    console.warn = origWarn;
  }
});

test('all PDF loaders in app/src use shared pdf.js options', () => {
  const pdfView = readFileSync(join(ROOT, 'app/src/components/PdfView.tsx'), 'utf8');
  assert.match(pdfView, /pdfDocumentOptions\(pdfjs\.version\)/);
  assert.match(pdfView, /options=\{PDF_OPTIONS\}/);

  for (const rel of ['app/src/files.ts', 'app/src/handoff.ts']) {
    const src = readFileSync(join(ROOT, rel), 'utf8');
    assert.match(src, /loadPdfJs\(/, `${rel} should load pdf.js through loadPdfJs()`);
    assert.doesNotMatch(src, /getDocument\(\{\s*data:/, `${rel} must pass shared pdf.js options to getDocument()`);
  }
});

test('Docker static asset handler serves versioned pdf.js CMap, font and WASM files as immutable non-HTML assets', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'calends-pdfjs-assets-'));
  try {
    writeFileSync(join(dir, 'index.html'), '<!doctype html>');
    const prefix = pdfAssetPrefix(pdfjs.version, '');
    for (const sub of PDFJS_ASSET_DIRS) {
      cpSync(join(PDFJS_ROOT, sub), join(dir, prefix.slice(1), sub), { recursive: true });
    }
    const assets = createAssets(dir);

    for (const [subpath, expectedType] of [
      [`${prefix}/cmaps/UniGB-UCS2-H.bcmap`, 'application/octet-stream'],
      [`${prefix}/standard_fonts/LiberationSans-Regular.ttf`, 'font/ttf'],
      [`${prefix}/standard_fonts/FoxitSerif.pfb`, 'application/octet-stream'],
      [`${prefix}/wasm/openjpeg.wasm`, 'application/wasm'],
    ]) {
      const res = await assets.fetch(new Request(`https://example.com${subpath}`));
      assert.equal(res.status, 200, subpath);
      assert.equal(res.headers.get('content-type'), expectedType, subpath);
      assert.equal(res.headers.get('cache-control'), 'public, max-age=31536000, immutable', subpath);
      const buf = new Uint8Array(await res.arrayBuffer());
      assert.ok(buf.byteLength > 0, `${subpath} should be non-empty`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
