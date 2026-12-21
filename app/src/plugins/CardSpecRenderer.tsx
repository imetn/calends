// 插件卡片的宿主原生渲染：插件只给出 CardSpec 数据，像素全部由 Calends 自己的卡片语法画出（money() 金额、设计令牌配色、
// data-copy-card 可复制成图片），右上角固定带插件来源角标，防止冒充官方指标。每个插件一个错误边界，单个插件出错只影响它自己。
// 没有任何插件卡片时 PluginSlot 返回 null：页面上不多一个节点。
import { Component, useEffect, useState, type ReactNode } from 'react';
import { money } from '../../../shared/format.ts';
import { intlLocale, t } from '../../../shared/i18n.ts';
import type { CardSpec, PluginCardDecl } from '../../../shared/plugin-contract.ts';
import type { AppState } from '../../../shared/types.ts';
import { CardTitle } from '../components/ui.tsx';
import { cardsFor, usePlugins, type ClientPlugin, type SlotName } from './runtime.ts';
import { PluginRunError, publishPublicSnapshot, runCard } from './sandbox.ts';
import './plugins.css';

const isCurrency = (u?: string): u is string => !!u && /^[A-Z]{3}$/.test(u);

/** 数值：单位是币种代码时按该币种的小数位与格式，其余按当前语言的数字格式加单位 */
export function formatValue(n: number, unit?: string): string {
  if (isCurrency(unit)) return money(n, unit);
  const s = new Intl.NumberFormat(intlLocale(), { maximumFractionDigits: 2 }).format(n);
  return unit ? `${s} ${unit}` : s;
}

const SHARE_COLORS = ['var(--c1)', 'var(--c2)', 'var(--c3)', 'var(--c4)', 'var(--c5)', 'var(--c6)', 'var(--c7)', 'var(--c8)', 'var(--c9)', 'var(--c10)'];

function Trend({ points }: { points: Array<{ x: string; y: number }> }) {
  if (points.length < 2) return null;
  const ys = points.map((p) => p.y);
  const lo = Math.min(...ys);
  const hi = Math.max(...ys);
  const span = hi - lo || 1;
  const d = points.map((p, i) => `${((i / (points.length - 1)) * 100).toFixed(2)},${(36 - ((p.y - lo) / span) * 32 - 2).toFixed(2)}`).join(' ');
  return (
    <svg className="plg-trend" viewBox="0 0 100 36" preserveAspectRatio="none" aria-hidden="true">
      <polyline
        points={d}
        fill="none"
        stroke="var(--accent)"
        strokeWidth="1.6"
        vectorEffect="non-scaling-stroke"
        strokeLinejoin="round"
        strokeLinecap="round"
      />
    </svg>
  );
}

function Body({ spec }: { spec: CardSpec }) {
  switch (spec.template) {
    case 'number':
      return (
        <div className="plg-number">
          <b className="num">{formatValue(spec.value, spec.unit)}</b>
          {spec.delta !== undefined && (
            <small className={spec.delta > 0 ? 'plg-up' : spec.delta < 0 ? 'plg-down' : ''}>
              {spec.delta > 0 ? '+' : ''}
              {formatValue(spec.delta, spec.unit)}
            </small>
          )}
        </div>
      );
    case 'trend': {
      const last = spec.points[spec.points.length - 1];
      return (
        <div className="plg-trend-wrap">
          {last && <b className="num">{formatValue(last.y, spec.unit)}</b>}
          <Trend points={spec.points} />
        </div>
      );
    }
    case 'compare': {
      const max = Math.max(...spec.items.map((x) => Math.abs(x.value)), 0) || 1;
      return (
        <div className="plg-list">
          {spec.items.map((x, i) => (
            <div key={i} className="plg-bar-row">
              <span className="plg-label">{x.label}</span>
              <span className="plg-bar">
                <i style={{ width: `${(Math.abs(x.value) / max) * 100}%` }} />
              </span>
              <span className="num">{formatValue(x.value, spec.unit)}</span>
            </div>
          ))}
        </div>
      );
    }
    case 'share': {
      const total = spec.parts.reduce((a, x) => a + Math.max(0, x.value), 0) || 1;
      return (
        <div className="plg-share">
          <div className="plg-stack">
            {spec.parts.map((x, i) => (
              <i key={i} style={{ width: `${(Math.max(0, x.value) / total) * 100}%`, background: SHARE_COLORS[i % SHARE_COLORS.length] }} />
            ))}
          </div>
          <div className="plg-list">
            {spec.parts.map((x, i) => (
              <div key={i} className="plg-row">
                <span className="plg-label">
                  <i className="plg-dot" style={{ background: SHARE_COLORS[i % SHARE_COLORS.length] }} />
                  {x.label}
                </span>
                <span className="num">{formatValue(x.value, spec.unit)}</span>
              </div>
            ))}
          </div>
        </div>
      );
    }
    case 'rows':
      return (
        <div className="plg-list">
          {spec.rows.map((r, i) => (
            <div key={i} className="plg-row">
              <span className="plg-label">
                {r.label}
                {r.note && <small>{r.note}</small>}
              </span>
              <span className="num">{typeof r.value === 'number' ? formatValue(r.value, spec.unit) : r.value}</span>
            </div>
          ))}
        </div>
      );
  }
}

/** 一张已算好的卡片：公开页的静态快照与应用内的沙箱结果共用 */
export function CardView({ spec, fallbackTitle, unsupported }: { spec: CardSpec | null; fallbackTitle?: string; unsupported?: boolean }) {
  const title = spec?.title ?? fallbackTitle ?? '';
  const sameName = !!spec?.source && title.trim().toLowerCase() === spec.source.pluginName.trim().toLowerCase();
  return (
    <section className="card copy-card plg-card" data-copy-card>
      <div className="card-h">
        <CardTitle>{title}</CardTitle>
        {spec?.source && (
          <span className="plg-src" title={t('plugins.card.source', { name: spec.source.pluginName })}>
            {sameName ? t('plugins.card.badge') : spec.source.pluginName}
          </span>
        )}
      </div>
      {spec ? <Body spec={spec} /> : <p className="plg-muted">{t(unsupported ? 'plugins.card.unsupported' : 'plugins.card.failed')}</p>}
      {spec?.note && <p className="plg-note">{spec.note}</p>}
    </section>
  );
}

class PluginBoundary extends Component<{ children: ReactNode; title: string }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? <CardView spec={null} fallbackTitle={this.props.title} /> : this.props.children;
  }
}

/** 应用内一张插件卡片：数据或插件版本变了才重算；算不出来时只在这张卡里显示失败 */
function PluginCard({
  plugin,
  card,
  state,
  today,
  subscriptionId,
}: {
  plugin: ClientPlugin;
  card: PluginCardDecl;
  state: AppState;
  today: string;
  subscriptionId?: string;
}) {
  const [spec, setSpec] = useState<CardSpec | null | undefined>(undefined);
  const [unsupported, setUnsupported] = useState(false);
  useEffect(() => {
    let dead = false;
    runCard(plugin, card, state, { today, subscriptionId }).then(
      (s) => {
        if (dead) return;
        setUnsupported(false);
        setSpec(s);
      },
      // 浏览器连隔离 Worker 都起不来时明确说明，插件代码绝不退回主线程执行
      (e: unknown) => {
        if (dead) return;
        setUnsupported(e instanceof PluginRunError && e.code === 'worker-unavailable');
        setSpec(null);
      },
    );
    return () => {
      dead = true;
    };
  }, [plugin, card, state, today, subscriptionId]);
  // 计算中先不占位：卡片算好再出现，不画骨架闪一下
  if (spec === undefined) return null;
  return <CardView spec={spec} fallbackTitle={card.title} unsupported={unsupported} />;
}

/**
 * 插件插槽：overview.card / report.card / detail.section。没有已启用插件声明这个插槽时返回 null，页面零变化。
 */
export function PluginSlot({ slot, state, today, subscriptionId }: { slot: SlotName; state: AppState; today: string; subscriptionId?: string }) {
  const snap = usePlugins();
  const list = cardsFor(snap, slot);
  if (!list.length) return null;
  return (
    <div className={slot === 'detail.section' ? 'stack plg-slot' : 'grid g-2 plg-slot'}>
      {list.map(({ plugin, card }) => (
        <PluginBoundary key={`${plugin.id}:${card.id}`} title={card.title}>
          <PluginCard plugin={plugin} card={card} state={state} today={today} subscriptionId={subscriptionId} />
        </PluginBoundary>
      ))}
    </div>
  );
}

/**
 * 公开页快照：主人打开应用时，在主人自己的沙箱里按公开口径（maskForPublic 之后的数据）算好公开卡片，交给服务端绑定
 * 账本版本、公开脱敏、公开页配置与日期。访客只读这份快照。没开公开页或没有公开卡片时什么都不做。
 */
export function PublicSnapshotPublisher({ state, today }: { state: AppState; today: string }) {
  const snap = usePlugins();
  const list =
    state.settings.publicView && !state.readonly
      ? cardsFor(snap, 'public.widget').filter(({ plugin }) => plugin.manifest.capabilities.contexts.includes('public'))
      : [];
  const key = list.length ? `${state.rev}:${today}:${snap.rev}` : '';
  useEffect(() => {
    if (!key) return;
    // 连续编辑时等停下来再算，一次编辑只发一轮
    const timer = setTimeout(() => {
      for (const { plugin, card } of list) void publishPublicSnapshot(plugin, card, state, today).catch(() => undefined);
    }, 3000);
    return () => clearTimeout(timer);
    // 只按 key 触发：同一版本的账本不重复发布
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return null;
}
