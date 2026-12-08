import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { SettingStatus, SourceSummaryLine } from './SettingStatus';
import type { SettingItem } from '../lib/settings';

/** 渲染断言（react-dom/server，不引入 jsdom）：env/unset 表示库里那一行不可用，页面必须照实说。 */

function item(partial: Partial<SettingItem> & { key: string }): SettingItem {
  return { secret: false, source: 'db', hasValue: true, ...partial };
}

function render(entry: SettingItem | undefined, defaultLabel?: string): string {
  return renderToStaticMarkup(
    createElement(SettingStatus, { item: entry, defaultLabel }),
  );
}

describe('SettingStatus', () => {
  it('db：显示「数据库」与最后修改人/时间', () => {
    const html = render(
      item({ key: 'EMAIL_FROM', source: 'db', value: 'a@example.com', updatedAt: 1767323050000, updatedBy: 'admin@example.com' }),
    );
    expect(html).toContain('数据库');
    expect(html).toContain('优先于环境变量');
    expect(html).toContain('admin@example.com');
  });

  it('env：明说库里没有可用值，不出现「优先于环境变量」', () => {
    const html = render(item({ key: 'RELAY_MODE', source: 'env', value: 'vps' }));
    expect(html).toContain('环境变量');
    expect(html).toContain('数据库里没有可用值');
    expect(html).not.toContain('优先于环境变量');
    expect(html).not.toContain('1767');
  });

  it('unset：显示「未配置」+ 运行时默认值', () => {
    const html = render(item({ key: 'RELAY_MODE', source: 'unset', hasValue: false }), 'off');
    expect(html).toContain('未配置');
    expect(html).toContain('运行时按 off 处理');
    expect(html).not.toContain('优先于环境变量');
    expect(html).not.toContain('实际生效的是环境变量');
  });

  it('机密 db：只说密文在库里，不提值', () => {
    const html = render(item({ key: 'RESEND_API_KEY', secret: true, source: 'db' }));
    expect(html).toContain('密文存在数据库');
    expect(html).not.toContain('优先于环境变量');
  });

  it('服务端没返回这一项：给出明确提示而不是空白', () => {
    expect(render(undefined)).toContain('服务端没有返回这一项');
  });
});

describe('SourceSummaryLine', () => {
  it('汇总三项来源计数', () => {
    const html = renderToStaticMarkup(
      createElement(SourceSummaryLine, {
        items: [
          item({ key: 'A', source: 'db' }),
          item({ key: 'B', source: 'env', value: 'x' }),
          item({ key: 'C', source: 'unset', hasValue: false }),
        ],
      }),
    );
    expect(html).toContain('共 3 项');
    expect(html).toContain('数据库 1');
    expect(html).toContain('环境变量 1');
    expect(html).toContain('未配置 1');
  });
});
