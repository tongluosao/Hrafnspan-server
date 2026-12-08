-- 0010_account_devices.sql —— 账号设备表（GET /api/account/devices）的排序索引。
-- 该接口按 created_at DESC 分页：
--   * 普通账号   WHERE d.user_id = ?          -> (user_id, created_at DESC)
--   * 管理员全站 无 user_id 条件               -> (created_at DESC)
-- 0001 的 idx_devices_user(user_id) 只能定位、不能按 created_at 排序；
-- includeRevoked=0 追加的 revoked_at IS NULL 在两列索引命中的小结果集上过滤即可，不单独建。
CREATE INDEX IF NOT EXISTS idx_devices_user_created ON devices(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_devices_created ON devices(created_at DESC);

INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES ('0010', unixepoch());
