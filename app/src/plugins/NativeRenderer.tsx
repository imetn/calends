// 插件界面的原生渲染器：节点表里的每种节点直接交给宿主现有组件画，插件文字只进文本节点。
// 表单值在 SurfaceInstance 里，打字不经过 Worker。
import {
  Component,
  createContext,
  memo,
  use,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from 'react';
import { addMonths, diffDays } from '../../../shared/billing.ts';
import { monthGrid } from '../../../shared/calendar.ts';
import { cnDate, cnDateAuto, cnDateFull, currencyDecimals, flow, money, monthLabel, weekdayShort } from '../../../shared/format.ts';
import { formatTotal } from '../../../shared/fx-total.ts';
import { t } from '../../../shared/i18n.ts';
import type { NodeOf, TimelineRowSpec, UILabel, UINode } from '../../../shared/plugin-ui.ts';
import { DatePicker } from '../components/DatePicker.tsx';
import { Panel } from '../components/DetailKit.tsx';
import { EmptyState } from '../components/EmptyGraphic.tsx';
import { GroupIcons } from '../components/GroupIcons.tsx';
import { Icon } from '../components/icons.tsx';
import { MoneyInput, NoteInput, Seg, Stepper, Toggle, useWidth } from '../components/inputs.tsx';
import { SubIcon } from '../components/marks.tsx';
import { ConfirmButton } from '../components/ConfirmButton.tsx';
import { ask, Sheet } from '../components/overlays.tsx';
import { PersonAvatar } from '../components/PersonAvatar.tsx';
import '../components/share-avatars.css';
import { CurrencySelect, Picker } from '../components/Picker.tsx';
import { TimelineAxis, TimelineTable, TimelineTrack, type TrackSegment } from '../components/TimelineTable.tsx';
import { CardTitle, Cell, Group, IconButton, Metric, MetricCards, Toolbar } from '../components/ui.tsx';
import { Eye, EyeOff } from '../components/ui-icons.tsx';
import { toast } from '../toast.ts';
import { useTimelinePan } from '../views/member-timeline-pan.ts';
import { resolveEntity, type EntityKind, type EntityResolver, type PersonEntity } from './entities.ts';
import { fieldRef, walkNodes, type FieldRef } from './form-state.ts';
import { cardBusy, openLayer } from './host-ui.ts';
import type { NoticeCode, SurfaceInstance } from './SurfaceSession.ts';
import './native.css';

/** 会话错误码到说明文字 */
const ERRORS: Record<string, string> = { 'no-capacity': 'noCapacity', suspended: 'suspended', hung: 'hung', flood: 'flood', stopped: 'stopped' };
const NOTICES: Record<NoticeCode, string> = {
  submit_timeout: 'submitTimeout',
  submit_changed: 'submitChanged',
  reload_failed: 'reloadFailed',
  handler_failed: 'handlerFailed',
};
const text = (key: string, vars?: Record<string, string>) => t(`plugins.surface.${key}`, vars);

interface Host {
  instance: SurfaceInstance;
  entities: EntityResolver;
  today: string;
  /** 眼睛开关：人名与头像打码，复制图片沿用画面上的状态 */
  masked: boolean;
}
const HostContext = createContext<Host>(null!);
const FormContext = createContext<string | null>(null);

function useInstance<T>(select: (instance: SurfaceInstance) => T): T {
  const { instance } = use(HostContext);
  return useSyncExternalStore(instance.subscribe, () => select(instance));
}

// ---------- 文字与实体 ----------
function Label({ value }: { value: UILabel | undefined }): ReactNode {
  if (value === undefined) return null;
  if (typeof value === 'string') return value;
  return value.template
    .split(/\{([A-Za-z][A-Za-z0-9_]*)\}/)
    .map((part, i) => (i % 2 ? Object.hasOwn(value.vars, part) ? <NodeView key={i} node={value.vars[part]} path={part} /> : `{${part}}` : part));
}

const tone = (t: string | undefined) => (t && t !== 'default' ? `pui-tone-${t}` : undefined);

const useEntity = <K extends EntityKind>(kind: K, id: string | undefined) => resolveEntity(use(HostContext).entities, kind, id);

const Blank = () => <span className="pui-unknown" aria-hidden="true" />;

function SubMark({ id, size }: { id: string; size?: number }) {
  const compact = use(Compact);
  const sub = useEntity('subscription', id);
  return sub ? <SubIcon sub={sub} size={size ?? (compact ? 18 : 24)} /> : <Blank />;
}

function SubName({ id }: { id: string }) {
  return <span>{useEntity('subscription', id)?.name ?? '—'}</span>;
}

/** 投影里认得出就用账本里的人；否则只画插件自己给的名字；都没有是中性占位 */
function personOf(entities: EntityResolver, ref: { id?: string; name?: string }): PersonEntity | undefined {
  return resolveEntity(entities, 'person', ref.id) ?? (ref.name ? { id: ref.id ?? '', name: ref.name } : undefined);
}

function Face({ person, size = 24 }: { person: PersonEntity | undefined; size?: number }) {
  const { masked } = use(HostContext);
  if (!person) return <Blank />;
  return masked ? (
    <span className="pp-ava car-private-avatar" style={{ '--car-avatar-size': `${size}px` } as CSSProperties} aria-hidden="true" />
  ) : (
    <PersonAvatar p={person} size={size} />
  );
}

function Private({ children }: { children: ReactNode }) {
  const { masked } = use(HostContext);
  return (
    <span className={`text-ellipsis ${masked ? 'car-private' : ''}`} aria-hidden={masked || undefined}>
      {children}
    </span>
  );
}

function PersonText({ person }: { person: PersonEntity | undefined }) {
  return (
    <span className="icon-text">
      <Face person={person} />
      {person ? <Private>{person.name}</Private> : <span>—</span>}
    </span>
  );
}

const AVATARS = 5;

function Avatars({ people }: { people: NodeOf<'PersonAvatars'>['people'] }) {
  const { entities, masked } = use(HostContext);
  const shown = people.slice(0, people.length > AVATARS ? AVATARS - 1 : AVATARS);
  return (
    <span className="share-avatars pui-avatars" style={{ '--avatar-size': '24px', '--avatar-overlap': '6px' } as CSSProperties}>
      {shown.map((ref, i) => {
        const person = personOf(entities, ref);
        return (
          <span key={i} className="seat" title={masked ? undefined : person?.name}>
            <Face person={person} />
          </span>
        );
      })}
      {people.length > shown.length && <span className="seat">+{people.length - shown.length}</span>}
    </span>
  );
}

function SubLink({ node }: { node: NodeOf<'SubLink'> }) {
  const sub = useEntity('subscription', node.id);
  const label = node.text !== undefined ? <Label value={node.text} /> : (sub?.name ?? '—');
  // 投影外的订阅只是一段文字，点不开
  if (!sub) return <span>{label}</span>;
  return (
    <button
      type="button"
      className={node.text !== undefined ? 'pui-link' : 'pui-link name'}
      onClick={(e) => {
        e.stopPropagation();
        if (!cardBusy()) openLayer({ kind: 'subscription', subscriptionId: node.id, settle: () => {} });
      }}
    >
      {label}
    </button>
  );
}

/** 月历格子、卡片指标与缩略时间线地方小：金额不带小数，图标缩小 */
const Compact = createContext(false);
/** 卡片里的指标排成一行，不再各自成卡 */
const InCard = createContext(false);

function MoneyText({ node }: { node: NodeOf<'Money'> }) {
  const { entities } = use(HostContext);
  const compact = use(Compact);
  let text = '—';
  if (node.parts) {
    const total = entities.total(node.parts);
    const sum = node.incomplete ? { ...total, incomplete: true } : total;
    text = formatTotal(sum, entities.baseCurrency, { compact, approx: node.approx, direction: node.sign ? 1 : undefined });
  } else if (node.value !== null && node.value !== undefined) {
    text = money(node.value, node.currency!, { sign: node.sign, compact });
    if (node.approx) text = `≈ ${text}`;
    // 有一部分算不出来：不能当成完整合计
    if (node.incomplete) text = `${text} + —`;
  }
  return <span className={`num ${tone(node.tone) ?? ''}`}>{text}</span>;
}

function DateText({ node }: { node: NodeOf<'Date'> }) {
  const { today } = use(HostContext);
  const v = node.value;
  return (
    <span className="pui-date">
      {v === null ? '—' : node.style === 'full' ? cnDateFull(v) : node.style === 'month' ? monthLabel(v.slice(0, 7)) : cnDateAuto(v, today)}
    </span>
  );
}

// ---------- 表单 ----------
function useDraft(formId: string, ref: FieldRef) {
  return useInstance((i) => i.draft(formId, ref));
}

function FieldError({ formId, name, item }: { formId: string; name: string; item?: string }) {
  const error = useInstance((i) => i.fieldError(formId, name, item));
  return error ? (
    <small className="pui-error" role="alert">
      {error === 'invalid' ? text('invalid') : error}
    </small>
  ) : null;
}

type InputNode = NodeOf<
  | 'MoneyField'
  | 'TextField'
  | 'DateField'
  | 'NoteField'
  | 'NumberField'
  | 'CurrencyField'
  | 'SelectField'
  | 'ToggleField'
  | 'StepperField'
  | 'ChipsField'
  | 'SubPicker'
  | 'PersonPicker'
>;

/** 只收数字与一个小数点：画面上的字就是要提交的数 */
const DECIMAL = /^\d{0,12}(\.\d{0,8})?$/;
const SIGNED = /^-?\d{0,12}(\.\d{0,8})?$/;

/** 订阅与人员选择器：只列投影内的对象，只有名称与头像，回传的只有 id */
function EntityPicker({ kind, value, label, onChange }: { kind: EntityKind; value: string | undefined; label: string; onChange: (id: string) => void }) {
  const { entities, masked } = use(HostContext);
  const icon = (e: { id: string }) =>
    kind === 'subscription' ? <SubMark id={e.id} size={20} /> : <Face person={resolveEntity(entities, 'person', e.id)} size={20} />;
  const options = entities.list(kind).map((e) => ({
    value: e.id,
    label: kind === 'person' && masked ? t('family.sheet.hiddenMember') : e.name,
    icon: icon(e),
  }));
  const picked = options.find((o) => o.value === value);
  return (
    <Picker
      value={value ?? ''}
      options={options}
      onChange={onChange}
      ariaLabel={label}
      display={
        value ? (
          <>
            <span className="pk-ico">{picked ? picked.icon : <Blank />}</span>
            <span>{picked?.label ?? '—'}</span>
          </>
        ) : undefined
      }
    />
  );
}

function FieldControl({ node, formId }: { node: InputNode; formId: string }) {
  const { instance, entities } = use(HostContext);
  const ref = fieldRef(node, entities.baseCurrency)!;
  const draft = useDraft(formId, ref);
  const str = typeof draft === 'string' ? draft : undefined;
  const item = resolveEntity(entities, 'subscription', node.item)?.name;
  const label = typeof node.label === 'string' ? node.label : (item ?? node.name);
  const set = (v: string | string[] | boolean | undefined) => instance.change(formId, ref, v, { immediate: true });
  const type = (v: string) => instance.change(formId, ref, v);
  const composition = {
    onCompositionStart: () => instance.compose(formId, ref, true),
    onCompositionEnd: () => instance.compose(formId, ref, false),
  };
  switch (node.type) {
    case 'DateField':
      return <DatePicker value={str} ariaLabel={label} onChange={set} />;
    case 'TextField':
      return (
        <input
          aria-label={label}
          value={str ?? ''}
          placeholder={(node as NodeOf<'TextField'>).placeholder}
          maxLength={500}
          onChange={(e) => type(e.target.value)}
          {...composition}
        />
      );
    case 'NoteField':
      return (
        <NoteInput
          aria-label={label}
          value={str ?? ''}
          placeholder={(node as NodeOf<'NoteField'>).placeholder}
          maxLength={500}
          onValue={type}
          {...composition}
        />
      );
    case 'NumberField':
      return (
        <input
          inputMode="decimal"
          aria-label={label}
          className="num"
          value={str ?? ''}
          placeholder={(node as NodeOf<'NumberField'>).placeholder}
          onChange={(e) => SIGNED.test(e.target.value) && type(e.target.value)}
          {...composition}
        />
      );
    case 'MoneyField': {
      const { placeholder, currency } = node as NodeOf<'MoneyField'>;
      return (
        <MoneyInput
          ccy={currency}
          aria-label={label}
          className="num"
          value={str ?? ''}
          placeholder={typeof placeholder === 'number' ? placeholder.toFixed(currencyDecimals(currency)) : (placeholder ?? undefined)}
          onChange={(e) => DECIMAL.test(e.target.value) && type(e.target.value)}
          {...composition}
        />
      );
    }
    case 'CurrencyField':
      return <CurrencySelect value={str ?? entities.baseCurrency} ariaLabel={label} onChange={set} />;
    case 'SelectField':
      return <Picker value={str ?? ''} options={(node as NodeOf<'SelectField'>).options} ariaLabel={label} onChange={set} />;
    case 'ToggleField':
      return <Toggle checked={draft === true} label={label} onChange={set} />;
    case 'StepperField': {
      const n = node as NodeOf<'StepperField'>;
      return <Stepper value={Number(str)} label={label} min={n.min} max={n.max} unit={() => ''} onChange={(v) => set(String(v))} />;
    }
    case 'ChipsField': {
      const n = node as NodeOf<'ChipsField'>;
      const picked = Array.isArray(draft) ? draft : str ? [str] : [];
      return (
        <span className="pui-chips" role="group" aria-label={label}>
          {n.options.map((o) => {
            const on = picked.includes(o.value);
            return (
              <button
                key={o.value}
                type="button"
                className={`facet ${on ? 'on' : ''}`}
                aria-pressed={on}
                onClick={() => set(n.multiple ? n.options.map((x) => x.value).filter((v) => (v === o.value ? !on : picked.includes(v))) : o.value)}
              >
                <Label value={o.label} />
              </button>
            );
          })}
        </span>
      );
    }
    case 'SubPicker':
      return <EntityPicker kind="subscription" value={str} label={label} onChange={set} />;
    case 'PersonPicker':
      return <EntityPicker kind="person" value={str} label={label} onChange={set} />;
  }
}

function Field({ node }: { node: InputNode }) {
  const formId = use(FormContext);
  if (formId === null) return null;
  if (node.label === undefined)
    return (
      <span className="pui-field">
        <FieldControl node={node} formId={formId} />
        <FieldError formId={formId} name={node.name} item={node.item} />
      </span>
    );
  return (
    <Cell label={<Label value={node.label} />} sub={<FieldError formId={formId} name={node.name} item={node.item} />}>
      <FieldControl node={node} formId={formId} />
    </Cell>
  );
}

function CheckList({ node }: { node: NodeOf<'CheckList'> }) {
  const { instance } = use(HostContext);
  const formId = use(FormContext);
  const ref: FieldRef = { name: node.name, kind: 'check' };
  const picked = useInstance((i) => (formId === null ? undefined : i.draft(formId, ref))) as string[] | undefined;
  const failed = useInstance((i) => (formId === null ? undefined : i.fieldError(formId, node.name)));
  if (formId === null) return null;
  return (
    <Group title={node.title !== undefined && <Label value={node.title} />} action={failed ? <FieldError formId={formId} name={node.name} /> : undefined}>
      {node.items.map((item) => (
        <Cell
          key={item.key}
          label={
            <label className="pui-check">
              <input
                type="checkbox"
                checked={!!picked?.includes(item.value)}
                onChange={(e) => {
                  const next = new Set(picked);
                  if (e.target.checked) next.add(item.value);
                  else next.delete(item.value);
                  instance.change(
                    formId,
                    ref,
                    node.items.map((x) => x.value).filter((v) => next.has(v)),
                    { immediate: true },
                  );
                }}
              />
              {item.icon && <NodeView node={item.icon} path="icon" />}
              <span>
                <Label value={item.label} />
                {item.sub !== undefined && (
                  <small>
                    <Label value={item.sub} />
                  </small>
                )}
              </span>
            </label>
          }
        >
          {item.trailing && <NodeView node={item.trailing} path="trailing" />}
        </Cell>
      ))}
    </Group>
  );
}

const isField = (node: UINode) => node.type !== 'CheckList' && !!fieldRef(node) && (node as InputNode).label !== undefined;

/** 直接放在表单里的相邻字段合成一组，与核心表单同样排版 */
function formGroups(children: readonly UINode[] = []): UINode[][] {
  const out: UINode[][] = [];
  for (const node of children) {
    const last = out.at(-1);
    if (last && isField(last[0]) === isField(node)) last.push(node);
    else out.push([node]);
  }
  return out;
}

function Form({ node, path }: { node: NodeOf<'Form'>; path: string }) {
  const locked = useInstance((i) => i.getSnapshot().locked);
  const general = useInstance((i) => i.fieldError(node.id, '_'));
  return (
    <FormContext value={node.id}>
      {/* 结果未知时整张表单锁住，原生 disabled 一并挡掉键盘与弹层入口 */}
      <fieldset className="pui-form" disabled={locked}>
        {formGroups(node.children).map((list, i) => {
          // 组的 key 跟着首个字段走：前面冒出一条提示时，正在输入的框不能重挂
          const id = isField(list[0]) ? `f:${(list[0] as InputNode).name}` : `n:${i}`;
          const body = <Nodes key={id} list={list} path={`${path}/${id}`} />;
          return isField(list[0]) ? <Group key={id}>{body}</Group> : body;
        })}
        {general && (
          <p className="pui-notice pui-tone-loss" role="alert">
            {general}
          </p>
        )}
      </fieldset>
    </FormContext>
  );
}

// ---------- 操作 ----------
function Button({ node, path }: { node: NodeOf<'Button'>; path: string }) {
  const { instance } = use(HostContext);
  const key = node.key ?? path;
  const busy = useInstance((i) => i.getSnapshot().busy.has(key));
  return (
    <button
      type="button"
      className={`btn${node.primary ? ' primary' : ''}`}
      disabled={busy}
      aria-busy={busy || undefined}
      onClick={(e) => {
        e.stopPropagation();
        if (node.onPress) void instance.press(node.onPress, {}, { busyKey: key });
      }}
    >
      <Label value={node.label} />
    </button>
  );
}

function SegNode({ node }: { node: NodeOf<'Seg'> }) {
  const { instance } = use(HostContext);
  return (
    <Seg
      small
      value={node.value}
      options={node.options.map((o) => [o.value, <Label key={o.value} value={o.label} />])}
      onChange={(value) => {
        if (node.onChange) void instance.press(node.onChange, { value });
      }}
    />
  );
}

function Tabs({ node, path }: { node: NodeOf<'Tabs'>; path: string }) {
  const [picked, setPicked] = useState<string>();
  const tab = node.tabs.find((x) => x.value === picked) ?? node.tabs[0];
  if (!tab) return null;
  return (
    <div className="pui-stack">
      <Seg small value={tab.value} options={node.tabs.map((o) => [o.value, <Label key={o.value} value={o.label} />])} onChange={setPicked} />
      <Nodes key={tab.value} list={tab.children} path={`${path}.${tab.value}`} />
    </div>
  );
}

// ---------- 可点的行与卡片 ----------
/** 整块可点：回车与空格同样触发；里面的按钮自己拦下冒泡 */
function pressable(activate: (() => void) | undefined, busy: boolean) {
  return (
    activate && {
      role: 'button',
      tabIndex: 0,
      'aria-busy': busy || undefined,
      onClick: (e: MouseEvent) => {
        e.stopPropagation();
        // 里面的控件与它弹出的浮层（事件会沿组件树冒上来）不算点了整行
        const target = e.target as Element;
        const control = target.closest?.('button, input, textarea, label');
        if (e.currentTarget.contains(target) && (!control || control === e.currentTarget)) activate();
      },
      onKeyDown: (e: KeyboardEvent) => {
        if (e.target !== e.currentTarget || (e.key !== 'Enter' && e.key !== ' ')) return;
        e.preventDefault();
        activate();
      },
    }
  );
}

function usePress(handler: string | undefined, key: string) {
  const { instance } = use(HostContext);
  const busy = useInstance((i) => i.getSnapshot().busy.has(key));
  return pressable(handler ? () => void instance.press(handler, {}, { busyKey: key }) : undefined, busy);
}

// ---------- 表格与卡片 ----------
type TableRow = NodeOf<'Table'>['rows'][number];

function TableRowView({ row, columns }: { row: TableRow; columns: NodeOf<'Table'>['columns'] }) {
  const press = usePress(row.onPress, `row:${row.key}`);
  if (row.heading !== undefined)
    return (
      <div className="ld-row ld-year">
        <span className="pui-wide">
          <Label value={row.heading} />
        </span>
      </div>
    );
  return (
    <div className={`ld-row ${press ? 'pui-tap' : ''}`} {...press}>
      {columns.map((column, i) => (
        <span key={i} className={column.align === 'end' ? 'pui-end' : undefined}>
          {row.cells?.[i] && <NodeView node={row.cells[i]} path={`${row.key}.${i}`} />}
        </span>
      ))}
    </div>
  );
}

function Table({ node }: { node: NodeOf<'Table'> }) {
  return (
    <div className="ld-table pui-table" style={{ '--pui-cols': `repeat(${node.columns.length || 1}, minmax(0, 1fr))` } as CSSProperties}>
      <div className="ld-row ld-th table-head">
        {node.columns.map((column, i) => (
          <span key={i} className={column.align === 'end' ? 'pui-end' : undefined}>
            <Label value={column.label} />
          </span>
        ))}
      </div>
      {node.rows.map((row) => (
        <TableRowView key={row.key} row={row} columns={node.columns} />
      ))}
    </div>
  );
}

function EntityCard({ node, path }: { node: NodeOf<'EntityCard'>; path: string }) {
  const press = usePress(node.onPress, `card:${node.key ?? path}`);
  // 与合租卡片同一排法：头部、内容、页脚，指标收在最后一行
  const metrics = (node.children ?? []).filter((x) => x.type === 'Metrics');
  return (
    <InCard value>
      <div className="card stack car-card pui-card" {...press}>
        <div className="car-head">
          {node.icon && <NodeView node={node.icon} path={`${path}.icon`} />}
          <div className="car-card-identity">
            <div className="car-name">
              <Label value={node.title} />
            </div>
            {node.meta !== undefined && (
              <div className="muted car-sub">
                <Label value={node.meta} />
              </div>
            )}
          </div>
          <Nodes list={node.aside} path={`${path}.aside`} />
          {node.badge && <NodeView node={node.badge} path={`${path}.badge`} />}
        </div>
        <Nodes list={node.children?.filter((x) => x.type !== 'Metrics')} path={path} />
        {node.footer && (
          <div className="pui-card-foot">
            <Nodes list={node.footer} path={`${path}.footer`} />
          </div>
        )}
        <Nodes list={metrics} path={`${path}.metrics`} />
      </div>
    </InCard>
  );
}

// ---------- 时间线 ----------
type Window = { start: string; end: string; totalDays: number; viewDays: number; maxOffset: number };
const VIEW_DAYS = 456;

function Track({ track, win, today }: { track: TimelineRowSpec['track']; win: Window; today: string }) {
  // 气泡在别处渲染，拿不到这里的上下文，要带过去
  const host = use(HostContext);
  if (!track) return <span />;
  if (track.state === 'vacant') return <span className="mt-viewport mt-track vacant" />;
  const range = (from: string, until: string) => (
    <div>
      {cnDateFull(from)} – {cnDateFull(until)}
    </div>
  );
  let segments: TrackSegment[] = [];
  if (track.segments)
    segments = track.segments.flatMap((g) => {
      const from = g.from < win.start ? win.start : g.from;
      const until = g.until > win.end ? win.end : g.until;
      if (until < from) return [];
      const tip = () => (
        <HostContext value={host}>
          {g.tip !== undefined && (
            <b>
              <Label value={g.tip} />
            </b>
          )}
          {range(g.from, g.until)}
        </HostContext>
      );
      return [{ key: `${g.from}-${g.kind}`, from, until, kind: g.kind, tip }];
    });
  else if (track.subscriptionId !== undefined)
    segments = (host.entities.charges(track.subscriptionId, win) ?? []).map((g) => ({
      key: g.fullFrom,
      from: g.from,
      until: g.until,
      kind: g.kind,
      tip: () => (
        <>
          <b>{g.kind === 'owner' ? flow(-g.amount, host.entities.baseCurrency) : t('family.timeline.future')}</b>
          {range(g.fullFrom, g.fullUntil)}
        </>
      ),
    }));
  return <TimelineTrack win={win} segments={segments} exempt={track.state === 'exempt'} today={today >= win.start && today <= win.end ? today : undefined} />;
}

const TimelineRow = memo(function TimelineRow({
  row,
  wide,
  win,
  today,
  folded,
  onFold,
}: {
  row: TimelineRowSpec;
  wide: boolean;
  win: Window;
  today: string;
  folded: boolean;
  onFold: (key: string) => void;
}) {
  const { instance } = use(HostContext);
  const busy = useInstance((i) => i.getSnapshot().busy.has(`row:${row.key}`));
  const group = row.kind === 'group';
  const activate = group ? () => onFold(row.key) : row.onPress ? () => void instance.press(row.onPress!, {}, { busyKey: `row:${row.key}` }) : undefined;
  const press = pressable(activate, busy);
  // 表格行保留 row 语义
  const tr = press && { ...press, role: 'row', 'aria-expanded': group ? !folded : undefined };
  const name = <Nodes list={row.name} path={`${row.key}.name`} />;
  const meta = <Nodes list={row.meta} path={`${row.key}.meta`} />;
  const status = (
    <>
      <Nodes list={row.status} path={`${row.key}.status`} />
      {row.action && <NodeView node={row.action} path={`${row.key}.action`} />}
    </>
  );
  const track = <Track track={row.track} win={win} today={today} />;
  if (group)
    return wide ? (
      <tr role="row" className="car-member-row pui-group" {...tr}>
        <td role="cell">
          <div className="pui-group-line">
            {name} {meta} {status}
          </div>
        </td>
      </tr>
    ) : (
      <div className="car-group-head pui-group" {...press} aria-expanded={!folded}>
        {name} {meta} {status}
      </div>
    );
  const chip = <span className={`car-member-chip ${row.kind === 'vacant' ? 'vacancy' : ''} ${row.kind === 'child' ? 'pui-child' : ''}`}>{name}</span>;
  return wide ? (
    <tr role="row" className="car-member-row" {...tr}>
      <td role="cell">{chip}</td>
      <td role="cell">
        <span className="car-member-lines">{meta}</span>
      </td>
      <td role="cell">{track}</td>
      <td role="cell">
        <span className="car-member-lines">{status}</span>
      </td>
    </tr>
  ) : (
    <div className="member" {...press}>
      <div className="member-info">
        {chip}
        <div className="muted member-dates">{meta}</div>
      </div>
      <div className="member-amount num">{status}</div>
      {track}
    </div>
  );
});

/** 缩略时间线：几条订阅共用一根时间轴，卡片里一眼看错峰 */
function CompactTimeline({ node }: { node: NodeOf<'Timeline'> }) {
  const host = use(HostContext);
  const { start, end } = node.window;
  const totalDays = Math.max(1, diffDays(start, end));
  const win: Window = { start, end, totalDays, viewDays: totalDays, maxOffset: 0 };
  return (
    <Compact value>
      <div className="pui-compact">
        {node.rows.map((row) => (
          <div key={row.key} className="pui-compact-row">
            <span className="pui-compact-name">
              <Nodes list={row.name} path={`${row.key}.name`} />
            </span>
            <Track track={row.track} win={win} today={node.today ?? host.today} />
          </div>
        ))}
      </div>
    </Compact>
  );
}

function Timeline({ node }: { node: NodeOf<'Timeline'> }) {
  return node.compact ? <CompactTimeline node={node} /> : <FullTimeline node={node} />;
}

function FullTimeline({ node }: { node: NodeOf<'Timeline'> }) {
  const host = use(HostContext);
  const today = node.today ?? host.today;
  const { start, end } = node.window;
  const win = useMemo<Window>(() => {
    const totalDays = Math.max(1, diffDays(start, end));
    const viewDays = node.pan ? Math.min(totalDays, VIEW_DAYS) : totalDays;
    return { start, end, totalDays, viewDays, maxOffset: totalDays - viewDays };
  }, [start, end, node.pan]);
  const panRef = useTimelinePan(win);
  const [sizeRef, width] = useWidth();
  const [folded, setFolded] = useState<ReadonlySet<string>>(() => new Set());
  const onFold = useMemo(
    () => (key: string) =>
      setFolded((prev) => {
        const next = new Set(prev);
        if (!next.delete(key)) next.add(key);
        return next;
      }),
    [],
  );
  // 与样式里成员表的容器断点一致：只渲染用得上的那一种布局
  const wide = width >= 720;
  let hidden = false;
  const rows = node.rows.map((row) => {
    if (row.kind === 'group') hidden = folded.has(row.key);
    else if (hidden) return null;
    return <TimelineRow key={row.key} row={row} wide={wide} win={win} today={today} folded={folded.has(row.key)} onFold={onFold} />;
  });
  const column = (i: number) => <Label value={node.columns?.[i]} />;
  return (
    <div ref={sizeRef}>
      <div className="car-members" ref={panRef}>
        {wide ? (
          <TimelineTable win={win} columns={[column(0), column(1), column(2)]}>
            {rows}
          </TimelineTable>
        ) : (
          <div className="car-member-cards">
            <TimelineAxis win={win} />
            {rows}
          </div>
        )}
      </div>
    </div>
  );
}

// ---------- 月历 ----------
function MonthGridView({ node }: { node: NodeOf<'MonthGrid'> }) {
  const host = use(HostContext);
  const { instance } = host;
  const today = node.today ?? host.today;
  const { month } = node;
  const { weekStart } = host.entities;
  const days = new Map((node.days ?? []).map((d) => [d.date, d.lines]));
  const go = node.onMonthChange;
  const shift = (next: string, date?: string) => void instance.press(go!, date ? { month: next, date } : { month: next }, { busyKey: 'month' });
  return (
    <div className="pui-month">
      <div className="pui-month-head">
        {go && (
          <IconButton aria-label={t('calendar.prev')} title={t('calendar.prev')} onClick={() => shift(addMonths(`${month}-01`, -1).slice(0, 7))}>
            <Icon name="left" />
          </IconButton>
        )}
        <b>{monthLabel(month, { long: true })}</b>
        {go && (
          <IconButton aria-label={t('calendar.next')} title={t('calendar.next')} onClick={() => shift(addMonths(`${month}-01`, 1).slice(0, 7))}>
            <Icon name="right" />
          </IconButton>
        )}
        {go && (month !== today.slice(0, 7) || node.selected !== today) && (
          <button type="button" className="btn" onClick={() => shift(today.slice(0, 7), today)}>
            {t('calendar.today')}
          </button>
        )}
      </div>
      <Compact value>
        <div className="cal">
          <div className="cal-grid">
            {Array.from({ length: 7 }, (_, i) => (
              <div key={i} className="cal-dow">
                {weekdayShort((i + weekStart) % 7)}
              </div>
            ))}
            {monthGrid(month, weekStart).map((d) => {
              const out = !d.startsWith(month);
              const lines = out ? [] : (days.get(d) ?? []);
              return (
                <button
                  key={d}
                  type="button"
                  className={`cal-cell ${out ? 'out' : ''} ${d === today ? 'today' : ''} ${d === node.selected ? 'sel' : ''}`}
                  aria-label={cnDate(d, true)}
                  aria-pressed={d === node.selected}
                  disabled={out || !node.onSelect}
                  onClick={() => void instance.press(node.onSelect!, { date: d }, { busyKey: 'month' })}
                >
                  <span className="cal-day">
                    <b>{Number(d.slice(8))}</b>
                  </span>
                  {lines.map((line, i) => (
                    <span key={i} className={`pui-month-line ${tone((line as { tone?: string }).tone) ?? ''}`}>
                      <NodeView node={line} path={`${d}.${i}`} />
                    </span>
                  ))}
                </button>
              );
            })}
          </div>
        </div>
      </Compact>
    </div>
  );
}

// ---------- 节点分派 ----------
const BADGES: Record<string, string> = { gain: 'green', loss: 'red', stop: 'red', warn: 'orange' };

function IconAction({ node, path }: { node: NodeOf<'IconButton'>; path: string }) {
  const { instance } = use(HostContext);
  const key = node.key ?? path;
  const busy = useInstance((i) => i.getSnapshot().busy.has(key));
  return (
    <IconButton
      aria-label={node.label}
      title={node.label}
      disabled={busy}
      aria-busy={busy || undefined}
      onClick={(e) => {
        e.stopPropagation();
        if (node.onPress) void instance.press(node.onPress, {}, { busyKey: key });
      }}
    >
      <Icon name={node.icon} size={17} />
    </IconButton>
  );
}

const NodeView = memo(function NodeView({ node, path }: { node: UINode; path: string }): ReactNode {
  const { instance, entities, masked } = use(HostContext);
  const inCard = use(InCard);
  const children = () => <Nodes list={node.children} path={path} />;
  switch (node.type) {
    case 'Page': {
      const n = node as NodeOf<'Page'>;
      return (
        <>
          {n.title !== undefined && <Toolbar title={<Label value={n.title} />}>{n.toolbar && <Nodes list={n.toolbar} path={`${path}.toolbar`} />}</Toolbar>}
          {children()}
        </>
      );
    }
    // 弹窗外壳由 NativeSurface 出；嵌在别处的 Sheet 只画内容
    case 'Sheet':
      return children();
    case 'Panel': {
      const n = node as NodeOf<'Panel'>;
      return (
        <Panel title={n.title !== undefined && <Label value={n.title} />} aside={n.aside && <Nodes list={n.aside} path={`${path}.aside`} />}>
          <div className="pui-stack">{children()}</div>
        </Panel>
      );
    }
    case 'Group': {
      const n = node as NodeOf<'Group'>;
      return (
        <Group title={n.title !== undefined && <Label value={n.title} />} foot={n.foot !== undefined && <Label value={n.foot} />}>
          {children()}
        </Group>
      );
    }
    case 'Cell': {
      const n = node as NodeOf<'Cell'>;
      return (
        <Cell
          label={
            typeof n.label === 'string' ? (
              n.label
            ) : (
              <span className="pui-label">
                <Label value={n.label} />
              </span>
            )
          }
          sub={n.sub !== undefined && <Label value={n.sub} />}
          onClick={n.onPress ? () => void instance.press(n.onPress!, {}, { busyKey: n.key }) : undefined}
        >
          {children()}
        </Cell>
      );
    }
    case 'Stack':
      return <div className="pui-stack">{children()}</div>;
    case 'Row': {
      const n = node as NodeOf<'Row'>;
      return n.onPress ? (
        <button type="button" className="pui-row tap" onClick={() => void instance.press(n.onPress!, {}, { busyKey: n.key })}>
          {children()}
        </button>
      ) : (
        <div className="pui-row">{children()}</div>
      );
    }
    case 'Text': {
      const n = node as NodeOf<'Text'>;
      return (
        <span className={tone(n.tone)}>
          <Label value={n.text} />
        </span>
      );
    }
    case 'Money':
      return <MoneyText node={node as NodeOf<'Money'>} />;
    case 'Date':
      return <DateText node={node as NodeOf<'Date'>} />;
    case 'Grid':
      // 全是卡片时按宽度自动分列，只有一张也不拉满
      return <div className={node.children?.every((x) => x.type === 'EntityCard') ? 'pui-cards' : 'grid g-2'}>{children()}</div>;
    case 'Badge': {
      const n = node as NodeOf<'Badge'>;
      return (
        <span className={`badge ${BADGES[n.tone ?? ''] ?? ''}`}>
          <Label value={n.text} />
        </span>
      );
    }
    case 'Hint': {
      const n = node as NodeOf<'Hint'>;
      return (
        <CardTitle as="span" hint={n.text}>
          <Label value={n.title} />
        </CardTitle>
      );
    }
    case 'SubIcon':
      return <SubMark id={(node as NodeOf<'SubIcon'>).id} />;
    case 'SubIcons':
      return <GroupIcons subs={(node as NodeOf<'SubIcons'>).ids.map((id) => resolveEntity(entities, 'subscription', id))} />;
    case 'SubName':
      return <SubName id={(node as NodeOf<'SubName'>).id} />;
    case 'SubLink':
      return <SubLink node={node as NodeOf<'SubLink'>} />;
    case 'PersonName':
      return <PersonText person={personOf(entities, node as NodeOf<'PersonName'>)} />;
    case 'PersonAvatar': {
      const person = personOf(entities, node as NodeOf<'PersonAvatar'>);
      return (
        <span title={masked ? undefined : person?.name}>
          <Face person={person} size={36} />
        </span>
      );
    }
    case 'PersonAvatars':
      return <Avatars people={(node as NodeOf<'PersonAvatars'>).people} />;
    case 'Button':
      return <Button node={node as NodeOf<'Button'>} path={path} />;
    case 'Seg':
      return <SegNode node={node as NodeOf<'Seg'>} />;
    case 'Tabs':
      return <Tabs node={node as NodeOf<'Tabs'>} path={path} />;
    case 'Form':
      return <Form node={node as NodeOf<'Form'>} path={path} />;
    case 'IconButton': {
      const n = node as NodeOf<'IconButton'>;
      return <IconAction node={n} path={path} />;
    }
    case 'ConfirmButton': {
      const n = node as NodeOf<'ConfirmButton'>;
      return (
        <ConfirmButton
          confirmLabel={n.confirmLabel}
          onConfirm={() => {
            if (n.onPress) void instance.press(n.onPress, {}, { busyKey: n.key ?? path });
          }}
        >
          <Label value={n.label} />
        </ConfirmButton>
      );
    }
    case 'Menu': {
      const n = node as NodeOf<'Menu'>;
      return (
        <Picker
          variant="btn"
          value=""
          ariaLabel={n.label}
          display={<span>{n.label}</span>}
          options={n.items.map((item) => ({ value: item.key, label: item.label }))}
          onChange={(key) => {
            const handler = n.items.find((item) => item.key === key)?.onPress;
            if (handler) void instance.press(handler, {}, { busyKey: `menu:${key}` });
          }}
        />
      );
    }
    case 'MoneyField':
    case 'DateField':
    case 'TextField':
    case 'NoteField':
    case 'NumberField':
    case 'CurrencyField':
    case 'SelectField':
    case 'ToggleField':
    case 'StepperField':
    case 'ChipsField':
    case 'SubPicker':
    case 'PersonPicker':
      return <Field node={node as InputNode} />;
    case 'CheckList':
      return <CheckList node={node as NodeOf<'CheckList'>} />;
    case 'Timeline':
      return <Timeline node={node as NodeOf<'Timeline'>} />;
    case 'Table':
      return <Table node={node as NodeOf<'Table'>} />;
    case 'MonthGrid':
      return <MonthGridView node={node as NodeOf<'MonthGrid'>} />;
    case 'EntityCard':
      return <EntityCard node={node as NodeOf<'EntityCard'>} path={path} />;
    case 'Empty': {
      const n = node as NodeOf<'Empty'>;
      return (
        <EmptyState kind={n.kind ?? 'files'} size="md" title={<Label value={n.title} />} body={n.body !== undefined ? <Label value={n.body} /> : undefined} />
      );
    }
    case 'Metrics':
      if (inCard)
        return (
          <Compact value>
            <div className="car-book">
              <MetricCards inline>
                {(node as NodeOf<'Metrics'>).items.map((m, i) => (
                  <div key={i}>
                    <small>
                      <Label value={m.label} />
                    </small>
                    <b className={tone(m.tone)}>
                      <Label value={m.value} />
                    </b>
                  </div>
                ))}
              </MetricCards>
            </div>
          </Compact>
        );
      return (
        <MetricCards>
          {(node as NodeOf<'Metrics'>).items.map((m, i) => (
            <Metric
              key={i}
              label={<Label value={m.label} />}
              value={<Label value={m.value} />}
              valueClassName={tone(m.tone)}
              note={m.note !== undefined ? <Label value={m.note} /> : undefined}
            />
          ))}
        </MetricCards>
      );
    case 'Notice': {
      const n = node as NodeOf<'Notice'>;
      return (
        <p className={`pui-notice ${tone(n.tone) ?? ''}`}>
          <Label value={n.text} />
        </p>
      );
    }
    default:
      // 节点表里新增了类型却没画：类型检查在这里报错
      return node.type satisfies never;
  }
});

function Nodes({ list, path }: { list: readonly UINode[] | undefined; path: string }) {
  return list?.map((node, i) => {
    // 字段按 name 认人，别的节点优先用插件给的 key
    const field = node as { name?: unknown; item?: unknown };
    const id = node.key ?? (typeof field.name === 'string' ? `${node.type}:${field.name}:${String(field.item ?? '')}` : `${node.type}:${i}`);
    return <NodeView key={id} node={node} path={`${path}/${id}`} />;
  });
}

// ---------- 外壳 ----------
class RenderBoundary extends Component<{ rev: number; onError: (rev: number) => void; children: ReactNode }, { failed: number }> {
  state = { failed: -1 };
  static getDerivedStateFromError() {
    return { failed: -2 };
  }
  static getDerivedStateFromProps(props: { rev: number }, state: { failed: number }) {
    if (state.failed === -2) return { failed: props.rev };
    return state.failed >= 0 && state.failed !== props.rev ? { failed: -1 } : null;
  }
  componentDidCatch() {
    this.props.onError(this.props.rev);
  }
  render() {
    return this.state.failed === -1 ? this.props.children : null;
  }
}

/**
 * 一个插件界面。frame 为 sheet 时外壳是宿主弹窗（载入中到就绪不重挂），page 时直接铺在页面里。
 * 来源行由宿主固定显示，插件盖不掉。
 */
export function NativeSurface({
  instance,
  frame,
  pluginName,
  entities,
  today,
  header,
  onClose,
}: {
  instance: SurfaceInstance;
  frame: 'sheet' | 'page' | 'section';
  pluginName: string;
  entities: EntityResolver;
  today: string;
  /** 整页时由宿主画页头：插件的 Page 标题与工具栏交给它，避免两条页头 */
  header?: (title: ReactNode | undefined, actions: ReactNode | undefined) => ReactNode;
  onClose?: () => void;
}) {
  const snap = useSyncExternalStore(instance.subscribe, instance.getSnapshot);
  // 画面提交到屏幕后才让会话把事件与句柄对到这一版
  useLayoutEffect(() => instance.committed(snap.rev), [instance, snap.rev]);
  useEffect(() => {
    if (snap.notice) toast(text(NOTICES[snap.notice.code]), 'warning');
  }, [snap.notice?.seq]);
  const [masked, setMasked] = useState(false);
  const host = useMemo(() => ({ instance, entities, today, masked }), [instance, entities, today, masked]);
  const root = snap.tree;
  const personal = useMemo(() => {
    let found = false;
    walkNodes(root, (n) => {
      if (n.type.startsWith('Person')) found = true;
    });
    return found;
  }, [root]);
  const eye = personal && (
    <span data-snapshot-hide>
      <IconButton aria-label={t(masked ? 'family.sheet.showPersonal' : 'family.sheet.hidePersonal')} aria-pressed={masked} onClick={() => setMasked(!masked)}>
        {masked ? <EyeOff size={17} /> : <Eye size={17} />}
      </IconButton>
    </span>
  );
  const sheet = root?.type === 'Sheet' ? (root as NodeOf<'Sheet'>) : undefined;
  const submit = sheet?.submit;
  const page = header && root?.type === 'Page' ? (root as NodeOf<'Page'>) : undefined;
  const close = async () => {
    if (instance.isDirty() && !(await ask(() => text('discard'), { ok: () => text('discardOk') }))) return;
    instance.close();
    onClose?.();
  };
  const body = (
    <HostContext value={host}>
      {snap.status !== 'ready' && (frame !== 'section' || snap.status === 'error') && (
        <div className="pui-status" role="status" data-snapshot-hide>
          <span>{text(snap.status === 'error' ? (ERRORS[snap.error ?? ''] ?? 'failed') : snap.status === 'queued' ? 'queued' : 'loading')}</span>
          {snap.status === 'error' && (
            <button type="button" className="btn" onClick={() => instance.retry()}>
              {text('retry')}
            </button>
          )}
        </div>
      )}
      {snap.locked && (
        <p className="pui-notice pui-tone-loss" role="alert">
          {text('locked')}
        </p>
      )}
      <RenderBoundary rev={snap.rev} onError={(rev) => instance.renderFailed(rev)}>
        {root && (sheet || page ? <Nodes list={(sheet ?? page)!.children} path="root" /> : <NodeView node={root} path="root" />)}
      </RenderBoundary>
      <div className="pui-source">
        <span>{text('source', { name: pluginName, id: instance.host.pluginId })}</span>
        {/* 弹窗与整页把眼睛放在页头；其余放在来源行 */}
        {frame !== 'sheet' && !header && eye}
      </div>
    </HostContext>
  );
  if (frame === 'section') {
    // 载入中、排队、插件什么都不画：不留标题与空位。出错才显示失败与重试
    if (!root && snap.status !== 'error') return null;
    return <div className="pui-surface pui-section fade-in">{body}</div>;
  }
  if (frame === 'page') {
    if (!header) return <div className="pui-surface">{body}</div>;
    return (
      <>
        <HostContext value={host}>
          {header(
            page?.title !== undefined ? <Label value={page.title} /> : undefined,
            (page?.toolbar || eye) && (
              <>
                {eye}
                <Nodes list={page?.toolbar} path="root.toolbar" />
              </>
            ),
          )}
        </HostContext>
        <div className="page">
          <div className="pui-surface">{body}</div>
        </div>
      </>
    );
  }
  const submitting = !!submit && snap.busy.has(`submit:${submit.form}`);
  return (
    <Sheet
      narrow={sheet?.size !== 'detail'}
      title={
        <HostContext value={host}>
          {sheet?.title === undefined ? (
            pluginName
          ) : typeof sheet.title === 'string' ? (
            sheet.title
          ) : (
            <span className="pui-label">
              <Label value={sheet.title} />
            </span>
          )}
        </HostContext>
      }
      actions={
        (sheet?.head || eye) && (
          <HostContext value={host}>
            {eye}
            <Nodes list={sheet?.head} path="head" />
          </HostContext>
        )
      }
      foot={
        (submit || sheet?.foot) && (
          <HostContext value={host}>
            {/* 有提交按钮时，插件放在底栏的主样式按钮不能抢走回车 */}
            <span className="pui-foot" data-submit={submit ? '' : undefined}>
              <Nodes list={sheet?.foot} path="foot" />
            </span>
            {submit && (
              <button
                type="button"
                className="btn primary"
                disabled={submitting || snap.locked || snap.status !== 'ready'}
                aria-busy={submitting || undefined}
                onClick={() => void instance.submit(submit.form)}
              >
                <Label value={submit.label} />
              </button>
            )}
          </HostContext>
        )
      }
      onClose={() => void close()}
    >
      <div className="pui-surface">{body}</div>
    </Sheet>
  );
}
