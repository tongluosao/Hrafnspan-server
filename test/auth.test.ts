import { env, SELF } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { generateTotp, generateTotpSecret } from '../src/lib/totp';
import { sha256Hex } from '../src/lib/crypto';
import {
  BASE_URL,
  DEFAULT_PASSWORD,
  authedHeaders,
  enableTotp,
  login,
  postJson,
  readJson,
  register,
  signUp,
} from './helpers';

interface ErrorBody {
  ok: boolean;
  error: string;
}

interface UserRow {
  id: string;
  email: string;
  password_hash: string;
  salt: string;
  iterations: number;
  totp_enabled: number;
  recovery_codes_hash: string | null;
}

describe('注册', () => {
  it('首次 201，重复邮箱 409 email_taken（大小写与空格归一化）', async () => {
    const first = await register('dup@example.com');
    expect(first.status).toBe(201);
    const created = await readJson<{ ok: boolean; user: { id: string; email: string } }>(first);
    expect(created.ok).toBe(true);
    expect(created.user.email).toBe('dup@example.com');
    expect(created.user.id.length).toBeGreaterThan(0);

    const second = await register('  Dup@Example.COM ');
    expect(second.status).toBe(409);
    expect((await readJson<ErrorBody>(second)).error).toBe('email_taken');
  });

  it('弱密码 400 password_too_short', async () => {
    const response = await register('weak@example.com', '1234567');
    expect(response.status).toBe(400);
    expect((await readJson<ErrorBody>(response)).error).toBe('password_too_short');
  });

  it('库里只存 PBKDF2 哈希与随机 salt（10 万次，Workers 上限）', async () => {
    await register('hash@example.com');
    const row = await env.DB.prepare(
      'SELECT password_hash, salt, iterations FROM users WHERE email = ?',
    )
      .bind('hash@example.com')
      .first<UserRow>();
    expect(row).not.toBeNull();
    expect(row!.password_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(row!.password_hash).not.toContain(DEFAULT_PASSWORD);
    expect(row!.salt).toMatch(/^[0-9a-f]{32}$/);
    expect(row!.iterations).toBe(100_000);
  });
});

describe('登录', () => {
  it('正确密码：200 + HttpOnly/Secure/SameSite=Lax Cookie + CSRF，正文不含令牌', async () => {
    await register('login@example.com');
    const result = await login('login@example.com');
    expect(result.response.status).toBe(200);
    expect(result.body.ok).toBe(true);
    expect(result.body.user?.email).toBe('login@example.com');
    expect(result.body.session?.csrf).toMatch(/^[0-9a-f]{32}$/);
    expect(result.body.session?.expiresAt).toBeGreaterThan(Date.now());

    const raw = result.response.headers.get('set-cookie') ?? '';
    expect(raw).toContain('orm_session=');
    expect(raw).toContain('HttpOnly');
    expect(raw).toContain('Secure');
    expect(raw).toContain('SameSite=Lax');
    expect(raw).toContain('Max-Age=2592000');
    expect(JSON.stringify(result.body)).not.toContain(result.token);
  });

  it('活动会话续期，连续请求不会重复续期，已过期的会话不能恢复', async () => {
    const session = await signUp('renew@example.com');
    const sessionId = await sha256Hex(session.token);
    const setExpiry = (expiry: number) => env.DB.prepare('UPDATE sessions SET expires_at = ? WHERE id = ?')
      .bind(expiry, sessionId).run();
    const devices = () => SELF.fetch(BASE_URL + '/api/devices', { headers: { cookie: session.cookie } });

    await setExpiry(Date.now() + 60_000);
    const renewed = await devices();
    expect(renewed.status).toBe(200);
    expect(renewed.headers.get('set-cookie')).toContain(`${session.cookie};`);
    expect(renewed.headers.get('set-cookie')).toContain('Max-Age=2592000');
    const row = await env.DB.prepare('SELECT expires_at FROM sessions WHERE id = ?')
      .bind(sessionId).first<{ expires_at: number }>();
    expect(row!.expires_at).toBeGreaterThan(Date.now() + 29 * 86_400_000);
    expect((await devices()).headers.get('set-cookie')).toBeNull();

    await setExpiry(Date.now() - 1000);
    const expired = await devices();
    expect(expired.status).toBe(401);
    expect(expired.headers.get('set-cookie')).toBeNull();
  });

  it('密码错误 401 invalid_credentials，且不返回 Cookie', async () => {
    await register('wrongpw@example.com');
    const result = await login('wrongpw@example.com', 'not-the-password');
    expect(result.response.status).toBe(401);
    expect(result.body.error).toBe('invalid_credentials');
    expect(result.cookie).toBe('');
  });

  it('未知邮箱 401 invalid_credentials', async () => {
    const result = await login('ghost@example.com');
    expect(result.response.status).toBe(401);
    expect(result.body.error).toBe('invalid_credentials');
  });
});

describe('CSRF 与登出', () => {
  it('缺 CSRF / CSRF 错误都 403；带对了才能登出，登出后会话立即失效', async () => {
    const session = await signUp('csrf@example.com');

    const missing = await postJson('/api/auth/logout', {}, { cookie: session.cookie });
    expect(missing.status).toBe(403);
    expect((await readJson<ErrorBody>(missing)).error).toBe('csrf_invalid');

    const wrong = await postJson('/api/auth/logout', {}, {
      cookie: session.cookie,
      'x-csrf-token': 'deadbeef',
    });
    expect(wrong.status).toBe(403);

    const ok = await postJson('/api/auth/logout', {}, authedHeaders(session));
    expect(ok.status).toBe(200);
    const cleared = ok.headers.get('set-cookie') ?? '';
    expect(cleared).toContain('orm_session=;');
    expect(cleared).toContain('Max-Age=0');

    const reused = await postJson('/api/auth/totp/enable', {}, authedHeaders(session));
    expect(reused.status).toBe(401);
  });
});

describe('TOTP', () => {
  it('正确码可完成启用，并能用于登录', async () => {
    const session = await signUp('totp@example.com');
    const { secret, recoveryCodes } = await enableTotp(session, 'totp@example.com');

    expect(secret).toMatch(/^[A-Z2-7]+$/);
    expect(recoveryCodes).toHaveLength(10);
    expect(new Set(recoveryCodes).size).toBe(10);

    const row = await env.DB.prepare('SELECT totp_enabled FROM users WHERE email = ?')
      .bind('totp@example.com')
      .first<{ totp_enabled: number }>();
    expect(row?.totp_enabled).toBe(1);

    const code = await generateTotp(secret);
    const withCode = await login('totp@example.com', DEFAULT_PASSWORD, { totp: code });
    expect(withCode.response.status).toBe(200);
    expect(withCode.body.ok).toBe(true);
  });

  it('启用后不带码登录 401 totp_required', async () => {
    const session = await signUp('totp-required@example.com');
    await enableTotp(session, 'totp-required@example.com');

    const result = await login('totp-required@example.com');
    expect(result.response.status).toBe(401);
    expect(result.body.error).toBe('totp_required');
  });

  it('错误码 401 totp_invalid', async () => {
    const session = await signUp('totp-wrong@example.com');
    const { secret } = await enableTotp(session, 'totp-wrong@example.com');
    // 用另一个 secret 生成的码，保证不是真码
    const wrongCode = await generateTotp(generateTotpSecret());
    const result = await login('totp-wrong@example.com', DEFAULT_PASSWORD, { totp: wrongCode });
    expect(result.response.status).toBe(401);
    expect(result.body.error).toBe('totp_invalid');
    // 真码仍然有效，说明失败没有把什么状态搞坏
    const good = await login('totp-wrong@example.com', DEFAULT_PASSWORD, {
      totp: await generateTotp(secret),
    });
    expect(good.response.status).toBe(200);
  });

  it('过期码（±1 步窗口之外）401 totp_invalid', async () => {
    const session = await signUp('totp-expired@example.com');
    const { secret } = await enableTotp(session, 'totp-expired@example.com');

    const expired = await generateTotp(secret, Date.now() - 5 * 60_000);
    const result = await login('totp-expired@example.com', DEFAULT_PASSWORD, { totp: expired });
    expect(result.response.status).toBe(401);
    expect(result.body.error).toBe('totp_invalid');
  });

  it('启用时校验错码不会把账号标成已启用', async () => {
    const session = await signUp('totp-pending@example.com');
    const enabled = await postJson('/api/auth/totp/enable', {}, authedHeaders(session));
    expect(enabled.status).toBe(200);

    const bad = await postJson(
      '/api/auth/totp/verify',
      { code: '000000' },
      authedHeaders(session),
    );
    expect([400, 401]).toContain(bad.status);

    const row = await env.DB.prepare('SELECT totp_enabled FROM users WHERE email = ?')
      .bind('totp-pending@example.com')
      .first<{ totp_enabled: number }>();
    expect(row?.totp_enabled).toBe(0);

    const stillPasswordOnly = await login('totp-pending@example.com');
    expect(stillPasswordOnly.response.status).toBe(200);
  });
});

describe('恢复码', () => {
  it('一次性：用过的码立即失效，剩余 9 个，库里只有哈希', async () => {
    const email = 'recovery@example.com';
    const session = await signUp(email);
    const { recoveryCodes } = await enableTotp(session, email);
    const first = recoveryCodes[0];

    const used = await postJson('/api/auth/recovery', {
      email,
      password: DEFAULT_PASSWORD,
      code: first,
    });
    expect(used.status).toBe(200);
    const body = await readJson<{
      ok: boolean;
      session: { csrf: string; expiresAt: number };
      remainingRecoveryCodes: number;
    }>(used);
    expect(body.ok).toBe(true);
    expect(body.remainingRecoveryCodes).toBe(9);
    expect(body.session.csrf).toMatch(/^[0-9a-f]{32}$/);
    expect((used.headers.get('set-cookie') ?? '')).toContain('orm_session=');

    const reused = await postJson('/api/auth/recovery', {
      email,
      password: DEFAULT_PASSWORD,
      code: first,
    });
    expect(reused.status).toBe(401);
    expect((await readJson<ErrorBody>(reused)).error).toBe('invalid_recovery_code');

    const row = await env.DB.prepare('SELECT recovery_codes_hash FROM users WHERE email = ?')
      .bind(email)
      .first<{ recovery_codes_hash: string }>();
    const hashes = JSON.parse(row!.recovery_codes_hash) as string[];
    expect(hashes).toHaveLength(9);
    expect(hashes.every((hash) => /^[0-9a-f]{64}$/.test(hash))).toBe(true);
    expect(row!.recovery_codes_hash).not.toContain(first.replace('-', ''));
  });

  it('恢复码 + 错误密码仍然 401 invalid_credentials', async () => {
    const email = 'recovery-pw@example.com';
    const session = await signUp(email);
    const { recoveryCodes } = await enableTotp(session, email);

    const result = await postJson('/api/auth/recovery', {
      email,
      password: 'wrong-password',
      code: recoveryCodes[1],
    });
    expect(result.status).toBe(401);
    expect((await readJson<ErrorBody>(result)).error).toBe('invalid_credentials');

    // 失败不消耗恢复码
    const ok = await postJson('/api/auth/recovery', {
      email,
      password: DEFAULT_PASSWORD,
      code: recoveryCodes[1],
    });
    expect(ok.status).toBe(200);
  });
});
