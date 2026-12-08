-- 0007：邮件重置密码。只存 token 的 SHA-256，明文 token 只出现在邮件链接里；
-- 这样 D1 备份/导出泄露也不会直接给出可用的重置链接（与 invite_codes 的口径一致）。
-- used_at 非空 = 已使用；expires_at 到点后即使没被用过也一律拒绝（30 分钟，见 src/auth-do.ts）。
CREATE TABLE IF NOT EXISTS password_resets (
  id         TEXT PRIMARY KEY NOT NULL,
  user_id    TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at    INTEGER
);

-- 60 秒冷却查「该用户最近一条」，抢用按 token_hash 定位，清理按 expires_at 扫。
CREATE INDEX IF NOT EXISTS idx_password_resets_user    ON password_resets(user_id);
CREATE INDEX IF NOT EXISTS idx_password_resets_expires ON password_resets(expires_at);

INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES ('0007', unixepoch());
