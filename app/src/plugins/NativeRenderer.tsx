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
  type ReactNode,
} from 'react';
import { addDays, diffDays } from '../../../shared/billing.ts';
import { cnDateAuto, cnDateFull, currencyDecimals, money, monthLabel } from '../../../shared/format.ts';
import { t } from '../../../shared/i18n.ts';
import type { NodeOf, TimelineRowSpec, UILabel, UINode } from '../../../shared/plugin-ui.ts';
import type { Person, Subscription } from '../../../shared/types.ts';
import { DatePicker } from '../components/DatePicker.tsx';
import { Panel } from '../components/DetailKit.tsx';
import { MoneyInput, Seg, useWidth } from '../components/inputs.tsx';
import { SubIcon } from '../components/marks.tsx';
import { ask, Sheet, tipProps } from '../components/overlays.tsx';
import { PersonAvatar } from '../components/PersonAvatar.tsx';
import { Cell, Group, Metric, MetricCards, Toolbar } from '../components/ui.tsx';
import { toast } from '../toast.ts';
import { pct, TimelineAxis } from '../views/carpool/Members.tsx';
import { useTimelinePan } from '../views/member-timeline-pan.ts';
import type { FieldKind, FieldRef } from './form-state.ts';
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

export interface EntityResolver {
  /** 只解析得到该插件投影内的实体；解析不到画中性占位 */
  subscription(id: string): Pick<Subscription, 'name' | 'icon' | 'url' | 'category'> | undefined;
  person(id: string): Person | undefined;
}

interface Host {
  instance: SurfaceInstance;
  entities: EntityResolver;
  today: string;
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

function EntityName({ type, id, name }: { type: 'sub' | 'person'; id?: string; name?: string }) {
  const { entities } = use(HostContext);
  const hit = id === undefined ? undefined : type === 'sub' ? entities.subscription(id) : entities.person(id);
  return <span>{hit?.name ?? name ?? '—'}</span>;
}

const tone = (t: string | undefined) => (t && t !== 'default' ? `pui-tone-${t}` : undefined);

function MoneyText({ node }: { node: NodeOf<'Money'> }) {
  let text = '—';
  if (node.value !== null) {
    text = money(node.value, node.currency, { sign: node.sign });
    if (node.approx) text = `≈ ${text}`;
    // 有一部分算不出来：不能当成完整合计
    if (node.incomplete) text = `${text} + —`;
  }
  return <span className={`num ${tone(node.tone) ?? ''}`}>{text}</span>;
}

function DateText({ node }: { node: NodeOf<'Date'> }) {
  const { today } = use(HostContext);
  const v = node.value;
  return <span>{v === null ? '—' : node.style === 'full' ? cnDateFull(v) : node.style === 'month' ? monthLabel(v.slice(0, 7)) : cnDateAuto(v, today)}</span>;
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

type InputNode = NodeOf<'MoneyField'> | NodeOf<'TextField'> | NodeOf<'DateField'>;

function FieldControl({ node, formId }: { node: InputNode; formId: string }) {
  const { instance, entities } = use(HostContext);
  const kind: FieldKind = node.type === 'MoneyField' ? 'money' : node.type === 'DateField' ? 'date' : 'text';
  const ref: FieldRef = { name: node.name, item: node.item, kind };
  const draft = useDraft(formId, ref) as string | undefined;
  const label = typeof node.label === 'string' ? node.label : ((node.item && entities.subscription(node.item)?.name) ?? node.name);
  if (node.type === 'DateField') return <DatePicker value={draft} ariaLabel={label} onChange={(v) => instance.change(formId, ref, v, { immediate: true })} />;
  const composition = {
    onCompositionStart: () => instance.compose(formId, ref, true),
    onCompositionEnd: () => instance.compose(formId, ref, false),
  };
  if (node.type === 'TextField')
    return (
      <input
        aria-label={label}
        value={draft ?? ''}
        placeholder={node.placeholder}
        maxLength={500}
        onChange={(e) => instance.change(formId, ref, e.target.value)}
        {...composition}
      />
    );
  const { placeholder, currency } = node;
  return (
    <MoneyInput
      ccy={currency}
      aria-label={label}
      className="num"
      value={draft ?? ''}
      placeholder={typeof placeholder === 'number' ? placeholder.toFixed(currencyDecimals(currency)) : (placeholder ?? undefined)}
      onChange={(e) => {
        // 只收数字与一个小数点：画面上的字就是要提交的数
        if (/^\d{0,12}(\.\d{0,8})?$/.test(e.target.value)) instance.change(formId, ref, e.target.value);
      }}
      {...composition}
    />
  );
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
  if (formId === null) return null;
  return (
    <Group>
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

const isField = (node: UINode) =>
  (node.type === 'MoneyField' || node.type === 'DateField' || node.type === 'TextField') && (node as InputNode).label !== undefined;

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

// ---------- 时间线 ----------
type Window = { start: string; end: string; totalDays: number; viewDays: number; maxOffset: number };
const VIEW_DAYS = 456;

function Track({ track, win, today }: { track: TimelineRowSpec['track']; win: Window; today: string }) {
  // 气泡在别处渲染，拿不到这里的上下文，要带过去
  const host = use(HostContext);
  if (!track) return <span />;
  if (track.state === 'vacant') return <span className="mt-viewport mt-track vacant" />;
  return (
    <span className={`mt-viewport mt-track ${track.state === 'exempt' ? 'exempt' : ''}`}>
      <span className="mt-inner">
        {track.segments?.map((g) => {
          const from = g.from < win.start ? win.start : g.from;
          const until = g.until > win.end ? win.end : g.until;
          if (until < from) return null;
          return (
            <i
              key={`${g.from}-${g.kind}`}
              className={`mt-seg ${g.kind}`}
              style={{ '--mt-left': `${pct(from, win)}%`, '--mt-width': `${Math.max(0.6, pct(addDays(until, 1), win) - pct(from, win))}%` } as CSSProperties}
              {...tipProps(() => (
                <HostContext value={host}>
                  {g.tip !== undefined && (
                    <b>
                      <Label value={g.tip} />
                    </b>
                  )}
                  <div>
                    {cnDateFull(g.from)} – {cnDateFull(g.until)}
                  </div>
                </HostContext>
              ))}
            />
          );
        })}
        {today >= win.start && today <= win.end && <i className="mt-today" style={{ '--mt-left': `${pct(today, win)}%` } as CSSProperties} />}
      </span>
    </span>
  );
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
  const interactive = activate && {
    tabIndex: 0,
    'aria-expanded': group ? !folded : undefined,
    'aria-busy': busy || undefined,
    onClick: activate,
    onKeyDown: (e: React.KeyboardEvent) => {
      if (e.target !== e.currentTarget || (e.key !== 'Enter' && e.key !== ' ')) return;
      e.preventDefault();
      activate();
    },
  };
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
      <tr role="row" className="car-member-row pui-group" {...interactive}>
        <td role="cell">
          {name} {meta} {status}
        </td>
      </tr>
    ) : (
      <div className="car-group-head pui-group" role="button" {...interactive}>
        {name} {meta} {status}
      </div>
    );
  const chip = <span className={`car-member-chip ${row.kind === 'vacant' ? 'vacancy' : ''} ${row.kind === 'child' ? 'pui-child' : ''}`}>{name}</span>;
  return wide ? (
    <tr role="row" className="car-member-row" {...interactive}>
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
    <div className="member" role={activate ? 'button' : undefined} {...interactive}>
      <div className="member-info">
        {chip}
        <div className="muted member-dates">{meta}</div>
      </div>
      <div className="member-amount num">{status}</div>
      {track}
    </div>
  );
});

function Timeline({ node }: { node: NodeOf<'Timeline'> }) {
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
          <table role="table" className="car-member-table">
            <thead role="rowgroup">
              <tr role="row" className="table-head">
                <th role="columnheader">{column(0)}</th>
                <th role="columnheader">{column(1)}</th>
                <th role="columnheader" className="mt-head">
                  <TimelineAxis win={win} />
                </th>
                <th role="columnheader">{column(2)}</th>
              </tr>
            </thead>
            <tbody role="rowgroup">{rows}</tbody>
          </table>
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

// ---------- 节点分派 ----------
const NodeView = memo(function NodeView({ node, path }: { node: UINode; path: string }): ReactNode {
  const { instance, entities } = use(HostContext);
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
          {children()}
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
          label={<Label value={n.label} />}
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
    case 'SubIcon': {
      const sub = entities.subscription((node as NodeOf<'SubIcon'>).id);
      return sub ? <SubIcon sub={sub} size={24} /> : <span className="pui-unknown" aria-hidden="true" />;
    }
    case 'SubName':
      return <EntityName type="sub" id={(node as NodeOf<'SubName'>).id} />;
    case 'PersonName': {
      const n = node as NodeOf<'PersonName'>;
      const person = (n.id && entities.person(n.id)) || { id: '', name: n.name ?? '' };
      return (
        <span className="icon-text">
          <PersonAvatar p={person} size={24} />
          <span className="text-ellipsis">{person.name || '—'}</span>
        </span>
      );
    }
    case 'Button':
      return <Button node={node as NodeOf<'Button'>} path={path} />;
    case 'Seg':
      return <SegNode node={node as NodeOf<'Seg'>} />;
    case 'Tabs':
      return <Tabs node={node as NodeOf<'Tabs'>} path={path} />;
    case 'Form':
      return <Form node={node as NodeOf<'Form'>} path={path} />;
    case 'MoneyField':
    case 'DateField':
    case 'TextField':
      return <Field node={node as InputNode} />;
    case 'CheckList':
      return <CheckList node={node as NodeOf<'CheckList'>} />;
    case 'Timeline':
      return <Timeline node={node as NodeOf<'Timeline'>} />;
    case 'Metrics':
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
  frame: 'sheet' | 'page';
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
  const host = useMemo(() => ({ instance, entities, today }), [instance, entities, today]);
  const root = snap.tree;
  const sheet = root?.type === 'Sheet' ? (root as NodeOf<'Sheet'>) : undefined;
  const submit = sheet?.submit;
  const page = header && root?.type === 'Page' ? (root as NodeOf<'Page'>) : undefined;
  const close = async () => {
    if (instance.isDirty() && !(await ask(text('discard'), { ok: text('discardOk') }))) return;
    instance.close();
    onClose?.();
  };
  const body = (
    <HostContext value={host}>
      {snap.status !== 'ready' && (
        <div className="pui-status" role="status">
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
      <p className="pui-source">{text('source', { name: pluginName, id: instance.host.pluginId })}</p>
    </HostContext>
  );
  if (frame === 'page') {
    if (!header) return <div className="pui-surface">{body}</div>;
    return (
      <>
        <HostContext value={host}>
          {header(page?.title !== undefined ? <Label value={page.title} /> : undefined, page?.toolbar && <Nodes list={page.toolbar} path="root.toolbar" />)}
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
      title={<HostContext value={host}>{sheet?.title !== undefined ? <Label value={sheet.title} /> : pluginName}</HostContext>}
      actions={
        sheet?.head && (
          <HostContext value={host}>
            <Nodes list={sheet.head} path="head" />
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
