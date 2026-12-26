import { useState } from 'react';
import { currentPhase } from '../../../shared/billing.ts';
import { t } from '../../../shared/i18n.ts';
import { paymentRouteAt, pickEntry, sameRoute } from '../../../shared/payment-chain.ts';
import { changePaymentRoute } from '../../../shared/phases.ts';
import type { AppState, Subscription } from '../../../shared/types.ts';
import { getState, saveSub } from '../store.ts';
import { run } from '../toast.ts';
import { DatePicker } from './DatePicker.tsx';
import { MethodPicker, SourceField } from './MethodPicker.tsx';
import { Sheet } from './overlays.tsx';
import { Cell, Group } from './ui.tsx';

/** 更换单个订阅的支付方式：从某天起换，之前的扣款仍记在原来的支付方式上 */
export function RouteSheet({ sub, state, today, onClose }: { sub: Subscription; state: AppState; today: string; onClose: () => void }) {
  const cur = currentPhase(sub, today);
  const [before] = useState(() => paymentRouteAt(cur, today));
  const [route, setRoute] = useState(before);
  const [from, setFrom] = useState(cur.start > today ? cur.start : today);
  const save = () =>
    run(
      async () => {
        const latest = getState().subscriptions.find((s) => s.id === sub.id) ?? sub;
        await saveSub(changePaymentRoute(latest, from, route, today));
        onClose();
      },
      t('wallet.rebind.saved', { count: 1 }),
    );
  return (
    <Sheet
      narrow
      title={sub.name}
      onClose={onClose}
      foot={
        <>
          <span className="grow" />
          <button type="button" className="btn" onClick={onClose}>
            {t('wallet.editor.cancel')}
          </button>
          <button type="button" className="btn primary" disabled={!route.methodId || sameRoute(before, route)} onClick={save}>
            {t('common.save')}
          </button>
        </>
      }
    >
      <Group title={t('detail.field.changeRoute')} foot={t('editor.field.routeHint')}>
        <Cell label={t('detail.field.method')}>
          <MethodPicker methods={state.methods} value={route.methodId} onChange={(id) => setRoute(pickEntry(state.methods, route, id))} />
        </Cell>
        <SourceField methods={state.methods} route={route} onChange={setRoute} />
        <Cell label={t('editor.field.routeWhen')}>
          <DatePicker ariaLabel={t('editor.field.routeWhen')} value={from} min={cur.start} onChange={(v) => v && setFrom(v)} />
        </Cell>
      </Group>
    </Sheet>
  );
}
