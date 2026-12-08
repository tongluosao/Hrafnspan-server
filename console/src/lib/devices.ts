/**
 * 设备视图的纯函数部分：在线状态映射与最后在线时间的相对描述。
 * online 由服务端按「有 WS 且 90 秒内有消息」算出；lastSeen 是最近连上时间，不能用它覆盖 online。
 */
export interface DeviceView {
  id: string;
  name: string;
  pubkey: string;
  createdAt: number;
  lastSeen: number | null;
  online: boolean;
  /** 最近一次上报的首条可拨地址；从未上报为 null。 */
  addr: string | null;
  /** 规范化后的全部可拨地址（0..8 条，首条最可能可拨）。 */
  endpoints: string[];
  /** addr 的兼容别名（老服务端/老客户端键名）。 */
  last_addr: string | null;
  /** 最近一次地址上报时间；从未上报为 null。 */
  addrUpdatedAt: number | null;
}

export interface DeviceAddressSummary {
  /** 首地址；没有地址为 null。 */
  primary: string | null;
  /** 去空后的全部地址；primary 不在其中时会补到首位。 */
  endpoints: string[];
  /** 除首地址外的地址数。 */
  extraCount: number;
  /** 是否从未上报（决定展示「未上报」空态）。 */
  empty: boolean;
  updatedAt: number | null;
}

/** Display the host separately; the complete endpoint remains available for connecting/copying. */
export function endpointHost(endpoint: string): string {
  const text = endpoint.trim().replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
  const bracket = /^\[([^\]]+)\](?::\d+)?$/.exec(text);
  if (bracket) return bracket[1];
  const ipv4OrName = /^([^:]+):\d+$/.exec(text);
  return ipv4OrName ? ipv4OrName[1] : text;
}

/**
 * 把服务端字段收敛成展示模型：老服务端没有这些字段时按「未上报」处理，
 * 不让页面因为 undefined 报错；addr 与 endpoints 不一致时以 addr 为首。
 */
export function deviceAddressSummary(device: {
  addr?: unknown;
  endpoints?: unknown;
  addrUpdatedAt?: unknown;
}): DeviceAddressSummary {
  const rawEndpoints = Array.isArray(device.endpoints) ? device.endpoints : [];
  const endpoints = rawEndpoints.filter(
    (value): value is string => typeof value === 'string' && value.length > 0,
  );
  const addr = typeof device.addr === 'string' && device.addr.length > 0 ? device.addr : null;
  const primary = addr ?? endpoints[0] ?? null;
  const list = primary !== null && !endpoints.includes(primary) ? [primary, ...endpoints] : endpoints;
  const updatedAt =
    typeof device.addrUpdatedAt === 'number' && Number.isFinite(device.addrUpdatedAt)
      ? device.addrUpdatedAt
      : null;
  return {
    primary,
    endpoints: list,
    extraCount: Math.max(0, list.length - 1),
    empty: primary === null,
    updatedAt,
  };
}

/** 地址更新时间用相对值；null/非法值给空态文案，超过 7 天回到绝对时间。 */
export function formatAddressUpdate(
  updatedAt: number | null | undefined,
  now: number = Date.now(),
): string {
  if (typeof updatedAt !== 'number' || !Number.isFinite(updatedAt) || updatedAt <= 0) {
    return '未上报';
  }
  const diff = now - updatedAt;
  if (diff < 0) return '刚刚更新';
  const seconds = Math.floor(diff / 1000);
  if (seconds < 60) return '刚刚更新';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} 分钟前更新`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前更新`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days} 天前更新`;
  return `${formatAbsolute(updatedAt)} 更新`;
}

export type DeviceStatusKey = 'online' | 'offline';

export interface DeviceStatus {
  key: DeviceStatusKey;
  text: string;
  /** 状态色板名（页面映射到 StatusChip 的 tone）。 */
  tag: 'success' | 'default';
}

const ONLINE_STATUS: DeviceStatus = { key: 'online', text: '在线', tag: 'success' };
const OFFLINE_STATUS: DeviceStatus = { key: 'offline', text: '离线', tag: 'default' };

/** online 只认服务端的布尔值；缺失/异常一律按离线处理，避免误报「在线」。 */
export function deviceStatus(device: { online?: unknown } | null | undefined): DeviceStatus {
  return device?.online === true ? ONLINE_STATUS : OFFLINE_STATUS;
}

/** 相对时间：刚刚 / N 分钟前 / N 小时前 / N 天前，超过 7 天给绝对时间。 */
export function formatLastSeen(lastSeen: number | null | undefined, now: number = Date.now()): string {
  if (typeof lastSeen !== 'number' || !Number.isFinite(lastSeen) || lastSeen <= 0) return '从未在线';
  const diff = now - lastSeen;
  if (diff < 0) return '刚刚';
  const seconds = Math.floor(diff / 1000);
  if (seconds < 60) return '刚刚';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days} 天前`;
  return formatAbsolute(lastSeen);
}

export function formatAbsolute(timestamp: number): string {
  const date = new Date(timestamp);
  const pad = (value: number): string => String(value).padStart(2, '0');
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}`
  );
}

/** 列表里只展示 id 前 8 位，完整值放到 Tooltip/copy。 */
export function shortId(id: string): string {
  return id.length > 8 ? id.slice(0, 8) : id;
}
