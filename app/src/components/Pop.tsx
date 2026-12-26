import type { CSSProperties, ReactNode, RefObject } from 'react';
import { createContext, useCallback, useContext, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import { Dialog, Modal, ModalOverlay, Popover } from 'react-aria-components';
import { isExternalPopScroll, type NestedOverlayContains } from './pop-scroll.ts';
import { attachSheetDrag, isDragInputTarget } from './sheet-drag.ts';

type RegisterNestedOverlay = (contains: NestedOverlayContains) => () => void;
const PopParentContext = createContext<RegisterNestedOverlay | null>(null);

/**
 * 将嵌套在 Pop React 子树内、但通过 portal 挂到 document.body 的子覆盖层（如子 Pop、子 Sheet）注册给祖先 Pop，
 * 避免其内部滚动被外层 Pop 误判为「弹层外滚动」而意外关闭。
 */
export function usePopNestedOverlay(ref: RefObject<HTMLElement | null>, ancestorSelector?: string) {
  const register = useContext(PopParentContext);
  useLayoutEffect(() => {
    if (!register) return;
    return register((target) => {
      const el = ref.current;
      if (!el) return false;
      const root = ancestorSelector ? (el.closest(ancestorSelector) ?? el) : el;
      return root.contains(target);
    });
  }, [register, ref, ancestorSelector]);
}

/** 窄屏时弹层贴底显示（与之前的选择器一致） */
const MOBILE = 560;
const OFFSET = 6;
const PADDING = 8;

/**
 * 可滚动的弹层在弹窗里自己选上下方向：上方只算到弹窗标题栏下沿，翻上去也不会盖住标题和关闭按钮。
 * 下方放得下最大高度、或比上方宽裕就朝下，否则朝上；高度收到所选一侧放得下的范围。
 * need 是内容的完整高度、width 是弹层宽度：弹窗较矮、上下都放不进标题栏与底栏之间时，改放到弹窗右侧，
 * 不盖住底部的取消、保存；右侧也没有地方才照上面的规则朝下或朝上。
 */
export function fitBelowSheetHead(
  trigger: HTMLElement | null,
  max: number,
  { need, width }: { need?: number; width?: number } = {},
): { placement: 'bottom end' | 'top end' | 'right top' | 'right bottom'; maxHeight: number; offset?: number } {
  if (!trigger) return { placement: 'bottom end' as const, maxHeight: max };
  const rect = trigger.getBoundingClientRect();
  const head = trigger.closest('.sheet-dlg')?.querySelector('.sheet-head');
  const top = head ? head.getBoundingClientRect().bottom : 0;
  const viewport = window.visualViewport?.height ?? window.innerHeight;
  const below = viewport - rect.bottom - OFFSET - PADDING;
  const above = rect.top - top - OFFSET - PADDING;
  const foot = trigger.closest('.sheet-dlg')?.querySelector('.sheet-foot');
  if (foot && need && width) {
    const want = Math.min(need, max);
    const inside = foot.getBoundingClientRect().top - rect.bottom - OFFSET - PADDING;
    if (inside >= want) return { placement: 'bottom end', maxHeight: want };
    if (above >= want) return { placement: 'top end', maxHeight: want };
    const edge = trigger.closest('.sheet-dlg')!.getBoundingClientRect().right;
    if (window.innerWidth - edge - OFFSET - PADDING >= width) {
      const down = viewport - rect.top - PADDING;
      const up = rect.bottom - PADDING;
      const side = down >= Math.min(need, up) ? { placement: 'right top' as const, maxHeight: down } : { placement: 'right bottom' as const, maxHeight: up };
      return { ...side, maxHeight: Math.min(need, side.maxHeight), offset: edge - rect.right + OFFSET };
    }
  }
  return below >= max || below >= above
    ? { placement: 'bottom end' as const, maxHeight: Math.min(max, below) }
    : { placement: 'top end' as const, maxHeight: Math.min(max, above) };
}

/**
 * 选择器共用的弹出层（react-aria）：宽屏是挂在按钮旁的 Popover，自动翻转、跟随滚动；窄屏是贴底的面板，带遮罩。
 * 点外面、按 Esc 关闭，焦点留在弹层里、关闭后回到按钮；放在弹窗（Sheet）里也能正确叠放。
 * 由调用方按需挂载（挂上即打开）。className 给到盒子本身（.dp-pop 系列样式）；style 只用于宽屏（窄屏高度交给样式表）。
 * maxHeight：内容可滚动的弹层（如支付方式）在打开时用 fitBelowSheetHead 算出方向与高度传进来，盒子用 .fit 继承外壳的高度上限。
 */
export function Pop({
  triggerRef,
  onClose,
  label,
  className = '',
  style,
  placement = 'bottom end',
  maxHeight,
  offset = OFFSET,
  children,
}: {
  triggerRef: RefObject<HTMLElement | null>;
  onClose: () => void;
  label: string;
  className?: string;
  style?: CSSProperties;
  placement?: 'bottom end' | 'bottom start' | 'top end' | 'right bottom' | 'right top';
  maxHeight?: number;
  /** 离按钮多远；放到弹窗外侧时由 fitBelowSheetHead 给出 */
  offset?: number;
  children: ReactNode;
}) {
  // 打开那一刻决定用哪种形态，打开期间不来回切换
  const [mobile] = useState(() => window.innerWidth < MOBILE);
  const dialog = useRef<HTMLDivElement>(null);
  const dismiss = useEffectEvent(() => onClose());
  const parentRegister = useContext(PopParentContext);
  const [nestedChecks] = useState(() => new Set<NestedOverlayContains>());
  const registerChild = useCallback<RegisterNestedOverlay>(
    (contains) => {
      nestedChecks.add(contains);
      const unregisterParent = parentRegister?.(contains);
      return () => {
        nestedChecks.delete(contains);
        unregisterParent?.();
      };
    },
    [nestedChecks, parentRegister],
  );
  usePopNestedOverlay(dialog);
  // 调用方在打开时用 fitBelowSheetHead 算好方向和高度：此时不再自动翻转
  const fit = !!maxHeight;
  const change = (o: boolean) => !o && onClose();
  // 桌面端弹出层打开后，光标在弹层外滚动主页面说明视线已回到主界面，及时收起浮层；
  // 嵌套在当前弹层里的子 Pop / 子 Sheet 虽然经 portal 挂在 body 下，但属于当前弹层体系，内部滚动不关闭外层。
  useEffect(() => {
    if (mobile) return;
    const onScroll = (e: Event) => {
      const target = e.target;
      if (dialog.current && target instanceof Node && dialog.current.contains(target)) return;
      if (!isExternalPopScroll(target, dialog.current, nestedChecks)) return;
      dismiss();
    };
    window.addEventListener('scroll', onScroll, { capture: true, passive: true });
    return () => window.removeEventListener('scroll', onScroll, { capture: true });
  }, [mobile, nestedChecks]);
  useEffect(() => {
    if (!mobile || !dialog.current) return;
    const sheet = dialog.current;
    const scrim = sheet.closest<HTMLElement>('.dp-scrim');
    return attachSheetDrag({
      sheet,
      scrim,
      enabled: () => true,
      canStart: (target, clientY) => {
        if (isDragInputTarget(target)) return false;
        const el = target instanceof Element ? target : null;
        if (el?.closest('.pop-grab, .dp-head, .period-pop-head')) return true;
        return clientY - sheet.getBoundingClientRect().top <= 40;
      },
      onDismiss: () => dismiss(),
    });
  }, [mobile]);
  const content = <PopParentContext.Provider value={registerChild}>{children}</PopParentContext.Provider>;
  if (mobile)
    return (
      <ModalOverlay className="dp-scrim" isOpen onOpenChange={change} isDismissable>
        <Modal className="pop-shell">
          <Dialog ref={dialog} aria-label={label} className={`dp-pop mobile ${className}`}>
            <div className="pop-grab" aria-hidden="true" data-snapshot-hide />
            {content}
          </Dialog>
        </Modal>
      </ModalOverlay>
    );
  return (
    <Popover
      className="pop-shell"
      triggerRef={triggerRef}
      isOpen
      onOpenChange={change}
      placement={placement}
      shouldFlip={!fit}
      maxHeight={maxHeight}
      offset={offset}
      containerPadding={PADDING}
    >
      <Dialog ref={dialog} aria-label={label} className={`dp-pop ${fit ? 'fit' : ''} ${className}`} style={style}>
        {content}
      </Dialog>
    </Popover>
  );
}
