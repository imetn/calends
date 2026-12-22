// @calends/plugin-sdk: types and small helpers for Calends plugin authors. Zero runtime dependencies.
// The host contract lives in shared/plugin-contract.ts of the Calends repository; this file mirrors its public surface
// (plugin API ^1.0) and a repository test keeps the two in sync. Nothing here talks to the network or touches the ledger:
// the host validates everything again.
// Guides: https://github.com/imetn/calends/blob/main/docs/plugins.md (English) and docs/plugins.zh-CN.md (Simplified Chinese).

/** The caret range a plugin should declare in manifest.api */
export const CALENDS_PLUGIN_API = '^1.0';

// ---------- Capability vocabulary ----------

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
/** Projections that only exist in the app context (never public or cron) */
export const APP_ONLY_DATA_SCOPES: readonly DataScope[] = ['people:summary', 'share:summary', 'share:collections'];
export const WRITE_SCOPES = ['plugin:kv', 'plugin:entity', 'plugin:records', 'proposal:write'] as const;
export type WriteScope = (typeof WRITE_SCOPES)[number];
export const PLUGIN_CONTEXTS = ['app', 'public', 'cron'] as const;
export type PluginContext = (typeof PLUGIN_CONTEXTS)[number];

export type PluginTier = 1 | 2 | 3;
export type CardSlot = 'overview' | 'report' | 'public.widget';
export const SURFACE_SLOTS = ['nav.page', 'family.mode', 'family.view', 'subscription.section', 'person.section', 'sheet'] as const;
export type SurfaceSlot = (typeof SURFACE_SLOTS)[number];
export const SURFACE_SIZES = ['narrow', 'detail'] as const;
export type SurfaceSize = (typeof SURFACE_SIZES)[number];
export const ACTION_TARGETS = ['subscription', 'palette'] as const;
export type ActionTarget = (typeof ACTION_TARGETS)[number];
/** Plain text, or a per-locale table whose `default` is used when a locale is missing (each up to 40 characters) */
export type LocalizedTitle = string | { default: string; [locale: string]: string };
export const PAGE_ICONS = ['chart', 'cal', 'list', 'wallet', 'coins', 'receipt', 'file', 'folder', 'bell', 'leaf', 'globe', 'link', 'users', 'swap'] as const;
export type PageIcon = (typeof PAGE_ICONS)[number];
/** Built-in icon names allowed in manifest.icon; plugins may also ship a bundled .svg asset (<= 16 KiB) */
export const PLUGIN_ICONS = [...PAGE_ICONS, 'shapes', 'chart-pie', 'waves', 'import', 'layers', 'sliders', 'tag', 'wrench'] as const;
export type PluginIcon = (typeof PLUGIN_ICONS)[number];
export const PLUGIN_ICON_MAX_BYTES = 16 * 1024;

/** stable: kept compatible across 1.x. experimental: may change in a minor host release */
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
} as const;
export type ExtensionPoint = keyof typeof EXTENSION_POINTS;

/** Host switches that bundles, config schemas and the generic config API can never set */
export const HOST_CONFIG_KEYS = ['outboxEnabled', 'mcpReadEnabled', 'mcpAllowWriteToken', 'mcpToolsEnabled'] as const;

export interface PluginCapabilities {
  data?: DataScope[];
  writes?: WriteScope[];
  contexts?: PluginContext[];
  /** Exact https://host entries; every remote endpoint and fixed webhook host must be listed here */
  egress?: string[];
}

// ---------- Manifest ----------

export interface JsonSchema {
  type?: 'boolean' | 'integer' | 'number' | 'string' | 'date' | 'object' | 'array';
  format?: 'date';
  enum?: Array<string | number | boolean>;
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

export interface RemoteEndpoint {
  endpoint: string;
}

/** A structured collection stored in plugin_records (requires writes: ['plugin:records']) */
export interface PluginCollectionDecl {
  /** ^[a-z][a-z0-9_-]{0,31}$, not "batch" */
  id: string;
  /** Positive integer, defaults to 1; stamped on every written record */
  schemaVer?: number;
  /** Top level must be { type: 'object' } */
  schema: JsonSchema;
  /** Up to 3 top-level scalar properties mapped to idx1..idx3. Immutable once installed */
  indexes?: string[];
  /** Properties holding core subscription IDs (string or string[]); reads add danglingRefs */
  refs?: { subscriptionIdFields: string[]; personIdFields?: string[] };
  /** Lets the MCP read-only meta tools list and query this collection (the user must also opt in) */
  mcpReadable?: boolean;
}

/** A native surface: main.js renders it as a node tree and the host draws it */
export interface PluginSurfaceDecl {
  /** Lowercase letters, digits and hyphens; unique within the plugin */
  id: string;
  slot: SurfaceSlot;
  title: LocalizedTitle;
  icon?: PageIcon;
  /** sheet only */
  size?: SurfaceSize;
  /** subscription.section / person.section only: mounted when that collection references the object */
  when?: { refs: string };
}
export interface PluginActionDecl {
  id: string;
  on: ActionTarget;
  title: LocalizedTitle;
  icon?: PageIcon;
  /** A nav.page or sheet surface of this plugin */
  opens: string;
}

/**
 * An operation AI clients can run on the user's behalf. It is data, not code: the host runs the steps,
 * previews them, and saves ledger and record changes together. The user has to switch it on per plugin.
 */
export interface PluginToolDecl {
  id: string;
  title: LocalizedTitle;
  /** One line, up to 280 characters: the only text an AI client sees before it asks for the schema */
  description: string;
  /** Object schema with additionalProperties: false; property names must be identifiers */
  input: JsonSchema;
  /** 1 to 16 steps, see docs/plugins.md */
  steps: ToolStep[];
  /** Up to 12 rows shown on the confirmation card; ledger changes are always listed by the host */
  summary?: Array<{ label: LocalizedTitle; value?: unknown; text?: LocalizedTitle; currency?: unknown; months?: unknown; when?: unknown }>;
}
export const TOOL_STEP_USES = ['find', 'absent', 'put', 'subscriptions', 'person', 'currency', 'split', 'sum', 'join', 'ledger'] as const;
export type ToolStepUse = (typeof TOOL_STEP_USES)[number];
/** A literal, or `{ $ }`, `{ $if }`, `{ $each }`, `{ $id }`; objects and lists may hold expressions */
export type ToolExpr<T = unknown> =
  T | { $: string; or?: unknown } | { $if: unknown; is?: unknown; then?: unknown; else?: unknown } | { $each: unknown; value: unknown } | { $id: string };
type Fields = Record<string, unknown>;
export type ToolStep = { as?: string } & (
  | { use: 'find'; collection: string; ref: ToolExpr<string>; by: string; where?: Fields }
  | { use: 'absent'; collection: string; same: Array<{ field: string; value: unknown }>; where?: Fields; not?: Fields }
  | { use: 'put'; collection: string; data: Fields; id?: ToolExpr<string> }
  | { use: 'subscriptions'; refs?: ToolExpr<ToolExpr<string>[]>; within?: ToolExpr<string[]>; shareable?: boolean; min?: number }
  | { use: 'person'; ref: ToolExpr<string> }
  | { use: 'currency'; value: ToolExpr<string> }
  | { use: 'split'; total: ToolExpr<number>; currency: ToolExpr<string>; over: ToolExpr<string[]>; weights?: ToolExpr; manual?: ToolExpr }
  | { use: 'sum'; of: ToolExpr; currency: ToolExpr<string>; only?: ToolExpr<string[]> }
  | {
      use: 'join';
      subscriptions: ToolExpr<string[]>;
      person: ToolExpr;
      amounts: ToolExpr;
      currency: ToolExpr<string>;
      billEvery: ToolExpr<number>;
      seats: ToolExpr<number>;
      /** Price the user gave: the run stops if the real total differs */
      total?: ToolExpr<number>;
    }
  | { use: 'ledger'; action: ProposalAction; args: Fields }
);

export interface PluginContributes {
  themes?: Array<{ id: string; name: string; targets?: Array<'app' | 'public'>; light?: Record<string, string>; dark?: Record<string, string> }>;
  locales?: Array<{ locale: string; messages: Record<string, string> }>;
  catalogs?: Array<{
    id: string;
    name: string;
    services: Array<{ name: string; cat: string; url: string; aka?: string[]; icon?: string; chargeLeadDays?: number; cancelLeadDays?: number }>;
  }>;
  webhooks?: Array<{
    id: string;
    name: string;
    method?: 'POST' | 'PUT';
    url: string;
    headers?: Record<string, string>;
    contentType?: 'application/json' | 'text/plain';
    body: string;
    fields?: Array<{ key: string; label: string; secret?: boolean }>;
  }>;
  cards?: Array<{ id: string; slot: CardSlot; title: LocalizedTitle }>;
  editorSections?: Array<{ id: string; title: string; schema: JsonSchema }>;
  /** Tier 2 / 3 only, max 12; needs main */
  surfaces?: PluginSurfaceDecl[];
  /** Max 8; listed on a subscription or in the command palette */
  actions?: PluginActionDecl[];
  /** Tier 3 only */
  remote?: {
    fxProvider?: RemoteEndpoint;
    notifyChannel?: RemoteEndpoint & { name: string };
    backupStore?: RemoteEndpoint;
    importerParser?: RemoteEndpoint;
    outbox?: RemoteEndpoint & { events?: Array<'ledger.changed'> };
  };
  /** Max 8 */
  collections?: PluginCollectionDecl[];
  /** Tier 2 / 3 only, max 8 */
  tools?: PluginToolDecl[];
}

export interface PluginManifest {
  id: string;
  name: string;
  /** Strict SemVer 2.0.0 without build metadata, e.g. 1.2.3 or 1.3.0-beta.1 */
  version: string;
  api: string;
  tier: PluginTier;
  description?: string;
  author?: string;
  homepage?: string;
  /** Optional plugin logo: a built-in name from PLUGIN_ICONS or a bundled .svg asset path listed in assets (<= 16 KiB) */
  icon?: PluginIcon | string;
  capabilities?: PluginCapabilities;
  contributes: PluginContributes;
  main?: string;
  /** locale -> .json asset path with that locale's messages */
  strings?: Record<string, string>;
  /** path -> lowercase SHA-256 hex of the file content */
  assets?: Record<string, string>;
  config?: JsonSchema;
}

/** What you publish: bundle.json */
export interface PluginBundle {
  manifest: PluginManifest;
  /** path -> exact UTF-8 file content; each must hash to manifest.assets[path] */
  assets?: Record<string, string>;
}

// ---------- Cards (Tier 2 sandbox Worker) ----------

interface CardBase {
  title: string;
  unit?: string;
  note?: string;
}
export type CardSpec =
  | (CardBase & { template: 'number'; value: number; delta?: number })
  | (CardBase & { template: 'trend'; points: Array<{ x: string; y: number }> })
  | (CardBase & { template: 'compare'; items: Array<{ label: string; value: number }> })
  | (CardBase & { template: 'share'; parts: Array<{ label: string; value: number }> })
  | (CardBase & { template: 'rows'; rows: Array<{ label: string; value: string | number; note?: string }> });

export interface CardInput {
  slot: CardSlot;
  cardId: string;
  today: string;
  config?: Record<string, unknown>;
  data: PluginProjection;
}

/** Identity helper that keeps the manifest literal typed */
export const defineManifest = <M extends PluginManifest>(m: M): M => m;

/** Registers a card computer inside the sandbox Worker (500 ms budget, output checked by the host) */
export function defineCard(id: string, fn: (input: CardInput) => CardSpec | Promise<CardSpec>): void {
  const host = (globalThis as { calends?: { card(id: string, fn: unknown): void } }).calends;
  if (!host || typeof host.card !== 'function') throw new Error('defineCard must run inside the Calends sandbox');
  host.card(id, fn);
}

// ---------- Data projections (what getData() and CardInput.data contain) ----------

export interface PluginOverview {
  baseCurrency: string;
  today: string;
  subscriptionCount: number;
  activeCount: number;
  /** null when an exchange rate is missing: never read it as 0 */
  monthly: number | null;
}
export interface PluginSubscription {
  id: string;
  name: string;
  category: string;
  tags: string[];
  price: number;
  currency: string;
  cycle: { unit: 'day' | 'week' | 'month' | 'year' | 'lifetime'; every: number };
  status: string;
  start: string;
  end?: string;
  nextDue?: string;
  region?: string;
  methodId?: string;
  shared: boolean;
}
export interface PluginCharge {
  subscriptionId: string;
  date: string;
  amount: number;
  currency: string;
  projected: boolean;
  kind?: string;
}
export interface PluginMethod {
  id: string;
  name: string;
  kind: string;
  currency: string;
  region?: string;
}
export interface PluginFx {
  base: string;
  rates: Record<string, number>;
  fetchedAt: string;
}
export interface PluginPerson {
  id: string;
  name: string;
  hasAvatar: boolean;
}
export interface PluginShare {
  subscriptionId: string;
  role: 'owner' | 'member';
  seats: number;
  memberCount: number;
  activeMemberCount: number;
  ruleCurrency?: string;
  ruleBillEvery?: number;
}
export interface PluginShareCollection {
  subscriptionId: string;
  memberId: string;
  personId?: string;
  name: string;
  status: 'owed' | 'settled' | 'exempt' | 'left';
  currency: string;
  /** null when it cannot be computed: never read it as 0 or settled */
  pendingAmount: number | null;
  paidCount: number | null;
  /** Current fee per bill in feeCurrency; 0 for exempt members, null when it cannot be computed */
  fee: number | null;
  feeCurrency?: string;
  /** Months per bill; null when it cannot be computed */
  billEvery: number | null;
  joined?: string;
  left?: string;
  /** Settled continuously from the first period through this day */
  paidThrough?: string;
  /** Start of the next period to collect; absent for departed or exempt members */
  dueFor?: string;
  /**
   * Recent receipts (no opening settlements, no notes): 3 years back to 1 year ahead, newest first, at most 60.
   * hasFile is true or false when the host knows the file list, and absent when it does not.
   */
  receipts: Array<{ id: string; date: string; amount: number; currency: string; periods?: string[]; hasFile?: boolean }>;
  /** true when more than 60 receipts fall in the window and only the newest 60 are listed */
  receiptsTruncated: boolean;
}
/** Each key is present only when the matching data scope is granted in the current context */
export interface PluginProjection {
  overview?: PluginOverview;
  subscriptions?: PluginSubscription[];
  charges?: PluginCharge[];
  chargesTruncated?: boolean;
  methods?: PluginMethod[];
  fx?: PluginFx;
  people?: PluginPerson[];
  shares?: PluginShare[];
  shareCollections?: PluginShareCollection[];
  public?: Record<string, unknown>;
}

// ---------- Records ----------

export interface PluginRecord<T = Record<string, unknown>> {
  id: string;
  version: number;
  schemaVer: number;
  data: T;
  createdAt: string;
  updatedAt: string;
  /** Only with includeDeleted */
  deletedAt?: string;
  /** Referenced subscription IDs that no longer exist (or are proxy subscriptions); needs subscriptions:summary and refs */
  danglingRefs?: string[];
}
export type RecordSort = 'updated_desc' | 'updated_asc' | 'idx1_asc' | 'idx1_desc';
export interface RecordQueryFilter {
  /** Exact matches; numbers and booleans are encoded by the index type */
  idx1?: string | number | boolean;
  idx2?: string | number | boolean;
  idx3?: string | number | boolean;
  /** Inclusive range on idx1 */
  idx1Gte?: string | number;
  idx1Lte?: string | number;
  sort?: RecordSort;
  /** nextCursor from the previous page */
  cursor?: string;
  /** Default 50, max 100 */
  limit?: number;
  /** Include soft-deleted rows (only for updated_* sorts) */
  includeDeleted?: boolean;
}
export interface RecordQueryResult<T = Record<string, unknown>> {
  records: PluginRecord<T>[];
  nextCursor: string | null;
}
/** expectedVersion: omitted = no check, 0 = must not exist (soft-deleted counts as absent), n = current version must be n */
export type RecordBatchOp =
  | { op: 'put'; collection: string; recordId: string; data: unknown; expectedVersion?: number }
  | { op: 'delete'; collection: string; recordId: string; expectedVersion?: number; hard?: boolean };
export interface RecordBatchResult {
  /** New version per op, in order; null for a delete that found nothing */
  versions: Array<number | null>;
}

// ---------- Proposals and receipt files ----------

export const PROPOSAL_ACTIONS = [
  'create_subscription',
  'update_subscription',
  'record_payment',
  'record_receivable',
  'set_share',
  'save_share_member',
] as const;
export type ProposalAction = (typeof PROPOSAL_ACTIONS)[number];
export const MAX_PROPOSAL_STEPS = 8;
export interface ProposalStep {
  action: ProposalAction;
  args: Record<string, unknown>;
}
/** One entry per step, in order; ids are assigned by the host and match what was written */
export interface ProposalStepResult {
  action: ProposalAction;
  subscriptionId: string;
  memberId?: string;
  receiptId?: string;
  date?: string;
}
/**
 * What event.propose / proposeBatch resolve with. `synced` is false when the write succeeded but the app has not reloaded it yet.
 * `unknown` means the outcome could not be read back: never submit the same write again on your own.
 */
export type ProposalOutcome =
  { status: 'confirmed'; results: ProposalStepResult[]; synced: boolean } | { status: 'cancelled' } | { status: 'unknown'; proposalId: string };
export interface ReceiptFileTarget {
  subId: string;
  date: string;
  receiptId: string;
}

// ---------- Strict SemVer 2.0.0 (same rules as the host) ----------

const SEMVER_RE =
  /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?$/;
const SEMVER_PRE_MAX = 32;

/** Strict SemVer 2.0.0 subset accepted for manifest.version: no build metadata, prerelease up to 32 characters */
export function isStrictSemver(v: unknown): v is string {
  if (typeof v !== 'string' || v.length > 64) return false;
  const m = SEMVER_RE.exec(v);
  return !!m && (m[4] === undefined || m[4].length <= SEMVER_PRE_MAX);
}

/** SemVer 2.0.0 precedence: -1 / 0 / 1. Throws on an invalid version */
export function compareSemver(a: string, b: string): -1 | 0 | 1 {
  if (!isStrictSemver(a) || !isStrictSemver(b)) throw new Error('invalid semver');
  const pa = SEMVER_RE.exec(a)!;
  const pb = SEMVER_RE.exec(b)!;
  const sign = (n: number) => (n < 0 ? -1 : n > 0 ? 1 : 0) as -1 | 0 | 1;
  for (let i = 1; i <= 3; i++) {
    const d = Number(pa[i]) - Number(pb[i]);
    if (d) return sign(d);
  }
  if (pa[4] === undefined || pb[4] === undefined) return pa[4] === pb[4] ? 0 : pa[4] === undefined ? 1 : -1;
  const xa = pa[4].split('.');
  const xb = pb[4].split('.');
  for (let i = 0; i < Math.min(xa.length, xb.length); i++) {
    const na = /^\d+$/.test(xa[i]);
    const nb = /^\d+$/.test(xb[i]);
    if (na && nb) {
      const d = xa[i].length - xb[i].length || (xa[i] < xb[i] ? -1 : xa[i] > xb[i] ? 1 : 0);
      if (d) return sign(d);
    } else if (na !== nb) return na ? -1 : 1;
    else if (xa[i] !== xb[i]) return xa[i] < xb[i] ? -1 : 1;
  }
  return sign(xa.length - xb.length);
}

// ---------- Native UI nodes ----------

/**
 * Every node type main.js can build with the global `ui`, for example ui.Text({ text: 'Hi' }).
 * Surfaces, forms, events and click permits, languages and UI conventions: docs/plugins.md, sections 4 and 5.
 */
export const UI_NODE_TYPES = [
  'Page',
  'Sheet',
  'Panel',
  'Group',
  'Cell',
  'Stack',
  'Row',
  'Grid',
  'Text',
  'Badge',
  'Hint',
  'Money',
  'Date',
  'SubIcon',
  'SubIcons',
  'SubName',
  'SubLink',
  'PersonName',
  'PersonAvatar',
  'PersonAvatars',
  'Button',
  'IconButton',
  'ConfirmButton',
  'Menu',
  'Seg',
  'Tabs',
  'Form',
  'MoneyField',
  'DateField',
  'TextField',
  'NoteField',
  'NumberField',
  'CurrencyField',
  'SelectField',
  'ToggleField',
  'StepperField',
  'ChipsField',
  'SubPicker',
  'PersonPicker',
  'CheckList',
  'Timeline',
  'MonthGrid',
  'Table',
  'EntityCard',
  'Empty',
  'Metrics',
  'Notice',
] as const;
export type UINodeType = (typeof UI_NODE_TYPES)[number];

/** A node as returned by a ui.X constructor; the host validates the whole tree and rejects invalid ones */
export interface UINode {
  type: UINodeType;
  key?: string;
  children?: UINode[];
}
export type UITone = 'default' | 'muted' | 'gain' | 'loss' | 'warn' | 'stop' | 'done';
/** Plain text, or a template whose {vars} are Money, Date, SubName or PersonName nodes */
export type UILabel = string | { template: string; vars: Record<string, UINode> };
/** Event handlers are functions of (payload, api) */
export type UIHandler = (payload: any, api: any) => unknown;
interface UIOption {
  value: string;
  label: UILabel;
}
interface UIField {
  name: string;
  /** Stores the value as name[item] */
  item?: string;
  label?: UILabel;
}
/** `id` resolves only inside the plugin's granted projection; `name` draws someone without a profile */
interface UIPerson {
  id?: string;
  name?: string;
}

/** Props of each node type. Nodes with onPress need a stable `key` */
export interface UIProps {
  Page: { title?: UILabel; toolbar?: UINode[] };
  Sheet: { title?: UILabel; head?: UINode[]; foot?: UINode[]; submit?: { form: string; label: UILabel }; size?: SurfaceSize };
  Panel: { title?: UILabel; aside?: UINode[] };
  Group: { title?: UILabel; foot?: UILabel };
  Cell: { label: UILabel; sub?: UILabel; onPress?: UIHandler };
  Stack: object;
  Row: { onPress?: UIHandler };
  Grid: object;
  Text: { text: UILabel; tone?: UITone };
  Badge: { text: UILabel; tone?: UITone };
  Hint: { title: UILabel; text: string };
  /** Either value + currency, or parts that the host converts to the ledger currency. null draws a dash, never 0 */
  Money: (
    { value: number | null; currency: string; parts?: never } | { parts: Array<{ value: number | null; currency: string }>; value?: never; currency?: never }
  ) & {
    sign?: boolean;
    approx?: boolean;
    incomplete?: boolean;
    tone?: UITone;
  };
  Date: { value: string | null; style?: 'auto' | 'full' | 'month' };
  SubIcon: { id: string };
  SubIcons: { ids: string[] };
  SubName: { id: string };
  SubLink: { id: string; text?: UILabel };
  PersonName: UIPerson;
  PersonAvatar: UIPerson;
  PersonAvatars: { people: UIPerson[] };
  Button: { label: UILabel; onPress?: UIHandler; primary?: boolean };
  IconButton: { icon: PluginIcon; label: string; onPress?: UIHandler };
  ConfirmButton: { label: UILabel; confirmLabel?: string; onPress?: UIHandler };
  Menu: { label: string; items: Array<{ key: string; label: string; onPress?: UIHandler }> };
  Seg: { value: string; options: UIOption[]; onChange?: UIHandler };
  Tabs: { tabs: Array<UIOption & { children: UINode[] }> };
  Form: { id: string; errors?: Record<string, string | Record<string, string>>; onSubmit?: UIHandler; onChange?: UIHandler };
  MoneyField: UIField & { currency: string; placeholder?: number | string | null };
  DateField: UIField;
  TextField: UIField & { placeholder?: string };
  NoteField: UIField & { placeholder?: string };
  NumberField: UIField & { placeholder?: string };
  CurrencyField: UIField;
  SelectField: UIField & { options: Array<{ value: string; label: string }> };
  ToggleField: UIField;
  StepperField: UIField & { min?: number; max?: number };
  ChipsField: UIField & { options: UIOption[]; multiple?: boolean };
  SubPicker: UIField;
  PersonPicker: UIField;
  CheckList: { name: string; title?: UILabel; items: Array<{ key: string; value: string; label: UILabel; sub?: UILabel; icon?: UINode; trailing?: UINode }> };
  Timeline: {
    window: { start: string; end: string };
    today?: string;
    columns?: UILabel[];
    pan?: boolean;
    /** Thumbnail form for cards: name and track per row, no axis, columns or folding */
    compact?: boolean;
    rows: Array<{
      key: string;
      kind: 'group' | 'item' | 'child' | 'vacant';
      name?: UINode[];
      meta?: UINode[];
      status?: UINode[];
      /** Give segments, or only subscriptionId to let the host draw charges (needs subscriptions:charges, three years each way) */
      track?: {
        state?: 'exempt' | 'vacant';
        subscriptionId?: string;
        segments?: Array<{ from: string; until: string; kind: 'owner' | 'paid' | 'due' | 'future' | 'unused' | 'waived'; tip?: UILabel }>;
      };
      onPress?: UIHandler;
      action?: UINode;
    }>;
  };
  /**
   * One month (YYYY-MM). The host draws weekdays from the ledger's week start and language.
   * onSelect receives { date }; onMonthChange receives { month, date? } (date is set by the today button)
   */
  MonthGrid: {
    month: string;
    today?: string;
    selected?: string;
    /** At most two Money or Text lines per day; narrow layouts show a dot per line in its tone */
    days?: Array<{ date: string; lines: UINode[] }>;
    onSelect?: UIHandler;
    onMonthChange?: UIHandler;
  };
  Table: {
    columns: Array<{ label: UILabel; align?: 'start' | 'end' }>;
    rows: Array<{ key: string; heading?: UILabel; cells?: UINode[]; onPress?: UIHandler }>;
  };
  /** A card in a list: head, children, footer; Metrics children are drawn as one line at the bottom. A Grid of cards picks its own columns */
  EntityCard: { title: UILabel; icon?: UINode; badge?: UINode; meta?: UILabel; aside?: UINode[]; footer?: UINode[]; onPress?: UIHandler };
  Empty: {
    title: UILabel;
    body?: UILabel;
    kind?: 'overview' | 'files' | 'subscriptions' | 'wallet' | 'calendar' | 'report' | 'carpool' | 'people' | 'proxy' | 'due' | 'tokens' | 'search';
  };
  Metrics: { items: Array<{ label: UILabel; value: UILabel; note?: UILabel; tone?: UITone }> };
  Notice: { text: UILabel; tone?: UITone };
}

/** The global `ui` inside a surface Worker: declare const ui: UIBuilders */
export type UIBuilders = { [K in UINodeType]: (props: UIProps[K] & { key?: string }, children?: unknown) => UINode };

// ---------- Tier 3 remote protocol ----------

/** Tier 3 request bodies: canonical JSON (sorted keys) of { type, data } */
export interface Tier3Protocol {
  fxProvider: { request: { base: 'USD'; date: string }; response: { base?: 'USD'; rates: Record<string, number> } };
  notifyChannel: {
    request: { digest: { subject: string; title: string; intro: string; kind: string; date: string; text: string; markdown: string; url: string } };
    response: Record<string, unknown>;
  };
  backupStore: {
    request: { op: 'put'; name: string; sealed: string } | { op: 'list' } | { op: 'delete'; name: string };
    response: { names?: string[] };
  };
  importerParser: { request: { text: string }; response: { rows: Array<Record<string, unknown>>; users?: Array<{ id: string; name: string }> } };
  outbox: { request: { id: string; event: 'ledger.changed'; payload: Record<string, unknown> }; response: Record<string, unknown> };
}

const enc = new TextEncoder();
const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((x) => x.toString(16).padStart(2, '0')).join('');

/**
 * Verifies X-Calends-Signature (sha256=<hex> HMAC-SHA256 over `${timestamp}.${nonce}.${body}`) with a 5 minute window.
 * Store nonces you have seen for at least the window length to reject replays.
 */
export async function verifyCalendsSignature(
  secret: string,
  headers: { get(name: string): string | null } | Record<string, string | string[] | undefined>,
  body: string,
  now = Date.now(),
  toleranceSec = 300,
): Promise<boolean> {
  const read = (k: string) => {
    if (typeof (headers as { get?: unknown }).get === 'function') return (headers as { get(n: string): string | null }).get(k) ?? '';
    const v = (headers as Record<string, string | string[] | undefined>)[k];
    return Array.isArray(v) ? (v[0] ?? '') : (v ?? '');
  };
  const ts = read('x-calends-timestamp');
  const nonce = read('x-calends-nonce');
  const sig = read('x-calends-signature');
  if (!secret || !/^\d{1,12}$/.test(ts) || !/^[a-f0-9]{16,64}$/.test(nonce) || !sig.startsWith('sha256=')) return false;
  if (Math.abs(Math.floor(now / 1000) - Number(ts)) > toleranceSec) return false;
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const want = `sha256=${hex(await crypto.subtle.sign('HMAC', key, enc.encode(`${ts}.${nonce}.${body}`)))}`;
  if (want.length !== sig.length) return false;
  let diff = 0;
  for (let i = 0; i < want.length; i++) diff |= want.charCodeAt(i) ^ sig.charCodeAt(i);
  return diff === 0;
}
