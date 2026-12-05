-- OAuth 2.1（MCP 远程授权与原生客户端授权）：动态注册客户端、一次性授权码、授权令牌与注册限流
CREATE TABLE oauth_clients (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  uri TEXT NOT NULL DEFAULT '',
  logo_uri TEXT NOT NULL DEFAULT '',
  redirect_uris TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'dcr',
  created_at INTEGER NOT NULL,
  last_used_at INTEGER
);

CREATE TABLE oauth_codes (
  code_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  client_name TEXT NOT NULL,
  client_uri TEXT NOT NULL DEFAULT '',
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  scope TEXT NOT NULL,
  resource TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE oauth_grants (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  client_name TEXT NOT NULL,
  client_uri TEXT NOT NULL DEFAULT '',
  redirect_uri TEXT NOT NULL,
  scope TEXT NOT NULL,
  resource TEXT NOT NULL,
  access_hash TEXT NOT NULL UNIQUE,
  access_expires_at INTEGER NOT NULL,
  refresh_hash TEXT NOT NULL UNIQUE,
  refresh_expires_at INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT
);

CREATE TABLE oauth_rate_limits (
  ip TEXT PRIMARY KEY,
  hits INTEGER NOT NULL,
  window_start INTEGER NOT NULL
);

CREATE INDEX idx_oauth_codes_exp ON oauth_codes (expires_at);
CREATE INDEX idx_oauth_grants_refresh ON oauth_grants (refresh_expires_at);
CREATE INDEX idx_oauth_clients_kind ON oauth_clients (kind, created_at);
