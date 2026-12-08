/**
 * Worker 入口：只做路由、会话解析、CSRF 校验、Cookie 下发、把请求转给对应 DO。
 * 认证/设备/会合的业务逻辑分别在 AuthDO、DeviceDO、SessionDO。
 */
import type { Env } from './env';
import { handleAccountDevices } from './api/account-devices';
import { handleAdminUsers } from './api/admin-users';
import { handleAudit } from './api/audit';
import { handleAuthConfig } from './api/auth-config';
import { handleDevices } from './api/devices';
import { handleInvites } from './api/invites';
import { handleMaintenance } from './api/maintenance';
import { handleMe } from './api/me';
import { handleMetrics } from './api/metrics';
import { handlePresence } from './api/presence';
import { handleSettings, handleSettingsTestEmail } from './api/settings';
import { handleRelay, rawMode, relayConfigured } from './api/relay';
import { handleAdminRelays, handleRelays } from './api/relays';
import { authenticate } from './api/session-auth';
import type { AuthContext } from './api/session-auth';
import { answerSession, closeSession, createSession, kickSession, listSessions, readSession } from './api/sessions';
import { writeAudit } from './lib/audit';
import { ALERT_CRON, evaluateLoginFailureAlert, trackBlockedRequest } from './lib/alert';
import { BACKUP_CRON, runBackup } from './lib/backup';
import {
  hitRateLimit,
  loginIpMaxPerWindow,
  loginIpWindowMs,
  loginMaxPerWindow,
  loginWindowMs,
  rateLimitKeys,
  registerMaxPerWindow,
  registerWindowMs,
  resendVerifyKey,
  resendVerifyMaxPerWindow,
  resendVerifyWindowMs,
  resetMaxPerWindow,
  resetRateLimit,
  resetWindowMs,
} from './lib/ratelimit';
import { cleanupMaintenance } from './lib/retention';
import { SESSION_TTL_SECONDS, clearSessionCookie, clientIp, errorJson, json, sessionCookie } from './lib/http';
import { sha256Hex } from './lib/crypto';
import { VERSION } from './version';

export { AuthDO } from './auth-do';
export { DeviceDO } from './device-do';
export { SessionDO } from './signal-do';
export type { Env } from './env';

// 注意：模块入口除 handler 与 DO 类之外不要 export 别的值，否则 workerd 启动时会报
// "Incorrect type for map entry ..."。VERSION 放在 src/version.ts。

/** 无需会话的操作（其余都要 Cookie + CSRF）。 */
const PUBLIC_OPS = new Set([
  '/register',
  '/register/email-code',
  '/login',
  '/recovery',
  '/password/request',
  '/password/reset',
  // 验证链接从邮件里点进来时没有会话，只能匿名携带 token。
  '/verify-email',
]);
const AUTH_OPS = new Set([
  '/logout',
  '/totp/enable',
  '/totp/verify',
  '/totp/disable',
  // 重发必须登录：否则任何人都能拿别人的邮箱触发发信（邮件轰炸 + 发信额度消耗）。
  '/resend-verification',
]);

/** 清理 Cron：必须与 wrangler.toml [triggers] crons 里的表达式逐字一致。 */
const CLEANUP_CRON = '17 3 * * *';

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === '/healthz') {
      if (request.method !== 'GET') return errorJson(405, 'method_not_allowed');
      return healthz(env);
    }
    // 注册可用性：匿名可读，登录页据此决定显示哪种注册入口。
    if (path === '/api/auth/config') {
      return handleAuthConfig(request, env);
    }
    // presence：匿名路由，自带 Ed25519 签名校验，不认 Cookie；必须站在下面所有 authenticate 闸门之前。
    if (path === '/api/presence/report' || path === '/api/presence/lookup') {
      return handlePresence(request, env, path);
    }
    // 当前账号（含 emailVerified）：GET 只读，必须放在下面「/api/auth 只收 POST」之前。
    if (path === '/api/auth/me') {
      const auth = await authenticate(request, env, { requireCsrf: false });
      if (!auth.ok) return auth.response;
      return auth.renew(await handleMe(request, env, url, auth.auth));
    }
    if (path === '/api/auth' || path.startsWith('/api/auth/')) {
      if (request.method !== 'POST') return errorJson(405, 'method_not_allowed');
      return handleAuth(request, env, path.slice('/api/auth'.length));
    }
    if (path === '/api/devices' || path.startsWith('/api/devices/')) {
      const auth = await authenticate(request, env, { requireCsrf: isWriteMethod(request.method) });
      if (!auth.ok) return auth.response;
      return auth.renew(await handleDevices(request, env, url, auth.auth));
    }
    // 账号设备表（三端「账号设备批量导入」）：GET 只读、只给当前账号；管理员可按邮箱过滤。
    // 写方法仍先过 CSRF（isWriteMethod 含 PUT），再由 handler 统一回 405。
    if (path === '/api/account/devices' || path.startsWith('/api/account/devices/')) {
      const auth = await authenticate(request, env, { requireCsrf: isWriteMethod(request.method) });
      if (!auth.ok) return auth.response;
      return auth.renew(await handleAccountDevices(request, env, url, auth.auth));
    }
    if (path === '/api/sessions' || path.startsWith('/api/sessions/')) {
      const auth = await authenticate(request, env, { requireCsrf: isWriteMethod(request.method) });
      if (!auth.ok) return auth.response;
      return auth.renew(await handleSessions(request, env, url, auth.auth));
    }
    // 中继配置要登录才下发（TURN 凭据可消耗）；GET 是只读操作，不需要 CSRF。
    if (path === '/api/relay') {
      const auth = await authenticate(request, env, { requireCsrf: isWriteMethod(request.method) });
      if (!auth.ok) return auth.response;
      return handleRelay(request, env, auth.auth);
    }
    // 中继目录：登录后按 ACL 下发；用户可自建，管理员接口在 /api/admin/relays。
    if (path === '/api/relays' || path.startsWith('/api/relays/')) {
      const auth = await authenticate(request, env, { requireCsrf: isWriteMethod(request.method) });
      if (!auth.ok) return auth.response;
      return handleRelays(request, env, url, auth.auth);
    }
    if (path === '/api/admin/relays' || path.startsWith('/api/admin/relays/')) {
      const auth = await authenticate(request, env, { requireCsrf: isWriteMethod(request.method) });
      if (!auth.ok) return auth.response;
      return handleAdminRelays(request, env, url, auth.auth);
    }
    // 管理员选用户：中继授权等界面按邮箱搜索并勾选。
    if (path === '/api/admin/users') {
      const auth = await authenticate(request, env, { requireCsrf: false });
      if (!auth.ok) return auth.response;
      return handleAdminUsers(request, env, url, auth.auth);
    }
    // 审计只读且只返回当前账号：GET 只需 Cookie，没有 CSRF；写方法仍要 CSRF 后才由 handler 回 405。
    if (path === '/api/audit') {
      const auth = await authenticate(request, env, { requireCsrf: isWriteMethod(request.method) });
      if (!auth.ok) return auth.response;
      return handleAudit(request, env, url, auth.auth);
    }
    // 邀请码只给管理员；生成/撤销是写操作，列表只读。
    if (path === '/api/invites' || path.startsWith('/api/invites/')) {
      const auth = await authenticate(request, env, { requireCsrf: isWriteMethod(request.method) });
      if (!auth.ok) return auth.response;
      return handleInvites(request, env, url, auth.auth);
    }
    // 运行时配置（邮件/中继）：只有管理员；写操作要 CSRF。
    if (path === '/api/admin/settings' || path === '/api/admin/settings/test-email') {
      const auth = await authenticate(request, env, { requireCsrf: isWriteMethod(request.method) });
      if (!auth.ok) return auth.response;
      return path.endsWith('/test-email')
        ? handleSettingsTestEmail(request, env, auth.auth)
        : handleSettings(request, env, auth.auth);
    }
    // 维护清理：只有管理员能触发；dryRun 只统计不删除。
    if (path === '/api/admin/cleanup') {
      const auth = await authenticate(request, env, { requireCsrf: isWriteMethod(request.method) });
      if (!auth.ok) return auth.response;
      return handleMaintenance(request, env, auth.auth);
    }
    // 监控指标：只有管理员；GET 只读，不需要 CSRF。
    if (path === '/api/admin/metrics') {
      const auth = await authenticate(request, env, { requireCsrf: isWriteMethod(request.method) });
      if (!auth.ok) return auth.response;
      return handleMetrics(request, env, auth.auth);
    }
    return errorJson(404, 'not_found');
  },

  /**
   * 定时入口：wrangler.toml 的 [triggers] crons 有三条，按 controller.cron 分派——
   * 清理（同 cleanupMaintenance）、每日 D1 备份到 R2、每 5 分钟评估登录失败率告警。
   * cron 为空（本地 /__scheduled、测试）时仍按旧行为跑清理。这里没有操作人，故不写用户审计。
   */
  async scheduled(controller: ScheduledController, env: Env, _ctx: ExecutionContext): Promise<void> {
    const cron = typeof controller?.cron === 'string' ? controller.cron : '';

    if (cron === BACKUP_CRON) {
      const started = Date.now();
      const result = await runBackup(env);
      console.log(JSON.stringify({ evt: 'backup.cron', ok: result.ok, skipped: result.skipped, ms: Date.now() - started }));
      return;
    }

    if (cron === ALERT_CRON) {
      const started = Date.now();
      try {
        const result = await evaluateLoginFailureAlert(env);
        console.log(JSON.stringify({ evt: 'alert.cron', ...result, ms: Date.now() - started }));
      } catch (error) {
        console.error(JSON.stringify({ evt: 'alert.cron_failed', error: String(error), ms: Date.now() - started }));
      }
      return;
    }

    if (cron !== '' && cron !== CLEANUP_CRON) {
      // 新增 cron 却忘了在这里分派时，别让它悄悄跑一遍清理。
      console.warn(JSON.stringify({ evt: 'cron.unknown', cron }));
      return;
    }

    const started = Date.now();
    try {
      const result = await cleanupMaintenance(env);
      console.log(JSON.stringify({ evt: 'audit.cleanup_scheduled', ...result, ms: Date.now() - started }));
    } catch (error) {
      console.error(
        JSON.stringify({ evt: 'audit.cleanup_failed', error: String(error), ms: Date.now() - started }),
      );
    }
  },
} satisfies ExportedHandler<Env>;

function isWriteMethod(method: string): boolean {
  // PUT 也是写操作（运行时配置用它），必须同样校验 CSRF。
  return method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE';
}

async function healthz(env: Env): Promise<Response> {
  let d1Migration: string | null = null;
  let reachable = true;
  try {
    const row = await env.DB.prepare('SELECT MAX(version) AS v FROM schema_migrations').first<{ v: string | null }>();
    d1Migration = row?.v ?? null;
  } catch (error) {
    reachable = false;
    console.error(JSON.stringify({ evt: 'healthz.d1_failed', error: String(error) }));
  }
  const ok = reachable && d1Migration !== null;
  return json(
    {
      ok,
      version: VERSION,
      d1Migration,
      // 管理台可以把 RELAY_MODE 改到 D1，这里报「实际生效的值」而不是部署时的变量。
      relayMode: await rawMode(env),
      // 只按变量齐全与否判断，不发起上游请求；现有字段与状态码语义不变。
      relayOk: await relayConfigured(env),
      now: new Date().toISOString(),
    },
    ok ? 200 : 503,
  );
}

async function handleSessions(
  request: Request,
  env: Env,
  url: URL,
  auth: AuthContext,
): Promise<Response> {
  const segments = url.pathname.split('/').filter(Boolean); // api / sessions / :id / answer
  const sessionId = segments[2] ?? null;
  if (!sessionId) {
    if (request.method === 'POST') return createSession(request, env, auth);
    if (request.method === 'GET') return listSessions(env, auth, url);
    return errorJson(405, 'method_not_allowed');
  }
  if (segments.length === 3) {
    if (request.method === 'GET') return readSession(env, auth, sessionId);
    if (request.method === 'DELETE') return closeSession(env, auth, sessionId);
    return errorJson(405, 'method_not_allowed');
  }
  if (segments.length === 4 && segments[3] === 'answer') {
    if (request.method === 'POST') return answerSession(request, env, auth, sessionId);
    return errorJson(405, 'method_not_allowed');
  }
  if (segments.length === 4 && segments[3] === 'kick') {
    if (request.method === 'POST') return kickSession(env, auth, sessionId);
    return errorJson(405, 'method_not_allowed');
  }
  return errorJson(404, 'not_found');
}

async function handleAuth(request: Request, env: Env, op: string): Promise<Response> {
  const isPublic = PUBLIC_OPS.has(op);
  if (!isPublic && !AUTH_OPS.has(op)) return errorJson(404, 'unknown_operation');

  const bodyText = await request.text();

  let doKey: string;
  let userId: string | null = null;
  let sessionId: string | null = null;

  if (isPublic) {
    if (op === '/verify-email') {
      // 与重置同构：按 token 哈希分派 DO，同一 token 的并发请求落到同一实例（串行）；
      // 空/畸形 token 走固定 key，由 DO 统一回 400 email_verification_invalid。
      doKey = `verify:${await sha256Hex(peekToken(bodyText) || 'invalid')}`;
    } else if (op === '/password/reset') {
      // 重置请求没有邮箱，按 token 哈希分派 DO：同一个 token 的并发请求落到同一实例（串行），
      // 真正的一次性保证在 D1 的条件 UPDATE 上。空/畸形 token 走固定 key，由 DO 统一回 400。
      doKey = `reset:${await sha256Hex(peekToken(bodyText) || 'invalid')}`;
    } else if (op === '/password/request') {
            // 默认永远 200：缺邮箱/格式不对也在 Worker 直接返回，不为无效请求建 DO 实例。
            // 例外是同一 (邮箱, IP) 超阈值时的 429；计数发生在查账号之前，不存在的邮箱也一样计数。
      const email = peekEmail(bodyText);
      if (!email) {
        console.log(JSON.stringify({ evt: 'password_reset.request_ignored', reason: 'missing_email' }));
        return json({ ok: true });
      }
      const keys = await rateLimitKeys(email, clientIp(request));
      const limited = await rateLimitGate(env, {
        key: keys.resetEmailIp,
        max: resetMaxPerWindow(env),
        windowMs: resetWindowMs(env),
        action: 'password_reset_rate_limited',
        message: '重置密码请求过于频繁，请稍后再试',
        email,
        ip: clientIp(request),
      });
      if (limited) return limited;
      doKey = `email:${await sha256Hex(email)}`;
    } else {
      const email = peekEmail(bodyText);
      if (!email) return errorJson(400, 'email_required');
      const keys = await rateLimitKeys(email, clientIp(request));
      // 注册：来源 IP 的固定窗口（失败/重复邮箱也计数）。
      // 登录：先纯 IP 层（挡换邮箱撞库），再 (邮箱, IP) 层（挡单账号猜测）。
      if (op === '/register' || op === '/register/email-code') {
        const limited = await rateLimitGate(env, {
          key: op === '/register' ? keys.registerIp : `email-code:${keys.registerIp}`,
          max: registerMaxPerWindow(env),
          windowMs: registerWindowMs(env),
          action: 'register_rate_limited',
          message: op === '/register' ? '同一网络注册过于频繁，请稍后再试' : '发送验证码过于频繁，请稍后再试',
          email,
          ip: clientIp(request),
        });
        if (limited) return limited;
      } else if (op === '/login') {
        const ipLimited = await rateLimitGate(env, {
          key: keys.loginIp,
          max: loginIpMaxPerWindow(env),
          windowMs: loginIpWindowMs(env),
          action: 'login_rate_limited',
          message: '登录尝试过于频繁，请稍后再试',
          email: null,
          ip: clientIp(request),
        });
        if (ipLimited) return ipLimited;
        const emailLimited = await rateLimitGate(env, {
          key: keys.loginEmailIp,
          max: loginMaxPerWindow(env),
          windowMs: loginWindowMs(env),
          action: 'login_rate_limited',
          message: '登录尝试过于频繁，请稍后再试',
          email,
          ip: clientIp(request),
        });
        if (emailLimited) return emailLimited;
      }
      // 同一邮箱的注册/登录落到同一个 DO 实例，天然串行化，避免并发重复注册。
      doKey = `email:${await sha256Hex(email)}`;
    }
  } else {
    const result = await authenticate(request, env, { requireCsrf: true });
    if (!result.ok) return result.response;
    userId = result.auth.userId;
    sessionId = result.auth.sessionId;
    doKey = `user:${userId}`;
    if (op === '/resend-verification') {
      // 按账号限流（3 次/15 分钟）：重发会消耗发信额度，也是能打爆别人邮箱的入口。
      // 放在 authenticate 之后，是因为 key 必须绑定真实登录账号，不能靠请求体自报。
      const limited = await rateLimitGate(env, {
        key: await resendVerifyKey(userId),
        max: resendVerifyMaxPerWindow(env),
        windowMs: resendVerifyWindowMs(env),
        action: 'email_verification_rate_limited',
        message: '验证邮件发送过于频繁，请稍后再试',
        email: null,
        userId,
        ip: clientIp(request),
      });
      if (limited) return limited;
    }
  }

  const headers = new Headers({ 'content-type': 'application/json' });
  if (userId) headers.set('x-orm-user', userId);
  if (sessionId) headers.set('x-orm-session', sessionId);

  const stub = env.AUTH.get(env.AUTH.idFromName(doKey));
  const upstream = await stub.fetch(
    new Request(`https://auth.internal${op}`, { method: 'POST', headers, body: bodyText }),
  );
  const succeeded = upstream.ok;
  const response = await finalize(upstream, op);
  // 成功登录清零 (邮箱, IP) 维度的计数：正常的「错几次再输对」不该累积到上限。
  // 纯 IP 维度故意不清零——否则攻击者用自己的账号成功登录一次就能重置撞库计数。
  if (succeeded && op === '/login') {
    const email = peekEmail(bodyText);
    if (email) await clearLoginRateLimit(env, email, clientIp(request));
  }
  return response;
}

interface RateLimitGate {
  /** 维度 key（rateLimitKeys 生成，只含哈希）。 */
  key: string;
  max: number;
  windowMs: number;
  /** 命中时写的审计动作（沿用现有 snake_case 命名）。 */
  action: string;
  /** 429 正文里的中文提示。 */
  message: string;
  /** 审计要关联的邮箱；纯 IP 层或未注册邮箱传 null。 */
  email: string | null;
  /** 已经知道账号时直接传，省一次邮箱反查；不给就按 email 查。 */
  userId?: string | null;
  /** 来源 IP（Worker 侧取，见 clientIp）；只用于 429 告警计数，不写审计、不写日志明文。 */
  ip: string;
}

/**
 * 认证路径的限流门：未超限返回 null，超限返回 429 + Retry-After。
 * 计数在 D1（migrations/0011），按 (邮箱, IP) / 纯 IP 分层。
 * 限流器自身故障时放行（fail-open），只记一条不含 key/邮箱/IP 的错误日志。
 */
async function rateLimitGate(env: Env, gate: RateLimitGate): Promise<Response | null> {
  try {
    const result = await hitRateLimit(env, gate);
    if (result.allowed) return null;
    await writeAudit(
      env,
      gate.userId ?? (gate.email ? await userIdByEmail(env, gate.email) : null),
      gate.action,
    );
    // 429 告警计数：同一 IP 5 分钟内达到阈值时触发一次告警（内部 fail-open，不影响本次 429）。
    await trackBlockedRequest(env, gate.ip);
    console.log(
      JSON.stringify({
        evt: 'rate_limit.blocked',
        action: gate.action,
        retryAfterSeconds: result.retryAfterSeconds,
      }),
    );
    return errorJson(
      429,
      'rate_limited',
      { retryAfterSeconds: result.retryAfterSeconds },
      gate.message,
      { 'retry-after': String(result.retryAfterSeconds) },
    );
  } catch (error) {
    console.error(JSON.stringify({ evt: 'rate_limit.failed', action: gate.action, error: String(error) }));
    return null;
  }
}

/** 审计尽量挂在账号上；查不到（未注册邮箱）记 null，不因为多一次查询把 429 变成 500。 */
async function userIdByEmail(env: Env, email: string): Promise<string | null> {
  try {
    const row = await env.DB.prepare('SELECT id FROM users WHERE email = ?').bind(email).first<{ id: string }>();
    return row?.id ?? null;
  } catch {
    return null;
  }
}

/** 成功登录清零 (邮箱, IP) 计数；失败只记日志，不影响已经成功的登录响应。 */
async function clearLoginRateLimit(env: Env, email: string, ip: string): Promise<void> {
  try {
    await resetRateLimit(env, (await rateLimitKeys(email, ip)).loginEmailIp);
  } catch (error) {
    console.error(JSON.stringify({ evt: 'rate_limit.clear_failed', error: String(error) }));
  }
}

function peekToken(bodyText: string): string {
  try {
    const data: unknown = JSON.parse(bodyText);
    if (typeof data !== 'object' || data === null) return '';
    const token = (data as Record<string, unknown>).token;
    return typeof token === 'string' ? token.trim().toLowerCase().slice(0, 128) : '';
  } catch {
    return '';
  }
}

function peekEmail(bodyText: string): string {
  try {
    const data: unknown = JSON.parse(bodyText);
    if (typeof data !== 'object' || data === null) return '';
    const email = (data as Record<string, unknown>).email;
    return typeof email === 'string' ? email.trim().toLowerCase() : '';
  } catch {
    return '';
  }
}

/** 会话令牌只走 Cookie，不进 JSON 正文。 */
async function finalize(upstream: Response, op: string): Promise<Response> {
  const text = await upstream.text();
  let payload: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = text ? JSON.parse(text) : null;
    payload = typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : null;
  } catch {
    payload = null;
  }

  const headers = new Headers({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  // DO 里的 429（登录失败锁定等）自带 Retry-After：重写响应头时别把它丢掉，
  // 否则客户端/反代只能去解析正文。
  const retryAfter = upstream.headers.get('retry-after');
  if (retryAfter) headers.set('retry-after', retryAfter);

  if (upstream.ok && payload && op === '/logout') {
    headers.set('set-cookie', clearSessionCookie());
    return new Response(text, { status: upstream.status, headers });
  }

  const session = payload?.session as { token?: unknown; csrf?: unknown; expiresAt?: unknown } | undefined;
  if (upstream.ok && session && typeof session.token === 'string') {
    headers.set('set-cookie', sessionCookie(session.token, SESSION_TTL_SECONDS));
    return new Response(
      JSON.stringify({
        ...payload,
        session: { csrf: session.csrf, expiresAt: session.expiresAt },
      }),
      { status: upstream.status, headers },
    );
  }

  return new Response(text, { status: upstream.status, headers });
}
