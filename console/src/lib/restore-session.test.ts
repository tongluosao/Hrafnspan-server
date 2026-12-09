import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, api } from './api';
import { getSession, setSession } from './session';
import { restoreSession } from './restore-session';

const payload = {
  ok: true,
  session: { csrf: 'restored-csrf', expiresAt: Date.now() + 30 * 86_400_000 },
  user: { id: 'user-1', email: 'user@example.test', role: 'admin', emailVerified: true },
};

afterEach(() => { vi.unstubAllGlobals(); setSession(null); });

describe('控制台登录恢复', () => {
  it('刷新丢失内存态后通过 Cookie 恢复，并在下一次写请求中带上 CSRF', async () => {
    setSession(null);
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify(payload)));
    vi.stubGlobal('fetch', fetch);
    const restored = await restoreSession();
    expect(fetch).toHaveBeenCalledWith('/api/auth/me', expect.objectContaining({
      method: 'GET', credentials: 'same-origin',
    }));
    expect(restored).toMatchObject({ userId: 'user-1', role: 'admin', csrf: 'restored-csrf' });
    setSession(restored);
    fetch.mockResolvedValue(new Response('{"ok":true}'));
    await api('/api/auth/logout', { method: 'POST', body: {} });
    expect(fetch).toHaveBeenLastCalledWith('/api/auth/logout', expect.objectContaining({
      headers: expect.objectContaining({ 'x-csrf-token': 'restored-csrf' }),
    }));
  });

  it('401 表示需要重新登录', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{"error":"session_expired"}', { status: 401 })));
    expect(await restoreSession()).toBeNull();
    expect(getSession()).toBeNull();
  });

  it('网络或服务端故障可重试，不能当成会话失效', async () => {
    const fetch = vi.fn().mockRejectedValue(new TypeError('offline'));
    vi.stubGlobal('fetch', fetch);
    await expect(restoreSession()).rejects.toMatchObject({ code: 'network_error' });
    fetch.mockResolvedValue(new Response('{"error":"internal_error"}', { status: 503 }));
    await expect(restoreSession()).rejects.toMatchObject({ status: 503 });
    fetch.mockResolvedValue(new Response(JSON.stringify(payload)));
    expect(await restoreSession()).toMatchObject({ userId: 'user-1' });
  });

  it('请求取消时向调用者传递取消错误', async () => {
    const controller = new AbortController();
    controller.abort();
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new DOMException('aborted', 'AbortError')));
    await expect(restoreSession(controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('服务端缺少恢复所需字段时报告错误', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{"ok":true,"user":{}}')));
    await expect(restoreSession()).rejects.toBeInstanceOf(ApiError);
  });
});
