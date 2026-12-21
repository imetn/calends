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
export type CardSlot = 'overview' | 'report' | 'detail' | 'public.widget';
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
  'card.detail': 'experimental',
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
} as const;
export type ExtensionPoint = keyof typeof EXTENSION_POINTS;

/** Host switches that bundles, config schemas and the generic config API can never set */
export const HOST_CONFIG_KEYS = ['outboxEnabled', 'mcpReadEnabled', 'mcpAllowWriteToken'] as const;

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
  refs?: { subscriptionIdFields: string[] };
  /** Lets the MCP read-only meta tools list and query this collection (the user must also opt in) */
  mcpReadable?: boolean;
}

/** Native page view slots: family.mode is the carpool page's top mode switch, family.view sits beside its card / list switch */
export const VIEW_SLOTS = ['family.mode', 'family.view'] as const;
export type ViewSlot = (typeof VIEW_SLOTS)[number];
export interface PluginViewDecl {
  /** Lowercase letters, digits and hyphens; unique within the plugin */
  id: string;
  slot: ViewSlot;
  /** Up to 40 characters */
  title: string;
  /** An .html or .js asset listed in manifest.assets; runs in the same opaque-origin sandbox as pages */
  entry: string;
}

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
  cards?: Array<{ id: string; slot: CardSlot; title: string }>;
  editorSections?: Array<{ id: string; title: string; schema: JsonSchema }>;
  /** Max 4; the entry is an .html or .js asset listed in manifest.assets */
  pages?: Array<{ id: string; title: string; entry: string; icon?: PageIcon }>;
  /** Tier 2 / 3 only, max 4; embedded in a native page slot */
  views?: PluginViewDecl[];
  /** Max 8; each opens one of this plugin's pages with ?subId=<subscription> */
  rowActions?: Array<{ id: string; title: string; page: string }>;
  /** Max 8; listed in the host's command palette */
  commands?: Array<{ id: string; title: string; page: string }>;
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
  subscriptionId?: string;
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

// ---------- Page bridge (Tier 2 nav.page) ----------

export const PAGE_THEME_TOKENS = [
  '--bg',
  '--bg-elevated',
  '--surface',
  '--sidebar',
  '--card',
  '--card-2',
  '--label',
  '--label-2',
  '--label-3',
  '--line',
  '--sep',
  '--accent',
  '--accent-solid',
  '--ink',
  '--on-ink',
  '--gain',
  '--loss',
  '--orange',
  '--green',
  '--red',
  '--fill',
  '--fill-2',
  '--gray-7',
  '--gray-8',
  '--gray-9',
  '--unpaid-hatch',
  '--unpaid-line',
  '--unpaid-border',
  '--backdrop',
  '--radius-sm',
  '--radius-md',
  '--radius-lg',
  '--radius-pill',
  '--r',
  '--font-sans',
  '--font-mono',
] as const;
export type PageThemeToken = (typeof PAGE_THEME_TOKENS)[number];
/** Computed values pushed by the host and already applied to :root */
export type PageThemeTokens = Partial<Record<PageThemeToken, string>>;
/** detail of the calends:theme CustomEvent */
export interface PageThemeEvent {
  theme: 'light' | 'dark';
  tokens: PageThemeTokens;
}
export interface PageContext {
  pluginId: string;
  /** Present for nav pages */
  pageId?: string;
  /** Present when opened from a row action */
  subId?: string;
  /** Present when embedded in a native page view slot */
  slot?: ViewSlot;
  viewId?: string;
  today: string;
  locale: string;
  theme: 'light' | 'dark';
  tokens: PageThemeTokens;
}
export type ToastTone = 'info' | 'success' | 'warning';
export interface NavigateTarget {
  subscriptionId: string;
}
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
export type BatchProposalResult = { confirmed: true; results: ProposalStepResult[] } | { confirmed: false };
export interface ReceiptFileTarget {
  subId: string;
  date: string;
  receiptId: string;
}

/** Visible part of the plugin frame while ui.setModal(true) is in effect, in frame CSS pixels */
export interface ModalViewport {
  ok: boolean;
  /** Offset from the top of the frame to the first visible row */
  visibleTop: number;
  visibleHeight: number;
  viewportHeight: number;
}

/** window.calends inside a nav.page: every call is answered by the host under the plugin's grants */
export interface PluginBridge {
  getContext(): Promise<PageContext>;
  /** from / to (YYYY-MM-DD) bound subscriptions:charges; the host clamps the window to at most 3 years */
  getData(opts?: { from?: string; to?: string }): Promise<PluginProjection>;
  /** Needs writes: ['plugin:kv'] */
  kv: {
    get(key: string): Promise<unknown>;
    set(key: string, value: unknown): Promise<true>;
    delete(key: string): Promise<true>;
  };
  /** Needs writes: ['plugin:records'] */
  records: {
    query<T = Record<string, unknown>>(collection: string, filter?: RecordQueryFilter): Promise<RecordQueryResult<T>>;
    get<T = Record<string, unknown>>(collection: string, id: string): Promise<PluginRecord<T>>;
    put(collection: string, id: string, data: unknown, expectedVersion?: number): Promise<{ version: number }>;
    delete(collection: string, id: string, opts?: { expectedVersion?: number; hard?: boolean }): Promise<{ version: number | null; deleted: boolean }>;
    batch(ops: RecordBatchOp[]): Promise<RecordBatchResult>;
  };
  ui: {
    /** Clamped to [320, 8000] px */
    resize(height: number): Promise<{ height: number }>;
    /** Max 120 characters, at most 1 per second, only while the page is visible */
    toast(message: string, tone?: ToastTone): Promise<true>;
    /** Needs subscriptions:summary; once per page mount; always resolves { ok: true } */
    navigate(target: NavigateTarget): Promise<{ ok: true }>;
    /**
     * Needs writes: ['proposal:write'] and data: ['share:collections']. Opens the host's own file picker for 1 to 8 carpool receipts;
     * the host uploads one file to all of them. The plugin never sees the file; resolves { attached: 0 } when the user cancels
     */
    attachReceiptFiles(targets: ReceiptFileTarget[]): Promise<{ attached: number }>;
    /**
     * Joins your in-frame dialog backdrop with a host backdrop around the frame (use var(--backdrop) for yours).
     * Returns the part of the frame the user can see so the dialog can be centered there; call again after a resize
     */
    setModal(open: boolean): Promise<ModalViewport>;
    /** Called when the user clicks the host backdrop or presses Escape while the modal is open; returns an unsubscribe function */
    onModalDismiss(fn: () => void): () => void;
  };
  /** Opens the host confirmation sheet (needs writes: ['proposal:write']); resolves after the user decides */
  propose(action: ProposalAction, args: Record<string, unknown>): Promise<BatchProposalResult>;
  /** 1 to 8 steps previewed in order and written atomically after one confirmation */
  proposeBatch(steps: ProposalStep[]): Promise<BatchProposalResult>;
  /** @deprecated use kv.get */
  kvGet(key: string): Promise<unknown>;
  /** @deprecated use kv.set */
  kvSet(key: string, value: unknown): Promise<true>;
}

export interface CalendsPage extends PluginBridge {
  /** Subscribes to calends:theme; returns an unsubscribe function */
  onThemeChange(cb: (e: PageThemeEvent) => void): () => void;
}

/** The page bridge plus onThemeChange; throws outside a Calends plugin page */
export const bridge = (): CalendsPage => {
  const g = globalThis as unknown as { calends?: PluginBridge; addEventListener?: typeof addEventListener; removeEventListener?: typeof removeEventListener };
  const b = g.calends;
  if (!b || typeof b.getContext !== 'function') throw new Error('the Calends bridge is only available inside a plugin page');
  const onThemeChange = (cb: (e: PageThemeEvent) => void) => {
    const fn = (e: Event) => cb((e as CustomEvent<PageThemeEvent>).detail);
    g.addEventListener?.('calends:theme', fn);
    return () => g.removeEventListener?.('calends:theme', fn);
  };
  return Object.freeze({
    getContext: b.getContext,
    getData: b.getData,
    kv: b.kv,
    records: b.records,
    ui: b.ui,
    propose: b.propose,
    proposeBatch: b.proposeBatch,
    kvGet: b.kvGet,
    kvSet: b.kvSet,
    onThemeChange,
  });
};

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
