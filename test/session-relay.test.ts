import { SELF, env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { deriveRelaySessionToken, sessionRelayRoom } from '../src/lib/relay-token';
import { authedJsonHeaders, createDevice, createSessionOnServer, opaque, signUp } from './helpers';

const mutableEnv = env as unknown as Record<string, string | undefined>;

interface SessionRelayView {
  id: string;
  name: string;
  mode: string;
  url: string;
  addr: string;
  room: string;
  token: string;
  expiresAt: number;
}

describe('会话短期中继', () => {
  it('创建会话时下发按会话派生、5 分钟有效的 token', async () => {
    mutableEnv.CONFIG_KEK = 'test-session-relay-kek-0123456789';
    const admin = await signUp('session-relay-admin@example.com');
    const row = await env.DB.prepare('SELECT id FROM users WHERE email = ?')
      .bind('session-relay-admin@example.com')
      .first<{ id: string }>();
    if (!row) throw new Error('admin missing');
    await env.DB.prepare("UPDATE users SET role = 'admin' WHERE id = ?").bind(row.id).run();

    const createdRelay = await SELF.fetch('https://example.com/api/admin/relays', {
      method: 'POST',
      headers: authedJsonHeaders(admin),
      body: JSON.stringify({
        name: 'session-relay',
        url: 'relay.session.example:9802',
        addr: '198.51.100.90:9802',
        token: '0123456789abcdef-session',
        visibility: 'global',
        priority: 777,
      }),
    });
    if (createdRelay.status !== 201) {
      throw new Error('create relay failed: ' + (await createdRelay.text()));
    }

    const initiator = await createDevice(admin, 'A');
    const target = await createDevice(admin, 'B');
    const created = await createSessionOnServer(admin, {
      initiatorDeviceId: initiator.id,
      targetDeviceId: target.id,
      candidates: ['udp:10.0.0.1:5000'],
      offer: opaque('offer'),
      ttlSeconds: 30,
    });
    if (created.response.status !== 201) {
      throw new Error('create session failed: ' + JSON.stringify(created.body));
    }
    const relay = (created.body.session as unknown as { relay?: SessionRelayView }).relay;
    expect(relay).toBeDefined();
    expect(relay?.addr).toBe('198.51.100.90:9802');
    expect(relay?.room).toBe(sessionRelayRoom(created.body.session?.id ?? ''));
    expect(relay?.token).toMatch(/^[0-9a-f]{64}$/);
    expect(relay?.expiresAt).toBeGreaterThan(Date.now());

    const expected = await deriveRelaySessionToken(
      '0123456789abcdef-session',
      relay?.room ?? '',
      Date.now(),
    );
    expect(relay?.token).toBe(expected.token);
    expect(relay?.expiresAt).toBe(expected.expiresAt);
  });
});
