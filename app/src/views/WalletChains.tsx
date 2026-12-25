import { useMemo, useState } from 'react';
import { activePhases, currentPhase, currentPrice, cycleLabel, diffDays, isStopped, monthlyTotalByBasis, type Runway } from '../../../shared/billing.ts';
import { bundleView } from '../../../shared/bundle.ts';
import { formatTotal, sumTotals } from '../../../shared/fx-total.ts';
import { cnDateAuto, money } from '../../../shared/format.ts';
import { t } from '../../../shared/i18n.ts';
import { fundingCandidates, isChannelMethod, methodWithLast4, paymentRouteAt } from '../../../shared/payment-chain.ts';
import { batchRebindFunding } from '../../../shared/phases.ts';
import type { AppState, PaymentMethod, Subscription } from '../../../shared/types.ts';
import { DatePicker } from '../components/DatePicker.tsx';
import { EmptyState } from '../components/EmptyGraphic.tsx';
import { FxAmount } from '../components/FxAmount.tsx';
import { Icon } from '../components/icons.tsx';
import { Toggle } from '../components/inputs.tsx';
import { MethodMark, SubIcon } from '../components/marks.tsx';
import { MethodPicker } from '../components/MethodPicker.tsx';
import { Sheet } from '../components/overlays.tsx';
import { Cell, Group } from '../components/ui.tsx';
import { liveSubs, methodName } from '../derive.ts';
import { getState, saveMethod, saveSubsBatch } from '../store.ts';
import { run } from '../toast.ts';

interface FundingNode {
  card: PaymentMethod;
  direct: Subscription[];
  viaChannels: Array<{ channel: PaymentMethod; subs: Subscription[] }>;
}

/** 钱包「链路」视图：以底层资金卡为根节点，直观呈现「资金卡 ← 支付通道 ← 订阅」的完整拓扑 */
export function WalletChainView({
  state,
  today,
  runways,
  onOpenMethod,
  onOpenSub,
  onRebind,
}: {
  state: AppState;
  today: string;
  runways: Map<string, Runway>;
  onOpenMethod: (id: string) => void;
  onOpenSub: (s: Subscription) => void;
  onRebind?: (m: PaymentMethod) => void;
}) {
  const ro = !!state.readonly;
  const live = useMemo(() => liveSubs(state, today), [state, today]);
  const byId = useMemo(() => new Map(state.methods.map((m) => [m.id, m])), [state.methods]);

  const { nodes, standalone } = useMemo(() => {
    const directMap = new Map<string, Subscription[]>();
    const viaMap = new Map<string, Map<string, Subscription[]>>();
    const seen = new Set<string>();

    const pushMap = (map: Map<string, Subscription[]>, key: string, sub: Subscription) => {
      const list = map.get(key);
      if (list) {
        if (!list.some((x) => x.id === sub.id)) list.push(sub);
      } else {
        map.set(key, [sub]);
      }
    };

    for (const s of live) {
      if (s.proxy) continue;
      const phases = [currentPhase(s, today), ...activePhases(s, today)];
      for (const v of phases) {
        const route = paymentRouteAt(v, today);
        if (!route.methodId || !byId.has(route.methodId)) continue;
        if (route.fundingMethodId && byId.has(route.fundingMethodId)) {
          let chMap = viaMap.get(route.fundingMethodId);
          if (!chMap) {
            chMap = new Map();
            viaMap.set(route.fundingMethodId, chMap);
          }
          pushMap(chMap, route.methodId, s);
          seen.add(route.fundingMethodId);
          seen.add(route.methodId);
        } else {
          pushMap(directMap, route.methodId, s);
          seen.add(route.methodId);
        }
      }
    }

    // 资金卡节点：所有非通道卡，或被任意通道作为资金卡指向的账户
    const fundingCards = state.methods.filter((m) => !isChannelMethod(m) || viaMap.has(m.id) || state.methods.some((other) => other.defaultFundingId === m.id));
    const fundingIds = new Set(fundingCards.map((m) => m.id));

    const built: FundingNode[] = fundingCards
      .map((card) => {
        const chMap = viaMap.get(card.id);
        const viaChannels: Array<{ channel: PaymentMethod; subs: Subscription[] }> = [];
        // 按钱包中通道的顺序排列
        for (const m of state.methods) {
          const subs = chMap?.get(m.id);
          if (subs?.length) viaChannels.push({ channel: m, subs });
        }
        // 默认资金卡指向本卡、但尚无活跃订阅的通道也纳入结构
        for (const m of state.methods) {
          if (m.defaultFundingId === card.id && !viaChannels.some((x) => x.channel.id === m.id)) {
            viaChannels.push({ channel: m, subs: [] });
          }
        }
        return {
          card,
          direct: directMap.get(card.id) ?? [],
          viaChannels,
        };
      })
      .filter((n) => n.direct.length > 0 || n.viaChannels.length > 0 || seen.has(n.card.id));

    // 仅靠自身余额运行的独立通道（未绑底层卡且未被当作资金卡）
    const alone = state.methods
      .filter((m) => !fundingIds.has(m.id) && (directMap.get(m.id)?.length ?? 0) > 0)
      .map((channel) => ({ channel, subs: directMap.get(channel.id) ?? [] }));

    return { nodes: built, standalone: alone };
  }, [state.methods, live, today, byId]);

  const hasAnyChain = nodes.some((n) => n.viaChannels.length > 0);
  if (!nodes.length && !standalone.length) {
    return <EmptyState kind="wallet" size="hero" title={t('wallet.chain.empty')} />;
  }

  return (
    <div className="chain-board">
      {!hasAnyChain && (
        <div className="card muted" style={{ padding: '14px 16px', whiteSpace: 'pre-line', fontSize: 'var(--fs-1)' }}>
          {t('wallet.chain.empty')}
        </div>
      )}

      {nodes.length > 0 && (
        <div className="stack" style={{ gap: 12 }}>
          <div className="group-t">{t('wallet.chain.cards')}</div>
          {nodes.map(({ card, direct, viaChannels }) => {
            const r = runways.get(card.id);
            const allSubs = [...direct, ...viaChannels.flatMap((x) => x.subs)];
            const uniqueSubs = [...new Map(allSubs.map((s) => [s.id, s])).values()];
            const monthly = sumTotals(uniqueSubs.map((s) => monthlyTotalByBasis(state, s, today, card.id, 'funding', false, card.currency)));
            const daysLeft = r?.runsOutOn ? diffDays(today, r.runsOutOn) : Infinity;
            const tone = r?.shortfall ? (daysLeft <= 7 ? 'red' : daysLeft <= 30 ? 'orange' : undefined) : undefined;
            const viaSubCount = viaChannels.reduce((acc, x) => acc + x.subs.length, 0);
            return (
              <section key={card.id} className="chain-card">
                <div
                  className="chain-card-head"
                  role="button"
                  tabIndex={0}
                  onClick={() => onOpenMethod(card.id)}
                  onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), onOpenMethod(card.id))}
                >
                  <MethodMark m={card} size={34} />
                  <div className="chain-card-title">
                    <div className="chain-card-name">
                      <span>{methodWithLast4(card, methodName(card))}</span>
                      {tone && <span className={`badge ${tone}`}>{t('wallet.card.low')}</span>}
                    </div>
                    <div className="chain-card-sub">
                      <span>{t('wallet.card.subs', { count: uniqueSubs.length })}</span>
                      {viaSubCount > 0 && <span>{t('wallet.card.viaCount', { count: viaSubCount })}</span>}
                      {r?.shortfall && <span>{cnDateAuto(r.shortfall.date, today)}</span>}
                    </div>
                  </div>
                  <div className="chain-card-metrics">
                    <div>
                      <div className="chain-card-amt">
                        <FxAmount total={monthly} direction={-1} ccy={card.currency} compact />
                      </div>
                      {r && (
                        <div className="chain-card-bal">
                          {t('wallet.card.balance')} {formatTotal(r.partial.current, card.currency, { compact: true })}
                        </div>
                      )}
                    </div>
                    {!ro && onRebind && uniqueSubs.length > 0 && (
                      <button
                        type="button"
                        className="chip-btn"
                        onClick={(e) => {
                          e.stopPropagation();
                          onRebind(card);
                        }}
                      >
                        {t('wallet.sheet.rebindAction')}
                      </button>
                    )}
                    <Icon name="right" size={14} className="chain-chev" />
                  </div>
                </div>

                {(direct.length > 0 || viaChannels.length > 0) && (
                  <div className="chain-branches">
                    {direct.length > 0 && (
                      <div className="chain-branch">
                        <div className="chain-via">
                          <MethodMark m={card} size={22} flag={false} />
                          <span className="chain-via-text">
                            <b>{t('wallet.chain.direct')}</b>
                            <small>{t('wallet.card.subs', { count: direct.length })}</small>
                          </span>
                        </div>
                        <div className="chain-subs">
                          {direct.map((s) => (
                            <SubChip key={s.id} s={s} state={state} today={today} onOpen={onOpenSub} />
                          ))}
                        </div>
                      </div>
                    )}
                    {viaChannels.map(({ channel, subs }) => {
                      const chRunway = runways.get(channel.id);
                      const chHint = chRunway
                        ? chRunway.depletesOn
                          ? t('wallet.runway.depletesShort', { date: cnDateAuto(chRunway.depletesOn, today), card: methodName(card) })
                          : `${t('wallet.card.balance')} ${formatTotal(chRunway.partial.current, channel.currency, { compact: true })}`
                        : t('wallet.card.subs', { count: subs.length });
                      return (
                        <div key={channel.id} className="chain-branch">
                          <button type="button" className="chain-via" onClick={() => onOpenMethod(channel.id)}>
                            <MethodMark m={channel} size={22} />
                            <span className="chain-via-text">
                              <b>{t('wallet.sheet.viaChannel', { name: methodName(channel) })}</b>
                              <small>{chHint}</small>
                            </span>
                            <Icon name="right" size={13} className="chain-chev" />
                          </button>
                          <div className="chain-subs">
                            {subs.length > 0 ? (
                              subs.map((s) => <SubChip key={s.id} s={s} state={state} today={today} onOpen={onOpenSub} />)
                            ) : (
                              <span className="muted" style={{ fontSize: 'var(--fs-1)', paddingTop: 6 }}>
                                {t('wallet.sheet.defaultFunding')}
                              </span>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>
            );
          })}
        </div>
      )}

      {standalone.length > 0 && (
        <div className="stack" style={{ gap: 12 }}>
          <div className="group-t">{t('wallet.chain.standalone')}</div>
          {standalone.map(({ channel, subs }) => {
            const r = runways.get(channel.id);
            const monthly = sumTotals(subs.map((s) => monthlyTotalByBasis(state, s, today, channel.id, 'channel', false, channel.currency)));
            return (
              <section key={channel.id} className="chain-card">
                <button type="button" className="chain-card-head" onClick={() => onOpenMethod(channel.id)}>
                  <MethodMark m={channel} size={32} />
                  <div className="chain-card-title">
                    <div className="chain-card-name">
                      <span>{methodName(channel)}</span>
                    </div>
                    <div className="chain-card-sub">
                      <span>{t('wallet.sheet.selfFunded')}</span>
                      <span>{t('wallet.card.subs', { count: subs.length })}</span>
                    </div>
                  </div>
                  <div className="chain-card-metrics">
                    <div>
                      <div className="chain-card-amt">
                        <FxAmount total={monthly} direction={-1} ccy={channel.currency} compact />
                      </div>
                      {r && (
                        <div className="chain-card-bal">
                          {t('wallet.card.balance')} {formatTotal(r.partial.current, channel.currency, { compact: true })}
                        </div>
                      )}
                    </div>
                  </div>
                </button>
                <div className="chain-branches">
                  <div className="chain-branch">
                    <div className="chain-via">
                      <MethodMark m={channel} size={22} />
                      <span className="chain-via-text">
                        <b>{t('wallet.sheet.selfFunded')}</b>
                      </span>
                    </div>
                    <div className="chain-subs">
                      {subs.map((s) => (
                        <SubChip key={s.id} s={s} state={state} today={today} onOpen={onOpenSub} />
                      ))}
                    </div>
                  </div>
                </div>
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
}

function SubChip({ s, state, today, onOpen }: { s: Subscription; state: AppState; today: string; onOpen: (s: Subscription) => void }) {
  const vs = bundleView(s, state.subscriptions);
  const cur = currentPhase(vs, today);
  return (
    <button type="button" className="chain-sub-chip" onClick={() => onOpen(s)}>
      <SubIcon sub={s} size={20} />
      <span className="chain-sub-name">{s.name}</span>
      <span className="chain-sub-price">
        {money(currentPrice(vs, today), cur.currency)} {cycleLabel(cur.cycle)}
      </span>
    </button>
  );
}

/**
 * 批量换绑资金卡弹窗：
 * - 从通道（如美区 App Store A）发起：列出该通道下所有活跃订阅，统一切换底层 fundingMethodId，可选同步更新 defaultFundingId；
 * - 从资金卡（如即将过期的虚拟卡 X）发起：列出直刷与经各通道扣到此卡的全部活跃订阅，自生效日起迁到新卡，历史统计零篡改。
 */
export function RebindFundingSheet({ source, state, today, onClose }: { source: PaymentMethod; state: AppState; today: string; onClose: () => void }) {
  const fromChannel = isChannelMethod(source);
  const candidates = useMemo(() => fundingCandidates(state.methods, source.id), [state.methods, source.id]);
  const eligible = useMemo(
    () =>
      liveSubs(state, today).filter((s) => {
        if (s.proxy) return false;
        const route = paymentRouteAt(currentPhase(s, today), today);
        return fromChannel ? route.methodId === source.id : route.methodId === source.id || route.fundingMethodId === source.id;
      }),
    [state, today, source.id, fromChannel],
  );
  const [targetId, setTargetId] = useState<string | undefined>(() => candidates.find((c) => c.id !== source.defaultFundingId)?.id ?? candidates[0]?.id);
  const [effectiveDate, setEffectiveDate] = useState(today);
  const [picked, setPicked] = useState<Set<string>>(() => new Set(eligible.map((s) => s.id)));
  const [syncDefault, setSyncDefault] = useState(fromChannel);

  const toggle = (id: string) =>
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const channelIds = useMemo(() => new Set(state.methods.filter(isChannelMethod).map((m) => m.id)), [state.methods]);

  const submit = () =>
    run(
      async () => {
        const latest = getState();
        const updated = batchRebindFunding(latest.subscriptions, picked, effectiveDate, targetId, today, channelIds);
        if (updated.length) await saveSubsBatch(updated);
        if (fromChannel && syncDefault) {
          const latestSource = latest.methods.find((m) => m.id === source.id) ?? source;
          if (latestSource.defaultFundingId !== targetId) {
            await saveMethod({ ...latestSource, defaultFundingId: targetId });
          }
        }
        onClose();
      },
      t('wallet.rebind.saved', { count: picked.size }),
    );

  return (
    <Sheet
      narrow
      title={t('wallet.rebind.title')}
      onClose={onClose}
      foot={
        <>
          <button type="button" className="btn" onClick={onClose}>
            {t('wallet.editor.cancel')}
          </button>
          <button type="button" className="btn primary" disabled={picked.size === 0 || (!targetId && !fromChannel)} onClick={submit}>
            {t('wallet.rebind.submit', { count: picked.size })}
          </button>
        </>
      }
    >
      <div className="stack">
        <Group foot={t('wallet.rebind.effectiveHint')}>
          <Cell label={t('wallet.rebind.target')}>
            <MethodPicker methods={candidates} value={targetId} onChange={setTargetId} />
          </Cell>
          <Cell label={t('wallet.rebind.effective')}>
            <DatePicker ariaLabel={t('wallet.rebind.effective')} value={effectiveDate} onChange={(v) => v && setEffectiveDate(v)} />
          </Cell>
          {fromChannel && (
            <Cell label={t('wallet.rebind.updateDefault', { name: methodName(source) })}>
              <Toggle label={t('wallet.rebind.updateDefault', { name: methodName(source) })} checked={syncDefault} onChange={setSyncDefault} />
            </Cell>
          )}
        </Group>

        <Group title={t('wallet.rebind.subs', { count: picked.size })}>
          {eligible.length === 0 ? (
            <div className="cell muted">{t('wallet.rebind.none')}</div>
          ) : (
            eligible.map((s) => {
              const vs = bundleView(s, state.subscriptions);
              const cur = currentPhase(vs, today);
              const route = paymentRouteAt(cur, today);
              const ch = state.methods.find((x) => x.id === route.methodId);
              const fm = state.methods.find((x) => x.id === route.fundingMethodId);
              const on = picked.has(s.id);
              const subLine =
                ch && fm ? t('detail.field.fundingVia', { channel: methodName(ch), card: methodWithLast4(fm, methodName(fm)) }) : ch ? methodName(ch) : '';
              return (
                <button key={s.id} type="button" className="rebind-row" role="checkbox" aria-checked={on} onClick={() => toggle(s.id)}>
                  <span className={`rebind-check ${on ? 'on' : ''}`} aria-hidden="true">
                    {on && <Icon name="check" size={12} />}
                  </span>
                  <SubIcon sub={s} size={26} />
                  <span className="rebind-row-meta">
                    <b>{s.name}</b>
                    {subLine && <small>{subLine}</small>}
                  </span>
                  <span className="muted" style={{ fontSize: 'var(--fs-1)', fontVariantNumeric: 'tabular-nums' }}>
                    {money(currentPrice(vs, today), cur.currency)}
                  </span>
                </button>
              );
            })
          )}
        </Group>
      </div>
    </Sheet>
  );
}

/** 判断卡的关联列表里非停用排前 */
export const sortLinkedSubs = (subs: Subscription[], state: AppState, today: string) => {
  const stopped = (s: Subscription) => isStopped(currentPhase(bundleView(s, state.subscriptions), today).status);
  return [...subs].sort((a, b) => Number(stopped(a)) - Number(stopped(b)));
};
