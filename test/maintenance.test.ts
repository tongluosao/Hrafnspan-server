import { SELF, env } from 'cloudflare:test';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { BASE_URL, authedHeaders, postJson, readJson, signUp } from './helpers';

type MutableEnv = Record<string, string | undefined>;
const mutableEnv = env as unknown as MutableEnv;
const ORIGINAL_RETENTION = mutableEnv.AUDIT_RETENTION_DAYS;

afterEach(() => {
  if (ORIGINAL_RETENTION === undefined) delete mutableEnv.AUDIT_RETENTION_DAYS;
  else mutableEnv.AUDIT_RETENTION_DAYS = ORIGINAL_RETENTION;
});

const DAY = 86_400_000;

/** 同文件共享 D1：文件开头唯一注册的账号才是 bootstrap 管理员。 */
let admin: Awaited<ReturnType<typeof signUp>>;
beforeAll(async () => {
  admin = await signUp('maint-owner@example.com');
});

async function insertAudit(userId: string, ts: number): Promise<string> {
  const id = crypto.randomUUID();
  await env.DB.prepare('INSERT INTO audit (id, user_id, action, device_id, ts) VALUES (?, ?, ?, NULL, ?)')
    .bind(id, userId, 'device_added', ts)
    .run();
  return id;
}

async function auditExists(id: string): Promise<boolean> {
  const row = await env.DB.prepare('SELECT id FROM audit WHERE id = ?').bind(id).first<{ id: string }>();
  return row !== null;
}

interface CleanupBody {
  ok: boolean;
  retentionDays: number;
  cutoff: number;
  dryRun: boolean;
  deleted: { audit: number; sessions: number; invites: number };
}

async function cleanup(
  session: Awaited<ReturnType<typeof signUp>>,
  body: Record<string, unknown> = {},
): Promise<{ response: Response; body: CleanupBody }> {
  const response = await postJson('/api/admin/cleanup', body, authedHeaders(session));
  return { response, body: await readJson<CleanupBody>(response) };
}

describe('维护清理（审计保留期）', () => {
  it('默认保留 90 天：超期审计被删，未超期保留', async () => {
    const userId = admin.body.user?.id ?? '';
    const old = await insertAudit(userId, Date.now() - 91 * DAY);
    const recent = await insertAudit(userId, Date.now() - 89 * DAY);

    const { response, body } = await cleanup(admin);
    expect(response.status).toBe(200);
    expect(body.retentionDays).toBe(90);
    expect(body.dryRun).toBe(false);
    expect(body.deleted.audit).toBeGreaterThanOrEqual(1);
    expect(await auditExists(old)).toBe(false);
    expect(await auditExists(recent)).toBe(true);
  });

  it('AUDIT_RETENTION_DAYS 可配置，非法值回落 90', async () => {
    const userId = admin.body.user?.id ?? '';

    mutableEnv.AUDIT_RETENTION_DAYS = '30';
    const young = await insertAudit(userId, Date.now() - 31 * DAY);
    const kept = await insertAudit(userId, Date.now() - 29 * DAY);
    const custom = await cleanup(admin);
    expect(custom.body.retentionDays).toBe(30);
    expect(await auditExists(young)).toBe(false);
    expect(await auditExists(kept)).toBe(true);

    mutableEnv.AUDIT_RETENTION_DAYS = 'not-a-number';
    const fallback = await cleanup(admin);
    expect(fallback.body.retentionDays).toBe(90);

    mutableEnv.AUDIT_RETENTION_DAYS = '0';
    expect((await cleanup(admin)).body.retentionDays).toBe(90);

    mutableEnv.AUDIT_RETENTION_DAYS = '99999';
    expect((await cleanup(admin)).body.retentionDays).toBe(90);
  });

  it('dryRun 只统计不删除', async () => {
    const userId = admin.body.user?.id ?? '';
    const old = await insertAudit(userId, Date.now() - 120 * DAY);

    const dry = await cleanup(admin, { dryRun: true });
    expect(dry.response.status).toBe(200);
    expect(dry.body.dryRun).toBe(true);
    expect(dry.body.deleted.audit).toBeGreaterThanOrEqual(1);
    expect(await auditExists(old)).toBe(true);

    const real = await cleanup(admin);
    expect(real.body.deleted.audit).toBeGreaterThanOrEqual(1);
    expect(await auditExists(old)).toBe(false);
  });

  it('顺带清 7 天前的会话索引与 30 天前创建的邀请码', async () => {
    const userId = admin.body.user?.id ?? '';
    const now = Date.now();

    const oldSessionId = crypto.randomUUID();
    const freshSessionId = crypto.randomUUID();
    for (const [id, createdAt] of [
      [oldSessionId, now - 8 * DAY],
      [freshSessionId, now - 1 * DAY],
    ] as const) {
      await env.DB.prepare(
        'INSERT INTO rendezvous_sessions (id, user_id, initiator_device_id, target_device_id, state, created_at, deadline, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
        .bind(id, userId, 'dev-a', 'dev-b', 'closed', createdAt, createdAt + 60_000, createdAt)
        .run();
    }
    const oldInviteId = crypto.randomUUID();
    const freshInviteId = crypto.randomUUID();
    for (const [id, createdAt] of [
      [oldInviteId, now - 31 * DAY],
      [freshInviteId, now - 1 * DAY],
    ] as const) {
      await env.DB.prepare(
        'INSERT INTO invite_codes (id, code_hash, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?)',
      )
        .bind(id, 'hash-' + id, userId, createdAt, createdAt + DAY)
        .run();
    }

    const { body } = await cleanup(admin);
    expect(body.deleted.sessions).toBeGreaterThanOrEqual(1);
    expect(body.deleted.invites).toBeGreaterThanOrEqual(1);

    const oldSession = await env.DB.prepare('SELECT id FROM rendezvous_sessions WHERE id = ?')
      .bind(oldSessionId)
      .first<{ id: string }>();
    const freshSession = await env.DB.prepare('SELECT id FROM rendezvous_sessions WHERE id = ?')
      .bind(freshSessionId)
      .first<{ id: string }>();
    const oldInvite = await env.DB.prepare('SELECT id FROM invite_codes WHERE id = ?')
      .bind(oldInviteId)
      .first<{ id: string }>();
    const freshInvite = await env.DB.prepare('SELECT id FROM invite_codes WHERE id = ?')
      .bind(freshInviteId)
      .first<{ id: string }>();

    expect(oldSession).toBeNull();
    expect(freshSession).not.toBeNull();
    expect(oldInvite).toBeNull();
    expect(freshInvite).not.toBeNull();
  });

  it('权限：未登录 401、缺 CSRF 403、非管理员 403、GET 405', async () => {
    const staff = await signUp('maint-staff@example.com');

    const unauth = await SELF.fetch(BASE_URL + '/api/admin/cleanup', { method: 'POST' });
    expect(unauth.status).toBe(401);

    const noCsrf = await SELF.fetch(BASE_URL + '/api/admin/cleanup', {
      method: 'POST',
      headers: { cookie: admin.cookie },
    });
    expect(noCsrf.status).toBe(403);

    const denied = await postJson('/api/admin/cleanup', {}, authedHeaders(staff));
    expect(denied.status).toBe(403);
    expect((await readJson<{ error: string }>(denied)).error).toBe('admin_required');

    const wrongMethod = await SELF.fetch(BASE_URL + '/api/admin/cleanup', {
      headers: { cookie: admin.cookie },
    });
    expect(wrongMethod.status).toBe(405);
  });
});