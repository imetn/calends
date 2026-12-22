// Tier 3 事件投递（plugin_outbox）：默认关闭。只有 Tier 3、已启用、清单声明了 remote.outbox、且用户在插件设置里
// 亲手打开投递（userConfig.outboxEnabled === true，安装包不能预设）的插件才会收到事件。没有这样的插件时一行都不写。
// 事件先落库再由定时任务游标式投递：每轮最多 10 次（Cloudflare 免费版的子请求预算），失败按 1m、5m、15m、1h、6h 退避，
// 连续 5 次失败转为死信（status = 'dead'），由用户在插件设置里重试或清空。投递内容经 maskForPlugin 按授权投影。
import { todayIn } from '../../shared/billing.ts';
import { maskForPlugin } from '../../shared/plugin-mask.ts';
import type { OutboxEvent } from '../../shared/plugin-contract.ts';
import type { AppState } from '../../shared/types.ts';
import type { Env } from '../env.ts';
import { EgressError } from '../egress.ts';
import { HttpError } from '../http.ts';
import { loadState } from '../store.ts';
import { knownRevokedIds } from './github.ts';
import { callRemote, hasRemoteHook } from './remote.ts';
import { OUTBOX_REV_KEY, REV_KEY } from './schema.ts';
import { guardFailure, guardStmt, listPlugins, type InstalledPlugin } from './store.ts';

/** 每轮定时任务最多投递几次：每次投递是一个子请求，免费版每次调用总共只有 50 个 */
export const OUTBOX_BUDGET = 10;
export const OUTBOX_MAX_ATTEMPTS = 5;
export const OUTBOX_BACKOFF_MS = [60_000, 5 * 60_000, 15 * 60_000, 3_600_000, 6 * 3_600_000] as const;
/** 每个插件排队中的事件上限：远端长期不可用时不让表无限增长 */
export const OUTBOX_MAX_PENDING = 500;
const PAYLOAD_MAX_BYTES = 256 * 1024;

const enc = new TextEncoder();

/** 用户亲手打开了事件投递的 Tier 3 插件 */
export const outboxEnabled = (p: InstalledPlugin) => hasRemoteHook(p, 'outbox') && p.userConfig.outboxEnabled === true;

/** 打开了投递且未被吊销的插件；读库或读吊销名单失败时抛出，本轮不投也不推进游标 */
async function optedIn(env: Env): Promise<{ rev: number; plugins: InstalledPlugin[] }> {
  const { rev, plugins } = await listPlugins(env);
  const on = plugins.filter(outboxEnabled);
  if (!on.length) return { rev, plugins: [] };
  const revoked = await knownRevokedIds(env);
  return { rev, plugins: on.filter((p) => !revoked.has(p.id)) };
}

/** 把一个事件排进订阅了它的插件的队列。数据按各插件授权投影（cron 上下文）；超过 256 KiB 时只发事件本身。每个插件一组语句。
 * 每个事件都带全量投影，后一条覆盖前一条：队列满时丢最早的一条，最新状态一定排得进去 */
function eventStmts(env: Env, plugins: InstalledPlugin[], eventType: OutboxEvent, state: AppState, detail: Record<string, unknown>, now: number) {
  const at = new Date(now).toISOString();
  const today = todayIn(state.settings.timezone);
  return plugins
    .filter((p) => p.manifest.contributes.remote!.outbox!.events.includes(eventType))
    .map((p) => {
      // 只有声明了 cron 上下文的插件才拿得到账本投影；否则只发事件本身
      const data = maskForPlugin(state, p.grantedCaps.contexts.includes('cron') ? p.grantedCaps.data : [], 'cron', { today });
      let payload = JSON.stringify({ event: eventType, at, data, detail });
      if (enc.encode(payload).byteLength > PAYLOAD_MAX_BYTES) payload = JSON.stringify({ event: eventType, at, truncated: true });
      return [
        env.DB.prepare(
          `DELETE FROM plugin_outbox WHERE id IN (SELECT id FROM plugin_outbox WHERE plugin_id = ?1 AND status = 'pending' ORDER BY created_at DESC, id DESC LIMIT -1 OFFSET ?2)`,
        ).bind(p.id, OUTBOX_MAX_PENDING - 1),
        env.DB.prepare(
          `INSERT INTO plugin_outbox (id, plugin_id, event_type, payload, status, attempts, next_at, created_at, updated_at)
           VALUES (?1, ?2, ?3, ?4, 'pending', 0, ?5, ?5, ?5)`,
        ).bind(crypto.randomUUID(), p.id, eventType, payload, at),
      ];
    });
}

/**
 * 定时任务：账本自上次投递以来有改动时排一条 ledger.changed；没有打开投递的插件时什么都不做。返回排进几条。
 * 投递游标与入队同一个事务，并核对两件事：插件改动版本没变（换来源、关投递之后，旧授权算出的数据不得再入队；
 * 刚打开投递的插件也不在这份名单里，游标不能替它往前走），
 * 游标没变（两个定时任务同时跑只排一次；游标先于账本读取，所以只会往前走）。任一不符整批不写，留给下一轮。游标是运行状态，不推进 plugin_rev，也不进备份。
 */
export async function scheduledPluginEvents(env: Env, now = Date.now()): Promise<number> {
  const { rev, plugins } = await optedIn(env);
  if (!plugins.length) return 0;
  const cursor = await env.DB.prepare('SELECT value FROM kv WHERE key = ?1').bind(OUTBOX_REV_KEY).first<{ value: string }>();
  const state = await loadState(env, false);
  if (cursor && Number(cursor.value) === state.rev) return 0;
  const events = eventStmts(env, plugins, 'ledger.changed', state, { rev: state.rev }, now);
  try {
    await env.DB.batch([
      guardStmt(env, 'cas', '(SELECT value FROM kv WHERE key = ?1) IS NOT ?2', OUTBOX_REV_KEY, cursor?.value ?? null),
      guardStmt(env, 'live', '(SELECT CAST(value AS INTEGER) FROM kv WHERE key = ?1) IS NOT ?2', REV_KEY, rev),
      ...events.flat(),
      env.DB.prepare(
        "INSERT INTO kv (key, value, updated_at) VALUES (?1, ?2, datetime('now')) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
      ).bind(OUTBOX_REV_KEY, String(state.rev)),
    ]);
  } catch (e) {
    if (guardFailure(e)) return 0;
    throw e;
  }
  return events.length;
}

export interface FlushResult {
  delivered: number;
  retried: number;
  dead: number;
  /** 熔断打开、本轮没有发出的 */
  deferred: number;
}

interface OutboxRow {
  id: string;
  plugin_id: string;
  event_type: string;
  payload: string;
  attempts: number;
}

/** 失败后的下一次时间：第 n 次失败等 OUTBOX_BACKOFF_MS[n-1] */
export const backoffMs = (attempts: number) => OUTBOX_BACKOFF_MS[Math.min(Math.max(attempts, 1), OUTBOX_BACKOFF_MS.length) - 1];

/**
 * 投递到期的事件：按 next_at、id 游标取，最多 OUTBOX_BUDGET 条。成功即删除；失败计次并退避，第 5 次失败转死信。
 * 某个主机的熔断打开时，这一轮跳过它剩下的事件，推迟一分钟、不计失败次数。
 */
export async function flushPluginOutbox(env: Env, now = Date.now()): Promise<FlushResult> {
  const result: FlushResult = { delivered: 0, retried: 0, dead: 0, deferred: 0 };
  const { plugins } = await optedIn(env);
  if (!plugins.length) return result;
  const byId = new Map(plugins.map((p) => [p.id, p]));
  const nowIso = new Date(now).toISOString();
  const rows = (
    await env.DB.prepare(
      `SELECT id, plugin_id, event_type, payload, attempts FROM plugin_outbox
       WHERE status = 'pending' AND next_at <= ?1 AND plugin_id IN (SELECT value FROM json_each(?2))
       ORDER BY next_at, id LIMIT ?3`,
    )
      .bind(nowIso, JSON.stringify([...byId.keys()]), OUTBOX_BUDGET)
      .all<OutboxRow>()
  ).results;
  const openHosts = new Set<string>();
  for (const r of rows) {
    const p = byId.get(r.plugin_id)!;
    const host = new URL(p.manifest.contributes.remote!.outbox!.endpoint).hostname;
    const defer = () =>
      env.DB.prepare('UPDATE plugin_outbox SET next_at = ?2, updated_at = ?3 WHERE id = ?1')
        .bind(r.id, new Date(now + 60_000).toISOString(), nowIso)
        .run();
    // 发出前再核对一次：这一轮中途关了投递、停用、换了来源或清了队列的，不再发
    const still = await env.DB.prepare(
      "SELECT 1 AS x FROM plugin_outbox o JOIN plugins p ON p.id = o.plugin_id WHERE o.id = ?1 AND o.status = 'pending' AND p.etag = ?2 AND p.status = 'enabled'",
    )
      .bind(r.id, p.etag)
      .first();
    if (!still) continue;
    if (openHosts.has(host)) {
      await defer();
      result.deferred++;
      continue;
    }
    try {
      await callRemote(env, p, 'outbox', { id: r.id, event: r.event_type, payload: JSON.parse(r.payload) }, { maxBytes: 16 * 1024 });
      await env.DB.prepare('DELETE FROM plugin_outbox WHERE id = ?1').bind(r.id).run();
      result.delivered++;
    } catch (e) {
      if (e instanceof EgressError && e.code === 'circuit-open') {
        openHosts.add(host);
        await defer();
        result.deferred++;
        continue;
      }
      const attempts = r.attempts + 1;
      const error = (e instanceof HttpError || e instanceof Error ? e.message : String(e)).slice(0, 300);
      if (attempts >= OUTBOX_MAX_ATTEMPTS) {
        await env.DB.prepare("UPDATE plugin_outbox SET status = 'dead', attempts = ?2, last_error = ?3, updated_at = ?4 WHERE id = ?1")
          .bind(r.id, attempts, error, nowIso)
          .run();
        result.dead++;
      } else {
        await env.DB.prepare('UPDATE plugin_outbox SET attempts = ?2, last_error = ?3, next_at = ?4, updated_at = ?5 WHERE id = ?1')
          .bind(r.id, attempts, error, new Date(now + backoffMs(attempts)).toISOString(), nowIso)
          .run();
        result.retried++;
      }
    }
  }
  return result;
}

export interface OutboxView {
  enabled: boolean;
  pending: number;
  dead: number;
  items: Array<{ id: string; eventType: string; status: string; attempts: number; nextAt: string; lastError?: string; createdAt: string }>;
}

export async function viewOutbox(env: Env, p: InstalledPlugin): Promise<OutboxView> {
  const [counts, items] = await env.DB.batch([
    env.DB.prepare(
      "SELECT SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending, SUM(CASE WHEN status = 'dead' THEN 1 ELSE 0 END) AS dead FROM plugin_outbox WHERE plugin_id = ?1",
    ).bind(p.id),
    env.DB.prepare(
      'SELECT id, event_type, status, attempts, next_at, last_error, created_at FROM plugin_outbox WHERE plugin_id = ?1 ORDER BY created_at DESC, id LIMIT 50',
    ).bind(p.id),
  ]);
  const c = (counts as D1Result<{ pending: number | null; dead: number | null }>).results[0];
  return {
    enabled: outboxEnabled(p),
    pending: c?.pending ?? 0,
    dead: c?.dead ?? 0,
    items: (
      items as D1Result<{ id: string; event_type: string; status: string; attempts: number; next_at: string; last_error: string | null; created_at: string }>
    ).results.map((r) => ({
      id: r.id,
      eventType: r.event_type,
      status: r.status,
      attempts: r.attempts,
      nextAt: r.next_at,
      ...(r.last_error ? { lastError: r.last_error } : {}),
      createdAt: r.created_at,
    })),
  };
}

/** 死信重新排队：计次清零，马上可投 */
export async function retryOutbox(env: Env, pluginId: string, now = Date.now()): Promise<number> {
  const at = new Date(now).toISOString();
  const res = await env.DB.prepare(
    "UPDATE plugin_outbox SET status = 'pending', attempts = 0, next_at = ?2, last_error = NULL, updated_at = ?2 WHERE plugin_id = ?1 AND status = 'dead'",
  )
    .bind(pluginId, at)
    .run();
  return Number(res.meta?.changes ?? 0);
}

/** 清空死信 */
export async function clearOutbox(env: Env, pluginId: string): Promise<number> {
  const res = await env.DB.prepare("DELETE FROM plugin_outbox WHERE plugin_id = ?1 AND status = 'dead'").bind(pluginId).run();
  return Number(res.meta?.changes ?? 0);
}
