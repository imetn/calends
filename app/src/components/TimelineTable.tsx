// 表级时间线的公共部件：季度刻度、轨道分段与今日线、宽屏表格外壳。合租详情与插件的 Timeline 节点共用。
import type { CSSProperties, ReactNode } from 'react';
import { addDays, addMonths, diffDays } from '../../../shared/billing.ts';
import { monthLabel } from '../../../shared/format.ts';
import { t } from '../../../shared/i18n.ts';
import { tipProps } from './overlays.tsx';

type Span = { start: string; end: string };

export const pct = (d: string, win: Span) => (diffDays(win.start, d) / Math.max(1, diffDays(win.start, win.end))) * 100;

/** 表头：季度刻度（1、4、7、10 月），1 月处只写年份，其余写月份，标签短、不会重叠 */
export function TimelineAxis({ win }: { win: Span }) {
  const marks: string[] = [];
  for (let d = `${win.start.slice(0, 7)}-01`; d <= win.end; d = addMonths(d, 1))
    if (d >= win.start && ['01', '04', '07', '10'].includes(d.slice(5, 7))) marks.push(d);
  return (
    <span className="mt-viewport mt-axis" aria-label={t('family.sheet.period')}>
      <span className="mt-inner">
        {marks.map((d) => (
          <span key={d} className={`mt-mark ${d.slice(5, 7) === '01' ? 'year' : ''}`} style={{ '--mt-left': `${pct(d, win)}%` } as CSSProperties}>
            {d.slice(5, 7) === '01' ? d.slice(0, 4) : monthLabel(d.slice(0, 7), { year: false })}
          </span>
        ))}
      </span>
    </span>
  );
}

export interface TrackSegment {
  key: string;
  /** 已经裁到时间窗内的起止日（含） */
  from: string;
  until: string;
  kind: string;
  tip: () => ReactNode;
}

/** 一条轨道。today 不给就不画今日线 */
export function TimelineTrack({ win, segments, today, exempt }: { win: Span; segments: readonly TrackSegment[]; today?: string; exempt?: boolean }) {
  return (
    <span className={`mt-viewport mt-track ${exempt ? 'exempt' : ''}`}>
      <span className="mt-inner">
        {segments.map((g) => (
          <i
            key={g.key}
            className={`mt-seg ${g.kind}`}
            style={
              { '--mt-left': `${pct(g.from, win)}%`, '--mt-width': `${Math.max(0.6, pct(addDays(g.until, 1), win) - pct(g.from, win))}%` } as CSSProperties
            }
            {...tipProps(g.tip)}
          />
        ))}
        {today !== undefined && <i className="mt-today" style={{ '--mt-left': `${pct(today, win)}%` } as CSSProperties} />}
      </span>
    </span>
  );
}

/** 宽屏表格：名称、信息、时间轴、状态四列 */
export function TimelineTable({
  win,
  columns,
  label,
  children,
  foot,
}: {
  win: Span;
  columns: readonly [ReactNode, ReactNode, ReactNode];
  label?: string;
  children: ReactNode;
  foot?: ReactNode;
}) {
  return (
    <table role="table" className="car-member-table" aria-label={label}>
      <thead role="rowgroup">
        <tr role="row" className="table-head">
          <th role="columnheader" scope="col">
            {columns[0]}
          </th>
          <th role="columnheader" scope="col">
            {columns[1]}
          </th>
          <th role="columnheader" scope="col" className="mt-head">
            <TimelineAxis win={win} />
          </th>
          <th role="columnheader" scope="col">
            {columns[2]}
          </th>
        </tr>
      </thead>
      <tbody role="rowgroup">{children}</tbody>
      {foot}
    </table>
  );
}
