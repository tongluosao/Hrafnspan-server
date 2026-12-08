-- 0012：注册邮箱验证。
--
-- 为什么不在注册时就阻断登录：已有部署（0001 起）的账号都没有「已验证」状态，
-- 一旦把 email_verified 当成登录前置条件，升级当天所有人都会被锁在门外。所以这里只做
-- 「状态 + 提醒」：未验证账号照常登录，响应里带 emailVerified:false，由三端展示提示条；
-- 是否强制验证留给后续版本（届时可用迁移把它改成阻断，并把老账号回填为已验证）。
--
-- 表结构与 0007_password_resets 同口径：D1 里只存 token 的 SHA-256，明文 token 只出现在
-- 邮件链接里，备份/导出泄露不会直接给出可用的验证链接。used_at 非空 = 已使用；
-- expires_at 到点后即使没被用过也一律拒绝（24 小时，见 src/auth-do.ts）。
ALTER TABLE users ADD COLUMN email_verified INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN email_verified_at INTEGER;

CREATE TABLE IF NOT EXISTS email_verifications (
  id         TEXT PRIMARY KEY NOT NULL,
  user_id    TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at    INTEGER
);

-- 重发时按「该用户最近一条」判断冷却、验证成功时把该用户未用的 token 一并作废，
-- 清理按 expires_at 扫，所以这三个维度各建一条索引（token_hash 由 UNIQUE 自带）。
CREATE INDEX IF NOT EXISTS idx_email_verifications_user    ON email_verifications(user_id);
CREATE INDEX IF NOT EXISTS idx_email_verifications_expires ON email_verifications(expires_at);

-- 与 0001..0011 一致：把版本记进 schema_migrations（/healthz 读的就是它）。
INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES ('0012', unixepoch());
