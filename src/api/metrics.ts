/**
 * GET /api/admin/metrics：最近 24 小时运行指标（仅管理员，只读）。
 * 只取自现有表：audit 的登录/注册/验证/429 动作、devices.last_seen（90s 口径）、
 * audit 的 backup_completed 作为最后成功备份时间。
 * 口径边界：429 只统计会写审计的认证路径限流，DeviceDO 建会话限流不在内。
 */
import { PRESENCE_TTL_MS } from '../device-do';
import type { Env } from '../env';
import { isAdmin } from '../lib/admin';
import { BACKUP_COMPLETED_ACTION } from '../lib/backup';
import { errorJson, json } from '../lib/http';
import type { AuthContext } from './session-auth';

export const METRICS_WINDOW_MS = 24 * 60 * 60 * 1000;

/** 与 AuthDO 写入的动作名保持一致；改动作名必须同步这里，否则指标会静默变 0。 */
const LOGIN_SUCCESS_ACTIONS = ['login', 'login_totp'];
const LOGIN_FAILED_ACTIONS = ['login_failed', 'login_totp_failed'];
const RATE_LIMITED_ACTIONS = [
  'login_rate_limited',
  'register_rate_limited',
  'password_reset_rate_limited',
  'email_verification_rate_limited',
];
const REGISTRATION_ACTIONS = ['register', 'register_invite', 'register_bootstrap'];
const EMAIL_VERIFIED_ACTIONS = ['email_verified'];

const AUDIT_ACTIONS = [
  ...LOGIN_SUCCESS_ACTIONS,
  ...LOGIN_FAILED_ACTIONS,
  ...RATE_LIMITED_ACTIONS,
  ...REGISTRATION_ACTIONS,
  ...EMAIL_VERIFIED_ACTIONS,
];

export interface MetricsSnapshot {
  ok: true;
  generatedAt: number;
  window: { from: number; to: number; hours: number };
  login: { success: number; failed: number; failureRate: number | null };
  /** 认证路径 429 次数（审计口径，见文件头）。 */
  rateLimited: number;
  registrations: number;
  emailVerified: number;
  devices: { online: number; total: number; presenceTtlSeconds: number };
  backup: {
    /** 是否配置了 BACKUP_BUCKET 绑定（false = 备份永远跳过）。 */
    configured: boolean;
    lastSuccessAt: number | null;
    lastSuccessAgeSeconds: number | null;
  };
}

export async function handleMetrics(
  request: Request,
  env: Env,
  auth: AuthContext,
): Promise<Response> {
  if (request.method !== 'GET') return errorJson(405, 'method_not_allowed');
  if (!(await isAdmin(env, auth.userId))) return errorJson(403, 'admin_required');

  try {
    const snapshot = await collectMetrics(env);
    // 只读管理接口也不该被缓存：指标是实时快照。
    return json(snapshot);
  } catch (error) {
    console.error(JSON.stringify({ evt: 'metrics.failed', error: String(error) }));
    return errorJson(500, 'internal_error');
  }
}

/** 采样函数：测试与 HTTP 共用，时间可注入。 */
export async function collectMetrics(env: Env, now: number = Date.now()): Promise<MetricsSnapshot> {
  const from = now - METRICS_WINDOW_MS;
  const placeholders = AUDIT_ACTIONS.map(() => '?').join(', ');

  const [countRows, deviceRow, backupRow] = await Promise.all([
    env.DB.prepare(
      `SELECT action, COUNT(*) AS n FROM audit
         WHERE ts >= ? AND action IN (${placeholders})
         GROUP BY action`,
    )
      .bind(from, ...AUDIT_ACTIONS)
      .all<{ action: string; n: number }>(),
    env.DB.prepare(
      `SELECT COUNT(*) AS total,
              COALESCE(SUM(CASE WHEN last_seen IS NOT NULL AND last_seen >= ? THEN 1 ELSE 0 END), 0) AS online
         FROM devices WHERE revoked_at IS NULL`,
    )
      .bind(now - PRESENCE_TTL_MS)
      .first<{ total: number; online: number }>(),
    env.DB.prepare('SELECT MAX(ts) AS ts FROM audit WHERE action = ?')
      .bind(BACKUP_COMPLETED_ACTION)
      .first<{ ts: number | null }>(),
  ]);

  const byAction = new Map<string, number>();
  for (const row of countRows.results ?? []) {
    byAction.set(row.action, Number(row.n ?? 0));
  }
  const sum = (actions: string[]): number =>
    actions.reduce((total, action) => total + (byAction.get(action) ?? 0), 0);

  const success = sum(LOGIN_SUCCESS_ACTIONS);
  const failed = sum(LOGIN_FAILED_ACTIONS);
  const loginSample = success + failed;
  const lastSuccessAt = typeof backupRow?.ts === 'number' ? backupRow.ts : null;

  return {
    ok: true,
    generatedAt: now,
    window: { from, to: now, hours: METRICS_WINDOW_MS / 3_600_000 },
    login: {
      success,
      failed,
      // 样本为 0 时给 null 而不是 0：0% 失败率和「没有登录」在告警判断里不是一回事。
      failureRate: loginSample > 0 ? Math.round((failed / loginSample) * 10_000) / 10_000 : null,
    },
    rateLimited: sum(RATE_LIMITED_ACTIONS),
    registrations: sum(REGISTRATION_ACTIONS),
    emailVerified: sum(EMAIL_VERIFIED_ACTIONS),
    devices: {
      online: Number(deviceRow?.online ?? 0),
      total: Number(deviceRow?.total ?? 0),
      presenceTtlSeconds: PRESENCE_TTL_MS / 1000,
    },
    backup: {
      configured: Boolean(env.BACKUP_BUCKET),
      lastSuccessAt,
      lastSuccessAgeSeconds:
        lastSuccessAt === null ? null : Math.max(0, Math.floor((now - lastSuccessAt) / 1000)),
    },
  };
}
