import type { AppState } from './types.ts';
import { INVALID_INPUT } from './tool-schema.ts';

export interface ToolFailure {
  id: string;
  name: string;
  args: Record<string, unknown>;
  error: string;
  /**
   * protocol: the call named a tool that does not exist;
   * input: the arguments failed the tool's input schema (missing or misplaced field).
   * Omitted for failures raised by the tool itself.
   */
  kind?: 'protocol' | 'input';
  /** Plugin input fields the schema reported as missing, as paths into `args.input`. */
  missing?: string[];
  /** Model round in which the call failed. */
  round?: number;
}
export interface AssistantOutcome {
  status: 'complete' | 'partial' | 'limit';
  drafts: number;
  failures: Array<Pick<ToolFailure, 'id' | 'name' | 'error'>>;
}
export interface WriteVerification {
  status: 'verified' | 'unverified';
  fields: string[];
}

/** Object key order and the forced preview flag do not change a draft's identity. */
export function draftSignature(name: string, args: Record<string, unknown>): string {
  return `${name}:${JSON.stringify({ ...args, dry_run: undefined }, (_key, value) =>
    value && typeof value === 'object' && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))) : value,
  )}`;
}

export function canonical(value: unknown): string {
  return (
    JSON.stringify(value, (_key, v) =>
      v && typeof v === 'object' && !Array.isArray(v)
        ? Object.fromEntries(
            Object.entries(v)
              .filter(([k, x]) => x !== undefined && k !== 'updatedAt' && k !== 'createdAt')
              .sort(([a], [b]) => a.localeCompare(b)),
          )
        : v,
    ) ?? 'undefined'
  );
}

/** Only intended entity/setting changes are checked; unrelated concurrent edits are allowed. */
export function writeMismatches(before: AppState, expected: AppState, actual: AppState): string[] {
  const fields: string[] = [];
  for (const key of ['subscriptions', 'methods', 'people'] as const) {
    const a = new Map((before[key] ?? []).map((x) => [x.id, x]));
    const b = new Map((expected[key] ?? []).map((x) => [x.id, x]));
    const c = new Map((actual[key] ?? []).map((x) => [x.id, x]));
    for (const id of new Set([...a.keys(), ...b.keys()]))
      if (canonical(a.get(id)) !== canonical(b.get(id)) && canonical(b.get(id)) !== canonical(c.get(id))) fields.push(`${key}.${id}`);
  }
  for (const key of ['settings', 'prefs'] as const) {
    const a = (before[key] ?? {}) as Record<string, unknown>;
    const b = (expected[key] ?? {}) as Record<string, unknown>;
    const c = (actual[key] ?? {}) as Record<string, unknown>;
    for (const field of new Set([...Object.keys(a), ...Object.keys(b)]))
      if (canonical(a[field]) !== canonical(b[field]) && canonical(b[field]) !== canonical(c[field])) fields.push(`${key}.${field}`);
  }
  return fields;
}

/** 逐层比较文字（含列表与嵌套）；数字与开关是金额、座位这类可以改正的值，不参与 */
function sameText(a: unknown, b: unknown): boolean {
  if (typeof a === 'string') return a === b;
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((x, i) => sameText(x, b[i]));
  if (a && typeof a === 'object') return !!b && typeof b === 'object' && Object.entries(a).every(([k, v]) => sameText(v, (b as Record<string, unknown>)[k]));
  return true;
}

/** 重试比原来多出的列表各在哪个字段（含嵌套），路径写法与输入校验一致 */
function addedLists(a: unknown, b: unknown, path = ''): string[] {
  if (a === undefined && Array.isArray(b)) return [path];
  if (!b || typeof b !== 'object') return [];
  return Object.entries(b).flatMap(([k, v]) =>
    addedLists((a as Record<string, unknown> | undefined)?.[k], v, Array.isArray(b) ? `${path}[${k}]` : path ? `${path}.${k}` : k),
  );
}

function samePluginCall(f: ToolFailure, retry: Record<string, unknown>): boolean {
  if (f.args.plugin_id !== retry.plugin_id || f.args.tool !== retry.tool) return false;
  const failed = f.args.input as Record<string, unknown>;
  const input = (retry.input ?? {}) as Record<string, unknown>;
  // 不写列表通常表示「全部」，重试时补上列表可能只做了其中一部分；输入校验指明缺这一项时才算改正
  if (addedLists(failed, input).some((path) => !f.missing?.includes(path))) return false;
  return sameText(failed, input);
}

const LOOKUPS = new Set(['get_subscription', 'get_carpool']);
const hasText = (v: unknown, text: string): boolean => (v && typeof v === 'object' ? Object.values(v).some((x) => hasText(x, text)) : v === text);

/** 先按名字在订阅里查、没查到，后来用插件操作办成了同一个名字的事：那次查询不算没完成。只认只读查询 */
function foundInPlugin(f: ToolFailure, input: unknown): boolean {
  const ref = f.args.subscription;
  return LOOKUPS.has(f.name) && typeof ref === 'string' && !!ref && hasText(input, ref);
}

/** Recover a failed operation only when the same tool, target and dated operation succeeds. */
export function remainingFailures(failures: ToolFailure[], name: string, args: Record<string, unknown>, result: unknown): ToolFailure[] {
  const r = (result ?? {}) as {
    subscription?: { id?: string; name?: string };
    created?: { id?: string; name?: string };
    after?: { id?: string; name?: string };
    id?: string;
    name?: string;
  };
  const refs = (a: Record<string, unknown>): unknown[] => {
    const s = a.subscription;
    return typeof s === 'object' && s ? [(s as { id?: string }).id, (s as { name?: string }).name] : [s, a.method, a.person, a.name];
  };
  const identities = new Set(
    [...refs(args), r.subscription?.id, r.subscription?.name, r.created?.id, r.created?.name, r.after?.id, r.after?.name, r.id, r.name].filter(Boolean),
  );
  const selector = (a: Record<string, unknown>) =>
    Object.fromEntries([
      ...['action', 'member', 'at', 'from', 'original_from', 'date', 'replace', 'delete', 'charge', 'periods', 'top_up_index', 'top_up_action']
        .filter((k) => a[k] !== undefined)
        .map((k) => [k, a[k]]),
      ['fields', Object.keys((a.set ?? {}) as object).sort()],
    ]);
  return failures.filter((f) => {
    if (name === 'run_plugin_tool' && foundInPlugin(f, args.input)) return false;
    if (f.name !== name) return true;
    // 插件操作的目标在各自的 input 里，宿主不认识字段含义：文字项都相同才算同一件事做成了，否则如实留着未完成
    if (name === 'run_plugin_tool' && f.args.input) return !samePluginCall(f, args);
    // Malformed JSON has no recoverable target/selector. A valid retry of that tool resolves it.
    if (!Object.keys(f.args).length) return false;
    // A schema violation is corrected by adding or moving fields: the retry must keep every selector the
    // failed call did give (same date, member, action …) but may add the ones it was missing.
    if (f.kind === 'input') {
      const failed = selector(f.args);
      const retry = selector(args);
      if (Object.entries(failed).some(([k, v]) => k !== 'fields' && canonical(v) !== canonical(retry[k]))) return true;
    } else if (canonical(selector(f.args)) !== canonical(selector(args))) return true;
    const targets = refs(f.args).filter(Boolean);
    return targets.length > 0 && !targets.some((target) => identities.has(target));
  });
}

/**
 * Classify a failed call. Only an unknown tool is a pure protocol slip; malformed arguments to a real (possibly write)
 * tool stay unresolved until a valid retry of that tool succeeds, so a final reply cannot hide an unfinished write.
 */
export function failureKind(toolFound: boolean, malformedArgs: boolean, error: unknown): ToolFailure['kind'] {
  if (!toolFound) return 'protocol';
  return !malformedArgs && (error as { code?: unknown } | null)?.code === INVALID_INPUT ? 'input' : undefined;
}

/**
 * Protocol failures (an unknown tool) say nothing about the user's request once the model moved on:
 * drop them when a later tool call succeeded or the turn ended with a final reply.
 */
export function settleProtocolFailures(failures: ToolFailure[], lastSuccessRound: number, finalReply: boolean): ToolFailure[] {
  return failures.filter((f) => f.kind !== 'protocol' || !(finalReply || lastSuccessRound > (f.round ?? Infinity)));
}

/** Stop a dependent confirmation batch at the first failure or unverified write. */
export async function confirmInOrder<T>(items: T[], confirm: (item: T) => Promise<boolean>): Promise<void> {
  for (const item of items) if (!(await confirm(item))) break;
}

export interface ProposalLike {
  kind: 'proposal';
  id: string;
  tool: string;
  args: Record<string, unknown>;
  preview?: { subscription?: { id?: string } };
  state: string;
}

// Dates can be the very thing the model is correcting. Keep both cards
// individually reviewable, but never approve both with one click.
export function duplicateCreation(parts: readonly ProposalLike[]): string | undefined {
  const seen = new Set<string>();
  for (const p of parts) {
    if (p.tool !== 'create_subscription' || p.state === 'dismissed' || p.state === 'superseded') continue;
    const name = String(p.args.name ?? '').trim();
    if (!name) continue;
    const key = JSON.stringify([
      name.toLowerCase(),
      String(p.args.account ?? '')
        .trim()
        .toLowerCase(),
    ]);
    if (seen.has(key)) return name;
    seen.add(key);
  }
  return undefined;
}

function proposalSubId(p: ProposalLike): string | undefined {
  const fromPreview = p.preview?.subscription?.id;
  if (fromPreview) return fromPreview;
  const sub = p.args.subscription;
  if (typeof sub === 'string' && sub) return sub;
  if (sub && typeof sub === 'object' && typeof (sub as { id?: unknown }).id === 'string') return (sub as { id: string }).id;
  if (typeof p.args.id === 'string' && p.args.id) return p.args.id;
  return undefined;
}

function proposalEntityKey(p: ProposalLike): string | undefined {
  const subId = proposalSubId(p);
  if (subId) return `sub:${subId}`;
  if (typeof p.args.method === 'string' && p.args.method) return `method:${p.args.method}`;
  if (typeof p.args.person === 'string' && p.args.person) return `person:${p.args.person}`;
  if (typeof p.args.category === 'string' && p.args.category) return `cat:${p.args.category}`;
  if (typeof p.args.file === 'string' && p.args.file) return `file:${p.args.file}`;
  return undefined;
}

function proposalOpKey(p: ProposalLike): string {
  if (p.tool === 'set_status') return '';
  const keys = ['action', 'member', 'at', 'from', 'original_from', 'date', 'replace', 'delete', 'charge', 'periods', 'top_up_index', 'top_up_action'];
  return canonical(Object.fromEntries(keys.filter((k) => p.args[k] !== undefined).map((k) => [k, p.args[k]])));
}

/**
 * Mark earlier unapplied proposals as superseded when a newer draft replaces them:
 * - A newer `save_subscription` targeting subscription S supersedes any earlier pending/error draft on S
 *   (across earlier turns or earlier in the same turn, except a `create_subscription` that created S).
 * - Across different turns, a newer draft using the same tool on the same target (and same dated operation
 *   when applicable) supersedes the earlier unapplied draft so stale cards cannot be confirmed by mistake.
 */
export function shouldSupersede(earlier: ProposalLike, newer: ProposalLike, sameTurn: boolean): boolean {
  if (earlier.state !== 'pending' && earlier.state !== 'error') return false;
  if (earlier.id === newer.id) return false;
  const earlierSub = proposalSubId(earlier);
  const newerSub = proposalSubId(newer);
  if (newer.tool === 'save_subscription' && newerSub && earlierSub === newerSub) {
    if (sameTurn && earlier.tool === 'create_subscription') return false;
    return true;
  }
  if (sameTurn) return false;
  if (earlier.tool !== newer.tool) return false;
  const eKey = proposalEntityKey(earlier);
  const nKey = proposalEntityKey(newer);
  if (!eKey || eKey !== nKey) return false;
  // An edit to a different field is a separate request. Only retire a card
  // when all of its changes are covered by the replacement.
  if (earlier.args.set && newer.args.set) {
    const next = newer.args.set as Record<string, unknown>;
    if (Object.keys(earlier.args.set).some((key) => !Object.hasOwn(next, key))) return false;
    if (Object.hasOwn(earlier.args.set, 'tags') && (newer.args.tags_mode === 'add' || newer.args.tags_mode === 'remove')) return false;
    const prevPerk = (earlier.args.set as Record<string, unknown>).perk_patch as Record<string, unknown> | undefined;
    if (prevPerk) {
      const nextPerk = next.perk_patch as Record<string, unknown>;
      if (prevPerk.id !== nextPerk?.id || (!nextPerk.remove && Object.keys(prevPerk).some((k) => !Object.hasOwn(nextPerk, k)))) return false;
    }
  }
  if (earlier.tool === 'save_share_member' || earlier.tool === 'set_proxy') {
    if (Object.keys(earlier.args).some((k) => k !== '_review' && !Object.hasOwn(newer.args, k))) return false;
    if (Array.isArray(earlier.args.period_dues)) {
      const dues = newer.args.period_dues;
      if (!Array.isArray(dues) || earlier.args.period_dues.some((old) => !dues.some((next) => old.from === next.from))) return false;
    }
  }
  return proposalOpKey(earlier) === proposalOpKey(newer);
}
