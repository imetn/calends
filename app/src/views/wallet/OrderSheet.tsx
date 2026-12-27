import { closestCenter, DndContext, KeyboardSensor, MouseSensor, TouchSensor, useSensor, useSensors, type DragEndEvent } from '@dnd-kit/core';
import { arrayMove, SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { t } from '../../../../shared/i18n.ts';
import { accountLayers, unbreakable } from '../../../../shared/payment-chain.ts';
import type { PaymentMethod } from '../../../../shared/types.ts';
import { Icon } from '../../components/icons.tsx';
import { MethodMark } from '../../components/marks.tsx';
import { Sheet } from '../../components/overlays.tsx';
import { Group, IconButton } from '../../components/ui.tsx';

function Row({ m }: { m: PaymentMethod }) {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({ id: m.id });
  return (
    <div
      ref={setNodeRef as (el: HTMLDivElement | null) => void}
      className={`cell cat-row ${isDragging ? 'lifted' : ''}`}
      style={{ transform: transform ? `translate3d(0, ${transform.y}px, 0)` : undefined, transition }}
    >
      <IconButton
        ref={setActivatorNodeRef as (el: HTMLButtonElement | null) => void}
        className="cat-grip"
        aria-label={`${t('settings.cat.dragHandle')} ${m.name}`}
        {...(attributes as unknown as Record<string, unknown>)}
        {...(listeners as Record<string, unknown>)}
      >
        <Icon name="grip" />
      </IconButton>
      <MethodMark m={m} size={28} />
      <span className="wk-order-name">
        <b>{unbreakable(m.name)}</b>
        {m.last4 && <small>•••• {m.last4}</small>}
      </span>
    </div>
  );
}

/** 调整账户的先后：每一层各排各的，钱包里的余额留在原来的位置 */
export function OrderSheet({ methods, onOrder, onClose }: { methods: PaymentMethod[]; onOrder: (ids: string[]) => void; onClose: () => void }) {
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 4 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 120, tolerance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  return (
    <Sheet narrow title={t('wallet.sort')} onClose={onClose}>
      <div className="stack">
        {accountLayers(methods).map(({ layer, accounts }) => {
          const ids = accounts.map((m) => m.id);
          return (
            <Group key={layer} title={t(`wallet.layer.${layer}`)}>
              <DndContext
                sensors={sensors}
                collisionDetection={closestCenter}
                onDragEnd={(e: DragEndEvent) => {
                  const from = ids.indexOf(String(e.active.id));
                  const to = e.over ? ids.indexOf(String(e.over.id)) : -1;
                  if (from >= 0 && to >= 0 && from !== to) onOrder(arrayMove(ids, from, to));
                }}
              >
                <SortableContext items={ids} strategy={verticalListSortingStrategy}>
                  {accounts.map((m) => (
                    <Row key={m.id} m={m} />
                  ))}
                </SortableContext>
              </DndContext>
            </Group>
          );
        })}
      </div>
    </Sheet>
  );
}
