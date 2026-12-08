import { env, SELF } from 'cloudflare:test';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { REGISTRATION_EMAIL_VERIFICATION } from '../src/lib/settings';
import { BASE_URL, DEFAULT_PASSWORD, authedHeaders, login, nextTestIp, postJson, readJson, signUp } from './helpers';

const variables = env as unknown as Record<string, string | undefined>;
const mailKeys = ['EMAIL_PROVIDER', 'EMAIL_FROM', 'RESEND_API_KEY', 'ALLOW_REGISTRATION'];
const originals = Object.fromEntries(mailKeys.map((key) => [key, variables[key]]));
const stored = REGISTRATION_EMAIL_VERIFICATION;
const sent: Array<{ to: string[]; html: string }> = [];
let mailStatus = 200;
let admin: Awaited<ReturnType<typeof signUp>>;

function settings(values: Record<string, string | null>): Promise<Response> {
  return SELF.fetch(`${BASE_URL}/api/admin/settings`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', ...authedHeaders(admin) },
    body: JSON.stringify({ values }),
  });
}

async function setPolicy(value: 'on' | 'off'): Promise<void> {
  const response = await settings({ [stored]: value });
  expect(response.status).toBe(200);
  const config = await readJson<{ emailVerificationRequired: boolean }>(await SELF.fetch(BASE_URL + '/api/auth/config'));
  expect(config.emailVerificationRequired).toBe(value === 'on');
}

function requestCode(email: string, inviteCode?: string): Promise<Response> {
  return postJson('/api/auth/register/email-code', { email, inviteCode }, { 'cf-connecting-ip': nextTestIp() });
}

function register(email: string, options: Record<string, string> = {}): Promise<Response> {
  return postJson('/api/auth/register', { email, password: DEFAULT_PASSWORD, ...options }, {
    'cf-connecting-ip': nextTestIp(),
  });
}

async function challenge(response: Response, email: string) {
  expect(response.status).toBe(200);
  const body = await readJson<{ challengeId: string; expiresInSeconds: number; emailCode?: string }>(response);
  expect(body.challengeId).toMatch(/^[0-9a-f]{32}$/);
  expect(body.expiresInSeconds).toBe(600);
  expect(body.emailCode).toBeUndefined();
  const mail = sent.filter((item) => item.to.includes(email)).at(-1);
  const code = /<strong>(\d{6})<\/strong>/.exec(mail?.html ?? '')?.[1];
  if (!code) throw new Error('测试邮箱没有收到注册验证码');
  return { emailChallengeId: body.challengeId, emailCode: code };
}

async function expectError(response: Response, status: number, error: string): Promise<void> {
  expect(response.status).toBe(status);
  expect((await readJson<{ error: string }>(response)).error).toBe(error);
}

function findUser(email: string) {
  return env.DB.prepare('SELECT id, email_verified, email_verified_at FROM users WHERE email = ?')
    .bind(email).first<{ id: string; email_verified: number; email_verified_at: number | null }>();
}

beforeAll(async () => {
  admin = await signUp('registration-policy-admin@example.test');
});

beforeEach(() => {
  sent.length = 0;
  mailStatus = 200;
  Object.assign(variables, {
    EMAIL_PROVIDER: 'resend',
    EMAIL_FROM: 'Hrafnspan <no-reply@example.test>',
    RESEND_API_KEY: 'test-mail-key',
  });
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    expect(String(input)).toBe('https://api.resend.com/emails');
    sent.push(JSON.parse(String(init?.body)) as typeof sent[number]);
    return new Response(null, { status: mailStatus });
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  const reset = await settings({ [stored]: 'off', EMAIL_PROVIDER: null });
  expect(reset.status).toBe(200);
  vi.unstubAllGlobals();
  for (const [key, value] of Object.entries(originals)) {
    if (value === undefined) delete variables[key];
    else variables[key] = value;
  }
});

describe('注册强制邮箱验证', () => {
  it('默认可直接注册，管理员可开启或关闭，已有未验证账号可以继续登录', async () => {
    const oldEmail = 'registration-policy-old@example.test';
    expect((await register(oldEmail)).status).toBe(201);
    expect((await findUser(oldEmail))?.email_verified).toBe(0);
    await expectError(await requestCode('before-enable@example.test'), 409, 'registration_email_verification_disabled');
    await setPolicy('on');
    expect((await login(oldEmail)).response.status).toBe(200);
    await setPolicy('off');
    expect((await register('after-disable@example.test')).status).toBe(201);
  });

  it('发信配置缺失时拒绝开启，已开启时可以随发信一起关闭', async () => {
    variables.EMAIL_PROVIDER = 'off';
    await expectError(await settings({ [stored]: 'on' }), 400, 'registration_email_verification_unconfigured');
    await expectError(await settings({ [stored]: 'unexpected' }), 400, 'invalid_value');
    const enabled = await settings({ [stored]: 'on', EMAIL_PROVIDER: 'resend' });
    expect(enabled.status).toBe(200);
    await expectError(await settings({ EMAIL_PROVIDER: 'off' }), 400, 'registration_email_verification_unconfigured');
    expect((await settings({ EMAIL_PROVIDER: 'off', [stored]: 'off' })).status).toBe(200);
  });

  it('校验通过才创建账号，验证码与邮箱绑定，连续发送有冷却，重复提交失败', async () => {
    await setPolicy('on');
    const email = 'registration-code-ok@example.test';
    await expectError(await register(email), 400, 'registration_email_code_required');
    expect(await findUser(email)).toBeNull();
    const requests = await Promise.all([requestCode(email), requestCode(email)]);
    expect(requests.map((item) => item.status).sort()).toEqual([200, 429]);
    expect(requests.find((item) => item.status === 429)?.headers.get('retry-after')).toBeTruthy();
    expect(sent).toHaveLength(1);
    const values = await challenge(requests.find((item) => item.status === 200)!, email);
    expect(await findUser(email)).toBeNull();
    await expectError(await register('another-address@example.test', values), 400, 'registration_email_code_invalid');
    const wrongCode = values.emailCode === '000000' ? '000001' : '000000';
    await expectError(await register(email, { ...values, emailCode: wrongCode }), 400, 'registration_email_code_invalid');
    const created = await register(email, values);
    expect(created.status).toBe(201);
    expect((await readJson<{ user: { emailVerified: boolean } }>(created)).user.emailVerified).toBe(true);
    expect((await findUser(email))?.email_verified_at).toBeTypeOf('number');
    expect(sent).toHaveLength(1);
    expect((await login(email)).response.status).toBe(200);
    await expectError(await register(email, values), 409, 'email_taken');
  });

  it('错误次数耗尽或验证码过期时都无法注册', async () => {
    await setPolicy('on');
    const email = 'registration-code-expired@example.test';
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const first = await challenge(await requestCode(email), email);
    const wrongCode = first.emailCode === '000000' ? '000001' : '000000';
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await expectError(await register(email, { ...first, emailCode: wrongCode }), 400, 'registration_email_code_invalid');
    }
    await expectError(await register(email, first), 400, 'registration_email_code_invalid');
    clock.mockReturnValue(now + 61_000);
    const second = await challenge(await requestCode(email), email);
    expect(second.emailChallengeId).not.toBe(first.emailChallengeId);
    await expectError(await register(email, first), 400, 'registration_email_code_invalid');
    clock.mockReturnValue(now + 662_000);
    await expectError(await register(email, second), 400, 'registration_email_code_invalid');
    expect(await findUser(email)).toBeNull();
  });

  it('邀请码在发信或发信失败时都不被占用，注册完成才兑换', async () => {
    await setPolicy('on');
    variables.ALLOW_REGISTRATION = 'off';
    const email = 'registration-code-invite@example.test';
    const inviteResponse = await postJson('/api/invites', {}, authedHeaders(admin));
    const { invite } = await readJson<{ invite: { id: string; code: string } }>(inviteResponse);
    expect(inviteResponse.status).toBe(201);

    await expectError(await requestCode(email), 403, 'registration_closed');
    mailStatus = 503;
    await expectError(await requestCode('registration-code-send-failed@example.test', invite.code), 503, 'registration_email_delivery_failed');
    expect(await findUser('registration-code-send-failed@example.test')).toBeNull();
    mailStatus = 200;
    const values = await challenge(await requestCode(email, invite.code), email);
    const inviteRow = () => env.DB.prepare('SELECT used_at FROM invite_codes WHERE id = ?')
      .bind(invite.id).first<{ used_at: number | null }>();
    expect((await inviteRow())?.used_at).toBeNull();
    expect((await register(email, { ...values, inviteCode: invite.code })).status).toBe(201);
    expect((await inviteRow())?.used_at).toBeTypeOf('number');
  });
});
