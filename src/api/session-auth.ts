/**
 * HTTP 接口的会话鉴权：Cookie -> sessions 表 -> { userId, sessionId, csrf }。
 * 写操作额外要求 X-CSRF-Token 与会话行里的值一致。
 */
import type { Env } from '../env';
import { sha256Hex, timingSafeEqual } from '../lib/crypto';
import { SESSION_COOKIE, SESSION_TTL_SECONDS, errorJson, parseCookie, sessionCookie } from '../lib/http';

const SESSION_RENEWAL_THRESHOLD_MS = (SESSION_TTL_SECONDS - 24 * 60 * 60) * 1000;

export interface AuthContext {
  userId: string;
  sessionId: string;
  csrf: string;
  expiresAt: number;
}

interface SessionRow {
  id: string;
  user_id: string;
  expires_at: number;
  csrf: string;
}

export type AuthResult =
  | { ok: true; auth: AuthContext; renew: (response: Response) => Promise<Response> }
  | { ok: false; response: Response };

export async function authenticate(
  request: Request,
  env: Env,
  options: { requireCsrf: boolean },
): Promise<AuthResult> {
  const token = parseCookie(request.headers.get('cookie'), SESSION_COOKIE);
  if (!token) return { ok: false, response: errorJson(401, 'unauthorized') };

  const sessionId = await sha256Hex(token);
  const session = await env.DB.prepare('SELECT id, user_id, expires_at, csrf FROM sessions WHERE id = ?')
    .bind(sessionId)
    .first<SessionRow>();
  if (!session) return { ok: false, response: errorJson(401, 'unauthorized') };
  const now = Date.now();
  if (session.expires_at <= now) {
    await env.DB.prepare('DELETE FROM sessions WHERE id = ? AND expires_at <= ?').bind(sessionId, now).run();
    return { ok: false, response: errorJson(401, 'session_expired') };
  }
  if (options.requireCsrf) {
    const csrf = request.headers.get('x-csrf-token') ?? '';
    if (!csrf || !timingSafeEqual(csrf, session.csrf)) {
      return { ok: false, response: errorJson(403, 'csrf_invalid') };
    }
  }
  return {
    ok: true,
    auth: { userId: session.user_id, sessionId: session.id, csrf: session.csrf, expiresAt: session.expires_at },
    renew: async (response) => {
      if (!response.ok || response.headers.has('set-cookie') || session.expires_at - now > SESSION_RENEWAL_THRESHOLD_MS) {
        return response;
      }
      const renewedAt = Date.now();
      const expiry = renewedAt + SESSION_TTL_SECONDS * 1000;
      const updated = await env.DB.prepare('UPDATE sessions SET expires_at = MAX(expires_at, ?) WHERE id = ? AND expires_at > ?')
        .bind(expiry, sessionId, renewedAt).run();
      if (!updated.meta.changes) return response;
      const headers = new Headers(response.headers);
      headers.append('set-cookie', sessionCookie(token));
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
    },
  };
}
