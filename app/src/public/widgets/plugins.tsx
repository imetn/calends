// 公开页的插件卡片：只渲染服务端按 4 个哈希复核过的静态快照，访客浏览器不执行任何插件代码，也不读插件资源。
// 没有快照时什么都不渲染；读取失败（旧服务器、未开公开页）同样当作没有。
import { useEffect, useState } from 'react';
import { money } from '../../../../shared/format.ts';
import { intlLocale, t } from '../../../../shared/i18n.ts';
import type { CardSpec, ThemeVariant } from '../../../../shared/plugin-contract.ts';
import { base } from '../../base.ts';
import { themeCss } from '../../plugins/runtime.ts';
import { Badge } from '@/public/components/ui/badge';
import { Card, CardAction, CardContent, CardHeader, CardTitle } from '@/public/components/ui/card';

interface PublicPlugins {
  cards: Array<{ pluginId: string; cardId: string; spec: CardSpec }>;
  theme?: { light?: ThemeVariant; dark?: ThemeVariant };
}

const fmt = (n: number, unit?: string) =>
  unit && /^[A-Z]{3}$/.test(unit) ? money(n, unit) : `${new Intl.NumberFormat(intlLocale(), { maximumFractionDigits: 2 }).format(n)}${unit ? ` ${unit}` : ''}`;

function Rows({ rows, unit }: { rows: Array<{ label: string; value: string | number; note?: string }>; unit?: string }) {
  return (
    <div className="flex flex-col gap-2">
      {rows.map((r, i) => (
        <div key={i} className="flex items-baseline justify-between gap-3">
          <span className="min-w-0 truncate">
            {r.label}
            {r.note && <span className="ml-2 text-xs text-muted-foreground">{r.note}</span>}
          </span>
          <span className="tnum shrink-0">{typeof r.value === 'number' ? fmt(r.value, unit) : r.value}</span>
        </div>
      ))}
    </div>
  );
}

function Body({ spec }: { spec: CardSpec }) {
  switch (spec.template) {
    case 'number':
      return (
        <div className="flex items-baseline gap-2">
          <span className="tnum text-3xl font-semibold tracking-tight">{fmt(spec.value, spec.unit)}</span>
          {spec.delta !== undefined && (
            <span className="tnum text-sm text-muted-foreground">
              {spec.delta > 0 ? '+' : ''}
              {fmt(spec.delta, spec.unit)}
            </span>
          )}
        </div>
      );
    case 'trend': {
      const last = spec.points[spec.points.length - 1];
      return last ? <span className="tnum text-3xl font-semibold tracking-tight">{fmt(last.y, spec.unit)}</span> : null;
    }
    case 'compare':
      return <Rows rows={spec.items.map((x) => ({ label: x.label, value: x.value }))} unit={spec.unit} />;
    case 'share':
      return <Rows rows={spec.parts.map((x) => ({ label: x.label, value: x.value }))} unit={spec.unit} />;
    case 'rows':
      return <Rows rows={spec.rows} unit={spec.unit} />;
  }
}

const STYLE_ID = 'calends-plugin-theme';

/** 公开页插件卡片与公开主题；不写本机存储 */
export function PublicPluginCards() {
  const [data, setData] = useState<PublicPlugins | null>(null);
  useEffect(() => {
    let dead = false;
    fetch(base('/api/plugins/public'), { credentials: 'omit', headers: { accept: 'application/json' } })
      .then((r) => (r.ok ? r.json() : null))
      .then((b: unknown) => {
        const v = b as PublicPlugins | null;
        if (dead || !v || !Array.isArray(v.cards)) return;
        if (v.theme && (v.theme.light || v.theme.dark)) {
          const el = document.getElementById(STYLE_ID) ?? Object.assign(document.createElement('style'), { id: STYLE_ID });
          el.textContent = themeCss(v.theme.light, v.theme.dark);
          document.head.appendChild(el);
        }
        if (v.cards.length) setData(v);
      })
      .catch(() => undefined);
    return () => {
      dead = true;
    };
  }, []);
  if (!data?.cards.length) return null;
  return (
    <div className="mt-4 grid gap-4 md:grid-cols-2">
      {data.cards.map((c) => (
        <Card key={`${c.pluginId}:${c.cardId}`} className="sm:[--card-spacing:--spacing(6)]">
          <CardHeader>
            <CardTitle>{c.spec.title}</CardTitle>
            {c.spec.source && (
              <CardAction>
                <Badge variant="outline" title={t('plugins.card.source', { name: c.spec.source.pluginName })}>
                  {c.spec.title.trim().toLowerCase() === c.spec.source.pluginName.trim().toLowerCase() ? t('plugins.card.badge') : c.spec.source.pluginName}
                </Badge>
              </CardAction>
            )}
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            <Body spec={c.spec} />
            {c.spec.note && <p className="text-xs text-muted-foreground">{c.spec.note}</p>}
          </CardContent>
        </Card>
      ))}
    </div>
  );
}
