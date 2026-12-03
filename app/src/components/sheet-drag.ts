// 移动端底部弹层下滑关闭（iOS 风格）：从顶部标题区或把手向下拖动，1:1 跟随手指、背景遮罩渐淡，
// 松手时按位移或下甩速度决定滑出关闭还是回弹复位；不干扰内部滚动、横向滑动、输入框与按钮点击。

export const DRAG_START_PX = 8;
export const FLICK_VELOCITY = 0.45; // px/ms（约 450 px/s）
export const FLICK_MIN_PX = 28;
export const DISMISS_MAX_PX = 120;
export const DISMISS_RATIO = 0.25;
const VELOCITY_WINDOW_MS = 90;
const SETTLE_FALLBACK_MS = 280;

export interface DragSample {
  y: number;
  t: number;
}

/** 向下拖动位移：不允许把贴底弹层向上拉离屏幕底边 */
export function clampDragOffset(dy: number): number {
  return dy > 0 ? dy : 0;
}

/** 背景遮罩不透明度比例（1 → 0），只淡化背景而不影响弹层本体 */
export function dragFade(offset: number, height: number): number {
  const span = Math.max(height, 240);
  return Math.max(0, 1 - Math.min(1, clampDragOffset(offset) / span));
}

/** 取最近一段采样窗口内的向下速度（px/ms），用于识别轻甩关闭 */
export function dragVelocity(samples: ReadonlyArray<DragSample>): number {
  if (samples.length < 2) return 0;
  const last = samples[samples.length - 1];
  let first = samples[samples.length - 2];
  for (let i = samples.length - 2; i >= 0; i--) {
    if (last.t - samples[i].t > VELOCITY_WINDOW_MS) break;
    first = samples[i];
  }
  const dt = last.t - first.t;
  if (dt <= 0) return 0;
  return (last.y - first.y) / dt;
}

/** 达到 25% 高度（上限 120px）或明显向下快甩（>= 0.45 px/ms 且位移 >= 28px）即关闭 */
export function shouldDismissSheet(offset: number, height: number, velocity: number): boolean {
  const y = clampDragOffset(offset);
  const threshold = Math.min(DISMISS_MAX_PX, Math.max(height, 160) * DISMISS_RATIO);
  return y >= threshold || (velocity >= FLICK_VELOCITY && y >= FLICK_MIN_PX);
}

/** 输入类控件保留原生光标/选区交互，不拦截拖动手势 */
export function isDragInputTarget(target: EventTarget | null): boolean {
  if (!target || typeof (target as Element).closest !== 'function') return false;
  return !!(target as Element).closest('input, textarea, select, [contenteditable="true"]');
}

export interface SheetDragOptions {
  sheet: HTMLElement;
  scrim: HTMLElement | null;
  enabled: () => boolean;
  canStart: (target: EventTarget | null, clientY: number) => boolean;
  onDismiss: () => void;
}

export function attachSheetDrag({ sheet, scrim, enabled, canStart, onDismiss }: SheetDragOptions): () => void {
  let active = false;
  let locked = false;
  let closing = false;
  let suppressClick = false;
  let startX = 0;
  let startY = 0;
  let offset = 0;
  let height = 0;
  let samples: DragSample[] = [];
  let settleTimer: ReturnType<typeof setTimeout> | undefined;
  let clearSuppressTimer: ReturnType<typeof setTimeout> | undefined;

  const clearSettle = () => {
    if (settleTimer !== undefined) {
      clearTimeout(settleTimer);
      settleTimer = undefined;
    }
  };

  const resetStyles = () => {
    delete sheet.dataset.dragging;
    delete sheet.dataset.settling;
    sheet.style.transform = '';
    if (scrim) {
      delete scrim.dataset.settling;
      scrim.style.removeProperty('--drag-fade');
    }
  };

  const applyFrame = (y: number) => {
    offset = y;
    sheet.style.transform = y > 0 ? `translate3d(0, ${y}px, 0)` : '';
    scrim?.style.setProperty('--drag-fade', String(dragFade(y, height)));
  };

  const finishClose = () => {
    clearSettle();
    resetStyles();
    onDismiss();
  };

  const snapBack = () => {
    clearSettle();
    delete sheet.dataset.dragging;
    sheet.dataset.settling = 'true';
    if (scrim) scrim.dataset.settling = 'true';
    sheet.style.transform = 'translate3d(0, 0, 0)';
    scrim?.style.setProperty('--drag-fade', '1');
    const done = () => {
      sheet.removeEventListener('transitionend', onEnd);
      clearSettle();
      resetStyles();
    };
    const onEnd = (e: TransitionEvent) => {
      if (e.target === sheet && e.propertyName === 'transform') done();
    };
    sheet.addEventListener('transitionend', onEnd);
    settleTimer = setTimeout(done, SETTLE_FALLBACK_MS);
  };

  const slideOut = () => {
    closing = true;
    clearSettle();
    delete sheet.dataset.dragging;
    const reduced = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (reduced) {
      finishClose();
      return;
    }
    sheet.dataset.settling = 'true';
    if (scrim) scrim.dataset.settling = 'true';
    const exitY = Math.max(height, sheet.getBoundingClientRect().height, 240) + 24;
    sheet.style.transform = `translate3d(0, ${exitY}px, 0)`;
    scrim?.style.setProperty('--drag-fade', '0');
    const onEnd = (e: TransitionEvent) => {
      if (e.target === sheet && e.propertyName === 'transform') {
        sheet.removeEventListener('transitionend', onEnd);
        finishClose();
      }
    };
    sheet.addEventListener('transitionend', onEnd);
    settleTimer = setTimeout(() => {
      sheet.removeEventListener('transitionend', onEnd);
      finishClose();
    }, SETTLE_FALLBACK_MS);
  };

  const onTouchStart = (e: TouchEvent) => {
    if (closing || !enabled() || e.touches.length !== 1) return;
    const touch = e.touches[0];
    if (!canStart(e.target, touch.clientY)) return;
    clearSettle();
    delete sheet.dataset.settling;
    if (scrim) delete scrim.dataset.settling;
    active = true;
    locked = false;
    startX = touch.clientX;
    startY = touch.clientY;
    offset = 0;
    height = sheet.getBoundingClientRect().height;
    samples = [{ y: touch.clientY, t: e.timeStamp || Date.now() }];
  };

  const onTouchMove = (e: TouchEvent) => {
    if (!active || closing) return;
    if (e.touches.length !== 1) {
      active = false;
      if (locked) snapBack();
      return;
    }
    const touch = e.touches[0];
    const dx = touch.clientX - startX;
    const dy = touch.clientY - startY;
    if (!locked) {
      // 横向滑动优先放行；向下超过死区且纵向占优才进入拖动关闭
      if (Math.abs(dx) > DRAG_START_PX && Math.abs(dx) >= Math.abs(dy)) {
        active = false;
        return;
      }
      if (dy <= DRAG_START_PX || dy <= Math.abs(dx) * 1.15) return;
      locked = true;
      sheet.dataset.dragging = 'true';
    }
    if (e.cancelable) e.preventDefault();
    const now = e.timeStamp || Date.now();
    samples.push({ y: touch.clientY, t: now });
    if (samples.length > 8) samples = samples.slice(-8);
    applyFrame(clampDragOffset(dy));
  };

  const endGesture = (cancelled: boolean) => {
    if (!active) return;
    active = false;
    if (!locked) return;
    locked = false;
    // 刚完成一次真实拖动，吞掉松手后的合成 click，避免误触标题栏按钮
    suppressClick = true;
    clearTimeout(clearSuppressTimer);
    clearSuppressTimer = setTimeout(() => {
      suppressClick = false;
    }, 300);
    if (!cancelled && shouldDismissSheet(offset, height, dragVelocity(samples))) slideOut();
    else snapBack();
  };

  const onTouchEnd = () => endGesture(false);
  const onTouchCancel = () => endGesture(true);
  const onClickCapture = (e: MouseEvent) => {
    if (!suppressClick) return;
    suppressClick = false;
    e.preventDefault();
    e.stopPropagation();
  };

  sheet.addEventListener('touchstart', onTouchStart, { passive: true });
  sheet.addEventListener('touchmove', onTouchMove, { passive: false });
  sheet.addEventListener('touchend', onTouchEnd, { passive: true });
  sheet.addEventListener('touchcancel', onTouchCancel, { passive: true });
  sheet.addEventListener('click', onClickCapture, true);

  return () => {
    clearSettle();
    clearTimeout(clearSuppressTimer);
    sheet.removeEventListener('touchstart', onTouchStart);
    sheet.removeEventListener('touchmove', onTouchMove);
    sheet.removeEventListener('touchend', onTouchEnd);
    sheet.removeEventListener('touchcancel', onTouchCancel);
    sheet.removeEventListener('click', onClickCapture, true);
    resetStyles();
  };
}
