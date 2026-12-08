-- 0011：认证路径限流（登录 / 注册 / 重置密码）。
--
-- 为什么用 D1 而不是 Durable Object 状态或 Cloudflare Rate Limiting 规则：
--   * DO 状态不可见、不能按 key 清理/排障，且每个限流维度都要占一个 DO 实例；
--   * Cloudflare Rate Limiting 属于账号侧配置，代码里不可控，本地 wrangler dev 也验证不了；
--   * D1 表是普通 SQL：能写成固定窗口的原子 UPSERT，测试与本地环境行为一致。
--
-- 一个 key 一行：key 是维度哈希（邮箱/IP 都只存 sha256，不落明文），
-- count 是当前固定窗口内的次数，window_start 是窗口起点（毫秒），
-- blocked_until 只是「上次被拒到什么时候」的排障信息（判定始终用 window_start + 窗口长度）。
-- 窗口过期后下一次请求把 count 重置为 1、window_start 前移，不需要后台任务。
CREATE TABLE IF NOT EXISTS rate_limits (
  key           TEXT PRIMARY KEY NOT NULL,
  window_start  INTEGER NOT NULL,
  count         INTEGER NOT NULL DEFAULT 0,
  blocked_until INTEGER,
  updated_at    INTEGER NOT NULL
);

-- 维护清理按 window_start 扫（见 src/lib/retention.ts），不按 key 扫。
CREATE INDEX IF NOT EXISTS idx_rate_limits_window ON rate_limits(window_start);

-- 与 0001..0010 一致：把版本记进 schema_migrations（/healthz 读的就是它）。
-- 漏了这行的后果是健康检查永远停在上一版，验收脚本按迁移号断言时会假失败。
INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES ('0011', unixepoch());
