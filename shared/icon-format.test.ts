import assert from 'node:assert/strict';
import test from 'node:test';
import { alphaTrimBounds, analyzeIcon, computePlacement, detectEdgeColor, floodFillRemoveBackground, originalFormatState } from './icon-format.ts';

function makeCanvas(w: number, h: number, fill: [number, number, number, number] = [0, 0, 0, 0]): Uint8ClampedArray {
  const buf = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    buf[i * 4] = fill[0];
    buf[i * 4 + 1] = fill[1];
    buf[i * 4 + 2] = fill[2];
    buf[i * 4 + 3] = fill[3];
  }
  return buf;
}

function fillRect(buf: Uint8ClampedArray, w: number, x0: number, y0: number, rw: number, rh: number, c: [number, number, number, number]) {
  for (let y = y0; y < y0 + rh; y++) {
    for (let x = x0; x < x0 + rw; x++) {
      const i = (y * w + x) * 4;
      buf[i] = c[0];
      buf[i + 1] = c[1];
      buf[i + 2] = c[2];
      buf[i + 3] = c[3];
    }
  }
}

test('burgundy square surrounded by white borders is auto-trimmed and recommended for brand bleed', () => {
  const w = 64;
  const h = 64;
  const buf = makeCanvas(w, h, [255, 255, 255, 255]);
  // Burgundy brand tile inside white border (x: 12..51, y: 14..49)
  fillRect(buf, w, 12, 14, 40, 36, [122, 28, 46, 255]);
  // White letter mark inside the burgundy tile
  fillRect(buf, w, 24, 24, 16, 16, [255, 255, 255, 255]);

  const analysis = analyzeIcon(buf, w, h);
  assert.equal(analysis.outerEdge.kind, 'solid');
  assert.equal(analysis.outerEdge.hex, '#ffffff');
  assert.equal(analysis.innerEdge.kind, 'solid');
  assert.equal(analysis.innerEdge.hex, '#7a1c2e');
  assert.equal(analysis.recommended.mode, 'bleed');
  assert.equal(analysis.recommended.fillColor, '#7a1c2e');
  assert.equal(analysis.recommended.padding, 0);
  assert.ok(analysis.trimmedRect.x >= 12 && analysis.trimmedRect.x <= 13);
  assert.ok(analysis.trimmedRect.y >= 14 && analysis.trimmedRect.y <= 15);
  assert.ok(analysis.trimmedRect.w >= 38 && analysis.trimmedRect.w <= 40);
  assert.ok(analysis.trimmedRect.h >= 34 && analysis.trimmedRect.h <= 36);

  const placement = computePlacement(analysis, analysis.recommended, 128);
  assert.equal(placement.outW, 128);
  assert.equal(placement.outH, 128);
  assert.ok(Math.abs(placement.dst.w - 128) < 1e-6);
  assert.ok(placement.dst.h < 128 && placement.dst.y > 0);
});

test('transparent logo with large margins trims tightly and centers proportionally', () => {
  const w = 64;
  const h = 64;
  const buf = makeCanvas(w, h, [0, 0, 0, 0]);
  fillRect(buf, w, 20, 24, 24, 16, [30, 120, 220, 255]);

  const alpha = alphaTrimBounds(buf, w, h);
  assert.deepEqual(alpha, { x: 20, y: 24, w: 24, h: 16 });

  const analysis = analyzeIcon(buf, w, h);
  assert.equal(analysis.recommended.mode, 'bleed'); // solid blue rectangle on transparent canvas
  // Add mixed colors on the perimeter so it is recognized as a non-solid graphic
  fillRect(buf, w, 20, 24, 12, 16, [220, 50, 40, 255]);
  const mixed = analyzeIcon(buf, w, h);
  assert.equal(mixed.recommended.mode, 'fit');
  assert.deepEqual(mixed.trimmedRect, { x: 20, y: 24, w: 24, h: 16 });

  const placement = computePlacement(mixed, mixed.recommended, 128);
  assert.equal(placement.outW, 128);
  assert.equal(placement.outH, 128);
  // Proportions preserved: 24:16 === 3:2
  assert.ok(Math.abs(placement.dst.w / placement.dst.h - 1.5) < 1e-6);
  // Centered vertically and horizontally
  assert.ok(Math.abs(placement.dst.x + placement.dst.w / 2 - 64) < 1e-6);
  assert.ok(Math.abs(placement.dst.y + placement.dst.h / 2 - 64) < 1e-6);
});

test('floodFillRemoveBackground removes outer white background while preserving enclosed white interior', () => {
  const w = 40;
  const h = 40;
  const buf = makeCanvas(w, h, [255, 255, 255, 255]);
  // Draw a hollow black square (x: 10..29, y: 10..29) enclosing a white interior (14..25, 14..25)
  fillRect(buf, w, 10, 10, 20, 20, [15, 15, 15, 255]);
  fillRect(buf, w, 14, 14, 12, 12, [255, 255, 255, 255]);
  // Add a small mark on two sides so inner perimeter is mixed
  fillRect(buf, w, 8, 18, 2, 4, [200, 40, 40, 255]);
  fillRect(buf, w, 30, 18, 2, 4, [40, 140, 200, 255]);

  const analysis = analyzeIcon(buf, w, h);
  assert.equal(analysis.outerEdge.kind, 'solid');
  assert.equal(analysis.recommended.mode, 'remove-bg');

  const cleaned = floodFillRemoveBackground(buf, w, h, analysis.bgSeedColor, 32);
  // Outer corner is removed (alpha 0)
  assert.equal(cleaned[3], 0);
  // Black border remains opaque
  assert.equal(cleaned[(11 * w + 11) * 4 + 3], 255);
  // Enclosed white interior remains opaque (alpha 255)
  assert.equal(cleaned[(20 * w + 20) * 4 + 3], 255);
});

test('wide logo placement preserves horizontal aspect ratio and manual zoom/pan shifts destination', () => {
  const w = 120;
  const h = 40;
  const buf = makeCanvas(w, h, [0, 0, 0, 0]);
  fillRect(buf, w, 10, 10, 100, 20, [20, 20, 20, 255]);
  fillRect(buf, w, 60, 10, 50, 20, [220, 120, 20, 255]);

  const analysis = analyzeIcon(buf, w, h, 'wide');
  const widePlacement = computePlacement(analysis, { ...analysis.recommended, aspect: 'wide', padding: 0 }, 160);
  assert.equal(widePlacement.outW, 160);
  assert.equal(widePlacement.outH, 40);

  const zoomed = computePlacement(analysis, { ...originalFormatState('square'), zoom: 1.5, offsetX: 0.1, offsetY: -0.05 }, 128);
  assert.equal(zoomed.outW, 128);
  assert.equal(zoomed.outH, 128);
  assert.ok(Math.abs(zoomed.dst.x + zoomed.dst.w / 2 - (64 + 12.8)) < 1e-6);
  assert.ok(Math.abs(zoomed.dst.y + zoomed.dst.h / 2 - (64 - 6.4)) < 1e-6);
});

test('degenerate fully transparent or pure solid images never collapse bounds', () => {
  const empty = makeCanvas(32, 32, [0, 0, 0, 0]);
  const emptyAnalysis = analyzeIcon(empty, 32, 32);
  assert.deepEqual(emptyAnalysis.trimmedRect, { x: 0, y: 0, w: 32, h: 32 });
  assert.equal(detectEdgeColor(empty, 32, 32).kind, 'transparent');

  const solid = makeCanvas(32, 32, [34, 102, 204, 255]);
  const solidAnalysis = analyzeIcon(solid, 32, 32);
  assert.deepEqual(solidAnalysis.trimmedRect, { x: 0, y: 0, w: 32, h: 32 });
  assert.equal(solidAnalysis.recommended.mode, 'bleed');
  assert.equal(solidAnalysis.recommended.fillColor, '#2266cc');
});

test('bold black lettermark E on white background recommends remove-bg instead of black bleed', () => {
  const w = 64;
  const h = 64;
  const buf = makeCanvas(w, h, [255, 255, 255, 255]);
  const black: [number, number, number, number] = [12, 12, 12, 255];
  // Draw bold capital "E" (x: 16..47, y: 12..51): left stem + top, middle, bottom bars.
  // The right side has two big white cutouts between the bars, so it is a lettermark, not a solid tile.
  fillRect(buf, w, 16, 12, 8, 40, black);
  fillRect(buf, w, 16, 12, 32, 8, black);
  fillRect(buf, w, 16, 28, 26, 8, black);
  fillRect(buf, w, 16, 44, 32, 8, black);

  const analysis = analyzeIcon(buf, w, h);
  assert.equal(analysis.outerEdge.kind, 'solid');
  assert.equal(analysis.outerEdge.hex, '#ffffff');
  assert.notEqual(analysis.innerEdge.kind, 'solid');
  assert.equal(analysis.recommended.mode, 'remove-bg');
});

test('transparent-background and flush-to-edge bold lettermarks safely recommend fit without destroying glyphs', () => {
  // 1. Transparent canvas with black bold E
  const tb = makeCanvas(64, 64, [0, 0, 0, 0]);
  const black: [number, number, number, number] = [12, 12, 12, 255];
  fillRect(tb, 64, 16, 12, 8, 40, black);
  fillRect(tb, 64, 16, 12, 32, 8, black);
  fillRect(tb, 64, 16, 28, 26, 8, black);
  fillRect(tb, 64, 16, 44, 32, 8, black);
  const resBlack = analyzeIcon(tb, 64, 64);
  assert.equal(resBlack.recommended.mode, 'fit');
  assert.deepEqual(resBlack.trimmedRect, { x: 16, y: 12, w: 32, h: 40 });

  // 2. Transparent canvas with white bold E (must NOT trigger remove-bg!)
  const tw = makeCanvas(64, 64, [0, 0, 0, 0]);
  const white: [number, number, number, number] = [255, 255, 255, 255];
  fillRect(tw, 64, 16, 12, 8, 40, white);
  fillRect(tw, 64, 16, 12, 32, 8, white);
  fillRect(tw, 64, 16, 28, 26, 8, white);
  fillRect(tw, 64, 16, 44, 32, 8, white);
  const resWhite = analyzeIcon(tw, 64, 64);
  assert.equal(resWhite.recommended.mode, 'fit');

  // 3. Transparent canvas with solid white square (must NOT erase white logo with remove-bg)
  const twSq = makeCanvas(64, 64, [0, 0, 0, 0]);
  fillRect(twSq, 64, 16, 16, 32, 32, white);
  const resWhiteSq = analyzeIcon(twSq, 64, 64);
  assert.equal(resWhiteSq.recommended.mode, 'fit');

  // 4. Flush-to-edge black bold E on white background (touches top/left/bottom edges)
  const flush = makeCanvas(32, 40, white);
  fillRect(flush, 32, 0, 0, 8, 40, black);
  fillRect(flush, 32, 0, 0, 32, 8, black);
  fillRect(flush, 32, 0, 16, 26, 8, black);
  fillRect(flush, 32, 0, 32, 32, 8, black);
  const resFlush = analyzeIcon(flush, 32, 40);
  assert.equal(resFlush.recommended.mode, 'fit');
  assert.deepEqual(resFlush.trimmedRect, { x: 0, y: 0, w: 32, h: 40 });
});

test('solid brand background with centered lettermark keeps full canvas without blowing up the glyph', () => {
  const w = 128;
  const h = 128;
  const burgundy: [number, number, number, number] = [122, 28, 46, 255];
  const white: [number, number, number, number] = [255, 255, 255, 255];
  const buf = makeCanvas(w, h, burgundy);
  // Centered 64x64 white E inside 128x128 burgundy background (x: 32..95, y: 32..95)
  fillRect(buf, w, 32, 32, 16, 64, white);
  fillRect(buf, w, 32, 32, 64, 16, white);
  fillRect(buf, w, 32, 56, 52, 16, white);
  fillRect(buf, w, 32, 80, 64, 16, white);

  const analysis = analyzeIcon(buf, w, h);
  assert.equal(analysis.recommended.mode, 'bleed');
  assert.equal(analysis.recommended.fillColor, '#7a1c2e');
  assert.deepEqual(analysis.trimmedRect, { x: 0, y: 0, w, h });
});
