/**
 * 邀请码接口（仅管理员）：
 *   POST   /api/invites         生成一次性邀请码（明文只在这次响应里返回）
 *   GET    /api/invites         最近 50 条状态（不返回明文）
 *   DELETE /api/invites/{id}    撤销还没被使用的码
 * 写操作走 Cookie + CSRF；列表只读只要 Cookie。
 */
import type { Env } from '../env';
import { isAdmin } from '../lib/admin';
import { writeAudit } from '../lib/audit';
import { errorJson, json, readJsonObject } from '../lib/http';
import {
  generateInviteCode,
  groupInviteCode,
  hashInviteCode,
  normalizeInviteCode,
  parseInviteTtlSeconds,
} from '../lib/invite';
import type { AuthContext } from './session-auth';

interface InviteRow {
  id: string;
  created_at: number;
  expires_at: number;
  used_by: string | null;
  used_at: number | null;
}

export type InviteStatus = 'unused' | 'used' | 'expired';

export const MAX_INVITES_PER_LIST = 50;

export async function handleInvites(
  request: Request,
  env: Env,
  url: URL,
  auth: AuthContext,
): Promise<Response> {
  if (!(await isAdmin(env, auth.userId))) return errorJson(403, 'admin_required');

  const segments = url.pathname.split('/').filter(Boolean); // api / invites / :id
  const inviteId = segments[2] ?? null;
  if (!inviteId) {
    if (request.method === 'GET') return listInvites(env, auth);
    if (request.method === 'POST') return createInvite(request, env, auth);
    return errorJson(405, 'method_not_allowed');
  }
  if (segments.length === 3 && request.method === 'DELETE') {
    return revokeInvite(env, auth, inviteId);
  }
  return errorJson(405, 'method_not_allowed');
}

async function createInvite(request: Request, env: Env, auth: AuthContext): Promise<Response> {
  const body = (await readJsonObject(request)) ?? {};
  const ttlSeconds = parseInviteTtlSeconds(body.expiresInSeconds);
  if (ttlSeconds === null) return errorJson(400, 'invalid_expiry');

  const code = generateInviteCode();
  const normalized = normalizeInviteCode(code);
  if (!normalized) return errorJson(500, 'internal_error');

  const now = Date.now();
  const expiresAt = now + ttlSeconds * 1000;
  const id = crypto.randomUUID();
  try {
    await env.DB.prepare(
      'INSERT INTO invite_codes (id, code_hash, created_by, created_at, expires_at, used_by, used_at) VALUES (?, ?, ?, ?, ?, NULL, NULL)',
    )
      .bind(id, await hashInviteCode(normalized), auth.userId, now, expiresAt)
      .run();
  } catch (error) {
    console.error(JSON.stringify({ evt: 'invite.create_failed', error: String(error) }));
    return errorJson(500, 'internal_error');
  }
  await writeAudit(env, auth.userId, 'invite_created');
  // 明文只在这里出现一次：库里只有 code_hash，之后谁也取不回这个码。
  return json({ ok: true, invite: { id, code, createdAt: now, expiresAt } }, 201);
}

async function listInvites(env: Env, auth: AuthContext): Promise<Response> {
  const now = Date.now();
  try {
    const rows = await env.DB.prepare(
      'SELECT id, created_at, expires_at, used_by, used_at FROM invite_codes WHERE created_by = ? ORDER BY created_at DESC, id DESC LIMIT ?',
    )
      .bind(auth.userId, MAX_INVITES_PER_LIST)
      .all<InviteRow>();
    return json({
      ok: true,
      invites: (rows.results ?? []).map((row) => ({
        id: row.id,
        createdAt: row.created_at,
        expiresAt: row.expires_at,
        usedAt: row.used_at,
        status: inviteStatus(row, now),
      })),
    });
  } catch (error) {
    console.error(JSON.stringify({ evt: 'invite.list_failed', error: String(error) }));
    return errorJson(500, 'internal_error');
  }
}

async function revokeInvite(env: Env, auth: AuthContext, inviteId: string): Promise<Response> {
  const result = await env.DB.prepare(
    'DELETE FROM invite_codes WHERE id = ? AND created_by = ? AND used_by IS NULL',
  )
    .bind(inviteId, auth.userId)
    .run();
  if ((result.meta.changes ?? 0) === 0) {
    const existing = await env.DB.prepare('SELECT used_by FROM invite_codes WHERE id = ? AND created_by = ?')
      .bind(inviteId, auth.userId)
      .first<{ used_by: string | null }>();
    if (!existing) return errorJson(404, 'invite_not_found');
    // 已经兑换过的码不能删：审计要能回答「这个账号是哪张码注册的」。
    return errorJson(409, 'invite_used');
  }
  await writeAudit(env, auth.userId, 'invite_revoked');
  return json({ ok: true });
}

/** 未使用且没过期才算 unused；过期的码即使没兑换也不能再用。 */
export function inviteStatus(
  row: { expires_at: number; used_at: number | null },
  now: number,
): InviteStatus {
  if (row.used_at !== null) return 'used';
  if (row.expires_at <= now) return 'expired';
  return 'unused';
}

/** 展示用：把规范码分回 4 位一组（服务端生成时已经是分组形式，这里只给文档/调试兜底）。 */
export function formatInviteCode(code: string): string {
  const normalized = normalizeInviteCode(code);
  return normalized ? groupInviteCode(normalized) : code;
}
