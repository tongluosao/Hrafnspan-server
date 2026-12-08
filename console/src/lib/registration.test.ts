import { describe, expect, it } from 'vitest';
import {
  canRegister,
  needsInviteCode,
  registrationHint,
  registrationLabel,
} from './registration';
import type { RegistrationMode } from './registration';

const MODES: RegistrationMode[] = ['bootstrap', 'open', 'invite', 'closed'];

describe('注册可用性', () => {
  it('除 closed 外都能注册，只有 invite 需要邀请码', () => {
    expect(MODES.map(canRegister)).toEqual([true, true, true, false]);
    expect(MODES.map(needsInviteCode)).toEqual([false, false, true, false]);
  });

  it('每种状态都有非空中文标签与提示', () => {
    for (const mode of MODES) {
      expect(registrationLabel(mode).trim().length).toBeGreaterThan(0);
      expect(registrationHint(mode).trim().length).toBeGreaterThan(0);
    }
    expect(registrationLabel('closed')).toBe('注册已关闭');
    expect(registrationHint('bootstrap')).toContain('第一个注册的账号');
  });
});
