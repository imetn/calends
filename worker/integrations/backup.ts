// 备份存储适配器：S3 兼容存储与 WebDAV 静态注册。worker/autobackup.ts 按配置里的 kind 取用。
// 适配器只经手已加密的密文（sealBackup 之后的字符串），不接触明文账本，也不决定保留份数与上传时机。
import type { AutoBackupConfig, BackupKind } from '../autobackup.ts';
import { deleteObject, listObjects, putObject } from '../s3.ts';
import { davDelete, davList, davPut } from '../webdav.ts';

/** 一个备份位置的统一操作：文件名都是文件夹下的直接子项 */
export interface BackupStore {
  /** 上传一份密文，返回状态里显示的路径 */
  put(name: string, sealed: string): Promise<string>;
  list(): Promise<string[]>;
  remove(name: string): Promise<void>;
}

export interface BackupAdapter {
  kind: BackupKind;
  /** 这种存储的设置缺失时返回 undefined */
  open(c: AutoBackupConfig): BackupStore | undefined;
}

const folder = (prefix: string) => (prefix ? `${prefix}/` : '');

export const s3Backup: BackupAdapter = {
  kind: 's3',
  open(c) {
    if (!c.s3) return undefined;
    const s = c.s3;
    const dir = folder(s.prefix);
    return {
      put: async (name, body) => (await putObject(s, dir + name, body), dir + name),
      list: async () => (await listObjects(s, dir)).map((x) => x.key.slice(dir.length)).filter((n) => n && !n.includes('/')),
      remove: (name) => deleteObject(s, dir + name),
    };
  },
};

export const webdavBackup: BackupAdapter = {
  kind: 'webdav',
  open(c) {
    if (!c.webdav) return undefined;
    const d = c.webdav;
    return {
      put: async (name, body) => (await davPut(d, d.folder, name, body), folder(d.folder) + name),
      list: () => davList(d, d.folder),
      remove: (name) => davDelete(d, d.folder, name),
    };
  },
};

/** 内置备份存储的静态注册表；键与 BackupKind 一一对应 */
export const BACKUP_ADAPTERS: Readonly<Record<BackupKind, BackupAdapter>> = { s3: s3Backup, webdav: webdavBackup };

export function backupAdapter(kind: string): BackupAdapter | undefined {
  return Object.hasOwn(BACKUP_ADAPTERS, kind) ? BACKUP_ADAPTERS[kind as BackupKind] : undefined;
}
