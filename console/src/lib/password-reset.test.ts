import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MIN_PASSWORD_LENGTH,
  RESET_REQUEST_NOTICE,
  requestPasswordReset,
  resetPassword,
  validateNewPassword,
} from './password-reset';

interface Call {
  url: string;
  init: RequestInit;
}

function stubFetch(status = 200, payload: unknown = { ok: true }): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init: init ?? {} });
    return new Response(JSON.stringify(payload), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  });
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('requestPasswordReset', () => {
  it('POST /api/auth/password/request，邮箱去掉首尾空格', async () => {
    const calls = stubFetch();
    await requestPasswordReset('  me@example.com ');

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('/api/auth/password/request');
    expect(calls[0].init.method).toBe('POST');
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ email: 'me@example.com' });
  });

  it('非 2xx 抛 ApiError（网络/服务端故障才走这里）', async () => {
    stubFetch(500, { ok: false, error: 'internal_error' });
    await expect(requestPasswordReset('me@example.com')).rejects.toMatchObject({
      name: 'ApiError',
      code: 'internal_error',
      status: 500,
    });
  });
});

describe('resetPassword', () => {
  it('POST /api/auth/password/reset，正文是 {token, password}', async () => {
    const calls = stubFetch();
    await resetPassword('a'.repeat(64), 'new password 123');

    expect(calls[0].url).toBe('/api/auth/password/reset');
    expect(calls[0].init.method).toBe('POST');
    expect(JSON.parse(String(calls[0].init.body))).toEqual({
      token: 'a'.repeat(64),
      password: 'new password 123',
    });
  });

  it('invalid_reset_token 原样抛给页面（页面用它显示过期文案）', async () => {
    stubFetch(400, { ok: false, error: 'invalid_reset_token' });
    await expect(resetPassword('a'.repeat(64), 'new password 123')).rejects.toMatchObject({
      code: 'invalid_reset_token',
    });
  });
});

describe('validateNewPassword', () => {
  it('少于 8 位报错，且文案带下限', () => {
    expect(validateNewPassword('1234567', '1234567')).toBe(`密码至少 ${MIN_PASSWORD_LENGTH} 位`);
  });

  it('两次不一致报错', () => {
    expect(validateNewPassword('abcdefgh', 'abcdefgi')).toBe('两次输入的密码不一致');
  });

  it('合法输入返回 null（恰好 8 位也算合法）', () => {
    expect(validateNewPassword('abcdefgh', 'abcdefgh')).toBeNull();
  });
});

describe('固定文案', () => {
  it('不暴露邮箱是否存在：只有一句「如果该邮箱存在…」', () => {
    expect(RESET_REQUEST_NOTICE).toContain('如果该邮箱存在');
    expect(RESET_REQUEST_NOTICE).not.toContain('不存在');
  });
});
