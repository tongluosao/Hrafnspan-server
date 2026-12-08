/**
 * 中继目录（/api/relays 与 /api/admin/relays）的控制台类型与请求封装。
 *
 * 用户接口只回自己有权使用的中继的元数据，不下发 token；
 * 管理员接口也只给 hasToken，页面不猜测、不回显。
 */
import { api } from './api';

export interface RelayView {
  id: string;
  name: string;
  mode: 'vps';
  url: string;
  addr: string;
  priority: number;
  region?: string;
  /** 服务端已保存中继 secret；目录不下发 secret 本身。 */
  hasToken: boolean;
  owner: 'global' | 'self' | 'granted';
}

export interface AdminRelayView {
  id: string;
  name: string;
  mode: 'vps';
  url: string;
  addr: string;
  priority: number;
  region?: string;
  enabled: boolean;
  visibility: 'global' | 'users';
  ownerUserId: string | null;
  ownerEmail: string | null;
  createdBy: string;
  createdAt: number;
  updatedAt: number;
  hasToken: boolean;
  /** 授权用户 id；新接口用它，邮箱列表保留给旧调用方展示。 */
  grantUserIds: string[];
  grants: Array<{ id: string; email: string }>;
  grantEmails: string[];
}

export interface AdminUser {
  id: string;
  email: string;
}

export interface RelayInput {
  name: string;
  url?: string;
  addr: string;
  /** null 表示显式清空 token（仅 PATCH 用）。 */
  token?: string | null;
  priority: number;
  region?: string;
  visibility?: 'global' | 'users';
  ownerEmail?: string;
  grantUserIds?: string[];
  grantEmails?: string[];
}

export async function fetchMyRelays(): Promise<RelayView[]> {
  const data = await api<{ ok: boolean; relays: RelayView[] }>('/api/relays');
  return data.relays ?? [];
}

export async function fetchAdminRelays(): Promise<AdminRelayView[]> {
  const data = await api<{ ok: boolean; relays: AdminRelayView[] }>('/api/admin/relays');
  return data.relays ?? [];
}

export async function createAdminRelay(input: RelayInput): Promise<AdminRelayView> {
  const data = await api<{ ok: boolean; relay: AdminRelayView }>('/api/admin/relays', {
    method: 'POST',
    body: input,
  });
  return data.relay;
}

export async function setRelayEnabled(id: string, enabled: boolean): Promise<AdminRelayView> {
  const data = await api<{ ok: boolean; relay: AdminRelayView }>(`/api/admin/relays/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: { enabled },
  });
  return data.relay;
}

export async function deleteRelay(id: string): Promise<void> {
  await api<{ ok: boolean }>(`/api/admin/relays/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export async function fetchAdminUsers(query = ''): Promise<AdminUser[]> {
  const suffix = query.trim() ? '&query=' + encodeURIComponent(query.trim()) : '';
  const data = await api<{ ok: boolean; users: AdminUser[] }>('/api/admin/users?limit=100' + suffix);
  return data.users ?? [];
}

export async function replaceRelayGrants(
  id: string,
  userIds: string[],
): Promise<Array<{ id: string; email: string }>> {
  const data = await api<{ ok: boolean; grants: Array<{ id: string; email: string }> }>(
    `/api/admin/relays/${encodeURIComponent(id)}/grants`,
    { method: 'PUT', body: { userIds } },
  );
  return data.grants ?? [];
}

export async function testRelay(id: string): Promise<{ ok: boolean; timedOut: boolean; addr: string }> {
  return api<{ ok: boolean; timedOut: boolean; addr: string }>(
    `/api/admin/relays/${encodeURIComponent(id)}/test`,
    { method: 'POST', body: {} },
  );
}

export async function createMyRelay(input: RelayInput): Promise<RelayView> {
  const data = await api<{ ok: boolean; relay: RelayView }>('/api/relays', { method: 'POST', body: input });
  return data.relay;
}

export async function updateMyRelay(id: string, input: Partial<RelayInput>): Promise<RelayView> {
  const data = await api<{ ok: boolean; relay: RelayView }>(`/api/relays/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: input,
  });
  return data.relay;
}

export async function deleteMyRelay(id: string): Promise<void> {
  await api<{ ok: boolean }>(`/api/relays/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export async function testMyRelay(id: string): Promise<{ ok: boolean; timedOut: boolean; addr: string }> {
  return api<{ ok: boolean; timedOut: boolean; addr: string }>(
    `/api/relays/${encodeURIComponent(id)}/test`,
    { method: 'POST', body: {} },
  );
}

/** 把逗号/空白分隔的邮箱串解析成去重数组；非法项原样保留，交给服务端给 unknown_user。 */
export function parseEmails(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw.split(/[,，\s]+/)) {
    const email = item.trim().toLowerCase();
    if (!email || seen.has(email)) continue;
    seen.add(email);
    out.push(email);
  }
  return out;
}
