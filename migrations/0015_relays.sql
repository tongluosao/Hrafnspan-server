-- 中继目录：管理员可发布全局中继，也可只授权给指定用户；用户可添加自己的中继。
-- token 以 CONFIG_KEK 派生的 AES-GCM 密文保存，接口只对有权使用它的账号下发。
CREATE TABLE IF NOT EXISTS relay_servers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'vps' CHECK (mode IN ('vps')),
  url TEXT NOT NULL,
  addr TEXT NOT NULL,
  owner_user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  visibility TEXT NOT NULL DEFAULT 'users' CHECK (visibility IN ('global', 'users')),
  enabled INTEGER NOT NULL DEFAULT 1,
  priority INTEGER NOT NULL DEFAULT 100,
  region TEXT,
  secret_ciphertext TEXT,
  created_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_relay_servers_owner ON relay_servers(owner_user_id);
CREATE INDEX IF NOT EXISTS idx_relay_servers_enabled ON relay_servers(enabled, priority DESC);

CREATE TABLE IF NOT EXISTS relay_grants (
  relay_id TEXT NOT NULL REFERENCES relay_servers(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (relay_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_relay_grants_user ON relay_grants(user_id);

INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES ('0015', unixepoch());
