// 受控改账提案（Proposal）：插件页面只能提出「建议」，宿主用自己的 MCP 写工具 dry_run 算出差异，
// 用户在原生确认卡上逐次确认后，才由宿主把算好的结果真正写入。插件不能提供任何展示文案，只开放六个非破坏性动作。
// 一个提案可以是单步（{ action, args }）或 1 到 8 步的原子组合（{ steps }）：各步按顺序在同一份工作快照上预演，
// 后一步能看到前一步的结果（先开合租再加成员、同批两车加同一个新成员只建一份名册），确认时整批一次写入或全部不写。
// 票据一次性：随机 ID、10 分钟有效、绑定所有涉及订阅的批前 updatedAt 与差异哈希；确认时把「标记已用」与账本写入放进同一个 D1 batch，
// 并发或重复确认最多执行一次。每个插件每小时最多 20 个提案、30 次失败的提案请求（失败也计数，防止反复试探账本）。
// 零泄露：预演看不到代付订阅与只在代付里出现的人；除新建订阅外都要用精确的订阅 ID；工具报的错（可能含订阅、成员、
// 名册里的名字与候选列表）一律换成固定的错误码与不含任何账本文字的说明再交给插件。
import { TOOLS } from '../ai/mcp-tools.ts';
import { confirmationArgs } from '../ai/assistant.ts';
import { allPayments, type Tool, type ToolCtx } from '../ai/tool-kit.ts';
import { cashChargesBetween, memberAboard, memberFeePoint, todayIn } from '../../shared/billing.ts';
import { proxyOnlyPeople } from '../../shared/plugin-mask.ts';
import type { AppState, Person, Phase, ShareMember, Subscription } from '../../shared/types.ts';
import type { Env } from '../env.ts';
import { HttpError } from '../http.ts';
import { RevConflictError, loadState, saveLedgerEdit } from '../store.ts';
import { WriteConflict } from '../write-guard.ts';
import {
  canonicalJson,
  getPluginRev,
  guardFailure,
  guardStmt,
  listPlugins,
  pluginLiveGuardStmt,
  pluginUnavailable,
  sha256Hex,
  type InstalledPlugin,
} from './store.ts';
import { assertNotRevoked, notRevokedGuardStmt } from './github.ts';

/** 开放的动作：都只新增或修改，不删除任何东西 */
export const PROPOSAL_ACTIONS = [
  'create_subscription',
  'update_subscription',
  'record_payment',
  'record_receivable',
  'set_share',
  'save_share_member',
] as const;
export type ProposalAction = (typeof PROPOSAL_ACTIONS)[number];
export const PROPOSAL_TTL_MS = 10 * 60_000;
export const PROPOSAL_RATE_LIMIT = 20;
/** 每个插件每小时最多几次失败的提案请求：失败的请求也写一条已作废的记录计数 */
export const PROPOSAL_FAILURE_LIMIT = 30;
/** 失败记录的动作名：不是真实动作，toolOf 认不出，确认不了 */
const FAILED_ACTION = 'failed';
/** AI 操作的票据与提案同表，动作名不同：不占插件页面的提案限额，也确认不了（worker/plugins/tools.ts） */
export const TOOL_ACTION = 'tool';
export const MAX_PROPOSAL_STEPS = 8;
/** 整份提案请求体的上限（路由按它限长读取） */
export const PROPOSAL_BODY_MAX_BYTES = 32 * 1024;
const ARGS_MAX_BYTES = 16 * 1024;

const bad = (msg: string, code: string, status = 400) => new HttpError(status, msg, code);
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

export interface DiffEntry {
  field: string;
  before?: unknown;
  after?: unknown;
  /** 数组字段（标签、价格历程、权益等）：新增与删除的条目原样列出，由确认卡写给用户看 */
  added?: unknown[];
  /** 付款被删时只有笔数（正常提案不会出现） */
  removed?: unknown[] | number;
  /** field 为 phases 时：按阶段起始日对比，列出每段改了什么；与顶层镜像相同的不重复列 */
  phases?: PhaseChange[];
  /** field 为 payments 时：逐笔列出新记的付款（不截断任何金额），取代 added */
  payments?: PaymentChange[];
  /** field 为 payments 时：原本按周期推算、这次一并落成记录的过往扣款笔数 */
  settledPast?: number;
  /** field 为 share 时：宿主逐项列出的合租变化（不截断任何金额），取代 before / after */
  share?: ShareChange[];
}

export interface PaymentChange {
  date: string;
  /** 退款为负 */
  amount: number;
  currency: string;
  kind?: 'refund' | 'adjust' | 'failed';
  settled?: { amount: number; currency: string };
  methodId?: string;
  funding?: Array<{ methodId: string; amount: number }>;
  periods?: string[];
  note?: string;
}

export interface PhaseChange {
  start: string;
  /** 这一段的币种，可能与订阅当前币种不同 */
  currency: string;
  state: 'added' | 'changed' | 'removed';
  diff: DiffEntry[];
}

/**
 * 合租的结构化差异：每项是一种变化，金额、币种、周期与日期都是原值，由确认卡本地化展示。
 * member 是账本里的成员称呼（宿主取，插件不能提供文案）。
 */
export type ShareChange =
  | { kind: 'role'; before?: 'owner' | 'member'; after?: 'owner' | 'member' }
  | { kind: 'seats'; before?: number; after?: number }
  | { kind: 'since' | 'collectFrom'; before?: string; after?: string }
  | { kind: 'rule'; before?: ShareRuleView; after?: ShareRuleView }
  | {
      kind: 'memberAdded';
      member: string;
      exempt: boolean;
      fee?: number;
      currency?: string;
      billEvery?: number;
      joined?: string;
      firstPeriod?: 'prorate' | 'full' | 'free';
      firstAmount?: number;
      /** 期初已结清的期数（paid_until） */
      openingPeriods?: number;
      /** 从加入日起收：不跟车的收款日 */
      ownDay?: boolean;
      contactVia?: string;
      contact?: string;
      account?: string;
      source?: string;
      note?: string;
    }
  | { kind: 'memberFee'; member: string; fee: number; currency: string; billEvery: number; from?: string }
  | { kind: 'memberRule'; member: string; custom: boolean }
  /** 收款对齐起点的变化：之后各期从哪天重新算起 */
  | { kind: 'memberSchedule'; member: string; added: string[]; removed: string[] }
  | { kind: 'memberPerson'; member: string; personId: string }
  | { kind: 'receipt'; member: string; amount: number; currency: string; date: string; periods: string[]; note?: string }
  | { kind: 'waiver'; member: string; date: string; periods: string[]; note?: string };

export interface ShareRuleView {
  fee: number;
  currency: string;
  billEvery: number;
}

export interface ProposalSummary {
  subscriptionId: string;
  subscriptionName: string;
  isNew: boolean;
}

export interface ProposalStepView {
  action: ProposalAction;
  summary: ProposalSummary;
  diff: DiffEntry[];
  /** record_receivable 新记的收款 ID（宿主分配，确认后与此相同） */
  createdReceiptId?: string;
  /** save_share_member 新加的成员 ID（宿主分配，确认后与此相同） */
  createdMemberId?: string;
}

export interface ProposalView {
  proposalId: string;
  pluginId: string;
  pluginName: string;
  /** 本批确认后会新建的名册人员（称呼，宿主生成）；没有时不给 */
  createdPeople?: string[];
  /** 兼容单步客户端：取第一步 */
  action: ProposalAction;
  summary: ProposalSummary;
  diff: DiffEntry[];
  steps: ProposalStepView[];
  expiresAt: string;
}

export interface ProposalResult {
  action: ProposalAction;
  subscriptionId: string;
  memberId?: string;
  receiptId?: string;
  date?: string;
}

const canWrite = (p: InstalledPlugin | undefined): p is InstalledPlugin =>
  !!p && p.status === 'enabled' && p.tier >= 2 && p.grantedCaps.writes.includes('proposal:write');

async function proposer(env: Env, pluginId: string): Promise<InstalledPlugin> {
  const p = (await listPlugins(env)).plugins.find((x) => x.id === pluginId);
  if (!canWrite(p)) throw bad('plugin may not propose changes', 'forbidden', 403);
  await assertNotRevoked(env, pluginId);
  return p;
}

const toolOf = (action: unknown): Tool => {
  if (typeof action !== 'string' || !(PROPOSAL_ACTIONS as readonly string[]).includes(action)) throw bad('action not allowed', 'action_forbidden', 403);
  return TOOLS.find((x) => x.name === action)!;
};

const forbid = (msg: string) => bad(msg, 'action_forbidden', 403);
/** 找不到目标：不说是哪条、也不给候选，插件不能据此探测账本 */
const notFound = () => bad('target not found', 'not_found', 404);
const isBlank = (v: unknown) => typeof v === 'string' && !v.trim();

/** 更新已有成员时只放行这些键：调价与改跟随规则；其余（退出、退款、期初结清、加入日、换绑名册、联系方式、备注）一律拒绝 */
const MEMBER_UPDATE_KEYS = new Set(['subscription', 'member', 'fee', 'fee_currency', 'bill_every', 'follow_rule', 'fee_from']);
/** 新增成员时只放行这些键：凭空记一笔退出与退款会改掉合租净额，不在其中 */
const MEMBER_CREATE_KEYS = new Set([
  'subscription',
  'person',
  'name',
  'fee',
  'fee_currency',
  'bill_every',
  'follow_rule',
  'first_period',
  'first_amount',
  'collect_day',
  'exempt',
  'paid_until',
  'joined',
  'source',
  'contact_via',
  'contact',
  'account',
  'note',
]);
const MEMBER_TEXT_KEYS = ['contact', 'contact_via', 'account', 'note', 'source', 'name'];

/** 按动作收紧参数：去掉 dry_run，不许改写或删除既有记录 */
export function cleanArgs(action: ProposalAction, raw: unknown): Record<string, unknown> {
  if (!isObj(raw)) throw bad('args must be an object', 'invalid_request');
  const text = JSON.stringify(raw);
  if (new TextEncoder().encode(text).byteLength > ARGS_MAX_BYTES) throw bad('args too large', 'too_large', 413);
  const args = JSON.parse(text, (k, v) => (k === '__proto__' || k === 'constructor' || k === 'prototype' ? undefined : v)) as Record<string, unknown>;
  delete args.dry_run;
  if (action === 'create_subscription' || action === 'update_subscription') {
    const src = action === 'update_subscription' && isObj(args.set) ? args.set : args;
    for (const k of ['url', 'manage_url'])
      if (typeof src[k] === 'string' && src[k] && !/^https?:\/\//i.test(src[k])) throw forbid(`${k} must be an http(s) address`);
  }
  if (action === 'record_payment') {
    if (args.replace !== undefined) throw forbid('replacing a payment is not allowed');
    if (args.allow_duplicate !== undefined) throw forbid('duplicate payments are not allowed');
  }
  if (action === 'update_subscription') {
    if (args.shift_billing !== undefined && args.shift_billing !== false) throw forbid('shifting billing anchor is not allowed');
    if (isObj(args.set)) {
      if (args.set.settlement === null) throw forbid('clearing separate settlement is not allowed');
      if (args.set.shift_billing !== undefined && args.set.shift_billing !== false) throw forbid('shifting billing anchor is not allowed');
    }
  }
  if (action === 'record_receivable') {
    const a = args.action ?? 'record';
    if (a !== 'record' && a !== 'waive') throw forbid('only record and waive are allowed');
    if (args.id !== undefined) throw forbid('record id is assigned by the host');
    // 只记合租收款：代付永远不出境；按人自动挑目标会做模糊匹配，也不放行
    if (args.kind !== undefined && args.kind !== 'share') throw forbid('only shared plan receivables are allowed');
    if (args.person !== undefined) throw forbid('use subscription and member ids');
    args.kind = 'share';
  }
  if (action === 'create_subscription' && args.id !== undefined) throw forbid('subscription id is assigned by the host');
  if (action === 'set_share') {
    // 只许开启或调整「我组织的合租」：不许停掉合租（none）、改成我参与别人的（member），也不许抹掉已有的起始日与收款基准
    if (args.role !== 'owner') throw forbid('only the owner role is allowed');
    if (args.since === null || args.collect_from === null) throw forbid('clearing share anchors is not allowed');
  }
  if (action === 'save_share_member') {
    if (args.id !== undefined) throw forbid('member id is assigned by the host');
    // 不许用 null 抹掉任何东西（期初结清、加入日、退出、退款、首期金额、名册关联），也不许用空白串清空联系方式与备注
    for (const [k, v] of Object.entries(args)) if (v === null) throw forbid(`clearing ${k} is not allowed`);
    for (const k of MEMBER_TEXT_KEYS) if (isBlank(args[k])) throw forbid(`clearing ${k} is not allowed`);
    const updating = args.member !== undefined;
    const allowed = updating ? MEMBER_UPDATE_KEYS : MEMBER_CREATE_KEYS;
    for (const k of Object.keys(args)) if (!allowed.has(k)) throw forbid(`setting ${k} of ${updating ? 'an existing' : 'a new'} member is not allowed`);
    // 只给周期或币种不给金额：账本会记成一个没有收费标准的自定义成员，确认卡也说不清要收多少
    if (!updating && args.follow_rule !== true && args.fee == null && (args.bill_every != null || args.fee_currency != null))
      throw forbid('fee is required with bill_every or fee_currency');
  }
  return args;
}

/** 请求体 → 各步：兼容旧的单步 { action, args } 与新的 { steps: [...] } */
function parseSteps(body: unknown): Array<{ action: ProposalAction; args: Record<string, unknown> }> {
  if (!isObj(body)) throw bad('invalid proposal', 'invalid_request');
  if (new TextEncoder().encode(JSON.stringify(body)).byteLength > PROPOSAL_BODY_MAX_BYTES) throw bad('proposal too large', 'too_large', 413);
  const raw: unknown[] =
    body.steps !== undefined
      ? Array.isArray(body.steps)
        ? body.steps
        : (() => {
            throw bad('steps must be an array', 'invalid_request');
          })()
      : [{ action: body.action, args: body.args }];
  if (body.steps !== undefined && body.action !== undefined) throw bad('use either action or steps', 'invalid_request');
  if (raw.length < 1 || raw.length > MAX_PROPOSAL_STEPS) throw bad(`a proposal has 1 to ${MAX_PROPOSAL_STEPS} steps`, 'invalid_request');
  return raw.map((x) => {
    if (!isObj(x) || typeof x.action !== 'string') throw bad('invalid proposal', 'invalid_request');
    const action = toolOf(x.action).name as ProposalAction;
    return { action, args: cleanArgs(action, x.args) };
  });
}

/** 两个列表的差异：按规范 JSON 比较，逐个抵消，内容相同的多出一条也算新增 */
function listDiff<T>(before: readonly T[], after: readonly T[]): { added: T[]; removed: T[] } {
  const rest = new Map<string, T[]>();
  for (const x of before) {
    const key = canonicalJson(x);
    rest.set(key, [...(rest.get(key) ?? []), x]);
  }
  const added = after.filter((x) => !rest.get(canonicalJson(x))?.pop());
  return { added, removed: [...rest.values()].flat() };
}

function arrayDiff(before: unknown[], after: unknown[]): Pick<DiffEntry, 'added' | 'removed'> {
  const { added, removed } = listDiff(before, after);
  return { ...(added.length ? { added } : {}), ...(removed.length ? { removed } : {}) };
}

/**
 * 付款的差异，跨阶段一并看。记第一笔时宿主会把此前按周期推算的扣款落成记录：那些只报笔数，
 * 提案自己记的这一笔（named）和其他新付款逐笔列出日期与金额，用户确认前看得到写的是什么。
 */
function diffPayments(before: Subscription | undefined, after: Subscription, today: string, named?: { date: string; amount: number }): DiffEntry | undefined {
  const { added: fresh, removed: gone } = listDiff(before ? allPayments(before) : [], allPayments(after));
  const removed = gone.length;
  if (!fresh.length && !removed) return undefined;
  const same = (p: { date: string; amount: number }, q: { date: string; amount: number }) => p.date === q.date && Math.abs(p.amount - q.amount) < 0.005;
  // 只有「此前按周期推算、还没记成流水」的扣款才算顺带落成：已记过的不算，每笔推算也只抵一次
  const recorded = before ? [...allPayments(before)] : [];
  const inferred = (before ? cashChargesBetween(before, before.start, today, today) : []).filter((c) => {
    if (c.projected) return false;
    const i = recorded.findIndex((p) => same(c, p));
    if (i >= 0) recorded.splice(i, 1);
    return i < 0;
  });
  const target = named && fresh.findLast((p) => p.date === named.date && Math.abs(Math.abs(p.amount) - named.amount) < 0.005);
  const listed = fresh.filter((p) => {
    if (p === target || p.kind || p.settled || p.methodId || p.viaMethodId || p.fundingMethodId || p.funding?.length || p.periods?.length || p.note)
      return true;
    const i = inferred.findIndex((c) => same(c, p));
    if (i >= 0) inferred.splice(i, 1);
    return i < 0;
  });
  const past = fresh.length - listed.length;
  return {
    field: 'payments',
    payments: listed.map((p) => ({
      date: p.date,
      amount: p.amount,
      currency: p.currency ?? (after.phases?.find((x) => x.payments?.includes(p)) ?? after).currency,
      ...(p.kind ? { kind: p.kind } : {}),
      ...(p.settled ? { settled: p.settled } : {}),
      ...(p.methodId ? { methodId: p.methodId } : {}),
      ...(p.viaMethodId ? { viaMethodId: p.viaMethodId } : {}),
      ...(p.fundingMethodId ? { fundingMethodId: p.fundingMethodId } : {}),
      ...(p.funding?.length ? { funding: p.funding } : {}),
      ...(p.periods?.length ? { periods: p.periods } : {}),
      ...(p.note ? { note: p.note } : {}),
    })),
    ...(past ? { settledPast: past } : {}),
    ...(removed ? { removed } : {}),
  };
}

/** 逐个字段对比：数组列出增减的条目，其余给前后原值 */
function diffFields(b: Record<string, unknown>, a: Record<string, unknown>, skip: ReadonlySet<string>): DiffEntry[] {
  const out: DiffEntry[] = [];
  for (const k of [...new Set([...Object.keys(b), ...Object.keys(a)])].filter((x) => !skip.has(x)).sort()) {
    if (canonicalJson(b[k]) === canonicalJson(a[k])) continue;
    if (Array.isArray(b[k]) || Array.isArray(a[k])) out.push({ field: k, ...arrayDiff((b[k] as unknown[]) ?? [], (a[k] as unknown[]) ?? []) });
    else out.push({ field: k, ...(b[k] !== undefined ? { before: b[k] } : {}), ...(a[k] !== undefined ? { after: a[k] } : {}) });
  }
  return out;
}

const PHASE_SKIP = new Set(['start', 'payments']);
/** 阶段按起始日配对；最后一段会镜像到订阅顶层，顶层已经列出的同一处改动不再列一遍 */
function diffPhases(before: readonly Phase[], after: readonly Phase[], top: readonly DiffEntry[]): PhaseChange[] {
  const shown = new Set(top.map(canonicalJson));
  const rest = [...before];
  const out: PhaseChange[] = [];
  const fields = (b: Phase | undefined, a: Phase | undefined) => diffFields({ ...b }, { ...a }, PHASE_SKIP).filter((d) => !shown.has(canonicalJson(d)));
  for (const p of after) {
    const i = rest.findIndex((x) => x.start === p.start);
    const old = i < 0 ? undefined : rest.splice(i, 1)[0];
    const diff = fields(old, p);
    if (!old || diff.length) out.push({ start: p.start, currency: p.currency, state: old ? 'changed' : 'added', diff });
  }
  for (const p of rest) out.push({ start: p.start, currency: p.currency, state: 'removed', diff: [] });
  return out;
}
const TOP_SKIP = new Set(['updatedAt', 'createdAt', 'payments', 'share', 'phases']);

/** 订阅前后的字段差异（宿主生成）；updatedAt / createdAt 不算，避免跨午夜确认误报冲突 */
export function diffSubscription(before: Subscription | undefined, after: Subscription, today: string, named?: { date: string; amount: number }): DiffEntry[] {
  const out = diffFields({ ...before }, { ...after }, TOP_SKIP);
  const phases = diffPhases(before?.phases ?? [], after.phases ?? [], out);
  if (phases.length) out.push({ field: 'phases', phases });
  const share = diffShare(before?.share, after.share);
  if (share.length) out.push({ field: 'share', share });
  const payments = diffPayments(before, after, today, named);
  if (payments) out.unshift(payments);
  return out;
}

export interface BatchStep {
  action: ProposalAction;
  /** 冻住的参数：生成的 ID、默认值与模糊引用都钉死，确认重算时得到同一份差异 */
  args: Record<string, unknown>;
  view: ProposalStepView;
  result: ProposalResult;
}

export interface BatchPreview {
  steps: BatchStep[];
  /** 本批改动的订阅（按 ID 去重，取最后一步之后的样子） */
  changed: Subscription[];
  /** 本批新建的名册人员（只增不改） */
  createdPeople: Person[];
  /** 合并新人员后的完整名册；没有新人员时为 undefined，不写名册 */
  people?: Person[];
  /** 所有涉及订阅在批前的 updatedAt；新建的记为 null */
  targetVersions: Record<string, string | null>;
}

const scopeError = () => bad('a proposal step must change exactly one subscription', 'proposal_scope');
const rewriteError = () => forbid('a proposal may not rewrite or remove existing records');

/** 预演给工具看的账本：去掉代付订阅与只在代付里出现的人（与 plugin-mask 同一份名单） */
function isolate(st: AppState): AppState {
  const hidden = proxyOnlyPeople(st);
  return { ...st, subscriptions: st.subscriptions.filter((s) => !s.proxy), people: (st.people ?? []).filter((p) => !hidden.has(p.id)) };
}

/** 成员引用：精确 ID，或在这条订阅里唯一的同名（不分大小写）；不做包含匹配，找不到或不唯一都只说找不到 */
function exactMember(s: Subscription, ref: unknown): ShareMember {
  if (typeof ref !== 'string' || !ref.trim()) throw notFound();
  const members = s.share?.members ?? [];
  const byId = members.find((m) => m.id === ref);
  if (byId) return byId;
  const q = ref.trim().toLowerCase();
  const named = members.filter((m) => m.name.trim().toLowerCase() === q);
  if (named.length !== 1) throw notFound();
  return named[0];
}

/**
 * 按当前工作快照钉死引用并做与状态相关的检查：订阅必须是精确 ID（新建除外），成员与名册人员只认精确引用；
 * set_share 不许翻转我参与的合租、不许回溯规则生效日、不许把座位缩到装不下在座成员、不许改已有的起始日与收款基准；
 * 调价生效日不许早于今天。钉死后的参数原样交给工具，工具不会再做模糊匹配。
 */
function pinArgs(action: ProposalAction, raw: Record<string, unknown>, view: AppState, today: string): Record<string, unknown> {
  const args = { ...raw };
  // 主订阅只认精确 id：按名称模糊匹配等于让插件逐个试名字
  const link = action === 'update_subscription' && isObj(args.set) ? args.set.bundle : args.bundle;
  if (isObj(link) && !view.subscriptions.some((s) => s.id === link.parent)) throw notFound();
  if (action === 'create_subscription') return args;
  const sub = typeof args.subscription === 'string' ? view.subscriptions.find((s) => s.id === args.subscription) : undefined;
  if (!sub) throw notFound();
  if (action === 'set_share') {
    const cur = sub.share;
    if (cur?.role === 'member') throw forbid('changing a plan I joined is not allowed');
    if (args.rule_from !== undefined && (typeof args.rule_from !== 'string' || args.rule_from < today)) throw forbid('rule_from cannot be in the past');
    if (args.seats !== undefined) {
      const aboard = (cur?.members ?? []).filter((m) => memberAboard(m, today)).length;
      if (typeof args.seats !== 'number' || args.seats < aboard + 1) throw forbid('seats cannot drop below the members aboard');
    }
    if (cur && (cur.since || cur.collectFrom)) {
      if (args.since !== undefined && args.since !== cur.since) throw forbid('changing since is not allowed');
      if (args.collect_from !== undefined && args.collect_from !== cur.collectFrom) throw forbid('changing collect_from is not allowed');
    }
  }
  if (action === 'save_share_member') {
    if (args.member !== undefined) {
      args.member = exactMember(sub, args.member).id;
      if (args.fee_from !== undefined && (typeof args.fee_from !== 'string' || args.fee_from < today)) throw forbid('fee_from cannot be in the past');
    }
    if (args.person !== undefined) {
      if (typeof args.person !== 'string' || !(view.people ?? []).some((p) => p.id === args.person)) throw notFound();
    }
  }
  if (action === 'record_receivable') args.member = exactMember(sub, args.member).id;
  return args;
}

const keep = (v: unknown) => v !== undefined && v !== null && v !== '';
/** 既有成员身上允许变化的字段：每一项都在 diffShare 里有对应的显示（share 是由收费换算出来的） */
const MEMBER_DIFFED = new Set(['fee', 'feeCurrency', 'billEvery', 'feeHistory', 'custom', 'share', 'receipts', 'waivers', 'anchor', 'restarts', 'personId']);
const MEMBER_KEPT_FIELDS = ['contact', 'contactVia', 'account', 'note', 'source', 'personId', 'joined', 'left', 'leaveRefund'] as const;

/**
 * 后置不变量（纵深防御）：既有成员不许消失；既有收款（含期初结清）与免收逐条原样保留；
 * 已有的联系方式、备注、来源、名册关联、加入日、退出日与退款不许被清空或改写；合租角色不许翻转或被关掉；
 * 确认卡显示不出来的字段一律不许动。
 */
export function assertPreserved(prev: Subscription | undefined, after: Subscription): void {
  if (!prev?.share) return;
  if (!after.share || after.share.role !== prev.share.role) throw rewriteError();
  const next = new Map(after.share.members.map((m) => [m.id, m]));
  for (const m of prev.share.members) {
    const n = next.get(m.id);
    if (!n) throw rewriteError();
    for (const kind of ['receipts', 'waivers'] as const) {
      const now = new Map((n[kind] ?? []).map((r) => [r.id, canonicalJson(r)]));
      for (const r of m[kind] ?? []) if (now.get(r.id) !== canonicalJson(r)) throw rewriteError();
    }
    for (const f of MEMBER_KEPT_FIELDS) if (keep(m[f]) && canonicalJson(m[f]) !== canonicalJson(n[f])) throw rewriteError();
    const [was, is] = [m, n] as unknown as Array<Record<string, unknown>>;
    for (const k of new Set([...Object.keys(was), ...Object.keys(is)]))
      if (!MEMBER_DIFFED.has(k) && (keep(was[k]) || keep(is[k])) && canonicalJson(was[k] ?? null) !== canonicalJson(is[k] ?? null)) throw rewriteError();
  }
}

const ruleView = (r: { fee: number; currency: string; billEvery: number } | undefined): ShareRuleView | undefined =>
  r ? { fee: r.fee, currency: r.currency, billEvery: r.billEvery } : undefined;

/** 合租的结构化差异：顶层设置、按成员 ID 对比新增与调价、按收款 / 免收 ID 列出新增的记录 */
export function diffShare(before: Subscription['share'], after: Subscription['share']): ShareChange[] {
  const out: ShareChange[] = [];
  const b = before;
  const a = after;
  if (b?.role !== a?.role) out.push({ kind: 'role', ...(b ? { before: b.role } : {}), ...(a ? { after: a.role } : {}) });
  if (b?.seats !== a?.seats) out.push({ kind: 'seats', ...(b ? { before: b.seats } : {}), ...(a ? { after: a.seats } : {}) });
  for (const k of ['since', 'collectFrom'] as const)
    if (b?.[k] !== a?.[k]) out.push({ kind: k, ...(b?.[k] ? { before: b[k] } : {}), ...(a?.[k] ? { after: a[k] } : {}) });
  if (canonicalJson(ruleView(b?.rule)) !== canonicalJson(ruleView(a?.rule)))
    out.push({ kind: 'rule', ...(b?.rule ? { before: ruleView(b.rule) } : {}), ...(a?.rule ? { after: ruleView(a.rule) } : {}) });
  const old = new Map((b?.members ?? []).map((m) => [m.id, m]));
  for (const m of a?.members ?? []) {
    const p = old.get(m.id);
    if (!p) {
      const opening = (m.receipts ?? []).filter((r) => r.opening).reduce((n, r) => n + r.periods.length, 0);
      out.push({
        kind: 'memberAdded',
        member: m.name,
        exempt: !!m.exempt,
        ...(m.fee != null ? { fee: m.fee } : {}),
        ...(m.feeCurrency ? { currency: m.feeCurrency } : {}),
        ...(m.billEvery != null ? { billEvery: m.billEvery } : {}),
        ...(m.joined ? { joined: m.joined } : {}),
        ...(m.firstPeriod ? { firstPeriod: m.firstPeriod } : {}),
        ...(m.firstAmount != null ? { firstAmount: m.firstAmount } : {}),
        ...(opening ? { openingPeriods: opening } : {}),
        ...(m.anchor ? { ownDay: true } : {}),
        ...(m.contactVia ? { contactVia: m.contactVia } : {}),
        ...(m.contact ? { contact: m.contact } : {}),
        ...(m.account ? { account: m.account } : {}),
        ...(m.source ? { source: m.source } : {}),
        ...(m.note ? { note: m.note } : {}),
      });
    } else {
      // 调价：新加或改过的收费点逐条列出；没有收费历史的旧成员看当前收费三项
      // 只列真正改了收费的点：把旧成员当时已在收的标准补记成收费点（金额、币种、周期都没变）不算调价
      const points = new Map((p.feeHistory ?? []).map((x) => [x.from, canonicalJson(x)]));
      const changed = (m.feeHistory ?? []).filter((x) => {
        if (points.get(x.from) === canonicalJson(x)) return false;
        const was = memberFeePoint(p, x.from);
        const fee = was?.fee ?? p.fee;
        const currency = was?.currency ?? p.feeCurrency;
        const every = was?.billEvery ?? p.billEvery;
        return !(fee === x.fee && currency === x.currency && every === x.billEvery);
      });
      for (const x of changed) out.push({ kind: 'memberFee', member: m.name, fee: x.fee, currency: x.currency, billEvery: x.billEvery, from: x.from });
      if (!changed.length && (p.fee !== m.fee || p.feeCurrency !== m.feeCurrency || p.billEvery !== m.billEvery) && m.fee != null)
        out.push({ kind: 'memberFee', member: m.name, fee: m.fee, currency: m.feeCurrency ?? '', billEvery: m.billEvery ?? 1 });
      if (!!p.custom !== !!m.custom) out.push({ kind: 'memberRule', member: m.name, custom: !!m.custom });
      const starts = (x: typeof m) => [...(x.anchor ? [x.anchor] : []), ...(x.restarts ?? [])];
      const added = starts(m).filter((d) => !starts(p).includes(d));
      const removed = starts(p).filter((d) => !starts(m).includes(d));
      if (added.length || removed.length) out.push({ kind: 'memberSchedule', member: m.name, added, removed });
      if (m.personId && p.personId !== m.personId) out.push({ kind: 'memberPerson', member: m.name, personId: m.personId });
    }
    const seen = new Set([...(p?.receipts ?? []), ...(p?.waivers ?? [])].map((r) => r.id));
    for (const r of m.receipts ?? [])
      if (!seen.has(r.id) && !r.opening)
        out.push({
          kind: 'receipt',
          member: m.name,
          amount: r.amount,
          currency: r.currency,
          date: r.date,
          periods: [...r.periods],
          ...(r.note ? { note: r.note } : {}),
        });
    for (const w of m.waivers ?? [])
      if (!seen.has(w.id)) out.push({ kind: 'waiver', member: m.name, date: w.date, periods: [...w.periods], ...(w.note ? { note: w.note } : {}) });
  }
  return out;
}

/**
 * 顺序串联预演：维护一份工作快照，逐步跑宿主工具的 dry_run。每步只许改动恰好一条订阅；
 * 唯一允许的附带改动是 save_share_member 在名册末尾追加全新的人（不许删改已有的人，不许碰设置、支付方式与分类）。
 * 每步的结果并回工作快照，供下一步读取。
 */
export async function previewBatch(
  env: Env,
  input: Array<{ action: ProposalAction; args: Record<string, unknown> }>,
  st: AppState,
  /** 调用方是持有写权限的 AI 而不是插件代码时，把工具的原始报错交给它改正 */
  o: { explain?: boolean } = {},
): Promise<BatchPreview> {
  let working: AppState = st;
  const original = new Map(st.subscriptions.map((s) => [s.id, s]));
  const targetVersions: Record<string, string | null> = {};
  const changed = new Map<string, Subscription>();
  const createdPeople: Person[] = [];
  const steps: BatchStep[] = [];
  const today = todayIn(st.settings.timezone);
  for (const step of input) {
    const { action } = step;
    const tool = toolOf(action);
    const full = working;
    // 工具只看得到隔离后的账本：代付订阅与只在代付里出现的人都不在里面
    const snapshot = isolate(full);
    const args = pinArgs(action, step.args, snapshot, today);
    const ctx: ToolCtx = {
      env,
      overlay: new Map(),
      access: { client: 'assistant', scope: 'write' },
      store: { loadState: async () => snapshot, saveLedgerEdit: async () => Promise.reject(new Error('preview only')) },
    };
    let result: unknown;
    try {
      result = await tool.run({ ...args, dry_run: true }, ctx);
    } catch (e) {
      if (o.explain) throw e;
      // 工具的错误可能带订阅、成员与名册里的名字或候选列表：一律换成固定说明，不透传原文
      throw bad('the proposal cannot be applied to the ledger', 'invalid_proposal');
    }
    const entries = [...ctx.overlay!.entries()];
    if (entries.length !== 1 || !entries[0][1] || entries[0][1].id !== entries[0][0]) throw scopeError();
    const after = entries[0][1];
    const prev = snapshot.subscriptions.find((s) => s.id === after.id);
    // 代付订阅既看不到也改不了；新建的也不许带代付
    if (prev?.proxy || after.proxy || full.subscriptions.some((s) => s.id === after.id && s.proxy)) throw scopeError();
    assertPreserved(prev, after);
    // 附带改动只认名册追加：已有的人逐个原样保留，新的人 ID 不得与已有的重复
    let added: Person[] = [];
    if (ctx.draftState) {
      const keys = Object.keys(ctx.draftState);
      if (keys.some((k) => k !== 'people')) throw scopeError();
      if (keys.length) {
        const before = snapshot.people ?? [];
        const next = ctx.draftState.people ?? [];
        if (action !== 'save_share_member' || next.length < before.length || before.some((p, i) => canonicalJson(p) !== canonicalJson(next[i])))
          throw scopeError();
        added = next.slice(before.length);
        const ids = new Set([...before, ...(full.people ?? [])].map((p) => p.id));
        for (const p of added) {
          if (!p || typeof p.id !== 'string' || ids.has(p.id)) throw scopeError();
          ids.add(p.id);
        }
      }
    }
    const frozen = confirmationArgs(tool.name, args, result);
    // 名字或模糊引用一律钉成订阅 ID：确认时不能因同名订阅指向另一条
    if (tool.name !== 'create_subscription') frozen.subscription = after.id;
    if (!Object.hasOwn(targetVersions, after.id)) {
      const o = original.get(after.id);
      targetVersions[after.id] = o ? (o.updatedAt ?? '') : null;
    }
    const r = (result ?? {}) as { member?: { id?: unknown }; after?: { id?: unknown; date?: unknown; amount?: unknown } };
    const isNewMember = action === 'save_share_member' && args.member === undefined && typeof r.member?.id === 'string';
    const receipt =
      action === 'record_receivable' && r.after && typeof r.after.id === 'string' && 'amount' in r.after
        ? (r.after as { id: string; date?: unknown })
        : undefined;
    const memberId = (action === 'save_share_member' || action === 'record_receivable') && typeof r.member?.id === 'string' ? r.member.id : undefined;
    const view: ProposalStepView = {
      action,
      summary: { subscriptionId: after.id, subscriptionName: after.name, isNew: !original.has(after.id) },
      diff: diffSubscription(
        prev,
        after,
        today,
        action === 'record_payment' ? { date: typeof args.date === 'string' ? args.date : today, amount: Math.abs(Number(args.amount)) } : undefined,
      ),
      ...(receipt ? { createdReceiptId: receipt.id } : {}),
      ...(isNewMember ? { createdMemberId: r.member!.id as string } : {}),
    };
    steps.push({
      action,
      args: frozen,
      view,
      result: {
        action,
        subscriptionId: after.id,
        ...(memberId ? { memberId } : {}),
        ...(receipt ? { receiptId: receipt.id, ...(typeof receipt.date === 'string' ? { date: receipt.date } : {}) } : {}),
      },
    });
    changed.delete(after.id);
    changed.set(after.id, after);
    createdPeople.push(...added);
    // 结果并回完整快照（代付与私密联系人原样留着，只是工具看不到）
    working = {
      ...full,
      subscriptions: prev ? full.subscriptions.map((s) => (s.id === after.id ? after : s)) : [...full.subscriptions, after],
      ...(added.length ? { people: [...(full.people ?? []), ...added] } : {}),
    };
  }
  return {
    steps,
    changed: [...changed.values()],
    createdPeople,
    ...(createdPeople.length ? { people: working.people ?? [] } : {}),
    targetVersions,
  };
}

/** 票据哈希：覆盖每步的动作、冻住的参数、差异与新建的人 */
const batchHash = (pv: BatchPreview) =>
  sha256Hex(canonicalJson({ v: 2, steps: pv.steps.map((s) => ({ action: s.action, args: s.args, diff: s.view.diff })), people: pv.createdPeople }));

/** 提一个提案：校验、限流、跑 dry_run，存下票据；返回的一切文字都由宿主生成 */
export async function createProposal(env: Env, pluginId: string, body: unknown, now = Date.now()): Promise<ProposalView> {
  const p = await proposer(env, pluginId);
  const hourAgo = new Date(now - 3_600_000).toISOString();
  const failures = await env.DB.prepare('SELECT COUNT(*) AS n FROM plugin_proposals WHERE plugin_id = ?1 AND action = ?2 AND created_at > ?3')
    .bind(p.id, FAILED_ACTION, hourAgo)
    .first<number>('n');
  if ((failures ?? 0) >= PROPOSAL_FAILURE_LIMIT) throw bad('too many proposals, try again later', 'rate_limited', 429);
  let pv: BatchPreview;
  try {
    const input = parseSteps(body);
    const st = await loadState(env, false);
    pv = await previewBatch(env, input, st);
    // 什么都不会变的提案没有可确认的内容：不弹空卡
    if (pv.steps.every((x) => !x.view.diff.length) && !pv.createdPeople.length) throw bad('the proposal changes nothing', 'invalid_proposal');
  } catch (e) {
    // 失败也记一条已作废的记录：反复试探账本的插件很快会被限流
    await env.DB.prepare(
      `INSERT INTO plugin_proposals (id, plugin_id, action, payload_hash, payload, expires_at, used_at, created_at)
       VALUES (?1, ?2, ?3, '', '{}', ?4, ?5, ?5)`,
    )
      .bind(crypto.randomUUID(), p.id, FAILED_ACTION, new Date(now + 3_600_000).toISOString(), new Date(now).toISOString())
      .run()
      .catch(() => undefined);
    throw e instanceof HttpError ? e : bad('the proposal cannot be applied to the ledger', 'invalid_proposal');
  }
  const id = crypto.randomUUID();
  const expiresAt = new Date(now + PROPOSAL_TTL_MS).toISOString();
  const hash = await batchHash(pv);
  const first = pv.steps[0];
  const payload = {
    v: 2,
    steps: pv.steps.map((s) => ({ action: s.action, args: s.args })),
    targetVersions: pv.targetVersions,
    summary: { name: first.view.summary.subscriptionName, isNew: first.view.summary.isNew },
  };
  // 限流与写入同一条语句：并发提交也数得准
  const res = await env.DB.prepare(
    `INSERT INTO plugin_proposals (id, plugin_id, action, payload_hash, payload, expires_at, used_at, created_at)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6, NULL, ?7
     WHERE (SELECT COUNT(*) FROM plugin_proposals WHERE plugin_id = ?2 AND action NOT IN (?10, '${TOOL_ACTION}') AND created_at > ?8) < ?9`,
  )
    .bind(
      id,
      p.id,
      pv.steps.length === 1 ? first.action : 'batch',
      hash,
      JSON.stringify(payload),
      expiresAt,
      new Date(now).toISOString(),
      hourAgo,
      PROPOSAL_RATE_LIMIT,
      FAILED_ACTION,
    )
    .run();
  if (!res.meta?.changes) throw bad('too many proposals, try again later', 'rate_limited', 429);
  return {
    proposalId: id,
    pluginId: p.id,
    pluginName: p.manifest.name,
    ...(pv.createdPeople.length ? { createdPeople: pv.createdPeople.map((x) => x.name) } : {}),
    action: first.action,
    summary: first.view.summary,
    diff: first.view.diff,
    steps: pv.steps.map((s) => s.view),
    expiresAt,
  };
}

interface ProposalRow {
  id: string;
  plugin_id: string;
  action: string;
  payload_hash: string;
  payload: string;
  expires_at: string;
  used_at: string | null;
}

async function liveProposal(env: Env, proposalId: string, now: number): Promise<ProposalRow> {
  if (!/^[0-9a-f-]{36}$/.test(proposalId)) throw bad('proposal not found', 'not_found', 404);
  if ((await getPluginRev(env)) === 0) throw bad('proposal not found', 'not_found', 404);
  const row = await env.DB.prepare('SELECT * FROM plugin_proposals WHERE id = ?1').bind(proposalId).first<ProposalRow>();
  if (!row) throw bad('proposal not found', 'not_found', 404);
  if (row.used_at) throw bad('proposal already used', 'proposal_used', 409);
  if (row.expires_at <= new Date(now).toISOString()) throw bad('proposal expired', 'proposal_expired', 410);
  return row;
}

/** 同一 batch 里的票据守卫：已用或过期时让整批（含账本写入）回滚，然后标记已用 */
export const ticketStmts = (env: Env, id: string, nowIso: string): D1PreparedStatement[] => [
  guardStmt(env, 'cas', 'NOT EXISTS (SELECT 1 FROM plugin_proposals WHERE id = ?1 AND used_at IS NULL AND expires_at > ?2)', id, nowIso),
  env.DB.prepare("UPDATE plugin_proposals SET used_at = datetime('now') WHERE id = ?1 AND used_at IS NULL").bind(id),
];

/**
 * 用户确认：插件仍启用且有 proposal:write、票据未用未过期、所有涉及订阅的 updatedAt 都没变、重算的差异哈希与票据一致，
 * 才把本批算好的订阅与新建的人连同票据标记放进同一个 D1 batch 一次写入。任何一项不符都不写入；不删除任何东西。
 */
export async function confirmProposal(
  env: Env,
  proposalId: string,
  now = Date.now(),
): Promise<{ confirmed: true; proposalId: string; results: ProposalResult[] }> {
  const row = await liveProposal(env, proposalId, now);
  const plugin = await proposer(env, row.plugin_id);
  const payload = JSON.parse(row.payload) as {
    steps?: Array<{ action: string; args: Record<string, unknown> }>;
    targetVersions?: Record<string, string | null>;
  };
  if (!Array.isArray(payload.steps) || !isObj(payload.targetVersions)) throw bad('invalid proposal', 'invalid_proposal');
  const input = payload.steps.map((x) => ({
    action: toolOf(x.action).name as ProposalAction,
    args: isObj(x.args) ? x.args : {},
  }));
  if (input.length < 1 || input.length > MAX_PROPOSAL_STEPS) throw bad('invalid proposal', 'invalid_proposal');
  const versions = payload.targetVersions;
  const st = await loadState(env, false);
  for (const [subId, ver] of Object.entries(versions)) {
    const cur = st.subscriptions.find((s) => s.id === subId);
    if (ver === null ? !!cur : !cur || (cur.updatedAt ?? '') !== ver) throw bad('the subscription changed after this proposal was made', 'write_conflict', 409);
  }
  const pv = await previewBatch(env, input, st);
  // 重算后涉及的订阅必须与票据记下的完全一致：不许确认时多改一条
  const sameTargets =
    Object.keys(pv.targetVersions).length === Object.keys(versions).length && Object.keys(pv.targetVersions).every((k) => Object.hasOwn(versions, k));
  if (!sameTargets || (await batchHash(pv)) !== row.payload_hash) throw bad('the proposal no longer matches the ledger', 'write_conflict', 409);
  const nowIso = new Date(now).toISOString();
  const results = pv.steps.map((s) => s.result);
  // 结果和账本同一个 batch 落库：确认的回应丢了，也能凭提案号查回来
  const keep = env.DB.prepare('UPDATE plugin_proposals SET payload = ?2 WHERE id = ?1').bind(row.id, JSON.stringify({ ...payload, results }));
  // 存储层会给订阅记 updatedAt：写副本
  const patch: Partial<AppState> = { subscriptions: pv.changed.map((s) => ({ ...s })), ...(pv.people ? { people: pv.people } : {}) };
  try {
    await saveLedgerEdit(env, patch, [], [], st.rev, [
      pluginLiveGuardStmt(env, plugin),
      notRevokedGuardStmt(env, plugin.id),
      ...ticketStmts(env, row.id, nowIso),
      keep,
    ]);
  } catch (e) {
    if (guardFailure(e) === 'cas') throw bad('proposal already used', 'proposal_used', 409);
    if (guardFailure(e) === 'live') throw pluginUnavailable();
    if (e instanceof RevConflictError || e instanceof WriteConflict) throw bad('the ledger changed, try again', 'write_conflict', 409);
    if (e instanceof HttpError) throw e;
    // 其余异常说不清写没写（提交后回应丢了也会走到这里）：先按票据查；查不到就回 5xx，绝不说成「没写」，否则用户重提会重复入账
    const saved = await proposalResult(env, row.id).catch(() => undefined);
    if (!saved?.results) throw bad('the result of this confirmation is unknown', 'result_unknown', 503);
  }
  return { confirmed: true, proposalId: row.id, results };
}

/**
 * 查一张提案有没有写入账本：只有确认成功的票据带结果。confirmed: false 只表示「现在还看不到写入」，
 * 确认请求可能仍在途中，调用方不能当作没写。结果随票据在过期一小时后清掉。
 */
export async function proposalResult(env: Env, proposalId: string): Promise<{ confirmed: boolean; proposalId: string; results?: ProposalResult[] }> {
  if ((await getPluginRev(env)) === 0) throw bad('proposal not found', 'not_found', 404);
  const row = await env.DB.prepare('SELECT payload FROM plugin_proposals WHERE id = ?1').bind(proposalId).first<{ payload: string }>();
  if (!row) throw bad('proposal not found', 'not_found', 404);
  const { results } = JSON.parse(row.payload) as { results?: ProposalResult[] };
  return results ? { confirmed: true, proposalId, results } : { confirmed: false, proposalId };
}

/** 用户拒绝：票据作废，不写账本 */
export async function rejectProposal(env: Env, proposalId: string): Promise<{ confirmed: false; proposalId: string }> {
  if (!/^[0-9a-f-]{36}$/.test(proposalId)) throw bad('proposal not found', 'not_found', 404);
  if ((await getPluginRev(env)) !== 0)
    await env.DB.prepare("UPDATE plugin_proposals SET used_at = datetime('now') WHERE id = ?1 AND used_at IS NULL").bind(proposalId).run();
  return { confirmed: false, proposalId };
}
