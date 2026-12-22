// 插槽 when.refs 的浏览器缓存：按插件批量查一次「哪些订阅与人员被记录引用」，数据一变就重查，与插槽是否挂着无关。
// 不碰 DOM、网络实现由调用方给，命中前不启动任何 Worker。

export type RefKind = 'subscriptions' | 'people';
export interface RefAnswer {
  rev: number;
  refs: Record<string, Record<RefKind, string[]>>;
}
export type RefFetch = (pluginId: string, collections: string[]) => Promise<RefAnswer>;

interface Entry {
  /** 插件指纹与要查的集合；变了旧结果作废 */
  key: string;
  collections: string[];
  answer?: RefAnswer;
  stale: boolean;
  pending?: boolean;
  /** 在途时又变了数据：结果回来后再查一次 */
  dirty?: boolean;
}

export function createRefCache(fetcher: RefFetch) {
  const entries = new Map<string, Entry>();
  const listeners = new Set<() => void>();
  let version = 0;
  const changed = () => {
    version++;
    for (const fn of listeners) fn();
  };

  async function load(pluginId: string, entry: Entry): Promise<void> {
    entry.pending = true;
    entry.dirty = false;
    let answer: RefAnswer | undefined;
    try {
      answer = await fetcher(pluginId, entry.collections);
    } catch (e) {
      // 停用、撤销、卸载：按没有命中处理；网络抖动保留上一次的结果，下次变化再查
      const status = (e as { status?: number }).status;
      if (status === 403 || status === 404) answer = { rev: -1, refs: {} };
    }
    entry.pending = false;
    if (entries.get(pluginId) !== entry) return;
    if (entry.dirty) return load(pluginId, entry);
    if (!answer) return;
    entry.stale = false;
    const same = entry.answer && JSON.stringify(entry.answer) === JSON.stringify(answer);
    entry.answer = answer;
    if (!same) changed();
  }

  return {
    subscribe(fn: () => void) {
      listeners.add(fn);
      return () => void listeners.delete(fn);
    },
    version: () => version,
    /** 需要时发起查询；结果经 subscribe 通知 */
    request(pluginId: string, print: string, collections: string[]): void {
      const key = `${print} ${collections.join(',')}`;
      let entry = entries.get(pluginId);
      if (!entry || entry.key !== key) {
        entry = { key, collections, stale: true };
        entries.set(pluginId, entry);
      }
      if (entry.stale && !entry.pending) void load(pluginId, entry);
    },
    /** 旧结果保留到新结果回来，插槽不闪 */
    has(pluginId: string, collection: string, kind: RefKind, id: string): boolean {
      return !!entries.get(pluginId)?.answer?.refs[collection]?.[kind].includes(id);
    },
    /** 不给插件 ID 时全部作废。查过的都重查，包括当前没有插槽挂着的 */
    invalidate(pluginId?: string): void {
      for (const [id, entry] of entries) {
        if (pluginId !== undefined && id !== pluginId) continue;
        entry.stale = true;
        if (entry.pending) entry.dirty = true;
        else void load(id, entry);
      }
    },
    clear(): void {
      entries.clear();
      changed();
    },
  };
}
