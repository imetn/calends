// 插件改账提案的确认卡：只展示宿主生成的动作、插件名与 dry_run 差异，插件不能塞任何文案进来。
// 打开后 500 ms 内确认按钮不可点（防点击劫持：插件页诱导用户连点时，确认卡刚弹出那下点不中）。
import { useEffect, useState } from 'react';
import { t } from '../../../shared/i18n.ts';
import { Sheet } from '../components/overlays.tsx';
import { Cell, Group } from '../components/ui.tsx';

export const CONFIRM_COOLDOWN_MS = 500;

export interface ProposalDiff {
  field: string;
  before?: unknown;
  after?: unknown;
  added?: unknown[];
  removed?: number;
}

export interface ProposalView {
  proposalId: string;
  pluginId: string;
  pluginName: string;
  action: 'create_subscription' | 'update_subscription' | 'record_payment' | 'record_receivable';
  summary: { subscriptionId: string; subscriptionName: string; isNew: boolean };
  diff: ProposalDiff[];
  expiresAt: string;
}

const FIELD_KEYS = new Set(['name', 'price', 'currency', 'cycle', 'start', 'status', 'category', 'methodId', 'notes', 'tags', 'url', 'payments', 'phases']);

/** 差异里的值：短文字原样，对象按紧凑 JSON 截断；都是宿主算出的数据，不是插件文案 */
function show(v: unknown): string {
  if (v === undefined || v === null || v === '') return t('plugins.cap.none');
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return String(v);
  const s = JSON.stringify(v);
  return s.length > 120 ? `${s.slice(0, 119)}…` : s;
}

function DiffRow({ d }: { d: ProposalDiff }) {
  const label = FIELD_KEYS.has(d.field) ? t(`plugins.proposal.field.${d.field}`) : d.field;
  if (d.added !== undefined || d.removed !== undefined) {
    return (
      <Cell label={label}>
        <span className="plg-diff">
          {d.added?.length ? t('plugins.proposal.added', { count: d.added.length }) : null}
          {d.removed ? ` ${t('plugins.proposal.removed', { count: d.removed })}` : null}
        </span>
      </Cell>
    );
  }
  return (
    <Cell label={label}>
      <span className="plg-diff">
        {d.before !== undefined && <s>{show(d.before)}</s>}
        {d.before !== undefined && ' → '}
        <strong>{show(d.after)}</strong>
      </span>
    </Cell>
  );
}

export function ProposalSheet({ proposal, onConfirm, onReject }: { proposal: ProposalView; onConfirm: () => Promise<void>; onReject: () => void }) {
  const [armed, setArmed] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setArmed(true), CONFIRM_COOLDOWN_MS);
    return () => clearTimeout(timer);
  }, []);
  const confirm = async () => {
    setBusy(true);
    try {
      await onConfirm();
    } finally {
      setBusy(false);
    }
  };
  return (
    <Sheet
      narrow
      title={t('plugins.proposal.title')}
      onClose={onReject}
      foot={
        <>
          <button type="button" className="btn" onClick={onReject} disabled={busy}>
            {t('plugins.proposal.reject')}
          </button>
          <button type="button" className="btn primary" disabled={!armed || busy} onClick={() => void confirm()}>
            {t('plugins.proposal.confirm')}
          </button>
        </>
      }
    >
      <div className="stack">
        <div className="plg-proposal-head">
          <span className="badge">{t(`plugins.proposal.action.${proposal.action}`)}</span>
          <span className="badge">{t('plugins.card.source', { name: proposal.pluginName })}</span>
        </div>
        <Group>
          <Cell label={t('plugins.proposal.target')}>
            {proposal.summary.subscriptionName}
            {proposal.summary.isNew && <span className="badge">{t('plugins.proposal.new')}</span>}
          </Cell>
          {proposal.diff.map((d) => (
            <DiffRow key={d.field} d={d} />
          ))}
        </Group>
      </div>
    </Sheet>
  );
}
