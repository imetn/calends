// 图标本地智能规整的纯像素分析与几何计算：无 DOM 依赖，浏览器与单元测试共用。
// 覆盖自动裁边（透明与纯色外框）、品牌纯色底识别与延伸、四角洪水填充去背景及手动缩放平移坐标映射。

export type Rgb = [number, number, number];

export interface PixelRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export type EdgeAnalysis = { kind: 'transparent' } | { kind: 'solid'; color: Rgb; hex: string; isLightNeutral: boolean } | { kind: 'mixed' };

export type IconFormatMode = 'fit' | 'bleed' | 'remove-bg';

export type IconAspect = 'square' | 'wide';

export interface IconFormatState {
  /** 是否使用自动裁边后的裁剪框；关闭时使用原始全图（恢复原图视图） */
  trimmed: boolean;
  mode: IconFormatMode;
  /** 品牌底色延伸的填充色（#rrggbb） */
  fillColor: string;
  /** 洪水填充去底的容差（0–90） */
  tolerance: number;
  /** 四周安全留白比例（0–0.25） */
  padding: number;
  /** 手动缩放倍数（0.5–2.5） */
  zoom: number;
  /** 手动水平/垂直平移（相对画布宽高的比例，-0.5–0.5） */
  offsetX: number;
  offsetY: number;
  /** 支付方式可切换方形图标或横向字标 */
  aspect: IconAspect;
}

export interface IconAnalysis {
  width: number;
  height: number;
  fullRect: PixelRect;
  /** 仅去掉透明边后的包围盒 */
  alphaRect: PixelRect;
  /** 去掉透明边与外圈纯色杂边后的紧凑包围盒 */
  trimmedRect: PixelRect;
  /** 外圈边缘颜色分析 */
  outerEdge: EdgeAnalysis;
  /** 裁边后主体边缘颜色分析（例如去白边后露出酒红色实心底块） */
  innerEdge: EdgeAnalysis;
  /** 去背景时默认采样的背景色 */
  bgSeedColor: Rgb;
  /** 自动整理推荐参数 */
  recommended: IconFormatState;
}

export function rgbToHex([r, g, b]: Rgb): string {
  const h = (n: number) =>
    Math.max(0, Math.min(255, Math.round(n)))
      .toString(16)
      .padStart(2, '0');
  return `#${h(r)}${h(g)}${h(b)}`;
}

export function hexToRgb(hex: string): Rgb | undefined {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return undefined;
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

export function rgbDistance(r1: number, g1: number, b1: number, r2: number, g2: number, b2: number): number {
  const dr = r1 - r2;
  const dg = g1 - g2;
  const db = b1 - b2;
  return Math.sqrt(dr * dr + dg * dg + db * db);
}

function isLightNeutralColor([r, g, b]: Rgb): boolean {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const luma = 0.299 * r + 0.587 * g + 0.114 * b;
  return luma >= 232 && max - min <= 22;
}

/** 采样指定矩形外沿 1 像素边框，判断是透明边、统一纯色边还是混合边 */
export function detectEdgeColor(rgba: Uint8ClampedArray, width: number, height: number, rect?: PixelRect, minRatio = 0.65): EdgeAnalysis {
  const r = rect ?? { x: 0, y: 0, w: width, h: height };
  if (r.w < 1 || r.h < 1) return { kind: 'transparent' };

  let total = 0;
  let transparent = 0;
  const opaque: Rgb[] = [];
  const buckets = new Map<number, { count: number; r: number; g: number; b: number }>();

  const sample = (x: number, y: number) => {
    const idx = (y * width + x) * 4;
    const a = rgba[idx + 3];
    total++;
    if (a < 32) {
      transparent++;
      return;
    }
    if (a < 180) return;
    const pr = rgba[idx];
    const pg = rgba[idx + 1];
    const pb = rgba[idx + 2];
    opaque.push([pr, pg, pb]);
    const key = ((pr >> 3) << 10) | ((pg >> 3) << 5) | (pb >> 3);
    const cur = buckets.get(key);
    if (cur) {
      cur.count++;
      cur.r += pr;
      cur.g += pg;
      cur.b += pb;
    } else {
      buckets.set(key, { count: 1, r: pr, g: pg, b: pb });
    }
  };

  const x0 = r.x;
  const y0 = r.y;
  const x1 = r.x + r.w - 1;
  const y1 = r.y + r.h - 1;
  for (let x = x0; x <= x1; x++) {
    sample(x, y0);
    if (y1 > y0) sample(x, y1);
  }
  for (let y = y0 + 1; y < y1; y++) {
    sample(x0, y);
    if (x1 > x0) sample(x1, y);
  }

  if (!total || transparent / total >= 0.65) return { kind: 'transparent' };
  if (!opaque.length) return { kind: 'mixed' };

  let top = { count: 0, r: 0, g: 0, b: 0 };
  for (const b of buckets.values()) if (b.count > top.count) top = b;
  const avg: Rgb = [Math.round(top.r / top.count), Math.round(top.g / top.count), Math.round(top.b / top.count)];

  let near = 0;
  let sr = 0;
  let sg = 0;
  let sb = 0;
  for (const [pr, pg, pb] of opaque) {
    if (rgbDistance(pr, pg, pb, avg[0], avg[1], avg[2]) <= 28) {
      near++;
      sr += pr;
      sg += pg;
      sb += pb;
    }
  }
  if (near / total >= minRatio) {
    const color: Rgb = [Math.round(sr / near), Math.round(sg / near), Math.round(sb / near)];
    return { kind: 'solid', color, hex: rgbToHex(color), isLightNeutral: isLightNeutralColor(color) };
  }
  return { kind: 'mixed' };
}

/**
 * 核对矩形四个角及四条边各自是否均以给定颜色为主，避免把白底粗体字标（如黑字 E、C、U，其中一条边有大段镂空）误判为实心底块
 */
function edgesAndCornersMatchColor(rgba: Uint8ClampedArray, width: number, rect: PixelRect, color: Rgb, tolerance = 28, perSideMinRatio = 0.78): boolean {
  const x0 = rect.x;
  const y0 = rect.y;
  const x1 = rect.x + rect.w - 1;
  const y1 = rect.y + rect.h - 1;
  const matches = (x: number, y: number) => {
    const i = (y * width + x) * 4;
    return rgba[i + 3] >= 180 && rgbDistance(rgba[i], rgba[i + 1], rgba[i + 2], color[0], color[1], color[2]) <= tolerance;
  };
  if (!matches(x0, y0) || !matches(x1, y0) || !matches(x0, y1) || !matches(x1, y1)) return false;

  let top = 0;
  let bottom = 0;
  for (let x = x0; x <= x1; x++) {
    if (matches(x, y0)) top++;
    if (matches(x, y1)) bottom++;
  }
  if (top / rect.w < perSideMinRatio || bottom / rect.w < perSideMinRatio) return false;

  let left = 0;
  let right = 0;
  for (let y = y0; y <= y1; y++) {
    if (matches(x0, y)) left++;
    if (matches(x1, y)) right++;
  }
  return left / rect.h >= perSideMinRatio && right / rect.h >= perSideMinRatio;
}

/** 计算去掉透明边距后的最小非透明包围盒 */
export function alphaTrimBounds(rgba: Uint8ClampedArray, width: number, height: number, alphaThreshold = 16): PixelRect {
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (rgba[(y * width + x) * 4 + 3] > alphaThreshold) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < minX || maxY < minY) return { x: 0, y: 0, w: width, h: height };
  return { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 };
}

/** 从外向内剥离与指定纯色一致的整行/整列边框，避免裁掉纯色块本身 */
export function peelSolidBorder(rgba: Uint8ClampedArray, width: number, height: number, rect: PixelRect, bg: Rgb, tolerance = 26): PixelRect {
  let x0 = rect.x;
  let y0 = rect.y;
  let x1 = rect.x + rect.w - 1;
  let y1 = rect.y + rect.h - 1;

  const isBg = (x: number, y: number) => {
    const idx = (y * width + x) * 4;
    if (rgba[idx + 3] < 24) return true;
    return rgbDistance(rgba[idx], rgba[idx + 1], rgba[idx + 2], bg[0], bg[1], bg[2]) <= tolerance;
  };

  const rowAllBg = (y: number) => {
    let nonBg = 0;
    const maxAllowed = Math.floor((x1 - x0 + 1) * 0.02);
    for (let x = x0; x <= x1; x++) {
      if (!isBg(x, y) && ++nonBg > maxAllowed) return false;
    }
    return true;
  };
  const colAllBg = (x: number) => {
    let nonBg = 0;
    const maxAllowed = Math.floor((y1 - y0 + 1) * 0.02);
    for (let y = y0; y <= y1; y++) {
      if (!isBg(x, y) && ++nonBg > maxAllowed) return false;
    }
    return true;
  };

  while (y0 < y1 && rowAllBg(y0)) y0++;
  while (y1 > y0 && rowAllBg(y1)) y1--;
  while (x0 < x1 && colAllBg(x0)) x0++;
  while (x1 > x0 && colAllBg(x1)) x1--;

  const w = x1 - x0 + 1;
  const h = y1 - y0 + 1;
  // 若整图几乎全是同一个纯色块，剥完只剩极小噪点，保留原包围盒
  if (w < 2 || h < 2 || (w === 1 && h === 1)) return rect;
  return { x: x0, y: y0, w, h };
}

/**
 * 从四边执行 BFS 洪水填充移除与 seedColor 接近的外部背景，保留 Logo 内部封闭的同色字母或图形；
 * 并对 1 像素交界边缘做轻微羽化抗锯齿。返回新的 RGBA 副本。
 */
export function floodFillRemoveBackground(rgba: Uint8ClampedArray, width: number, height: number, seedColor: Rgb, tolerance = 32): Uint8ClampedArray {
  const out = new Uint8ClampedArray(rgba);
  const total = width * height;
  if (!total) return out;
  const removed = new Uint8Array(total);
  const visited = new Uint8Array(total);
  const queue = new Int32Array(total);
  let head = 0;
  let tail = 0;

  const matches = (p: number, tol: number) => {
    const i = p * 4;
    if (out[i + 3] < 24) return true;
    return rgbDistance(out[i], out[i + 1], out[i + 2], seedColor[0], seedColor[1], seedColor[2]) <= tol;
  };

  const enqueue = (x: number, y: number) => {
    const p = y * width + x;
    if (visited[p]) return;
    visited[p] = 1;
    if (matches(p, tolerance)) {
      removed[p] = 1;
      queue[tail++] = p;
    }
  };

  for (let x = 0; x < width; x++) {
    enqueue(x, 0);
    if (height > 1) enqueue(x, height - 1);
  }
  for (let y = 1; y < height - 1; y++) {
    enqueue(0, y);
    if (width > 1) enqueue(width - 1, y);
  }

  while (head < tail) {
    const p = queue[head++];
    const x = p % width;
    const y = (p - x) / width;
    if (x > 0) enqueue(x - 1, y);
    if (x + 1 < width) enqueue(x + 1, y);
    if (y > 0) enqueue(x, y - 1);
    if (y + 1 < height) enqueue(x, y + 1);
  }

  // 清空命中的背景像素，并对紧邻背景的过渡像素做平滑羽化
  const featherMax = tolerance * 1.6;
  for (let p = 0; p < total; p++) {
    if (removed[p]) {
      out[p * 4 + 3] = 0;
      continue;
    }
    const x = p % width;
    const y = (p - x) / width;
    const touchesRemoved =
      (x > 0 && removed[p - 1]) || (x + 1 < width && removed[p + 1]) || (y > 0 && removed[p - width]) || (y + 1 < height && removed[p + width]);
    if (!touchesRemoved) continue;
    const i = p * 4;
    const a = out[i + 3];
    if (a < 24) continue;
    const d = rgbDistance(out[i], out[i + 1], out[i + 2], seedColor[0], seedColor[1], seedColor[2]);
    if (d < featherMax && featherMax > tolerance) {
      const k = Math.max(0, Math.min(1, (d - tolerance) / (featherMax - tolerance)));
      out[i + 3] = Math.round(a * k);
    }
  }
  return out;
}

/** 一次分析给出自动裁边框、外沿/内沿色与推荐默认整理方案 */
export function analyzeIcon(rgba: Uint8ClampedArray, width: number, height: number, defaultAspect: IconAspect = 'square'): IconAnalysis {
  const fullRect: PixelRect = { x: 0, y: 0, w: width, h: height };
  const alphaRect = alphaTrimBounds(rgba, width, height);
  const fullRawEdge = detectEdgeColor(rgba, width, height, fullRect);
  const fullEdge: EdgeAnalysis =
    fullRawEdge.kind === 'solid' && edgesAndCornersMatchColor(rgba, width, fullRect, fullRawEdge.color)
      ? fullRawEdge
      : fullRawEdge.kind === 'transparent'
        ? fullRawEdge
        : { kind: 'mixed' };
  const rawOuter = detectEdgeColor(rgba, width, height, alphaRect);
  const outerEdge: EdgeAnalysis =
    rawOuter.kind === 'solid' && edgesAndCornersMatchColor(rgba, width, alphaRect, rawOuter.color)
      ? rawOuter
      : rawOuter.kind === 'transparent'
        ? rawOuter
        : { kind: 'mixed' };

  let trimmedRect = alphaRect;
  let peeled = false;
  if (outerEdge.kind === 'solid' && fullEdge.kind === 'solid') {
    const next = peelSolidBorder(rgba, width, height, alphaRect, outerEdge.color);
    if (next.w < alphaRect.w || next.h < alphaRect.h) {
      if (outerEdge.isLightNeutral) {
        // 白底/浅灰底外边：始终剥离多余空白边距
        trimmedRect = next;
        peeled = true;
      } else {
        // 非浅色纯色外边（常见品牌底 + 居中字标）：仅当剥开后内层仍是实心品牌底块（如深色截图框套品牌块）才剥边，否则保留整块品牌底与字标比例
        const candProbe: PixelRect = next.w >= 6 && next.h >= 6 ? { x: next.x + 1, y: next.y + 1, w: next.w - 2, h: next.h - 2 } : next;
        const candInner = detectEdgeColor(rgba, width, height, candProbe, 0.8);
        if (candInner.kind === 'solid' && !candInner.isLightNeutral && edgesAndCornersMatchColor(rgba, width, candProbe, candInner.color)) {
          trimmedRect = next;
          peeled = true;
        }
      }
    }
  }

  // 若剥完纯色外边，再向内缩 1px 探一次主体色（避开抗锯齿白边干扰），并要求高占比 + 四角四边均以同色为主才认作实心品牌底块
  const probeRect: PixelRect =
    peeled && trimmedRect.w >= 6 && trimmedRect.h >= 6
      ? { x: trimmedRect.x + 1, y: trimmedRect.y + 1, w: trimmedRect.w - 2, h: trimmedRect.h - 2 }
      : trimmedRect;
  const rawInner = detectEdgeColor(rgba, width, height, probeRect, 0.8);
  const innerEdge: EdgeAnalysis =
    rawInner.kind === 'solid' && edgesAndCornersMatchColor(rgba, width, probeRect, rawInner.color)
      ? rawInner
      : rawInner.kind === 'transparent'
        ? rawInner
        : { kind: 'mixed' };
  const bgSeedColor: Rgb = fullEdge.kind === 'solid' ? fullEdge.color : outerEdge.kind === 'solid' ? outerEdge.color : [255, 255, 255];

  let mode: IconFormatMode = 'fit';
  let fillColor = innerEdge.kind === 'solid' ? innerEdge.hex : outerEdge.kind === 'solid' ? outerEdge.hex : '#ffffff';
  let padding = 0.1;

  if (innerEdge.kind === 'solid' && !innerEdge.isLightNeutral) {
    // 典型场景：带白边的实心品牌色方块（如酒红底标）或整块纯色底标 -> 自动铺满四边
    mode = 'bleed';
    fillColor = innerEdge.hex;
    padding = 0;
  } else if (fullEdge.kind === 'solid' && fullEdge.isLightNeutral) {
    // 原始画布外沿为白底/浅灰底的图形或文字：自动洪水去底并留 10% 居中安全边距（透明底上的白色字标不会触发去底）
    mode = 'remove-bg';
    fillColor = '#ffffff';
    padding = 0.1;
  } else if (outerEdge.kind === 'solid' && !outerEdge.isLightNeutral) {
    // 原本就是品牌纯色底（非白底）：延展铺满四边
    mode = 'bleed';
    fillColor = outerEdge.hex;
    padding = 0;
  } else {
    // 透明底或复杂底图：裁掉多余空白后等比居中留安全边距
    mode = 'fit';
    padding = 0.08;
  }

  // 若剥掉 1px 抗锯齿杂边能让品牌色铺满更干净，微收 1px
  if (peeled && mode === 'bleed' && trimmedRect.w >= 8 && trimmedRect.h >= 8) {
    trimmedRect = { x: trimmedRect.x + 1, y: trimmedRect.y + 1, w: trimmedRect.w - 2, h: trimmedRect.h - 2 };
  }

  return {
    width,
    height,
    fullRect,
    alphaRect,
    trimmedRect,
    outerEdge,
    innerEdge,
    bgSeedColor,
    recommended: {
      trimmed: true,
      mode,
      fillColor,
      tolerance: 32,
      padding,
      zoom: 1,
      offsetX: 0,
      offsetY: 0,
      aspect: defaultAspect,
    },
  };
}

/** 恢复原图对应的状态（不裁边、不去底、不填充、无缩放平移） */
export function originalFormatState(defaultAspect: IconAspect = 'square'): IconFormatState {
  return {
    trimmed: false,
    mode: 'fit',
    fillColor: '#ffffff',
    tolerance: 32,
    padding: 0,
    zoom: 1,
    offsetX: 0,
    offsetY: 0,
    aspect: defaultAspect,
  };
}

export interface CanvasPlacement {
  outW: number;
  outH: number;
  src: PixelRect;
  dst: { x: number; y: number; w: number; h: number };
}

/** 计算给定规整参数在目标画布上的精确源/目标绘制区域 */
export function computePlacement(analysis: IconAnalysis, state: IconFormatState, maxSize: number): CanvasPlacement {
  const src = state.trimmed ? analysis.trimmedRect : analysis.fullRect;
  const ratio = src.w / Math.max(1, src.h);

  let outW = maxSize;
  let outH = maxSize;
  if (state.aspect === 'wide') {
    if (ratio >= 1) {
      outW = maxSize;
      outH = Math.max(Math.round(maxSize * 0.25), Math.min(maxSize, Math.round(maxSize / ratio)));
    } else {
      outH = maxSize;
      outW = Math.max(Math.round(maxSize * 0.25), Math.min(maxSize, Math.round(maxSize * ratio)));
    }
  }

  const pad = Math.max(0, Math.min(0.3, state.padding));
  const availW = outW * (1 - pad * 2);
  const availH = outH * (1 - pad * 2);
  const baseScale = Math.min(availW / Math.max(1, src.w), availH / Math.max(1, src.h));
  const scale = baseScale * Math.max(0.25, Math.min(4, state.zoom));
  const dw = src.w * scale;
  const dh = src.h * scale;
  const dx = (outW - dw) / 2 + state.offsetX * outW;
  const dy = (outH - dh) / 2 + state.offsetY * outH;

  return {
    outW,
    outH,
    src,
    dst: { x: dx, y: dy, w: dw, h: dh },
  };
}
