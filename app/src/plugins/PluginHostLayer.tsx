// 插件请求打开的宿主界面，全应用只挂一份：插件弹窗、从插件打开的订阅详情与成员编辑，以及唯一的确认卡 / 附件卡。
// 层级按打开顺序叠放，关掉上面一层回到下面那层；不改应用自己正开着的订阅详情。
import { useEffect, useSyncExternalStore } from 'react';
import type { AppState, Subscription } from '../../../shared/types.ts';
import { Detail } from '../views/Detail.tsx';
import { MemberSheet } from '../views/Members.tsx';
import { AttachReceiptSheet } from './AttachReceiptSheet.tsx';
import { closeLayer, hostUi, subscribeHostUi, type HostLayer } from './host-ui.ts';
import { armClickShield } from './navigate.ts';
import { ProposalSheet } from './ProposalSheet.tsx';
import { findSurface, usePlugins } from './runtime.ts';
import { PluginSurface } from './surfaces.tsx';

interface Props {
  state: AppState;
  today: string;
  /** 从插件打开的订阅详情里点「编辑」 */
  onEdit: (sub: Subscription) => void;
  onOpen: (sub: Subscription) => void;
  /** 叠开付钱的账户 */
  onOpenMethod: (id: string) => void;
}

/** 目标不在了就撤掉这一层，绝不退化成「新建」 */
function Gone({ layer }: { layer: HostLayer }) {
  useEffect(() => closeLayer(layer.key, { status: 'aborted', reason: 'gone' }), [layer.key]);
  return null;
}

function Layer({ layer, state, today, onEdit, onOpen, onOpenMethod }: Props & { layer: HostLayer }) {
  const snap = usePlugins();
  const done = () => closeLayer(layer.key, { status: 'closed', value: null });
  useEffect(() => {
    if (layer.kind !== 'plugin') armClickShield();
  }, []);
  if (layer.kind === 'plugin') {
    const hit = findSurface(snap, layer.pluginId, layer.surfaceId);
    if (!hit) return <Gone layer={layer} />;
    return (
      <PluginSurface
        plugin={hit.plugin}
        surface={hit.surface}
        params={layer.params}
        frame="sheet"
        onPluginClose={(value) => closeLayer(layer.key, { status: 'closed', value })}
        onUserClose={(failed) => closeLayer(layer.key, failed ? { status: 'aborted', reason: 'error' } : { status: 'cancelled' })}
      />
    );
  }
  const sub = state.subscriptions.find((s) => s.id === layer.subscriptionId && !s.proxy);
  if (!sub) return <Gone layer={layer} />;
  if (layer.kind === 'subscription')
    return (
      <Detail
        sub={sub}
        state={state}
        today={today}
        onEdit={() => onEdit(sub)}
        onOpen={(other) => {
          done();
          onOpen(other);
        }}
        onOpenMethod={(id) => {
          done();
          onOpenMethod(id);
        }}
        onClose={done}
      />
    );
  const member = sub.share?.members?.find((m) => m.id === layer.memberId);
  if (!member) return <Gone layer={layer} />;
  return <MemberSheet state={state} s={sub} member={member} editId={layer.receiptId} onClose={done} />;
}

export function PluginHostLayer(props: Props) {
  const { card, layers } = useSyncExternalStore(subscribeHostUi, hostUi);
  return (
    <>
      {layers.map((layer) => (
        <Layer key={layer.key} layer={layer} {...props} />
      ))}
      {card?.kind === 'proposal' && (
        <ProposalSheet key={card.view.proposalId} proposal={card.view} ledger={props.state} onConfirm={card.confirm} onReject={card.cancel} />
      )}
      {card?.kind === 'attach' && <AttachReceiptSheet pluginName={card.pluginName} targets={card.targets} onStart={card.start} onDone={card.done} />}
    </>
  );
}
