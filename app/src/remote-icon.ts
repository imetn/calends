// 粘贴在线图片链接时经后端 /api/img 拉取一次，在浏览器里压缩为内嵌缩略图保存，避免后续持续向第三方发请求或触碰严格 CSP。
import { useEffect, useRef, useState, type ClipboardEvent } from 'react';
import { t } from '../../shared/i18n.ts';
import { pasteIconUrl } from '../../shared/icon.ts';
import { base } from './base.ts';
import { clearLocalSession } from './store.ts';
import { toast } from './toast.ts';

export class RemoteImageAuthError extends Error {}

export function isAbortError(error: unknown): boolean {
  return error instanceof DOMException ? error.name === 'AbortError' : error instanceof Error && error.name === 'AbortError';
}

/** 粘贴进文本输入框时，仅在空框或整框全选替换时拦截为在线图片拉取，不打断局部编辑 */
export function replacesInput(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLInputElement)) return true;
  if (!target.value) return true;
  return target.selectionStart === 0 && target.selectionEnd === target.value.length;
}

/** 通过已登录的同源 /api/img 拉取公网 https 图片（服务端防 SSRF、限体积与耗时） */
export async function fetchRemoteImage(url: string, signal?: AbortSignal): Promise<Blob> {
  const res = await fetch(base(`/api/img?u=${encodeURIComponent(url)}`), {
    credentials: 'same-origin',
    signal,
  });
  if (res.status === 401) {
    await clearLocalSession();
    throw new RemoteImageAuthError(t('ui.error.loginRequired'));
  }
  if (!res.ok) throw new Error(t('editor.field.iconFetchFailed'));
  const type = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
  const blob = await res.blob();
  if (!blob.size || !type.startsWith('image/')) throw new Error(t('editor.field.iconFetchFailed'));
  return blob.type === type ? blob : new Blob([blob], { type });
}

/** 供钱包 Logo、站点头像等图片链接输入框复用的粘贴转存本地钩子：支持直接粘贴图片文件或在线 https 链接 */
export function useRemoteImagePaste({
  compress,
  onSave,
  onFallback,
}: {
  compress: (file: Blob) => Promise<string>;
  onSave: (dataUrl: string) => void | Promise<unknown>;
  onFallback?: (url: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const reqIdRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);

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

  const runFile = async (picked: Blob) => {
    const id = ++reqIdRef.current;
    abortRef.current?.abort();
    abortRef.current = null;
    setBusy(true);
    try {
      const dataUrl = await compress(picked);
      if (!mountedRef.current || reqIdRef.current !== id) return;
      await onSave(dataUrl);
    } catch (error) {
      if (!mountedRef.current || reqIdRef.current !== id || isAbortError(error)) return;
      toast(error instanceof Error ? error.message : t('editor.field.iconUploadInvalid'), 'error');
    } finally {
      if (mountedRef.current && reqIdRef.current === id) setBusy(false);
    }
  };

  const runUrl = async (url: string) => {
    const id = ++reqIdRef.current;
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    setBusy(true);
    try {
      let dataUrl: string;
      try {
        const blob = await fetchRemoteImage(url, ac.signal);
        dataUrl = await compress(blob);
      } catch (error) {
        if (isAbortError(error)) return;
        if (error instanceof RemoteImageAuthError) {
          toast(error.message, 'error');
          return;
        }
        if (!mountedRef.current || reqIdRef.current !== id) return;
        if (onFallback) {
          onFallback(url);
          toast(t('editor.field.iconFetchFallback'), 'warning');
        } else {
          toast(error instanceof Error ? error.message : t('editor.field.iconFetchFailed'), 'error');
        }
        return;
      }
      if (!mountedRef.current || reqIdRef.current !== id) return;
      try {
        await onSave(dataUrl);
        if (!mountedRef.current || reqIdRef.current !== id) return;
        toast(t('editor.field.iconSavedLocal'));
      } catch (error) {
        if (isAbortError(error)) return;
        if (!mountedRef.current || reqIdRef.current !== id) return;
        toast(error instanceof Error ? error.message : t('editor.field.iconFetchFailed'), 'error');
      }
    } finally {
      if (abortRef.current === ac) abortRef.current = null;
      if (mountedRef.current && reqIdRef.current === id) setBusy(false);
    }
  };

  const onPaste = (e: ClipboardEvent) => {
    const picked = [...e.clipboardData.files][0];
    if (picked) {
      e.preventDefault();
      void runFile(picked);
      return;
    }
    const url = pasteIconUrl(e.clipboardData.getData('text/plain'));
    if (!url || !replacesInput(e.target)) return;
    e.preventDefault();
    void runUrl(url);
  };

  return { busy, cancel, onPaste, runFile };
}
