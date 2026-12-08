-- 0003_device_addrs.sql —— 设备最近一次上报的可直连地址（尽力而为）。
-- 语义：只存设备自己通过 WS 上报 / 信令会话候选地址里观察到的 ip:port，
-- 服务器不猜测、不把 peer IP 拼成端口；NAT/防火墙后这些地址可能连不上。
-- 老数据保持 NULL，接口回 addr=null / endpoints=[]。
-- 应用：wrangler d1 migrations apply hrafnspan --local（本地）或 --remote（线上）。

ALTER TABLE devices ADD COLUMN last_addr TEXT;
-- JSON 数组文本（如 ["192.168.1.20:9500","10.0.0.5:9500"]），最多 8 条。
ALTER TABLE devices ADD COLUMN endpoints_json TEXT;
-- 最近一次收到地址上报的毫秒时间；从没上报过为 NULL。
ALTER TABLE devices ADD COLUMN addr_updated_at INTEGER;

INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES ('0003', unixepoch());
