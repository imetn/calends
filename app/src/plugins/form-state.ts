// 插件表单的值归宿主：这里只管草稿、版本号与取值，不碰 DOM 和消息。
// 打字零往返；每次输入令 rev 加 1。空值是 undefined，与 0 严格区分。逐项字段（name + item）存成字典。
import type { UINode, UIValue } from '../../../shared/plugin-ui.ts';

export type FieldKind = 'money' | 'number' | 'text' | 'date' | 'check' | 'toggle';
export interface FieldRef {
  name: string;
  item?: string;
  kind: FieldKind;
  placeholder?: number | string | null;
  /** 控件没值时实际显示的值（步进器的下限、币种的本位币）：画面上是什么就提交什么 */
  fallback?: string;
}
export type Draft = string | string[] | boolean | undefined;
export type FormValues = Record<string, UIValue>;

export const fieldId = (name: string, item?: string) => (item === undefined ? name : `${name}\u0000${item}`);

const EMPTY: string[] = [];
const INVALID = Symbol('invalid');
const isDict = (v: unknown): v is Record<string, UIValue> => !!v && typeof v === 'object' && !Array.isArray(v);
const own = (o: unknown, k: string): UIValue | undefined => (isDict(o) && Object.hasOwn(o, k) ? o[k] : undefined);

function toDraft(v: UIValue | undefined, kind: FieldKind): Draft {
  if (kind === 'check') return Array.isArray(v) ? (v as string[]) : EMPTY;
  if (kind === 'toggle') return v === true;
  if (typeof v === 'number') return String(v);
  return typeof v === 'string' ? v : undefined;
}

function parse(draft: Draft, kind: FieldKind): UIValue | undefined | typeof INVALID {
  if (kind === 'check') return (draft as string[] | undefined) ?? EMPTY;
  if (kind === 'toggle') return draft === true;
  const s = draft as string | undefined;
  if (kind === 'money' || kind === 'number') {
    if (!s?.trim()) return undefined;
    return Number.isFinite(Number(s)) ? Number(s) : INVALID;
  }
  return s ? s : undefined;
}

function assign(out: FormValues, name: string, item: string | undefined, value: UIValue | undefined) {
  if (item === undefined) {
    if (value === undefined) delete out[name];
    else out[name] = value;
    return;
  }
  const dict = isDict(out[name]) ? (out[name] as Record<string, UIValue>) : {};
  if (value === undefined) delete dict[item];
  else dict[item] = value;
  out[name] = dict;
}

export class FormState {
  readonly key: string;
  private readonly initial: FormValues;
  private readonly drafts = new Map<string, { name: string; item?: string; kind: FieldKind; draft: Draft }>();
  rev = 0;
  /** Worker 最近一次被告知的版本；-1 表示换了新 Worker，需要重发 */
  notifiedRev = 0;
  savedRev = 0;
  appliedSet = 0;
  appliedSaved = 0;
  errors: Record<string, string | Record<string, string>> = {};
  private localErrors = new Set<string>();
  /** 上次提交后改过的字段：插件给的旧错误不再显示，等下次提交重新判断 */
  private readonly touched = new Set<string>();
  /** 组字中的字段：不通知，也不接受远程覆盖 */
  readonly composing = new Set<string>();

  constructor(key: string, initial: FormValues) {
    this.key = key;
    this.initial = initial;
  }

  get dirty(): boolean {
    return this.rev > this.savedRev;
  }

  /** 控件显示的草稿 */
  draft(ref: FieldRef): Draft {
    const hit = this.drafts.get(fieldId(ref.name, ref.item));
    if (hit) return hit.draft ?? ref.fallback;
    const base = own(this.initial, ref.name);
    return toDraft(ref.item === undefined ? base : own(base, ref.item), ref.kind) ?? ref.fallback;
  }

  write(ref: FieldRef, draft: Draft): void {
    this.drafts.set(fieldId(ref.name, ref.item), { name: ref.name, item: ref.item, kind: ref.kind, draft });
    this.localErrors.delete(fieldId(ref.name, ref.item));
    this.touched.add(fieldId(ref.name, ref.item)).add('_');
    this.rev++;
  }

  error(name: string, item?: string): string | undefined {
    if (this.localErrors.has(fieldId(name, item))) return 'invalid';
    if (this.touched.has(fieldId(name, item))) return undefined;
    const e = Object.hasOwn(this.errors, name) ? this.errors[name] : undefined;
    if (item === undefined) return typeof e === 'string' ? e : undefined;
    return isDict(e) && Object.hasOwn(e, item) ? (e[item] as string) : undefined;
  }

  /** 已提交：旧错误作废，改动重新计起 */
  submitted(): void {
    this.errors = {};
    this.touched.clear();
  }

  /** 画得出、但读不成数字的草稿（如单独一个小数点）：标红并挡住提交，绝不当成空值 */
  markInvalid(fields: readonly FieldRef[]): boolean {
    this.localErrors = new Set(fields.filter((f) => parse(this.draft(f), f.kind) === INVALID).map((f) => fieldId(f.name, f.item)));
    return this.localErrors.size > 0;
  }

  /** 给 Worker 渲染用的完整值：初值上叠草稿（隐藏字段的值也保留） */
  values(): FormValues {
    const out = JSON.parse(JSON.stringify(this.initial)) as FormValues;
    for (const { name, item, kind, draft } of this.drafts.values()) {
      const v = parse(draft, kind);
      assign(out, name, item, v === INVALID ? undefined : v);
    }
    return out;
  }

  /** 提交快照：只含当前树里画出来的字段；逐项字段的字典总是存在 */
  snapshot(fields: readonly FieldRef[]): FormValues {
    const out: FormValues = {};
    for (const f of fields) {
      if (f.item !== undefined && !Object.hasOwn(out, f.name)) out[f.name] = {};
      const v = parse(this.draft(f), f.kind);
      if (v !== INVALID && v !== undefined) assign(out, f.name, f.item, v);
    }
    return out;
  }

  /** 应用插件的 form.set（调用方已确认版本没过期）；null 表示清空。返回是否有变化 */
  applySet(values: FormValues, fields: readonly FieldRef[]): boolean {
    let changed = false;
    const put = (name: string, item: string | undefined, v: UIValue) => {
      const known = fields.find((f) => f.name === name && f.item === item);
      const kind: FieldKind = known?.kind ?? (typeof v === 'number' ? 'money' : typeof v === 'boolean' ? 'toggle' : Array.isArray(v) ? 'check' : 'text');
      const ref = { name, item, kind };
      const next = v === null ? (kind === 'check' ? EMPTY : undefined) : toDraft(v, kind);
      if (JSON.stringify(next) === JSON.stringify(this.draft(ref))) return;
      this.drafts.set(fieldId(name, item), { ...ref, draft: next });
      changed = true;
    };
    for (const [name, v] of Object.entries(values)) {
      if (isDict(v)) for (const [item, x] of Object.entries(v)) put(name, item, x);
      else put(name, undefined, v);
    }
    if (changed) this.rev++;
    return changed;
  }
}

/** 遍历树里的节点（含列表行、项里嵌的节点）；表单数据本身不当节点看 */
export function walkNodes(value: unknown, visit: (node: UINode & Record<string, unknown>) => void): void {
  if (Array.isArray(value)) {
    for (const x of value) walkNodes(x, visit);
    return;
  }
  if (!isDict(value)) return;
  const node = value as unknown as UINode & Record<string, unknown>;
  if (typeof node.type === 'string') visit(node);
  for (const [k, v] of Object.entries(value)) if (k !== 'initial' && k !== 'set' && k !== 'errors') walkNodes(v, visit);
}

export function formNode(tree: UINode | null, formId: string): (UINode & Record<string, unknown>) | undefined {
  let found: (UINode & Record<string, unknown>) | undefined;
  walkNodes(tree, (n) => {
    if (n.type === 'Form' && n.id === formId) found ??= n;
  });
  return found;
}

const KINDS: Partial<Record<string, FieldKind>> = {
  MoneyField: 'money',
  NumberField: 'number',
  StepperField: 'number',
  TextField: 'text',
  NoteField: 'text',
  CurrencyField: 'text',
  SelectField: 'text',
  SubPicker: 'text',
  PersonPicker: 'text',
  ChipsField: 'text',
  DateField: 'date',
  ToggleField: 'toggle',
  CheckList: 'check',
};

/** 一个字段节点对应的表单字段；不是字段返回 undefined。baseCurrency 给没选过的币种字段 */
export function fieldRef(node: object, baseCurrency?: string): FieldRef | undefined {
  const n = node as Record<string, unknown>;
  let kind = KINDS[n.type as string];
  if (!kind) return undefined;
  if (n.type === 'ChipsField' && n.multiple) kind = 'check';
  const fallback = n.type === 'StepperField' ? String(n.min ?? 0) : n.type === 'CurrencyField' ? baseCurrency : undefined;
  return {
    name: n.name as string,
    item: n.item as string | undefined,
    kind,
    ...(n.placeholder !== undefined && { placeholder: n.placeholder as FieldRef['placeholder'] }),
    ...(fallback !== undefined && { fallback }),
  };
}

export function fieldsOf(tree: UINode | null, formId: string, baseCurrency?: string): FieldRef[] {
  const out: FieldRef[] = [];
  walkNodes(formNode(tree, formId), (n) => {
    const ref = fieldRef(n, baseCurrency);
    if (ref) out.push(ref);
  });
  return out;
}

/** 表单里宿主替用户算出来、用户正看着的数：字段占位里的自动金额与金额节点 */
export function autoAmounts(tree: UINode | null, formId: string): string {
  const out: unknown[] = [];
  walkNodes(formNode(tree, formId), (n) => {
    if (n.type === 'MoneyField') out.push([n.name, n.item ?? '', n.placeholder ?? null]);
    else if (n.type === 'Money') out.push([n.value, n.currency, n.parts]);
  });
  return JSON.stringify(out);
}
