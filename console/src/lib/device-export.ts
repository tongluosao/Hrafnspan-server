/**
 * 设备清单的导出与比对（纯逻辑）：数据来自 GET /api/account/devices（只给指纹、无拨号地址、默认含已吊销）。
 * 导出按 pageSize=200 逐页拉全量，最多 100 页（2 万条）；比对只读，不写库。
 */
import { api } from './api';
import { csvDocument, parseCsv } from './csv';
import { formatAbsolute } from './devices';

/** 单页上限与服务端一致（1..200，超过夹紧到 200）。 */
export const DEVICE_PAGE_SIZE = 200;
/** 逐页拉全量的页数上限：200 × 100 = 2 万条。 */
export const DEVICE_MAX_PAGES = 100;
export const DEVICE_MAX_ROWS = DEVICE_PAGE_SIZE * DEVICE_MAX_PAGES;
/** 服务端对 email 过滤的长度上限，超过会 400 invalid_email_filter。 */
export const DEVICE_EMAIL_MAX_LENGTH = 100;
/** 服务端指纹格式：sha256: + 64 位小写 hex。 */
export const DEVICE_FINGERPRINT_PATTERN = /^sha256:[0-9a-f]{64}$/;

export type AccountScope = 'self' | 'all';

export interface AccountDevice {
  id: string;
  name: string;
  pubkeyFingerprint: string;
  createdAt: number;
  lastSeen: number | null;
  online: boolean;
  revoked: boolean;
  revokedAt: number | null;
  email: string | null;
}

export interface AccountDevicesPage {
  ok: boolean;
  scope: AccountScope;
  devices: AccountDevice[];
  page: number;
  pageSize: number;
  total: number;
  hasMore: boolean;
}

export interface DeviceListFilter {
  /** 是否包含已吊销设备（服务端默认 true）。 */
  includeRevoked: boolean;
  /** 邮箱子串，仅管理员且 scope="all" 时传；空串/undefined 表示不过滤。 */
  email?: string;
}

export interface FetchAllResult {
  devices: AccountDevice[];
  scope: AccountScope;
  pages: number;
  /** 达到 100 页上限且服务端还有下一页：结果可能不完整。 */
  truncated: boolean;
}

export type AccountDevicesLoader = (path: string) => Promise<AccountDevicesPage>;

function clampPage(page: number): number {
  if (!Number.isFinite(page)) return 1;
  return Math.min(100_000, Math.max(1, Math.trunc(page)));
}

function clampPageSize(pageSize: number): number {
  if (!Number.isFinite(pageSize)) return DEVICE_PAGE_SIZE;
  return Math.min(DEVICE_PAGE_SIZE, Math.max(1, Math.trunc(pageSize)));
}

/** 列表请求路径：分页 + 当前筛选。email 先 trim 再截断到 100 字符。 */
export function accountDevicesPath(
  filter: DeviceListFilter,
  page: number,
  pageSize: number = DEVICE_PAGE_SIZE,
): string {
  const params = new URLSearchParams();
  params.set('page', String(clampPage(page)));
  params.set('pageSize', String(clampPageSize(pageSize)));
  params.set('includeRevoked', filter.includeRevoked ? '1' : '0');
  const email = (filter.email ?? '').trim().slice(0, DEVICE_EMAIL_MAX_LENGTH);
  if (email.length > 0) params.set('email', email);
  return `/api/account/devices?${params.toString()}`;
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** 服务端字段收敛：缺字段/类型不对时不抛错，导出时按空值处理。 */
export function normalizeAccountDevice(raw: AccountDevice): AccountDevice {
  return {
    id: asString(raw.id),
    name: asString(raw.name),
    pubkeyFingerprint: asString(raw.pubkeyFingerprint),
    createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : 0,
    lastSeen: typeof raw.lastSeen === 'number' ? raw.lastSeen : null,
    online: raw.online === true,
    revoked: raw.revoked === true,
    revokedAt: typeof raw.revokedAt === 'number' ? raw.revokedAt : null,
    email: typeof raw.email === 'string' ? raw.email : null,
  };
}

/** 按筛选逐页拉到 hasMore=false；同 id 只保留首次出现，达到页数上限立即停并标记 truncated。 */
export async function fetchAllAccountDevices(
  filter: DeviceListFilter,
  load: AccountDevicesLoader = (path) => api<AccountDevicesPage>(path),
): Promise<FetchAllResult> {
  const seen = new Set<string>();
  const devices: AccountDevice[] = [];
  let scope: AccountScope = 'self';
  let pages = 0;
  let truncated = false;

  for (let page = 1; page <= DEVICE_MAX_PAGES; page += 1) {
    const data = await load(accountDevicesPath(filter, page));
    pages = page;
    if (data.scope === 'all') scope = 'all';
    const items = Array.isArray(data.devices) ? data.devices : [];
    for (const item of items) {
      const device = normalizeAccountDevice(item);
      const key = device.id || `${device.name}|${device.pubkeyFingerprint}`;
      if (seen.has(key)) continue;
      seen.add(key);
      devices.push(device);
    }
    if (!data.hasMore) return { devices, scope, pages, truncated: false };
    if (page === DEVICE_MAX_PAGES) truncated = true;
  }

  return { devices, scope, pages, truncated };
}

/** 状态列：已吊销优先于在线/离线（已吊销设备 online 恒为 false）。 */
export function deviceStateLabel(device: Pick<AccountDevice, 'revoked' | 'online'>): string {
  if (device.revoked) return '已吊销';
  return device.online ? '在线' : '离线';
}

/** 导出表头；所有者邮箱只在管理员视角（scope=all）出现。 */
export function deviceCsvHeader(scope: AccountScope): string[] {
  const header = ['名称', '指纹', '状态', '最后在线', '创建时间'];
  if (scope === 'all') header.push('所有者邮箱');
  return header;
}

/** 表格数据（含表头），列序固定，方便人眼比对与再次导入。 */
export function deviceCsvRows(devices: readonly AccountDevice[], scope: AccountScope): string[][] {
  const rows: string[][] = [deviceCsvHeader(scope)];
  for (const device of devices) {
    const row = [
      device.name,
      device.pubkeyFingerprint,
      deviceStateLabel(device),
      typeof device.lastSeen === 'number' && device.lastSeen > 0
        ? formatAbsolute(device.lastSeen)
        : '从未在线',
      device.createdAt > 0 ? formatAbsolute(device.createdAt) : '',
    ];
    if (scope === 'all') row.push(device.email ?? '');
    rows.push(row);
  }
  return rows;
}

/** UTF-8 + BOM 的 CSV 文本（Excel 直接打开中文不乱码）。 */
export function buildDeviceCsv(devices: readonly AccountDevice[], scope: AccountScope): string {
  return csvDocument(deviceCsvRows(devices, scope));
}

/** devices-YYYYMMDD-HHmm.csv，用本地时间（与页面其他时间展示一致）。 */
export function deviceCsvFilename(now: Date = new Date()): string {
  const pad = (value: number): string => String(value).padStart(2, '0');
  return (
    `devices-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
    `-${pad(now.getHours())}${pad(now.getMinutes())}.csv`
  );
}

function triggerDownload(text: string, filename: string): void {
  const blob = new Blob([text], { type: 'text/csv;charset=utf-8' });
  const objectUrl = URL.createObjectURL(blob);
  try {
    const link = document.createElement('a');
    link.href = objectUrl;
    link.download = filename;
    link.rel = 'noopener';
    document.body.appendChild(link);
    link.click();
    link.remove();
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

export interface DeviceExportSummary {
  filename: string;
  count: number;
  scope: AccountScope;
  pages: number;
  truncated: boolean;
}

/** 拉全量并触发浏览器下载；返回文件名与条数，供页面提示。 */
export async function downloadDeviceCsv(
  filter: DeviceListFilter,
  now: Date = new Date(),
  load?: AccountDevicesLoader,
): Promise<DeviceExportSummary> {
  const result = await fetchAllAccountDevices(filter, load);
  const filename = deviceCsvFilename(now);
  triggerDownload(buildDeviceCsv(result.devices, result.scope), filename);
  return {
    filename,
    count: result.devices.length,
    scope: result.scope,
    pages: result.pages,
    truncated: result.truncated,
  };
}

export type DeviceMatchMode = 'fingerprint' | 'name';

export interface DeviceListEntry {
  /** 归一化后的比对键：小写 sha256:... 或 trim 过的名称。 */
  key: string;
  /** 清单里的原始名称（指纹模式下可能为 null）。 */
  name: string | null;
}

export interface ParsedDeviceList {
  mode: DeviceMatchMode;
  entries: DeviceListEntry[];
  /** 清单里重复出现的条目数（已去重）。 */
  duplicates: number;
  /** 没有可用名称/指纹、无法参与比对的行数。 */
  skipped: number;
  /** 数据行数（不含表头与空行）。 */
  rows: number;
}

export interface DeviceCompareResult {
  mode: DeviceMatchMode;
  /** 清单里有效且去重后的条目数。 */
  listCount: number;
  serverCount: number;
  /** 双方都有的设备数（按服务端设备计数）。 */
  matchedCount: number;
  /** 清单有、服务端没有。 */
  missing: DeviceListEntry[];
  /** 服务端有、清单没有。 */
  extra: AccountDevice[];
  duplicates: number;
  skipped: number;
}

/** 接受 sha256:<64hex> 或裸 64 位 hex，统一成小写 sha256:<hex>；其他返回 null。 */
export function normalizeFingerprint(value: string): string | null {
  const hex = value.trim().replace(/^sha256:/i, '');
  const normalized = `sha256:${hex.toLowerCase()}`;
  return DEVICE_FINGERPRINT_PATTERN.test(normalized) ? normalized : null;
}

/** 名称按「去除首尾空白」精确匹配：账号内允许重名，不做大小写折叠以免误判。 */
export function normalizeDeviceName(value: string): string {
  return value.trim();
}

/** 指纹过长，列表里只展示头尾，完整值仍可从导出文件拿到。 */
export function shortFingerprint(fingerprint: string): string {
  const value = fingerprint.trim();
  if (value.length <= 24) return value;
  return `${value.slice(0, 17)}…${value.slice(-6)}`;
}

function normalizeHeaderCell(cell: string): string {
  return cell.trim().toLowerCase().replace(/[\s_-]/g, '');
}

function isFingerprintHeader(cell: string): boolean {
  return cell.includes('指纹') || cell.includes('fingerprint') || cell === 'pubkey' || cell === '公钥';
}

function isNameHeader(cell: string): boolean {
  return (
    cell === '名称' ||
    cell === '设备' ||
    cell === '设备名' ||
    cell === '设备名称' ||
    cell === 'name' ||
    cell === 'devicename' ||
    cell === 'device'
  );
}

function pickCell(row: readonly string[], index: number): string {
  if (index < 0 || index >= row.length) return '';
  return row[index] ?? '';
}

function findFingerprintCell(row: readonly string[]): string | null {
  for (const cell of row) {
    const fingerprint = normalizeFingerprint(cell);
    if (fingerprint) return fingerprint;
  }
  return null;
}

function collectEntries(
  mode: DeviceMatchMode,
  pairs: readonly DeviceListEntry[],
  duplicates: number,
  skipped: number,
  rows: number,
): ParsedDeviceList {
  const seen = new Set<string>();
  const entries: DeviceListEntry[] = [];
  let duplicateCount = duplicates;
  for (const pair of pairs) {
    if (seen.has(pair.key)) {
      duplicateCount += 1;
      continue;
    }
    seen.add(pair.key);
    entries.push(pair);
  }
  return { mode, entries, duplicates: duplicateCount, skipped, rows };
}

/** 解析清单 CSV：识别「名称」「指纹」列（中英文表头都认），无表头时按内容猜。 */
export function parseDeviceListCsv(text: string): ParsedDeviceList {
  const rows = parseCsv(text).filter((row) => row.some((cell) => cell.trim() !== ''));
  if (rows.length === 0) return { mode: 'name', entries: [], duplicates: 0, skipped: 0, rows: 0 };

  const header = rows[0].map(normalizeHeaderCell);
  const nameIndex = header.findIndex(isNameHeader);
  const fingerprintIndex = header.findIndex(isFingerprintHeader);
  const hasHeader = nameIndex >= 0 || fingerprintIndex >= 0;
  const dataRows = hasHeader ? rows.slice(1) : rows;
  // 有表头时只认明确的名称列；无表头时按第一列当名称。
  const nameColumn = hasHeader ? nameIndex : 0;

  const fingerprintEntries: DeviceListEntry[] = [];
  const nameEntries: DeviceListEntry[] = [];
  let skipped = 0;

  for (const row of dataRows) {
    const name = pickCell(row, nameColumn).trim();
    const explicitFingerprint = normalizeFingerprint(pickCell(row, fingerprintIndex));
    const fingerprint = explicitFingerprint ?? (hasHeader ? null : findFingerprintCell(row));
    const displayName = name.length > 0 && fingerprint !== normalizeFingerprint(name) ? name : null;

    if (fingerprint) {
      fingerprintEntries.push({ key: fingerprint, name: displayName });
    } else if (name.length > 0) {
      nameEntries.push({ key: normalizeDeviceName(name), name });
    } else {
      skipped += 1;
    }
  }

  if (fingerprintEntries.length > 0) {
    // 只有名称的行在指纹模式下无法精确定位，按「跳过」如实计数。
    return collectEntries('fingerprint', fingerprintEntries, 0, skipped + nameEntries.length, dataRows.length);
  }
  return collectEntries('name', nameEntries, 0, skipped, dataRows.length);
}

function deviceKey(device: AccountDevice, mode: DeviceMatchMode): string {
  if (mode === 'fingerprint') return normalizeFingerprint(device.pubkeyFingerprint) ?? '';
  return normalizeDeviceName(device.name);
}

/** 与服务端列表比对：只算差集，不产生任何写操作。 */
export function compareDeviceLists(
  list: ParsedDeviceList,
  devices: readonly AccountDevice[],
): DeviceCompareResult {
  const wanted = new Set(list.entries.map((entry) => entry.key));
  const serverKeys = new Set<string>();
  const extra: AccountDevice[] = [];
  let matchedCount = 0;

  for (const device of devices) {
    const key = deviceKey(device, list.mode);
    if (key.length > 0) serverKeys.add(key);
    if (key.length > 0 && wanted.has(key)) matchedCount += 1;
    else extra.push(device);
  }

  const missing = list.entries.filter((entry) => !serverKeys.has(entry.key));
  return {
    mode: list.mode,
    listCount: list.entries.length,
    serverCount: devices.length,
    matchedCount,
    missing,
    extra,
    duplicates: list.duplicates,
    skipped: list.skipped,
  };
}
