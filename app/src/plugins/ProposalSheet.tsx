// 插件改账提案的确认卡：只展示宿主生成的动作、插件名与 dry_run 差异，插件不能塞任何文案进来。
// 多步组合提案按步分组列出动作、目标订阅与各自的差异，整批一次确认或拒绝。
// 打开后 500 ms 内确认按钮不可点（防点击劫持：插件页诱导用户连点时，确认卡刚弹出那下点不中）。
// 合租的改动逐项列出（角色、座位、起始日、收款基准、收费规则、每位成员的新增与调价、每笔收款与免收），金额与期次不截断；
// 本批会新建的名册人员单列一行。确认请求在途时关不掉（Esc、点遮罩都不算拒绝），免得前后端状态撕裂。
import { Fragment, useEffect, useState } from 'react';
import { cycleLabel as cycleText, LIFETIME_BILL_MONTHS } from '../../../shared/billing.ts';
import { cnDateFull, money } from '../../../shared/format.ts';
import { t as text, withoutOverlay, type Params } from '../../../shared/i18n.ts';
import type { AppState, Cycle } from '../../../shared/types.ts';
import { Sheet } from '../components/overlays.tsx';
import { Cell, Group } from '../components/ui.tsx';

/** 确认卡上的每个字都取宿主自带文案：插件语言包能改写 core.、editor. 等键，不能让它把「每年」写成「每月」 */
const t = (key: string, params?: Params) => withoutOverlay(() => text(key, params));
const cycleLabel = (c: Cycle) => withoutOverlay(() => cycleText(c));

export const CONFIRM_COOLDOWN_MS = 500;

/** 确认按钮何时可点：从卡片真正可见起算满 500 ms；页面切到后台重新计时。键盘与触摸一样受限（按钮是禁用态） */
export function useArmed(): boolean {
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = () => {
      clearTimeout(timer);
      setArmed(false);
      if (document.visibilityState === 'visible') timer = setTimeout(() => setArmed(true), CONFIRM_COOLDOWN_MS);
    };
    arm();
    document.addEventListener('visibilitychange', arm);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', arm);
    };
  }, []);
  return armed;
}

export interface ShareRuleView {
  fee: number;
  currency: string;
  billEvery: number;
}

/** 与服务端 ShareChange 同形：宿主算出的合租变化 */
export type ShareChange =
  | { kind: 'role'; before?: 'owner' | 'member'; after?: 'owner' | 'member' }
  | { kind: 'seats'; before?: number; after?: number }
  | { kind: 'since' | 'collectFrom'; before?: string; after?: string }
  | { kind: 'rule'; before?: ShareRuleView; after?: ShareRuleView }
  | {
      kind: 'memberAdded';
      member: string;
      exempt: boolean;
      fee?: number;
      currency?: string;
      billEvery?: number;
      joined?: string;
      firstPeriod?: 'prorate' | 'full' | 'free';
      firstAmount?: number;
      openingPeriods?: number;
      ownDay?: boolean;
      contactVia?: string;
      contact?: string;
      account?: string;
      source?: string;
      note?: string;
    }
  | { kind: 'memberFee'; member: string; fee: number; currency: string; billEvery: number; from?: string }
  | { kind: 'memberRule'; member: string; custom: boolean }
  | { kind: 'memberSchedule'; member: string; added: string[]; removed: string[] }
  | { kind: 'memberPerson'; member: string; personId: string }
  | { kind: 'receipt'; member: string; amount: number; currency: string; date: string; periods: string[]; note?: string }
  | { kind: 'waiver'; member: string; date: string; periods: string[]; note?: string };

/** 与服务端 PaymentChange 同形：新记的一笔付款 */
export interface PaymentChange {
  date: string;
  amount: number;
  currency: string;
  kind?: 'refund' | 'adjust' | 'failed';
  settled?: { amount: number; currency: string };
  methodId?: string;
  viaMethodId?: string;
  fundingMethodId?: string;
  funding?: Array<{ methodId: string; amount: number }>;
  periods?: string[];
  note?: string;
}

export interface PhaseChange {
  start: string;
  currency: string;
  state: 'added' | 'changed' | 'removed';
  diff: ProposalDiff[];
}

export interface ProposalDiff {
  field: string;
  before?: unknown;
  after?: unknown;
  added?: unknown[];
  removed?: unknown[] | number;
  phases?: PhaseChange[];
  payments?: PaymentChange[];
  settledPast?: number;
  share?: ShareChange[];
}

export type ProposalAction = 'create_subscription' | 'update_subscription' | 'record_payment' | 'record_receivable' | 'set_share' | 'save_share_member';
const ACTIONS: readonly ProposalAction[] = [
  'create_subscription',
  'update_subscription',
  'record_payment',
  'record_receivable',
  'set_share',
  'save_share_member',
];

export interface ProposalStep {
  action: ProposalAction;
  summary: { subscriptionId: string; subscriptionName: string; isNew: boolean };
  diff: ProposalDiff[];
  createdReceiptId?: string;
  createdMemberId?: string;
}

export interface ProposalView extends ProposalStep {
  proposalId: string;
  pluginId: string;
  pluginName: string;
  /** 旧服务器没有这一项：按单步处理 */
  steps?: ProposalStep[];
  /** 本批确认后会新建的名册人员 */
  createdPeople?: string[];
  expiresAt: string;
}

/** 插件提案可能改到的订阅字段 → 文案键。沿用编辑页与详情页已有的叫法 */
const FIELD_LABELS: Record<string, string> = {
  ...Object.fromEntries(
    ['name', 'price', 'currency', 'cycle', 'start', 'status', 'category', 'methodId', 'notes', 'tags', 'url', 'payments', 'phases', 'share'].map((k) => [
      k,
      `plugins.proposal.field.${k}`,
    ]),
  ),
  viaMethodId: 'editor.field.via',
  fundingMethodId: 'editor.field.source',
  paymentHistory: 'editor.field.method',
  account: 'editor.field.account',
  billing: 'editor.field.billing',
  billingStart: 'plugins.proposal.field.billingStart',
  bonus: 'editor.more.bonus',
  bundle: 'editor.more.bundle',
  cancelLeadDays: 'core.renewal.cancelLeadDays',
  chargeLeadDays: 'core.renewal.chargeLeadDays',
  contract: 'core.contract.title',
  end: 'core.import.end',
  expires: 'detail.renewal.expires',
  icon: 'editor.field.icon',
  intro: 'detail.intro.title',
  manageUrl: 'editor.field.manageUrl',
  nextDue: 'core.renewal.nextDue',
  perks: 'detail.perk.titleShort',
  priceHistory: 'detail.history',
  region: 'editor.field.region',
  remindDays: 'editor.more.remind',
  renewal: 'core.renewal.title',
  renewalHistory: 'core.renewal.title',
  settledBefore: 'plugins.proposal.field.settledBefore',
  settlement: 'editor.field.settlement',
  showOnPublic: 'editor.field.showDomain',
  stop: 'core.stop.title',
  trialEnd: 'editor.field.trialEnd',
};
const fieldLabel = (field: string) => (FIELD_LABELS[field] ? t(FIELD_LABELS[field]) : field);
/** 宿主内部字段，对用户没有意义 */
const HIDDEN_FIELDS = new Set(['id']);

/** 把内部标识换成账本里的名字所需的数据 */
export type ProposalLedger = Pick<AppState, 'methods' | 'subscriptions' | 'people'>;

/** 动作徽标：只认宿主已知的动作，未知的显示原样标识（不会来自插件文案，服务端已白名单） */
const actionLabel = (a: string) => ((ACTIONS as readonly string[]).includes(a) ? t(`plugins.proposal.action.${a}`) : a);

const isDate = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);

const methodName = (id: unknown, ledger?: ProposalLedger) => ledger?.methods.find((m) => m.id === id)?.name ?? String(id);
const METHOD_FIELDS = new Set(['methodId', 'viaMethodId', 'fundingMethodId']);
const labelled = (key: string, value: string | undefined) => value && `${t(key)} ${value}`;

/** 没有专门写法的值：逐项写出内容，不截断；只有内嵌图片缩短 */
function describe(v: unknown, cx: ShowContext): string {
  if (isDate(v)) return cnDateFull(v);
  if (typeof v === 'string') return v.startsWith('data:') ? `${v.slice(0, 40)}…` : v;
  if (Array.isArray(v)) return v.map((x) => describe(x, cx)).join(', ');
  if (!v || typeof v !== 'object') return String(v);
  return Object.entries(v)
    .filter(([k, x]) => k !== 'id' && x !== undefined)
    .map(([k, x]) => {
      if (METHOD_FIELDS.has(k)) return methodName(x, cx.ledger);
      if (k === 'cycle' || k === 'term') return cycleLabel(x as Cycle);
      if ((k === 'amount' || k === 'price') && typeof x === 'number' && cx.currency) return money(x, cx.currency);
      if (typeof x === 'boolean') return `${k}: ${t(x ? 'plugins.proposal.on' : 'plugins.proposal.off')}`;
      if (typeof x === 'number') return `${k}: ${x}`;
      return describe(x, cx);
    })
    .join(' / ');
}

interface ShowContext {
  ledger?: ProposalLedger;
  /** 这一步改动前 / 后的币种 */
  currency?: string;
}

/** 差异里的值：全部由宿主按账本数据与当前语言写，不是插件文案 */
function show(v: unknown, field: string, cx: ShowContext): string {
  if (v === undefined || v === null || v === '') return t('plugins.cap.none');
  if (isDate(v)) return cnDateFull(v);
  if (field === 'cycle') return cycleLabel(v as Cycle);
  if (field === 'price' && typeof v === 'number') return cx.currency ? money(v, cx.currency) : String(v);
  if (field === 'status') return t(`editor.status.${String(v)}`);
  if (field === 'billing') return t(`editor.billing.${v === 'postpaid' ? 'postpaid' : 'prepaid'}`);
  if (field === 'settlement') return t('editor.settlement.separate');
  if (field === 'renewal') return t(`editor.renewal.${v === 'manual' ? 'manual' : 'auto'}`);
  if (METHOD_FIELDS.has(field)) return methodName(v, cx.ledger);
  if (field === 'remindDays' && typeof v === 'number')
    return v < 0 ? t('editor.remind.never') : v === 0 ? t('editor.remind.sameDay') : t('editor.remind.before', { count: v });
  if (typeof v === 'boolean') return t(v ? 'plugins.proposal.on' : 'plugins.proposal.off');
  if (typeof v === 'string' || typeof v === 'number') return describe(v, cx);
  const o = v as Record<string, unknown>;
  if (field === 'intro' && typeof o.price === 'number' && isDate(o.until))
    return `${cx.currency ? money(o.price, cx.currency) : o.price} / ${cnDateFull(o.until)}`;
  if (field === 'bonus' && isDate(o.from) && isDate(o.until)) return `${cnDateFull(o.from)} – ${cnDateFull(o.until)}`;
  if (field === 'bundle' && typeof o.parentId === 'string')
    return describe({ ...o, parentId: cx.ledger?.subscriptions.find((x) => x.id === o.parentId)?.name ?? o.parentId }, cx);
  return describe(v, cx);
}

const day = (d: string | undefined) => (d ? cnDateFull(d) : t('plugins.cap.none'));
const cycle = (months: number) => cycleLabel(months >= LIFETIME_BILL_MONTHS ? { unit: 'lifetime', every: 1 } : { unit: 'month', every: months });
const fee = (amount: number, currency: string, months: number) => `${money(amount, currency)} ${cycle(months)}`;
const rule = (r: ShareRuleView | undefined) => (r ? fee(r.fee, r.currency, r.billEvery) : t('plugins.cap.none'));
const role = (r: 'owner' | 'member' | undefined) =>
  r === 'owner' ? t('plugins.proposal.share.roleOwner') : r === 'member' ? t('plugins.proposal.share.roleMember') : t('plugins.cap.none');
const periods = (keys: string[]) => t('plugins.proposal.share.periods', { list: keys.map((k) => cnDateFull(k)).join(', ') });

function Change({ before, after }: { before?: string; after: string }) {
  return (
    <span className="plg-diff">
      {before !== undefined && <s>{before}</s>}
      {before !== undefined && ' → '}
      <strong>{after}</strong>
    </span>
  );
}

function Lines({ lines }: { lines: Array<string | false | undefined> }) {
  return (
    <span className="plg-diff plg-diff-lines">
      {lines.filter((x): x is string => !!x).map((x, i) => (i === 0 ? <strong key={i}>{x}</strong> : <span key={i}>{x}</span>))}
    </span>
  );
}

/** 合租的一项变化：标签与取值都由宿主按结构化数据本地化，不含插件文案 */
function ShareRow({ c, ledger }: { c: ShareChange; ledger?: ProposalLedger }) {
  const L = (k: string, p?: Record<string, string | number>) => t(`plugins.proposal.share.${k}`, p);
  switch (c.kind) {
    case 'role':
      return (
        <Cell label={L('role')}>
          <Change before={c.before ? role(c.before) : undefined} after={role(c.after)} />
        </Cell>
      );
    case 'seats':
      return (
        <Cell label={L('seats')}>
          <Change before={c.before === undefined ? undefined : String(c.before)} after={c.after === undefined ? t('plugins.cap.none') : String(c.after)} />
        </Cell>
      );
    case 'since':
    case 'collectFrom':
      return (
        <Cell label={L(c.kind)}>
          <Change before={c.before ? day(c.before) : undefined} after={day(c.after)} />
        </Cell>
      );
    case 'rule':
      return (
        <Cell label={L('rule')}>
          <Change before={c.before ? rule(c.before) : undefined} after={rule(c.after)} />
        </Cell>
      );
    case 'memberAdded':
      return (
        <Cell label={L('memberAdded', { name: c.member })}>
          <Lines
            lines={[
              c.exempt ? L('exempt') : c.fee != null && c.currency ? fee(c.fee, c.currency, c.billEvery ?? 1) : L('ruleFee'),
              c.joined && L('joined', { date: day(c.joined) }),
              c.firstPeriod && L(`first.${c.firstPeriod}`),
              c.firstAmount != null && L('firstAmount', { amount: c.currency ? money(c.firstAmount, c.currency) : String(c.firstAmount) }),
              !!c.openingPeriods && L('opening', { count: c.openingPeriods }),
              c.ownDay && `${t('family.member.collectDay')} ${t('family.member.collectDayOwn')}`,
              labelled('family.member.contact', [c.contactVia, c.contact].filter(Boolean).join(' ')),
              labelled('family.member.accountHere', c.account),
              labelled('family.member.source', c.source),
              labelled('family.member.note', c.note),
            ]}
          />
        </Cell>
      );
    case 'memberFee':
      return (
        <Cell label={L('memberFee', { name: c.member })}>
          <Lines lines={[fee(c.fee, c.currency, c.billEvery), c.from && L('from', { date: day(c.from) })]} />
        </Cell>
      );
    case 'memberRule':
      return (
        <Cell label={L('memberRule', { name: c.member })}>
          <Change after={c.custom ? L('customFee') : L('ruleFee')} />
        </Cell>
      );
    case 'memberSchedule':
      return (
        <Cell label={t('family.member.collectionAnchor')}>
          <span className="plg-diff plg-diff-lines">
            <strong>{c.member}</strong>
            {c.removed.map((d) => (
              <s key={d}>{day(d)}</s>
            ))}
            {c.added.map((d) => (
              <span key={d}>{day(d)}</span>
            ))}
          </span>
        </Cell>
      );
    case 'memberPerson':
      return (
        <Cell label={L('memberPerson', { name: c.member })}>
          <Change after={ledger?.people?.find((x) => x.id === c.personId)?.name ?? c.member} />
        </Cell>
      );
    case 'receipt':
      return (
        <Cell label={L('receipt', { name: c.member })}>
          <Lines
            lines={[
              money(c.amount, c.currency),
              L('date', { date: day(c.date) }),
              c.periods.length > 0 && periods(c.periods),
              labelled('family.member.note', c.note),
            ]}
          />
        </Cell>
      );
    case 'waiver':
      return (
        <Cell label={L('waiver', { name: c.member })}>
          <Lines
            lines={[
              L('waiverCount', { count: c.periods.length }),
              L('date', { date: day(c.date) }),
              c.periods.length > 0 && periods(c.periods),
              labelled('family.member.note', c.note),
            ]}
          />
        </Cell>
      );
  }
}

function DiffRow({ d, before, after }: { d: ProposalDiff; before: ShowContext; after: ShowContext }) {
  if (d.share) return d.share.length ? d.share.map((c, i) => <ShareRow key={`${c.kind}:${i}`} c={c} ledger={after.ledger} />) : null;
  const label = fieldLabel(d.field);
  if (d.phases)
    return d.phases.map((p, i) => (
      <Fragment key={`${p.start}:${i}`}>
        <Cell label={label}>
          <span className="plg-diff">{p.state === 'removed' ? <s>{cnDateFull(p.start)}</s> : <strong>{cnDateFull(p.start)}</strong>}</span>
        </Cell>
        {p.diff.map((x) => (
          <DiffRow key={x.field} d={x} before={{ ...before, currency: p.currency }} after={{ ...after, currency: p.currency }} />
        ))}
      </Fragment>
    ));
  if (d.payments)
    return (
      <>
        {d.payments.map((p, i) => (
          <Cell key={i} label={p.kind ? t(`core.paymentKind.${p.kind}`) : label}>
            <Lines
              lines={[
                money(p.amount, p.currency),
                cnDateFull(p.date),
                p.settled && money(p.settled.amount, p.settled.currency),
                p.methodId && labelled('editor.field.method', methodName(p.methodId, after.ledger)),
                // 与入口相同表示不经过中间钱包，不写
                p.viaMethodId && p.viaMethodId !== p.methodId && labelled('editor.field.via', methodName(p.viaMethodId, after.ledger)),
                p.fundingMethodId && labelled('editor.field.source', methodName(p.fundingMethodId, after.ledger)),
                p.funding && p.funding.map((x) => `${methodName(x.methodId, after.ledger)} ${money(x.amount, p.currency)}`).join(' + '),
                p.periods && periods(p.periods),
                labelled('family.member.note', p.note),
              ]}
            />
          </Cell>
        ))}
        {!!d.settledPast && <Cell label={t('plugins.proposal.settledPast')}>{d.settledPast}</Cell>}
        {!!d.removed && <Cell label={label}>{t('plugins.proposal.removed', { count: Number(d.removed) })}</Cell>}
      </>
    );
  if (d.added !== undefined || d.removed !== undefined) {
    return (
      <Cell label={label}>
        <span className="plg-diff plg-diff-lines">
          {Array.isArray(d.removed) && d.removed.map((x, i) => <s key={`r${i}`}>{describe(x, before)}</s>)}
          {d.added?.map((x, i) => (
            <strong key={`a${i}`}>{describe(x, after)}</strong>
          ))}
        </span>
      </Cell>
    );
  }
  return (
    <Cell label={label}>
      <span className="plg-diff">
        {d.before !== undefined && <s>{show(d.before, d.field, before)}</s>}
        {d.before !== undefined && ' → '}
        <strong>{show(d.after, d.field, after)}</strong>
      </span>
    </Cell>
  );
}

export function StepRows({ step, ledger }: { step: ProposalStep; ledger?: ProposalLedger }) {
  // 币种没改时差异里没有它：取账本里这条订阅的
  const own = ledger?.subscriptions.find((x) => x.id === step.summary.subscriptionId)?.currency;
  const currency = step.diff.find((d) => d.field === 'currency');
  const before = { ledger, currency: (currency?.before as string | undefined) ?? own };
  const after = { ledger, currency: (currency?.after as string | undefined) ?? own };
  return (
    <>
      <Cell label={t('plugins.proposal.target')}>
        {step.summary.subscriptionName}
        {step.summary.isNew && <span className="badge">{t('plugins.proposal.new')}</span>}
      </Cell>
      {step.diff
        .filter((d) => !HIDDEN_FIELDS.has(d.field))
        .map((d) => (
          <DiffRow key={d.field} d={d} before={before} after={after} />
        ))}
    </>
  );
}

interface ProposalSheetProps {
  proposal: ProposalView;
  ledger?: ProposalLedger;
  onConfirm: () => void;
  onReject: () => void;
}

export function ProposalSheet({ proposal, ledger, onConfirm, onReject }: ProposalSheetProps) {
  const steps: ProposalStep[] = proposal.steps?.length ? proposal.steps : [proposal];
  const armed = useArmed();
  const [busy, setBusy] = useState(false);
  // 发出后一直保持忙碌：卡片由宿主在拿到结果后撤下
  const confirm = () => {
    setBusy(true);
    onConfirm();
  };
  return (
    <Sheet
      narrow
      title={t('plugins.proposal.title')}
      // 确认请求在途时不许关：Esc 或点遮罩会让界面以为拒绝了，后端却可能已写入
      onClose={() => !busy && onReject()}
      foot={
        <>
          <button type="button" className="btn" onClick={onReject} disabled={busy}>
            {t('plugins.proposal.reject')}
          </button>
          <button type="button" className="btn primary" disabled={!armed || busy} onClick={confirm}>
            {t('plugins.proposal.confirm')}
          </button>
        </>
      }
    >
      <div className="stack">
        {proposal.createdPeople?.length ? (
          <Group>
            <Cell label={t('plugins.proposal.createdPeople')}>
              <strong className="plg-diff">{proposal.createdPeople.join(', ')}</strong>
            </Cell>
          </Group>
        ) : null}
        {steps.length > 1 ? (
          <>
            <div className="plg-proposal-head">
              <span className="badge">{t('plugins.proposal.batchCount', { count: steps.length })}</span>
              <span className="badge">{t('plugins.card.source', { name: proposal.pluginName })}</span>
            </div>
            {steps.map((step, i) => (
              <Group key={i} title={<span className="badge">{actionLabel(step.action)}</span>}>
                <StepRows step={step} ledger={ledger} />
              </Group>
            ))}
          </>
        ) : (
          <>
            <div className="plg-proposal-head">
              <span className="badge">{actionLabel(steps[0].action)}</span>
              <span className="badge">{t('plugins.card.source', { name: proposal.pluginName })}</span>
            </div>
            <Group>
              <StepRows step={steps[0]} ledger={ledger} />
            </Group>
          </>
        )}
      </div>
    </Sheet>
  );
}
