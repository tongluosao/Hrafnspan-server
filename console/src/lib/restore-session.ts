import { ApiError, api } from './api';
import type { ConsoleSession } from './session';

interface RestoredSession {
  ok: boolean;
  session: { csrf: string; expiresAt: number };
  user: { id: string; email: string; role: string; emailVerified: boolean };
}

/** Read the existing HttpOnly cookie through the server; never persist credentials in JS storage. */
export async function restoreSession(signal?: AbortSignal): Promise<ConsoleSession | null> {
  try {
    const data = await api<RestoredSession>('/api/auth/me', { signal });
    if (!data.session?.csrf || !Number.isFinite(data.session.expiresAt)
      || !data.user?.id || !data.user.email || !data.user.role) {
      throw new ApiError('bad_response', 200);
    }
    return {
      csrf: data.session.csrf,
      expiresAt: data.session.expiresAt,
      userId: data.user.id,
      email: data.user.email,
      role: data.user.role,
      emailVerified: data.user.emailVerified,
    };
  } catch (error) {
    // Network/server errors are retryable; only a rejected cookie means logged out.
    if (error instanceof ApiError && error.status === 401) return null;
    throw error;
  }
}
