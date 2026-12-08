/**
 * 会合接口：创建会话、双方读取、目标上报 answer、提前关闭。
 * 服务器只做转交与去重：offer / answer 一律按不透明 base64 字符串存，不解析、不进日志。
 */
import type { Env } from '../env';
import type { AuthContext } from './session-auth';
import { loadDevice, deviceStub } from './devices';
import { selectSessionRelay } from './relays';
import { errorJson, json, readJsonObject } from '../lib/http';
import { listIndexedSessions } from '../lib/session-index';
import {
  parseTtlSeconds,
  validateCandidates,
  validateOpaquePayload,
} from '../lib/validate';

/** 每台发起设备 60 秒内最多创建 20 个会话（DeviceDO 内固定窗口计数）。 */
export const SESSION_RATE_LIMIT = 20;
export const SESSION_RATE_WINDOW_MS = 60_000;

/** 会话列表只服务控制台「会话」页：最近 20 条，最多 50 条。 */
export const SESSION_LIST_DEFAULT_LIMIT = 20;
export const SESSION_LIST_MAX_LIMIT = 50;

/**
 * GET /api/sessions?limit=20：最近会话的 D1 索引快照（不读 DO）。
 * 索引是「尽力同步」，与 DO 的真实状态最多差一次写入；控制台只读来列表/点断开，
 * 详情仍以 GET /api/sessions/{id} 为准。
 */
export async function listSessions(env: Env, auth: AuthContext, url: URL): Promise<Response> {
  const limit = parseLimit(url.searchParams.get('limit'));
  const now = Date.now();
  const rows = await listIndexedSessions(env, auth.userId, limit);
  return json({
    ok: true,
    sessions: rows.map((row) => ({
      id: row.id,
      state:
        (row.state === 'waiting' || row.state === 'answered') && now >= row.deadline
          ? 'expired'
          : row.state,
      initiatorDeviceId: row.initiator_device_id,
      targetDeviceId: row.target_device_id,
      createdAt: row.created_at,
      deadline: row.deadline,
      updatedAt: row.updated_at,
    })),
  });
}

function parseLimit(raw: string | null): number {
  if (raw === null || raw.trim() === '') return SESSION_LIST_DEFAULT_LIMIT;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) return SESSION_LIST_DEFAULT_LIMIT;
  return Math.min(value, SESSION_LIST_MAX_LIMIT);
}

export async function createSession(
  request: Request,
  env: Env,
  auth: AuthContext,
): Promise<Response> {
  const body = await readJsonObject(request);
  if (!body) return errorJson(400, 'invalid_body');

  const initiatorDeviceId = readString(body.initiatorDeviceId);
  const targetDeviceId = readString(body.targetDeviceId);
  if (!initiatorDeviceId || !targetDeviceId) return errorJson(400, 'invalid_body');
  if (initiatorDeviceId === targetDeviceId) return errorJson(400, 'same_device');

  const candidates = validateCandidates(body.candidates);
  if (!candidates) return errorJson(400, 'invalid_candidates');

  const offer = validateOpaquePayload(body.offer);
  if (!offer.ok) {
    return offer.reason === 'too_large'
      ? errorJson(413, 'payload_too_large')
      : errorJson(400, 'invalid_offer');
  }

  const ttlSeconds = parseTtlSeconds(body.ttlSeconds);
  if (ttlSeconds === null) return errorJson(400, 'invalid_ttl');

  // 两端都必须在当前账号名下：账号模式下两台设备属于同一用户。
  const [initiator, target] = await Promise.all([
    loadDevice(env, auth.userId, initiatorDeviceId),
    loadDevice(env, auth.userId, targetDeviceId),
  ]);
  if (!initiator || !target) return errorJson(404, 'device_not_found');
  if (initiator.revoked_at !== null || target.revoked_at !== null) {
    return errorJson(409, 'device_revoked');
  }

  const rate = await takeRate(env, initiator.id);
  if (!rate.ok) return errorJson(429, 'rate_limited', { retryAfterSeconds: rate.retryAfterSeconds });

  const sessionId = crypto.randomUUID();
  // 中继和会话一起下发：两端拿同一个 room + 按 room 派生的短期 token。
  const relay = await selectSessionRelay(env, auth.userId, sessionId);
  const upstream = await sessionStub(env, sessionId).fetch(
    new Request('https://session.internal/create', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-orm-user': auth.userId },
      body: JSON.stringify({
        id: sessionId,
        initiatorDeviceId: initiator.id,
        targetDeviceId: target.id,
        candidates,
        offer: offer.value,
        ttlSeconds,
        ...(relay ? { relay } : {}),
      }),
    }),
  );
  return passthrough(upstream, 201);
}

export async function readSession(env: Env, auth: AuthContext, sessionId: string): Promise<Response> {
  const upstream = await sessionStub(env, sessionId).fetch(
    new Request('https://session.internal/session', {
      headers: { 'x-orm-user': auth.userId },
    }),
  );
  return passthrough(upstream);
}

export async function answerSession(
  request: Request,
  env: Env,
  auth: AuthContext,
  sessionId: string,
): Promise<Response> {
  const body = await readJsonObject(request);
  if (!body) return errorJson(400, 'invalid_body');

  const deviceId = readString(body.deviceId);
  if (!deviceId) return errorJson(400, 'invalid_body');

  const answer = validateOpaquePayload(body.answer);
  if (!answer.ok) {
    return answer.reason === 'too_large'
      ? errorJson(413, 'payload_too_large')
      : errorJson(400, 'invalid_answer');
  }
  const candidates = validateCandidates(body.candidates);
  if (!candidates) return errorJson(400, 'invalid_candidates');

  const upstream = await sessionStub(env, sessionId).fetch(
    new Request('https://session.internal/answer', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-orm-user': auth.userId },
      body: JSON.stringify({ deviceId, answer: answer.value, candidates }),
    }),
  );
  return passthrough(upstream);
}

export async function closeSession(env: Env, auth: AuthContext, sessionId: string): Promise<Response> {
  const upstream = await sessionStub(env, sessionId).fetch(
    new Request('https://session.internal/close', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-orm-user': auth.userId },
      body: '{}',
    }),
  );
  return passthrough(upstream);
}

/** 管理员强制关闭会话：不区分 waiting/answered，直接置 closed 并通知两端。 */
export async function kickSession(env: Env, auth: AuthContext, sessionId: string): Promise<Response> {
  const upstream = await sessionStub(env, sessionId).fetch(
    new Request('https://session.internal/kick', {
      method: 'POST',
      headers: { 'x-orm-user': auth.userId },
    }),
  );
  return passthrough(upstream);
}

function sessionStub(env: Env, sessionId: string): DurableObjectStub {
  return env.SESSIONS.get(env.SESSIONS.idFromName(sessionId));
}

function readString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

async function takeRate(
  env: Env,
  deviceId: string,
): Promise<{ ok: true } | { ok: false; retryAfterSeconds: number }> {
  const response = await deviceStub(env, deviceId).fetch(
    new Request('https://device.internal/rate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    }),
  );
  if (response.status === 429) {
    const data = (await response.json()) as { retryAfterSeconds?: number };
    return { ok: false, retryAfterSeconds: data.retryAfterSeconds ?? 60 };
  }
  return { ok: true };
}

async function passthrough(upstream: Response, successStatus?: number): Promise<Response> {
  const text = await upstream.text();
  const headers = new Headers({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  const status = upstream.ok && successStatus !== undefined ? successStatus : upstream.status;
  return new Response(text, { status, headers });
}
