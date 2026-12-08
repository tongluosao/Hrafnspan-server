/**
 * 审计页的纯函数：筛选状态、URL/接口查询串、动作中文名、时间格式与 CSV 下载。
 * deviceId 已由服务端脱敏；未知动作原样展示。筛选以 hash query 为准，刷新与分享可复现。
 */
import { ApiError } from './api';

export interface AuditEvent {
  id: string;
  action: string;
  /** 服务端脱敏后的设备 id（前 8 位 + …）；与设备无关的动作是 null。 */
  deviceId: string | null;
  /** 事件的账号邮箱；普通账号只会看到自己的。 */
  email: string | null;
  ts: number;
}

export type AuditScope = 'all' | 'self';

export interface AuditResponse {
  ok: boolean;
  scope: AuditScope;
  events: AuditEvent[];
  page: number;
  pageSize: number;
  total: number;
  hasMore: boolean;
}

/** 控制台只提供这三档页大小；服务端放宽到 1..200，脚本可用更小的页。 */
export const AUDIT_PAGE_SIZES = [50, 100, 200] as const;
export const AUDIT_DEFAULT_PAGE_SIZE = 50;
export const AUDIT_MAX_PAGE_SIZE = 200;
export const AUDIT_MAX_ACTIONS = 20;
export const AUDIT_MAX_PAGE = 100_000;
export const AUDIT_MAX_EMAIL_LENGTH = 100;
/** 与后端 MAX_CSV_ROWS 对齐：提示文案与文档都用这个数。 */
export const AUDIT_MAX_CSV_ROWS = 10_000;

export type AuditRange = '1h' | '24h' | '7d' | 'custom';

const RANGE_SECONDS: Record<Exclude<AuditRange, 'custom'>, number> = {
  '1h': 3600,
  '24h': 86_400,
  '7d': 604_800,
};

export interface AuditView {
  /** 动作多选；空数组表示不限。 */
  actions: string[];
  /** 时间预设；null 表示不限，custom 时使用 from/to。 */
  range: AuditRange | null;
  /** 毫秒时间戳，含端点；仅 range=custom 或手工 URL 时使用。 */
  from: number | null;
  to: number | null;
  /** 邮箱子串；空串表示不限（服务端仅管理员接受）。 */
  email: string;
  page: number;
  pageSize: number;
}

export const DEFAULT_AUDIT_VIEW: AuditView = {
  actions: [],
  range: null,
  from: null,
  to: null,
  email: '',
  page: 1,
  pageSize: AUDIT_DEFAULT_PAGE_SIZE,
};

function clampPage(value: number): number {
  if (!Number.isInteger(value) || value < 1) return 1;
  return Math.min(value, AUDIT_MAX_PAGE);
}

function parsePageSize(raw: string | null): number {
  const value = Number(raw);
  return (AUDIT_PAGE_SIZES as readonly number[]).includes(value)
    ? value
    : AUDIT_DEFAULT_PAGE_SIZE;
}

function parseMillis(raw: string | null): number | null {
  if (raw === null || raw.trim() === '') return null;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return null;
  return Math.floor(value);
}

function parseRange(raw: string | null): AuditRange | null {
  return raw === '1h' || raw === '24h' || raw === '7d' || raw === 'custom' ? raw : null;
}

function parseActions(params: URLSearchParams): string[] {
  const actions: string[] = [];
  const seen = new Set<string>();
  for (const raw of params.getAll('action')) {
    for (const item of raw.split(',')) {
      const action = item.trim();
      if (action.length === 0 || seen.has(action)) continue;
      seen.add(action);
      actions.push(action);
      if (actions.length >= AUDIT_MAX_ACTIONS) return actions;
    }
  }
  return actions;
}

/** 解析 #/audit?...；非法值回落默认，手改 URL 最多是「筛选没生效」，不会把整页打白。 */
export function parseAuditView(hash: string): AuditView {
  const queryIndex = hash.indexOf('?');
  const params = new URLSearchParams(queryIndex >= 0 ? hash.slice(queryIndex + 1) : '');
  const range = parseRange(params.get('range'));
  let from = parseMillis(params.get('from'));
  let to = parseMillis(params.get('to'));
  // 起止写反时按区间处理（交换），前端不制造 400；服务端对直接调用仍会明确拒绝。
  if (from !== null && to !== null && from > to) [from, to] = [to, from];
  // custom 缺一端就等同于「没有时间条件」，避免页面显示「自定义」却查全量。
  const custom = range === 'custom' && from !== null && to !== null;

  return {
    actions: parseActions(params),
    range: custom ? 'custom' : range === 'custom' ? null : range,
    from: custom ? from : null,
    to: custom ? to : null,
    email: (params.get('email') ?? '').trim().slice(0, AUDIT_MAX_EMAIL_LENGTH),
    page: clampPage(Number(params.get('page'))),
    pageSize: parsePageSize(params.get('pageSize')),
  };
}

/** 反向序列化，顺序固定，方便对比两次请求/分享链接。 */
export function formatAuditView(view: AuditView): string {
  const params = new URLSearchParams();
  params.set('page', String(clampPage(view.page)));
  params.set('pageSize', String(parsePageSize(String(view.pageSize))));
  for (const action of view.actions) params.append('action', action);
  if (view.range !== null) params.set('range', view.range);
  if (view.range === 'custom' && view.from !== null && view.to !== null) {
    params.set('from', String(view.from));
    params.set('to', String(view.to));
  }
  const email = view.email.trim();
  if (email.length > 0) params.set('email', email.slice(0, AUDIT_MAX_EMAIL_LENGTH));
  return `#/audit?${params.toString()}`;
}

/** 预设区间在请求时按当前时间展开；自定义区间原样使用。 */
export function auditRangeBounds(
  view: Pick<AuditView, 'range' | 'from' | 'to'>,
  now: number,
): { from: number | null; to: number | null } {
  if (view.range === null) return { from: null, to: null };
  if (view.range === 'custom') return { from: view.from, to: view.to };
  const seconds = RANGE_SECONDS[view.range];
  return { from: now - seconds * 1000, to: now };
}

function applyFilters(params: URLSearchParams, view: AuditView, now: number): void {
  for (const action of view.actions) params.append('action', action);
  const bounds = auditRangeBounds(view, now);
  if (bounds.from !== null) params.set('from', String(bounds.from));
  if (bounds.to !== null) params.set('to', String(bounds.to));
  const email = view.email.trim();
  if (email.length > 0) params.set('email', email.slice(0, AUDIT_MAX_EMAIL_LENGTH));
}

/** 列表请求路径：分页 + 当前筛选，服务端返回 { events, total, scope }。 */
export function auditApiPath(view: AuditView, now: number = Date.now()): string {
  const params = new URLSearchParams();
  params.set('page', String(clampPage(view.page)));
  params.set('pageSize', String(parsePageSize(String(view.pageSize))));
  applyFilters(params, view, now);
  return `/api/audit?${params.toString()}`;
}

/** 导出走独立 GET：同一套筛选、不带分页（服务端一次最多 10000 行）。 */
export function auditCsvPath(view: AuditView, now: number = Date.now()): string {
  const params = new URLSearchParams();
  params.set('format', 'csv');
  applyFilters(params, view, now);
  return `/api/audit?${params.toString()}`;
}

/** 从 Content-Disposition 取文件名（filename="audit-YYYYMMDD-HHmmss.csv"），解析失败回落到 audit.csv。 */
export function csvFilenameFromDisposition(header: string | null): string {
  if (!header) return 'audit.csv';
  const encoded = /filename\*=UTF-8''([^;]+)/i.exec(header);
  if (encoded?.[1]) {
    try {
      return decodeURIComponent(encoded[1].trim());
    } catch {
      return 'audit.csv';
    }
  }
  const plain = /filename="?([^";]+)"?/i.exec(header);
  return plain?.[1]?.trim() || 'audit.csv';
}

/** 下载当前筛选的审计 CSV（最多 10000 行）。返回实际文件名，页面只负责提示。 */
export async function downloadAuditCsv(view: AuditView, now: number = Date.now()): Promise<string> {
  const response = await fetch(auditCsvPath(view, now), {
    method: 'GET',
    credentials: 'same-origin',
    headers: { accept: 'text/csv' },
  });
  if (!response.ok) {
    let code = 'internal_error';
    let serverMessage: string | undefined;
    let retryAfterSeconds: number | undefined;
    try {
      const payload = (await response.json()) as {
        error?: unknown;
        message?: unknown;
        retryAfterSeconds?: unknown;
      };
      if (typeof payload.error === 'string') code = payload.error;
      if (typeof payload.message === 'string') serverMessage = payload.message;
      if (typeof payload.retryAfterSeconds === 'number') retryAfterSeconds = payload.retryAfterSeconds;
    } catch {
    // 非 JSON 错误体按默认文案处理。
    }
    throw new ApiError(code, response.status, serverMessage, retryAfterSeconds);
  }

  const filename = csvFilenameFromDisposition(response.headers.get('content-disposition'));
  const blob = await response.blob();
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
  return filename;
}

const ACTION_LABELS: Record<string, string> = {
  register: '注册',
  login: '登录',
  login_totp: '登录（两步验证）',
  login_failed: '登录失败：密码错误',
  login_totp_failed: '登录失败：验证码错误',
  // 四类认证限流：运维管理台与审计页都把这几条当作关键动作。
  login_rate_limited: '限流：登录',
  register_rate_limited: '限流：注册',
  password_reset_rate_limited: '限流：重置密码',
  email_verification_rate_limited: '限流：重发验证邮件',
  logout: '退出登录',
  totp_enable_requested: '生成两步验证密钥',
  totp_enabled: '启用两步验证',
  totp_verify_failed: '两步验证校验失败',
  totp_disabled: '关闭两步验证',
  email_verification_requested: '发送验证邮件',
  email_verification_resent: '重发验证邮件',
  email_verified: '邮箱验证成功',
  totp_disable_failed: '关闭两步验证失败',
  recovery_failed: '恢复码登录失败',
  recovery_login: '恢复码登录',
  password_reset_requested: '申请重置密码',
  password_reset_done: '重置密码成功',
  device_added: '添加设备',
  device_renamed: '重命名设备',
  device_revoked: '吊销设备',
  device_kicked: '强制下线设备',
  session_kicked: '强制断开会话',
  register_bootstrap: '注册（首个账号，自动成为管理员）',
  register_invite: '注册（使用邀请码）',
  invite_created: '生成邀请码',
  invite_revoked: '撤销邀请码',
  maintenance_cleanup: '维护清理（审计保留期）',
  audit_export: '导出审计 CSV',
};

/** 动作下拉的选项：顺序与上表一致，未知动作不在里面（页面仍会原样展示）。 */
export const AUDIT_ACTION_OPTIONS: { value: string; label: string }[] = Object.entries(
  ACTION_LABELS,
).map(([value, label]) => ({ value, label }));

const FAILURE_ACTIONS = new Set([
  'login_failed',
  'login_totp_failed',
  'totp_verify_failed',
  'totp_disable_failed',
  'recovery_failed',
]);

export function auditActionLabel(action: string): string {
  return ACTION_LABELS[action] ?? action;
}

/** 失败类动作用红色，设备操作用金色，管理与导出用紫色，其余账号操作用蓝色。 */
export function auditActionTagColor(action: string): string {
  if (FAILURE_ACTIONS.has(action)) return 'error';
  if (action.startsWith('device_')) return 'gold';
  if (
    action.startsWith('invite_') ||
    action.startsWith('maintenance_') ||
    action.startsWith('audit_')
  ) {
    return 'purple';
  }
  return 'blue';
}

/** StatusChip 色板映射：审计页与运维管理台共用一份，避免两处色值漂移。 */
export function auditActionTone(
  action: string,
): 'default' | 'success' | 'warning' | 'danger' | 'accent' {
  const color = auditActionTagColor(action);
  if (color === 'error') return 'danger';
  if (color === 'gold') return 'warning';
  if (color === 'purple') return 'accent';
  return 'default';
}

/** 审计要精确到秒：同一分钟内的登录/失败顺序是排障时最常看的。 */
export function formatAuditTime(timestamp: number): string {
  if (typeof timestamp !== 'number' || !Number.isFinite(timestamp) || timestamp <= 0) return '—';
  const date = new Date(timestamp);
  const pad = (value: number): string => String(value).padStart(2, '0');
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  );
}
