// 多个订阅拼成一个图标：两个并排，三个品字，四个田字，再多第四格写 +N。单个就是它自己的图标。
import type { CSSProperties } from 'react';
import type { Subscription } from '../../../shared/types.ts';
import { SubIcon } from './marks.tsx';
import './group-icons.css';

type Icon = Pick<Subscription, 'name' | 'icon' | 'url' | 'category'>;

/** subs 里的 undefined 画中性占位 */
export function GroupIcons({ subs, size = 40 }: { subs: readonly (Icon | undefined)[]; size?: number }) {
  if (subs.length <= 1)
    return subs[0] ? (
      <SubIcon sub={subs[0]} size={size} />
    ) : (
      <span className="group-icons-blank" style={{ '--gi-size': `${size}px` } as CSSProperties} aria-hidden="true" />
    );
  const pad = Math.max(3, Math.round(size * 0.1));
  const tile = Math.floor((size - pad * 2 - 2) / 2);
  const outer = size * 0.225;
  const shown = subs.slice(0, subs.length > 4 ? 3 : 4);
  const cells = shown.map((s, i) => (s ? <SubIcon key={i} sub={s} size={tile} /> : <span key={i} className="group-icons-blank" aria-hidden="true" />));
  if (subs.length > 4)
    cells.push(
      <span key="more" className="group-icons-more">
        +{subs.length - 3}
      </span>,
    );
  const rows = cells.length === 2 ? [cells] : cells.length === 3 ? [cells.slice(0, 1), cells.slice(1)] : [cells.slice(0, 2), cells.slice(2)];
  return (
    <span
      className="group-icons"
      style={
        { '--gi-size': `${size}px`, '--gi-tile': `${tile}px`, '--gi-radius': `${outer}px`, '--gi-inner': `${Math.max(2, outer - pad)}px` } as CSSProperties
      }
      aria-hidden="true"
    >
      {rows.map((row, i) => (
        <span key={i}>{row}</span>
      ))}
    </span>
  );
}
