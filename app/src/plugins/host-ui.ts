// 插件请求的宿主界面：全应用唯一的一张确认卡 / 附件卡，和插件打开的弹窗栈。纯状态，不碰 DOM。
import type { AttachTarget } from './AttachReceiptSheet.tsx';
import type { ProposalView } from './ProposalSheet.tsx';

export type HostCard =
  | { kind: 'proposal'; view: ProposalView; confirm: () => void; cancel: () => void }
  /** start：用户点了确认、开始上传；之后中止不再撤卡 */
  | { kind: 'attach'; pluginName: string; targets: AttachTarget[]; start: () => void; done: (attached: number) => void };

export type OpenResult = { status: 'closed'; value: unknown } | { status: 'cancelled' } | { status: 'aborted'; reason: string };

export type HostLayer = { key: number } & (
  | { kind: 'plugin'; pluginId: string; surfaceId: string; params: Record<string, unknown>; settle: (result: OpenResult) => void }
  | { kind: 'subscription'; subscriptionId: string; settle: (result: OpenResult) => void }
  | { kind: 'member'; subscriptionId: string; memberId: string; receiptId?: string; settle: (result: OpenResult) => void }
);
export type NewLayer = HostLayer extends infer L ? (L extends HostLayer ? Omit<L, 'key'> : never) : never;

/** 插件弹窗至多叠几层（确认卡、附件卡不计） */
export const MAX_PLUGIN_SHEETS = 2;

export interface HostUi {
  card: HostCard | null;
  layers: readonly HostLayer[];
}

let ui: HostUi = { card: null, layers: [] };
let reserved = false;
let seq = 0;
const listeners = new Set<() => void>();
const set = (next: Partial<HostUi>) => {
  ui = { ...ui, ...next };
  for (const l of listeners) l();
};

export const hostUi = () => ui;
export function subscribeHostUi(l: () => void): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

/** 确认卡或附件卡正在进行（含提案还在创建中）：其他插件请求、快捷键、新弹窗一律冻结 */
export const cardBusy = () => reserved;

/** 占住唯一的卡位；已被占时返回 undefined。返回的函数撤卡并让位 */
export function reserveCard(): { show: (card: HostCard) => void; release: () => void } | undefined {
  if (reserved) return undefined;
  reserved = true;
  let live = true;
  return {
    show: (card) => {
      if (live) set({ card });
    },
    release: () => {
      if (!live) return;
      live = false;
      reserved = false;
      set({ card: null });
    },
  };
}

export function openLayer(layer: NewLayer): HostLayer {
  const full = { ...layer, key: ++seq } as HostLayer;
  set({ layers: [...ui.layers, full] });
  return full;
}

/** 关掉一层并结算打开它的那次调用；已经关过的什么都不做 */
export function closeLayer(key: number, result: OpenResult): void {
  const hit = ui.layers.find((x) => x.key === key);
  if (!hit) return;
  set({ layers: ui.layers.filter((x) => x !== hit) });
  hit.settle(result);
}

export const pluginSheetCount = () => ui.layers.filter((x) => x.kind === 'plugin').length;

/** 插件停用、撤销、升级、登出：撤下它的弹窗。不给 ID 时全部撤下 */
export function closePluginLayers(pluginId: string | undefined, reason: string): void {
  // 遍历开头那份：closeLayer 每次换一个新数组
  for (const layer of ui.layers) {
    if (pluginId === undefined || (layer.kind === 'plugin' && layer.pluginId === pluginId)) closeLayer(layer.key, { status: 'aborted', reason });
  }
}

// ---------- 动作带给整页的参数 ----------

const pageParams = new Map<string, { params: Record<string, unknown>; seq: number }>();
export function setPageParams(path: string, params: Record<string, unknown>): void {
  pageParams.set(path, { params, seq: ++seq });
  set({});
}
export const pageParamsOf = (path: string) => pageParams.get(path);
export const clearPageParams = (path: string) => void pageParams.delete(path);
