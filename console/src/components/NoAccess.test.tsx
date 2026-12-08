import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import NoAccess from './NoAccess';

/** 无权限页是纯展示，SSR 渲染即可断言标题/说明/账号邮箱与可执行出口。 */
function render(email?: string | null): string {
  return renderToStaticMarkup(
    createElement(NoAccess, {
      title: '邀请码',
      description: '一次性注册凭据：签发与吊销，新账号凭邀请码注册。',
      email,
    }),
  );
}

describe('NoAccess', () => {
  it('渲染目标页标题、页面说明与「需要管理员权限」', () => {
    const html = render('member@example.com');
    expect(html).toContain('邀请码');
    expect(html).toContain('一次性注册凭据');
    expect(html).toContain('需要管理员权限');
  });

  it('显示当前账号邮箱，并告诉用户把邮箱发给管理员开通', () => {
    const html = render('member@example.com');
    expect(html).toContain('member@example.com');
    expect(html).toContain('部署管理员');
    expect(html).toContain('重新登录');
  });

  it('提供返回设备页与连接诊断入口', () => {
    const html = render('member@example.com');
    expect(html).toContain('返回设备页');
    expect(html).toContain('查看连接诊断');
    expect(html).not.toContain('重试');
  });

  it('没有邮箱时不拼出空账号，仍给出普通成员说明', () => {
    const html = render(null);
    expect(html).toContain('当前账号是普通成员');
    expect(html).not.toContain('null');
  });
});
