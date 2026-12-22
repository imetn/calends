// 账单导入适配器：把各家导出的文件归一化成同一份 ImportSource，再由 import-ledger.ts 的 prepareImport 统一校验与预览。
// 内置三种：本站 / iOS Subscriptions 导出的 CSV、Wallos 导出的 CSV、Wallos 备份（SQLite 或 ZIP，经 import-backup.ts 只读白名单表列后交给表格适配器）。
// 适配器只读取、不写库；顺序即识别优先级，第一个认得的适配器负责解析。
import { CURRENCY_CODE } from './billing.ts';
import { importCycle, importSubscriptionsCsv } from './csv.ts';
import { t } from './i18n.ts';
import type { ImportRow, ImportSource } from './import-ledger.ts';
import type { PaymentMethod } from './types.ts';

export interface CsvImportInput {
  /** 小写、去首尾空白的表头 */
  headers: string[];
  /** 去掉表头后的数据行 */
  rows: string[][];
  /** 原文：本站 CSV 按自己的完整格式重新解析 */
  csv: string;
  existing: PaymentMethod[];
  today: string;
}

/** 离线备份里白名单表的行 */
export type TableImportInput = Record<string, Array<Record<string, unknown>>>;

export interface ImporterAdapter<I> {
  id: string;
  format: 'csv' | 'tables';
  detect(input: I): boolean;
  read(input: I): ImportSource;
}

const text = (x: unknown) => (x == null ? '' : String(x).trim());
/** Wallos 存库前用 htmlspecialchars 转义文字（名字里的 & 存成 &amp;），导入时只还原一层 */
const HTML_ENTITY: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#039;': "'", '&#39;': "'" };
const wallosText = (x: unknown) => text(x).replace(/&(?:amp|lt|gt|quot|#0?39);/g, (entity) => HTML_ENTITY[entity]);
// Preserve malformed source dates so preview validation blocks them instead of inventing a schedule.
const day = (x: unknown) => text(x) || undefined;
const webUrl = (x: unknown) => {
  const value = text(x);
  try {
    const url = new URL(value);
    return ['https:', 'http:'].includes(url.protocol) ? value : undefined;
  } catch {
    return undefined;
  }
};

/** Exported symbols such as $ and ¥ are deliberately not resolved to a currency code. */
function currencyOf(code: string, price: string): string | undefined {
  if (CURRENCY_CODE.test(code.toUpperCase())) return code.toUpperCase();
  const explicit = price.match(/\b([A-Z]{3})\b/);
  if (explicit) return explicit[1];
  return Object.entries({ '€': 'EUR', '£': 'GBP', '₺': 'TRY', '₹': 'INR', '₩': 'KRW', '₱': 'PHP', '₫': 'VND', '₽': 'RUB' }).find(([symbol]) =>
    price.includes(symbol),
  )?.[1];
}

export const calendsCsvImporter: ImporterAdapter<CsvImportInput> = {
  id: 'calends-csv',
  format: 'csv',
  // 本站与 iOS Subscriptions 的 CSV 没有 Wallos 的 payment cycle 列
  detect: (input) => !input.headers.includes('payment cycle'),
  read({ csv, existing, today }) {
    const legacy = importSubscriptionsCsv(csv, existing, today);
    return {
      users: [],
      historyComplete: true,
      rows: legacy.subscriptions.map((s, i) => ({
        key: String(i),
        name: s.name,
        price: s.price,
        currency: s.currency,
        cycle: s.cycle,
        start: s.start,
        nextDue: s.nextDue,
        inactive: false,
        status: s.status,
        paymentMethod: legacy.methods.find((m) => m.id === s.methodId),
        manual: s.renewal === 'manual',
        category: s.category,
        method: legacy.methods.find((m) => m.id === s.methodId)?.name,
        notes: s.notes,
        account: s.account,
        tags: s.tags,
        url: webUrl(s.url),
        end: s.end,
        region: s.region,
        contract: s.contract,
      })),
    };
  },
};

export const wallosCsvImporter: ImporterAdapter<CsvImportInput> = {
  id: 'wallos-csv',
  format: 'csv',
  detect: (input) => input.headers.includes('payment cycle'),
  read({ headers, rows }) {
    const col = (r: string[], key: string) => wallosText(r[headers.indexOf(key)]);
    return {
      users: [],
      rows: rows
        .filter((r) => col(r, 'name'))
        .map((r, i) => {
          const price = col(r, 'price');
          const numeric = price.replace(/[^\d.,+-]/g, '');
          // Comma-only decimals are ambiguous in CSV exports; require a price with unambiguous precision.
          const parsed = /^[-+]?\d+(?:\.\d+)?$/.test(numeric) ? Number(numeric) : NaN;
          return {
            key: String(i),
            name: col(r, 'name'),
            price: parsed,
            currency: currencyOf(col(r, 'currency'), price),
            cycle: importCycle(col(r, 'payment cycle')),
            start: day(col(r, 'start date')),
            nextDue: day(col(r, 'next payment')),
            inactive: col(r, 'state').toLowerCase() === 'disabled' || col(r, 'active').toLowerCase() === 'no',
            manual: col(r, 'renewal').toLowerCase() === 'manual',
            category: col(r, 'category'),
            method: col(r, 'payment method') || undefined,
            notes:
              [
                col(r, 'notes'),
                col(r, 'paid by') ? `${t('core.import.payers')}: ${col(r, 'paid by')}` : '',
                col(r, 'cancellation date') ? `${t('core.renewal.cancelBy')}: ${col(r, 'cancellation date')}` : '',
              ]
                .filter(Boolean)
                .join('\n') || undefined,
            url: webUrl(col(r, 'url')),
            remindDays: col(r, 'notifications').toLowerCase() === 'disabled' ? -1 : undefined,
          };
        }),
    };
  },
};

/** Only whitelisted business tables/columns are read from an offline backup. */
export const wallosTablesImporter: ImporterAdapter<TableImportInput> = {
  id: 'wallos-tables',
  format: 'tables',
  detect: (tables) => !!tables.subscriptions && !!tables.currencies,
  read(tables) {
    const lookup = (table: string, id: unknown, column = 'name') => wallosText(tables[table]?.find((r) => text(r.id) === text(id))?.[column]);
    const users = (tables.user ?? []).map((u) => ({ id: text(u.id), name: wallosText(u.username) || text(u.id) }));
    const rows = tables.subscriptions.map((r): ImportRow => {
      const code = lookup('currencies', r.currency_id, 'code').toUpperCase();
      const categoryIds = (tables.subscription_categories ?? []).filter((c) => c.subscription_id === r.id).map((c) => c.category_id);
      const categoryNames = (categoryIds.length ? categoryIds : [r.category_id]).map((id) => lookup('categories', id)).filter(Boolean);
      const payers = (tables.subscription_payers ?? []).filter((p) => p.subscription_id === r.id).map((p) => p.payer_id);
      const payerNames = (payers.length ? payers : [r.payer_user_id]).map((id) => lookup('household', id)).filter(Boolean);
      const notes = [
        wallosText(r.notes),
        payerNames.length ? `${t('core.import.payers')}: ${payerNames.join(', ')}` : '',
        text(r.cancellation_date) ? `${t('core.renewal.cancelBy')}: ${text(r.cancellation_date)}` : '',
      ]
        .filter(Boolean)
        .join('\n');
      const unit = ({ 1: 'day', 2: 'week', 3: 'month', 4: 'year', 5: 'lifetime' } as const)[Number(r.cycle) as 1 | 2 | 3 | 4 | 5];
      return {
        key: text(r.id),
        user: text(r.user_id) || users[0]?.id,
        name: wallosText(r.name),
        price: r.price == null || text(r.price) === '' ? NaN : Number(r.price),
        currency: code || undefined,
        cycle: unit ? { unit, every: unit === 'lifetime' ? 1 : Number(r.frequency ?? 1) } : undefined,
        start: day(r.start_date),
        nextDue: day(r.next_payment),
        inactive: Number(r.inactive ?? 0) === 1,
        manual: Number(r.auto_renew ?? 1) === 0,
        category: categoryNames[0] ?? '',
        tags: categoryNames.slice(1),
        method: lookup('payment_methods', r.payment_method_id) || undefined,
        notes: notes || undefined,
        url: webUrl(wallosText(r.url)),
        remindDays: Number(r.notify) === 0 ? -1 : Number(r.notify_days_before) >= 0 ? Number(r.notify_days_before) : undefined,
      };
    });
    const owners = [...new Set(rows.map((r) => r.user).filter((id): id is string => !!id))];
    return { rows, users: owners.map((id) => users.find((u) => u.id === id) ?? { id, name: id }) };
  },
};

/** CSV 适配器的静态注册表，按识别优先级排列 */
export const CSV_IMPORTERS: readonly ImporterAdapter<CsvImportInput>[] = [calendsCsvImporter, wallosCsvImporter];
/** 离线备份表格适配器的静态注册表 */
export const TABLE_IMPORTERS: readonly ImporterAdapter<TableImportInput>[] = [wallosTablesImporter];
