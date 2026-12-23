import { useEffect, useRef, useState, type ClipboardEvent, type DragEvent } from 'react';
import { createPortal } from 'react-dom';
import { t } from '../../../../shared/i18n.ts';
import { dropIconUrl, pasteIconUrl } from '../../../../shared/icon.ts';
import type { IconFormatState } from '../../../../shared/icon-format.ts';
import type { Subscription } from '../../../../shared/types.ts';
import { IconStudioSheet } from '../../components/IconStudioSheet.tsx';
import { compressIcon } from '../../handoff.ts';
import type { StudioInput } from '../../icon-studio.ts';
import { fetchRemoteImage, isAbortError, RemoteImageAuthError, replacesInput } from '../../remote-icon.ts';
import { toast } from '../../toast.ts';

interface StudioSession {
  original: StudioInput;
  /** 本次会话初始来源键（压缩后的图标值或原始 URL），用于判断外部网址/图标是否已被替换 */
  sourceKey: string;
  /** 最近一次经工作台应用写出的图标值 */
  appliedValue?: string;
  /** 最近一次在工作台确认的规整参数，重开时延续调整 */
  lastFmt?: IconFormatState;
  /** 恢复原图时应写回的表单值（外链保留原链接，本地文件保留初始压缩值，favicon 回退 undefined） */
  restoreValue?: string;
}

/**
 * 订阅图标的本地上传、在线链接转存本地与本地智能规整：编辑页顶部的图标、「更多选项 → 图标」以及附带权益图标共用。
 * 返回隐藏的文件输入（需渲染出来）、规整弹窗节点、打开选择框/规整弹窗的方法，以及拖入、粘贴处理函数。
 */
export function useIconUpload(up: (p: Partial<Subscription>) => void) {
  const file = useRef<HTMLInputElement>(null);
  const reqIdRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const sessionRef = useRef<StudioSession | null>(null);
  const [busy, setBusy] = useState(false);
  const [studioState, setStudioState] = useState<{ input: StudioInput; original: StudioInput; initialState?: IconFormatState } | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
    };
  }, []);

  const cancel = () => {
    reqIdRef.current++;
    abortRef.current?.abort();
    abortRef.current = null;
    sessionRef.current = null;
    if (mountedRef.current) {
      setBusy(false);
      setStudioState(null);
    }
  };

  const upload = async (picked?: File) => {
    if (!picked) return;
    const id = ++reqIdRef.current;
    abortRef.current?.abort();
    abortRef.current = null;
    setBusy(true);
    try {
      const icon = await compressIcon(picked);
      if (!mountedRef.current || reqIdRef.current !== id) return;
      sessionRef.current = { original: { kind: 'blob', blob: picked }, sourceKey: icon, restoreValue: icon };
      up({ icon });
    } catch (error) {
      if (!mountedRef.current || reqIdRef.current !== id || isAbortError(error)) return;
      toast(error instanceof Error ? error.message : t('editor.field.iconUploadInvalid'), 'error');
    } finally {
      if (mountedRef.current && reqIdRef.current === id) setBusy(false);
    }
  };

  const fromUrl = async (url: string, fallbackToUrl: boolean) => {
    const id = ++reqIdRef.current;
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    setBusy(true);
    try {
      const blob = await fetchRemoteImage(url, ac.signal);
      const icon = await compressIcon(blob, { remote: true });
      if (!mountedRef.current || reqIdRef.current !== id) return;
      sessionRef.current = { original: { kind: 'blob', blob }, sourceKey: icon, restoreValue: icon };
      up({ icon });
      toast(t('editor.field.iconSavedLocal'));
    } catch (error) {
      if (isAbortError(error)) return;
      if (error instanceof RemoteImageAuthError) {
        toast(error.message, 'error');
        return;
      }
      if (!mountedRef.current || reqIdRef.current !== id) return;
      if (fallbackToUrl) {
        sessionRef.current = { original: { kind: 'src', src: url }, sourceKey: url, restoreValue: url };
        up({ icon: url });
        const detail = error instanceof Error && error.message === t('editor.field.iconUploadTooLarge') ? error.message : undefined;
        toast(t('editor.field.iconFetchFallback'), detail ? { kind: 'warning', description: detail } : 'warning');
      } else {
        toast(error instanceof Error ? error.message : t('editor.field.iconFetchFailed'), 'error');
      }
    } finally {
      if (abortRef.current === ac) abortRef.current = null;
      if (mountedRef.current && reqIdRef.current === id) setBusy(false);
    }
  };

  /**
   * 打开本地图标整理弹窗：
   * - src：实际用于拉取/解码的图片来源（已设图标或官网 favicon）
   * - currentValue：当前表单里存储的 icon 字段值（用于校验是否换过网址或换过图标，以及恢复原图时写回原值）
   */
  const openStudio = (src?: string, currentValue?: string) => {
    const clean = src?.trim();
    if (!clean) return;
    const prev = sessionRef.current;
    const matchesPrev = prev && (clean === prev.sourceKey || clean === prev.appliedValue);
    if (matchesPrev) {
      setStudioState({ input: prev.original, original: prev.original, initialState: prev.lastFmt });
      return;
    }
    const entry: StudioInput = { kind: 'src', src: clean };
    sessionRef.current = { original: entry, sourceKey: clean, restoreValue: currentValue?.trim() || undefined };
    setStudioState({ input: entry, original: entry });
  };

  const input = (
    <input
      ref={file}
      type="file"
      hidden
      accept="image/png,image/jpeg,image/webp"
      onChange={(e) => {
        void upload(e.target.files?.[0]);
        e.target.value = '';
      }}
    />
  );

  const studio = studioState
    ? createPortal(
        <IconStudioSheet
          input={studioState.input}
          originalInput={studioState.original}
          initialState={studioState.initialState}
          target="icon"
          onApply={({ dataUrl, state, restoredOriginal }) => {
            const cur = sessionRef.current;
            if (restoredOriginal && cur) {
              cur.appliedValue = cur.restoreValue;
              cur.lastFmt = undefined;
              up({ icon: cur.restoreValue });
            } else {
              if (cur) {
                cur.appliedValue = dataUrl;
                cur.lastFmt = state;
              }
              up({ icon: dataUrl });
            }
            setStudioState(null);
          }}
          onClose={() => setStudioState(null)}
        />,
        document.body,
      )
    : null;

  return {
    busy,
    cancel,
    input,
    studio,
    open: () => file.current?.click(),
    openStudio,
    onDragOver: (e: DragEvent) => e.preventDefault(),
    onDrop: (e: DragEvent) => {
      const picked = e.dataTransfer.files[0];
      if (picked) {
        e.preventDefault();
        void upload(picked);
        return;
      }
      const url = dropIconUrl(e.dataTransfer.getData('text/uri-list'), e.dataTransfer.getData('text/plain'));
      if (!url) return;
      e.preventDefault();
      void fromUrl(url, false);
    },
    onPaste: (e: ClipboardEvent) => {
      const picked = [...e.clipboardData.files][0];
      if (picked) {
        e.preventDefault();
        void upload(picked);
        return;
      }
      const url = pasteIconUrl(e.clipboardData.getData('text/plain'));
      if (!url || !replacesInput(e.target)) return;
      e.preventDefault();
      void fromUrl(url, e.target instanceof HTMLInputElement);
    },
  };
}
