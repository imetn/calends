// 插件契约：清单、能力矩阵、风险评估与各类声明式包的校验。浏览器与 Worker 共用同一份规则。
// 只做纯数据校验：不依赖浏览器或服务端 API，不用 new Function / eval（Cloudflare Workers 禁止动态求值）。
// 校验通过的结果都按白名单逐字段重建，插件包里多带的字段一律丢弃，不会顺带进入宿主。

import { checkExpr, checkSteps, MAX_TOOL_SUMMARY, MAX_TOOLS, TOOL_DESCRIPTION_MAX, TOOL_MAX_BYTES, toolNeeds, type ToolStep } from './plugin-tools.ts';

/** 宿主提供的插件 API 版本；插件清单的 api 字段用 caret 范围声明兼容（如 ^1、^1.0） */
export const CALENDS_PLUGIN_API = '1.0';

export interface Issue {
  /** 出问题的位置，如 contributes.themes[0].light.bg */
  path: string;
  /** 稳定的原因码，界面按它本地化 */
  code: string;
}
export type Checked<T> = { ok: true; value: T } | { ok: false; issues: Issue[] };

const fail = <T>(issues: Issue[]): Checked<T> => ({ ok: false, issues });
const pass = <T>(value: T): Checked<T> => ({ ok: true, value });

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
/** 原型污染键：任何层级的对象键都不接受 */
export const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const own = (o: Record<string, unknown>, k: string) => Object.hasOwn(o, k);
const textLen = (s: string) => [...s].length;

/** 是否含控制字符（C0/C1/DEL）、Bidi 方向覆盖符或零宽字符；allow 里的字符码放行，如卡片文字允许 \t 与 \n */
export function hasControlChar(s: string, allow: readonly number[] = []): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if ((c < 0x20 || (c >= 0x7f && c <= 0x9f)) && !allow.includes(c)) return true;
    // Bidi 覆盖/隔离字符与零宽字符：可伪装插件名、作者或金额文本
    if (c === 0x061c || (c >= 0x200b && c <= 0x200f) || (c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069) || c === 0xfeff) return true;
  }
  return false;
}

// ---------- API 版本 ----------

type Ver = [number, number, number];
const VERSION_RE = /^(0|[1-9]\d{0,5})(?:\.(0|[1-9]\d{0,5}))?(?:\.(0|[1-9]\d{0,5}))?$/;

function parseVer(raw: string): { v: Ver; parts: number } | undefined {
  const m = VERSION_RE.exec(raw);
  if (!m) return undefined;
  const parts = m[3] !== undefined ? 3 : m[2] !== undefined ? 2 : 1;
  return { v: [Number(m[1]), Number(m[2] ?? 0), Number(m[3] ?? 0)], parts };
}
const cmp = (a: Ver, b: Ver) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

/**
 * 插件声明的 API 范围是否兼容当前宿主。支持 caret（^1、^1.0、^1.0.0，按 npm 语义：0.x 只兼容同一次版本号）
 * 与精确版本（1.0、1.0.0）；其他写法（>=、~、*、||、空格）一律不兼容。
 */
export function isCompatiblePluginApi(range: string, host: string = CALENDS_PLUGIN_API): boolean {
  if (typeof range !== 'string') return false;
  const cur = parseVer(host)?.v;
  if (!cur) return false;
  const caret = range.startsWith('^');
  const want = parseVer(caret ? range.slice(1) : range);
  if (!want) return false;
  const lo = want.v;
  if (!caret) return cmp(cur, lo) === 0;
  if (cmp(cur, lo) < 0) return false;
  // 上限：第一个非零位加一；^0 即 <1.0.0，^0.0 即 <0.1.0
  if (lo[0] > 0 || want.parts === 1) return cur[0] === lo[0];
  if (lo[1] > 0 || want.parts === 2) return cur[0] === 0 && cur[1] === lo[1];
  return cmp(cur, lo) === 0;
}

/** 插件要求的 API 比当前宿主新（含下一个主版本）：更新 Calends 就能装，与「写法不对」分开说 */
export function needsNewerHost(range: unknown, host: string = CALENDS_PLUGIN_API): boolean {
  const cur = parseVer(host)?.v;
  const want = typeof range === 'string' ? parseVer(range.replace(/^\^/, ''))?.v : undefined;
  return !!cur && !!want && cmp(want, cur) > 0;
}

// ---------- 扩展点与稳定性 ----------

export type Stability = 'stable' | 'experimental' | 'internal';

/** 各扩展点的稳定性：stable 承诺跨 1.x 兼容；experimental 可能在次版本调整；internal 只给内置适配器，第三方不可声明 */
export const EXTENSION_POINTS = {
  theme: 'stable',
  locale: 'stable',
  catalog: 'stable',
  'notify.webhook': 'stable',
  'card.overview': 'experimental',
  'card.report': 'experimental',
  'public.widget': 'experimental',
  'editor.section': 'experimental',
  'nav.page': 'experimental',
  'row.action': 'experimental',
  'palette.command': 'experimental',
  proposal: 'experimental',
  'fx.provider': 'experimental',
  'notify.channel': 'experimental',
  'backup.store': 'experimental',
  'importer.parser': 'experimental',
  outbox: 'experimental',
  tool: 'experimental',
} as const satisfies Record<string, Stability>;
export type ExtensionPoint = keyof typeof EXTENSION_POINTS;

// ---------- 能力矩阵 ----------

/** 细粒度数据投影：插件只能读到 shared/plugin-mask.ts 按这些投影显式构造的字段 */
export const DATA_SCOPES = [
  'overview:summary',
  'subscriptions:summary',
  'subscriptions:charges',
  'methods:summary',
  'fx:rates',
  'public:projected',
  'people:summary',
  'share:summary',
  'share:collections',
] as const;
export type DataScope = (typeof DATA_SCOPES)[number];
/** 只在 app 上下文生效的投影：成员名册与合租收款，绝不进入 public / cron（含事件投递） */
export const APP_ONLY_DATA_SCOPES: readonly DataScope[] = ['people:summary', 'share:summary', 'share:collections'];
/** 写入：只写插件自己的存储，或提交需用户逐次确认的提案；插件绝不直接改账本 */
export const WRITE_SCOPES = ['plugin:kv', 'plugin:entity', 'plugin:records', 'proposal:write'] as const;
export type WriteScope = (typeof WRITE_SCOPES)[number];
export const PLUGIN_CONTEXTS = ['app', 'public', 'cron'] as const;
export type PluginContext = (typeof PLUGIN_CONTEXTS)[number];
/** 公开上下文只允许的数据投影（与其他上下文取交集） */
export const PUBLIC_DATA_SCOPES: readonly DataScope[] = ['public:projected'];

export interface PluginCapabilities {
  data: DataScope[];
  writes: WriteScope[];
  contexts: PluginContext[];
  /** 出站白名单：精确的 https://host（小写、无路径、无端口、无通配） */
  egress: string[];
}

/** 出站白名单项：只认 https://host，不接受 IP 字面量、localhost 与内网后缀 */
const EGRESS_RE = /^https:\/\/((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9])$/;
const LOCAL_SUFFIX = /(^|\.)(localhost|local|internal|lan|home|arpa)$/;
export function isEgressOrigin(raw: unknown): raw is string {
  if (typeof raw !== 'string' || raw.length > 260) return false;
  const m = EGRESS_RE.exec(raw);
  return !!m && !LOCAL_SUFFIX.test(m[1]);
}

/** 只认白名单里的值，去重且保持声明顺序 */
function pickList<T extends string>(raw: unknown, allowed: readonly T[], path: string, issues: Issue[]): T[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    issues.push({ path, code: 'not-array' });
    return [];
  }
  const out: T[] = [];
  raw.forEach((x, i) => {
    if (typeof x !== 'string' || !(allowed as readonly string[]).includes(x)) issues.push({ path: `${path}[${i}]`, code: 'unknown-value' });
    else if (!out.includes(x as T)) out.push(x as T);
  });
  return out;
}

export function validateCapabilities(raw: unknown, path = 'capabilities'): Checked<PluginCapabilities> {
  if (raw === undefined) return pass({ data: [], writes: [], contexts: ['app'], egress: [] });
  if (!isObject(raw)) return fail([{ path, code: 'not-object' }]);
  const issues: Issue[] = [];
  for (const k of Object.keys(raw)) if (!['data', 'writes', 'contexts', 'egress'].includes(k)) issues.push({ path: `${path}.${k}`, code: 'unknown-key' });
  const data = pickList(raw.data, DATA_SCOPES, `${path}.data`, issues);
  const writes = pickList(raw.writes, WRITE_SCOPES, `${path}.writes`, issues);
  const contexts = raw.contexts === undefined ? (['app'] as PluginContext[]) : pickList(raw.contexts, PLUGIN_CONTEXTS, `${path}.contexts`, issues);
  const egress: string[] = [];
  if (raw.egress !== undefined) {
    if (!Array.isArray(raw.egress)) issues.push({ path: `${path}.egress`, code: 'not-array' });
    else
      raw.egress.forEach((x, i) => {
        if (!isEgressOrigin(x)) issues.push({ path: `${path}.egress[${i}]`, code: 'invalid-origin' });
        else if (!egress.includes(x)) egress.push(x);
      });
    if (egress.length > 16) issues.push({ path: `${path}.egress`, code: 'too-many' });
  }
  // 只声明 public 上下文却申请私有投影：这些权限在公开上下文里永远不生效，按声明错误拒绝，免得审查卡误导用户
  if (!contexts.length) issues.push({ path: `${path}.contexts`, code: 'empty' });
  else if (contexts.every((x) => x === 'public') && data.some((d) => !PUBLIC_DATA_SCOPES.includes(d)))
    issues.push({ path: `${path}.data`, code: 'public-private-data' });
  // 成员与收款投影只在 app 上下文生效：没声明 app 却申请它们，审查卡会误导用户
  else if (!contexts.includes('app') && data.some((d) => APP_ONLY_DATA_SCOPES.includes(d))) issues.push({ path: `${path}.data`, code: 'app-only-data' });
  return issues.length ? fail(issues) : pass({ data, writes, contexts, egress });
}

/** 某上下文下实际生效的数据权限：未知上下文 fail-closed 返回空；公开上下文强制与 public:projected 取交集 */
export function effectiveDataScopes(grants: readonly string[], context: PluginContext): DataScope[] {
  if (!(PLUGIN_CONTEXTS as readonly string[]).includes(context)) return [];
  const known = grants.filter((g): g is DataScope => (DATA_SCOPES as readonly string[]).includes(g));
  if (context === 'public') return known.filter((g) => PUBLIC_DATA_SCOPES.includes(g));
  return context === 'app' ? known : known.filter((g) => !APP_ONLY_DATA_SCOPES.includes(g));
}

// ---------- 风险评估 ----------

export type RiskReason =
  /** 可执行插件（Tier 2/3）读取任意账本数据：代码拿到数据后可能经其他途径外传 */
  | 'executable-data-read'
  /** 同时持有数据读取与出站权限 */
  | 'data-read-with-egress'
  /** 声明式 Webhook 渠道写死了固定远端地址，会把提醒内容发往该主机 */
  | 'webhook-fixed-destination'
  /** 可提交改账提案：每一笔仍要用户在宿主确认卡上逐次确认 */
  | 'proposal-write'
  /** Tier 3 远程协议：汇率、提醒、备份密文、导入解析或事件投递会发往插件服务器 */
  | 'remote-hooks'
  /** 读取成员名册或合租收款明细（people:summary / share:collections） */
  | 'member-pii-read'
  /** 声明了可供 MCP 读取的集合：插件写入的记录可能被 AI 助手读到 */
  | 'mcp-records-read'
  /** 声明了供 AI 执行的操作：用户打开后，AI 助手与读写令牌可以用它们改记录与账本 */
  | 'mcp-tools';

export interface PluginRisk {
  highRisk: boolean;
  reasons: RiskReason[];
}

export function assessPluginRisk(manifest: Pick<PluginManifest, 'tier' | 'capabilities' | 'contributes'>): PluginRisk {
  const reasons: RiskReason[] = [];
  const { data, egress } = manifest.capabilities;
  if (manifest.tier >= 2 && data.length) reasons.push('executable-data-read');
  if (data.length && egress.length) reasons.push('data-read-with-egress');
  if (manifest.contributes.webhooks?.some((w) => !w.url.startsWith('{{'))) reasons.push('webhook-fixed-destination');
  if (manifest.capabilities.writes.includes('proposal:write')) reasons.push('proposal-write');
  if (manifest.contributes.remote && Object.keys(manifest.contributes.remote).length) reasons.push('remote-hooks');
  if (data.includes('people:summary') || data.includes('share:collections')) reasons.push('member-pii-read');
  if (manifest.contributes.collections?.some((c) => c.mcpReadable)) reasons.push('mcp-records-read');
  if (manifest.contributes.tools?.length) reasons.push('mcp-tools');
  return { highRisk: reasons.length > 0, reasons };
}

// ---------- 解释型 JSON Schema ----------

export type SchemaType = 'boolean' | 'integer' | 'number' | 'string' | 'date' | 'object' | 'array';
export type SchemaPrimitive = string | number | boolean;
export interface JsonSchema {
  type?: SchemaType;
  /** 只接受 date：YYYY-MM-DD 的真实日期（与 type: 'date' 等价） */
  format?: 'date';
  enum?: SchemaPrimitive[];
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
  required?: string[];
  properties?: Record<string, JsonSchema>;
  items?: JsonSchema;
  additionalProperties?: false;
  title?: string;
  description?: string;
  default?: unknown;
}

export const SCHEMA_MAX_DEPTH = 8;
const SCHEMA_TYPES: readonly string[] = ['boolean', 'integer', 'number', 'string', 'date', 'object', 'array'];
const SCHEMA_KEYS: ReadonlySet<string> = new Set([
  'type',
  'format',
  'enum',
  'minimum',
  'maximum',
  'minLength',
  'maxLength',
  'minItems',
  'maxItems',
  'required',
  'properties',
  'items',
  'additionalProperties',
  'title',
  'description',
  'default',
]);
const SCHEMA_MAX_PROPERTIES = 64;
const SCHEMA_MAX_ENUM = 100;
const SCHEMA_MAX_DEFAULT_BYTES = 4096;

const nonNegInt = (v: unknown) => Number.isInteger(v) && (v as number) >= 0;

/** 递归清理并校验任意 JSON 值（防止无 items 的数组或未声明对象属性藏匿原型污染键或超深嵌套） */
export function sanitizeValue(v: unknown, path: string, depth: number, issues: Issue[]): unknown {
  if (depth > SCHEMA_MAX_DEPTH) {
    issues.push({ path, code: 'too-deep' });
    return undefined;
  }
  if (v === null || typeof v === 'boolean' || typeof v === 'string') return v;
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) issues.push({ path, code: 'invalid-number' });
    return v;
  }
  if (Array.isArray(v)) return v.map((x, i) => sanitizeValue(x, `${path}[${i}]`, depth + 1, issues));
  if (isObject(v)) {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v)) {
      if (FORBIDDEN_KEYS.has(k)) issues.push({ path: `${path}.${k}`, code: 'forbidden-key' });
      else out[k] = sanitizeValue(v[k], `${path}.${k}`, depth + 1, issues);
    }
    return out;
  }
  issues.push({ path, code: 'invalid-value' });
  return undefined;
}

/**
 * 安装期校验并逐字段重建 Schema 本身：拒绝 pattern（正则回溯可拖死线程）、$ref（远程或递归引用）、未知关键字、
 * 原型污染键、倒挂范围（minimum > maximum 等）与超过 8 层的嵌套。未知关键字也拒绝：宿主不认识的约束不能被当成已校验。
 */
export function validateSchemaDefinition(schema: unknown, path = '$', depth = 1): Checked<JsonSchema> {
  const issues: Issue[] = [];
  const rebuilt = walkSchema(schema, path, depth, issues);
  return issues.length || !rebuilt ? fail(issues) : pass(rebuilt);
}

function walkSchema(s: unknown, path: string, depth: number, issues: Issue[]): JsonSchema | undefined {
  if (depth > SCHEMA_MAX_DEPTH) return void issues.push({ path, code: 'too-deep' });
  if (!isObject(s)) return void issues.push({ path, code: 'not-object' });
  for (const k of Object.keys(s)) {
    if (FORBIDDEN_KEYS.has(k)) issues.push({ path: `${path}.${k}`, code: 'forbidden-key' });
    else if (k === 'pattern' || k === 'patternProperties') issues.push({ path: `${path}.${k}`, code: 'pattern-forbidden' });
    else if (k === '$ref' || k === '$id' || k === '$defs' || k === 'definitions') issues.push({ path: `${path}.${k}`, code: 'ref-forbidden' });
    else if (!SCHEMA_KEYS.has(k)) issues.push({ path: `${path}.${k}`, code: 'unknown-keyword' });
  }
  const out: JsonSchema = {};
  if (own(s, 'type')) {
    if (SCHEMA_TYPES.includes(s.type as string)) out.type = s.type as SchemaType;
    else issues.push({ path: `${path}.type`, code: 'invalid-type' });
  }
  if (own(s, 'format')) {
    if (s.format === 'date') out.format = 'date';
    else issues.push({ path: `${path}.format`, code: 'invalid-format' });
  }
  if (own(s, 'enum')) {
    const e = s.enum;
    if (!Array.isArray(e) || !e.length || e.length > SCHEMA_MAX_ENUM || !e.every((x) => ['string', 'number', 'boolean'].includes(typeof x)))
      issues.push({ path: `${path}.enum`, code: 'invalid-enum' });
    else out.enum = [...(e as SchemaPrimitive[])];
  }
  for (const k of ['minimum', 'maximum'] as const) {
    if (!own(s, k)) continue;
    if (typeof s[k] === 'number' && Number.isFinite(s[k])) out[k] = s[k] as number;
    else issues.push({ path: `${path}.${k}`, code: 'invalid-number' });
  }
  if (out.minimum !== undefined && out.maximum !== undefined && out.minimum > out.maximum) issues.push({ path: `${path}.minimum`, code: 'range-inverted' });
  for (const k of ['minLength', 'maxLength', 'minItems', 'maxItems'] as const) {
    if (!own(s, k)) continue;
    if (nonNegInt(s[k])) out[k] = s[k] as number;
    else issues.push({ path: `${path}.${k}`, code: 'invalid-length' });
  }
  if (out.minLength !== undefined && out.maxLength !== undefined && out.minLength > out.maxLength)
    issues.push({ path: `${path}.minLength`, code: 'range-inverted' });
  if (out.minItems !== undefined && out.maxItems !== undefined && out.minItems > out.maxItems)
    issues.push({ path: `${path}.minItems`, code: 'range-inverted' });
  for (const k of ['title', 'description'] as const) {
    if (!own(s, k)) continue;
    if (typeof s[k] !== 'string' || textLen(s[k] as string) > 200 || hasControlChar(s[k] as string))
      issues.push({ path: `${path}.${k}`, code: 'invalid-text' });
    else out[k] = s[k] as string;
  }
  if (own(s, 'additionalProperties')) {
    if (s.additionalProperties === false) out.additionalProperties = false;
    else issues.push({ path: `${path}.additionalProperties`, code: 'only-false' });
  }
  if (own(s, 'properties')) {
    const props = s.properties;
    if (!isObject(props)) issues.push({ path: `${path}.properties`, code: 'not-object' });
    else {
      const keys = Object.keys(props);
      if (keys.length > SCHEMA_MAX_PROPERTIES) issues.push({ path: `${path}.properties`, code: 'too-many' });
      const rebuiltProps: Record<string, JsonSchema> = {};
      for (const k of keys) {
        if (FORBIDDEN_KEYS.has(k)) issues.push({ path: `${path}.properties.${k}`, code: 'forbidden-key' });
        else {
          const child = walkSchema(props[k], `${path}.properties.${k}`, depth + 1, issues);
          if (child) rebuiltProps[k] = child;
        }
      }
      out.properties = rebuiltProps;
    }
  }
  if (own(s, 'required')) {
    const r = s.required;
    if (!Array.isArray(r) || !r.every((x) => typeof x === 'string' && !FORBIDDEN_KEYS.has(x)))
      issues.push({ path: `${path}.required`, code: 'invalid-required' });
    else out.required = [...(r as string[])];
  }
  if (own(s, 'items')) {
    const child = walkSchema(s.items, `${path}.items`, depth + 1, issues);
    if (child) out.items = child;
  }
  if (own(s, 'default')) {
    let bytes = Infinity;
    try {
      bytes = new TextEncoder().encode(JSON.stringify(s.default) ?? '').length;
    } catch {
      /* handled below */
    }
    if (bytes > SCHEMA_MAX_DEFAULT_BYTES) issues.push({ path: `${path}.default`, code: 'too-large' });
    else {
      const defIssues: Issue[] = [];
      const cleanDef = checkValue(out, s.default, `${path}.default`, depth, defIssues);
      if (defIssues.length) issues.push(...defIssues);
      else out.default = cleanDef;
    }
  }
  return out;
}

/** YYYY-MM-DD 且是真实存在的日期 */
export function isDay(v: unknown): v is string {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

/** 按 Schema 校验并重建干净值；Schema 不合格时直接判失败，不做“尽量校验” */
export function validateJsonSchema(schema: unknown, value: unknown): Checked<unknown> {
  const def = validateSchemaDefinition(schema);
  if (!def.ok) return fail([{ path: '$', code: 'invalid-schema' }, ...def.issues]);
  const issues: Issue[] = [];
  const clean = checkValue(def.value, value, '$', 1, issues);
  return issues.length ? fail(issues) : pass(clean);
}

function typeOk(type: SchemaType, v: unknown): boolean {
  switch (type) {
    case 'boolean':
      return typeof v === 'boolean';
    case 'integer':
      return Number.isInteger(v);
    case 'number':
      return typeof v === 'number' && Number.isFinite(v);
    case 'string':
      return typeof v === 'string';
    case 'date':
      return isDay(v);
    case 'object':
      return isObject(v);
    case 'array':
      return Array.isArray(v);
  }
}

function checkValue(s: JsonSchema, v: unknown, path: string, depth: number, issues: Issue[]): unknown {
  if (depth > SCHEMA_MAX_DEPTH) {
    issues.push({ path, code: 'too-deep' });
    return undefined;
  }
  if (s.type && !typeOk(s.type, v)) {
    issues.push({ path, code: `expected-${s.type}` });
    return undefined;
  }
  if (s.format === 'date' && !isDay(v)) {
    issues.push({ path, code: 'expected-date' });
    return undefined;
  }
  if (s.enum && !s.enum.some((x) => x === v)) issues.push({ path, code: 'not-in-enum' });
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) issues.push({ path, code: 'invalid-number' });
    if (s.minimum !== undefined && v < s.minimum) issues.push({ path, code: 'below-minimum' });
    if (s.maximum !== undefined && v > s.maximum) issues.push({ path, code: 'above-maximum' });
    return v;
  }
  if (typeof v === 'string') {
    const n = textLen(v);
    if (s.minLength !== undefined && n < s.minLength) issues.push({ path, code: 'too-short' });
    if (s.maxLength !== undefined && n > s.maxLength) issues.push({ path, code: 'too-long' });
    return v;
  }
  if (Array.isArray(v)) {
    if (s.minItems !== undefined && v.length < s.minItems) issues.push({ path, code: 'too-few-items' });
    if (s.maxItems !== undefined && v.length > s.maxItems) issues.push({ path, code: 'too-many-items' });
    return s.items
      ? v.map((x, i) => checkValue(s.items!, x, `${path}[${i}]`, depth + 1, issues))
      : v.map((x, i) => sanitizeValue(x, `${path}[${i}]`, depth + 1, issues));
  }
  if (isObject(v)) {
    const props = s.properties ?? {};
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v)) {
      if (FORBIDDEN_KEYS.has(k)) issues.push({ path: `${path}.${k}`, code: 'forbidden-key' });
      else if (own(props, k)) out[k] = checkValue(props[k], v[k], `${path}.${k}`, depth + 1, issues);
      else if (s.additionalProperties === false) issues.push({ path: `${path}.${k}`, code: 'additional-property' });
      else out[k] = sanitizeValue(v[k], `${path}.${k}`, depth + 1, issues);
    }
    for (const k of s.required ?? []) if (!own(v, k)) issues.push({ path: `${path}.${k}`, code: 'required' });
    return out;
  }
  return v;
}

// ---------- 主题包 ----------

/** 主题包只能改这些语义颜色；尺寸、断点、层级、圆角、字体与壁纸不开放 */
export const THEME_TOKENS = [
  'bg',
  'sidebar',
  'card',
  'card-2',
  'line',
  'sep',
  'fill',
  'fill-2',
  'hover',
  'label',
  'label-2',
  'label-3',
  'ink',
  'on-ink',
  'accent',
  'accent-solid',
  'accent-solid-hover',
  'accent-soft',
  'focus-ring',
  'gain',
  'loss',
  'chart-ink',
  'chart-ink-2',
  'c1',
  'c2',
  'c3',
  'c4',
  'c5',
  'c6',
  'c7',
  'c8',
  'c9',
  'c10',
] as const;
export type ThemeToken = (typeof THEME_TOKENS)[number];
export type ThemeVariant = Partial<Record<ThemeToken, string>>;
export type ThemeTarget = 'app' | 'public';

export interface ThemePack {
  id: string;
  name: string;
  targets: ThemeTarget[];
  light?: ThemeVariant;
  dark?: ThemeVariant;
}

/** 默认主题里参与对比度校验的颜色（Radix gray / indigo 的 sRGB 值）；主题包没覆盖的令牌按它们算 */
export const THEME_BASELINE: Record<'light' | 'dark', Partial<Record<ThemeToken, string>>> = {
  light: {
    bg: '#fcfcfc',
    sidebar: '#f9f9f9',
    card: '#f9f9f9',
    'card-2': '#f0f0f0',
    label: '#202020',
    'label-2': '#646464',
    'label-3': '#646464',
    ink: '#202020',
    'on-ink': '#fcfcfc',
    accent: '#3a5bc7',
    'accent-solid': '#3e63dd',
  },
  dark: {
    bg: '#111111',
    sidebar: '#191919',
    card: '#191919',
    'card-2': '#222222',
    label: '#eeeeee',
    'label-2': '#b4b4b4',
    'label-3': '#b4b4b4',
    ink: '#eeeeee',
    'on-ink': '#111111',
    accent: '#9eb1ff',
    'accent-solid': '#3e63dd',
  },
};

/** 对比度门槛（WCAG 2.1）：正文 4.5，强调色与实心主按钮文字 3.0 */
export const THEME_CONTRAST: ReadonlyArray<{ fg: ThemeToken; bg: ThemeToken; min: number }> = [
  { fg: 'label', bg: 'bg', min: 4.5 },
  { fg: 'label', bg: 'sidebar', min: 4.5 },
  { fg: 'label', bg: 'card', min: 4.5 },
  { fg: 'label', bg: 'card-2', min: 4.5 },
  { fg: 'label-2', bg: 'bg', min: 4.5 },
  { fg: 'label-2', bg: 'card', min: 4.5 },
  { fg: 'label-3', bg: 'bg', min: 4.5 },
  { fg: 'label-3', bg: 'card', min: 4.5 },
  { fg: 'on-ink', bg: 'ink', min: 4.5 },
  { fg: 'accent', bg: 'bg', min: 3 },
  { fg: 'on-ink', bg: 'accent-solid', min: 3 },
];

const HEX_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const RGB_RE = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*(?:,\s*(0|1|0?\.\d{1,4}|1\.0{1,4})\s*)?\)$/i;
/** 不是颜色字面量的危险写法单独报：外链、导入、变量引用、IE 表达式、滤镜与函数 */
const DANGEROUS_CSS = /url\s*\(|@import|var\s*\(|expression\s*\(|filter|image-set|element\s*\(|\\|[;{}<>]/i;

export interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

/** 解析主题颜色：只认 #rgb / #rrggbb / #rrggbbaa 与 rgb()/rgba() 十进制写法 */
export function parseColor(raw: string): Rgba | undefined {
  const s = raw.trim();
  if (HEX_RE.test(s)) {
    let h = s.slice(1);
    if (h.length === 3) h = [...h].map((c) => c + c).join('');
    const n = (i: number) => parseInt(h.slice(i, i + 2), 16);
    return { r: n(0), g: n(2), b: n(4), a: h.length === 8 ? n(6) / 255 : 1 };
  }
  const m = RGB_RE.exec(s);
  if (!m) return undefined;
  const [r, g, b] = [m[1], m[2], m[3]].map(Number);
  if (r > 255 || g > 255 || b > 255) return undefined;
  const a = m[4] === undefined ? 1 : Number(m[4]);
  return a >= 0 && a <= 1 ? { r, g, b, a } : undefined;
}

/** WCAG 2.1 相对亮度 */
export function relativeLuminance(c: Pick<Rgba, 'r' | 'g' | 'b'>): number {
  const ch = (v: number) => {
    const x = v / 255;
    return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * ch(c.r) + 0.7152 * ch(c.g) + 0.0722 * ch(c.b);
}

/** 两个不透明颜色的对比度（1 到 21）；任一无法解析或带透明度时返回 NaN */
export function contrastRatio(fg: string, bg: string): number {
  const a = parseColor(fg);
  const b = parseColor(bg);
  if (!a || !b || a.a < 1 || b.a < 1) return NaN;
  const [hi, lo] = [relativeLuminance(a), relativeLuminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const PACK_ID_RE = /^[a-z0-9][a-z0-9-]{0,38}[a-z0-9]$|^[a-z0-9]$/;
const NAME_MAX = 60;

function checkName(raw: unknown, path: string, issues: Issue[], max = NAME_MAX): string {
  if (typeof raw !== 'string' || !raw.trim() || textLen(raw) > max || hasControlChar(raw)) {
    issues.push({ path, code: 'invalid-name' });
    return '';
  }
  return raw.trim();
}

function checkVariant(raw: unknown, mode: 'light' | 'dark', path: string, issues: Issue[]): ThemeVariant | undefined {
  if (raw === undefined) return undefined;
  if (!isObject(raw)) return void issues.push({ path, code: 'not-object' });
  const out: ThemeVariant = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!(THEME_TOKENS as readonly string[]).includes(k)) {
      issues.push({ path: `${path}.${k}`, code: 'unknown-token' });
      continue;
    }
    if (typeof v !== 'string' || v.length > 64) {
      issues.push({ path: `${path}.${k}`, code: 'invalid-color' });
      continue;
    }
    if (DANGEROUS_CSS.test(v)) {
      issues.push({ path: `${path}.${k}`, code: 'forbidden-value' });
      continue;
    }
    if (!parseColor(v)) {
      issues.push({ path: `${path}.${k}`, code: 'invalid-color' });
      continue;
    }
    out[k as ThemeToken] = v.trim().toLowerCase();
  }
  const merged = { ...THEME_BASELINE[mode], ...out };
  for (const rule of THEME_CONTRAST) {
    // 只校验这个主题包实际动到的组合；完全没覆盖的组合是宿主默认值，已经达标
    if (!out[rule.fg] && !out[rule.bg]) continue;
    const ratio = contrastRatio(merged[rule.fg]!, merged[rule.bg]!);
    if (!(ratio >= rule.min)) issues.push({ path: `${path}.${rule.fg}`, code: `low-contrast:${rule.bg}` });
  }
  return out;
}

export function validateThemePack(raw: unknown, path = 'theme'): Checked<ThemePack> {
  if (!isObject(raw)) return fail([{ path, code: 'not-object' }]);
  const issues: Issue[] = [];
  for (const k of Object.keys(raw)) if (!['id', 'name', 'targets', 'light', 'dark'].includes(k)) issues.push({ path: `${path}.${k}`, code: 'unknown-key' });
  const id = typeof raw.id === 'string' && PACK_ID_RE.test(raw.id) ? raw.id : (issues.push({ path: `${path}.id`, code: 'invalid-id' }), '');
  const name = checkName(raw.name, `${path}.name`, issues);
  const targets = raw.targets === undefined ? (['app'] as ThemeTarget[]) : pickList(raw.targets, ['app', 'public'] as const, `${path}.targets`, issues);
  if (!targets.length) issues.push({ path: `${path}.targets`, code: 'empty' });
  const light = checkVariant(raw.light, 'light', `${path}.light`, issues);
  const dark = checkVariant(raw.dark, 'dark', `${path}.dark`, issues);
  if (!light && !dark) issues.push({ path, code: 'no-variant' });
  return issues.length ? fail(issues) : pass({ id, name, targets, ...(light ? { light } : {}), ...(dark ? { dark } : {}) });
}

// ---------- 卡片规格 ----------

/** 插件卡片的硬性资源上限：沙箱计算超时、输出体积、嵌套、行数、点数、单页卡片数与文字长度 */
export const CARD_SPEC_LIMITS = {
  timeoutMs: 500,
  maxBytes: 32768,
  maxDepth: 8,
  maxRows: 20,
  maxPoints: 366,
  maxCardsPerPage: 4,
  maxTitleLen: 60,
  maxTextLen: 160,
} as const;

export const CARD_TEMPLATES = ['number', 'trend', 'compare', 'share', 'rows'] as const;
export type CardTemplate = (typeof CARD_TEMPLATES)[number];

export interface CardSource {
  pluginId: string;
  pluginName: string;
}
interface CardBase {
  title: string;
  /** 单位：币种代码或短文字 */
  unit?: string;
  note?: string;
  /** 插件来源；公开页必带，界面据此展示来源角标，防止伪装成官方指标 */
  source?: CardSource;
}
export type CardSpec =
  | (CardBase & { template: 'number'; value: number; delta?: number })
  | (CardBase & { template: 'trend'; points: Array<{ x: string; y: number }> })
  | (CardBase & { template: 'compare'; items: Array<{ label: string; value: number }> })
  | (CardBase & { template: 'share'; parts: Array<{ label: string; value: number }> })
  | (CardBase & { template: 'rows'; rows: Array<{ label: string; value: string | number; note?: string }> });

const URL_IN_TEXT =
  /(?:https?:|ftp:|file:|blob:|javascript:|vbscript:|data:|&#|&colon;|\b(?:www\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.(?:com|net|org|io|dev|app|co|cn|me|ai|gg|xyz|sh|to|cc|tv|uk|de|jp|fr|ru|in|info|biz|site|online|link|page|date)(?:\/|\b))/i;

function depthOf(v: unknown, limit: number, d = 0): number {
  if (d > limit) return d;
  if (Array.isArray(v)) return v.reduce<number>((m, x) => Math.max(m, depthOf(x, limit, d + 1)), d + 1);
  if (isObject(v)) return Object.values(v).reduce<number>((m, x) => Math.max(m, depthOf(x, limit, d + 1)), d + 1);
  return d;
}

/**
 * 校验并重建插件输出的卡片。publicMode：公开页快照，任何文字都不得含网址或脚本协议，必须带插件来源。
 * 输出按模板逐字段重建，多余字段丢弃；体积、嵌套、行数与点数超限直接拒绝。
 */
export function validateCardSpec(raw: unknown, opts: { publicMode?: boolean } = {}): Checked<CardSpec> {
  const L = CARD_SPEC_LIMITS;
  let size: number;
  try {
    size = new TextEncoder().encode(JSON.stringify(raw) ?? '').length;
  } catch {
    return fail([{ path: '$', code: 'not-serializable' }]);
  }
  if (size > L.maxBytes) return fail([{ path: '$', code: 'too-large' }]);
  if (depthOf(raw, L.maxDepth) > L.maxDepth) return fail([{ path: '$', code: 'too-deep' }]);
  if (!isObject(raw)) return fail([{ path: '$', code: 'not-object' }]);
  const issues: Issue[] = [];
  const str = (v: unknown, path: string, max: number, required = false): string | undefined => {
    if (v === undefined && !required) return undefined;
    if (typeof v !== 'string' || (required && !v.trim())) return void issues.push({ path, code: 'invalid-text' });
    if (textLen(v) > max) return void issues.push({ path, code: 'too-long' });
    if (hasControlChar(v, [0x09, 0x0a])) return void issues.push({ path, code: 'control-char' });
    if (opts.publicMode && URL_IN_TEXT.test(v)) return void issues.push({ path, code: 'url-forbidden' });
    return v;
  };
  const num = (v: unknown, path: string): number => {
    if (typeof v !== 'number' || !Number.isFinite(v)) issues.push({ path, code: 'invalid-number' });
    return v as number;
  };
  const list = (v: unknown, path: string, max: number): unknown[] => {
    if (!Array.isArray(v)) return (issues.push({ path, code: 'not-array' }), []);
    if (v.length > max) return (issues.push({ path, code: 'too-many' }), []);
    return v;
  };
  const template = raw.template as CardTemplate;
  if (!CARD_TEMPLATES.includes(template)) return fail([{ path: '$.template', code: 'unknown-template' }]);
  const base: CardBase = { title: str(raw.title, '$.title', L.maxTitleLen, true) ?? '' };
  const unit = str(raw.unit, '$.unit', 16);
  const note = str(raw.note, '$.note', L.maxTextLen);
  if (unit !== undefined) base.unit = unit;
  if (note !== undefined) base.note = note;
  if (raw.source !== undefined || opts.publicMode) {
    const s = raw.source;
    if (!isObject(s)) issues.push({ path: '$.source', code: opts.publicMode ? 'source-required' : 'not-object' });
    else {
      const pluginId =
        typeof s.pluginId === 'string' && PLUGIN_ID_RE.test(s.pluginId) ? s.pluginId : (issues.push({ path: '$.source.pluginId', code: 'invalid-id' }), '');
      base.source = { pluginId, pluginName: str(s.pluginName, '$.source.pluginName', L.maxTitleLen, true) ?? '' };
    }
  }
  let card: CardSpec;
  switch (template) {
    case 'number': {
      card = { ...base, template, value: num(raw.value, '$.value') };
      if (raw.delta !== undefined) card.delta = num(raw.delta, '$.delta');
      break;
    }
    case 'trend':
      card = {
        ...base,
        template,
        points: list(raw.points, '$.points', L.maxPoints).map((p, i) => {
          const o = isObject(p) ? p : {};
          return { x: str(o.x, `$.points[${i}].x`, 32, true) ?? '', y: num(o.y, `$.points[${i}].y`) };
        }),
      };
      break;
    case 'compare':
    case 'share': {
      const key = template === 'compare' ? 'items' : 'parts';
      const items = list(raw[key], `$.${key}`, L.maxRows).map((p, i) => {
        const o = isObject(p) ? p : {};
        return { label: str(o.label, `$.${key}[${i}].label`, L.maxTitleLen, true) ?? '', value: num(o.value, `$.${key}[${i}].value`) };
      });
      card = template === 'compare' ? { ...base, template, items } : { ...base, template, parts: items };
      break;
    }
    case 'rows':
      card = {
        ...base,
        template,
        rows: list(raw.rows, '$.rows', L.maxRows).map((r, i) => {
          const o = isObject(r) ? r : {};
          const value = typeof o.value === 'number' ? num(o.value, `$.rows[${i}].value`) : (str(o.value, `$.rows[${i}].value`, L.maxTextLen, true) ?? '');
          const rowNote = str(o.note, `$.rows[${i}].note`, L.maxTextLen);
          return { label: str(o.label, `$.rows[${i}].label`, L.maxTitleLen, true) ?? '', value, ...(rowNote !== undefined ? { note: rowNote } : {}) };
        }),
      };
      break;
  }
  return issues.length ? fail(issues) : pass(card);
}

/** 一页上的插件卡片：数量超过上限时拒绝整批，避免挤占宿主布局 */
export function validateCardPage(raw: unknown, opts: { publicMode?: boolean } = {}): Checked<CardSpec[]> {
  if (!Array.isArray(raw)) return fail([{ path: '$', code: 'not-array' }]);
  if (raw.length > CARD_SPEC_LIMITS.maxCardsPerPage) return fail([{ path: '$', code: 'too-many' }]);
  const out: CardSpec[] = [];
  const issues: Issue[] = [];
  raw.forEach((c, i) => {
    const r = validateCardSpec(c, opts);
    if (r.ok) out.push(r.value);
    else issues.push(...r.issues.map((x) => ({ path: x.path.replace(/^\$/, `$[${i}]`), code: x.code })));
  });
  return issues.length ? fail(issues) : pass(out);
}

// ---------- 服务目录包 ----------

export const CATALOG_CATEGORIES = [
  'ai',
  'tools',
  'productivity',
  'domains',
  'storage',
  'media',
  'music',
  'shopping',
  'education',
  'news',
  'social',
  'developer',
] as const;
export interface CatalogPackEntry {
  name: string;
  aka: string[];
  cat: (typeof CATALOG_CATEGORIES)[number];
  url: string;
  /** 图标地址：选用时由宿主下载并物化成内嵌缩略图，不在账本里存外链 */
  icon?: string;
  chargeLeadDays?: number;
  cancelLeadDays?: number;
}
export interface CatalogPack {
  id: string;
  name: string;
  services: CatalogPackEntry[];
}
export const CATALOG_MAX_SERVICES = 500;

const publicHttpsUrl = (v: unknown): v is string => {
  if (typeof v !== 'string' || v.length > 2048 || /[\r\n]/.test(v)) return false;
  try {
    const u = new URL(v);
    if (u.protocol !== 'https:' || u.username || u.password || u.port || !u.hostname) return false;
    return isEgressOrigin(`https://${u.hostname.toLowerCase().replace(/\.+$/, '')}`);
  } catch {
    return false;
  }
};

export function validateCatalogPack(raw: unknown, path = 'catalog'): Checked<CatalogPack> {
  if (!isObject(raw)) return fail([{ path, code: 'not-object' }]);
  const issues: Issue[] = [];
  const id = typeof raw.id === 'string' && PACK_ID_RE.test(raw.id) ? raw.id : (issues.push({ path: `${path}.id`, code: 'invalid-id' }), '');
  const name = checkName(raw.name, `${path}.name`, issues);
  const services: CatalogPackEntry[] = [];
  if (!Array.isArray(raw.services) || !raw.services.length) issues.push({ path: `${path}.services`, code: 'empty' });
  else if (raw.services.length > CATALOG_MAX_SERVICES) issues.push({ path: `${path}.services`, code: 'too-many' });
  else
    raw.services.forEach((s, i) => {
      const p = `${path}.services[${i}]`;
      if (!isObject(s)) return void issues.push({ path: p, code: 'not-object' });
      const entry: CatalogPackEntry = {
        name: checkName(s.name, `${p}.name`, issues),
        aka: [],
        cat: (CATALOG_CATEGORIES as readonly string[]).includes(s.cat as string)
          ? (s.cat as CatalogPackEntry['cat'])
          : (issues.push({ path: `${p}.cat`, code: 'unknown-value' }), 'tools'),
        url: publicHttpsUrl(s.url) ? s.url : (issues.push({ path: `${p}.url`, code: 'invalid-url' }), ''),
      };
      if (s.aka !== undefined) {
        if (!Array.isArray(s.aka) || s.aka.length > 20) issues.push({ path: `${p}.aka`, code: 'invalid-list' });
        else s.aka.forEach((a, j) => entry.aka.push(checkName(a, `${p}.aka[${j}]`, issues)));
      }
      if (s.icon !== undefined) {
        if (publicHttpsUrl(s.icon)) entry.icon = s.icon;
        else issues.push({ path: `${p}.icon`, code: 'invalid-url' });
      }
      for (const k of ['chargeLeadDays', 'cancelLeadDays'] as const) {
        if (s[k] === undefined) continue;
        if (Number.isInteger(s[k]) && (s[k] as number) >= 0 && (s[k] as number) <= 365) entry[k] = s[k] as number;
        else issues.push({ path: `${p}.${k}`, code: 'invalid-number' });
      }
      services.push(entry);
    });
  return issues.length ? fail(issues) : pass({ id, name, services });
}

// ---------- 语言包 ----------

export interface LocalePack {
  /** BCP 47 语言标签，如 de、pt-BR、zh-Hant-TW */
  locale: string;
  /** 扁平文案：键为点分路径 */
  messages: Record<string, string>;
}
export const LOCALE_MAX_MESSAGES = 5000;
/** 高敏安全/权限/审查卡文案键前缀：语言包绝不允许改写，防止伪造「低风险」或篡改授权确认页 */
export const PROTECTED_LOCALE_PREFIXES = [
  'plugins.',
  'oauth.',
  'connect.',
  'security.',
  'server.',
  'app.login.',
  'settings.security.',
  'settings.backup.',
] as const;
export const isProtectedLocaleKey = (key: string): boolean => PROTECTED_LOCALE_PREFIXES.some((p) => key.startsWith(p));
const LOCALE_RE = /^[a-z]{2,3}(?:-[A-Z][a-z]{3})?(?:-(?:[A-Z]{2}|\d{3}))?$/;
const MESSAGE_KEY_RE = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+){0,7}$/;

export function validateLocalePack(raw: unknown, path = 'locale'): Checked<LocalePack> {
  if (!isObject(raw)) return fail([{ path, code: 'not-object' }]);
  const issues: Issue[] = [];
  const locale =
    typeof raw.locale === 'string' && LOCALE_RE.test(raw.locale) ? raw.locale : (issues.push({ path: `${path}.locale`, code: 'invalid-locale' }), '');
  const messages: Record<string, string> = {};
  if (!isObject(raw.messages)) issues.push({ path: `${path}.messages`, code: 'not-object' });
  else {
    const entries = Object.entries(raw.messages);
    if (entries.length > LOCALE_MAX_MESSAGES) issues.push({ path: `${path}.messages`, code: 'too-many' });
    else
      for (const [k, v] of entries) {
        if (!MESSAGE_KEY_RE.test(k) || k.split('.').some((x) => FORBIDDEN_KEYS.has(x))) issues.push({ path: `${path}.messages.${k}`, code: 'invalid-key' });
        else if (isProtectedLocaleKey(k)) issues.push({ path: `${path}.messages.${k}`, code: 'protected-key' });
        else if (typeof v !== 'string' || textLen(v) > 2000 || hasControlChar(v, [0x09, 0x0a]) || /[<>]/.test(v))
          issues.push({ path: `${path}.messages.${k}`, code: 'invalid-text' });
        else messages[k] = v;
      }
  }
  return issues.length ? fail(issues) : pass({ locale, messages });
}

// ---------- 声明式 Webhook 渠道模板 ----------

/** 请求体模板可用的提醒字段 */
export const DIGEST_PLACEHOLDERS = ['subject', 'title', 'intro', 'kind', 'date', 'text', 'markdown', 'url'] as const;
export interface WebhookField {
  key: string;
  label: string;
  /** 令牌类字段：界面按密码框处理，回显时打码 */
  secret?: boolean;
}
export interface WebhookChannelTemplate {
  id: string;
  name: string;
  method: 'POST' | 'PUT';
  /** 目标地址：固定 https 地址，或整串只引用一个用户字段（{{config.url}}） */
  url: string;
  headers: Record<string, string>;
  contentType: 'application/json' | 'text/plain';
  body: string;
  fields: WebhookField[];
}

const PLACEHOLDER_RE = /\{\{\s*([^{}]*?)\s*\}\}/g;
const FIELD_KEY_RE = /^[a-z][a-zA-Z0-9]{0,31}$/;
const HEADER_NAME_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/;
/** 由运行时决定、模板不能改的请求头 */
const RESERVED_HEADERS: ReadonlySet<string> = new Set([
  'host',
  'content-length',
  'content-type',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'upgrade',
  'te',
  'trailer',
  'proxy-authorization',
  'cookie',
  'expect',
]);

/** 模板里的占位符必须在白名单里：提醒字段，或本模板声明过的用户字段 */
function checkPlaceholders(
  text: string,
  allowDigest: boolean,
  fields: ReadonlySet<string>,
  path: string,
  issues: Issue[],
  secretFields: ReadonlySet<string> = new Set(),
): void {
  for (const m of text.matchAll(PLACEHOLDER_RE)) {
    const name = m[1];
    const digestOk = allowDigest && name.startsWith('digest.') && (DIGEST_PLACEHOLDERS as readonly string[]).includes(name.slice(7));
    const fieldOk = name.startsWith('config.') && fields.has(name.slice(7));
    // {{secret.x}} 只能引用本模板声明为 secret 的字段：值来自只写密钥，安装包无法预设
    const secretOk = name.startsWith('secret.') && secretFields.has(name.slice(7));
    if (!digestOk && !fieldOk && !secretOk) issues.push({ path, code: `unknown-placeholder:${name}` });
  }
  if (/\{\{|\}\}/.test(text.replace(PLACEHOLDER_RE, ''))) issues.push({ path, code: 'unbalanced-placeholder' });
}

export function validateWebhookTemplate(raw: unknown, path = 'webhook'): Checked<WebhookChannelTemplate> {
  if (!isObject(raw)) return fail([{ path, code: 'not-object' }]);
  const issues: Issue[] = [];
  const id = typeof raw.id === 'string' && PACK_ID_RE.test(raw.id) ? raw.id : (issues.push({ path: `${path}.id`, code: 'invalid-id' }), '');
  const name = checkName(raw.name, `${path}.name`, issues);
  const method =
    raw.method === undefined
      ? 'POST'
      : raw.method === 'POST' || raw.method === 'PUT'
        ? raw.method
        : (issues.push({ path: `${path}.method`, code: 'invalid-method' }), 'POST');
  const contentType =
    raw.contentType === undefined || raw.contentType === 'application/json'
      ? 'application/json'
      : raw.contentType === 'text/plain'
        ? 'text/plain'
        : (issues.push({ path: `${path}.contentType`, code: 'invalid-content-type' }), 'application/json');
  const fields: WebhookField[] = [];
  if (raw.fields !== undefined) {
    if (!Array.isArray(raw.fields) || raw.fields.length > 8) issues.push({ path: `${path}.fields`, code: 'invalid-list' });
    else
      raw.fields.forEach((f, i) => {
        const o = isObject(f) ? f : {};
        const key = typeof o.key === 'string' && FIELD_KEY_RE.test(o.key) && !fields.some((x) => x.key === o.key) ? o.key : '';
        if (!key) issues.push({ path: `${path}.fields[${i}].key`, code: 'invalid-key' });
        fields.push({ key, label: checkName(o.label, `${path}.fields[${i}].label`, issues), ...(o.secret === true ? { secret: true } : {}) });
      });
  }
  const fieldKeys = new Set(fields.map((f) => f.key));
  const secretKeys = new Set(fields.filter((f) => f.secret).map((f) => f.key));
  let url = '';
  if (typeof raw.url !== 'string' || /[\r\n]/.test(raw.url)) issues.push({ path: `${path}.url`, code: 'invalid-url' });
  else {
    const ref = /^\{\{\s*config\.([a-zA-Z0-9]+)\s*\}\}$/.exec(raw.url);
    if (ref ? fieldKeys.has(ref[1]) : publicHttpsUrl(raw.url) && !raw.url.includes('{{')) url = raw.url;
    else issues.push({ path: `${path}.url`, code: 'invalid-url' });
  }
  const headers: Record<string, string> = {};
  if (raw.headers !== undefined) {
    if (!isObject(raw.headers) || Object.keys(raw.headers).length > 16) issues.push({ path: `${path}.headers`, code: 'invalid-headers' });
    else
      for (const [k, v] of Object.entries(raw.headers)) {
        const p = `${path}.headers.${k}`;
        // CRLF 会把一个头拆成多个、甚至伪造请求体，名与值都不许有换行
        if (!HEADER_NAME_RE.test(k)) issues.push({ path: p, code: 'invalid-header-name' });
        else if (RESERVED_HEADERS.has(k.toLowerCase())) issues.push({ path: p, code: 'reserved-header' });
        else if (typeof v !== 'string' || v.length > 1024 || hasControlChar(v, [0x09])) issues.push({ path: p, code: 'invalid-header-value' });
        else {
          // 请求头只能引用用户字段：提醒文字可能带换行，不能拼进请求头
          checkPlaceholders(v, false, fieldKeys, p, issues, secretKeys);
          headers[k] = v;
        }
      }
  }
  let body = '';
  if (typeof raw.body !== 'string' || raw.body.length > 8192) issues.push({ path: `${path}.body`, code: 'invalid-body' });
  else {
    checkPlaceholders(raw.body, true, fieldKeys, `${path}.body`, issues, secretKeys);
    // JSON 请求体：所有占位符只能出现在字符串字面量内部（渲染时按 JSON 字符串转义），防止注入额外 JSON 字段
    if (contentType === 'application/json') {
      const sample = raw.body.replace(PLACEHOLDER_RE, 'PLACEHOLDER');
      try {
        JSON.parse(sample);
        // 再把占位符换成带引号的探针：若占位符在字符串外，换完仍然或才变成合法 JSON，而把占位符换成纯裸标识时会直接 JSON.parse 失败
        const probe = raw.body.replace(PLACEHOLDER_RE, '__CALENDS_STR_PROBE__');
        JSON.parse(probe);
      } catch {
        issues.push({ path: `${path}.body`, code: 'invalid-json-template' });
      }
    }
    body = raw.body;
  }
  return issues.length ? fail(issues) : pass({ id, name, method, url, headers, contentType, body, fields });
}

// ---------- 插件清单 ----------

export const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9.-]{1,62}[a-z0-9]$/;

/**
 * 宿主自己的开关（事件投递、MCP 只读授权与写令牌放行）：只能经各自的专用接口改，安装包、插件配置 Schema、
 * 通用配置接口与插件运行时拿到的 config 里都不得出现。
 */
export const HOST_CONFIG_KEYS: readonly string[] = ['outboxEnabled', 'mcpReadEnabled', 'mcpAllowWriteToken', 'mcpToolsEnabled'];

/**
 * 规范的来源归属：升级时据此判断是否换了来源（服务端与设置页共用）。github 去掉 @tag 并转小写（正常升级不误报），
 * registry 取目录地址的 origin + pathname（忽略查询串），official（内置官方包与官方签名目录同属一类）与 local 各自一类。
 */
export function pluginSourceOriginKey(sourceType: string | undefined, sourceRef?: string | null): string {
  if (sourceType === 'official') return 'official';
  if (sourceType === 'github') {
    const m = /^(?:github:)?([^/@\s]+)\/([^/@\s]+)(?:@.*)?$/.exec(sourceRef ?? '');
    return m ? `github:${m[1].toLowerCase()}/${m[2].toLowerCase()}` : `github:${(sourceRef ?? '').toLowerCase()}`;
  }
  if (sourceType === 'registry') {
    try {
      const u = new URL(sourceRef ?? '');
      return `registry:${u.origin}${u.pathname}`;
    } catch {
      return `registry:${sourceRef ?? ''}`;
    }
  }
  return 'local';
}

/** 去掉宿主开关后的配置副本（交给插件运行时、写回通用配置前用） */
export function withoutHostConfig<T extends Record<string, unknown>>(cfg: T): T {
  const out = { ...cfg };
  for (const k of HOST_CONFIG_KEYS) delete out[k];
  return out;
}

/**
 * 插件 kv 的键：字母、数字与 _ . : -，最长 128；整个键只由点组成（. 与 ..）一律拒绝，
 * 否则拼进地址后会被当成路径段解析（/kv/.. 落到 /api/plugins/<id>）。不含 / \ % 与空白。
 */
export const PLUGIN_KV_KEY_RE = /^(?!\.+$)[A-Za-z0-9_.:-]{1,128}$/;
/** 保留 ID：宿主与官方命名空间，第三方插件不可占用或冒充 */
export const RESERVED_PLUGIN_IDS: ReadonlySet<string> = new Set([
  'calends',
  'core',
  'system',
  'builtin',
  'internal',
  'official',
  'admin',
  'plugins',
  'api',
  'public',
  // 与 /api/plugins/* 下的宿主路由同名，留给宿主
  'catalog',
  'proposals',
  'registry',
  'sandbox-boot',
  'preview',
  'install',
  'entity',
  'active-theme',
  'rev',
]);
export const RESERVED_PLUGIN_PREFIXES = ['calends.', 'core.', 'builtin.', 'official.', 'system.', 'admin.'];
export const MAX_SURFACES = 12;
export const MAX_ACTIONS = 8;
export const PLUGIN_PAGE_ICONS = [
  'chart',
  'cal',
  'list',
  'wallet',
  'coins',
  'receipt',
  'file',
  'folder',
  'bell',
  'leaf',
  'globe',
  'link',
  'users',
  'swap',
] as const;
export type PluginPageIcon = (typeof PLUGIN_PAGE_ICONS)[number];

/** 插件卡片可选的宿主内置图标白名单（绝不含星星类图标）；自定义品牌标识可用随包 .svg 资源（≤ 16 KiB，<img> + sandbox CSP 隔离展示） */
export const PLUGIN_ICONS = [...PLUGIN_PAGE_ICONS, 'shapes', 'chart-pie', 'waves', 'import', 'layers', 'sliders', 'tag', 'wrench'] as const;
export type PluginIcon = (typeof PLUGIN_ICONS)[number];
export const PLUGIN_ICON_MAX_BYTES = 16 * 1024;
export const isPluginBuiltinIcon = (v: unknown): v is PluginIcon => typeof v === 'string' && (PLUGIN_ICONS as readonly string[]).includes(v);
export const isPluginSvgIcon = (v: unknown): v is string => typeof v === 'string' && v.toLowerCase().endsWith('.svg') && !!normalizeAssetPath(v);

/** 随包 SVG 图标的基础静态检查（纵深防御；前端仍只经 <img> + sandbox CSP 隔离加载，绝不内联 DOM） */
export function isSafeSvgIcon(content: string): boolean {
  const trimmed = content.trimStart();
  if (!trimmed || new TextEncoder().encode(content).byteLength > PLUGIN_ICON_MAX_BYTES) return false;
  if (!/^(?:<\?xml[\s\S]*?\?>\s*)?(?:<!--[\s\S]*?-->\s*)*<svg[\s>]/i.test(trimmed)) return false;
  if (/<\s*(?:script|foreignobject|iframe|object|embed)\b/i.test(trimmed)) return false;
  if (/\bon[a-z]+\s*=/i.test(trimmed)) return false;
  if (/javascript:|vbscript:|data\s*:\s*text\/html/i.test(trimmed)) return false;
  return true;
}

export type PluginTier = 1 | 2 | 3;
export const CARD_SLOTS = ['overview', 'report', 'public.widget'] as const;
export type CardSlot = (typeof CARD_SLOTS)[number];

/** 插件自带的标题：一段文字，或带 default（缺译时的原文）的按语言对照表 */
export type LocalizedTitle = string | { default: string; [locale: string]: string };
export const TITLE_MAX = 40;
export const TITLE_MAX_LOCALES = 20;
export function titleText(title: LocalizedTitle, locale: string): string {
  if (typeof title === 'string') return title;
  const lang = locale.split('-')[0];
  return (Object.hasOwn(title, locale) && title[locale]) || (Object.hasOwn(title, lang) && title[lang]) || title.default;
}

export interface PluginCardDecl {
  id: string;
  slot: CardSlot;
  title: LocalizedTitle;
}
/** 界面插槽：宿主决定位置与传入参数，内容由插件返回的节点树决定 */
export const SURFACE_SLOTS = ['nav.page', 'family.mode', 'family.view', 'subscription.section', 'person.section', 'sheet'] as const;
export type SurfaceSlot = (typeof SURFACE_SLOTS)[number];
export const SURFACE_SIZES = ['narrow', 'detail'] as const;
export type SurfaceSize = (typeof SURFACE_SIZES)[number];
export interface PluginSurfaceDecl {
  id: string;
  slot: SurfaceSlot;
  title: LocalizedTitle;
  icon?: PluginPageIcon;
  /** 只用于 sheet */
  size?: SurfaceSize;
  /** 只用于 subscription.section / person.section：该集合引用了这个对象时才挂载 */
  when?: { refs: string };
}
export const ACTION_TARGETS = ['subscription', 'palette'] as const;
export type ActionTarget = (typeof ACTION_TARGETS)[number];
export interface PluginActionDecl {
  id: string;
  on: ActionTarget;
  title: LocalizedTitle;
  icon?: PluginPageIcon;
  /** 本插件的 nav.page 或 sheet 界面 */
  opens: string;
}
export interface PluginEditorSection {
  id: string;
  title: string;
  schema: JsonSchema;
}
/** Tier 3 远程协议：每个钩子一个精确的 https 端点，主机必须在 capabilities.egress 里 */
export const REMOTE_HOOKS = ['fxProvider', 'notifyChannel', 'backupStore', 'importerParser', 'outbox'] as const;
export type RemoteHook = (typeof REMOTE_HOOKS)[number];
/** 事件投递可订阅的事件类型 */
export const OUTBOX_EVENTS = ['ledger.changed'] as const;
export type OutboxEvent = (typeof OUTBOX_EVENTS)[number];
export interface RemoteEndpoint {
  endpoint: string;
}
export interface PluginRemote {
  fxProvider?: RemoteEndpoint;
  notifyChannel?: RemoteEndpoint & { name: string };
  backupStore?: RemoteEndpoint;
  importerParser?: RemoteEndpoint;
  outbox?: RemoteEndpoint & { events: OutboxEvent[] };
}
/** 结构化集合：插件自己的记录，按 Schema 校验、最多 3 个类型保序索引 */
export interface PluginCollectionDecl {
  id: string;
  /** 记录结构版本：正整数，默认 1；写入的记录带上它，回滚与恢复据此提示结构差异 */
  schemaVer: number;
  /** 顶层必须是 object */
  schema: JsonSchema;
  /** 最多 3 个顶层标量属性名，依次对应 idx1..idx3；同一集合 ID 装上后不可再改 */
  indexes: string[];
  /** 指向核心订阅 / 人员 ID 的字段（字符串或字符串数组）；订阅引用在读取时据此算出失效项 */
  refs?: { subscriptionIdFields: string[]; personIdFields?: string[] };
  /** 允许 MCP 只读元工具读取（还需用户在插件设置里打开） */
  mcpReadable?: boolean;
}
/** 供 AI 执行的操作：清单只写声明，宿主逐步执行（步骤语言见 plugin-tools.ts） */
export interface PluginToolDecl {
  id: string;
  title: LocalizedTitle;
  /** 给 AI 看的一句话说明，也是列表里唯一的说明 */
  description: string;
  /** 顶层是不收多余字段的 object */
  input: JsonSchema;
  steps: ToolStep[];
  /** 确认卡与预览里的几行内容；账本改动由宿主另外列出，不靠它 */
  summary?: PluginToolSummary[];
}
export interface PluginToolSummary {
  label: LocalizedTitle;
  /** 表达式；算不出来的一行不显示 */
  value?: unknown;
  /** 固定文字，与 value 二选一 */
  text?: LocalizedTitle;
  /** 表达式：币种，有它时按金额显示 */
  currency?: unknown;
  /** 表达式：每期几个月，与金额一起显示 */
  months?: unknown;
  /** 表达式：有值才显示这一行 */
  when?: unknown;
}
export interface PluginContributes {
  themes?: ThemePack[];
  locales?: LocalePack[];
  catalogs?: CatalogPack[];
  webhooks?: WebhookChannelTemplate[];
  cards?: PluginCardDecl[];
  editorSections?: PluginEditorSection[];
  surfaces?: PluginSurfaceDecl[];
  actions?: PluginActionDecl[];
  remote?: PluginRemote;
  collections?: PluginCollectionDecl[];
  tools?: PluginToolDecl[];
}
export interface PluginManifest {
  id: string;
  name: string;
  version: string;
  api: string;
  tier: PluginTier;
  description?: string;
  author?: string;
  homepage?: string;
  /** 可选图标：宿主内置图标名（PLUGIN_ICONS）或随包 .svg 资源路径（assets 中声明，≤ 16 KiB） */
  icon?: string;
  capabilities: PluginCapabilities;
  contributes: PluginContributes;
  /** 可执行插件的入口脚本（assets 里的一个 .js 路径）；声明卡片或界面时必填 */
  main?: string;
  /** 插件自己的文案：语言到 .json 资源路径，宿主核对哈希后注入 */
  strings?: Record<string, string>;
  /** 随包资源的完整性清单：路径 → SHA-256（小写十六进制）。安装与读取时逐个核对，不符即拒绝 */
  assets?: Record<string, string>;
  /** 插件配置的 Schema：来源配置与用户配置合并后按它校验，不合格时插件停用（fail-closed） */
  config?: JsonSchema;
}

// ---------- 随包资源 ----------

/** 资源扩展名与响应类型：只认这五种纯文本格式 */
export const PLUGIN_ASSET_TYPES: Readonly<Record<string, string>> = {
  js: 'application/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  html: 'text/html; charset=utf-8',
  json: 'application/json; charset=utf-8',
  svg: 'image/svg+xml',
};
export const PLUGIN_MAX_ASSETS = 32;
const ASSET_SEGMENT_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/;
export const SHA256_RE = /^[a-f0-9]{64}$/;

/**
 * 资源路径规范化：拒绝 ..、开头的 /、反斜杠、空字节、百分号编码（含 %2f / %5c）、空段与不在白名单里的扩展名。
 * 通过时返回原样路径与对应的响应类型；不做解码，免得编码绕过。
 */
export function normalizeAssetPath(raw: unknown): { path: string; contentType: string } | undefined {
  if (typeof raw !== 'string' || !raw || raw.length > 200) return undefined;
  if (raw.startsWith('/') || raw.includes('\\') || raw.includes('\0') || raw.includes('%') || hasControlChar(raw)) return undefined;
  const parts = raw.split('/');
  if (parts.length > 4 || parts.some((x) => x === '.' || x === '..' || !ASSET_SEGMENT_RE.test(x) || x.includes('..'))) return undefined;
  const ext = raw.slice(raw.lastIndexOf('.') + 1).toLowerCase();
  const contentType = Object.hasOwn(PLUGIN_ASSET_TYPES, ext) ? PLUGIN_ASSET_TYPES[ext] : undefined;
  return contentType ? { path: raw, contentType } : undefined;
}

// 严格 SemVer 2.0.0 子集：先行版本标识符非空、纯数字不带前导零；不接受构建元数据（+build），先行版本部分不超过 32 个字符
const SEMVER_RE =
  /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?$/;
const SEMVER_PRE_MAX = 32;

export function isStrictSemver(v: unknown): v is string {
  // 先限长再跑正则：先行版本标识符的交替分支在超长输入上会回溯
  if (typeof v !== 'string' || v.length > 64) return false;
  const m = SEMVER_RE.exec(v);
  return !!m && (m[4] === undefined || m[4].length <= SEMVER_PRE_MAX);
}

/** SemVer 2.0.0 §11 优先级：返回 -1 / 0 / 1；任一不是合法版本时抛错 */
export function compareSemver(a: string, b: string): -1 | 0 | 1 {
  if (!isStrictSemver(a) || !isStrictSemver(b)) throw new Error('invalid semver');
  const pa = SEMVER_RE.exec(a)!;
  const pb = SEMVER_RE.exec(b)!;
  const sign = (n: number) => (n < 0 ? -1 : n > 0 ? 1 : 0) as -1 | 0 | 1;
  for (let i = 1; i <= 3; i++) {
    const d = Number(pa[i]) - Number(pb[i]);
    if (d) return sign(d);
  }
  // 有先行版本的低于正式版本
  if (pa[4] === undefined || pb[4] === undefined) return pa[4] === pb[4] ? 0 : pa[4] === undefined ? 1 : -1;
  const xa = pa[4].split('.');
  const xb = pb[4].split('.');
  for (let i = 0; i < Math.min(xa.length, xb.length); i++) {
    const na = /^\d+$/.test(xa[i]);
    const nb = /^\d+$/.test(xb[i]);
    if (na && nb) {
      // 位数先比：数字标识符不限长度，不能转 Number 丢精度
      const d = xa[i].length - xb[i].length || (xa[i] < xb[i] ? -1 : xa[i] > xb[i] ? 1 : 0);
      if (d) return sign(d);
    } else if (na !== nb) return na ? -1 : 1;
    else if (xa[i] !== xb[i]) return xa[i] < xb[i] ? -1 : 1;
  }
  return sign(xa.length - xb.length);
}

/**
 * 宽松比较：已装插件的旧版本号可能来自更早的宿主、不是严格 SemVer。不合法的版本号低于任何合法版本号，
 * 两个都不合法时字符串相同为 0、否则按字符串序；任何输入都不抛错。
 */
export function compareSemverLoose(a: string, b: string): -1 | 0 | 1 {
  const va = isStrictSemver(a);
  const vb = isStrictSemver(b);
  if (va && vb) return compareSemver(a, b);
  if (va !== vb) return va ? 1 : -1;
  const sa = String(a);
  const sb = String(b);
  return sa === sb ? 0 : sa < sb ? -1 : 1;
}

// ---------- 结构化集合 ----------

export const MAX_COLLECTIONS = 8;
export const MAX_COLLECTION_INDEXES = 3;
export const MAX_COLLECTION_REF_FIELDS = 4;
export const COLLECTION_ID_RE = /^[a-z][a-z0-9_-]{0,31}$/;
/** 与 /api/plugins/:id/records/batch 路由同名，留给宿主 */
export const RESERVED_COLLECTION_IDS: ReadonlySet<string> = new Set(['batch']);
export const PLUGIN_RECORD_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
/** mcpReadable 集合的属性名：只认标识符，元工具输出的字段名不夹带自然语言 */
export const MCP_FIELD_RE = /^[a-zA-Z_][a-zA-Z0-9_]{0,47}$/;
export const INDEX_VALUE_MAX_BYTES = 128;
export type IndexKind = 'string' | 'number' | 'integer' | 'boolean';

/** 索引属性的编码类型：string（含 date）/ number / integer / boolean；其他类型返回 undefined */
export function indexKindOf(schema: JsonSchema | undefined): IndexKind | undefined {
  if (!schema) return undefined;
  if (schema.type === 'date' || (schema.type === 'string' && schema.format === 'date')) return 'string';
  return schema.type === 'string' || schema.type === 'number' || schema.type === 'integer' || schema.type === 'boolean' ? schema.type : undefined;
}

/**
 * 类型保序的索引键：s:<文字>、b:0 / b:1、n:<16 位十六进制>（IEEE-754 大端，负数全部按位取反、非负数翻转符号位，
 * 字典序即数值序）。缺省值（undefined / null）返回 null；类型不符、非有限数或字符串超过 128 字节时抛出带 code 的错误。
 */
export function encodeIndexValue(value: unknown, kind: IndexKind): string | null {
  const reject = (code: string): never => {
    throw Object.assign(new Error(code), { code });
  };
  if (value === undefined || value === null) return null;
  switch (kind) {
    case 'string':
      if (typeof value !== 'string') return reject('invalid_index_value');
      if (new TextEncoder().encode(value).byteLength > INDEX_VALUE_MAX_BYTES) return reject('index_value_too_long');
      return `s:${value}`;
    case 'boolean':
      if (typeof value !== 'boolean') return reject('invalid_index_value');
      return value ? 'b:1' : 'b:0';
    case 'number':
    case 'integer': {
      if (typeof value !== 'number' || !Number.isFinite(value) || (kind === 'integer' && !Number.isInteger(value))) return reject('invalid_index_value');
      const view = new DataView(new ArrayBuffer(8));
      view.setFloat64(0, value === 0 ? 0 : value);
      let hi = view.getUint32(0);
      let lo = view.getUint32(4);
      if (hi & 0x80000000) {
        hi = ~hi >>> 0;
        lo = ~lo >>> 0;
      } else hi = (hi | 0x80000000) >>> 0;
      return `n:${hi.toString(16).padStart(8, '0')}${lo.toString(16).padStart(8, '0')}`;
    }
  }
}

/** mcpReadable 集合：嵌套对象与数组元素里的属性名同样只认标识符（逐层递归） */
function mcpFieldNames(schema: JsonSchema, p: string, is: Issue[]): void {
  for (const [k, sub] of Object.entries(schema.properties ?? {})) {
    if (!MCP_FIELD_RE.test(k)) is.push({ path: `${p}.properties.${k}`, code: 'mcp-field-name' });
    if (sub) mcpFieldNames(sub, `${p}.properties.${k}`, is);
  }
  if (schema.items) mcpFieldNames(schema.items, `${p}.items`, is);
}

function checkCollection(x: Record<string, unknown>, p: string, is: Issue[]): PluginCollectionDecl {
  for (const k of Object.keys(x))
    if (!['id', 'schemaVer', 'schema', 'indexes', 'refs', 'mcpReadable'].includes(k)) is.push({ path: `${p}.${k}`, code: 'unknown-key' });
  let id = '';
  if (typeof x.id !== 'string' || !COLLECTION_ID_RE.test(x.id) || FORBIDDEN_KEYS.has(x.id)) is.push({ path: `${p}.id`, code: 'invalid-id' });
  else if (RESERVED_COLLECTION_IDS.has(x.id)) is.push({ path: `${p}.id`, code: 'reserved-id' });
  else id = x.id;
  let schemaVer = 1;
  if (x.schemaVer !== undefined) {
    if (Number.isInteger(x.schemaVer) && (x.schemaVer as number) >= 1 && (x.schemaVer as number) <= 1_000_000) schemaVer = x.schemaVer as number;
    else is.push({ path: `${p}.schemaVer`, code: 'invalid-number' });
  }
  const def = validateSchemaDefinition(x.schema, `${p}.schema`);
  const schema: JsonSchema = def.ok ? def.value : {};
  if (!def.ok) is.push(...def.issues);
  else if (schema.type !== 'object') is.push({ path: `${p}.schema.type`, code: 'expected-object' });
  const props = schema.properties ?? {};
  const indexes: string[] = [];
  if (x.indexes !== undefined) {
    if (!Array.isArray(x.indexes) || x.indexes.length > MAX_COLLECTION_INDEXES) is.push({ path: `${p}.indexes`, code: 'invalid-indexes' });
    else
      x.indexes.forEach((f, i) => {
        if (typeof f !== 'string' || !Object.hasOwn(props, f) || indexes.includes(f)) is.push({ path: `${p}.indexes[${i}]`, code: 'invalid-index' });
        else if (!indexKindOf(props[f])) is.push({ path: `${p}.indexes[${i}]`, code: 'index-not-scalar' });
        else indexes.push(f);
      });
  }
  const out: PluginCollectionDecl = { id, schemaVer, schema, indexes };
  if (x.refs !== undefined) {
    const r = x.refs;
    const keys = ['subscriptionIdFields', 'personIdFields'];
    if (!isObject(r) || Object.keys(r).some((k) => !keys.includes(k)) || !keys.some((k) => Array.isArray(r[k])))
      is.push({ path: `${p}.refs`, code: 'invalid-refs' });
    else {
      const read = (key: string): string[] => {
        const raw = r[key] ?? [];
        if (!Array.isArray(raw)) return (is.push({ path: `${p}.refs`, code: 'invalid-refs' }), []);
        if (raw.length > MAX_COLLECTION_REF_FIELDS) return (is.push({ path: `${p}.refs.${key}`, code: 'too-many' }), []);
        const fields: string[] = [];
        raw.forEach((f, i) => {
          const s = typeof f === 'string' && Object.hasOwn(props, f) ? props[f] : undefined;
          const ok = !!s && (s.type === 'string' || (s.type === 'array' && s.items?.type === 'string'));
          if (!ok || fields.includes(f as string)) is.push({ path: `${p}.refs.${key}[${i}]`, code: 'invalid-ref-field' });
          else fields.push(f as string);
        });
        return fields;
      };
      const person = read('personIdFields');
      out.refs = { subscriptionIdFields: read('subscriptionIdFields'), ...(person.length ? { personIdFields: person } : {}) };
    }
  }
  if (x.mcpReadable !== undefined) {
    if (typeof x.mcpReadable !== 'boolean') is.push({ path: `${p}.mcpReadable`, code: 'not-boolean' });
    else if (x.mcpReadable) {
      mcpFieldNames(schema, `${p}.schema`, is);
      out.mcpReadable = true;
    }
  }
  return out;
}
const LOCAL_ID_RE = /^[a-z][a-z0-9-]{0,31}$/;
/** 清单里各项的 ID。它们会当对象键用（分区 ID 是扩展数据的键），原型相关的名字一律不收 */
export const isLocalId = (raw: unknown): raw is string => typeof raw === 'string' && LOCAL_ID_RE.test(raw) && !FORBIDDEN_KEYS.has(raw);
/** Tier 1 只能贡献的声明式扩展 */
const DECLARATIVE: ReadonlySet<keyof PluginContributes> = new Set(['themes', 'locales', 'catalogs', 'webhooks']);

export function isReservedPluginId(id: string): boolean {
  return RESERVED_PLUGIN_IDS.has(id) || RESERVED_PLUGIN_PREFIXES.some((p) => id.startsWith(p));
}

type DeclChecker<T> = (raw: Record<string, unknown>, path: string, issues: Issue[]) => T;

function declList<T extends { id: string }>(raw: unknown, path: string, issues: Issue[], max: number, each: DeclChecker<T>): T[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) return void issues.push({ path, code: 'not-array' });
  if (raw.length > max) return void issues.push({ path, code: 'too-many' });
  const out: T[] = [];
  raw.forEach((x, i) => {
    const p = `${path}[${i}]`;
    if (!isObject(x)) return void issues.push({ path: p, code: 'not-object' });
    const item = each(x, p, issues);
    if (out.some((o) => o.id === item.id)) issues.push({ path: `${p}.id`, code: 'duplicate-id' });
    out.push(item);
  });
  return out;
}

const localId = (raw: unknown, path: string, issues: Issue[]) => (isLocalId(raw) ? raw : (issues.push({ path, code: 'invalid-id' }), ''));

function packList<T>(raw: unknown, path: string, issues: Issue[], max: number, check: (x: unknown, p: string) => Checked<T>): T[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) return void issues.push({ path, code: 'not-array' });
  if (raw.length > max) return void issues.push({ path, code: 'too-many' });
  const out: T[] = [];
  raw.forEach((x, i) => {
    const r = check(x, `${path}[${i}]`);
    if (r.ok) out.push(r.value);
    else issues.push(...r.issues);
  });
  return out;
}

/** 远程端点：公网 https、无端口与账号、不带查询串和片段（签名只覆盖请求体，地址里不能夹带额外参数） */
const remoteEndpoint = (v: unknown): v is string => {
  if (!publicHttpsUrl(v)) return false;
  const u = new URL(v);
  return !u.search && !u.hash;
};

export function validateRemote(raw: unknown, path = 'remote'): Checked<PluginRemote> {
  if (!isObject(raw)) return fail([{ path, code: 'not-object' }]);
  const issues: Issue[] = [];
  const out: PluginRemote = {};
  for (const k of Object.keys(raw)) {
    const p = `${path}.${k}`;
    if (!(REMOTE_HOOKS as readonly string[]).includes(k)) {
      issues.push({ path: p, code: 'unknown-key' });
      continue;
    }
    const v = raw[k];
    if (!isObject(v)) {
      issues.push({ path: p, code: 'not-object' });
      continue;
    }
    const allowedKeys = k === 'notifyChannel' ? ['endpoint', 'name'] : k === 'outbox' ? ['endpoint', 'events'] : ['endpoint'];
    for (const x of Object.keys(v)) if (!allowedKeys.includes(x)) issues.push({ path: `${p}.${x}`, code: 'unknown-key' });
    if (!remoteEndpoint(v.endpoint)) {
      issues.push({ path: `${p}.endpoint`, code: 'invalid-url' });
      continue;
    }
    const endpoint = v.endpoint;
    if (k === 'notifyChannel') out.notifyChannel = { endpoint, name: checkName(v.name, `${p}.name`, issues) };
    else if (k === 'outbox') {
      const events = v.events === undefined ? [...OUTBOX_EVENTS] : pickList(v.events, OUTBOX_EVENTS, `${p}.events`, issues);
      if (!events.length) issues.push({ path: `${p}.events`, code: 'empty' });
      out.outbox = { endpoint, events };
    } else out[k as 'fxProvider' | 'backupStore' | 'importerParser'] = { endpoint };
  }
  if (!Object.keys(out).length && !issues.length) issues.push({ path, code: 'empty' });
  return issues.length ? fail(issues) : pass(out);
}

function checkTool(x: Record<string, unknown>, p: string, is: Issue[]): PluginToolDecl {
  onlyKeys(x, ['id', 'title', 'description', 'input', 'steps', 'summary'], p, is);
  let bytes = Infinity;
  try {
    bytes = new TextEncoder().encode(JSON.stringify(x)).length;
  } catch {
    /* handled below */
  }
  if (bytes > TOOL_MAX_BYTES) is.push({ path: p, code: 'too-large' });
  const def = validateSchemaDefinition(x.input, `${p}.input`);
  const input: JsonSchema = def.ok ? def.value : {};
  if (!def.ok) is.push(...def.issues);
  else if (input.type !== 'object') is.push({ path: `${p}.input.type`, code: 'expected-object' });
  else if (input.additionalProperties !== false) is.push({ path: `${p}.input.additionalProperties`, code: 'required' });
  mcpFieldNames(input, `${p}.input`, is);
  const { steps, known } = checkSteps(x.steps, `${p}.steps`, is, Object.keys(input.properties ?? {}));
  const out: PluginToolDecl = {
    id: localId(x.id, `${p}.id`, is),
    title: checkTitle(x.title, `${p}.title`, is),
    description: checkName(x.description, `${p}.description`, is, TOOL_DESCRIPTION_MAX),
    input,
    // 步骤逐项校验过；深拷贝断开与原始包的引用
    steps: is.length ? [] : (JSON.parse(JSON.stringify(steps)) as ToolStep[]),
  };
  if (x.summary !== undefined) {
    if (!Array.isArray(x.summary) || x.summary.length > MAX_TOOL_SUMMARY) is.push({ path: `${p}.summary`, code: 'invalid-summary' });
    else
      out.summary = x.summary.map((raw: unknown, i: number): PluginToolSummary => {
        const at = `${p}.summary[${i}]`;
        if (!isObject(raw)) return (is.push({ path: at, code: 'not-object' }), { label: '' });
        onlyKeys(raw, ['label', 'value', 'text', 'currency', 'months', 'when'], at, is);
        if ((raw.value === undefined) === (raw.text === undefined)) is.push({ path: at, code: 'value-or-text' });
        for (const k of ['value', 'currency', 'months', 'when']) if (raw[k] !== undefined) checkExpr(raw[k], `${at}.${k}`, is, known);
        const copy = (k: string) => (raw[k] === undefined || is.length ? {} : { [k]: JSON.parse(JSON.stringify(raw[k])) as unknown });
        return {
          label: checkTitle(raw.label, `${at}.label`, is),
          ...copy('value'),
          ...(raw.text !== undefined ? { text: checkTitle(raw.text, `${at}.text`, is) } : {}),
          ...copy('currency'),
          ...copy('months'),
          ...copy('when'),
        };
      });
  }
  return out;
}

/** 只校验集合声明：旧清单整体无效时，记录与索引仍按它恢复 */
export function validateCollections(raw: unknown, path = 'contributes.collections'): Checked<PluginCollectionDecl[]> {
  const issues: Issue[] = [];
  const out = declList(raw, path, issues, MAX_COLLECTIONS, checkCollection);
  return issues.length ? fail(issues) : pass(out ?? []);
}

function checkTitle(raw: unknown, path: string, issues: Issue[]): LocalizedTitle {
  if (!isObject(raw)) return checkName(raw, path, issues, TITLE_MAX);
  const out: { default: string; [locale: string]: string } = { default: checkName(raw.default, `${path}.default`, issues, TITLE_MAX) };
  const locales = Object.keys(raw).filter((k) => k !== 'default');
  if (locales.length > TITLE_MAX_LOCALES) issues.push({ path, code: 'too-many' });
  for (const k of locales) {
    if (!LOCALE_RE.test(k)) issues.push({ path: `${path}.${k}`, code: 'invalid-locale' });
    else out[k] = checkName(raw[k], `${path}.${k}`, issues, TITLE_MAX);
  }
  return out;
}

function onlyKeys(x: Record<string, unknown>, keys: string[], path: string, issues: Issue[]) {
  for (const k of Object.keys(x)) if (!keys.includes(k)) issues.push({ path: `${path}.${k}`, code: 'unknown-key' });
}

function checkIcon(raw: unknown, path: string, issues: Issue[]): PluginPageIcon | undefined {
  if ((PLUGIN_PAGE_ICONS as readonly string[]).includes(raw as string)) return raw as PluginPageIcon;
  return void issues.push({ path, code: 'unknown-icon' });
}

function checkSurface(x: Record<string, unknown>, p: string, is: Issue[]): PluginSurfaceDecl {
  onlyKeys(x, ['id', 'slot', 'title', 'icon', 'size', 'when'], p, is);
  const slot = (SURFACE_SLOTS as readonly string[]).includes(x.slot as string)
    ? (x.slot as SurfaceSlot)
    : (is.push({ path: `${p}.slot`, code: 'unknown-value' }), 'sheet');
  const out: PluginSurfaceDecl = { id: localId(x.id, `${p}.id`, is), slot, title: checkTitle(x.title, `${p}.title`, is) };
  if (x.icon !== undefined) {
    const icon = checkIcon(x.icon, `${p}.icon`, is);
    if (icon) out.icon = icon;
  }
  if (x.size !== undefined) {
    if (slot !== 'sheet' || !(SURFACE_SIZES as readonly string[]).includes(x.size as string)) is.push({ path: `${p}.size`, code: 'unknown-value' });
    else out.size = x.size as SurfaceSize;
  }
  if (x.when !== undefined) {
    const w = x.when;
    if ((slot !== 'subscription.section' && slot !== 'person.section') || !isObject(w) || Object.keys(w).join() !== 'refs' || typeof w.refs !== 'string')
      is.push({ path: `${p}.when`, code: 'invalid-when' });
    else out.when = { refs: w.refs };
  }
  return out;
}

function checkAction(x: Record<string, unknown>, p: string, is: Issue[]): PluginActionDecl {
  onlyKeys(x, ['id', 'on', 'title', 'icon', 'opens'], p, is);
  const out: PluginActionDecl = {
    id: localId(x.id, `${p}.id`, is),
    on: (ACTION_TARGETS as readonly string[]).includes(x.on as string)
      ? (x.on as ActionTarget)
      : (is.push({ path: `${p}.on`, code: 'unknown-value' }), 'palette'),
    title: checkTitle(x.title, `${p}.title`, is),
    opens: localId(x.opens, `${p}.opens`, is),
  };
  if (x.icon !== undefined) {
    const icon = checkIcon(x.icon, `${p}.icon`, is);
    if (icon) out.icon = icon;
  }
  return out;
}

/**
 * 校验插件清单：ID 规范与保留 ID、语义化版本、API 兼容、能力矩阵、各贡献项，以及层级约束
 * （Tier 1 只能声明式、不得读数据或出站；action 只能打开自己的 nav.page 或 sheet；
 * 公开卡片位要求声明 public 上下文）。通过时附带风险评估结果。
 */
export function validatePluginManifest(raw: unknown, opts: { allowReserved?: boolean } = {}): Checked<PluginManifest & { risk: PluginRisk }> {
  if (!isObject(raw)) return fail([{ path: '$', code: 'not-object' }]);
  const issues: Issue[] = [];
  const allowedKeys = [
    'id',
    'name',
    'version',
    'api',
    'tier',
    'description',
    'author',
    'homepage',
    'icon',
    'capabilities',
    'contributes',
    'main',
    'strings',
    'assets',
    'config',
  ];
  for (const k of Object.keys(raw)) if (!allowedKeys.includes(k)) issues.push({ path: k, code: 'unknown-key' });

  let id = '';
  if (typeof raw.id !== 'string' || !PLUGIN_ID_RE.test(raw.id) || raw.id.includes('..')) issues.push({ path: 'id', code: 'invalid-id' });
  else if (isReservedPluginId(raw.id) && !opts.allowReserved) issues.push({ path: 'id', code: 'reserved-id' });
  else id = raw.id;
  const name = checkName(raw.name, 'name', issues);
  const version = isStrictSemver(raw.version) ? raw.version : (issues.push({ path: 'version', code: 'invalid-version' }), '');
  const api = typeof raw.api === 'string' ? raw.api : '';
  if (!isCompatiblePluginApi(api)) issues.push({ path: 'api', code: 'incompatible-api' });
  const tier = raw.tier === 1 || raw.tier === 2 || raw.tier === 3 ? raw.tier : (issues.push({ path: 'tier', code: 'invalid-tier' }), 1 as PluginTier);
  const description = raw.description === undefined ? undefined : checkName(raw.description, 'description', issues, 280);
  const author = raw.author === undefined ? undefined : checkName(raw.author, 'author', issues);
  const homepage =
    raw.homepage === undefined ? undefined : publicHttpsUrl(raw.homepage) ? raw.homepage : (issues.push({ path: 'homepage', code: 'invalid-url' }), undefined);

  const caps = validateCapabilities(raw.capabilities);
  const capabilities: PluginCapabilities = caps.ok ? caps.value : { data: [], writes: [], contexts: ['app'], egress: [] };
  if (!caps.ok) issues.push(...caps.issues);

  const c = raw.contributes === undefined ? {} : raw.contributes;
  const contributes: PluginContributes = {};
  if (!isObject(c)) issues.push({ path: 'contributes', code: 'not-object' });
  else {
    const known = ['themes', 'locales', 'catalogs', 'webhooks', 'cards', 'editorSections', 'surfaces', 'actions', 'remote', 'collections', 'tools'];
    for (const k of Object.keys(c)) if (!known.includes(k)) issues.push({ path: `contributes.${k}`, code: 'unknown-key' });
    const set = <K extends keyof PluginContributes>(k: K, v: PluginContributes[K] | undefined) => {
      if (v !== undefined) contributes[k] = v;
    };
    set('themes', packList(c.themes, 'contributes.themes', issues, 8, validateThemePack));
    set('locales', packList(c.locales, 'contributes.locales', issues, 40, validateLocalePack));
    set('catalogs', packList(c.catalogs, 'contributes.catalogs', issues, 4, validateCatalogPack));
    set('webhooks', packList(c.webhooks, 'contributes.webhooks', issues, 4, validateWebhookTemplate));
    set(
      'cards',
      declList(c.cards, 'contributes.cards', issues, 8, (x, p, is) => ({
        id: localId(x.id, `${p}.id`, is),
        slot: CARD_SLOTS.includes(x.slot as CardSlot) ? (x.slot as CardSlot) : (is.push({ path: `${p}.slot`, code: 'unknown-value' }), 'overview'),
        title: checkTitle(x.title, `${p}.title`, is),
      })),
    );
    set(
      'editorSections',
      declList(c.editorSections, 'contributes.editorSections', issues, 4, (x, p, is) => {
        const schema = validateSchemaDefinition(x.schema, `${p}.schema`);
        if (!schema.ok) is.push(...schema.issues);
        return { id: localId(x.id, `${p}.id`, is), title: checkName(x.title, `${p}.title`, is), schema: (schema.ok ? schema.value : {}) as JsonSchema };
      }),
    );
    set('surfaces', declList(c.surfaces, 'contributes.surfaces', issues, MAX_SURFACES, checkSurface));
    set('actions', declList(c.actions, 'contributes.actions', issues, MAX_ACTIONS, checkAction));
    const openable = new Set((contributes.surfaces ?? []).filter((x) => x.slot === 'nav.page' || x.slot === 'sheet').map((x) => x.id));
    (contributes.actions ?? []).forEach((a, i) => {
      if (a.opens && !openable.has(a.opens)) issues.push({ path: `contributes.actions[${i}].opens`, code: 'unknown-surface' });
    });
    set('collections', declList(c.collections, 'contributes.collections', issues, MAX_COLLECTIONS, checkCollection));
    set('tools', declList(c.tools, 'contributes.tools', issues, MAX_TOOLS, checkTool));
    if (c.remote !== undefined) {
      const r = validateRemote(c.remote, 'contributes.remote');
      if (r.ok) contributes.remote = r.value;
      else issues.push(...r.issues);
    }
  }

  const declared = Object.keys(contributes) as Array<keyof PluginContributes>;
  if (tier === 1) {
    for (const k of declared) if (!DECLARATIVE.has(k)) issues.push({ path: `contributes.${k}`, code: 'tier1-not-declarative' });
    if (capabilities.data.length) issues.push({ path: 'capabilities.data', code: 'tier1-no-data' });
    if (capabilities.writes.length) issues.push({ path: 'capabilities.writes', code: 'tier1-no-writes' });
    if (!contributes.webhooks?.length && capabilities.egress.length) issues.push({ path: 'capabilities.egress', code: 'tier1-no-egress' });
  }
  // 任何写死了固定 URL 的 Webhook 渠道，目标 origin 必须显式列在 capabilities.egress 白名单中，以便审查卡如实披露
  if (contributes.webhooks?.length) {
    const allowedOrigins = new Set(capabilities.egress);
    contributes.webhooks.forEach((w, i) => {
      if (w.url.startsWith('{{')) return;
      try {
        const origin = `https://${new URL(w.url).hostname.toLowerCase().replace(/\.+$/, '')}`;
        if (!allowedOrigins.has(origin)) issues.push({ path: `contributes.webhooks[${i}].url`, code: 'webhook-origin-not-in-egress' });
      } catch {
        issues.push({ path: `contributes.webhooks[${i}].url`, code: 'invalid-url' });
      }
    });
  }
  // Tier 3 远程钩子：只许 Tier 3 声明，端点主机必须逐个列在出站白名单里，审查卡据此如实披露
  if (contributes.remote) {
    if (tier !== 3) issues.push({ path: 'contributes.remote', code: 'tier3-required' });
    const allowed = new Set(capabilities.egress);
    for (const [k, v] of Object.entries(contributes.remote) as Array<[RemoteHook, RemoteEndpoint]>) {
      const origin = `https://${new URL(v.endpoint).hostname.toLowerCase().replace(/\.+$/, '')}`;
      if (!allowed.has(origin)) issues.push({ path: `contributes.remote.${k}.endpoint`, code: 'endpoint-not-in-egress' });
    }
  }
  // 订阅上的入口会把订阅 id 交给插件
  if (contributes.actions?.some((x) => x.on === 'subscription') && !capabilities.data.includes('subscriptions:summary'))
    issues.push({ path: 'capabilities.data', code: 'subscriptions-read-required' });
  if (contributes.collections?.length && !capabilities.writes.includes('plugin:records'))
    issues.push({ path: 'capabilities.writes', code: 'records-write-required' });
  // 操作的每一步要用的权限都得在能力里写明，集合必须是自己声明的
  (contributes.tools ?? []).forEach((x, i) => {
    const p = `contributes.tools[${i}]`;
    const needs = toolNeeds(x.steps);
    for (const k of needs.data) if (!(capabilities.data as string[]).includes(k)) issues.push({ path: 'capabilities.data', code: `tool-needs:${k}` });
    for (const k of needs.writes) if (!(capabilities.writes as string[]).includes(k)) issues.push({ path: 'capabilities.writes', code: `tool-needs:${k}` });
    x.steps.forEach((s, j) => {
      if (typeof s.collection !== 'string') return;
      const props = contributes.collections?.find((k) => k.id === s.collection)?.schema.properties;
      if (!props) return void issues.push({ path: `${p}.steps[${j}].collection`, code: 'unknown-collection' });
      const fields = [
        ...(typeof s.by === 'string' ? [s.by] : []),
        ...Object.keys((s.where as object | undefined) ?? {}),
        ...Object.keys((s.not as object | undefined) ?? {}),
        ...(Array.isArray(s.same) ? s.same.map((k) => (k as { field: string }).field) : []),
        ...(s.use === 'put' ? Object.keys(s.data as object) : []),
      ];
      for (const f of fields) if (!Object.hasOwn(props, f)) issues.push({ path: `${p}.steps[${j}]`, code: `unknown-field:${f}` });
    });
  });
  if (contributes.cards?.some((x) => x.slot === 'public.widget') && !capabilities.contexts.includes('public'))
    issues.push({ path: 'capabilities.contexts', code: 'public-context-required' });
  // when.refs 指向本插件的集合，且该集合声明了对应对象的引用字段
  (contributes.surfaces ?? []).forEach((x, i) => {
    if (!x.when) return;
    const refs = contributes.collections?.find((k) => k.id === x.when!.refs)?.refs;
    const fields = x.slot === 'person.section' ? refs?.personIdFields : refs?.subscriptionIdFields;
    if (!fields?.length) issues.push({ path: `contributes.surfaces[${i}].when.refs`, code: 'unknown-refs' });
  });
  // 界面、应用内卡片与编辑器分区都跑在 app 上下文：没声明 app 的插件拿不到数据，也不该挂这些入口
  if (
    !capabilities.contexts.includes('app') &&
    (contributes.tools?.length ||
      contributes.surfaces?.length ||
      contributes.editorSections?.length ||
      contributes.cards?.some((x) => x.slot !== 'public.widget'))
  )
    issues.push({ path: 'capabilities.contexts', code: 'app-context-required' });
  if (!declared.length) issues.push({ path: 'contributes', code: 'empty' });

  let assets: Record<string, string> | undefined;
  if (raw.assets !== undefined) {
    if (!isObject(raw.assets) || Object.keys(raw.assets).length > PLUGIN_MAX_ASSETS) issues.push({ path: 'assets', code: 'invalid-assets' });
    else {
      assets = {};
      for (const [k, v] of Object.entries(raw.assets)) {
        if (!normalizeAssetPath(k)) issues.push({ path: `assets.${k}`, code: 'invalid-path' });
        else if (typeof v !== 'string' || !SHA256_RE.test(v)) issues.push({ path: `assets.${k}`, code: 'invalid-sha256' });
        else assets[k] = v;
      }
    }
  }
  let icon: string | undefined;
  if (raw.icon !== undefined) {
    if (isPluginBuiltinIcon(raw.icon)) icon = raw.icon;
    else if (isPluginSvgIcon(raw.icon)) {
      if (assets && Object.hasOwn(assets, raw.icon)) icon = raw.icon;
      else issues.push({ path: 'icon', code: 'icon-not-in-assets' });
    } else issues.push({ path: 'icon', code: 'invalid-icon' });
  }
  let main: string | undefined;
  if (raw.main !== undefined) {
    if (typeof raw.main !== 'string' || !raw.main.endsWith('.js') || !assets || !Object.hasOwn(assets, raw.main))
      issues.push({ path: 'main', code: 'invalid-main' });
    else main = raw.main;
  }
  let strings: Record<string, string> | undefined;
  if (raw.strings !== undefined) {
    const entries = isObject(raw.strings) ? Object.entries(raw.strings) : [];
    if (!entries.length || entries.length > TITLE_MAX_LOCALES) issues.push({ path: 'strings', code: 'invalid-strings' });
    else {
      strings = {};
      for (const [k, v] of entries) {
        if (!LOCALE_RE.test(k)) issues.push({ path: `strings.${k}`, code: 'invalid-locale' });
        else if (typeof v !== 'string' || !v.endsWith('.json') || !assets || !Object.hasOwn(assets, v))
          issues.push({ path: `strings.${k}`, code: 'invalid-path' });
        else strings[k] = v;
      }
    }
  }
  let config: JsonSchema | undefined;
  if (raw.config !== undefined) {
    const c = validateSchemaDefinition(raw.config, 'config');
    if (c.ok && c.value.type === 'object') {
      // 宿主开关的名字是保留字：插件配置 Schema 不得声明，免得通用配置接口借 Schema 改到它们
      const reserved = HOST_CONFIG_KEYS.filter((k) => Object.hasOwn(c.value.properties ?? {}, k));
      if (reserved.length) issues.push(...reserved.map((k) => ({ path: `config.properties.${k}`, code: 'reserved-key' })));
      else config = c.value;
    } else issues.push(...(c.ok ? [{ path: 'config.type', code: 'expected-object' }] : c.issues));
  }

  if (issues.length) return fail(issues);
  const manifest: PluginManifest = {
    id,
    name,
    version,
    api,
    tier,
    ...(description !== undefined ? { description } : {}),
    ...(author !== undefined ? { author } : {}),
    ...(homepage !== undefined ? { homepage } : {}),
    ...(icon !== undefined ? { icon } : {}),
    capabilities,
    contributes,
    ...(main !== undefined ? { main } : {}),
    ...(strings !== undefined ? { strings } : {}),
    ...(assets !== undefined ? { assets } : {}),
    ...(config !== undefined ? { config } : {}),
  };
  return pass({ ...manifest, risk: assessPluginRisk(manifest) });
}
