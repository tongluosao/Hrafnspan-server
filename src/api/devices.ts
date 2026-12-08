/**
 * 设备接口：新增、改名、列表/单个（带在线状态与最近可直连地址）、吊销、WebSocket 长连接。
 * 服务器只存 ed25519 公钥与名字，不存私钥、不代签；地址列只由 recordDeviceAddresses 写入。
 */
import type { Env } from '../env';
import type { AuthContext } from './session-auth';
import { parseStoredEndpoints } from '../lib/addr';
import { writeAudit } from '../lib/audit';
import { errorJson, json, readJsonObject } from '../lib/http';
import { isValidEd25519Pubkey, validateDeviceName } from '../lib/validate';

interface DeviceRow {
  id: string;
  name: string;
  pubkey: string;
  created_at: number;
  last_seen: number | null;
  revoked_at: number | null;
  last_addr: string | null;
  endpoints_json: string | null;
  addr_updated_at: number | null;
}

const DEVICE_COLUMNS =
  'id, name, pubkey, created_at, last_seen, revoked_at, last_addr, endpoints_json, addr_updated_at';

export async function handleDevices(
  request: Request,
  env: Env,
  url: URL,
  auth: AuthContext,
): Promise<Response> {
  const segments = url.pathname.split('/').filter(Boolean); // api / devices / :id / ws|kick
  const deviceId = segments[2] ?? null;
  const isSocket = segments.length === 4 && segments[3] === 'ws';
  const isKick = segments.length === 4 && segments[3] === 'kick';

  if (!deviceId) {
    if (request.method === 'GET') return listDevices(env, auth);
    if (request.method === 'POST') return createDevice(request, env, auth);
    return errorJson(405, 'method_not_allowed');
  }
  if (isSocket) {
    if (request.method !== 'GET') return errorJson(405, 'method_not_allowed');
    return openDeviceSocket(request, env, auth, deviceId);
  }
  if (isKick) {
    if (request.method !== 'POST') return errorJson(405, 'method_not_allowed');
    return kickDevice(env, auth, deviceId);
  }
  if (segments.length === 4 && segments[3] === 'login-session') {
    if (request.method !== 'POST') return errorJson(405, 'method_not_allowed');
    return bindDeviceSession(env, auth, deviceId);
  }
  if (segments.length === 3) {
    if (request.method === 'GET') return readDevice(env, auth, deviceId);
    if (request.method === 'PATCH') return renameDevice(request, env, auth, deviceId);
    if (request.method === 'DELETE') return revokeDevice(env, auth, deviceId);
    return errorJson(405, 'method_not_allowed');
  }
  return errorJson(404, 'not_found');
}

async function createDevice(request: Request, env: Env, auth: AuthContext): Promise<Response> {
  const body = await readJsonObject(request);
  if (!body) return errorJson(400, 'invalid_body');
  const name = validateDeviceName(body.name);
  if (!name) return errorJson(400, 'invalid_name');
  const pubkey = typeof body.pubkey === 'string' ? body.pubkey.trim() : '';
  if (!isValidEd25519Pubkey(pubkey)) return errorJson(400, 'invalid_pubkey');

  const id = crypto.randomUUID();
  const now = Date.now();
  try {
    await env.DB.prepare(
      'INSERT INTO devices (id, user_id, pubkey, name, created_at, last_seen, revoked_at) VALUES (?, ?, ?, ?, ?, NULL, NULL)',
    )
      .bind(id, auth.userId, pubkey, name, now)
      .run();
  } catch (error) {
    if (String(error).toLowerCase().includes('unique')) return errorJson(409, 'device_exists');
    throw error;
  }
  await writeAudit(env, auth.userId, 'device_added', id);
  // 新设备还没有任何地址上报；显式给 null/[]，客户端不必区分字段缺失。
  return json(
    {
      ok: true,
      device: {
        id,
        name,
        pubkey,
        createdAt: now,
        lastSeen: null,
        online: false,
        addr: null,
        endpoints: [],
        last_addr: null,
        addrUpdatedAt: null,
      },
    },
    201,
  );
}

async function listDevices(env: Env, auth: AuthContext): Promise<Response> {
  const rows = await env.DB.prepare(
    `SELECT ${DEVICE_COLUMNS} FROM devices WHERE user_id = ? AND revoked_at IS NULL ORDER BY created_at ASC`,
  )
    .bind(auth.userId)
    .all<DeviceRow>();
  const devices = await Promise.all(rows.results.map((row) => toDeviceView(env, row)));
  return json({ ok: true, devices });
}

/** 单设备读取：只查当前账号名下、未吊销的行；别人的设备一律 404（不泄露存在性）。 */
async function readDevice(env: Env, auth: AuthContext, deviceId: string): Promise<Response> {
  const row = await loadDevice(env, auth.userId, deviceId);
  if (!row || row.revoked_at !== null) return errorJson(404, 'device_not_found');
  return json({ ok: true, device: await toDeviceView(env, row) });
}

async function renameDevice(
  request: Request,
  env: Env,
  auth: AuthContext,
  deviceId: string,
): Promise<Response> {
  const body = await readJsonObject(request);
  if (!body) return errorJson(400, 'invalid_body');
  const name = validateDeviceName(body.name);
  if (!name) return errorJson(400, 'invalid_name');

  const result = await env.DB.prepare(
    'UPDATE devices SET name = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL',
  )
    .bind(name, deviceId, auth.userId)
    .run();
  if ((result.meta.changes ?? 0) === 0) return errorJson(404, 'device_not_found');

  const row = await loadDevice(env, auth.userId, deviceId);
  if (!row) return errorJson(404, 'device_not_found');
  await writeAudit(env, auth.userId, 'device_renamed', deviceId);
  return json({ ok: true, device: await toDeviceView(env, row) });
}

async function revokeDevice(env: Env, auth: AuthContext, deviceId: string): Promise<Response> {
  const now = Date.now();
  const [result] = await env.DB.batch([
    env.DB.prepare('UPDATE devices SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL')
      .bind(now, deviceId, auth.userId),
    env.DB.prepare('DELETE FROM sessions WHERE device_id = ? AND user_id = ?')
      .bind(deviceId, auth.userId),
  ]);
  if ((result.meta.changes ?? 0) === 0) {
    const existing = await loadDevice(env, auth.userId, deviceId);
    if (!existing) return errorJson(404, 'device_not_found');
    return errorJson(409, 'device_already_revoked');
  }
  // 断掉该设备的所有长连接并清掉离线收件箱。
  try {
    await deviceStub(env, deviceId).fetch(new Request('https://device.internal/revoke', { method: 'POST' }));
  } catch (error) {
    console.error(JSON.stringify({ evt: 'device.revoke_fanout_failed', deviceId, error: String(error) }));
  }
  await writeAudit(env, auth.userId, 'device_revoked', deviceId);
  return json({ ok: true });
}

async function bindDeviceSession(env: Env, auth: AuthContext, deviceId: string): Promise<Response> {
  const result = await env.DB.prepare(
    `UPDATE sessions SET device_id = ? WHERE id = ? AND user_id = ?
       AND (device_id IS NULL OR device_id = ?)
       AND EXISTS (SELECT 1 FROM devices WHERE id = ? AND user_id = ? AND revoked_at IS NULL)`,
  ).bind(deviceId, auth.sessionId, auth.userId, deviceId, deviceId, auth.userId).run();
  if ((result.meta.changes ?? 0) > 0) return json({ ok: true });

  const device = await loadDevice(env, auth.userId, deviceId);
  if (!device) return errorJson(404, 'device_not_found');
  if (device.revoked_at !== null) return errorJson(409, 'device_revoked');
  return errorJson(409, 'device_session_unavailable');
}

/**
 * 强制下线：让 DeviceDO 关掉该设备所有 WebSocket（不吊销，可立刻重连）。
 * 返回实际关闭的连接数；设备离线也返回 200（closed: 0）。
 */
async function kickDevice(env: Env, auth: AuthContext, deviceId: string): Promise<Response> {
  const device = await loadDevice(env, auth.userId, deviceId);
  if (!device || device.revoked_at !== null) return errorJson(404, 'device_not_found');
  let closed = 0;
  try {
    const response = await deviceStub(env, device.id).fetch(
      new Request('https://device.internal/kick', { method: 'POST' }),
    );
    if (response.ok) {
      const data = (await response.json()) as { closed?: unknown };
      closed = typeof data.closed === 'number' ? data.closed : 0;
    }
  } catch (error) {
    // DO 不可用时明确报错：调用方需要知道「没踢成」，不能假装成功。
    console.error(JSON.stringify({ evt: 'device.kick_failed', deviceId, error: String(error) }));
    return errorJson(503, 'internal_error');
  }
  await writeAudit(env, auth.userId, 'device_kicked', device.id);
  return json({ ok: true, closed });
}

async function openDeviceSocket(
  request: Request,
  env: Env,
  auth: AuthContext,
  deviceId: string,
): Promise<Response> {
  if ((request.headers.get('upgrade') ?? '').toLowerCase() !== 'websocket') {
    return errorJson(426, 'upgrade_required');
  }
  const device = await loadDevice(env, auth.userId, deviceId);
  if (!device) return errorJson(404, 'device_not_found');
  if (device.revoked_at !== null) return errorJson(409, 'device_revoked');

  const headers = new Headers(request.headers);
  headers.set('x-orm-device', device.id);
  headers.set('x-orm-user', auth.userId);
  // 握手 query（?addr= / ?endpoints=）要原样带到 DO，设备在那里上报自己的可拨地址。
  const upstream = new URL('https://device.internal/ws');
  upstream.search = new URL(request.url).search;
  return deviceStub(env, device.id).fetch(new Request(upstream, { method: 'GET', headers }));
}

async function toDeviceView(env: Env, row: DeviceRow) {
  const endpoints = parseStoredEndpoints(row.last_addr, row.endpoints_json);
  const addr = endpoints[0] ?? null;
  return {
    id: row.id,
    name: row.name,
    pubkey: row.pubkey,
    createdAt: row.created_at,
    lastSeen: row.last_seen,
    online: await deviceOnline(env, row.id),
    // addr 与 endpoints[0] 恒等；endpoints 保留设备上报顺序（首条最可能可拨）。
    addr,
    endpoints,
    // 兼容别名：老客户端认 last_addr，新代码请用 addr。
    last_addr: addr,
    // 最近一次地址上报时间；null = 从未上报，或行早于 0003 迁移。
    addrUpdatedAt: row.addr_updated_at,
  };
}

export async function loadDevice(env: Env, userId: string, deviceId: string): Promise<DeviceRow | null> {
  return env.DB.prepare(`SELECT ${DEVICE_COLUMNS} FROM devices WHERE id = ? AND user_id = ?`)
    .bind(deviceId, userId)
    .first<DeviceRow>();
}

export function deviceStub(env: Env, deviceId: string): DurableObjectStub {
  return env.DEVICES.get(env.DEVICES.idFromName(deviceId));
}

export async function deviceOnline(env: Env, deviceId: string): Promise<boolean> {
  try {
    const response = await deviceStub(env, deviceId).fetch(
      new Request('https://device.internal/presence'),
    );
    if (!response.ok) return false;
    const data = (await response.json()) as { online?: boolean };
    return data.online === true;
  } catch {
    return false;
  }
}
