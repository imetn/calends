import type { ReactNode } from 'react';
import { IconButton } from './ui.tsx';

/** 详情弹窗里的操作按钮：带文字的胶囊，或只有图标的正圆（round）；给了 href 就是外链 */
export function Act({
  icon,
  label,
  onClick,
  href,
  round,
  primary,
}: {
  icon: ReactNode;
  label: string;
  onClick?: () => void;
  href?: string;
  round?: boolean;
  primary?: boolean;
}) {
  const inner = (
    <>
      <i className="dt-act-i">{icon}</i>
      <span className="dt-act-l">{label}</span>
    </>
  );
  const cls = `${round ? 'icon-btn dt-round' : 'btn dt-act'} ${primary ? 'primary' : ''}`;
  return href ? (
    <a className={cls} href={href} target="_blank" rel="noreferrer" title={round ? label : undefined} aria-label={label}>
      {inner}
    </a>
  ) : round ? (
    <IconButton className="dt-round" onClick={onClick} title={label} aria-label={label}>
      {inner}
    </IconButton>
  ) : (
    <button type="button" className={cls} onClick={onClick} aria-label={label}>
      {inner}
    </button>
  );
}
