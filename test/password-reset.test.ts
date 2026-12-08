import { SELF, env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sha256Hex } from '../src/lib/crypto';
import { BASE_URL, DEFAULT_PASSWORD, login, postJson, readJson, register, signUp } from './helpers';

/** 邮件重置密码。fetch 全拦（Resend 也是 fetch），测试绝不真的发邮件；每个用例自己摆好 EMAIL_* 变量并还原。 */

interface OkBody {
  ok: boolean;
  error?: string;
}

interface SentMail {
  url: string;
  authorization: string | null;
  body: { from: string; to: string[]; subject: string; html: string };
}

interface ResetRow {
  id: string;
  user_id: string;
  token_hash: string;
  created_at: number;
  expires_at: number;
  used_at: number | null;
}

const mailEnv = env as unknown as Record<string, string | undefined>;
const EMAIL_KEYS = ['EMAIL_PROVIDER', 'EMAIL_FROM', 'RESEND_API_KEY', 'RESET_BASE_URL'] as const;
type EmailKey = (typeof EMAIL_KEYS)[number];

const RESET_BASE = 'https://console.example.test';
const EMAIL_FROM = 'Hrafnspan <no-reply@example.test>';
const RESEND_KEY = 'test-resend-key';
const NEW_PASSWORD = 'brand new password 123';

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

function stubResend(respond?: () => Response): void {
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    mails.push({
      url: String(input),
      authorization: new Headers(init?.headers).get('authorization'),
      body: JSON.parse(String(init?.body)) as SentMail['body'],
    });
    if (respond) return respond();
    return new Response(JSON.stringify({ id: 'mail-test-1' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  });
}

/** 只挑重置邮件：注册现在也会发一封验证邮件，按链接前缀过滤。 */
function resetMails(): SentMail[] {
  return mails.filter((mail) => mail.body.html.includes('/#/reset?token='));
}

function tokenFromMail(mail: SentMail): string {
  const match = /\/#\/reset\?token=([0-9a-f]{64})/.exec(mail.body.html);
  if (!match) throw new Error(`邮件正文里没有重置链接: ${mail.body.html}`);
  return match[1];
}

function requestReset(email: unknown): Promise<Response> {
  return postJson('/api/auth/password/request', { email });
}

function submitReset(token: unknown, password: unknown): Promise<Response> {
  return postJson('/api/auth/password/reset', { token, password });
}

async function userIdOf(email: string): Promise<string> {
  const row = await env.DB.prepare('SELECT id FROM users WHERE email = ?').bind(email).first<{ id: string }>();
  if (!row) throw new Error(`用户不存在: ${email}`);
  return row.id;
}

async function resetRows(userId: string): Promise<ResetRow[]> {
  const result = await env.DB.prepare('SELECT * FROM password_resets WHERE user_id = ? ORDER BY created_at')
    .bind(userId)
    .all<ResetRow>();
  return result.results ?? [];
}

/** 注册一个账号并申请重置，返回 (email 的 user id, 邮件里的明文 token)。 */
async function issueToken(email: string): Promise<{ userId: string; token: string }> {
  await register(email);
  const userId = await userIdOf(email);
  const response = await requestReset(email);
  expect(response.status).toBe(200);
  expect(resetMails()).toHaveLength(1);
  return { userId, token: tokenFromMail(resetMails()[0]) };
}

beforeEach(() => {
  mails = [];
  setEmailEnv({
    EMAIL_PROVIDER: 'resend',
    EMAIL_FROM,
    RESEND_API_KEY: RESEND_KEY,
    RESET_BASE_URL: RESET_BASE,
  });
  stubResend();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  setEmailEnv(ORIGINAL);
});

describe('POST /api/auth/password/request', () => {
  it('不存在的邮箱也 200 {ok:true}，不发信、不落 token', async () => {
    const response = await requestReset('nobody@example.test');
    expect(response.status).toBe(200);
    expect(await readJson(response)).toEqual({ ok: true });
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(resetMails()).toHaveLength(0);

    const count = await env.DB.prepare('SELECT COUNT(*) AS n FROM password_resets').first<{ n: number }>();
    expect(count?.n).toBe(0);
  });

  it('缺邮箱或请求体不是 JSON 同样 200（不建 DO、不报错）', async () => {
    const empty = await postJson('/api/auth/password/request', {});
    expect(empty.status).toBe(200);
    expect(await readJson(empty)).toEqual({ ok: true });

    const junk = await SELF.fetch(`${BASE_URL}/api/auth/password/request`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: 'not-json',
    });
    expect(junk.status).toBe(200);
    expect(await readJson(junk)).toEqual({ ok: true });
    expect(resetMails()).toHaveLength(0);
  });

  it('已注册邮箱发一封 Resend 请求；库里只有 token 哈希、有效期 30 分钟', async () => {
    const email = 'reset-mail@example.test';
    await register(email);
    const userId = await userIdOf(email);

    const response = await requestReset(email);
    expect(response.status).toBe(200);
    expect(await readJson(response)).toEqual({ ok: true });

    expect(resetMails()).toHaveLength(1);
    const mail = resetMails()[0];
    expect(mail.url).toBe('https://api.resend.com/emails');
    expect(mail.authorization).toBe(`Bearer ${RESEND_KEY}`);
    expect(mail.body.from).toBe(EMAIL_FROM);
    expect(mail.body.to).toEqual([email]);
    expect(mail.body.subject).toContain('密码');
    expect(mail.body.html).toContain(`${RESET_BASE}/#/reset?token=`);
    const token = tokenFromMail(mail);
    expect(token).toMatch(/^[0-9a-f]{64}$/);

    const rows = await resetRows(userId);
    expect(rows).toHaveLength(1);
    const row = rows[0];
    expect(row.token_hash).toBe(await sha256Hex(token));
    expect(row.token_hash).not.toContain(token);
    expect(row.used_at).toBeNull();
    expect(row.expires_at - row.created_at).toBe(30 * 60 * 1000);
    // 同一 token 的哈希唯一：库里不会有第二条同哈希
    const duplicated = await env.DB.prepare('SELECT COUNT(*) AS n FROM password_resets WHERE token_hash = ?')
      .bind(row.token_hash)
      .first<{ n: number }>();
    expect(duplicated?.n).toBe(1);

    const audits = await env.DB.prepare('SELECT * FROM audit WHERE user_id = ?').bind(userId).all();
    const auditText = JSON.stringify(audits.results ?? []);
    expect(auditText).toContain('password_reset_requested');
    // 审计里不能出现 token（只允许 user_id）
    expect(auditText).not.toContain(token);
  });

  it('同一邮箱 60 秒内只发一封；冷却窗口过后可以再发', async () => {
    const email = 'cooldown@example.test';
    await register(email);
    const userId = await userIdOf(email);

    expect((await requestReset(email)).status).toBe(200);
    expect(resetMails()).toHaveLength(1);

    const second = await requestReset(email);
    expect(second.status).toBe(200);
    expect(await readJson(second)).toEqual({ ok: true });
    expect(resetMails()).toHaveLength(1);
    expect(await resetRows(userId)).toHaveLength(1);

    // 把最近一条记录的时间往前拨 61 秒，冷却结束，应再发一封（新 token、新行）
    await env.DB.prepare('UPDATE password_resets SET created_at = ? WHERE user_id = ?')
      .bind(Date.now() - 61_000, userId)
      .run();
    expect((await requestReset(email)).status).toBe(200);
    expect(resetMails()).toHaveLength(2);
    expect(tokenFromMail(resetMails()[1])).not.toBe(tokenFromMail(resetMails()[0]));
    expect(await resetRows(userId)).toHaveLength(2);
  });
});

describe('POST /api/auth/password/reset', () => {
  it('token 过期 → 400 invalid_reset_token，旧密码仍可登录', async () => {
    const email = 'expired@example.test';
    const { userId, token } = await issueToken(email);
    await env.DB.prepare('UPDATE password_resets SET expires_at = ? WHERE user_id = ?')
      .bind(Date.now() - 1_000, userId)
      .run();

    const response = await submitReset(token, NEW_PASSWORD);
    expect(response.status).toBe(400);
    expect((await readJson<OkBody>(response)).error).toBe('invalid_reset_token');
    expect(response.headers.get('set-cookie')).toBeNull();

    expect((await login(email, DEFAULT_PASSWORD)).response.status).toBe(200);
    expect((await login(email, NEW_PASSWORD)).response.status).toBe(401);
  });

  it('已用过的 token 再来一次 → 400 invalid_reset_token', async () => {
    const email = 'reuse@example.test';
    const { token } = await issueToken(email);

    const first = await submitReset(token, NEW_PASSWORD);
    expect(first.status).toBe(200);
    expect(await readJson(first)).toEqual({ ok: true });

    const second = await submitReset(token, 'yet another password');
    expect(second.status).toBe(400);
    expect((await readJson<OkBody>(second)).error).toBe('invalid_reset_token');
  });

  it('伪造 / 长度不对的 token 都 → 400 invalid_reset_token', async () => {
    const forged = await submitReset('a'.repeat(64), NEW_PASSWORD);
    expect(forged.status).toBe(400);
    expect((await readJson<OkBody>(forged)).error).toBe('invalid_reset_token');

    const malformed = await submitReset('not-a-token', NEW_PASSWORD);
    expect(malformed.status).toBe(400);
    expect((await readJson<OkBody>(malformed)).error).toBe('invalid_reset_token');

    const missing = await postJson('/api/auth/password/reset', { password: NEW_PASSWORD });
    expect(missing.status).toBe(400);
    expect((await readJson<OkBody>(missing)).error).toBe('invalid_reset_token');
  });

  it('并发用同一 token 只成功一次（另一个密码不会生效）', async () => {
    const email = 'race@example.test';
    const { token } = await issueToken(email);

    const [a, b] = await Promise.all([
      submitReset(token, 'race password one'),
      submitReset(token, 'race password two'),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 400]);
    const failed = a.status === 400 ? a : b;
    expect((await readJson<OkBody>(failed)).error).toBe('invalid_reset_token');

    const statuses = [
      (await login(email, 'race password one')).response.status,
      (await login(email, 'race password two')).response.status,
    ].sort();
    expect(statuses).toEqual([200, 401]);
  });

  it('成功后旧会话全部失效、旧密码不能登录、salt 已换新', async () => {
    const email = 'revoke@example.test';
    const session = await signUp(email);
    const userId = await userIdOf(email);
    const before = await env.DB.prepare('SELECT salt FROM users WHERE id = ?').bind(userId).first<{ salt: string }>();

    // 旧 Cookie 在重置前是可用的
    const devices = await SELF.fetch(`${BASE_URL}/api/devices`, { headers: { cookie: session.cookie } });
    expect(devices.status).toBe(200);

    expect((await requestReset(email)).status).toBe(200);
    const token = tokenFromMail(resetMails()[0]);
    const reset = await submitReset(token, NEW_PASSWORD);
    expect(reset.status).toBe(200);
    expect(await readJson(reset)).toEqual({ ok: true });

    // 旧会话被删掉：Cookie 立刻 401
    const after = await SELF.fetch(`${BASE_URL}/api/devices`, { headers: { cookie: session.cookie } });
    expect(after.status).toBe(401);
    expect((await readJson<OkBody>(after)).error).toBe('unauthorized');

    expect((await login(email, DEFAULT_PASSWORD)).response.status).toBe(401);
    expect((await login(email, NEW_PASSWORD)).response.status).toBe(200);

    const afterSalt = await env.DB.prepare('SELECT salt FROM users WHERE id = ?')
      .bind(userId)
      .first<{ salt: string }>();
    expect(afterSalt?.salt).not.toBe(before?.salt);
    expect(afterSalt?.salt).toMatch(/^[0-9a-f]{32}$/);

    const audit = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM audit WHERE user_id = ? AND action = 'password_reset_done'",
    )
      .bind(userId)
      .first<{ n: number }>();
    expect(audit?.n).toBe(1);
  });

  it('密码太短 → 400 password_too_short，且 token 不会被烧掉', async () => {
    const email = 'weak@example.test';
    const { token } = await issueToken(email);

    const weak = await submitReset(token, '1234567');
    expect(weak.status).toBe(400);
    expect((await readJson<OkBody>(weak)).error).toBe('password_too_short');

    const ok = await submitReset(token, NEW_PASSWORD);
    expect(ok.status).toBe(200);
  });

  it('GET 不被允许', async () => {
    const response = await SELF.fetch(`${BASE_URL}/api/auth/password/reset`);
    expect(response.status).toBe(405);
    expect((await readJson<OkBody>(response)).error).toBe('method_not_allowed');
  });
});

describe('发信失败不影响接口行为', () => {
  it('Resend 返回 500：请求仍 200 {ok:true}', async () => {
    const email = 'smtp500@example.test';
    await register(email);
    stubResend(() => new Response('upstream down', { status: 500 }));

    const response = await requestReset(email);
    expect(response.status).toBe(200);
    expect(await readJson(response)).toEqual({ ok: true });
    expect(resetMails()).toHaveLength(1);
  });

  it('网络异常：请求仍 200 {ok:true}', async () => {
    const email = 'smtpdown@example.test';
    await register(email);
    stubResend(() => {
      throw new Error('network down');
    });

    const response = await requestReset(email);
    expect(response.status).toBe(200);
    expect(await readJson(response)).toEqual({ ok: true });
  });
});

describe('发信未配置', () => {
  it('EMAIL_PROVIDER=off：200、不发信、不落 token', async () => {
    const email = 'off@example.test';
    await register(email);
    const userId = await userIdOf(email);
    setEmailEnv({ EMAIL_PROVIDER: 'off' });

    const response = await requestReset(email);
    expect(response.status).toBe(200);
    expect(await readJson(response)).toEqual({ ok: true });
    expect(resetMails()).toHaveLength(0);
    expect(await resetRows(userId)).toHaveLength(0);
  });

  it('缺 RESET_BASE_URL：同样 200、不发信、不落 token（域名由部署方自己配）', async () => {
    const email = 'nobase@example.test';
    await register(email);
    const userId = await userIdOf(email);
    setEmailEnv({ EMAIL_PROVIDER: 'resend', EMAIL_FROM, RESEND_API_KEY: RESEND_KEY });

    const response = await requestReset(email);
    expect(response.status).toBe(200);
    expect(await readJson(response)).toEqual({ ok: true });
    expect(resetMails()).toHaveLength(0);
    expect(await resetRows(userId)).toHaveLength(0);
  });

  it('选了 resend 但缺 RESEND_API_KEY：同样 200、不发信、不落 token', async () => {
    const email = 'nokey@example.test';
    await register(email);
    const userId = await userIdOf(email);
    setEmailEnv({ EMAIL_PROVIDER: 'resend', EMAIL_FROM });

    const response = await requestReset(email);
    expect(response.status).toBe(200);
    expect(await readJson(response)).toEqual({ ok: true });
    expect(resetMails()).toHaveLength(0);
    expect(await resetRows(userId)).toHaveLength(0);
  });
});
