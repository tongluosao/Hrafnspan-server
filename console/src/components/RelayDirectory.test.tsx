import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { RelayDirectoryPanel } from './RelayDirectory';

describe('RelayDirectoryPanel', () => {
  it('默认全局，并说明全局对所有登录账号生效', () => {
    const html = renderToStaticMarkup(createElement(RelayDirectoryPanel));
    expect(html).toContain('中继目录');
    expect(html).toContain('所有登录用户');
    expect(html).toContain('全局中继：所有已登录账号');
    expect(html).not.toContain('额外授权邮箱');
  });
});
