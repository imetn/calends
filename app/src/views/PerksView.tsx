import { useState } from 'react';
import { createPortal } from 'react-dom';
import { amountTotal, formatTotal, sumTotals } from '../../../shared/fx-total.ts';
import { currentPhase, currentPrice, cycleLabel, effectiveStatus, isStopped, perLabel } from '../../../shared/billing.ts';
import { allChildrenOf, bundleView, childrenOf, displayCycle, isFreeBundlePhase } from '../../../shared/bundle.ts';
import { cnDateFull, money } from '../../../shared/format.ts';
import { t } from '../../../shared/i18n.ts';
import { listWords } from '../../../shared/list-scope.ts';
import { perksOf, perkStatus, resalesForPerk, resalesOf, resaleValue } from '../../../shared/perks.ts';
import { netCost } from '../../../shared/transfers.ts';
import type { AppState, Perk, Resale, Subscription } from '../../../shared/types.ts';
import { EmptyState } from '../components/EmptyGraphic.tsx';
import { Seg } from '../components/inputs.tsx';
import { PerkIcon, SubIcon } from '../components/marks.tsx';
import { PerkSheet } from '../components/PerkSheet.tsx';
import { ResaleSheet } from '../components/ResaleSheet.tsx';
import { saveSub, saveSubsBatch } from '../store.ts';
import { run } from '../toast.ts';
import { useTextSearch } from '../use-search.ts';
import { LinkedSubSheet } from './editor/LinkedSubSheet.tsx';
import { buildLinkedChildSub, EMPTY_LINKED } from './editor/linked.ts';

type PerkFilter = 'all' | 'active' | 'used' | 'resold' | 'expired';

/**
 * 「订阅」页条件第 4 视图（权益汇总）：按主订阅轻分组，一屏总览全部附赠/加购会员与附带权益。
 * 不增侧边栏一级入口，不挂范围报告。
 */
export function PerksView({ state, today, query, onOpen }: { state: AppState; today: string; query: string; onOpen: (s: Subscription) => void }) {
  const [filter, setFilter] = useState<PerkFilter>('all');
  const [perkModal, setPerkModal] = useState<{ parentId: string; perkId: string } | null>(null);
  const [resaleModal, setResaleModal] = useState<{ parentId: string; perk: Perk } | null>(null);
  const [activateModal, setActivateModal] = useState<{ parentId: string; perk: Perk } | null>(null);
  const base = state.settings.baseCurrency;
  const words = listWords(query);
  const ownSubs = state.subscriptions.filter((s) => !s.proxy);
  const haystacks = ownSubs.flatMap((parent) => [
    ...allChildrenOf(parent.id, state.subscriptions).map((c) => `${parent.name} ${c.name}`),
    ...perksOf(parent).map((pk) => `${parent.name} ${pk.name} ${pk.note ?? ''}`),
  ]);
  const matchText = useTextSearch(haystacks);
  const matchWords = (text: string) => !words.length || words.every((w) => matchText(w, text));

  const groups = ownSubs
    .map((parent) => {
      const activeKids = childrenOf(parent.id, state.subscriptions, today);
      const activeIds = new Set(activeKids.map((x) => x.sub.id));
      // 曾关联过的历史子订阅（如前 3 个月半价后转独立全价）也一并纳入追溯列表
      const pastKids = allChildrenOf(parent.id, state.subscriptions)
        .filter((c) => !activeIds.has(c.id))
        .map((sub) => ({ sub, historical: true as const }));

      const kidRows = [
        ...activeKids.map(({ sub: child, phase: cur, upcoming }) => {
          const view = bundleView(child, state.subscriptions);
          const st = effectiveStatus(view, today);
          const free = isFreeBundlePhase(cur);
          const sales = [...resalesOf(parent).filter((r) => r.subId === child.id), ...resalesOf(child)].filter((r) => r.date <= today);
          const rec = sales.length ? sumTotals(sales.map((r) => amountTotal(r.amount, r.currency, resaleValue(state, r, base)))) : undefined;
          const status = isStopped(st) ? ('expired' as const) : st === 'paused' ? ('paused' as const) : ('active' as const);
          return {
            child,
            free,
            cur,
            upcoming,
            historical: false,
            st,
            rec,
            status,
          };
        }),
        ...pastKids.map(({ sub: child }) => {
          const view = bundleView(child, state.subscriptions);
          const cur = currentPhase(view, today);
          const sales = [...resalesOf(parent).filter((r) => r.subId === child.id), ...resalesOf(child)].filter((r) => r.date <= today);
          const rec = sales.length ? sumTotals(sales.map((r) => amountTotal(r.amount, r.currency, resaleValue(state, r, base)))) : undefined;
          return {
            child,
            free: false,
            cur,
            upcoming: false,
            historical: true,
            st: effectiveStatus(view, today),
            rec,
            status: 'expired' as const,
          };
        }),
      ].filter((row) => {
        if (!matchWords(`${parent.name} ${row.child.name}`)) return false;
        if (filter === 'all') return true;
        if (filter === 'active') return row.status === 'active';
        if (filter === 'resold') return !!row.rec;
        if (filter === 'expired') return row.status === 'expired';
        return false;
      });

      const kidIds = new Set(kidRows.map((r) => r.child.id));
      const perkOrder = { active: 0, paused: 0, used: 1, expired: 2, ended: 2 } as const;
      const perkRows = perksOf(parent)
        .map((pk, idx) => {
          const st = perkStatus(parent, pk, today);
          const sales = resalesForPerk(parent, pk.id).filter((r) => r.date <= today);
          const rec = sales.length ? sumTotals(sales.map((r) => amountTotal(r.amount, r.currency, resaleValue(state, r, base)))) : undefined;
          return { pk, idx, st, rec };
        })
        .filter((row) => {
          if (filter !== 'used' && row.pk.linkedSubId && kidIds.has(row.pk.linkedSubId)) return false;
          if (!matchWords(`${parent.name} ${row.pk.name} ${row.pk.note ?? ''}`)) return false;
          if (filter === 'all') return true;
          if (filter === 'active') return row.st === 'active';
          if (filter === 'used') return row.st === 'used' || !!row.pk.used;
          if (filter === 'resold') return !!row.rec;
          if (filter === 'expired') return row.st === 'expired' || row.st === 'ended';
          return true;
        })
        .sort((a, b) => perkOrder[a.st] - perkOrder[b.st] || a.idx - b.idx);

      const hasResale = resalesOf(parent).some((r) => r.date <= today);
      const cost = hasResale ? netCost(state, parent, today, base) : undefined;
      return { parent, kidRows, perkRows, cost };
    })
    .filter((g) => g.kidRows.length > 0 || g.perkRows.length > 0);

  const modalParent = perkModal ? state.subscriptions.find((s) => s.id === perkModal.parentId) : undefined;
  const modalPerk = modalParent && perkModal ? (modalParent.perks ?? []).find((p) => p.id === perkModal.perkId) : undefined;
  const modalLinkedSub = modalPerk?.linkedSubId ? state.subscriptions.find((x) => x.id === modalPerk.linkedSubId) : undefined;
  const modalParentSt = modalParent ? effectiveStatus(bundleView(modalParent, state.subscriptions), today) : undefined;
  const modalCanActivate =
    !!modalParent && !!modalPerk && !modalPerk.linkedSubId && !!modalParentSt && !isStopped(modalParentSt) && (!modalPerk.until || modalPerk.until >= today);
  const modalSales = modalParent && modalPerk ? resalesForPerk(modalParent, modalPerk.id).filter((r) => r.date <= today) : [];
  const modalRecovered = modalSales.length
    ? formatTotal(sumTotals(modalSales.map((r) => amountTotal(r.amount, r.currency, resaleValue(state, r, base)))), base, { direction: 1, compact: true })
    : undefined;

  const resaleParent = resaleModal ? state.subscriptions.find((s) => s.id === resaleModal.parentId) : undefined;
  const activateParent = activateModal ? state.subscriptions.find((s) => s.id === activateModal.parentId) : undefined;

  return (
    <div className="stack">
      <div className="row">
        <Seg
          small
          value={filter}
          onChange={setFilter}
          options={[
            ['all', t('list.all')],
            ['active', t('detail.perk.status.active')],
            ['used', t('detail.perk.status.used')],
            ['resold', t('list.perks.filterResold')],
            ['expired', t('detail.perk.status.expired')],
          ]}
        />
      </div>

      {!groups.length ? (
        <EmptyState kind="search" size="md" body={t('list.perks.empty')} />
      ) : (
        <div className="stack">
          {groups.map(({ parent, kidRows, perkRows, cost }) => {
            const pcur = currentPhase(bundleView(parent, state.subscriptions), today);
            return (
              <section key={parent.id} className="card">
                <button type="button" className="dt-bundle-row" onClick={() => onOpen(parent)}>
                  <SubIcon sub={parent} size={30} proxied />
                  <span className="dt-bundle-main">
                    <span className="dt-bundle-name">
                      <b>{parent.name}</b>
                    </span>
                    <small className="muted">
                      {money(currentPrice(bundleView(parent, state.subscriptions), today), pcur.currency)}/{perLabel({ cycle: pcur.cycle })}
                    </small>
                  </span>
                  {cost && !cost.incomplete && (
                    <span className="dt-bundle-price">
                      <span className={`num ${cost.net < 0 ? 'gain' : ''}`}>
                        {t(cost.net < 0 ? 'detail.transfer.netGain' : 'detail.transfer.net')}{' '}
                        {formatTotal(cost.partial, base, { direction: -1, compact: true })}
                      </span>
                    </span>
                  )}
                </button>

                <div className="dt-bundle-list">
                  {kidRows.map(({ child, free, cur, upcoming, historical, st, rec }) => {
                    const cycle = displayCycle(cur, upcoming ? cur.start : today);
                    return (
                      <button key={`k-${child.id}`} type="button" className="dt-bundle-row" onClick={() => onOpen(child)}>
                        <SubIcon sub={child} size={26} proxied />
                        <span className="dt-bundle-main">
                          <span className="dt-bundle-name">
                            <b>{child.name}</b>
                            <span className={`dt-badge ${free ? 'acc' : ''}`}>
                              {t(historical ? 'list.perks.historicalBundle' : free ? 'list.badge.included' : 'list.perks.addon')}
                            </span>
                            {st === 'paused' && <span className="dt-badge warn">{t('list.status.paused')}</span>}
                            {!historical && isStopped(st) && <span className="dt-badge">{t(`list.status.${st}`)}</span>}
                          </span>
                          <small className="muted">
                            {free ? cycleLabel(cycle) : `${money(currentPrice(cur, upcoming ? cur.start : today), cur.currency)}/${perLabel({ cycle })}`}
                          </small>
                        </span>
                        {rec && (
                          <span className="dt-bundle-price">
                            <span className="num gain dt-bundle-rec">{formatTotal(rec, base, { direction: 1, compact: true })}</span>
                          </span>
                        )}
                      </button>
                    );
                  })}

                  {perkRows.map(({ pk, st, rec }) => {
                    const meta = [
                      pk.cycle ? cycleLabel(pk.cycle) : undefined,
                      pk.until ? t('detail.perk.untilShort', { date: cnDateFull(pk.until) }) : undefined,
                      pk.note,
                    ]
                      .filter(Boolean)
                      .join(' / ');
                    const done = st === 'used' || st === 'expired' || st === 'ended';
                    return (
                      <button
                        key={`p-${pk.id}`}
                        type="button"
                        className={`dt-bundle-row ${done ? 'dt-perk-done' : ''}`}
                        onClick={() => setPerkModal({ parentId: parent.id, perkId: pk.id })}
                      >
                        <PerkIcon perk={pk} size={26} proxied />
                        <span className="dt-bundle-main">
                          <span className="dt-bundle-name">
                            <b>{pk.name}</b>
                          </span>
                          {meta && <small className="muted">{meta}</small>}
                        </span>
                        {(rec || st !== 'active') && (
                          <span className="dt-bundle-price">
                            {rec && <span className="num gain dt-perk-rec">{formatTotal(rec, base, { direction: 1, compact: true })}</span>}
                            {st !== 'active' && (
                              <span className={`dt-badge ${st === 'used' ? 'ok' : st === 'paused' ? 'warn' : ''}`}>{t(`detail.perk.status.${st}`)}</span>
                            )}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              </section>
            );
          })}
        </div>
      )}

      {modalParent &&
        modalPerk &&
        createPortal(
          <PerkSheet
            list={modalParent.perks ?? []}
            perkId={modalPerk.id}
            initialView
            readonly={!!state.readonly || !!modalParent.proxy}
            status={perkStatus(modalParent, modalPerk, today)}
            recoveredText={modalRecovered}
            linkedSub={modalLinkedSub}
            onOpenSub={(target) => {
              setPerkModal(null);
              onOpen(target);
            }}
            onToggleUsed={
              !modalPerk.linkedSubId && !state.readonly && !modalParent.proxy
                ? (nextUsed) => {
                    const next = (modalParent.perks ?? []).map((p) => (p.id === modalPerk.id ? { ...p, used: nextUsed || undefined } : p));
                    return run(() => saveSub({ ...modalParent, perks: next }), t('detail.perk.saved'));
                  }
                : undefined
            }
            onActivate={
              modalCanActivate
                ? () => {
                    setPerkModal(null);
                    setActivateModal({ parentId: modalParent.id, perk: modalPerk });
                  }
                : undefined
            }
            onResale={
              !state.readonly && !modalParent.proxy
                ? () => {
                    setPerkModal(null);
                    setResaleModal({ parentId: modalParent.id, perk: modalPerk });
                  }
                : undefined
            }
            onSave={(next: Perk[]) =>
              run(async () => {
                await saveSub({ ...modalParent, perks: next.length ? next : undefined });
                setPerkModal(null);
              }, t('detail.perk.saved'))
            }
            onClose={() => setPerkModal(null)}
          />,
          document.body,
        )}

      {resaleParent &&
        resaleModal &&
        createPortal(
          <ResaleSheet
            sub={resaleParent}
            subs={state.subscriptions}
            list={resaleParent.resales ?? []}
            perks={resaleParent.perks ?? []}
            defaultPerkId={resaleModal.perk.id}
            defaultItem={resaleModal.perk.name}
            currency={currentPhase(bundleView(resaleParent, state.subscriptions), today).currency}
            today={today}
            onSave={(next: Resale[], targetSubId: string, markPerkUsedId?: string) =>
              run(async () => {
                const target = targetSubId === resaleParent.id ? resaleParent : state.subscriptions.find((x) => x.id === targetSubId);
                if (!target) return;
                const nextPerks =
                  markPerkUsedId && target.id === resaleParent.id
                    ? (target.perks ?? []).map((p) => (p.id === markPerkUsedId ? { ...p, used: true } : p))
                    : target.perks;
                await saveSub({ ...target, resales: next.length ? next : undefined, perks: nextPerks?.length ? nextPerks : undefined });
                setResaleModal(null);
              }, t('detail.resale.saved'))
            }
            onClose={() => setResaleModal(null)}
          />,
          document.body,
        )}

      {activateParent &&
        activateModal &&
        createPortal(
          <LinkedSubSheet
            parent={activateParent}
            isNewParent={false}
            state={state}
            today={today}
            linked={EMPTY_LINKED}
            fromPerk={activateModal.perk}
            onSave={(change) => {
              if (change.kind !== 'new') return;
              const child = buildLinkedChildSub(change, activateParent, today);
              const nextPerks = (activateParent.perks ?? []).map((p) => (p.id === activateModal.perk.id ? { ...p, used: true, linkedSubId: child.id } : p));
              void run(async () => {
                await saveSubsBatch([{ ...activateParent, perks: nextPerks }, child]);
                setActivateModal(null);
              }, t('detail.perk.activated'));
            }}
            onClose={() => setActivateModal(null)}
          />,
          document.body,
        )}
    </div>
  );
}
