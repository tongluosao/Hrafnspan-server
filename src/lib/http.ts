/**
 * 极简 HTTP 工具：JSON 响应、错误码、Cookie 读写。
 * 所有响应都带 cache-control: no-store（认证接口不该被缓存）。
 */

export const SESSION_COOKIE = 'orm_session';
export const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;

export function json(data: unknown, status: number = 200, extraHeaders?: HeadersInit): Response {
  const headers = new Headers(extraHeaders);
  headers.set('content-type', 'application/json; charset=utf-8');
  if (!headers.has('cache-control')) headers.set('cache-control', 'no-store');
  return new Response(JSON.stringify(data), { status, headers });
}

/** 机器可读的 error code 配一句人话；客户端只应分支 error，message 仅用于展示/日志。 */
const ERROR_MESSAGES: Record<string, string> = {
  method_not_allowed: '请求方法不被允许',
  not_found: '资源不存在',
  unknown_operation: '未知操作',
  invalid_body: '请求体不是合法的 JSON 对象或缺少必填字段',
  email_required: '缺少邮箱',
  email_taken: '邮箱已注册',
  password_too_short: '密码至少 8 位',
  password_too_long: '密码过长（最多 512 位）',
  invalid_reset_token: '重置链接无效或已过期',
  email_verification_invalid: '验证链接无效或已过期',
  invalid_credentials: '邮箱或密码错误',
  invalid_recovery_code: '恢复码无效或已使用',
  totp_required: '该账号已启用两步验证，需要 totp 验证码',
  totp_invalid: 'TOTP 验证码不正确',
  totp_not_enabled: '该账号未启用两步验证',
  totp_already_enabled: '该账号已启用两步验证',
  totp_not_initialized: '尚未生成 TOTP 密钥，请先调用 /api/auth/totp/enable',
  registration_closed: '注册已关闭',
  registration_email_code_required: '请先获取并输入邮箱验证码',
  registration_email_code_invalid: '邮箱验证码不正确、已失效或尝试次数已用完',
  registration_email_code_cooldown: '验证码刚刚发送，请稍后再试',
  registration_email_verification_disabled: '当前注册无需邮箱验证码',
  registration_email_verification_unconfigured: '请先配置发信方式、发件人和邮件密钥，再开启注册邮箱验证',
  registration_email_delivery_failed: '暂时无法发送注册验证码，请稍后重试或联系管理员',
  admin_required: '需要管理员账号才能执行该操作',
  invite_invalid: '邀请码无效',
  invite_used: '邀请码已被使用',
  invite_expired: '邀请码已过期',
  invite_not_found: '邀请码不存在或已被撤销',
  invalid_expiry: '有效期必须是 60 秒到 30 天之间的整数秒',
  invalid_email_filter: '邮箱过滤串不合法（最多 100 个字符）',
  unauthorized: '未登录或会话无效',
  session_expired: '登录会话已过期',
  csrf_invalid: 'CSRF 令牌缺失或不匹配',
  device_not_found: '设备不存在或不属于当前账号',
  device_exists: '该公钥已注册过',
  device_revoked: '设备已吊销',
  device_already_revoked: '设备已经吊销过了',
  device_required: '缺少设备标识',
  invalid_name: '设备名不合法（1..64 个字符）',
  invalid_pubkey: '公钥必须是 32 字节 ed25519 公钥的 base64',
  invalid_candidates: '候选地址列表不合法（1..32 条，每条 1..256 字符）',
  invalid_offer: 'offer 载荷不合法（必须是 base64）',
  invalid_answer: 'answer 载荷不合法（必须是 base64）',
  payload_too_large: '载荷超过 4 KiB 上限',
  invalid_ttl: 'ttlSeconds 必须是 1..300 的整数',
  same_device: '发起设备与目标设备不能是同一台',
  session_not_found: '会话不存在或无权访问',
  session_exists: '会话已存在',
  session_closed: '会话已关闭',
  session_timeout: '会话已超过 deadline',
  answer_already_set: '该会话已有一份不同的 answer',
  not_target: '只有目标设备可以应答',
  rate_limited: '创建会话过于频繁，请稍后再试',
  upgrade_required: '该端点需要 WebSocket 升级请求',
  relay_misconfigured: '中继配置不完整或 RELAY_MODE 无法识别',
  invalid_relay_endpoint: '中继地址必须是 host:port（不要带 scheme/路径，端口 1..65535）',
  turn_error: '生成 TURN 临时凭据失败',
  invalid_relay_name: '中继名称不合法（1..64 个字符）',
  invalid_relay_priority: '中继优先级必须是 -1000..1000 的整数',
  invalid_relay_region: '中继区域不合法（最多 32 个字符）',
  invalid_relay_token: '中继 token 长度必须是 16..512 个字符',
  invalid_visibility: '可见范围只能是 global 或 users',
  invalid_grants: '授权列表不合法（最多 100 个邮箱）',
  unknown_user: '授权用户不存在',
  relay_limit_reached: '每个账号最多只能添加 10 个自建中继',
  relay_not_found: '中继不存在',
  relay_forbidden: '只有中继所有者或管理员可以修改',
  kek_missing: '未配置 CONFIG_KEK，无法安全保存中继 token',
  internal_error: '服务器内部错误',
  // presence：匿名、设备密钥签名的上报与查询。
  // 401 只有这一个 code：ts 过期 / 签名错 / nonce 重放 对外不可区分。
  presence_auth_invalid: 'presence 请求签名缺失或无效',
  presence_id_conflict: '该 device_id 已登记另一把公钥，请换服务器或联系管理员',
  presence_rate_limited: 'presence 查询过于频繁，请稍后再试',
  invalid_allow: 'allow 列表不合法（最多 32 条，每条需含 32 hex 的 id 与 32 字节 ed25519 公钥）',
  invalid_endpoints: '端点列表不合法（1..8 条 ip:port，不允许回环/未指定地址）',
  invalid_target: 'target 必须是 32 hex 的 device_id',
};

export function errorJson(
  status: number,
  code: string,
  extra: Record<string, unknown> = {},
  message: string = ERROR_MESSAGES[code] ?? code,
  extraHeaders?: HeadersInit,
): Response {
  // 429 需要 Retry-After 响应头（RFC 9110）：客户端/反代不用解析正文也能退避。
  return json({ ok: false, error: code, message, ...extra }, status, extraHeaders);
}

export async function readJsonObject(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const data: unknown = await request.json();
    if (typeof data !== 'object' || data === null || Array.isArray(data)) return null;
    return data as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * 来源 IP：生产环境由 Cloudflare 覆盖 CF-Connecting-IP（客户端伪造无效）；
 * 本地 wrangler dev / 反代场景回落到 X-Forwarded-For / X-Real-IP。仅用于限流与告警。
 */
export function clientIp(request: Request): string {
  const direct = request.headers.get('cf-connecting-ip')?.trim();
  if (direct) return direct.slice(0, 64);
  const forwarded = request.headers.get('x-forwarded-for');
  if (forwarded) {
    const first = forwarded.split(',')[0]?.trim();
    if (first) return first.slice(0, 64);
  }
  const real = request.headers.get('x-real-ip')?.trim();
  if (real) return real.slice(0, 64);
  return 'unknown';
}

export function parseCookie(header: string | null, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    if (part.slice(0, index).trim() !== name) continue;
    return part.slice(index + 1).trim();
  }
  return null;
}

/** 会话 Cookie：HttpOnly + Secure + SameSite=Lax。 */
export function sessionCookie(token: string, maxAgeSeconds: number = SESSION_TTL_SECONDS): string {
  return `${SESSION_COOKIE}=${token}; Path=/; Max-Age=${maxAgeSeconds}; HttpOnly; Secure; SameSite=Lax`;
}

export function clearSessionCookie(): string {
  return `${SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;
}
