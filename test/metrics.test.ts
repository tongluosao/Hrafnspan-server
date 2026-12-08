import { SELF, env } from 'cloudflare:test';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { METRICS_WINDOW_MS } from '../src/api/metrics';
import { PRESENCE_TTL_MS } from '../src/device-do';
import type { Env } from '../src/env';
import { BASE_URL, authedHeaders, readJson, signUp } from './helpers';

/** GET /api/admin/metrics：24h 窗口按 action 统计、窗口外不计、在线数按 last_seen 90s、备份取最后成功、权限 401/403/405。 */

interface MetricsBody {
  ok: boolean;
  generatedAt: number;
  window: { from: number; to: number; hours: number };
  login: { success: number; failed: number; failureRate: number | null };
  rateLimited: number;
  registrations: number;
  emailVerified: number;
  devices: { online: number; total: number; presenceTtlSeconds: number };
  backup: { configured: boolean; lastSuccessAt: number | null; lastSuccessAgeSeconds: number | null };
}

const workerEnv = env as unknown as Env;
const mutable = env as unknown as Record<string, unknown>;
const ORIGINAL_BUCKET = mutable.BACKUP_BUCKET;

let admin: Awaited<ReturnType<typeof signUp>>;
let staff: Awaited<ReturnType<typeof signUp>>;

beforeAll(async () => {
  // 同一个文件共享 D1：第一个注册的账号才是 bootstrap 管理员。
  admin = await signUp('metrics-owner@example.com');
  staff = await signUp('metrics-staff@example.com');
});

beforeEach(async () => {
  await env.DB.prepare('DELETE FROM audit').run();
  await env.DB.prepare('DELETE FROM devices').run();
});

async function insertAudit(action: string, ts: number, userId = admin.body.user?.id ?? ''): Promise<void> {
  await env.DB.prepare('INSERT INTO audit (id, user_id, action, device_id, ts) VALUES (?, ?, ?, NULL, ?)')
    .bind(crypto.randomUUID(), userId, action, ts)
    .run();
}

async function insertDevice(
  id: string,
  pubkey: string,
  lastSeen: number | null,
  revokedAt: number | null,
): Promise<void> {
  await env.DB.prepare(
    'INSERT INTO devices (id, user_id, pubkey, name, created_at, last_seen, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  )
    .bind(id, admin.body.user?.id ?? '', pubkey, id, Date.now() - 60_000, lastSeen, revokedAt)
    .run();
}

function getMetrics(headers: Record<string, string> = {}): Promise<Response> {
  return SELF.fetch(BASE_URL + '/api/admin/metrics', { headers });
}

describe('GET /api/admin/metrics', () => {
  it('统计 24h 内的登录/429/注册/验证，在线设备按 90s 口径，备份取最近一次成功', async () => {
    const now = Date.now();
    const seeded: Array<[string, number]> = [
      ['login', 3],
      ['login_totp', 1],
      ['login_failed', 2],
      ['login_totp_failed', 1],
      ['login_rate_limited', 4],
      ['register', 1],
      ['email_verified', 1],
    ];
    for (const [action, count] of seeded) {
      for (let index = 0; index < count; index += 1) await insertAudit(action, now - 5 * 60_000);
    }
    // 窗口外：不计数（备份的「最后成功时间」独立于 24h 窗口，见下一个断言）。
    await insertAudit('login', now - 25 * 3_600_000);
    await insertAudit('backup_completed', now - 3_600_000);
    await insertAudit('backup_completed', now - 7_200_000);

    await insertDevice('metrics-online', 'pk-online', now - 10_000, null);
    await insertDevice('metrics-stale', 'pk-stale', now - 10 * 60_000, null);
    await insertDevice('metrics-revoked', 'pk-revoked', now - 10_000, now - 5_000);

    const response = await getMetrics(authedHeaders(admin));
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const body = await readJson<MetricsBody>(response);

    expect(body.ok).toBe(true);
    expect(body.window.hours).toBe(24);
    expect(body.window.to).toBe(body.generatedAt);
    expect(body.window.from).toBe(body.generatedAt - METRICS_WINDOW_MS);

    expect(body.login.success).toBe(4); // login 3 + login_totp 1
    expect(body.login.failed).toBe(3); // login_failed 2 + login_totp_failed 1
    expect(body.login.failureRate).toBe(0.4286);
    expect(body.rateLimited).toBe(4);
    expect(body.registrations).toBe(1);
    expect(body.emailVerified).toBe(1);

    expect(body.devices.online).toBe(1); // 吊销的那台不算，10 分钟前活跃的不算
    expect(body.devices.total).toBe(2);
    expect(body.devices.presenceTtlSeconds).toBe(PRESENCE_TTL_MS / 1000);

    expect(body.backup.lastSuccessAt).toBe(now - 3_600_000);
    expect(body.backup.lastSuccessAgeSeconds).toBeGreaterThanOrEqual(3_600);
    expect(body.backup.lastSuccessAgeSeconds).toBeLessThan(3_610);
    expect(body.backup.configured).toBe(false); // 测试环境没有 BACKUP_BUCKET
  });

  it('没有任何事件时返回全 0 与 backup=null（不伪装成「有数据」）', async () => {
    const body = await readJson<MetricsBody>(await getMetrics(authedHeaders(admin)));
    expect(body.login).toEqual({ success: 0, failed: 0, failureRate: null });
    expect(body.rateLimited).toBe(0);
    expect(body.registrations).toBe(0);
    expect(body.emailVerified).toBe(0);
    expect(body.devices).toEqual({ online: 0, total: 0, presenceTtlSeconds: 90 });
    expect(body.backup).toEqual({ configured: false, lastSuccessAt: null, lastSuccessAgeSeconds: null });
  });

  it('BACKUP_BUCKET 绑定时 configured=true', async () => {
    mutable.BACKUP_BUCKET = {} as R2Bucket;
    try {
      const body = await readJson<MetricsBody>(await getMetrics(authedHeaders(admin)));
      expect(body.backup.configured).toBe(true);
    } finally {
      mutable.BACKUP_BUCKET = ORIGINAL_BUCKET;
      if (ORIGINAL_BUCKET === undefined) delete mutable.BACKUP_BUCKET;
    }
  });

  it('权限：未登录 401、非管理员 403 admin_required、非 GET 405', async () => {
    const anonymous = await getMetrics();
    expect(anonymous.status).toBe(401);

    const denied = await getMetrics(authedHeaders(staff));
    expect(denied.status).toBe(403);
    expect((await readJson<{ error: string }>(denied)).error).toBe('admin_required');

    const wrongMethod = await SELF.fetch(BASE_URL + '/api/admin/metrics', {
      method: 'POST',
      headers: authedHeaders(admin),
    });
    expect(wrongMethod.status).toBe(405);
    expect((await readJson<{ error: string }>(wrongMethod)).error).toBe('method_not_allowed');
  });
});
