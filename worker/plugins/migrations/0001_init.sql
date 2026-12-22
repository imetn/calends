-- 插件表（ARCHITECTURE.md「插件」）：不在 worker/migrations 里，wrangler 与启动迁移都不建；第一次安装插件（或恢复带插件的备份）时
-- 由 worker/plugins/schema.ts 与那次写入同一个事务建好。从没装过插件的库里一张插件表都没有。
-- 不改核心表、不加触发器；版本号、当前主题与市场缓存存核心 kv 的 plugins:* 键。

-- 已装插件：配置、授权、上一版本快照（一键回滚）与集合记录的用量账本，一个插件一行。
-- instance 是随机的安装实例号：安装、换来源、恢复备份时换新，同来源升级与回滚不变；写入时据此认出「还是不是读到的那一份」
CREATE TABLE plugins (
  id TEXT PRIMARY KEY NOT NULL,
  instance TEXT NOT NULL,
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
  last_error TEXT,
  previous TEXT,
  record_rows INTEGER NOT NULL DEFAULT 0 CHECK (record_rows >= 0),
  record_bytes INTEGER NOT NULL DEFAULT 0 CHECK (record_bytes >= 0),
  writes_day TEXT NOT NULL DEFAULT '',
  writes_today INTEGER NOT NULL DEFAULT 0 CHECK (writes_today >= 0)
);

-- 插件自己的数据。kind：kv（collection 为空串，record_id 是键）、entity（挂在核心记录上，collection 是实体类型）、record（集合记录）。
-- plugin_guard_* 是整批回滚的守卫：条件不成立时向这里插入一行 kind = '!…'，具名约束失败让同一事务的写入全部撤销，这种行永远存不下来。
CREATE TABLE plugin_data (
  plugin_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  collection TEXT NOT NULL,
  record_id TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  schema_ver INTEGER NOT NULL DEFAULT 1,
  data TEXT NOT NULL,
  size INTEGER NOT NULL,
  idx1 TEXT,
  idx2 TEXT,
  idx3 TEXT,
  deleted_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (plugin_id, kind, collection, record_id),
  CONSTRAINT plugin_guard_cas CHECK (kind <> '!cas'),
  CONSTRAINT plugin_guard_quota CHECK (kind <> '!quota'),
  CONSTRAINT plugin_guard_rate CHECK (kind <> '!rate'),
  CONSTRAINT plugin_guard_live CHECK (kind <> '!live'),
  CHECK (kind IN ('kv', 'entity', 'record')),
  CHECK (version >= 1 AND schema_ver >= 1 AND size BETWEEN 0 AND 65536)
);
CREATE INDEX plugin_data_updated ON plugin_data(plugin_id, collection, updated_at DESC, record_id DESC) WHERE kind = 'record';
CREATE INDEX plugin_data_idx1 ON plugin_data(plugin_id, collection, idx1, record_id) WHERE deleted_at IS NULL AND idx1 IS NOT NULL;
CREATE INDEX plugin_data_idx2 ON plugin_data(plugin_id, collection, idx2, updated_at DESC, record_id DESC) WHERE deleted_at IS NULL AND idx2 IS NOT NULL;
CREATE INDEX plugin_data_idx3 ON plugin_data(plugin_id, collection, idx3, updated_at DESC, record_id DESC) WHERE deleted_at IS NULL AND idx3 IS NOT NULL;
CREATE INDEX plugin_data_entity ON plugin_data(collection, record_id) WHERE kind = 'entity';
CREATE INDEX plugin_data_deleted ON plugin_data(deleted_at) WHERE deleted_at IS NOT NULL;

-- 只写不回显：接口只返回「已设置」，明文备份不含这张表，所以不与其他数据合表
CREATE TABLE plugin_secrets (
  plugin_id TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (plugin_id, key)
);

-- 没有对象存储时的资源内容，按哈希寻址；路径与哈希在清单里
CREATE TABLE plugin_blobs (
  sha256 TEXT PRIMARY KEY NOT NULL,
  content TEXT NOT NULL,
  size INTEGER NOT NULL CHECK (size >= 0),
  created_at TEXT NOT NULL
);

-- 提案票据：一次性，用过或过期即作废
CREATE TABLE plugin_proposals (
  id TEXT PRIMARY KEY NOT NULL,
  plugin_id TEXT NOT NULL,
  action TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  payload TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL
);

-- 待投递给 Tier 3 远端的事件：失败重试，投递成功即删
CREATE TABLE plugin_outbox (
  id TEXT PRIMARY KEY NOT NULL,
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
CREATE INDEX plugin_outbox_due ON plugin_outbox(plugin_id, status, next_at);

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
