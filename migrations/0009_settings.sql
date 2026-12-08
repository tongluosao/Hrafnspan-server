-- 0009 运行时配置：管理台填写，优先于环境变量。
--
-- 为什么进 D1 而不是 wrangler vars：
--   邮箱、TURN 这类参数改一次就要重新部署，运维成本高；放进库后管理台改完下一次请求就生效。
-- 密钥（Resend / TURN Key Secret）不存明文：用 CONFIG_KEK 派生 AES-GCM 密钥加密，
--   库里只有密文；CONFIG_KEK 是唯一需要部署时注入的引导密钥（见 docs/DEPLOY.md）。
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  is_secret INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  updated_by TEXT
);

CREATE INDEX IF NOT EXISTS idx_settings_updated ON settings(updated_at);

-- 与 0001..0008 一致：把版本记进 schema_migrations（/healthz 读的就是它）。
-- 漏了这行的后果是健康检查永远停在上一版，验收脚本按迁移号断言时会假失败。
INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES ('0009', unixepoch());
