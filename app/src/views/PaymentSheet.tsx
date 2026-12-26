import { ConfirmButton } from '../components/ConfirmButton.tsx';
import { useState } from 'react';
import {
  activePhases,
  addDays,
  chargeServicePeriod,
  chargesBetween,
  currentPhase,
  cycleLabel,
  effectiveStatus,
  isManual,
  isSeparate,
  nextChargeHorizon,
  phaseSubs,
  priceAt,
  setSettlement,
  settleBills,
  uid,
} from '../../../shared/billing.ts';
import { bundleView } from '../../../shared/bundle.ts';
import { cnDateAuto, cnDateRange, currencyDecimals, money } from '../../../shared/format.ts';
import { settlementCurrencyOf, toBaseOrNaN } from '../../../shared/fx.ts';
import { t } from '../../../shared/i18n.ts';
import { meterRows, periodReading, periodReadingCount, setPeriodValues, usageWithin } from '../../../shared/meters.ts';
import { deletePayment, earlyRenewalEffect, multiPrepayStart, savePayment, setPhaseMethod } from '../../../shared/phases.ts';
import { fundingCandidates, isChannelMethod, paymentRouteAt, resolveChargeRoute, resolveDefaultRoute, sameRoute } from '../../../shared/payment-chain.ts';
import type { Meter, Payment, Subscription } from '../../../shared/types.ts';
import { DatePicker } from '../components/DatePicker.tsx';
import { CurrencySelect, CurrencyTag, Picker } from '../components/Picker.tsx';
import { MethodPicker, RouteFundingPicker } from '../components/MethodPicker.tsx';
import { Sheet } from '../components/overlays.tsx';
import { MoneyInput, NoteInput, NumInput, Seg, useSubmit } from '../components/inputs.tsx';
import { Cell, Group, IconButton } from '../components/ui.tsx';
import { Icon } from '../components/icons.tsx';
import { getState, saveSub } from '../store.ts';
import { run } from '../toast.ts';
import { useChargeFiles } from './detail/FilesCard.tsx';

type Kind = 'charge' | NonNullable<Payment['kind']>;
const KINDS: Kind[] = ['charge', 'refund', 'adjust', 'failed'];
const PREVIEW_PERIOD_LIMIT = 120;

/**
 * 记一笔 / 修改一笔扣款。金额按这一段订阅的币种填；卡上实际扣的是别的币种（如日元订阅从美元卡扣）时，
 * 另填「卡上实扣」，统计就按实扣算，汇差和手续费都算进真实成本。
 */
export function PaymentSheet({
  sub: given,
  today,
  edit,
  onClose,
}: {
  sub: Subscription;
  today: string;
  edit?: { pay: Payment; index: number; phase?: string };
  onClose: () => void;
}) {
  // 一起记的订阅一次续了多期：在这里改成分开记，追踪起点取这笔原本结清的那期（之前的照旧算已缴），保存时连同设置一起写入
  const [track, setTrack] = useState<string>();
  const sub = track ? { ...given, ...setSettlement(given, true, today, track) } : given;
  const existingPay = edit?.pay;
  const originalDate = existingPay?.date;
  const originalIndex = edit?.index;
  const originalPhase = edit?.phase;
  const [date, setDate] = useState(existingPay?.date ?? today);
  const initialPhase = edit?.phase ? (phaseSubs(sub).find((v) => v.start === edit.phase) ?? currentPhase(sub, today)) : currentPhase(sub, today);
  const manualNoCharge = !edit && isManual(initialPhase) && !initialPhase.end && !initialPhase.stop && effectiveStatus(sub, today) === 'active';
  const kindOptions: Kind[] = manualNoCharge ? ['refund', 'adjust', 'failed'] : KINDS;
  const [kind, setKind] = useState<Kind>(existingPay?.kind ?? (manualNoCharge ? 'refund' : 'charge'));
  // 换区后新旧两段并行的日子：要选这笔记在哪一段（缺省为最晚开始的那段，修改时为原记录所在的段）
  const lanes = sub.phases?.length ? (kind === 'refund' ? phaseSubs(sub).filter((v) => v.start <= date) : activePhases(sub, date)) : [];
  const [lane, setLane] = useState(edit?.phase);
  // 修改已有付款时以它实际所在的段为准：提前付款的日期可能落在上一段，按日期找会拿错段的支付方式、币种
  const stored = edit?.phase ? phaseSubs(sub).find((v) => v.start === edit.phase) : undefined;
  const phase = (lanes.length > 1 && lanes.find((v) => v.start === lane)) || stored || currentPhase(sub, date);
  const pick = lanes.length > 1 ? phase.start : edit?.phase;
  const ccy = phase.currency;
  const [amount, setAmount] = useState(edit ? String(Math.abs(edit.pay.amount)) : String(priceAt(phase, date)));
  const [settled, setSettled] = useState(existingPay?.settled ? String(Math.abs(existingPay.settled.amount)) : '');
  const [settledCcyOverride, setSettledCcy] = useState(existingPay?.settled?.currency);
  const [note, setNote] = useState(existingPay?.note ?? '');
  const files = useChargeFiles(sub, today, date, originalDate);
  const sign = kind === 'refund' ? -1 : 1;
  // 支付方式与底层资金卡：缺省为这一笔单独记的，否则按扣款日查路由历史；换了路由时选只改这一笔，还是整段一起改
  const allMethods = getState().methods;
  const phaseRoute = paymentRouteAt(phase, date);
  const initialRoute = existingPay ? resolveChargeRoute(phase, date, existingPay) : phaseRoute;
  const [method, setMethod] = useState(initialRoute.methodId);
  const [viaMethod, setViaMethod] = useState(initialRoute.viaMethodId);
  const [fundingMethod, setFundingMethod] = useState(initialRoute.fundingMethodId);
  const entryMethods = allMethods.filter((m) => !m.parentId || m.id === method);
  const selectedMethod = allMethods.find((m) => m.id === method);
  const channelMode = isChannelMethod(selectedMethod);
  const fundingOpts = channelMode ? fundingCandidates(allMethods, method) : [];
  const effectiveCardId = fundingMethod ?? method;
  const settledCcy = settledCcyOverride ?? settlementCurrencyOf(getState(), effectiveCardId);
  const changed = !sameRoute({ methodId: method, viaMethodId: viaMethod, fundingMethodId: fundingMethod }, initialRoute);
  const [scope, setScope] = useState<'one' | 'phase'>(phaseRoute.methodId ? 'one' : 'phase');
  const viewPhase = (() => {
    const view = bundleView(sub, getState().subscriptions ?? []);
    return phaseSubs(view).find((v) => v.start === phase.start) ?? currentPhase(view, date);
  })();
  const phaseCount = chargesBetween(viewPhase, viewPhase.start, today, today).length;
  // 资金拆分：一笔订单由几个来源合付；金额按订阅币种，合计等于本笔
  const [split, setSplit] = useState<Array<{ methodId?: string; amount: string }> | null>(
    existingPay?.funding?.length ? existingPay.funding.map((f) => ({ methodId: f.methodId, amount: String(Math.abs(f.amount)) })) : null,
  );
  const splitSum = (split ?? []).reduce((a, x) => a + (Number(x.amount) || 0), 0);
  // 差额按这一段币种的小数位取整（日元等没有小数）
  const unit = 10 ** currencyDecimals(ccy);
  const left = Math.round((Number(amount) - splitSum) * unit) / unit;
  const amountValid = amount.trim() !== '' && Number(amount) >= 0;
  // 卡上换币种结算（USD 卡订日元套餐）：要填的是卡上扣了多少，订单金额是套餐价，只展示、点了才改（优惠、补差另说）
  const cardCcy = allMethods.find((m) => m.id === effectiveCardId)?.currency;
  const showCard = !split && (kind === 'charge' || kind === 'refund');
  const cross = kind === 'charge' && !split && ((!!cardCcy && cardCcy !== ccy) || (!!existingPay?.settled && existingPay.settled.currency !== ccy));
  const [amountOpen, setAmountOpen] = useState(false);
  // 没填时用订单金额按当日汇率折出的卡币种金额做占位
  const cardGuess = (() => {
    const n = toBaseOrNaN(getState(), Number(amount), ccy, date, settledCcy);
    const unit = 10 ** currencyDecimals(settledCcy);
    return amountValid && Number.isFinite(n) ? String(Math.round(n * unit) / unit) : undefined;
  })();
  const blanks = (split ?? []).filter((x) => x.amount === '').length;
  // 用量跟计费周期走：填的数记在这笔扣款覆盖的那段时间里，周期内已有记录就改它；只写改过的指标
  // 关联指标的数值存在来源订阅上，这里只填自己的
  const meters = (sub.meters ?? []).filter((m) => !m.link);
  // 改日期时原记录还在旧日期上，按它算会把旧日期当成「已按时结清」的边界，周期归错；算周期前先拿掉正在改的这笔
  const others = (() => {
    const list = viewPhase.payments ?? [];
    const at = existingPay ? list.findIndex((p) => p.date === existingPay.date && p.amount === existingPay.amount && p.kind === existingPay.kind) : -1;
    return at < 0 ? viewPhase : { ...viewPhase, payments: list.filter((_, i) => i !== at) };
  })();
  const period = kind === 'charge' && meters.length && phase.cycle.unit !== 'lifetime' ? chargeServicePeriod(others, date) : undefined;
  const [usage, setUsage] = useState<Record<string, number | undefined>>({});
  // 周期内同一指标记了多条时只读：本期用量显示合计（与扣款记录的用量列一致），累计读数显示最新一条
  const several = (m: Meter) => !!period && periodReadingCount(sub, period.from, period.until, m.id) > 1;
  const usageOf = (m: Meter) => {
    if (!period) return undefined;
    if (several(m) && m.kind !== 'reading') return usageWithin(meterRows(sub, m, today), period.from, period.until);
    return m.id in usage ? usage[m.id] : periodReading(sub, period.from, period.until, m.id)?.values[m.id];
  };
  const setPart = (i: number, patch: Partial<{ methodId?: string; amount: string }>) => setSplit((xs) => xs!.map((x, k) => (k === i ? { ...x, ...patch } : x)));

  // 这笔会算提前续费时先说明结果；临时加购等额外费用可以一键改成调整，不影响到期日
  const target = originalDate && originalIndex != null ? { date: originalDate, index: originalIndex } : undefined;
  // 分开记：勾选结清哪几期，没手动勾时按金额从最早未缴的往后覆盖；右侧是这笔分到的金额，没分到的写还欠多少
  const separate = kind === 'charge' && isSeparate(phase);
  const from = date > today ? date : today;
  const amountNumber = Number(amount) || 0;
  const prices = [phase.price, phase.intro?.price ?? 0, ...(phase.priceHistory ?? []).map((p) => p.amount)];
  const maxBill = Math.max(0, ...prices);
  const previewAmount = Math.min(Math.max(0, amountNumber), maxBill * PREVIEW_PERIOD_LIMIT);
  // Estimate a window for the preview without asking the allocator to spend
  // the draft amount. Even a very cheap first bill can only add 120 cycles.
  const previewCycles = Math.min(PREVIEW_PERIOD_LIMIT, Math.ceil(previewAmount / Math.max(0.01, Math.min(...prices.filter((p) => p > 0)))));
  const horizon = separate ? nextChargeHorizon(others, from, 1097, previewCycles) : from;
  const before = separate ? settleBills(others, today, horizon).bills : [];
  const open = before.filter((b) => b.status === 'due' || b.status === 'overdue' || b.status === 'partial');
  const [picked, setPicked] = useState<string[] | null>(existingPay?.periods?.length ? existingPay.periods : null);
  const auto = (() => {
    let rest = Number(amount) || 0;
    const keys: string[] = [];
    for (const b of open) {
      if (rest <= 0.004 || keys.length >= PREVIEW_PERIOD_LIMIT) break;
      keys.push(b.date);
      rest -= b.due - b.paid;
    }
    return keys;
  })();
  const keys = picked ?? auto;
  const selected = new Set(keys);
  const draft: Payment = {
    date,
    amount: previewAmount,
    currency: ccy,
    ...(picked?.length ? { periods: picked } : track && keys.length ? { periods: keys } : {}),
  };
  const after = separate ? settleBills({ ...others, payments: [...(others.payments ?? []), draft] }, today, horizon, { extend: false }).bills : [];
  const pieces = new Map(after.map((b) => [b.date, b.pieces.find((x) => x.payment === draft)?.amount ?? 0]));
  const pieceOf = (date: string) => pieces.get(date) ?? 0;
  const [ahead, setAhead] = useState(1);
  const future = open.filter((b) => b.date > today && !selected.has(b.date) && pieceOf(b.date) <= 0.004);
  const futureDates = new Set(future.slice(0, ahead).map((b) => b.date));
  const shown = open
    .filter((b) => b.date <= today || selected.has(b.date) || pieceOf(b.date) > 0.004 || futureDates.has(b.date))
    .slice(0, PREVIEW_PERIOD_LIMIT);
  const previewLimited =
    separate &&
    (amountNumber > previewAmount + 0.005 ||
      keys.length > PREVIEW_PERIOD_LIMIT ||
      (shown.length >= PREVIEW_PERIOD_LIMIT && open.length > shown.length) ||
      (auto.length >= PREVIEW_PERIOD_LIMIT && amountNumber > auto.reduce((a, k) => a + pieceOf(k), 0) + 0.005));
  // 改成分开记只对这一笔扣款成立：改类型、日期或所在段就退回一起记，重新判断
  const untrack = () => {
    setTrack(undefined);
    setPicked(null);
  };
  const togglePeriod = (k: string) => setPicked(selected.has(k) ? keys.filter((x) => x !== k) : [...keys, k].sort());
  const early =
    kind === 'charge' && !separate
      ? earlyRenewalEffect(sub, today, { date, amount: Number(amount) || 0 }, target, pick, getState().subscriptions ?? [])
      : undefined;
  const multi =
    edit || amountNumber > previewAmount + 0.005
      ? undefined
      : multiPrepayStart(bundleView(sub, getState().subscriptions ?? []), today, early, amountNumber, phase);

  const [busy, submit] = useSubmit();
  const save = () => {
    const n = Number(amount);
    if (!amountValid) return;
    const matchesPhaseRoute = sameRoute({ methodId: method, viaMethodId: viaMethod, fundingMethodId: fundingMethod }, phaseRoute);
    const keepOneOverride = !split && changed && scope === 'one' && !matchesPhaseRoute;
    const pay: Payment = {
      date,
      amount: sign * n,
      currency: ccy,
      kind: kind === 'charge' ? undefined : kind,
      // 卡上实扣一行只在扣款、退款且不拆分来源时显示；隐藏时原样保留已记的值，不写入看不见的输入
      settled: !showCard ? existingPay?.settled : settled !== '' && Number(settled) >= 0 ? { amount: sign * Number(settled), currency: settledCcy } : undefined,
      note: note.trim() || undefined,
      methodId: split ? undefined : changed ? (keepOneOverride ? method : undefined) : existingPay?.methodId,
      viaMethodId: split ? undefined : changed ? (keepOneOverride ? viaMethod : undefined) : existingPay?.viaMethodId,
      fundingMethodId: split ? undefined : changed ? (keepOneOverride ? fundingMethod : undefined) : existingPay?.fundingMethodId,
      // 只剩一个来源没填金额时，它补上差额；其余校验（来源不同、合计相等）由 savePayment 统一做
      // 没选来源也没填金额的空行直接忽略
      ...(separate ? { periods: picked ?? (track ? keys : undefined) } : {}),
      funding: split
        ?.filter((x) => x.methodId || x.amount !== '')
        .map((x) => ({ methodId: x.methodId ?? '', amount: sign * (x.amount === '' && blanks === 1 ? left : Number(x.amount)) })),
    };
    return submit(() =>
      run(
        async () => {
          const subs = getState().subscriptions ?? [];
          let next = savePayment(sub, today, pay, target, pick, subs);
          if (!split && changed && scope === 'phase') {
            next = setPhaseMethod(next, phase.start, method, {
              subs,
              viaMethodId: viaMethod,
              hasVia: true,
              fundingMethodId: fundingMethod,
              hasFunding: true,
              today,
            });
          }
          if (period && Object.keys(usage).length) {
            // 新建的记录记在周期末日，周期还没过完时记今天
            const last = addDays(period.until, -1);
            const day = last < today ? last : today < period.from ? period.from : today;
            next = setPeriodValues(next, period.from, period.until, usage, { id: uid(), date: day });
          }
          await saveSub(next);
          // 弹窗里传的、原来挂在这笔上的文件跟着新日期走
          await files.moveTo(date);
          onClose();
        },
        t(edit ? 'editor.payment.toast.edited' : 'editor.payment.toast.added'),
      ),
    );
  };
  const remove = async () => {
    if (!originalDate || originalIndex == null) return;
    return submit(() =>
      run(async () => {
        await saveSub(deletePayment(sub, today, originalDate, originalIndex, originalPhase, getState().subscriptions ?? []));
        onClose();
      }, t('editor.payment.toast.deleted')),
    );
  };

  return (
    <Sheet
      narrow
      title={t(edit ? 'editor.payment.editTitle' : 'editor.payment.addTitle')}
      onClose={onClose}
      foot={
        <>
          {edit && (
            <ConfirmButton disabled={busy} onConfirm={remove}>
              {t('common.delete')}
            </ConfirmButton>
          )}
          <button className="btn" onClick={onClose}>
            {t('common.cancel')}
          </button>
          <button
            className="btn primary"
            disabled={busy || !amountValid || files.uploading || (!!track && keys.reduce((a, k) => a + pieceOf(k), 0) < (Number(amount) || 0) - 0.005)}
            onClick={save}
          >
            {t('common.save')}
          </button>
        </>
      }
    >
      <div className="stack">
        <Group
          foot={
            early && (
              <>
                {t('editor.payment.earlyHint', { settles: cnDateAuto(early.settles, today), next: cnDateAuto(early.next, today) })}{' '}
                <button
                  type="button"
                  className="as-link"
                  onClick={() => {
                    setKind('adjust');
                    untrack();
                  }}
                >
                  {t('editor.payment.earlyExtra')}
                </button>
                {multi && (
                  <>
                    {' '}
                    <button type="button" className="as-link" onClick={() => setTrack(multi)}>
                      {t('editor.payment.earlyMulti')}
                    </button>
                  </>
                )}
              </>
            )
          }
        >
          <Cell label={t('editor.payment.date')}>
            <DatePicker
              value={date}
              onChange={(v) => {
                setDate(v ?? today);
                untrack();
              }}
            />
          </Cell>
          {lanes.length > 1 && (
            <Cell label={t('editor.overlap.payPhase')}>
              <Picker
                value={phase.start}
                onChange={(v) => {
                  setLane(v);
                  untrack();
                  const p = lanes.find((x) => x.start === v);
                  if (!edit && p) setAmount(String(priceAt(p, date)));
                }}
                options={lanes.map((v) => ({
                  value: v.start,
                  label: `${v.region ? `${v.region}\n` : ''}${money(priceAt(v, date), v.currency)} ${cycleLabel(v.cycle)}`,
                }))}
                ariaLabel={t('editor.overlap.payPhase')}
              />
            </Cell>
          )}
          <Cell label={t('editor.payment.kind.label')}>
            <Picker
              value={kind}
              onChange={(k) => {
                setKind(k);
                untrack();
              }}
              options={kindOptions.map((k) => ({ value: k, label: t(`editor.payment.kind.${k}`) }))}
              ariaLabel={t('editor.payment.kind.label')}
            />
          </Cell>
        </Group>
        <Group
          title={split ? t('editor.payment.sources') : undefined}
          action={
            <button
              type="button"
              className="btn plain"
              onClick={() =>
                setSplit(
                  split
                    ? null
                    : [
                        { methodId: method, amount },
                        { methodId: undefined, amount: '' },
                      ],
                )
              }
            >
              {t(split ? 'editor.payment.unsplit' : 'editor.payment.split')}
            </button>
          }
          foot={
            split
              ? Math.abs(left) < 0.5 / unit || (blanks === 1 && left > 0)
                ? t('editor.payment.splitOk', { amount: money(Number(amount) || 0, ccy) })
                : t('editor.payment.splitLeft', { amount: money(left, ccy) })
              : channelMode && fundingMethod && selectedMethod
                ? t('editor.field.fundingHint', { channel: selectedMethod.name })
                : undefined
          }
        >
          {split ? (
            <>
              {split.map((x, i) => (
                <div className="cell pay-split" key={i}>
                  <MethodPicker methods={getState().methods} value={x.methodId} onChange={(v) => setPart(i, { methodId: v })} />
                  <MoneyInput
                    ccy={ccy}
                    className="num"
                    aria-label={t('editor.payment.amount', { currency: ccy })}
                    placeholder={x.amount === '' && blanks === 1 && left > 0 ? String(left) : '0'}
                    value={x.amount}
                    onChange={(e) => setPart(i, { amount: (e.target as HTMLInputElement).value })}
                  />
                  {split.length > 2 && (
                    <IconButton aria-label={t('common.delete')} onClick={() => setSplit(split.filter((_, k) => k !== i))}>
                      <Icon name="x" />
                    </IconButton>
                  )}
                </div>
              ))}
              <button type="button" className="cell tap pay-split-add" onClick={() => setSplit([...split, { methodId: undefined, amount: '' }])}>
                <Icon name="plus" />
                {t('editor.payment.addSource')}
              </button>
            </>
          ) : (
            <>
              <Cell label={t('editor.payment.method')}>
                <MethodPicker
                  methods={entryMethods}
                  allMethods={allMethods}
                  value={method}
                  onChange={(id) => {
                    if (id === method) return;
                    const nextRoute = resolveDefaultRoute(allMethods, id);
                    setMethod(nextRoute.methodId);
                    setViaMethod(nextRoute.viaMethodId);
                    setFundingMethod(nextRoute.fundingMethodId);
                  }}
                />
              </Cell>
              {channelMode && fundingOpts.length > 0 && (
                <Cell label={t('editor.field.fundingMethod')}>
                  <RouteFundingPicker
                    methods={allMethods}
                    route={{ methodId: method, viaMethodId: viaMethod, fundingMethodId: fundingMethod }}
                    onChange={(next) => {
                      setMethod(next.methodId);
                      setViaMethod(next.viaMethodId);
                      setFundingMethod(next.fundingMethodId);
                    }}
                  />
                </Cell>
              )}
            </>
          )}
          {!split && changed && phaseCount > 1 && (
            <Cell label={t('editor.payment.scope')}>
              <Seg
                small
                value={scope}
                onChange={setScope}
                options={[
                  ['one', t('editor.payment.scopeOne')],
                  ['phase', t('editor.payment.scopePhase', { count: phaseCount })],
                ]}
              />
            </Cell>
          )}
        </Group>
        {/* 金额按这一段的币种（写在标签里，跟方案走）；卡上用别的币种扣时先选实扣币种再填金额 */}
        {(() => {
          const card = (
            <Cell label={t('proxy.table.charged')}>
              <span className="contact-field">
                <MoneyInput
                  ccy={settledCcy}
                  className="num"
                  autoFocus={cross}
                  aria-label={t('editor.payment.settledAmount')}
                  placeholder={cardGuess ?? t('editor.field.optional')}
                  value={settled}
                  onChange={(e) => setSettled((e.target as HTMLInputElement).value)}
                />
                <CurrencySelect value={settledCcy} onChange={setSettledCcy} ariaLabel={t('editor.payment.settledCcy')} />
              </span>
            </Cell>
          );
          // 订单币种跟着套餐期走，这里只标出来、不可选；改币种走改价
          const order = (
            <Cell label={t('editor.payment.orderAmount')}>
              <span className="contact-field">
                {cross && !amountOpen && amountValid ? (
                  <button
                    type="button"
                    className="pay-order-view num"
                    onClick={() => setAmountOpen(true)}
                    aria-label={t('editor.payment.amount', { currency: ccy })}
                  >
                    {amount}
                  </button>
                ) : (
                  <MoneyInput
                    ccy={ccy}
                    className="num"
                    autoFocus={amountOpen}
                    aria-label={t('editor.payment.amount', { currency: ccy })}
                    value={amount}
                    onChange={(e) => setAmount((e.target as HTMLInputElement).value)}
                  />
                )}
                <CurrencyTag code={ccy} />
              </span>
            </Cell>
          );
          return split ? (
            <Group>{order}</Group>
          ) : cross ? (
            <Group>
              {card}
              {order}
            </Group>
          ) : (
            <Group>
              {order}
              {showCard ? card : null}
            </Group>
          );
        })()}
        {separate && (open.length > 0 || previewLimited) && (
          <Group
            title={t('receivable.periods')}
            foot={previewLimited ? t('editor.payment.previewLimit') : undefined}
            action={
              track ? (
                <button type="button" className="btn plain" onClick={untrack}>
                  {t('editor.payment.earlyTogether')}
                </button>
              ) : undefined
            }
          >
            {shown.map((b) => {
              const piece = pieceOf(b.date);
              const owed = b.due - b.paid;
              const full = piece >= owed - 0.004;
              const late = b.date < today && owed > 0.005;
              return (
                <label key={b.date} className={`cell rv-period ${selected.has(b.date) ? 'on' : ''}`}>
                  <input type="checkbox" checked={selected.has(b.date)} onChange={() => togglePeriod(b.date)} />
                  <span className="rv-period-l">
                    <span>{cnDateAuto(b.date, today)}</span>
                    {/* 账单日已过仍有未缴（含部分已缴）即逾期：状态与本笔分配同时可见 */}
                    <small className={late ? 'due' : undefined}>
                      {(piece > 0.004
                        ? [late && t('detail.settlement.overdue'), t(full ? 'detail.settlement.this' : 'detail.settlement.partial')]
                        : [t(`detail.settlement.${b.status}`), late && b.status !== 'overdue' && t('detail.settlement.overdue')]
                      )
                        .filter(Boolean)
                        .join(' ')}
                    </small>
                  </span>
                  <span className="num rv-period-r">{money(piece > 0.004 ? piece : owed, ccy)}</span>
                </label>
              );
            })}
            {future.length > ahead && shown.length < PREVIEW_PERIOD_LIMIT && (
              <button type="button" className="cell tap rv-more" onClick={() => setAhead(ahead + 6)}>
                {t('receivable.more')}
              </button>
            )}
          </Group>
        )}
        {period && (
          <Group
            title={t('detail.meters.head.usage')}
            foot={t('editor.payment.usageFoot', { period: cnDateRange(period.from, addDays(period.until, -1), today) })}
          >
            {meters.map((m) => (
              <Cell key={m.id} label={m.name} sub={m.kind === 'reading' ? t('detail.meters.reading') : undefined}>
                <NumInput
                  className="num"
                  inputMode="decimal"
                  value={usageOf(m)}
                  disabled={several(m)}
                  placeholder={t('editor.field.optional')}
                  onValue={(n) => setUsage((v) => ({ ...v, [m.id]: n }))}
                />
                {m.unit && <span className="cell-unit">{m.unit}</span>}
              </Cell>
            ))}
          </Group>
        )}
        {files.group}
        <Group>
          <Cell label={t('editor.field.notes')}>
            <NoteInput value={note} placeholder={t('editor.field.optional')} onValue={setNote} />
          </Cell>
        </Group>
        {phase.payments?.length || sub.payments?.length ? null : (
          <small className="muted" style={{ padding: '0 4px' }}>
            {t('editor.payment.freezeHint', { amount: money(phase.price, ccy) })}
          </small>
        )}
      </div>
    </Sheet>
  );
}
