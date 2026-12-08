import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import DeviceAddress from '../components/DeviceAddress';
import {
  deviceAddressSummary,
  deviceStatus,
  endpointHost,
  formatAbsolute,
  formatAddressUpdate,
  formatLastSeen,
  shortId,
} from './devices';

describe('deviceStatus', () => {
  it('服务端说在线 → 在线 / success', () => {
    expect(deviceStatus({ online: true })).toEqual({ key: 'online', text: '在线', tag: 'success' });
  });

  it('服务端说离线 → 离线 / default', () => {
    expect(deviceStatus({ online: false })).toEqual({ key: 'offline', text: '离线', tag: 'default' });
  });

  it('字段缺失或类型不对时按离线处理，绝不误报在线', () => {
    expect(deviceStatus({}).key).toBe('offline');
    expect(deviceStatus(null).key).toBe('offline');
    expect(deviceStatus(undefined).key).toBe('offline');
    expect(deviceStatus({ online: 'true' }).key).toBe('offline');
    expect(deviceStatus({ online: 1 }).key).toBe('offline');
  });

  it('同一输入多次调用结果稳定（可以在 render 里直接调用）', () => {
    const device = { online: true };
    expect(deviceStatus(device)).toEqual(deviceStatus(device));
  });
});

describe('formatLastSeen', () => {
  const now = Date.UTC(2026, 10, 26, 12, 0, 0);

  it('从未连过（null / 0 / 非法值）→ 从未在线', () => {
    expect(formatLastSeen(null, now)).toBe('从未在线');
    expect(formatLastSeen(0, now)).toBe('从未在线');
    expect(formatLastSeen(Number.NaN, now)).toBe('从未在线');
    expect(formatLastSeen(Number.POSITIVE_INFINITY, now)).toBe('从未在线');
  });

  it('1 分钟内 → 刚刚', () => {
    expect(formatLastSeen(now - 30_000, now)).toBe('刚刚');
    expect(formatLastSeen(now, now)).toBe('刚刚');
  });

  it('分钟 / 小时 / 天分档', () => {
    expect(formatLastSeen(now - 5 * 60_000, now)).toBe('5 分钟前');
    expect(formatLastSeen(now - 59 * 60_000, now)).toBe('59 分钟前');
    expect(formatLastSeen(now - 3 * 3_600_000, now)).toBe('3 小时前');
    expect(formatLastSeen(now - 23 * 3_600_000, now)).toBe('23 小时前');
    expect(formatLastSeen(now - 2 * 86_400_000, now)).toBe('2 天前');
    expect(formatLastSeen(now - 6 * 86_400_000, now)).toBe('6 天前');
  });

  it('超过 7 天改成绝对时间', () => {
    const old = now - 8 * 86_400_000;
    expect(formatLastSeen(old, now)).toBe(formatAbsolute(old));
    expect(formatLastSeen(old, now)).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  });

  it('本机时钟比服务端慢时（未来时间）显示刚刚，不显示负数', () => {
    expect(formatLastSeen(now + 60_000, now)).toBe('刚刚');
  });
});

describe('deviceAddressSummary', () => {
  it('从未上报 → empty、primary=null、endpoints=[]', () => {
    expect(deviceAddressSummary({ addr: null, endpoints: [], addrUpdatedAt: null })).toEqual({
      primary: null,
      endpoints: [],
      extraCount: 0,
      empty: true,
      updatedAt: null,
    });
  });

  it('首地址取 addr，endpoints 过滤空值并算额外条数', () => {
    const summary = deviceAddressSummary({
      addr: '192.168.1.20:9500',
      endpoints: ['192.168.1.20:9500', '', '10.0.0.5:9500'],
      addrUpdatedAt: 1795690120000,
    });
    expect(summary.primary).toBe('192.168.1.20:9500');
    expect(summary.endpoints).toEqual(['192.168.1.20:9500', '10.0.0.5:9500']);
    expect(summary.extraCount).toBe(1);
    expect(summary.empty).toBe(false);
    expect(summary.updatedAt).toBe(1795690120000);
  });

  it('addr 缺失时回落 endpoints[0]；addr 与列表不一致时补到首位', () => {
    expect(deviceAddressSummary({ endpoints: ['10.0.0.5:9500'] }).primary).toBe('10.0.0.5:9500');
    const summary = deviceAddressSummary({
      addr: '192.168.1.20:9500',
      endpoints: ['10.0.0.5:9500'],
    });
    expect(summary.endpoints).toEqual(['192.168.1.20:9500', '10.0.0.5:9500']);
    expect(summary.extraCount).toBe(1);
  });

  it('老服务端缺字段（undefined/错误类型）不抛错，按未上报处理', () => {
    expect(deviceAddressSummary({})).toMatchObject({ empty: true, endpoints: [] });
    expect(deviceAddressSummary({ addr: 42, endpoints: '1.2.3.4:9500' })).toMatchObject({
      empty: true,
      endpoints: [],
    });
  });
});

describe('formatAddressUpdate', () => {
  const now = Date.UTC(2026, 10, 26, 12, 0, 0);

  it('null/非法值 → 未上报', () => {
    expect(formatAddressUpdate(null, now)).toBe('未上报');
    expect(formatAddressUpdate(undefined, now)).toBe('未上报');
    expect(formatAddressUpdate(0, now)).toBe('未上报');
    expect(formatAddressUpdate(Number.NaN, now)).toBe('未上报');
  });

  it('刚刚 / 分钟 / 小时 / 天 / 超过 7 天绝对时间', () => {
    expect(formatAddressUpdate(now - 30_000, now)).toBe('刚刚更新');
    expect(formatAddressUpdate(now + 60_000, now)).toBe('刚刚更新');
    expect(formatAddressUpdate(now - 5 * 60_000, now)).toBe('5 分钟前更新');
    expect(formatAddressUpdate(now - 3 * 3_600_000, now)).toBe('3 小时前更新');
    expect(formatAddressUpdate(now - 2 * 86_400_000, now)).toBe('2 天前更新');
    const old = now - 8 * 86_400_000;
    expect(formatAddressUpdate(old, now)).toBe(`${formatAbsolute(old)} 更新`);
  });
});

describe('DeviceAddress 渲染', () => {
  const now = Date.UTC(2026, 10, 26, 12, 0, 0);

  it('空态只显示必要状态', () => {
    const html = renderToStaticMarkup(
      createElement(DeviceAddress, {
        device: { addr: null, endpoints: [], addrUpdatedAt: null },
        now,
      }),
    );
    expect(html).toContain('未上报');
    expect(html).not.toContain('被控端下次上线后自动上报');
    expect(html).not.toContain('复制');
  });

  it('首页只显示IP，完整地址与更新时间收进连接详情', () => {
    const html = renderToStaticMarkup(
      createElement(DeviceAddress, {
        device: {
          addr: '192.168.1.20:9500',
          endpoints: ['192.168.1.20:9500', '10.0.0.5:9500'],
          addrUpdatedAt: now - 5 * 60_000,
        },
        now,
      }),
    );
    expect(html).toContain('192.168.1.20');
    expect(html).not.toContain(':9500');
    expect(html).not.toContain('5 分钟前更新');
    expect(html).toContain('连接详情');
    expect(html).not.toContain('未上报');
  });

  it('单地址也可查看连接详情', () => {
    const html = renderToStaticMarkup(
      createElement(DeviceAddress, {
        device: {
          addr: '192.168.1.20:9500',
          endpoints: ['192.168.1.20:9500'],
          addrUpdatedAt: now,
        },
        now,
      }),
    );
    expect(html).toContain('连接详情');
  });
});

describe('endpointHost', () => {
  it('IPv4和带括号IPv6移除端口，裸IPv6保持完整', () => {
    expect(endpointHost('192.168.1.20:9500')).toBe('192.168.1.20');
    expect(endpointHost('quic://[2001:db8::1]:9500')).toBe('2001:db8::1');
    expect(endpointHost('2001:db8::9500')).toBe('2001:db8::9500');
  });
});

describe('shortId', () => {
  it('长 id 截前 8 位，短 id 原样返回', () => {
    expect(shortId('12345678-90ab-cdef')).toBe('12345678');
    expect(shortId('abc')).toBe('abc');
    expect(shortId('')).toBe('');
  });
});
