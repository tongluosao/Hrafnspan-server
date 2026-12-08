-- 0002_devices_revoke.sql —— 设备吊销标记 + 同账号内公钥唯一。
-- 吊销保留行（审计/控制台要能看见历史），接口一律拒绝已吊销设备。

ALTER TABLE devices ADD COLUMN revoked_at INTEGER;

-- 同一账号不能把同一把公钥注册两次（否则两个 id 都能连 WS，语义混乱）。
CREATE UNIQUE INDEX IF NOT EXISTS idx_devices_user_pubkey ON devices(user_id, pubkey);

INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES ('0002', unixepoch());
