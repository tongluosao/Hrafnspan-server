/**
 * 中继目录（服务端下发中继 + 鉴权）。
 * 可见性：global 所有登录账号可见；users 仅 owner 与 relay_grants 里的用户可见；
 * 管理员可按邮箱授权给指定账号。
 * 只存 vps 档（host:port），TURN 仍走 /api/relay；旧部署没有目录行时回落 RELAY_* 单中继配置。
 */
import type { Env } from '../env';
import { isAdmin } from '../lib/admin';
import { writeAudit } from '../lib/audit';
import { errorJson, json, readJsonObject } from '../lib/http';
import { parseRelayEndpoint } from '../lib/relay-endpoint';
import { decryptValue, encryptValue, getSetting, kekConfigured } from '../lib/settings';
import { deriveRelaySessionToken, sessionRelayRoom } from '../lib/relay-token';
import type { AuthContext } from './session-auth';

const MAX_RELAYS_PER_USER = 10;
const MAX_GRANTS = 100;
const RELAY_NAME_MAX = 64;
const REGION_MAX = 32;
const TOKEN_MIN = 16;
const TOKEN_MAX = 512;

export interface RelayRow {
  id: string;
  name: string;
  mode: string;
  url: string;
  addr: string;
  owner_user_id: string | null;
  visibility: 'global' | 'users';
  enabled: number;
  priority: number;
  region: string | null;
  secret_ciphertext: string | null;
  created_by: string;
  created_at: number;
  updated_at: number;
}

interface RelayView {
  id: string;
  name: string;
  mode: 'vps';
  url: string;
  addr: string;
  priority: number;
  region?: string;
  /** 服务端是否保存了中继 secret；只用于展示“鉴权就绪”，不回传 secret。 */
  hasToken: boolean;
  owner: 'global' | 'self' | 'granted';
}

interface AdminRelayView extends Omit<RelayView, 'owner' | 'hasToken'> {
  enabled: boolean;
  visibility: 'global' | 'users';
  ownerUserId: string | null;
  ownerEmail: string | null;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
  hasToken: boolean;
  grantEmails: string[];
  grantUserIds: string[];
  grants: Array<{ id: string; email: string }>;
}

/** 与会话一起下发给两端的中继信息；token 是按 room 派生的短期凭据。 */
export interface SessionRelayView {
  id: string;
  name: string;
  mode: 'vps';
  url: string;
  addr: string;
  room: string;
  token?: string;
  expiresAt?: number;
}

const RELAY_COLUMNS =
  'id, name, mode, url, addr, owner_user_id, visibility, enabled, priority, region, secret_ciphertext, created_by, created_at, updated_at';

export async function handleRelays(
  request: Request,
  env: Env,
  url: URL,
  auth: AuthContext,
): Promise<Response> {
  const segments = url.pathname.split('/').filter(Boolean); // api / relays / :id / test
  const relayId = segments[2] ?? null;
  const action = segments[3] ?? null;

  if (!relayId) {
    if (request.method === 'GET') return listEffectiveRelays(env, auth);
    if (request.method === 'POST') return createOwnRelay(request, env, auth);
    return errorJson(405, 'method_not_allowed');
  }
  if (action !== null && action !== 'test') return errorJson(404, 'not_found');
  if (action === 'test') {
    if (request.method !== 'POST') return errorJson(405, 'method_not_allowed');
    return testRelay(env, auth, relayId);
  }
  if (request.method === 'PATCH' || request.method === 'PUT') {
    return updateRelay(request, env, auth, relayId, false);
  }
  if (request.method === 'DELETE') return deleteRelay(env, auth, relayId, false);
  return errorJson(405, 'method_not_allowed');
}

/** 管理员接口：全量列表 + 创建全局/指定用户/授权。 */
export async function handleAdminRelays(
  request: Request,
  env: Env,
  url: URL,
  auth: AuthContext,
): Promise<Response> {
  if (!(await isAdmin(env, auth.userId))) return errorJson(403, 'admin_required');
  const segments = url.pathname.split('/').filter(Boolean); // api / admin / relays / :id / grants
  const relayId = segments[3] ?? null;
  const action = segments[4] ?? null;

  if (!relayId) {
    if (request.method === 'GET') return listAdminRelays(env);
    if (request.method === 'POST') return createAdminRelay(request, env, auth);
    return errorJson(405, 'method_not_allowed');
  }
  if (action === 'grants') {
    if (request.method === 'PUT') return replaceGrants(request, env, auth, relayId);
    if (request.method === 'GET') return readGrants(env, relayId);
    return errorJson(405, 'method_not_allowed');
  }
  if (action !== null) return errorJson(404, 'not_found');
  if (request.method === 'PATCH' || request.method === 'PUT') {
    return updateRelay(request, env, auth, relayId, true);
  }
  if (request.method === 'DELETE') return deleteRelay(env, auth, relayId, true);
  return errorJson(405, 'method_not_allowed');
}

async function listEffectiveRelays(env: Env, auth: AuthContext): Promise<Response> {
  const count = await env.DB.prepare('SELECT COUNT(*) AS n FROM relay_servers').first<{ n: number }>();
  if ((count?.n ?? 0) === 0) {
    // 兼容旧部署：目录为空时继续用 RELAY_MODE=vps 的单个中继。
    const mode = ((await getSetting(env, 'RELAY_MODE')) ?? 'off').trim().toLowerCase();
    if (mode !== 'vps') return json({ ok: true, relays: [] });
    const url = ((await getSetting(env, 'RELAY_URL')) ?? '').trim();
    const addr = ((await getSetting(env, 'RELAY_ADDR')) ?? '').trim();
    if (!url || !addr) return json({ ok: true, relays: [] });
    return json({
      ok: true,
      relays: [
        {
          id: 'legacy',
          name: '默认中继',
          mode: 'vps',
          url,
          addr,
          priority: 0,
          owner: 'global',
        },
      ],
    });
  }

  const rows = await env.DB.prepare(
    `SELECT ${RELAY_COLUMNS},
       CASE
         WHEN visibility = 'global' THEN 'global'
         WHEN owner_user_id = ? THEN 'self'
         ELSE 'granted'
       END AS owner_kind
     FROM relay_servers r
     WHERE enabled = 1
       AND (
         visibility = 'global'
         OR owner_user_id = ?
         OR EXISTS (SELECT 1 FROM relay_grants g WHERE g.relay_id = r.id AND g.user_id = ?)
       )
     ORDER BY priority DESC, created_at ASC, id ASC`,
  )
    .bind(auth.userId, auth.userId, auth.userId)
    .all<RelayRow & { owner_kind: RelayView['owner'] }>();

  // 目录只给元数据：长期 secret 不再下发。真正建连用的短期 token 由
  // createSession 按“这次会话的房间”派生，并和会话一起返回。
  const relays: RelayView[] = (rows.results ?? []).map((row) => ({
    id: row.id,
    name: row.name,
    mode: 'vps',
    url: row.url,
    addr: row.addr,
    priority: row.priority,
    ...(row.region ? { region: row.region } : {}),
    hasToken: Boolean(row.secret_ciphertext),
    owner: row.owner_kind,
  }));
  return json({ ok: true, relays });
}

async function listAdminRelays(env: Env): Promise<Response> {
  const rows = await env.DB.prepare(
    `SELECT r.${RELAY_COLUMNS.split(', ').join(', r.')}, u.email AS owner_email
     FROM relay_servers r LEFT JOIN users u ON u.id = r.owner_user_id
     ORDER BY r.priority DESC, r.created_at ASC`,
  ).all<RelayRow & { owner_email: string | null }>();

  const grantRows = await env.DB.prepare(
    'SELECT g.relay_id, u.id, u.email FROM relay_grants g JOIN users u ON u.id = g.user_id ORDER BY u.email ASC',
  ).all<{ relay_id: string; id: string; email: string }>();
  const grants = new Map<string, Array<{ id: string; email: string }>>();
  for (const grant of grantRows.results ?? []) {
    const list = grants.get(grant.relay_id) ?? [];
    list.push({ id: grant.id, email: grant.email });
    grants.set(grant.relay_id, list);
  }

  const relays: AdminRelayView[] = (rows.results ?? []).map((row) => ({
    id: row.id,
    name: row.name,
    mode: 'vps',
    url: row.url,
    addr: row.addr,
    priority: row.priority,
    ...(row.region ? { region: row.region } : {}),
    enabled: row.enabled === 1,
    visibility: row.visibility,
    ownerUserId: row.owner_user_id,
    ownerEmail: row.owner_email,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    hasToken: Boolean(row.secret_ciphertext),
    grantEmails: (grants.get(row.id) ?? []).map((grant) => grant.email),
    grantUserIds: (grants.get(row.id) ?? []).map((grant) => grant.id),
    grants: grants.get(row.id) ?? [],
  }));
  return json({ ok: true, relays });
}

async function createOwnRelay(request: Request, env: Env, auth: AuthContext): Promise<Response> {
  const body = await readJsonObject(request);
  if (!body) return errorJson(400, 'invalid_body');

  const parsed = parseRelayInput(body, env);
  if ('error' in parsed) return parsed.error;
  const sealed = await sealParsedSecret(env, parsed);
  if ('error' in sealed) return sealed.error;

  const count = await env.DB.prepare('SELECT COUNT(*) AS n FROM relay_servers WHERE owner_user_id = ?')
    .bind(auth.userId)
    .first<{ n: number }>();
  if ((count?.n ?? 0) >= MAX_RELAYS_PER_USER) {
    return errorJson(400, 'relay_limit_reached');
  }

  const now = Date.now();
  const id = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO relay_servers
       (id, name, mode, url, addr, owner_user_id, visibility, enabled, priority, region, secret_ciphertext, created_by, created_at, updated_at)
     VALUES (?, ?, 'vps', ?, ?, ?, 'users', 1, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      id,
      parsed.name,
      parsed.url,
      parsed.addr,
      auth.userId,
      parsed.priority,
      parsed.region,
      sealed.secret,
      auth.userId,
      now,
      now,
    )
    .run();

  await writeAudit(env, auth.userId, 'relay_created', id);
  console.log(JSON.stringify({ evt: 'relay.created', relayId: id, owner: auth.userId }));
  return json({ ok: true, relay: await readOwnRelay(env, id) }, 201);
}

async function createAdminRelay(request: Request, env: Env, auth: AuthContext): Promise<Response> {
  const body = await readJsonObject(request);
  if (!body) return errorJson(400, 'invalid_body');

  const parsed = parseRelayInput(body, env);
  if ('error' in parsed) return parsed.error;
  const sealed = await sealParsedSecret(env, parsed);
  if ('error' in sealed) return sealed.error;

  const ownerEmail = optionalEmail(body.ownerEmail);
  if (ownerEmail === undefined && body.ownerEmail !== undefined) {
    return errorJson(400, 'invalid_email', { field: 'ownerEmail' });
  }
  const owner = ownerEmail ? await findUserByEmail(env, ownerEmail) : null;
  if (ownerEmail && !owner) return errorJson(400, 'unknown_user', { email: ownerEmail });

  const visibilityRaw = typeof body.visibility === 'string' ? body.visibility.trim().toLowerCase() : '';
  const visibility: 'global' | 'users' = visibilityRaw === 'global' ? 'global' : 'users';
  const grants = await resolveGrantSelection(env, body);
  if (!grants) return errorJson(400, 'invalid_grants');
  if (grants.unknown.length > 0) return errorJson(400, 'unknown_user', { ids: grants.unknown });

  const now = Date.now();
  const id = crypto.randomUUID();
  const ownerUserId = visibility === 'global' ? null : (owner?.id ?? (grants.ids.length > 0 ? null : auth.userId));
  await env.DB.prepare(
    `INSERT INTO relay_servers
       (id, name, mode, url, addr, owner_user_id, visibility, enabled, priority, region, secret_ciphertext, created_by, created_at, updated_at)
     VALUES (?, ?, 'vps', ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      id,
      parsed.name,
      parsed.url,
      parsed.addr,
      ownerUserId,
      visibility,
      parsed.priority,
      parsed.region,
      sealed.secret,
      auth.userId,
      now,
      now,
    )
    .run();

  if (grants.ids.length > 0) {
    await env.DB.batch(
      grants.ids.map((userId) =>
        env.DB.prepare('INSERT OR IGNORE INTO relay_grants (relay_id, user_id) VALUES (?, ?)').bind(id, userId),
      ),
    );
  }

  await writeAudit(env, auth.userId, 'relay_created', id);
  return json({ ok: true, relay: await readAdminRelay(env, id) }, 201);
}

async function updateRelay(
  request: Request,
  env: Env,
  auth: AuthContext,
  relayId: string,
  adminRoute: boolean,
): Promise<Response> {
  const admin = await isAdmin(env, auth.userId);
  if (adminRoute && !admin) return errorJson(403, 'admin_required');
  const row = await loadRelay(env, relayId);
  if (!row) return errorJson(404, 'relay_not_found');
  if (!admin && row.owner_user_id !== auth.userId) return errorJson(403, 'relay_forbidden');

  const body = await readJsonObject(request);
  if (!body) return errorJson(400, 'invalid_body');
  const parsed = parseRelayInput(body, env, row);
  if ('error' in parsed) return parsed.error;
  const sealed = await sealParsedSecret(env, parsed);
  if ('error' in sealed) return sealed.error;

  let visibility = row.visibility;
  let ownerUserId = row.owner_user_id;
  let grants: string[] | null = null;
  if (admin) {
    if (body.visibility !== undefined) {
      const raw = typeof body.visibility === 'string' ? body.visibility.trim().toLowerCase() : '';
      if (raw !== 'global' && raw !== 'users') return errorJson(400, 'invalid_visibility');
      visibility = raw;
    }
    if (body.ownerEmail !== undefined) {
      const email = optionalEmail(body.ownerEmail);
      if (email === undefined) return errorJson(400, 'invalid_email', { field: 'ownerEmail' });
      if (!email) ownerUserId = null;
      else {
        const owner = await findUserByEmail(env, email);
        if (!owner) return errorJson(400, 'unknown_user', { email });
        ownerUserId = owner.id;
      }
    }
    if (body.grantUserIds !== undefined || body.grantEmails !== undefined) {
      const resolved = await resolveGrantSelection(env, body);
      if (!resolved) return errorJson(400, 'invalid_grants');
      if (resolved.unknown.length > 0) {
        return errorJson(400, 'unknown_user', { ids: resolved.unknown });
      }
      grants = resolved.ids;
    }
    if (visibility === 'global') ownerUserId = null;
  }

  const enabled = admin && body.enabled !== undefined ? (body.enabled ? 1 : 0) : row.enabled;
  await env.DB.prepare(
    `UPDATE relay_servers SET name = ?, url = ?, addr = ?, visibility = ?, owner_user_id = ?,
       enabled = ?, priority = ?, region = ?, secret_ciphertext = ?, updated_at = ?
     WHERE id = ?`,
  )
    .bind(
      parsed.name,
      parsed.url,
      parsed.addr,
      visibility,
      ownerUserId,
      enabled,
      parsed.priority,
      parsed.region,
      sealed.secret,
      Date.now(),
      relayId,
    )
    .run();

  if (grants !== null) {
    await env.DB.prepare('DELETE FROM relay_grants WHERE relay_id = ?').bind(relayId).run();
    if (grants.length > 0) {
      await env.DB.batch(
        grants.map((userId) =>
          env.DB.prepare('INSERT OR IGNORE INTO relay_grants (relay_id, user_id) VALUES (?, ?)').bind(relayId, userId),
        ),
      );
    }
  }

  await writeAudit(env, auth.userId, 'relay_updated', relayId);
  return json({ ok: true, relay: adminRoute ? await readAdminRelay(env, relayId) : await readOwnRelay(env, relayId) });
}

async function deleteRelay(
  env: Env,
  auth: AuthContext,
  relayId: string,
  adminRoute: boolean,
): Promise<Response> {
  const admin = await isAdmin(env, auth.userId);
  if (adminRoute && !admin) return errorJson(403, 'admin_required');
  const row = await loadRelay(env, relayId);
  if (!row) return errorJson(404, 'relay_not_found');
  if (!admin && row.owner_user_id !== auth.userId) return errorJson(403, 'relay_forbidden');

  await env.DB.prepare('DELETE FROM relay_servers WHERE id = ?').bind(relayId).run();
  await writeAudit(env, auth.userId, 'relay_deleted', relayId);
  return json({ ok: true });
}

async function replaceGrants(
  request: Request,
  env: Env,
  auth: AuthContext,
  relayId: string,
): Promise<Response> {
  const row = await loadRelay(env, relayId);
  if (!row) return errorJson(404, 'relay_not_found');
  const body = await readJsonObject(request);
  if (!body) return errorJson(400, 'invalid_body');
  const resolved = await resolveGrantSelection(env, {
    grantUserIds: body.userIds ?? body.grantUserIds,
    grantEmails: body.emails ?? body.grantEmails,
  });
  if (!resolved) return errorJson(400, 'invalid_grants');
  if (resolved.unknown.length > 0) return errorJson(400, 'unknown_user', { ids: resolved.unknown });

  await env.DB.prepare('DELETE FROM relay_grants WHERE relay_id = ?').bind(relayId).run();
  if (resolved.ids.length > 0) {
    await env.DB.batch(
      resolved.ids.map((userId) =>
        env.DB.prepare('INSERT OR IGNORE INTO relay_grants (relay_id, user_id) VALUES (?, ?)').bind(relayId, userId),
      ),
    );
  }
  await writeAudit(env, auth.userId, 'relay_grants_updated', relayId);
  return json({ ok: true, grants: await readGrantsList(env, relayId) });
}

async function readGrants(env: Env, relayId: string): Promise<Response> {
  const row = await loadRelay(env, relayId);
  if (!row) return errorJson(404, 'relay_not_found');
  return json({ ok: true, grants: await readGrantsList(env, relayId) });
}

async function testRelay(env: Env, auth: AuthContext, relayId: string): Promise<Response> {
  const admin = await isAdmin(env, auth.userId);
  const row = await loadRelay(env, relayId);
  if (!row) return errorJson(404, 'relay_not_found');
  if (!admin && row.owner_user_id !== auth.userId) return errorJson(403, 'relay_forbidden');
  const endpoint = parseRelayEndpoint(row.addr);
  if (!endpoint) return errorJson(400, 'invalid_relay_endpoint');
  const { probeRelayTcp } = await import('./relay');
  const result = await probeRelayTcp(endpoint, 1500);
  return json({ ok: result.ok, timedOut: result.timedOut, addr: row.addr });
}

interface ParsedRelayInput {
  name: string;
  url: string;
  addr: string;
  priority: number;
  region: string | null;
  secret: string | null;
}

function parseRelayInput(
  body: Record<string, unknown>,
  env: Env,
  existing?: RelayRow,
): ParsedRelayInput | { error: Response } {
  const name = typeof body.name === 'string' ? body.name.trim() : existing?.name ?? '';
  if (!name || name.length > RELAY_NAME_MAX) return { error: errorJson(400, 'invalid_relay_name') };

  const addrRaw = typeof body.addr === 'string' ? body.addr.trim() : existing?.addr ?? '';
  if (!parseRelayEndpoint(addrRaw)) return { error: errorJson(400, 'invalid_relay_endpoint', { field: 'addr' }) };
  const urlRaw = typeof body.url === 'string' ? body.url.trim() : existing?.url ?? addrRaw;
  const url = urlRaw || addrRaw;
  if (!parseRelayEndpoint(url)) return { error: errorJson(400, 'invalid_relay_endpoint', { field: 'url' }) };

  const priorityRaw = body.priority ?? existing?.priority ?? 100;
  const priority = typeof priorityRaw === 'number' ? priorityRaw : Number(priorityRaw);
  if (!Number.isInteger(priority) || priority < -1000 || priority > 1000) {
    return { error: errorJson(400, 'invalid_relay_priority') };
  }

  const regionRaw = body.region !== undefined ? body.region : existing?.region;
  if (regionRaw !== null && regionRaw !== undefined && typeof regionRaw !== 'string') {
    return { error: errorJson(400, 'invalid_relay_region') };
  }
  const region = typeof regionRaw === 'string' ? regionRaw.trim().slice(0, REGION_MAX) : null;

  let secret: string | null = existing?.secret_ciphertext ?? null;
  if (body.token !== undefined) {
    if (body.token === null || body.token === '') {
      secret = null;
    } else if (typeof body.token !== 'string') {
      return { error: errorJson(400, 'invalid_relay_token') };
    } else {
      const token = body.token.trim();
      if (token.length < TOKEN_MIN || token.length > TOKEN_MAX) {
        return { error: errorJson(400, 'invalid_relay_token') };
      }
      if (!kekConfigured(env)) return { error: errorJson(400, 'kek_missing') };
      // 加密是 async，parseRelayInput 保持同步，所以这里返回明文让调用方加密。
      secret = `plain:${token}`;
    }
  }

  return { name, url, addr: addrRaw, priority, region, secret };
}

function optionalEmail(value: unknown): string | null | undefined {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') return undefined;
  const email = value.trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) && email.length <= 254 ? email : undefined;
}

function parseEmailList(value: unknown): string[] | null {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > MAX_GRANTS) return null;
  const out: string[] = [];
  for (const raw of value) {
    if (typeof raw !== 'string') return null;
    const email = raw.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) return null;
    if (!out.includes(email)) out.push(email);
  }
  return out;
}

async function resolveEmails(env: Env, emails: string[]): Promise<{ ids: string[]; unknown: string[] }> {
  if (emails.length === 0) return { ids: [], unknown: [] };
  const placeholders = emails.map(() => '?').join(',');
  const rows = await env.DB.prepare(`SELECT id, email FROM users WHERE lower(email) IN (${placeholders})`)
    .bind(...emails)
    .all<{ id: string; email: string }>();
  const found = new Map((rows.results ?? []).map((row) => [row.email.toLowerCase(), row.id]));
  return {
    ids: emails.map((email) => found.get(email)).filter((id): id is string => Boolean(id)),
    unknown: emails.filter((email) => !found.has(email)),
  };
}

async function findUserByEmail(env: Env, email: string): Promise<{ id: string; email: string } | null> {
  const row = await env.DB.prepare('SELECT id, email FROM users WHERE lower(email) = ?')
    .bind(email)
    .first<{ id: string; email: string }>();
  return row ?? null;
}

async function loadRelay(env: Env, relayId: string): Promise<RelayRow | null> {
  const row = await env.DB.prepare(`SELECT ${RELAY_COLUMNS} FROM relay_servers WHERE id = ?`)
    .bind(relayId)
    .first<RelayRow>();
  return row ?? null;
}

async function readOwnRelay(env: Env, relayId: string): Promise<RelayView | null> {
  const row = await loadRelay(env, relayId);
  if (!row) return null;
  // 长期 secret 只留在服务端；客户端建会话时会拿到按房间派生的短期 token。
  return {
    id: row.id,
    name: row.name,
    mode: 'vps',
    url: row.url,
    addr: row.addr,
    priority: row.priority,
    ...(row.region ? { region: row.region } : {}),
    hasToken: Boolean(row.secret_ciphertext),
    owner: row.visibility === 'global' ? 'global' : 'self',
  };
}

async function readAdminRelay(env: Env, relayId: string): Promise<AdminRelayView | null> {
  const row = await env.DB.prepare(
    `SELECT r.${RELAY_COLUMNS.split(', ').join(', r.')}, u.email AS owner_email
     FROM relay_servers r LEFT JOIN users u ON u.id = r.owner_user_id WHERE r.id = ?`,
  )
    .bind(relayId)
    .first<RelayRow & { owner_email: string | null }>();
  if (!row) return null;
  const grantList = await readGrantsList(env, relayId);
  return {
    id: row.id,
    name: row.name,
    mode: 'vps',
    url: row.url,
    addr: row.addr,
    priority: row.priority,
    ...(row.region ? { region: row.region } : {}),
    enabled: row.enabled === 1,
    visibility: row.visibility,
    ownerUserId: row.owner_user_id,
    ownerEmail: row.owner_email,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    hasToken: Boolean(row.secret_ciphertext),
    grantEmails: grantList.map((grant) => grant.email),
    grantUserIds: grantList.map((grant) => grant.id),
    grants: grantList,
  };
}

async function readGrantsList(
  env: Env,
  relayId: string,
): Promise<Array<{ id: string; email: string }>> {
  const rows = await env.DB.prepare(
    'SELECT u.id, u.email FROM relay_grants g JOIN users u ON u.id = g.user_id WHERE g.relay_id = ? ORDER BY u.email ASC',
  )
    .bind(relayId)
    .all<{ id: string; email: string }>();
  return rows.results ?? [];
}

async function readRelayToken(env: Env, row: RelayRow): Promise<string | undefined> {
  if (!row.secret_ciphertext) return undefined;
  return decryptValue(env, row.secret_ciphertext);
}

/**
 * 为会话选中继：取该账号可见、启用、优先级最高的一条 vps，
 * 用其长期 secret 派生只对本次房间有效的短期 token。
 */
export async function selectSessionRelay(
  env: Env,
  userId: string,
  sessionId: string,
): Promise<SessionRelayView | null> {
  const room = sessionRelayRoom(sessionId);
  const count = await env.DB.prepare('SELECT COUNT(*) AS n FROM relay_servers').first<{ n: number }>();
  if ((count?.n ?? 0) === 0) {
    const mode = ((await getSetting(env, 'RELAY_MODE')) ?? 'off').trim().toLowerCase();
    if (mode !== 'vps') return null;
    const url = ((await getSetting(env, 'RELAY_URL')) ?? '').trim();
    const addr = ((await getSetting(env, 'RELAY_ADDR')) ?? '').trim();
    if (!url || !addr) return null;
    return { id: 'legacy', name: '默认中继', mode: 'vps', url, addr, room };
  }

  const row = await env.DB.prepare(
    `SELECT ${RELAY_COLUMNS}
     FROM relay_servers r
     WHERE enabled = 1 AND mode = 'vps'
       AND (visibility = 'global' OR owner_user_id = ?
            OR EXISTS (SELECT 1 FROM relay_grants g WHERE g.relay_id = r.id AND g.user_id = ?))
     ORDER BY priority DESC, created_at ASC, id ASC
     LIMIT 1`,
  )
    .bind(userId, userId)
    .first<RelayRow>();
  if (!row) return null;

  const secret = await readRelayToken(env, row);
  if (!secret) {
    return { id: row.id, name: row.name, mode: 'vps', url: row.url, addr: row.addr, room };
  }
  const short = await deriveRelaySessionToken(secret, room);
  return {
    id: row.id,
    name: row.name,
    mode: 'vps',
    url: row.url,
    addr: row.addr,
    room,
    token: short.token,
    expiresAt: short.expiresAt,
  };
}

async function resolveGrantSelection(
  env: Env,
  body: Record<string, unknown>,
): Promise<{ ids: string[]; unknown: string[] } | null> {
  if (body.grantUserIds !== undefined) {
    const raw = body.grantUserIds;
    if (!Array.isArray(raw) || raw.length > MAX_GRANTS) return null;
    const ids: string[] = [];
    for (const value of raw) {
      if (typeof value !== 'string') return null;
      const id = value.trim();
      if (!id || id.length > 64) return null;
      if (!ids.includes(id)) ids.push(id);
    }
    return resolveUserIds(env, ids);
  }
  const emails = parseEmailList(body.grantEmails);
  if (emails === null) return null;
  return resolveEmails(env, emails);
}

async function resolveUserIds(
  env: Env,
  ids: string[],
): Promise<{ ids: string[]; unknown: string[] }> {
  if (ids.length === 0) return { ids: [], unknown: [] };
  const placeholders = ids.map(() => '?').join(',');
  const rows = await env.DB.prepare(`SELECT id FROM users WHERE id IN (${placeholders})`)
    .bind(...ids)
    .all<{ id: string }>();
  const found = new Set((rows.results ?? []).map((row) => row.id));
  return {
    ids: ids.filter((id) => found.has(id)),
    unknown: ids.filter((id) => !found.has(id)),
  };
}

/**
 * parseRelayInput 返回的 secret 有两种形态：已加密的库值，或本次提交的 plain:。
 * 真正落库前在这里加密，避免同步校验函数变成 async。
 */
async function sealParsedSecret(env: Env, parsed: ParsedRelayInput): Promise<{ secret: string | null } | { error: Response }> {
  if (parsed.secret === null) return { secret: null };
  if (!parsed.secret.startsWith('plain:')) return { secret: parsed.secret };
  return { secret: await encryptValue(env, parsed.secret.slice('plain:'.length)) };
}