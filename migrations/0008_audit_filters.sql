-- 0008：审计筛选索引。
-- 控制台审计页新增动作多选与时间范围过滤，管理员默认看全站：
--   * 全站按时间倒序翻页          -> idx_audit_ts(ts DESC)
--   * 动作多选 + 时间范围（全站）  -> idx_audit_action_ts(action, ts DESC)
-- 「某人 + 时间」已有 0001 的 idx_audit_user_ts(user_id, ts DESC)，不重复建。
-- 邮箱模糊搜索（LOWER(users.email) LIKE '%子串%'）用不上索引：users.email 的 UNIQUE 索引
-- 只能服务等值/前缀匹配；审计页会先用时间/动作把结果集压小，这是已知取舍。
CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit(ts DESC);
CREATE INDEX IF NOT EXISTS idx_audit_action_ts ON audit(action, ts DESC);

INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES ('0008', unixepoch());
