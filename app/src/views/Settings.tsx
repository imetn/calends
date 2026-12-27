import { missingMethods } from '../../../shared/payment-methods.ts';
import { AssignMethodsSheet, type AssignmentPreview } from './AssignMethodsSheet.tsx';
import { quoteUpdatedAt, subscriptionRates } from '../../../shared/metrics.ts';
import { collectCurrencyOf } from '../../../shared/billing.ts';
import { copyParts } from '../components/copy.tsx';
import { base } from '../base.ts';
import { closestCenter, DndContext, KeyboardSensor, MouseSensor, TouchSensor, useSensor, useSensors, type DragEndEvent } from '@dnd-kit/core';
import { arrayMove, SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { useEffect, useMemo, useRef, useState } from 'react';
import { exportSubscriptionsCsv } from '../../../shared/csv.ts';
import type { ImportSource } from '../../../shared/import-ledger.ts';
import { readImportFile } from '../import-file.ts';
import { ImportSheet } from './ImportSheet.tsx';
import { AutoBackupCell, UnlockSheet } from './AutoBackup.tsx';
import { isEncryptedBackup, type EncryptedBackup } from '../../../shared/backup-crypto.ts';
import { avatarOf, REMIND_DAYS, type AppState } from '../../../shared/types.ts';
import { IconButton, Cell, Group, Toolbar } from '../components/ui.tsx';
import { ConfirmButton } from '../components/ConfirmButton.tsx';
import { Icon } from '../components/icons.tsx';
import { ask, LoadFailed, Sheet } from '../components/overlays.tsx';
import { ClearablePreview, LinkInput, Toggle } from '../components/inputs.tsx';
import { adoptRestored, api, logout, refreshFx, rotateIcs, saveSettings, syncFx } from '../store.ts';
import { backupFilesUrl, putBlobs, readBackupZip } from '../files.ts';
import { copyText, run, toast } from '../toast.ts';
import { compressSiteAvatar } from '../handoff.ts';
import { useRemoteImagePaste } from '../remote-icon.ts';
import { MethodPicker } from '../components/MethodPicker.tsx';
import { ChannelsGroup } from './Channels.tsx';
import { usePlugins } from '../plugins/runtime.ts';
import { orderedModules, pluginNav, type ModuleDef } from '../registry.ts';
import { SecurityGroup } from './Security.tsx';
import { EyeOff } from '../components/ui-icons.tsx';
import {
  type AppDock,
  appEntryPosition,
  isAppDock,
  MobileAppBottomSection,
  MobileAppDevices,
  MobileAppSheets,
  MobileAppTopSection,
  useSyncTokens,
} from './MobileAppSection.tsx';
import { CategoriesGroup } from './Categories.tsx';
import { usePref } from '../prefs.ts';
import { PublicSubsSheet, publicCandidates } from './PublicSubs.tsx';
import { go } from '../router.ts';
import { LOCALES, intlLocale, isLocale, locale, t } from '../../../shared/i18n.ts';
import { FlagBox } from '../components/marks.tsx';
import { timeZones } from '../timezones.ts';
import { zoneCountry } from '../zone-countries.ts';
import { preferredLocale } from '../i18n.ts';
import { APP_VERSION, autoCheckUpdate, availableUpdate, checkUpdateNow, clearUpdateCache, useUpdateState } from '../update-check.ts';
import { notesForLocale, RELEASES_PAGE, SETTINGS_CHECK_INTERVAL, type ReleaseInfo } from '../../../shared/version.ts';
import { isUpdateActive, type UpdatePhase, type UpdateStateRecord, type UpdateStatusResponse } from '../../../shared/update.ts';

import { CurrencySelect, Picker } from '../components/Picker.tsx';
import { cnDateFull, localDay, localTime } from '../../../shared/format.ts';

interface Preview {
  day: string;
  digests: Array<{
    key: string;
    subject: string;
    intro: string;
    sections: Array<{ heading: string; rows: Array<{ title: string; sub?: string; amount?: string }> }>;
  }>;
  log: Array<{ dedupe_key: string; subject: string; status: string; sent_at: string }>;
}

function download(name: string, text: string, type: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function icsUrl(state: AppState) {
  return state.settings.icsToken ? `${location.origin}${base(`/cal/${state.settings.icsToken}.ics`)}` : '';
}

export function IcsSheet({ state, onClose }: { state: AppState; onClose: () => void }) {
  const url = icsUrl(state);
  return (
    <Sheet narrow title={t('app.ics.title')} onClose={onClose}>
      <div className="stack">
        <p className="muted" style={{ margin: 0, fontSize: 'var(--fs-2)', lineHeight: 1.6 }}>
          {t('app.ics.intro')}
        </p>
        {url ? (
          <>
            <div className="codebox">{url}</div>
            <div className="sheet-actions">
              <button className="btn" onClick={() => void copyText(url, t('app.ics.copied'))}>
                {t('app.ics.copy')}
              </button>
              <button className="btn ghost" onClick={() => run(rotateIcs, t('app.ics.resetDone'))}>
                {t('app.ics.reset')}
              </button>
              <a className="btn primary" href={url.replace(/^https?:/, 'webcal:')}>
                <Icon name="cal" /> {t('app.ics.subscribe')}
              </a>
            </div>
          </>
        ) : (
          <button className="btn primary" onClick={() => run(rotateIcs, t('app.ics.generated'))}>
            {t('app.ics.generate')}
          </button>
        )}
        <small className="soft">{t('app.ics.note')}</small>
      </div>
    </Sheet>
  );
}

function ReminderPreview({ preview, timezone }: { preview: Preview | null; timezone: string }) {
  if (!preview) return null;
  const todayLog = preview?.log.filter((l) => localDay(l.sent_at, timezone) === preview.day) ?? [];
  const recentLog = preview?.log.filter((l) => localDay(l.sent_at, timezone) !== preview.day) ?? [];
  return (
    <>
      {preview && (preview.digests.length > 0 || todayLog.length > 0) && (
        <Group title={t('settings.today.title', { day: cnDateFull(preview.day) })}>
          {preview.digests.map((d) => (
            <Cell key={d.key} label={d.subject}>
              {t('settings.today.items', { count: d.sections.reduce((a, x) => a + x.rows.length, 0) })}
            </Cell>
          ))}
          {todayLog.map((l) => (
            <Cell key={l.dedupe_key} label={<span style={{ fontSize: 'var(--fs-2)' }}>{l.subject}</span>}>
              <span style={{ color: l.status === 'sent' ? undefined : 'var(--red)', fontSize: 'var(--fs-1)' }}>
                {localTime(l.sent_at, timezone, { part: 'time' })}
              </span>
            </Cell>
          ))}
        </Group>
      )}

      {/* 最近记录今年的只写「月-日 时:分」：完整年份会挤窄标题列，让标题在字中间断行；往年的仍带年份 */}
      {recentLog.length > 0 && (
        <Group title={t('settings.today.recent')}>
          {recentLog.slice(0, 6).map((l) => (
            <Cell key={l.dedupe_key} label={<span style={{ fontSize: 'var(--fs-2)' }}>{l.subject}</span>}>
              <span style={{ color: l.status === 'sent' ? undefined : 'var(--red)', fontSize: 'var(--fs-1)', whiteSpace: 'nowrap' }}>
                {localTime(l.sent_at, timezone, { today: preview.day })}
              </span>
            </Cell>
          ))}
        </Group>
      )}
    </>
  );
}

export function Settings({ state, today, modules }: { state: AppState; today: string; modules: ModuleDef[] }) {
  const s = state.settings;
  const lang = intlLocale();
  const [showAllRates, setShowAllRates] = useState(false);
  const ratesUpdatedAt = quoteUpdatedAt(state.fx);
  const rates = useMemo(() => subscriptionRates(state, today), [state, today]);
  const rateFormat = useMemo(() => new Intl.NumberFormat(lang, { maximumSignificantDigits: 5 }), [lang]);
  // 约 400 个时区各建两次 Intl 格式器，按时区、语言和日期（夏令时偏移）缓存
  const zones = useMemo(() => timeZones(s.timezone, lang).map((z) => ({ ...z, icon: <FlagBox cc={zoneCountry(z.value)} /> })), [s.timezone, lang, today]);
  // 侧边栏模块按设置里的顺序列出，拖动后存回 navOrder（服务端，多台设备一致）
  const navRows = orderedModules(modules, s.navOrder);
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 4 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 120, tolerance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const unassigned = useMemo(() => missingMethods(state, today), [state, today]);
  const defaultMethod = state.methods.find((m) => m.id === s.defaultMethodId);
  const [assignment, setAssignment] = useState<AssignmentPreview | null>(null);
  const { rev } = state;
  const previewAssignment =
    defaultMethod && rev !== undefined && !state.readonly
      ? () => setAssignment({ method: defaultMethod, rev, today, rows: unassigned, subscriptions: state.subscriptions })
      : undefined;
  const [preview, setPreview] = useState<Preview | null>(null);
  const [name, setName] = useState(s.displayName);
  const [ics, setIcs] = useState(false);
  const [pubSubs, setPubSubs] = useState(false);
  const [importing, setImporting] = useState<ImportSource | null>(null);
  const [reading, setReading] = useState(false);
  const [sendLog, setSendLog] = useState(false);
  const pluginSnap = usePlugins();
  const installedPlugins = pluginSnap.plugins;
  const apps = useSyncTokens(!state.readonly);
  const [appsDock, setAppsDock] = usePref<AppDock>('apps-dock', 'top', isAppDock);
  const appPosition = appEntryPosition(apps, appsDock, state.readonly);
  const restoreAppEntry = () => {
    setAppsDock('top');
    window.scrollTo({ top: 0 });
  };
  const dismissAppEntry = (choice: 'hidden' | 'bottom') => {
    setAppsDock(choice);
    toast(choice === 'hidden' ? t('settings.security.apps.hidden') : t('settings.security.apps.movedToBottom'), {
      id: 'apps-dock',
      action: { label: t('ui.undo'), onClick: restoreAppEntry },
    });
  };

  // 读取失败要显示出来：不能把失败当成「今天没有提醒」「汇率覆盖未知」
  const [failed, setFailed] = useState({ preview: false, fx: false });
  // 重试成功但没有记录时，这一行和面板一起消失，不留空面板
  const showLog = failed.preview || (!!preview && (preview.digests.length > 0 || preview.log.length > 0));
  const loadPreview = () =>
    api<Preview>('/api/notify/preview').then(
      (v) => {
        setPreview(v);
        setFailed((f) => ({ ...f, preview: false }));
      },
      () => setFailed((f) => ({ ...f, preview: true })),
    );
  const [fxs, setFxs] = useState<{ needed: number; covered: number; sources: Record<string, number>; first?: string } | null>(null);
  const loadFx = () =>
    api<typeof fxs>('/api/fx/status').then(
      (v) => {
        setFxs(v);
        setFailed((f) => ({ ...f, fx: false }));
      },
      () => setFailed((f) => ({ ...f, fx: true })),
    );
  useEffect(() => {
    loadPreview();
    loadFx();
  }, []);

  const pickImport = () => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.csv,.zip,.db,.sqlite,text/csv,application/zip';
    input.onchange = async () => {
      const file = input.files?.[0];
      if (!file) return;
      setReading(true);
      try {
        const source = await readImportFile(file, state.methods, today);
        if (!source.rows.length) toast(t('settings.toast.csvEmpty'), 'error');
        else setImporting(source);
      } catch (e) {
        toast(e instanceof Error ? e.message : t('core.import.invalid'), 'error');
      } finally {
        setReading(false);
      }
    };
    input.click();
  };
  // 备份恢复：整份交给服务端，订阅、支付方式、设置、汇率一起原样还原
  const [restoring, setRestoring] = useState<{
    raw: unknown;
    subs: number;
    methods: number;
    exportedAt?: string;
    version: number;
    /** 「备份（含文件）」ZIP 里的文件内容，恢复 JSON 后逐个补回 */
    blobs?: Map<string, Uint8Array>;
    /** 备份里的文件条数（v4 起有） */
    files: number;
  } | null>(null);
  // 自动备份上传的是加密文件：先要口令在浏览器里解开
  const [locked, setLocked] = useState<EncryptedBackup | null>(null);
  const onJson = (text: string, blobs?: Map<string, Uint8Array>) => {
    try {
      const raw = JSON.parse(text) as unknown;
      if (isEncryptedBackup(raw)) return setLocked(raw);
      const j = raw as { subscriptions?: unknown[]; methods?: unknown[]; files?: unknown[]; exportedAt?: string; version?: number };
      if (!Array.isArray(j.subscriptions)) throw new Error();
      setRestoring({
        raw: j,
        subs: j.subscriptions.length,
        methods: j.methods?.length ?? 0,
        exportedAt: j.exportedAt,
        version: j.version ?? 1,
        blobs,
        files: j.files?.length ?? 0,
      });
    } catch {
      toast(t('settings.toast.badBackup'), 'error');
    }
  };

  // 恢复入口收 JSON 备份，也收「备份（含文件）」的 ZIP
  const pickRestore = () => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.json,.zip,application/json,application/zip';
    input.onchange = async () => {
      const file = input.files?.[0];
      if (!file) return;
      if (!/\.zip$/i.test(file.name) && file.type !== 'application/zip') return onJson(await file.text());
      try {
        const { json, blobs } = await readBackupZip(file);
        onJson(json, blobs);
      } catch {
        toast(t('settings.toast.badBackup'), 'error');
      }
    };
    input.click();
  };

  const exportCsv = () => download(`subscriptions-${today}.csv`, exportSubscriptionsCsv(state, today), 'text/csv');

  const hour = (h: number) => `${String(h).padStart(2, '0')}:00`;
  return (
    <>
      <Toolbar title={t('settings.title')} />
      <div className="page fade-in stack" style={{ maxWidth: 720, gap: 26, margin: '0 auto' }}>
        {(appPosition === 'top' || appPosition === 'manage') && (
          <Group title={t('settings.security.apps.sectionTitle')}>
            {appPosition === 'top' ? <MobileAppTopSection apps={apps} onDismiss={dismissAppEntry} /> : <MobileAppDevices apps={apps} tz={s.timezone} />}
          </Group>
        )}

        <Group title={t('settings.general.title')}>
          <Cell label={t('settings.general.language')}>
            <Picker
              value={isLocale(s.language) ? s.language : ''}
              onChange={(v) => run(() => saveSettings({ language: v || undefined }))}
              options={[
                { value: '', label: t('settings.general.followSystem'), hint: LOCALES.find((l) => l.code === preferredLocale())?.name },
                ...LOCALES.map((l) => ({
                  value: l.code as string,
                  label: l.name,
                  icon: (
                    <span className="cp-flag">
                      <img src={base(`/flags/${l.flag}.png`)} alt="" />
                    </span>
                  ),
                })),
              ]}
              ariaLabel={t('settings.general.language')}
            />
          </Cell>
          <Cell label={t('settings.general.name')}>
            <input
              value={name}
              placeholder={t('settings.general.namePlaceholder')}
              onChange={(e) => setName((e.target as HTMLInputElement).value)}
              onBlur={() => name.trim() !== s.displayName && run(() => saveSettings({ displayName: name.trim() }), t('settings.toast.saved'))}
            />
          </Cell>
          <AvatarField
            avatar={s.avatar}
            onChange={(v, opts) =>
              opts?.silent
                ? saveSettings({ avatar: v as string | undefined })
                : run(() => saveSettings({ avatar: v as string | undefined }), t('settings.toast.saved'))
            }
          />
          <Cell label={t('settings.general.startPage')}>
            <Picker
              value={s.startPage ?? ''}
              onChange={(v) => run(() => saveSettings({ startPage: v || undefined }))}
              options={[
                { value: '', label: t('app.nav.overview') },
                ...modules.filter((m) => m.nav.startOption).map((m) => ({ value: m.id, label: t(`app.nav.${m.nav.label}`) })),
              ]}
              ariaLabel={t('settings.general.startPageAria')}
            />
          </Cell>
          <Cell label={t('settings.general.baseCurrency')}>
            <CurrencySelect
              value={s.baseCurrency}
              onChange={(c) => run(() => saveSettings({ baseCurrency: c }))}
              ariaLabel={t('settings.general.baseCurrency')}
            />
          </Cell>
          <Cell label={copyParts(t('settings.general.signedAmounts'))}>
            <Toggle
              label={t('settings.general.signedAmounts')}
              checked={s.signedAmounts !== false}
              onChange={(v) => run(() => saveSettings({ signedAmounts: v }))}
            />
          </Cell>
          <Cell label={t('settings.general.gainColor')}>
            {/* 示例数字跟着当前配色变，选项的意思一眼能看出来 */}
            <span className="gain-sample tnum" aria-hidden="true">
              <span className="gain">+12</span>
              <span className="loss">−12</span>
            </span>
            <Picker
              value={s.gainColor ?? 'green'}
              onChange={(v) => run(() => saveSettings({ gainColor: v === 'red' ? 'red' : 'green' }))}
              options={[
                { value: 'green', label: t('settings.general.gainGreen') },
                { value: 'red', label: t('settings.general.gainRed') },
              ]}
              ariaLabel={t('settings.general.gainColor')}
            />
          </Cell>
          <Cell label={t('settings.general.timezone')}>
            <Picker
              value={s.timezone}
              onChange={(z) => run(() => saveSettings({ timezone: z }))}
              options={zones}
              search
              ariaLabel={t('settings.general.timezone')}
            />
          </Cell>
          <Cell label={t('settings.general.weekStart')}>
            <Picker
              value={String(s.weekStart ?? 1)}
              onChange={(v) => run(() => saveSettings({ weekStart: v === '0' ? 0 : 1 }))}
              options={[
                { value: '1', label: t('settings.general.monday') },
                { value: '0', label: t('settings.general.sunday') },
              ]}
              ariaLabel={t('settings.general.weekStartAria')}
            />
          </Cell>
          <VersionCells />
        </Group>

        {!state.readonly && (
          <Group title={t('plugins.title')}>
            {installedPlugins.map((p) => {
              // 异常（文件缺失、出错）只在副标题说一次，右侧不再重复
              const abnormal = p.status === 'missing_assets' || p.status === 'error';
              return (
                <Cell
                  key={p.id}
                  label={p.manifest.name}
                  sub={abnormal ? t(`plugins.status.${p.status}`) : undefined}
                  onClick={() => go(`settings/plugins?plugin=${encodeURIComponent(p.id)}`)}
                >
                  {!abnormal && <span className={p.status === 'enabled' ? undefined : 'soft'}>{t(`plugins.status.${p.status}`)}</span>}
                </Cell>
              );
            })}
            <Cell label={<span style={{ color: 'var(--accent)' }}>{t('plugins.browse')}</span>} onClick={() => go('settings/plugins')} />
          </Group>
        )}

        <Group title={t('settings.sidebar.title')}>
          {/* 模块顺序：拖动把手调整，侧边栏跟着变；能隐藏的右边有开关 */}
          <DndContext
            sensors={sensors}
            collisionDetection={closestCenter}
            onDragEnd={(e: DragEndEvent) => {
              if (!e.over || e.active.id === e.over.id) return;
              const keys = navRows.map((m) => m.id);
              const next = arrayMove(keys, keys.indexOf(String(e.active.id)), keys.indexOf(String(e.over.id)));
              void run(() => saveSettings({ navOrder: next }));
            }}
          >
            <SortableContext items={navRows.map((m) => m.id)} strategy={verticalListSortingStrategy}>
              {navRows.map(({ id, nav }) => (
                <NavRow
                  key={id}
                  id={id}
                  label={t(`app.nav.${nav.label}`)}
                  checked={nav.hideable ? !(s.hiddenNav ?? []).includes(id) : undefined}
                  onToggle={(v) => {
                    const rest = (s.hiddenNav ?? []).filter((x) => x !== id);
                    void run(() => saveSettings({ hiddenNav: v ? rest : [...rest, id] }));
                  }}
                />
              ))}
            </SortableContext>
          </DndContext>
          {/* 启用中的插件独立页：与核心模块共用 hiddenNav，可随时在侧栏隐藏（仍可从插件卡片或 ⌘K 打开） */}
          {pluginNav(pluginSnap).map(({ path, label }) => {
            const shown = !(s.hiddenNav ?? []).includes(path);
            return (
              <Cell key={path} label={label}>
                <Toggle
                  label={label}
                  checked={shown}
                  onChange={(v) => {
                    const rest = (s.hiddenNav ?? []).filter((x) => x !== path);
                    void run(() => saveSettings({ hiddenNav: v ? rest : [...rest, path] }));
                  }}
                />
              </Cell>
            );
          })}
          {/* 即将扣款在侧边栏最下面，这里也放在最后 */}
          <Cell label={t('settings.sidebar.upcoming')}>
            <Toggle
              label={t('settings.sidebar.upcoming')}
              checked={s.sidebarUpcoming !== false}
              onChange={(v) => run(() => saveSettings({ sidebarUpcoming: v }))}
            />
          </Cell>
          {s.sidebarUpcoming !== false && (
            <Cell label={t('settings.sidebar.lookAhead')}>
              <Picker
                value={s.upcomingDays ?? 45}
                onChange={(n) => run(() => saveSettings({ upcomingDays: n }))}
                options={[
                  { value: 0, label: t('settings.sidebar.thisMonth') },
                  ...[3, 7, 14, 30, 45, 60, 90, 180].map((n) => ({ value: n, label: t('settings.days', { count: n }) })),
                ]}
                ariaLabel={t('settings.sidebar.lookAheadAria')}
                search={false}
              />
            </Cell>
          )}
        </Group>

        <Group title={t('settings.remind.title')}>
          <Cell label={t('settings.remind.lead')}>
            <Picker
              value={s.remindDays}
              onChange={(n) => run(() => saveSettings({ remindDays: n }))}
              options={[
                ...REMIND_DAYS.map((n) => ({ value: n as number, label: n === 0 ? t('settings.remind.sameDay') : t('settings.days', { count: n }) })),
                { value: -1, label: t('settings.remind.never') },
              ]}
              ariaLabel={t('settings.remind.lead')}
            />
          </Cell>
          <Cell label={t('settings.remind.hour')}>
            <Picker
              value={s.notifyHour}
              onChange={(h) => run(() => saveSettings({ notifyHour: h }))}
              options={Array.from({ length: 24 }, (_, h) => ({ value: h, label: hour(h) }))}
              ariaLabel={t('settings.remind.hour')}
              search={false}
            />
          </Cell>
          <Cell label={t('settings.remind.monthly')}>
            <Toggle label={t('settings.remind.monthly')} checked={s.monthlyDigest} onChange={(v) => run(() => saveSettings({ monthlyDigest: v }))} />
          </Cell>
          <Cell
            label={<span style={{ color: 'var(--accent)' }}>{t('settings.remind.test')}</span>}
            onClick={() =>
              run(async () => {
                const r = await api<{ sent: boolean; reason?: string; results?: Array<{ channel: string; ok: boolean; error?: string }> }>('/api/notify/test', {
                  method: 'POST',
                  body: '{}',
                });
                if (!r.sent) throw new Error(r.reason ?? t('settings.remind.testFailed'));
                const bad = r.results?.filter((x) => !x.ok) ?? [];
                if (bad.length)
                  throw new Error(
                    bad.map((x) => t('settings.remind.channelError', { channel: x.channel, error: x.error })).join(t('settings.remind.errorSep')),
                  );
                loadPreview();
              }, t('settings.remind.testSent'))
            }
          />
          <Cell
            label={<span style={{ color: 'var(--accent)' }}>{t('settings.remind.preview')}</span>}
            // 今天没有要发的提醒：直接说明，不打开空白或原始数据页
            onClick={() => (preview && !preview.digests.length ? toast(t('notify.previewEmpty')) : window.open(base('/api/notify/preview?html=1'), '_blank'))}
          />
          {/* 发送记录属于日志，不占设置页：没有记录时不出这一行；读取失败时在行上写明，点进去重试 */}
          {showLog && (
            <Cell label={t('settings.remind.log')} onClick={() => setSendLog(true)}>
              {failed.preview && <span style={{ color: 'var(--red)' }}>{t('ui.loadFailed')}</span>}
            </Cell>
          )}
        </Group>

        <ChannelsGroup state={state} />

        <Group title={t('settings.books.title')}>
          <Cell label={t('settings.books.defaultMethod')}>
            <MethodPicker methods={state.methods} value={s.defaultMethodId} onChange={(id) => run(() => saveSettings({ defaultMethodId: id }))} />
          </Cell>
          {unassigned.length > 0 && (
            <Cell label={t('core.insight.noMethod.title', { count: unassigned.length })} onClick={previewAssignment}>
              {previewAssignment && <span style={{ color: 'var(--accent)' }}>{t('settings.books.preview')}</span>}
            </Cell>
          )}
          <Cell label={t('settings.books.collectCurrency')}>
            <CurrencySelect
              value={collectCurrencyOf(s)}
              onChange={(c) => run(() => saveSettings({ collectCurrency: c }))}
              ariaLabel={t('settings.books.collectCurrency')}
            />
          </Cell>
        </Group>

        <CategoriesGroup state={state} />

        <Group title={t('settings.fx.title')}>
          <Cell
            label={<span style={{ color: 'var(--accent)' }}>{t('settings.fx.current')}</span>}
            sub={ratesUpdatedAt && t('settings.fx.updatedAt', { time: localTime(ratesUpdatedAt, state.settings.timezone, { today }) })}
            onClick={() => run(refreshFx, t('settings.fx.updated'))}
          >
            {rates.length ? (
              <span className="fx-quotes" dir="ltr">
                {(showAllRates ? rates : rates.slice(0, 3)).map(({ currency, rate }) => (
                  <span key={currency}>
                    1 {currency} = {rate === null ? '—' : rateFormat.format(rate)} {s.baseCurrency}
                  </span>
                ))}
              </span>
            ) : (
              s.baseCurrency
            )}
          </Cell>
          {rates.length > 3 && (
            <Cell
              label={showAllRates ? t('report.checkup.less') : t('report.checkup.more', { count: rates.length - 3 })}
              onClick={() => setShowAllRates(!showAllRates)}
            />
          )}
          {failed.fx && !fxs ? (
            <LoadFailed onRetry={() => void loadFx()} />
          ) : (
            <Cell label={t('settings.fx.history')} sub={fxs?.first ? t('settings.fx.earliest', { date: cnDateFull(fxs.first) }) : undefined}>
              {fxs ? t('settings.fx.coverage', { covered: fxs.covered, count: fxs.needed }) : '…'}
            </Cell>
          )}
          {fxs && fxs.covered < fxs.needed && (
            <Cell
              label={<span style={{ color: 'var(--accent)' }}>{t('settings.fx.fill')}</span>}
              onClick={() =>
                run(async () => {
                  await syncFx();
                  await loadFx();
                }, t('settings.fx.historyUpdated'))
              }
            />
          )}
        </Group>

        <Group title={t('settings.open.public')}>
          <Cell label={t('settings.publicPage.access')} sub={s.publicView ? `${location.origin}${base('/public')}` : undefined}>
            <Toggle
              label={t('settings.publicPage.access')}
              checked={s.publicView}
              onChange={(v) => run(() => saveSettings({ publicView: v }), v ? t('settings.open.publicOn') : t('settings.open.publicOff'))}
            />
          </Cell>
          <Cell label={t('settings.publicPage.title')} onClick={() => go('settings/public')} />
          {s.publicView && (
            <Cell label={t('settings.open.publicSubs')} onClick={() => setPubSubs(true)}>
              {(() => {
                const all = publicCandidates(state, today);
                const hidden = new Set(s.publicHidden ?? []);
                return `${all.filter((x) => !hidden.has(x.id)).length} / ${all.length}`;
              })()}
            </Cell>
          )}
          {s.publicView && (
            <Cell
              label={<span style={{ color: 'var(--accent)' }}>{t('settings.open.previewPublic')}</span>}
              onClick={() => window.open(base('/public'), '_blank')}
            />
          )}
        </Group>

        <Group
          title={t('settings.open.title')}
          action={
            appPosition === 'hidden' && (
              <IconButton aria-label={t('settings.security.apps.restoreEntry')} title={t('settings.security.apps.restoreEntry')} onClick={restoreAppEntry}>
                <EyeOff size={16} />
              </IconButton>
            )
          }
        >
          <Cell label={t('settings.open.ics')} onClick={() => setIcs(true)}>
            {s.icsToken ? t('settings.open.on') : t('settings.open.off')}
          </Cell>
          <Cell label={t('settings.open.ai')}>
            <Toggle
              label={t('settings.open.ai')}
              checked={s.aiEnabled !== false}
              onChange={(v) => run(() => saveSettings({ aiEnabled: v }), v ? t('settings.open.aiOn') : t('settings.open.aiOff'))}
            />
          </Cell>
          {s.aiEnabled !== false && (
            <Cell label={<span style={{ color: 'var(--accent)' }}>{t('settings.open.manageAi')}</span>} onClick={() => go('connect')} />
          )}
        </Group>

        {!state.readonly && <SecurityGroup state={state} />}

        <Group title={t('settings.data.title')}>
          <Cell
            label={t('settings.data.importCsv')}
            sub={reading ? t('settings.import.reading') : t('settings.import.formats')}
            onClick={reading ? undefined : pickImport}
          />
          <Cell label={t('settings.data.restore')} onClick={pickRestore} />
          <Cell label={t('settings.data.exportCsv')} onClick={exportCsv} />
          <Cell label={t('settings.data.backup')} onClick={() => (location.href = base('/api/backup'))} />
          {state.filesEnabled !== false && !!state.files?.length && <Cell label={t('files.backup')} onClick={() => (location.href = backupFilesUrl())} />}
          {!state.readonly && <AutoBackupCell timezone={s.timezone} />}
        </Group>

        {appPosition === 'bottom' && <MobileAppBottomSection apps={apps} onPinToTop={restoreAppEntry} />}

        <TelemetryGroup />

        <Group>
          <button className="cell tap logout-cell" onClick={() => logout()}>
            {t('settings.logout')}
          </button>
        </Group>
      </div>

      {!state.readonly && <MobileAppSheets apps={apps} />}
      {locked && (
        <UnlockSheet
          file={locked}
          onClose={() => setLocked(null)}
          onOpen={(json) => {
            setLocked(null);
            onJson(json);
          }}
        />
      )}
      {assignment && <AssignMethodsSheet preview={assignment} onClose={() => setAssignment(null)} />}
      {restoring && (
        <Sheet
          narrow
          title={t('settings.data.restore')}
          onClose={() => setRestoring(null)}
          foot={
            <>
              <span className="grow" />
              <button className="btn" onClick={() => setRestoring(null)}>
                {t('settings.restore.cancel')}
              </button>
              <button
                className="btn primary"
                onClick={() =>
                  run(async () => {
                    const r = await api<{ restored: { subscriptions: number; methods: number; fxDays: number }; state: AppState }>('/api/backup', {
                      method: 'POST',
                      body: JSON.stringify(restoring.raw),
                    });
                    adoptRestored(r.state);
                    // 文件内容在账本恢复之后补回：服务端只收新元数据里引用到的
                    const lost = restoring.blobs?.size ? await putBlobs(restoring.blobs) : 0;
                    setRestoring(null);
                    if (lost) toast(t('files.failed', { count: lost }), 'error');
                    return r;
                  }, t('settings.restore.done'))
                }
              >
                {t('settings.restore.replace')}
              </button>
            </>
          }
        >
          <Group foot={t('settings.restore.warning')}>
            <Cell label={t('settings.restore.subs')}>{t('settings.restore.count', { count: restoring.subs })}</Cell>
            <Cell label={t('settings.restore.methods')}>{t('settings.restore.count', { count: restoring.methods })}</Cell>
            {restoring.files > 0 && <Cell label={t('files.card')}>{t('settings.restore.count', { count: restoring.files })}</Cell>}
            {restoring.exportedAt && <Cell label={t('settings.restore.time')}>{localTime(restoring.exportedAt, state.settings.timezone)}</Cell>}
            {restoring.version < 2 && <Cell label={t('settings.restore.format')}>{t('settings.restore.legacy')}</Cell>}
          </Group>
        </Sheet>
      )}
      {sendLog && showLog && (
        <Sheet narrow title={t('settings.remind.log')} onClose={() => setSendLog(false)}>
          <div className="stack" style={{ gap: 26 }}>
            {/* 刷新失败时上次读到的记录还在，留着并写明，不当成最新 */}
            {failed.preview && (
              <Group>
                <LoadFailed onRetry={() => void loadPreview()} />
              </Group>
            )}
            {preview && <ReminderPreview preview={preview} timezone={s.timezone} />}
          </div>
        </Sheet>
      )}
      {ics && <IcsSheet state={state} onClose={() => setIcs(false)} />}
      {pubSubs && <PublicSubsSheet state={state} today={today} onClose={() => setPubSubs(false)} />}
      {importing && <ImportSheet source={importing} state={state} today={today} onClose={() => setImporting(null)} />}
    </>
  );
}

/** 仅在部署允许用户更改匿名统计时显示整个分组。 */
function TelemetryGroup() {
  const [view, setView] = useState<{ enabled: boolean; forcedOff: boolean } | null>(null);
  useEffect(() => {
    api<{ enabled: boolean; forcedOff: boolean }>('/api/telemetry').then(setView, () => undefined);
  }, []);
  if (!view || view.forcedOff) return null;
  const toggle = (enabled: boolean) =>
    run(async () => {
      setView((v) => v && { ...v, enabled });
      setView(await api<{ enabled: boolean; forcedOff: boolean }>('/api/telemetry', { method: 'PUT', body: JSON.stringify({ enabled }) }));
    });
  return (
    <Group>
      <div className="cell">
        <span className="telemetry-label">
          {t('settings.general.telemetry')}
          <small>{t('settings.general.telemetryNote')}</small>
        </span>
        <Toggle checked={view.enabled} onChange={(v) => void toggle(v)} label={t('settings.general.telemetry')} />
      </div>
    </Group>
  );
}

/** 版本与更新：一行显示当前版本；有新版时标出并可点开升级面板，支持宿主机更新器时提供一键更新与自动更新开关 */
function VersionCells() {
  const u = useUpdateState();
  const update = availableUpdate(u);
  const [updater, setUpdater] = useState<UpdateStatusResponse | null>(null);
  const [savingAuto, setSavingAuto] = useState(false);
  // 打开设置页时结果超过几分钟就重查，不让版本行停在过时的「已是最新」
  useEffect(() => autoCheckUpdate(SETTINGS_CHECK_INTERVAL), []);
  useEffect(() => {
    api<UpdateStatusResponse>('/api/update').then(setUpdater, () => undefined);
  }, []);

  const active = isUpdateActive(updater?.state?.phase);
  const rolledBack = updater?.state?.phase === 'rolled_back';
  const lastFailed = updater?.state?.phase === 'failed';

  // 已检查过且没有新版：显示「最新」徽标；从未检查过才显示「检查更新」
  const status = u.checking ? (
    '…'
  ) : u.failed ? (
    <span className="badge red">{t('settings.update.failed')}</span>
  ) : u.cache?.latest ? (
    <span className="badge">{t('settings.update.upToDate')}</span>
  ) : (
    <span style={{ color: 'var(--accent)' }}>{t('settings.update.check')}</span>
  );
  const [sheet, setSheet] = useState(false);
  const [cfSheet, setCfSheet] = useState(false);
  const canOpenSheet = Boolean(update || active || rolledBack || lastFailed || updater?.cf?.previousVersionId);
  // 面板开着时既没有新版也没有进行中/异常/可回滚状态才自动关闭
  useEffect(() => {
    if (!canOpenSheet) setSheet(false);
  }, [canOpenSheet]);
  const upToDate = !u.failed && !!u.cache?.latest;
  const onClick = canOpenSheet ? () => setSheet(true) : upToDate || u.checking ? undefined : () => void checkUpdateNow();

  const toggleAuto = (next: boolean) =>
    run(async () => {
      setSavingAuto(true);
      setUpdater((prev) => (prev ? { ...prev, autoUpdate: next } : prev));
      try {
        const res = await api<{ ok: boolean; autoUpdate: boolean }>('/api/update/policy', {
          method: 'POST',
          body: JSON.stringify({ autoUpdate: next }),
        });
        setUpdater((prev) => (prev ? { ...prev, autoUpdate: res.autoUpdate } : prev));
        toast(t(res.autoUpdate ? 'settings.update.autoEnabled' : 'settings.update.autoDisabled'));
      } catch (e) {
        setUpdater((prev) => (prev ? { ...prev, autoUpdate: !next } : prev));
        throw e;
      } finally {
        setSavingAuto(false);
      }
    });

  return (
    <>
      <Cell label={t('settings.update.current')} onClick={onClick}>
        {`v${APP_VERSION}`}
        {active ? (
          <span className="badge accent">{t('settings.update.updating')}</span>
        ) : update ? (
          <span className="badge accent">{`${t('settings.update.available')} v${update.version}`}</span>
        ) : rolledBack ? (
          <span className="badge red">{t('settings.update.rolledBackBadge')}</span>
        ) : (
          status
        )}
      </Cell>
      {updater?.runtime === 'cloudflare' && updater.reason !== 'base_path_unsupported' && (
        <Cell label={t('settings.update.cfConfig')} onClick={() => setCfSheet(true)}>
          <span className={updater.cf?.configured ? 'badge' : 'muted'}>
            {t(updater.cf?.configured ? 'settings.update.cfConfigured' : 'settings.update.cfNotConfigured')}
          </span>
        </Cell>
      )}
      {updater?.supported && (
        <Cell label={t('settings.update.auto')}>
          <Toggle checked={updater.autoUpdate} disabled={savingAuto || active} onChange={(v) => void toggleAuto(v)} label={t('settings.update.auto')} />
        </Cell>
      )}
      {sheet && canOpenSheet && (
        <UpgradeSheet
          release={update}
          updater={updater}
          onUpdaterChange={setUpdater}
          onOpenCfConfig={() => {
            setSheet(false);
            setCfSheet(true);
          }}
          onClose={() => setSheet(false)}
        />
      )}
      {cfSheet && updater?.runtime === 'cloudflare' && (
        <CfUpdaterConfigSheet updater={updater} onUpdaterChange={setUpdater} onClose={() => setCfSheet(false)} />
      )}
    </>
  );
}

function CfUpdaterConfigSheet({
  updater,
  onUpdaterChange,
  onClose,
}: {
  updater: UpdateStatusResponse;
  onUpdaterChange: (next: UpdateStatusResponse) => void;
  onClose: () => void;
}) {
  const cf = updater.cf;
  const [accountId, setAccountId] = useState(cf?.accountId ?? '');
  const [scriptName, setScriptName] = useState(cf?.scriptName || 'calends');
  const [token, setToken] = useState('');
  const [saving, setSaving] = useState(false);

  const save = async () => {
    setSaving(true);
    try {
      const next = await api<UpdateStatusResponse>('/api/update/cf-config', {
        method: 'PUT',
        body: JSON.stringify({ accountId: accountId.trim(), scriptName: scriptName.trim(), token: token.trim() || undefined }),
      });
      onUpdaterChange(next);
      toast(t('settings.update.cfSaved'));
      onClose();
    } catch (e) {
      toast(e instanceof Error ? e.message : t('settings.update.updateFailed'), 'error');
    } finally {
      setSaving(false);
    }
  };

  const clear = async () => {
    setSaving(true);
    try {
      const next = await api<UpdateStatusResponse>('/api/update/cf-config', { method: 'DELETE' });
      onUpdaterChange(next);
      toast(t('settings.update.cfCleared'));
      onClose();
    } catch (e) {
      toast(e instanceof Error ? e.message : t('settings.update.updateFailed'), 'error');
    } finally {
      setSaving(false);
    }
  };

  const fieldProps = { autoComplete: 'off', autoCapitalize: 'off', spellCheck: false } as const;

  const foot = (
    <>
      {cf?.configured && (
        <ConfirmButton disabled={saving} onConfirm={() => void clear()}>
          {t('settings.update.cfClear')}
        </ConfirmButton>
      )}
      <span className="grow" />
      <button
        type="button"
        className="btn primary"
        disabled={saving || !accountId.trim() || !scriptName.trim() || (!token.trim() && !cf?.hasToken)}
        onClick={() => void save()}
      >
        {t('settings.update.cfSave')}
      </button>
    </>
  );

  return (
    <Sheet narrow title={t('settings.update.cfTitle')} onClose={onClose} foot={foot}>
      <div className="stack upgrade">
        <Group
          foot={
            <>
              {t('settings.update.cfHint')}{' '}
              <a href={upgradeDocs('#cloudflare')} target="_blank" rel="noopener noreferrer">
                {t('settings.update.guide')}
                <Icon name="external" size={12} />
              </a>
            </>
          }
        >
          <Cell label={t('settings.update.cfAccountId')}>
            <input
              {...fieldProps}
              aria-label={t('settings.update.cfAccountId')}
              value={accountId}
              placeholder="32-hex Account ID"
              onChange={(e) => setAccountId(e.target.value)}
            />
          </Cell>
          <Cell label={t('settings.update.cfScriptName')}>
            <input
              {...fieldProps}
              aria-label={t('settings.update.cfScriptName')}
              value={scriptName}
              placeholder="calends"
              onChange={(e) => setScriptName(e.target.value)}
            />
          </Cell>
          <Cell label={t('settings.update.cfToken')}>
            <input
              type="password"
              autoComplete="new-password"
              aria-label={t('settings.update.cfToken')}
              value={token}
              placeholder={cf?.hasToken ? t('settings.update.cfTokenKept') : 'Cloudflare API Token'}
              onChange={(e) => setToken(e.target.value)}
            />
          </Cell>
        </Group>
      </div>
    </Sheet>
  );
}

/** 只有一行安装的升级命令是确定的；Docker（compose、docker run、固定标签、源码构建）和 Cloudflare 做法不一，只给文档 */
const UPGRADE_COMMANDS: Record<string, string> = {
  installer: 'curl -fsSL https://calends.date/install.sh | sudo bash',
};

/** 指向 14 语言官方文档站的升级与自动更新说明 */
const upgradeDocs = (hash = '') => {
  const loc = locale().toLowerCase();
  const prefix = loc === 'zh-cn' ? '' : `/${loc === 'en-au' ? 'en' : loc}`;
  return `https://docs.calends.date${prefix}/self-host/upgrade/${hash}`;
};

/** 各运行方式怎么升级的一句话；Docker 和自己解压的压缩包都报 node，说法要两者都适用 */
const UPGRADE_HOW: Record<string, string> = {
  cloudflare: 'settings.update.howCloudflare',
  node: 'settings.update.howNode',
  installer: 'settings.update.howInstaller',
};

const PHASE_KEYS: Partial<Record<UpdatePhase, string>> = {
  queued: 'settings.update.phase.queued',
  checking: 'settings.update.phase.checking',
  verifying: 'settings.update.phase.verifying',
  downloading: 'settings.update.phase.downloading',
  stopping: 'settings.update.phase.stopping',
  backing_up: 'settings.update.phase.backing_up',
  installing: 'settings.update.phase.installing',
  starting: 'settings.update.phase.starting',
  verifying_health: 'settings.update.phase.verifying_health',
};

function UpgradeSheet({
  release,
  updater,
  onUpdaterChange,
  onOpenCfConfig,
  onClose,
}: {
  release?: ReleaseInfo;
  updater: UpdateStatusResponse | null;
  onUpdaterChange: (next: UpdateStatusResponse) => void;
  onOpenCfConfig?: () => void;
  onClose: () => void;
}) {
  const [info, setInfo] = useState<UpdateStatusResponse | null>(updater);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [localState, setLocalState] = useState<UpdateStateRecord | null>(updater?.state ?? null);
  const [reconnecting, setReconnecting] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [starting, setStarting] = useState(false);
  const [cfStepError, setCfStepError] = useState(false);
  const cfDrivingRef = useRef(false);
  const mountedRef = useRef(true);
  const u = useUpdateState();

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (updater) {
      setInfo(updater);
      if (!pendingId) setLocalState(updater.state);
    }
  }, [updater, pendingId]);

  useEffect(() => {
    if (info !== null) return;
    api<UpdateStatusResponse>('/api/update').then(
      (r) => {
        if (!mountedRef.current) return;
        setInfo(r);
        setLocalState(r.state);
        onUpdaterChange(r);
      },
      () =>
        api<{ runtime: string; version?: string }>('/api/runtime').then(
          (r) => {
            if (mountedRef.current) setInfo({ supported: false, runtime: r.runtime, version: r.version || APP_VERSION, autoUpdate: false, state: null });
          },
          () => {
            if (mountedRef.current) setInfo({ supported: false, runtime: '', version: APP_VERSION, autoUpdate: false, state: null });
          },
        ),
    );
  }, [info, onUpdaterChange]);

  const liveState = localState;
  const targetVersion = liveState?.targetVersion || release?.version;
  const inProgress = Boolean(pendingId || isUpdateActive(liveState?.phase));
  const isCloudflare = info?.runtime === 'cloudflare';

  const triggerReload = () => {
    setReloading(true);
    setPendingId(null);
    clearUpdateCache();
    if ('serviceWorker' in navigator) {
      void navigator.serviceWorker
        .getRegistration()
        .then((reg) => reg?.update())
        .catch(() => {});
    }
    setTimeout(() => window.location.reload(), 800);
  };

  const reconcileUpdateStatus = async (): Promise<UpdateStatusResponse | null> => {
    const fresh = await api<UpdateStatusResponse>('/api/update').catch(() => null);
    if (fresh && mountedRef.current) {
      setInfo(fresh);
      setLocalState(fresh.state);
      onUpdaterChange(fresh);
    }
    return fresh;
  };

  // Cloudflare 分步推进：每次 POST /api/update/step 只上传一小批变更静态资源或切流，兼容 Free Plan 10ms CPU 限制
  const driveCfSteps = async () => {
    if (cfDrivingRef.current) return;
    cfDrivingRef.current = true;
    setCfStepError(false);
    try {
      for (let i = 0; i < 120; i++) {
        if (!mountedRef.current) return;
        let stepped: { ok: boolean; state: UpdateStateRecord; done: boolean; stepPending: boolean };
        try {
          stepped = await api<{ ok: boolean; state: UpdateStateRecord; done: boolean; stepPending: boolean }>('/api/update/step', {
            method: 'POST',
          });
        } catch (stepErr) {
          if ((stepErr as { status?: number })?.status === 409) {
            await new Promise((r) => setTimeout(r, 1500));
            continue;
          }
          throw stepErr;
        }
        if (!mountedRef.current) return;
        setLocalState(stepped.state);
        if (stepped.done || !stepped.stepPending) {
          await reconcileUpdateStatus();
          if (!mountedRef.current) return;
          if (stepped.state.phase === 'succeeded') {
            triggerReload();
          } else {
            setPendingId(null);
          }
          return;
        }
      }
      const fresh = await reconcileUpdateStatus();
      if (!mountedRef.current) return;
      setPendingId(null);
      if (fresh?.stepPending) setCfStepError(true);
    } catch (e) {
      const fresh = await reconcileUpdateStatus();
      if (!mountedRef.current) return;
      setPendingId(null);
      if (fresh?.state?.phase === 'succeeded') {
        triggerReload();
        return;
      }
      if (fresh?.stepPending) setCfStepError(true);
      toast(e instanceof Error ? e.message : t('settings.update.updateFailed'), 'error');
    } finally {
      cfDrivingRef.current = false;
    }
  };

  // 重开面板或浏览器刷新后，若 Cloudflare 服务端仍有未完成的更新会话则自动续传分步上传与切流
  useEffect(() => {
    if (!info?.supported || !isCloudflare || !info.stepPending || reloading || cfStepError || cfDrivingRef.current) return;
    if (info.state?.requestId) setPendingId(info.state.requestId);
    void driveCfSteps();
  }, [info?.supported, isCloudflare, info?.stepPending, info?.state?.requestId, reloading, cfStepError]);

  // 非 Cloudflare（systemd / Docker）更新进行中时轮询 /api/update：服务重启期间容忍断连与 502/503，确认新版本上线后刷新 SW 并重载
  useEffect(() => {
    if (!info?.supported || isCloudflare || !inProgress || reloading) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      try {
        const res = await fetch(base('/api/update'), { credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.timeout(4000) });
        if (cancelled) return;
        if (!res.ok) {
          setReconnecting(true);
        } else {
          const data = (await res.json()) as UpdateStatusResponse;
          if (cancelled) return;
          setReconnecting(false);
          setInfo(data);
          onUpdaterChange(data);
          if (targetVersion && data.version === targetVersion && !isUpdateActive(data.state?.phase)) {
            triggerReload();
            return;
          }
          if (data.state && (!pendingId || data.state.requestId === pendingId)) {
            setLocalState(data.state);
            if (!isUpdateActive(data.state.phase)) {
              setPendingId(null);
              return;
            }
          }
        }
      } catch {
        if (!cancelled) setReconnecting(true);
      }
      if (!cancelled) timer = setTimeout(() => void poll(), 1500);
    };
    timer = setTimeout(() => void poll(), 1200);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [info?.supported, isCloudflare, inProgress, reloading, pendingId, targetVersion, onUpdaterChange]);

  const startUpgrade = async () => {
    if (!release || starting || inProgress) return;
    const ok = await ask(() => t('settings.update.confirm', { version: release.version }), { ok: () => t('settings.update.confirmOk') });
    if (!ok) return;
    setStarting(true);
    try {
      const res = await api<{ ok: boolean; requestId: string; state: UpdateStateRecord; done?: boolean; stepPending?: boolean }>('/api/update/start', {
        method: 'POST',
        body: JSON.stringify({ targetVersion: release.version }),
      });
      setPendingId(res.requestId);
      setLocalState(res.state);
      setReconnecting(false);
      if (isCloudflare && res.stepPending) {
        await driveCfSteps();
      }
    } catch (e) {
      if (isCloudflare) await reconcileUpdateStatus();
      setPendingId(null);
      toast(e instanceof Error ? e.message : t('settings.update.updateFailed'), 'error');
    } finally {
      setStarting(false);
    }
  };

  const resumeCfUpgrade = async () => {
    if (!isCloudflare || !info?.stepPending || cfDrivingRef.current) return;
    if (info.state?.requestId) setPendingId(info.state.requestId);
    await driveCfSteps();
  };

  const rollbackCf = async () => {
    const prevVer = info?.cf?.previousVersion || 'previous';
    const ok = await ask(() => t('settings.update.rollbackConfirm', { version: prevVer }), {
      ok: () => t('settings.update.rollbackNow', { version: prevVer }),
    });
    if (!ok) return;
    setStarting(true);
    try {
      await api('/api/update/rollback', { method: 'POST' });
      toast(t('settings.update.rollbackDone', { version: prevVer }));
      triggerReload();
    } catch (e) {
      toast(e instanceof Error ? e.message : t('settings.update.updateFailed'), 'error');
    } finally {
      setStarting(false);
    }
  };

  const runtime = info?.runtime ?? null;
  const supported = info?.supported ?? false;
  const command = runtime ? UPGRADE_COMMANDS[runtime] : undefined;
  const link = (href: string, label: string) => (
    <a href={href} target="_blank" rel="noopener noreferrer">
      {label}
      <Icon name="external" size={12} />
    </a>
  );
  const phaseKey = liveState?.phase ? PHASE_KEYS[liveState.phase] : undefined;
  const phaseText = reconnecting ? t('settings.update.reconnecting') : phaseKey ? t(phaseKey, { version: targetVersion ?? '' }) : t('settings.update.updating');
  const manifestReady = isCloudflare ? release?.cfManifestReady : release?.manifestReady;
  const localizedNotes = notesForLocale(release, locale());
  const waitingManifest = supported && manifestReady === false && !inProgress && !reloading;
  const canRollbackCf = Boolean(isCloudflare && supported && info?.cf?.previousVersionId && !inProgress && !reloading);
  const canResumeCf = Boolean(isCloudflare && supported && info?.stepPending && cfStepError && !reloading);

  const foot = canResumeCf ? (
    <>
      <span className="grow" />
      <button type="button" className="btn primary" disabled={starting} onClick={() => void resumeCfUpgrade()}>
        {t('settings.update.installNow', { version: targetVersion ?? APP_VERSION })}
      </button>
    </>
  ) : supported && !inProgress && !reloading && (release || canRollbackCf) ? (
    <>
      {canRollbackCf && (
        <button type="button" className="btn" disabled={starting} onClick={() => void rollbackCf()}>
          {t('settings.update.rollbackNow', { version: info?.cf?.previousVersion || 'previous' })}
        </button>
      )}
      <span className="grow" />
      {release &&
        (waitingManifest ? (
          <button type="button" className="btn" disabled={u.checking} onClick={() => void checkUpdateNow()}>
            {t('settings.update.recheck')}
          </button>
        ) : (
          <button type="button" className="btn primary" disabled={starting} onClick={() => void startUpgrade()}>
            {t('settings.update.installNow', { version: release.version })}
          </button>
        ))}
    </>
  ) : !supported && info?.reason === 'cf_not_configured' && onOpenCfConfig ? (
    <>
      <span className="grow" />
      <button type="button" className="btn primary" onClick={onOpenCfConfig}>
        {t('settings.update.cfOpenConfig')}
      </button>
    </>
  ) : undefined;

  return (
    <Sheet title={t('settings.update.title', { version: targetVersion ?? APP_VERSION })} onClose={onClose} foot={foot}>
      {/* 运行方式读回来之前不排内容，免得说明和命令框插进来时内容跳动 */}
      {info !== null && (
        <div className="stack upgrade">
          {reloading && (
            <div className="upgrade-status ok" role="status">
              <p className="upgrade-status-title">{t('settings.update.reloading', { version: targetVersion ?? '' })}</p>
            </div>
          )}
          {!reloading && inProgress && (
            <div className="upgrade-status" role="status">
              <p className="upgrade-status-title">{phaseText}</p>
              <p className="upgrade-status-detail">{t('settings.update.stayOpen')}</p>
            </div>
          )}
          {!reloading && !inProgress && liveState?.phase === 'rolled_back' && (
            <div className="upgrade-status warn" role="alert">
              <p className="upgrade-status-title">
                {t('settings.update.rolledBack', { target: liveState.targetVersion ?? '', from: liveState.fromVersion ?? APP_VERSION })}
              </p>
              {liveState.errorMessage && <p className="upgrade-status-detail">{liveState.errorMessage}</p>}
            </div>
          )}
          {!reloading && !inProgress && liveState?.phase === 'failed' && (
            <div className="upgrade-status err" role="alert">
              <p className="upgrade-status-title">{t('settings.update.updateFailed')}</p>
              {liveState.errorMessage && <p className="upgrade-status-detail">{liveState.errorMessage}</p>}
            </div>
          )}
          {waitingManifest && (
            <div className="upgrade-status" role="status">
              <p className="upgrade-status-detail">{t('settings.update.building')}</p>
            </div>
          )}
          {!supported && (
            <>
              <p className="upgrade-how">
                {/* 中日文句号后不留空格 */}
                {[
                  info.reason === 'base_path_unsupported'
                    ? t('settings.update.basePathNote')
                    : info.reason === 'updater_not_installed'
                      ? t('settings.update.enableInstaller')
                      : t(UPGRADE_HOW[runtime ?? ''] ?? 'settings.update.howOther'),
                  t('settings.update.backup'),
                ].join(/^(zh|ja)/.test(locale()) ? '' : ' ')}
                {link(upgradeDocs(), t('settings.update.guide'))}
              </p>
              {command && (
                <div className="codebox upgrade-command">
                  <code>{command}</code>
                  <IconButton
                    className="codebox-copy"
                    aria-label={t('settings.update.copy')}
                    title={t('settings.update.copy')}
                    onClick={() => void copyText(command, t('settings.update.copied'))}
                  >
                    <Icon name="copy" size={16} />
                  </IconButton>
                </div>
              )}
            </>
          )}
          {/* 摘录只有纯文本，唯一的链接是校验过的发布页；优先按用户当前语言展示，旧缓存没有摘录时只留链接 */}
          {release && (
            <section className="release-notes">
              {localizedNotes && <h3>{t('settings.update.notes')}</h3>}
              {localizedNotes?.map((n, i) =>
                n.kind === 'h' ? (
                  <h4 key={i}>{n.text}</h4>
                ) : n.kind === 'li' ? (
                  <p key={i} className="li">
                    {n.text}
                  </p>
                ) : (
                  <p key={i}>{n.text}</p>
                ),
              )}
              <div className="release-links">
                {link(release.url, t('settings.update.fullNotes'))}
                {link(RELEASES_PAGE, t('settings.update.allReleases'))}
              </div>
            </section>
          )}
        </div>
      )}
    </Sheet>
  );
}

/** 侧边栏模块的一行：左边拖动把手，右边是显示开关（概览、订阅没有开关） */
function NavRow({ id, label, checked, onToggle }: { id: string; label: string; checked?: boolean; onToggle: (v: boolean) => void }) {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({ id });
  return (
    <div
      ref={setNodeRef as (el: HTMLDivElement | null) => void}
      className={`cell cat-row nav-row ${isDragging ? 'lifted' : ''}`}
      style={{ transform: transform ? `translate3d(0, ${transform.y}px, 0)` : undefined, transition } as Record<string, string | undefined>}
    >
      <IconButton
        type="button"
        ref={setActivatorNodeRef as (el: HTMLButtonElement | null) => void}
        className="cat-grip"
        aria-label={t('settings.cat.dragHandle')}
        {...(attributes as unknown as Record<string, unknown>)}
        {...(listeners as Record<string, unknown>)}
      >
        <Icon name="grip" />
      </IconButton>
      <span className="nav-row-name">{label}</span>
      {checked !== undefined && <Toggle label={label} checked={checked} onChange={onToggle} />}
    </div>
  );
}

/** 头像：上传图片（裁成正方形缩到 256px）或填图片链接；全局头像和公开页单独的头像共用 */
export function AvatarField({
  avatar,
  fallback,
  defaultLabel = t('settings.general.avatarDefault'),
  linkHint,
  onChange,
}: {
  avatar?: string;
  /** 没设头像时预览显示的那张 */
  fallback?: string;
  defaultLabel?: string;
  linkHint?: string;
  onChange: (v: string | null, opts?: { silent?: boolean }) => void | Promise<unknown>;
}) {
  const linkOf = (v?: string) => (v?.startsWith('data:') ? '' : (v ?? ''));
  const [url, setUrl] = useState(linkOf(avatar));
  // 头像被外部改掉（如恢复默认）时跟上，否则失焦会把旧链接写回去
  const [seen, setSeen] = useState(avatar);
  if (avatar !== seen) {
    setSeen(avatar);
    setUrl(linkOf(avatar));
  }
  const file = useRef<HTMLInputElement>(null);
  const set = onChange;
  const remote = useRemoteImagePaste({
    compress: compressSiteAvatar,
    onSave: async (dataUrl) => {
      await set(dataUrl, { silent: true });
      setUrl('');
    },
    onFallback: (u) => {
      setUrl(u);
      if (u !== linkOf(avatar)) void Promise.resolve(set(u, { silent: true })).catch(() => {});
    },
  });
  const onFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const input = e.target as HTMLInputElement;
    const fl = input.files?.[0];
    input.value = '';
    if (fl) void remote.runFile(fl);
  };
  let source = defaultLabel;
  // 用了外部链接时，标签下换成链接的隐私说明（公开页头像会被访客浏览器直接请求）
  if (avatar) source = avatar.startsWith('data:') ? t('wallet.logo.uploaded') : (linkHint ?? t('wallet.logo.link'));
  return (
    <>
      <div className="cell logo-field">
        <span className="cell-l">
          {t('settings.general.avatar')}
          <small>{source}</small>
        </span>
        {/* 和订阅图标一样一行写完：链接输入与上传在左，实际图标固定在最右（失焦保存）；上传的图片输入框里没有内容，悬停图标出现 × 清除 */}
        <span className="cell-r">
          <LinkInput
            value={url}
            placeholder={remote.busy ? t('editor.field.iconSaving') : undefined}
            aria-label={t('wallet.logo.link')}
            disabled={remote.busy}
            onChange={(e) => {
              remote.cancel();
              setUrl((e.target as HTMLInputElement).value);
            }}
            onBlur={() => !remote.busy && url.trim() !== linkOf(avatar) && void set(url.trim() || null)}
            onPaste={remote.onPaste}
          />
          <button type="button" className="chip-btn" disabled={remote.busy} onClick={() => file.current?.click()}>
            {t('wallet.logo.upload')}
          </button>
          <ClearablePreview
            label={t('wallet.logo.clear')}
            disabled={remote.busy}
            onClear={
              avatar?.startsWith('data:')
                ? () => {
                    remote.cancel();
                    setUrl('');
                    void set(null);
                  }
                : undefined
            }
          >
            <img className="avatar-preview" src={base(avatarOf({ avatar: avatar ?? fallback }))} alt="" />
          </ClearablePreview>
          <input ref={file} type="file" accept="image/*" hidden onChange={onFile} />
        </span>
      </div>
    </>
  );
}
