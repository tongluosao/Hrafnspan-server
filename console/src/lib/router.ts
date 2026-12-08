/**
 * 主导航和设置子页使用 hash 路由，旧书签可继续打开对应功能。
 *
 * 未登录时另有四个公共页面：#/login（默认）、#/forgot、#/reset?token=...、#/verify?token=...
 * 它们不进 ConsoleShell 的菜单，解析逻辑单独一份，避免「未知值回落设备页」影响登录前流程。
 */
import { useSyncExternalStore } from 'react';

export type RouteKey =
  | 'devices'
  | 'sessions'
  | 'preferences'
  | 'audit'
  | 'security'
  | 'invites'
  | 'settings'
  | 'diagnostics'
  | 'admin';

const ROUTE_PATHS: Record<RouteKey, string> = {
  devices: 'devices',
  sessions: 'sessions',
  preferences: 'preferences',
  audit: 'preferences/audit',
  security: 'preferences/account',
  invites: 'preferences/invites',
  settings: 'preferences/service',
  diagnostics: 'preferences/diagnostics',
  admin: 'preferences/operations',
};

export const ROUTE_KEYS = Object.keys(ROUTE_PATHS) as RouteKey[];

const legacyPaths = new Map<string, RouteKey>([
  ['audit', 'audit'],
  ['security', 'security'],
  ['invites', 'invites'],
  ['settings', 'settings'],
  ['relay', 'diagnostics'],
  ['health', 'diagnostics'],
  ['admin', 'admin'],
]);

export function parseHash(hash: string): RouteKey {
  const path = hash.replace(/^#\/?/, '').split('?')[0].trim().replace(/\/+$/, '').toLowerCase();
  return ROUTE_KEYS.find((key) => ROUTE_PATHS[key] === path) ?? legacyPaths.get(path) ?? 'devices';
}

export function routeHref(key: RouteKey): string {
  return `#/${ROUTE_PATHS[key]}`;
}

function subscribe(onChange: () => void): () => void {
  window.addEventListener('hashchange', onChange);
  return () => window.removeEventListener('hashchange', onChange);
}

function getSnapshot(): string {
  return window.location.hash;
}

export function useHashRoute(): RouteKey {
  const hash = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return parseHash(hash);
}

export function navigate(key: RouteKey): void {
  if (parseHash(window.location.hash) === key) return;
  window.location.hash = routeHref(key);
}

/** 登录前可见的页面。reset 会带出邮件链接里的 token。 */
export type PublicRoute =
  | { kind: 'login' }
  | { kind: 'forgot' }
  | { kind: 'reset'; token: string }
  | { kind: 'verify'; token: string };

/** 解析 #/forgot、#/reset?token=...、#/verify?token=...；其它（含空 hash、#/login）一律当登录页。 */
export function parsePublicRoute(hash: string): PublicRoute {
  const raw = hash.replace(/^#/, '');
  const [rawPath = '', query = ''] = raw.split('?');
  const path = rawPath.replace(/^\/+|\/+$/g, '').toLowerCase();
  if (path === 'forgot') return { kind: 'forgot' };
  if (path === 'reset') {
    // 只取参数、不改写：token 是否合法由服务端判断（UI 不替服务端做格式约定）。
    return { kind: 'reset', token: (new URLSearchParams(query).get('token') ?? '').trim() };
  }
  if (path === 'verify') return { kind: 'verify', token: (new URLSearchParams(query).get('token') ?? '').trim() };
  return { kind: 'login' };
}

export function usePublicRoute(): PublicRoute {
  const hash = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  return parsePublicRoute(hash);
}
