import { t } from '../../../shared/i18n.ts';
import type { Insight } from '../../../shared/metrics.ts';

export function RenewalBreakdown({ rows }: { rows: NonNullable<Insight['renewals']> }) {
  return (
    <dl className="renewal-breakdown">
      {rows.map(({ kind, count, amount }) => (
        <div key={kind} className={kind === 'all' ? 'renewal-total' : undefined}>
          <dt>{t(`core.insight.yearly.${kind}`, { count, sum: '' }).trim()}</dt>
          <dd>{amount}</dd>
        </div>
      ))}
    </dl>
  );
}
