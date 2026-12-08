/** 服务端错误码 → 控制台中文文案。文案以客户端为准，码本身是契约。 */
const ERROR_MESSAGES: Record<string, string> = {
  // 通用
  network_error: '连不上服务端，请检查网络或服务是否已启动',
  bad_response: '服务端返回了无法解析的响应',
  internal_error: '服务器内部错误，请稍后重试',
  not_found: '资源不存在',
  method_not_allowed: '请求方法不被允许',
  unknown_operation: '未知操作',
  invalid_body: '请求体不合法或缺少必填字段',

  // 账号
  email_required: '请输入邮箱',
  email_taken: '该邮箱已注册',
  invalid_credentials: '邮箱或密码错误',
  invalid_recovery_code: '恢复码无效或已使用',
  password_too_short: '密码至少 8 位',
  password_too_long: '密码过长（最多 512 位）',
  // 重置链接的过期/已用/不存在统一同一个码：服务端故意不区分，避免被枚举。
  invalid_reset_token: '重置链接无效或已过期，请重新申请',
  // 同上：验证链接的过期/已用/不存在统一一个码，服务端故意不区分。
  email_verification_invalid: '验证链接无效或已过期，请登录后在「账号安全」页重新发送',
  registration_closed: '注册已关闭，请使用已有账号登录，或向管理员索取邀请码',
  registration_email_code_required: '请先获取邮箱验证码',
  registration_email_code_invalid: '验证码不正确或已失效。请核对，或重新发送。',
  registration_email_code_cooldown: '刚刚已申请验证码，请稍后重试',
  registration_email_verification_disabled: '当前注册无需邮箱验证码',
  registration_email_verification_unconfigured: '请先配置发信方式、发件人和 Resend API Key，再开启注册邮箱验证',
  registration_email_delivery_failed: '暂时无法发送验证码，请稍后重试或联系管理员',
  invalid_name: '设备名不合法（1..64 个字符）',
  invalid_pubkey: '公钥必须是 32 字节 ed25519 公钥的 base64',

  // 会话与 CSRF
  unauthorized: '未登录或会话已失效，请重新登录',
  session_expired: '登录已过期，请重新登录',
  csrf_invalid: 'CSRF 令牌缺失或不匹配，请重新登录',

  // 两步验证
  totp_required: '该账号已启用两步验证，请输入动态验证码',
  totp_invalid: '验证码不正确（注意 30 秒有效期与设备时间）',
  totp_not_enabled: '该账号还没有启用两步验证',
  totp_already_enabled: '该账号已启用两步验证',
  totp_not_initialized: '还没有生成密钥，请先点「开始启用」',

  // 邀请码与管理动作
  admin_required: '需要管理员账号才能执行该操作',
  invite_invalid: '邀请码无效，请确认后重新输入',
  invite_used: '这张邀请码已经被使用过了',
  invite_expired: '邀请码已过期，请向管理员重新索取',
  invite_not_found: '邀请码不存在或已被撤销',
  invalid_expiry: '有效期必须是 60 秒到 30 天之间的整数秒',

  // 运行时配置
  invalid_values: '提交的配置不是合法对象',
  unknown_key: '不认识的配置项名',
  invalid_value: '配置值必须是字符串或 null',
  kek_missing: '服务端没有配置 CONFIG_KEK，需要部署者用 wrangler secret put 配一次才能保存机密',
  db_failed: '配置读写失败，请稍后重试',
  invalid_email: '收件地址不合法',

  // 设备
  device_not_found: '设备不存在或不属于当前账号',
  device_exists: '该公钥已注册过',
  device_revoked: '设备已吊销',
  device_already_revoked: '设备已经吊销过了',

  // 中继
  relay_misconfigured: '服务端的中继配置不完整（变量缺失或 RELAY_MODE 无法识别），请检查部署变量',
  invalid_relay_endpoint: '中继地址必须是 host:port（不要带 scheme/路径，端口 1..65535；IPv6 用 [addr]:port）',
  turn_error: '生成 TURN 临时凭据失败：上游服务异常，请稍后重试',

  // 限流
  rate_limited: '操作过于频繁，请稍后再试',
};

/** 未知码返回 fallback（通常是服务端 message），再没有就回显码本身，方便排障。 */
export function errorMessage(code: string | null | undefined, fallback?: string | null): string {
  if (code && ERROR_MESSAGES[code]) return ERROR_MESSAGES[code];
  if (fallback) return fallback;
  if (code) return `未知错误（${code}）`;
  return '未知错误';
}

/** 供测试与页面复用：列出所有已映射的错误码。 */
export function knownErrorCodes(): string[] {
  return Object.keys(ERROR_MESSAGES);
}
