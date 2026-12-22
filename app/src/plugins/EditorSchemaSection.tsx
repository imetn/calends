// 编辑页的插件分区：插件只声明 JSON Schema，表单由宿主用原生控件画（文字框、NumInput、Toggle、Picker、DatePicker），
// 不执行插件代码。没有已启用插件声明分区时返回 null，编辑页零变化，保存的请求体也与原来一样。
import { useEffect, useState, type ReactNode } from 'react';
import { t } from '../../../shared/i18n.ts';
import type { JsonSchema, PluginEditorSection } from '../../../shared/plugin-contract.ts';
import { DatePicker } from '../components/DatePicker.tsx';
import { NumInput, Toggle } from '../components/inputs.tsx';
import { Picker } from '../components/Picker.tsx';
import { Cell, Group } from '../components/ui.tsx';
import { base } from '../base.ts';
import { editorSections, type ClientPlugin, type usePlugins } from './runtime.ts';
import './plugins.css';

export interface EntityFieldError {
  pluginId: string;
  section?: string;
  path: string;
  code: string;
}

/** 每个插件一条：读到的版本（行级乐观锁）与各分区的值 */
export type PluginEntityDraft = Record<string, { version: number; data: Record<string, Record<string, unknown>> }>;

/** 只挑出改过的分区，带上读到的行版本 */
export function entityPayload(draft: PluginEntityDraft, touched: Record<string, string[]>): PluginEntityDraft {
  return Object.fromEntries(
    Object.entries(touched)
      .filter(([id]) => draft[id])
      .map(([id, sections]) => [id, { version: draft[id].version, data: Object.fromEntries(sections.map((s) => [s, draft[id].data[s]])) }]),
  );
}

/**
 * 编辑页插件数据的状态：有分区时才读取已有数据；只提交改过的分区，其余由服务端原样保留（没改过时请求体与原来完全相同）。
 * 读取失败的插件不提交，免得用空白覆盖别处的数据。
 */
export function usePluginEntities(snap: ReturnType<typeof usePlugins>, subId: string, isNew: boolean) {
  const sections = editorSections(snap);
  const active = sections.length > 0;
  const [draft, setDraft] = useState<PluginEntityDraft | null>(isNew ? {} : null);
  /** 改过的分区：插件 ID → 分区 ID */
  const [touched, setTouched] = useState<Record<string, string[]>>({});
  const [errors, setErrors] = useState<EntityFieldError[]>([]);
  useEffect(() => {
    if (!active || isNew) return;
    let dead = false;
    fetch(base(`/api/plugins/entity/subscription/${encodeURIComponent(subId)}`), { credentials: 'same-origin' })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((raw: unknown) => {
        const b = raw as { entities?: Record<string, { version: number; data: Record<string, Record<string, unknown>> }> };
        if (!dead) setDraft(Object.fromEntries(Object.entries(b.entities ?? {}).map(([k, v]) => [k, { version: v.version, data: v.data ?? {} }])));
      })
      .catch(() => {
        /* 读不到：不显示也不提交，订阅照常保存 */
      });
    return () => {
      dead = true;
    };
  }, [active, isNew, subId]);
  const set = (pluginId: string, section: string, value: Record<string, unknown>) => {
    setDraft((d) => {
      const cur = d?.[pluginId] ?? { version: 0, data: {} };
      return { ...d, [pluginId]: { version: cur.version, data: { ...cur.data, [section]: value } } };
    });
    setTouched((s) => (s[pluginId]?.includes(section) ? s : { ...s, [pluginId]: [...(s[pluginId] ?? []), section] }));
    setErrors((e) => e.filter((x) => x.pluginId !== pluginId || x.section !== section));
  };
  /** 保存请求里要带的 pluginEntities；没有改动时为 undefined */
  const payload = (): Record<string, { version: number; data: Record<string, unknown> }> | undefined => {
    if (!active || !draft) return undefined;
    const out = entityPayload(draft, touched);
    return Object.keys(out).length ? out : undefined;
  };
  return { sections, ready: !!draft, draft, set, payload, errors, setErrors };
}

const fieldError = (errors: EntityFieldError[], pluginId: string, section: string, key: string) =>
  errors.find(
    (e) => e.pluginId === pluginId && e.section === section && (e.path === `$.${key}` || e.path.startsWith(`$.${key}.`) || e.path.startsWith(`$.${key}[`)),
  );

export function SchemaField({
  k,
  schema,
  value,
  onChange,
  error,
}: {
  k: string;
  schema: JsonSchema;
  value: unknown;
  onChange: (v: unknown) => void;
  error?: EntityFieldError;
}) {
  const label = schema.title ?? k;
  const type = schema.format === 'date' ? 'date' : schema.type;
  let control: ReactNode = null;
  if (schema.enum) {
    const options = schema.enum.map((x) => ({ value: String(x), label: String(x) }));
    control = (
      <Picker
        value={value === undefined ? '' : String(value)}
        options={[{ value: '', label: t('plugins.field.none') }, ...options]}
        ariaLabel={label}
        onChange={(v) => onChange(v === '' ? undefined : schema.enum!.find((x) => String(x) === v))}
      />
    );
  } else if (type === 'boolean') control = <Toggle label={label} checked={value === true} onChange={(v) => onChange(v)} />;
  else if (type === 'number' || type === 'integer')
    control = (
      <NumInput
        className="num"
        aria-label={label}
        placeholder={schema.default !== undefined ? String(schema.default) : t('plugins.config.enterValue')}
        value={typeof value === 'number' ? value : undefined}
        onValue={(n) => onChange(type === 'integer' && n !== undefined ? Math.round(n) : n)}
      />
    );
  else if (type === 'date')
    control = <DatePicker value={typeof value === 'string' ? value : undefined} clearable ariaLabel={label} onChange={(v) => onChange(v)} />;
  else if (type === 'string' || type === undefined)
    control = (
      <input
        type="text"
        aria-label={label}
        placeholder={schema.default !== undefined ? String(schema.default) : t('plugins.config.enterValue')}
        value={typeof value === 'string' ? value : ''}
        maxLength={schema.maxLength}
        autoComplete="off"
        onChange={(e) => onChange(e.target.value === '' ? undefined : e.target.value)}
      />
    );
  // 嵌套对象与数组不在原生表单里编辑：原值原样保留
  if (!control) return null;
  return (
    <Cell label={label} sub={error ? <span className="plg-field-error">{t('plugins.field.invalid')}</span> : undefined}>
      {control}
    </Cell>
  );
}

function SectionGroup({
  plugin,
  section,
  value,
  onChange,
  errors,
}: {
  plugin: ClientPlugin;
  section: PluginEditorSection;
  value: Record<string, unknown>;
  onChange: (v: Record<string, unknown>) => void;
  errors: EntityFieldError[];
}) {
  const props = Object.entries(section.schema.properties ?? {});
  if (!props.length) return null;
  return (
    <Group title={section.title} action={<span className="plg-src">{plugin.manifest.name}</span>}>
      {props.map(([k, s]) => (
        <SchemaField
          key={k}
          k={k}
          schema={s}
          value={value[k]}
          error={fieldError(errors, plugin.id, section.id, k)}
          onChange={(v) => {
            const next = { ...value };
            if (v === undefined) delete next[k];
            else next[k] = v;
            onChange(next);
          }}
        />
      ))}
    </Group>
  );
}

/** 编辑页里所有插件分区；没有分区或数据还没读到时返回 null */
export function EditorSchemaSection({ ctx }: { ctx: ReturnType<typeof usePluginEntities> }) {
  if (!ctx.sections.length || !ctx.ready) return null;
  return (
    <div className="ed plg-ed">
      {ctx.sections.map(({ plugin, section }) => (
        <SectionGroup
          key={`${plugin.id}:${section.id}`}
          plugin={plugin}
          section={section}
          value={ctx.draft?.[plugin.id]?.data?.[section.id] ?? {}}
          errors={ctx.errors}
          onChange={(v) => ctx.set(plugin.id, section.id, v)}
        />
      ))}
    </div>
  );
}
