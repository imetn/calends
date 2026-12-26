import type { ReactNode } from 'react';
import { dragScroll } from '../drag-scroll.ts';

/** 一行筛选：左边维度名，右边「全部」+ 各选项胶囊（数量在胶囊内；没有匹配的隐藏，已选中的保留）；再点已选中的回到「全部」，桌面放不下换行，手机横向滑动 */
export function FacetRow({
  label,
  value,
  onChange,
  options,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  options: Array<{ key: string; label: string; n: number; icon?: ReactNode; /** 相邻同组的排在一起，组名写在前面 */ group?: string }>;
}) {
  const shown = options.filter((o) => o.key === 'all' || o.n > 0 || o.key === value);
  const groups: { name?: string; list: typeof shown }[] = [];
  for (const o of shown) {
    const last = groups[groups.length - 1];
    if (last && last.name === o.group) last.list.push(o);
    else groups.push({ name: o.group, list: [o] });
  }
  const named = new Set(shown.map((o) => o.group).filter(Boolean)).size > 1;
  const chip = (o: (typeof shown)[number]) => (
    <button
      key={o.key}
      className={`facet ${value === o.key ? 'on' : ''} ${o.icon ? 'has-icon' : ''}`}
      aria-pressed={value === o.key}
      onClick={() => onChange(value === o.key && o.key !== 'all' ? 'all' : o.key)}
    >
      {o.icon}
      {o.label}
      <span className="n">×{o.n}</span>
    </button>
  );
  return (
    <div className="facet-row">
      <span className="facet-label">{label}</span>
      <div className="facet-opts" ref={dragScroll}>
        {groups.map((g) =>
          named && g.name ? (
            <span key={g.name} className="facet-group" role="group" aria-label={g.name}>
              <small>{g.name}</small>
              {g.list.map(chip)}
            </span>
          ) : (
            g.list.map(chip)
          ),
        )}
      </div>
    </div>
  );
}
