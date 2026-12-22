// 插件操作里的合租领域动作（join）：把一个人加进几条订阅的合租。与步骤解释器分开，解释器只负责调用。
// 规则与网页插件一致：没开合租的先开，已在这条订阅上的人沿用原来的约定，绝不改动既有价格与收款。
import type { PluginProjection, PluginShareCollection } from '../../shared/plugin-mask.ts';
import { fitsCurrency, toUnits, unitsToAmount, type SplitPart } from '../../shared/split.ts';
import type { ProposalAction } from './proposals.ts';

export interface JoinInput {
  person: { id?: string; name: string };
  subscriptions: string[];
  amounts: Map<string, number>;
  currency: string;
  billEvery: number;
  seats: unknown;
  /** 用户明确说的总价：沿用原价后合计对不上就停下，不悄悄改 */
  expected?: number;
}
export interface JoinHost {
  data: () => PluginProjection;
  subName: (id: string) => string;
  book: (
    more: Array<{ action: ProposalAction; args: Record<string, unknown> }>,
  ) => Promise<Array<{ action: string; subscriptionId: string; memberId?: string }>>;
}
/** 沿用下来的既有约定：预览里逐条列给用户看 */
export interface KeptMember {
  subscriptionId: string;
  subscription: string;
  member: string;
  fee: number;
  currency: string;
  months: number;
}

const lower = (v: string) => v.trim().toLowerCase();

/** 沿用的人实际付多少：免收按 0；币种或周期不同就没法并进这一份价格 */
function keptFee(c: PluginShareCollection, currency: string, billEvery: number, sub: string): number {
  if (c.status === 'exempt' || c.fee === 0) return 0;
  const cur = c.feeCurrency ?? c.currency;
  if (typeof c.fee === 'number' && cur === currency && c.billEvery === billEvery) {
    // 账本允许存更细的金额：这里取整就会和真实收费对不上
    if (!fitsCurrency(c.fee, currency))
      throw new Error(`${c.name} pays ${c.fee} ${currency} on ${sub}, more decimals than ${currency} allows; change that member's fee first`);
    return unitsToAmount(toUnits(c.fee, currency), currency);
  }
  const now = typeof c.fee === 'number' ? `${c.fee} ${cur} every ${c.billEvery ?? '?'} month(s)` : 'an amount that is not known';
  throw new Error(
    `${c.name} is already on ${sub} and pays ${now}, not in ${currency} every ${billEvery} month(s); leave this subscription out, or change that member first`,
  );
}

export async function joinShares(x: JoinInput, host: JoinHost) {
  const { person: who, currency, billEvery } = x;
  const links: Array<{ subscriptionId: string; memberId: string }> = [];
  const more: Array<{ action: ProposalAction; args: Record<string, unknown> }> = [];
  const kept: KeptMember[] = [];
  const parts: SplitPart[] = [];
  let personId = who.id;
  const data = host.data();
  for (const id of x.subscriptions) {
    const share = data.shares?.find((s) => s.subscriptionId === id);
    const existing =
      share?.role === 'owner'
        ? data.shareCollections?.find(
            (c) => c.subscriptionId === id && c.status !== 'left' && (who.id && c.personId ? c.personId === who.id : lower(c.name) === lower(who.name)),
          )
        : undefined;
    if (existing) {
      const fee = keptFee(existing, currency, billEvery, host.subName(id));
      links.push({ subscriptionId: id, memberId: existing.memberId });
      parts.push({ subscriptionId: id, amount: fee });
      kept.push({ subscriptionId: id, subscription: host.subName(id), member: existing.name, fee, currency, months: billEvery });
      personId ??= existing.personId;
      continue;
    }
    if (share && (share.role !== 'owner' || share.activeMemberCount + 1 >= share.seats)) throw new Error(`${host.subName(id)} has no free seat`);
    const fee = x.amounts.get(id);
    if (fee === undefined) throw new Error(`amount for ${host.subName(id)} is missing`);
    parts.push({ subscriptionId: id, amount: fee });
    if (!share) more.push({ action: 'set_share', args: { subscription: id, role: 'owner', seats: x.seats } });
    more.push({
      action: 'save_share_member',
      args: { subscription: id, ...(personId ? { person: personId } : { name: who.name }), fee, fee_currency: currency, bill_every: billEvery },
    });
  }
  const total = unitsToAmount(
    parts.reduce((n, p) => n + toUnits(p.amount, currency), 0),
    currency,
  );
  if (x.expected !== undefined && toUnits(x.expected, currency) !== toUnits(total, currency)) {
    const now = kept.map((k) => `${k.fee} ${currency} on ${k.subscription}`).join(', ');
    throw new Error(
      `${who.name} would pay ${total} ${currency} in total, not ${x.expected} ${currency}${now ? `, because they already pay ${now}` : ''}; leave the price out and preview again, or change that member first`,
    );
  }
  if (more.length)
    for (const r of await host.book(more))
      if (r.action === 'save_share_member' && r.memberId) links.push({ subscriptionId: r.subscriptionId, memberId: r.memberId });
  // 只给了称呼时账本会记进名册：把那个人的 ID 带回来
  personId ??= host
    .data()
    .shareCollections?.find((c) => c.personId && links.some((l) => l.subscriptionId === c.subscriptionId && l.memberId === c.memberId))?.personId;
  return {
    links,
    parts,
    total,
    kept,
    person: { ...(personId ? { id: personId } : {}), name: who.name, key: personId ? `p:${personId}` : `n:${who.name.toLowerCase()}` },
  };
}
