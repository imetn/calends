import { addDays, CURRENCY_CODE, defaultManualDue, subError, uid, validDay } from './billing.ts';
import { importCycle, parseCsv } from './csv.ts';
import { CSV_IMPORTERS, TABLE_IMPORTERS } from './importers.ts';

export { importCycle };
import type { Contract, Cycle, PaymentMethod, Subscription } from './types.ts';
import { t } from './i18n.ts';

/** 导入文件（CSV、ZIP、数据库）大小与解压总量的上限 */
export const IMPORT_LIMIT = 32 * 1024 * 1024;

export interface ImportRow {
  key: string;
  user?: string;
  name: string;
  price: number;
  currency?: string;
  cycle?: Cycle;
  start?: string;
  nextDue?: string;
  status?: Subscription['status'];
  paymentMethod?: PaymentMethod;
  inactive: boolean;
  manual: boolean;
  category: string;
  method?: string;
  notes?: string;
  account?: string;
  tags?: string[];
  icon?: string;
  url?: string;
  end?: string;
  region?: string;
  remindDays?: number;
  contract?: Contract;
}

export interface ImportSource {
  rows: ImportRow[];
  users: Array<{ id: string; name: string }>;
  /**
   * 来源自带完整的计费规则（本站或 iOS Subscriptions 导出的 CSV）：照原样推算历史扣款，不设导入边界。
   * Wallos 等外部账本没有逐笔记录，导入日之前的推算扣款不计入支出（estimateFrom）
   */
  historyComplete?: boolean;
}

export type ImportFixes = Record<string, { currency?: string; cycle?: Cycle; start?: string; price?: number }>;
export interface ImportPreview {
  subscriptions: Subscription[];
  methods: PaymentMethod[];
  created: PaymentMethod[];
  issues: Array<{ key: string; name: string; message: string }>;
}

export function readImportCsv(csv: string, existing: PaymentMethod[], today: string): ImportSource {
  const rows = parseCsv(csv);
  const headers = rows.shift()?.map((h) => h.trim().toLowerCase()) ?? [];
  if (!headers.includes('name')) throw new Error(t('core.import.invalid'));
  const input = { headers, rows, csv, existing, today };
  const adapter = CSV_IMPORTERS.find((a) => a.detect(input));
  if (!adapter) throw new Error(t('core.import.invalid'));
  return adapter.read(input);
}

/** Only whitelisted business tables/columns are read from an offline backup. */
export function readImportTables(tables: Record<string, Array<Record<string, unknown>>>): ImportSource {
  const adapter = TABLE_IMPORTERS.find((a) => a.detect(tables));
  if (!adapter) throw new Error(t('core.import.invalid'));
  return adapter.read(tables);
}

/** No name-based subscription deduplication; preview IDs remain stable until confirmation. */
export function prepareImport(
  source: ImportSource,
  existing: PaymentMethod[],
  today: string,
  fixes: ImportFixes = {},
  user?: string,
  allowedCurrencies?: string[],
): ImportPreview {
  const subscriptions: Subscription[] = [],
    methods: PaymentMethod[] = [],
    created: PaymentMethod[] = [];
  const issues: ImportPreview['issues'] = [];
  if (source.users.length > 1 && !user) return { subscriptions, methods, created, issues: [{ key: '', name: '', message: t('core.import.selectUser') }] };
  for (const r of source.rows.filter((r) => !user || r.user === user)) {
    const fix = fixes[r.key] ?? {};
    if (!r.name.trim()) {
      issues.push({ key: r.key, name: r.name, message: t('core.import.invalid') });
      continue;
    }
    const currency = fix.currency || r.currency;
    const cycle = fix.cycle ?? r.cycle;
    if (!currency || !CURRENCY_CODE.test(currency) || (allowedCurrencies && !allowedCurrencies.includes(currency))) {
      issues.push({ key: r.key, name: r.name, message: t('core.import.currency') });
      continue;
    }
    if (!cycle || !Number.isInteger(cycle.every) || cycle.every < 1) {
      issues.push({ key: r.key, name: r.name, message: t('core.import.cycle') });
      continue;
    }
    const price = fix.price ?? r.price;
    if (!Number.isFinite(price) || price < 0) {
      issues.push({ key: r.key, name: r.name, message: t('core.import.price') });
      continue;
    }
    const start = fix.start || r.start || today;
    // 开始日可在预览里修正，格式不对就拦下；下次扣款日、结束日没有修正入口，格式不对时不导入这两项，原值写进备注
    if (!validDay(start)) {
      issues.push({ key: r.key, name: r.name, message: t('core.import.date') });
      continue;
    }
    // 同名钱包优先取同币种的；没有就复用同名的那一个（一张卡可以付多种币种），不再新建同名钱包
    const pool = [...existing, ...created];
    let method =
      pool.find((m) => m.name === r.method && (r.paymentMethod != null || m.currency === currency)) ?? pool.find((m) => !!r.method && m.name === r.method);
    if (r.method && !method) {
      method = r.paymentMethod
        ? { ...r.paymentMethod, id: uid(), currency: r.paymentMethod.currency || currency }
        : { id: uid(), name: r.method, kind: 'other', currency };
      created.push(method);
    }
    if (method && !methods.some((m) => m.id === method!.id)) methods.push(method);
    const nextDue = r.nextDue && validDay(r.nextDue) ? r.nextDue : undefined;
    const end = r.end && validDay(r.end) ? r.end : undefined;
    const manual = r.manual && cycle.unit !== 'lifetime';
    const notes = [
      r.notes,
      !r.start ? t('core.import.unknownStart') : '',
      r.nextDue && !nextDue ? t('core.import.badDate', { field: t('core.import.nextDue'), value: r.nextDue }) : '',
      r.end && !end ? t('core.import.badDate', { field: t('core.import.end'), value: r.end }) : '',
    ]
      .filter(Boolean)
      .join('\n');
    const sub: Subscription = {
      id: uid(),
      name: r.name,
      account: r.account,
      category: r.category || t('core.csv.otherCategory'),
      tags: r.tags ?? [],
      price,
      currency,
      cycle,
      start,
      estimateFrom: source.historyComplete ? undefined : today,
      nextDue,
      end,
      region: r.region,
      url: r.url,
      status: r.status ?? (r.inactive ? 'paused' : 'active'),
      pausedAt: r.inactive ? today : undefined,
      ...(manual ? { renewal: 'manual' as const } : {}),
      methodId: method?.id,
      notes: notes || undefined,
      createdAt: today,
      remindDays: r.remindDays,
      ...(r.icon ? { icon: r.icon } : {}),
      ...(r.contract ? { contract: r.contract } : {}),
    };
    if (manual && !sub.nextDue) sub.nextDue = defaultManualDue(sub, today);
    // An old next-payment date is preserved as source metadata, not invented as a payment.
    if (sub.nextDue && sub.nextDue < start) sub.billingStart = sub.nextDue;
    if (sub.cycle.unit === 'lifetime' && !source.historyComplete) sub.estimateFrom = addDays(today, 1);
    const error = subError(sub);
    if (error) issues.push({ key: r.key, name: r.name, message: error });
    else subscriptions.push(sub);
  }
  return { subscriptions, methods, created, issues };
}
