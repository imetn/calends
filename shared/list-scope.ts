import { methodForFilter, missingMethodPhases } from './payment-methods.ts';
import { currentPhase, effectiveStatus } from './billing.ts';
import { bundleSource, bundleView } from './bundle.ts';
import { paymentRouteAt, routeHops } from './payment-chain.ts';
import type { AppState, Subscription } from './types.ts';

/** Status facet of the subscription list; `live` folds `active` and `ending` like the overview and public counts. */
export type ListStatus = 'live' | 'upcoming' | 'trial' | 'paused' | 'ended' | 'terminated' | 'lifetime' | 'all';
export const LIST_STATUSES: readonly ListStatus[] = ['all', 'live', 'upcoming', 'trial', 'paused', 'lifetime', 'ended', 'terminated'];

/**
 * One list selection. The web list sets status, category, method and words; MCP may also narrow by
 * tag, region and explicit subscription ids. Every set field must match.
 */
export interface ListScope {
  status?: ListStatus;
  /** Stored category name. */
  category?: string;
  /** Current-phase payment method id; `none` = unassigned. */
  method?: string;
  needsPaymentMethod?: boolean;
  /** Lower-case search words; each must match the haystack. */
  words?: readonly string[];
  tag?: string;
  /** ISO region of the current phase. */
  region?: string;
  ids?: ReadonlySet<string>;
}

export type ListFacet = 'status' | 'cat' | 'pay';
export type WordMatch = (word: string, haystack: string) => boolean;

export const listStatus = (s: Subscription, today: string): ListStatus => {
  const st = effectiveStatus(s, today);
  return st === 'active' || st === 'ending' ? 'live' : (st as ListStatus);
};
export const listMethod = (s: Subscription, today: string, methods: AppState['methods']) =>
  methodForFilter(paymentRouteAt(currentPhase(s, today), today).methodId, methods);

/** 当前阶段绑定的底层资金卡（若未绑定或已被删返回 undefined） */
export const listFundingMethod = (s: Subscription, today: string, methods: AppState['methods']) => {
  const id = paymentRouteAt(currentPhase(s, today), today).fundingMethodId;
  return id && methods.some((m) => m.id === id) ? id : undefined;
};

/**
 * 一条订阅在支付方式筛选里归到哪几项：整条路径上的每个账户，途经的余额再加上它所属的钱包；入口缺失时归「未指定」。
 * 选项旁的数字和筛选结果都用它，钱包的数不会比里面的余额还少。
 */
export function listMethodKeys(s: Subscription, today: string, methods: AppState['methods']): Set<string> {
  const keys = new Set(listMethod(s, today, methods) === 'none' ? ['none'] : []);
  for (const id of routeHops(paymentRouteAt(currentPhase(s, today), today))) {
    const m = methods.find((x) => x.id === id);
    if (!m) continue;
    keys.add(id);
    if (m.parentId) keys.add(m.parentId);
  }
  return keys;
}

/** 按支付方式筛选：路径上任何一站是它都算 */
export function listMatchesMethod(s: Subscription, today: string, method: string, methods: AppState['methods']): boolean {
  return listMethodKeys(s, today, methods).has(method);
}
export const listWords = (q: string | undefined) => (q ?? '').trim().toLowerCase().split(/\s+/).filter(Boolean);

/** Searchable text: name, category, tags, notes, region, URL, all payment route hops (entry, via, funding) + parent wallet names/last4, and linked parent name. */
export function listHaystack(state: Pick<AppState, 'methods'> & Partial<Pick<AppState, 'subscriptions'>>, s: Subscription, today: string): string {
  const route = paymentRouteAt(currentPhase(s, today), today);
  const hopObjs = routeHops(route)
    .map((id) => state.methods.find((m) => m.id === id))
    .filter((m): m is AppState['methods'][number] => !!m);
  const parentObjs = hopObjs
    .map((m) => (m.parentId ? state.methods.find((x) => x.id === m.parentId) : undefined))
    .filter((m): m is AppState['methods'][number] => !!m);
  const parent = state.subscriptions ? bundleSource(s, state.subscriptions, today)?.parent.name : undefined;
  const perks = (s.perks ?? []).flatMap((p) => [p.name, p.note]);
  return [
    s.name,
    s.category,
    ...s.tags,
    s.notes,
    s.region,
    s.url,
    ...hopObjs.flatMap((m) => [m.name, m.last4]),
    ...parentObjs.map((m) => m.name),
    parent,
    ...perks,
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
}

const literal: WordMatch = (word, text) => text.includes(word);

/** The list predicate; proxy payments never belong to the list. `skip` omits one facet for its option counts. */
export function inListScope(
  state: Pick<AppState, 'methods'> & Partial<Pick<AppState, 'subscriptions'>>,
  s: Subscription,
  today: string,
  scope: ListScope,
  skip?: ListFacet,
  match: WordMatch = literal,
): boolean {
  if (s.proxy) return false;
  if (scope.ids && !scope.ids.has(s.id)) return false;
  const view = state.subscriptions ? bundleView(s, state.subscriptions) : s;
  if (scope.words?.length) {
    const text = listHaystack(state, s, today);
    if (!scope.words.every((w) => match(w, text))) return false;
  }
  if (skip !== 'status' && scope.status && scope.status !== 'all' && listStatus(view, today) !== scope.status) return false;
  if (skip !== 'cat' && scope.category != null && s.category !== scope.category) return false;
  if (skip !== 'pay' && scope.method != null && !listMatchesMethod(view, today, scope.method, state.methods)) return false;
  if (scope.needsPaymentMethod != null && missingMethodPhases(view, today, state.methods).length > 0 !== scope.needsPaymentMethod) return false;
  if (scope.tag != null && !s.tags.some((x) => x.toLowerCase() === scope.tag!.toLowerCase())) return false;
  if (scope.region != null && (currentPhase(view, today).region ?? '').toUpperCase() !== scope.region.toUpperCase()) return false;
  return true;
}

/** Subscriptions the list shows for this selection, in ledger order. */
export const listScope = (state: AppState, today: string, scope: ListScope, match?: WordMatch) =>
  state.subscriptions.filter((s) => inListScope(state, s, today, scope, undefined, match));
