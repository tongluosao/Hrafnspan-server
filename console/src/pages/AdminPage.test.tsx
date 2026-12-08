import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AdminPageView } from './AdminPage';
import type { AdminPageModel } from './AdminPage';
import type { AdminMetrics } from '../lib/admin';

const METRICS: AdminMetrics = {
  windowLabel: '最近 24 小时',
  loginSuccess: 12,
  loginFailed: 3,
  rateLimited: 2,
  registrations: 1,
  emailVerified: 1,
  devicesOnline: 4,
  accounts: 6,
  devices: 9,
  backupConfigured: false,
  backupLastSuccessAt: null,
  backupAgeSeconds: null,
  generatedAt: Date.parse('2026-01-02T03:04:05Z'),
};

function model(overrides: Partial<AdminPageModel> = {}): AdminPageModel {
  return {
    refreshing: false,
    metrics: { available: true, metrics: METRICS },
    deviceTotal: null,
    ...overrides,
  };
}

function render(viewModel: AdminPageModel): string {
  return renderToStaticMarkup(
    createElement(AdminPageView, {
      model: viewModel,
      onRefresh: () => {},
    }),
  );
}

describe('AdminPageView', () => {
  it('概览显示运行指标与备份状态', () => {
    const html = render(model());
    expect(html).toContain('运维概览');
    expect(html).toContain('最近 24 小时');
    expect(html).toContain('登录成功');
    expect(html).toContain('触发限流');
    expect(html).toContain('邮箱已验证');
    expect(html).toContain('最近成功备份');
    expect(html).toContain('未配置');
    expect(html).toContain('12');
    expect(html).not.toContain('最近审计');
    expect(html).not.toContain('健康状态');
  });

  it('指标暂不可用时显示原因与备用设备总数', () => {
    const html = render(
      model({ metrics: { available: false, reason: 'error', message: '服务端错误' }, deviceTotal: 9 }),
    );
    expect(html).toContain('指标接口暂时不可用');
    expect(html).toContain('服务端错误');
    expect(html).toContain('设备总数（含已吊销）');
    expect(html).not.toContain('触发限流');
  });

  it('metrics 接口不存在（404）：提示后端尚未提供，而不是白屏', () => {
    const html = render(model({ metrics: { available: false, reason: 'not_implemented' } }));
    expect(html).toContain('后端尚未提供指标接口');
    expect(html).toContain('运行指标');
  });
});
