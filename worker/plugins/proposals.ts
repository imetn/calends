// 受控改账提案（Proposal）：插件页面只能提出「建议」，宿主用自己的 MCP 写工具 dry_run 算出差异，
// 用户在原生确认卡上逐次确认后，才经同一个工具真正写入。插件不能提供任何展示文案，v1 只开放四个非破坏性动作。
// 票据一次性：随机 ID、10 分钟有效、绑定目标订阅的 updatedAt 与差异哈希；确认时把「标记已用」与账本写入放进同一个 D1 batch，
// 并发或重复确认最多执行一次。每个插件每小时最多 20 个提案。
import { TOOLS } from '../ai/mcp-tools.ts';
import { confirmationArgs } from '../ai/assistant.ts';
import type { Tool, ToolCtx } from '../ai/tool-kit.ts';
import type { AppState, Subscription } from '../../shared/types.ts';
import type { Env } from '../env.ts';
import { HttpError } from '../http.ts';
import { RevConflictError, loadState, saveLedgerEdit } from '../store.ts';
import { WriteConflict } from '../write-guard.ts';
import { canonicalJson, listPlugins, sha256Hex, type InstalledPlugin } from './store.ts';

/** v1 开放的动作：都只新增或修改，不删除任何东西 */
export const PROPOSAL_ACTIONS = ['create_subscription', 'update_subscription', 'record_payment', 'record_receivable'] as const;
export type ProposalAction = (typeof PROPOSAL_ACTIONS)[number];
export const PROPOSAL_TTL_MS = 10 * 60_000;
export const PROPOSAL_RATE_LIMIT = 20;
const ARGS_MAX_BYTES = 16 * 1024;

const bad = (msg: string, code: string, status = 400) => new HttpError(status, msg, code);
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

export interface DiffEntry {
  field: string;
  before?: unknown;
  after?: unknown;
  /** 数组字段（付款、阶段、应收等）只列新增与删除的条目数 */
  added?: unknown[];
  removed?: number;
}

export interface ProposalView {
  proposalId: string;
  pluginId: string;
  pluginName: string;
  action: ProposalAction;
  summary: { subscriptionId: string; subscriptionName: string; isNew: boolean };
  diff: DiffEntry[];
  expiresAt: string;
}

const canWrite = (p: InstalledPlugin | undefined): p is InstalledPlugin =>
  !!p && p.status === 'enabled' && p.tier >= 2 && p.grantedCaps.writes.includes('proposal:write');

async function proposer(env: Env, pluginId: string): Promise<InstalledPlugin> {
  const p = (await listPlugins(env)).plugins.find((x) => x.id === pluginId);
  if (!canWrite(p)) throw bad('plugin may not propose changes', 'forbidden', 403);
  return p;
}

const toolOf = (action: string): Tool => {
  if (!(PROPOSAL_ACTIONS as readonly string[]).includes(action)) throw bad('action not allowed', 'action_forbidden', 403);
  return TOOLS.find((x) => x.name === action)!;
};

/** 按动作收紧参数：去掉 dry_run，不许改写或删除既有记录 */
function cleanArgs(action: ProposalAction, raw: unknown): Record<string, unknown> {
  if (!isObj(raw)) throw bad('args must be an object', 'invalid_request');
  const text = JSON.stringify(raw);
  if (new TextEncoder().encode(text).byteLength > ARGS_MAX_BYTES) throw bad('args too large', 'too_large', 413);
  const args = JSON.parse(text, (k, v) => (k === '__proto__' || k === 'constructor' || k === 'prototype' ? undefined : v)) as Record<string, unknown>;
  delete args.dry_run;
  if (action === 'record_payment' && args.replace !== undefined) throw bad('replacing a payment is not allowed', 'action_forbidden', 403);
  if (action === 'update_subscription' && isObj(args.set)) {
    if (args.set.settlement === null) throw bad('clearing separate settlement is not allowed', 'action_forbidden', 403);
    if (args.set.shift_billing !== undefined && args.set.shift_billing !== false) throw bad('shifting billing anchor is not allowed', 'action_forbidden', 403);
  }
  if (action === 'record_receivable') {
    const a = args.action ?? 'record';
    if (a !== 'record' && a !== 'waive') throw bad('only record and waive are allowed', 'action_forbidden', 403);
    if (args.id !== undefined) throw bad('record id is assigned by the host', 'action_forbidden', 403);
  }
  if (action === 'create_subscription' && args.id !== undefined) throw bad('subscription id is assigned by the host', 'action_forbidden', 403);
  return args;
}

/** 数组字段的差异：按规范 JSON 比较条目 */
function arrayDiff(before: unknown[], after: unknown[]): Pick<DiffEntry, 'added' | 'removed'> {
  const b = before.map(canonicalJson);
  const a = after.map(canonicalJson);
  const added = after.filter((_, i) => !b.includes(a[i])).slice(0, 10);
  const removed = before.filter((_, i) => !a.includes(b[i])).length;
  return { added, ...(removed ? { removed } : {}) };
}

/** 订阅前后的字段差异（宿主生成）；updatedAt / createdAt 不算，避免跨午夜确认误报冲突 */
export function diffSubscription(before: Subscription | undefined, after: Subscription): DiffEntry[] {
  const b = (before ?? {}) as Record<string, unknown>;
  const a = after as unknown as Record<string, unknown>;
  const keys = [...new Set([...Object.keys(b), ...Object.keys(a)])].filter((k) => k !== 'updatedAt' && k !== 'createdAt').sort();
  const out: DiffEntry[] = [];
  for (const k of keys) {
    if (canonicalJson(b[k]) === canonicalJson(a[k])) continue;
    if (Array.isArray(b[k]) || Array.isArray(a[k])) out.push({ field: k, ...arrayDiff((b[k] as unknown[]) ?? [], (a[k] as unknown[]) ?? []) });
    else out.push({ field: k, ...(b[k] !== undefined ? { before: b[k] } : {}), ...(a[k] !== undefined ? { after: a[k] } : {}) });
  }
  return out;
}

interface Preview {
  args: Record<string, unknown>;
  before?: Subscription;
  after: Subscription;
  diff: DiffEntry[];
}

/** 跑宿主自己的 dry_run：只允许改动恰好一条订阅，不许顺带建分类、改设置或删任何东西 */
async function preview(env: Env, tool: Tool, args: Record<string, unknown>, st: AppState): Promise<Preview> {
  const ctx: ToolCtx = {
    env,
    overlay: new Map(),
    access: { client: 'assistant', scope: 'write' },
    store: { loadState: async () => st, saveLedgerEdit: async () => Promise.reject(new Error('preview only')) },
  };
  let result: unknown;
  try {
    result = await tool.run({ ...args, dry_run: true }, ctx);
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw bad(e instanceof Error ? e.message : String(e), 'invalid_proposal');
  }
  const changed = [...ctx.overlay!.entries()];
  if (changed.length !== 1 || !changed[0][1] || (ctx.draftState && Object.keys(ctx.draftState).length))
    throw bad('a proposal must change exactly one subscription', 'proposal_scope');
  const after = changed[0][1];
  const before = st.subscriptions.find((s) => s.id === after.id);
  const frozen = confirmationArgs(tool.name, args, result);
  // 名字或模糊引用一律钉成订阅 ID：确认时不能因同名订阅指向另一条
  if (tool.name !== 'create_subscription') frozen.subscription = after.id;
  return { args: frozen, before, after, diff: diffSubscription(before, after) };
}

const payloadHash = (action: string, args: unknown, diff: unknown) => sha256Hex(canonicalJson({ action, args, diff }));

/** 提一个提案：校验、限流、跑 dry_run，存下票据；返回的一切文字都由宿主生成 */
export async function createProposal(env: Env, pluginId: string, body: unknown, now = Date.now()): Promise<ProposalView> {
  const p = await proposer(env, pluginId);
  if (!isObj(body) || typeof body.action !== 'string') throw bad('invalid proposal', 'invalid_request');
  const tool = toolOf(body.action);
  const action = tool.name as ProposalAction;
  const args = cleanArgs(action, body.args);
  const st = await loadState(env, false);
  const pv = await preview(env, tool, args, st);
  const id = crypto.randomUUID();
  const expiresAt = new Date(now + PROPOSAL_TTL_MS).toISOString();
  const hash = await payloadHash(action, pv.args, pv.diff);
  const payload = { args: pv.args, diff: pv.diff, summary: { name: pv.after.name, isNew: !pv.before } };
  // 限流与写入同一条语句：并发提交也数得准
  const res = await env.DB.prepare(
    `INSERT INTO plugin_proposals (id, plugin_id, action, target_id, target_updated_at, payload_hash, payload, expires_at, used_at, created_at)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, NULL, ?9
     WHERE (SELECT COUNT(*) FROM plugin_proposals WHERE plugin_id = ?2 AND created_at > ?10) < ?11`,
  )
    .bind(
      id,
      p.id,
      action,
      pv.after.id,
      pv.before ? (pv.before.updatedAt ?? '') : null,
      hash,
      JSON.stringify(payload),
      expiresAt,
      new Date(now).toISOString(),
      new Date(now - 3_600_000).toISOString(),
      PROPOSAL_RATE_LIMIT,
    )
    .run();
  if (!res.meta?.changes) throw bad('too many proposals, try again later', 'rate_limited', 429);
  return {
    proposalId: id,
    pluginId: p.id,
    pluginName: p.manifest.name,
    action,
    summary: { subscriptionId: pv.after.id, subscriptionName: pv.after.name, isNew: !pv.before },
    diff: pv.diff,
    expiresAt,
  };
}

interface ProposalRow {
  id: string;
  plugin_id: string;
  action: string;
  target_id: string | null;
  target_updated_at: string | null;
  payload_hash: string;
  payload: string;
  expires_at: string;
  used_at: string | null;
}

async function liveProposal(env: Env, proposalId: string, now: number): Promise<ProposalRow> {
  if (!/^[0-9a-f-]{36}$/.test(proposalId)) throw bad('proposal not found', 'not_found', 404);
  const row = await env.DB.prepare('SELECT * FROM plugin_proposals WHERE id = ?1').bind(proposalId).first<ProposalRow>();
  if (!row) throw bad('proposal not found', 'not_found', 404);
  if (row.used_at) throw bad('proposal already used', 'proposal_used', 409);
  if (row.expires_at <= new Date(now).toISOString()) throw bad('proposal expired', 'proposal_expired', 410);
  return row;
}

/** 同一 batch 里的票据守卫：已用或过期时插入重复主键让整批（含账本写入）回滚，然后标记已用 */
const ticketStmts = (env: Env, id: string, nowIso: string): D1PreparedStatement[] => [
  env.DB.prepare(
    "INSERT INTO plugin_meta (key, value, updated_at) SELECT 'plugin_rev', '0', '' WHERE NOT EXISTS (SELECT 1 FROM plugin_proposals WHERE id = ?1 AND used_at IS NULL AND expires_at > ?2)",
  ).bind(id, nowIso),
  env.DB.prepare("UPDATE plugin_proposals SET used_at = datetime('now') WHERE id = ?1 AND used_at IS NULL").bind(id),
];

const isUsedConflict = (e: unknown) => /plugin_meta\.key/.test(String((e as { message?: unknown })?.message ?? e));

/**
 * 用户确认：插件仍启用且有 proposal:write、票据未用未过期、目标订阅的 updatedAt 没变、重算的差异哈希与票据一致，
 * 才经同一个工具真正写入；票据标记与账本写入同事务。任何一项不符都不写入。
 */
export async function confirmProposal(env: Env, proposalId: string, now = Date.now()): Promise<{ confirmed: true; proposalId: string }> {
  const row = await liveProposal(env, proposalId, now);
  await proposer(env, row.plugin_id);
  const tool = toolOf(row.action);
  const { args } = JSON.parse(row.payload) as { args: Record<string, unknown> };
  const st = await loadState(env, false);
  const target = st.subscriptions.find((s) => s.id === row.target_id);
  if (row.target_updated_at === null ? !!target : !target || (target.updatedAt ?? '') !== row.target_updated_at)
    throw bad('the subscription changed after this proposal was made', 'write_conflict', 409);
  const pv = await preview(env, tool, args, st);
  if ((await payloadHash(row.action, pv.args, pv.diff)) !== row.payload_hash) throw bad('the proposal no longer matches the ledger', 'write_conflict', 409);
  const nowIso = new Date(now).toISOString();
  let wrote = false;
  const ctx: ToolCtx = {
    env,
    access: { client: 'assistant', scope: 'write' },
    store: {
      loadState: async () => st,
      saveLedgerEdit: async (patch, deletedMethods, deletedSubscriptions) => {
        if (deletedMethods.length || deletedSubscriptions.length) throw bad('a proposal may not delete anything', 'action_forbidden', 403);
        await saveLedgerEdit(env, patch, deletedMethods, deletedSubscriptions, st.rev, ticketStmts(env, row.id, nowIso));
        wrote = true;
      },
    },
  };
  try {
    await tool.run({ ...pv.args, dry_run: false }, ctx);
  } catch (e) {
    if (isUsedConflict(e)) throw bad('proposal already used', 'proposal_used', 409);
    if (e instanceof RevConflictError || e instanceof WriteConflict) throw bad('the ledger changed, try again', 'write_conflict', 409);
    if (e instanceof HttpError) throw e;
    throw bad(e instanceof Error ? e.message : String(e), 'invalid_proposal');
  }
  if (!wrote) {
    const r = await env.DB.batch(ticketStmts(env, row.id, nowIso)).catch(() => undefined);
    if (!r) throw bad('proposal already used', 'proposal_used', 409);
  }
  return { confirmed: true, proposalId: row.id };
}

/** 用户拒绝：票据作废，不写账本 */
export async function rejectProposal(env: Env, proposalId: string): Promise<{ confirmed: false; proposalId: string }> {
  if (!/^[0-9a-f-]{36}$/.test(proposalId)) throw bad('proposal not found', 'not_found', 404);
  await env.DB.prepare("UPDATE plugin_proposals SET used_at = datetime('now') WHERE id = ?1 AND used_at IS NULL").bind(proposalId).run();
  return { confirmed: false, proposalId };
}
