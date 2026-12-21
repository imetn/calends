-- 插件运行时（ARCHITECTURE.md「插件」）：全部是独立的新表，不改核心表结构，也不在任何表上加触发器。
-- 插件改动不推进账本 kv.rev，另记 plugin_meta.plugin_rev；回滚到不认识这些表的旧版时，旧版照常运行。
CREATE TABLE plugin_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
INSERT INTO plugin_meta (key, value, updated_at) VALUES ('plugin_rev', '0', datetime('now'));

CREATE TABLE plugins (
  id TEXT PRIMARY KEY,
  version TEXT NOT NULL,
  tier INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'enabled',
  manifest TEXT NOT NULL,
  source_type TEXT NOT NULL,
  source_ref TEXT,
  source_config TEXT,
  user_config TEXT,
  granted_caps TEXT NOT NULL,
  installed_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_error TEXT
);

-- 没有对象存储时的资源兜底：纯文本，单个文件不超过 64 KiB，每个插件合计不超过 256 KiB
CREATE TABLE plugin_assets (
  plugin_id TEXT NOT NULL,
  path TEXT NOT NULL,
  content_type TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size INTEGER NOT NULL,
  content TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (plugin_id, path)
);

-- 插件挂在核心记录上的扩展数据：行级版本号做乐观锁，不与账本 rev 联动
CREATE TABLE plugin_entity (
  plugin_id TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  schema_ver INTEGER NOT NULL DEFAULT 1,
  data TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (plugin_id, entity_type, entity_id)
);
CREATE INDEX plugin_entity_target ON plugin_entity (entity_type, entity_id);

CREATE TABLE plugin_kv (
  plugin_id TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  size INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (plugin_id, key)
);

-- 只写不回显：接口只返回「已设置」，明文备份不含这张表
CREATE TABLE plugin_secrets (
  plugin_id TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (plugin_id, key)
);

CREATE TABLE plugin_outbox (
  id TEXT PRIMARY KEY,
  plugin_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  payload TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_at TEXT NOT NULL,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE plugin_proposals (
  id TEXT PRIMARY KEY,
  plugin_id TEXT NOT NULL,
  action TEXT NOT NULL,
  target_id TEXT,
  target_updated_at TEXT,
  payload_hash TEXT NOT NULL,
  payload TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL
);

-- 公开页插件卡片的静态快照：绑定脱敏数据、公开页配置、插件清单的哈希与所有者当天日期，任一变化即不再下发
CREATE TABLE plugin_public_snapshots (
  plugin_id TEXT NOT NULL,
  card_id TEXT NOT NULL,
  mask_hash TEXT NOT NULL,
  page_hash TEXT NOT NULL,
  manifest_hash TEXT NOT NULL,
  owner_day TEXT NOT NULL,
  spec TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (plugin_id, card_id)
);
