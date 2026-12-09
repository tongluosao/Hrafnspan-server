# 部署与运维

服务端只做账号与控制面信令：Workers + 一个 Durable Object 实例 + D1，免费档即可跑。控制台与 API 同源发布。

## 准备

| 需要 | 说明 |
| --- | --- |
| Cloudflare 账号 | 免费档即可，Workers / Durable Objects / D1 都有免费额度 |
| Node ≥ 22 | `wrangler` 是 npm 包 |
| 登录凭证 | 交互式 `npx wrangler login`，CI 用 `CLOUDFLARE_API_TOKEN` |
| 不需要 | 域名、KV、R2、队列都不是必需 |

## 部署

```bash
npm install
npx wrangler login
npm run deploy               # 等价：node scripts/deploy.mjs
```

`scripts/deploy.sh` 与 `scripts/deploy.ps1` 只是兼容入口，实际逻辑在 `scripts/deploy.mjs`，三个平台同一套。

脚本按顺序做七件事，任何一步失败都会停下并说明原因：

1. 确认已登录；
2. 找同名 D1，没有则创建（幂等）；
3. 把 `database_id` 写回 `wrangler.toml`（仓库里是占位 UUID，脚本会替换成你账号下的真实 ID）；
4. 应用 D1 迁移——必须在部署之前，否则首个请求因缺表 500；
5. 构建控制台（`console/` → `console/dist`）；
6. 部署 Worker；
7. 探测 `/healthz`，输出控制台地址。

部署完成后用浏览器打开该地址注册：库里没有账号时第一个注册者自动成为管理员。

首个管理员注册成功的那一刻，服务端会把运行时配置 `ALLOW_REGISTRATION` 写成 `off`（存 D1，优先于环境变量），注册随即转为**仅邀请码**；之后即使改 `wrangler.toml` 也不会重新打开。要在控制台「邮件与中继 → 注册 → 允许公开注册」打开，保存后立即生效、不用重新部署。

例外：部署时就把 `ALLOW_REGISTRATION` 显式设成 `on` 的，视为「我要开放注册」，启动阶段不会自动关；上线后仍可在控制台关掉。

已经建好库、`database_id` 已是真实值之后，也可以直接 `npx wrangler deploy`：控制台由 `wrangler.toml` 的 `[build]` 自动构建，不必先手动 `npm run build`。首次部署仍建议用 `npm run deploy`，因为要建库并回填 `database_id`。

### 使用 Cloudflare Workers Builds 一键部署

- 根目录：仓库根目录；构建命令：`npm run build`；部署命令保留默认的 `npx wrangler deploy`。
- 构建脚本自动安装 `console/` 的独立依赖并编译。检测到 Cloudflare 的 `WORKERS_CI=1` 后，自动查找或创建 `hrafnspan` 数据库、将真实 ID 写入当前构建目录的 `wrangler.toml`，并应用迁移。
- 重复构建复用同名数据库，迁移只执行尚未应用的部分，无需手动建库或将数据库 ID 提交回 Git。
- 构建 API Token 需有目标账号的 **D1 编辑**权限；如凭证无法确定账号，在构建变量中设置 `CLOUDFLARE_ACCOUNT_ID`。权限不足会停止构建并明确报错。
- 本地或普通 GitHub CI 的 `npm run build` 只构建控制台，不访问远端数据库。本地完整部署仍用 `npm run deploy`。
- 此自动初始化针对当前配置中的数据库；非生产分支若启用构建，也会使用该库。预览环境需要独立数据库时，应先配置独立的数据库名称与绑定。

默认用 `*.workers.dev` 地址即可，不需要域名。要用自己的域名时，取消 `wrangler.toml` 末尾 `[[routes]]` 的注释并把 `pattern` 改成你的域名，重新部署即可自动建 DNS 与证书。

## 运行参数

`wrangler.toml` 的 `[vars]`，改完重新部署生效：

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `RELAY_MODE` | `off` | 中继策略：`off` 只打洞 / `vps` 自建 / `turn` Cloudflare TURN |
| `RELAY_URL` / `RELAY_ADDR` | 无 | `vps` 必填，均为 `host:port`：信令地址与媒体转发地址 |
| `RELAY_PROBE` | `off` | `vps` 下 `on` 时 `/healthz` 对 `RELAY_ADDR` 做一次 TCP 探测 |
| `RELAY_PROBE_TIMEOUT_MS` | `1500` | 探测超时，夹在 100..5000 |
| `TURN_KEY_ID` | 无 | `turn` 必填 |
| `TURN_TTL_SECONDS` | `86400` | TURN 临时凭据有效期 |
| `ALLOW_REGISTRATION` | 代码默认 `on`；本仓库 `wrangler.toml` 设为 `off`，首个管理员注册后自动写 `off` | 是否开放公开注册；可在控制台运行时修改，库里的值优先 |
| `INVITE_CODES` | `on` | 关闸时是否允许凭邀请码注册 |
| `AUDIT_RETENTION_DAYS` | `90` | 审计保留天数，1..3650 |
| `ADMIN_EMAILS` | 无 | 管理员邮箱兜底，逗号/分号/空格分隔 |
| `EMAIL_PROVIDER` | `off` | 发信适配器：`off` / `resend` |
| `EMAIL_FROM` | 无 | `resend` 必填，域名需先在 Resend 验证 |
| `RESET_BASE_URL` | 无 | 控制台地址前缀，重置密码与邮箱验证链接共用；留空则不发信 |
| `LOGIN_MAX_PER_WINDOW` / `LOGIN_IP_MAX_PER_WINDOW` | `10` / `100` | 登录限流（邮箱+IP / 纯 IP），窗口 15 分钟 |
| `REGISTER_MAX_PER_WINDOW` | `5` | 注册限流（IP），窗口 1 小时 |
| `RESET_MAX_PER_WINDOW` / `RESEND_VERIFY_MAX_PER_WINDOW` | `3` / `3` | 重置密码、重发验证限流，窗口 15 分钟 |

限流变量的 `*_WINDOW_SECONDS` 可单独调整；非法值一律回落默认。

会话 Cookie 30 天、单会话 `ttlSeconds` 1..300 秒、在线判定 90 秒、创建会话限流 20 次/60 秒等是代码常量，不能通过环境变量改。

## 机密

三个机密用 `wrangler secret put` 配置：

```bash
npx wrangler secret put TURN_KEY_SECRET   # turn 模式
npx wrangler secret put RESEND_API_KEY    # 启用邮件时
npx wrangler secret put CONFIG_KEK        # 在控制台保存机密时必填，≥16 字符
```

`CONFIG_KEK` 用于加密写入 D1 的机密（AES-256-GCM）。它本身不落库、不出现在接口响应里；丢失后需要重新填写所有机密。

## 运行时配置

邮件与中继参数可以在控制台「邮件与中继」里填写，保存后下一次请求生效，**不需要重新部署**。取值优先级：D1 > 环境变量 / 机密 > 未配置；把某项清空即回落到环境变量。

可运行时配置的键：注册（`ALLOW_REGISTRATION`、`REGISTRATION_EMAIL_VERIFICATION`）、邮件（`EMAIL_PROVIDER`、`EMAIL_FROM`、`RESET_BASE_URL`、`RESEND_API_KEY`）、中继（`RELAY_MODE`、`RELAY_URL`、`RELAY_ADDR`、`TURN_KEY_ID`、`TURN_KEY_SECRET`、`TURN_TTL_SECONDS`）。

## 管理员与注册

- **引导**：库里没有账号时注册不需要邀请码，第一个账号成为管理员；注册成功的同时把 `ALLOW_REGISTRATION` 写成 `off`（D1 运行时配置），自动转成仅邀请码。
- **邀请**：管理员在控制台「邀请码」生成一次性邀请码，可选 1 小时到 30 天有效期。
- **重新开放**：控制台「邮件与中继 → 注册 → 允许公开注册」打开，保存即生效。
- **完全关闭**：控制台的公开注册关掉、再设 `INVITE_CODES=off`（环境变量），登录页不再显示注册入口。
- 首个账号不是想要的人时，用 `ADMIN_EMAILS` 指定管理员邮箱救场。

## 邮件

「忘记密码」与「验证邮箱」都通过邮件链接完成。以 Resend 为例：

1. 在 Resend 创建 API Key，验证发件域名；
2. 控制台「邮件与中继」里选择发信方式、填发件人与控制台地址，保存；
3. 填一个收件地址发送测试邮件确认通路。

未配置发信时接口仍返回成功，但不会真的发出邮件。

## 备份与监控

定时任务共用一条 `*/5 * * * *` Cron，仅占账号 1 个触发器：每 5 分钟检查告警，每天 UTC 02:25 备份、03:20 清理。每日任务按事件的计划时间判断，投递延迟不会改变任务选择。

- **备份**：用 Cloudflare 的 D1 导出或定时任务把库导出到 R2，保留最近若干份即可。库很小，重点是账号、设备与审计。
- **监控**：`/healthz` 可直接接入外部拨测；控制台「运维概览」有登录、限流、注册与在线设备指标。
- **清理**：每天 03:20 UTC 自动清理超期数据（`AUDIT_RETENTION_DAYS`），也可在「运维概览」手动预演后执行。

## 自定义域名与回滚

- 在 Cloudflare 给 Worker 绑定自定义域名即可；控制台与 API 同源，无需额外配置 CORS。
- 回滚：`wrangler rollback` 回到上一版；数据库迁移是向前兼容的，不随代码回滚。

## 免费档边界

单 Durable Object + D1 在免费额度内。限制主要来自 Workers 请求数与 D1 行读写：注册、登录、设备心跳与会话信令都很轻，长期高频的心跳是唯一需要关注的量。中继流量走 Cloudflare TURN 或自建 VPS，不计入本服务。

## 排障

| 现象 | 先看 |
| --- | --- |
| 首个请求 500 | 迁移是否在 deploy 之前应用 |
| 注册页没有注册入口 | `ALLOW_REGISTRATION`、`INVITE_CODES` 与库里是否已有账号 |
| `/healthz` 正常但中继不可用 | `RELAY_MODE` 与对应变量；TURN 模式下 Key ID / Secret 是否匹配 |
| 收不到重置邮件 | `EMAIL_PROVIDER`、`RESET_BASE_URL` 与 Resend 域名验证 |
| 登录被 429 | 看 `Retry-After`，必要时调高对应限流变量 |
