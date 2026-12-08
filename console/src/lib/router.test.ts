import { describe, expect, it } from 'vitest';
import { ROUTE_KEYS, parseHash, parsePublicRoute, routeHref } from './router';

describe('parsePublicRoute', () => {
  it('#/forgot 进忘记密码页', () => {
    expect(parsePublicRoute('#/forgot')).toEqual({ kind: 'forgot' });
    expect(parsePublicRoute('#forgot')).toEqual({ kind: 'forgot' });
  });

  it('#/reset?token=... 带出 token（URL 编码会解码）', () => {
    expect(parsePublicRoute('#/reset?token=abc123')).toEqual({ kind: 'reset', token: 'abc123' });
    expect(parsePublicRoute('#/reset?token=a%2Bb')).toEqual({ kind: 'reset', token: 'a+b' });
  });

  it('#/verify?token=... 进邮箱验证页（邮件链接，不需要登录）', () => {
    expect(parsePublicRoute('#/verify?token=abc123')).toEqual({ kind: 'verify', token: 'abc123' });
    expect(parsePublicRoute('#/Verify?token=a%2Bb')).toEqual({ kind: 'verify', token: 'a+b' });
    expect(parsePublicRoute('#/verify')).toEqual({ kind: 'verify', token: '' });
  });

  it('reset 缺 token 时返回空串，由页面显示「链接无效」', () => {
    expect(parsePublicRoute('#/reset')).toEqual({ kind: 'reset', token: '' });
    expect(parsePublicRoute('#/reset?token=')).toEqual({ kind: 'reset', token: '' });
  });

  it('空 hash、#/login、控制台页面与未知值都当登录页', () => {
    expect(parsePublicRoute('')).toEqual({ kind: 'login' });
    expect(parsePublicRoute('#/login')).toEqual({ kind: 'login' });
    expect(parsePublicRoute('#/login?reset=1')).toEqual({ kind: 'login' });
    expect(parsePublicRoute('#/devices')).toEqual({ kind: 'login' });
    expect(parsePublicRoute('#/whatever')).toEqual({ kind: 'login' });
  });

  it('大小写不敏感（链接被邮件客户端改写时仍然可用）', () => {
    expect(parsePublicRoute('#/FORGOT')).toEqual({ kind: 'forgot' });
    expect(parsePublicRoute('#/Reset?token=x')).toEqual({ kind: 'reset', token: 'x' });
  });
});

describe('控制台路由', () => {
  it('所有入口都能按生成的地址打开', () => {
    for (const key of ROUTE_KEYS) expect(parseHash(routeHref(key))).toBe(key);
  });

  it('旧地址继续打开对应功能，旧中继和健康地址进入同一个诊断页', () => {
    expect(parseHash('#/devices')).toBe('devices');
    expect(parseHash('#/audit?page=2')).toBe('audit');
    expect(parseHash('#/security')).toBe('security');
    expect(parseHash('#/invites')).toBe('invites');
    expect(parseHash('#/settings')).toBe('settings');
    expect(parseHash('#/admin')).toBe('admin');
    expect(parseHash('#/relay')).toBe('diagnostics');
    expect(parseHash('#/health')).toBe('diagnostics');
    expect(parseHash('#/nope')).toBe('devices');
  });
});
