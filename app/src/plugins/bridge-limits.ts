// 插件页桥接的宿主侧限制：纯函数与常量，页面组件与测试共用。插件页与引导脚本共享同一个 window，
// 引导页里的检查都可被插件绕过，真正的清洗、夹紧与频控只在这里做。
import { PAGE_THEME_TOKENS, isSafeTokenValue } from '../../../shared/plugin-contract.ts';

/** 宿主侧调用限制 */
export const PAGE_CALL_TIMEOUT_MS = 15_000;
export const PAGE_MAX_INFLIGHT = 16;
export const PAGE_CALLS_PER_SECOND = 20;
export const PAGE_MIN_HEIGHT = 320;
export const PAGE_MAX_HEIGHT = 8000;
export const TOAST_MAX_CHARS = 120;
/** 单条桥接消息（调用参数）序列化后的上限：宿主侧再核对一次，引导页里的同名检查不可信 */
export const PAGE_MAX_PAYLOAD_BYTES = 64 * 1024;
/** 创建提案的请求超时；之后等用户确认的那一步不计时 */
export const PROPOSAL_CREATE_TIMEOUT_MS = 15_000;
const TOAST_TONES = ['info', 'success', 'warning'] as const;
// 控制字符、阿拉伯字母标记、零宽字符与 Unicode 双向覆盖字符：拿来伪造系统提示或倒序显示（与 hasControlChar 同一套）
// eslint-disable-next-line no-control-regex
export const UNSAFE_TOAST_CHARS = /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;

/** 调用参数序列化后的字节数；不可序列化（循环引用等）返回 Infinity */
export function payloadBytes(v: unknown): number {
  try {
    return new TextEncoder().encode(JSON.stringify(v ?? null)).byteLength;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

/** 每秒频控：滑动窗口里已有 limit 次就拒绝；通过时记下这一次 */
export function takeRate(recent: number[], now: number, limit: number): boolean {
  while (recent.length && now - recent[0] >= 1000) recent.shift();
  if (recent.length >= limit) return false;
  recent.push(now);
  return true;
}

/** 宿主计算好的主题令牌：只取白名单里有值、值安全的 */
export function readThemeTokens(root: HTMLElement = document.documentElement): Record<string, string> {
  const cs = getComputedStyle(root);
  const out: Record<string, string> = {};
  for (const k of PAGE_THEME_TOKENS) {
    const v = cs.getPropertyValue(k).trim();
    if (isSafeTokenValue(v)) out[k] = v;
  }
  return out;
}

/** 插件提示文字的清洗：去掉控制与双向字符，超长、空或非法语气直接拒绝 */
export function cleanToast(message: unknown, tone: unknown): { text: string; tone: (typeof TOAST_TONES)[number] } {
  if (typeof message !== 'string') throw new Error('invalid message');
  const text = message.replace(UNSAFE_TOAST_CHARS, '').trim();
  if (!text) throw new Error('empty message');
  if ([...text].length > TOAST_MAX_CHARS) throw new Error('message too long');
  const tn = tone === undefined ? 'info' : tone;
  if (!(TOAST_TONES as readonly unknown[]).includes(tn)) throw new Error('invalid tone');
  return { text, tone: tn as (typeof TOAST_TONES)[number] };
}

/** 页面高度：有限正数，夹到 [320, 8000]；其余拒绝 */
export function clampPageHeight(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) throw new Error('invalid height');
  return Math.round(Math.min(PAGE_MAX_HEIGHT, Math.max(PAGE_MIN_HEIGHT, raw)));
}

/** 帧在视口里的矩形（getBoundingClientRect 的子集） */
export interface FrameRect {
  top: number;
  left: number;
  right: number;
  bottom: number;
}
/** 插件弹窗最少按这么高的可见区域居中：帧几乎滚出视口时也不把弹窗压扁 */
export const MODAL_MIN_VISIBLE = 240;

/** ui.setModal 的回复：从帧顶部到视口底边的可用高度，插件据此撑开帧并把弹窗居中，短页面也不会把弹窗底边裁掉 */
export function modalViewport(rect: FrameRect, viewportHeight: number) {
  const top = Math.max(0, rect.top);
  return {
    ok: true,
    visibleTop: Math.round(Math.max(0, -rect.top)),
    visibleHeight: Math.round(Math.max(MODAL_MIN_VISIBLE, viewportHeight - top)),
    viewportHeight: Math.round(viewportHeight),
  };
}

/** 帧外围的四条遮罩（上、下、左、右）：正好铺满帧以外的视口，互不重叠、不压到帧上 */
export function modalVeils(rect: FrameRect): CSSRect[] {
  const top = Math.max(0, rect.top);
  const bottom = Math.max(top, rect.bottom);
  const side = bottom - top;
  return [
    { top: 0, left: 0, right: 0, height: top },
    { top: bottom, left: 0, right: 0, bottom: 0 },
    { top, left: 0, width: Math.max(0, rect.left), height: side },
    { top, left: Math.max(0, rect.right), right: 0, height: side },
  ];
}
export interface CSSRect {
  top: number;
  left: number;
  right?: number;
  bottom?: number;
  width?: number;
  height?: number;
}
