import { diffDays, liveExpiry, monthlyTotalByBasis, uid, type Runway } from '../../../../shared/billing.ts';
import { cnDateAuto } from '../../../../shared/format.ts';
import { formatTotal, sumTotals } from '../../../../shared/fx-total.ts';
import { t } from '../../../../shared/i18n.ts';
import { isCreditPool, isStoredBalancePool, methodLabel, paymentRouteAt } from '../../../../shared/payment-chain.ts';
import type { AppState, MethodKind, PaymentMethod, Subscription } from '../../../../shared/types.ts';
import { Panel } from '../../components/DetailKit.tsx';
import { Icon } from '../../components/icons.tsx';
import { IconButton } from '../../components/ui.tsx';
import { payingViews, touches } from './stack-data.ts';

interface PocketPreset {
  key: string;
  name: string;
  role: 'stored' | 'credit';
  shortfall?: 'split' | 'whole';
  migrateParentBalance?: boolean;
}

/** 钱包里常见的余额与额度，点一下就能添加 */
function walletPocketPresets(kind: MethodKind): PocketPreset[] {
  if (kind === 'wechat') {
    return [
      { key: 'cash', name: t('wallet.pocket.preset.wechatCash'), role: 'stored', shortfall: 'whole', migrateParentBalance: true },
      { key: 'lqt', name: t('wallet.pocket.preset.wechatMiniFund'), role: 'stored', shortfall: 'whole' },
      { key: 'fenfu', name: t('wallet.pocket.preset.wechatFenfu'), role: 'credit' },
    ];
  }
  if (kind === 'alipay') {
    return [
      { key: 'bal', name: t('wallet.pocket.preset.alipayBalance'), role: 'stored', shortfall: 'whole', migrateParentBalance: true },
      { key: 'yeb', name: t('wallet.pocket.preset.alipayYuebao'), role: 'stored', shortfall: 'whole' },
      { key: 'hb', name: t('wallet.pocket.preset.alipayHuabei'), role: 'credit' },
    ];
  }
  if (kind === 'paypal') {
    return [
      { key: 'bal', name: t('wallet.pocket.preset.paypalBalance'), role: 'stored', shortfall: 'split', migrateParentBalance: true },
      { key: 'credit', name: t('wallet.pocket.preset.paypalCredit'), role: 'credit' },
    ];
  }
  return [];
}

/** 钱包里分开记的几项余额与额度：各剩多少、还能撑多久，点开看它自己的扣款；常见的几项点一下就能添加 */
export function Pockets({
  m,
  pockets,
  state,
  today,
  live,
  runways,
  onOpenMethod,
  onAdd,
  onTopup,
}: {
  m: PaymentMethod;
  pockets: PaymentMethod[];
  state: AppState;
  today: string;
  live: Subscription[];
  runways: ReadonlyMap<string, Runway>;
  onOpenMethod: (id: string) => void;
  /** 新建一项余额；只读时不给 */
  onAdd?: (draft: PaymentMethod) => void;
  onTopup?: (p: PaymentMethod, current: number) => void;
}) {
  const missingPresets = walletPocketPresets(m.kind).filter((p) => !pockets.some((ex) => ex.name.toLowerCase() === p.name.toLowerCase()));
  const anyStoredPocket = !!onTopup && pockets.some((p) => isStoredBalancePool(p));
  const startPresetPocket = (preset?: PocketPreset) => {
    const moving = !!preset?.migrateParentBalance && m.balance != null;
    const shortfall = (moving && m.balanceShortfallMode) || preset?.shortfall;
    const role = preset?.role ?? 'stored';
    onAdd?.({
      id: uid(),
      name: preset?.name ?? '',
      kind: m.kind,
      currency: m.currency,
      parentId: m.id,
      poolRole: role,
      // 国内钱包的余额不够时整笔换一个来源，不拆着付；选了什么就存什么，不靠缺省值
      ...(role === 'stored' ? { balanceShortfallMode: shortfall ?? 'whole' } : {}),
      ...(moving
        ? {
            balance: m.balance,
            balanceAsOf: m.balanceAsOf ?? today,
            balanceExpires: liveExpiry(m, today),
            ...(m.lowRunwayDays != null ? { lowRunwayDays: m.lowRunwayDays } : {}),
            ...(m.defaultFundingId ? { defaultFundingId: m.defaultFundingId } : {}),
          }
        : {}),
    });
  };

  return (
    <Panel title={t('wallet.pocket.group')} className="wm-pockets-panel">
      {pockets.length > 0 && (
        <div className="wm-pockets-list">
          {pockets.map((p) => {
            const pr = runways.get(p.id);
            const next = p.defaultFundingId ? state.methods.find((x) => x.id === p.defaultFundingId) : undefined;
            const pSubsCount = live.filter((s) => payingViews(s, state, today).some((v) => touches(paymentRouteAt(v, today), new Set([p.id])))).length;
            const pMonthly = sumTotals(live.map((s) => monthlyTotalByBasis(state, s, today, p.id, 'funding', false, p.currency)));
            const pEnd = pr?.runsOutOn ?? pr?.depletesOn;
            const pDays = pEnd ? diffDays(today, pEnd) : Infinity;
            const pPct =
              !pr || pr.incomplete || (pr.monthlyDrain <= 0 && !pr.shortfall && !pr.depletesOn) ? 0 : Math.min(100, (Math.min(pDays, 365) / 365) * 100);
            const pTone = pr?.shortfall ? (pDays <= 7 ? 'out' : pDays <= (p.lowRunwayDays ?? 30) ? 'low' : '') : '';
            const pRunwayLabel = pr
              ? pr.shortfall
                ? pr.coveredCharges === 0
                  ? t('wallet.card.low')
                  : t('wallet.card.periodsLeft', { count: pr.coveredCharges })
                : pr.depletesOn
                  ? pr.coveredCharges
                    ? t('wallet.card.periodsLeft', { count: pr.coveredCharges })
                    : cnDateAuto(pr.depletesOn, today)
                  : pr.monthlyDrain > 0
                    ? t('wallet.card.enough')
                    : undefined
              : undefined;
            return (
              <div key={p.id} className="wm-pocket-item">
                <button type="button" className="wm-pocket-main" data-snapshot-keep onClick={() => onOpenMethod(p.id)}>
                  <span className="wm-row-main">
                    <b>{p.name}</b>
                    <span className="wm-row-meta">
                      {isCreditPool(p) && <span>{t('wallet.pocket.roleCredit')}</span>}
                      {pSubsCount > 0 && <span>{t('wallet.card.subs', { count: pSubsCount })}</span>}
                      {next && <span>{t('wallet.pocket.fallbackHint', { card: methodLabel(state.methods, next).replace('•••• ', '••••\u00a0') })}</span>}
                    </span>
                  </span>
                  <span className="wm-pocket-val">
                    {pr ? (
                      <b>{formatTotal(pr.partial.current, p.currency, { compact: true })}</b>
                    ) : pMonthly.incomplete || pMonthly.value > 0 ? (
                      <b>
                        {formatTotal(pMonthly, p.currency, { direction: -1, compact: true })}
                        <small>/{t('report.per.month')}</small>
                      </b>
                    ) : (
                      <small>{t(isCreditPool(p) ? 'wallet.flow.idle' : 'wallet.card.noBalance')}</small>
                    )}
                    {pRunwayLabel && <small className={pTone}>{pRunwayLabel}</small>}
                  </span>
                  <Icon name="right" size={12} className="wm-row-go" />
                  {pr && (pr.monthlyDrain > 0 || pr.shortfall || pr.depletesOn) && (
                    <span className={`wm-mini-track ${pTone}`} aria-hidden="true">
                      <i style={{ width: `${pPct}%` }} />
                    </span>
                  )}
                </button>
                {onTopup && isStoredBalancePool(p) ? (
                  <IconButton
                    onClick={() => onTopup(p, pr?.current ?? 0)}
                    title={pr ? t('wallet.sheet.topup') : t('wallet.sheet.setBalance')}
                    aria-label={pr ? t('wallet.sheet.topup') : t('wallet.sheet.setBalance')}
                  >
                    <Icon name="plus" size={14} />
                  </IconButton>
                ) : anyStoredPocket ? (
                  <span className="wm-pocket-spacer" aria-hidden="true" />
                ) : null}
              </div>
            );
          })}
        </div>
      )}
      {pockets.length === 0 && <p className="muted wm-empty-hint">{t('wallet.pocket.emptyHint')}</p>}
      {onAdd && (
        <div className="pocket-presets wm-pocket-add">
          {missingPresets.map((preset) => (
            <button key={preset.key} type="button" className="chip-btn" onClick={() => startPresetPocket(preset)}>
              + {preset.name}
            </button>
          ))}
          <button type="button" className="chip-btn" onClick={() => startPresetPocket()}>
            + {t('wallet.pocket.addCustom')}
          </button>
        </div>
      )}
    </Panel>
  );
}
