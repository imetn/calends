import { STACK_TUCK, stackOrigin, type StackPath } from '../../../../shared/wallet-stack.ts';

export const calm = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

/** 一张卡此刻要去的位置 */
export interface StackTarget {
  x: number;
  y: number;
  w: number;
  h: number;
  /** 不透明度；收起的卡是 0 */
  o: number;
  /** 晚多少毫秒出发，让几层卡依次插进去 */
  wait: number;
  /** 站在哪一侧；换到另一侧时不横穿画面 */
  side?: -1 | 1;
  /** 跟手拖动时跟着走多少 */
  follow: number;
}

const KEYS = ['x', 'y', 'w', 'h', 'o'] as const;
type Values = Record<(typeof KEYS)[number], number>;
interface Card {
  el: HTMLElement;
  now: Values;
  speed: Values;
  target: StackTarget;
  hold: number;
}

const still = (): Values => ({ x: 0, y: 0, w: 0, h: 0, o: 0 });
/** 位移稍有回弹，尺寸和透明度不过冲 */
const STIFFNESS = 220;
const damping = (key: (typeof KEYS)[number]) => (key === 'x' || key === 'y' ? 24 : 30);

/**
 * 卡片在三种站位之间移动的弹簧。每个账户从头到尾是同一个元素，换选中的账户时从当前位置接着走，
 * 连点几下也不会跳。直接写元素样式，不经过 React 渲染。
 */
export class StackMotion {
  private cards = new Map<string, Card>();
  private frame = 0;
  private last = 0;
  private pan = 0;

  place(host: HTMLElement, targets: ReadonlyMap<string, StackTarget>, jump: boolean) {
    const now = performance.now();
    const seen = new Set<string>();
    host.querySelectorAll<HTMLElement>('[data-acct]').forEach((el) => {
      const id = el.dataset.acct!;
      const target = targets.get(id);
      if (!target) return;
      seen.add(id);
      const card = this.cards.get(id);
      if (!card || card.el !== el || jump) {
        this.cards.set(id, { el, now: { x: target.x, y: target.y, w: target.w, h: target.h, o: target.o }, speed: still(), target, hold: 0 });
        return;
      }
      if (card.target.side && target.side && card.target.side !== target.side && target.o) {
        // 从一头绕到另一头：在新的一侧淡入
        card.now = { ...card.now, x: target.x + target.side * 50, y: target.y, o: 0 };
        card.speed = still();
      }
      card.hold = card.target.side && target.side ? 0 : now + target.wait;
      card.target = target;
    });
    for (const id of this.cards.keys()) if (!seen.has(id)) this.cards.delete(id);
    if (jump) this.paint();
    else this.kick();
  }

  /** 左右拖动时整排跟手 */
  drag(dx: number) {
    this.pan = dx;
    this.kick();
  }

  stop() {
    cancelAnimationFrame(this.frame);
    this.frame = 0;
  }

  private kick() {
    if (this.frame) return;
    this.last = performance.now();
    this.frame = requestAnimationFrame(this.step);
  }

  private paint() {
    for (const { el, now } of this.cards.values()) {
      el.style.transform = `translate3d(${now.x}px, ${now.y}px, 0)`;
      el.style.width = `${Math.max(0, now.w)}px`;
      el.style.height = `${Math.max(0, now.h)}px`;
      el.style.opacity = String(Math.max(0, Math.min(1, now.o)));
      el.style.visibility = now.o < 0.01 ? 'hidden' : '';
    }
  }

  private step = (time: number) => {
    let left = Math.min(0.05, (time - this.last) / 1000);
    this.last = time;
    const goal = (c: Card, k: (typeof KEYS)[number]) => (k === 'x' ? c.target.x + this.pan * c.target.follow : c.target[k]);
    while (left > 0) {
      const dt = Math.min(0.008, left);
      left -= dt;
      for (const c of this.cards.values()) {
        if (time < c.hold) continue;
        for (const k of KEYS) {
          c.speed[k] += (STIFFNESS * (goal(c, k) - c.now[k]) - damping(k) * c.speed[k]) * dt;
          c.now[k] += c.speed[k] * dt;
        }
      }
    }
    let moving = false;
    for (const c of this.cards.values()) {
      const settled = time >= c.hold && KEYS.every((k) => Math.abs(goal(c, k) - c.now[k]) < (k === 'o' ? 0.005 : 0.15) && Math.abs(c.speed[k]) < 2);
      if (!settled) moving = true;
      else {
        for (const k of KEYS) c.now[k] = goal(c, k);
        c.speed = still();
      }
    }
    this.paint();
    this.frame = moving ? requestAnimationFrame(this.step) : 0;
  };
}

/** 触控板一次报几个像素，鼠标滚轮一格报一百上下 */
const FINE = 50;

/**
 * 滚轮换卡：鼠标滚一格换一张；触控板按滑过的距离换，松手后的惯性按固定节奏慢慢翻，不会一下窜过去好几张。
 */
export class WheelSteps {
  private sum = 0;
  private at = -Infinity;
  private turned = -Infinity;

  /** 返回这一下该换几张（-1、0、1） */
  push(delta: number, time: number): number {
    if (time - this.at > 200 || this.sum * delta < 0) this.sum = 0;
    this.at = time;
    const fine = Math.abs(delta) < FINE;
    const need = fine ? 120 : 60;
    this.sum = Math.max(-need, Math.min(need, this.sum + delta));
    if (Math.abs(this.sum) < need || time - this.turned < (fine ? 170 : 90)) return 0;
    const by = Math.sign(this.sum);
    this.sum = 0;
    this.turned = time;
    return by;
  }

  /** 还差多少换下一张，-1 到 1；触控板慢慢滑时整排跟着挪一点 */
  get pull(): number {
    return this.sum / 120;
  }
}

/** 亮出这几条路径：经过的账户、余额和订阅留着，其余变淡。直接改属性，不重新渲染 */
export function markLit(host: HTMLElement, on: readonly StackPath[]) {
  const keys = new Set(on.map((p) => p.key));
  const ids = new Set(on.flatMap((p) => p.hops.flatMap((h) => [h.id, h.pocket])));
  const origins = new Set(on.map(stackOrigin));
  host.toggleAttribute('data-lit', keys.size > 0);
  host.querySelectorAll<HTMLElement>('[data-row]').forEach((x) => x.toggleAttribute('data-hit', keys.has(x.dataset.row!)));
  host.querySelectorAll<HTMLElement>('[data-acct]').forEach((x) => x.toggleAttribute('data-hit', ids.has(x.dataset.acct!)));
  host.querySelectorAll<HTMLElement>('[data-pocket]').forEach((x) => x.toggleAttribute('data-hit', origins.has(x.dataset.pocket!)));
}

export type CardSpots = ReadonlyMap<string, DOMRect>;

/** 单张和总览互相切换：切走前记下每张卡在屏幕上的位置，新画面从那里接着动；记一次用一次 */
export class CardFlight {
  private spots?: CardSpots;

  /** 同一个账户出现几次时取第一处 */
  leave(host: HTMLElement) {
    const spots = new Map<string, DOMRect>();
    host.querySelectorAll<HTMLElement>('[data-acct]').forEach((el) => {
      if (!spots.has(el.dataset.acct!) && el.style.visibility !== 'hidden') spots.set(el.dataset.acct!, el.getBoundingClientRect());
    });
    this.spots = calm() ? undefined : spots;
  }

  take(): CardSpots | undefined {
    const { spots } = this;
    this.spots = undefined;
    return spots;
  }
}

/** 元素相对舞台的位置：不受正在播的位移动画影响 */
export function offsetWithin(el: HTMLElement, host: HTMLElement) {
  let x = 0;
  let y = 0;
  let node: HTMLElement | null = el;
  while (node && node !== host) {
    x += node.offsetLeft;
    y += node.offsetTop;
    node = node.offsetParent as HTMLElement | null;
  }
  return { x, y, w: el.offsetWidth, h: el.offsetHeight };
}

const EASE = 'cubic-bezier(0.2, 0.9, 0.25, 1)';

const UNROLL = [
  { clipPath: 'inset(0 -8px 100% -8px)', transform: `translateY(-${STACK_TUCK - 4}px)`, opacity: 0.2 },
  { clipPath: 'inset(0 -8px -8px -8px)', transform: 'none', opacity: 1 },
];

/** 打开总览：每张卡从刚才的站位飞到自己那一组，账单随后从卡下面吐出来 */
export function playSpread(host: HTMLElement, from: CardSpots) {
  host.querySelectorAll<HTMLElement>('.wk-lane').forEach((lane, i) => {
    const delay = Math.min(i, 9) * 28;
    const head = lane.querySelector<HTMLElement>(':scope > [data-acct]');
    const was = head && from.get(head.dataset.acct!);
    if (was) {
      const to = head.getBoundingClientRect();
      const move = `translate(${was.left - to.left}px, ${was.top - to.top}px) scale(${was.width / to.width})`;
      head.animate([{ transform: move }, { transform: 'none' }], { duration: 560, delay, easing: EASE, fill: 'backwards' });
    } else lane.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 320, delay: delay + 160, fill: 'backwards' });
    lane.querySelector(':scope > .wk-paper')?.animate(UNROLL, { duration: 520, delay: delay + 200, easing: EASE, fill: 'backwards' });
  });
}

/** 换了选中的账户：账单像小票一样从卡下面吐出来，托盘高度跟着变，卡面扫过一道光 */
export function playTray(host: HTMLElement, from: number) {
  host.querySelectorAll<HTMLElement>('.wk-groups > *').forEach((group, i) => {
    group
      .querySelectorAll<HTMLElement>(':scope > .wk-paper')
      .forEach((paper) => paper.animate(UNROLL, { duration: 520, delay: 110 + Math.min(i, 6) * 55, easing: EASE, fill: 'backwards' }));
  });
  const tray = host.querySelector<HTMLElement>('.wk-tray');
  const to = tray?.offsetHeight ?? 0;
  if (tray && from && Math.abs(to - from) > 2) tray.animate([{ height: `${from}px` }, { height: `${to}px` }], { duration: 380, easing: EASE });
  host.querySelector('.wk-acct.center .wk-shine')?.animate([{ transform: 'translateX(-105%)' }, { transform: 'translateX(175%)' }], {
    duration: 900,
    delay: 160,
    easing: 'ease-in-out',
  });
}
