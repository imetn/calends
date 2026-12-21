-- 插件结构化集合、O(1) 配额账本、零触发器回滚守卫、内容寻址资源与单槽位回滚快照（ARCHITECTURE.md「插件」）。
-- 同 0015：全部是独立新表，不改核心表结构，不加任何触发器；回滚到不认识这些表的旧版时，旧版照常运行。

-- 1. 插件结构化集合记录（不设 refs 冗余列，不加触发器）
CREATE TABLE plugin_records (
  plugin_id TEXT NOT NULL,
  collection TEXT NOT NULL CHECK (length(collection) BETWEEN 1 AND 32),
  record_id TEXT NOT NULL CHECK (length(record_id) BETWEEN 1 AND 64),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  schema_ver INTEGER NOT NULL DEFAULT 1 CHECK (schema_ver >= 1),
  data TEXT NOT NULL,
  size INTEGER NOT NULL CHECK (size >= 0 AND size <= 32768),
  idx1 TEXT,
  idx2 TEXT,
  idx3 TEXT,
  deleted_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (plugin_id, collection, record_id)
);

CREATE INDEX idx_plugin_records_all ON plugin_records(plugin_id, collection, updated_at DESC, record_id DESC);
CREATE INDEX idx_plugin_records_idx1 ON plugin_records(plugin_id, collection, idx1, record_id) WHERE deleted_at IS NULL AND idx1 IS NOT NULL;
CREATE INDEX idx_plugin_records_idx2 ON plugin_records(plugin_id, collection, idx2, updated_at DESC, record_id DESC) WHERE deleted_at IS NULL AND idx2 IS NOT NULL;
CREATE INDEX idx_plugin_records_idx3 ON plugin_records(plugin_id, collection, idx3, updated_at DESC, record_id DESC) WHERE deleted_at IS NULL AND idx3 IS NOT NULL;

-- 2. O(1) 配额与日写预算账本（避免每次写入全表 SUM 扫描）
CREATE TABLE plugin_usage (
  plugin_id TEXT PRIMARY KEY,
  rows INTEGER NOT NULL DEFAULT 0 CHECK (rows >= 0),
  bytes INTEGER NOT NULL DEFAULT 0 CHECK (bytes >= 0),
  day TEXT NOT NULL DEFAULT '',
  writes_today INTEGER NOT NULL DEFAULT 0 CHECK (writes_today >= 0)
);

-- 3. 零触发器原子回滚守卫表（永不真正插入行；靠具名 CHECK 约束区分 409 / 413 / 429，live_ok 表示插件已卸载或停用）
CREATE TABLE plugin_guard (
  kind TEXT PRIMARY KEY,
  cas_ok INTEGER NOT NULL CHECK (cas_ok = 1),
  quota_ok INTEGER NOT NULL CHECK (quota_ok = 1),
  rate_ok INTEGER NOT NULL CHECK (rate_ok = 1),
  live_ok INTEGER NOT NULL CHECK (live_ok = 1)
);

-- 4. 内容寻址 D1 资源表（没有对象存储时使用）
CREATE TABLE plugin_blobs (
  sha256 TEXT PRIMARY KEY,
  content TEXT NOT NULL,
  size INTEGER NOT NULL CHECK (size >= 0),
  created_at TEXT NOT NULL
);

-- 5. 单槽位上一版本元数据快照（零大字段，资源复用内容寻址存储）
CREATE TABLE plugin_revisions (
  plugin_id TEXT PRIMARY KEY,
  version TEXT NOT NULL,
  tier INTEGER NOT NULL,
  manifest TEXT NOT NULL,
  source_type TEXT NOT NULL,
  source_ref TEXT,
  source_config TEXT,
  bundle_sha256 TEXT,
  granted_caps TEXT NOT NULL,
  saved_at TEXT NOT NULL
);
