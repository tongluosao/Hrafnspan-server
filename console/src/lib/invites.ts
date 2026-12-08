/**
 * 邀请码视图：服务端只存哈希，明文只在生成响应里出现一次，所以列表页永远不显示码本身。
 */
export type InviteStatus = 'unused' | 'used' | 'expired';

export interface InviteView {
  id: string;
  createdAt: number;
  expiresAt: number;
  usedAt: number | null;
  status: InviteStatus;
}

export const INVITE_TTL_OPTIONS: { label: string; seconds: number }[] = [
  { label: '1 小时', seconds: 3600 },
  { label: '1 天', seconds: 86_400 },
  { label: '7 天（默认）', seconds: 604_800 },
  { label: '30 天', seconds: 2_592_000 },
];

export function normalizeInviteStatus(value: unknown): InviteStatus {
  return value === 'used' || value === 'expired' ? value : 'unused';
}

export function inviteStatusLabel(status: InviteStatus): string {
  switch (status) {
    case 'unused':
      return '未使用';
    case 'used':
      return '已使用';
    case 'expired':
      return '已过期';
  }
}

export function inviteStatusTag(status: InviteStatus): 'success' | 'default' | 'warning' {
  switch (status) {
    case 'unused':
      return 'success';
    case 'used':
      return 'default';
    case 'expired':
      return 'warning';
  }
}

export function canRevokeInvite(status: InviteStatus): boolean {
  return status === 'unused';
}

/** 剩余有效期的中文描述；绝对值给「已过期」。 */
export function formatInviteRemaining(expiresAt: number, now: number = Date.now()): string {
  if (!Number.isFinite(expiresAt)) return '—';
  const diff = expiresAt - now;
  if (diff <= 0) return '已过期';
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 60) return `剩余 ${Math.max(1, minutes)} 分钟`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `剩余 ${hours} 小时`;
  return `剩余 ${Math.floor(hours / 24)} 天`;
}
