# Hrafnspan Server

Hrafnspan 远控的**账号与控制面信令服务**：负责设备登记、登录鉴权、会话会合、中继下发、审计与运维。不吃媒体流——画面直连两端，打不通时才走配置的中继。

## 能做什么

| 能力 | 说明 |
| --- | --- |
| 账号 | 邮箱注册登录、30 天会话、Cookie + CSRF、两步验证（TOTP + 恢复码） |
| 设备 | 每台设备以 ed25519 公钥登记，列表显示在线状态与最近可拨地址，可踢下线或吊销 |
| 会话会合 | 控制端发起 SDP offer、被控端应答，载荷 ≤ 4 KiB，默认 60 秒超时 |
| 中继下发 | 三种模式：直连打洞（off）、自建中继（vps）、Cloudflare TURN（turn） |
| 在线状态 | 设备长连接 + 心跳，90 秒无消息判离线；离线期间的通知进收件箱，上线后补发 |
| 审计 | 登录、设备、中继、配置、清理等操作留痕，按天保留，可导出 CSV |
| 管理台 | 邀请码、运行时配置、全站指标、过期数据清理，都只有管理员可见 |

## 部署

Cloudflare Workers Builds 一键部署：连接本仓库，构建命令填 `npm run build`，部署命令保留 `npx wrangler deploy`。构建时自动创建或复用 `hrafnspan` 数据库、绑定并应用迁移；构建凭证需有目标账号的 D1 编辑权限。

前置：Cloudflare 账号（免费档即可）、Node ≥ 22。

```bash
npm install
npx wrangler login
npm run deploy
```

一条命令，Windows / Linux / macOS 相同：确认登录 → 建或复用 D1 → 把真实 `database_id` 写回 `wrangler.toml` → 应用迁移 → 构建控制台 → 部署 → 探测 `/healthz`。幂等，重复执行只会重新迁移并部署。

部署成功后，之后也可以直接用 `npx wrangler deploy`：控制台由 `wrangler.toml` 的 `[build]` 自动构建，D1 已经绑好。

部署细节、变量表、自定义域名与排障见 [docs/DEPLOY.md](docs/DEPLOY.md)。

## 控制台

- 首个注册的账号自动成为管理员；落地后服务端立即把公开注册关掉（部署时显式设 `ALLOW_REGISTRATION=on` 的除外），之后只能凭邀请码注册。要重新开放，在「邮件与中继」页的「注册」里打开「允许公开注册」。
- 主导航三页：**设备**（账号下的设备与在线地址）、**会话**（最近会合快照，可强制断开）、**设置**。
- 设置分三组：账号（账号安全、审计日志）、连接（连接诊断）、管理（邮件与中继、邀请码、运维概览）。
- 管理页只在管理员登录时出现。

每一页怎么用见 [docs/CONSOLE.md](docs/CONSOLE.md)。

## 中继

默认不打中继：客户端先尝试直连。跨网段直连失败时，在控制台「邮件与中继」里选一种模式：

- **off**：只打洞，失败就失败；
- **turn**：Cloudflare Realtime TURN，填 Key ID 与 Secret 即可；
- **vps**：自建 relay，填信令地址与转发地址。

配置保存后下一次请求即生效，不需要重新部署。申请 TURN、自建 relay 与排障见 [docs/RELAY-TURN.md](docs/RELAY-TURN.md)。

## 数据与安全

- 服务端只保存账号（口令哈希）、设备公钥与名字、最近上报的可拨地址、会话元数据与审计；**不保存画面、不保存文件内容、不解析 SDP 载荷**。
- 登录态是 HttpOnly Cookie，写操作额外校验 CSRF；TLS 由 Cloudflare 终止。
- TURN Secret、发信 Key 等机密可只在控制台填写，以 AES-256-GCM 加密存库，读接口永不回显。
- 限流覆盖登录、注册、重置密码、重发验证与创建会话，超限返回 `429` 与 `Retry-After`。

## 客户端

配套的桌面端与 Android 端是独立仓库 **Open_Remote**（仓库地址待发布后补上），通过 [docs/API.md](docs/API.md) 描述的接口对接。

## 开发

```bash
npm install
npm run dev             # 本地 Worker，端口 8799
npm run console:install && npm run dev:console   # 控制台热更新
npm test                # 服务端测试
npm run test:all        # 含控制台测试
```

## 许可

账号、信令、管理台及原有脚本采用 MIT，见 [LICENSE](LICENSE)。

独立中继组件 `relay/` 保留 **AGPL-3.0-or-later**，见 [relay/LICENSE](relay/LICENSE) 与 [relay/NOTICE](relay/NOTICE)。根目录 MIT 不覆盖该组件；许可核查与拆分记录见 [docs/RELAY-SPLIT-AUDIT.md](docs/RELAY-SPLIT-AUDIT.md)。
