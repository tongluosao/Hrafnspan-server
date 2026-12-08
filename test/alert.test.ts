import { env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ALERT_DEDUPE_WINDOW_MS,
  RATE_LIMIT_ALERT_THRESHOLD,
  evaluateLoginFailureAlert,
  notifyAlert,
  trackBlockedRequest,
} from '../src/lib/alert';
import type { Env } from '../src/env';

/** 告警用例：无邮件配置只写审计；同 key 15 分钟去重；同 IP 5 分钟 50 次 429；失败率 >80% 且样本 ≥50 触发。 */

const workerEnv = env as unknown as Env;
const mutableEnv = env as unknown as Record<string, string | undefined>;
const ORIGINAL_ALERT_EMAIL = mutableEnv.ALERT_EMAIL;

beforeEach(async () => {
  await env.DB.prepare('DELETE FROM audit').run();
  await env.DB.prepare("DELETE FROM rate_limits WHERE key LIKE 'alert:%'").run();
  mutableEnv.ALERT_EMAIL = 'ops@example.test';
});

afterEach(() => {
  if (ORIGINAL_ALERT_EMAIL === undefined) delete mutableEnv.ALERT_EMAIL;
  else mutableEnv.ALERT_EMAIL = ORIGINAL_ALERT_EMAIL;
});

async function alertAuditCount(): Promise<number> {
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM audit WHERE action = 'alert_triggered'")
    .first<{ n: number }>();
  return Number(row?.n ?? 0);
}

async function insertLogin(action: string, ts: number): Promise<void> {
  await env.DB.prepare('INSERT INTO audit (id, user_id, action, device_id, ts) VALUES (?, NULL, ?, NULL, ?)')
    .bind(crypto.randomUUID(), action, ts)
    .run();
}

describe('notifyAlert', () => {
  it('没有邮件配置时只记审计、不抛错', async () => {
    // 测试环境的 EMAIL_PROVIDER=off（wrangler.toml [vars]），所以走到 email_disabled 分支。
    const result = await notifyAlert(workerEnv, 'warning', '测试告警：D1 延迟升高');
    expect(result.triggered).toBe(true);
    expect(result.deduped).toBe(false);
    expect(result.emailed).toBe(false);
    expect(result.reason).toBe('email_disabled');
    expect(await alertAuditCount()).toBe(1);
  });

  it('同一 key 15 分钟内只处理一次；窗口过后可以再次触发', async () => {
    const now = Date.UTC(2026, 10, 29, 1, 0);
    const first = await notifyAlert(workerEnv, 'critical', '重复告警', { key: 'dedupe:test', now });
    const second = await notifyAlert(workerEnv, 'critical', '重复告警', {
      key: 'dedupe:test',
      now: now + 1_000,
    });
    expect(first.deduped).toBe(false);
    expect(second.deduped).toBe(true);
    expect(second.reason).toBe('deduped');
    expect(await alertAuditCount()).toBe(1);

    const later = await notifyAlert(workerEnv, 'critical', '重复告警', {
      key: 'dedupe:test',
      now: now + ALERT_DEDUPE_WINDOW_MS + 1_000,
    });
    expect(later.deduped).toBe(false);
    expect(await alertAuditCount()).toBe(2);
  });
});

describe('429 告警', () => {
  it('同一 IP 5 分钟内达到阈值触发一次，之后被 15 分钟去重', async () => {
    const now = Date.UTC(2026, 10, 29, 0, 0);
    const ip = '203.0.113.77';

    for (let index = 0; index < RATE_LIMIT_ALERT_THRESHOLD - 1; index += 1) {
      await trackBlockedRequest(workerEnv, ip, now);
    }
    expect(await alertAuditCount()).toBe(0);

    await trackBlockedRequest(workerEnv, ip, now);
    expect(await alertAuditCount()).toBe(1);

    for (let index = 0; index < 5; index += 1) {
      await trackBlockedRequest(workerEnv, ip, now + 1_000);
    }
    expect(await alertAuditCount()).toBe(1);

    // 另一个 IP 自己计数，不会蹭上一个 IP 的阈值。
    for (let index = 0; index < RATE_LIMIT_ALERT_THRESHOLD - 1; index += 1) {
      await trackBlockedRequest(workerEnv, '203.0.113.78', now);
    }
    expect(await alertAuditCount()).toBe(1);
  });
});

describe('登录失败率告警', () => {
  it('失败率 83% 且样本 60 触发；15 分钟内重复评估被去重', async () => {
    const now = Date.now();
    for (let index = 0; index < 10; index += 1) await insertLogin('login', now - 60_000);
    for (let index = 0; index < 50; index += 1) await insertLogin('login_failed', now - 60_000);

    const result = await evaluateLoginFailureAlert(workerEnv, now);
    expect(result.sample).toBe(60);
    expect(result.failures).toBe(50);
    expect(result.rate).toBeCloseTo(50 / 60, 5);
    expect(result.triggered).toBe(true);
    expect(await alertAuditCount()).toBe(1);

    // 同一评估继续超标：去重窗口内不再写审计。
    const again = await evaluateLoginFailureAlert(workerEnv, now + 60_000);
    expect(again.triggered).toBe(true);
    expect(await alertAuditCount()).toBe(1);
  });

  it('样本不足 50 或失败率 ≤80% 不触发', async () => {
    const now = Date.now();
    for (let index = 0; index < 5; index += 1) await insertLogin('login_failed', now - 60_000);
    let result = await evaluateLoginFailureAlert(workerEnv, now);
    expect(result.sample).toBe(5);
    expect(result.triggered).toBe(false);

    await env.DB.prepare('DELETE FROM audit').run();
    for (let index = 0; index < 40; index += 1) await insertLogin('login', now - 60_000);
    for (let index = 0; index < 10; index += 1) await insertLogin('login_failed', now - 60_000);
    result = await evaluateLoginFailureAlert(workerEnv, now);
    expect(result.sample).toBe(50);
    expect(result.rate).toBeCloseTo(0.2, 5);
    expect(result.triggered).toBe(false);
    expect(await alertAuditCount()).toBe(0);
  });
});

/** 配好邮件通道后的去重：确认「15 分钟内只真发一封」，而不是先发再判重。 */
describe('配好邮件通道后的去重（不重复发信）', () => {
  const TOUCHED = ['EMAIL_PROVIDER', 'EMAIL_FROM', 'RESEND_API_KEY'] as const;
  const original: Record<string, string | undefined> = Object.fromEntries(
    TOUCHED.map((key) => [key, mutableEnv[key]]),
  );

  afterEach(() => {
    vi.unstubAllGlobals();
    for (const key of TOUCHED) {
      const value = original[key];
      if (value === undefined) delete mutableEnv[key];
      else mutableEnv[key] = value;
    }
  });

  it('同一 key 15 分钟内只真发一封；第二次返回 deduped 且不再打上游', async () => {
    mutableEnv.EMAIL_PROVIDER = 'resend';
    mutableEnv.EMAIL_FROM = 'Hrafnspan <no-reply@example.test>';
    mutableEnv.RESEND_API_KEY = 're_test_key_not_real';

    const calls: Array<{ url: string; authorization: string | null }> = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), authorization: new Headers(init?.headers).get('authorization') });
      return new Response('{"id":"test"}', { status: 200, headers: { 'content-type': 'application/json' } });
    });

    const now = Date.UTC(2026, 10, 29, 2, 0);
    const first = await notifyAlert(workerEnv, 'critical', '发信去重验证', { key: 'email:dedupe', now });
    expect(first).toMatchObject({ triggered: true, deduped: false, emailed: true, recipients: 1 });

    const second = await notifyAlert(workerEnv, 'critical', '发信去重验证', {
      key: 'email:dedupe',
      now: now + 60_000,
    });
    expect(second).toMatchObject({ triggered: true, deduped: true, emailed: false, reason: 'deduped' });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://api.resend.com/emails');
    expect(calls[0]?.authorization).toBe('Bearer re_test_key_not_real');
    expect(await alertAuditCount()).toBe(1);
  });
});
