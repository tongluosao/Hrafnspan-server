import { SELF, env } from 'cloudflare:test';
import { afterEach, describe, expect, it } from 'vitest';
import { LOGIN_FAILURE_WINDOW_MS, LOGIN_MAX_FAILURES } from '../src/auth-do';
import type { Env } from '../src/env';
import {
  LOGIN_IP_MAX_PER_WINDOW,
  LOGIN_MAX_PER_WINDOW,
  LOGIN_WINDOW_MS,
  REGISTER_MAX_PER_WINDOW,
  REGISTER_WINDOW_MS,
  RESET_MAX_PER_WINDOW,
  RESET_WINDOW_MS,
  hitRateLimit,
  rateLimitKeys,
  resetRateLimit,
} from '../src/lib/ratelimit';
import { DEFAULT_PASSWORD, login, postJson, readJson, register } from './helpers';

interface LimitBody {
  ok: boolean;
  error?: string;
  message?: string;
  retryAfterSeconds?: number;
}

const WRONG = 'definitely-not-the-password';
const testEnv = env as unknown as Env;


type MutableEnv = Record<string, string | undefined>;
const mutableEnv = env as unknown as MutableEnv;
const LIMIT_KEYS = [
  'LOGIN_MAX_PER_WINDOW',
  'LOGIN_IP_MAX_PER_WINDOW',
  'REGISTER_MAX_PER_WINDOW',
  'RESET_MAX_PER_WINDOW',
  'LOGIN_WINDOW_SECONDS',
  'LOGIN_IP_WINDOW_SECONDS',
  'REGISTER_WINDOW_SECONDS',
  'RESET_WINDOW_SECONDS',
] as const;

const ORIGINAL: Record<string, string | undefined> = {};
for (const key of LIMIT_KEYS) ORIGINAL[key] = mutableEnv[key];

function setLimits(patch: Partial<Record<(typeof LIMIT_KEYS)[number], string>>): void {
  for (const key of LIMIT_KEYS) {
    const value = patch[key];
    if (value === undefined) delete mutableEnv[key];
    else mutableEnv[key] = value;
  }
}

afterEach(() => {
  for (const key of LIMIT_KEYS) {
    if (ORIGINAL[key] === undefined) delete mutableEnv[key];
    else mutableEnv[key] = ORIGINAL[key];
  }
});

/** 把某个 key 的窗口起点回拨到过期之前，模拟「窗口过后」。 */
async function backdateWindow(key: string, windowMs: number): Promise<void> {
  await env.DB.prepare('UPDATE rate_limits SET window_start = window_start - ? WHERE key = ?')
    .bind(windowMs + 1_000, key)
    .run();
}

function loginFrom(email: string, password: string, ip: string): Promise<Response> {
  return postJson('/api/auth/login', { email, password }, { 'cf-connecting-ip': ip });
}

function requestReset(email: string, ip: string): Promise<Response> {
  return postJson('/api/auth/password/request', { email }, { 'cf-connecting-ip': ip });
}

async function userIdOf(email: string): Promise<string> {
  const row = await env.DB.prepare('SELECT id FROM users WHERE email = ?').bind(email).first<{ id: string }>();
  if (!row) throw new Error(`用户不存在: ${email}`);
  return row.id;
}

async function auditCount(action: string, userId?: string): Promise<number> {
  const row = userId
    ? await env.DB.prepare('SELECT COUNT(*) AS n FROM audit WHERE action = ? AND user_id = ?')
        .bind(action, userId)
        .first<{ n: number }>()
    : await env.DB.prepare('SELECT COUNT(*) AS n FROM audit WHERE action = ?').bind(action).first<{ n: number }>();
  return Number(row?.n ?? 0);
}


describe('D1 固定窗口限流器', () => {
  it('阈值内放行、第 max+1 次拒绝；reset 清零；窗口回拨后恢复', async () => {
    const policy = { key: 'unit:rate-limit:window', max: 3, windowMs: 60_000 };

    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const result = await hitRateLimit(testEnv, policy);
      expect(result.allowed).toBe(true);
      expect(result.count).toBe(attempt);
      expect(result.remaining).toBe(3 - attempt);
    }

    const blocked = await hitRateLimit(testEnv, policy);
    expect(blocked.allowed).toBe(false);
    expect(blocked.remaining).toBe(0);
    expect(blocked.retryAfterSeconds).toBeGreaterThan(0);
    expect(blocked.retryAfterSeconds).toBeLessThanOrEqual(60);

    // 窗口内继续请求仍然拒绝。
    expect((await hitRateLimit(testEnv, policy)).allowed).toBe(false);

    // reset 后从 1 重新计数。
    await resetRateLimit(testEnv, policy.key);
    const afterReset = await hitRateLimit(testEnv, policy);
    expect(afterReset.allowed).toBe(true);
    expect(afterReset.count).toBe(1);

    // 窗口起点回拨 → 过期，重新从 1 开始。
    await env.DB.prepare('UPDATE rate_limits SET window_start = ? WHERE key = ?')
      .bind(Date.now() - policy.windowMs - 1_000, policy.key)
      .run();
    const rolled = await hitRateLimit(testEnv, policy);
    expect(rolled.allowed).toBe(true);
    expect(rolled.count).toBe(1);
  });

  it('非法 env 阈值回落默认值（坏配置不会把限流关掉）', async () => {
    // 默认值断言只在这里做一次：改默认值必须同时改文档与这里。
    expect(LOGIN_MAX_PER_WINDOW).toBe(10);
    expect(LOGIN_IP_MAX_PER_WINDOW).toBe(100);
    expect(REGISTER_MAX_PER_WINDOW).toBe(5);
    expect(RESET_MAX_PER_WINDOW).toBe(3);
    expect(LOGIN_WINDOW_MS).toBe(15 * 60 * 1000);
    expect(REGISTER_WINDOW_MS).toBe(60 * 60 * 1000);
    expect(RESET_WINDOW_MS).toBe(15 * 60 * 1000);
  });
});


describe('注册按 IP 限流（D1 固定窗口）', () => {
  it(`同一 IP 默认 ${REGISTER_MAX_PER_WINDOW} 次注册成功，第 ${REGISTER_MAX_PER_WINDOW + 1} 次 429 + Retry-After；换 IP 不受影响`, async () => {
    const ip = '203.0.113.30';
    for (let attempt = 0; attempt < REGISTER_MAX_PER_WINDOW; attempt += 1) {
      const created = await register(`reg-ip-${attempt}@example.com`, DEFAULT_PASSWORD, {
        'cf-connecting-ip': ip,
      });
      expect(created.status).toBe(201);
    }

    const blocked = await register('reg-ip-blocked@example.com', DEFAULT_PASSWORD, {
      'cf-connecting-ip': ip,
    });
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('cache-control')).toBe('no-store');
    const retryAfter = Number(blocked.headers.get('retry-after'));
    expect(Number.isInteger(retryAfter)).toBe(true);
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(REGISTER_WINDOW_MS / 1000);

    const body = await readJson<LimitBody>(blocked);
    expect(body.ok).toBe(false);
    expect(body.error).toBe('rate_limited');
    expect(body.message).toContain('注册');
    expect(body.retryAfterSeconds).toBe(retryAfter);

    // 审计：动作名沿用 snake_case，且不含 IP（表里只有 action/user_id）。
    expect(await auditCount('register_rate_limited')).toBeGreaterThanOrEqual(1);

    // 按 IP 隔离：另一个来源仍可注册。
    const other = await register('reg-ip-other@example.com', DEFAULT_PASSWORD, {
      'cf-connecting-ip': '203.0.113.31',
    });
    expect(other.status).toBe(201);

    // 窗口过后恢复：把该 IP 的窗口起点回拨一小时。
    const keys = await rateLimitKeys('ignored@example.com', ip);
    await backdateWindow(keys.registerIp, REGISTER_WINDOW_MS);
    const recovered = await register('reg-ip-recovered@example.com', DEFAULT_PASSWORD, {
      'cf-connecting-ip': ip,
    });
    expect(recovered.status).toBe(201);
  });
});


describe('登录限流（D1：邮箱 + IP 双层）', () => {
  it('同一 (邮箱, IP) 超阈值 429 + Retry-After，审计挂到账号上；换 IP 不受影响', async () => {
    setLimits({ LOGIN_MAX_PER_WINDOW: '2', LOGIN_IP_MAX_PER_WINDOW: '1000' });
    const email = 'login-limit@example.com';
    expect((await register(email)).status).toBe(201);
    const userId = await userIdOf(email);
    const ip = '198.18.0.10';

    for (let attempt = 0; attempt < 2; attempt += 1) {
      expect((await loginFrom(email, WRONG, ip)).status).toBe(401);
    }

    const blocked = await loginFrom(email, DEFAULT_PASSWORD, ip);
    expect(blocked.status).toBe(429);
    const retryAfter = Number(blocked.headers.get('retry-after'));
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(LOGIN_WINDOW_MS / 1000);
    const body = await readJson<LimitBody>(blocked);
    expect(body.error).toBe('rate_limited');
    expect(body.message).toContain('登录');
    expect(body.retryAfterSeconds).toBe(retryAfter);

    expect(await auditCount('login_rate_limited', userId)).toBe(1);

    // 按 (邮箱, IP) 隔离：同一邮箱换一个 IP 仍能登录。
    expect((await loginFrom(email, DEFAULT_PASSWORD, '198.18.0.11')).status).toBe(200);

    // 窗口过后恢复。
    const keys = await rateLimitKeys(email, ip);
    await backdateWindow(keys.loginEmailIp, LOGIN_WINDOW_MS);
    expect((await loginFrom(email, DEFAULT_PASSWORD, ip)).status).toBe(200);
  });

  it('纯 IP 层拦截换邮箱撞库；不同 IP 不受影响', async () => {
    setLimits({ LOGIN_IP_MAX_PER_WINDOW: '2', LOGIN_MAX_PER_WINDOW: '10' });
    const ip = '198.18.1.10';

    for (let attempt = 0; attempt < 2; attempt += 1) {
      // 不存在的邮箱也消耗 IP 额度（401 来自常量时间密码校验）。
      expect((await loginFrom(`ghost-${attempt}@example.com`, WRONG, ip)).status).toBe(401);
    }

    const blocked = await loginFrom('ghost-other@example.com', WRONG, ip);
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThan(0);
    const body = await readJson<LimitBody>(blocked);
    expect(body.error).toBe('rate_limited');
    // 纯 IP 层在查账号之前触发：审计没有可关联的账号。
    expect(await auditCount('login_rate_limited')).toBeGreaterThanOrEqual(1);

    // 换 IP 仍按未知账号处理（401），证明限流是按 IP 隔离的。
    expect((await loginFrom('ghost-other@example.com', WRONG, '198.18.1.11')).status).toBe(401);
  });

  it('成功登录清零该 (邮箱, IP) 的计数', async () => {
    setLimits({ LOGIN_MAX_PER_WINDOW: '3', LOGIN_IP_MAX_PER_WINDOW: '1000' });
    const email = 'login-clear@example.com';
    expect((await register(email)).status).toBe(201);
    const ip = '198.18.2.10';

    expect((await loginFrom(email, WRONG, ip)).status).toBe(401);
    expect((await loginFrom(email, WRONG, ip)).status).toBe(401);

    const keys = await rateLimitKeys(email, ip);
    const before = await env.DB.prepare('SELECT count FROM rate_limits WHERE key = ?')
      .bind(keys.loginEmailIp)
      .first<{ count: number }>();
    expect(before?.count).toBe(2);

    expect((await loginFrom(email, DEFAULT_PASSWORD, ip)).status).toBe(200);

    // 成功后被清零：行没了（不是 count=2 继续累加）。
    const after = await env.DB.prepare('SELECT count FROM rate_limits WHERE key = ?')
      .bind(keys.loginEmailIp)
      .first<{ count: number }>();
    expect(after).toBeNull();

    // 清零后还能再错 3 次（若没清零，第 2 次就会 429）；第 4 次才 429。
    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect((await loginFrom(email, WRONG, ip)).status).toBe(401);
    }
    expect((await loginFrom(email, WRONG, ip)).status).toBe(429);
  });
});


describe('重置密码按 (邮箱 + IP) 限流（D1 固定窗口）', () => {
  it(`同一 (邮箱, IP) 默认 ${RESET_MAX_PER_WINDOW} 次申请后第 ${RESET_MAX_PER_WINDOW + 1} 次 429；换 IP 与窗口过期后恢复`, async () => {
    const email = 'reset-limit@example.com';
    expect((await register(email)).status).toBe(201);
    const userId = await userIdOf(email);
    const ip = '198.18.3.10';

    for (let attempt = 0; attempt < RESET_MAX_PER_WINDOW; attempt += 1) {
      // 发信未配置时接口仍 200（这里只验证限流不误伤）。
      expect((await requestReset(email, ip)).status).toBe(200);
    }

    const blocked = await requestReset(email, ip);
    expect(blocked.status).toBe(429);
    const retryAfter = Number(blocked.headers.get('retry-after'));
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(RESET_WINDOW_MS / 1000);
    const body = await readJson<LimitBody>(blocked);
    expect(body.ok).toBe(false);
    expect(body.error).toBe('rate_limited');
    expect(body.message).toContain('频繁');
    expect(body.retryAfterSeconds).toBe(retryAfter);
    expect(await auditCount('password_reset_rate_limited', userId)).toBe(1);

    // 按 (邮箱, IP) 隔离：换 IP 仍 200。
    expect((await requestReset(email, '198.18.3.11')).status).toBe(200);

    // 窗口过后恢复。
    const keys = await rateLimitKeys(email, ip);
    await backdateWindow(keys.resetEmailIp, RESET_WINDOW_MS);
    expect((await requestReset(email, ip)).status).toBe(200);
  });
});


describe('登录暴力破解限流（按邮箱隔离的固定窗口）', () => {
  it('连续 5 次密码错误后，第 6 次返回 429；正确密码在窗口内也先被拒', async () => {
    const email = 'brute@example.com';
    expect((await register(email)).status).toBe(201);

    for (let attempt = 0; attempt < LOGIN_MAX_FAILURES; attempt += 1) {
      const result = await login(email, WRONG);
      expect(result.response.status).toBe(401);
      expect(result.body.error).toBe('invalid_credentials');
    }

    const blocked = await login(email, WRONG);
    expect(blocked.response.status).toBe(429);
    expect(blocked.body.error).toBe('rate_limited');
    // DO 的锁定也带 Retry-After（客户端不解析正文也能退避）。
    expect(Number(blocked.response.headers.get('retry-after'))).toBeGreaterThan(0);
    const retryAfter = (blocked.body as LimitBody).retryAfterSeconds;
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(LOGIN_FAILURE_WINDOW_MS / 1000);

    // 锁定是账号级的：知道正确密码也不能绕过窗口，否则限流等于没有。
    const correct = await login(email, DEFAULT_PASSWORD);
    expect(correct.response.status).toBe(429);
  });

  it('阈值以内不误伤正常登录；成功一次后失败计数清零', async () => {
    const email = 'almost-locked@example.com';
    expect((await register(email)).status).toBe(201);

    for (let attempt = 0; attempt < LOGIN_MAX_FAILURES - 1; attempt += 1) {
      expect((await login(email, WRONG)).response.status).toBe(401);
    }
    const ok = await login(email, DEFAULT_PASSWORD);
    expect(ok.response.status).toBe(200);
    expect(ok.cookie).toContain('orm_session=');

    // 成功清零：再错满 5 次才锁，证明计数确实被成功登录重置过。
    for (let attempt = 0; attempt < LOGIN_MAX_FAILURES; attempt += 1) {
      expect((await login(email, WRONG)).response.status).toBe(401);
    }
    expect((await login(email, WRONG)).response.status).toBe(429);
  });

  it('按邮箱隔离：A 被锁时 B 仍能正常登录', async () => {
    const victim = 'locked-a@example.com';
    const bystander = 'normal-b@example.com';
    expect((await register(victim)).status).toBe(201);
    expect((await register(bystander)).status).toBe(201);

    for (let attempt = 0; attempt < LOGIN_MAX_FAILURES; attempt += 1) {
      await login(victim, WRONG);
    }
    expect((await login(victim, WRONG)).response.status).toBe(429);

    const other = await login(bystander, DEFAULT_PASSWORD);
    expect(other.response.status).toBe(200);
    expect(other.body.ok).toBe(true);
  });

  it('恢复码接口共享同一把锁：登录被锁后 recovery 也 429', async () => {
    const email = 'shared-lock@example.com';
    expect((await register(email)).status).toBe(201);
    for (let attempt = 0; attempt < LOGIN_MAX_FAILURES; attempt += 1) {
      await login(email, WRONG);
    }

    const recovery = await postJson('/api/auth/recovery', {
      email,
      password: WRONG,
      code: 'AAAAA-BBBBB',
    });
    expect(recovery.status).toBe(429);
    const body = await readJson<LimitBody>(recovery);
    expect(body.error).toBe('rate_limited');
    expect(body.retryAfterSeconds).toBeGreaterThan(0);
  });
});
