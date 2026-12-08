/**
 * POST /api/presence/report 与 /api/presence/lookup：匿名 presence 路由。
 * 不走账号：没有 Cookie / CSRF，只有请求头里的 Ed25519 签名，故注册在 src/index.ts 的 authenticate 闸门之前。
 * 不泄漏存在性：不存在 / 未授权 / 已过期 / allow 为空返回逐字节相同的 404 并补齐到 50ms。
 * allow 由被控端签名上报，服务端只比对；日志只写事件名与计数，不写端点与对方 id。
 */
import type { Env } from '../env';
import { normalizeEndpoints } from '../lib/addr';
import { sha256Hex } from '../lib/crypto';
import { clientIp, errorJson, json } from '../lib/http';
import {
  PRESENCE_LOOKUP_PATH,
  PRESENCE_NOT_FOUND_PADDING_MS,
  PRESENCE_REPORT_PATH,
  PRESENCE_TTL_MS,
  consumePresenceNonce,
  loadPresence,
  parsePresenceAllow,
  parsePresenceAuthHeaders,
  presenceFingerprint,
  presenceQueryCanonical,
  presenceReportCanonical,
  presenceTsFresh,
  savePresence,
  verifyPresenceSignature,
} from '../lib/presence';
import { hitRateLimit } from '../lib/ratelimit';
import { isValidEd25519Pubkey } from '../lib/validate';

/** 每源 IP 每分钟 30 次查询（可被 env 覆盖，见 src/env.ts）。 */
export const PRESENCE_LOOKUP_MAX_PER_WINDOW = 30;
export const PRESENCE_LOOKUP_WINDOW_MS = 60_000;
export const PRESENCE_REPORT_MAX_PER_WINDOW = 120;
export const PRESENCE_MAX_BODY_BYTES = 128 * 1024;

/** 路由入口：由 src/index.ts 在鉴权闸门之前调用。 */
export async function handlePresence(request: Request, env: Env, path: string): Promise<Response> {
  const startedAt = Date.now();
  // 两条都是 POST：GET 只是「看一眼能不能查」的探针，必须 405。
  if (request.method !== 'POST') return errorJson(405, 'method_not_allowed');
  const scope = path === PRESENCE_REPORT_PATH ? 'report' : 'lookup';
  const limited = await presenceRateLimit(env, request, Date.now(), scope);
  if (limited) return limited;

  // 先拿原始字节：body 哈希必须覆盖客户端发出去的那份字节，不能重新 JSON.stringify。
  const bodyText = await boundedBody(request);
  if (bodyText === null) return errorJson(413, 'presence_body_too_large');
  if (path === PRESENCE_REPORT_PATH) return handleReport(request, env, bodyText);
  if (path === PRESENCE_LOOKUP_PATH) return handleLookup(request, env, bodyText, startedAt);
  return errorJson(404, 'not_found');
}

async function handleReport(request: Request, env: Env, bodyText: string): Promise<Response> {
  const now = Date.now();
  const auth = parsePresenceAuthHeaders(request.headers);
  if (!auth) return rejected('headers');
  if (!presenceTsFresh(auth.ts, now)) return rejected('ts');

  const body = parseJsonObject(bodyText);
  if (!body) return errorJson(400, 'invalid_body');
  if (!isValidEd25519Pubkey(body.pubkey)) return errorJson(400, 'invalid_pubkey');

  // 复用 addr 的规范化：只接受 ip:port、拒回环/未指定、去重、最多 8 条。
  const endpoints = normalizeEndpoints(body.endpoints);
  if (endpoints.length === 0) return errorJson(400, 'invalid_endpoints');

  const allow = parsePresenceAllow(body.allow);
  if (!allow.ok) return errorJson(400, 'invalid_allow');

  const pubkey: string = body.pubkey;
  const bodyHash = await sha256Hex(bodyText);
  const canonical = presenceReportCanonical(auth.id, auth.tsText, auth.nonce, bodyHash);

  // 用请求体里的公钥验签：首次登记时库里还没有这条记录；登记后再比对，改公钥要么 401 要么 409。
  if (!(await verifyPresenceSignature(pubkey, auth.sigHex, canonical))) return rejected('signature');

  // 验签通过才消耗 nonce：未认证的流量不该能把某个客户端稍后要用的 nonce 提前占掉。
  if (!(await consumePresenceNonce(env, auth.id, auth.nonce, now))) return rejected('nonce');

  const existing = await loadPresence(env, auth.id);
  if (existing && existing.pubkey !== pubkey) return idConflict(existing.pubkey);

  const saved = await savePresence(env, {
    deviceId: auth.id,
    pubkey,
    endpoints,
    allow: allow.entries,
    now,
  });
  if (!saved.ok) {
    // 并发下被另一把公钥抢先写入：再读一次拿到「已登记」的指纹，绝不覆盖。
    const current = await loadPresence(env, auth.id);
    return idConflict(current?.pubkey ?? '');
  }

  // 只记条数，不落端点。
  console.log(JSON.stringify({ evt: 'presence_report', count: endpoints.length }));
  return json({ ok: true, expires_at: saved.updatedAt + PRESENCE_TTL_MS });
}

async function handleLookup(
  request: Request,
  env: Env,
  bodyText: string,
  startedAt: number,
): Promise<Response> {
  const now = Date.now();

  const auth = parsePresenceAuthHeaders(request.headers);
  if (!auth) return rejected('headers');
  if (!presenceTsFresh(auth.ts, now)) return rejected('ts');

  const body = parseJsonObject(bodyText);
  if (!body) return errorJson(400, 'invalid_body');
  const target = typeof body.target === 'string' ? body.target.trim() : '';
  if (!/^[0-9a-f]{32}$/.test(target)) return errorJson(400, 'invalid_target');

  const record = await loadPresence(env, target);
  // 四种「不该回答」情况在这里合流，都走同一 notFound()，响应逐字节一致。
  if (!record) return notFound(startedAt);
  if (now - record.updatedAt > PRESENCE_TTL_MS) return notFound(startedAt);
  const entry = record.allow.find((item) => item.id === auth.id);
  if (!entry) return notFound(startedAt);

  // allow 里的公钥只能来自被控端签名上报：授权与否必须由密码学验证回答。
  const bodyHash = await sha256Hex(bodyText);
  const canonical = presenceQueryCanonical(auth.id, target, auth.tsText, auth.nonce, bodyHash);
  if (!(await verifyPresenceSignature(entry.pubkey, auth.sigHex, canonical))) {
    return rejected('signature');
  }
  if (!(await consumePresenceNonce(env, auth.id, auth.nonce, now))) return rejected('nonce');

  // 只记 ok，不落端点、不落对方 id。
  console.log(JSON.stringify({ evt: 'presence_lookup', ok: 1 }));
  return json({
    ok: true,
    device_id: target,
    endpoints: record.endpoints,
    expires_at: record.updatedAt + PRESENCE_TTL_MS,
  });
}

/**
 * 四种「不该回答」情况共用的响应。body 严格是 {"ok":false,"error":"not_found"}，
 * 不带 message / retryAfter，否则响应就不再逐字节一致。
 */
async function notFound(startedAt: number): Promise<Response> {
  const elapsed = Date.now() - startedAt;
  if (elapsed < PRESENCE_NOT_FOUND_PADDING_MS) {
    // 固定 50ms 垫平：不让「查得到」比「查不到」慢，也不让两者快慢可区分。
    await new Promise((resolve) => setTimeout(resolve, PRESENCE_NOT_FOUND_PADDING_MS - elapsed));
  }
  return json({ ok: false, error: 'not_found' }, 404);
}

/**
 * 全部鉴权失败共用一个 401；reason 只进服务端日志，客户端看到的状态码与正文完全一样。
 */
function rejected(reason: 'headers' | 'ts' | 'signature' | 'nonce'): Response {
  console.warn(JSON.stringify({ evt: 'presence_auth_rejected', reason }));
  return errorJson(401, 'presence_auth_invalid');
}

/** 409：只回已登记公钥的指纹，不回公钥本身、不回端点。 */
async function idConflict(registeredPubkey: string): Promise<Response> {
  console.warn(JSON.stringify({ evt: 'presence_id_conflict' }));
  return errorJson(409, 'presence_id_conflict', {
    registeredFingerprint: await presenceFingerprint(registeredPubkey),
  });
}

/**
 * 查询限流：每源 IP 每分钟 30 次，第 31 次起 429。key 只含 sha256(IP)，计数器故障时放行。
 */
async function presenceRateLimit(env: Env, request: Request, now: number, scope: 'report' | 'lookup'): Promise<Response | null> {
  const policy = scope === 'lookup' ? presenceLookupPolicy(env) : {
    max: positiveInt(env.PRESENCE_REPORT_MAX_PER_WINDOW, PRESENCE_REPORT_MAX_PER_WINDOW, 100_000),
    windowMs: positiveInt(env.PRESENCE_REPORT_WINDOW_SECONDS, 60, 7 * 24 * 60 * 60) * 1000,
  };
  try {
    const key = `presence:${scope}:ip:` + (await sha256Hex(clientIp(request)));
    const result = await hitRateLimit(env, { key, max: policy.max, windowMs: policy.windowMs }, now);
    if (result.allowed) return null;
    console.log(
      JSON.stringify({
        evt: 'rate_limit.blocked',
        action: `presence_${scope}_rate_limited`,
        retryAfterSeconds: result.retryAfterSeconds,
      }),
    );
    return errorJson(
      429,
      'presence_rate_limited',
      { retryAfterSeconds: result.retryAfterSeconds },
      '设备地址请求过于频繁，请稍后再试',
      { 'retry-after': String(result.retryAfterSeconds) },
    );
  } catch (error) {
    console.error(JSON.stringify({ evt: 'rate_limit.failed', action: `presence_${scope}_rate_limited`, error: String(error) }));
    return null;
  }
}

async function boundedBody(request: Request): Promise<string | null> {
  const declared = Number(request.headers.get('content-length'));
  if (declared > PRESENCE_MAX_BODY_BYTES) return null;
  if (!request.body) return '';
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > PRESENCE_MAX_BODY_BYTES) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder().decode(bytes);
}

/** env 覆盖：非法值/越界一律回落默认（与 src/lib/ratelimit.ts 同一条规则，限流不能因为写错变量就失效）。 */
function presenceLookupPolicy(env: Env): { max: number; windowMs: number } {
  return {
    max: positiveInt(env.PRESENCE_LOOKUP_MAX_PER_WINDOW, PRESENCE_LOOKUP_MAX_PER_WINDOW, 100_000),
    windowMs:
      positiveInt(env.PRESENCE_LOOKUP_WINDOW_SECONDS, PRESENCE_LOOKUP_WINDOW_MS / 1000, 7 * 24 * 60 * 60) * 1000,
  };
}

function positiveInt(raw: string | undefined, fallback: number, max: number): number {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (text === '') return fallback;
  const value = Number(text);
  if (!Number.isInteger(value) || value <= 0 || value > max) return fallback;
  return value;
}

/** 只接受 JSON 对象；数组/标量/坏 JSON 一律按 invalid_body 处理。 */
function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const data: unknown = JSON.parse(text);
    if (typeof data !== 'object' || data === null || Array.isArray(data)) return null;
    return data as Record<string, unknown>;
  } catch {
    return null;
  }
}
