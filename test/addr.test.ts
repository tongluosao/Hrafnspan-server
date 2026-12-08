import { describe, expect, it } from 'vitest';
import {
  MAX_DEVICE_ENDPOINTS,
  endpointsFromQuery,
  endpointsFromRecord,
  normalizeAddr,
  normalizeEndpoints,
  parseStoredEndpoints,
} from '../src/lib/addr';

describe('设备地址规范化', () => {
  it('接受 IPv4/IPv6 的 ip:port 并规范成可直接拨的写法', () => {
    expect(normalizeAddr('1.2.3.4:9500')).toBe('1.2.3.4:9500');
    expect(normalizeAddr(' 192.168.001.020:9500 ')).toBe('192.168.1.20:9500');
    expect(normalizeAddr('[2001:DB8::1]:9500')).toBe('[2001:db8::1]:9500');
    expect(normalizeAddr('[::ffff:1.2.3.4]:9500')).toBeNull();
  });

  it('拒绝不是 ip:port 的字符串', () => {
    for (const value of [
      '',
      '1.2.3.4',
      '1.2.3.4:',
      '1.2.3.4:0',
      '1.2.3.4:65536',
      '1.2.3.4:999999',
      '999.1.1.1:9500',
      'udp:1.2.3.4:5000',
      'tcp:203.0.113.7:5011',
      'example.com:9500',
      '1.2.3.4:9500 extra',
      '1.2.3.4:9500\u0000',
      '[2001:db8:::1]:9500',
      '[2001:db8]:9500',
      '[fe80::1%eth0]:9500',
    ]) {
      expect(normalizeAddr(value), JSON.stringify(value)).toBeNull();
    }
  });

  it('回环与未指定地址不作为可直连地址', () => {
    for (const value of ['0.0.0.0:9500', '127.0.0.1:9500', '127.10.0.1:9500', '[::1]:9500', '[::]:9500']) {
      expect(normalizeAddr(value), value).toBeNull();
    }
  });

  it('一组地址去重、保序并截断到上限', () => {
    const many = Array.from({ length: MAX_DEVICE_ENDPOINTS + 4 }, (_, i) => `10.0.0.${i + 1}:9500`);
    expect(normalizeEndpoints(many)).toHaveLength(MAX_DEVICE_ENDPOINTS);
    expect(
      normalizeEndpoints(['1.2.3.4:9500', '1.2.3.4:9500', '1.2.3.4:9501']),
    ).toEqual(['1.2.3.4:9500', '1.2.3.4:9501']);
    expect(normalizeEndpoints('1.2.3.4:9500,5.6.7.8:9600')).toEqual([
      '1.2.3.4:9500',
      '5.6.7.8:9600',
    ]);
    expect(normalizeEndpoints(['not-an-addr', 'udp:1.2.3.4:5000'])).toEqual([]);
  });

  it('query 与 WS 消息里的多键名/多值都能解析', () => {
    const params = new URLSearchParams(
      'addr=192.168.1.20:9500&endpoints=10.0.0.5:9500&endpoints=192.168.1.20:9600&addrs=bad',
    );
    expect(endpointsFromQuery(params)).toEqual([
      '192.168.1.20:9500',
      '10.0.0.5:9500',
      '192.168.1.20:9600',
    ]);
    expect(
      endpointsFromRecord({ addr: '1.2.3.4:9500', endpoints: ['5.6.7.8:9600'] }),
    ).toEqual(['5.6.7.8:9600', '1.2.3.4:9500']);
    expect(endpointsFromRecord({ addr: 'bad' })).toEqual([]);
  });

  it('落库的两列互相兜底', () => {
    expect(parseStoredEndpoints('1.2.3.4:9500', '["5.6.7.8:9600"]')).toEqual(['5.6.7.8:9600']);
    expect(parseStoredEndpoints('1.2.3.4:9500', 'broken')).toEqual(['1.2.3.4:9500']);
    expect(parseStoredEndpoints(null, null)).toEqual([]);
    expect(parseStoredEndpoints(null, '[]')).toEqual([]);
  });
});
