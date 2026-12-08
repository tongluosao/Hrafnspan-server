import { SELF, env } from 'cloudflare:test';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { BASE_URL, DEFAULT_PASSWORD, authedHeaders, login, nextTestIp, postJson, readJson, signUp } from './helpers';
import type { LoginResult } from './helpers';

/** 注册可用性四态：bootstrap / open / invite / closed，外加并发抢首个账号；「users 为空」的用例必须排在最前。 */
type MutableEnv = Record<string, string | undefined>;
const mutableEnv = env as unknown as MutableEnv;
const ORIGINAL_REGISTRATION = mutableEnv.ALLOW_REGISTRATION;
const ORIGINAL_INVITE_CODES = mutableEnv.INVITE_CODES;

afterEach(() => {
  mutableEnv.ALLOW_REGISTRATION = ORIGINAL_REGISTRATION;
  if (ORIGINAL_INVITE_CODES === undefined) delete mutableEnv.INVITE_CODES;
  else mutableEnv.INVITE_CODES = ORIGINAL_INVITE_CODES;
});

interface RegistrationConfig {
  ok: boolean;
  registration: 'bootstrap' | 'open' | 'invite' | 'closed';
  inviteCodes: boolean;
}

async function authConfig(): Promise<RegistrationConfig> {
  const response = await SELF.fetch(BASE_URL + '/api/auth/config');
  expect(response.status).toBe(200);
  return readJson<RegistrationConfig>(response);
}

function register(email: string, inviteCode?: string): Promise<Response> {
  const body: Record<string, unknown> = { email, password: DEFAULT_PASSWORD };
  if (inviteCode !== undefined) body.inviteCode = inviteCode;
  return postJson('/api/auth/register', body, { 'cf-connecting-ip': nextTestIp() });
}

let admin: LoginResult;

describe('注册可用性', () => {
  it('空库是 bootstrap：并发两个首注册只成一个，赢家 role=admin', async () => {
    const config = await authConfig();
    expect(config.registration).toBe('bootstrap');

    mutableEnv.ALLOW_REGISTRATION = 'off';
    const [a, b] = await Promise.all([register('boot-a@example.com'), register('boot-b@example.com')]);
    const statuses = [a.status, b.status].sort((x, y) => x - y);
    expect(statuses[0]).toBe(201);
    expect(statuses[1]).toBeGreaterThanOrEqual(400);

    const winner = a.status === 201 ? a : b;
    const created = await readJson<{ user: { email: string; role: string } }>(winner);
    expect(created.user.role).toBe('admin');
    mutableEnv.ALLOW_REGISTRATION = ORIGINAL_REGISTRATION;

    admin = await login(created.user.email);
    expect(admin.response.status).toBe(200);
    expect(admin.body.user?.role).toBe('admin');

    // 首个管理员落地时自动关掉公开注册：即使环境变量是 on，也必须转成仅邀请码。
    mutableEnv.ALLOW_REGISTRATION = 'on';
    const afterBootstrap = await authConfig();
    expect(afterBootstrap.registration).toBe('invite');
  });

  it('关闸 + INVITE_CODES 默认 on → invite：无码 403，凭码 201 且 role=user', async () => {
    mutableEnv.ALLOW_REGISTRATION = 'off';
    const config = await authConfig();
    expect(config.registration).toBe('invite');
    expect(config.inviteCodes).toBe(true);

    const noCode = await register('mode-nocode@example.com');
    expect(noCode.status).toBe(403);
    expect((await readJson<{ error: string }>(noCode)).error).toBe('registration_closed');

    const inviteResponse = await postJson('/api/invites', {}, authedHeaders(admin));
    expect(inviteResponse.status).toBe(201);
    const invite = await readJson<{ invite: { code: string } }>(inviteResponse);

    const withCode = await register('mode-invited@example.com', invite.invite.code);
    expect(withCode.status).toBe(201);
    const created = await readJson<{ user: { role: string } }>(withCode);
    expect(created.user.role).toBe('user');

    // 第二个账号不再有管理员权限。
    const invited = await login('mode-invited@example.com');
    const denied = await postJson('/api/invites', {}, authedHeaders(invited));
    expect(denied.status).toBe(403);
  });

  it('管理员在控制台把 ALLOW_REGISTRATION 打开 → open：不用码也能注册，role=user', async () => {
    // bootstrap 已把库里的值写成 off；这里走真实的运行时配置接口重新打开。
    const put = await SELF.fetch(BASE_URL + '/api/admin/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', ...authedHeaders(admin) },
      body: JSON.stringify({ values: { ALLOW_REGISTRATION: 'on' } }),
    });
    expect(put.status).toBe(200);
    const config = await authConfig();
    expect(config.registration).toBe('open');

    const response = await register('mode-open@example.com');
    expect(response.status).toBe(201);
    expect((await readJson<{ user: { role: string } }>(response)).user.role).toBe('user');

    // 还原成自动关闭后的状态，后面的用例按「仅邀请码」继续。
    const restore = await SELF.fetch(BASE_URL + '/api/admin/settings', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', ...authedHeaders(admin) },
      body: JSON.stringify({ values: { ALLOW_REGISTRATION: 'off' } }),
    });
    expect(restore.status).toBe(200);
  });

  it('两个开关都关 → closed：带有效邀请码也 403；配置接口同步返回 closed', async () => {
    // 先在 invite 模式下备一张真码，再切到 closed，确认 closed 不看码。
    mutableEnv.ALLOW_REGISTRATION = 'off';
    const inviteResponse = await postJson('/api/invites', {}, authedHeaders(admin));
    expect(inviteResponse.status).toBe(201);
    const invite = await readJson<{ invite: { code: string } }>(inviteResponse);

    mutableEnv.INVITE_CODES = 'off';
    const config = await authConfig();
    expect(config.registration).toBe('closed');
    expect(config.inviteCodes).toBe(false);

    const withCode = await register('mode-closed@example.com', invite.invite.code);
    expect(withCode.status).toBe(403);
    expect((await readJson<{ error: string }>(withCode)).error).toBe('registration_closed');

    const noCode = await register('mode-closed2@example.com');
    expect(noCode.status).toBe(403);
  });
});
