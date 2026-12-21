// @calends/plugin-sdk: types and small helpers for Calends plugin authors.
// The host contract lives in shared/plugin-contract.ts of the Calends repository; these types mirror its public surface
// (plugin API ^1.0). Nothing here talks to the network or touches the ledger: the host validates everything again.

export const CALENDS_PLUGIN_API = '^1.0';

export type PluginTier = 1 | 2 | 3;
export type DataScope = 'overview:summary' | 'subscriptions:summary' | 'subscriptions:charges' | 'methods:summary' | 'fx:rates' | 'public:projected';
export type WriteScope = 'plugin:kv' | 'plugin:entity' | 'proposal:write';
export type PluginContext = 'app' | 'public' | 'cron';
export type CardSlot = 'overview' | 'report' | 'detail' | 'public.widget';
export type PageIcon = 'chart' | 'cal' | 'list' | 'wallet' | 'coins' | 'receipt' | 'file' | 'folder' | 'bell' | 'leaf' | 'globe' | 'link' | 'users' | 'swap';

export interface PluginCapabilities {
  data?: DataScope[];
  writes?: WriteScope[];
  contexts?: PluginContext[];
  /** Exact https://host entries; every remote endpoint and fixed webhook host must be listed here */
  egress?: string[];
}

export interface RemoteEndpoint {
  endpoint: string;
}

export interface PluginContributes {
  themes?: Array<{ id: string; name: string; targets?: Array<'app' | 'public'>; light?: Record<string, string>; dark?: Record<string, string> }>;
  locales?: Array<{ locale: string; messages: Record<string, string> }>;
  catalogs?: Array<{ id: string; name: string; services: Array<{ name: string; cat: string; url: string; aka?: string[]; icon?: string }> }>;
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
  pages?: Array<{ id: string; title: string; entry: string; icon?: PageIcon }>;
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
}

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

export interface PluginManifest {
  id: string;
  name: string;
  version: string;
  api: string;
  tier: PluginTier;
  description?: string;
  author?: string;
  homepage?: string;
  capabilities?: PluginCapabilities;
  contributes: PluginContributes;
  main?: string;
  /** path -> lowercase SHA-256 hex of the file content */
  assets?: Record<string, string>;
  config?: JsonSchema;
}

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
  data: Record<string, unknown>;
}

/** Identity helper that keeps the manifest literal typed */
export const defineManifest = <M extends PluginManifest>(m: M): M => m;

/** Registers a card computer inside the sandbox Worker (500 ms budget, output checked by the host) */
export function defineCard(id: string, fn: (input: CardInput) => CardSpec | Promise<CardSpec>): void {
  const host = (globalThis as { calends?: { card(id: string, fn: unknown): void } }).calends;
  if (!host) throw new Error('defineCard must run inside the Calends sandbox');
  host.card(id, fn);
}

export type ProposalAction = 'create_subscription' | 'update_subscription' | 'record_payment' | 'record_receivable';

/** window.calends inside a nav.page: every call is answered by the host under the plugin's grants */
export interface PluginBridge {
  getContext(): Promise<{ pluginId: string; pageId: string; subId?: string; today: string; locale: string; theme: 'light' | 'dark' }>;
  getData(): Promise<Record<string, unknown>>;
  kvGet(key: string): Promise<unknown>;
  kvSet(key: string, value: unknown): Promise<true>;
  /** Opens the host confirmation sheet; resolves after the user decides */
  propose(action: ProposalAction, args: Record<string, unknown>): Promise<{ confirmed: boolean }>;
}

export const bridge = (): PluginBridge => {
  const b = (globalThis as { calends?: PluginBridge }).calends;
  if (!b) throw new Error('the Calends bridge is only available inside a plugin page');
  return b;
};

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
