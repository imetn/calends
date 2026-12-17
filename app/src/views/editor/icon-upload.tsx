import { useEffect, useRef, useState, type ClipboardEvent, type DragEvent } from 'react';
import { t } from '../../../../shared/i18n.ts';
import { dropIconUrl, pasteIconUrl } from '../../../../shared/icon.ts';
import type { Subscription } from '../../../../shared/types.ts';
import { compressIcon } from '../../handoff.ts';
import { fetchRemoteImage, isAbortError, RemoteImageAuthError, replacesInput } from '../../remote-icon.ts';
import { toast } from '../../toast.ts';

/**
 * 订阅图标的本地上传与在线链接转存本地：编辑页顶部的图标、「更多选项 → 图标」以及附带权益图标共用。
 * 返回隐藏的文件输入（需渲染出来）、打开选择框的方法，以及拖入、粘贴图片或在线链接的处理函数。
 */
export function useIconUpload(up: (p: Partial<Subscription>) => void) {
  const file = useRef<HTMLInputElement>(null);
  const reqIdRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  const [busy, setBusy] = useState(false);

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
    if (mountedRef.current) setBusy(false);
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

  return {
    busy,
    cancel,
    input,
    open: () => file.current?.click(),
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
