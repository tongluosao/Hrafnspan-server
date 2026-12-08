-- 0005：账号角色。
-- 首个注册的账号由 AuthDO 以 bootstrap 方式写入 role='admin'，之后注册的默认 'user'。
-- 只新增列，不改 0001-0003 的任何语句；ALTER TABLE ADD COLUMN 在 D1（SQLite）里是原地操作。
ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'user';

CREATE INDEX IF NOT EXISTS idx_users_role ON users(role);

INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES ('0005', unixepoch());
