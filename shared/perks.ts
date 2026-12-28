import { V1_BASELINE_FIELDS } from './sync-projection.ts';
// 附带权益（Perk）与转卖回血（Resale）：纯领域规则、状态判定、归属解析、校验与两阶段关联子卡构造。
// 浏览器与 Worker 共用，不依赖任何宿主 API。
import { amountTotal, type FxTotal } from './fx-total.ts';
import { addDays, CURRENCY_CODE, effectiveStatus, isStopped, phaseSubs, validDay } from './billing.ts';
import { hasAnyBundleLink, isFreeBundlePhase, validBundleParent } from './bundle.ts';
import { convertOn } from './fx.ts';
import { t } from './i18n.ts';
import { iconInput } from './icon.ts';
import type { AppState, Cycle, Perk, Phase, Resale, Subscription } from './types.ts';

export type PerkStatus = 'ended' | 'expired' | 'paused' | 'used' | 'active';

/** 订阅上的附带权益列表（保持存储顺序） */
export const perksOf = (s: Pick<Subscription, 'perks'>): Perk[] => s.perks ?? [];

/** 按日期排好的转卖记录（同一天保持存储顺序） */
export function resalesOf(s: Pick<Subscription, 'resales'>): Resale[] {
  return (s.resales ?? [])
    .map((r, i) => ({ r, i }))
    .sort((a, b) => a.r.date.localeCompare(b.r.date) || a.i - b.i)
    .map((x) => x.r);
}

/**
 * 权益展示状态优先级（写死）：
 * 1. 主订阅已停止/已结束 → ended（哪怕 until 在未来也不算生效）
 * 2. today > until → expired
 * 3. 主订阅已暂停 → paused
 * 4. perk.used === true → used（一次性消耗或已开通关联订阅）
 * 5. 其余 → active
 */
export function perkStatus(parent: Subscription, perk: Perk, today: string): PerkStatus {
  const st = effectiveStatus(parent, today);
  if (isStopped(st)) return 'ended';
  if (perk.until && today > perk.until) return 'expired';
  if (st === 'paused') return 'paused';
  if (perk.used) return 'used';
  return 'active';
}

/** 转卖当天汇率折算为 to；历史缺失时回落当前汇率，仍缺返回 NaN（绝不当作 0） */
export function resaleValue(state: AppState, r: Pick<Resale, 'amount' | 'currency' | 'date'>, to = state.settings.baseCurrency): number {
  return convertOn(r.amount, r.currency, to, r.date, state.fxHistory, state.fx);
}

export interface ResaleRow {
  sub: Subscription;
  date: string;
  /** 本位币，转卖收入为负成本（现金流入）；缺汇率为 NaN */
  amount: number;
  resale: Resale;
  partial: FxTotal;
}

/** [from, to] 内的转卖实收现金（不含今天之后），负值表示冲减支出 */
export function resaleRows(state: AppState, from: string, to: string, today: string): ResaleRow[] {
  const end = to < today ? to : today;
  return state.subscriptions
    .filter((s) => !s.proxy)
    .flatMap((sub) =>
      resalesOf(sub)
        .filter((r) => r.date >= from && r.date <= end)
        .map((resale) => {
          const v = resaleValue(state, resale);
          return {
            sub,
            date: resale.date,
            amount: -v,
            resale,
            partial: amountTotal(-resale.amount, resale.currency, -v),
          };
        }),
    )
    .sort((a, b) => a.date.localeCompare(b.date) || a.sub.id.localeCompare(b.sub.id) || a.resale.id.localeCompare(b.resale.id));
}

/** 反查所有非代付订阅中指向某子订阅（subId === childId）的转卖记录（只读展示，避免重复计账） */
export function resalesForChild(childId: string, subs: readonly Subscription[]): Array<{ owner: Subscription; resale: Resale }> {
  const out: Array<{ owner: Subscription; resale: Resale }> = [];
  for (const s of subs) {
    if (s.proxy) continue;
    for (const r of resalesOf(s)) if (r.subId === childId) out.push({ owner: s, resale: r });
  }
  return out;
}

/** 某条附带权益关联的转卖记录 */
export const resalesForPerk = (s: Pick<Subscription, 'resales'>, perkId: string): Resale[] => resalesOf(s).filter((r) => r.perkId === perkId);

/** 整本账是否存在任意附带权益或关联订阅（用于「订阅」页条件显示第 4 格「权益」） */
export function hasPerksOrBundles(subs: readonly Subscription[]): boolean {
  return subs.some((s) => !s.proxy && ((s.perks?.length ?? 0) > 0 || hasAnyBundleLink(s)));
}

export type ResaleOwnerResolution =
  | { kind: 'parent'; owner: Subscription; phase: Subscription; crossPhase: boolean }
  | { kind: 'self'; owner: Subscription; phase: Subscription; crossPhase: boolean }
  | {
      kind: 'ambiguous';
      reason: 'parallel' | 'no-phase' | 'missing-parent';
      candidates: Subscription[];
      suggested?: Subscription;
    };

/** 找出订阅在 day 当天覆盖的所有阶段（含并行重叠阶段） */
function coveringPhases(sub: Subscription, day: string): Subscription[] {
  return phaseSubs(sub).filter((p) => p.start <= day && (!p.end || p.end >= day) && (!p.stop || p.stop.date > day));
}

/** 某个阶段对应的目标归属订阅（免费附赠阶段归有效父订阅，其余归自身） */
function ownerForPhase(child: Subscription, phase: Subscription, subs: readonly Subscription[]): { owner?: Subscription; missingParent?: boolean } {
  if (isFreeBundlePhase(phase) && phase.bundle?.parentId) {
    const parent = validBundleParent(child.id, phase.bundle.parentId, subs);
    return parent ? { owner: parent } : { missingParent: true };
  }
  return { owner: child };
}

/**
 * 在子订阅（或普通订阅）入口录入转卖时，判定应落账的归属订阅：
 * - 收款日 date 只决定现金月份与汇率；归属由权益所属日 refDay = forDate ?? date 所处阶段决定。
 * - 当出现并行阶段归属冲突、该日无覆盖阶段、父订阅缺失、或 forDate 与 date 落在不同归属时，返回 ambiguous 或标记 crossPhase，禁止静默猜测。
 */
export function resolveResaleOwner(sub: Subscription, subs: readonly Subscription[], date: string, forDate?: string): ResaleOwnerResolution {
  const refDay = forDate || date;
  const refPhases = coveringPhases(sub, refDay);

  // 收集该订阅历史/当前可能涉及的候选归属（自身 + 所有有效关联父订阅）
  const candidateMap = new Map<string, Subscription>();
  candidateMap.set(sub.id, sub);
  for (const p of phaseSubs(sub)) {
    if (p.bundle?.parentId) {
      const parent = validBundleParent(sub.id, p.bundle.parentId, subs);
      if (parent) candidateMap.set(parent.id, parent);
    }
  }
  const allCandidates = [...candidateMap.values()];

  if (!refPhases.length) {
    return { kind: 'ambiguous', reason: 'no-phase', candidates: allCandidates };
  }

  const resolvedOwners = new Map<string, { owner: Subscription; phase: Subscription }>();
  for (const p of refPhases) {
    const r = ownerForPhase(sub, p, subs);
    if (r.missingParent) {
      return { kind: 'ambiguous', reason: 'missing-parent', candidates: allCandidates };
    }
    if (r.owner) resolvedOwners.set(r.owner.id, { owner: r.owner, phase: p });
  }

  if (resolvedOwners.size !== 1) {
    return { kind: 'ambiguous', reason: 'parallel', candidates: [...resolvedOwners.values()].map((x) => x.owner) };
  }

  const [{ owner, phase }] = [...resolvedOwners.values()];

  // 若用户未显式提供 forDate，检查历史是否曾在更早阶段挂过其他父订阅（仅当收款日与所属日不同阶段时检查 crossPhase）
  let crossPhase = false;
  if (forDate && forDate !== date) {
    const datePhases = coveringPhases(sub, date);
    const dateOwnerIds = new Set(datePhases.map((p) => ownerForPhase(sub, p, subs).owner?.id).filter(Boolean));
    if (dateOwnerIds.size !== 1 || !dateOwnerIds.has(owner.id)) crossPhase = true;
  }

  return owner.id === sub.id ? { kind: 'self', owner, phase, crossPhase } : { kind: 'parent', owner, phase, crossPhase };
}

function validCycleShape(c: unknown): c is Cycle {
  if (!c || typeof c !== 'object' || Array.isArray(c)) return false;
  const { unit, every } = c as Cycle;
  return ['day', 'week', 'month', 'year', 'lifetime'].includes(unit) && Number.isInteger(every) && every >= 1;
}

/** 附带权益校验（进入 subError） */
export function perkError(s: Pick<Subscription, 'perks' | 'proxy'>): string | undefined {
  if (s.perks == null) return undefined;
  if (!Array.isArray(s.perks)) return t('core.subError.perk');
  if (s.proxy && s.perks.length > 0) return t('core.subError.perkProxy');
  const ids = new Set<string>();
  for (const p of s.perks) {
    if (!p || typeof p !== 'object' || Array.isArray(p)) return t('core.subError.perk');
    if (typeof p.id !== 'string' || !p.id.trim() || ids.has(p.id)) return t('core.subError.perk');
    ids.add(p.id);
    if (typeof p.name !== 'string' || !p.name.trim()) return t('core.subError.perk');
    if (p.icon != null) {
      if (typeof p.icon !== 'string') return t('core.subError.perk');
      try {
        iconInput(p.icon);
      } catch {
        return t('core.subError.perk');
      }
    }
    if (p.from != null && (typeof p.from !== 'string' || !validDay(p.from))) return t('core.subError.perk');
    if (p.until != null && (typeof p.until !== 'string' || !validDay(p.until))) return t('core.subError.perk');
    if (p.from && p.until && p.from > p.until) return t('core.subError.perk');
    if (p.cycle != null && !validCycleShape(p.cycle)) return t('core.subError.perk');
    if (p.used != null && typeof p.used !== 'boolean') return t('core.subError.perk');
    if (p.linkedSubId != null && typeof p.linkedSubId !== 'string') return t('core.subError.perk');
    if (p.note != null && typeof p.note !== 'string') return t('core.subError.perk');
  }
  return undefined;
}

/** 转卖收入校验（进入 subError）：唯一 id、合法日期、有限正数、三位币种、非空 item、perkId 与 subId 互斥、代付禁止 */
export function resaleError(s: Pick<Subscription, 'resales' | 'proxy'>): string | undefined {
  if (s.resales == null) return undefined;
  if (!Array.isArray(s.resales)) return t('core.subError.resale');
  if (s.proxy && s.resales.length > 0) return t('core.subError.resaleProxy');
  const ids = new Set<string>();
  for (const r of s.resales) {
    if (!r || typeof r !== 'object' || Array.isArray(r)) return t('core.subError.resale');
    if (typeof r.id !== 'string' || !r.id.trim() || ids.has(r.id)) return t('core.subError.resale');
    ids.add(r.id);
    if (typeof r.date !== 'string' || !validDay(r.date)) return t('core.subError.resale');
    if (r.forDate != null && (typeof r.forDate !== 'string' || !validDay(r.forDate))) return t('core.subError.resale');
    if (typeof r.amount !== 'number' || !Number.isFinite(r.amount) || r.amount <= 0) return t('core.subError.resale');
    if (typeof r.currency !== 'string' || !CURRENCY_CODE.test(r.currency)) return t('core.subError.resale');
    if (typeof r.item !== 'string' || !r.item.trim()) return t('core.subError.resale');
    if (r.perkId != null && (typeof r.perkId !== 'string' || !r.perkId.trim())) return t('core.subError.resale');
    if (r.subId != null && (typeof r.subId !== 'string' || !r.subId.trim())) return t('core.subError.resale');
    if (r.perkId && r.subId) return t('core.subError.resale');
    if (r.note != null && typeof r.note !== 'string') return t('core.subError.resale');
  }
  return undefined;
}

/** 新写入校验：本次新引入的 resale.perkId 必须存在于本订阅 perks 中（已保存的旧引用在删除权益后放行） */
export function newResaleRefError(previous: Subscription | undefined, next: Subscription): string | undefined {
  if (!next.resales?.length) return undefined;
  const oldPerkIds = new Set((previous?.resales ?? []).map((r) => r.perkId).filter((x): x is string => !!x));
  const curPerkIds = new Set((next.perks ?? []).map((p) => p.id));
  for (const r of next.resales) {
    if (r.perkId && !oldPerkIds.has(r.perkId) && !curPerkIds.has(r.perkId)) return t('core.subError.resale');
  }
  return undefined;
}

function retainExtensions<T extends object>(entity: 'Perk' | 'Cycle' | 'Resale', input: T, cleaned: T): T {
  for (const [key, value] of Object.entries(input)) {
    if (!V1_BASELINE_FIELDS[entity].includes(key)) Object.defineProperty(cleaned, key, { value, enumerable: true, writable: true, configurable: true });
  }
  return cleaned;
}

/** 写入归一化：去掉空备注与空数组 */
export function cleanPerks(list: Perk[] | undefined): Perk[] | undefined {
  const out = (list ?? []).map((p): Perk =>
    retainExtensions('Perk', p, {
      id: p.id.trim(),
      name: p.name.trim(),
      ...(p.icon?.trim() ? { icon: p.icon.trim() } : {}),
      ...(p.from ? { from: p.from } : {}),
      ...(p.until ? { until: p.until } : {}),
      ...(p.cycle ? { cycle: retainExtensions('Cycle', p.cycle, { unit: p.cycle.unit, every: p.cycle.every }) } : {}),
      ...(p.used ? { used: true } : {}),
      ...(p.linkedSubId?.trim() ? { linkedSubId: p.linkedSubId.trim() } : {}),
      ...(p.note?.trim() ? { note: p.note.trim() } : {}),
    }),
  );
  return out.length ? out : undefined;
}

/** 写入归一化：币种大写、去空白、去掉空数组 */
export function cleanResales(list: Resale[] | undefined): Resale[] | undefined {
  const out = (list ?? []).map((r): Resale =>
    retainExtensions('Resale', r, {
      id: r.id.trim(),
      date: r.date,
      ...(r.forDate && r.forDate !== r.date ? { forDate: r.forDate } : {}),
      amount: r.amount,
      currency: r.currency.toUpperCase(),
      item: r.item.trim(),
      ...(r.perkId?.trim() ? { perkId: r.perkId.trim() } : {}),
      ...(r.subId?.trim() ? { subId: r.subId.trim() } : {}),
      ...(r.note?.trim() ? { note: r.note.trim() } : {}),
    }),
  );
  return out.length ? out : undefined;
}

export interface TwoPhaseLinkedInput {
  id: string;
  name: string;
  icon?: string;
  url?: string;
  category: string;
  price: number;
  currency: string;
  cycle: Cycle;
  start: string;
  follow: boolean;
  /** 仅 follow === false 时有效：优惠/赠送期截止日（含） */
  end?: string;
  /** 仅 follow === false 且提供 end 时有效：到期次日自动转为独立全价阶段 */
  after?: {
    price: number;
    currency?: string;
    cycle?: Cycle;
    methodId?: string;
  };
  methodId?: string;
}

/**
 * 构造新建的关联子订阅（支持单阶段带可选 end，或「优惠/免费关联阶段 → 到期次日独立全价阶段」两阶段）。
 * 两阶段模式下直接构造标准 phases，顶层严格镜像最后一段（全价、无 end、无 bundle），保留最早 start，不复制父卡 nextDue。
 */
export function buildLinkedSubRecord(item: TwoPhaseLinkedInput, parent: Subscription, parentPhase: Subscription): Subscription {
  const free = !(item.price > 0);
  const promoCycle: Cycle = item.follow && free ? { ...parentPhase.cycle } : { ...item.cycle };
  const promoMethod = !free ? (item.methodId ?? parentPhase.methodId) : undefined;
  const end = !item.follow && item.end ? item.end : undefined;

  if (end && item.after) {
    const p1: Phase = {
      start: item.start,
      end,
      price: item.price,
      currency: item.currency,
      cycle: promoCycle,
      ...(promoMethod ? { methodId: promoMethod } : {}),
      bundle: { parentId: parent.id, follow: false },
    };
    const p2Start = addDays(end, 1);
    const p2Currency = item.after.currency ?? item.currency;
    const p2Cycle: Cycle = item.after.cycle ? { ...item.after.cycle } : { ...promoCycle };
    const p2Method = item.after.methodId ?? parentPhase.methodId;
    const p2: Phase = {
      start: p2Start,
      price: item.after.price,
      currency: p2Currency,
      cycle: p2Cycle,
      ...(p2Method ? { methodId: p2Method } : {}),
    };
    return {
      id: item.id,
      name: item.name.trim(),
      ...(item.icon ? { icon: item.icon } : {}),
      ...(item.url ? { url: item.url } : {}),
      category: item.category,
      tags: [],
      price: p2.price,
      currency: p2.currency,
      cycle: { ...p2.cycle },
      start: p1.start,
      status: 'active',
      ...(p2.methodId ? { methodId: p2.methodId } : {}),
      phases: [p1, p2],
    };
  }

  return {
    id: item.id,
    name: item.name.trim(),
    ...(item.icon ? { icon: item.icon } : {}),
    ...(item.url ? { url: item.url } : {}),
    category: item.category,
    tags: [],
    price: item.price,
    currency: item.currency,
    cycle: promoCycle,
    start: item.start,
    ...(end ? { end } : {}),
    status: 'active',
    ...(promoMethod ? { methodId: promoMethod } : {}),
    bundle: { parentId: parent.id, ...(item.follow ? {} : { follow: false }) },
  };
}
