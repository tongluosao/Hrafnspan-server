import { describe, expect, it } from 'vitest';
import {
  AUDIT_ACTION_OPTIONS,
  AUDIT_DEFAULT_PAGE_SIZE,
  AUDIT_MAX_CSV_ROWS,
  AUDIT_PAGE_SIZES,
  DEFAULT_AUDIT_VIEW,
  auditActionLabel,
  auditActionTagColor,
  auditApiPath,
  auditCsvPath,
  auditRangeBounds,
  csvFilenameFromDisposition,
  formatAuditView,
  formatAuditTime,
  parseAuditView,
} from './audit';
import type { AuditView } from './audit';

const NOW = Date.UTC(2026, 10, 28, 5, 30, 0);

function view(overrides: Partial<AuditView> = {}): AuditView {
  return { ...DEFAULT_AUDIT_VIEW, ...overrides };
}

function paramsOf(path: string): URLSearchParams {
  // 既接受 /api/audit?... 也接受 #/audit?...（hash 在 URL 里属于 fragment，直接 new URL 取不到 query）。
  return new URLSearchParams(path.includes('?') ? path.slice(path.indexOf('?') + 1) : '');
}

describe('auditActionLabel', () => {
  it('已知动作翻成中文', () => {
    expect(auditActionLabel('login')).toBe('登录');
    expect(auditActionLabel('login_failed')).toContain('密码错误');
    expect(auditActionLabel('device_revoked')).toBe('吊销设备');
    expect(auditActionLabel('totp_enabled')).toBe('启用两步验证');
    expect(auditActionLabel('audit_export')).toBe('导出审计 CSV');
  });

  it('未知动作原样返回，不显示空白（服务端先升级时页面还能排障）', () => {
    expect(auditActionLabel('future_action')).toBe('future_action');
    expect(auditActionLabel('')).toBe('');
  });

  it('动作下拉里没有未知动作，但覆盖了服务端会写入的常见值', () => {
    const values = AUDIT_ACTION_OPTIONS.map((option) => option.value);
    expect(values).toContain('login');
    expect(values).toContain('audit_export');
    expect(values).not.toContain('future_action');
  });
});

describe('auditActionTagColor', () => {
  it('失败红 / 设备金 / 管理紫 / 账号蓝', () => {
    expect(auditActionTagColor('login_failed')).toBe('error');
    expect(auditActionTagColor('recovery_failed')).toBe('error');
    expect(auditActionTagColor('device_added')).toBe('gold');
    expect(auditActionTagColor('device_revoked')).toBe('gold');
    expect(auditActionTagColor('invite_created')).toBe('purple');
    expect(auditActionTagColor('audit_export')).toBe('purple');
    expect(auditActionTagColor('login')).toBe('blue');
    expect(auditActionTagColor('future_action')).toBe('blue');
  });
});

describe('formatAuditTime', () => {
  it('精确到秒', () => {
    const timestamp = new Date(2026, 10, 26, 9, 5, 7).getTime();
    expect(formatAuditTime(timestamp)).toBe('2026-11-26 09:05:07');
  });

  it('非法值显示破折号而不是 NaN', () => {
    expect(formatAuditTime(0)).toBe('—');
    expect(formatAuditTime(-1)).toBe('—');
    expect(formatAuditTime(Number.NaN)).toBe('—');
    expect(formatAuditTime(Number.POSITIVE_INFINITY)).toBe('—');
  });
});

describe('parseAuditView', () => {
  it('空 hash / #/audit 用默认视图（50 条第一页、不限动作/时间）', () => {
    expect(parseAuditView('')).toEqual(DEFAULT_AUDIT_VIEW);
    expect(parseAuditView('#/audit')).toEqual(DEFAULT_AUDIT_VIEW);
    expect(DEFAULT_AUDIT_VIEW.pageSize).toBe(AUDIT_DEFAULT_PAGE_SIZE);
    expect(AUDIT_PAGE_SIZES).toEqual([50, 100, 200]);
  });

  it('解析完整筛选：动作可重复也可逗号分隔，自动去重', () => {
    const parsed = parseAuditView(
      '#/audit?page=3&pageSize=100&action=login&action=login_failed,login&range=24h&email=ALICE%40example.com',
    );
    expect(parsed.page).toBe(3);
    expect(parsed.pageSize).toBe(100);
    expect(parsed.actions).toEqual(['login', 'login_failed']);
    expect(parsed.range).toBe('24h');
    expect(parsed.email).toBe('ALICE@example.com');
  });

  it('非法值回落：页码<=0 → 1，页大小不在 50/100/200 → 50，未知区间 → null', () => {
    const parsed = parseAuditView('#/audit?page=-9&pageSize=13&range=99');
    expect(parsed.page).toBe(1);
    expect(parsed.pageSize).toBe(AUDIT_DEFAULT_PAGE_SIZE);
    expect(parsed.range).toBeNull();
  });

  it('自定义区间缺一端时视为不限；起止写反时交换', () => {
    const missing = parseAuditView('#/audit?range=custom&from=1000');
    expect(missing.range).toBeNull();
    expect(missing.from).toBeNull();

    const swapped = parseAuditView('#/audit?range=custom&from=2000&to=1000');
    expect(swapped.range).toBe('custom');
    expect(swapped.from).toBe(1000);
    expect(swapped.to).toBe(2000);
  });

  it('动作数量与邮箱长度有上限，避免超长 URL 打到服务端', () => {
    const many = Array.from({ length: 30 }, (_, index) => `action${index}`);
    const parsed = parseAuditView(
      `#/audit?${many.map((action) => `action=${action}`).join('&')}&email=${'a'.repeat(200)}`,
    );
    expect(parsed.actions).toHaveLength(20);
    expect(parsed.email).toHaveLength(100);
  });
});

describe('formatAuditView', () => {
  it('顺序固定，且 parse(format(view)) 往返一致', () => {
    const original = view({
      actions: ['login', 'device_added'],
      range: 'custom',
      from: 1_700_000_000_000,
      to: 1_700_000_100_000,
      email: 'admin@example.com',
      page: 2,
      pageSize: 200,
    });
    const hash = formatAuditView(original);
    expect(hash.startsWith('#/audit?')).toBe(true);
    expect(parseAuditView(hash)).toEqual(original);
    expect(hash).toBe(formatAuditView(parseAuditView(hash)));
  });

  it('未知页大小在序列化时也回落到 50，不把脏值写进 URL', () => {
    const hash = formatAuditView(view({ pageSize: 33 }));
    expect(paramsOf(hash).get('pageSize')).toBe('50');
  });
});

describe('auditRangeBounds', () => {
  it('预设区间按请求时刻展开，自定义原样使用', () => {
    expect(auditRangeBounds({ range: '1h', from: null, to: null }, NOW)).toEqual({
      from: NOW - 3_600_000,
      to: NOW,
    });
    expect(auditRangeBounds({ range: '7d', from: null, to: null }, NOW)).toEqual({
      from: NOW - 7 * 86_400_000,
      to: NOW,
    });
    expect(auditRangeBounds({ range: 'custom', from: 10, to: 20 }, NOW)).toEqual({ from: 10, to: 20 });
    expect(auditRangeBounds({ range: null, from: 10, to: 20 }, NOW)).toEqual({ from: null, to: null });
  });
});

describe('auditApiPath / auditCsvPath', () => {
  const filtered = view({
    actions: ['login', 'login_failed'],
    range: '24h',
    email: 'a+b@example.com',
    page: 2,
    pageSize: 100,
  });

  it('列表请求带分页、动作、时间与邮箱，参数可被 URLSearchParams 还原', () => {
    const params = paramsOf(auditApiPath(filtered, NOW));
    expect(params.get('page')).toBe('2');
    expect(params.get('pageSize')).toBe('100');
    expect(params.getAll('action')).toEqual(['login', 'login_failed']);
    expect(params.get('from')).toBe(String(NOW - 86_400_000));
    expect(params.get('to')).toBe(String(NOW));
    expect(params.get('email')).toBe('a+b@example.com');
    expect(params.get('format')).toBeNull();
  });

  it('导出请求带 format=csv 与同一套筛选，但不带分页', () => {
    const params = paramsOf(auditCsvPath(filtered, NOW));
    expect(params.get('format')).toBe('csv');
    expect(params.get('page')).toBeNull();
    expect(params.get('pageSize')).toBeNull();
    expect(params.getAll('action')).toEqual(['login', 'login_failed']);
    expect(params.get('email')).toBe('a+b@example.com');
    expect(params.get('from')).toBe(String(NOW - 86_400_000));
  });

  it('不限筛选时只留必要参数', () => {
    const params = paramsOf(auditApiPath(view(), NOW));
    expect(params.get('page')).toBe('1');
    expect(params.get('pageSize')).toBe('50');
    expect(params.getAll('action')).toEqual([]);
    expect(params.get('from')).toBeNull();
    expect(params.get('email')).toBeNull();
  });
});

describe('CSV 导出', () => {
  it('从 Content-Disposition 读取文件名：带引号/不带引号/UTF-8 扩展/缺失', () => {
    expect(csvFilenameFromDisposition('attachment; filename="audit-20261128-053000.csv"')).toBe(
      'audit-20261128-053000.csv',
    );
    expect(csvFilenameFromDisposition('attachment; filename=audit-20261128-053000.csv')).toBe(
      'audit-20261128-053000.csv',
    );
    expect(
      csvFilenameFromDisposition("attachment; filename*=UTF-8''audit-20261128-053000.csv"),
    ).toBe('audit-20261128-053000.csv');
    expect(csvFilenameFromDisposition(null)).toBe('audit.csv');
    expect(csvFilenameFromDisposition('attachment')).toBe('audit.csv');
    expect(csvFilenameFromDisposition('attachment; filename="bad%zz.csv"')).toBe('bad%zz.csv');
  });

  it('导出上限与服务端约定一致', () => {
    expect(AUDIT_MAX_CSV_ROWS).toBe(10_000);
  });
});
