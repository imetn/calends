import '../wallet.css';
import { useMemo, useState } from 'react';
import { activePhases, currentPhase, currentPrice } from '../../../../shared/billing.ts';
import { bundleView } from '../../../../shared/bundle.ts';
import { money } from '../../../../shared/format.ts';
import { t } from '../../../../shared/i18n.ts';
import {
  channelsDefaultingTo,
  defaultFundingError,
  defaultFundingFor,
  isChannelMethod,
  methodLabel,
  paymentRouteAt,
  replaceSource,
  rerouteChannel,
  resolveDefaultRoute,
  routeLabel,
  routeUsesMethod,
  sameRoute,
  terminalFundingId,
  type PaymentRoute,
} from '../../../../shared/payment-chain.ts';
import { rerouteSubs } from '../../../../shared/phases.ts';
import type { AppState, PaymentMethod, Subscription } from '../../../../shared/types.ts';
import { DatePicker } from '../../components/DatePicker.tsx';
import { Icon } from '../../components/icons.tsx';
import { Toggle } from '../../components/inputs.tsx';
import { SubIcon } from '../../components/marks.tsx';
import { MethodPicker, SourcePicker } from '../../components/MethodPicker.tsx';
import { Sheet } from '../../components/overlays.tsx';
import { Cell, Group } from '../../components/ui.tsx';
import { liveSubs } from '../../derive.ts';
import { getState, saveMethod, saveSubsBatch } from '../../store.ts';
import { run } from '../../toast.ts';

/** 正在付的各段路径 */
const liveRoutes = (s: Subscription, state: AppState, today: string): PaymentRoute[] => {
  const v = bundleView(s, state.subscriptions);
  return [currentPhase(v, today), ...activePhases(v, today)].map((p) => paymentRouteAt(p, today));
};

/**
 * 一次更换多个订阅的扣款来源。
 * 从商店或钱包打开：它改从别处扣，经过它的订阅一起换；从卡或余额打开：由它出钱的订阅改从另一处出。
 */
export function RerouteSheet({ source, state, today, onClose }: { source: PaymentMethod; state: AppState; today: string; onClose: () => void }) {
  const channel = isChannelMethod(source);
  const subs = useMemo(
    () =>
      liveSubs(state, today).filter(
        (s) => !s.proxy && liveRoutes(s, state, today).some((r) => (channel ? routeUsesMethod(r, source.id) : terminalFundingId(r) === source.id)),
      ),
    [state, today, source.id, channel],
  );
  const defaulting = channelsDefaultingTo(state.methods, source.id);
  const [behind, setBehind] = useState<PaymentRoute>(() => resolveDefaultRoute(state.methods, source.id));
  const [toId, setToId] = useState<string>();
  const [from, setFrom] = useState(today);
  const [picked, setPicked] = useState(() => {
    // 单独选过别的来源的订阅先不勾，免得顺手改掉；都没走平时的来源时全勾上
    const usual = subs.filter((s) =>
      liveRoutes(s, state, today).some((r) => {
        const next = channel ? rerouteChannel(r, behind) : r;
        return !!next && sameRoute(r, next);
      }),
    );
    return new Set((usual.length ? usual : subs).map((s) => s.id));
  });
  const [sync, setSync] = useState(true);

  const nextRoute = (methods: PaymentMethod[], r: PaymentRoute) =>
    channel ? rerouteChannel(r, behind) : toId ? replaceSource(methods, r, source.id, toId) : undefined;
  // 平时的来源也一起改，以后新建的订阅就不用再选
  const nextMethods = (methods: PaymentMethod[]): PaymentMethod[] => {
    if (!sync) return [];
    if (channel) {
      const id = defaultFundingFor(methods, behind);
      const m = methods.find((x) => x.id === source.id);
      return id === undefined || !m || (m.defaultFundingId ?? null) === id ? [] : [{ ...m, defaultFundingId: id ?? undefined }];
    }
    if (!toId) return [];
    return channelsDefaultingTo(methods, source.id)
      .map((m) => ({ ...m, defaultFundingId: toId }))
      .filter((m) => !defaultFundingError(methods, m));
  };
  const canSync = channel ? defaultFundingFor(state.methods, behind) !== undefined : defaulting.length > 0;
  const syncLabel = channel ? t('wallet.rebind.updateDefault', { name: source.name }) : t('wallet.rebind.updateChannels', { count: defaulting.length });
  const changes = subs.filter(
    (s) =>
      picked.has(s.id) &&
      liveRoutes(s, state, today).some((r) => {
        const next = nextRoute(state.methods, r);
        return !!next && !sameRoute(r, next);
      }),
  );
  const ready = changes.length > 0 || nextMethods(state.methods).length > 0;

  const toggle = (id: string) =>
    setPicked((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  const save = () =>
    run(
      async () => {
        const latest = getState();
        const methods = nextMethods(latest.methods);
        const updated = rerouteSubs(latest.subscriptions, new Set(changes.map((s) => s.id)), from, (r) => nextRoute(latest.methods, r), today);
        if (updated.length)
          await saveSubsBatch(updated, {
            ...(methods.length ? { methods } : {}),
            ...(latest.rev != null ? { preview: { expectedRev: latest.rev, expectedDay: today } } : {}),
          });
        else for (const m of methods) await saveMethod(m);
        onClose();
      },
      changes.length ? t('wallet.rebind.saved', { count: changes.length }) : t('wallet.editor.saved'),
    );

  return (
    <Sheet
      narrow
      title={t('wallet.rebind.title')}
      onClose={onClose}
      foot={
        <>
          <span className="grow" />
          <button type="button" className="btn" onClick={onClose}>
            {t('wallet.editor.cancel')}
          </button>
          <button type="button" className="btn primary" disabled={!ready} onClick={save}>
            {changes.length ? t('wallet.rebind.submit', { count: changes.length }) : t('common.save')}
          </button>
        </>
      }
    >
      <div className="stack">
        <Group title={methodLabel(state.methods, source)} foot={t('editor.field.routeHint')}>
          <Cell label={channel ? t('editor.field.source') : t('wallet.rebind.target')}>
            {channel ? (
              <SourcePicker methods={state.methods} route={behind} onChange={setBehind} />
            ) : (
              <MethodPicker
                methods={state.methods}
                value={toId}
                onChange={setToId}
                balances
                hide={(m) => m.id === source.id || (isChannelMethod(m) && m.balance == null)}
              />
            )}
          </Cell>
          <Cell label={t('editor.field.routeWhen')}>
            <DatePicker ariaLabel={t('editor.field.routeWhen')} value={from} onChange={(v) => v && setFrom(v)} />
          </Cell>
          {canSync && (
            <Cell label={syncLabel}>
              <Toggle label={syncLabel} checked={sync} onChange={setSync} />
            </Cell>
          )}
        </Group>
        <Group title={t('wallet.rebind.subs', { count: subs.filter((s) => picked.has(s.id)).length })}>
          {subs.length === 0 && <div className="cell muted">{t('wallet.rebind.none')}</div>}
          {subs.map((s) => {
            const view = bundleView(s, state.subscriptions);
            const cur = currentPhase(view, today);
            const now = paymentRouteAt(cur, today);
            const on = picked.has(s.id);
            return (
              <button key={s.id} type="button" className="rebind-row" role="checkbox" aria-checked={on} onClick={() => toggle(s.id)}>
                <span className={`rebind-check ${on ? 'on' : ''}`} aria-hidden="true">
                  {on && <Icon name="check" size={12} />}
                </span>
                <SubIcon sub={s} size={26} />
                <span className="rebind-row-meta">
                  <b>{s.name}</b>
                  {/* 勾上的直接写换完之后的路径，保存前就能核对 */}
                  <small>{routeLabel(state.methods, (on && nextRoute(state.methods, now)) || now)}</small>
                </span>
                <span className="muted rebind-price">{money(currentPrice(view, today), cur.currency)}</span>
              </button>
            );
          })}
        </Group>
      </div>
    </Sheet>
  );
}
