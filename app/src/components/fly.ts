import { flushSync } from 'react-dom';

const seen = (el: Element) => {
  const b = el.getBoundingClientRect();
  return b.width > 0 && b.bottom > 0 && b.top < innerHeight && b.right > 0 && b.left < innerWidth && getComputedStyle(el).visibility !== 'hidden';
};
const topScrim = () => [...document.querySelectorAll<HTMLElement>('.scrim:not(.covered)')].at(-1);

/** 上次是从哪里点开的：同一张卡、同一个订阅在页面上可能出现好几处，关掉时回到点的那一处 */
const origins = new Map<string, WeakRef<Element>>();
/** 刚点的元素。只认一秒内的：之后用键盘、命令面板打开的，和它无关 */
let pressed: { el: Element; at: number } | null = null;
if (typeof document !== 'undefined')
  document.addEventListener('click', (e) => (pressed = e.target instanceof Element ? { el: e.target, at: performance.now() } : null), true);

/** 露在最上面的那一层里，标着这个名字的元素 */
function find(name: string): HTMLElement | undefined {
  const marks = [...(topScrim() ?? document).querySelectorAll<HTMLElement>('[data-fly]')].filter((x) => x.dataset.fly === name);
  const near = pressed && performance.now() - pressed.at < 1000 ? pressed.el.closest('button, [role="button"], a, tr, li') : null;
  const from = origins.get(name)?.deref();
  const pick = marks.find((x) => near?.contains(x)) ?? marks.find((x) => x === from) ?? marks.find(seen);
  return pick && seen(pick) ? pick : undefined;
}

/** 正在飞的这一次：起名的元素、点开后藏起来的原件都记在这里。手快时后一次会顶掉前一次，前一次只管把状态更新完，不再起名 */
let current: { named: HTMLElement[]; lifted?: HTMLElement } | undefined;
const clear = () => {
  current?.named.splice(0).forEach((el) => (el.style.viewTransitionName = ''));
  if (current?.lifted) current.lifted.style.opacity = '';
  if (current) current.lifted = undefined;
};

/** 正在飞：这时叠上来的弹窗由过渡带出来，自己不再播入场动画 */
export const flying = () => current !== undefined;

let still = false;
/** 弹窗已经跟着手指滑出去了：直接关掉，不再把它拍下来飞一遍 */
export function withoutFly(close: () => void) {
  still = true;
  try {
    close();
  } finally {
    still = false;
  }
}

/**
 * 打开、关闭弹窗时，同一张卡（同一个订阅图标）从原来的位置移到新的位置，看得出是把它拿近了看，不是换了个窗口。
 * 用浏览器的视图过渡；不支持、开了「减少动态效果」或没有可接的元素时，直接切换。closing：这是在关掉一层
 */
export function fly(name: string, update: () => void, closing = false) {
  if (still || !document.startViewTransition || matchMedia('(prefers-reduced-motion: reduce)').matches) return update();
  if (closing) pressed = null;
  const from = find(name);
  const scrim = topScrim();
  if (!from && !scrim) return update();
  if (from && !closing) origins.set(name, new WeakRef(from));

  clear();
  const me: NonNullable<typeof current> = (current = { named: [] });
  const put = (el: HTMLElement | undefined | null, as: string) => {
    if (!el) return;
    el.style.viewTransitionName = as;
    me.named.push(el);
  };
  const as = name.startsWith('method') ? 'fly-card' : 'fly-icon';
  put(from, as);
  // 关掉最后一层时背景的遮罩也一起淡出；还有别的层时遮罩不动，只淡出这个弹窗
  const last = closing && document.querySelectorAll('.scrim').length === 1;
  const sheetAs = last ? 'fly-scrim' : 'fly-sheet';
  put(last ? scrim : scrim?.querySelector<HTMLElement>('.sheet'), sheetAs);
  document.documentElement.classList.add('vt-fly');
  const transition = document.startViewTransition(() => {
    if (current === me) clear();
    flushSync(update);
    if (current !== me) return;
    pressed = null;
    const to = find(name);
    put(to, as);
    // 卡已经拿起来了，原处不再留一张一样的；落定后放回去，那时它在弹窗和遮罩下面
    if (!closing && !scrim && from && to && to !== from) {
      from.style.opacity = '0';
      me.lifted = from;
    }
    // 两层弹窗之间换：新旧两张共用一个名字，外框从旧的位置、大小变到新的，不是两张叠着换
    if (scrim && !last) put(topScrim()?.querySelector<HTMLElement>('.sheet'), sheetAs);
  });
  // 被后一次顶掉、页面切到后台时浏览器会跳过动画，这不是错误：状态照样更新
  transition.ready.catch(() => {});
  void transition.finished
    .catch(() => {})
    .finally(() => {
      if (current !== me) return;
      clear();
      current = undefined;
      document.documentElement.classList.remove('vt-fly');
    });
}
