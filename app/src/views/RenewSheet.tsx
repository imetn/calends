import { useState } from 'react';
import {
  addDays,
  currentPhase,
  currentPrice,
  durationLabel,
  fromPoints,
  manualDueOf,
  nthCharge,
  pointsMethodOf,
  roundPointsInput,
} from '../../../shared/billing.ts';
import { cnDateFull, currencyDecimals, formatMethodAmount, money } from '../../../shared/format.ts';
import { settlementCurrencyOf } from '../../../shared/fx.ts';
import { t } from '../../../shared/i18n.ts';
import { manualRenewPreview, renewManual, type ManualRenewInput } from '../../../shared/phases.ts';
import type { Cycle, Subscription } from '../../../shared/types.ts';
import { DatePicker } from '../components/DatePicker.tsx';
import { MethodPicker } from '../components/MethodPicker.tsx';
import { CurrencySelect, Picker } from '../components/Picker.tsx';
import { NoteInput, NumInput, Seg, Stepper, useSubmit } from '../components/inputs.tsx';
import { Sheet } from '../components/overlays.tsx';
import { Cell, Group } from '../components/ui.tsx';
import { getState, saveSub } from '../store.ts';
import { run } from '../toast.ts';
import { CYCLES } from './editor/useEditorFields.ts';
import { cycleName } from '../components/ChangePanel.tsx';

/**
 * 手动续费弹窗：默认按当前方案一键续一期，同时支持改价、改周期（含买断）、换币种/支付方式、
 * 连继多期、切回自动续订，以及逾期续费时选择「从续费日起算（留断档）」或「从原到期日顺延」。
 */
export function RenewSheet({ sub, today, onClose }: { sub: Subscription; today: string; onClose: () => void }) {
  const state = getState();
  const cur = currentPhase(sub, today);
  const [payDate, setPayDate] = useState(today);
  const [anchor, setAnchor] = useState<'payDate' | 'due'>('due');
  const [price, setPrice] = useState<number | undefined>(() => currentPrice(sub, today));
  const [currency, setCurrency] = useState(cur.currency);
  const [cycle, setCycle] = useState<Cycle>(cur.cycle);
  const initialPreset = CYCLES.find(([, c]) => c.unit === cur.cycle.unit && c.every === cur.cycle.every)?.[0];
  const [customCycle, setCustomCycle] = useState(!initialPreset);
  const defaultDuePeriods = () => {
    const due = manualDueOf(cur);
    if (!due || cur.cycle.unit === 'lifetime' || due > today) return 1;
    for (let k = 1; k <= 120; k++) {
      if (nthCharge(due, cur.cycle, k) > today) return k;
    }
    return 1;
  };
  const [periods, setPeriods] = useState(defaultDuePeriods);
  const [customPaid, setCustomPaid] = useState<number | undefined>();
  const [methodId, setMethodId] = useState<string | undefined>(cur.methodId);
  const [renewal, setRenewal] = useState<'manual' | 'auto'>('manual');
  const [settled, setSettled] = useState<number | undefined>();
  const [settledCcyOverride, setSettledCcy] = useState<string | undefined>();
  const [note, setNote] = useState('');

  const lt = cycle.unit === 'lifetime';
  const preset = CYCLES.find(([, c]) => c.unit === cycle.unit && c.every === cycle.every)?.[0];
  const cycleKey = customCycle || !preset ? 'custom' : preset;
  const activePts = pointsMethodOf(state.methods, methodId, currency);
  const settledCcy = settledCcyOverride ?? settlementCurrencyOf(state, methodId);
  const cardCcy = state.methods.find((m) => m.id === methodId)?.currency;
  const cross = !!cardCcy && cardCcy !== currency;
  const effectivePrice = price ?? 0;

  const input: ManualRenewInput = {
    payDate,
    anchor,
    price: effectivePrice,
    ...(!lt && periods > 1 && customPaid != null ? { paidAmount: customPaid } : {}),
    currency,
    cycle,
    periods: lt ? 1 : periods,
    methodId,
    region: cur.region,
    renewal: lt ? 'auto' : renewal,
    ...(settled != null && cross ? { settled: { amount: settled, currency: settledCcy } } : {}),
    ...(note.trim() ? { note: note.trim() } : {}),
  };

  const preview = manualRenewPreview(sub, input, today, state.subscriptions);
  const unit = 10 ** currencyDecimals(currency);
  const autoTotal = Math.round(effectivePrice * (lt ? 1 : periods) * unit) / unit;

  const footLines: string[] = [];
  if (lt) {
    footLines.push(t('detail.renew.previewLifetime', { start: cnDateFull(preview.serviceStart) }));
  } else if (preview.paidThrough && preview.newNextDue) {
    footLines.push(
      t(preview.targetManual ? 'detail.renew.previewManual' : 'detail.renew.previewAuto', {
        start: cnDateFull(preview.serviceStart),
        until: cnDateFull(preview.paidThrough),
        due: cnDateFull(preview.newNextDue),
      }),
    );
  }
  if (preview.hasGap && preview.gapDays > 0) {
    footLines.push(
      t('detail.renew.previewGap', {
        duration: durationLabel(preview.gapDays),
        from: cnDateFull(preview.prevDue),
        to: cnDateFull(addDays(preview.serviceStart, -1)),
      }),
    );
  }

  const valid =
    price != null &&
    Number.isFinite(price) &&
    price >= 0 &&
    (customPaid == null || (Number.isFinite(customPaid) && customPaid >= 0)) &&
    (settled == null || (Number.isFinite(settled) && settled >= 0));

  const [busy, submit] = useSubmit();
  const save = () =>
    submit(async () => {
      if (!valid) return;
      await run(async () => {
        await saveSub(renewManual(sub, input, today, state.subscriptions));
        onClose();
      }, t('detail.renew.saved'));
    });

  return (
    <Sheet
      title={t('detail.renew.title')}
      onClose={onClose}
      foot={
        <>
          <button type="button" className="btn" onClick={onClose}>
            {t('common.cancel')}
          </button>
          <button type="button" className="btn primary" disabled={!valid || busy} onClick={save}>
            {t('detail.renew.confirm')}
          </button>
        </>
      }
    >
      <div className="stack">
        <Group foot={footLines.join('\n')}>
          <Cell label={t('detail.renew.payDate')}>
            <DatePicker value={payDate} onChange={(v) => v && setPayDate(v)} />
          </Cell>
          {preview.overdue && (
            <Cell label={t('detail.renew.anchor')} sub={t('detail.renew.anchorSub', { date: cnDateFull(preview.prevDue) })}>
              <Seg
                small
                value={anchor}
                onChange={(v) => {
                  const nextAnchor = v as 'payDate' | 'due';
                  setAnchor(nextAnchor);
                  setPeriods(nextAnchor === 'payDate' ? 1 : defaultDuePeriods());
                  setCustomPaid(undefined);
                }}
                options={[
                  ['due', t('detail.renew.anchorDue')],
                  ['payDate', t('detail.renew.anchorPayDate')],
                ]}
              />
            </Cell>
          )}
          <Cell label={t('editor.field.amount')} sub={activePts && effectivePrice > 0 ? money(effectivePrice, activePts.currency) : undefined}>
            <span className="ed-amount">
              {activePts ? (
                <>
                  <NumInput
                    className="num"
                    value={price != null ? roundPointsInput(price, activePts.points) : undefined}
                    onValue={(n) => setPrice(n == null ? undefined : fromPoints(n, activePts.points))}
                  />
                  <span className="muted" style={{ fontWeight: 600, flexShrink: 0, padding: '0 6px' }}>
                    {activePts.points.unit}
                  </span>
                </>
              ) : (
                <>
                  <NumInput ccy={currency} className="num" value={price} onValue={setPrice} />
                  <CurrencySelect value={currency} onChange={setCurrency} />
                </>
              )}
            </span>
          </Cell>
          <Cell label={t('editor.field.cycle')}>
            <Picker
              value={cycleKey}
              onChange={(k) => {
                setCustomPaid(undefined);
                if (k === 'custom') {
                  setCustomCycle(true);
                  if (cycle.unit === 'lifetime') setCycle({ unit: 'month', every: 1 });
                  return;
                }
                setCustomCycle(false);
                const found = CYCLES.find(([key]) => key === k)?.[1];
                if (found) setCycle(found);
              }}
              options={[...CYCLES.map(([k]) => ({ value: k, label: cycleName(k) })), { value: 'custom', label: cycleName('custom') }]}
              ariaLabel={t('editor.field.cycle')}
            />
          </Cell>
          {customCycle && (
            <Cell label={t('editor.unit.every')}>
              <Stepper
                label={t('editor.unit.every')}
                value={cycle.every}
                min={1}
                max={999}
                unit={() => ''}
                onChange={(n) => setCycle({ unit: cycle.unit === 'lifetime' ? 'month' : cycle.unit, every: n })}
              />
              <Picker
                value={cycle.unit === 'lifetime' ? 'month' : cycle.unit}
                onChange={(u) => setCycle({ unit: u as Cycle['unit'], every: cycle.every })}
                options={[
                  { value: 'day', label: t('editor.unit.day', { count: cycle.every }) },
                  { value: 'week', label: t('editor.unit.week', { count: cycle.every }) },
                  { value: 'month', label: t('editor.unit.month', { count: cycle.every }) },
                  { value: 'year', label: t('editor.unit.year', { count: cycle.every }) },
                ]}
                ariaLabel={t('editor.unit.label')}
              />
            </Cell>
          )}
          {!lt && (
            <Cell label={t('detail.renew.periods')}>
              <Stepper
                label={t('detail.renew.periods')}
                value={periods}
                min={1}
                max={120}
                unit={(n) => t('detail.renew.periodUnit', { count: n })}
                onChange={(n) => {
                  setPeriods(n);
                  setCustomPaid(undefined);
                }}
              />
            </Cell>
          )}
          {!lt && periods > 1 && (
            <Cell
              label={t('detail.renew.paidAmount')}
              sub={activePts ? `${formatMethodAmount(autoTotal, activePts)} (${money(autoTotal, currency)})` : money(autoTotal, currency)}
            >
              {activePts ? (
                <span className="ed-amount">
                  <NumInput
                    className="num"
                    value={customPaid != null ? roundPointsInput(customPaid, activePts.points) : undefined}
                    placeholder={String(roundPointsInput(autoTotal, activePts.points))}
                    onValue={(n) => setCustomPaid(n == null ? undefined : fromPoints(n, activePts.points))}
                  />
                  <span className="muted" style={{ fontWeight: 600, flexShrink: 0, padding: '0 6px' }}>
                    {activePts.points.unit}
                  </span>
                </span>
              ) : (
                <NumInput ccy={currency} className="num" value={customPaid} placeholder={String(autoTotal)} onValue={setCustomPaid} />
              )}
            </Cell>
          )}
        </Group>

        <Group>
          <Cell label={t('editor.field.method')}>
            <MethodPicker
              methods={state.methods}
              value={methodId}
              onChange={(id) => {
                const nm = pointsMethodOf(state.methods, id);
                setMethodId(id);
                if (nm) setCurrency(nm.currency);
              }}
            />
          </Cell>
          {cross && (
            <Cell label={t('proxy.table.charged')}>
              <span className="ed-amount">
                <NumInput
                  ccy={settledCcy}
                  className="num"
                  aria-label={t('editor.payment.settledAmount')}
                  value={settled}
                  placeholder={t('editor.field.optional')}
                  onValue={setSettled}
                />
                <CurrencySelect value={settledCcy} onChange={setSettledCcy} ariaLabel={t('editor.payment.settledCcy')} />
              </span>
            </Cell>
          )}
          {!lt && (
            <Cell label={t('editor.field.renewal')}>
              <Seg
                small
                value={renewal}
                onChange={(v) => setRenewal(v as 'manual' | 'auto')}
                options={[
                  ['manual', t('editor.renewal.manual')],
                  ['auto', t('editor.renewal.auto')],
                ]}
              />
            </Cell>
          )}
          <Cell label={t('editor.field.notes')}>
            <NoteInput value={note} placeholder={t('detail.renew.notePlaceholder')} onValue={setNote} />
          </Cell>
        </Group>
      </div>
    </Sheet>
  );
}
