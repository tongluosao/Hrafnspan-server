/**
 * 按会话派生的中继短期 token：用长期 secret 对「房间 + 时间桶」做 HMAC，
 * 服务端不下发长期 secret，中继用同一 secret 重算候选值，hello 协议不变。
 * 时间桶 300 秒，接受当前与上一桶，新 token 至少可用 5 分钟、最多 10 分钟。
 */

import { bytesToHex } from './crypto';

export const RELAY_SESSION_TOKEN_CONTEXT = 'ORP1-RELAY-SESSION-V1';
export const RELAY_SESSION_TOKEN_WINDOW_SECS = 300;
/** 中继接受当前桶 + 上一桶；token 的绝对过期时间就是下下个桶的起点。 */
export const RELAY_SESSION_TOKEN_BUCKETS_ACCEPTED = 2;

export interface RelaySessionToken {
  token: string;
  expiresAt: number;
}

/**
 * 派生某房间当前时间桶的 token。输入须与 Rust 端 relay_session_token() 逐字节一致：
 * context | room | bucket（十进制，无前导零）。
 */
export async function deriveRelaySessionToken(
  secret: string,
  room: string,
  nowMs = Date.now(),
): Promise<RelaySessionToken> {
  const bucket = Math.floor(nowMs / 1000 / RELAY_SESSION_TOKEN_WINDOW_SECS);
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const data = new TextEncoder().encode(`${RELAY_SESSION_TOKEN_CONTEXT}|${room}|${bucket}`);
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, data));
  return {
    token: bytesToHex(signature),
    expiresAt: (bucket + RELAY_SESSION_TOKEN_BUCKETS_ACCEPTED) * RELAY_SESSION_TOKEN_WINDOW_SECS * 1000,
  };
}

/** 会话中继房间名：足够短（s- + UUID = 38 字节），且同一会话两端一致。 */
export function sessionRelayRoom(sessionId: string): string {
  return `s-${sessionId}`;
}
