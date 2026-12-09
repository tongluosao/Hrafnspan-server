/**
 * 登录态只存在内存里：会话令牌是 HttpOnly Cookie，控制台只需要同一响应里的 session.csrf。
 * 不落 localStorage / sessionStorage：刷新后通过 Cookie 调用 /api/auth/me 恢复账号与 CSRF。
 */
export interface ConsoleSession {
  /** 写操作要带的 X-CSRF-Token。 */
  csrf: string;
  /** 服务端给的会话到期时间（毫秒）。 */
  expiresAt: number;
  email: string;
  userId: string;
  /** 服务端角色（0005 迁移）：admin 才显示邀请码/清理入口。 */
  role: string;
  /**
   * 邮箱是否已验证（0012 迁移）。undefined 表示登录响应没带这个字段（旧服务端），
   * 此时不显示提示条 —— 不能把「读不到」当成「未验证」。
   */
  emailVerified?: boolean;
}

let session: ConsoleSession | null = null;
const listeners = new Set<() => void>();

export function getSession(): ConsoleSession | null {
  return session;
}

export function setSession(next: ConsoleSession | null): void {
  session = next;
  for (const listener of listeners) listener();
}

export function subscribeSession(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function isSessionExpired(at: number = Date.now()): boolean {
  return session !== null && session.expiresAt > 0 && session.expiresAt <= at;
}
