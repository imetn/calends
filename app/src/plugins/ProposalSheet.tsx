// 插件改账提案的确认卡：只展示宿主生成的动作、插件名与 dry_run 差异，插件不能塞任何文案进来。
// 多步组合提案按步分组列出动作、目标订阅与各自的差异，整批一次确认或拒绝。
// 打开后 500 ms 内确认按钮不可点（防点击劫持：插件页诱导用户连点时，确认卡刚弹出那下点不中）。
// 合租的改动逐项列出（角色、座位、起始日、收款基准、收费规则、每位成员的新增与调价、每笔收款与免收），金额与期次不截断；
// 本批会新建的名册人员单列一行。确认请求在途时关不掉（Esc、点遮罩都不算拒绝），免得前后端状态撕裂。
import { useEffect, useState } from 'react';
import { cycleLabel, LIFETIME_BILL_MONTHS } from '../../../shared/billing.ts';
import { cnDateFull, money } from '../../../shared/format.ts';
import { t } from '../../../shared/i18n.ts';
import type { Cycle } from '../../../shared/types.ts';
import { Sheet } from '../components/overlays.tsx';
import { Cell, Group } from '../components/ui.tsx';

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
    }
  | { kind: 'memberFee'; member: string; fee: number; currency: string; billEvery: number; from?: string }
  | { kind: 'memberRule'; member: string; custom: boolean }
  | { kind: 'receipt'; member: string; amount: number; currency: string; date: string; periods: string[] }
  | { kind: 'waiver'; member: string; date: string; periods: string[] };

/** 与服务端 PaymentChange 同形：新记的一笔付款 */
export interface PaymentChange {
  date: string;
  amount: number;
  currency: string;
  kind?: 'refund' | 'adjust' | 'failed';
  settled?: { amount: number; currency: string };
}

export interface ProposalDiff {
  field: string;
  before?: unknown;
  after?: unknown;
  added?: number;
  removed?: number;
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

const FIELD_KEYS = new Set([
  'name',
  'price',
  'currency',
  'cycle',
  'start',
  'status',
  'category',
  'methodId',
  'notes',
  'tags',
  'url',
  'payments',
  'phases',
  'share',
]);
const fieldLabel = (field: string) => (FIELD_KEYS.has(field) ? t(`plugins.proposal.field.${field}`) : field === 'nextDue' ? t('core.renewal.nextDue') : field);

/** 动作徽标：只认宿主已知的动作，未知的显示原样标识（不会来自插件文案，服务端已白名单） */
const actionLabel = (a: string) => ((ACTIONS as readonly string[]).includes(a) ? t(`plugins.proposal.action.${a}`) : a);

const isDate = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
/** 差异里的值：日期与周期按语言写，短文字原样，对象按紧凑 JSON 截断；都是宿主算出的数据，不是插件文案 */
function show(v: unknown, field?: string): string {
  if (v === undefined || v === null || v === '') return t('plugins.cap.none');
  if (isDate(v)) return cnDateFull(v);
  if (field === 'cycle') return cycleLabel(v as Cycle);
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return String(v);
  const s = JSON.stringify(v);
  return s.length > 120 ? `${s.slice(0, 119)}…` : s;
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
function ShareRow({ c }: { c: ShareChange }) {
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
              c.firstAmount != null && c.currency && L('firstAmount', { amount: money(c.firstAmount, c.currency) }),
              !!c.openingPeriods && L('opening', { count: c.openingPeriods }),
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
    case 'receipt':
      return (
        <Cell label={L('receipt', { name: c.member })}>
          <Lines lines={[money(c.amount, c.currency), L('date', { date: day(c.date) }), c.periods.length > 0 && periods(c.periods)]} />
        </Cell>
      );
    case 'waiver':
      return (
        <Cell label={L('waiver', { name: c.member })}>
          <Lines lines={[L('waiverCount', { count: c.periods.length }), L('date', { date: day(c.date) }), c.periods.length > 0 && periods(c.periods)]} />
        </Cell>
      );
  }
}

function DiffRow({ d }: { d: ProposalDiff }) {
  if (d.share) return d.share.length ? d.share.map((c, i) => <ShareRow key={`${c.kind}:${i}`} c={c} />) : null;
  const label = fieldLabel(d.field);
  if (d.payments)
    return (
      <>
        {d.payments.map((p, i) => (
          <Cell key={i} label={p.kind ? t(`core.paymentKind.${p.kind}`) : label}>
            <Lines lines={[money(p.amount, p.currency), cnDateFull(p.date), p.settled && money(p.settled.amount, p.settled.currency)]} />
          </Cell>
        ))}
        {!!d.settledPast && <Cell label={t('plugins.proposal.settledPast')}>{d.settledPast}</Cell>}
        {!!d.removed && <Cell label={label}>{t('plugins.proposal.removed', { count: d.removed })}</Cell>}
      </>
    );
  if (d.added !== undefined || d.removed !== undefined) {
    return (
      <Cell label={label}>
        <span className="plg-diff">
          {d.added ? t('plugins.proposal.added', { count: d.added }) : null}
          {d.removed ? ` ${t('plugins.proposal.removed', { count: d.removed })}` : null}
        </span>
      </Cell>
    );
  }
  return (
    <Cell label={label}>
      <span className="plg-diff">
        {d.before !== undefined && <s>{show(d.before, d.field)}</s>}
        {d.before !== undefined && ' → '}
        <strong>{show(d.after, d.field)}</strong>
      </span>
    </Cell>
  );
}

function StepRows({ step }: { step: ProposalStep }) {
  return (
    <>
      <Cell label={t('plugins.proposal.target')}>
        {step.summary.subscriptionName}
        {step.summary.isNew && <span className="badge">{t('plugins.proposal.new')}</span>}
      </Cell>
      {step.diff.map((d) => (
        <DiffRow key={d.field} d={d} />
      ))}
    </>
  );
}

export function ProposalSheet({ proposal, onConfirm, onReject }: { proposal: ProposalView; onConfirm: () => void; onReject: () => void }) {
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
                <StepRows step={step} />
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
              <StepRows step={steps[0]} />
            </Group>
          </>
        )}
      </div>
    </Sheet>
  );
}
