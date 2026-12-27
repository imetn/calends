import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import {
  accountLayers,
  isStoreKind,
  isSubPocket,
  methodLabel,
  methodWithLast4,
  parentWalletOf,
  routeKey,
  routeLabel,
  routeStops,
  sourceOptions,
  subPocketsOf,
  type PaymentRoute,
} from '../../../shared/payment-chain.ts';
import type { PaymentMethod } from '../../../shared/types.ts';
import { KIND_LABEL } from '../derive.ts';
import { t } from '../../../shared/i18n.ts';
import { Icon } from './icons.tsx';
import { touchFirst } from './inputs.tsx';
import { MethodMark } from './marks.tsx';
import { fitBelowSheetHead, Pop } from './Pop.tsx';
import { Cell } from './ui.tsx';
import { RouteRail } from './RouteRail.tsx';
import { useTextSearch } from '../use-search.ts';

interface Choice {
  key: string;
  icon: ReactNode;
  title: string;
  note?: ReactNode;
  /** 搜索时除标题外还认的字 */
  words?: string;
  /** 分组标题；同组的选项须相邻 */
  group?: string;
}

/**
 * 带 logo 的下拉：系统下拉框放不了图片，这里自己画一个。
 * 弹层用共用的 Pop，窄屏时贴底显示，与日期选择器一致。
 */
function ChoicePicker({
  label,
  choices,
  value,
  shown,
  onPick,
}: {
  label: string;
  choices: Choice[];
  value: string;
  shown: { icon?: ReactNode; text: string; empty?: boolean };
  onPick: (key: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [fit, setFit] = useState<ReturnType<typeof fitBelowSheetHead>>();
  const [q, setQ] = useState('');
  const btn = useRef<HTMLButtonElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const textOf = (c: Choice) => `${c.group ?? ''} ${c.title} ${c.words ?? ''}`;
  const matches = useTextSearch(choices.map(textOf), open);
  const list = choices.filter((c) => matches(q, textOf(c)));
  const close = () => {
    setOpen(false);
    setQ('');
  };
  // 放不下全部选项时，列表高度收到最后一个完整的选项；打开时让已选的那一项露出来
  useLayoutEffect(() => {
    const el = box.current;
    if (!open || !el) return;
    const settle = () => {
      el.style.maxHeight = '';
      if (el.scrollHeight <= el.clientHeight + 1) return;
      const top = el.getBoundingClientRect().top - el.scrollTop;
      const ends = [...el.querySelectorAll('.mp-opt')].map((o) => o.getBoundingClientRect().bottom - top);
      const whole = ends.filter((y) => y <= el.clientHeight).at(-1);
      if (whole) el.style.maxHeight = `${Math.ceil(whole)}px`;
    };
    settle();
    el.querySelector('.mp-opt.sel')?.scrollIntoView({ block: 'nearest' });
    // 弹层定好位置后高度可能再收一次
    const ro = new ResizeObserver(settle);
    if (el.parentElement) ro.observe(el.parentElement);
    return () => ro.disconnect();
  }, [open, q]);
  return (
    <>
      <button
        type="button"
        ref={btn}
        className={`mp-btn ${shown.empty ? 'empty' : ''}`}
        onClick={() => {
          if (!open) setFit(fitBelowSheetHead(btn.current, 420, { need: contentHeight(choices), width: 280 }));
          setOpen(!open);
        }}
        aria-haspopup="listbox"
        aria-expanded={open}
        title={shown.text}
      >
        {shown.icon}
        <span>{shown.text}</span>
        <Icon name="updown" />
      </button>
      {open && (
        <Pop triggerRef={btn} onClose={close} label={label} className="mp-pop" placement={fit?.placement} maxHeight={fit?.maxHeight} offset={fit?.offset}>
          <label className="cp-search">
            <Icon name="search" />
            <input autoFocus={!touchFirst()} value={q} placeholder={t('common.search')} onChange={(e) => setQ(e.target.value)} />
          </label>
          <div className="mp-list" role="listbox" aria-label={label} ref={box}>
            {list.map((c, i) => (
              <div key={c.key} role="presentation">
                {c.group && c.group !== list[i - 1]?.group && <div className="mp-group">{c.group}</div>}
                <button
                  type="button"
                  role="option"
                  aria-selected={c.key === value}
                  className={`mp-opt ${c.key === value ? 'sel' : ''}`}
                  onClick={() => {
                    onPick(c.key);
                    close();
                  }}
                >
                  {c.icon}
                  <span className="mp-name">
                    {c.title}
                    {c.note && <small>{c.note}</small>}
                  </span>
                  {c.key === value && <Icon name="check" />}
                </button>
              </div>
            ))}
            {!list.length && <div className="cp-empty">{t('picker.noMatch')}</div>}
          </div>
        </Pop>
      )}
    </>
  );
}

/** 弹层全部展开要多高（估算）：搜索框 + 选项 + 分组标题 */
const contentHeight = (choices: Choice[]) => 60 + choices.length * 54 + new Set(choices.map((c) => c.group).filter(Boolean)).size * 30;

const kindNote = (m: PaymentMethod) => (
  <>
    {KIND_LABEL[m.kind]} <span className="copy-gap" aria-hidden="true" /> {m.currency}
  </>
);

/** 选一个支付方式。钱包里的余额默认不列（在「扣款来源」里选）；balances 用于直接指定某项余额的场合，如拆分付款 */
export function MethodPicker({
  methods,
  value,
  onChange,
  balances = false,
  hide,
  noneLabel,
}: {
  methods: PaymentMethod[];
  value?: string;
  onChange: (id: string | undefined) => void;
  balances?: boolean;
  /** 不列出的支付方式 */
  hide?: (m: PaymentMethod) => boolean;
  noneLabel?: string;
}) {
  const cur = methods.find((m) => m.id === value);
  const none = noneLabel ?? t('picker.method.none');
  // 按层分组；余额紧跟在它的钱包后面。只有一层时不写组名
  const layers = accountLayers(methods);
  const listed = layers.flatMap(({ layer, accounts }) =>
    accounts
      .flatMap((m) => [m, ...subPocketsOf(methods, m.id)])
      .filter((m) => (balances || !isSubPocket(m) || m.id === value || !parentWalletOf(methods, m)) && !hide?.(m))
      .map((m) => ({ m, group: layers.length > 1 ? t(`wallet.layer.${layer}`) : undefined })),
  );
  return (
    <ChoicePicker
      label={t('picker.method.label')}
      value={cur?.id ?? ''}
      shown={cur ? { icon: <MethodMark m={cur} size={20} />, text: methodLabel(methods, cur) } : { text: none, empty: true }}
      onPick={(id) => onChange(id || undefined)}
      choices={[
        { key: '', icon: <span className="mp-none" />, title: none },
        ...listed.map(({ m, group }) => ({
          key: m.id,
          group,
          icon: <MethodMark m={m} size={28} />,
          title: parentWalletOf(methods, m) ? methodLabel(methods, m) : m.name,
          note: kindNote(m),
          words: `${KIND_LABEL[m.kind]} ${m.currency} ${m.last4 ?? ''}`,
        })),
      ]}
    />
  );
}

/** 选定入口后钱从哪里出：一次选到最终的卡或余额，不分级 */
export function SourcePicker({
  methods,
  route,
  onChange,
  only,
}: {
  methods: PaymentMethod[];
  route: PaymentRoute;
  onChange: (next: PaymentRoute) => void;
  /** 只列满足条件的来源 */
  only?: (route: PaymentRoute) => boolean;
}) {
  const options = sourceOptions(methods, route.methodId, route).filter((o) => !only || only(o.route));
  const byId = (id: string) => methods.find((m) => m.id === id)!;
  const own = (m: PaymentMethod) => (m.balance != null ? t('editor.field.sourceOwn') : t('editor.field.sourceNone'));
  const value = routeKey(route);
  // 去掉入口那一站，剩下的就是来源；来源在入口自己的钱包里时只写余额名
  const stops = routeStops(methods, route);
  const entry = byId(route.methodId!);
  const rest = stops.slice(1);
  const last = rest.at(-1)?.method;
  const hasPockets = subPocketsOf(methods, entry.id).length > 0;
  return (
    <ChoicePicker
      label={t('editor.field.source')}
      value={value}
      shown={
        last
          ? {
              icon: <MethodMark m={last} size={20} flag={false} />,
              text: rest.map((s) => routeLabel(methods, { methodId: s.method.id, fundingMethodId: s.pocket?.id })).join(' › '),
            }
          : stops[0]?.pocket
            ? { text: stops[0].pocket.name }
            : { text: own(entry), empty: entry.balance == null }
      }
      onPick={(key) => {
        const picked = options.find((o) => o.key === key);
        if (picked) onChange(picked.route);
      }}
      choices={options.map((o) => {
        const m = byId(o.id);
        if (o.id === entry.id) return { key: o.key, icon: <span className="mp-none" />, title: own(entry) };
        return {
          key: o.key,
          icon: <MethodMark m={m} size={28} flag={false} />,
          title: m.parentId ? m.name : methodWithLast4(m),
          note: m.parentId ? t(m.poolRole === 'credit' ? 'wallet.pocket.roleCredit' : 'wallet.pocket.roleStored') : kindNote(m),
          words: KIND_LABEL[m.kind],
          // 商城绑的可以是卡，也可以是钱包：组名写清楚走哪一层
          group: o.via
            ? t('editor.field.sourceVia', { name: byId(o.via).name })
            : m.parentId
              ? entry.name
              : isStoreKind(entry.kind) || hasPockets
                ? t('wallet.layer.fund')
                : undefined,
        };
      })}
    />
  );
}

/**
 * 紧跟在支付方式下面的「扣款来源」一行：入口是应用商店或钱包时才出现，直接刷卡没有来源可选。
 * 选入口时已经带上它平时的来源（pickEntry），多数情况不用再动这一行。
 */
export function SourceField({
  methods,
  route,
  onChange,
  plain = false,
}: {
  methods: PaymentMethod[];
  route: PaymentRoute;
  onChange: (next: PaymentRoute) => void;
  /** 所在表单用 label 排版时不套列表行 */
  plain?: boolean;
}) {
  if (sourceOptions(methods, route.methodId, route).length < 2) return null;
  const picker = <SourcePicker methods={methods} route={route} onChange={onChange} />;
  if (plain)
    return (
      <label>
        {t('editor.field.source')}
        {picker}
      </label>
    );
  return (
    <>
      <Cell label={t('editor.field.source')}>{picker}</Cell>
      <RouteRail methods={methods} route={route} />
    </>
  );
}
