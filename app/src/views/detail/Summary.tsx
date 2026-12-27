import { useState, type ReactNode } from 'react';
import { CircleAlert, CircleCheck, Eye, EyeOff } from '../../components/ui-icons.tsx';
import { copyParts } from '../../components/copy.tsx';
import { Icon } from '../../components/icons.tsx';
import { Amount } from '../../components/inputs.tsx';
import { IconButton } from '../../components/ui.tsx';
import { RouteLine } from '../../components/AccountStop.tsx';
import {
  activePhases,
  currentPhase,
  currentPrice,
  effectiveStatus,
  isStopped,
  memberAboard,
  nextCharge,
  phaseSubs,
  priceAt,
  routeBalanceHealth,
  runwaysFor,
  convert,
  type Charge,
} from '../../../../shared/billing.ts';
import { bundleSource, followsParent, isFreeBundlePhase } from '../../../../shared/bundle.ts';
import { chargeSteps } from '../../../../shared/charge-steps.ts';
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
import { Hero, Lead, Note, Panel, Row } from '../../components/DetailKit.tsx';
import { ChargeStack } from './ChargeStack.tsx';
import { leadFact, nextUp } from './lead.ts';

/**
 * 首屏：左边是这一笔从哪张卡付，右边是下次扣款、本期进度（我发起的合租另并排收费周期）、余额够不够和能做的事。
 * 账号只在编辑里，备注放在详情最下面
 */
export function Summary({
  sub,
  state,
  today,
  history,
  actions,
  onRoute,
  onOpenMethod,
  onTopup,
}: {
  sub: Subscription;
  state: AppState;
  today: string;
  /** 已付的各笔（见 Detail） */
  history: Charge[];
  /** 带文字的操作按钮 */
  actions?: ReactNode;
  /** 选择支付方式；只读、已停止时不给 */
  onRoute?: () => void;
  /** 打开链路上的一个账户 */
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
  // 几段同时在付时，卡和余额按下一笔所在的那段算，和右边写的是同一笔
  const next = freeFollow ? undefined : nextUp(sub, today);
  const paying = (next && activePhases(sub, today).find((p) => p.start === next.sub.start)) || cur;
  const route = paymentRouteAt(paying, today);
  /** 按扣款顺序：商家先找的排第一 */
  const stops = routeStops(state.methods, route);
  const hasBalanceStop = stops.some((s) => (s.pocket ?? s.method).balance != null);
  const runways = hasBalanceStop ? runwaysFor(state, today) : undefined;
  const stopped = isStopped(st);
  const due = !stopped && !lifetime ? nextCharge(paying, today) : undefined;
  // 首期优惠或调价可能赶在下一笔之前生效，按那天的价格算
  const duePrice = due ? priceAt(paying, due) : currentPrice(sub, today);
  const steps = chargeSteps(
    state.methods,
    stops,
    runways ?? new Map(),
    { subId: sub.id, due: freeFollow ? undefined : due, price: duePrice, currency: paying.currency },
    today,
    state.fx,
  );
  const methodById = (id?: string) => (id ? state.methods.find((x) => x.id === id) : undefined);

  // 找这条链路里最值得提示的一条余额状态（按扣款顺序追踪多级余额连续溢流至最终实际扣款方）
  const health = (() => {
    if (!runways || stopped || lifetime || freeFollow) return undefined;
    const pick = routeBalanceHealth(
      runways,
      stops.map((s) => (s.pocket ?? s.method).id),
      sub.id,
      due,
      duePrice,
      today,
    );
    if (!pick) return undefined;
    const { runway: r, status } = pick;
    const target = r.method;
    const nameOf = (m: PaymentMethod) => methodLabel(state.methods, m).replace('•••• ', '••••\u00a0');
    const inStops = stops.some((s) => (s.pocket ?? s.method).id === target.id);
    // 链路上出现 2 个以上带余额的账户或目标在链路外时点名具体账户，避免不知在说哪一站
    const qualify = !inStops || stops.filter((s) => runways.has((s.pocket ?? s.method).id)).length > 1;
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
      const whole = convert(duePrice, paying.currency, target.currency, state.fx);
      const asked = steps.find((x) => (x.stop.pocket ?? x.stop.method).id === target.id)?.amount ?? whole;
      // 前面的账户已付掉一部分时，只说轮到这里的那部分
      const vars = {
        date: cnDateAuto(due, today),
        amount: asked < whole - 0.005 ? money(asked, target.currency, { compact: true }) : money(duePrice, paying.currency),
      };
      // 现在的余额够付这一笔：要么那之前余额先到期，要么被中间别的扣款用掉。说清楚，不写成「余额 $640 不够 $200」
      const enough = r.current >= asked - 0.005;
      const lapses = enough && r.expiring && r.expiring.date < due ? r.expiring.date : undefined;
      return {
        ...base,
        tone: 'bad' as const,
        // 单余额链路里账户和余额已写在上面那一站，只说差在哪；多余额或链路外备用账户才点名
        text:
          enough && !lapses
            ? prefix(t('detail.pay.shortByThen', vars))
            : qualify && !lapses
              ? t('detail.pay.shortAlert', { ...vars, name: nameOf(target), balance: formatTotal(r.partial.current, target.currency, { compact: true }) })
              : prefix(t('detail.pay.shortNext', vars)),
        sub: [
          lapses ? `${t('wallet.editor.expires')} ${cnDateAuto(lapses, today)}` : '',
          status.need > 0
            ? t(status.hasOtherSoon ? 'detail.pay.needTotal' : 'wallet.flow.need', { amount: money(status.need, target.currency, { compact: true }) })
            : '',
        ]
          .filter(Boolean)
          .join('\n'),
        canTopup: true,
      };
    }
    if (status.kind === 'spills' && due) {
      const card = methodById(status.fallbackId);
      if (!card) return undefined;
      // 差额补足时两边各付一部分，不能写成整笔换了账户
      const part = steps.find((x) => (x.stop.pocket ?? x.stop.method).id === target.id);
      const text =
        part?.role === 'pays' && part.amount != null
          ? t('detail.pay.splitNext', { name: nameOf(target), amount: money(part.amount, part.currency, { compact: true }), card: nameOf(card) })
          : prefix(t('detail.pay.spillsNext', { date: cnDateAuto(due, today), card: nameOf(card) }));
      return { ...base, text };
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

  const lead = leadFact(sub, state, today, history);
  const showPay = !freeFollow && (stops.length > 0 || !!onRoute);

  return (
    <Hero
      className="sub"
      card={
        showPay &&
        (stops.length > 0 ? (
          <ChargeStack steps={steps} runways={runways} onOpenMethod={onOpenMethod} />
        ) : (
          <button type="button" className="dt-noc" data-snapshot-hide onClick={onRoute}>
            <Icon name="plus" size={18} />
            {t('detail.pay.setMethod')}
          </button>
        ))
      }
    >
      <Lead
        label={lead.label}
        value={lead.value}
        tone={lead.tone}
        amount={typeof lead.amount === 'object' ? <Amount value={lead.amount.value} ccy={lead.amount.currency} /> : lead.amount}
        alt={lead.alt}
        notes={lead.notes}
      />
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
      <dl className="dt-kvs">
        {/* 计费中只画当前这一期；未开始、已结束、暂停写订阅期间（买断的开始日就是那一笔扣款，不再重复） */}
        {!lifetime && !live && (
          <Row k={t('detail.field.period')}>
            {/* 还没开始：有停止日写到停止日，没有就只写开始日，不写「至今」 */}
            {st === 'upcoming'
              ? sub.end
                ? `${cnDateFull(sub.start)} – ${cnDateFull(sub.end)}`
                : cnDateFull(sub.start)
              : `${cnDateFull(sub.start)} – ${end.unknown ? t('detail.field.endedUnknown') : end.date ? cnDateFull(end.date) : t('detail.field.present')}`}
          </Row>
        )}
        {/* 试用中上面已写试用截止或结束后的首次扣款，这里不再单列 */}
        {sub.trialEnd && st !== 'trial' && <Row k={t('detail.field.trialEnd')}>{cnDateFull(sub.trialEnd)}</Row>}
        {sub.share?.role === 'member' && <Row k={t('detail.share.payTo')}>{sub.share.ownerName ?? t('detail.share.host')}</Row>}
      </dl>
      {health && (
        <div className={`dt-pay-health ${health.tone}`}>
          {health.tone === 'ok' ? <CircleCheck size={15} /> : <CircleAlert size={15} />}
          <span className="dt-pay-health-text">
            <span>{health.text}</span>
            {health.sub && <small>{copyParts(health.sub)}</small>}
          </span>
          {health.canTopup && onTopup && (
            <button type="button" className="dt-pay-topup" data-snapshot-hide onClick={() => onTopup(health.target, health.current)}>
              {t('wallet.sheet.goTopup')}
            </button>
          )}
        </div>
      )}
      {actions && (
        <div className="dt-do" data-snapshot-hide>
          {actions}
        </div>
      )}
    </Hero>
  );
}

/** 换过支付方式时，每次从哪天起、当时怎么付；最近一次在最上面 */
export function RouteHistory({ sub, state, today }: { sub: Subscription; state: AppState; today: string }) {
  const cur = currentPhase(sub, today);
  if (isFreeBundlePhase(cur) && followsParent(cur)) return null;
  if (!cur.paymentHistory || cur.paymentHistory.length < 2) return null;
  return (
    <Panel title={t('detail.field.routeHistory')}>
      <ol className="dt-pay-hist">
        {[...paymentRoutePoints(cur)].reverse().map((p, i) => (
          <li key={p.from} className={`dt-route-from ${i ? '' : 'now'}`}>
            <time dateTime={p.from}>{cnDateFull(p.from)}</time>
            <RouteLine methods={state.methods} route={p} />
            {!i && <small>{t('detail.pay.current')}</small>}
          </li>
        ))}
      </ol>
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
