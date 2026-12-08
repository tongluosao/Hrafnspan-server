-- 0016_device_pubkey_reuse.sql —— 吊销后允许同一把公钥重新注册。
--
-- 0002 的唯一索引把已吊销的行也算进去：用户「删除设备」后换不回同一台机器
-- （客户端重新注册必然 409 device_exists），只能永久换身份，既丢历史也不符合
-- 「吊销保留行」的本意。改成只约束未吊销行：历史行仍在，但不再挡新注册。

DROP INDEX IF EXISTS idx_devices_user_pubkey;

CREATE UNIQUE INDEX IF NOT EXISTS idx_devices_user_pubkey_live
  ON devices(user_id, pubkey)
  WHERE revoked_at IS NULL;
