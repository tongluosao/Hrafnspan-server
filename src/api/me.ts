/**
 * GET /api/auth/me：当前账号概要（含邮箱验证状态）。前端刷新时只有 Cookie，
 * 用它恢复账号与 CSRF；会话令牌仍只在 HttpOnly Cookie 中。
 * ?email= 仅管理员可用；普通账号查别人一律 403，避免变成「是否注册」的枚举探针。
 * 只读，GET 不需要 CSRF。
 */
import type { Env } from '../env';
import { isAdmin } from '../lib/admin';
import { errorJson, json } from '../lib/http';
import type { AuthContext } from './session-auth';

interface MeRow {
  id: string;
  email: string;
  role: string | null;
  email_verified: number;
  email_verified_at: number | null;
}

const COLS = 'id, email, role, email_verified, email_verified_at';

export async function handleMe(
  request: Request,
  env: Env,
  url: URL,
  auth: AuthContext,
): Promise<Response> {
  if (request.method !== 'GET') return errorJson(405, 'method_not_allowed');

  const self = await env.DB.prepare('SELECT ' + COLS + ' FROM users WHERE id = ?')
    .bind(auth.userId)
    .first<MeRow>();
  if (!self) return errorJson(401, 'unauthorized');

  const target = (url.searchParams.get('email') ?? '').trim().toLowerCase();
  let user = self;
  if (target && target !== self.email) {
    if (!(await isAdmin(env, auth.userId))) return errorJson(403, 'admin_required');
    const row = await env.DB.prepare('SELECT ' + COLS + ' FROM users WHERE email = ?')
      .bind(target)
      .first<MeRow>();
    if (!row) return errorJson(404, 'not_found');
    user = row;
  }

  return json({
    ok: true,
    // Only the caller's own profile can be used to restore a console session.
    ...(user.id === auth.userId ? { session: { csrf: auth.csrf, expiresAt: auth.expiresAt } } : {}),
    user: {
      id: user.id,
      email: user.email,
      role: user.role ?? 'user',
      // 0012 迁移前的老行不会出现（列有 NOT NULL DEFAULT 0），这里只做 0/1 -> boolean 的归一。
      emailVerified: user.email_verified === 1,
      emailVerifiedAt: user.email_verified_at,
    },
  });
}
