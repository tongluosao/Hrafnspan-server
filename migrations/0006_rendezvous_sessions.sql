-- 0006：会合会话索引。
-- Durable Object 不能枚举，控制台的「会话」页需要一份可查询的快照；SessionDO 在
-- create/answer/close/expire 时尽力把状态写进这张表（写失败只记日志，不挡业务流程）。
-- 索引只是展示用的快照，权威状态始终在 SessionDO 里；清理见 POST /api/admin/cleanup。
CREATE TABLE IF NOT EXISTS rendezvous_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  initiator_device_id TEXT NOT NULL,
  target_device_id TEXT NOT NULL,
  state TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  deadline INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_rendezvous_sessions_user_created
  ON rendezvous_sessions(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_rendezvous_sessions_created
  ON rendezvous_sessions(created_at);

INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES ('0006', unixepoch());
