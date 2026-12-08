import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ADMIN_METRICS_PATH,
  fetchAdminMetrics,
  isAdminRole,
  metricsNotice,
  parseAdminMetrics,
} from './admin';

afterEach(() => {
  vi.unstubAllGlobals();
});

function stubFetch(status: number, body: unknown): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      }),
    ),
  );
}

describe('isAdminRole', () => {
  it('只认 admin，缺失与未知角色按普通账号处理', () => {
    expect(isAdminRole('admin')).toBe(true);
    expect(isAdminRole('user')).toBe(false);
    expect(isAdminRole(undefined)).toBe(false);
    expect(isAdminRole(null)).toBe(false);
    expect(isAdminRole('')).toBe(false);
  });
});

describe('parseAdminMetrics', () => {
  it('接受嵌套结构（logins/devices/accounts）', () => {
    const parsed = parseAdminMetrics({
      ok: true,
      window: '24h',
      logins: { success: 12, failed: 3 },
      rateLimited: 5,
      registrations: 2,
      devices: { online: 4, total: 9 },
      accounts: { total: 6 },
      generatedAt: '2026-01-02T03:04:05Z',
    });
    expect(parsed).not.toBeNull();
    expect(parsed?.windowLabel).toBe('24h');
    expect(parsed?.loginSuccess).toBe(12);
    expect(parsed?.loginFailed).toBe(3);
    expect(parsed?.rateLimited).toBe(5);
    expect(parsed?.registrations).toBe(2);
    expect(parsed?.devicesOnline).toBe(4);
    expect(parsed?.devices).toBe(9);
    expect(parsed?.accounts).toBe(6);
    expect(parsed?.generatedAt).toBe(Date.parse('2026-01-02T03:04:05Z'));
  });

  it('接受扁平写法与数字字符串；缺字段给 null 而不是假 0', () => {
    const parsed = parseAdminMetrics({
      loginSuccess: '7',
      login_failed: 1,
      rate_limited: '2',
      devices_online: 3,
    });
    expect(parsed?.windowLabel).toBe('24h');
    expect(parsed?.loginSuccess).toBe(7);
    expect(parsed?.loginFailed).toBe(1);
    expect(parsed?.rateLimited).toBe(2);
    expect(parsed?.devicesOnline).toBe(3);
    expect(parsed?.registrations).toBeNull();
    expect(parsed?.accounts).toBeNull();
    expect(parsed?.generatedAt).toBeNull();
  });

  it('解析后端真实契约（GET /api/admin/metrics 2026-11 的实际响应）', () => {
    const parsed = parseAdminMetrics({
      ok: true,
      generatedAt: 1795882606243,
      window: { from: 1795796206243, to: 1795882606243, hours: 24 },
      login: { success: 54, failed: 5, failureRate: 0.0847 },
      rateLimited: 4,
      registrations: 9,
      emailVerified: 1,
      devices: { online: 0, total: 3, presenceTtlSeconds: 90 },
      backup: { configured: false, lastSuccessAt: null, lastSuccessAgeSeconds: null },
    });
    expect(parsed).not.toBeNull();
    expect(parsed?.windowLabel).toBe('最近 24 小时');
    expect(parsed?.loginSuccess).toBe(54);
    expect(parsed?.loginFailed).toBe(5);
    expect(parsed?.rateLimited).toBe(4);
    expect(parsed?.registrations).toBe(9);
    expect(parsed?.emailVerified).toBe(1);
    expect(parsed?.devicesOnline).toBe(0);
    expect(parsed?.devices).toBe(3);
    // 后端没有账号总数字段：保持 null，页面显示「—」，不能伪造。
    expect(parsed?.accounts).toBeNull();
    expect(parsed?.backupConfigured).toBe(false);
    expect(parsed?.backupLastSuccessAt).toBeNull();
    expect(parsed?.generatedAt).toBe(1795882606243);
  });

  it('无法识别的结构返回 null（页面据此降级而不是显示 0）', () => {
    expect(parseAdminMetrics(null)).toBeNull();
    expect(parseAdminMetrics([])).toBeNull();
    expect(parseAdminMetrics('ok')).toBeNull();
    expect(parseAdminMetrics({})).toBeNull();
  });
});

describe('fetchAdminMetrics', () => {
  it('404 视为「后端尚未提供指标接口」，不抛错', async () => {
    stubFetch(404, { error: 'not_found' });
    const result = await fetchAdminMetrics();
    expect(result.available).toBe(false);
    if (!result.available) expect(result.reason).toBe('not_implemented');
    const notice = metricsNotice(result);
    expect(notice?.title).toBe('后端尚未提供指标接口');
  });

  it('500 降级为 available:false 且不抛错，提示可读', async () => {
    stubFetch(500, { error: 'internal_error' });
    const result = await fetchAdminMetrics();
    expect(result.available).toBe(false);
    if (!result.available) {
      expect(result.reason).toBe('error');
      expect(result.message).toBeTruthy();
    }
    const notice = metricsNotice(result);
    expect(notice?.tone).toBe('warning');
    expect(notice?.title).toBe('指标接口暂时不可用');
    expect(notice?.detail).toBe(result.available ? undefined : result.message);
  });

  it('正常响应归一化为指标模型', async () => {
    stubFetch(200, { ok: true, logins: { success: 4, failed: 1 }, devices: { online: 2 } });
    const result = await fetchAdminMetrics();
    expect(result.available).toBe(true);
    if (result.available) {
      expect(result.metrics.loginSuccess).toBe(4);
      expect(result.metrics.devicesOnline).toBe(2);
    }
    expect(metricsNotice(result)).toBeNull();
  });

  it('请求的就是 /api/admin/metrics', async () => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response(JSON.stringify({ loginSuccess: 1 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    vi.stubGlobal('fetch', fetchMock);
    await fetchAdminMetrics();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(ADMIN_METRICS_PATH);
  });
});
