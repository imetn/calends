import { addDays, addMonths, cashChargesBetween, historyStart, todayIn } from '../shared/billing.ts';
import { resolveState } from '../shared/bundle.ts';
import { CURRENCIES } from '../shared/format.ts';
import { FX_SOURCES } from '../shared/fx.ts';
import type { AppState, FxHistory, FxTable } from '../shared/types.ts';
import type { Env } from './env.ts';
import { FIAT_KEEP, HISTORY_FX_ADAPTERS, LIVE_FX_ADAPTERS } from './integrations/fx.ts';
import { getFx, getSettings, loadState, saveFxChanges } from './store.ts';

/** 账本里任何金额字段用到的币种（订阅、分段、实扣、成员、代付、账户、合租收款币种等），按字段名收集，新增字段不会漏 */
function usedCodes(v: unknown, out: Set<string>, key = ''): void {
  if (typeof v === 'string') {
    if (/(currency|ccy)$/i.test(key) && /^[A-Z]{3}$/.test(v)) out.add(v);
  } else if (Array.isArray(v)) for (const x of v) usedCodes(x, out, key);
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) usedCodes(x, out, k);
}

/** 下发给客户端的历史币种：常用列表 + 账本里实际用到的全部币种 */
export function keepSet(state: Pick<AppState, 'subscriptions' | 'methods' | 'settings'> & { people?: AppState['people'] }): Set<string> {
  const out = new Set([...CURRENCIES, 'USD', 'CNY', state.settings.baseCurrency]);
  usedCodes([state.subscriptions, state.methods, state.people ?? [], state.settings], out);
  return out;
}

/** 账本实际引用的币种（不含仅用于界面展示的常用币种），用于判定历史汇率是否缺币种需待修复 */
export function ledgerCurrencies(state: Pick<AppState, 'subscriptions' | 'methods' | 'settings'> & { people?: AppState['people'] }): Set<string> {
  const out = new Set(['USD', state.settings.baseCurrency]);
  usedCodes([state.subscriptions, state.methods, state.people ?? [], state.settings], out);
  return out;
}

/** 入库的币种：汇率接口当前支持的全部 + 已用到的；汇率表不全（兜底表）时不过滤，免得之后反复重抓 */
export function storeSet(state: AppState): Set<string> | undefined {
  const codes = Object.keys(state.fx.rates);
  return codes.length >= 100 ? new Set([...codes, ...keepSet(state)]) : undefined;
}

/** 需要历史汇率的日期：所有已发生的扣款日、每个月末（MRR 走势）、余额校准日 */
function neededDates(state: AppState): string[] {
  state = resolveState(state);
  const today = todayIn(state.settings.timezone);
  const set = new Set<string>();
  let first = today;
  for (const s of state.subscriptions) {
    if (historyStart(s) < first) first = historyStart(s);
    for (const c of cashChargesBetween(s, historyStart(s), today, today)) set.add(c.date);
  }
  for (const m of state.methods) if (m.balanceAsOf && m.balanceAsOf <= today) set.add(m.balanceAsOf);
  if (!state.subscriptions.length && !set.size) return [];
  for (let d = first.slice(0, 8) + '01'; d <= today; d = addMonths(d, 1)) {
    const end = addDays(addMonths(d, 1), -1);
    set.add(end < today ? end : today);
  }
  return [...set].sort();
}

export const validFxRate = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;

/** 安全解析数据库里的 fx_daily.rates：损坏 JSON 或非对象返回 ok=false，正常对象仅保留有限正数汇率 */
export function parseStoredRates(raw: string): {
  ok: boolean;
  rates: Record<string, number>;
  hasInvalid: boolean;
} {
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, rates: {}, hasInvalid: true };
    }
    const rates: Record<string, number> = {};
    let hasInvalid = false;
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (validFxRate(v)) rates[k] = v;
      else hasInvalid = true;
    }
    return { ok: true, rates, hasInvalid };
  } catch {
    return { ok: false, rates: {}, hasInvalid: true };
  }
}

export function slimFxHistory(rows: Array<{ date: string; rates: string }>, keep: Set<string>): FxHistory {
  const out: FxHistory = {};
  for (const r of rows) {
    const p = parseStoredRates(r.rates);
    if (!p.ok) continue;
    const slim: Record<string, number> = {};
    for (const c of keep) if (p.rates[c]) slim[c] = p.rates[c];
    out[r.date] = slim;
  }
  return out;
}

/** 写入某一天的历史汇率；同一天已有时覆盖 */
export function putFxDayStmt(env: Env, date: string, rates: Record<string, number>, source: string): D1PreparedStatement {
  return env.DB.prepare(
    'INSERT INTO fx_daily (date, rates, source) VALUES (?1, ?2, ?3) ON CONFLICT(date) DO UPDATE SET rates = excluded.rates, source = excluded.source',
  ).bind(date, JSON.stringify(rates), source);
}

/** 抓取某一天的汇率：按注册顺序尝试历史汇率源（2024-03-02 之后先用全币种源，再用欧洲央行）；汇率接口支持的币种全部入库，之后新用的币种不必重抓 */
async function fetchDay(date: string, keep?: Set<string>): Promise<{ rates: Record<string, number>; source: string } | undefined> {
  for (const a of HISTORY_FX_ADAPTERS) {
    if (!a.covers(date)) continue;
    const rates = await a.fetchDay(date, keep);
    if (rates) return { rates, source: a.source };
  }
  // 返回 undefined，由调用方计入失败
  return undefined;
}

/** 损坏 JSON、存在非法汇率值，或 2024-03-02 起缺少账本实际使用法币时需要重抓；插件源与截图夹具不重抓 */
export function staleRow(row: { date?: string; source: string; rates: string }, used: Set<string>): boolean {
  if (row.source.startsWith('plugin:') || row.source === 'fictional-detail-fixtures') return false;
  const p = parseStoredRates(row.rates);
  if (!p.ok || p.hasInvalid) return true;
  if (row.date !== undefined && row.date >= FX_SOURCES.currencyApiSince) {
    return [...used].some((c) => !p.rates[c] && FIAT_KEEP.has(c));
  }
  if (row.source === 'ecb' || row.source === 'frankfurter') return false;
  return Object.keys(p.rates).length < 100 && [...used].some((c) => !p.rates[c]);
}

export async function fxStatus(env: Env, state: AppState) {
  const need = neededDates(state);
  if (!need.length) return { needed: 0, covered: 0, missing: [], sources: {}, first: undefined };
  const rows = await env.DB.prepare('SELECT date, source, rates FROM fx_daily').all<{ date: string; source: string; rates: string }>();
  const used = ledgerCurrencies(state);
  const have = new Map(rows.results.filter((r) => !staleRow(r, used)).map((r) => [r.date, r.source]));
  const missing = need.filter((d) => !have.has(d));
  const sources: Record<string, number> = {};
  for (const d of need) {
    const s = have.get(d);
    if (s) sources[s] = (sources[s] ?? 0) + 1;
  }
  return { needed: need.length, covered: need.length - missing.length, missing, sources, first: need[0] };
}

/** 每次补齐一批，避免单次请求子请求过多；无落库进度状态，完全缺失日期优先于不完整行，支持会话内传 tried 翻页 */
export async function backfill(env: Env, state: AppState, batch = 24, tried?: ReadonlySet<string>) {
  const need = neededDates(state);
  if (!need.length) return { filled: 0, failed: [], tried: [], untried: 0, remaining: 0, needed: 0 };
  const rows = await env.DB.prepare('SELECT date, source, rates FROM fx_daily').all<{ date: string; source: string; rates: string }>();
  const byDate = new Map(rows.results.map((r) => [r.date, r]));
  const used = ledgerCurrencies(state);
  const absent: string[] = [];
  const stale: string[] = [];
  for (const d of need) {
    const row = byDate.get(d);
    if (!row) absent.push(d);
    else if (staleRow(row, used)) stale.push(d);
  }
  absent.sort((a, b) => b.localeCompare(a));
  stale.sort((a, b) => b.localeCompare(a));
  const allMissing = [...absent, ...stale];
  if (!allMissing.length) return { filled: 0, failed: [], tried: [], untried: 0, remaining: 0, needed: need.length };
  const candidates = tried?.size ? allMissing.filter((d) => !tried.has(d)) : allMissing;
  const todo = candidates.slice(0, batch);
  const keep = storeSet(state);
  let filled = 0;
  const failed: string[] = [];
  for (let i = 0; i < todo.length; i += 6) {
    const chunk = todo.slice(i, i + 6);
    const got = await Promise.all(chunk.map((d) => fetchDay(d, keep).then((r) => [d, r] as const)));
    const days = [];
    for (const [d, r] of got) {
      if (!r) {
        failed.push(d);
        continue;
      }
      days.push({ date: d, ...r });
    }
    if (days.length) filled += await saveFxChanges(env, { replace: days, used });
  }
  return {
    filled,
    failed,
    tried: todo,
    untried: candidates.length - todo.length,
    remaining: allMissing.length - filled - failed.length,
    needed: need.length,
  };
}

const todayRates = (fx: FxTable, tz: string, source = LIVE_FX_ADAPTERS[0].source) => ({ date: todayIn(tz), rates: fx.rates, source });

export async function recordToday(env: Env, fx: FxTable, tz: string, source?: string): Promise<void> {
  await saveFxChanges(env, { fill: todayRates(fx, tz, source) });
}

/** 刷新当前汇率表（按顺序尝试实时汇率源），并把当天的汇率与实际来源记进历史；全部源出错时抛错，原表不变 */
export async function refreshFx(env: Env): Promise<FxTable> {
  let hit: { rates: Record<string, number>; source: string } | undefined;
  let lastError: unknown;
  for (const adapter of LIVE_FX_ADAPTERS) {
    try {
      hit = { rates: await adapter.fetchLatest(), source: adapter.source };
      break;
    } catch (e) {
      lastError = e;
    }
  }
  if (!hit) throw lastError instanceof Error ? lastError : new Error('FX refresh failed');
  const fx: FxTable = { base: 'USD', rates: hit.rates, fetchedAt: new Date().toISOString() };
  await saveFxChanges(env, { current: fx, fill: todayRates(fx, (await getSettings(env)).timezone, hit.source) });
  return getFx(env);
}

/** 容器启动或休眠唤醒后后台自检：空账本零出站，非空账本刷新过期汇率并补齐缺失历史汇率 */
export async function warmFxOnBoot(env: Env): Promise<boolean> {
  const state = await loadState(env, false);
  if (!state.subscriptions.length && !state.methods.length) return false;
  let wrote = false;
  let nextFx: FxTable | undefined;
  if (!(Date.now() - Date.parse(state.fx.fetchedAt) <= 20 * 3_600_000)) {
    nextFx = await refreshFx(env).catch((e) => {
      console.error('[fx:boot]', e);
      return undefined;
    });
    if (nextFx) wrote = true;
  }
  const cur = nextFx ? { ...state, fx: nextFx } : state;
  const r = await backfill(env, cur).catch((e) => {
    console.error('[fx:boot:backfill]', e);
    return undefined;
  });
  if (r && r.filled > 0) wrote = true;
  return wrote;
}
