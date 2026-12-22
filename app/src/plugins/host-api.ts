// 插件能向宿主要什么，只在这里定。按上下文列出允许的方法：会话界面逐项核对授权；一次性卡片与公开快照
// 只拿到宿主算好的投影，不能发起任何调用。处理器里不碰 DOM：请求、账本与界面都从外面注入。
import { findReceiptOwner } from '../../../shared/files.ts';
import {
  COLLECTION_ID_RE,
  isDay,
  PLUGIN_KV_KEY_RE,
  PLUGIN_RECORD_ID_RE,
  sanitizeValue,
  type Issue,
  type PluginCapabilities,
} from '../../../shared/plugin-contract.ts';
import { maskForPlugin } from '../../../shared/plugin-mask.ts';
import type { AppState } from '../../../shared/types.ts';
import type { AttachTarget } from './AttachReceiptSheet.tsx';
import { cardBusy, MAX_PLUGIN_SHEETS, openLayer, pluginSheetCount, reserveCard, type NewLayer, type OpenResult } from './host-ui.ts';
import type { ProposalView } from './ProposalSheet.tsx';
import type { ClientPlugin } from './runtime.ts';
import type { CallContext, CallHandler } from './SurfaceSession.ts';

const reads = (c: PluginCapabilities, scope: PluginCapabilities['data'][number]) => c.data.includes(scope);
const writes = (c: PluginCapabilities, scope: PluginCapabilities['writes'][number]) => c.writes.includes(scope);
const records = (c: PluginCapabilities) => writes(c, 'plugin:records');
const kv = (c: PluginCapabilities) => writes(c, 'plugin:kv');
const propose = (c: PluginCapabilities) => writes(c, 'proposal:write');

/** 会话里每个方法需要的授权。close 由会话自己处理，只要许可 */
const GRANTS = {
  getData: () => true,
  'records.get': records,
  'records.query': records,
  'records.put': records,
  'records.delete': records,
  'records.batch': records,
  'kv.get': kv,
  'kv.set': kv,
  'kv.delete': kv,
  propose,
  proposeBatch: propose,
  open: () => true,
  openCore: (c: PluginCapabilities) => reads(c, 'subscriptions:summary') || reads(c, 'share:collections'),
  navigate: (c: PluginCapabilities) => reads(c, 'subscriptions:summary'),
  attachReceiptFiles: (c: PluginCapabilities) => propose(c) && reads(c, 'share:collections'),
} satisfies Record<string, (c: PluginCapabilities) => boolean>;
type Method = keyof typeof GRANTS;

export const HOST_METHODS: Readonly<Record<'session' | 'card' | 'public', readonly string[]>> = {
  session: [...Object.keys(GRANTS), 'close'],
  card: [],
  public: [],
};

export class HostError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
  }
}

export interface HostDeps {
  /** /api/plugins 下的请求；失败时抛出带 status 与 code 的错误 */
  request<T>(path: string, init?: RequestInit): Promise<T>;
  /** store 里最新的账本 */
  state(): AppState | undefined;
  today(): string;
  /** 立刻拉一次账本；返回是否真的拿到了最新一版 */
  refresh(): Promise<boolean>;
  /** 打开订阅详情并加点击屏蔽 */
  navigate(subscriptionId: string): void;
  /** 插件记录或 kv 写入成功 */
  dataChanged(pluginId: string): void;
  /** 宿主提示（提案被服务端拒绝时的说明） */
  notify(message: string): void;
}

/** 创建提案与确认请求的超时；等用户确认不计时 */
export const PROPOSAL_REQUEST_TIMEOUT_MS = 15_000;
export const CONFIRM_REQUEST_TIMEOUT_MS = 30_000;
const PROPOSAL_MAX_STEPS = 8;
const ATTACH_MAX_TARGETS = 8;
/** 服务端拒绝提案时可以告诉插件的错误码；说明文字不交给插件 */
const SAFE_PROPOSAL_ERRORS = new Set([
  'invalid_request',
  'invalid_proposal',
  'not_found',
  'action_forbidden',
  'proposal_scope',
  'too_large',
  'rate_limited',
  'forbidden',
  'write_conflict',
]);
const QUERY_KEYS = ['idx1', 'idx2', 'idx3', 'idx1Gte', 'idx1Lte', 'sort', 'cursor', 'limit', 'includeDeleted'] as const;

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const match = (v: unknown, re: RegExp): string => {
  if (typeof v !== 'string' || !re.test(v)) throw new HostError('invalid_request');
  return v;
};
const collectionId = (v: unknown) => {
  if (v === 'batch') throw new HostError('invalid_request');
  return match(v, COLLECTION_ID_RE);
};
const safeCode = (e: unknown) => {
  const code = obj(e).code;
  return typeof code === 'string' && SAFE_PROPOSAL_ERRORS.has(code) ? code : 'proposal_failed';
};

/** 提案请求体：单步 { action, args } 或组合 { steps }；只转发宿主认得的键 */
function proposalBody(method: Method, a: Record<string, unknown>): Record<string, unknown> {
  if (method === 'propose') return { action: a.action, args: a.args };
  if (!Array.isArray(a.steps) || a.steps.length < 1 || a.steps.length > PROPOSAL_MAX_STEPS) throw new HostError('invalid_request');
  return { steps: a.steps.map((x) => ({ action: obj(x).action, args: obj(x).args })) };
}

/**
 * 一图多绑的目标：只认插件 share:collections 投影里看得到的收款（非代付、我组织的合租、不是期初结清、在时间窗内），
 * 且日期对得上；显示名由宿主从账本里取。任何一项不成立都整体拒绝，不透露是哪一项（插件不能据此探测账本）。
 */
function attachTargets(raw: unknown, state: AppState, grants: readonly string[], today: string): AttachTarget[] {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > ATTACH_MAX_TARGETS) throw new HostError('invalid_request');
  const seen = new Set<string>();
  const visible = new Set(
    (maskForPlugin(state, grants, 'app', { today }).shareCollections ?? []).flatMap((c) => c.receipts.map((r) => `${c.subscriptionId}\u0000${r.id}`)),
  );
  return raw.map((x) => {
    const { subId, date, receiptId } = obj(x);
    if (typeof subId !== 'string' || typeof receiptId !== 'string' || !isDay(date)) throw new HostError('invalid_request');
    const key = `${subId}\u0000${receiptId}`;
    if (seen.has(key)) throw new HostError('invalid_request');
    seen.add(key);
    const sub = state.subscriptions.find((s) => s.id === subId);
    const owner = sub && !sub.proxy && sub.share?.role === 'owner' && visible.has(key) ? findReceiptOwner(sub, receiptId) : undefined;
    if (!sub || !owner || owner.scope !== 'carpool' || (owner.receipt as { opening?: boolean }).opening || owner.receipt.date !== date)
      throw new HostError('invalid_request');
    return { subId, date, receiptId, label: `${sub.name} / ${owner.person}` };
  });
}

const post = (body: unknown, signal?: AbortSignal): RequestInit => ({ method: 'POST', body: JSON.stringify(body), signal });

/** 一个插件会话可用的全部处理器。授权以传入的已安装版本为准，插件换版时整个会话重建 */
export function createHostHandlers(plugin: ClientPlugin, deps: HostDeps): Record<string, CallHandler> {
  const id = encodeURIComponent(plugin.id);
  const caps = plugin.manifest.capabilities;
  const state = () => {
    const s = deps.state();
    if (!s || s.readonly) throw new HostError('forbidden');
    return s;
  };
  const projection = (grants: readonly string[] = caps.data) => maskForPlugin(state(), grants, 'app', { today: deps.today() });
  const free = () => {
    if (cardBusy()) throw new HostError('busy');
  };
  const changed = async <T>(request: Promise<T>): Promise<T> => {
    const result = await request;
    deps.dataChanged(plugin.id);
    return result;
  };
  const recordPath = (collection: unknown, recordId?: unknown) =>
    `/${id}/records/${collectionId(collection)}${recordId === undefined ? '' : `/${match(recordId, PLUGIN_RECORD_ID_RE)}`}`;
  const kvPath = (key: unknown) => `/${id}/kv/${encodeURIComponent(match(key, PLUGIN_KV_KEY_RE))}`;

  /** 确认请求一旦发出就等到结果：拿不到回应时凭提案号问服务端，问不到只能说「未知」 */
  async function confirm(proposalId: string) {
    let results: unknown;
    try {
      const res = await deps.request<{ results?: unknown }>(`/proposals/${proposalId}/confirm`, post({}, AbortSignal.timeout(CONFIRM_REQUEST_TIMEOUT_MS)));
      results = res.results;
    } catch (e) {
      const { status, code } = obj(e);
      // 4xx 是服务端明确没写；「已用过」可能正是上一次写成功了，要查
      if (typeof status === 'number' && status >= 400 && status < 500 && status !== 408 && code !== 'proposal_used') {
        deps.notify(e instanceof Error ? e.message : String(code));
        return { status: 'cancelled' };
      }
      const found = await deps.request<{ confirmed?: boolean; results?: unknown }>(`/proposals/${proposalId}`).catch(() => undefined);
      if (!found?.confirmed) return { status: 'unknown', proposalId };
      results = found.results;
    }
    const synced = await deps.refresh().catch(() => false);
    return { status: 'confirmed', results: Array.isArray(results) ? results : [], synced };
  }

  async function proposal(method: Method, args: Record<string, unknown>, signal: AbortSignal) {
    state();
    const body = proposalBody(method, args);
    const card = reserveCard();
    if (!card) throw new HostError('busy');
    try {
      let view: ProposalView;
      try {
        view = await deps.request<ProposalView>(`/${id}/proposals`, post(body, AbortSignal.any([signal, AbortSignal.timeout(PROPOSAL_REQUEST_TIMEOUT_MS)])));
      } catch (e) {
        throw new HostError(safeCode(e));
      }
      const accepted = await new Promise<boolean>((resolve) => {
        if (signal.aborted) return resolve(false);
        const finish = (ok: boolean) => {
          signal.removeEventListener('abort', abort);
          resolve(ok);
        };
        const abort = () => finish(false);
        signal.addEventListener('abort', abort);
        card.show({ kind: 'proposal', view, confirm: () => finish(true), cancel: () => finish(false) });
      });
      // 没确认（用户取消，或插件这一侧没了）：作废票据，账本不动
      if (!accepted) {
        void deps.request(`/proposals/${view.proposalId}/reject`, post({})).catch(() => {});
        return { status: 'cancelled' };
      }
      return await confirm(view.proposalId);
    } finally {
      card.release();
    }
  }

  async function attach(raw: unknown, signal: AbortSignal) {
    const targets = attachTargets(raw, state(), caps.data, deps.today());
    const card = reserveCard();
    if (!card) throw new HostError('busy');
    try {
      const attached = await new Promise<number>((resolve) => {
        if (signal.aborted) return resolve(0);
        let started = false;
        const done = (n: number) => {
          signal.removeEventListener('abort', abort);
          resolve(n);
        };
        const abort = () => !started && done(0);
        signal.addEventListener('abort', abort);
        card.show({ kind: 'attach', pluginName: plugin.manifest.name, targets, start: () => (started = true), done });
      });
      return { attached };
    } finally {
      card.release();
    }
  }

  /** 打开一层宿主弹窗并等它关闭。打开者没了按 aborted 结算，弹窗留给用户自己关 */
  function layer(make: (settle: (result: OpenResult) => void) => NewLayer, signal: AbortSignal): Promise<OpenResult> {
    return new Promise((resolve) => {
      if (signal.aborted) return resolve({ status: 'aborted', reason: String(signal.reason) });
      const abort = () => resolve({ status: 'aborted', reason: String(signal.reason) });
      signal.addEventListener('abort', abort, { once: true });
      openLayer(
        make((result) => {
          signal.removeEventListener('abort', abort);
          resolve(result);
        }),
      );
    });
  }

  function open(args: Record<string, unknown>, signal: AbortSignal) {
    state();
    free();
    const surface = plugin.manifest.contributes.surfaces?.find((x) => x.id === args.id && x.slot === 'sheet');
    if (!surface) throw new HostError('not_found');
    if (pluginSheetCount() >= MAX_PLUGIN_SHEETS) throw new HostError('too_many_sheets');
    const issues: Issue[] = [];
    const params = sanitizeValue(obj(args.params), 'params', 1, issues) as Record<string, unknown>;
    if (issues.length) throw new HostError('invalid_request');
    return layer((settle) => ({ kind: 'plugin', pluginId: plugin.id, surfaceId: surface.id, params, settle }), signal);
  }

  /** 核心编辑界面：先按插件投影核对归属，再从最新账本确认对象还在；找不到一律报错，绝不变成「新建」 */
  function openCore(args: Record<string, unknown>, signal: AbortSignal) {
    free();
    const ids = obj(args.ids);
    const { subscriptionId, memberId, receiptId } = ids;
    const sub = state().subscriptions.find((x) => x.id === subscriptionId && !x.proxy);
    if (args.target === 'subscription') {
      if (!reads(caps, 'subscriptions:summary')) throw new HostError('forbidden');
      if (!sub || !projection().subscriptions?.some((x) => x.id === sub.id)) throw new HostError('not_found');
      return layer((settle) => ({ kind: 'subscription', subscriptionId: sub.id, settle }), signal);
    }
    if (args.target === 'member') {
      if (!reads(caps, 'share:collections')) throw new HostError('forbidden');
      const entry = sub && projection().shareCollections?.find((x) => x.subscriptionId === sub.id && x.memberId === memberId);
      const member = entry && sub.share?.members?.find((m) => m.id === entry.memberId);
      if (!sub || !member || (receiptId !== undefined && !entry.receipts.some((r) => r.id === receiptId))) throw new HostError('not_found');
      return layer(
        (settle) => ({ kind: 'member', subscriptionId: sub.id, memberId: member.id, ...(typeof receiptId === 'string' ? { receiptId } : {}), settle }),
        signal,
      );
    }
    throw new HostError('unsupported');
  }

  const run: Record<Method, (args: Record<string, unknown>, cx: CallContext) => unknown> = {
    getData: (a) => {
      // 时间窗只认真实日期；其余由 maskForPlugin 夹到最长 3 年
      const from = isDay(a.from) ? a.from : undefined;
      const to = isDay(a.to) ? a.to : undefined;
      return maskForPlugin(state(), caps.data, 'app', { today: deps.today(), ...(from ? { from } : {}), ...(to ? { to } : {}) });
    },
    'records.get': async (a, { signal }) =>
      (await deps.request<{ record: unknown }>(recordPath(a.collection, match(a.id, PLUGIN_RECORD_ID_RE)), { signal })).record,
    'records.query': (a, { signal }) => {
      const filter = obj(a.filter);
      const q = new URLSearchParams();
      for (const k of QUERY_KEYS) {
        const v = filter[k];
        if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') q.set(k, String(v));
      }
      const qs = q.toString();
      return deps.request(`${recordPath(a.collection)}${qs ? `?${qs}` : ''}`, { signal });
    },
    'records.put': (a) =>
      changed(
        deps.request(recordPath(a.collection, match(a.id, PLUGIN_RECORD_ID_RE)), {
          method: 'PUT',
          body: JSON.stringify({ data: a.data ?? null, ...(a.expectedVersion == null ? {} : { expectedVersion: a.expectedVersion }) }),
        }),
      ),
    'records.delete': (a) => {
      const q = new URLSearchParams();
      if (a.expectedVersion != null) q.set('expectedVersion', String(a.expectedVersion));
      if (a.hard === true) q.set('hard', '1');
      const qs = q.toString();
      return changed(deps.request(`${recordPath(a.collection, match(a.id, PLUGIN_RECORD_ID_RE))}${qs ? `?${qs}` : ''}`, { method: 'DELETE' }));
    },
    'records.batch': (a) => {
      if (!Array.isArray(a.ops)) throw new HostError('invalid_request');
      return changed(deps.request(`/${id}/records/batch`, post({ ops: a.ops })));
    },
    'kv.get': async (a, { signal }) => {
      const key = match(a.key, PLUGIN_KV_KEY_RE);
      const { kv: all } = await deps.request<{ kv: Record<string, unknown> }>(`/${id}/kv`, { signal });
      return Object.hasOwn(all, key) ? all[key] : null;
    },
    'kv.set': async (a) => {
      await changed(deps.request(kvPath(a.key), { method: 'PUT', body: JSON.stringify({ value: a.value ?? null }) }));
      return true;
    },
    'kv.delete': async (a) => {
      await changed(deps.request(kvPath(a.key), { method: 'DELETE' }));
      return true;
    },
    propose: (a, { signal }) => proposal('propose', a, signal),
    proposeBatch: (a, { signal }) => proposal('proposeBatch', a, signal),
    open: (a, { signal }) => open(a, signal),
    openCore: (a, { signal }) => openCore(a, signal),
    navigate: (a) => {
      free();
      const sub = state().subscriptions.find((x) => x.id === a.subscriptionId);
      // 只打开存在的非代付订阅；不论找没找到都回同样的结果，不让插件据此探测订阅是否存在
      if (sub && !sub.proxy) deps.navigate(sub.id);
      return { ok: true };
    },
    attachReceiptFiles: (a, { signal }) => attach(a.targets, signal),
  };

  return Object.fromEntries(
    (Object.keys(GRANTS) as Method[]).map((method): [string, CallHandler] => [
      method,
      (args, cx) => {
        if (plugin.status !== 'enabled' || plugin.revoked || !caps.contexts.includes('app') || !GRANTS[method](caps)) throw new HostError('forbidden');
        return run[method](obj(args), cx);
      },
    ]),
  );
}
