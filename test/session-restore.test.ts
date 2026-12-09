import { env, SELF } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { sha256Hex } from '../src/lib/crypto';
import { BASE_URL, postJson, readJson, signUp } from './helpers';

interface Restored {
  session: { csrf: string; expiresAt: number };
  user: { id: string; email: string; role: string };
}
const restore = (cookie?: string) => SELF.fetch(BASE_URL + '/api/auth/me', {
  headers: cookie ? { cookie } : {},
});

describe('刷新后的 Cookie 会话恢复', () => {
  it('只用 Cookie 恢复账号与 CSRF，且恢复后可以执行写操作', async () => {
    const login = await signUp('restore-cookie@example.test');
    const response = await restore(login.cookie);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const body = await readJson<Restored>(response);
    expect(body.user.email).toBe('restore-cookie@example.test');
    expect(body.session.csrf).toBe(login.csrf);
    expect(body.session.expiresAt).toBeGreaterThan(Date.now() + 29 * 86_400_000);
    expect(JSON.stringify(body)).not.toContain(login.token);
    const logout = await postJson('/api/auth/logout', {}, {
      cookie: login.cookie, 'x-csrf-token': body.session.csrf,
    });
    expect(logout.status).toBe(200);
    expect((await restore(login.cookie)).status).toBe(401);
  });

  it('缺少 Cookie 或会话已过期时拒绝恢复', async () => {
    expect((await restore()).status).toBe(401);
    const login = await signUp('restore-expired@example.test');
    await env.DB.prepare('UPDATE sessions SET expires_at = ? WHERE id = ?')
      .bind(Date.now() - 1000, await sha256Hex(login.token)).run();
    expect((await restore(login.cookie)).status).toBe(401);
  });

  it('恢复已有活动会话时沿用 30 天 Cookie 续期机制', async () => {
    const login = await signUp('restore-renew@example.test');
    const id = await sha256Hex(login.token);
    await env.DB.prepare('UPDATE sessions SET expires_at = ? WHERE id = ?')
      .bind(Date.now() + 60_000, id).run();
    const response = await restore(login.cookie);
    expect(response.status).toBe(200);
    expect(response.headers.get('set-cookie')).toContain('Max-Age=2592000');
    const row = await env.DB.prepare('SELECT expires_at FROM sessions WHERE id = ?')
      .bind(id).first<{ expires_at: number }>();
    expect(row!.expires_at).toBeGreaterThan(Date.now() + 29 * 86_400_000);
  });

  it('管理员查询其他账号时不返回可用于恢复登录的会话信息', async () => {
    const admin = await signUp('restore-admin@example.test');
    await env.DB.prepare("UPDATE users SET role = 'admin' WHERE email = ?")
      .bind('restore-admin@example.test').run();
    const member = await signUp('restore-member@example.test');
    const response = await SELF.fetch(BASE_URL + '/api/auth/me?email=restore-member@example.test', {
      headers: { cookie: admin.cookie },
    });
    expect(response.status).toBe(200);
    const body = await readJson<Partial<Restored>>(response);
    expect(body.user!.id).toBe(member.body.user!.id);
    expect(body.session).toBeUndefined();
  });
});
