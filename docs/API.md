# 接口

面向客户端与集成方的接口契约。控制台同样使用这套接口。

## 鉴权

- 登录成功后服务端下发 HttpOnly Cookie `orm_session`，有效期 30 天；使用设备、账号或会话接口时自动续期。
- 网页刷新时通过 `GET /api/auth/me` 恢复登录。查询自身时，响应还包含 `session: { csrf, expiresAt }`，用于恢复写请求的 CSRF；不返回 Cookie 会话令牌，响应禁止缓存。管理员查询其他账号时不包含 `session`。
- 写操作（POST / PATCH / DELETE）额外要求请求头 `X-CSRF-Token`，值取自登录响应的 `session.csrf`。
- 未登录返回 401 `unauthorized`，会话过期返回 401 `session_expired`。
- 所有响应是 JSON；错误响应形如 `{"ok":false,"error":"...","message":"..."}`，部分错误附带字段。

## 错误码

| HTTP | error | 含义 |
| --- | --- | --- |
| 400 | `invalid_body` | 请求体不是 JSON 对象或缺必填字段 |
| 400 | `invalid_name` / `invalid_pubkey` | 设备名不在 1..64；公钥不是 32 字节 ed25519 的 base64 |
| 400 | `invalid_candidates` / `invalid_offer` / `invalid_answer` / `invalid_ttl` | 候选地址、SDP 或 TTL 不合法 |
| 400 | `same_device` | 发起与目标为同一设备 |
| 400 | `password_too_short` / `password_too_long` | 密码不在 8..512 |
| 401 | `invalid_credentials` / `totp_required` / `totp_invalid` | 登录失败，或需要/输错两步验证码 |
| 403 | `csrf_invalid` / `admin_required` / `registration_closed` | CSRF 不匹配、需要管理员、注册已关闭 |
| 409 | `email_taken` / `device_exists` / `device_revoked` / `answer_already_set` | 资源冲突 |
| 410 | `session_closed` / `session_timeout` | 会话已关闭或已过期 |
| 413 | `payload_too_large` | SDP 解码后超过 4 KiB |
| 429 | `rate_limited` | 触发限流，响应头带 `Retry-After`，正文带 `retryAfterSeconds` |
| 500 | `relay_misconfigured` / `internal_error` | 中继配置错误或内部错误 |
| 502 | `turn_error` | 向上游换取 TURN 凭据失败 |

客户端应按 `Retry-After` 退避，不要立刻重放。

## 健康检查

`GET /healthz`（无鉴权）返回 `{ok, relayOk, relayMode, ...}`。`relayOk` 反映中继是否可用，`vps` 模式开启探测时包含真实 TCP 连通性。

## 账号

| 方法与路径 | 鉴权 | 说明 |
| --- | --- | --- |
| `GET /api/auth/config` | 无 | 注册可用性：`registration` 为 `bootstrap` / `open` / `invite` / `closed` |
| `POST /api/auth/register/email-code` | 无 | 发注册验证码（开启强制验证时） |
| `POST /api/auth/register` | 无 | `{email, password, inviteCode?, emailChallengeId?, emailCode?}` → 201 |
| `POST /api/auth/login` | 无 | `{email, password, totp?}` → `{session:{csrf,expiresAt}, user}` + Cookie |
| `POST /api/auth/logout` | Cookie + CSRF | 清 Cookie |
| `POST /api/auth/totp/enable` | Cookie + CSRF | 返回密钥、otpauth URL 与 10 个恢复码（只此一次） |
| `POST /api/auth/totp/verify` | Cookie + CSRF | `{code}` 启用两步验证 |
| `POST /api/auth/recovery` | 无 | `{email, password, code}` 用恢复码登录 |
| `POST /api/auth/password/request` | 无 | 永远 200，不暴露邮箱是否存在 |
| `POST /api/auth/password/reset` | 无 | `{token, password}`，成功后该账号所有会话失效 |
| `POST /api/auth/verify-email` | 无 | `{token}`，一次性 |
| `POST /api/auth/resend-verification` | Cookie + CSRF | 重发验证邮件，超限 429 |
| `GET /api/auth/me` | Cookie | 当前账号；管理员可加 `?email=` 查他人 |

注册三态：库里没有账号时 `bootstrap`，第一个注册者成为管理员，成功后服务端自动把 `ALLOW_REGISTRATION` 写成 `off`（除非部署时显式设为 `on`）；`open` 公开注册；`invite` 需要邀请码；`closed` 拒绝一切注册。

## 设备

设备身份是 ed25519 公钥的 base64，服务端只存公钥与名字，不代签。

| 方法与路径 | 鉴权 | 说明 |
| --- | --- | --- |
| `POST /api/devices` | Cookie + CSRF | `{name, pubkey}` → 201 |
| `GET /api/devices` | Cookie | 未吊销设备列表 |
| `GET /api/devices/{id}` | Cookie | 单台设备 |
| `PATCH /api/devices/{id}` | Cookie + CSRF | 改名 |
| `DELETE /api/devices/{id}` | Cookie + CSRF | 吊销（长连接关闭、收件箱清空、绑定会话失效） |
| `POST /api/devices/{id}/kick` | Cookie + CSRF | 踢下线，不吊销 |
| `POST /api/devices/{id}/login-session` | Cookie + CSRF | 把当前登录会话绑定到该设备 |
| `GET /api/devices/{id}/ws` | Cookie + WebSocket | 设备长连接 |
| `GET /api/account/devices` | Cookie | 账号设备表（分页、含已吊销、公钥指纹），管理员可跨账号 |

设备对象字段：`id`、`name`、`pubkey`、`createdAt`、`lastSeen`、`online`、`addr`、`endpoints`、`addrUpdatedAt`。

### 设备地址

- `addr` / `endpoints` 来自设备自己通过 WS 握手 query 或 WS 消息上报的地址，以及信令会话里的候选地址。
- 只接受 `IPv4:port` 或 `[IPv6]:port`，最多 8 条，去重保序；回环与未指定地址被丢弃；全部非法时不覆盖旧值。
- 服务端不做连通性探测，客户端必须允许拨号失败后回退。

## 会话

两端设备必须同属当前账号。会话默认 60 秒超时，上限 300 秒。

| 方法与路径 | 鉴权 | 说明 |
| --- | --- | --- |
| `POST /api/sessions` | Cookie + CSRF | `{initiatorDeviceId, targetDeviceId, candidates, offer, ttlSeconds?}` → 201 |
| `GET /api/sessions/{id}` | Cookie | 会话状态与载荷（过期后载荷为空） |
| `POST /api/sessions/{id}/answer` | Cookie + CSRF | `{deviceId, answer, candidates?}`，仅目标设备 |
| `DELETE /api/sessions/{id}` | Cookie + CSRF | 任一方关闭 |
| `GET /api/sessions` | Cookie | 最近快照（`limit` 默认 20、最大 50） |
| `POST /api/sessions/{id}/kick` | Cookie + CSRF | 强制断开 |

状态：`waiting` → `answered` → `closed` 或 `expired`。

- 目标设备在线时立即通过 WS 推 `session/created`；离线则进收件箱，上线后 `sync` 拉取。
- 同一份 answer 重发幂等；不同 answer 返回 409。
- 创建会话时响应里带服务端选中的中继（见下），两端拿到相同的房间与凭据。
- 过期会话在 deadline 后 60 秒内仍可读到 `state=expired`，之后整条删除。

## 中继

`GET /api/relay`（Cookie）返回当前下发的模式与地址；`turn` 模式下可在控制台生成临时凭据，客户端也可以直接使用会话里下发的 `relay` 对象。

会话中继字段：`id`、`name`、`mode`、`url`、`addr`、`room`、`token`、`expiresAt`。`room` 由服务端生成（`s-<会话 id>`），`token` 按会话派生、约 5–10 分钟有效，会话关闭后同房间连接被拒。

用户自建中继：`GET/POST /api/relays`、`PATCH/DELETE /api/relays/{id}`、`POST /api/relays/{id}/test`（1.5 秒 TCP 探测）。口令加密存库，不回显。

管理端：`/api/admin/relays`（全局中继、可见用户、授权）、`GET /api/admin/users?query=`（选用户）。

## 在线状态

两条匿名接口，用签名而不是 Cookie 鉴权：请求头带 `x-or-presence-id`、`x-or-presence-ts`、`x-or-presence-nonce`、`x-or-presence-sig`（ed25519 签名覆盖方法、路径、id、时间戳、nonce 与请求体哈希）。

| 方法与路径 | 请求体 | 说明 |
| --- | --- | --- |
| `POST /api/presence/report` | `{pubkey, endpoints, allow:[{id,pubkey}]}` | 被控端登记可拨地址与允许查询的控制端 |
| `POST /api/presence/lookup` | `{target}` | 控制端按 32 位 hex 设备号查询，只有 `allow` 里的控制端能拿到结果 |

- 记录 180 秒未更新即视为过期；时间戳允许 ±120 秒偏差，nonce 5 分钟内不可复用。
- 查询失败统一返回同一种 404（不存在、过期、未授权不区分），并填充到固定耗时，避免被用来枚举。
- 与设备长连接的 `online` 是两套机制：前者供设备列表展示，后者供直连时找地址。

## 审计

`GET /api/audit`（Cookie）按时间倒序分页，可按动作、时间范围、邮箱筛选；`format=csv` 导出 CSV。审计保留默认 90 天。设备 id 在返回时只保留前 8 位。

## 管理

仅管理员，均需 Cookie 与 CSRF（GET 只需 Cookie）：

| 路径 | 说明 |
| --- | --- |
| `GET/POST /api/invites`、`DELETE /api/invites/{id}` | 邀请码：列表 / 生成 / 撤销未使用的码 |
| `GET/PUT /api/admin/settings` | 运行时配置（邮件与中继） |
| `POST /api/admin/settings/test-email` | 测试邮件 |
| `GET /api/admin/metrics` | 全站指标 |
| `POST /api/admin/cleanup` | 清理过期数据，`{dryRun:true}` 只统计 |

运行时配置的机密（`RESEND_API_KEY`、`TURN_KEY_SECRET`）需服务端配置 `CONFIG_KEK`，否则写入返回 400 `kek_missing`；读取只返回是否已配置。

## WebSocket 协议

连接：`GET /api/devices/{id}/ws`，带 Cookie 与 `Upgrade: websocket`，可在 query 上报地址。所有帧是 UTF-8 JSON。

服务端 → 客户端：

```json
{"type":"ready","deviceId":"…","ts":0,"pending":1}
{"type":"session","sessionId":"…","event":"created|answered|closed","peerDeviceId":"…","deadline":0,"ts":0}
{"type":"pong","ts":0,"serverTs":0}
{"type":"synced","delivered":1,"pending":0}
{"type":"addr_ack","addr":"1.2.3.4:9500","endpoints":["…"],"ts":0}
{"type":"error","code":"invalid_addr|invalid_message","message":"…"}
```

客户端 → 服务端：

```json
{"type":"ping","ts":0}
{"type":"ping","ts":0,"addr":"1.2.3.4:9500","endpoints":["…"]}
{"type":"addr","addr":"1.2.3.4:9500","endpoints":["…"]}
{"type":"sync"}
```

- 心跳建议 25 秒一次；90 秒无消息服务端以 1001 关闭并标记离线。
- `session` 事件只带会话 id 与对端 id，不载荷内容；内容走 `GET /api/sessions/{id}`。
- `sync` 拉取离线积压，逐条下发后以 `synced` 结束。

## 限制

| 对象 | 限制 |
| --- | --- |
| 登录会话 | 30 天 |
| 会话 TTL | 1..300 秒，默认 60 |
| SDP 载荷 | 解码后 ≤ 4 KiB；候选 ≤ 32 条，每条 ≤ 256 字符 |
| 离线收件箱 | 32 条，随会话过期 |
| 创建会话 | 每台设备 60 秒 20 次 |
| 登录 / 注册 / 重置 / 重发 | 见 [DEPLOY.md](DEPLOY.md) 限流变量 |
| 邮箱验证 token | 24 小时，一次性 |
| 密码重置 token | 30 分钟，一次性 |
| 审计 | 默认 90 天 |
