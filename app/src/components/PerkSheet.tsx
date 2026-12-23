import { ConfirmButton } from './ConfirmButton.tsx';
import { useState } from 'react';
import { cycleLabel, uid } from '../../../shared/billing.ts';
import { cnDateFull } from '../../../shared/format.ts';
import { t } from '../../../shared/i18n.ts';
import { iconInput, isDataIcon, isImageIcon } from '../../../shared/icon.ts';
import type { Cycle, Perk, Subscription } from '../../../shared/types.ts';
import { CYCLES as RENEW_CYCLES, cycleName } from './ChangePanel.tsx';
import { DatePicker } from './DatePicker.tsx';
import { Icon } from './icons.tsx';
import { Pencil } from './ui-icons.tsx';
import { PerkIcon } from './marks.tsx';
import { Sheet } from './overlays.tsx';
import { Picker } from './Picker.tsx';
import { Cell, Group, IconButton } from './ui.tsx';
import { ClearablePreview, LinkInput, NoteInput, Stepper, Toggle, useSubmit } from './inputs.tsx';
import { getState } from '../store.ts';
import { useIconUpload } from '../views/editor/icon-upload.tsx';
import { NameField } from '../views/editor/NameField.tsx';

const PERK_CYCLES: Array<[string, Cycle]> = [...RENEW_CYCLES];
const matchPreset = (c?: Cycle) => (c ? PERK_CYCLES.find(([, p]) => p.unit === c.unit && p.every === c.every)?.[0] : undefined);

/**
 * 附带权益的查看 / 编辑弹窗：
 * - 从详情页点开已有权益时默认进入只读查看态（与钱包/人员弹窗一致：右上角编辑按钮切编辑态，无底部表单按钮）；
 * - 从订阅编辑器打开或新增权益时直接进入编辑态。
 */
export function PerkSheet({
  list,
  perkId,
  onSave,
  onClose,
  initialView = false,
  readonly = false,
  status,
  recoveredText,
  linkedSub,
  onOpenSub,
  onActivate,
  onResale,
  onToggleUsed,
}: {
  list: Perk[];
  /** 编辑项的稳定 id；缺省为新增 */
  perkId?: string;
  onSave: (next: Perk[]) => unknown;
  onClose: () => void;
  /** 从详情页打开已有权益时先以只读详情态展示 */
  initialView?: boolean;
  readonly?: boolean;
  /** 查看态展示的派生状态（active / used / expired / paused / ended） */
  status?: 'active' | 'used' | 'expired' | 'paused' | 'ended';
  /** 查看态展示的已回血金额文案 */
  recoveredText?: string;
  /** 从详情打开已有权益时透传的渐进式操作 */
  linkedSub?: Subscription;
  onOpenSub?: (s: Subscription) => void;
  onActivate?: () => void;
  onResale?: () => void;
  onToggleUsed?: (used: boolean) => unknown;
}) {
  const edit = perkId ? list.find((x) => x.id === perkId) : undefined;
  const isLinked = !!edit?.linkedSubId;
  const startInView = !!edit && initialView;
  const [editing, setEditing] = useState(!startInView);
  const [name, setName] = useState(edit?.name ?? '');
  const [icon, setIcon] = useState(edit?.icon ?? '');
  const [from, setFrom] = useState(edit?.from ?? '');
  const [until, setUntil] = useState(edit?.until ?? '');
  const [cycle, setCycle] = useState<Cycle | undefined>(() => (edit?.cycle ? { ...edit.cycle } : undefined));
  const [customCycle, setCustomCycle] = useState(() => !!edit?.cycle && !matchPreset(edit.cycle));
  const [used, setUsed] = useState(!!edit?.used);
  const [note, setNote] = useState(edit?.note ?? '');

  const pick = useIconUpload((p) => setIcon(p.icon ?? ''));
  const embedded = isDataIcon(icon);
  const iconInvalid = (() => {
    if (!icon.trim()) return false;
    try {
      iconInput(icon);
      return false;
    } catch {
      return true;
    }
  })();

  const cycleKey = !cycle ? '' : customCycle ? 'custom' : (matchPreset(cycle) ?? 'custom');
  const dateInvalid = !!from && !!until && from > until;
  const valid = name.trim().length > 0 && !dateInvalid && !iconInvalid;
  const searchRegion = getState().settings.language?.startsWith('zh') ? 'cn' : 'us';

  const [busy, submit] = useSubmit();
  const enterEdit = () => {
    if (!edit) return;
    pick.cancel();
    setName(edit.name);
    setIcon(edit.icon ?? '');
    setFrom(edit.from ?? '');
    setUntil(edit.until ?? '');
    setCycle(edit.cycle ? { ...edit.cycle } : undefined);
    setCustomCycle(!!edit.cycle && !matchPreset(edit.cycle));
    setUsed(!!edit.used);
    setNote(edit.note ?? '');
    setEditing(true);
  };
  const save = () => {
    if (!valid) return;
    const cleanIcon = icon.trim();
    const item: Perk = {
      id: edit?.id ?? uid(),
      name: name.trim(),
      ...(cleanIcon ? { icon: cleanIcon } : {}),
      ...(from ? { from } : {}),
      ...(until ? { until } : {}),
      ...(cycle ? { cycle: { ...cycle } } : {}),
      ...(isLinked || used ? { used: true } : {}),
      ...(edit?.linkedSubId ? { linkedSubId: edit.linkedSubId } : {}),
      ...(note.trim() ? { note: note.trim() } : {}),
    };
    return submit(() => onSave(edit ? list.map((x) => (x.id === edit.id ? item : x)) : [...list, item]));
  };

  if (!editing && edit) {
    const periodText =
      edit.from && edit.until
        ? `${cnDateFull(edit.from)} – ${cnDateFull(edit.until)}`
        : edit.until
          ? t('detail.perk.untilShort', { date: cnDateFull(edit.until) })
          : edit.from
            ? t('detail.perk.fromShort', { date: cnDateFull(edit.from) })
            : undefined;
    const st = status ?? (edit.used ? 'used' : 'active');
    const showUsedToggle = !readonly && !isLinked && !!onToggleUsed;
    const hasActions = (linkedSub && onOpenSub) || showUsedToggle || (!readonly && (onActivate || onResale));

    return (
      <Sheet
        narrow
        title={edit.name}
        onClose={onClose}
        actions={
          !readonly && (
            <IconButton onClick={enterEdit} title={t('detail.action.edit')} aria-label={t('detail.action.edit')}>
              <Icon name="edit" />
            </IconButton>
          )
        }
      >
        <div className="stack">
          <Group>
            {edit.icon && (
              <Cell label={t('editor.field.icon')}>
                <PerkIcon perk={edit} size={24} proxied />
              </Cell>
            )}
            {st !== 'active' && (
              <Cell label={t('editor.group.status')}>
                <span className={`dt-badge ${st === 'used' ? 'ok' : st === 'paused' ? 'warn' : ''}`}>{t(`detail.perk.status.${st}`)}</span>
              </Cell>
            )}
            {(edit.cycle || !periodText) && <Cell label={t('detail.perk.cycle')}>{edit.cycle ? cycleLabel(edit.cycle) : t('detail.perk.followParent')}</Cell>}
            {periodText && <Cell label={t('detail.charges.head.service')}>{periodText}</Cell>}
            {recoveredText && (
              <Cell label={t('detail.resale.title')}>
                <span className="num gain">{recoveredText}</span>
              </Cell>
            )}
            {edit.note && (
              <Cell label={t('editor.field.notes')}>
                <span style={{ whiteSpace: 'pre-line' }}>{edit.note}</span>
              </Cell>
            )}
          </Group>
          {hasActions && (
            <Group>
              {showUsedToggle && onToggleUsed && (
                <Cell label={t('detail.perk.used')}>
                  <Toggle label={t('detail.perk.used')} checked={!!edit.used} onChange={(next) => void submit(() => onToggleUsed(next))} />
                </Cell>
              )}
              {linkedSub && onOpenSub && (
                <Cell label={t('editor.more.bundle')} onClick={() => onOpenSub(linkedSub)}>
                  {linkedSub.name}
                </Cell>
              )}
              {!readonly && !linkedSub && onActivate && <Cell label={t('detail.perk.activate')} onClick={onActivate} />}
              {!readonly && onResale && <Cell label={t('detail.resale.add')} onClick={onResale} />}
            </Group>
          )}
        </div>
      </Sheet>
    );
  }

  return (
    <Sheet
      narrow
      title={t(edit ? 'detail.perk.editTitle' : 'detail.perk.addTitle')}
      onClose={onClose}
      foot={
        <>
          {edit && (
            <ConfirmButton disabled={busy} onConfirm={() => submit(() => onSave(list.filter((x) => x.id !== edit.id)))}>
              {t('common.delete')}
            </ConfirmButton>
          )}
          <span className="grow" />
          <button
            type="button"
            className="btn"
            onClick={
              startInView
                ? () => {
                    pick.cancel();
                    setEditing(false);
                  }
                : onClose
            }
          >
            {t('common.cancel')}
          </button>
          <button type="button" className="btn primary" disabled={busy || pick.busy || !valid} onClick={save}>
            {t('common.save')}
          </button>
        </>
      }
    >
      <div className="stack">
        <div className="ed-id">
          <button
            type="button"
            className="ed-id-icon"
            aria-label={t('editor.field.iconChange')}
            title={t('editor.field.iconUploadHelp')}
            disabled={pick.busy}
            onClick={pick.open}
            onDragOver={pick.onDragOver}
            onDrop={pick.onDrop}
            onPaste={pick.onPaste}
          >
            <PerkIcon perk={{ name: name || ' ', icon: icon.trim() || undefined }} size={36} />
            <span className="ed-id-edit" aria-hidden="true">
              <Pencil size={15} strokeWidth={2.2} />
            </span>
          </button>
          <div className="ed-id-main">
            <NameField
              value={name}
              region={searchRegion}
              placeholder={t('detail.perk.namePlaceholder')}
              onChange={setName}
              onPick={(h) => {
                pick.cancel();
                setName(h.name.split(/\s*[:：|]\s*|\s[-–—]\s/)[0].trim());
                if (h.icon) setIcon(h.icon);
              }}
              onPickCatalog={(c) => {
                pick.cancel();
                setName(c.name);
                if (c.icon) setIcon(c.icon);
              }}
            />
          </div>
        </div>
        <Group foot={iconInvalid ? t('core.subError.perk') : undefined}>
          <div className="cell icon-field" onDragOver={pick.onDragOver} onDrop={pick.onDrop}>
            <span className="cell-l">
              {t('editor.field.icon')}
              {embedded && <small>{t('editor.field.iconImage')}</small>}
            </span>
            <span className="cell-r icon-actions">
              <LinkInput
                value={embedded ? '' : icon}
                placeholder={pick.busy ? t('editor.field.iconSaving') : embedded ? t('editor.field.iconImported') : t('editor.field.auto')}
                aria-label={t('editor.field.icon')}
                disabled={pick.busy}
                onChange={(e) => {
                  pick.cancel();
                  setIcon((e.target as HTMLInputElement).value);
                }}
                onPaste={pick.onPaste}
              />
              <button type="button" className="chip-btn" disabled={pick.busy} title={t('editor.field.iconUploadHelp')} onClick={pick.open}>
                {t('editor.field.iconUpload')}
              </button>
              {isImageIcon(icon) && (
                <button
                  type="button"
                  className="chip-btn"
                  disabled={pick.busy}
                  title={t('editor.iconStudio.triggerHelp')}
                  onClick={() => pick.openStudio(icon.trim(), icon)}
                >
                  {t('editor.iconStudio.trigger')}
                </button>
              )}
              <ClearablePreview
                label={t('editor.field.iconClear')}
                disabled={pick.busy}
                onClear={
                  icon.trim()
                    ? () => {
                        pick.cancel();
                        setIcon('');
                      }
                    : undefined
                }
              >
                <PerkIcon perk={{ name: name || ' ', icon: icon.trim() || undefined }} size={28} />
              </ClearablePreview>
              {pick.input}
              {pick.studio}
            </span>
          </div>
          <Cell label={t('detail.perk.cycle')}>
            <Picker
              value={cycleKey}
              onChange={(k) => {
                if (!k) {
                  setCustomCycle(false);
                  setCycle(undefined);
                  return;
                }
                if (k === 'custom') {
                  setCustomCycle(true);
                  if (!cycle || cycle.unit === 'lifetime') setCycle({ unit: 'month', every: 1 });
                  return;
                }
                setCustomCycle(false);
                const hit = PERK_CYCLES.find(([id]) => id === k)?.[1];
                if (hit) setCycle({ ...hit });
              }}
              options={[
                { value: '', label: t(from || until ? 'detail.perk.oneOff' : 'detail.perk.followParent') },
                ...PERK_CYCLES.map(([k]) => ({ value: k, label: cycleName(k) })),
                { value: 'custom', label: cycleName('custom') },
              ]}
              ariaLabel={t('detail.perk.cycle')}
            />
          </Cell>
          {customCycle && cycle && cycle.unit !== 'lifetime' && (
            <Cell label={t('editor.unit.every')}>
              <Stepper
                label={t('editor.unit.every')}
                value={cycle.every}
                min={1}
                max={cycle.unit === 'day' ? 3650 : 120}
                unit={() => ''}
                onChange={(every) => setCycle({ ...cycle, every })}
              />
              <Picker
                value={cycle.unit}
                onChange={(u) => setCycle({ ...cycle, unit: u as 'day' | 'week' | 'month' | 'year' })}
                options={(['day', 'week', 'month', 'year'] as const).map((u) => ({
                  value: u,
                  label: t(`editor.unit.${u}`, { count: cycle.every }),
                }))}
                ariaLabel={t('editor.unit.label')}
              />
            </Cell>
          )}
        </Group>
        <Group foot={dateInvalid ? t('core.phase.endTooEarly') : undefined}>
          <Cell label={t('detail.perk.from')}>
            <DatePicker value={from} clearable onChange={(v) => setFrom(v ?? '')} />
          </Cell>
          <Cell label={t('detail.perk.until')}>
            <DatePicker value={until} clearable onChange={(v) => setUntil(v ?? '')} />
          </Cell>
        </Group>
        <Group>
          {!isLinked && (
            <Cell label={t('detail.perk.used')}>
              <Toggle label={t('detail.perk.used')} checked={used} onChange={setUsed} />
            </Cell>
          )}
          <Cell label={t('editor.field.notes')}>
            <NoteInput value={note} placeholder={t('editor.field.optional')} onValue={setNote} />
          </Cell>
        </Group>
      </div>
    </Sheet>
  );
}
