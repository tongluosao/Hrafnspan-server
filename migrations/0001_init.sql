-- 0001_init.sql —— 账号 / 会话 / 设备 / 审计的最小表结构。
-- 应用方式：wrangler d1 migrations apply hrafnspan --local（本地）或 --remote（线上）。

CREATE TABLE IF NOT EXISTS schema_migrations (
  version    TEXT PRIMARY KEY NOT NULL,
  applied_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id                  TEXT PRIMARY KEY NOT NULL,
  email               TEXT NOT NULL UNIQUE,
  password_hash       TEXT NOT NULL,
  salt                TEXT NOT NULL,
  iterations          INTEGER NOT NULL,
  totp_secret         TEXT,
  totp_enabled        INTEGER NOT NULL DEFAULT 0,
  recovery_codes_hash TEXT,
  created_at          INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id         TEXT PRIMARY KEY NOT NULL,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  csrf       TEXT NOT NULL
);

-- 吊销某用户全部会话、清理过期会话都靠这两条索引。
CREATE INDEX IF NOT EXISTS idx_sessions_user    ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS devices (
  id         TEXT PRIMARY KEY NOT NULL,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  pubkey     TEXT NOT NULL,
  name       TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen  INTEGER
);

CREATE INDEX IF NOT EXISTS idx_devices_user ON devices(user_id);

CREATE TABLE IF NOT EXISTS audit (
  id        TEXT PRIMARY KEY NOT NULL,
  user_id   TEXT,
  action    TEXT NOT NULL,
  device_id TEXT,
  ts        INTEGER NOT NULL
);

-- 控制台按「某人最近发生了什么」倒序翻页。
CREATE INDEX IF NOT EXISTS idx_audit_user_ts ON audit(user_id, ts DESC);

INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES ('0001', unixepoch());
