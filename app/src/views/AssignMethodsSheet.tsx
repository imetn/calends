import { useId, useState } from 'react';
import { phaseSubs } from '../../../shared/billing.ts';
import { bundleView } from '../../../shared/bundle.ts';
import { cnDateFull, money } from '../../../shared/format.ts';
import { t } from '../../../shared/i18n.ts';
import { hasMethodHistory, type missingMethods } from '../../../shared/payment-methods.ts';
import { setPhaseMethod } from '../../../shared/phases.ts';
import type { PaymentMethod, Subscription } from '../../../shared/types.ts';
import { MethodMark, SubIcon } from '../components/marks.tsx';
import { Sheet } from '../components/overlays.tsx';
import { Cell, Group } from '../components/ui.tsx';
import { Clock } from '../components/ui-icons.tsx';
import { copyParts } from '../components/copy.tsx';
import { refreshNow, saveSubsBatch } from '../store.ts';
import { run } from '../toast.ts';

export interface AssignmentPreview {
  method: PaymentMethod;
  rev: number;
  today: string;
  rows: ReturnType<typeof missingMethods>;
  subscriptions: Subscription[];
}

export function AssignMethodsSheet({ preview, onClose }: { preview: AssignmentPreview; onClose: () => void }) {
  const { method, rows, rev, today, subscriptions } = preview;
  // Keep the exact selection the user reviewed even if a background sync arrives.
  const [items] = useState(() =>
    rows.flatMap(({ sub, phases }) => {
      const views = phaseSubs(bundleView(sub, subscriptions));
      return phases.map((p) => ({
        sub,
        ...p,
        history: hasMethodHistory(
          views.find((v) => v.start === p.start)!,
          today,
        ),
      }));
    }),
  );
  const [selected, setSelected] = useState(() => new Set(items));
  const historyId = useId();
  const hasHistory = items.some((item) => item.history && selected.has(item));
  const [saving, setSaving] = useState(false);
  const apply = async () => {
    if (!selected.size || saving) return;
    setSaving(true);
    const count = new Set([...selected].map((x) => x.sub.id)).size;
    await run(
      async () => {
        const edits = new Map<string, Subscription>();
        for (const { sub, start } of selected)
          edits.set(sub.id, setPhaseMethod(edits.get(sub.id) ?? sub, start, method.id, { preserveOverrides: true, subs: subscriptions }));
        try {
          await saveSubsBatch([...edits.values()], { preview: { expectedRev: rev, expectedDay: today } });
        } catch (e) {
          if ((e as { status?: number }).status === 409) {
            onClose();
            await refreshNow();
          }
          throw e;
        }
        onClose();
      },
      t('settings.books.assignAllDone', { count }),
    );
    setSaving(false);
  };
  return (
    <Sheet
      narrow
      title={<span className="assign-title">{copyParts(t('wallet.unassigned', { count: t('wallet.card.subs', { count: rows.length }) }))}</span>}
      onClose={() => {
        if (!saving) onClose();
      }}
      foot={
        <>
          {hasHistory && (
            <span className="assign-history" id={historyId}>
              <Clock size={14} />
              {t('settings.books.history')}
            </span>
          )}
          <button className="btn" disabled={saving} onClick={onClose}>
            {t('common.cancel')}
          </button>
          <button className="btn primary" disabled={!selected.size || saving} onClick={() => void apply()}>
            {t('common.apply')} ({t('detail.ev.phases', { count: selected.size })})
          </button>
        </>
      }
    >
      <div className="stack">
        <Group>
          <Cell label={t('settings.books.defaultMethod')}>
            <MethodMark m={method} size={24} />
            {method.name}
          </Cell>
        </Group>
        <Group>
          {items.map((item) => {
            const { sub, start, date, amount, currency, history } = item;
            const marked = history && selected.has(item);
            return (
              <label className="cell rv-period assign-phase" key={sub.id + '/' + start}>
                <input
                  type="checkbox"
                  aria-describedby={marked ? historyId : undefined}
                  checked={selected.has(item)}
                  disabled={saving}
                  onChange={() =>
                    setSelected((prev) => {
                      const next = new Set(prev);
                      if (next.has(item)) next.delete(item);
                      else next.add(item);
                      return next;
                    })
                  }
                />
                <SubIcon sub={sub} size={28} />
                <span className="rv-period-l">
                  <span className="icon-text">
                    {sub.name}
                    {marked && <Clock size={14} className="assign-marker" />}
                  </span>
                  {sub.account && <small>{sub.account}</small>}
                  {!!sub.phases?.length && start !== date && (
                    <small>
                      {t('editor.field.start')} {cnDateFull(start)}
                    </small>
                  )}
                  <small>{copyParts(t('calendar.nextCharge', { date: cnDateFull(date) }))}</small>
                </span>
                <span className="rv-period-r">{money(amount, currency)}</span>
              </label>
            );
          })}
        </Group>
      </div>
    </Sheet>
  );
}
