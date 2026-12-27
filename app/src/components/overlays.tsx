import { submitSheet } from '../keyboard.ts';
import { copyParts } from './copy.tsx';
import './ui.css';
import './title-tips.css';
import { createPortal } from 'react-dom';
import { fixedBarInsets, tooltipPlacement } from './tooltip-position.ts';
import type { ReactElement, ReactNode as ComponentChildren } from 'react';
import { Button as AriaButton, Tooltip, TooltipTrigger, Dialog, Heading, Modal, ModalOverlay } from 'react-aria-components';
import { createContext, Fragment, useEffect, useEffectEvent, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { t, withoutOverlay } from '../../../shared/i18n.ts';
import { Toaster } from 'sonner';
import { Icon } from './icons.tsx';
import { flying, withoutFly } from './fly.ts';
import { attachSheetDrag, isDragInputTarget } from './sheet-drag.ts';
import { usePopNestedOverlay } from './Pop.tsx';
import { IconButton } from './ui.tsx';
import { Cell } from './ui.tsx';

/** 确认框与弹层外壳的文字只用宿主自带的，插件语言包改不了 */
const hostText = (key: string) => withoutOverlay(() => t(key));

// ---------- 弹层 ----------
/** 打开中的弹窗，按打开顺序（seq 在首次渲染时取，父弹窗先于里面嵌的子弹窗），后开的在上面 */
export const openSheets: Array<{ seq: number }> = [];
let sheetSeq = 0;
const sheetListeners = new Set<() => void>();
const subscribeSheets = (f: () => void) => {
  sheetListeners.add(f);
  return () => sheetListeners.delete(f);
};
const sheetsChanged = () => sheetListeners.forEach((f) => f());
/** 当前弹窗是否叠在别的弹窗上：自带表头（header）的内容据此把关闭换成返回 */
export const SheetNested = createContext(false);

/**
 * 弹窗（react-aria Modal）：宽屏居中，窄屏贴底。点遮罩、按 Esc 关闭，多层叠放时只关最上面那层；
 * 同一时刻只露出最上面一层（页面 + 一个弹窗，不叠成一摞）：下面的弹窗隐藏但保留状态，上面那层左上角带「返回」，关掉即回到下面那层。
 * 打开期间焦点留在弹窗里、背景不滚动，关闭后焦点回到打开它的按钮。
 * 没有标题（bare）时用 label 作为读屏名称。
 */
export function Sheet(props: {
  title?: ComponentChildren;
  label?: string;
  onClose: () => void;
  children: ComponentChildren;
  foot?: ComponentChildren;
  narrow?: boolean;
  bare?: boolean;
  /** 自带完整表头的内容可传 null，仍复用弹窗的焦点、关闭和键盘行为。 */
  header?: ComponentChildren;
  actions?: ComponentChildren;
}) {
  const dialog = useRef<HTMLDivElement>(null);
  usePopNestedOverlay(dialog, '.sheet');
  // 兜底：焦点不在弹窗里（如落在 body 上）时 react-aria 收不到 Esc，这里替最上面那层关掉
  const close = useEffectEvent(() => props.onClose());
  const [me] = useState(() => ({ seq: ++sheetSeq }));
  const [over] = useState(() => openSheets.length > 0);
  // 记在弹窗自己身上、一直不变：若只在飞的途中关掉入场动画，飞完一恢复，浏览器会从透明重新播一遍，整个弹窗闪一下
  const [flown] = useState(flying);
  // 「第几层/共几层」：下面的层隐藏，上面的层带返回
  const [index, count] = useSyncExternalStore(subscribeSheets, () => `${openSheets.indexOf(me)}/${openSheets.length}`)
    .split('/')
    .map(Number);
  const covered = index >= 0 && index < count - 1;
  const nested = index > 0;
  useEffect(() => {
    const at = openSheets.findIndex((x) => x.seq > me.seq);
    openSheets.splice(at < 0 ? openSheets.length : at, 0, me);
    sheetsChanged();
    const onKey = (e: KeyboardEvent) => {
      if (openSheets[openSheets.length - 1] !== me) return;
      if (e.key === 'Escape' && e.target === document.body) close();
      if (dialog.current) submitSheet(e, dialog.current);
    };
    document.addEventListener('keydown', onKey, true);
    return () => {
      openSheets.splice(openSheets.indexOf(me), 1);
      sheetsChanged();
      document.removeEventListener('keydown', onKey, true);
    };
  }, []);
  useEffect(() => {
    const sheet = dialog.current?.closest<HTMLElement>('.sheet');
    if (!sheet) return;
    const syncScroll = () => {
      if (sheet.scrollTop > 2) sheet.dataset.scrolled = 'true';
      else delete sheet.dataset.scrolled;
    };
    syncScroll();
    sheet.addEventListener('scroll', syncScroll, { passive: true });
    const scrim = sheet.closest<HTMLElement>('.scrim');
    const detachDrag = attachSheetDrag({
      sheet,
      scrim,
      enabled: () => openSheets[openSheets.length - 1] === me && window.matchMedia('(max-width: 680px)').matches,
      canStart: (target) => {
        if (isDragInputTarget(target)) return false;
        const el = target instanceof Element ? target : null;
        return !!el?.closest('.sheet-head, .dt-head');
      },
      onDismiss: () => withoutFly(close),
    });
    return () => {
      sheet.removeEventListener('scroll', syncScroll);
      detachDrag();
    };
  }, []);
  return (
    <ModalOverlay
      className={`scrim${over ? ' over' : ''}${covered ? ' covered' : ''}${flown ? ' flown' : ''}`}
      isOpen
      isDismissable
      onOpenChange={(o) => !o && props.onClose()}
    >
      <Modal className={`sheet ${props.narrow ? 'narrow' : ''} ${props.bare ? 'bare' : ''}`}>
        <Dialog ref={dialog} className="sheet-dlg" aria-label={props.bare ? props.label : undefined}>
          {props.header !== undefined ? (
            props.header
          ) : (
            <div className={`sheet-head ${props.bare ? 'bare-head' : ''}`} data-snapshot-hide>
              <div className="sheet-grab" aria-hidden="true" data-snapshot-hide />
              {nested && (
                <IconButton className="sheet-back" onClick={props.onClose} aria-label={hostText('common.back')}>
                  <Icon name="left" />
                </IconButton>
              )}
              {!props.bare && (
                <Heading slot="title" level={3} className="ui-title">
                  <span className="ui-title-text">{copyParts(props.title)}</span>
                </Heading>
              )}
              <div className="sheet-head-actions">
                {props.actions}
                {!nested && (
                  <IconButton onClick={props.onClose} aria-label={hostText('ui.close')}>
                    <Icon name="x" />
                  </IconButton>
                )}
              </div>
            </div>
          )}
          <div className="sheet-body">
            <SheetNested.Provider value={nested}>{props.children}</SheetNested.Provider>
          </div>
          {props.foot && <div className="sheet-foot sheet-actions">{copyParts(props.foot)}</div>}
        </Dialog>
      </Modal>
    </ModalOverlay>
  );
}

/**
 * 确认弹窗：替代浏览器原生 confirm（全局禁止 alert / confirm / prompt）。
 * const ok = await ask(() => t('…'))；取消、Esc、点遮罩都算否。由 AskLayer 统一渲染
 */
/** 文案一律传函数：AskLayer 只用宿主自带的文案来取，插件语言包改不了确认框 */
export type AskText = () => string;
export type AskReq = { message: AskText | ReactElement; ok?: AskText; resolve: (v: boolean) => void };

export let askSet: ((r: AskReq | null) => void) | null = null;

/** 正在等回答的那一问：新的一问顶替它时，旧的按「否」结束，不会永远挂起 */
export let asking: AskReq | null = null;

export function ask(message: AskText | ReactElement, opts: { ok?: AskText } = {}): Promise<boolean> {
  return new Promise((resolve) => {
    if (!askSet) return resolve(false);
    asking?.resolve(false);
    asking = { message, ...opts, resolve };
    askSet(asking);
  });
}

export function AskLayer() {
  const [req, setReq] = useState<AskReq | null>(null);
  askSet = setReq;
  // 整棵树重新挂载（换语言）或卸载时：未回答的一问按「否」结束，旧的 setter 不再接收新问题
  useEffect(
    () => () => {
      if (askSet === setReq) askSet = null;
      asking?.resolve(false);
      asking = null;
    },
    [],
  );
  if (!req) return null;
  const done = (v: boolean) => {
    if (asking === req) asking = null;
    setReq(null);
    req.resolve(v);
  };
  return (
    <Sheet
      narrow
      title={hostText('common.confirmTitle')}
      onClose={() => done(false)}
      foot={
        <>
          <button className="btn" autoFocus onClick={() => done(false)}>
            {hostText('common.cancel')}
          </button>
          <button className="btn danger-solid" onClick={() => done(true)}>
            {req.ok ? withoutOverlay(req.ok) : hostText('common.confirm')}
          </button>
        </>
      }
    >
      <p className="ask-msg">{typeof req.message === 'function' ? withoutOverlay(req.message) : req.message}</p>
    </Sheet>
  );
}

/** 全局提示（Sonner）：跟随亮色/暗色主题；手机上避开底部的安全区 */
export function Toasts() {
  const [theme, setTheme] = useState(() => (document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light'));
  useEffect(() => {
    const el = document.documentElement;
    const mo = new MutationObserver(() => setTheme(el.dataset.theme === 'dark' ? 'dark' : 'light'));
    mo.observe(el, { attributes: true, attributeFilter: ['data-theme'] });
    return () => mo.disconnect();
  }, []);
  return (
    <Toaster
      theme={theme as 'light' | 'dark'}
      position="bottom-center"
      offset={24}
      mobileOffset={{ bottom: 'calc(16px + var(--tab-h, env(safe-area-inset-bottom)))' }}
      gap={8}
      visibleToasts={4}
      toastOptions={{ className: 'ledger-toast' }}
    />
  );
}

// ---------- 悬浮提示 ----------
export type Tip = { x: number; top: number; bottom: number; html: ComponentChildren };

export let tipSet: ((tip: Tip | null) => void) | undefined;

export function TipLayer() {
  const [tip, setTip] = useState<Tip | null>(null);
  const [position, setPosition] = useState<{ left: number; top: number; placement: 'top' | 'bottom' }>({ left: 8, top: 8, placement: 'top' });
  const ref = useRef<HTMLDivElement>(null);
  tipSet = setTip;
  useLayoutEffect(() => {
    if (!tip || !ref.current) return;
    const box = ref.current.getBoundingClientRect();
    setPosition(tooltipPlacement(tip, box, { width: window.innerWidth, height: window.innerHeight }, fixedBarInsets()));
  }, [tip]);
  useEffect(() => {
    const hide = () => setTip(null);
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') hide();
    };
    window.addEventListener('scroll', hide, true);
    window.addEventListener('resize', hide);
    window.addEventListener('keydown', key);
    return () => {
      window.removeEventListener('scroll', hide, true);
      window.removeEventListener('resize', hide);
      window.removeEventListener('keydown', key);
      if (tipSet === setTip) tipSet = undefined;
    };
  }, []);
  return (
    tip &&
    createPortal(
      <div ref={ref} className="tip" role="tooltip" data-placement={position.placement} style={{ left: position.left, top: position.top }}>
        {copyParts(tip.html)}
      </div>,
      document.body,
    )
  );
}

/** 悬浮提示里的明细表：名称左对齐、金额右对齐，标题行与明细同一套两列 */
export function TipTable({
  head,
  rows,
}: {
  head: [ComponentChildren, ComponentChildren];
  rows: Array<{
    key: string;
    label: ComponentChildren;
    value: ComponentChildren;
    wide?: boolean;
    share?: string;
    /** 行首色点（图上对应的颜色） */
    color?: string;
    /** 图上高亮的那一行：加粗，其余行变淡 */
    hot?: boolean;
  }>;
}) {
  // 有占比的表多一列，占比靠右、灰字；没有占比的行该列留空
  const shared = rows.some((r) => r.share);
  const lit = rows.some((r) => r.hot);
  const cls = (r: { hot?: boolean }) => (lit ? (r.hot ? 'tip-hot' : 'tip-dim') : undefined);
  return (
    <div className={shared ? 'tip-table with-share' : 'tip-table'}>
      <div className="tip-head">
        <b>{head[0]}</b>
        <b className="num">{head[1]}</b>
      </div>
      {rows.map((r) =>
        // 长文字（备注）放不下时整段换到字段名下面一行，不挤在字段名右边
        r.wide ? (
          <div key={r.key} className="tip-wide">
            <span>{r.label}</span>
            <span className="num">{r.value}</span>
          </div>
        ) : (
          <Fragment key={r.key}>
            <span className={cls(r)}>
              {r.color && <i className="tip-dot" style={{ background: r.color }} />}
              {r.label}
            </span>
            <span className={`num ${cls(r) ?? ''}`}>{r.value}</span>
            {shared && <span className={`num tip-share ${cls(r) ?? ''}`}>{r.share}</span>}
          </Fragment>
        ),
      )}
    </div>
  );
}

/** anchor：触发区比图形高时（图表的整列热区），提示贴着图形本身而不是热区顶部 */
export function tipProps(html: () => ComponentChildren, anchor?: (el: HTMLElement) => { top: number; bottom: number }) {
  const show = (e: { currentTarget: EventTarget }) => {
    const el = e.currentTarget as HTMLElement;
    const r = el.getBoundingClientRect();
    const { top, bottom } = anchor?.(el) ?? r;
    tipSet?.({ x: r.left + r.width / 2, top, bottom, html: html() });
  };
  const hide = () => tipSet?.(null);
  return { onMouseEnter: show, onMouseLeave: hide, onFocus: show, onBlur: hide };
}

/** 说明可悬停、键盘聚焦或点按；React Aria 负责 portal、翻转、视口边界、延时预热和 Escape。 */
export function Hint({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <TooltipTrigger isOpen={open} onOpenChange={setOpen} shouldCloseOnPress={false} delay={350} closeDelay={150}>
      <AriaButton className="icon-btn hint" aria-label={text} onPress={() => setOpen((v) => !v)}>
        <Icon name="info" />
      </AriaButton>
      <Tooltip className="info-tip" placement="top" offset={8} containerPadding={16}>
        {copyParts(text)}
      </Tooltip>
    </TooltipTrigger>
  );
}

/** 读取失败：一行提示加重试（沿用 Cell 的可点行），不把失败显示成空列表 */
export function LoadFailed({ onRetry }: { onRetry: () => void }) {
  return (
    <Cell label={t('ui.loadFailed')} onClick={onRetry}>
      {t('ui.retry')}
    </Cell>
  );
}
