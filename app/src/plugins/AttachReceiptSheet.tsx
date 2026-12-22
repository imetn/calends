// 插件页请求「给几笔收款挂同一张凭证」时宿主自己弹的选图确认卡：只展示宿主查到的订阅名与收款日，插件不能塞任何文案。
// 用户在这里选文件并确认后，由宿主直接上传到 /api/files/bundle-receipt；插件碰不到文件字节，只收到挂了几笔。
// 与改账确认卡同样，打开后 500 ms 内确认按钮不可点（防点击劫持）。
import { useRef, useState } from 'react';
import { t as text, withoutOverlay, type Params } from '../../../shared/i18n.ts';
import { Sheet } from '../components/overlays.tsx';
import { Cell, Group } from '../components/ui.tsx';
import { uploadBundledReceipt } from '../files.ts';
import { toast } from '../toast.ts';
import { useArmed } from './ProposalSheet.tsx';

/** 选图确认卡：只用宿主自带文案，插件语言包改不了 */
const t = (key: string, params?: Params) => withoutOverlay(() => text(key, params));

const ACCEPT = 'application/pdf,image/png,image/jpeg,image/webp,.pdf,.png,.jpg,.jpeg,.webp';

export interface AttachTarget {
  subId: string;
  date: string;
  receiptId: string;
  /** 宿主从账本里查到的显示名（订阅名与成员称呼），不是插件传来的 */
  label: string;
}

export function AttachReceiptSheet({
  pluginName,
  targets,
  onStart,
  onDone,
}: {
  pluginName: string;
  targets: AttachTarget[];
  /** 开始上传：从这里起等结果，不再撤卡 */
  onStart: () => void;
  onDone: (attached: number) => void;
}) {
  const armed = useArmed();
  const [busy, setBusy] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const confirm = async () => {
    if (!file) return;
    setBusy(true);
    onStart();
    try {
      const res = await uploadBundledReceipt(
        file,
        targets.map(({ subId, date, receiptId }) => ({ subId, date, receiptId })),
      );
      toast(t('plugins.attach.done'));
      onDone(res.files.length);
    } catch (e) {
      toast(e instanceof Error ? e.message : t('ui.error.requestFailed', { status: 400 }), 'error');
      setBusy(false);
    }
  };
  return (
    <Sheet
      narrow
      title={t('plugins.attach.title')}
      onClose={() => !busy && onDone(0)}
      foot={
        <>
          <button type="button" className="btn" onClick={() => onDone(0)} disabled={busy}>
            {t('plugins.attach.cancel')}
          </button>
          <button type="button" className="btn primary" disabled={!armed || busy || !file} onClick={() => void confirm()}>
            {t('plugins.attach.confirm')}
          </button>
        </>
      }
    >
      <div className="stack">
        <div className="plg-proposal-head">
          <span className="badge">{t('plugins.card.source', { name: pluginName })}</span>
        </div>
        <Group>
          {targets.map((x) => (
            <Cell key={`${x.subId}:${x.receiptId}`} label={x.label}>
              {x.date}
            </Cell>
          ))}
        </Group>
        <Group>
          <Cell label={t('plugins.attach.choose')} onClick={() => !busy && input.current?.click()}>
            {file?.name ?? ''}
          </Cell>
        </Group>
        <input
          ref={input}
          type="file"
          accept={ACCEPT}
          hidden
          onChange={(e) => {
            const f = e.currentTarget.files?.[0] ?? null;
            e.currentTarget.value = '';
            if (f) setFile(f);
          }}
        />
      </div>
    </Sheet>
  );
}
