import { describe, expect, it } from 'vitest';
import {
  INVITE_TTL_OPTIONS,
  canRevokeInvite,
  formatInviteRemaining,
  inviteStatusLabel,
  inviteStatusTag,
  normalizeInviteStatus,
} from './invites';

describe('邀请码视图', () => {
  it('状态文案与颜色', () => {
    expect(inviteStatusLabel('unused')).toBe('未使用');
    expect(inviteStatusLabel('used')).toBe('已使用');
    expect(inviteStatusLabel('expired')).toBe('已过期');
    expect(inviteStatusTag('unused')).toBe('success');
    expect(inviteStatusTag('used')).toBe('default');
    expect(inviteStatusTag('expired')).toBe('warning');
  });

  it('未知状态回落到未使用，避免误显示成已使用', () => {
    expect(normalizeInviteStatus('bogus')).toBe('unused');
    expect(normalizeInviteStatus(undefined)).toBe('unused');
    expect(normalizeInviteStatus('used')).toBe('used');
  });

  it('只有未使用的码可以撤销', () => {
    expect(canRevokeInvite('unused')).toBe(true);
    expect(canRevokeInvite('used')).toBe(false);
    expect(canRevokeInvite('expired')).toBe(false);
  });

  it('有效期描述按分钟/小时/天分档，过期给固定文案', () => {
    const now = 1_000_000;
    expect(formatInviteRemaining(now - 1, now)).toBe('已过期');
    expect(formatInviteRemaining(now + 30_000, now)).toBe('剩余 1 分钟');
    expect(formatInviteRemaining(now + 2 * 3600_000, now)).toBe('剩余 2 小时');
    expect(formatInviteRemaining(now + 3 * 86_400_000, now)).toBe('剩余 3 天');
    expect(formatInviteRemaining(Number.NaN, now)).toBe('—');
  });

  it('有效期选项都在服务端 60 秒..30 天范围内，且默认 7 天', () => {
    for (const option of INVITE_TTL_OPTIONS) {
      expect(option.seconds).toBeGreaterThanOrEqual(60);
      expect(option.seconds).toBeLessThanOrEqual(2_592_000);
    }
    expect(INVITE_TTL_OPTIONS.some((option) => option.seconds === 604_800)).toBe(true);
  });
});
