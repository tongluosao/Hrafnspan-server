ALTER TABLE sessions ADD COLUMN device_id TEXT REFERENCES devices(id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS idx_sessions_device ON sessions(device_id);
INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES ('0014', unixepoch());
