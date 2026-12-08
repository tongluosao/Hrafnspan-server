import { describe, expect, it } from 'vitest';
import {
  RELAY_TURN_DOC_PATH,
  formatRelayExpiry,
  maskCredential,
  relayModeLabel,
  relayModeTagColor,
  relayNeedsSetup,
  turnCopyText,
} from './relay';

describe('未配置引导', () => {
  it('relay_misconfigured 才引导去配置文档，502 不混淆', () => {
    expect(relayNeedsSetup('relay_misconfigured')).toBe(true);
    expect(relayNeedsSetup('turn_error')).toBe(false);
    expect(relayNeedsSetup(null)).toBe(false);
    expect(relayNeedsSetup(undefined)).toBe(false);
  });

  it('文档链接是同源静态路径（构建时由 docs/RELAY-TURN.md 复制过来）', () => {
    expect(RELAY_TURN_DOC_PATH).toBe('/docs/relay-turn.md');
    expect(RELAY_TURN_DOC_PATH.startsWith('/')).toBe(true);
    expect(RELAY_TURN_DOC_PATH).not.toContain('..');
  });
});

describe('relayModeLabel', () => {
  it('三种模式给中文名', () => {
    expect(relayModeLabel('off')).toBe('关闭');
    expect(relayModeLabel('vps')).toBe('自建 VPS');
    expect(relayModeLabel('turn')).toBe('Cloudflare TURN');
  });

  it('大小写/空白归一', () => {
    expect(relayModeLabel(' TURN ')).toBe('Cloudflare TURN');
    expect(relayModeLabel('Off')).toBe('关闭');
  });

  it('未知或空值显式说明，不冒充关闭', () => {
    expect(relayModeLabel('bogus')).toBe('未知模式（bogus）');
    expect(relayModeLabel(null)).toBe('未知模式（空）');
    expect(relayModeLabel(undefined)).toBe('未知模式（空）');
    expect(relayModeLabel('')).toBe('未知模式（空）');
  });

  it('标签色：off 灰 / vps 蓝 / turn 金', () => {
    expect(relayModeTagColor('off')).toBe('default');
    expect(relayModeTagColor('vps')).toBe('blue');
    expect(relayModeTagColor('turn')).toBe('gold');
    expect(relayModeTagColor('bogus')).toBe('default');
  });
});

describe('formatRelayExpiry', () => {
  const now = Date.UTC(2026, 10, 26, 12, 0, 0);

  it('非法值显示破折号', () => {
    expect(formatRelayExpiry(null, now)).toBe('—');
    expect(formatRelayExpiry(undefined, now)).toBe('—');
    expect(formatRelayExpiry(0, now)).toBe('—');
    expect(formatRelayExpiry(Number.NaN, now)).toBe('—');
  });

  it('已过期明确标注', () => {
    expect(formatRelayExpiry(now - 1_000, now)).toContain('已过期');
  });

  it('相对时间分档：不足 1 分钟 / 分钟 / 小时 / 天', () => {
    expect(formatRelayExpiry(now + 30_000, now)).toContain('不足 1 分钟');
    expect(formatRelayExpiry(now + 5 * 60_000, now)).toContain('约 5 分钟后');
    expect(formatRelayExpiry(now + 90 * 60_000, now)).toContain('约 1 小时 30 分后');
    expect(formatRelayExpiry(now + 24 * 3_600_000, now)).toContain('约 24 小时后');
    expect(formatRelayExpiry(now + 72 * 3_600_000, now)).toContain('约 3 天后');
  });

  it('绝对时间形如 YYYY-MM-DD HH:mm', () => {
    expect(formatRelayExpiry(now + 3_600_000, now)).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/);
  });
});

describe('maskCredential', () => {
  it('空值显示破折号', () => {
    expect(maskCredential('')).toBe('—');
    expect(maskCredential(null)).toBe('—');
    expect(maskCredential(undefined)).toBe('—');
  });

  it('长凭据只露末 4 位，中间不出现', () => {
    const masked = maskCredential('abcdefghijklmnop');
    expect(masked).toBe('****mnop');
    expect(masked).not.toContain('abcdefghij');
  });

  it('短凭据整体遮掉，避免遮了等于没遮', () => {
    expect(maskCredential('abcd')).toBe('****');
    expect(maskCredential('12345678')).toBe('****');
  });

  it('可见位数可调', () => {
    expect(maskCredential('abcdefghijklmnop', 2)).toBe('****op');
  });
});

describe('turnCopyText', () => {
  const view = {
    iceServers: {
      urls: ['turn:turn.cloudflare.com:3478?transport=udp', 'turns:turn.cloudflare.com:5349?transport=tcp'],
      username: 'turn-user-1',
      credential: 'turn-credential-1',
    },
    expiresAt: Date.UTC(2026, 10, 27, 12, 0, 0),
  };

  it('包含地址、用户名、完整密码与到期时间', () => {
    const text = turnCopyText(view);
    expect(text).toContain('turn:turn.cloudflare.com:3478?transport=udp');
    expect(text).toContain('turns:turn.cloudflare.com:5349?transport=tcp');
    expect(text).toContain('用户名：turn-user-1');
    expect(text).toContain('密码：turn-credential-1');
    expect(text).toContain('到期时间：');
  });

  it('没有凭据时返回空串，复制按钮不会写出半截文本', () => {
    expect(turnCopyText(null)).toBe('');
    expect(turnCopyText(undefined)).toBe('');
  });
});
