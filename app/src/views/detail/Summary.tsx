import { useState } from 'react';
import { CircleAlert, CircleCheck, Eye, EyeOff } from '../../components/ui-icons.tsx';
import { Icon } from '../../components/icons.tsx';
import { IconButton } from '../../components/ui.tsx';
import { AccountMark, AccountSlot, AccountText, RouteLine } from '../../components/AccountStop.tsx';
import {
  chargeShort,
  currentPhase,
  currentPrice,
  effectiveStatus,
  isStopped,
  memberAboard,
  nextCharge,
  nextChargeBalanceState,
  phaseSubs,
  routeBalanceHealth,
  runwaysFor,
} from '../../../../shared/billing.ts';
import { bundleSource, followsParent, isFreeBundlePhase } from '../../../../shared/bundle.ts';
import { cnDateAuto, cnDateFull, money } from '../../../../shared/format.ts';
import { formatTotal } from '../../../../shared/fx-total.ts';
import { methodLabel, paymentRouteAt, paymentRoutePoints, routeStops } from '../../../../shared/payment-chain.ts';
import type { AppState, PaymentMethod, ShareMember, Subscription } from '../../../../shared/types.ts';
import { CarMembers } from '../carpool/Members.tsx';
import { carRule } from '../../../../shared/carpool.ts';
import { t } from '../../../../shared/i18n.ts';
import { detailHistoryEnd } from '../detail-data.ts';
import { filesAt } from '../../../../shared/files.ts';
import { collectNow, contractNow, PeriodBar, PeriodPair, periodLive } from './Periods.tsx';
import { Note, Panel, Prop } from '../../components/DetailKit.tsx';

/** 详情：本期进度（我发起的合租另并排收费周期）、订阅期间、试用截止、付给谁与可视化支付链路；账号只在编辑里，备注放在详情最下面 */
export function Summary({
  sub,
  state,
  today,
  onRoute,
  onOpenMethod,
  onTopup,
}: {
  sub: Subscription;
  state: AppState;
  today: string;
  /** 更换支付方式；只读、已停止时不给 */
  onRoute?: () => void;
  /** 点击支付链路中的任一账户：叠开账户详情 */
  onOpenMethod?: (id: string) => void;
  /** 余额不足时一键充值 */
  onTopup?: (m: PaymentMethod, current: number) => void;
}) {
  const st = effectiveStatus(sub, today);
  const cur = currentPhase(sub, today);
  const lifetime = sub.cycle.unit === 'lifetime' && phaseSubs(sub).length === 1;
  const live = periodLive(sub, today);
  const end = detailHistoryEnd(sub, today);
  const collect = collectNow(sub, state, today);
  const contract = contractNow(sub, today);
  const parentInfo = bundleSource(sub, state.subscriptions, today);
  const freeFollow = isFreeBundlePhase(cur) && followsParent(cur);
  // 免费跟随主订阅的权益本身没有扣款期，本期进度直接展示主订阅当前周期
  const barSub = freeFollow && parentInfo && periodLive(parentInfo.parent, today) ? parentInfo.parent : sub;
  const barTitle = barSub !== sub ? t('detail.bundle.parentPeriod') : undefined;
  const route = paymentRouteAt(cur, today);
  const chargeStops = routeStops(state.methods, route);
  // 方向与资金去向图一致：资金账户 → 支付钱包 → 商城账户
  const stops = [...chargeStops].reverse();
  const changes = cur.paymentHistory && cur.paymentHistory.length > 1 ? paymentRoutePoints(cur) : [];
  const hasBalanceStop = stops.some((s) => (s.pocket ?? s.method).balance != null);
  const runways = hasBalanceStop ? runwaysFor(state, today) : undefined;
  const stopped = isStopped(st);
  const due = !stopped && !lifetime ? nextCharge(cur, today) : undefined;
  const nowPrice = currentPrice(sub, today);
  const methodById = (id?: string) => (id ? state.methods.find((x) => x.id === id) : undefined);

  // 找这条链路里最值得提示的一条余额状态（按扣款顺序追踪多级余额连续溢流至最终实际扣款方）
  const health = (() => {
    if (!runways || stopped || lifetime || freeFollow) return undefined;
    const pick = routeBalanceHealth(
      runways,
      chargeStops.map((s) => (s.pocket ?? s.method).id),
      sub.id,
      due,
      nowPrice,
      today,
    );
    if (!pick) return undefined;
    const { runway: r, status } = pick;
    const target = r.method;
    const nameOf = (m: PaymentMethod) => methodLabel(state.methods, m).replace('•••• ', '••••\u00a0');
    const inStops = chargeStops.some((s) => (s.pocket ?? s.method).id === target.id);
    // 链路上出现 2 个以上带余额的账户或目标在链路外时点名具体账户，避免不知在说哪一站
    const qualify = !inStops || chargeStops.filter((s) => runways.has((s.pocket ?? s.method).id)).length > 1;
    const prefix = (text: string) => (qualify ? t('detail.pay.qualified', { name: nameOf(target), text }) : text);
    const base = {
      target,
      current: r.current,
      tone: 'warn' as 'ok' | 'warn' | 'bad',
      text: '',
      sub: undefined as string | undefined,
      canTopup: false,
    };
    if (status.kind === 'short' && due) {
      const vars = { date: cnDateAuto(due, today), amount: money(nowPrice, cur.currency) };
      return {
        ...base,
        tone: 'bad' as const,
        // 单余额链路里账户和余额已写在上面那一站，只说差在哪；多余额或链路外备用账户才点名
        text: qualify
          ? t('detail.pay.shortAlert', { ...vars, name: nameOf(target), balance: formatTotal(r.partial.current, target.currency, { compact: true }) })
          : t('detail.pay.shortNext', vars),
        sub:
          status.need > 0
            ? t(status.hasOtherSoon ? 'detail.pay.needTotal' : 'wallet.flow.need', { amount: money(status.need, target.currency, { compact: true }) })
            : undefined,
        canTopup: true,
      };
    }
    if (status.kind === 'spills' && due) {
      const card = methodById(status.fallbackId);
      return card && { ...base, text: prefix(t('detail.pay.spillsNext', { date: cnDateAuto(due, today), card: nameOf(card) })) };
    }
    if (status.kind === 'depletes') {
      const card = methodById(status.fallbackId);
      return card && { ...base, text: prefix(t('wallet.runway.depletesShort', { date: cnDateAuto(status.date, today), card: nameOf(card) })) };
    }
    if (status.kind === 'shortLater') return { ...base, text: prefix(t('wallet.card.periodsLeft', { count: r.coveredCharges })), canTopup: true };
    if (status.kind !== 'ok') return undefined;
    const card = methodById(status.fallbackId);
    return {
      ...base,
      tone: 'ok' as const,
      text: prefix(t('detail.pay.coversNext')),
      sub: card ? t('wallet.pocket.fallbackHint', { card: nameOf(card) }) : undefined,
    };
  })();

  const hasPeriod = !!(collect || contract || live);
  const hasFacts = (!lifetime && !live) || (!!sub.trialEnd && st !== 'trial') || sub.share?.role === 'member';
  const showPay = !freeFollow && (stops.length > 0 || !!onRoute || changes.length > 0);

  return (
    <Panel className="dt-about">
      {collect || contract ? (
        <PeriodPair
          sub={sub}
          today={today}
          collect={collect}
          contract={contract}
          contractClip={!!contract && filesAt(state.files ?? [], sub.id, 'contract', contract.from).length > 0}
        />
      ) : (
        live && <PeriodBar sub={barSub} today={today} titleOverride={barTitle} />
      )}
      {hasFacts && (
        <dl className="dt-about-grid">
          {/* 计费中只画当前这一期；买断、未开始、已结束、暂停写订阅期间（买断的开始日就是那一笔扣款，不再重复） */}
          {!lifetime && !live && (
            <Prop className="dt-period-text" k={t('detail.field.period')}>
              {/* 还没开始：有停止日写到停止日，没有就只写开始日，不写「至今」 */}
              {st === 'upcoming'
                ? sub.end
                  ? `${cnDateFull(sub.start)} – ${cnDateFull(sub.end)}`
                  : cnDateFull(sub.start)
                : `${cnDateFull(sub.start)} – ${end.unknown ? t('detail.field.endedUnknown') : end.date ? cnDateFull(end.date) : t('detail.field.present')}`}
            </Prop>
          )}
          {/* 试用中顶部已写试用结束后的首次扣款，这里不再单列试用截止 */}
          {sub.trialEnd && st !== 'trial' && <Prop k={t('detail.field.trialEnd')}>{cnDateFull(sub.trialEnd)}</Prop>}
          {/* 加入别人的合租只有「付给谁」一项，放在详情里，不单独成卡 */}
          {sub.share?.role === 'member' && <Prop k={t('detail.share.payTo')}>{sub.share.ownerName ?? t('detail.share.host')}</Prop>}
        </dl>
      )}
      {showPay && (
        <div className={`dt-pay-sec ${hasPeriod || hasFacts ? 'sep' : ''}`}>
          <div className="dt-pay-h">
            <b>{t(stops.length > 1 ? 'detail.pay.title' : 'detail.field.method')}</b>
            {onRoute && stops.length > 0 && (
              <button type="button" className="dt-link" data-snapshot-hide onClick={onRoute}>
                {t('detail.field.changeRoute')} ›
              </button>
            )}
          </div>
          {stops.length > 0 ? (
            <ol className="dt-pay-flow" aria-label={t('detail.field.method')}>
              {stops.map((s, i) => {
                const target = s.pocket ?? s.method;
                const sr = runways?.get(target.id);
                const stopShort = nowPrice > 0 && chargeShort(sr, sub.id, due);
                const cb = target.cashback ?? s.method.cashback;
                // 这一站付不出下一笔时，从它出来的线变成虚线
                const skipped = nextChargeBalanceState(sr, sub.id, due, nowPrice, today)?.kind === 'spills';
                const broken = stopShort ? 'bad' : skipped ? 'warn' : '';
                const inner = (
                  <>
                    <span className="dt-pay-mark">
                      <AccountMark m={s.method} />
                    </span>
                    <AccountText
                      stop={s}
                      runway={sr && !sr.incomplete ? sr : undefined}
                      short={stopShort}
                      warn={!stopShort && skipped}
                      note={cb ? <span className="acct-cb">{t('wallet.card.cashback', { pct: cb })}</span> : undefined}
                    />
                    {onOpenMethod && (
                      <span className="dt-pay-go" data-snapshot-hide>
                        <Icon name="right" size={12} />
                      </span>
                    )}
                  </>
                );
                return (
                  <li key={target.id} className={broken}>
                    {onOpenMethod ? (
                      <button type="button" className="dt-pay-stop" title={t('detail.pay.openAccount')} onClick={() => onOpenMethod(target.id)}>
                        {inner}
                      </button>
                    ) : (
                      <div className="dt-pay-stop static">{inner}</div>
                    )}
                    {i < stops.length - 1 && <i className="dt-pay-link" aria-hidden="true" />}
                  </li>
                );
              })}
            </ol>
          ) : onRoute ? (
            <button type="button" className="dt-pay-empty" data-snapshot-hide onClick={onRoute}>
              <AccountSlot>
                <Icon name="plus" size={14} />
              </AccountSlot>
              <span>{t('detail.pay.setMethod')}</span>
              <Icon name="right" size={12} />
            </button>
          ) : (
            <span className="muted">{t('ui.method.none')}</span>
          )}

          {health && (
            <div className={`dt-pay-health ${health.tone}`}>
              {health.tone === 'ok' ? <CircleCheck size={15} /> : <CircleAlert size={15} />}
              <span className="dt-pay-health-text">
                <span>{health.text}</span>
                {health.sub && <small>{health.sub}</small>}
              </span>
              {health.canTopup && onTopup && (
                <button type="button" className="dt-pay-topup" data-snapshot-hide onClick={() => onTopup(health.target, health.current)}>
                  {t('wallet.sheet.goTopup')}
                </button>
              )}
            </div>
          )}

          {changes.length > 0 && (
            <div className="dt-pay-hist">
              <span className="dt-pay-hist-title">{t('detail.field.routeHistory')}</span>
              <ol>
                {/* 最近一次在最上面，和上面的链路接着读 */}
                {[...changes].reverse().map((p, idx) => (
                  <li key={p.from} className={`dt-route-from ${idx === 0 ? 'now' : ''}`}>
                    <time dateTime={p.from}>{cnDateFull(p.from)}</time>
                    <RouteLine methods={state.methods} route={p} />
                    {idx === 0 && <small>{t('detail.pay.current')}</small>}
                  </li>
                ))}
              </ol>
            </div>
          )}
        </div>
      )}
    </Panel>
  );
}

/**
 * 备注不关键，放在详情最下面；右上角小眼睛悬停才出现，点了把备注打码，复制成图片时整块不带。
 * 显示时随图片导出；打码后眼睛常驻，方便再打开
 */
export function NoteBlock({ sub }: { sub: Subscription }) {
  const [masked, setMasked] = useState(false);
  if (!sub.notes) return null;
  return (
    <div data-snapshot-hide={masked || undefined}>
      <Panel
        title={t('editor.field.notes')}
        className={`dt-note-panel ${masked ? 'masked' : ''}`}
        aside={
          <IconButton
            className="dt-note-eye"
            data-snapshot-hide
            aria-label={t(masked ? 'family.sheet.showPersonal' : 'family.sheet.hidePersonal')}
            aria-pressed={masked}
            onClick={() => setMasked(!masked)}
          >
            {masked ? <EyeOff size={16} /> : <Eye size={16} />}
          </IconButton>
        }
      >
        {masked ? (
          <p className="dt-note-mask" aria-hidden>
            <span className="car-private">{'\u2007'.repeat(24)}</span>
          </p>
        ) : (
          <Note text={sub.notes} />
        )}
      </Panel>
    </div>
  );
}

/**
 * 合租：和合租详情用同一张成员表（收费、迷你时间线、收款状态），点一行看成员、记收款；
 * 标题右边进合租详情看收付款明细。只有我发起的合租才有这一块
 */
export function ShareCard({
  sub,
  state,
  today,
  onCar,
  onMember,
}: {
  sub: Subscription;
  state: AppState;
  today: string;
  onCar: () => void;
  onMember: (m?: ShareMember) => void;
}) {
  const share = sub.share;
  if (share?.role !== 'owner') return null;
  return (
    <Panel
      title={t('detail.share.owner', { count: share.members.filter((m) => memberAboard(m, today)).length + 1, seats: share.seats })}
      className="dt-share"
      aside={
        <button type="button" className="dt-link" onClick={onCar}>
          {t('detail.share.open')} ›
        </button>
      }
    >
      <CarMembers state={state} s={sub} today={today} onMember={onMember} billEvery={carRule(state, sub, today).billEvery} />
    </Panel>
  );
}
