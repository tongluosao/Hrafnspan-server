import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MyRelaysPanel } from './MyRelays';

describe('MyRelaysPanel', () => {
  it('首屏展示「可用中继」与自建入口', () => {
    const html = renderToStaticMarkup(createElement(MyRelaysPanel));
    expect(html).toContain('可用中继');
    expect(html).toContain('添加我的中继');
    expect(html).toContain('按来源分组');
  });
});
