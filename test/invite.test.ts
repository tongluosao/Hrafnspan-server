import { SELF, env } from 'cloudflare:test';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { hashInviteCode } from '../src/lib/invite';
import {
  BASE_URL,
  DEFAULT_PASSWORD,
  authedHeaders,
  login,
  nextTestIp,
  postJson,
  readJson,
  signUp,
} from './helpers';
import type { LoginResult } from './helpers';

/** 生产配置里 ALLOW_REGISTRATION 可能 off；这里临时改运行时 env 验证「关闸 + 邀请码」，用完还原。 */
type MutableEnv = Record<string, string | undefined>;
const mutableEnv = env as unknown as MutableEnv;
const ORIGINAL_REGISTRATION = mutableEnv.ALLOW_REGISTRATION;
const ORIGINAL_ADMIN_EMAILS = mutableEnv.ADMIN_EMAILS;

afterEach(() => {
  mutableEnv.ALLOW_REGISTRATION = ORIGINAL_REGISTRATION;
  if (ORIGINAL_ADMIN_EMAILS === undefined) delete mutableEnv.ADMIN_EMAILS;
  else mutableEnv.ADMIN_EMAILS = ORIGINAL_ADMIN_EMAILS;
});

/** 同文件共享 D1：只在开头建一个管理员账号，后面用例复用它。 */
let owner: LoginResult;

beforeAll(async () => {
  owner = await signUp('inv-owner@example.com');
});

interface CreatedInvite {
  id: string;
  code: string;
  createdAt: number;
  expiresAt: number;
}

interface InviteList {
  ok: boolean;
  invites: { id: string; status: string; usedAt: number | null; expiresAt: number }[];
}

async function createInvite(
  session: LoginResult,
  body: Record<string, unknown> = {},
): Promise<{ response: Response; invite: CreatedInvite; error?: string }> {
  const response = await postJson('/api/invites', body, authedHeaders(session));
  const payload = await readJson<{ ok: boolean; error?: string; invite?: CreatedInvite }>(response);
  return { response, invite: payload.invite as CreatedInvite, error: payload.error };
}

function registerWithInvite(email: string, inviteCode?: string): Promise<Response> {
  const body: Record<string, unknown> = { email, password: DEFAULT_PASSWORD };
  if (inviteCode !== undefined) body.inviteCode = inviteCode;
  return postJson('/api/auth/register', body, { 'cf-connecting-ip': nextTestIp() });
}

async function listInvites(session: LoginResult): Promise<InviteList> {
  const response = await SELF.fetch(BASE_URL + '/api/invites', { headers: { cookie: session.cookie } });
  expect(response.status).toBe(200);
  return readJson<InviteList>(response);
}

const INVITE_CODE_PATTERN = /^[2-9A-HJKMNP-Z]{4}(-[2-9A-HJKMNP-Z]{4}){4}$/;

describe('邀请码', () => {
  it('关闸时无码 403 registration_closed；凭码注册 201；同码再用 409 invite_used', async () => {
    const { response, invite } = await createInvite(owner);
    expect(response.status).toBe(201);
    expect(invite.code).toMatch(INVITE_CODE_PATTERN);
    expect(invite.expiresAt).toBeGreaterThan(Date.now());

    try {
      mutableEnv.ALLOW_REGISTRATION = 'off';

      const noCode = await registerWithInvite('inv-nocode@example.com');
      expect(noCode.status).toBe(403);
      expect((await readJson<{ error: string }>(noCode)).error).toBe('registration_closed');

      // 小写 + 去掉分隔符也要能兑换（规范化只认 31 字母表）。
      const messy = invite.code.replace(/-/g, '').toLowerCase();
      const withCode = await registerWithInvite('inv-user@example.com', messy);
      expect(withCode.status).toBe(201);
      const created = await readJson<{ ok: boolean; user: { id: string; email: string } }>(withCode);
      expect(created.user.email).toBe('inv-user@example.com');

      const signedIn = await login('inv-user@example.com');
      expect(signedIn.response.status).toBe(200);

      const reused = await registerWithInvite('inv-user2@example.com', invite.code);
      expect(reused.status).toBe(409);
      expect((await readJson<{ error: string }>(reused)).error).toBe('invite_used');
    } finally {
      mutableEnv.ALLOW_REGISTRATION = ORIGINAL_REGISTRATION;
    }
  });

  it('乱码 403 invite_invalid；过期码 403 invite_expired', async () => {
    const { invite } = await createInvite(owner);

    try {
      mutableEnv.ALLOW_REGISTRATION = 'off';

      const garbage = await registerWithInvite('inv-garbage@example.com', 'ZZZZ-ZZZZ-ZZZZ-ZZZZ-ZZZZ');
      expect(garbage.status).toBe(403);
      expect((await readJson<{ error: string }>(garbage)).error).toBe('invite_invalid');

      await env.DB.prepare('UPDATE invite_codes SET expires_at = ? WHERE code_hash = ?')
        .bind(Date.now() - 1000, await hashInviteCode(invite.code.replace(/-/g, '')))
        .run();

      const expired = await registerWithInvite('inv-expired@example.com', invite.code);
      expect(expired.status).toBe(403);
      expect((await readJson<{ error: string }>(expired)).error).toBe('invite_expired');
    } finally {
      mutableEnv.ALLOW_REGISTRATION = ORIGINAL_REGISTRATION;
    }
  });

  it('非管理员 403 admin_required；第一个账号默认是管理员', async () => {
    const staff = await signUp('inv-staff@example.com');

    const denied = await postJson('/api/invites', {}, authedHeaders(staff));
    expect(denied.status).toBe(403);
    expect((await readJson<{ error: string }>(denied)).error).toBe('admin_required');

    const allowed = await postJson('/api/invites', {}, authedHeaders(owner));
    expect(allowed.status).toBe(201);

    // 非管理员也不能触发维护清理。
    const cleanup = await postJson('/api/admin/cleanup', {}, authedHeaders(staff));
    expect(cleanup.status).toBe(403);
  });

  it('ADMIN_EMAILS 是兜底白名单：名单里的普通账号也能管理邀请码', async () => {
    mutableEnv.ADMIN_EMAILS = 'inv-ops@example.com';
    const ops = await signUp('inv-ops@example.com');
    expect(ops.body.user?.role).toBe('user');

    const allowed = await postJson('/api/invites', {}, authedHeaders(ops));
    expect(allowed.status).toBe(201);

    // 角色仍然是 admin 的 owner 不受名单影响。
    const stillAllowed = await postJson('/api/invites', {}, authedHeaders(owner));
    expect(stillAllowed.status).toBe(201);
  });

  it('列表按状态展示，未用的码可撤销、已用的码不能撤销', async () => {
    const first = await createInvite(owner);

    let listed = await listInvites(owner);
    const before = listed.invites.find((item) => item.id === first.invite.id);
    expect(before?.status).toBe('unused');
    expect(before?.usedAt).toBeNull();

    try {
      mutableEnv.ALLOW_REGISTRATION = 'off';
      const used = await registerWithInvite('inv-used@example.com', first.invite.code);
      expect(used.status).toBe(201);
    } finally {
      mutableEnv.ALLOW_REGISTRATION = ORIGINAL_REGISTRATION;
    }

    listed = await listInvites(owner);
    const after = listed.invites.find((item) => item.id === first.invite.id);
    expect(after?.status).toBe('used');
    expect(typeof after?.usedAt).toBe('number');

    const revokeUsed = await SELF.fetch(`${BASE_URL}/api/invites/${first.invite.id}`, {
      method: 'DELETE',
      headers: authedHeaders(owner),
    });
    expect(revokeUsed.status).toBe(409);
    expect((await readJson<{ error: string }>(revokeUsed)).error).toBe('invite_used');

    const second = await createInvite(owner);
    const revoked = await SELF.fetch(`${BASE_URL}/api/invites/${second.invite.id}`, {
      method: 'DELETE',
      headers: authedHeaders(owner),
    });
    expect(revoked.status).toBe(200);

    listed = await listInvites(owner);
    expect(listed.invites.some((item) => item.id === second.invite.id)).toBe(false);

    const missing = await SELF.fetch(`${BASE_URL}/api/invites/${crypto.randomUUID()}`, {
      method: 'DELETE',
      headers: authedHeaders(owner),
    });
    expect(missing.status).toBe(404);
    expect((await readJson<{ error: string }>(missing)).error).toBe('invite_not_found');
  });

  it('生成要 CSRF、列表要登录；有效期参数越界 400', async () => {
    const noCsrf = await postJson('/api/invites', {}, { cookie: owner.cookie });
    expect(noCsrf.status).toBe(403);
    expect((await readJson<{ error: string }>(noCsrf)).error).toBe('csrf_invalid');

    const unauth = await SELF.fetch(BASE_URL + '/api/invites');
    expect(unauth.status).toBe(401);

    const tooShort = await createInvite(owner, { expiresInSeconds: 30 });
    expect(tooShort.response.status).toBe(400);
    expect(tooShort.error).toBe('invalid_expiry');

    const tooLong = await createInvite(owner, { expiresInSeconds: 31 * 86_400 });
    expect(tooLong.response.status).toBe(400);

    const custom = await createInvite(owner, { expiresInSeconds: 86_400 });
    expect(custom.response.status).toBe(201);
    const ttl = custom.invite.expiresAt - custom.invite.createdAt;
    expect(ttl).toBe(86_400_000);
  });

  it('邀请码动作进审计：生成记在管理员名下、兑换记在新账号名下', async () => {
    const { invite } = await createInvite(owner);

    try {
      mutableEnv.ALLOW_REGISTRATION = 'off';
      const registered = await registerWithInvite('inv-audited@example.com', invite.code);
      expect(registered.status).toBe(201);
    } finally {
      mutableEnv.ALLOW_REGISTRATION = ORIGINAL_REGISTRATION;
    }

    const adminAudit = await SELF.fetch(BASE_URL + '/api/audit?pageSize=50', {
      headers: { cookie: owner.cookie },
    });
    const adminEvents = await readJson<{ events: { action: string }[] }>(adminAudit);
    expect(adminEvents.events.map((event) => event.action)).toContain('invite_created');

    const invited = await login('inv-audited@example.com');
    const invitedAudit = await SELF.fetch(BASE_URL + '/api/audit?pageSize=50', {
      headers: { cookie: invited.cookie },
    });
    const invitedEvents = await readJson<{ events: { action: string }[] }>(invitedAudit);
    expect(invitedEvents.events.map((event) => event.action)).toContain('register_invite');
  });
});