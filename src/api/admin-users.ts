/**
 * 管理员选用户：只返回 id + email，供中继授权等「勾选用户」界面用。
 */
import type { Env } from '../env';
import { isAdmin } from '../lib/admin';
import { errorJson, json } from '../lib/http';
import type { AuthContext } from './session-auth';

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;

export async function handleAdminUsers(
  request: Request,
  env: Env,
  url: URL,
  auth: AuthContext,
): Promise<Response> {
  if (!(await isAdmin(env, auth.userId))) return errorJson(403, 'admin_required');
  if (request.method !== 'GET') return errorJson(405, 'method_not_allowed');

  const query = (url.searchParams.get('query') ?? '').trim().slice(0, 120);
  const limitRaw = Number(url.searchParams.get('limit') ?? DEFAULT_LIMIT);
  const limit = Number.isInteger(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, MAX_LIMIT) : DEFAULT_LIMIT;

  const rows = query
    ? await env.DB.prepare(
        'SELECT id, email FROM users WHERE lower(email) LIKE ? ORDER BY email ASC LIMIT ?',
      )
        .bind(`%${query.toLowerCase()}%`, limit)
        .all<{ id: string; email: string }>()
    : await env.DB.prepare('SELECT id, email FROM users ORDER BY email ASC LIMIT ?')
        .bind(limit)
        .all<{ id: string; email: string }>();

  return json({ ok: true, users: rows.results ?? [] });
}
