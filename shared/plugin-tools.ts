// 插件操作（contributes.tools）的步骤语言：清单里只能写声明，由宿主逐步执行，插件代码不进服务端。
// 没有循环、没有运算、步数与体积都有上限；引用只能指向输入、今天、本位币与前面步骤的结果。
// 这里只管结构与引用是否成立，集合与权限的核对也在内；执行见 worker/plugins/tools.ts。

export type ToolStepUse = 'find' | 'absent' | 'put' | 'subscriptions' | 'person' | 'currency' | 'split' | 'sum' | 'join' | 'ledger';
export type ToolStep = { use: ToolStepUse; as?: string } & Record<string, unknown>;
type Issue = { path: string; code: string };

export const MAX_TOOLS = 8;
export const MAX_TOOL_STEPS = 16;
export const MAX_TOOL_SUMMARY = 12;
export const TOOL_MAX_BYTES = 16 * 1024;
export const TOOL_DESCRIPTION_MAX = 280;
const EXPR_MAX_DEPTH = 10;
const NAME_RE = /^[a-z][a-zA-Z0-9]{0,31}$/;
const PATH_RE = /^[a-zA-Z][a-zA-Z0-9_]{0,47}(?:\.[a-zA-Z_][a-zA-Z0-9_]{0,47}){0,5}$/;
/** 不必声明就能引用的根；item 只在 $each 的 value 里有 */
export const TOOL_ROOTS: readonly string[] = ['input', 'today', 'base'];
const RESERVED: ReadonlySet<string> = new Set([...TOOL_ROOTS, 'item', 'constructor', 'prototype']);

interface StepSpec {
  required: readonly string[];
  optional?: readonly string[];
  /** 结果里能引用的字段；没有结果的步骤不给 */
  gives?: readonly string[];
  data?: readonly string[];
  writes?: readonly string[];
}
export const TOOL_STEPS: Readonly<Record<ToolStepUse, StepSpec>> = {
  find: { required: ['collection', 'ref', 'by'], optional: ['where'], gives: ['id', 'data'], writes: ['plugin:records'] },
  absent: { required: ['collection', 'same'], optional: ['where', 'not'], writes: ['plugin:records'] },
  put: { required: ['collection', 'data'], optional: ['id'], gives: ['id', 'data'], writes: ['plugin:records'] },
  subscriptions: { required: [], optional: ['refs', 'within', 'shareable', 'min'], gives: ['ids', 'names', 'items'], data: ['subscriptions:summary'] },
  person: { required: ['ref'], gives: ['id', 'name', 'key'], data: ['people:summary'] },
  currency: { required: ['value'], gives: ['code'] },
  split: {
    required: ['total', 'currency', 'over'],
    optional: ['weights', 'manual'],
    gives: ['total', 'parts', 'manual'],
    data: ['subscriptions:summary', 'fx:rates'],
  },
  sum: { required: ['of', 'currency'], optional: ['only'], gives: ['total'] },
  join: {
    required: ['subscriptions', 'person', 'amounts', 'currency', 'billEvery', 'seats'],
    optional: ['total'],
    gives: ['links', 'person', 'parts', 'total'],
    data: ['subscriptions:summary', 'people:summary', 'share:summary', 'share:collections'],
    writes: ['proposal:write'],
  },
  ledger: { required: ['action', 'args'], gives: ['subscriptionId', 'memberId', 'receiptId'], writes: ['proposal:write'] },
};
/** 与 worker/plugins/proposals.ts 的 PROPOSAL_ACTIONS 一致（测试核对） */
export const TOOL_LEDGER_ACTIONS: readonly string[] = [
  'create_subscription',
  'update_subscription',
  'record_payment',
  'record_receivable',
  'set_share',
  'save_share_member',
];

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const EXPR_KEYS: Readonly<Record<string, readonly string[]>> = { $: ['or'], $if: ['is', 'then', 'else'], $each: ['value'], $id: [] };

/** 校验一个表达式并收集它引用的根；known 给出每个绑定能引用的字段（undefined 表示不限） */
export function checkExpr(v: unknown, path: string, issues: Issue[], known: ReadonlyMap<string, readonly string[] | undefined>, depth = 0): void {
  const bad = (code: string, at = path) => void issues.push({ path: at, code });
  if (depth > EXPR_MAX_DEPTH) return bad('too-deep');
  if (Array.isArray(v)) return v.forEach((x, i) => checkExpr(x, `${path}[${i}]`, issues, known, depth + 1));
  if (!isObject(v)) return v === undefined || typeof v === 'function' ? bad('invalid-expression') : undefined;
  const ops = Object.keys(v).filter((k) => k.startsWith('$'));
  if (!ops.length) {
    for (const [k, x] of Object.entries(v)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') bad('forbidden-key', `${path}.${k}`);
      else checkExpr(x, `${path}.${k}`, issues, known, depth + 1);
    }
    return;
  }
  const op = ops[0];
  if (ops.length > 1 || !Object.hasOwn(EXPR_KEYS, op)) return bad('invalid-expression');
  for (const k of Object.keys(v)) if (k !== op && !EXPR_KEYS[op].includes(k)) bad('unknown-key', `${path}.${k}`);
  if (op === '$') {
    if (typeof v.$ !== 'string' || !PATH_RE.test(v.$)) return bad('invalid-reference');
    const [root, field] = v.$.split('.');
    if (!known.has(root)) return bad('unknown-reference');
    const fields = known.get(root);
    if (fields && field !== undefined && !fields.includes(field)) return bad('unknown-reference');
    if (v.or !== undefined) checkExpr(v.or, `${path}.or`, issues, known, depth + 1);
  } else if (op === '$if') {
    checkExpr(v.$if, `${path}.$if`, issues, known, depth + 1);
    for (const k of ['is', 'then', 'else']) if (v[k] !== undefined) checkExpr(v[k], `${path}.${k}`, issues, known, depth + 1);
  } else if (op === '$each') {
    if (known.has('item')) return bad('nested-each');
    checkExpr(v.$each, `${path}.$each`, issues, known, depth + 1);
    checkExpr(v.value, `${path}.value`, issues, new Map([...known, ['item', undefined]]), depth + 1);
  } else if (typeof v.$id !== 'string' || !/^[a-z]{0,8}$/.test(v.$id)) bad('invalid-expression');
}

/** 逐步校验；返回全部步骤之后可引用的绑定，供 summary 使用 */
export function checkSteps(
  raw: unknown,
  path: string,
  issues: Issue[],
  inputFields: readonly string[],
): { steps: ToolStep[]; known: Map<string, readonly string[] | undefined> } {
  const known = new Map<string, readonly string[] | undefined>([
    ['input', inputFields],
    ['today', []],
    ['base', []],
  ]);
  const steps: ToolStep[] = [];
  if (!Array.isArray(raw) || !raw.length || raw.length > MAX_TOOL_STEPS) {
    issues.push({ path, code: 'invalid-steps' });
    return { steps, known };
  }
  raw.forEach((x, i) => {
    const p = `${path}[${i}]`;
    if (!isObject(x) || typeof x.use !== 'string' || !Object.hasOwn(TOOL_STEPS, x.use)) return void issues.push({ path: `${p}.use`, code: 'unknown-value' });
    const use = x.use as ToolStepUse;
    const spec = TOOL_STEPS[use];
    const allowed = [...spec.required, ...(spec.optional ?? [])];
    for (const k of Object.keys(x)) if (k !== 'use' && k !== 'as' && !allowed.includes(k)) issues.push({ path: `${p}.${k}`, code: 'unknown-key' });
    for (const k of spec.required) if (x[k] === undefined) issues.push({ path: `${p}.${k}`, code: 'required' });
    for (const k of ['collection', 'by', 'action']) if (allowed.includes(k) && typeof x[k] !== 'string') issues.push({ path: `${p}.${k}`, code: 'not-string' });
    if (use === 'ledger' && !TOOL_LEDGER_ACTIONS.includes(x.action as string)) issues.push({ path: `${p}.action`, code: 'unknown-value' });
    if (use === 'ledger' && x.args !== undefined && (!isObject(x.args) || ['$', '$if', '$each', '$id'].some((k) => k in (x.args as object))))
      issues.push({ path: `${p}.args`, code: 'not-object' });
    if (use === 'put' && !isObject(x.data)) issues.push({ path: `${p}.data`, code: 'not-object' });
    if (use === 'subscriptions' && x.refs === undefined && x.within === undefined) issues.push({ path: `${p}.refs`, code: 'required' });
    if (x.shareable !== undefined && typeof x.shareable !== 'boolean') issues.push({ path: `${p}.shareable`, code: 'not-boolean' });
    if (x.min !== undefined && !(Number.isInteger(x.min) && (x.min as number) >= 1 && (x.min as number) <= 50))
      issues.push({ path: `${p}.min`, code: 'invalid-number' });
    if (use === 'absent' && !(Array.isArray(x.same) && x.same.length && x.same.every((s) => isObject(s) && typeof s.field === 'string' && 'value' in s)))
      issues.push({ path: `${p}.same`, code: 'invalid-same' });
    for (const k of ['where', 'not']) if (x[k] !== undefined && !isObject(x[k])) issues.push({ path: `${p}.${k}`, code: 'not-object' });
    for (const k of allowed) if (x[k] !== undefined) checkExpr(x[k], `${p}.${k}`, issues, known);
    if (x.as !== undefined) {
      if (typeof x.as !== 'string' || !NAME_RE.test(x.as) || RESERVED.has(x.as) || known.has(x.as) || !spec.gives)
        issues.push({ path: `${p}.as`, code: 'invalid-name' });
      else known.set(x.as, spec.gives);
    }
    steps.push(x as ToolStep);
  });
  if (!steps.some((s) => s.use === 'put' || s.use === 'join' || s.use === 'ledger')) issues.push({ path, code: 'no-effect' });
  return { steps, known };
}

/** 这些步骤用到的读写权限 */
export function toolNeeds(steps: readonly ToolStep[]): { data: string[]; writes: string[] } {
  const pick = (k: 'data' | 'writes') => [...new Set(steps.flatMap((s) => TOOL_STEPS[s.use][k] ?? []))];
  return { data: pick('data'), writes: pick('writes') };
}

/** 一个操作会动到账本的哪些动作：升级时新用到的动作算风险扩大 */
export const toolLedgerActions = (steps: readonly ToolStep[]): string[] => [
  ...new Set(steps.flatMap((s) => (s.use === 'join' ? ['set_share', 'save_share_member'] : s.use === 'ledger' ? [String(s.action)] : []))),
];

export interface ExprScope {
  vars: Record<string, unknown>;
  newId: (prefix: string) => string;
}
const EACH_MAX = 50;
const has = (v: unknown) => v !== undefined && v !== null && v !== false;
const eq = (a: unknown, b: unknown) => a === b || (typeof a === 'object' && JSON.stringify(a) === JSON.stringify(b));

/** 条件是否成立：算出来有值且不是 false */
export const exprHolds = (cond: unknown, scope: ExprScope): boolean => has(evalExpr(cond, scope));

/** 求值：找不到的引用是 undefined，对象与数组里的 undefined 一律省去 */
export function evalExpr(v: unknown, scope: ExprScope): unknown {
  if (Array.isArray(v)) return v.map((x) => evalExpr(x, scope)).filter((x) => x !== undefined);
  if (!isObject(v)) return v;
  if ('$' in v) {
    let cur: unknown = scope.vars;
    for (const k of String(v.$).split('.')) cur = isObject(cur) && Object.hasOwn(cur, k) ? cur[k] : undefined;
    return cur === undefined && v.or !== undefined ? evalExpr(v.or, scope) : cur;
  }
  if ('$if' in v) {
    const test = evalExpr(v.$if, scope);
    const ok = v.is === undefined ? has(test) : eq(test, evalExpr(v.is, scope));
    return evalExpr(ok ? v.then : v.else, scope);
  }
  if ('$each' in v) {
    const list = evalExpr(v.$each, scope);
    if (!Array.isArray(list)) return undefined;
    // 超出就停下，不悄悄截掉后面的
    if (list.length > EACH_MAX) throw new Error(`a list may have at most ${EACH_MAX} items`);
    return list.map((item) => evalExpr(v.value, { ...scope, vars: { ...scope.vars, item } })).filter((x) => x !== undefined);
  }
  if ('$id' in v) return scope.newId(String(v.$id));
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v)) {
    const y = evalExpr(x, scope);
    if (y !== undefined) out[k] = y;
  }
  return out;
}
