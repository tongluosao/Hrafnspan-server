/**
 * Worker / Durable Object 的绑定与变量（与 wrangler.toml 一一对应）。
 */
export interface Env {
  DB: D1Database;
  AUTH: DurableObjectNamespace;
  /** 每台设备一个 DO：在线状态、离线通知收件箱、创建会话的限流计数。 */
  DEVICES: DurableObjectNamespace;
  /** 一次会合一个 DO：双端汇合、载荷转发、deadline 到点自毁。 */
  SESSIONS: DurableObjectNamespace;
  /** off | vps | turn —— 决定 GET /api/relay 下发哪种中继配置（见 src/api/relay.ts）。 */
  RELAY_MODE: string;
  /** vps 模式必填：部署者自建 relay 的地址（如 relay.example.com:9802），原样下发给客户端。 */
  RELAY_URL?: string;
  /** vps 模式必填：自建 relay 的媒体转发地址（如 203.0.113.7:9802），原样下发给客户端。 */
  RELAY_ADDR?: string;
  /** 可选（只认环境变量/[vars]）：vps 档 /healthz 的 TCP 探测，默认 off（公开端点，避免把监控变成压测）。 */
  RELAY_PROBE?: string;
  /** 可选（只认环境变量/[vars]）：探测超时毫秒，默认 1500，夹在 100..5000；非法值回落默认。 */
  RELAY_PROBE_TIMEOUT_MS?: string;
  /** turn 模式必填：Cloudflare Realtime TURN 的 Key ID（Dashboard → Realtime → TURN）。 */
  TURN_KEY_ID?: string;
  /** turn 模式必填：TURN Key Secret。只在 Worker 里换短期凭据，绝不下发、不回显、不写日志/D1。 */
  TURN_KEY_SECRET?: string;
  /** turn 模式可选：短期凭据 TTL（秒），默认 86400；同时参与进程内缓存键，避免换值后误用旧凭据。 */
  TURN_TTL_SECONDS?: string;
  /** on | off —— on 时公开注册；off 时按 INVITE_CODES 决定「凭码注册」还是「完全关闭」。 */
  ALLOW_REGISTRATION: string;
  /** 可选：邀请码开关，默认 on。ALLOW_REGISTRATION=off 时：on 可凭码注册；off 完全关闭（users 表为空仍允许首个账号）。 */
  INVITE_CODES?: string;
  /** 新账号注册是否需要邮箱验证码。默认 off，管理台可覆盖。 */
  REGISTRATION_EMAIL_VERIFICATION?: string;
  /** 可选：审计保留天数，默认 90，范围 1..3650；非法值回落默认。 */
  AUDIT_RETENTION_DAYS?: string;
  /** 可选：管理员邮箱白名单（逗号/分号/空白分隔，大小写不敏感），运维兜底。 */
  ADMIN_EMAILS?: string;
  /** 可选：邮件发信适配器。未设置 / 空串 / off 即关闭：密码重置接口仍返回 200，只是不发信、不落 token。 */
  EMAIL_PROVIDER?: string;
  /** EMAIL_PROVIDER=resend 时必填：发件人，形如 `Hrafnspan <no-reply@example.com>`。非机密。 */
  EMAIL_FROM?: string;
  /** EMAIL_PROVIDER=resend 时必填：Resend API Key。机密，只能 wrangler secret put，不要写进 wrangler.toml。 */
  RESEND_API_KEY?: string;
  /** 重置链接前缀（部署方自填，无默认值）；为空时不发信（接口仍 200），避免把用户引到别人的域名。 */
  RESET_BASE_URL?: string;
  /** 可选：运行时配置引导密钥（≥16 字符）。管理台保存机密时用它派生 AES-GCM 密钥，库里只存密文；缺失时机密保存被拒（kek_missing）。 */
  CONFIG_KEK?: string;

  /** 可选：每日 D1 备份的 R2 桶。没绑定就跳过备份并记日志。桶必须私有：快照含密码哈希、会话 CSRF、token 哈希与 settings 密文。 */
  BACKUP_BUCKET?: R2Bucket;
  /** 可选：告警收件人（逗号/分号/空白分隔）；不配置时发往 role='admin' 的账号，都没有则只记审计。 */
  ALERT_EMAIL?: string;

  // 认证限流：计数落 D1（migrations/0011），下面全是可选覆盖；不配置用 src/lib/ratelimit.ts 的默认值。
  LOGIN_MAX_PER_WINDOW?: string;
  /** 登录：同一来源 IP 每个窗口允许的尝试次数，默认 100（不因成功登录清零）。 */
  LOGIN_IP_MAX_PER_WINDOW?: string;
  /** 注册：同一来源 IP 每个窗口允许的注册请求次数，默认 5。 */
  REGISTER_MAX_PER_WINDOW?: string;
  /** 重置密码：同一 (邮箱, IP) 每个窗口允许的申请次数，默认 3。 */
  RESET_MAX_PER_WINDOW?: string;
  /** 重发验证邮件：同一账号每个窗口允许的次数，默认 3。 */
  RESEND_VERIFY_MAX_PER_WINDOW?: string;
  /** 登录窗口长度（秒），默认 900；对应 LOGIN_MAX_PER_WINDOW。 */
  LOGIN_WINDOW_SECONDS?: string;
  /** 登录纯 IP 窗口长度（秒），默认 900；对应 LOGIN_IP_MAX_PER_WINDOW。 */
  LOGIN_IP_WINDOW_SECONDS?: string;
  /** 注册窗口长度（秒），默认 3600；对应 REGISTER_MAX_PER_WINDOW。 */
  REGISTER_WINDOW_SECONDS?: string;
  /** 重置密码窗口长度（秒），默认 900；对应 RESET_MAX_PER_WINDOW。 */
  RESET_WINDOW_SECONDS?: string;
  /** 重发验证邮件窗口长度（秒），默认 900；对应 RESEND_VERIFY_MAX_PER_WINDOW。 */
  RESEND_VERIFY_WINDOW_SECONDS?: string;

  // presence 查询限流：可选覆盖，不配置时用 30 次 / 60s；非法值回落默认。
  PRESENCE_LOOKUP_MAX_PER_WINDOW?: string;
  /** presence：查询窗口长度（秒），默认 60。 */
  PRESENCE_LOOKUP_WINDOW_SECONDS?: string;
  /** Address reports: shared source IP, default 120 requests per minute. */
  PRESENCE_REPORT_MAX_PER_WINDOW?: string;
  PRESENCE_REPORT_WINDOW_SECONDS?: string;
}
