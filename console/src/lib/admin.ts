/** 运维概览的数据层：读取运行指标，并兼容未提供指标接口的服务端。 */
import { ApiError, describeError, api } from './api';

/** 指标接口路径：单独抽出来，测试与页面用同一个常量。 */
export const ADMIN_METRICS_PATH = '/api/admin/metrics';

/** 管理台自动刷新间隔（毫秒）。页面离开时必须清掉定时器。 */
export const ADMIN_REFRESH_MS = 15_000;

export { isAdminRole } from './roles';

/** 账号设备总数（含已吊销）：pageSize=1 只为了拿 total，不渲染列表。 */
export async function fetchAccountDeviceTotal(signal?: AbortSignal): Promise<number> {
  const data = await api<Record<string, unknown>>(
    '/api/account/devices?page=1&pageSize=1&includeRevoked=true',
    { signal },
  );
  const total = data.total;
  return typeof total === 'number' && Number.isFinite(total) && total >= 0 ? total : 0;
}

export interface AdminMetrics {
  /** 统计窗口文案：后端给 window.hours 时是「最近 24 小时」，否则原样/缺省 '24h'。 */
  windowLabel: string;
  loginSuccess: number | null;
  loginFailed: number | null;
  rateLimited: number | null;
  registrations: number | null;
  /** 24h 内完成邮箱验证的账号数（后端 emailVerified）。 */
  emailVerified: number | null;
  devicesOnline: number | null;
  /** 账号总数：后端目前没有这个字段，留 null（页面显示「—」）。 */
  accounts: number | null;
  /** 设备总数（指标口径，与 devicesOnline 同一来源）。 */
  devices: number | null;
  /** 备份是否配置；后端没给就是 null（不猜成「未配置」）。 */
  backupConfigured: boolean | null;
  backupLastSuccessAt: number | null;
  backupAgeSeconds: number | null;
  /** 服务端生成指标的时间（毫秒）；没给就是 null。 */
  generatedAt: number | null;
}

export type AdminMetricsResult =
  | { available: true; metrics: AdminMetrics }
  | {
      available: false;
      reason: 'not_implemented' | 'unauthorized' | 'error';
      message?: string;
    };

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** 取第一个合法计数：数字或数字字符串，负数/NaN/空串跳过，不做四舍五入以外的假设。 */
function toCount(...values: unknown[]): number | null {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return Math.round(value);
    if (typeof value === 'string' && value.trim() !== '') {
      const parsed = Number(value);
      if (Number.isFinite(parsed) && parsed >= 0) return Math.round(parsed);
    }
  }
  return null;
}

function toMillis(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return null;
}

/** 把指标响应收敛成展示模型：结构无法识别返回 null；字段缺失给 null，页面显示「—」而不是假 0。 */
export function parseAdminMetrics(payload: unknown): AdminMetrics | null {
  const root = asRecord(payload);
  if (Object.keys(root).length === 0) return null;

  const logins = asRecord(root.logins);
  const login = asRecord(root.login);
  const devices = asRecord(root.devices);
  const accounts = asRecord(root.accounts);
  const backup = asRecord(root.backup);
  const rateLimit = asRecord(root.rateLimit ?? root.rate_limit);
  const windowObject = asRecord(root.window);
  const windowHours = toCount(windowObject.hours);

  const windowValue = root.window ?? root.range ?? root.period;
  const configured = backup.configured ?? root.backupConfigured;
  return {
    // 后端的 window 是对象（{from,to,hours}）；能读出 hours 就换成更直观的中文窗口。
    windowLabel:
      windowHours !== null
        ? `最近 ${windowHours} 小时`
        : typeof windowValue === 'string' && windowValue.trim() !== ''
          ? windowValue.trim()
          : '24h',
    loginSuccess: toCount(logins.success, logins.ok, login.success, root.loginSuccess, root.login_success, root.loginsOk),
    loginFailed: toCount(logins.failed, logins.failure, login.failed, root.loginFailed, root.login_failed),
    rateLimited: toCount(
      root.rateLimited,
      root.rate_limited,
      root.rateLimitHits,
      root.rate_limit_hits,
      root.tooManyRequests,
      root.count429,
      rateLimit.blocked,
      rateLimit.hits,
    ),
    registrations: toCount(root.registrations, root.registered, root.signups, root.register),
    emailVerified: toCount(root.emailVerified, root.email_verified, root.verifiedEmails),
    devicesOnline: toCount(root.devicesOnline, root.devices_online, devices.online, devices.active),
    accounts: toCount(root.accounts, root.users, root.accountCount, accounts.total),
    devices: toCount(root.devicesTotal, root.devices_total, root.deviceCount, devices.total),
    backupConfigured: typeof configured === 'boolean' ? configured : null,
    backupLastSuccessAt: toMillis(backup.lastSuccessAt ?? root.backupLastSuccessAt),
    backupAgeSeconds: toCount(backup.lastSuccessAgeSeconds, root.backupAgeSeconds),
    generatedAt: toMillis(root.generatedAt ?? root.generated_at ?? root.now ?? root.ts),
  };
}

/** 读取指标接口：任何失败都收敛成 available:false；组件卸载导致的 AbortError 继续向上抛。 */
export async function fetchAdminMetrics(signal?: AbortSignal): Promise<AdminMetricsResult> {
  let payload: unknown;
  try {
    payload = await api<unknown>(ADMIN_METRICS_PATH, { signal });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    if (error instanceof ApiError) {
      if (
        error.status === 404 ||
        error.status === 501 ||
        error.code === 'not_found' ||
        error.code === 'not_implemented'
      ) {
        return { available: false, reason: 'not_implemented' };
      }
      if (error.status === 401 || error.status === 403) {
        return { available: false, reason: 'unauthorized', message: describeError(error) };
      }
      return { available: false, reason: 'error', message: describeError(error) };
    }
    return { available: false, reason: 'error', message: '指标接口请求失败' };
  }

  const metrics = parseAdminMetrics(payload);
  if (!metrics) {
    return { available: false, reason: 'error', message: '指标接口返回了无法解析的响应' };
  }
  return { available: true, metrics };
}

export interface MetricsNotice {
  tone: 'default' | 'accent' | 'success' | 'warning' | 'danger';
  title: string;
  detail: string;
}

/** 指标不可用时的降级文案；可用（或还没请求）返回 null，页面直接渲染指标。 */
export function metricsNotice(result: AdminMetricsResult | null): MetricsNotice | null {
  if (result === null || result.available) return null;
  if (result.reason === 'not_implemented') {
    return {
      tone: 'default',
      title: '后端尚未提供指标接口',
      detail: '可在设备页查看在线状态。',
    };
  }
  if (result.reason === 'unauthorized') {
    return {
      tone: 'warning',
      title: '当前账号无权读取指标',
      detail: '如权限刚调整，请重新登录。',
    };
  }
  return {
    tone: 'warning',
    title: '指标接口暂时不可用',
    detail: result.message ?? '请刷新重试。',
  };
}
