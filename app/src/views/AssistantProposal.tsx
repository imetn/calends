import { copyParts } from '../components/copy.tsx';
import type { ReactNode } from 'react';
import { Fragment } from 'react';
import { Clock, CircleX, Check, CircleAlert, Eye, Loader2, Pencil, ReceiptText } from '../components/ui-icons.tsx';
import { addDays, currentPhase, cycleLabel, collectCurrencyOf, pointsMethodOf, todayIn } from '../../../shared/billing.ts';
import { FILE_EXT } from '../../../shared/files.ts';
import { flow, formatMethodAmount, billLabel, cnDate, money, numericDate } from '../../../shared/format.ts';
import { intlLocale, t } from '../../../shared/i18n.ts';
import type { AppState, PaymentMethod, Perk, Subscription } from '../../../shared/types.ts';
import { FileThumb } from '../components/FileSheet.tsx';
import { MethodMark, PayBadge, PerkIcon, SubIcon } from '../components/marks.tsx';
import { sizeLabel } from '../files.ts';
import { catColor } from '../derive.ts';
import { StepRows, type ProposalStep } from '../plugins/ProposalSheet.tsx';
import { Cell, Group } from '../components/ui.tsx';
import '../plugins/plugins.css';
import { draftMoney, isDateField, proposalDay } from './assistant-fields.ts';
import './assistant.css';
import type { Part, Preview } from './assistant-chat.ts';

type PerkDraft = Pick<Perk, 'name' | 'icon'> & { id?: string };

function resolvePreviewPerks(raw: unknown, preview?: Record<string, unknown>): PerkDraft[] {
  if (!Array.isArray(raw) || !raw.length) return [];
  const after = (preview?.after as Partial<Subscription> | undefined)?.perks;
  const subPerks = (preview?.subscription as { perks?: PerkDraft[] } | undefined)?.perks;
  const resolved = Array.isArray(after) && after.length ? after : Array.isArray(subPerks) && subPerks.length ? subPerks : undefined;
  return (raw as Array<Partial<PerkDraft> | null | undefined>)
    .map((p, i): PerkDraft | null => {
      const name = typeof p?.name === 'string' ? p.name.trim() : '';
      if (!name) return null;
      const match = resolved?.[i]?.name === name ? resolved[i] : resolved?.find((x) => (p?.id && x.id === p.id) || x.name === name);
      const explicitIcon = typeof p?.icon === 'string' ? p.icon.trim() : undefined;
      const icon = p?.icon === '' ? undefined : explicitIcon || match?.icon;
      return { id: p?.id ?? match?.id, name, ...(icon ? { icon } : {}) };
    })
    .filter((x): x is PerkDraft => !!x);
}

function PerkPreviewList({ items }: { items: PerkDraft[] }) {
  return (
    <span className="as-card-perks">
      {items.map((pk, i) => (
        <span key={pk.id ?? `${pk.name}-${i}`} className="as-card-perk">
          <PerkIcon perk={pk} size={18} proxied />
          <span className="text-ellipsis">{pk.name}</span>
        </span>
      ))}
    </span>
  );
}

/** 从工具预览的 subscription（新结构 price 为对象，旧快照为顶层 currency）提取标价与币种 */
export function previewSubPrice(sub?: { price?: number | { amount?: number | null; currency?: string }; currency?: string }): {
  amount?: number;
  currency?: string;
} {
  if (!sub) return {};
  if (typeof sub.price === 'object' && sub.price !== null) {
    return { amount: typeof sub.price.amount === 'number' ? sub.price.amount : undefined, currency: sub.price.currency ?? sub.currency };
  }
  return { amount: typeof sub.price === 'number' ? sub.price : undefined, currency: sub.currency };
}

/** 解析确认卡中金额的币种：优先显式参数，再按目标阶段、订阅预览当前标价、账本记录依次回退 */
export function proposalCurrency(a: Record<string, unknown>, state: AppState, subCcy?: string, preview?: Record<string, unknown>): string {
  if (typeof a.currency === 'string' && a.currency.trim()) return a.currency.trim().toUpperCase();
  const after = preview?.after as Partial<Subscription> | undefined;
  const subPreview = preview?.subscription as { id?: string; price?: number | { amount?: number | null; currency?: string }; currency?: string } | undefined;
  const previewCcy = subCcy ?? previewSubPrice(subPreview).currency;
  const ref = subPreview?.id ?? (typeof a.subscription === 'string' ? a.subscription : undefined);
  const record =
    after && typeof after === 'object' && typeof after.currency === 'string' && typeof after.start === 'string' && 'cycle' in after
      ? (after as Subscription)
      : ref
        ? state.subscriptions.find((s) => s.id === ref || s.name.toLowerCase() === ref.toLowerCase())
        : undefined;
  if (record) {
    const phaseStart = typeof a.phase === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(a.phase) ? a.phase : undefined;
    if (phaseStart) {
      const matched = record.phases?.find((p) => p.start === phaseStart);
      if (matched?.currency) return matched.currency;
    }
    const firstPeriod = Array.isArray(a.periods) && typeof a.periods[0] === 'string' ? a.periods[0] : undefined;
    const replaceDate = (a.replace as { date?: unknown } | undefined)?.date;
    const refundDate = (a.refund as { date?: unknown } | undefined)?.date;
    const rawDay = firstPeriod ?? a.date ?? replaceDate ?? a.from ?? refundDate ?? a.at;
    const day = typeof rawDay === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(rawDay) ? rawDay : undefined;
    if (record.phases?.length) {
      // 多阶段订阅顶层 currency 总是最后一段（含未来计划阶段）；缺省日期时按今日生效阶段（优先预览当前价），避免误落到未来阶段币种
      if (day) return currentPhase(record, day).currency;
      return previewCcy ?? currentPhase(record, todayIn(state.settings.timezone)).currency;
    }
    if (record.currency) return record.currency;
  }
  return previewCcy ?? state.settings.baseCurrency;
}

/** 草稿卡片：新增订阅时显示图标、名称、价格与接下来的扣款；其他写操作显示要改的内容 */
/** 各写操作的草稿内容：用人话把参数列出来（标签与取值都本地化） */
export function summaryRows(
  tool: string,
  a: Record<string, unknown>,
  state: AppState,
  subCcy?: string,
  preview?: Record<string, unknown>,
): Array<[string, ReactNode]> {
  const rows: Array<[string, ReactNode]> = [];
  const clear = t('common.clear');
  const value = (v: unknown) => (v === null || v === '' || (Array.isArray(v) && !v.length) ? clear : Array.isArray(v) ? v.join(', ') : String(v));
  const member = preview?.member as { name?: string; id?: string } | undefined;
  const after = preview?.after as Partial<Subscription> | undefined;
  const intro = after?.intro;
  const tagText = (tags: unknown) => (a.tags_mode === 'add' || a.tags_mode === 'remove' ? (a.tags_mode === 'add' ? '+ ' : '− ') + value(tags) : value(tags));
  const days = (n: unknown) => String(n) + ' ' + t('editor.unit.day', { count: Number(n) });
  const add = (label: string, v: ReactNode | undefined | null | false) => {
    if (v !== undefined && v !== null && v !== false && v !== '') rows.push([label, v]);
  };
  const day = proposalDay;
  const collect = collectCurrencyOf(state.settings);
  const resolvedSubCcy =
    subCcy ??
    previewSubPrice(preview?.subscription as { price?: number | { amount?: number | null; currency?: string }; currency?: string } | undefined).currency;
  const method = (v: unknown) => state.methods.find((m) => m.id === v || m.name === v);
  const bundleLabel = (v: unknown) => {
    if (v === null) return t('assistant.v.unlinked');
    if (!v || typeof v !== 'object') return undefined;
    const b = v as { parent?: string; parentId?: string; follow?: boolean };
    const ref = b.parent ?? b.parentId ?? '';
    const prevParent = (preview?.subscription as { bundle?: { parent_name?: string | null } } | undefined)?.bundle?.parent_name;
    const found = state.subscriptions.find((s) => s.id === ref || s.name === ref)?.name ?? prevParent ?? ref;
    if (!found) return undefined;
    return `${found} (${t(b.follow === false ? 'detail.bundle.modeIndependent' : 'detail.bundle.modeFollow')})`;
  };
  switch (tool) {
    case 'batch_update_subscriptions':
    case 'update_subscription':
    case 'create_subscription': {
      const fields = (tool === 'create_subscription' ? a : a.set) as Record<string, unknown>;
      for (const [k, v] of Object.entries(fields ?? {})) {
        if (
          tool === 'create_subscription' &&
          !['tags', 'notes', 'account', 'intro', 'bonus', 'chargeLeadDays', 'cancelLeadDays', 'contract', 'manage_url', 'show_on_public'].includes(k)
        )
          continue;
        if (k === 'tags') add(t('assistant.f.tags'), tagText(v));
        else if (k === 'account') add(t('editor.field.account'), value(v));
        else if (k === 'show_on_public') add(t('editor.field.showDomain'), t(v ? 'editor.field.showDomainOn' : 'editor.field.showDomainOff'));
        else if (k === 'method') add(t('assistant.f.method'), method(v)?.name ?? value(v));
        else if (k === 'remind_days')
          add(
            t('editor.more.remind'),
            v === null ? clear : v === -1 ? t('editor.remind.never') : v === 0 ? t('editor.remind.sameDay') : t('editor.remind.before', { count: Number(v) }),
          );
        else if (k === 'renewal') add(t('editor.field.renewal'), t(v === 'manual' ? 'editor.renewal.manual' : 'editor.renewal.auto'));
        else if (k === 'billing') add(t('editor.field.billing'), t(v === 'postpaid' ? 'editor.billing.postpaid' : 'editor.billing.prepaid'));
        else if (k === 'settlement') add(t('editor.field.settlement'), t(v === 'separate' ? 'editor.settlement.separate' : 'editor.settlement.together'));
        else if (k === 'chargeLeadDays' || k === 'cancelLeadDays')
          add(t(k === 'chargeLeadDays' ? 'core.renewal.chargeLeadDays' : 'core.renewal.cancelLeadDays'), days(v));
        else if (k === 'contract') {
          const contract = after?.contract;
          add(t('core.contract.term'), contract ? [day(contract.start), cycleLabel(contract.term)].filter(Boolean).join(' / ') : clear);
          if (contract?.noticeDays != null) add(t('core.contract.noticeDays'), days(contract.noticeDays));
        } else if (k === 'intro')
          add(t('editor.intro.price'), intro ? money(intro.price, after?.currency ?? resolvedSubCcy ?? collect) + ' → ' + day(intro.until) : clear);
        else if (k === 'bonus') add(t('editor.more.bonus'), after?.bonus ? day(after.bonus.from) + ' – ' + day(addDays(after.bonus.until, -1)) : clear);
        else if (k === 'bundle') add(t('assistant.f.bundle'), bundleLabel(v));
        else if (k === 'perks' || k === 'perk_patch') {
          const items = after?.perks ?? [];
          add(t('detail.perk.titleShort'), items.length ? <PerkPreviewList items={items} /> : clear);
          if (k === 'perk_patch') {
            const patch = v as Partial<Perk> & { remove?: boolean };
            const pk = items.find((x) => x.id === patch.id) ?? (preview?.before as Subscription)?.perks?.find((x) => x.id === patch.id);
            if (pk) add(t('assistant.f.name'), pk.name);
            if ('used' in patch) add(t('assistant.f.effect'), t(patch.used ? 'detail.perk.used' : 'detail.perk.unmarkUsed'));
            if (patch.remove) add(t('assistant.f.effect'), t('common.delete'));
            if ('note' in patch) add(t('assistant.f.note'), value(patch.note));
          }
        } else if (k === 'icon')
          add(t('editor.field.icon'), v ? <SubIcon sub={{ name: after?.name ?? '', icon: String(v), category: after?.category ?? '' }} size={26} /> : clear);
        else {
          const label = t(`assistant.f.${k}`);
          add(
            k === 'start'
              ? t('assistant.card.start')
              : k === 'settledBefore'
                ? t('editor.field.settlement') + ' / ' + t('assistant.f.from')
                : label === 'assistant.f.' + k
                  ? k
                  : label,
            v != null && (k === 'start' || isDateField(k) || k === 'settledBefore') ? day(v) : value(v),
          );
        }
      }
      if (tool === 'create_subscription') {
        const actual = after?.payments?.flatMap((p) => (p.settled ? [money(p.settled.amount, p.settled.currency)] : [])) ?? [];
        if (actual.length) add(t('assistant.f.settled'), actual.join('\n'));
      }
      break;
    }
    case 'run_plugin_tool':
      for (const x of (preview?.summary as Preview['summary']) ?? []) {
        const v = x.value;
        const price = typeof v === 'number' && x.currency ? money(v, x.currency) : undefined;
        add(
          x.label,
          price
            ? x.months
              ? `${price} / ${cycleLabel({ unit: 'month', every: x.months })}`
              : price
            : Array.isArray(v)
              ? new Intl.ListFormat(intlLocale()).format(v.map(String))
              : typeof v === 'string' || typeof v === 'number'
                ? String(v)
                : undefined,
        );
      }
      // 宿主自己列出动了哪些插件记录：插件的摘要写不写、写什么都不影响
      add(
        t('plugins.cap.scope.pluginRecords'),
        ((preview?.records as Preview['records']) ?? [])
          .map((r) => (r.new ? `${r.collection} (${t('plugins.proposal.new')})` : `${r.collection}: ${(r.fields ?? []).join(', ')}`))
          .join('\n'),
      );
      break;
    case 'record_receivable': {
      // 预览里带着写入后的那一笔：抵扣哪几期、金额（没写金额时按应收算出来的）
      const r = preview?.after as { periods?: string[]; amount?: number; currency?: string; date?: string } | null | undefined;
      const action = String(a.action ?? 'record');
      add(t('receivable.action'), t(`receivable.actions.${action}`));
      add(t('assistant.f.member'), member?.name ?? (a.member ? String(a.member) : a.person ? String(a.person) : undefined));
      if (action === 'charged') {
        const chargedCcy = typeof a.charged_currency === 'string' && a.charged_currency.trim() ? a.charged_currency.trim().toUpperCase() : undefined;
        add(t('proxy.table.date'), day(a.charge));
        add(
          t('proxy.table.charged'),
          r?.amount != null
            ? money(r.amount, r.currency ?? chargedCcy ?? resolvedSubCcy ?? collect)
            : a.charged_amount != null
              ? money(Number(a.charged_amount), chargedCcy ?? resolvedSubCcy ?? collect)
              : t('receivable.chargedClear'),
        );
        if ('note' in a) add(t('receivable.note'), value(a.note));
        break;
      }
      const keys = r?.periods ?? (Array.isArray(a.periods) ? (a.periods as string[]) : undefined);
      add(
        t('receivable.periods'),
        keys ? keys.map((k) => cnDate(k)).join('\n') : a.count ? t('receivable.periodsCount', { count: Number(a.count) }) : undefined,
      );
      if (action !== 'delete' && action !== 'waive') {
        const amount = r?.amount ?? (a.amount != null ? Number(a.amount) : undefined);
        add(t('assistant.f.amount'), amount != null ? <span className="green">{flow(amount, String(r?.currency ?? a.currency ?? collect))}</span> : undefined);
      }
      if (action !== 'delete') add(t('assistant.f.date'), day(r?.date ?? a.date) ?? t('assistant.card.today'));
      if ('note' in a) add(t('receivable.note'), value(a.note));
      break;
    }
    case 'save_share_member':
      add(t('assistant.f.member'), member?.name ?? String(a.name ?? a.member ?? ''));
      if ('account' in a) add(t('family.member.account'), value(a.account));
      if ('source' in a) add(t('family.member.source'), value(a.source));
      if ('note' in a) add(t('family.member.note'), value(a.note));
      if ('follow_rule' in a) add(t('family.rule.mode'), t(a.follow_rule ? 'family.rule.follow' : 'family.rule.custom'));
      if (Array.isArray(a.period_dues)) {
        const m = after?.share?.members.find((x) => x.id === member?.id);
        for (const due of a.period_dues as { from: string; amount: number | null }[])
          add(t('receivable.grid.due'), day(due.from) + ' / ' + (due.amount == null ? clear : money(due.amount, m?.feeCurrency ?? collect)));
      }
      if (Array.isArray(preview?.dropped_periods)) {
        add(
          t('common.delete'),
          <span className="red">
            {t('family.member.joinDrop', { count: preview.dropped_periods.length })} {preview.dropped_periods.map(day).join(', ')}
          </span>,
        );
      }
      add(
        t('assistant.f.fee'),
        a.exempt
          ? t('assistant.v.exempt')
          : a.fee != null
            ? `${money(Number(a.fee), String(a.fee_currency ?? collect))}\n${billLabel(Number(a.bill_every ?? 1))}`
            : undefined,
      );
      add(t('assistant.f.paidUntil'), a.paid_until === null ? clear : day(a.paid_until));
      add(t('family.member.firstPeriod'), a.first_period ? t(`family.member.firstMode.${String(a.first_period)}`) : undefined);
      add(t('family.member.firstAmount'), a.first_amount != null ? money(Number(a.first_amount), String(a.fee_currency ?? collect)) : undefined);
      add(t('assistant.f.joined'), a.joined === null ? clear : day(a.joined));
      add(t('assistant.f.left'), a.left === null ? t('family.member.notSet') : day(a.left));
      if ('leave_refund' in a || a.left === null) {
        const r = a.leave_refund as { amount: number; currency?: string; date?: string; note?: string } | null;
        const actual = (preview?.member as { leave_refund?: { currency: string; date: string } } | undefined)?.leave_refund;
        const suggested = preview?.suggested_refund as { currency?: string } | undefined;
        add(t('family.refund.title'), r ? flow(-r.amount, r.currency ?? actual?.currency ?? suggested?.currency ?? collect) : t('family.refund.none'));
        if (r) {
          add(t('family.refund.date'), day(r.date ?? actual?.date ?? a.left));
          add(t('family.member.note'), r.note);
        }
      }
      add(t('assistant.f.contact'), [a.contact_via, a.contact].filter(Boolean).join(' ') || undefined);
      break;
    case 'remove_share_member':
      add(t('assistant.f.member'), String(a.member ?? ''));
      break;
    case 'set_share':
      add(t('assistant.f.role'), t(`assistant.v.${a.role === 'member' ? 'member' : a.role === 'none' ? 'unshare' : 'owner'}`));
      add(t('assistant.f.seats'), a.seats != null ? String(a.seats) : undefined);
      add(t('assistant.f.ownerName'), a.owner_name ? String(a.owner_name) : undefined);
      add(t('assistant.f.since'), day(a.since));
      add(t('family.member.collectionAnchor'), day(a.collect_from));
      if (a.rule && preview?.rule) {
        const rule = preview.rule as { fee: number; currency: string; every_months: number };
        add(t('family.rule.title'), money(rule.fee, rule.currency) + ' / ' + billLabel(rule.every_months));
        add(t('assistant.f.from'), day(a.rule_from) ?? t('assistant.card.today'));
      }
      break;
    case 'change_price': {
      const targetSub =
        (preview?.after as Partial<Subscription> | undefined) ?? state.subscriptions.find((s) => s.id === a.subscription || s.name === a.subscription);
      const ptsM = targetSub
        ? pointsMethodOf(
            state.methods,
            currentPhase(targetSub as Subscription, typeof a.from === 'string' ? a.from : todayIn(state.settings.timezone)).methodId,
            proposalCurrency(a, state, resolvedSubCcy, preview),
          )
        : undefined;
      const amtCcy = proposalCurrency(a, state, resolvedSubCcy, preview);
      add(
        t('assistant.f.newPrice'),
        a.points_amount != null
          ? `${a.points_amount} ${ptsM?.points.unit ?? 'pt'}`
          : a.amount != null
            ? ptsM
              ? `${formatMethodAmount(Number(a.amount), ptsM)} (${money(Number(a.amount), amtCcy)})`
              : money(Number(a.amount), amtCcy)
            : undefined,
      );
      add(t('assistant.f.from'), day(a.from) ?? t('assistant.card.today'));
      break;
    }
    case 'set_status':
      add(t('assistant.f.action'), t(`assistant.v.${String(a.action)}`));
      add(t('assistant.f.date'), a.at === null ? t('assistant.v.dateUnknown') : day(a.at));
      if (a.refund && typeof a.refund === 'object') {
        const ref = a.refund as { amount?: unknown; currency?: unknown; settled?: { amount?: unknown; currency?: unknown } };
        const refCcy =
          typeof ref.currency === 'string' && ref.currency.trim() ? ref.currency.trim().toUpperCase() : proposalCurrency(a, state, resolvedSubCcy, preview);
        if (ref.amount != null && ref.amount !== '' && Number.isFinite(Number(ref.amount)))
          add(t('core.paymentKind.refund'), <span className="green">{flow(Math.abs(Number(ref.amount)), refCcy)}</span>);
        if (
          ref.settled &&
          ref.settled.amount != null &&
          ref.settled.amount !== '' &&
          Number.isFinite(Number(ref.settled.amount)) &&
          typeof ref.settled.currency === 'string' &&
          ref.settled.currency.trim()
        )
          add(t('assistant.f.settled'), <span className="green">{flow(Math.abs(Number(ref.settled.amount)), ref.settled.currency.trim().toUpperCase())}</span>);
      }
      if (a.notes !== undefined) add(t('assistant.f.notes'), a.notes === null || a.notes === '' ? t('common.clear') : String(a.notes));
      break;
    case 'save_subscription': {
      const rec = (a.subscription ?? {}) as Partial<Subscription>;
      const computed = (preview?.computed as { after?: { next_charge?: string | null; spent_total?: { amount: number | null; currency: string } } } | undefined)
        ?.after;
      const pays = [...(rec.payments ?? []), ...(rec.phases ?? []).flatMap((p) => p.payments ?? [])];
      if (rec.status === 'cancelled' || rec.status === 'terminated')
        add(t(`assistant.v.${rec.status === 'terminated' ? 'terminate' : 'cancel'}`), day(rec.stop?.date ?? rec.end) ?? t('assistant.v.dateUnknown'));
      add(t('assistant.f.phases'), rec.phases?.length ? String(rec.phases.length) : undefined);
      add(t('assistant.f.payments'), pays.length ? String(pays.length) : undefined);
      const savePerks = resolvePreviewPerks(rec.perks, preview);
      add(t('detail.perk.titleShort'), savePerks.length ? <PerkPreviewList items={savePerks} /> : undefined);
      add(t('detail.resale.title'), rec.resales?.length ? t('detail.resale.count', { count: rec.resales.length }) : undefined);
      add(t('assistant.f.spent'), computed?.spent_total?.amount != null ? money(computed.spent_total.amount, computed.spent_total.currency) : undefined);
      add(t('assistant.f.next_due'), day(computed?.next_charge));
      add(t('assistant.f.changes'), Array.isArray(preview?.changes) ? String(preview.changes.length) : undefined);
      break;
    }
    case 'record_payment': {
      const payment = preview?.payment as Record<string, unknown> | undefined;
      const input = payment ? { ...a, ...payment } : a;
      const payCcy = proposalCurrency(input, state, resolvedSubCcy, preview);
      const sign = input.kind === 'refund' ? 1 : -1;
      const settled = input.settled as { amount?: unknown; currency?: unknown } | undefined;
      add(t('assistant.f.kind'), input.kind && input.kind !== 'charge' ? t(`core.paymentKind.${String(input.kind)}`) : t('assistant.v.charge'));
      add(
        t('assistant.f.amount'),
        input.amount != null && input.amount !== '' && Number.isFinite(Number(input.amount)) ? (
          <span className={input.kind === 'refund' ? 'green' : undefined}>{flow(sign * Math.abs(Number(input.amount)), payCcy)}</span>
        ) : undefined,
      );
      if (
        settled &&
        settled.amount != null &&
        settled.amount !== '' &&
        Number.isFinite(Number(settled.amount)) &&
        typeof settled.currency === 'string' &&
        settled.currency.trim()
      ) {
        add(
          t('assistant.f.settled'),
          <span className={input.kind === 'refund' ? 'green' : undefined}>
            {flow(sign * Math.abs(Number(settled.amount)), settled.currency.trim().toUpperCase())}
          </span>,
        );
      }
      add(t('assistant.f.date'), day(input.date) ?? t('assistant.card.today'));
      if (a.method !== undefined) {
        add(t('assistant.f.method'), a.method === null ? t('common.clear') : (method(a.method)?.name ?? String(a.method)));
      }
      if (Array.isArray(a.funding))
        add(
          t('assistant.f.funding'),
          (a.funding as Array<{ method: string; amount: number }>)
            .map((f) => `${method(f.method)?.name ?? f.method} ${money(Number(f.amount), payCcy)}`)
            .join('\n'),
        );
      if ('note' in a) add(t('assistant.f.note'), value(a.note));
      if (a.funding === null) add(t('assistant.f.funding'), clear);
      if (a.settled === null) add(t('assistant.f.settled'), clear);
      break;
    }
    case 'record_transfer': {
      const del = a.delete as { date?: string } | undefined;
      if (del) {
        add(t('assistant.f.effect'), t('detail.transfer.deleted'));
        add(t('assistant.f.date'), day(del.date));
        break;
      }
      const entry = (preview?.transfer as Record<string, unknown> | undefined) ?? a;
      add(t('assistant.f.kind'), entry.kind === 'sell' ? t('detail.transfer.kind.sell') : t('detail.transfer.kind.buy'));
      add(
        t('assistant.f.amount'),
        entry.amount != null && entry.amount !== '' ? (
          <span className={entry.kind === 'sell' ? 'green' : undefined}>
            {flow(
              entry.kind === 'sell' ? Math.abs(Number(entry.amount)) : -Math.abs(Number(entry.amount)),
              proposalCurrency(entry, state, resolvedSubCcy, preview),
            )}
          </span>
        ) : undefined,
      );
      add(t('assistant.f.date'), day(entry.date) ?? t('assistant.card.today'));
      if ('note' in a) add(t('assistant.f.note'), value(a.note));
      break;
    }
    case 'record_resale': {
      const r = preview?.resale as { item?: string; date?: string; forDate?: string; amount?: number; currency?: string; note?: string } | undefined;
      const owner = preview?.owner_subscription as { id?: string; name?: string } | undefined;
      const sourceId = preview?.source_subscription ? String(preview.source_subscription) : undefined;
      if (a.delete_id) {
        add(t('assistant.f.effect'), t('common.delete'));
        add(t('detail.resale.item'), r?.item);
        add(
          t('detail.resale.received'),
          r?.amount != null ? (
            <span className="green">{flow(Math.abs(r.amount), String(r.currency ?? subCcy ?? state.settings.baseCurrency).toUpperCase())}</span>
          ) : undefined,
        );
        add(t('detail.resale.date'), day(r?.date));
        if (owner?.name && owner.id && owner.id !== sourceId) add(t('detail.resale.owner'), owner.name);
        break;
      }
      add(t('detail.resale.item'), r?.item ?? (a.item ? String(a.item) : a.perk ? String(a.perk) : undefined));
      const amt = r?.amount ?? (a.amount != null ? Number(a.amount) : undefined);
      const ccy = String(r?.currency ?? a.currency ?? subCcy ?? state.settings.baseCurrency).toUpperCase();
      add(t('detail.resale.received'), amt != null ? <span className="green">{flow(Math.abs(amt), ccy)}</span> : undefined);
      const dateStr = r?.date ?? (a.date ? String(a.date) : undefined);
      const forDateStr = r?.forDate ?? (a.for_date ? String(a.for_date) : undefined);
      add(t('detail.resale.date'), day(dateStr) ?? t('assistant.card.today'));
      if (forDateStr && forDateStr !== dateStr) add(t('detail.resale.forDate'), day(forDateStr));
      if (owner?.name && owner.id && owner.id !== sourceId) add(t('detail.resale.owner'), owner.name);
      if (a.for_date === null) add(t('detail.resale.forDate'), clear);
      if (a.perk === null) add(t('detail.perk.titleShort'), clear);
      add(t('assistant.f.notes'), 'note' in a ? value(a.note) : r?.note);
      break;
    }
    case 'set_meters': {
      const list = (a.meters as Array<{ name?: string; unit?: string; link?: { subscription?: string; meter?: string } }> | undefined) ?? [];
      const remove = (a.remove as string[] | undefined) ?? [];
      const meterLine = (m: (typeof list)[number]) => {
        if (m.link) {
          const owner = state.subscriptions.find((s) => s.id === m.link!.subscription || s.name === m.link!.subscription);
          const source = owner?.meters?.find((x) => x.id === m.link!.meter)?.name ?? m.link.meter ?? '';
          return `${source} (${t('detail.meters.linkFrom', { name: owner?.name ?? m.link.subscription ?? '' })})`;
        }
        return m.unit ? `${m.name ?? ''} (${m.unit})` : (m.name ?? '');
      };
      if (list.length) add(t('detail.meters.manageTitle'), list.map(meterLine).join('\n'));
      if (remove.length) add(t('assistant.f.effect'), t('detail.meters.removeMeters'));
      break;
    }
    case 'add_readings': {
      const list = (a.readings as Array<{ date?: string }> | undefined) ?? [];
      const del = (a.delete as string[] | undefined) ?? [];
      if (list.length) {
        add(t('detail.meters.title'), t('detail.meters.readingsCount', { n: list.length }));
        const days = list.map((r) => String(r.date ?? '')).sort();
        add(t('assistant.f.date'), days.length > 1 ? `${day(days[0])} – ${day(days.at(-1))}` : day(days[0]));
      }
      if (del.length) add(t('assistant.f.effect'), t('detail.meters.deleteReadings', { n: del.length }));
      break;
    }
    case 'delete_subscription':
      add(t('assistant.f.effect'), t('assistant.v.deleteAll'));
      break;
    case 'update_payment_method': {
      const act = String(a.action ?? 'update');
      const set = (a.set && typeof a.set === 'object' ? a.set : {}) as Record<string, unknown>;
      const prevM = (preview?.before as PaymentMethod | null | undefined) ?? method(a.method);
      const afterM = (preview?.after as PaymentMethod | null | undefined) ?? prevM;
      const ccy = String(set.currency ?? afterM?.currency ?? prevM?.currency ?? state.settings.baseCurrency)
        .trim()
        .toUpperCase();
      if (act === 'delete') {
        add(t('assistant.f.effect'), t('common.delete'));
        const migrateRef = preview?.migrate_to ?? a.migrate_to;
        if (migrateRef != null && migrateRef !== '') add(t('wallet.delete.moveTo'), method(migrateRef)?.name ?? value(migrateRef));
        break;
      }
      const nextName = a.name ?? set.name;
      if (nextName !== undefined) add(t('wallet.editor.name'), value(nextName));
      if (set.kind !== undefined) add(t('wallet.editor.kind'), t(`core.methodKind.${String(set.kind)}`));
      if (set.currency !== undefined) add(t('wallet.editor.currency'), ccy);
      if ('region' in a || 'region' in set) {
        const reg = 'region' in a ? a.region : set.region;
        add(t('wallet.editor.region'), reg == null || reg === '' ? clear : String(reg).trim().toUpperCase());
      }
      if ('last4' in set) add(t('wallet.editor.last4'), set.last4 == null || set.last4 === '' ? clear : `•••• ${String(set.last4)}`);
      if ('network' in set) add(t('wallet.editor.network'), value(set.network));
      if ('cashback' in set) add(t('wallet.editor.cashback'), set.cashback == null ? clear : `${String(set.cashback)}%`);
      if ('fallback_method' in a || 'fallbackMethodId' in set) {
        const fb = 'fallback_method' in a ? a.fallback_method : set.fallbackMethodId;
        add(t('wallet.chain.fallback'), fb == null || fb === '' ? clear : (method(fb)?.name ?? String(fb)));
      }
      if ('fee' in set) {
        const fee = set.fee as { percent?: number; fixed?: number; currency?: string; foreignOnly?: boolean } | null;
        if (!fee || (!fee.percent && !fee.fixed)) {
          add(t('wallet.chain.fee'), clear);
        } else {
          const feeCcy = String(fee.currency ?? ccy)
            .trim()
            .toUpperCase();
          const parts = [fee.percent ? `${fee.percent}%` : '', fee.fixed ? money(Number(fee.fixed), feeCcy) : ''].filter(Boolean).join(' + ');
          add(t('wallet.chain.fee'), fee.foreignOnly ? `${parts} (${t('wallet.chain.foreign')})` : parts);
        }
      }
      if ('points' in set) {
        const pts = set.points as { unit?: string; rate?: number } | null;
        add(t('wallet.chain.points'), !pts ? clear : `1 ${ccy} = ${pts.rate} ${pts.unit}`);
      }
      const hasBal = 'points_balance' in a || a.balance !== undefined || 'balance' in set;
      if (hasBal) {
        const explicitClear = a.points_balance === null || a.balance === null || ('balance' in set && set.balance === null);
        const bal = afterM?.balance ?? (typeof a.balance === 'number' ? a.balance : typeof set.balance === 'number' ? set.balance : undefined);
        if (explicitClear || bal == null) add(t('wallet.card.balance'), clear);
        else add(t('wallet.card.balance'), afterM?.points ? `${formatMethodAmount(bal, afterM)} (${money(bal, ccy)})` : money(bal, ccy));
      }
      if ('balanceAsOf' in set) add(t('wallet.editor.asOf'), set.balanceAsOf == null ? clear : day(set.balanceAsOf));
      if ('balanceExpires' in set) add(t('wallet.editor.expires'), set.balanceExpires == null ? clear : day(set.balanceExpires));
      const topAct = String(a.top_up_action ?? 'add');
      if (topAct === 'delete') {
        add(t('assistant.f.effect'), `${t('wallet.topup.removeAria')} #${Number(a.top_up_index ?? 0) + 1}`);
      } else if (a.top_up && typeof a.top_up === 'object') {
        const rawTop = a.top_up as Record<string, unknown>;
        const tops = afterM?.topUps ?? [];
        const savedTop = topAct === 'update' ? tops[Number(a.top_up_index ?? 0)] : tops.at(-1);
        const topAmt = savedTop?.amount ?? (typeof rawTop.amount === 'number' ? rawTop.amount : undefined);
        if (topAmt != null) {
          add(
            t('wallet.topup.modeAdd'),
            <span className="green">{afterM?.points ? `${formatMethodAmount(topAmt, afterM)} (${flow(topAmt, ccy)})` : flow(topAmt, ccy)}</span>,
          );
        }
        const topDate = savedTop?.date ?? rawTop.date;
        if (topDate) add(t('wallet.topup.date'), day(topDate));
        const topCost = savedTop?.cost ?? rawTop.cost;
        const topCostCcy = String(savedTop?.costCurrency ?? rawTop.cost_currency ?? rawTop.costCurrency ?? state.settings.baseCurrency)
          .trim()
          .toUpperCase();
        if (topCost != null) add(t('wallet.topup.cost'), money(Number(topCost), topCostCcy));
        if ('note' in rawTop) add(t('wallet.topup.note'), value(rawTop.note));
        if (topAct === 'add' && !hasBal && afterM?.balance != null) {
          add(
            t('wallet.topup.after'),
            afterM.points ? `${formatMethodAmount(afterM.balance, afterM)} (${money(afterM.balance, ccy)})` : money(afterM.balance, ccy),
          );
        }
      }
      if ('url' in set) add(t('wallet.editor.url'), value(set.url));
      if ('notes' in set) add(t('wallet.editor.notes'), value(set.notes));
      break;
    }
    case 'update_file': {
      // 预览里带着改前改后两行：标题按网页规则生成（已关联按订阅与那一项，未关联用原始文件名）
      type Row = { title: string; name: string; subscription: { id: string } | null };
      const before = preview?.before as Row | undefined;
      const after = preview?.after as Row | undefined;
      const set = (a.set ?? {}) as Record<string, unknown>;
      add(t('files.card'), before?.title);
      if ('subscription' in set || 'kind' in set || 'date' in set || 'receipt' in set)
        add(t('files.relink'), after?.subscription ? after.title : t('files.link.none'));
      if (set.name != null) add(t('files.props.name'), after?.name);
      break;
    }
    case 'change_plan': {
      if (a.action === 'renew') {
        const r = (a.renew && typeof a.renew === 'object' ? a.renew : {}) as Record<string, unknown>;
        const p = (a.plan && typeof a.plan === 'object' ? a.plan : {}) as Record<string, unknown>;
        const ccy = String(r.currency ?? p.currency ?? resolvedSubCcy ?? state.settings.baseCurrency).toUpperCase();
        const price = r.price ?? p.price;
        const ptsPrice = r.points_price ?? p.points_price;
        const mRef = 'method' in r ? r.method : 'method' in p ? p.method : undefined;
        const afterPh = (preview?.after as Partial<Subscription> | undefined)?.phases?.at(-1) ?? (preview?.after as Partial<Subscription> | undefined);
        const ptsM = pointsMethodOf(state.methods, method(mRef)?.id ?? afterPh?.methodId, ccy);
        const cyc = (r.cycle ?? p.cycle) as { unit: Subscription['cycle']['unit']; every?: number } | undefined;
        const settled = r.settled as { amount?: number; currency?: string } | undefined;
        const previewSub = preview?.subscription as { manual_due?: { date?: string } | null; next_charge?: string | null } | undefined;
        add(t('detail.renew.payDate'), day(a.at));
        if (r.anchor === 'due' || r.anchor === 'payDate') {
          add(t('detail.renew.anchor'), t(r.anchor === 'payDate' ? 'detail.renew.anchorPayDate' : 'detail.renew.anchorDue'));
        }
        if (ptsPrice != null) {
          add(
            t('editor.field.amount'),
            afterPh?.price != null && ptsM
              ? `${formatMethodAmount(afterPh.price, ptsM)} (${money(afterPh.price, ccy)})`
              : `${ptsPrice} ${ptsM?.points.unit ?? 'pt'}`,
          );
        } else if (price != null) {
          add(t('editor.field.amount'), ptsM ? `${formatMethodAmount(Number(price), ptsM)} (${money(Number(price), ccy)})` : money(Number(price), ccy));
        }
        if (cyc?.unit) add(t('editor.field.cycle'), cycleLabel({ unit: cyc.unit, every: Number(cyc.every ?? 1) }));
        if (r.periods != null) add(t('detail.renew.periods'), t('detail.renew.periodUnit', { count: Number(r.periods) }));
        if (r.points_paid_amount != null) add(t('detail.renew.paidAmount'), `${r.points_paid_amount} ${ptsM?.points.unit ?? 'pt'}`);
        else if (r.paid_amount != null) add(t('detail.renew.paidAmount'), money(Number(r.paid_amount), ccy));
        if (settled?.amount != null && settled.currency) add(t('proxy.table.charged'), money(Number(settled.amount), String(settled.currency).toUpperCase()));
        if (mRef !== undefined) add(t('editor.field.method'), mRef === null ? t('common.clear') : (method(mRef)?.name ?? String(mRef)));
        const reg = 'region' in r ? r.region : 'region' in p ? p.region : undefined;
        if (reg !== undefined) add(t('detail.field.region'), reg === null ? t('common.clear') : String(reg).toUpperCase());
        if (r.renewal === 'manual' || r.renewal === 'auto') {
          add(t('editor.field.renewal'), t(r.renewal === 'manual' ? 'editor.renewal.manual' : 'editor.renewal.auto'));
        }
        const nextExpiry = previewSub?.manual_due?.date ?? previewSub?.next_charge;
        if (nextExpiry) add(t('detail.renewal.expires'), day(nextExpiry));
        const note = r.note ?? p.note;
        if (note) add(t('editor.field.notes'), String(note));
        break;
      }
      const set = (a.set && typeof a.set === 'object' ? a.set : a.plan && typeof a.plan === 'object' ? a.plan : a) as Record<string, unknown>;
      const planPtsM = pointsMethodOf(
        state.methods,
        method(set.method)?.id ??
          (preview?.after as Partial<Subscription> | undefined)?.phases?.find((x) => x.start === a.at)?.methodId ??
          (preview?.after as Partial<Subscription> | undefined)?.methodId,
        String(set.currency ?? resolvedSubCcy ?? state.settings.baseCurrency).toUpperCase(),
      );
      for (const [k, v] of Object.entries(set)) {
        if (['subscription', 'id', 'force', 'dry_run', 'set', 'plan', 'renew'].includes(k)) continue;
        const label =
          k === 'renewal'
            ? t('editor.field.renewal')
            : k === 'perks'
              ? t('detail.perk.titleShort')
              : k === 'points_price'
                ? t('editor.field.amount')
                : t(`assistant.f.${k}`) === `assistant.f.${k}`
                  ? k
                  : t(`assistant.f.${k}`);
        const val =
          k === 'points_price'
            ? `${v} ${planPtsM?.points.unit ?? 'pt'}`
            : k === 'renewal'
              ? t(v === 'manual' ? 'editor.renewal.manual' : 'editor.renewal.auto')
              : k === 'perks'
                ? v === null || (Array.isArray(v) && v.length === 0)
                  ? t('common.clear')
                  : Array.isArray(v)
                    ? (() => {
                        const items = resolvePreviewPerks(v, preview);
                        return items.length ? <PerkPreviewList items={items} /> : t('common.clear');
                      })()
                    : String(v)
                : k === 'bundle'
                  ? bundleLabel(v)
                  : k === 'method'
                    ? (method(v)?.name ?? String(v))
                    : isDateField(k)
                      ? day(v)
                      : Array.isArray(v)
                        ? v.join('、')
                        : typeof v === 'object'
                          ? JSON.stringify(v)
                          : String(v);
        add(label, val);
      }
      add(t('assistant.f.from'), day(a.at));
      break;
    }
    default: {
      if (tool === 'update_settings' && a.visibility) {
        const { id, hidden } = a.visibility as { id: string; hidden: boolean };
        const sub = state.subscriptions.find((s) => s.id === id);
        add(t('settings.open.public'), t(hidden ? 'settings.open.publicHideOne' : 'settings.open.publicShowOne', { name: sub?.name ?? id }));
      }
      const set = (a.set && typeof a.set === 'object' ? a.set : a.plan && typeof a.plan === 'object' ? a.plan : a) as Record<string, unknown>;
      for (const [k, v] of Object.entries(set)) {
        if (['subscription', 'id', 'force', 'dry_run', '_review', 'set', 'plan', 'visibility'].includes(k)) continue;
        if (tool === 'update_settings' && k === 'publicHidden') {
          const prev = (preview?.before as { settings?: { publicHidden?: string[] } })?.settings?.publicHidden ?? state.settings.publicHidden ?? [];
          const ids = Array.isArray(v) ? v : [];
          for (const sub of state.subscriptions) {
            if (prev.includes(sub.id) !== ids.includes(sub.id))
              add(t('settings.open.public'), t(ids.includes(sub.id) ? 'settings.open.publicHideOne' : 'settings.open.publicShowOne', { name: sub.name }));
          }
          continue;
        }
        const label =
          k === 'renewal'
            ? t('editor.field.renewal')
            : k === 'perks'
              ? t('detail.perk.titleShort')
              : t(`assistant.f.${k}`) === `assistant.f.${k}`
                ? k
                : t(`assistant.f.${k}`);
        const val =
          k === 'renewal'
            ? t(v === 'manual' ? 'editor.renewal.manual' : 'editor.renewal.auto')
            : k === 'perks'
              ? v === null || (Array.isArray(v) && v.length === 0)
                ? t('common.clear')
                : Array.isArray(v)
                  ? (() => {
                      const items = resolvePreviewPerks(v, preview);
                      return items.length ? <PerkPreviewList items={items} /> : t('common.clear');
                    })()
                  : String(v)
              : k === 'bundle'
                ? bundleLabel(v)
                : k === 'method'
                  ? (method(v)?.name ?? String(v))
                  : isDateField(k)
                    ? day(v)
                    : Array.isArray(v)
                      ? v.join('、')
                      : typeof v === 'object'
                        ? JSON.stringify(v)
                        : String(v);
        add(label, val);
      }
    }
  }
  return rows;
}

/** 同一条订阅相邻的合租改动并成一组：先开合租再加成员，用户看到的是一件事 */
export function mergeShareSteps(steps: ProposalStep[]): ProposalStep[] {
  const out: ProposalStep[] = [];
  for (const s of steps) {
    const prev = out.at(-1);
    const onlyShare = (x: ProposalStep) => x.diff.length === 1 && !!x.diff[0].share;
    if (prev && prev.summary.subscriptionId === s.summary.subscriptionId && onlyShare(prev) && onlyShare(s))
      out[out.length - 1] = { ...prev, diff: [{ ...prev.diff[0], share: [...prev.diff[0].share!, ...s.diff[0].share!] }] };
    else out.push(s);
  }
  return out;
}

export function Proposal(props: {
  disabled: boolean;
  siblings: Array<{ tool: string; args: Record<string, unknown> }>;
  part: Extract<Part, { kind: 'proposal' }>;
  state: AppState;
  onApply: () => void;
  onEdit: () => void;
  onDismiss: () => void;
  onOpen: (id: string) => void;
  onOpenFile?: (id: string) => void;
}) {
  const { part, state } = props;
  const a = part.args;
  const create = part.tool === 'create_subscription';
  const fileMeta = part.tool === 'update_file' ? (state.files ?? []).find((f) => f.id === String(a.file ?? '')) : undefined;
  const sub = part.preview.subscription;
  const { amount: subPrice, currency: subCcy } = previewSubPrice(sub);
  const filePreviewTitle = part.tool === 'update_file' ? ((part.preview.before as { title?: string } | undefined)?.title ?? fileMeta?.name) : undefined;
  const byPlugin = part.tool === 'run_plugin_tool';
  const batch =
    part.tool === 'batch_update_subscriptions'
      ? (part.preview as {
          count?: number;
          items?: Array<{
            name: string;
            phase?: string;
            affects_history?: boolean;
            account?: string;
            before: Record<string, unknown>;
            after: Record<string, unknown>;
          }>;
        })
      : undefined;
  const targetMethod =
    part.tool === 'update_payment_method'
      ? ((part.preview.after as PaymentMethod | null | undefined) ??
        (part.preview.before as PaymentMethod | null | undefined) ??
        state.methods.find((m) => m.id === a.method || m.name === a.method))
      : undefined;
  const resolvedMethodName = state.methods.find((m) => m.id === a.method || m.name === a.method)?.name ?? targetMethod?.name ?? a.method;
  const resolvedPersonName = state.people?.find((p) => p.id === a.person || p.name === a.person)?.name ?? a.person;
  const name = batch
    ? t('wallet.card.subs', { count: batch.count ?? 0 })
    : String(
        (byPlugin ? part.preview.title : filePreviewTitle) ??
          a.name ??
          sub?.name ??
          (a.set as { name?: string } | undefined)?.name ??
          resolvedMethodName ??
          resolvedPersonName ??
          a.category ??
          t(`mcp.tool.${part.tool}`),
      );
  const sib = props.siblings.find((x) => x.tool === 'create_subscription' && x.args.id && x.args.id === sub?.id)?.args;
  const sibling = sib ? { icon: sib.icon ? String(sib.icon) : undefined, url: sib.url ? String(sib.url) : undefined } : undefined;
  const previewAfter = (part.preview as { after?: Partial<Subscription> }).after;
  const icon: Pick<Subscription, 'name' | 'icon' | 'url' | 'category'> = {
    name,
    // 同一轮先建的订阅还没保存时，从那张新建草稿里取图标和链接；目录自动匹配或 from_perk 继承的图标从预览 after 取
    icon: a.icon ? String(a.icon) : (state.subscriptions.find((s) => s.id === sub?.id)?.icon ?? previewAfter?.icon ?? sibling?.icon),
    url: a.url ? String(a.url) : (state.subscriptions.find((s) => s.id === sub?.id)?.url ?? previewAfter?.url ?? sibling?.url),
    category: String(a.category ?? sub?.category ?? previewAfter?.category ?? ''),
  };
  const cyc = a.cycle as { unit: Subscription['cycle']['unit']; every?: number } | undefined;
  const bundle = a.bundle as
    | {
        parent?: string;
        follow?: boolean;
        from_perk?: string;
        end?: string;
        after?: { price: number; currency?: string; cycle?: Subscription['cycle'] };
      }
    | undefined;
  const perks = create ? resolvePreviewPerks(a.perks, part.preview as Record<string, unknown>) : [];
  // 新建草稿的价格与币种：参数缺失时取预览里的值，仍缺就显示「—」
  const draft: { amount?: number; currency?: string } = create ? draftMoney(a, part.preview) : {};
  const freeBundle = create && !!bundle && !(Number(draft.amount) > 0);
  const bundleParent = bundle ? state.subscriptions.find((s) => s.id === bundle.parent || s.name === bundle.parent) : undefined;
  const bundleParentName = bundle
    ? (bundleParent?.name ??
      props.siblings.find((x) => x.tool === 'create_subscription' && x.args.id === bundle.parent)?.args.name ??
      (part.preview.subscription as { bundle?: { parent_name?: string | null } } | undefined)?.bundle?.parent_name ??
      bundle.parent)
    : undefined;
  const fromPerkRef = bundle?.from_perk ? String(bundle.from_perk) : undefined;
  const matchedFromPerk = fromPerkRef
    ? bundleParent?.perks?.find((p) => p.id === fromPerkRef || p.name.trim().toLowerCase() === fromPerkRef.trim().toLowerCase())
    : undefined;
  const history = create && Array.isArray(a.payments) ? (a.payments as Array<{ amount: number }>) : [];
  const historySum = history.reduce((x, p) => x + Number(p?.amount), 0);
  const historyTotal = Number.isFinite(historySum) ? historySum : null;
  // method=null 或免费附赠省略 method 时不绑定支付方式，卡片上不显示默认卡
  const method =
    state.methods.find((m) => m.id === a.method || m.name === a.method) ??
    (create && a.method !== null && !freeBundle ? state.methods.find((m) => m.id === state.settings.defaultMethodId) : undefined);
  const done = part.state === 'applied';
  const destructive =
    part.tool === 'delete_subscription' ||
    part.tool === 'delete_payment' ||
    (part.tool === 'record_transfer' && !!a.delete) ||
    (part.tool === 'record_resale' && !!a.delete_id) ||
    (part.tool === 'set_meters' && Array.isArray(a.remove) && a.remove.length > 0) ||
    (part.tool === 'add_readings' && Array.isArray(a.delete) && a.delete.length > 0) ||
    part.tool === 'remove_share_member' ||
    a.action === 'delete' ||
    a.action === 'remove' ||
    a.top_up_action === 'delete' ||
    (part.tool === 'set_share' && a.role === 'none');
  // 没识别出来、用了默认值的字段：提醒用户核对
  const missing = create
    ? [
        !a.start && t('assistant.card.start'),
        a.method === undefined && !freeBundle && t('detail.field.method'),
        !a.category && t('detail.field.category'),
      ].filter((x): x is string => !!x)
    : [];
  const gone = part.state === 'dismissed' || part.state === 'superseded';
  const rows: Array<[string, ReactNode]> = create
    ? [
        ...(bundle && bundleParentName
          ? [
              [
                t('assistant.f.bundle'),
                `${String(bundleParentName)} (${t(bundle.follow === false ? 'detail.bundle.modeIndependent' : 'detail.bundle.modeFollow')})`,
              ] as [string, ReactNode],
            ]
          : []),
        ...(fromPerkRef
          ? [[t('detail.perk.activate'), matchedFromPerk ? <PerkPreviewList key="fp" items={[matchedFromPerk]} /> : fromPerkRef] as [string, ReactNode]]
          : []),
        ...(bundle?.end ? [[t('editor.bundle.end'), proposalDay(bundle.end)] as [string, ReactNode]] : []),
        ...(bundle?.after
          ? [
              [
                t('editor.bundle.afterFull'),
                `${money(Number(bundle.after.price), String(bundle.after.currency ?? draft.currency ?? state.settings.baseCurrency))}${
                  bundle.after.cycle ? ` / ${cycleLabel({ unit: bundle.after.cycle.unit, every: Number(bundle.after.cycle.every ?? 1) })}` : ''
                }`,
              ] as [string, ReactNode],
            ]
          : []),
        ...(perks.length ? [[t('detail.perk.titleShort'), <PerkPreviewList key="pk" items={perks} />] as [string, ReactNode]] : []),
        [t('assistant.card.start'), proposalDay(a.start) ?? t('assistant.card.today')],
        ...(a.end ? [[t('assistant.f.end'), proposalDay(a.end)] as [string, ReactNode]] : []),
        ...(a.renewal === 'manual' ? [[t('editor.field.renewal'), t('editor.renewal.manual')] as [string, ReactNode]] : []),
        ...(typeof a.remind_days === 'number'
          ? [
              [t('editor.more.remind'), a.remind_days === 0 ? t('editor.remind.sameDay') : t('editor.remind.before', { count: a.remind_days })] as [
                string,
                ReactNode,
              ],
            ]
          : []),
        ...(a.next_due
          ? [[t(a.renewal === 'manual' ? 'editor.field.manualDue' : 'assistant.f.next_due'), proposalDay(a.next_due)] as [string, ReactNode]]
          : []),
        ...(a.region ? [[t('detail.field.region'), String(a.region).toUpperCase()] as [string, ReactNode]] : []),
        ...(a.status === 'trial' && a.trial_end ? [[t('detail.field.trialEnd'), proposalDay(a.trial_end)] as [string, ReactNode]] : []),
        ...(!freeBundle || method ? [[t('detail.field.method'), <PayBadge key="m" m={method} methods={state.methods} />] as [string, ReactNode]] : []),
        ...(history.length
          ? [
              [
                t('assistant.card.history'),
                [
                  t('assistant.card.historyCount', { count: history.length }),
                  historyTotal != null && draft.currency ? flow(-historyTotal, draft.currency) : '—',
                ].join('\n'),
              ] as [string, ReactNode],
            ]
          : []),
        ...summaryRows(part.tool, a, state, draft.currency, part.preview as Record<string, unknown>),
      ]
    : summaryRows(part.tool, a, state, subCcy, part.preview as Record<string, unknown>);
  return (
    <div className={`as-card ${part.state}`} style={{ '--tint': byPlugin ? 'transparent' : catColor(icon.category) } as Record<string, string>}>
      <div className="as-card-tag">
        <ReceiptText size={12} />{' '}
        {create
          ? t('assistant.card.draft')
          : byPlugin && part.preview.plugin
            ? t('plugins.card.source', { name: part.preview.plugin })
            : t(`mcp.tool.${part.tool}`)}
      </div>
      <div className="as-card-head row">
        {fileMeta ? (
          <button
            type="button"
            className="as-card-file-thumb"
            onClick={() => props.onOpenFile?.(fileMeta.id)}
            title={t('assistant.widget.previewFile')}
            aria-label={t('assistant.widget.previewFile')}
          >
            <FileThumb f={fileMeta} />
          </button>
        ) : targetMethod ? (
          <MethodMark m={targetMethod} size={44} />
        ) : (
          // 插件操作不是某一条订阅：不拿字母图标冒充
          !byPlugin && !batch && <SubIcon sub={icon} size={44} />
        )}
        <div className="as-card-id">
          <b className="text-ellipsis">{name}</b>
          {fileMeta ? (
            <span>{copyParts(`${FILE_EXT[fileMeta.mime].toUpperCase()}\n${sizeLabel(fileMeta.size)}`)}</span>
          ) : create && cyc ? (
            <span>
              {freeBundle
                ? t('list.badge.included')
                : a.points_price != null && method?.points
                  ? `${a.points_price} ${method.points.unit}${draft.amount != null && draft.currency ? ` (${money(draft.amount, draft.currency)})` : ''}`
                  : draft.amount != null && draft.currency
                    ? money(draft.amount, draft.currency)
                    : '—'}{' '}
              {cycleLabel({ unit: cyc.unit, every: Number(cyc.every ?? 1) })}
              {copyParts(a.category ? `\n${String(a.category)}` : '')}
            </span>
          ) : (
            sub && <span>{copyParts([subPrice != null && subCcy ? money(subPrice, subCcy) : '', sub.cycle].filter(Boolean).join('\n'))}</span>
          )}
        </div>
      </div>
      <dl className="as-card-rows">
        {rows.map(([k, v], i) => (
          <Fragment key={`${k}-${i}`}>
            <dt>{k}</dt>
            <dd>{copyParts(v)}</dd>
          </Fragment>
        ))}
      </dl>
      {byPlugin && !!part.preview.steps?.length && (
        <div className="as-card-steps">
          {mergeShareSteps(part.preview.steps).map((step, i) => (
            <Group key={i}>
              <StepRows step={step} ledger={state} />
            </Group>
          ))}
        </div>
      )}
      {!!part.preview.kept_members?.length && (
        <div className="as-card-steps">
          {part.preview.kept_members.map((k) => (
            <Group key={k.subscription}>
              <Cell label={t('plugins.proposal.target')}>{k.subscription}</Cell>
              <Cell label={k.member}>
                {money(k.fee, k.currency)} / {cycleLabel({ unit: 'month', every: k.months })}
              </Cell>
            </Group>
          ))}
        </div>
      )}
      {part.preview.created_people?.map((person) => (
        <div key={person} className="as-card-next">
          {t('mcp.label.createPerson', { name: person })}
        </div>
      ))}
      {part.preview.created_category && <div className="as-card-next">{t('mcp.label.createCategory', { name: part.preview.created_category.name })}</div>}
      {part.preview.created_person && <div className="as-card-next">{t('mcp.label.createPerson', { name: part.preview.created_person.name })}</div>}
      {(batch?.items?.some((item) => item.affects_history) ||
        (part.tool === 'update_subscription' && !!(part.preview as { affects_history?: boolean }).affects_history)) && (
        <div className="as-card-next as-method-history">
          <Clock size={14} aria-hidden="true" /> {t('mcp.label.methodHistory')}
        </div>
      )}
      {batch?.items && (
        <details className="as-tool-detail">
          <summary>{t('assistant.card.changes')}</summary>
          <div className="as-batch-list">
            {batch.items.map((item, i) => (
              <div key={i}>
                <strong>
                  {item.affects_history && <Clock size={14} aria-label={t('mcp.label.methodHistory')} />}{' '}
                  {[item.name, item.account, proposalDay(item.phase)].filter(Boolean).join(' / ')}
                </strong>
                {Object.keys(item.after).map((k) => {
                  const format = (v: unknown) =>
                    k === 'method'
                      ? (state.methods.find((m) => m.id === v)?.name ?? t('mcp.label.unassigned'))
                      : Array.isArray(v)
                        ? v.join(', ') || '—'
                        : String(v ?? '—');
                  return (
                    <div key={k}>
                      {t(`assistant.f.${k}`)} {format(item.before[k])} → {format(item.after[k])}
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
        </details>
      )}
      {part.preview.after !== undefined && !batch && (
        <details className="as-tool-detail">
          <summary>{t('assistant.card.changes')}</summary>
          <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: 260, overflow: 'auto', fontSize: 'var(--fs-1)' }}>
            {JSON.stringify({ before: part.preview.before, after: part.preview.after, references: part.preview.references }, null, 2)}
          </pre>
        </details>
      )}
      {create && part.preview.next_charges && part.preview.next_charges.length > 0 && (
        <div className="as-card-next">
          <small>{t('assistant.card.next')}</small>
          <div>
            {part.preview.next_charges.map((c) => (
              <span key={c.date}>
                {numericDate(c.date)} <span className="copy-gap" aria-hidden="true" /> {flow(-c.amount, c.currency)}
              </span>
            ))}
          </div>
        </div>
      )}
      {create && part.state === 'pending' && (missing.length > 0 || part.filled?.length) ? (
        <div className="as-card-note">
          {missing.length > 0 && (
            <span className="warn">
              <CircleAlert size={13} /> {t('assistant.card.missing', { fields: missing.join(t('assistant.card.sep')) })}
            </span>
          )}
          {part.filled?.length ? <span>{t('assistant.card.filled')}</span> : null}
        </div>
      ) : null}
      {(part.state === 'error' || part.state === 'unverified') && part.error && (
        <div className="as-card-err icon-text">
          <CircleAlert size={14} /> {part.error}
        </div>
      )}
      <div className="as-card-foot">
        {done || part.state === 'unverified' ? (
          <>
            <span className={`${done ? 'as-ok' : 'as-muted'} icon-text`}>
              {done ? <Check size={15} /> : <CircleAlert size={15} />}{' '}
              {done ? (create ? t('assistant.card.added') : t('assistant.card.done')) : t('assistant.card.unverified')}
            </span>
            {part.subId && (
              <button className="btn" onClick={() => props.onOpen(part.subId!)}>
                {t('assistant.card.view')}
              </button>
            )}
            {fileMeta && props.onOpenFile && (
              <button className="btn" onClick={() => props.onOpenFile?.(fileMeta.id)}>
                <Eye size={14} /> {t('assistant.widget.previewFile')}
              </button>
            )}
          </>
        ) : gone ? (
          <span className="as-muted icon-text">
            <CircleX size={15} /> {t(part.state === 'superseded' ? 'assistant.card.superseded' : 'assistant.card.dismissed')}
          </span>
        ) : (
          <>
            <button className="btn plain" onClick={props.onDismiss} disabled={props.disabled || part.state === 'applying'}>
              {t('assistant.card.dismiss')}
            </button>
            {fileMeta && props.onOpenFile && (
              <button className="btn" onClick={() => props.onOpenFile?.(fileMeta.id)} disabled={part.state === 'applying'}>
                <Eye size={14} /> {t('assistant.widget.previewFile')}
              </button>
            )}
            {/* The editor saves a single new subscription. A parent perk or a
                new category must commit together with it via the reviewed tool. */}
            {create && !fromPerkRef && !part.preview.created_category && previewAfter?.id && (
              <button className="btn" onClick={props.onEdit} disabled={props.disabled || part.state === 'applying'}>
                <Pencil size={14} /> {t('assistant.card.edit')}
              </button>
            )}
            <button
              className={`btn ${destructive ? 'danger-solid' : 'primary'}`}
              onClick={props.onApply}
              disabled={props.disabled || part.state === 'applying'}
            >
              {part.state === 'applying' ? <Loader2 size={14} className="spin" /> : <Check size={14} />}
              {create ? t('assistant.card.add') : t('assistant.card.confirm')}
            </button>
          </>
        )}
      </div>
    </div>
  );
}
