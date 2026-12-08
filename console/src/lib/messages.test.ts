import { describe, expect, it } from 'vitest';
import { errorMessage, knownErrorCodes } from './messages';

describe('errorMessage', () => {
  it('把服务端错误码翻成中文文案', () => {
    expect(errorMessage('invalid_credentials')).toBe('邮箱或密码错误');
    expect(errorMessage('totp_required')).toContain('两步验证');
    expect(errorMessage('totp_invalid')).toContain('验证码');
    expect(errorMessage('device_not_found')).toContain('设备');
    expect(errorMessage('csrf_invalid')).toContain('CSRF');
    expect(errorMessage('network_error')).toContain('连不上');
    expect(errorMessage('invalid_reset_token')).toContain('重置链接');
    expect(errorMessage('password_too_short')).toContain('8 位');
  });

  it('中继地址非法有本地文案，不依赖服务端 message', () => {
    const text = errorMessage('invalid_relay_endpoint');
    expect(text).toContain('host:port');
    expect(text).not.toContain('未知错误');
  });

  it('已知码优先用本地文案，不被服务端的 message 覆盖', () => {
    expect(errorMessage('invalid_credentials', 'server says wrong')).toBe('邮箱或密码错误');
    expect(errorMessage('rate_limited', 'too many')).toContain('频繁');
  });

  it('未知码回落到服务端 message，再没有就回显码本身', () => {
    expect(errorMessage('some_new_code', '服务端原话')).toBe('服务端原话');
    expect(errorMessage('some_new_code')).toBe('未知错误（some_new_code）');
  });

  it('空码给出兜底文案而不是 undefined', () => {
    expect(errorMessage(null)).toBe('未知错误');
    expect(errorMessage(undefined, '')).toBe('未知错误');
  });

  it('每个已映射的码都有非空文案（防止漏映射或空串）', () => {
    const codes = knownErrorCodes();
    expect(codes.length).toBeGreaterThanOrEqual(20);
    for (const code of codes) {
      const text = errorMessage(code);
      expect(text.trim().length).toBeGreaterThan(0);
      expect(text).not.toContain('未知错误');
      expect(text).not.toContain(code);
    }
  });

  it('覆盖 docs/API.md 里控制台会用到的错误码', () => {
    const usedByConsole = [
      'invalid_body',
      'invalid_credentials',
      'email_taken',
      'totp_required',
      'totp_invalid',
      'totp_already_enabled',
      'totp_not_initialized',
      'unauthorized',
      'session_expired',
      'csrf_invalid',
      'device_not_found',
      'device_revoked',
      'device_already_revoked',
      'invalid_name',
      'invalid_pubkey',
      'invalid_reset_token',
      'password_too_short',
      'password_too_long',
      'rate_limited',
      'relay_misconfigured',
      'invalid_relay_endpoint',
      'turn_error',
      'not_found',
      'internal_error',
    ];
    for (const code of usedByConsole) {
      expect(knownErrorCodes()).toContain(code);
    }
  });
});
