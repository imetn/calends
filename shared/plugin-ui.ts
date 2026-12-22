// 插件原生 UI 的唯一节点表：宿主按它校验并逐字段重建 Worker 给出的界面描述，类型也从这里推导。
// 属性只表达语义（没有 style、class、颜色、像素、HTML、URL）。与浏览器和服务端接口无关。
// 拒绝整棵树：未知节点、原型键、控制字符、超限、已知属性类型不对。丢弃并记警告：未知属性；可交互行缺 key 时丢那一行。
import { FORBIDDEN_KEYS, hasControlChar, PLUGIN_ICONS } from './plugin-contract.ts';

export const UI_LIMITS = {
  /** 序列化后的 UTF-8 字节数 */
  bytes: 256 * 1024,
  nodes: 4000,
  depth: 16,
  text: 500,
  /** 单个列表（行、项、分段等）的条数 */
  list: 1000,
  treesPerSecond: 10,
  forms: 16,
} as const;

export interface UIIssue {
  path: string;
  code: string;
}

/** 校验通过的节点。具体属性见 NodeOf<类型> */
export interface UINode {
  type: NodeType;
  key?: string;
  children?: UINode[];
}

interface Cx {
  nodes: number;
  warnings: UIIssue[];
}

class Rejected {
  readonly path: string;
  readonly code: string;
  constructor(path: string, code: string) {
    this.path = path;
    this.code = code;
  }
}

/** 这一项（行、节点）不渲染，其余照常 */
const DROP = Symbol('drop');

type Schema<T> = (v: unknown, path: string, depth: number, cx: Cx) => T;
interface Optional<T> {
  optional: Schema<T>;
}
type Field = Schema<unknown> | Optional<unknown>;
type Fields = Record<string, Field>;
type ValueOf<F> = F extends Optional<infer T> ? T : F extends Schema<infer T> ? T : never;
type Shape<F extends Fields> = { [K in keyof F as F[K] extends Optional<unknown> ? never : K]: ValueOf<F[K]> } & {
  [K in keyof F as F[K] extends Optional<unknown> ? K : never]?: ValueOf<F[K]>;
};

const reject = (path: string, code: string): never => {
  throw new Rejected(path, code);
};
const opt = <T>(s: Schema<T>): Optional<T> => ({ optional: s });
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function plainObject(v: unknown, path: string): Record<string, unknown> {
  if (!isObject(v)) return reject(path, 'type');
  for (const k of Object.keys(v)) if (FORBIDDEN_KEYS.has(k)) reject(`${path}.${k}`, 'forbidden-key');
  return v;
}

const str =
  (max: number = UI_LIMITS.text, pattern?: RegExp): Schema<string> =>
  (v, path) => {
    if (typeof v !== 'string') return reject(path, 'type');
    if (v.length > max * 2 || [...v].length > max) return reject(path, 'too-long');
    if (hasControlChar(v)) return reject(path, 'control-char');
    if (pattern && !pattern.test(v)) return reject(path, 'pattern');
    return v;
  };
const text = str();
/** 实体、行、表单值等标识 */
const id = str(128);
const SEGMENT = /^[A-Za-z0-9_-]{1,64}$/;
const name: Schema<string> = (v, path, depth, cx) => {
  const s = str(64, SEGMENT)(v, path, depth, cx);
  return FORBIDDEN_KEYS.has(s) ? reject(path, 'forbidden-key') : s;
};
/** 字典的键（逐项字段的 item、列表项值）：不限字符集，只挡原型键 */
const dictKey: Schema<string> = (v, path, depth, cx) => {
  const s = id(v, path, depth, cx);
  return FORBIDDEN_KEYS.has(s) || !s ? reject(path, 'forbidden-key') : s;
};
const dayText = str(10, /^\d{4}-\d{2}-\d{2}$/);
/** 真实存在的日期：2026-02-31 这类会让宿主算出无效日期 */
const day: Schema<string> = (v, path, depth, cx) => {
  const s = dayText(v, path, depth, cx);
  const ms = Date.parse(`${s}T00:00:00Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === s ? s : reject(path, 'pattern');
};
const month = str(7, /^\d{4}-(0[1-9]|1[0-2])$/);
const currency = str(12, /^[A-Z0-9]{2,12}$/);
const handler = str(8, /^h\d{1,6}$/);
const bool: Schema<boolean> = (v, path) => (typeof v === 'boolean' ? v : reject(path, 'type'));
const finite: Schema<number> = (v, path) => (typeof v === 'number' && Number.isFinite(v) ? v : reject(path, 'type'));
const int: Schema<number> = (v, path) => (Number.isSafeInteger(v) && (v as number) >= 0 ? (v as number) : reject(path, 'type'));
const oneOf =
  <const T extends string>(...values: T[]): Schema<T> =>
  (v, path) =>
    values.includes(v as T) ? (v as T) : reject(path, 'enum');
/** 金额与日期：null 表示未知，画「—」，绝不当 0 */
const nullable =
  <T>(s: Schema<T>): Schema<T | null> =>
  (v, path, depth, cx) =>
    v === null ? null : s(v, path, depth, cx);

const list =
  <T>(item: Schema<T>, max: number = UI_LIMITS.list): Schema<T[]> =>
  (v, path, depth, cx) => {
    if (!Array.isArray(v)) return reject(path, 'type');
    if (v.length > max) return reject(path, 'too-many');
    const out: T[] = [];
    const keys = new Set<string>();
    v.forEach((x, i) => {
      const value = item(x, `${path}[${i}]`, depth, cx);
      if ((value as unknown) === DROP) return;
      const key = isObject(value) ? value.key : undefined;
      if (typeof key === 'string') {
        if (keys.has(key)) return void cx.warnings.push({ path: `${path}[${i}]`, code: 'duplicate-key' });
        keys.add(key);
      }
      out.push(value);
    });
    return out;
  };

const record =
  <T>(keys: Schema<string>, value: Schema<T>, max: number = UI_LIMITS.list): Schema<Record<string, T>> =>
  (v, path, depth, cx) => {
    const src = plainObject(v, path);
    const names = Object.keys(src);
    if (names.length > max) return reject(path, 'too-many');
    const out: Record<string, T> = {};
    for (const k of names) out[keys(k, `${path}.${k}`, depth, cx)] = value(src[k], `${path}.${k}`, depth, cx);
    return out;
  };

function fieldsInto(fields: Fields, src: Record<string, unknown>, out: Record<string, unknown>, path: string, depth: number, cx: Cx, skip: string[]) {
  for (const k of Object.keys(src)) if (!Object.hasOwn(fields, k) && !skip.includes(k)) cx.warnings.push({ path: `${path}.${k}`, code: 'unknown-prop' });
  for (const [k, field] of Object.entries(fields)) {
    const optional = typeof field !== 'function';
    const v = src[k];
    if (v === undefined) {
      if (!optional) reject(`${path}.${k}`, 'required');
      continue;
    }
    const value = (optional ? field.optional : field)(v, `${path}.${k}`, depth, cx);
    if (value !== DROP) out[k] = value;
    else if (!optional) reject(`${path}.${k}`, 'required');
  }
}

const object =
  <F extends Fields>(fields: F): Schema<Shape<F>> =>
  (v, path, depth, cx) => {
    const out: Record<string, unknown> = {};
    fieldsInto(fields, plainObject(v, path), out, path, depth, cx, []);
    return out as Shape<F>;
  };

/** 列表行：没有 key 就不渲染这一行 */
const keyedRow =
  <F extends Fields>(fields: F): Schema<Shape<F> & { key: string }> =>
  (v, path, depth, cx) => {
    const src = plainObject(v, path);
    if (typeof src.key !== 'string' || !src.key) {
      cx.warnings.push({ path, code: 'missing-key' });
      return DROP as never;
    }
    return object({ ...fields, key: id })(src, path, depth, cx) as unknown as Shape<F> & { key: string };
  };

const node =
  (only?: readonly string[]): Schema<UINode> =>
  (v, path, depth, cx) => {
    const src = plainObject(v, path);
    const type = src.type;
    if (typeof type !== 'string' || !Object.hasOwn(NODES, type)) return reject(path, 'unknown-node');
    if (only && !only.includes(type)) return reject(path, 'node-not-allowed');
    if (++cx.nodes > UI_LIMITS.nodes) return reject(path, 'too-many-nodes');
    if (depth >= UI_LIMITS.depth) return reject(path, 'too-deep');
    const def: NodeDef = NODES[type as NodeType];
    if (def.interactive && src[def.interactive] !== undefined && (typeof src.key !== 'string' || !src.key)) {
      cx.warnings.push({ path, code: 'missing-key' });
      return DROP as never;
    }
    const out: Record<string, unknown> = { type };
    if (src.key !== undefined) out.key = id(src.key, `${path}.key`, depth, cx);
    fieldsInto(def.props, src, out, path, depth + 1, cx, def.children ? ['type', 'key', 'children'] : ['type', 'key']);
    const broken = def.check?.(out);
    if (broken) return reject(path, broken);
    if (def.children && src.children !== undefined) {
      const children = Array.isArray(src.children) ? src.children : [src.children];
      out.children = list(node())(children, `${path}.children`, depth + 1, cx);
    }
    return out as unknown as UINode;
  };
const anyNode = node();
const nodes = list(anyNode);

// ---------- 复合属性 ----------

/** 文案模板里能放的值 */
const templateVar = node(['Money', 'Date', 'SubName', 'PersonName']);
const templateShape = object({ template: text, vars: record(str(32, /^[A-Za-z][A-Za-z0-9_]{0,31}$/), templateVar, 16) });
/** 同一个变量最多写两次：每写一次就多画一个节点，而节点数只按 vars 计一次 */
const TEMPLATE_REPEATS = 2;
const template: Schema<{ template: string; vars: Record<string, UINode> }> = (v, path, depth, cx) => {
  const out = templateShape(v, path, depth, cx);
  for (const k of Object.keys(out.vars)) if (out.template.split(`{${k}}`).length - 1 > TEMPLATE_REPEATS) reject(`${path}.template`, 'too-many');
  return out;
};
export type UILabel = string | { template: string; vars: Record<string, UINode> };
const label: Schema<UILabel> = (v, path, depth, cx) => (typeof v === 'string' ? text(v, path, depth, cx) : template(v, path, depth, cx));

export const TONES = ['default', 'muted', 'gain', 'loss', 'warn', 'stop', 'done'] as const;
const tone = oneOf(...TONES);

type Scalar = string | number | boolean | null;
export type UIValue = Scalar | UIValue[] | { [key: string]: UIValue };
/** 表单值：标量、字符串列表、最多两层字典 */
const formValue =
  (nest: number): Schema<UIValue> =>
  (v, path, depth, cx) => {
    if (v === null || typeof v === 'boolean') return v;
    if (typeof v === 'number') return finite(v, path, depth, cx);
    if (typeof v === 'string') return text(v, path, depth, cx);
    if (Array.isArray(v)) return list(id)(v, path, depth, cx);
    if (nest <= 0) return reject(path, 'too-deep');
    return record(dictKey, formValue(nest - 1))(v, path, depth, cx);
  };
const formValues = record(name, formValue(2), 200);

/** 字段错误：字段名 -> 文案，逐项字段是字段名 -> { item: 文案 }；`_` 是整张表单的错误 */
const fieldError: Schema<string | Record<string, string>> = (v, path, depth, cx) =>
  typeof v === 'string' ? text(v, path, depth, cx) : record(dictKey, text)(v, path, depth, cx);
const errorName = str(64, SEGMENT);

const money = finite;
const field = { name, item: opt(dictKey), label: opt(label) };

/** 选项值：和表单里的字符串、列表项值同一规则 */
const options = list(object({ value: dictKey, label }), 200);
/** 下拉与菜单里的名称只能是纯文字：宿主的选择器按字符串搜索与朗读 */
const textOptions = list(object({ value: dictKey, label: text }), 200);
const person = { id: opt(id), name: opt(text) };
const personRef = object(person);

/** 能放进列表项右侧的字段 */
const FIELD_NODES = ['MoneyField', 'DateField', 'TextField', 'NumberField', 'CurrencyField', 'SelectField', 'ToggleField', 'StepperField'] as const;
const trailing: Schema<UINode> = (v, path, depth, cx) => {
  const out = node([...FIELD_NODES, 'Text'])(v, path, depth, cx);
  if ((FIELD_NODES as readonly string[]).includes(out.type) && !(out as { item?: string }).item) return reject(path, 'item-required');
  return out;
};

const segment = object({ from: day, until: day, kind: oneOf('owner', 'paid', 'due', 'future', 'unused', 'waived'), tip: opt(label) });
/** segments 由插件给；只给 subscriptionId 时宿主按扣款历史算 */
const track = object({ state: opt(oneOf('exempt', 'vacant')), segments: opt(list(segment, 200)), subscriptionId: opt(id) });
const tableColumn = object({ label, align: opt(oneOf('start', 'end')) });
const tableRow = keyedRow({ heading: opt(label), cells: opt(list(node(), 6)), onPress: opt(handler) });
/** 时间窗最长十年：宿主按月生成刻度，跨度由插件说了算就能卡死页面 */
const TIMELINE_MAX_DAYS = 3660;
const windowShape = object({ start: day, end: day });
const timeWindow: Schema<{ start: string; end: string }> = (v, path, depth, cx) => {
  const w = windowShape(v, path, depth, cx);
  const days = (Date.parse(w.end) - Date.parse(w.start)) / 86_400_000;
  const years = w.start >= '1900' && w.end < '2200';
  return years && days >= 0 && days <= TIMELINE_MAX_DAYS ? w : reject(path, 'range');
};
const timelineRow = keyedRow({
  kind: oneOf('group', 'item', 'child', 'vacant'),
  name: opt(nodes),
  meta: opt(nodes),
  status: opt(nodes),
  track: opt(track),
  onPress: opt(handler),
  action: opt(node(['Button'])),
});

interface NodeDef {
  props: Fields;
  children?: boolean;
  /** 跨属性的约束；返回错误码 */
  check?: (out: Record<string, unknown>) => string | undefined;
  /** 带这个事件的节点是可交互行，必须有 key */
  interactive?: string;
}

const define = <const T extends Record<string, NodeDef>>(table: T) => table;

export const NODES = define({
  Page: { props: { title: opt(label), toolbar: opt(nodes) }, children: true },
  Sheet: {
    props: {
      title: opt(label),
      head: opt(nodes),
      foot: opt(nodes),
      submit: opt(object({ form: name, label })),
      size: opt(oneOf('narrow', 'detail')),
    },
    children: true,
  },
  Panel: { props: { title: opt(label), aside: opt(nodes) }, children: true },
  Group: { props: { title: opt(label), foot: opt(label) }, children: true },
  Cell: { props: { label, sub: opt(label), onPress: opt(handler) }, children: true, interactive: 'onPress' },
  Stack: { props: {}, children: true },
  Row: { props: { onPress: opt(handler) }, children: true, interactive: 'onPress' },
  Text: { props: { text: label, tone: opt(tone) } },
  Grid: { props: {}, children: true },
  Badge: { props: { text: label, tone: opt(tone) } },
  Hint: { props: { title: label, text } },
  Money: {
    props: {
      value: opt(nullable(money)),
      currency: opt(currency),
      /** 多币种合计：宿主按账本汇率折到本位币，折不了的部分按原币列出 */
      parts: opt(list(object({ value: nullable(money), currency }), 200)),
      sign: opt(bool),
      approx: opt(bool),
      incomplete: opt(bool),
      tone: opt(tone),
    },
    check: (m) => {
      const single = m.value !== undefined && m.currency !== undefined;
      return (m.parts === undefined ? single : m.value === undefined && m.currency === undefined) ? undefined : 'money-shape';
    },
  },
  Date: { props: { value: nullable(day), style: opt(oneOf('auto', 'full', 'month')) } },
  SubIcon: { props: { id } },
  SubName: { props: { id } },
  SubIcons: { props: { ids: list(id, 100) } },
  SubLink: { props: { id, text: opt(label) } },
  PersonName: { props: person },
  PersonAvatar: { props: person },
  PersonAvatars: { props: { people: list(personRef, 100) } },
  Button: { props: { label, onPress: opt(handler), primary: opt(bool) } },
  IconButton: { props: { icon: oneOf(...PLUGIN_ICONS), label: text, onPress: opt(handler) } },
  ConfirmButton: { props: { label, confirmLabel: opt(text), onPress: opt(handler) } },
  Menu: { props: { label: text, items: list(keyedRow({ label: text, onPress: opt(handler) }), 50) } },
  Seg: { props: { value: id, options: list(object({ value: id, label }), 8), onChange: opt(handler) } },
  Tabs: { props: { tabs: list(object({ value: id, label, children: nodes }), 8) } },
  Form: {
    props: {
      id: name,
      /** 由 Worker 运行时按 form(id, initial) 的声明盖上，只在宿主创建表单时生效 */
      initial: opt(formValues),
      errors: opt(record(errorName, fieldError, 200)),
      set: opt(object({ seq: int, values: formValues })),
      saved: opt(int),
      onSubmit: opt(handler),
      onChange: opt(handler),
    },
    children: true,
  },
  MoneyField: {
    props: {
      ...field,
      currency,
      placeholder: opt(nullable((v, path, depth, cx) => (typeof v === 'string' ? text(v, path, depth, cx) : money(v, path, depth, cx)))),
    },
  },
  DateField: { props: { ...field } },
  TextField: { props: { ...field, placeholder: opt(text) } },
  NoteField: { props: { ...field, placeholder: opt(text) } },
  NumberField: { props: { ...field, placeholder: opt(text) } },
  CurrencyField: { props: { ...field } },
  SelectField: { props: { ...field, options: textOptions } },
  ToggleField: { props: { ...field } },
  StepperField: { props: { ...field, min: opt(int), max: opt(int) } },
  ChipsField: { props: { ...field, options, multiple: opt(bool) } },
  SubPicker: { props: { ...field } },
  PersonPicker: { props: { ...field } },
  CheckList: {
    props: {
      name,
      title: opt(label),
      items: list(keyedRow({ value: dictKey, label, sub: opt(label), icon: opt(node(['SubIcon'])), trailing: opt(trailing) }), 500),
    },
  },
  Timeline: {
    props: {
      window: timeWindow,
      today: opt(day),
      columns: opt(list(label, 3)),
      pan: opt(bool),
      /** 卡片里的缩略形态：每行只有名称与轨道，没有刻度、列与折叠 */
      compact: opt(bool),
      rows: list(timelineRow),
    },
  },
  /** 月历：周起始日、语言与月份名由宿主按账本设置画，插件只给每天的几行内容 */
  MonthGrid: {
    props: {
      month,
      today: opt(day),
      selected: opt(day),
      days: opt(list(object({ date: day, lines: list(node(['Money', 'Text']), 2) }), 62)),
      onSelect: opt(handler),
      onMonthChange: opt(handler),
    },
  },
  Table: { props: { columns: list(tableColumn, 6), rows: list(tableRow) } },
  EntityCard: {
    props: {
      title: label,
      icon: opt(node(['SubIcon', 'SubIcons', 'PersonAvatar', 'PersonAvatars'])),
      badge: opt(node(['Badge'])),
      meta: opt(label),
      aside: opt(nodes),
      footer: opt(nodes),
      onPress: opt(handler),
    },
    children: true,
    interactive: 'onPress',
  },
  Empty: {
    props: {
      title: label,
      body: opt(label),
      kind: opt(oneOf('overview', 'files', 'subscriptions', 'wallet', 'calendar', 'report', 'carpool', 'people', 'proxy', 'due', 'tokens', 'search')),
    },
  },
  Metrics: { props: { items: list(object({ label, value: label, note: opt(label), tone: opt(tone) }), 8) } },
  Notice: { props: { text: label, tone: opt(tone) } },
});

export type NodeType = keyof typeof NODES;
export const NODE_TYPES = Object.keys(NODES) as NodeType[];
export type NodeOf<T extends NodeType> = UINode & { type: T } & Shape<(typeof NODES)[T]['props']>;
export type TimelineRowSpec = NodeOf<'Timeline'>['rows'][number];
export type CheckItemSpec = NodeOf<'CheckList'>['items'][number];

export type UIResult = { ok: true; tree: UINode | null; warnings: UIIssue[] } | { ok: false; issues: UIIssue[] };

/** 按节点表校验并重建。null 表示插件什么都不画 */
export function validateUITree(value: unknown): UIResult {
  if (value === null) return { ok: true, tree: null, warnings: [] };
  const cx: Cx = { nodes: 0, warnings: [] };
  try {
    const tree = anyNode(value, '$', 0, cx);
    return { ok: true, tree: (tree as unknown) === DROP ? null : tree, warnings: cx.warnings };
  } catch (e) {
    if (e instanceof Rejected) return { ok: false, issues: [{ path: e.path, code: e.code }] };
    throw e;
  }
}

/** 先查长度再解析 */
export function parseUITree(raw: unknown): UIResult {
  const fail = (code: string): UIResult => ({ ok: false, issues: [{ path: '$', code }] });
  if (typeof raw !== 'string') return fail('type');
  if (raw.length > UI_LIMITS.bytes || new TextEncoder().encode(raw).length > UI_LIMITS.bytes) return fail('too-large');
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return fail('json');
  }
  return validateUITree(value);
}
