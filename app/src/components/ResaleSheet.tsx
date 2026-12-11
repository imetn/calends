import { ConfirmButton } from './ConfirmButton.tsx';
import { useState } from 'react';
import { uid } from '../../../shared/billing.ts';
import { hasAnyBundleLink } from '../../../shared/bundle.ts';
import { t } from '../../../shared/i18n.ts';
import { resolveResaleOwner } from '../../../shared/perks.ts';
import type { Perk, Resale, Subscription } from '../../../shared/types.ts';
import { DatePicker } from './DatePicker.tsx';
import { CurrencySelect, Picker } from './Picker.tsx';
import { Sheet } from './overlays.tsx';
import { Cell, Group } from './ui.tsx';
import { MoneyInput, NoteInput, Toggle, useSubmit } from './inputs.tsx';

/**
 * 记一笔 / 修改一笔转卖收入：
 * - 收款日 date 决定现金月份与历史汇率；
 * - 新增且在子订阅入口时，按权益所属日 forDate（默认 date）经 resolveResaleOwner 解析落账订阅，
 *   出现跨阶段、并行阶段或已解绑歧义时强制显式选择归属订阅，绝不静默猜测；
 * - 修改已有记录时固定在原归属订阅上就地编辑，改日期不会跨订阅搬家。
 */
export function ResaleSheet({
  sub,
  subs,
  list,
  resaleId,
  perks = [],
  defaultPerkId,
  defaultSubId,
  defaultItem,
  currency,
  today,
  onSave,
  onClose,
}: {
  /** 当前所在订阅（新增时可能是主订阅或子订阅；编辑时为记录所属订阅） */
  sub: Subscription;
  /** 整本账所有订阅（用于跨父子归属解析） */
  subs: readonly Subscription[];
  list: Resale[];
  /** 编辑项的稳定 id；缺省为新增 */
  resaleId?: string;
  perks?: readonly Perk[];
  defaultPerkId?: string;
  defaultSubId?: string;
  defaultItem?: string;
  currency: string;
  today: string;
  /** 回调：(更新后的 resales 列表, 目标落账订阅 id, 可选同步标为已使用的 perk id) */
  onSave: (next: Resale[], targetSubId: string, markPerkUsedId?: string) => unknown;
  onClose: () => void;
}) {
  const edit = resaleId ? list.find((x) => x.id === resaleId) : undefined;
  const [date, setDate] = useState(edit?.date ?? today);
  const [forDate, setForDate] = useState(edit?.forDate ?? '');
  const [ccy, setCcy] = useState(edit?.currency ?? currency);
  const [amount, setAmount] = useState(edit ? String(edit.amount) : '');
  const [perkId, setPerkId] = useState(edit?.perkId ?? defaultPerkId ?? '');
  const showPerkPicker = !edit && perks.length > 0 && !defaultSubId;
  const pickedPerk = showPerkPicker && perkId ? perks.find((p) => p.id === perkId) : undefined;
  const [markUsed, setMarkUsed] = useState(() => !edit && !!pickedPerk && !pickedPerk.used && !pickedPerk.cycle);
  const [item, setItem] = useState(edit?.item ?? defaultItem ?? pickedPerk?.name ?? (defaultSubId ? sub.name : ''));
  const resolvedItem = pickedPerk ? pickedPerk.name : item.trim();
  const [note, setNote] = useState(edit?.note ?? '');
  const showForDate = hasAnyBundleLink(sub) || !!edit?.forDate;

  // 新增且未锁定为本订阅 perk、且存在父子关联时，做归属解析（子订阅入口自动识别免费附赠归父卡；独立订阅直接归自身）
  const resolution = !edit && !perkId && hasAnyBundleLink(sub) ? resolveResaleOwner(sub, subs, date, forDate || undefined) : undefined;
  const needsManualOwner = resolution?.kind === 'ambiguous' || (resolution && resolution.crossPhase);
  const autoOwner = resolution && resolution.kind !== 'ambiguous' ? resolution.owner : sub;
  const [pickedOwnerId, setPickedOwnerId] = useState<string>('');

  const ownerCandidates = (() => {
    const map = new Map<string, Subscription>();
    if (resolution?.kind === 'ambiguous') for (const c of resolution.candidates) map.set(c.id, c);
    else if (resolution) {
      map.set(resolution.owner.id, resolution.owner);
      map.set(sub.id, sub);
    } else {
      map.set(sub.id, sub);
    }
    return [...map.values()].filter((x) => !x.proxy);
  })();

  const targetOwnerId = edit ? sub.id : needsManualOwner ? pickedOwnerId : pickedOwnerId || autoOwner.id;
  const targetOwner = subs.find((x) => x.id === targetOwnerId) ?? (targetOwnerId === sub.id ? sub : undefined);

  const n = Number(amount);
  const valid = amount.trim() !== '' && Number.isFinite(n) && n > 0 && resolvedItem.length > 0 && !!targetOwner && !targetOwner.proxy;

  const [busy, submit] = useSubmit();
  const save = () => {
    if (!valid || !targetOwner) return;
    const isParentFromChild = !edit && targetOwner.id !== sub.id;
    const finalSubId = edit ? edit.subId : isParentFromChild ? sub.id : defaultSubId;
    const finalPerkId = finalSubId ? undefined : perkId || undefined;
    const entry: Resale = {
      id: edit?.id ?? uid(),
      date,
      ...(forDate && forDate !== date ? { forDate } : {}),
      amount: n,
      currency: ccy,
      item: resolvedItem,
      ...(finalPerkId ? { perkId: finalPerkId } : {}),
      ...(finalSubId ? { subId: finalSubId } : {}),
      ...(note.trim() ? { note: note.trim() } : {}),
    };
    const baseList = targetOwner.id === sub.id ? list : (targetOwner.resales ?? []);
    const next = edit ? baseList.map((x) => (x.id === edit.id ? entry : x)) : [...baseList, entry];
    const markId = !edit && markUsed && pickedPerk && !pickedPerk.used && targetOwner.id === sub.id ? pickedPerk.id : undefined;
    return submit(() => onSave(next, targetOwner.id, markId));
  };

  return (
    <Sheet
      narrow
      title={t(edit ? 'detail.resale.editTitle' : 'detail.resale.addTitle')}
      onClose={onClose}
      foot={
        <>
          {edit && (
            <ConfirmButton
              disabled={busy}
              onConfirm={() =>
                void submit(() =>
                  onSave(
                    list.filter((x) => x.id !== edit.id),
                    sub.id,
                  ),
                )
              }
            >
              {t('common.delete')}
            </ConfirmButton>
          )}
          <span className="grow" />
          <button type="button" className="btn" onClick={onClose}>
            {t('common.cancel')}
          </button>
          <button type="button" className="btn primary" disabled={busy || !valid} onClick={save}>
            {t('common.save')}
          </button>
        </>
      }
    >
      <div className="stack">
        <Group>
          {showPerkPicker && (
            <Cell label={t('detail.resale.item')}>
              <Picker
                value={perkId}
                onChange={(v) => {
                  setPerkId(v);
                  const hit = perks.find((p) => p.id === v);
                  setItem(hit ? hit.name : '');
                  setMarkUsed(!!hit && !hit.used && !hit.cycle);
                }}
                options={[...perks.map((p) => ({ value: p.id, label: p.name })), { value: '', label: t('detail.resale.customItem') }]}
                ariaLabel={t('detail.resale.item')}
              />
            </Cell>
          )}
          {(!showPerkPicker || !perkId) && (
            <Cell label={t(showPerkPicker ? 'detail.resale.customItem' : 'detail.resale.item')}>
              <input value={item} placeholder={t('detail.resale.itemPlaceholder')} onChange={(e) => setItem((e.target as HTMLInputElement).value)} />
            </Cell>
          )}
          <Cell label={t('detail.resale.received')}>
            <span className="contact-field">
              <MoneyInput ccy={ccy} className="num" value={amount} placeholder="0" onChange={(e) => setAmount((e.target as HTMLInputElement).value)} />
              <CurrencySelect value={ccy} onChange={setCcy} />
            </span>
          </Cell>
        </Group>

        <Group>
          <Cell label={t('detail.resale.date')}>
            <DatePicker value={date} onChange={(v) => setDate(v ?? today)} />
          </Cell>
          {showForDate && (
            <Cell label={t('detail.resale.forDate')}>
              <DatePicker value={forDate} clearable onChange={(v) => setForDate(v ?? '')} />
            </Cell>
          )}
        </Group>

        {!edit && (ownerCandidates.length > 1 || needsManualOwner) && (
          <Group foot={needsManualOwner ? t('detail.resale.ownerAmbiguous') : undefined}>
            <Cell label={t('detail.resale.owner')}>
              <Picker
                value={targetOwnerId}
                onChange={setPickedOwnerId}
                options={[
                  ...(needsManualOwner && !pickedOwnerId ? [{ value: '', label: t('detail.resale.pickOwner') }] : []),
                  ...ownerCandidates.map((c) => ({ value: c.id, label: c.name })),
                ]}
                ariaLabel={t('detail.resale.owner')}
              />
            </Cell>
          </Group>
        )}

        <Group>
          {!edit && pickedPerk && !pickedPerk.used && (
            <Cell label={t('detail.perk.markUsed')}>
              <Toggle label={t('detail.perk.markUsed')} checked={markUsed} onChange={setMarkUsed} />
            </Cell>
          )}
          <Cell label={t('editor.field.notes')}>
            <NoteInput value={note} placeholder={t('editor.field.optional')} onValue={setNote} />
          </Cell>
        </Group>
      </div>
    </Sheet>
  );
}
