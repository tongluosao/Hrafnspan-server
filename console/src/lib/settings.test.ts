import { describe, expect, it } from 'vitest';
import {
  clearSecretWarning,
  computeChanges,
  secretPlaceholderText,
  settingStatusHint,
  sourceSummary,
  toDraft,
} from './settings';
import type { SettingItem } from './settings';

function item(partial: Partial<SettingItem> & { key: string }): SettingItem {
  return { secret: false, source: 'db', hasValue: true, ...partial };
}

describe('toDraft', () => {
  it('普通值取库里的值，机密一律空串（不回显）', () => {
    const draft = toDraft([
      item({ key: 'EMAIL_PROVIDER', value: 'resend' }),
      item({ key: 'RESEND_API_KEY', secret: true, hasValue: true }),
      item({ key: 'RELAY_MODE', source: 'unset', hasValue: false }),
    ]);
    expect(draft).toEqual({ EMAIL_PROVIDER: 'resend', RESEND_API_KEY: '', RELAY_MODE: '' });
  });
});

describe('computeChanges', () => {
  const items = [
    item({ key: 'EMAIL_FROM', value: 'a@example.com' }),
    item({ key: 'RESET_BASE_URL', value: 'https://console.example.com' }),
    item({ key: 'RESEND_API_KEY', secret: true, hasValue: true }),
    item({ key: 'RELAY_MODE', source: 'unset', hasValue: false }),
  ];

  it('没改动就是空对象：不会拿表单全量覆盖库里', () => {
    const draft = toDraft(items);
    expect(computeChanges(items, draft, new Set())).toEqual({});
  });

  it('普通值 trim 后比较：只多空格不算改动', () => {
    const draft = { ...toDraft(items), EMAIL_FROM: '  a@example.com  ' };
    expect(computeChanges(items, draft, new Set())).toEqual({});
  });

  it('普通值改了就提交，清空提交空串（服务端删除回落 env）', () => {
    const draft = { ...toDraft(items), EMAIL_FROM: 'b@example.com', RESET_BASE_URL: '' };
    expect(computeChanges(items, draft, new Set())).toEqual({
      EMAIL_FROM: 'b@example.com',
      RESET_BASE_URL: '',
    });
  });

  it('机密留空不提交，避免把「已配置」误清成空', () => {
    expect(computeChanges(items, toDraft(items), new Set())).toEqual({});
  });

  it('机密输入新值就提交，且不做 trim（密钥首尾空格不该被吃掉）', () => {
    const draft = { ...toDraft(items), RESEND_API_KEY: ' re_key ' };
    expect(computeChanges(items, draft, new Set())).toEqual({ RESEND_API_KEY: ' re_key ' });
  });

  it('点了清除发 null，且优先于输入框里的残留', () => {
    const draft = { ...toDraft(items), RESEND_API_KEY: 'new-key' };
    expect(computeChanges(items, draft, new Set(['RESEND_API_KEY']))).toEqual({
      RESEND_API_KEY: null,
    });
  });

  it('未知键不会被带上（items 就是白名单）', () => {
    const draft = { ...toDraft(items), EVIL_KEY: 'x' };
    expect(computeChanges(items, draft, new Set())).toEqual({});
  });
});

describe('secretPlaceholderText', () => {
  it('区分已配置 / 未配置 / 已点清除', () => {
    expect(secretPlaceholderText(item({ key: 'K', secret: true }), false)).toBe('已配置，留空表示不改');
    expect(secretPlaceholderText(item({ key: 'K', secret: true, hasValue: false }), false)).toBe('尚未配置');
    expect(secretPlaceholderText(item({ key: 'K', secret: true }), true)).toBe('保存后清除，回落到环境变量');
  });
});

describe('settingStatusHint（与服务端 source 口径一致）', () => {
  it('db：明说数据库的值优先于环境变量', () => {
    expect(settingStatusHint(item({ key: 'EMAIL_FROM', source: 'db' }))).toContain('优先于环境变量');
  });

  it('env：库里那一行不可用时，页面说的是「实际生效的是环境变量」', () => {
    const hint = settingStatusHint(item({ key: 'RELAY_MODE', source: 'env', value: 'off' }));
    expect(hint).toContain('数据库里没有可用值');
    expect(hint).toContain('实际生效的是环境变量');
    expect(hint).not.toContain('优先于环境变量');
  });

  it('unset：给出运行时的默认值，而不是暗示已保存', () => {
    const hint = settingStatusHint(
      item({ key: 'RELAY_MODE', source: 'unset', hasValue: false }),
      'off',
    );
    expect(hint).toBe('未配置，运行时按 off 处理');
  });

  it('机密：只说配置在哪里，不提值', () => {
    expect(settingStatusHint(item({ key: 'K', secret: true, source: 'db' }))).toContain('密文存在数据库');
    expect(settingStatusHint(item({ key: 'K', secret: true, source: 'env' }))).toContain('来自环境变量');
    expect(settingStatusHint(item({ key: 'K', secret: true, source: 'unset', hasValue: false }))).toBe(
      '未配置，相关功能不可用',
    );
  });

  it('服务端没返回这一项时不崩', () => {
    expect(settingStatusHint(undefined)).toBe('服务端没有返回这一项');
  });
});

describe('sourceSummary', () => {
  it('按实际生效来源计数', () => {
    const items = [
      item({ key: 'A', source: 'db' }),
      item({ key: 'B', source: 'env', value: 'x' }),
      item({ key: 'C', source: 'env', value: 'y' }),
      item({ key: 'D', source: 'unset', hasValue: false }),
    ];
    expect(sourceSummary(items)).toBe('共 4 项：数据库 1 · 环境变量 2 · 未配置 1');
  });

  it('空列表也给完整句子', () => {
    expect(sourceSummary([])).toBe('共 0 项：数据库 0 · 环境变量 0 · 未配置 0');
  });
});

describe('clearSecretWarning（不能承诺库里有东西可删）', () => {
  it('source=db：说明删除密文后回落到环境变量', () => {
    const text = clearSecretWarning(item({ key: 'RESEND_API_KEY', secret: true, source: 'db' }));
    expect(text).toContain('删除数据库里的 Resend API Key');
    expect(text).toContain('回落到环境变量');
  });

  it('source=env：说明当前生效的是环境变量、清除不改变来源', () => {
    const text = clearSecretWarning(item({ key: 'TURN_KEY_SECRET', secret: true, source: 'env' }));
    expect(text).toContain('当前生效的是环境变量');
    expect(text).toContain('不会改变当前生效来源');
    expect(text).not.toContain('删除数据库里的');
  });

  it('source=unset：说明发 null 只是清残留', () => {
    const text = clearSecretWarning(
      item({ key: 'TURN_KEY_SECRET', secret: true, source: 'unset', hasValue: false }),
    );
    expect(text).toContain('默认值（未配置）');
    expect(text).toContain('清掉库里可能残留的旧记录');
  });
});
