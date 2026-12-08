/**
 * AuthDO：账号相关十个操作。所有密码哈希都在这里算（Worker 免费档 10ms CPU 不够，DO 的 30s 够）。
 * 路由（Worker 用内部 header 转发，外部拿不到这些 header）：
 *   POST /register | /register/email-code | /login | /recovery          匿名
 *   POST /password/request | /password/reset | /verify-email           匿名
 *   POST /resend-verification | /logout | /totp/enable | /totp/verify  需会话
 */
import type { Env } from './env';
import { PBKDF2_ITERATIONS, pbkdf2Hash, randomHex, sha256Hex, timingSafeEqual } from './lib/crypto';
import { emailConfigured, emailProvider, sendMail } from './lib/email';
import { ALLOW_REGISTRATION, getSetting, setSetting } from './lib/settings';
import { SESSION_TTL_SECONDS, errorJson, json, readJsonObject } from './lib/http';
import { hashInviteCode, normalizeInviteCode } from './lib/invite';
import { consumeRecoveryCode, generateRecoveryCodes, hashRecoveryCodes } from './lib/recovery';
import { registrationConfig } from './lib/registration';
import { consumeRegistrationEmailCode, expireRegistrationEmailCode, sendRegistrationEmailCode } from './lib/registration-email-code';
import { generateTotpSecret, verifyTotp } from './lib/totp';
import { validatePasswordStrength } from './lib/validate';

interface UserRow {
  id: string;
  email: string;
  password_hash: string;
  salt: string;
  iterations: number;
  totp_secret: string | null;
  totp_enabled: number;
  recovery_codes_hash: string | null;
  created_at: number;
  role: string | null;
  /** 0012：0/1；未验证账号照常登录，只在响应里暴露状态。 */
  email_verified: number;
  email_verified_at: number | null;
}

interface InviteRow {
  id: string;
  expires_at: number;
  used_at: number | null;
}

interface SessionToken {
  token: string;
  csrf: string;
  expiresAt: number;
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_EMAIL_LENGTH = 254;
/** 重置链接 30 分钟有效；同一邮箱 60 秒内最多一封（冷却看 D1 里最近一条 created_at）。 */
export const PASSWORD_RESET_TTL_MS = 30 * 60 * 1000;
export const PASSWORD_RESET_COOLDOWN_MS = 60 * 1000;
/** 邮箱验证链接 24 小时有效；一次性（used_at 非空即拒绝）。 */
export const EMAIL_VERIFICATION_TTL_MS = 24 * 60 * 60 * 1000;
/** 重置链接前缀没有内置默认值：这是部署方自己的控制台地址。未配置时宁可不发信（接口仍 200）。 */
/** 邮箱不存在时也跑一次 PBKDF2，避免用响应时间枚举账号。 */
const DUMMY_SALT = '9f2a6c1e4b7d8035a1c2e3f405162738';
const ISSUER = 'Hrafnspan';

/** 密码/恢复码连续失败阈值：同一邮箱 60 秒内 5 次失败后直接 429；AuthDO 的 key 是邮箱哈希，按账号隔离。 */
export const LOGIN_MAX_FAILURES = 5;
export const LOGIN_FAILURE_WINDOW_MS = 60_000;
const FAILURE_KEY = 'auth_failures';

interface FailureState {
  windowStart: number;
  failures: number;
}

/** 发验证邮件的结果；base_url_missing = 部署方没配控制台地址，宁可不发信。 */
export type VerificationMailResult =
  | { sent: true }
  | { sent: false; reason: 'disabled' | 'not_configured' | 'base_url_missing' | 'error' };

export class AuthDO {
  constructor(
    private readonly state: DurableObjectState,
    private readonly env: Env,
  ) {}

  async fetch(request: Request): Promise<Response> {
    const op = new URL(request.url).pathname;
    const userId = request.headers.get('x-orm-user');
    const sessionId = request.headers.get('x-orm-session');
    const startedAt = Date.now();
    let response: Response;
    try {
      switch (op) {
        case '/register':
          response = await this.register(request);
          break;
        case '/register/email-code':
          response = await this.registrationEmailCode(request);
          break;
        case '/login':
          response = await this.login(request);
          break;
        case '/recovery':
          response = await this.recovery(request);
          break;
        case '/password/request':
          response = await this.passwordRequest(request);
          break;
        case '/password/reset':
          response = await this.passwordReset(request);
          break;
        case '/verify-email':
          response = await this.verifyEmail(request);
          break;
        case '/resend-verification':
          response = await this.resendVerification(userId);
          break;
        case '/logout':
          response = await this.logout(userId, sessionId);
          break;
        case '/totp/enable':
          response = await this.totpEnable(userId);
          break;
        case '/totp/verify':
          response = await this.totpVerify(userId, request);
          break;
        case '/totp/disable':
          response = await this.totpDisable(userId, request);
          break;
        default:
          response = errorJson(404, 'unknown_operation');
      }
    } catch (error) {
      console.error(
        JSON.stringify({
          evt: 'auth.error',
          op,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
      response = errorJson(500, 'internal_error');
    }
    console.log(JSON.stringify({ evt: 'auth.op', op, status: response.status, ms: Date.now() - startedAt }));
    return response;
  }

  async alarm(): Promise<void> {
    await expireRegistrationEmailCode(this.state.storage);
  }


  private async registrationEmailCode(request: Request): Promise<Response> {
    const body = await readJsonObject(request);
    if (!body) return errorJson(400, 'invalid_body');
    const config = await registrationConfig(this.env);
    if (config.registration === 'closed') return errorJson(403, 'registration_closed');
    if (!config.emailVerificationRequired) return errorJson(409, 'registration_email_verification_disabled');

    const email = normalizeEmail(body.email);
    const invalid = validateEmail(email);
    if (invalid) return errorJson(400, invalid);
    if (await this.findByEmail(email)) return errorJson(409, 'email_taken');
    const invite = await this.registrationInvite(config.registration === 'invite', normalizeInviteCode(body.inviteCode));
    if (invite instanceof Response) return invite;
    return sendRegistrationEmailCode(this.state.storage, this.env, email, invite);
  }

  private async register(request: Request): Promise<Response> {
    const body = await readJsonObject(request);
    if (!body) return errorJson(400, 'invalid_body');

    // 注册可用性只有四种：bootstrap（users 为空，首个账号直接放行并成为管理员）、open、
    // invite（凭一次性码）、closed（全关，带码也不收）。判定规则与 GET /api/auth/config 完全一致。
    const { registration: mode, emailVerificationRequired } = await registrationConfig(this.env);
    if (mode === 'closed') return errorJson(403, 'registration_closed');
    const inviteCode = normalizeInviteCode(body.inviteCode);
    const inviteRequired = mode === 'invite';
    if (inviteRequired && !inviteCode) return errorJson(403, 'registration_closed');

    const email = normalizeEmail(body.email);
    const password = typeof body.password === 'string' ? body.password : '';
    const invalid = validateCredentials(email, password);
    if (invalid) return errorJson(400, invalid);

    const existing = await this.env.DB.prepare('SELECT id FROM users WHERE email = ?').bind(email).first<{ id: string }>();
    if (existing) return errorJson(409, 'email_taken');

    // 邀请码先查后占：真正占用放在密码算完之后，避免密码太短的请求烧掉一个码。
    const inviteId = await this.registrationInvite(inviteRequired, inviteCode);
    if (inviteId instanceof Response) return inviteId;

    // 首个管理员必须能进入控制台配置邮件。其余注册以服务端当前开关为准。
    const emailVerified = mode !== 'bootstrap' &&
      (emailVerificationRequired || body.emailChallengeId !== undefined || body.emailCode !== undefined);
    if (emailVerified) {
      if (!body.emailChallengeId || !body.emailCode) return errorJson(400, 'registration_email_code_required');
      if (!(await consumeRegistrationEmailCode(this.state.storage, body.emailChallengeId, body.emailCode, inviteId))) {
        return errorJson(400, 'registration_email_code_invalid');
      }
    }

    const salt = randomHex(16);
    const passwordHash = await pbkdf2Hash(password, salt, PBKDF2_ITERATIONS);
    const userId = crypto.randomUUID();
    const role = mode === 'bootstrap' ? 'admin' : 'user';

    // 原子占用：并发用同一个码时只有一个 UPDATE 能成功（条件是 used_by IS NULL 且未过期）。
    if (inviteId && !(await this.claimInvite(inviteId, userId))) {
      return errorJson(409, 'invite_used');
    }

    // bootstrap 用「只有 users 为空才插入」的原子语句抢首个账号；并发输的那个重走普通注册。
    if (mode === 'bootstrap') {
      const inserted = await this.env.DB.prepare(
        `INSERT INTO users (id, email, password_hash, salt, iterations, totp_secret, totp_enabled, recovery_codes_hash, created_at, role)
         SELECT ?, ?, ?, ?, ?, NULL, 0, NULL, ?, 'admin'
         WHERE NOT EXISTS (SELECT 1 FROM users)`,
      )
        .bind(userId, email, passwordHash, salt, PBKDF2_ITERATIONS, Date.now())
        .run();
      if ((inserted.meta.changes ?? 0) > 0) {
        await this.audit(userId, 'register_bootstrap');
        // 首个管理员落地后立刻把公开注册关掉：写运行时配置（库值优先于环境变量），
        // 之后即使把 wrangler.toml 的 ALLOW_REGISTRATION 改成 on 也不会重新打开，只有控制台能开。
        // 显式设 ALLOW_REGISTRATION=on 的部署视为「我要开放注册」，不自动关。
        // 写失败不阻断注册，但会打日志；管理员之后仍可在控制台手动关闭。
        if (this.env.ALLOW_REGISTRATION !== 'on') {
          try {
            await setSetting(this.env, ALLOW_REGISTRATION, 'off', userId);
          } catch (error) {
            console.error(
              JSON.stringify({
                evt: 'registration.autoclose_failed',
                error: error instanceof Error ? error.message : String(error),
              }),
            );
          }
        }
        // 首个管理员同样要验证邮箱；发信失败不影响注册结果（verification.sent=false）。
        const verification = await this.issueVerification(userId, email, 'email_verification_requested');
        return json({ ok: true, user: { id: userId, email, role: 'admin', emailVerified: false }, verification }, 201);
      }
      return this.register(
        new Request(request.url, { method: 'POST', headers: request.headers, body: JSON.stringify(body) }),
      );
    }

    const createdAt = Date.now();
    try {
      await this.env.DB.prepare(
        `INSERT INTO users (
           id, email, password_hash, salt, iterations, totp_secret, totp_enabled, recovery_codes_hash,
           created_at, role, email_verified, email_verified_at
         ) VALUES (?, ?, ?, ?, ?, NULL, 0, NULL, ?, ?, ?, ?)`,
      )
        .bind(userId, email, passwordHash, salt, PBKDF2_ITERATIONS, createdAt, role, emailVerified ? 1 : 0, emailVerified ? createdAt : null)
        .run();
    } catch (error) {
      if (inviteId) await this.releaseInvite(inviteId, userId);
      // 并发注册时靠 email 上的 UNIQUE 兜底。
      if (String(error).toLowerCase().includes('unique')) {
        return errorJson(409, 'email_taken');
      }
      throw error;
    }
    await this.audit(userId, inviteId ? 'register_invite' : 'register');
    if (emailVerified) {
      await this.audit(userId, 'email_verified');
      return json({ ok: true, user: { id: userId, email, role, emailVerified: true } }, 201);
    }
    // 未要求注册验证码时，继续提供可选的注册后验证链接。
    const verification = await this.issueVerification(userId, email, 'email_verification_requested');
    return json({ ok: true, user: { id: userId, email, role, emailVerified: false }, verification }, 201);
  }

  private async registrationInvite(required: boolean, code: string): Promise<string | null | Response> {
    if (!required) return null;
    if (!code) return errorJson(403, 'registration_closed');
    const invite = await this.findInvite(await hashInviteCode(code));
    if (!invite) return errorJson(403, 'invite_invalid');
    if (invite.used_at !== null) return errorJson(409, 'invite_used');
    if (invite.expires_at <= Date.now()) return errorJson(403, 'invite_expired');
    return invite.id;
  }

  private async findInvite(codeHash: string): Promise<InviteRow | null> {
    return this.env.DB.prepare('SELECT id, expires_at, used_at FROM invite_codes WHERE code_hash = ?')
      .bind(codeHash)
      .first<InviteRow>();
  }

  private async claimInvite(inviteId: string, userId: string): Promise<boolean> {
    const now = Date.now();
    const result = await this.env.DB.prepare(
      'UPDATE invite_codes SET used_by = ?, used_at = ? WHERE id = ? AND used_by IS NULL AND expires_at > ?',
    )
      .bind(userId, now, inviteId, now)
      .run();
    return (result.meta.changes ?? 0) > 0;
  }

  private async releaseInvite(inviteId: string, userId: string): Promise<void> {
    await this.env.DB.prepare('UPDATE invite_codes SET used_by = NULL, used_at = NULL WHERE id = ? AND used_by = ?')
      .bind(inviteId, userId)
      .run();
  }


  private async login(request: Request): Promise<Response> {
    const body = await readJsonObject(request);
    if (!body) return errorJson(400, 'invalid_body');
    const email = normalizeEmail(body.email);
    const password = typeof body.password === 'string' ? body.password : '';
    const code = readCode(body);
    if (!email || !password) return errorJson(400, 'invalid_body');

    // 先查限流再查账号：被锁后连 PBKDF2 都不跑，响应时间不泄露账号是否存在。
    const throttled = await this.throttled();
    if (throttled) return throttled;

    const user = await this.findByEmail(email);
    if (!user) {
      await pbkdf2Hash(password, DUMMY_SALT, PBKDF2_ITERATIONS);
      await this.recordAuthFailure();
      return errorJson(401, 'invalid_credentials');
    }
    const candidate = await pbkdf2Hash(password, user.salt, user.iterations || PBKDF2_ITERATIONS);
    if (!timingSafeEqual(candidate, user.password_hash)) {
      await this.recordAuthFailure();
      await this.audit(user.id, 'login_failed');
      return errorJson(401, 'invalid_credentials');
    }
    if (user.totp_enabled === 1) {
      // 密码已经对了：缺码只是流程没走完，不能算进暴力破解计数，否则客户端漏传一次就锁账号。
      if (!code) return errorJson(401, 'totp_required');
      const totpOk = await verifyTotp(user.totp_secret ?? '', code);
      if (!totpOk) {
        await this.recordAuthFailure();
        await this.audit(user.id, 'login_totp_failed');
        return errorJson(401, 'totp_invalid');
      }
    }
    await this.clearAuthFailures();
    const session = await this.createSession(user.id);
    await this.audit(user.id, user.totp_enabled === 1 ? 'login_totp' : 'login');
    // 未验证邮箱不阻断登录：老账号不会被新策略锁在门外，三端按 emailVerified:false 自行提示。
    return json({
      ok: true,
      session,
      user: { id: user.id, email: user.email, role: user.role ?? 'user', emailVerified: user.email_verified === 1 },
    });
  }


  private async recovery(request: Request): Promise<Response> {
    const body = await readJsonObject(request);
    if (!body) return errorJson(400, 'invalid_body');
    const email = normalizeEmail(body.email);
    const password = typeof body.password === 'string' ? body.password : '';
    const code = typeof body.code === 'string' ? body.code : typeof body.recoveryCode === 'string' ? body.recoveryCode : '';
    if (!email || !password || !code) return errorJson(400, 'invalid_body');

    // 恢复码与密码走同一把锁：这两条路径都能用密码换会话，单独留一个口子等于没限流。
    const throttled = await this.throttled();
    if (throttled) return throttled;

    const user = await this.findByEmail(email);
    if (!user) {
      await pbkdf2Hash(password, DUMMY_SALT, PBKDF2_ITERATIONS);
      await this.recordAuthFailure();
      return errorJson(401, 'invalid_credentials');
    }
    const candidate = await pbkdf2Hash(password, user.salt, user.iterations || PBKDF2_ITERATIONS);
    if (!timingSafeEqual(candidate, user.password_hash)) {
      await this.recordAuthFailure();
      await this.audit(user.id, 'login_failed');
      return errorJson(401, 'invalid_credentials');
    }
    if (user.totp_enabled !== 1) return errorJson(400, 'totp_not_enabled');

    const result = await consumeRecoveryCode(parseJsonArray(user.recovery_codes_hash), code);
    if (!result.ok) {
      await this.recordAuthFailure();
      await this.audit(user.id, 'recovery_failed');
      return errorJson(401, 'invalid_recovery_code');
    }
    await this.clearAuthFailures();
    await this.env.DB.prepare('UPDATE users SET recovery_codes_hash = ? WHERE id = ?')
      .bind(JSON.stringify(result.remaining), user.id)
      .run();
    const session = await this.createSession(user.id);
    await this.audit(user.id, 'recovery_login');
    return json({
      ok: true,
      session,
      remainingRecoveryCodes: result.remaining.length,
      user: { id: user.id, email: user.email, role: user.role ?? 'user', emailVerified: user.email_verified === 1 },
    });
  }


  /** 申请重置：对外永远 200，不暴露邮箱是否存在。只有「用户存在 + 发信已配置 + 不在 60 秒冷却」才发信。 */
  private async passwordRequest(request: Request): Promise<Response> {
    try {
      return await this.runPasswordRequest(request);
    } catch (error) {
            // 「永远 200」的兜底：D1 不可用、迁移没跑、审计失败都不能变成 5xx，否则又成枚举探针。
      console.error(
        JSON.stringify({ evt: 'password_reset.request_failed', error: error instanceof Error ? error.message : String(error) }),
      );
      return json({ ok: true });
    }
  }

  private async runPasswordRequest(request: Request): Promise<Response> {
    // Worker 已挡掉缺邮箱的请求；这里再判一次形状，无论如何都回 200。
    const body = await readJsonObject(request);
    const email = normalizeEmail(body?.email);
    if (!email || email.length > MAX_EMAIL_LENGTH || !EMAIL_PATTERN.test(email)) {
      console.log(JSON.stringify({ evt: 'password_reset.request_ignored', reason: 'invalid_email' }));
      return json({ ok: true });
    }

    const user = await this.findByEmail(email);
    if (!user) {
      console.log(JSON.stringify({ evt: 'password_reset.request_ignored', reason: 'unknown_email' }));
      return json({ ok: true });
    }
    if (!(await emailConfigured(this.env))) {
      // 未配置发信：不生成 token，否则表里会堆满永远发不出去的链接。
      console.log(JSON.stringify({ evt: 'password_reset.email_disabled', userId: user.id }));
      return json({ ok: true });
    }

    const now = Date.now();
    const last = await this.env.DB.prepare(
      'SELECT created_at FROM password_resets WHERE user_id = ? ORDER BY created_at DESC LIMIT 1',
    )
      .bind(user.id)
      .first<{ created_at: number }>();
    // 冷却用「最近一条」而不是只统计未使用：否则用户点完邮件、再点一次「发送」就能绕过。
    if (last && now - last.created_at < PASSWORD_RESET_COOLDOWN_MS) {
      console.log(JSON.stringify({ evt: 'password_reset.throttled', userId: user.id }));
      return json({ ok: true });
    }

    const token = randomHex(32);
    // 链接前缀由部署方自己配（不写死域名）；没配就当成"不能发信"，不落 token、不审计。
    const html = await resetMailHtml(this.env, token);
    if (!html) {
      console.log(JSON.stringify({ evt: 'password_reset.base_url_missing', userId: user.id }));
      return json({ ok: true });
    }
    const tokenHash = await sha256Hex(token);
    await this.env.DB.prepare(
      `INSERT INTO password_resets (id, user_id, token_hash, created_at, expires_at, used_at)
       VALUES (?, ?, ?, ?, ?, NULL)`,
    )
      .bind(crypto.randomUUID(), user.id, tokenHash, now, now + PASSWORD_RESET_TTL_MS)
      .run();
    // 审计只记 user_id，不记 token：明文 token 只存在于这封邮件里。
    await this.audit(user.id, 'password_reset_requested');

    const result = await sendMail(this.env, {
      to: user.email,
      subject: 'Hrafnspan 密码重置',
      html,
    });
    if (!result.sent) {
      console.error(
        JSON.stringify({ evt: 'password_reset.mail_not_sent', userId: user.id, reason: result.reason }),
      );
    }
    return json({ ok: true });
  }

  /**
   * 凭 token 重置密码。
   * - 失败一律 400 invalid_reset_token（不存在/过期/已用不区分），防枚举 token 状态；
   * - 抢用是带条件的 UPDATE，并发同一 token 只有一次成功；
   * - 成功后同一 D1 batch 里改密码并删光该用户会话，强制所有设备重新登录。
   */
  private async passwordReset(request: Request): Promise<Response> {
    const body = await readJsonObject(request);
    if (!body) return errorJson(400, 'invalid_body');

    const invalidPassword = validatePasswordStrength(body.password);
    if (invalidPassword) return errorJson(400, invalidPassword);

    const token = typeof body.token === 'string' ? body.token.trim().toLowerCase() : '';
    // 服务端只发 32 字节随机数的 hex（64 字符）；长度不对直接当伪造，省一次哈希与查询。
    if (token.length !== 64 || !/^[0-9a-f]{64}$/.test(token)) return errorJson(400, 'invalid_reset_token');

    const tokenHash = await sha256Hex(token);
    const row = await this.env.DB.prepare('SELECT id, user_id FROM password_resets WHERE token_hash = ?')
      .bind(tokenHash)
      .first<{ id: string; user_id: string }>();
    if (!row) return errorJson(400, 'invalid_reset_token');

    const now = Date.now();
    const claimed = await this.env.DB.prepare(
      'UPDATE password_resets SET used_at = ? WHERE id = ? AND used_at IS NULL AND expires_at > ?',
    )
      .bind(now, row.id, now)
      .run();
    if ((claimed.meta.changes ?? 0) === 0) return errorJson(400, 'invalid_reset_token');

    const password = body.password as string;
    const salt = randomHex(16);
    const passwordHash = await pbkdf2Hash(password, salt, PBKDF2_ITERATIONS);
    await this.env.DB.batch([
      this.env.DB.prepare('UPDATE users SET password_hash = ?, salt = ?, iterations = ? WHERE id = ?').bind(
        passwordHash,
        salt,
        PBKDF2_ITERATIONS,
        row.user_id,
      ),
      this.env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(row.user_id),
    ]);
    await this.audit(row.user_id, 'password_reset_done');
    return json({ ok: true });
  }


  /**
   * 凭邮件里的 token 验证邮箱。一次性、24 小时有效。
   * - 失败一律 400 email_verification_invalid（不区分不存在/过期/已用）；
   * - 抢用是带条件的 UPDATE，并发同一 token 只有一次成功；
   * - 成功后同一 D1 batch 置 email_verified 并作废该用户其余未用 token。
   */
  private async verifyEmail(request: Request): Promise<Response> {
    const body = await readJsonObject(request);
    if (!body) return errorJson(400, 'invalid_body');

    const token = typeof body.token === 'string' ? body.token.trim().toLowerCase() : '';
    // 服务端只发 32 字节随机数的 hex（64 字符）；长度不对直接当伪造，省一次哈希与查询。
    if (token.length !== 64 || !/^[0-9a-f]{64}$/.test(token)) return errorJson(400, 'email_verification_invalid');

    const tokenHash = await sha256Hex(token);
    const row = await this.env.DB.prepare('SELECT id, user_id FROM email_verifications WHERE token_hash = ?')
      .bind(tokenHash)
      .first<{ id: string; user_id: string }>();
    if (!row) return errorJson(400, 'email_verification_invalid');

    const now = Date.now();
    const claimed = await this.env.DB.prepare(
      'UPDATE email_verifications SET used_at = ? WHERE id = ? AND used_at IS NULL AND expires_at > ?',
    )
      .bind(now, row.id, now)
      .run();
    if ((claimed.meta.changes ?? 0) === 0) return errorJson(400, 'email_verification_invalid');

    await this.env.DB.batch([
      // COALESCE：重复验证（理论上到不了这里）也不会把首次验证时间改晚。
      this.env.DB.prepare(
        'UPDATE users SET email_verified = 1, email_verified_at = COALESCE(email_verified_at, ?) WHERE id = ?',
      ).bind(now, row.user_id),
      this.env.DB.prepare('UPDATE email_verifications SET used_at = ? WHERE user_id = ? AND used_at IS NULL').bind(
        now,
        row.user_id,
      ),
    ]);
    await this.audit(row.user_id, 'email_verified');
    return json({ ok: true, emailVerified: true });
  }

  /** 重发验证邮件（需登录）。限流在 Worker 侧按账号做；已验证的账号返回 already_verified。 */
  private async resendVerification(userId: string | null): Promise<Response> {
    if (!userId) return errorJson(401, 'unauthorized');
    const user = await this.findById(userId);
    if (!user) return errorJson(401, 'unauthorized');
    if (user.email_verified === 1) {
      return json({ ok: true, sent: false, reason: 'already_verified' });
    }
    const result = await this.issueVerification(user.id, user.email, 'email_verification_resent');
    return json({ ok: true, ...result });
  }

  /** 生成一次性验证 token 并发信。不变量：永不抛异常 —— 任何失败只让 verification.sent 变 false，不能让注册 500。 */
  private async issueVerification(
    userId: string,
    email: string,
    action: 'email_verification_requested' | 'email_verification_resent',
  ): Promise<VerificationMailResult> {
    try {
      if ((await emailProvider(this.env)) === null) {
        console.log(JSON.stringify({ evt: 'email_verification.disabled', userId }));
        return { sent: false, reason: 'disabled' };
      }
      if (!(await emailConfigured(this.env))) {
        console.log(JSON.stringify({ evt: 'email_verification.not_configured', userId }));
        return { sent: false, reason: 'not_configured' };
      }
      // 先把正文拼出来再落库：base URL 没配时连 token 行都不产生（与密码重置同序）。
      const token = randomHex(32);
      const html = await verificationMailHtml(this.env, token);
      if (!html) {
        console.log(JSON.stringify({ evt: 'email_verification.base_url_missing', userId }));
        return { sent: false, reason: 'base_url_missing' };
      }
      const now = Date.now();
      await this.env.DB.prepare(
        'INSERT INTO email_verifications (id, user_id, token_hash, created_at, expires_at, used_at) VALUES (?, ?, ?, ?, ?, NULL)',
      )
        .bind(crypto.randomUUID(), userId, await sha256Hex(token), now, now + EMAIL_VERIFICATION_TTL_MS)
        .run();
      await this.audit(userId, action);
      const result = await sendMail(this.env, { to: email, subject: 'Hrafnspan 邮箱验证', html });
      if (!result.sent) {
        console.error(JSON.stringify({ evt: 'email_verification.mail_not_sent', userId, reason: result.reason }));
        return { sent: false, reason: result.reason };
      }
      return { sent: true };
    } catch (error) {
      console.error(
        JSON.stringify({
          evt: 'email_verification.issue_failed',
          userId,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
      return { sent: false, reason: 'error' };
    }
  }


  private async logout(userId: string | null, sessionId: string | null): Promise<Response> {
    if (!userId || !sessionId) return errorJson(401, 'unauthorized');
    await this.env.DB.prepare('DELETE FROM sessions WHERE id = ? AND user_id = ?').bind(sessionId, userId).run();
    await this.audit(userId, 'logout');
    return json({ ok: true });
  }


  private async totpEnable(userId: string | null): Promise<Response> {
    if (!userId) return errorJson(401, 'unauthorized');
    const user = await this.findById(userId);
    if (!user) return errorJson(401, 'unauthorized');
    if (user.totp_enabled === 1) return errorJson(409, 'totp_already_enabled');

    const secret = generateTotpSecret();
    const recoveryCodes = generateRecoveryCodes();
    const recoveryHashes = await hashRecoveryCodes(recoveryCodes);
    await this.env.DB.prepare(
      'UPDATE users SET totp_secret = ?, totp_enabled = 0, recovery_codes_hash = ? WHERE id = ?',
    )
      .bind(secret, JSON.stringify(recoveryHashes), userId)
      .run();
    await this.audit(userId, 'totp_enable_requested');
    return json({
      ok: true,
      secret,
      otpauthUrl: buildOtpauthUrl(user.email, secret),
      recoveryCodes,
    });
  }

  private async totpVerify(userId: string | null, request: Request): Promise<Response> {
    if (!userId) return errorJson(401, 'unauthorized');
    const body = await readJsonObject(request);
    if (!body) return errorJson(400, 'invalid_body');
    const code = readCode(body);
    const user = await this.findById(userId);
    if (!user) return errorJson(401, 'unauthorized');
    if (user.totp_enabled === 1) return errorJson(409, 'totp_already_enabled');
    if (!user.totp_secret) return errorJson(400, 'totp_not_initialized');

    const totpOk = await verifyTotp(user.totp_secret, code);
    if (!totpOk) {
      await this.audit(userId, 'totp_verify_failed');
      return errorJson(400, 'totp_invalid');
    }
    await this.env.DB.prepare('UPDATE users SET totp_enabled = 1 WHERE id = ?').bind(userId).run();
    await this.audit(userId, 'totp_enabled');
    return json({ ok: true, totpEnabled: true });
  }

  /**
   * 关闭两步验证：必须同时给对密码与当前动态码 —— 只验其一等于让 2FA 白设。
   * 失败计数与登录共用同一个限流窗口，避免这里变成免限流的验码通道。
   */
  private async totpDisable(userId: string | null, request: Request): Promise<Response> {
    if (!userId) return errorJson(401, 'unauthorized');
    const body = await readJsonObject(request);
    if (!body) return errorJson(400, 'invalid_body');
    const password = typeof body.password === 'string' ? body.password : '';
    const code = readCode(body);
    if (!password) return errorJson(400, 'invalid_body');

    const user = await this.findById(userId);
    if (!user) return errorJson(401, 'unauthorized');
    if (user.totp_enabled !== 1) return errorJson(400, 'totp_not_enabled');

    const throttled = await this.throttled();
    if (throttled) return throttled;

    const candidate = await pbkdf2Hash(password, user.salt, user.iterations || PBKDF2_ITERATIONS);
    if (!timingSafeEqual(candidate, user.password_hash)) {
      await this.recordAuthFailure();
      await this.audit(userId, 'totp_disable_failed');
      return errorJson(401, 'invalid_credentials');
    }
    const totpOk = await verifyTotp(user.totp_secret ?? '', code);
    if (!totpOk) {
      await this.recordAuthFailure();
      await this.audit(userId, 'totp_disable_failed');
      return errorJson(400, 'totp_invalid');
    }

    await this.clearAuthFailures();
    await this.env.DB.prepare(
      'UPDATE users SET totp_secret = NULL, totp_enabled = 0, recovery_codes_hash = NULL WHERE id = ?',
    )
      .bind(userId)
      .run();
    await this.audit(userId, 'totp_disabled');
    return json({ ok: true, totpEnabled: false });
  }



  /**
   * 每个 AuthDO 实例对应一个邮箱（key = email:<sha256>），计数天然按账号隔离。
   * 用固定窗口：窗口内失败数单调递增、到点作废，只需一次 get/put。
   */
  private async throttled(): Promise<Response | null> {
    const state = await this.state.storage.get<FailureState>(FAILURE_KEY);
    if (!state || state.failures < LOGIN_MAX_FAILURES) return null;
    const now = Date.now();
    if (now - state.windowStart >= LOGIN_FAILURE_WINDOW_MS) {
      await this.state.storage.delete(FAILURE_KEY);
      return null;
    }
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((state.windowStart + LOGIN_FAILURE_WINDOW_MS - now) / 1000),
    );
    // 复用 rate_limited 错误码；Retry-After 与正文的 retryAfterSeconds 同源。
    return errorJson(
      429,
      'rate_limited',
      { retryAfterSeconds },
      '登录失败次数过多，请稍后再试',
      { 'retry-after': String(retryAfterSeconds) },
    );
  }

  private async recordAuthFailure(): Promise<void> {
    const now = Date.now();
    const state = await this.state.storage.get<FailureState>(FAILURE_KEY);
    const expired = !state || now - state.windowStart >= LOGIN_FAILURE_WINDOW_MS;
    await this.state.storage.put<FailureState>(
      FAILURE_KEY,
      expired
        ? { windowStart: now, failures: 1 }
        : { windowStart: state.windowStart, failures: state.failures + 1 },
    );
  }

  private async clearAuthFailures(): Promise<void> {
    await this.state.storage.delete(FAILURE_KEY);
  }

  private async createSession(userId: string): Promise<SessionToken> {
    const token = randomHex(32);
    const id = await sha256Hex(token);
    const csrf = randomHex(16);
    const now = Date.now();
    const expiresAt = now + SESSION_TTL_SECONDS * 1000;
    // 顺手清掉已过期会话，避免表无限增长。
    await this.env.DB.batch([
      this.env.DB.prepare('DELETE FROM sessions WHERE expires_at <= ?').bind(now),
      this.env.DB.prepare('INSERT INTO sessions (id, user_id, expires_at, csrf) VALUES (?, ?, ?, ?)').bind(
        id,
        userId,
        expiresAt,
        csrf,
      ),
    ]);
    return { token, csrf, expiresAt };
  }

  private async findById(userId: string): Promise<UserRow | null> {
    return this.env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(userId).first<UserRow>();
  }

  private async findByEmail(email: string): Promise<UserRow | null> {
    return this.env.DB.prepare('SELECT * FROM users WHERE email = ?').bind(email).first<UserRow>();
  }

  private async audit(userId: string | null, action: string, deviceId: string | null = null): Promise<void> {
    try {
      await this.env.DB.prepare('INSERT INTO audit (id, user_id, action, device_id, ts) VALUES (?, ?, ?, ?, ?)')
        .bind(crypto.randomUUID(), userId, action, deviceId, Date.now())
        .run();
    } catch (error) {
      // 审计写失败不能拖垮登录本身。
      console.error(JSON.stringify({ evt: 'audit.failed', action, error: String(error) }));
    }
  }
}

function normalizeEmail(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function readCode(body: Record<string, unknown>): string {
  if (typeof body.totp === 'string') return body.totp;
  if (typeof body.code === 'string') return body.code;
  return '';
}

function validateEmail(email: string): string | null {
  if (!email) return 'email_required';
  if (email.length > MAX_EMAIL_LENGTH) return 'email_too_long';
  if (!EMAIL_PATTERN.test(email)) return 'invalid_email';
  return null;
}

function validateCredentials(email: string, password: string): string | null {
  return validateEmail(email) ?? validatePasswordStrength(password);
}

/** 控制台地址前缀：密码重置与邮箱验证共用同一个键（历史名 RESET_BASE_URL）。 */
async function consoleBaseUrl(env: Env): Promise<string> {
  const raw = (await getSetting(env, 'RESET_BASE_URL')) ?? '';
  return raw.trim().replace(/\/+$/, '');
}

/** 重置邮件正文：只拼部署配置的 base URL 与本地生成的 hex token，不拼任何用户输入。 */
async function resetMailHtml(env: Env, token: string): Promise<string | null> {
  const base = await consoleBaseUrl(env);
  if (!base) return null;
  const link = `${base}/#/reset?token=${token}`;
  return [
    '<p>你好，</p>',
    '<p>有人（希望是你）请求重置 Hrafnspan 账号的密码。点击下面的链接设置新密码：</p>',
    `<p><a href="${link}">${link}</a></p>`,
    `<p>链接 ${PASSWORD_RESET_TTL_MS / 60_000} 分钟内有效，且只能使用一次。如果不是你发起的，忽略这封邮件即可，旧密码仍然可用。</p>`,
  ].join('');
}

/** 验证邮件正文：同上，链接指向控制台公开页 #/verify?token=...。 */
async function verificationMailHtml(env: Env, token: string): Promise<string | null> {
  const base = await consoleBaseUrl(env);
  if (!base) return null;
  const link = `${base}/#/verify?token=${token}`;
  return [
    '<p>你好，</p>',
    '<p>感谢注册 Hrafnspan。请点击下面的链接验证你的邮箱地址：</p>',
    `<p><a href="${link}">${link}</a></p>`,
    `<p>链接 ${EMAIL_VERIFICATION_TTL_MS / 3_600_000} 小时内有效，且只能使用一次。如果不是你注册的，忽略这封邮件即可。</p>`,
  ].join('');
}

function parseJsonArray(value: string | null): string[] {
  if (!value) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

function buildOtpauthUrl(email: string, secret: string): string {
  const label = encodeURIComponent(`${ISSUER}:${email}`);
  const params = new URLSearchParams({
    secret,
    issuer: ISSUER,
    algorithm: 'SHA1',
    digits: '6',
    period: String(30),
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}
