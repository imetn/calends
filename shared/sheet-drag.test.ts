import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  attachSheetDrag,
  clampDragOffset,
  DISMISS_MAX_PX,
  dragFade,
  dragVelocity,
  FLICK_MIN_PX,
  isDragInputTarget,
  shouldDismissSheet,
} from '../app/src/components/sheet-drag.ts';

test('clampDragOffset keeps bottom sheets anchored when pulled upward', () => {
  assert.equal(clampDragOffset(-80), 0);
  assert.equal(clampDragOffset(0), 0);
  assert.equal(clampDragOffset(64), 64);
});

test('dragFade smoothly scales backdrop opacity between 1 and 0', () => {
  assert.equal(dragFade(0, 600), 1);
  assert.equal(dragFade(-30, 600), 1);
  assert.equal(dragFade(300, 600), 0.5);
  assert.equal(dragFade(700, 600), 0);
  // Short sheets still use a 240px floor so small drags do not make the scrim vanish abruptly
  assert.equal(dragFade(120, 120), 0.5);
});

test('dragVelocity uses the recent sample window for downward flick speed', () => {
  assert.equal(dragVelocity([]), 0);
  assert.equal(dragVelocity([{ y: 100, t: 1000 }]), 0);
  // Slow drift followed by a fast final flick should reflect the final flick
  const v = dragVelocity([
    { y: 100, t: 1000 },
    { y: 110, t: 1300 },
    { y: 140, t: 1340 },
    { y: 185, t: 1380 },
  ]);
  assert.ok(v > 0.8, `expected fast downward velocity, got ${v}`);
  assert.ok(
    dragVelocity([
      { y: 200, t: 1000 },
      { y: 160, t: 1050 },
    ]) < 0,
  );
});

test('shouldDismissSheet closes on distance threshold or intentional downward flick', () => {
  // Tall sheet: capped at DISMISS_MAX_PX (120px)
  assert.equal(shouldDismissSheet(DISMISS_MAX_PX, 720, 0), true);
  assert.equal(shouldDismissSheet(DISMISS_MAX_PX - 1, 720, 0.1), false);
  // Short sheet (300px): 25% = 75px
  assert.equal(shouldDismissSheet(75, 300, 0), true);
  assert.equal(shouldDismissSheet(70, 300, 0.1), false);
  // Quick flick dismisses once offset reaches FLICK_MIN_PX
  assert.equal(shouldDismissSheet(FLICK_MIN_PX, 720, 0.5), true);
  // Tiny twitch with high velocity must not close accidentally
  assert.equal(shouldDismissSheet(FLICK_MIN_PX - 1, 720, 1.5), false);
  // Upward release after small drag snaps back
  assert.equal(shouldDismissSheet(40, 720, -0.8), false);
});

test('isDragInputTarget excludes editable controls and allows header elements', () => {
  const mk = (match: boolean) => ({ closest: () => (match ? {} : null) }) as unknown as EventTarget;
  assert.equal(isDragInputTarget(null), false);
  assert.equal(isDragInputTarget(mk(true)), true);
  assert.equal(isDragInputTarget(mk(false)), false);
});

test('attachSheetDrag tracks downward header drag, fades scrim, suppresses post-drag click, and calls onDismiss', () => {
  const listeners = new Map<string, Set<(e: any) => void>>();
  const props = new Map<string, string>();
  const sheet = {
    dataset: {} as Record<string, string>,
    style: { transform: '' },
    getBoundingClientRect: () => ({ top: 100, height: 600 }),
    addEventListener(type: string, fn: (e: any) => void) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener(type: string, fn: (e: any) => void) {
      listeners.get(type)?.delete(fn);
    },
  } as unknown as HTMLElement;
  const scrim = {
    dataset: {} as Record<string, string>,
    style: {
      setProperty: (k: string, v: string) => props.set(k, v),
      removeProperty: (k: string) => props.delete(k),
    },
  } as unknown as HTMLElement;

  const fire = (type: string, event: any) => {
    for (const fn of Array.from(listeners.get(type) ?? [])) fn(event);
  };

  let dismissed = 0;
  const detach = attachSheetDrag({
    sheet,
    scrim,
    enabled: () => true,
    canStart: (target) => target === 'head',
    onDismiss: () => dismissed++,
  });

  // 1. Touch on body (canStart false) does nothing
  fire('touchstart', { target: 'body', touches: [{ clientX: 100, clientY: 200 }], timeStamp: 10 });
  fire('touchmove', { touches: [{ clientX: 100, clientY: 400 }], timeStamp: 50, cancelable: true, preventDefault() {} });
  fire('touchend', {});
  assert.equal(sheet.style.transform, '');
  assert.equal(dismissed, 0);

  // 2. Horizontal swipe on header is ignored
  fire('touchstart', { target: 'head', touches: [{ clientX: 100, clientY: 120 }], timeStamp: 100 });
  fire('touchmove', { touches: [{ clientX: 160, clientY: 124 }], timeStamp: 130, cancelable: true, preventDefault() {} });
  fire('touchend', {});
  assert.equal(sheet.style.transform, '');
  assert.equal(dismissed, 0);

  // 3. Downward drag past threshold tracks 1:1, prevents default scroll, suppresses release click, and dismisses
  let prevented = false;
  fire('touchstart', { target: 'head', touches: [{ clientX: 100, clientY: 120 }], timeStamp: 200 });
  fire('touchmove', {
    touches: [{ clientX: 102, clientY: 270 }],
    timeStamp: 280,
    cancelable: true,
    preventDefault() {
      prevented = true;
    },
  });
  assert.equal(prevented, true);
  assert.equal(sheet.dataset.dragging, 'true');
  assert.equal(sheet.style.transform, 'translate3d(0, 150px, 0)');
  assert.equal(props.get('--drag-fade'), '0.75');

  fire('touchend', {});
  // Synthetic click right after drag must be swallowed
  let clickStopped = false;
  fire('click', {
    preventDefault() {},
    stopPropagation() {
      clickStopped = true;
    },
  });
  assert.equal(clickStopped, true);

  // Transition completes -> onDismiss runs once
  fire('transitionend', { target: sheet, propertyName: 'transform' });
  assert.equal(dismissed, 1);

  detach();
});
