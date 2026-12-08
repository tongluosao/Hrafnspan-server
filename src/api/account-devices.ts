/**
 * 账号设备表：GET /api/account/devices 与 GET /api/account/devices/{id}。
 * 与 /api/devices 分工：后者是设备自己视角（未吊销、无分页、带 addr/endpoints）；
 * 这里分页、带吊销态、只给指纹不给整条地址，供控制台批量导入与排障。
 * 可见范围：普通账号只看自己；管理员默认全站并可 email 子串过滤，普通账号传 email 一律 403。
 * 在线口径复用 DeviceDO 的 /presence（活跃 WS 且心跳未超 90s）；已吊销直接 online=false。
 */
import type { Env } from '../env';
import { isAdmin } from '../lib/admin';
import { decodeBase64 } from '../lib/validate';
import { sha256Hex } from '../lib/crypto';
import { errorJson, json } from '../lib/http';
import type { AuthContext } from './session-auth';
import { deviceOnline } from './devices';

/** 控制台三档 50/100/200；服务端放宽到 1..200，脚本可取更小页。 */
export const ACCOUNT_DEFAULT_PAGE_SIZE = 50;
export const ACCOUNT_MAX_PAGE_SIZE = 200;
const MAX_PAGE = 100_000;
const MAX_EMAIL_FILTER_LENGTH = 100;
/** 一页内最多同时向 8 个 DeviceDO 取在线状态，避免 200 台打成一堵子请求。 */
const ONLINE_CONCURRENCY = 8;

interface AccountDeviceRow {
  id: string;
  name: string;
  pubkey: string;
  created_at: number;
  last_seen: number | null;
  revoked_at: number | null;
  email: string | null;
}

const ACCOUNT_DEVICE_COLUMNS =
  'd.id, d.name, d.pubkey, d.created_at, d.last_seen, d.revoked_at, u.email AS email';

export async function handleAccountDevices(
  request: Request,
  env: Env,
  url: URL,
  auth: AuthContext,
): Promise<Response> {
  // segments: api / account / devices / :id
  const segments = url.pathname.split('/').filter(Boolean);
  const deviceId = segments[3] ?? null;
  if (request.method !== 'GET') return errorJson(405, 'method_not_allowed');

  try {
    if (deviceId !== null) {
      if (segments.length !== 4) return errorJson(404, 'not_found');
      return await readAccountDevice(env, auth, deviceId);
    }
    if (segments.length !== 3) return errorJson(404, 'not_found');
    return await listAccountDevices(env, auth, url);
  } catch (error) {
    console.error(JSON.stringify({ evt: 'account_devices.failed', error: String(error) }));
    return errorJson(500, 'internal_error');
  }
}

type Scope = 'self' | 'all';

interface Filters {
  includeRevoked: boolean;
  /** 邮箱子串（已 trim、小写），仅管理员可用；null 表示不限。 */
  email: string | null;
}

async function listAccountDevices(env: Env, auth: AuthContext, url: URL): Promise<Response> {
  const params = url.searchParams;
  const admin = await isAdmin(env, auth.userId);

  const emailRaw = (params.get('email') ?? '').trim();
  let email: string | null = null;
  if (emailRaw.length > 0) {
    if (!admin) return errorJson(403, 'admin_required');
    if (emailRaw.length > MAX_EMAIL_FILTER_LENGTH) return errorJson(400, 'invalid_email_filter');
    email = emailRaw.toLowerCase();
  }

  const filters: Filters = { includeRevoked: parseIncludeRevoked(params.get('includeRevoked')), email };
  const scope: Scope = admin ? 'all' : 'self';
  const page = parseBoundedInt(params.get('page'), 1, 1, MAX_PAGE);
  const pageSize = parseBoundedInt(
    params.get('pageSize'),
    ACCOUNT_DEFAULT_PAGE_SIZE,
    1,
    ACCOUNT_MAX_PAGE_SIZE,
  );
  const offset = (page - 1) * pageSize;

  const where = buildWhere(filters, scope === 'all' ? null : auth.userId);

  const totalRow = await env.DB.prepare(
    `SELECT COUNT(*) AS total FROM devices d LEFT JOIN users u ON u.id = d.user_id ${where.sql}`,
  )
    .bind(...where.binds)
    .first<{ total: number }>();
  const total = typeof totalRow?.total === 'number' ? totalRow.total : 0;

  const rows = await env.DB.prepare(
    `SELECT ${ACCOUNT_DEVICE_COLUMNS} FROM devices d
       LEFT JOIN users u ON u.id = d.user_id
       ${where.sql}
       ORDER BY d.created_at DESC, d.id DESC
       LIMIT ? OFFSET ?`,
  )
    .bind(...where.binds, pageSize, offset)
    .all<AccountDeviceRow>();

  const devices = await mapLimit(rows.results ?? [], ONLINE_CONCURRENCY, toAccountDeviceView(env));

  return json({
    ok: true,
    scope,
    devices,
    page,
    pageSize,
    total,
    hasMore: offset + devices.length < total,
  });
}

/** 单设备读取：同一可见范围；已吊销也返回（revoked=true），不存在/无权一律 404。 */
async function readAccountDevice(env: Env, auth: AuthContext, deviceId: string): Promise<Response> {
  const admin = await isAdmin(env, auth.userId);
  const row = await env.DB.prepare(
    `SELECT ${ACCOUNT_DEVICE_COLUMNS} FROM devices d
       LEFT JOIN users u ON u.id = d.user_id
       WHERE d.id = ? AND (? = 1 OR d.user_id = ?)`,
  )
    .bind(deviceId, admin ? 1 : 0, auth.userId)
    .first<AccountDeviceRow>();
  if (!row) return errorJson(404, 'device_not_found');
  return json({ ok: true, device: await toAccountDeviceView(env)(row) });
}

/** 行 -> 视图。列表只给公钥指纹，单条详情再看整条公钥。 */
function toAccountDeviceView(env: Env): (row: AccountDeviceRow) => Promise<AccountDeviceView> {
  return async (row) => {
    const revoked = row.revoked_at !== null;
    return {
      id: row.id,
      name: row.name,
      pubkeyFingerprint: await pubkeyFingerprint(row.pubkey),
      createdAt: row.created_at,
      lastSeen: row.last_seen,
      // 吊销即离线；否则问 DeviceDO（90 秒窗口口径与 /api/devices 完全一致）。
      online: revoked ? false : await deviceOnline(env, row.id),
      revoked,
      revokedAt: row.revoked_at,
      email: row.email,
    };
  };
}

interface AccountDeviceView {
  id: string;
  name: string;
  pubkeyFingerprint: string;
  createdAt: number;
  lastSeen: number | null;
  online: boolean;
  revoked: boolean;
  revokedAt: number | null;
  email: string | null;
}

/**
 * 指纹 = sha256(32 字节公钥) 的小写 hex，前缀标算法，形如 sha256:ab…。
 * 公钥本就公开，指纹只作「同一把钥匙」的短标识。
 */
export async function pubkeyFingerprint(pubkey: string): Promise<string> {
  const bytes = decodeBase64(pubkey);
  const digest = bytes ? await sha256Hex(bytes) : await sha256Hex(pubkey);
  return `sha256:${digest}`;
}

interface WhereClause {
  sql: string;
  binds: Array<string | number>;
}

/** 只拼固定片段与占位符，用户输入全部进 binds（与审计的实现同套路）。 */
function buildWhere(filters: Filters, userId: string | null): WhereClause {
  const clauses: string[] = [];
  const binds: Array<string | number> = [];

  if (userId !== null) {
    clauses.push('d.user_id = ?');
    binds.push(userId);
  }
  if (!filters.includeRevoked) {
    clauses.push('d.revoked_at IS NULL');
  }
  if (filters.email !== null) {
    clauses.push("LOWER(u.email) LIKE ? ESCAPE '\\'");
    binds.push(`%${escapeLike(filters.email)}%`);
  }

  return { sql: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '', binds };
}

/** LIKE 里 % _ \ 是元字符：先转义，用户搜的才是字面量。 */
function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

/** includeRevoked 缺省 true（设备表要看吊销态）；只有明确 0/false/off/no 才隐藏。 */
function parseIncludeRevoked(raw: string | null): boolean {
  if (raw === null) return true;
  const value = raw.trim().toLowerCase();
  if (value === '') return true;
  return !(value === '0' || value === 'false' || value === 'off' || value === 'no');
}

/** 非法/越界参数回落或夹紧，不因一个查询串把整页打成 400（与审计一致）。 */
function parseBoundedInt(raw: string | null, fallback: number, min: number, max: number): number {
  if (raw === null || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min) return fallback;
  return Math.min(value, max);
}

/** 有并发上限的 map：保持顺序，errors 直接向上抛（外层统一 500）。 */
async function mapLimit<T, R>(
  items: T[],
  limit: number,
  mapper: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      results[index] = await mapper(items[index] as T);
    }
  });
  await Promise.all(workers);
  return results;
}
