-- 0013：presence（配对后免码跨网可连）的两张表。
--
-- 契约：docs/DESIGN-PRESENCE.md §3.2（数据模型）/ §3.4（鉴权与反重放）/ §3.5（隐私边界）。
-- 服务端只有这张表，且只存这些字段：不存设备名、账号、操作系统、历史地址、连接次数。
--
-- 为什么是 D1 而不是 Durable Object：
--   * 查询是「按 device_id 读一行」，没有需要串行化的状态机；
--   * 匿名路由不能绑会话，DO 只会多一层实例寻址；
--   * 反重放需要 (Id, nonce) 唯一，恰好是 SQLite 的主键语义（见 presence_nonces）。
--
-- pubkey 存 base64（与 devices.pubkey 一致），endpoints/allow 存 JSON 文本：
--   * endpoints 形状 = 字符串数组（1..8 条 ip:port，已规范化、已去重）；
--   * allow 形状 = [{"id": 32hex, "pubkey": base64}]，最多 32 条。
--     allow 带公钥是必要的：服务端无法重算 device_id 与 pubkey 的派生（§3.5），
--     只按 id 授权等于「知道某个 32 hex 就能冒充」，所以授权必须以被控端签名上报的公钥为准。
CREATE TABLE IF NOT EXISTS presence_devices (
  device_id      TEXT PRIMARY KEY NOT NULL,
  pubkey         TEXT NOT NULL,
  endpoints_json TEXT NOT NULL,
  allow_json     TEXT NOT NULL,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL
);

-- 维护清理按 updated_at 扫（24h 无上报即删行，见 src/lib/retention.ts）。
CREATE INDEX IF NOT EXISTS idx_presence_devices_updated ON presence_devices(updated_at);

-- 反重放：(Id, nonce) 在窗口内只接受一次。owner_id 上报时是 device_id、查询时是 client_id。
-- seen_at 记录这条 nonce 何时被用掉；判定用「seen_at 是否还在 nonce 窗口内」。
CREATE TABLE IF NOT EXISTS presence_nonces (
  owner_id TEXT NOT NULL,
  nonce    TEXT NOT NULL,
  seen_at  INTEGER NOT NULL,
  PRIMARY KEY (owner_id, nonce)
);

CREATE INDEX IF NOT EXISTS idx_presence_nonces_seen ON presence_nonces(seen_at);

-- 与 0001..0012 一致：把版本记进 schema_migrations（/healthz 读的就是它）。
INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES ('0013', unixepoch());
