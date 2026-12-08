import { describe, expect, it } from 'vitest';
import {
  RELAY_SESSION_TOKEN_WINDOW_SECS,
  deriveRelaySessionToken,
  sessionRelayRoom,
} from '../src/lib/relay-token';

/**
 * 这些向量和 crates/hrafnspan-relay 的 derive_session_token 共用。
 * 只锁算法和输入格式；改了任一端的拼接方式，这里会先红。
 */
const VECTOR_SECRET = '0123456789abcdef-session';
const VECTOR_ROOM = 's-abc';
const VECTOR_AT = 1_700_000_000_000;

describe('会话中继 token 派生', () => {
  it('固定向量与服务端/中继的 HMAC 输入逐字节一致', async () => {
    const derived = await deriveRelaySessionToken(VECTOR_SECRET, VECTOR_ROOM, VECTOR_AT);
    expect(derived.token).toBe(
      '110699233146d2e5fe8492c3eeba7c41cd2db347eb2f47b7bab9ab4186cf2424',
    );
    expect(derived.token).toMatch(/^[0-9a-f]{64}$/);
    // 1700000000 落在第 5666666 个桶；token 到下下个桶起点失效。
    expect(derived.expiresAt).toBe((5666666 + 2) * RELAY_SESSION_TOKEN_WINDOW_SECS * 1000);
  });

  it('同一时间桶稳定，跨桶变化，且不同房间/secret 不相等', async () => {
    const start = 5666666 * RELAY_SESSION_TOKEN_WINDOW_SECS * 1000;
    const a = await deriveRelaySessionToken(VECTOR_SECRET, VECTOR_ROOM, start);
    const sameBucket = await deriveRelaySessionToken(VECTOR_SECRET, VECTOR_ROOM, start + 299_999);
    const nextBucket = await deriveRelaySessionToken(VECTOR_SECRET, VECTOR_ROOM, start + 300_000);
    const otherRoom = await deriveRelaySessionToken(VECTOR_SECRET, 's-other', start);
    const otherSecret = await deriveRelaySessionToken('another-secret', VECTOR_ROOM, start);

    expect(sameBucket.token).toBe(a.token);
    expect(nextBucket.token).not.toBe(a.token);
    expect(otherRoom.token).not.toBe(a.token);
    expect(otherSecret.token).not.toBe(a.token);
    expect(a.expiresAt).toBe(sameBucket.expiresAt);
    expect(nextBucket.expiresAt).toBe(a.expiresAt + RELAY_SESSION_TOKEN_WINDOW_SECS * 1000);
  });

  it('会话房间固定为 s-<sessionId>，不做哈希或截断', () => {
    expect(sessionRelayRoom('abc-123')).toBe('s-abc-123');
    expect(sessionRelayRoom('abc-123')).not.toBe(sessionRelayRoom('abc-124'));
  });
});
