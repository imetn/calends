import { methodEditConflict, withoutTopUp } from '../ledger-writes.ts';
import { missingMethods } from '../../../shared/payment-methods.ts';
import { ConfirmButton } from '../components/ConfirmButton.tsx';
import { formatTotal, sumTotals, totalNote } from '../../../shared/fx-total.ts';
import { FxAmount } from '../components/FxAmount.tsx';
import { copyParts } from '../components/copy.tsx';
import { CARD_KINDS, CardFace, faceClass } from '../components/PayCardFace.tsx';
import { base } from '../base.ts';
import { closestCenter, DndContext, KeyboardSensor, MouseSensor, TouchSensor, useSensor, useSensors, type DragEndEvent } from '@dnd-kit/core';
import { arrayMove, rectSortingStrategy, SortableContext, sortableKeyboardCoordinates, useSortable } from '@dnd-kit/sortable';
import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  activePhases,
  projectedMonthlyDrain,
  fallbackTarget,
  subscriptionsViaMethod,
  fromPoints,
  toPoints,
  addDays,
  currentPhase,
  currentPrice,
  cycleLabel,
  diffDays,
  effectiveStatus,
  monthlyTotal,
  editedBalance,
  liveExpiry,
  runwayFor,
  uid,
  type Runway,
  isStopped,
} from '../../../shared/billing.ts';
import { bundleView } from '../../../shared/bundle.ts';
import { formatMethodAmount, formatMethodFlow, flow, cnDate, cnDateAuto, cnDateFull, money, relDays } from '../../../shared/format.ts';
import { toBaseAt } from '../../../shared/fx.ts';
import { intlLocale } from '../../../shared/i18n.ts';
import { BALANCE_KINDS, type AppState, type CardNetwork, type MethodKind, type PaymentMethod, type Subscription, type TopUp } from '../../../shared/types.ts';
import { DatePicker } from '../components/DatePicker.tsx';
import { EmptyState } from '../components/EmptyGraphic.tsx';
import { IconButton, Cell, Group, Toolbar } from '../components/ui.tsx';
import { ClearablePreview, LinkInput, NoteInput, NumInput, MoneyInput, Seg, Toggle } from '../components/inputs.tsx';
import { Sheet } from '../components/overlays.tsx';
import { Icon } from '../components/icons.tsx';
import { MethodMark, NetworkMark, SubIcon } from '../components/marks.tsx';
import { bankOf, brandOf, domainOf, KIND_BG, KIND_LABEL, liveSubs, methodName, NETWORKS } from '../derive.ts';
import { deleteMethod, getState, mergeEdits, reorderMethods, saveMethod, today, useStore } from '../store.ts';
import { run } from '../toast.ts';
import { compressLogo } from '../handoff.ts';
import { useRemoteImagePaste } from '../remote-icon.ts';
import { IconStudioSheet } from '../components/IconStudioSheet.tsx';
import type { StudioInput } from '../icon-studio.ts';
import type { IconFormatState } from '../../../shared/icon-format.ts';
import { faviconOf, isImageIcon } from '../../../shared/icon.ts';
import { methodReferences, POINTS_KINDS } from '../../../shared/ledger-edit.ts';
import { go } from '../router.ts';
import { BANKS } from '../../../shared/banks.ts';
import { CurrencySelect, CurrencyTag, Picker, RegionSelect } from '../components/Picker.tsx';
import { t } from '../../../shared/i18n.ts';
import { tx } from '../i18n.ts';
import { useMoneyPair } from '../components/MoneyPair.tsx';

function RunwayCard({ r, today, state, flat, detailsOnly }: { r: Runway; today: string; state: AppState; flat?: boolean; detailsOnly?: boolean }) {
  // 大字 / 小字金额跟随显示货币设置
  const pair = useMoneyPair(state);
  const m = r.method;
  const until = r.runsOutOn ?? r.fallbackSwitch?.date;
  const daysLeft = until ? diffDays(today, until) : Infinity;
  const pct = r.incomplete || (r.monthlyDrain <= 0 && !r.fallbackSwitch) ? 0 : Math.min(100, (Math.min(daysLeft, 365) / 365) * 100);
  const tone = daysLeft <= 7 ? 'out' : daysLeft <= (m.lowRunwayDays ?? 30) ? 'low' : '';
  const bal = m.points ? { main: formatMethodAmount(r.current, m), alt: money(r.current, m.currency) } : pair(r.current, m.currency, { plain: true });
  const body = (
    <div className="runway">
      <div className="rw-top">
        <MethodMark m={m} />
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontWeight: 600 }}>{m.name}</div>
          {!detailsOnly && (
            <div className="muted" style={{ fontSize: 'var(--fs-1)' }}>
              {t('wallet.runway.drain', {
                amount:
                  m.points && !r.partial.monthlyDrain.incomplete
                    ? formatMethodFlow(-r.monthlyDrain, m)
                    : formatTotal(r.partial.monthlyDrain, m.currency, { direction: -1, compact: true }),
              })}
            </div>
          )}
        </div>
        {!detailsOnly && (
          <div style={{ textAlign: 'right' }}>
            <div className="rw-bal">{r.partial.current.incomplete ? formatTotal(r.partial.current, m.currency) : bal.main}</div>
            {!r.partial.current.incomplete && bal.alt && (
              <div className="soft" style={{ fontSize: 'var(--fs-1)' }}>
                {bal.alt}
              </div>
            )}
          </div>
        )}
      </div>
      <div className={`rw-track ${tone}`}>
        <span style={{ width: `${pct}%` }} />
      </div>
      <div className="rw-scale">
        <span>{t('wallet.runway.scale.today')}</span>
        <span>{t('wallet.runway.scale.m3')}</span>
        <span>{t('wallet.runway.scale.m6')}</span>
        <span>{t('wallet.runway.scale.m9')}</span>
        <span>{t('wallet.runway.scale.y1')}</span>
      </div>
      <div className="rw-note">
        {/* 缺汇率时月消耗、余额推演算不出：说明不完整，不说「够用」 */}
        {r.incomplete ? (
          totalNote(r.partial.topUp12m)
        ) : r.fallbackSwitch && !r.shortfall ? (
          t('wallet.chain.switch', {
            date: cnDateAuto(r.fallbackSwitch.date, today),
            name: fallbackTarget(m, state.methods)?.name ?? '',
            amount: formatMethodAmount(r.fallbackSwitch.beforeSwitch, m),
          })
        ) : r.monthlyDrain <= 0 && !r.shortfall ? (
          t('wallet.runway.noSubs')
        ) : r.shortfall && r.coveredCharges === 0 ? (
          <>
            {tx('wallet.runway.shortNow', {
              date: <b>{cnDateAuto(r.shortfall.date, today)}</b>,
              rel: relDays(daysLeft),
              name: r.shortfall.sub.name,
              amount:
                m.points && r.shortfall.currency === m.currency ? formatMethodAmount(r.shortfall.amount, m) : money(r.shortfall.amount, r.shortfall.currency),
              topup: <b>{m.points ? formatMethodAmount(r.topUp12m, m) : money(r.topUp12m, m.currency, { compact: true })}</b>,
            })}
          </>
        ) : r.shortfall && r.topUp12m > 0 ? (
          <>
            {tx('wallet.runway.shortLater', {
              periods: <b>{t('wallet.runway.periods', { count: r.coveredCharges })}</b>,
              date: <b>{cnDateAuto(r.shortfall.date, today)}</b>,
              rel: relDays(daysLeft),
              name: r.shortfall.sub.name,
              topup: <b>{m.points ? formatMethodAmount(r.topUp12m, m) : money(r.topUp12m, m.currency, { compact: true })}</b>,
            })}
          </>
        ) : (
          <>{tx('wallet.runway.ok', { periods: <b>{t('wallet.runway.periods', { count: r.coveredCharges })}</b> })}</>
        )}
      </div>
    </div>
  );
  return flat ? body : <div className="card">{body}</div>;
}

/** 扣款推演只列到余额第一次变成负数的那一期，之后都不够扣，没必要再列 */
function projRows(r: Runway) {
  const first = r.upcoming.findIndex((c) => c.balanceAfter < 0);
  return first < 0 ? r.upcoming.slice(0, 10) : r.upcoming.slice(0, Math.min(first + 1, 10));
}
function projFoot(r: Runway, m: PaymentMethod): string | undefined {
  // 列表截断在不足那一期之前（如余额到期后才断供）时，不能说「之后都不够扣」
  const rows = projRows(r);
  if (!r.shortfall || !(rows[rows.length - 1]?.balanceAfter < 0)) return undefined;
  return t('wallet.runway.projFoot', { amount: m.points ? formatMethodAmount(r.topUp12m, m) : money(r.topUp12m, m.currency, { compact: true }) });
}

/** 这张卡正在付的订阅：按当前阶段归属（换区后新旧两段并行时，两张卡各算各的）；代付的钱不算我的支出。卡面与卡片详情同一口径 */
function paysWith(s: Subscription, m: PaymentMethod, today: string): boolean {
  return !s.proxy && [currentPhase(s, today), ...activePhases(s, today)].some((v) => v.methodId === m.id);
}

/** 卡面右下角的小字：设了余额的说还够扣几期，没设的显示卡号尾号 */
function cardHint(m: PaymentMethod, r: Runway | undefined): string {
  if (r) {
    if (r.incomplete) return totalNote(r.partial.current.incomplete ? r.partial.current : r.partial.topUp12m);
    if (r.monthlyDrain <= 0 && !r.shortfall) return t('wallet.card.noCharges');
    if (!r.shortfall) return t('wallet.card.enough');
    return r.coveredCharges ? t('wallet.card.periodsLeft', { count: r.coveredCharges }) : t('wallet.card.low');
  }
  if (m.last4) return `•••• ${m.last4}`;
  return BALANCE_KINDS.includes(m.kind) || Boolean(m.points) ? t('wallet.card.noBalance') : '';
}

/** 可拖动排序的卡片：拖起时放大、加深阴影，其余卡片让位 */
function SortableCard({ m, onOpen, children }: { m: PaymentMethod; onOpen: () => void; children: React.ReactNode }) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: m.id });
  return (
    <div
      ref={setNodeRef}
      className={`paycard ${faceClass(m)} ${isDragging ? 'lifted' : ''}`}
      // 拖动排序使用独立的 translate 属性
      style={
        {
          '--card-bg': m.color || KIND_BG[m.kind],
          translate: transform ? `${transform.x}px ${transform.y}px` : undefined,
          '--sort-t': transition ? transition.replace('transform', 'translate') : 'translate 0s',
        } as Record<string, string>
      }
      onMouseMove={(e) => {
        // 光泽跟着鼠标走，卡片朝鼠标方向轻微倾斜（最多 4°），像拿在手里转一下
        if (isDragging) return;
        const el = e.currentTarget;
        const b = el.getBoundingClientRect();
        const px = Math.max(-0.5, Math.min(0.5, (e.clientX - b.left) / b.width - 0.5));
        const py = Math.max(-0.5, Math.min(0.5, (e.clientY - b.top) / b.height - 0.5));
        el.style.setProperty('--mx', `${e.clientX - b.left}px`);
        el.style.setProperty('--my', `${e.clientY - b.top}px`);
        el.style.setProperty('--ry', `${(px * 8).toFixed(2)}deg`);
        el.style.setProperty('--rx', `${(-py * 8).toFixed(2)}deg`);
      }}
      onMouseLeave={(e) => {
        const el = e.currentTarget as HTMLElement;
        el.style.setProperty('--rx', '0deg');
        el.style.setProperty('--ry', '0deg');
      }}
    >
      <button type="button" className="pc-open" aria-label={m.name} {...attributes} {...listeners} onClick={onOpen} />
      {children}
    </div>
  );
}

export function Wallet({ state, today, onOpen }: { state: AppState; today: string; onOpen: (s: Subscription) => void }) {
  const [edit, setEdit] = useState<PaymentMethod | null>(null);
  const [topup, setTopup] = useState<{ m: PaymentMethod; current: number } | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const ro = !!state.readonly;
  const live = liveSubs(state, today);
  const runways = useMemo(() => new Map(state.methods.map((m) => [m.id, runwayFor(m, state, today)])), [state, today]);
  const visibleRunways = [...runways.values()].filter((r): r is Runway => !!r && (!!r.fallbackSwitch || !!r.shortfall || r.monthlyDrain > 0 || r.incomplete));
  const unassigned = useMemo(() => missingMethods(state, today), [state, today]);
  const sharedCount = state.subscriptions.filter((s) => s.share).length;
  const opened = state.methods.find((m) => m.id === open);
  const [dragging, setDragging] = useState(false);
  // 鼠标拖 6px 才算拖动，单击仍是打开；触屏长按 250ms 再拖，不影响滚动
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 6 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 250, tolerance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  const add = () => setEdit({ id: uid(), name: '', kind: 'appstore', currency: 'TRY' });

  return (
    <>
      <Toolbar
        title={t('wallet.title')}
        sub={state.methods.length > 0 ? t('wallet.sub', { count: state.methods.length }) : undefined}
        onAdd={ro ? undefined : add}
        addLabel={t('wallet.add')}
      >
        {!ro && (
          <button className="btn primary d-only" onClick={add}>
            <Icon name="plus" /> {t('wallet.add')}
          </button>
        )}
      </Toolbar>
      <div className="page fade-in stack">
        {state.methods.length === 0 ? (
          <EmptyState kind="wallet" size="hero" title={t('wallet.sub', { count: 0 })} />
        ) : (
          <DndContext
            sensors={sensors}
            collisionDetection={closestCenter}
            onDragStart={() => setDragging(true)}
            onDragCancel={() => setDragging(false)}
            onDragEnd={(e: DragEndEvent) => {
              setDragging(false);
              const ids = state.methods.map((m) => m.id);
              const from = ids.indexOf(String(e.active.id));
              const to = e.over ? ids.indexOf(String(e.over.id)) : -1;
              if (from < 0 || to < 0 || from === to) return;
              run(() => reorderMethods(arrayMove(ids, from, to)), t('wallet.orderSaved'));
            }}
          >
            <SortableContext items={state.methods.map((m) => m.id)} strategy={rectSortingStrategy} disabled={ro}>
              <div className={`wallet-grid ${dragging ? 'dragging' : ''}`}>
                {state.methods.map((m) => {
                  const fallback = fallbackTarget(m, state.methods);
                  const liveHere = live.filter((s) => paysWith(s, m, today));
                  const subsLabel = t('wallet.card.subs', { count: liveHere.length });
                  const r = runways.get(m.id);
                  // 卡面角上写着卡的币种，没设余额的卡每月支出也按卡的币种写，与设了余额的卡一致
                  const monthly =
                    r?.partial.monthlyDrain ??
                    projectedMonthlyDrain(m, state, today) ??
                    sumTotals(liveHere.map((s) => monthlyTotal(state, s, today, m.id, false, m.currency)));
                  return (
                    <SortableCard key={m.id} m={m} onOpen={() => setOpen(m.id)}>
                      <CardFace
                        m={m}
                        // 设了余额的账户主数字是余额，右下是每月扣多少、还能扣几期；没有余额的卡主数字是每月支出
                        label={r ? (m.points ? money(r.current, m.currency) : t('wallet.card.balance')) : t('wallet.card.monthlySpend')}
                        value={
                          r ? (
                            m.points && !r.partial.current.incomplete ? (
                              <span className="pc-points">{formatMethodAmount(r.current, m)}</span>
                            ) : (
                              <FxAmount plain total={r.partial.current} ccy={m.currency} />
                            )
                          ) : m.points && !monthly.incomplete ? (
                            <span className="pc-points">{formatMethodFlow(-monthly.value, m)}</span>
                          ) : (
                            <FxAmount total={monthly} direction={-1} ccy={m.currency} />
                          )
                        }
                        right={
                          r && r.monthlyDrain > 0
                            ? t('wallet.runway.drain', {
                                amount:
                                  m.points && !r.partial.monthlyDrain.incomplete
                                    ? formatMethodFlow(-r.monthlyDrain, m)
                                    : formatTotal(r.partial.monthlyDrain, m.currency, { direction: -1, compact: true }),
                              })
                            : subsLabel
                        }
                        rightSub={
                          fallback ? (
                            <button type="button" className="pc-fallback" onClick={() => setOpen(fallback.id)} title={fallback.name}>
                              {'-> '}
                              {fallback.name}
                            </button>
                          ) : !r && monthly.incomplete ? (
                            totalNote(monthly)
                          ) : r && r.monthlyDrain > 0 ? (
                            subsLabel
                          ) : (
                            cardHint(m, r)
                          )
                        }
                      />
                    </SortableCard>
                  );
                })}
                {/* 手机端工具栏不放新建：最后一张卡的位置留一个虚线占位 */}
                {!ro && (
                  <button type="button" className="wallet-add" onClick={add}>
                    <Icon name="plus" />
                    {t('wallet.add')}
                  </button>
                )}
              </div>
            </SortableContext>
          </DndContext>
        )}

        {/* 只列有关联计费订阅的余额；空着的账户（比如还没用上的美国区）不占位置 */}
        {visibleRunways.length > 0 && (
          <Group title={t('wallet.runwayGroup')}>
            {visibleRunways.map((r) => (
              <div key={r.method.id} className="cell" style={{ display: 'block', padding: '14px 16px' }}>
                <RunwayCard r={r} today={today} state={state} flat detailsOnly />
              </div>
            ))}
          </Group>
        )}

        {/* 没有合租时不占位置，入口仍在侧栏 */}
        {sharedCount > 0 && (
          <Group>
            <Cell
              label={
                <span className="row">
                  <Icon name="car" />
                  {t('wallet.family')}
                </span>
              }
              onClick={() => go('family')}
            >
              {t('wallet.familyCount', { count: sharedCount })}
            </Cell>
          </Group>
        )}

        {unassigned.length > 0 && (
          <Group title={t('wallet.unassigned', { count: unassigned.length })}>
            {unassigned.map(({ sub: s, phases }) => (
              <Cell
                key={s.id}
                label={
                  <span className="row">
                    <SubIcon sub={s} size={28} />
                    {s.name}
                  </span>
                }
                sub={s.account}
                onClick={() => onOpen(s)}
              >
                <span className="assign-charges">
                  {phases.map((p) => (
                    <span key={p.start}>
                      {cnDateAuto(p.date, today)} <strong>{money(p.amount, p.currency)}</strong>
                    </span>
                  ))}
                </span>
              </Cell>
            ))}
          </Group>
        )}
      </div>

      {opened && (
        <MethodSheet
          key={opened.id}
          m={opened}
          onMethod={setOpen}
          state={state}
          today={today}
          onClose={() => setOpen(null)}
          onEdit={() => setEdit(opened)}
          onTopup={(current) => setTopup({ m: opened, current })}
          onOpen={(s) => {
            setOpen(null);
            onOpen(s);
          }}
        />
      )}
      {edit && <MethodEditor m={edit} state={state} onClose={() => setEdit(null)} />}
      {topup && <TopupSheet m={topup.m} current={topup.current} today={today} onClose={() => setTopup(null)} />}
    </>
  );
}

function MethodSheet({
  m,
  onMethod,
  state,
  today,
  onClose,
  onEdit,
  onTopup,
  onOpen,
}: {
  m: PaymentMethod;
  state: AppState;
  today: string;
  onClose: () => void;
  onEdit: () => void;
  onMethod: (id: string) => void;
  onTopup: (current: number) => void;
  onOpen: (s: Subscription) => void;
}) {
  const r = runwayFor(m, state, today);
  const fallback = fallbackTarget(m, state.methods);
  const bound = state.methods.filter((x) => x.fallbackMethodId === m.id);
  const indirect = subscriptionsViaMethod(state, m.id, today);
  // 关联订阅：还在用的（含买断）在前，已退订、被停用的排到后面；同组内保持原有顺序
  const stopped = (s: Subscription) => isStopped(effectiveStatus(bundleView(s, state.subscriptions), today));
  const subs = state.subscriptions.filter((s) => s.methodId === m.id).sort((a, b) => Number(stopped(a)) - Number(stopped(b)));
  const ro = !!state.readonly;
  return (
    <Sheet
      narrow
      title={methodName(m)}
      onClose={onClose}
      actions={
        !ro && (
          <>
            <IconButton onClick={onEdit} title={t('wallet.sheet.edit')} aria-label={t('wallet.sheet.edit')}>
              <Icon name="edit" />
            </IconButton>
            {m.url && !BALANCE_KINDS.includes(m.kind) && !m.points && (
              <a className="icon-btn" href={m.url} target="_blank" rel="noreferrer" title={t('wallet.sheet.site')} aria-label={t('wallet.sheet.site')}>
                <Icon name="link" />
              </a>
            )}
            {(r || BALANCE_KINDS.includes(m.kind) || Boolean(m.points)) && (
              <IconButton
                className="accent"
                onClick={() => onTopup(r?.current ?? 0)}
                title={r ? t('wallet.sheet.topup') : t('wallet.sheet.setBalance')}
                aria-label={r ? t('wallet.sheet.topup') : t('wallet.sheet.setBalance')}
              >
                <Icon name="plus" />
              </IconButton>
            )}
          </>
        )
      }
    >
      <div className="stack" style={{ gap: 18 }}>
        {r && (
          <div className="card">
            <RunwayCard r={r} today={today} state={state} flat />
          </div>
        )}
        {fallback && (
          <Group>
            <Cell label={t('wallet.chain.fallback')} onClick={() => onMethod(fallback.id)}>
              <MethodMark m={fallback} size={20} />
              {'-> '}
              {fallback.name}
            </Cell>
          </Group>
        )}
        {bound.length > 0 && (
          <Group title={t('wallet.chain.bound')}>
            {bound.map((x) => (
              <Cell key={x.id} label={x.name} onClick={() => onMethod(x.id)}>
                <MethodMark m={x} size={22} />
              </Cell>
            ))}
          </Group>
        )}
        {indirect.length > 0 && (
          <Group title={t('wallet.chain.indirect')}>
            {indirect.map((s) => (
              <Cell
                key={s.id}
                label={
                  <span className="row">
                    <SubIcon sub={s} size={24} />
                    {s.name}
                  </span>
                }
                onClick={() => onOpen(s)}
              >
                {bound.find((x) => paysWith(s, x, today))?.name}
              </Cell>
            ))}
          </Group>
        )}
        {r && liveExpiry(m, today) && (
          <Group>
            <Cell label={t('wallet.editor.expires')}>{cnDateAuto(m.balanceExpires!, today)}</Cell>
            {r.expiring && (
              <Cell label={t('wallet.sheet.forfeit')}>
                {m.points ? formatMethodAmount(r.expiring.amount, m) : money(r.expiring.amount, m.currency, { compact: true })}
              </Cell>
            )}
          </Group>
        )}
        {r && r.upcoming.length > 0 && (
          <Group title={t('wallet.sheet.projection')} foot={projFoot(r, m)}>
            {projRows(r).map((c, i) => (
              <Cell
                key={c.sub.id + c.date + i}
                label={
                  <span className="row">
                    <SubIcon sub={c.sub} size={28} />
                    <span className="proj-name">
                      {c.sub.name}
                      <small>{cnDate(c.date)}</small>
                    </span>
                  </span>
                }
                onClick={() => onOpen(state.subscriptions.find((x) => x.id === c.sub.id) ?? c.sub)}
              >
                <span className={c.amountInMethod < 0 ? 'green' : undefined}>
                  {m.points && !c.partial.incomplete
                    ? formatMethodFlow(-c.amountInMethod, m)
                    : formatTotal(c.partial, m.currency, { direction: -1, compact: true })}
                </span>
                {/* 两个金额并排时写明右边是扣后余额，手机上也分得清 */}
                <b style={{ color: c.balanceAfter < 0 ? 'var(--red)' : 'var(--label)', fontWeight: 600, minWidth: 80 }}>
                  <small className="soft" style={{ fontSize: 'var(--fs-1)', fontWeight: 400 }}>
                    {t('wallet.card.balance')}
                  </small>{' '}
                  {m.points && !c.balancePartial.incomplete
                    ? formatMethodAmount(c.balanceAfter, m)
                    : formatTotal(c.balancePartial, m.currency, { compact: true })}
                </b>
              </Cell>
            ))}
          </Group>
        )}
        {/* 标题的数与卡面「N 个订阅」同一口径（在付的）；已停的仍按原样淡显排在后面 */}
        <Group title={t('wallet.sheet.linked', { count: liveSubs(state, today).filter((s) => paysWith(s, m, today)).length })}>
          {subs.length === 0 && <div className="cell muted">{t('wallet.sheet.none')}</div>}
          {subs.map((s) => (
            <Cell
              key={s.id}
              label={
                <span className="row" style={{ opacity: stopped(s) ? 0.45 : 1 }}>
                  <SubIcon sub={s} size={28} />
                  {s.name}
                </span>
              }
              onClick={() => onOpen(s)}
            >
              {(() => {
                const vs = bundleView(s, state.subscriptions);
                const cur = currentPhase(vs, today);
                const p = currentPrice(vs, today);
                return (
                  <>
                    {m.points && cur.currency === m.currency ? formatMethodAmount(p, m) : money(p, cur.currency)}{' '}
                    <span className="copy-gap" aria-hidden="true" /> {cycleLabel(cur.cycle)}
                  </>
                );
              })()}
            </Cell>
          ))}
        </Group>
        {m.notes && (
          <Group title={t('wallet.sheet.notes')}>
            <div className="cell" style={{ fontSize: 'var(--fs-2)' }}>
              {m.notes}
            </div>
          </Group>
        )}
      </div>
    </Sheet>
  );
}

/**
 * 充值 / 校准余额。充值时可以顺便记下实际花了多少（比如买土耳其区礼品卡花的人民币），
 * 下面列出历次充值和实际汇率，对比市价看溢价多少。
 */
/** 校准前说清楚：校准后已扣了多少，近几天还有哪笔要从这个余额扣 */
function calibrationNote(after: Runway | undefined, m: PaymentMethod, today: string, included: Runway['dueToday'] = []) {
  if (!after) return undefined;
  const fmt = (n: number) => (m.points ? formatMethodAmount(n, m) : money(n, m.currency));
  const notes: string[] = [];
  // 已过期作废的钱不算「已扣」，单独写出来，校准值 = 已扣 + 作废 + 现在
  const gone = after.expiring && after.expiring.date < today ? after.expiring : undefined;
  const spent = (after.method.balance ?? 0) - after.current - (gone?.amount ?? 0);
  if (gone)
    notes.push(
      t('wallet.editor.spentForfeit', {
        spent: fmt(Math.max(0, spent)),
        date: cnDateAuto(gone.date, today),
        forfeit: fmt(gone.amount),
        current: fmt(after.current),
      }),
    );
  else if (spent > 0.005) notes.push(t('wallet.editor.spentSince', { spent: fmt(spent), current: fmt(after.current) }));
  const includedTotal = included.reduce((a, c) => a + c.amountInMethod, 0);
  if (included.length && Number.isFinite(includedTotal))
    notes.push(
      t('wallet.editor.todayIncluded', {
        name: new Intl.ListFormat(intlLocale()).format(included.map((c) => c.sub.name)),
        amount: fmt(includedTotal),
      }),
    );
  const next = after.forecast.find((c) => !c.kind && c.amountInMethod > 0);
  if (next && Number.isFinite(next.balanceAfter) && diffDays(today, next.date) <= 7)
    notes.push(
      t('wallet.editor.nextCharge', {
        date: cnDateAuto(next.date, today),
        name: next.sub.name,
        amount: fmt(next.amountInMethod),
        after: fmt(next.balanceAfter),
      }),
    );
  return notes.length ? notes.join(' ') : undefined;
}

/** 今天到期的那笔；和卡上原来的校准日无关，第一次填余额时也要提示 */
const dueTodayOf = (m: PaymentMethod, balance: number, state: AppState, today: string) =>
  runwayFor({ ...m, balance, balanceAsOf: addDays(today, -1) }, state, today)?.dueToday;

function TopupSheet({ m, current, today, onClose }: { m: PaymentMethod; current: number; today: string; onClose: () => void }) {
  const state = useStore().state!;
  const live = state.methods.find((x) => x.id === m.id) ?? m;
  const hasBalance = live.balance != null;
  const liveCurrent = hasBalance ? (runwayFor(live, state, today)?.current ?? NaN) : NaN;
  // Render the card labels and estimate from the same snapshot as the command.
  m = live;
  current = liveCurrent;
  const [mode, setMode] = useState<'add' | 'set'>(hasBalance ? 'add' : 'set');
  const points = live.points;
  const currentBasis = JSON.stringify([hasBalance, live.currency, live.points]);
  const [draftBasis, setDraftBasis] = useState(currentBasis);
  const [val, setVal] = useState('');
  const [date, setDate] = useState(today);
  const [cost, setCost] = useState('');
  const [costCcy, setCostCcy] = useState(state.settings.baseCurrency);
  const [note, setNote] = useState('');
  const [showMore, setShowMore] = useState(false);
  // Follow the preview until the user explicitly edits or clears the expiry.
  const [expiryEdit, setExpires] = useState<string | undefined | null>(null);
  const expires = expiryEdit === null ? liveExpiry(live, today) : expiryEdit;
  // A draft belongs to the original currency and balance mode.
  const rawDraft = draftBasis !== currentBasis ? '' : val;
  if (draftBasis !== currentBasis) {
    setDraftBasis(currentBasis);
    setVal('');
    if (!hasBalance) setMode('set');
  }
  const draft = rawDraft.trim();
  const n = draft ? (points ? fromPoints(Number(draft), points) : Number(draft)) : NaN;
  const effectiveMode = hasBalance ? mode : 'set';
  const next = effectiveMode === 'add' ? liveCurrent + (n || 0) : n || 0;
  const tops = (live.topUps ?? []).slice().sort((a, b) => b.date.localeCompare(a.date));
  const saved = live.points ? next : Math.round(next * 100) / 100;
  const expiryOpen = Boolean(expires) || (effectiveMode === 'set' && showMore);
  const moreOpen = showMore || cost !== '' || note !== '' || date !== today || expiryEdit !== null;
  const balanceNote =
    draft && Number.isFinite(saved)
      ? calibrationNote(
          runwayFor({ ...live, balance: saved, balanceAsOf: today, balanceExpires: expires }, state, today),
          live,
          today,
          effectiveMode === 'set' ? dueTodayOf(live, saved, state, today) : undefined,
        )
      : undefined;
  // 实际成本折算：每 1 单位账户币种花了多少（成本币种），对比当天市价
  const rateOf = (tp: TopUp) => (tp.cost != null && tp.amount ? tp.cost / tp.amount : undefined);
  const market = (tp: TopUp) => toBaseAt(state, 1, live.currency, tp.date, tp.costCurrency ?? state.settings.baseCurrency);
  const canSave = !!draft && Number.isFinite(n) && (effectiveMode !== 'add' || n > 0) && Number.isFinite(next);
  const save = () => {
    if (!canSave) return;
    return run(
      async () => {
        const top: TopUp | undefined =
          effectiveMode === 'add'
            ? { date, amount: n, cost: cost === '' ? undefined : Number(cost), costCurrency: cost === '' ? undefined : costCcy, note: note.trim() || undefined }
            : undefined;
        await saveMethod(live, { balance: saved, date: today, expires, top, basisState: state });
        onClose();
      },
      effectiveMode === 'add' ? t('wallet.topup.toastAdd') : t('wallet.topup.toastSet'),
    );
  };
  const removeTop = (tp: TopUp) =>
    run(async () => {
      const latest = getState().methods.find((x) => x.id === m.id);
      await saveMethod(withoutTopUp(latest, tp), undefined, { base: latest });
    }, t('wallet.topup.removed'));
  return (
    <Sheet
      narrow
      title={m.name}
      onClose={onClose}
      foot={
        <>
          <span className="grow" />
          <button className="btn" onClick={onClose}>
            {t('wallet.topup.cancel')}
          </button>
          <button className="btn primary" disabled={!canSave} onClick={save}>
            {t('wallet.topup.save')}
          </button>
        </>
      }
    >
      <div className="stack">
        <Seg
          value={effectiveMode}
          onChange={setMode}
          options={[
            ['add', t('wallet.topup.modeAdd')],
            ['set', t('wallet.topup.modeSet')],
          ]}
        />
        <Group foot={balanceNote}>
          <Cell label={effectiveMode === 'add' ? t('wallet.topup.amount') : t('wallet.topup.actual')}>
            <span className="contact-field">
              {points ? (
                <input
                  className="num"
                  aria-label={points.unit}
                  inputMode="decimal"
                  autoFocus
                  value={draft}
                  onChange={(e) => setVal(e.target.value)}
                  placeholder="0"
                />
              ) : (
                <MoneyInput
                  ccy={m.currency}
                  className="num"
                  autoFocus
                  value={draft}
                  onChange={(e) => setVal((e.target as HTMLInputElement).value)}
                  placeholder="0.00"
                />
              )}
              {points ? (
                <span className="muted" style={{ fontWeight: 600, flexShrink: 0 }}>
                  {points.unit}
                </span>
              ) : (
                <CurrencyTag code={m.currency} />
              )}
            </span>
          </Cell>
          {hasBalance && (
            <Cell label={t('wallet.topup.estimate')}>
              {m.points ? (
                <>
                  {formatMethodAmount(current, m)}
                  <small> / {money(current, m.currency)}</small>
                </>
              ) : (
                money(current, m.currency)
              )}
            </Cell>
          )}
          {draft !== '' && Number.isFinite(saved) && (
            <Cell label={t('wallet.topup.after')}>
              <b style={{ color: 'var(--label)' }}>
                {formatMethodAmount(saved, m)}
                {m.points && <small> / {money(saved, m.currency)}</small>}
              </b>
            </Cell>
          )}
          {expiryOpen ? (
            <Cell label={t('wallet.editor.expires')}>
              <DatePicker value={expires} onChange={setExpires} clearable />
            </Cell>
          ) : (
            effectiveMode === 'set' && (
              <button type="button" className="cell topup-more" aria-expanded={false} onClick={() => setShowMore(true)}>
                <span className="cell-l">{t('wallet.editor.expires')}</span>
                <span className="cell-r muted icon-text">
                  {t('wallet.editor.optional')}
                  <Icon name="down" />
                </span>
              </button>
            )
          )}
        </Group>
        {effectiveMode === 'add' &&
          (moreOpen ? (
            <Group title={t('wallet.topup.optional')}>
              <Cell label={t('wallet.topup.date')}>
                <DatePicker value={date} onChange={(v) => setDate(v ?? today)} />
              </Cell>
              <Cell label={t('wallet.topup.cost')}>
                <span className="contact-field">
                  <MoneyInput
                    ccy={costCcy}
                    className="num"
                    value={cost}
                    placeholder={t('wallet.topup.costPh')}
                    onChange={(e) => setCost((e.target as HTMLInputElement).value)}
                  />
                  <CurrencySelect value={costCcy} onChange={setCostCcy} ariaLabel={t('wallet.topup.costCcy')} />
                </span>
              </Cell>
              <Cell label={t('wallet.topup.note')}>
                <NoteInput value={note} placeholder={t('wallet.topup.notePh')} onValue={setNote} />
              </Cell>
              {!expiryOpen && (
                <Cell label={t('wallet.editor.expires')}>
                  <DatePicker value={expires} onChange={setExpires} clearable />
                </Cell>
              )}
            </Group>
          ) : (
            <Group>
              <button type="button" className="cell topup-more" aria-expanded={false} onClick={() => setShowMore(true)}>
                <span className="cell-l">{t('wallet.topup.optional')}</span>
                <span className="cell-r muted">
                  <Icon name="down" />
                </span>
              </button>
            </Group>
          ))}
        {tops.length > 0 && (
          <Group title={t('wallet.topup.history', { count: tops.length })}>
            {tops.map((tp, i) => {
              const r = rateOf(tp);
              const mk = market(tp);
              const premium = r && mk ? r / mk - 1 : undefined;
              return (
                <div key={i} className="cell topup-row">
                  <span className="cell-l">
                    <span className="green">
                      {m.points ? `${formatMethodAmount(tp.amount, m)} (${flow(tp.amount, m.currency)})` : flow(tp.amount, m.currency)}
                    </span>
                    <small>
                      {cnDateFull(tp.date)}
                      {copyParts(
                        tp.cost != null ? `\n${t('wallet.topup.spent', { amount: flow(-tp.cost, tp.costCurrency ?? state.settings.baseCurrency) })}` : '',
                      )}
                      {copyParts(tp.note ? `\n${tp.note}` : '')}
                    </small>
                  </span>
                  <span className="cell-r">
                    {r != null && (
                      <span className="topup-rate">
                        1 {m.currency} = {r.toFixed(r < 0.1 ? 4 : 3)} {tp.costCurrency}
                        {premium != null && Math.abs(premium) >= 0.005 && (
                          <em className={premium > 0 ? 'up' : 'down'}>
                            {premium > 0
                              ? t('wallet.topup.premium', { pct: Math.round(premium * 100) })
                              : t('wallet.topup.below', { pct: Math.round(-premium * 100) })}
                          </em>
                        )}
                      </span>
                    )}
                    <IconButton aria-label={t('wallet.topup.removeAria')} onClick={() => removeTop(tp)}>
                      <Icon name="x" />
                    </IconButton>
                  </span>
                </div>
              );
            })}
          </Group>
        )}
      </div>
    </Sheet>
  );
}

/** 删除一张仍被引用的卡：引用迁到另一张卡，或清空（与 MCP 删卡同一套处理，见 deleteMethodData） */
function MethodDeleteSheet({ m, state, onClose, onDeleted }: { m: PaymentMethod; state: AppState; onClose: () => void; onDeleted: () => void }) {
  const bound = state.methods.filter((x) => x.fallbackMethodId === m.id);
  const others = state.methods.filter((x) => x.id !== m.id && (!bound.length || !x.fallbackMethodId || (bound.length === 1 && x.id === bound[0].id)));
  const refs = methodReferences(state, m.id);
  // 与卡片「关联订阅」同一口径：当前方案用它的；只在历史阶段或单笔扣款里用过的另算
  const all = new Set(refs.flatMap((r) => ('subscription' in r ? [r.subscription] : [])));
  const subs = state.subscriptions.filter((s) => s.methodId === m.id && all.has(s.id)).length;
  const past = all.size - subs;
  const isDefault = refs.some((r) => r.kind === 'default_method');
  // 空字符串表示清空引用
  const [target, setTarget] = useState(others[0]?.id ?? '');
  const usage = [
    subs ? t('wallet.delete.usedBy', { count: subs }) : '',
    past ? t('wallet.delete.usedInHistory', { count: past }) : '',
    isDefault ? t('wallet.delete.isDefault') : '',
    bound.length ? [t('wallet.chain.bound'), bound.map((x) => x.name).join(', ')].join(' / ') : '',
  ]
    .filter(Boolean)
    .join('\n');
  return (
    <Sheet
      narrow
      title={t('wallet.delete.title', { name: m.name })}
      onClose={onClose}
      foot={
        <>
          <button className="btn" onClick={onClose}>
            {t('wallet.editor.cancel')}
          </button>
          <ConfirmButton
            hint={usage}
            onConfirm={() =>
              run(async () => {
                await deleteMethod(m.id, target || null);
                onDeleted();
              }, t('wallet.editor.deleted'))
            }
          >
            {t('wallet.editor.delete')}
          </ConfirmButton>
        </>
      }
    >
      <div className="stack">
        <p className="ask-msg" style={{ whiteSpace: 'pre-line' }}>
          {usage}
        </p>
        <Group foot={target ? undefined : t('wallet.delete.clearHint')}>
          <Cell label={t('wallet.delete.moveTo')}>
            <Picker
              value={target}
              onChange={setTarget}
              ariaLabel={t('wallet.delete.moveTo')}
              options={[
                ...others.map((x) => ({
                  value: x.id,
                  label: x.name,
                  hint: x.last4 ? `•••• ${x.last4}` : x.currency,
                  icon: <MethodMark m={x} size={20} flag={false} />,
                })),
                { value: '', label: t('wallet.delete.clear') },
              ]}
            />
          </Cell>
        </Group>
      </div>
    </Sheet>
  );
}

function MethodEditor({ m, state, onClose }: { m: PaymentMethod; state: AppState; onClose: () => void }) {
  // 已失效的到期日不带进表单：改早校准日时不会让它重新生效
  const [f, setF] = useState<PaymentMethod>(() => (m.balanceExpires && !liveExpiry(m, today()) ? { ...m, balanceExpires: undefined } : m));
  const [deleting, setDeleting] = useState(false);
  const [pickedAsOf, setPickedAsOf] = useState<string>();
  // 打开时决定：编辑期间这张卡在别处被删，保存时报错而不是当新卡建回来
  const [isNew] = useState(() => !state.methods.some((x) => x.id === m.id));
  const [logoBusy, setLogoBusy] = useState(false);
  const [moreOpen, setMoreOpen] = useState(() => Boolean(m.fee));
  const [lastRate, setLastRate] = useState(() => (m.points?.rate && m.points.rate > 0 ? m.points.rate : 100));
  const up = (p: Partial<PaymentMethod>) => setF((prev) => ({ ...prev, ...p }));
  const balanceKind = BALANCE_KINDS.includes(f.kind) || Boolean(f.points);
  const targets = state.methods.filter((x) => x.id !== m.id && !x.fallbackMethodId);
  const canFallback = targets.length > 0 && !state.methods.some((x) => x.fallbackMethodId === m.id);
  type EditorKind = MethodKind | 'points';
  const editorKind: EditorKind = f.points ? 'points' : f.kind;
  const kindOptions = (Object.keys(KIND_LABEL) as MethodKind[]).flatMap((k) => {
    const opt = { value: k as EditorKind, label: KIND_LABEL[k] };
    return k === 'prepaid' ? [opt, { value: 'points' as EditorKind, label: t('wallet.chain.points') }] : [opt];
  });
  const pointsScale = f.points ? { unit: f.points.unit.trim() || 'pt', rate: f.points.rate > 0 ? f.points.rate : lastRate } : undefined;
  const showMoreGroup = moreOpen || Boolean(f.fee || (!balanceKind && f.fallbackMethodId));
  const patchFee = (p: PaymentMethod['fee']) => up({ fee: { ...f.fee, ...p } });
  const day = today();
  const recalibrated = f.balanceAsOf === day && (f.balance !== m.balance || m.balanceAsOf !== day);
  const balanceFoot =
    balanceKind && f.balance != null
      ? calibrationNote(runwayFor(f, state, day), f, day, recalibrated ? dueTodayOf(f, f.balance, state, day) : undefined)
      : undefined;
  const val = (e: { target: EventTarget | null }) => (e.target as HTMLInputElement).value;
  return (
    <Sheet
      narrow
      title={isNew ? t('wallet.editor.titleNew') : t('wallet.editor.titleEdit')}
      onClose={onClose}
      foot={
        <>
          {!isNew &&
            (methodReferences(state, m.id).length ? (
              <button className="btn confirm-btn" onClick={() => setDeleting(true)}>
                {t('wallet.editor.delete')}
              </button>
            ) : (
              <ConfirmButton
                onConfirm={() => {
                  // 编辑期间新增了引用时，仍须先选择迁移目标。
                  if (methodReferences(getState(), m.id).length) return setDeleting(true);
                  return run(async () => {
                    await deleteMethod(m.id);
                    onClose();
                  }, t('wallet.editor.deleted'));
                }}
              >
                {t('wallet.editor.delete')}
              </ConfirmButton>
            ))}
          <span className="grow" />
          <button className="btn" onClick={onClose}>
            {t('wallet.editor.cancel')}
          </button>
          <button
            className="btn primary"
            disabled={
              !f.name.trim() ||
              logoBusy ||
              !!(f.points && (!f.points.unit.trim() || !(f.points.rate > 0))) ||
              !!(f.fee && ((f.fee.fixed ?? 0) < 0 || (f.fee.percent ?? 0) < 0 || (f.fee.percent ?? 0) > 100))
            }
            onClick={() =>
              run(async () => {
                const edited = { ...f, name: f.name.trim() };
                const latest = getState().methods.find((x) => x.id === m.id);
                const conflict = !isNew && latest && methodEditConflict(m, edited, latest);
                const next = isNew || conflict ? edited : mergeEdits(m, edited, latest);
                await saveMethod(next, undefined, { base: isNew ? null : conflict ? m : latest });
                onClose();
              }, t('wallet.editor.saved'))
            }
          >
            {/* 新建写「添加」、编辑写「保存」，与人员、成员表单一致 */}
            {isNew ? t('common.add') : t('common.save')}
          </button>
        </>
      }
    >
      <div className="stack">
        <div className={`paycard ${faceClass(f)}`} style={{ '--card-bg': f.color || KIND_BG[f.kind], cursor: 'default' } as Record<string, string>}>
          <CardFace
            m={{ ...f, name: f.name || t('wallet.editor.newName') }}
            label=""
            value=""
            right={f.region ?? ''}
            rightSub={f.last4 ? `•••• ${f.last4}` : ''}
          />
        </div>
        <Group>
          <Cell label={t('wallet.editor.name')}>
            <input value={f.name} placeholder={t('wallet.editor.namePh')} onChange={(e) => up({ name: val(e) })} />
          </Cell>
          <Cell label={t('wallet.editor.url')}>
            <input value={f.url ?? ''} placeholder={t('wallet.editor.urlPh')} onChange={(e) => up({ url: val(e).trim() || undefined })} />
          </Cell>
          <Cell label={t('wallet.editor.kind')}>
            <Picker
              value={editorKind}
              onChange={(k: EditorKind) => {
                if (k === 'points') {
                  const nextKind: MethodKind = POINTS_KINDS.includes(f.kind) ? f.kind : POINTS_KINDS.includes(m.kind) ? m.kind : 'prepaid';
                  const pts = f.points ?? m.points ?? { unit: 'pt', rate: lastRate };
                  if (pts.rate > 0) setLastRate(pts.rate);
                  up({ kind: nextKind, points: pts });
                } else {
                  up({ kind: k, points: undefined });
                }
              }}
              options={kindOptions}
              ariaLabel={t('wallet.editor.kind')}
            />
          </Cell>
          {(f.kind === 'debit' || f.kind === 'credit') && (
            <Cell label={t('wallet.editor.bank')} sub={f.bank ? undefined : bankOf({ ...f, bank: undefined }) ? t('wallet.editor.bankDetected') : undefined}>
              <Picker
                value={f.bank ?? ''}
                onChange={(v) => up({ bank: v || undefined })}
                search
                options={[
                  { value: '', label: t('wallet.editor.bankAuto') },
                  ...[...BANKS]
                    .sort((x, y) => x[0].localeCompare(y[0], 'zh'))
                    .map(([name, code]) => ({ value: code, label: name, icon: <img className="pk-brand" src={base(`/banks/${code}-rect.svg`)} alt="" /> })),
                ]}
                ariaLabel={t('wallet.editor.bank')}
              />
            </Cell>
          )}
          {brandOf(f) ? (
            <Cell label="Logo" sub={t('wallet.editor.logoBuiltIn', { kind: KIND_LABEL[f.kind] })}>
              <MethodMark m={f} size={28} />
            </Cell>
          ) : (
            <LogoField f={f} up={up} onBusy={setLogoBusy} />
          )}
          <Cell label={t('wallet.editor.currency')}>
            <CurrencySelect value={f.currency} onChange={(c) => up({ currency: c })} />
          </Cell>
          {f.points && (
            <>
              <Cell label={t('wallet.chain.unit')}>
                <input maxLength={16} value={f.points.unit} placeholder="pt" onChange={(e) => up({ points: { ...f.points!, unit: val(e) } })} />
              </Cell>
              <Cell label={'1 ' + f.currency + ' ='}>
                <span className="contact-field">
                  <NumInput
                    className="num"
                    value={f.points.rate || undefined}
                    placeholder="100"
                    onValue={(rate) => {
                      const nextRate = rate ?? 0;
                      const prevRate = f.points!.rate > 0 ? f.points!.rate : lastRate;
                      const nextBal = nextRate > 0 && prevRate > 0 && f.balance != null ? (f.balance * prevRate) / nextRate : f.balance;
                      if (nextRate > 0) setLastRate(nextRate);
                      up({ points: { ...f.points!, rate: nextRate }, ...(nextBal !== f.balance ? { balance: nextBal } : {}) });
                    }}
                  />
                  <span className="muted" style={{ fontWeight: 600, flexShrink: 0 }}>
                    {f.points.unit.trim() || 'pt'}
                  </span>
                </span>
              </Cell>
            </>
          )}
          {CARD_KINDS.includes(f.kind) && (
            <Cell label={t('wallet.editor.network')}>
              <span className="row" style={{ gap: 8, justifyContent: 'flex-end' }}>
                <NetworkMark network={f.network} height={20} />
                <Picker
                  value={f.network ?? ''}
                  onChange={(n) => up({ network: (n || undefined) as CardNetwork | undefined })}
                  options={[
                    { value: '', label: t('wallet.editor.networkNone') },
                    ...(Object.keys(NETWORKS) as CardNetwork[]).map((n) => ({
                      value: n,
                      label: NETWORKS[n],
                      icon: <img className="pk-net" src={base(`/networks/${n}.svg`)} alt="" />,
                    })),
                  ]}
                  ariaLabel={t('wallet.editor.network')}
                />
              </span>
            </Cell>
          )}
          {(f.kind === 'debit' || f.kind === 'credit') && (
            <Cell label={t('wallet.editor.bankIcon')}>
              <span className="row" style={{ gap: 8, justifyContent: 'flex-end' }}>
                {bankOf(f) ? <MethodMark m={f} size={22} /> : null}
                <span className="muted">{bankOf(f) ? (f.bank ? t('wallet.editor.bankSet') : t('wallet.editor.bankAuto')) : t('wallet.editor.bankHint')}</span>
              </span>
            </Cell>
          )}
          {CARD_KINDS.includes(f.kind) && (
            <Cell label={t('wallet.editor.last4')}>
              <input className="num" maxLength={4} value={f.last4 ?? ''} onChange={(e) => up({ last4: val(e).replace(/\D/g, '') || undefined })} />
            </Cell>
          )}
          <Cell label={t('wallet.editor.region')}>
            <RegionSelect
              value={f.region}
              onChange={(r) => up({ region: r })}
              common={
                getState()
                  .methods.map((m) => m.region)
                  .filter(Boolean) as string[]
              }
            />
          </Cell>
          {f.kind === 'phone' && (
            <Cell label={t('wallet.editor.phone')}>
              <input inputMode="tel" value={f.phone ?? ''} placeholder="+63 9xx xxx xxxx" onChange={(e) => up({ phone: val(e).trim() || undefined })} />
            </Cell>
          )}
          <Cell label={t('wallet.editor.cashback')}>
            <NumInput className="num" value={f.cashback} placeholder={t('wallet.editor.cashbackPh')} onValue={(n) => up({ cashback: n || undefined })} />
          </Cell>
        </Group>
        {balanceKind && (
          <Group title={t('wallet.editor.balanceGroup')} foot={balanceFoot}>
            <Cell label={t('wallet.editor.balance')}>
              <span className="contact-field">
                {pointsScale ? (
                  <>
                    <NumInput
                      className="num"
                      value={f.balance != null ? Math.round(toPoints(f.balance, pointsScale) * 1e6) / 1e6 : undefined}
                      placeholder={t('wallet.editor.optional')}
                      onValue={(n) =>
                        up({
                          ...editedBalance(m, n == null ? undefined : fromPoints(n, pointsScale), day, pickedAsOf),
                          ...(n == null ? { balanceExpires: undefined } : {}),
                        })
                      }
                    />
                    <span className="muted" style={{ fontWeight: 600, flexShrink: 0 }}>
                      {pointsScale.unit}
                    </span>
                  </>
                ) : (
                  <>
                    <NumInput
                      className="num"
                      ccy={f.currency}
                      value={f.balance}
                      placeholder={t('wallet.editor.optional')}
                      onValue={(n) => up({ ...editedBalance(m, n, day, pickedAsOf), ...(n == null ? { balanceExpires: undefined } : {}) })}
                    />
                    <CurrencyTag code={f.currency} />
                  </>
                )}
              </span>
            </Cell>
            <Cell label={t('wallet.editor.asOf')}>
              <DatePicker
                value={f.balanceAsOf}
                max={day}
                onChange={(v) => {
                  setPickedAsOf(v);
                  up({ balanceAsOf: v ?? (f.balance == null ? undefined : day) });
                }}
              />
            </Cell>
            {f.balance != null && (
              <Cell label={t('wallet.editor.expires')}>
                <DatePicker value={liveExpiry(f, day)} onChange={(v) => up({ balanceExpires: v })} clearable />
              </Cell>
            )}
            <Cell label={t('wallet.editor.lowAlert')}>
              <Picker
                value={f.lowRunwayDays ?? 30}
                onChange={(d) => up({ lowRunwayDays: d })}
                options={[7, 14, 30, 60].map((d) => ({ value: d, label: t('wallet.editor.lowAlertOpt', { count: d }) }))}
                ariaLabel={t('wallet.editor.lowAlertAria')}
              />
            </Cell>
            {canFallback && (
              <Cell label={t('wallet.chain.fallback')}>
                <Picker
                  ariaLabel={t('wallet.chain.fallback')}
                  value={f.fallbackMethodId ?? ''}
                  onChange={(id) => up({ fallbackMethodId: id || undefined })}
                  options={[
                    { value: '', label: t('wallet.sheet.none') },
                    ...targets.map((x) => ({ value: x.id, label: x.name, hint: x.last4 ?? x.currency, icon: <MethodMark m={x} size={20} /> })),
                  ]}
                />
              </Cell>
            )}
          </Group>
        )}
        {showMoreGroup ? (
          <Group title={t('editor.more.title')}>
            {!balanceKind && canFallback && Boolean(f.fallbackMethodId) && (
              <Cell label={t('wallet.chain.fallback')}>
                <Picker
                  ariaLabel={t('wallet.chain.fallback')}
                  value={f.fallbackMethodId ?? ''}
                  onChange={(id) => up({ fallbackMethodId: id || undefined })}
                  options={[
                    { value: '', label: t('wallet.sheet.none') },
                    ...targets.map((x) => ({ value: x.id, label: x.name, hint: x.last4 ?? x.currency, icon: <MethodMark m={x} size={20} /> })),
                  ]}
                />
              </Cell>
            )}
            <Cell label={t('wallet.chain.fee')}>
              <Toggle checked={!!f.fee} label={t('wallet.chain.fee')} onChange={(v) => up({ fee: v ? {} : undefined })} />
            </Cell>
            {f.fee && (
              <>
                <Cell label={t('wallet.chain.percent')}>
                  <span className="contact-field">
                    <NumInput className="num" value={f.fee.percent} onValue={(percent) => patchFee({ percent })} placeholder="0" />%
                  </span>
                </Cell>
                <Cell label={t('wallet.chain.fixed')}>
                  <span className="contact-field">
                    <NumInput className="num" ccy={f.fee.currency ?? f.currency} value={f.fee.fixed} onValue={(fixed) => patchFee({ fixed })} placeholder="0" />
                    <CurrencySelect value={f.fee.currency ?? f.currency} onChange={(currency) => patchFee({ currency })} />
                  </span>
                </Cell>
                <Cell label={t('wallet.chain.foreign')}>
                  <Toggle checked={!!f.fee.foreignOnly} label={t('wallet.chain.foreign')} onChange={(foreignOnly) => patchFee({ foreignOnly })} />
                </Cell>
              </>
            )}
          </Group>
        ) : (
          <Group>
            <button type="button" className="cell topup-more" aria-expanded={false} onClick={() => setMoreOpen(true)}>
              <span className="cell-l">{t('editor.more.title')}</span>
              <span className="cell-r muted">
                <Icon name="down" />
              </span>
            </button>
          </Group>
        )}
        <Group title={t('wallet.editor.notes')}>
          <div className="cell">
            <span className="cell-r">
              <textarea value={f.notes ?? ''} onChange={(e) => up({ notes: (e.target as HTMLTextAreaElement).value || undefined })} />
            </span>
          </div>
        </Group>
      </div>
      {deleting && <MethodDeleteSheet m={m} state={getState()} onClose={() => setDeleting(false)} onDeleted={onClose} />}
    </Sheet>
  );
}

/**
 * 自定义 logo：上传图片（缩到 160px 存进数据里）、粘贴图片链接，或直接用官网图标。
 * 横向字标（如 BYBIT）勾上「横向字标」，卡面上会按宽版显示。
 */
function LogoField({ f, up, onBusy }: { f: PaymentMethod; up: (p: Partial<PaymentMethod>) => void; onBusy?: (busy: boolean) => void }) {
  const file = useRef<HTMLInputElement>(null);
  const sessionRef = useRef<{
    original: StudioInput;
    sourceKey: string;
    appliedValue?: string;
    lastFmt?: IconFormatState;
    restoreValue?: string;
    restoreWide?: boolean;
  } | null>(null);
  const [studioState, setStudioState] = useState<{ input: StudioInput; original: StudioInput; initialState?: IconFormatState } | null>(null);
  const remote = useRemoteImagePaste({
    compress: async (blob) => {
      const logo = await compressLogo(blob);
      // 仅在压缩成功后再记住原始 Blob，避免坏文件或超大文件污染原图引用
      sessionRef.current = { original: { kind: 'blob', blob }, sourceKey: logo, restoreValue: logo, restoreWide: !!f.logoWide };
      return logo;
    },
    onSave: (logo) => up({ logo }),
    onFallback: (logo) => {
      sessionRef.current = { original: { kind: 'src', src: logo }, sourceKey: logo, restoreValue: logo, restoreWide: !!f.logoWide };
      up({ logo });
    },
  });
  useEffect(() => {
    onBusy?.(remote.busy);
    return () => onBusy?.(false);
  }, [remote.busy, onBusy]);
  const onFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const input = e.target as HTMLInputElement;
    const fl = input.files?.[0];
    input.value = '';
    if (fl) void remote.runFile(fl);
  };
  const favicon = domainOf(f.url);
  const formatSrc = isImageIcon(f.logo) ? f.logo!.trim() : faviconOf(f.url);
  const openStudio = () => {
    if (!formatSrc) return;
    const prev = sessionRef.current;
    const matchesPrev = prev && (formatSrc === prev.sourceKey || formatSrc === prev.appliedValue);
    if (matchesPrev) {
      const nextInitial = prev.lastFmt ? { ...prev.lastFmt, aspect: f.logoWide ? ('wide' as const) : ('square' as const) } : undefined;
      setStudioState({ input: prev.original, original: prev.original, initialState: nextInitial });
      return;
    }
    const entry: StudioInput = { kind: 'src', src: formatSrc };
    sessionRef.current = { original: entry, sourceKey: formatSrc, restoreValue: f.logo?.trim() || undefined, restoreWide: !!f.logoWide };
    setStudioState({ input: entry, original: entry });
  };
  let source = t('wallet.logo.none');
  if (f.logo) source = f.logo.startsWith('data:') ? t('wallet.logo.uploaded') : t('wallet.logo.link');
  else if (favicon) source = t('wallet.logo.favicon');
  else if (bankOf(f)) source = t('wallet.logo.bank');
  return (
    <>
      <div className="cell logo-field">
        <span className="cell-l">
          Logo
          <small>{source}</small>
        </span>
        {/* 和订阅图标一样一行写完：链接输入与上传在左，实际图标固定在最右；上传的图片输入框里没有内容，悬停图标出现 × 清除 */}
        <span className="cell-r">
          <LinkInput
            value={f.logo?.startsWith('data:') ? '' : (f.logo ?? '')}
            placeholder={remote.busy ? t('editor.field.iconSaving') : undefined}
            aria-label={t('wallet.logo.link')}
            disabled={remote.busy}
            onChange={(e) => {
              remote.cancel();
              sessionRef.current = null;
              up({ logo: (e.target as HTMLInputElement).value.trim() || undefined });
            }}
            onPaste={remote.onPaste}
          />
          <button type="button" className="chip-btn" disabled={remote.busy} onClick={() => file.current?.click()}>
            {t('wallet.logo.upload')}
          </button>
          {formatSrc && (
            <button type="button" className="chip-btn" disabled={remote.busy} title={t('editor.iconStudio.triggerHelp')} onClick={openStudio}>
              {t('editor.iconStudio.trigger')}
            </button>
          )}
          <ClearablePreview
            label={t('wallet.logo.clear')}
            disabled={remote.busy}
            onClear={
              f.logo?.startsWith('data:')
                ? () => {
                    remote.cancel();
                    sessionRef.current = null;
                    up({ logo: undefined });
                  }
                : undefined
            }
          >
            <MethodMark m={f} size={32} />
          </ClearablePreview>
          <input ref={file} type="file" accept="image/*" hidden onChange={onFile} />
        </span>
      </div>
      {(f.logo || favicon) && (
        <Cell label={t('wallet.logo.wide')}>
          <Toggle label={t('wallet.logo.wide')} checked={!!f.logoWide} onChange={(v) => up({ logoWide: v || undefined })} />
        </Cell>
      )}
      {studioState &&
        createPortal(
          <IconStudioSheet
            input={studioState.input}
            originalInput={studioState.original}
            initialState={studioState.initialState}
            target="logo"
            initialWide={!!f.logoWide}
            onApply={({ dataUrl, state, wide, restoredOriginal }) => {
              const cur = sessionRef.current;
              if (restoredOriginal && cur) {
                cur.appliedValue = cur.restoreValue;
                cur.lastFmt = undefined;
                up({ logo: cur.restoreValue, logoWide: cur.restoreWide || undefined });
              } else {
                if (cur) {
                  cur.appliedValue = dataUrl;
                  cur.lastFmt = state;
                }
                up({ logo: dataUrl, logoWide: wide || undefined });
              }
              setStudioState(null);
            }}
            onClose={() => setStudioState(null)}
          />,
          document.body,
        )}
    </>
  );
}
