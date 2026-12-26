import { useState } from 'react';
import { ArrowRight, CircleAlert, CircleCheck, Eye, EyeOff } from '../../components/ui-icons.tsx';
import { Icon } from '../../components/icons.tsx';
import { IconButton } from '../../components/ui.tsx';
import { MethodMark, PayBadge } from '../../components/marks.tsx';
import {
  chargeShort,
  currentPhase,
  currentPrice,
  effectiveStatus,
  isStopped,
  memberAboard,
  nextCharge,
  phaseSubs,
  routeBalanceHealth,
  runwaysFor,
} from '../../../../shared/billing.ts';
import { bundleSource, followsParent, isFreeBundlePhase } from '../../../../shared/bundle.ts';
import { cnDateAuto, cnDateFull, money } from '../../../../shared/format.ts';
import { formatTotal } from '../../../../shared/fx-total.ts';
import { layerOf, methodLabel, paymentRouteAt, paymentRoutePoints, routeStops, unbreakable } from '../../../../shared/payment-chain.ts';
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
    const name = methodLabel(state.methods, target);
    const bal = formatTotal(r.partial.current, target.currency, { compact: true });
    if (status.kind === 'short' && due) {
      return {
        tone: 'bad' as const,
        target,
        current: r.current,
        text: t('detail.pay.shortAlert', { name, balance: bal, date: cnDateAuto(due, today), amount: money(nowPrice, cur.currency) }),
        sub:
          status.need > 0
            ? t(status.hasOtherSoon ? 'detail.pay.needTotal' : 'wallet.flow.need', { amount: money(status.need, target.currency, { compact: true }) })
            : undefined,
        canTopup: true,
      };
    }
    if (status.kind === 'spills' && due) {
      const spillCard = methodById(status.fallbackId);
      if (!spillCard) return undefined;
      return {
        tone: 'warn' as const,
        target,
        current: r.current,
        text: t('detail.pay.spillsNext', {
          name,
          balance: bal,
          date: cnDateAuto(due, today),
          card: methodLabel(state.methods, spillCard),
        }),
        canTopup: false,
      };
    }
    if (status.kind === 'depletes') {
      const fbCard = methodById(status.fallbackId);
      if (!fbCard) return undefined;
      return {
        tone: 'warn' as const,
        target,
        current: r.current,
        text: `${name} ${t('wallet.card.balance')} ${bal}`,
        sub: t('wallet.runway.depletesShort', { date: cnDateAuto(status.date, today), card: methodLabel(state.methods, fbCard) }),
        canTopup: false,
      };
    }
    if (status.kind === 'shortLater') {
      return {
        tone: 'warn' as const,
        target,
        current: r.current,
        text: t('detail.pay.balanceShortLater', { name, balance: bal, periods: t('wallet.runway.periods', { count: r.coveredCharges }) }),
        canTopup: true,
      };
    }
    if (status.kind !== 'ok') return undefined;
    const fbCard = status.fallbackId ? methodById(status.fallbackId) : undefined;
    return {
      tone: 'ok' as const,
      target,
      current: r.current,
      text: t('detail.pay.balanceOk', { name, balance: bal }),
      sub: fbCard ? t('wallet.pocket.fallbackHint', { card: methodLabel(state.methods, fbCard).replace('•••• ', '••••\u00a0') }) : undefined,
      canTopup: false,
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
            <span className="dt-pay-title">
              <b>{t(stops.length > 1 ? 'detail.pay.title' : 'detail.field.method')}</b>
            </span>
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
                const layer = layerOf(s.method);
                const cb = target.cashback ?? s.method.cashback;
                const inner = (
                  <>
                    <MethodMark m={s.method} size={28} flag={layer === 'store'} />
                    <span className="dt-pay-stop-info">
                      <span className="dt-pay-stop-top">
                        <small>{t(`wallet.layer.${layer}`)}</small>
                        {!s.pocket && s.method.last4 && <small className="dt-pay-code">•••• {s.method.last4}</small>}
                        {!s.pocket && !s.method.last4 && layer === 'fund' && <small className="dt-pay-code">{s.method.currency}</small>}
                      </span>
                      <span className="dt-pay-stop-name">
                        <b>{unbreakable(s.method.name)}</b>
                        {s.pocket && <span className="dt-pay-pocket">{s.pocket.name}</span>}
                      </span>
                    </span>
                    {cb ? <span className="dt-badge ok">{t('wallet.card.cashback', { pct: cb })}</span> : null}
                    {sr && !sr.incomplete && (
                      <span className={`dt-pay-bal ${stopShort ? 'short' : ''}`}>{formatTotal(sr.partial.current, target.currency, { compact: true })}</span>
                    )}
                    {onOpenMethod && (
                      <span className="dt-pay-go" data-snapshot-hide>
                        <Icon name="right" size={12} />
                      </span>
                    )}
                  </>
                );
                return (
                  <li key={target.id}>
                    {onOpenMethod ? (
                      <button
                        type="button"
                        className={`dt-pay-stop ${stopShort ? 'short' : ''}`}
                        title={t('detail.pay.openAccount')}
                        onClick={() => onOpenMethod(target.id)}
                      >
                        {inner}
                      </button>
                    ) : (
                      <div className={`dt-pay-stop static ${stopShort ? 'short' : ''}`}>{inner}</div>
                    )}
                    {i < stops.length - 1 && <ArrowRight size={14} className="dt-pay-arrow" />}
                  </li>
                );
              })}
            </ol>
          ) : onRoute ? (
            <button type="button" className="dt-pay-empty" data-snapshot-hide onClick={onRoute}>
              <Icon name="plus" size={14} />
              <span>{t('detail.pay.setMethod')}</span>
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
              <div className="dt-pay-hist-list">
                {changes.map((p, idx) => (
                  <div key={p.from} className="dt-route-from">
                    <time dateTime={p.from}>{cnDateFull(p.from)}</time>
                    <span className="dt-route-badges">
                      <PayBadge m={methodById(p.methodId)} via={methodById(p.viaMethodId)} funding={methodById(p.fundingMethodId)} />
                      {idx === changes.length - 1 && <span className="dt-badge">{t('detail.pay.current')}</span>}
                    </span>
                  </div>
                ))}
              </div>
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
