-- 0004：一次性邀请码。ALLOW_REGISTRATION=off 时，凭有效邀请码仍可注册。
-- 只存 code_hash（sha256("invite:" + 规范化后的码)），明文只在生成响应里返回一次：
-- 邀请码等价于「一次注册权」，落明文等于把注册权留在每一份 D1 备份/导出里。
-- used_at/used_by 记录兑换者，便于审计「谁邀请了谁」（used_by 是 users.id，不做外键，与 audit 一致）。
CREATE TABLE IF NOT EXISTS invite_codes (
  id TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL UNIQUE,
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_by TEXT,
  used_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_invite_codes_created_by ON invite_codes(created_by, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_invite_codes_expires ON invite_codes(expires_at);

INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES ('0004', unixepoch());
