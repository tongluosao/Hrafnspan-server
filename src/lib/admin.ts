/**
 * 管理员判定：users.role（0005 迁移）；首个注册账号由 bootstrap 写 role='admin'。
 * ADMIN_EMAILS（逗号/分号/空白分隔，大小写不敏感）是运维兜底白名单。
 */
import type { Env } from '../env';

const EMAIL_SEPARATOR = /[,;\s]+/;

export function adminEmailAllowlist(env: Env): string[] {
  const raw = typeof env.ADMIN_EMAILS === 'string' ? env.ADMIN_EMAILS : '';
  return raw
    .split(EMAIL_SEPARATOR)
    .map((item) => item.trim().toLowerCase())
    .filter((item) => item.length > 0);
}

export async function isAdmin(env: Env, userId: string): Promise<boolean> {
  const user = await env.DB.prepare('SELECT email, role FROM users WHERE id = ?')
    .bind(userId)
    .first<{ email: string; role: string | null }>();
  if (!user) return false;
  if (user.role === 'admin') return true;
  const allowlist = adminEmailAllowlist(env);
  return allowlist.length > 0 && allowlist.includes(user.email.trim().toLowerCase());
}
