import { describe, expect, it } from 'vitest';
import {
  canKickSession,
  normalizeSessionState,
  sessionListPath,
  sessionStateLabel,
  sessionStateTag,
  sessionWindowSeconds,
} from './sessions';

describe('会话视图', () => {
  it('四种状态各有中文文案与 Tag 颜色', () => {
    expect(sessionStateLabel('waiting')).toBe('等待应答');
    expect(sessionStateLabel('answered')).toBe('已应答');
    expect(sessionStateLabel('closed')).toBe('已关闭');
    expect(sessionStateLabel('expired')).toBe('已过期');
    expect(sessionStateTag('waiting')).toBe('processing');
    expect(sessionStateTag('answered')).toBe('success');
    expect(sessionStateTag('expired')).toBe('warning');
    expect(sessionStateTag('closed')).toBe('default');
  });

  it('未知/缺失状态按已关闭处理，不伪装成进行中', () => {
    expect(normalizeSessionState('weird')).toBe('closed');
    expect(normalizeSessionState(undefined)).toBe('closed');
    expect(normalizeSessionState('waiting')).toBe('waiting');
  });

  it('只有进行中的会话能断开', () => {
    expect(canKickSession('waiting')).toBe(true);
    expect(canKickSession('answered')).toBe(true);
    expect(canKickSession('closed')).toBe(false);
    expect(canKickSession('expired')).toBe(false);
  });

  it('列表路径带 limit，窗口秒数非正时归零', () => {
    expect(sessionListPath()).toBe('/api/sessions?limit=20');
    expect(sessionListPath(5)).toBe('/api/sessions?limit=5');
    expect(sessionWindowSeconds({ createdAt: 1000, deadline: 61_000 })).toBe(60);
    expect(sessionWindowSeconds({ createdAt: 1000, deadline: 1000 })).toBe(0);
    expect(sessionWindowSeconds({ createdAt: 1000, deadline: 500 })).toBe(0);
  });
});
