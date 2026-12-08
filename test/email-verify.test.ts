import { SELF, env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sha256Hex } from '../src/lib/crypto';
import { BASE_URL, DEFAULT_PASSWORD, authedHeaders, login, postJson, readJson, register, signUp } from './helpers';

/**
 * 注册邮箱验证（migrations/0012）。fetch 全拦，测试绝不真的发邮件。
 * 策略基线：未验证不阻断登录，老账号照样能登录，只在响应里带 emailVerified:false。
 */

interface RegisterBody {
  ok: boolean;
  error?: string;
  user?: { id: string; email: string; role?: string; emailVerified?: boolean };
  verification?: { sent: boolean; reason?: string };
}

interface LoginBody {
  ok: boolean;
  error?: string;
  user?: { id: string; email: string; role?: string; emailVerified?: boolean };
}

interface MeBody {
  ok: boolean;
  error?: string;
  user?: { id: string; email: string; role: string; emailVerified: boolean; emailVerifiedAt: number | null };
}

interface SentMail {
  url: string;
  body: { from: string; to: string[]; subject: string; html: string };
}

interface VerifyRow {
  id: string;
  user_id: string;
  token_hash: string;
  created_at: number;
  expires_at: number;
  used_at: number | null;
}

const mailEnv = env as unknown as Record<string, string | undefined>;
const EMAIL_KEYS = ['EMAIL_PROVIDER', 'EMAIL_FROM', 'RESEND_API_KEY', 'RESET_BASE_URL'] as const;

const CONSOLE_BASE = 'https://console.example.test';
const EMAIL_FROM = 'Hrafnspan <no-reply@example.test>';
const RESEND_KEY = 'test-resend-key';
const DAY_MS = 24 * 60 * 60 * 1000;

const ORIGINAL: Record<string, string | undefined> = {};
for (const key of EMAIL_KEYS) ORIGINAL[key] = mailEnv[key];

function setEmailEnv(patch: Record<string, string | undefined>): void {
  for (const key of EMAIL_KEYS) {
    const value = patch[key];
    if (value === undefined) delete mailEnv[key];
    else mailEnv[key] = value;
  }
}

let mails: SentMail[] = [];

function stubResend(): void {
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    mails.push({
      url: String(input),
      body: JSON.parse(String(init?.body)) as SentMail['body'],
    });
    return new Response(JSON.stringify({ id: 'mail-test-1' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  });
}

function tokenFromMail(mail: SentMail): string {
  const match = /\/#\/verify\?token=([0-9a-f]{64})/.exec(mail.body.html);
  if (!match) throw new Error(`邮件正文里没有验证链接: ${mail.body.html}`);
  return match[1];
}

function verifyEmail(token: unknown): Promise<Response> {
  return postJson('/api/auth/verify-email', { token });
}

function resendVerification(headers: Record<string, string>): Promise<Response> {
  return postJson('/api/auth/resend-verification', {}, headers);
}

function getMe(headers: Record<string, string> = {}, query = ''): Promise<Response> {
  return SELF.fetch(`${BASE_URL}/api/auth/me${query}`, { headers });
}

async function userIdOf(email: string): Promise<string> {
  const row = await env.DB.prepare('SELECT id FROM users WHERE email = ?').bind(email).first<{ id: string }>();
  if (!row) throw new Error(`用户不存在: ${email}`);
  return row.id;
}

async function verifyRows(userId: string): Promise<VerifyRow[]> {
  const result = await env.DB.prepare('SELECT * FROM email_verifications WHERE user_id = ? ORDER BY created_at')
    .bind(userId)
    .all<VerifyRow>();
  return result.results ?? [];
}

async function userFlags(userId: string): Promise<{ email_verified: number; email_verified_at: number | null }> {
  const row = await env.DB.prepare('SELECT email_verified, email_verified_at FROM users WHERE id = ?')
    .bind(userId)
    .first<{ email_verified: number; email_verified_at: number | null }>();
  if (!row) throw new Error('用户不存在');
  return row;
}

/** 注册一个账号并取出邮件里的明文验证 token。 */
async function registerWithToken(email: string): Promise<{ userId: string; token: string }> {
  const response = await register(email);
  expect(response.status).toBe(201);
  const body = await readJson<RegisterBody>(response);
  expect(body.verification?.sent).toBe(true);
  expect(mails).toHaveLength(1);
  return { userId: body.user!.id, token: tokenFromMail(mails[0]) };
}

beforeEach(() => {
  mails = [];
  setEmailEnv({
    EMAIL_PROVIDER: 'resend',
    EMAIL_FROM,
    RESEND_API_KEY: RESEND_KEY,
    RESET_BASE_URL: CONSOLE_BASE,
  });
  stubResend();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  setEmailEnv(ORIGINAL);
});

describe('POST /api/auth/register 之后发验证邮件', () => {
  it('201 带 emailVerified:false，发一封邮件，库里只存 token 哈希且 24 小时有效', async () => {
    const email = 'verify-register@example.test';
    const response = await register(email);
    expect(response.status).toBe(201);
    const body = await readJson<RegisterBody>(response);
    expect(body.ok).toBe(true);
    expect(body.user?.emailVerified).toBe(false);
    expect(body.verification).toEqual({ sent: true });

    expect(mails).toHaveLength(1);
    const mail = mails[0];
    expect(mail.url).toBe('https://api.resend.com/emails');
    expect(mail.body.to).toEqual([email]);
    expect(mail.body.subject).toContain('邮箱验证');
    expect(mail.body.html).toContain(`${CONSOLE_BASE}/#/verify?token=`);
    expect(mail.body.html).toContain('24 小时内有效');

    const token = tokenFromMail(mail);
    expect(token).toMatch(/^[0-9a-f]{64}$/);

    const userId = await userIdOf(email);
    const rows = await verifyRows(userId);
    expect(rows).toHaveLength(1);
    expect(rows[0].token_hash).toBe(await sha256Hex(token));
    // 明文 token 绝不落库，只有 SHA-256。
    expect(rows[0].token_hash).not.toContain(token);
    expect(rows[0].used_at).toBeNull();
    expect(rows[0].expires_at - rows[0].created_at).toBe(DAY_MS);

    // 新账号未验证：列默认 0。
    expect((await userFlags(userId)).email_verified).toBe(0);

    const audits = await env.DB.prepare('SELECT * FROM audit WHERE user_id = ?').bind(userId).all();
    const auditText = JSON.stringify(audits.results ?? []);
    expect(auditText).toContain('email_verification_requested');
    expect(auditText).not.toContain(token);
  });

  it('EMAIL_PROVIDER=off：注册仍 201、verification.sent=false、不发信不落 token', async () => {
    setEmailEnv({ EMAIL_PROVIDER: 'off' });
    const email = 'verify-off@example.test';
    const response = await register(email);
    expect(response.status).toBe(201);
    const body = await readJson<RegisterBody>(response);
    expect(body.verification).toEqual({ sent: false, reason: 'disabled' });
    expect(mails).toHaveLength(0);
    const userId = await userIdOf(email);
    expect(await verifyRows(userId)).toHaveLength(0);
  });

  it('缺 RESET_BASE_URL：verification.sent=false reason=base_url_missing（不猜域名）', async () => {
    setEmailEnv({ EMAIL_PROVIDER: 'resend', EMAIL_FROM, RESEND_API_KEY: RESEND_KEY });
    const email = 'verify-nobase@example.test';
    const response = await register(email);
    expect(response.status).toBe(201);
    expect((await readJson<RegisterBody>(response)).verification).toEqual({
      sent: false,
      reason: 'base_url_missing',
    });
    expect(mails).toHaveLength(0);
    expect(await verifyRows(await userIdOf(email))).toHaveLength(0);
  });
});

describe('POST /api/auth/verify-email', () => {
  it('有效 token → 200 {ok:true,emailVerified:true}，置标记并写审计', async () => {
    const { userId, token } = await registerWithToken('verify-ok@example.test');

    const response = await verifyEmail(token);
    expect(response.status).toBe(200);
    expect(await readJson(response)).toEqual({ ok: true, emailVerified: true });

    const flags = await userFlags(userId);
    expect(flags.email_verified).toBe(1);
    expect(typeof flags.email_verified_at).toBe('number');
    expect(flags.email_verified_at! > 0).toBe(true);

    expect((await verifyRows(userId))[0].used_at).not.toBeNull();

    const audit = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM audit WHERE user_id = ? AND action = 'email_verified'",
    )
      .bind(userId)
      .first<{ n: number }>();
    expect(audit?.n).toBe(1);
  });

  it('同一 token 第二次 → 400 email_verification_invalid（一次性）', async () => {
    const { token } = await registerWithToken('verify-reuse@example.test');
    expect((await verifyEmail(token)).status).toBe(200);

    const second = await verifyEmail(token);
    expect(second.status).toBe(400);
    expect((await readJson<{ error: string }>(second)).error).toBe('email_verification_invalid');
  });

  it('过期 token → 400 email_verification_invalid', async () => {
    const { userId, token } = await registerWithToken('verify-expired@example.test');
    await env.DB.prepare('UPDATE email_verifications SET expires_at = ? WHERE user_id = ?')
      .bind(Date.now() - 1_000, userId)
      .run();

    const response = await verifyEmail(token);
    expect(response.status).toBe(400);
    expect((await readJson<{ error: string }>(response)).error).toBe('email_verification_invalid');
    // 失败不烧标记。
    expect((await userFlags(userId)).email_verified).toBe(0);
  });

  it('伪造 / 畸形 / 缺失 token 都 → 400 email_verification_invalid', async () => {
    const forged = await verifyEmail('a'.repeat(64));
    expect(forged.status).toBe(400);
    expect((await readJson<{ error: string }>(forged)).error).toBe('email_verification_invalid');

    const malformed = await verifyEmail('not-a-token');
    expect(malformed.status).toBe(400);
    expect((await readJson<{ error: string }>(malformed)).error).toBe('email_verification_invalid');

    const missing = await postJson('/api/auth/verify-email', {});
    expect(missing.status).toBe(400);
    expect((await readJson<{ error: string }>(missing)).error).toBe('email_verification_invalid');

    // 走匿名路径，不下发会话 Cookie。
    expect(missing.headers.get('set-cookie')).toBeNull();
  });

  it('并发同一 token 只成功一次', async () => {
    const { token } = await registerWithToken('verify-race@example.test');
    const [a, b] = await Promise.all([verifyEmail(token), verifyEmail(token)]);
    expect([a.status, b.status].sort()).toEqual([200, 400]);
  });
});

describe('未验证不阻断登录', () => {
  it('未验证账号可以登录，响应带 emailVerified:false', async () => {
    const email = 'verify-login@example.test';
    await register(email);

    const result = await login(email);
    expect(result.response.status).toBe(200);
    const body = result.body as LoginBody;
    expect(body.user?.emailVerified).toBe(false);

    // 会话可用（不是只给了个假 200）。
    const devices = await SELF.fetch(`${BASE_URL}/api/devices`, { headers: { cookie: result.cookie } });
    expect(devices.status).toBe(200);
  });

  it('验证之后登录带 emailVerified:true', async () => {
    const email = 'verify-login-after@example.test';
    const { token } = await registerWithToken(email);
    expect((await verifyEmail(token)).status).toBe(200);

    const result = await login(email);
    expect((result.body as LoginBody).user?.emailVerified).toBe(true);
  });
});

describe('GET /api/auth/me', () => {
  it('未登录 → 401 unauthorized', async () => {
    const response = await getMe();
    expect(response.status).toBe(401);
    expect((await readJson<{ error: string }>(response)).error).toBe('unauthorized');
  });

  it('邮箱验证前 false、验证后 true，并带 emailVerifiedAt', async () => {
    const email = 'verify-me@example.test';
    const { token } = await registerWithToken(email);
    const session = await login(email);

    const before = await getMe({ cookie: session.cookie });
    expect(before.status).toBe(200);
    const beforeBody = await readJson<MeBody>(before);
    expect(beforeBody.user?.email).toBe(email);
    expect(beforeBody.user?.emailVerified).toBe(false);
    expect(beforeBody.user?.emailVerifiedAt).toBeNull();

    expect((await verifyEmail(token)).status).toBe(200);

    const after = await getMe({ cookie: session.cookie });
    const afterBody = await readJson<MeBody>(after);
    expect(afterBody.user?.emailVerified).toBe(true);
    expect(typeof afterBody.user?.emailVerifiedAt).toBe('number');
  });

  it('普通账号带 ?email= 查别人 → 403 admin_required', async () => {
    await signUp('verify-me-admin@example.test');
    const member = await signUp('verify-me-member@example.test');

    const denied = await getMe({ cookie: member.cookie }, '?email=verify-me-admin@example.test');
    expect(denied.status).toBe(403);
    expect((await readJson<{ error: string }>(denied)).error).toBe('admin_required');

    // 查自己永远允许（即使带 ?email=）。
    const self = await getMe({ cookie: member.cookie }, '?email=verify-me-member@example.test');
    expect(self.status).toBe(200);
  });

  it('GET 不需要 CSRF；POST /api/auth/me → 405 method_not_allowed', async () => {
    const session = await signUp('verify-me-csrf@example.test');
    const ok = await getMe({ cookie: session.cookie });
    expect(ok.status).toBe(200);

    const wrong = await postJson('/api/auth/me', {}, authedHeaders(session));
    expect(wrong.status).toBe(405);
  });
});

describe('POST /api/auth/resend-verification', () => {
  it('未登录 → 401 unauthorized', async () => {
    const response = await resendVerification({});
    expect(response.status).toBe(401);
    expect((await readJson<{ error: string }>(response)).error).toBe('unauthorized');
  });

  it('登录后重发：每封都是新 token，旧的仍可用直到被用掉', async () => {
    const email = 'verify-resend@example.test';
    const session = await signUp(email);
    mails = [];

    const first = await resendVerification(authedHeaders(session));
    expect(first.status).toBe(200);
    expect(await readJson(first)).toEqual({ ok: true, sent: true });
    expect(mails).toHaveLength(1);

    const second = await resendVerification(authedHeaders(session));
    expect(second.status).toBe(200);
    expect(mails).toHaveLength(2);
    expect(tokenFromMail(mails[1])).not.toBe(tokenFromMail(mails[0]));

    const userId = await userIdOf(email);
    expect(await verifyRows(userId)).toHaveLength(3); // 注册 1 + 重发 2

    const audit = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM audit WHERE user_id = ? AND action = 'email_verification_resent'",
    )
      .bind(userId)
      .first<{ n: number }>();
    expect(audit?.n).toBe(2);
  });

  it('同一账号 15 分钟内第 4 次 → 429 rate_limited（默认 3 次）', async () => {
    const email = 'verify-ratelimit@example.test';
    const session = await signUp(email);
    mails = [];
    const headers = authedHeaders(session);

    for (let i = 0; i < 3; i += 1) {
      const response = await resendVerification(headers);
      expect(response.status).toBe(200);
    }

    const blocked = await resendVerification(headers);
    expect(blocked.status).toBe(429);
    const body = await readJson<{ error: string; retryAfterSeconds?: number }>(blocked);
    expect(body.error).toBe('rate_limited');
    expect(body.retryAfterSeconds ?? 0).toBeGreaterThan(0);
    expect(blocked.headers.get('retry-after')).toBe(String(body.retryAfterSeconds));

    // 被限流的那次没有发信，也没有多出 token 行（注册 1 条 + 重发 3 条）。
    expect(mails).toHaveLength(3);
    expect(await verifyRows(await userIdOf(email))).toHaveLength(4);

    const audit = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM audit WHERE user_id = ? AND action = 'email_verification_rate_limited'",
    )
      .bind(await userIdOf(email))
      .first<{ n: number }>();
    expect(audit?.n).toBe(1);
  });

  it('已验证账号重发 → 200 {ok:true,sent:false,reason:already_verified}，不再发信', async () => {
    const email = 'verify-resend-done@example.test';
    const { token } = await registerWithToken(email);
    expect((await verifyEmail(token)).status).toBe(200);
    mails = [];

    const session = await login(email);
    const response = await resendVerification(authedHeaders(session));
    expect(response.status).toBe(200);
    expect(await readJson(response)).toEqual({ ok: true, sent: false, reason: 'already_verified' });
    expect(mails).toHaveLength(0);
  });
});
