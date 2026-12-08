import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { RelayVpsDetails } from './RelayPage';

/** vps 档展示层：控制台必须逐字显示服务端下发的两个地址（react-dom/server 渲染断言，不引入 jsdom）。 */

function render(relay: { url: string; addr: string }): string {
  return renderToStaticMarkup(createElement(RelayVpsDetails, { relay }));
}

describe('RelayVpsDetails', () => {
  it('RELAY_URL / RELAY_ADDR 原样渲染，标签与复制入口齐全', () => {
    const html = render({
      url: 'relay.example.com:9802',
      addr: '203.0.113.7:9802',
    });
    expect(html).toContain('中继地址（RELAY_URL）');
    expect(html).toContain('转发地址（RELAY_ADDR）');
    expect(html).toContain('relay.example.com:9802');
    expect(html).toContain('203.0.113.7:9802');
    expect(html).toContain('复制 URL');
    expect(html).toContain('复制 ADDR');
    // 展示层不做任何截断/改写：两端地址必须完整出现。
    expect(html).not.toContain('…');
  });

  it('IPv6 方括号地址不被转义或截断（API 下发什么就显示什么）', () => {
    const url = '[2001:db8::1]:9802';
    const addr = '[::ffff:192.0.2.1]:9802';
    const html = render({ url, addr });
    expect(html).toContain(url);
    expect(html).toContain(addr);
  });

  it('不同地址分别进入对应字段，不串位', () => {
    const html = render({ url: 'url-only.example.com:1111', addr: 'addr-only.example.com:2222' });
    expect(html.indexOf('url-only.example.com:1111')).toBeLessThan(
      html.indexOf('addr-only.example.com:2222'),
    );
  });
});
