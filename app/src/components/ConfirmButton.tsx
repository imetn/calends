import { useEffect, useRef, useState, type ReactNode } from 'react';
import { t } from '../../../shared/i18n.ts';
import { toast } from '../toast.ts';
import { useSubmit } from './inputs.tsx';

/**
 * 进入确认态后这段时间内的点击不算确认，挡住手滑的双击（系统双击判定一般 300–500ms）；
 * 有意的第二次点要先看清「确认删除？」，通常远超这个时间，所以不会觉得卡。
 */
export const CONFIRM_GUARD_MS = 600;

/** 两步删除的确认态：arm 进入，4 秒不操作自动收回；ready 为假时（刚进入不到 CONFIRM_GUARD_MS）不接受确认 */
export function useArmed() {
  const [armed, setArmed] = useState(false);
  const since = useRef(0);
  useEffect(() => {
    if (!armed) return;
    const id = setTimeout(() => setArmed(false), 4000);
    return () => clearTimeout(id);
  }, [armed]);
  return {
    armed,
    arm: () => {
      since.current = Date.now();
      setArmed(true);
    },
    disarm: () => setArmed(false),
    ready: () => Date.now() - since.current >= CONFIRM_GUARD_MS,
  };
}

/**
 * 弹窗底部的删除类按钮，就地二次确认、不再叠一层确认弹窗：
 * 平时是红框红字的透明胶囊；第一次点转成实心红底、文字换成「确认删除？」，稍候再点一次才执行（紧跟着的双击不算）。失焦、按 Esc 或 4 秒不操作就收回。
 */
export function ConfirmButton({
  children,
  onConfirm,
  disabled,
  hint,
  confirmLabel = t('common.confirmDelete'),
  pendingLabel,
}: {
  children: ReactNode;
  /** 异步操作要返回 Promise，直到提交结束才解除防重和加载态。 */
  onConfirm: () => void | Promise<unknown>;
  disabled?: boolean;
  confirmLabel?: string;
  pendingLabel?: string;
  /** 确认态的说明（如「这几期一起回到待收」），作为提示与读屏文字 */
  hint?: string;
}) {
  const { armed, arm, disarm, ready } = useArmed();
  const [busy, submit] = useSubmit();
  return (
    <button
      type="button"
      className={`btn confirm-btn${armed || busy ? ' armed' : ''}`}
      disabled={disabled || busy}
      aria-busy={busy || undefined}
      aria-label={busy ? (pendingLabel ?? t('ui.working')) : armed && hint ? `${confirmLabel} ${hint}` : undefined}
      title={armed ? hint : undefined}
      onClick={() => {
        if (disabled || busy) return;
        if (!armed) return arm();
        if (!ready()) return;
        disarm();
        return submit(onConfirm).catch((error) => toast(error instanceof Error ? error.message : String(error), 'error'));
      }}
      onBlur={disarm}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && armed) {
          e.stopPropagation();
          disarm();
        }
      }}
    >
      {armed || busy ? (
        <span className="confirm-action">
          <span aria-hidden={busy}>{confirmLabel}</span>
          <span className="confirm-progress" aria-hidden={!busy}>
            <svg width="1em" height="1em" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <circle cx="8" cy="8" r="6.5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeDasharray="30 11" />
            </svg>
            {pendingLabel}
          </span>
        </span>
      ) : (
        children
      )}
    </button>
  );
}
