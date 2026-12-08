/**
 * presence 基础件：canonical 待签串、请求头解析、Ed25519 验签、上报记录与 (Id, nonce) 反重放表。
 * 契约：device_id(32 hex) / pubkey(32B ed25519) / endpoints(≤8) / allow(≤32) / TTL 180s；
 * 字段用 LF 分隔的全 ASCII canonical 串，domain 前缀区分签名用途。
 * 隐私：不存在 / 未授权 / 已过期 / 已撤销 对外统一 404。
 * 本文件不碰 HTTP 状态码，路由与错误映射在 src/api/presence.ts。
 */
import type { Env } from '../env';
import { hexToBytes, sha256Hex } from './crypto';
import { decodeBase64, isValidEd25519Pubkey } from './validate';

/** 上报后 180s 内可查；上报周期 60s，允许漏两次心跳（比 device-do 的 90s 宽一档）。 */
export const PRESENCE_TTL_MS = 180_000;

/** |ts - now| ≤ 120s。 */
export const PRESENCE_TS_SKEW_SECONDS = 120;

/** nonce 存 300s：必须 ≥ ts 窗口（120s），否则窗口内重放仍能成功。 */
export const PRESENCE_NONCE_TTL_MS = 300_000;

/** allow 上限 32 条。 */
export const PRESENCE_MAX_ALLOW = 32;

/** 四种失败情况统一 404，并把耗时补齐到该下限（属于对外时序特征）。 */
export const PRESENCE_NOT_FOUND_PADDING_MS = 50;

/** 请求头里的 id 是 32 hex（device_id 或 client_id）。 */
export const PRESENCE_ID_PATTERN = /^[0-9a-f]{32}$/;

/** nonce 32 hex，小写；它参与 canonical，大小写必须一字不差，所以不做归一化。 */
const NONCE_PATTERN = /^[0-9a-f]{32}$/;
/** 128 hex = 64 字节 Ed25519 签名。签名不进 canonical，大小写可以归一化。 */
const SIGNATURE_PATTERN = /^[0-9a-fA-F]{128}$/;
/** 十进制 unix 秒；上限 12 位是为了挡住 1e9 / 0x10 这类能骗过 Number() 的写法。 */
const TS_PATTERN = /^[0-9]{1,12}$/;

/** domain 前缀：与 hrafnspan-auth 的登录 proof（nonce 与 device_id 拼接）彻底分开。 */
const REPORT_DOMAIN = 'ORP1-PRESENCE-REPORT';
const QUERY_DOMAIN = 'ORP1-PRESENCE-QUERY';

export const PRESENCE_REPORT_PATH = '/api/presence/report';
export const PRESENCE_LOOKUP_PATH = '/api/presence/lookup';

/** WebCrypto 的 Ed25519 参数（raw 公钥导入 + verify）；Workers 已支持，无需额外依赖。 */
const ED25519 = 'Ed25519';
const encoder = new TextEncoder();


/** 上报待签串。ts 用请求头里的原始文本，不做数字归一化：客户端签的就是那串十进制。 */
export function presenceReportCanonical(
  deviceId: string,
  tsText: string,
  nonce: string,
  bodyHash: string,
): string {
  return [REPORT_DOMAIN, 'POST', PRESENCE_REPORT_PATH, deviceId, tsText, nonce, bodyHash].join('\n');
}

/** 查询待签串：在 id 之后多一个 target，第三行路径不同（domain 相同、路径区分用途）。 */
export function presenceQueryCanonical(
  clientId: string,
  target: string,
  tsText: string,
  nonce: string,
  bodyHash: string,
): string {
  return [
    QUERY_DOMAIN,
    'POST',
    PRESENCE_LOOKUP_PATH,
    clientId,
    target,
    tsText,
    nonce,
    bodyHash,
  ].join('\n');
}


export interface PresenceAuthHeaders {
  /** 上报时是 device_id，查询时是 client_id；两种都是 32 hex。 */
  id: string;
  /** 解析后的 unix 秒，只用于时间窗判定。 */
  ts: number;
  /** 原样参与 canonical 的十进制文本。 */
  tsText: string;
  nonce: string;
  /** 128 hex，已转小写。 */
  sigHex: string;
}

/** 四个头缺一个、或形状不对，都返回 null（调用方统一 401，不区分缺哪个）。 */
export function parsePresenceAuthHeaders(headers: Headers): PresenceAuthHeaders | null {
  const id = headers.get('x-or-presence-id')?.trim() ?? '';
  const tsText = headers.get('x-or-presence-ts')?.trim() ?? '';
  const nonce = headers.get('x-or-presence-nonce')?.trim() ?? '';
  const sigHex = headers.get('x-or-presence-sig')?.trim().toLowerCase() ?? '';

  if (!PRESENCE_ID_PATTERN.test(id)) return null;
  if (!TS_PATTERN.test(tsText)) return null;
  if (!NONCE_PATTERN.test(nonce)) return null;
  if (!SIGNATURE_PATTERN.test(sigHex)) return null;

  const ts = Number(tsText);
  if (!Number.isSafeInteger(ts)) return null;
  return { id, ts, tsText, nonce, sigHex };
}

/** |ts - now| ≤ 120s（整秒比较，避免同一秒内的毫秒抖动被误判）。 */
export function presenceTsFresh(ts: number, now: number): boolean {
  return Math.abs(Math.floor(now / 1000) - ts) <= PRESENCE_TS_SKEW_SECONDS;
}


/** 用原始 32 字节公钥验签；任何形状问题都按验签失败处理（鉴权路径不能冒 500）。 */
export async function verifyPresenceSignature(
  pubkeyB64: string,
  signatureHex: string,
  message: string,
): Promise<boolean> {
  const raw = decodeBase64(pubkeyB64);
  if (!raw || raw.length !== 32) return false;

  let signature: Uint8Array;
  try {
    signature = hexToBytes(signatureHex);
  } catch {
    return false;
  }
  if (signature.length !== 64) return false;

  try {
    const key = await crypto.subtle.importKey('raw', raw, ED25519, false, ['verify']);
    return await crypto.subtle.verify(ED25519, key, signature, encoder.encode(message));
  } catch (error) {
    console.warn(JSON.stringify({ evt: 'presence.verify_failed', error: String(error) }));
    return false;
  }
}

/** 公钥指纹：sha256(32 字节原文) 的小写 hex。409 只回指纹，不回已登记的公钥本身。 */
export async function presenceFingerprint(pubkeyB64: string): Promise<string> {
  const raw = decodeBase64(pubkeyB64);
  if (!raw) return '';
  return sha256Hex(raw);
}


export interface PresenceAllowEntry {
  /** 控制端 client_id（32 hex）。 */
  id: string;
  /** 控制端 ed25519 公钥（base64）。必须带：理由见下。 */
  pubkey: string;
}

export type PresenceAllowParse =
  | { ok: true; entries: PresenceAllowEntry[] }
  | { ok: false };

  /** 规范化 allow：0..32 条 { id, pubkey }，按 id 去重。裸 id 无效（400）：服务端无法校验归属，等于允许冒充。 */
export function parsePresenceAllow(value: unknown): PresenceAllowParse {
  if (!Array.isArray(value) || value.length > PRESENCE_MAX_ALLOW) return { ok: false };
  const byId = new Map<string, string>();
  for (const item of value) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return { ok: false };
    const record = item as Record<string, unknown>;
    const id = typeof record.id === 'string' ? record.id.trim() : '';
    if (!PRESENCE_ID_PATTERN.test(id)) return { ok: false };
    if (!isValidEd25519Pubkey(record.pubkey)) return { ok: false };
    const pubkey: string = record.pubkey;
    const seen = byId.get(id);
    if (seen !== undefined && seen !== pubkey) return { ok: false }; // 同一 id 两把公钥 = 上报端有 bug
    byId.set(id, pubkey);
  }
  return { ok: true, entries: [...byId].map(([id, pubkey]) => ({ id, pubkey })) };
}


export interface PresenceRecord {
  deviceId: string;
  pubkey: string;
  /** 1..8 条已规范化端点；空数组表示这条记录不可用（正常写入不会出现）。 */
  endpoints: string[];
  allow: PresenceAllowEntry[];
  /** 毫秒时间戳。 */
  updatedAt: number;
}

interface PresenceRow {
  device_id: string;
  pubkey: string;
  endpoints_json: string;
  allow_json: string;
  updated_at: number;
}

/** 读一行；JSON 坏了按「没有可用记录」处理，不把半截记录当授权依据。 */
export async function loadPresence(env: Env, deviceId: string): Promise<PresenceRecord | null> {
  const row = await env.DB.prepare(
    'SELECT device_id, pubkey, endpoints_json, allow_json, updated_at FROM presence_devices WHERE device_id = ?',
  )
    .bind(deviceId)
    .first<PresenceRow>();
  if (!row) return null;

  let endpoints: unknown;
  let allow: unknown;
  try {
    endpoints = JSON.parse(row.endpoints_json);
    allow = JSON.parse(row.allow_json);
  } catch {
    return null;
  }
  if (!Array.isArray(endpoints) || !Array.isArray(allow)) return null;

  const normalized = endpoints.filter((item): item is string => typeof item === 'string');
  const parsedAllow = parsePresenceAllow(allow);
  return {
    deviceId: row.device_id,
    pubkey: row.pubkey,
    endpoints: normalized,
    allow: parsedAllow.ok ? parsedAllow.entries : [],
    updatedAt: Number(row.updated_at),
  };
}

export type PresenceSaveResult =
  | { ok: true; updatedAt: number }
  | { ok: false; reason: 'conflict' };

/** 覆盖写 + 公钥不可变守卫；SQL 逐行拼是为了 Diff 可读，值全部走 bind。 */
const SAVE_PRESENCE_SQL = [
  'INSERT INTO presence_devices (device_id, pubkey, endpoints_json, allow_json, created_at, updated_at)',
  'VALUES (?, ?, ?, ?, ?, ?)',
  'ON CONFLICT(device_id) DO UPDATE SET',
  '  endpoints_json = excluded.endpoints_json,',
  '  allow_json = excluded.allow_json,',
  '  updated_at = excluded.updated_at',
  'WHERE presence_devices.pubkey = excluded.pubkey',
  'RETURNING updated_at',
].join('\n');

/**
 * 写入/覆盖一行。pubkey 首次登记后不可改：WHERE 守卫让换公钥的 UPDATE 变 0 行并返回 conflict，
 * 并发时也不会互相覆盖，无需先读后写。
 */
export async function savePresence(
  env: Env,
  input: {
    deviceId: string;
    pubkey: string;
    endpoints: string[];
    allow: PresenceAllowEntry[];
    now: number;
  },
): Promise<PresenceSaveResult> {
  const row = await env.DB.prepare(SAVE_PRESENCE_SQL)
    .bind(
      input.deviceId,
      input.pubkey,
      JSON.stringify(input.endpoints),
      JSON.stringify(input.allow),
      input.now,
      input.now,
    )
    .first<{ updated_at: number }>();

  if (!row) return { ok: false, reason: 'conflict' };
  return { ok: true, updatedAt: Number(row.updated_at) };
}


const CONSUME_NONCE_SQL = [
  'INSERT INTO presence_nonces (owner_id, nonce, seen_at) VALUES (?, ?, ?)',
  'ON CONFLICT(owner_id, nonce) DO UPDATE SET seen_at = excluded.seen_at',
  'WHERE presence_nonces.seen_at < ?',
  'RETURNING seen_at',
].join('\n');

/**
 * 消耗 (Id, nonce)：true = 首次（放行），false = 窗口内重放。
 * 单条 UPSERT ... RETURNING 原子；窗口外老 nonce 允许复用，表因此自清理。
 */
export async function consumePresenceNonce(
  env: Env,
  ownerId: string,
  nonce: string,
  now: number,
): Promise<boolean> {
  const row = await env.DB.prepare(CONSUME_NONCE_SQL)
    .bind(ownerId, nonce, now, now - PRESENCE_NONCE_TTL_MS)
    .first<{ seen_at: number }>();
  return row !== null && row !== undefined;
}
