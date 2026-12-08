import { describe, expect, it } from 'vitest';
import { DEFAULT_PASSWORD, authedHeaders, login, postJson, readJson, signUp } from './helpers';
import { generateTotp } from '../src/lib/totp';

interface EnableBody {
  ok: boolean;
  secret: string;
  recoveryCodes: string[];
}

/** 注册 -> 登录 -> 生成密钥 -> 校验启用，返回可用的会话与密钥。 */
async function enableTotp(email: string) {
  const session = await signUp(email);
  const enable = await postJson('/api/auth/totp/enable', {}, authedHeaders(session));
  expect(enable.status).toBe(200);
  const enabled = await readJson<EnableBody>(enable);

  const code = await generateTotp(enabled.secret);
  const verify = await postJson('/api/auth/totp/verify', { code }, authedHeaders(session));
  expect(verify.status).toBe(200);
  return { session, secret: enabled.secret };
}

describe('关闭两步验证', () => {
  it('密码 + 动态码都对才关，关掉后登录不再要验证码', async () => {
    const email = 'totp-disable-ok@example.com';
    const { session, secret } = await enableTotp(email);

    const code = await generateTotp(secret);
    const disabled = await postJson(
      '/api/auth/totp/disable',
      { password: DEFAULT_PASSWORD, code },
      authedHeaders(session),
    );
    expect(disabled.status).toBe(200);
    expect((await readJson<{ totpEnabled: boolean }>(disabled)).totpEnabled).toBe(false);

    const relogin = await login(email, DEFAULT_PASSWORD);
    expect(relogin.response.status).toBe(200);
    expect(relogin.body.ok).toBe(true);
  });

  it('密码错回 401 且不算已关闭；动态码错回 400', async () => {
    const email = 'totp-disable-bad@example.com';
    const { session, secret } = await enableTotp(email);
    const code = await generateTotp(secret);

    const badPassword = await postJson(
      '/api/auth/totp/disable',
      { password: 'wrong password', code },
      authedHeaders(session),
    );
    expect(badPassword.status).toBe(401);
    expect((await readJson<{ error: string }>(badPassword)).error).toBe('invalid_credentials');

    const badCode = await postJson(
      '/api/auth/totp/disable',
      { password: DEFAULT_PASSWORD, code: '000000' },
      authedHeaders(session),
    );
    // 000000 极低概率正好对，撞上就重试一次用 111111。
    if (badCode.status === 200) {
      const retry = await postJson(
        '/api/auth/totp/disable',
        { password: DEFAULT_PASSWORD, code: '111111' },
        authedHeaders(session),
      );
      expect(retry.status).toBe(400);
    } else {
      expect(badCode.status).toBe(400);
      expect((await readJson<{ error: string }>(badCode)).error).toBe('totp_invalid');
    }

    // 仍然处于启用态：登录必须带验证码。
    const loginNoCode = await login(email, DEFAULT_PASSWORD);
    expect(loginNoCode.response.status).toBe(401);
    expect(loginNoCode.body.error).toBe('totp_required');
  });

  it('未启用时回 400 totp_not_enabled；未登录回 401；缺密码回 400', async () => {
    const plain = await signUp('totp-disable-plain@example.com');
    const notEnabled = await postJson(
      '/api/auth/totp/disable',
      { password: DEFAULT_PASSWORD, code: '123456' },
      authedHeaders(plain),
    );
    expect(notEnabled.status).toBe(400);
    expect((await readJson<{ error: string }>(notEnabled)).error).toBe('totp_not_enabled');

    const anonymous = await postJson('/api/auth/totp/disable', { password: 'x', code: '123456' });
    expect(anonymous.status).toBe(401);

    const { session } = await enableTotp('totp-disable-nopwd@example.com');
    const missing = await postJson('/api/auth/totp/disable', { code: '123456' }, authedHeaders(session));
    expect(missing.status).toBe(400);
    expect((await readJson<{ error: string }>(missing)).error).toBe('invalid_body');
  });
});
