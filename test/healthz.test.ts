import { SELF } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';

describe('GET /healthz', () => {
  it('返回 ok / version / d1Migration 形状', async () => {
    const response = await SELF.fetch('https://example.com/healthz');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(response.headers.get('cache-control')).toBe('no-store');

    const body = (await response.json()) as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(typeof body.version).toBe('string');
    expect(body.version).toMatch(/^\d+\.\d+\.\d+$/);
    // 断言「形如 4 位迁移号」而不是写死某个号：迁移会不断追加，写死会让每个新增迁移的 PR 都红一次。
    expect(String(body.d1Migration)).toMatch(/^\d{4}$/);
    expect(body.relayMode).toBe('off');
    // off 模式不需要任何中继变量，relayOk 恒为 true（详见 test/relay.test.ts 的按模式断言）。
    expect(body.relayOk).toBe(true);
    expect(typeof body.now).toBe('string');
  });

  it('非 GET 返回 405', async () => {
    const response = await SELF.fetch('https://example.com/healthz', { method: 'POST' });
    expect(response.status).toBe(405);
  });

  it('未知路径返回 404', async () => {
    const response = await SELF.fetch('https://example.com/nope');
    expect(response.status).toBe(404);
    const body = (await response.json()) as { ok: boolean; error: string };
    expect(body.ok).toBe(false);
    expect(body.error).toBe('not_found');
  });
});
