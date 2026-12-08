/**
 * 设备可直连地址：规范化、解析上报、落库。
 * 只记录设备自己上报的地址（host:port 或 [v6]:port），不猜测、不探测；NAT 后可能连不上，客户端需允许回退。
 * 来源：WS 握手 query（?addr= / ?endpoints=）、WS 消息（ping 附带或 {"type":"addr"}）、信令 candidates。地址不写日志。
 */
import type { Env } from '../env';

export const MAX_DEVICE_ENDPOINTS = 8;
export const MAX_ADDR_LENGTH = 64;

const IPV4_PATTERN = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3}):(\d{1,5})$/;
const IPV6_PATTERN = /^\[([0-9a-fA-F:]+)\]:(\d{1,5})$/;

/** 规范化单条地址；不合法返回 null。IPv6 统一小写并保留方括号。 */
export function normalizeAddr(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (text.length === 0 || text.length > MAX_ADDR_LENGTH) return null;
  if (/[\u0000-\u001f\u007f\s]/.test(text)) return null;

  const v4 = IPV4_PATTERN.exec(text);
  if (v4) {
    const octets = v4.slice(1, 5).map((part) => Number(part));
    if (octets.some((octet) => octet > 255)) return null;
    const port = Number(v4[5]);
    if (!isValidPort(port)) return null;
    const host = octets.join('.');
    return isUnusableHost(host) ? null : host + ':' + port;
  }

  const v6 = IPV6_PATTERN.exec(text);
  if (v6) {
    const host = v6[1].toLowerCase();
    if (!isValidIpv6(host)) return null;
    const port = Number(v6[2]);
    if (!isValidPort(port)) return null;
    return isUnusableHost(host) ? null : '[' + host + ']:' + port;
  }
  return null;
}

function isValidPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

/** 未指定地址与回环地址对「另一台设备」永远不可拨，不当作可直连地址保存。 */
function isUnusableHost(host: string): boolean {
  if (host === '0.0.0.0' || host.startsWith('127.')) return true;
  return host === '::' || host === '::1';
}

function isValidIpv6(host: string): boolean {
  if (host.length === 0 || host.length > 39) return false;
  if (!/^[0-9a-f:]+$/.test(host)) return false;
  const firstDouble = host.indexOf('::');
  if (firstDouble !== host.lastIndexOf('::')) return false; // 最多一处 ::
  const compressed = firstDouble >= 0;
  if (!compressed && (host.startsWith(':') || host.endsWith(':'))) return false;

  const left = compressed ? host.slice(0, firstDouble) : host;
  const right = compressed ? host.slice(firstDouble + 2) : '';
  const groups = [
    ...(left.length > 0 ? left.split(':') : []),
    ...(right.length > 0 ? right.split(':') : []),
  ];
  if (groups.some((group) => !/^[0-9a-f]{1,4}$/.test(group))) return false;
  if (compressed) return groups.length <= 7;
  return groups.length === 8;
}

/**
 * 规范化一组上报地址：接受逗号分隔字符串或数组，去重、保序、截断到 8 条。
 * 全不合法时返回空数组（调用方据此不覆盖已有地址）。
 */
export function normalizeEndpoints(value: unknown): string[] {
  const items: string[] = [];
  const push = (item: unknown): void => {
    if (typeof item === 'string') {
      items.push(item);
    } else if (Array.isArray(item)) {
        // 允许嵌套一层：调用方可能传 [{endpoints:[...]}, "addr"] 这类混合值。
      for (const sub of item) if (typeof sub === 'string') items.push(sub);
    }
  };
  if (Array.isArray(value)) {
    for (const item of value) push(item);
  } else {
    push(value);
  }

  const out: string[] = [];
  for (const item of items) {
    for (const part of item.split(',')) {
      const addr = normalizeAddr(part);
      if (addr !== null && !out.includes(addr)) out.push(addr);
      if (out.length >= MAX_DEVICE_ENDPOINTS) return out;
    }
  }
  return out;
}

/** WS 握手 query：?addr= / ?last_addr= / ?endpoints=（可重复或逗号分隔）/ ?addrs=。 */
export function endpointsFromQuery(params: URLSearchParams): string[] {
  const values: string[] = [];
  for (const key of ['addr', 'last_addr', 'endpoints', 'addrs']) {
    values.push(...params.getAll(key));
  }
  return normalizeEndpoints(values);
}

/** WS 文本消息里的地址字段：addr / last_addr / endpoints / addrs。 */
export function endpointsFromRecord(body: Record<string, unknown>): string[] {
  const values: unknown[] = [];
  for (const key of ['endpoints', 'addrs']) {
    if (body[key] !== undefined) values.push(body[key]);
  }
  for (const key of ['addr', 'last_addr']) {
    if (body[key] !== undefined) values.push(body[key]);
  }
  return normalizeEndpoints(values);
}

export interface DeviceAddressRecord {
  /** 首条地址，接口里的 addr 字段。 */
  addr: string;
  /** 规范化后的全部地址（1..8 条）。 */
  endpoints: string[];
  /** 本次写入时间（毫秒）。 */
  updatedAt: number;
}

/** 写回 devices 行；无合法地址、设备不存在或已吊销时返回 null。 */
export async function recordDeviceAddresses(
  env: Env,
  deviceId: string,
  input: unknown,
): Promise<DeviceAddressRecord | null> {
  const endpoints = normalizeEndpoints(input);
  if (endpoints.length === 0) return null;
  const updatedAt = Date.now();
  try {
    const result = await env.DB.prepare(
      'UPDATE devices SET last_addr = ?, endpoints_json = ?, addr_updated_at = ? WHERE id = ? AND revoked_at IS NULL',
    )
      .bind(endpoints[0], JSON.stringify(endpoints), updatedAt, deviceId)
      .run();
    if ((result.meta.changes ?? 0) === 0) return null;
  } catch (error) {
    console.error(JSON.stringify({ evt: 'device.addr_write_failed', deviceId, error: String(error) }));
    return null;
  }
  return { addr: endpoints[0], endpoints, updatedAt };
}

/** 从 D1 两列还原 endpoints；JSON 坏了用 last_addr 兜底，保证 addr 与 endpoints 自洽。 */
export function parseStoredEndpoints(
  lastAddr: string | null,
  endpointsJson: string | null,
): string[] {
  if (endpointsJson) {
    try {
      const parsed: unknown = JSON.parse(endpointsJson);
      const fromJson = normalizeEndpoints(parsed);
      if (fromJson.length > 0) return fromJson;
    } catch {
    // 落库时自己写的 JSON，坏了按 last_addr 兜底。
    }
  }
  const single = normalizeAddr(lastAddr);
  return single === null ? [] : [single];
}
