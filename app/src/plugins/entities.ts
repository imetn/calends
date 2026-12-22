// 插件界面里一切实体（插槽参数、图标、人名、选择器、时间线）的唯一出口：只解析得到该插件当前投影里的对象。
import { addDays } from '../../../shared/billing.ts';
import { ownerSegments } from '../../../shared/carpool-timeline.ts';
import { chargeBaseOrNaN } from '../../../shared/fx.ts';
import { convertedTotal, sumTotals, type FxTotal } from '../../../shared/fx-total.ts';
import { effectiveDataScopes } from '../../../shared/plugin-contract.ts';
import { maskForPlugin, PLUGIN_CHARGE_WINDOW_DAYS } from '../../../shared/plugin-mask.ts';
import type { AppState, Person, Subscription } from '../../../shared/types.ts';

export type EntityKind = 'subscription' | 'person';
/** 只带名称与头像要用到的字段，联系方式与备注不出这个模块 */
export type SubscriptionEntity = Pick<Subscription, 'id' | 'name' | 'icon' | 'url' | 'category'>;
export type PersonEntity = Pick<Person, 'id' | 'name' | 'color' | 'avatar'>;
type Entity<K extends EntityKind> = K extends 'subscription' ? SubscriptionEntity : PersonEntity;

export interface AutoSegment {
  from: string;
  until: string;
  /** 这一期完整的起止日（from/until 已裁到时间窗） */
  fullFrom: string;
  fullUntil: string;
  kind: 'owner' | 'future';
  /** 本位币实付；缺汇率时为 NaN */
  amount: number;
}

export interface EntityResolver {
  baseCurrency: string;
  /** 月历的周起始日跟随账本设置 */
  weekStart: 0 | 1;
  resolve<K extends EntityKind>(kind: K, id: string): Entity<K> | undefined;
  list<K extends EntityKind>(kind: K): Entity<K>[];
  /** 订阅扣款分段；未授权扣款数据或订阅在投影外时没有 */
  charges(id: string, win: { start: string; end: string }): AutoSegment[] | undefined;
  total(parts: readonly { value: number | null; currency: string }[]): FxTotal;
}

export function resolveEntity<K extends EntityKind>(entities: EntityResolver, kind: K, id: string | undefined): Entity<K> | undefined {
  return id === undefined ? undefined : entities.resolve(kind, id);
}

export function pluginEntities(state: AppState, grants: readonly string[], today: string): EntityResolver {
  const seen = maskForPlugin(state, [...grants], 'app', { today });
  const subIds = new Set([
    ...(seen.subscriptions ?? []).map((s) => s.id),
    ...[...(seen.charges ?? []), ...(seen.shareCollections ?? [])].map((x) => x.subscriptionId),
  ]);
  const personIds = new Set((seen.people ?? []).map((p) => p.id));
  const subs = new Map(
    state.subscriptions
      .filter((s) => !s.proxy && subIds.has(s.id))
      .map((s) => [s.id, { id: s.id, name: s.name, icon: s.icon, url: s.url, category: s.category }]),
  );
  const people = new Map(
    (state.people ?? []).filter((p) => personIds.has(p.id)).map((p) => [p.id, { id: p.id, name: p.name, color: p.color, avatar: p.avatar }]),
  );
  const charged = effectiveDataScopes(grants, 'app').includes('subscriptions:charges');
  const pick = <K extends EntityKind>(kind: K) => (kind === 'subscription' ? subs : people) as unknown as Map<string, Entity<K>>;
  return {
    baseCurrency: state.settings.baseCurrency,
    weekStart: state.settings.weekStart ?? 1,
    resolve: (kind, id) => pick(kind).get(id),
    list: (kind) => [...pick(kind).values()],
    charges(id, win) {
      const sub = charged && subs.has(id) ? state.subscriptions.find((s) => s.id === id) : undefined;
      if (!sub) return undefined;
      // 与扣款投影同一个三年窗口
      const first = addDays(today, -PLUGIN_CHARGE_WINDOW_DAYS);
      const last = addDays(today, PLUGIN_CHARGE_WINDOW_DAYS);
      const start = win.start > first ? win.start : first;
      const end = win.end < last ? win.end : last;
      if (end < start) return [];
      return ownerSegments(state.subscriptions, sub, today, { start, end }).map((g) => ({
        from: g.start,
        until: g.end,
        fullFrom: g.from,
        fullUntil: g.until,
        kind: g.kind,
        amount: chargeBaseOrNaN(state, g.c),
      }));
    },
    total: (parts) =>
      sumTotals(
        parts.map((p) => (p.value === null ? { value: 0, incomplete: true, unconverted: {}, known: false } : convertedTotal(state, p.value, p.currency))),
      ),
  };
}
