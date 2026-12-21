// 插件页 ui.navigate 的宿主侧出口：App 注册「打开某个订阅详情」的方法，插件页只能经这里打开非代付订阅。
// 打开后在整个视口盖一层 500 ms 的透明点击屏蔽，详情页刚出现时插件无法靠时机诱导用户点到按钮（时机型点击劫持）。
let opener: ((id: string) => void) | undefined;

export const NAVIGATE_SHIELD_MS = 500;

/** App 挂载时注册，卸载时传 undefined 取消 */
export function setSubscriptionOpener(fn: ((id: string) => void) | undefined): void {
  opener = fn;
}

/** 透明屏蔽层：吞掉这段时间内的点击、触摸与键盘回车，时间到自行移除 */
export function armClickShield(ms = NAVIGATE_SHIELD_MS): void {
  const el = document.createElement('div');
  el.className = 'plg-click-shield';
  el.setAttribute('aria-hidden', 'true');
  // 内联样式：不依赖按需加载的插件样式表
  el.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:transparent;touch-action:none';
  const swallow = (e: Event) => {
    e.preventDefault();
    e.stopPropagation();
  };
  for (const type of ['pointerdown', 'pointerup', 'click', 'touchstart', 'mousedown']) el.addEventListener(type, swallow, true);
  const keys = (e: KeyboardEvent) => {
    if (e.key === 'Enter' || e.key === ' ') swallow(e);
  };
  document.addEventListener('keydown', keys, true);
  document.body.appendChild(el);
  setTimeout(() => {
    el.remove();
    document.removeEventListener('keydown', keys, true);
  }, ms);
}

/** 打开订阅详情并加屏蔽；没有注册方法时什么都不做 */
export function openSubscriptionShielded(id: string): void {
  if (!opener) return;
  armClickShield();
  opener(id);
}
