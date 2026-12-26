import { useRef, useState } from 'react';
import {
  fundingCandidates,
  isChannelMethod,
  isCreditPool,
  methodWithLast4,
  normalizeRoute,
  subPocketsOf,
  type PaymentRoute,
} from '../../../shared/payment-chain.ts';
import type { PaymentMethod } from '../../../shared/types.ts';
import { KIND_LABEL, methodName } from '../derive.ts';
import { t } from '../../../shared/i18n.ts';
import { Icon } from './icons.tsx';
import { touchFirst } from './inputs.tsx';
import { MethodMark } from './marks.tsx';
import { fitBelowSheetHead, Pop } from './Pop.tsx';
import { useTextSearch } from '../use-search.ts';

/**
 * 支付方式选择器：系统下拉框放不了图片，这里自己画一个，每项带产品 logo 与国旗角标。
 * 支持展示子资金池的归属母钱包与储值/信用标签；弹层用共用的 Pop，窄屏时贴底显示。
 */
export function MethodPicker({
  methods,
  allMethods,
  value,
  onChange,
  noneLabel,
}: {
  methods: PaymentMethod[];
  allMethods?: PaymentMethod[];
  value?: string;
  onChange: (id: string | undefined) => void;
  noneLabel?: string;
}) {
  const [open, setOpen] = useState(false);
  const [fit, setFit] = useState<ReturnType<typeof fitBelowSheetHead>>();
  const [q, setQ] = useState('');
  const btn = useRef<HTMLButtonElement>(null);
  const poolSource = allMethods ?? methods;
  const parentNameOf = (m: PaymentMethod) => (m.parentId ? poolSource.find((x) => x.id === m.parentId)?.name : undefined);
  const cur = methods.find((m) => m.id === value) ?? poolSource.find((m) => m.id === value);
  const searchText = (m: PaymentMethod) => `${m.name} ${parentNameOf(m) ?? ''} ${KIND_LABEL[m.kind]} ${m.currency}`;
  const none = noneLabel ?? t('picker.method.none');
  const matches = useTextSearch([none, ...methods.map(searchText)], open);
  const shown = methods.filter((m) => matches(q, searchText(m)));
  const showNone = matches(q, none);
  const close = () => {
    setOpen(false);
    setQ('');
  };

  const pick = (id: string | undefined) => {
    onChange(id);
    close();
  };

  const curParent = cur ? parentNameOf(cur) : undefined;
  return (
    <>
      <button
        type="button"
        ref={btn}
        className={`mp-btn ${cur ? '' : 'empty'}`}
        onClick={() => {
          if (!open) setFit(fitBelowSheetHead(btn.current, 420));
          setOpen(!open);
        }}
        aria-haspopup="listbox"
        aria-expanded={open}
      >
        {cur && <MethodMark m={cur} size={20} />}
        <span>{cur ? (curParent ? `${curParent} / ${cur.name}` : cur.name) : none}</span>
        <Icon name="updown" />
      </button>
      {open && (
        <Pop triggerRef={btn} onClose={close} label={t('picker.method.label')} className="mp-pop" placement={fit?.placement} maxHeight={fit?.maxHeight}>
          <label className="cp-search">
            <Icon name="search" />
            <input autoFocus={!touchFirst()} value={q} placeholder={t('common.search')} onChange={(e) => setQ(e.target.value)} />
          </label>
          <div role="listbox" aria-label={t('picker.method.label')}>
            {showNone && (
              <button type="button" role="option" aria-selected={!cur} className={`mp-opt ${cur ? '' : 'sel'}`} onClick={() => pick(undefined)}>
                <span className="mp-none" />
                <span className="mp-name">{none}</span>
                {!cur && <Icon name="check" />}
              </button>
            )}
            {shown.map((m) => {
              const pName = parentNameOf(m);
              const isCred = m.poolRole === 'credit' || (!m.poolRole && m.kind === 'credit');
              const subKind = pName ? (isCred ? t('wallet.pocket.roleCredit') : t('wallet.pocket.roleStored')) : KIND_LABEL[m.kind];
              return (
                <button
                  type="button"
                  role="option"
                  key={m.id}
                  aria-selected={m.id === value}
                  className={`mp-opt ${m.id === value ? 'sel' : ''}`}
                  onClick={() => pick(m.id)}
                >
                  <MethodMark m={m} size={28} />
                  <span className="mp-name">
                    {pName ? `${pName} / ${m.name}` : m.name}
                    <small>
                      {subKind} <span className="copy-gap" aria-hidden="true" /> {m.currency}
                    </small>
                  </span>
                  {m.id === value && <Icon name="check" />}
                </button>
              );
            })}
            {!showNone && !shown.length && <div className="cp-empty">{t('picker.noMatch')}</div>}
          </div>
        </Pop>
      )}
    </>
  );
}

/**
 * 渐进式披露下游扣款源快捷胶囊（80/20 交互）：
 * - 选中微信/支付宝/Apple Pay 等通道后原地展示一行子资金池与外部卡胶囊，点一下即可完成指定；
 * - 选中应用商店并指定了中间钱包（如 国区 App Store → 微信支付）后，原地展开第 3 跳子池/底卡胶囊，零弹窗配齐 3 跳链路。
 */
export function RouteFundingPicker({ methods, route, onChange }: { methods: PaymentMethod[]; route: PaymentRoute; onChange: (next: PaymentRoute) => void }) {
  const entry = methods.find((m) => m.id === route.methodId);
  if (!entry || !isChannelMethod(entry)) return null;

  const hop1Id = route.viaMethodId ?? route.fundingMethodId;
  const hop1 = hop1Id ? methods.find((m) => m.id === hop1Id) : undefined;
  const hop2Id = route.viaMethodId ? route.fundingMethodId : undefined;
  const allHop1 = fundingCandidates(methods, entry.id);
  // 第一跳快捷胶囊：优先展示自身子池 + 外部顶层卡与其他通道（隐藏其他母钱包的子池，避免商店下胶囊泛滥；选完中间钱包后自动展开其子池）
  const ownPockets = subPocketsOf(methods, entry.id);
  const topHop1 = [...ownPockets, ...allHop1.filter((m) => !m.parentId && !ownPockets.some((p) => p.id === m.id))];
  const visibleHop1 = (() => {
    const base = topHop1.slice(0, 8);
    if (hop1 && !base.some((x) => x.id === hop1.id)) base.push(hop1);
    return base;
  })();
  const moreHop1 = topHop1.length > visibleHop1.length;

  const selectHop1 = (id: string | undefined) => {
    if (!id) {
      onChange(normalizeRoute({ methodId: entry.id }));
      return;
    }
    const picked = methods.find((m) => m.id === id);
    if (!picked) return;
    // 若用户直接选了另一个母钱包的子池，自动补全其母钱包作为中间跳
    if (picked.parentId && picked.parentId !== entry.id && methods.some((x) => x.id === picked.parentId)) {
      onChange(normalizeRoute({ methodId: entry.id, viaMethodId: picked.parentId, fundingMethodId: picked.id }));
      return;
    }
    // 若第一跳本身是顶层通道且配置了默认资金源，自动预填第 3 跳
    if (isChannelMethod(picked) && picked.defaultFundingId && picked.defaultFundingId !== entry.id && picked.defaultFundingId !== picked.id) {
      if (methods.some((x) => x.id === picked.defaultFundingId)) {
        onChange(normalizeRoute({ methodId: entry.id, viaMethodId: picked.id, fundingMethodId: picked.defaultFundingId }));
        return;
      }
    }
    onChange(normalizeRoute({ methodId: entry.id, fundingMethodId: picked.id }));
  };

  // 第 2 级（3 跳）：仅当第一跳本身是顶层通道/钱包（如微信支付、支付宝、PayPal、Apple Pay）时原地展开
  const showHop2 = !!hop1 && isChannelMethod(hop1);
  const allHop2 = showHop2 ? fundingCandidates(methods, hop1.id).filter((m) => m.id !== entry.id) : [];
  const hop2OwnPockets = showHop2 ? subPocketsOf(methods, hop1.id).filter((m) => m.id !== entry.id) : [];
  const topHop2 = [...hop2OwnPockets, ...allHop2.filter((m) => !m.parentId && !isChannelMethod(m) && !hop2OwnPockets.some((p) => p.id === m.id))];
  const visibleHop2 = (() => {
    const base = topHop2.slice(0, 8);
    const cur2 = hop2Id ? methods.find((m) => m.id === hop2Id) : undefined;
    if (cur2 && !base.some((x) => x.id === cur2.id)) base.push(cur2);
    return base;
  })();
  const moreHop2 = topHop2.length > visibleHop2.length;

  const selectHop2 = (id: string | undefined) => {
    if (!hop1) return;
    if (!id) {
      onChange(normalizeRoute({ methodId: entry.id, fundingMethodId: hop1.id }));
      return;
    }
    onChange(normalizeRoute({ methodId: entry.id, viaMethodId: hop1.id, fundingMethodId: id }));
  };

  const chipLabel = (m: PaymentMethod, parentId?: string) => (m.parentId && m.parentId === parentId ? m.name : methodWithLast4(m, methodName(m)));

  return (
    <div className="route-picker">
      <div className="route-chips" role="group" aria-label={t('editor.field.fundingMethod')}>
        <button type="button" className={`route-chip ${!hop1Id ? 'on' : ''}`} aria-pressed={!hop1Id} onClick={() => selectHop1(undefined)}>
          <span>{t('editor.field.fundingMethodNone')}</span>
        </button>
        {visibleHop1.map((m) => {
          const on = hop1Id === m.id;
          const own = m.parentId === entry.id;
          return (
            <button key={m.id} type="button" className={`route-chip ${on ? 'on' : ''}`} aria-pressed={on} onClick={() => selectHop1(m.id)}>
              {!own && <MethodMark m={m} size={15} flag={false} />}
              <span>{chipLabel(m, entry.id)}</span>
              {own && isCreditPool(m) && <small>{t('wallet.pocket.roleCredit')}</small>}
            </button>
          );
        })}
        {moreHop1 && <MethodPicker methods={topHop1} allMethods={methods} value={undefined} noneLabel={t('common.other')} onChange={selectHop1} />}
      </div>

      {showHop2 && allHop2.length > 0 && (
        <div className="route-hop2">
          <div className="route-hop2-label">{t('editor.field.viaFunding', { channel: methodName(hop1) })}</div>
          <div className="route-chips" role="group" aria-label={t('editor.field.viaFunding', { channel: methodName(hop1) })}>
            <button type="button" className={`route-chip ${!hop2Id ? 'on' : ''}`} aria-pressed={!hop2Id} onClick={() => selectHop2(undefined)}>
              <span>{t('editor.field.fundingMethodNone')}</span>
            </button>
            {visibleHop2.map((m) => {
              const on = hop2Id === m.id;
              const own = m.parentId === hop1.id;
              return (
                <button key={m.id} type="button" className={`route-chip ${on ? 'on' : ''}`} aria-pressed={on} onClick={() => selectHop2(m.id)}>
                  {!own && <MethodMark m={m} size={15} flag={false} />}
                  <span>{chipLabel(m, hop1.id)}</span>
                  {own && isCreditPool(m) && <small>{t('wallet.pocket.roleCredit')}</small>}
                </button>
              );
            })}
            {moreHop2 && <MethodPicker methods={topHop2} allMethods={methods} value={undefined} noneLabel={t('common.other')} onChange={selectHop2} />}
          </div>
        </div>
      )}
    </div>
  );
}
