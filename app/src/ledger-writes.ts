import { balanceAnchorHash, balanceBasisHash, canonicalJson, contentHash } from '../../shared/sync-check.ts';
import { uid } from '../../shared/billing.ts';
import type { TopUp, AppState, PaymentMethod, Person, Settings, Subscription } from '../../shared/types.ts';
import { mergePeople, syncPerson } from '../../shared/people.ts';
import { resyncShares } from '../../shared/carpool.ts';
import { deleteMethodData, deleteSubscriptionSettings } from '../../shared/ledger-edit.ts';
import { renameInSubs, type Category } from '../../shared/categories.ts';
import { isOlderFx } from '../../shared/fx.ts';
import { t } from '../../shared/i18n.ts';
import { orphanFiles } from '../../shared/files.ts';
import { writePref } from './prefs.ts';

export function withoutTopUp(latest: PaymentMethod | undefined, tp: TopUp) {
  if (!latest) throw new Error(t('ui.error.deletedElsewhere'));
  const nextTops = [...(latest.topUps ?? [])];
  let index = nextTops.indexOf(tp);
  if (index < 0) index = nextTops.findIndex((x) => canonicalJson(x) === canonicalJson(tp));
  if (index < 0) throw new Error(t('mcp.error.staleRecord'));
  nextTops.splice(index, 1);
  return { ...latest, topUps: nextTops };
}

export function methodEditConflict(m: PaymentMethod, edited: PaymentMethod, latest: PaymentMethod) {
  const keys = new Set([...Object.keys(m), ...Object.keys(edited)] as (keyof PaymentMethod)[]);
  for (const k of keys) {
    const original = canonicalJson(m[k]);
    const draft = canonicalJson(edited[k]);
    if (original === draft) continue;
    const current = canonicalJson(latest[k]);
    if (original !== current && draft !== current) return true;
  }
  return false;
}

export function createLedgerWrites(
  core: Pick<typeof import('./store.ts'), 'api' | 'getState' | 'syncFx' | 'write' | 'patchState' | 'replaceSyncedState' | 'isLedger' | 'upsertById'>,
) {
  const { api, getState, syncFx, write, patchState, replaceSyncedState, isLedger, upsertById } = core;
  /** 换上服务端改过的订阅（同步人的资料、合并、改分类名时一次改好几条）；没出现的保持不变 */
  const withSubs = (s: AppState, subs: Subscription[]): AppState => {
    const by = new Map(subs.map((x) => [x.id, x]));
    return { ...s, subscriptions: s.subscriptions.map((x) => by.get(x.id) ?? x) };
  };

  /**
   * 编辑已有订阅时带 If-Match = 草稿依据的版本：草稿从记录展开而来，next.updatedAt 就是打开时冻结的版本
   * （编辑器与最新记录三方合并过时即最新版本）。不在保存时取全局状态里的当前值：编辑期间后台同步刷新过，旧草稿仍须 409。
   * 新建（本地没有、草稿也没有版本）与撤销本页刚删的那条不带。
   * 保存进行中，本地那条的版本换成待定标记；基于它继续改的草稿排在它后面发送，届时换成服务器返回的版本。
   * 其他旧草稿各带自己冻结的版本，不被升级。
   */
  const PENDING = '~pending:';
  const pending = new Map<string, { base: string | undefined; saved?: string }>();
  const subQueue = new Map<string, Promise<unknown>>();
  const deletedHere = new Set<string>();
  let seq = 0;

  /** 插件扩展数据随订阅同事务保存；没有插件分区时不传，请求体与原来完全相同 */
  type PluginEntities = Record<string, { version: number; data: Record<string, unknown> }>;

  function saveSub(next: Subscription, opts: { pluginEntities?: PluginEntities } = {}) {
    // 改了开始日期或周期后，新的扣款日需要补汇率
    setTimeout(() => void syncFx(), 500);
    const st = getState();
    const previous = st.subscriptions.find((x) => x.id === next.id);
    const recreate = !previous && deletedHere.delete(next.id);
    const frozen = recreate ? undefined : (next.updatedAt ?? (previous ? '-' : undefined));
    const sub = resyncShares(st, previous, next);
    const tag = `${PENDING}${++seq}`;
    const local = { ...sub, updatedAt: tag };
    const put = () => {
      const own = frozen?.startsWith(PENDING) ? pending.get(frozen) : undefined;
      const ifMatch = own ? (own.saved ?? own.base) : frozen;
      const mine = { base: ifMatch } as { base: string | undefined; saved?: string };
      pending.set(tag, mine);
      return api<Subscription>(`/api/subscriptions/${sub.id}`, {
        method: 'PUT',
        body: JSON.stringify(opts.pluginEntities ? { ...sub, updatedAt: undefined, pluginEntities: opts.pluginEntities } : { ...sub, updatedAt: undefined }),
        headers: ifMatch === undefined ? undefined : { 'if-match': JSON.stringify(ifMatch) },
      }).then((saved) => {
        if (saved?.updatedAt) mine.saved = saved.updatedAt;
        return saved;
      });
    };
    const queued = (subQueue.get(sub.id) ?? Promise.resolve()).catch(() => undefined).then(put);
    subQueue.set(sub.id, queued);
    return write(
      (s) => ({ ...s, subscriptions: upsertById(s.subscriptions, local) }),
      () => queued,
      // 服务端会规范化（补字段、时间戳）：本地换成它返回的那条，和下次同步拿到的一致；期间本地又改过这一条（更晚的写入）就不覆盖
      (s, saved) =>
        saved?.id === sub.id && s.subscriptions.find((x) => x.id === sub.id) === local ? { ...s, subscriptions: upsertById(s.subscriptions, saved) } : s,
    );
  }

  /** 单事务原子保存多条订阅（用于主卡 + 关联子卡同步保存、权益一键开通关联订阅） */
  function saveSubsBatch(
    nextList: Subscription[],
    opts: { pluginEntities?: PluginEntities; pluginTarget?: string; preview?: { expectedRev: number; expectedDay: string } } = {},
  ) {
    if (!nextList.length) return Promise.resolve({ subscriptions: [] as Subscription[] });
    setTimeout(() => void syncFx(), 500);
    const st = getState();
    const prepared = nextList.map((next) =>
      resyncShares(
        st,
        st.subscriptions.find((x) => x.id === next.id),
        next,
      ),
    );
    return write(
      (s) => {
        let subscriptions = s.subscriptions;
        for (const sub of prepared) subscriptions = upsertById(subscriptions, sub);
        return { ...s, subscriptions };
      },
      () =>
        api<{ subscriptions: Subscription[] }>('/api/subscriptions/batch', {
          method: 'POST',
          body: JSON.stringify({
            subscriptions: prepared,
            ...opts.preview,
            ...(opts.pluginEntities && opts.pluginTarget ? { pluginEntities: opts.pluginEntities, pluginTarget: opts.pluginTarget } : {}),
          }),
        }),
      (s, res) => {
        if (!res?.subscriptions?.length) return s;
        let subscriptions = s.subscriptions;
        for (const saved of res.subscriptions) {
          const sent = prepared.find((x) => x.id === saved.id);
          if (sent && subscriptions.find((x) => x.id === saved.id) === sent) subscriptions = upsertById(subscriptions, saved);
        }
        return { ...s, subscriptions };
      },
    );
  }

  function deleteSub(id: string) {
    deletedHere.add(id);
    // 服务端在同一事务里把它从公开页隐藏列表去掉（与 MCP delete_subscription 相同），本地同步
    return write(
      (s) => {
        const gone = s.subscriptions.find((x) => x.id === id);
        return {
          ...s,
          subscriptions: s.subscriptions.filter((x) => x.id !== id),
          settings: deleteSubscriptionSettings(s.settings, id),
          // 文件不删：留在文件页，标「已删除」与原订阅名
          ...(gone && s.files ? { files: orphanFiles(s.files, gone) } : {}),
        };
      },
      () => api(`/api/subscriptions/${id}`, { method: 'DELETE' }),
    );
  }

  /** 钱包卡片换顺序：按新顺序重写每张卡的 order */
  function reorderMethods(ids: string[]) {
    const prev = getState().methods;
    const next = ids.map((id, i) => ({ ...prev.find((m) => m.id === id)!, order: i }));
    // 全部重写，避免本地数据过期时出现重复的序号；部分失败时整体回滚并强制同步，以服务端为准
    return write(
      (s) => ({ ...s, methods: next }),
      () => Promise.all(next.map((m) => api(`/api/methods/${m.id}`, { method: 'PATCH', body: JSON.stringify({ order: m.order }) }))),
    );
  }

  type BalanceEdit = { balance: number; date: string; expires?: string; top?: TopUp; basisState?: AppState };
  function balanceCommand(m: PaymentMethod, edit: BalanceEdit, path: string, args: Record<string, unknown>) {
    const state = edit.basisState ?? getState();
    const commandId = crypto.randomUUID?.() ?? uid() + uid();
    const local = {
      ...m,
      balance: edit.balance,
      balanceAsOf: edit.date,
      balanceExpires: edit.expires,
      ...(edit.top ? { topUps: [...(m.topUps ?? []), edit.top] } : {}),
    };
    return write(
      (s) => ({ ...s, methods: upsertById(s.methods, local) }),
      async () => {
        const expect = { anchorHash: await balanceAnchorHash(m), basisHash: await balanceBasisHash(state, m.id, edit.date) };
        const body = { at: { date: edit.date }, args: { ...args, commandId, currency: m.currency, balanceExpires: edit.expires ?? null }, expect };
        return api<PaymentMethod>('/api/methods/' + m.id + '/' + path, { method: 'POST', body: JSON.stringify(body) });
      },
      (s, saved) => (saved?.id === m.id && s.methods.find((x) => x.id === m.id) === local ? { ...s, methods: upsertById(s.methods, saved) } : s),
    );
  }
  const topUpMethod = (m: PaymentMethod, edit: BalanceEdit) =>
    balanceCommand(m, edit, 'top-up', { mode: m.balance == null ? 'initialize' : 'credit', topUp: edit.top });
  const calibrateMethod = (m: PaymentMethod, edit: BalanceEdit) => balanceCommand(m, edit, 'calibrate', { balance: edit.balance, balanceAsOf: edit.date });
  function saveMethod(m: PaymentMethod, edit?: BalanceEdit, opts?: { base?: PaymentMethod | null }) {
    if (edit) return edit.top ? topUpMethod(m, edit) : calibrateMethod(m, edit);
    const prev = opts && 'base' in opts ? opts.base : getState().methods.find((x) => x.id === m.id);
    return write(
      (s) => ({ ...s, methods: upsertById(s.methods, m) }),
      async () => {
        const ifMatch = prev ? await contentHash(prev) : '-';
        return api<PaymentMethod>(`/api/methods/${m.id}`, { method: 'PUT', headers: { 'if-match': JSON.stringify(ifMatch) }, body: JSON.stringify(m) });
      },
      (s, saved) => (saved?.id === m.id && s.methods.find((x) => x.id === m.id) === m ? { ...s, methods: upsertById(s.methods, saved) } : s),
    );
  }

  /**
   * 删除支付方式：订阅、阶段、单笔扣款、拆分来源与默认支付方式里的引用由服务端在同一事务里处理（与 MCP 删卡同一套 deleteMethodData）。
   * into 为另一张卡的 id 时迁过去，null 清空引用；有引用时必须二选一，否则服务端拒绝。
   */
  async function deleteMethod(id: string, into?: string | null) {
    let migrated: PaymentMethod[] = [];
    const query = into ? `?into=${encodeURIComponent(into)}` : into === null ? '?clear=1' : '';
    await write(
      (s) => {
        const d = deleteMethodData(s, id, into);
        migrated = d.methods;
        return withSubs(
          { ...s, methods: s.methods.filter((x) => x.id !== id).map((m) => d.methods.find((x) => x.id === m.id) ?? m), settings: d.settings },
          d.subscriptions,
        );
      },
      () => api<{ subscriptions: Subscription[]; methods: PaymentMethod[] }>(`/api/methods/${id}${query}`, { method: 'DELETE' }),
      (s, r) =>
        withSubs(
          { ...s, methods: s.methods.map((m) => (migrated.includes(m) || m.fallbackMethodId === id ? (r.methods?.find((x) => x.id === m.id) ?? m) : m)) },
          r.subscriptions,
        ),
    );
  }

  /** 保存一个人：称呼、联系方式同步到所有引用他的成员、代付上（本地先同步，服务端再同步一遍并返回结果） */
  async function savePerson(p: Person) {
    const r = await write(
      (s) => withSubs({ ...s, people: upsertById(s.people ?? [], p) }, syncPerson(s.subscriptions, p)),
      () => api<{ person: Person; subscriptions: Subscription[] }>(`/api/people/${p.id}`, { method: 'PUT', body: JSON.stringify(p) }),
      (s, r) => withSubs({ ...s, people: upsertById(s.people ?? [], r.person) }, r.subscriptions),
    );
    return r.person;
  }

  /** 删除一个人：只能删没有被任何合租、代付引用的（服务端会再检查一次） */
  function deletePerson(id: string) {
    return write(
      (s) => ({ ...s, people: (s.people ?? []).filter((x) => x.id !== id) }),
      () => api(`/api/people/${id}`, { method: 'DELETE' }),
    );
  }

  /** 把 from 合并到 into：引用全部改指向 into，from 从名册里去掉 */
  async function mergePerson(from: string, into: string) {
    await write(
      (s) => {
        const m = mergePeople(s.people ?? [], s.subscriptions, from, into);
        return withSubs({ ...s, people: m.people }, m.subs);
      },
      () => api<{ people: Person[]; subscriptions: Subscription[] }>(`/api/people/${from}/merge`, { method: 'POST', body: JSON.stringify({ into }) }),
      (s, r) => withSubs({ ...s, people: r.people }, r.subscriptions),
    );
  }

  function saveSettings(patch: Partial<Settings>) {
    return write(
      (s) => ({ ...s, settings: { ...s.settings, ...patch } }),
      // 只发这次改动的字段，服务端按字段合并：不拿本地旧快照盖掉别处（同步、另一个标签页）刚改的其他设置。
      // 清空的字段（undefined）以 null 传给服务端，否则 JSON 会丢掉这个键，旧值留在库里
      () =>
        api<Settings>('/api/settings', {
          method: 'PUT',
          body: JSON.stringify(Object.fromEntries(Object.entries(patch).map(([k, v]) => [k, v === undefined ? null : v]))),
        }),
      (s, settings) => ({ ...s, settings }),
    );
  }

  function saveImplicitSettings(patch: { languageSeen?: string; siteUrl?: string }) {
    return write(
      (s) => ({ ...s, settings: { ...s.settings, ...patch } }),
      () => api<Settings>('/api/settings', { method: 'PUT', body: JSON.stringify({ ...patch, _implicit: true }) }),
      (s, settings) => ({ ...s, settings }),
    );
  }

  /**
   * 保存分类表（顺序即显示顺序）。renames 是旧名 → 新名：改名、删除分类时把订阅移过去，服务端一次改写所有相关订阅。
   * 返回改动了几个订阅。
   */
  async function saveCategories(categories: Category[], renames: Record<string, string> = {}) {
    const r = await write(
      (s) => withSubs({ ...s, settings: { ...s.settings, categories } }, renameInSubs(s.subscriptions, renames)),
      () => api<{ settings: Settings; subscriptions: Subscription[] }>('/api/categories', { method: 'PUT', body: JSON.stringify({ categories, renames }) }),
      (s, r) => withSubs({ ...s, settings: r.settings }, r.subscriptions),
    );
    // 订阅页存的分类筛选跟着改名走，不因改名退回「全部」
    const saved = getState().prefs?.['list-cat'];
    if (saved && Object.hasOwn(renames, saved) && renames[saved] !== saved) writePref('list-cat', renames[saved]);
    return r.subscriptions.length;
  }

  async function rotateIcs() {
    const settings = await api<Settings>('/api/ics/rotate', { method: 'POST' });
    patchState((s) => ({ ...s, settings }));
  }

  async function importData(body: { subscriptions: Subscription[]; methods: PaymentMethod[]; mode: 'merge' | 'replace' }) {
    const state = await api<unknown>('/api/import', { method: 'POST', body: JSON.stringify(body) });
    if (!isLedger(state)) throw new Error(t('ui.error.requestFailed', { status: 200 }));
    replaceSyncedState(state);
  }

  async function refreshFx() {
    const fx = await api<AppState['fx']>('/api/fx/refresh', { method: 'POST' });
    if (fx && typeof fx.fetchedAt === 'string' && fx.rates && typeof fx.rates === 'object') {
      patchState((s) => (isOlderFx(s.fx, fx) ? s : { ...s, fx }));
    }
  }

  return {
    saveSub,
    saveSubsBatch,
    deleteSub,
    reorderMethods,
    saveMethod,
    topUpMethod,
    calibrateMethod,
    deleteMethod,
    savePerson,
    deletePerson,
    mergePerson,
    saveSettings,
    saveImplicitSettings,
    saveCategories,
    rotateIcs,
    importData,
    refreshFx,
  };
}
