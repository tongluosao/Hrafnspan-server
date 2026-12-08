/**
 * 保留期与维护清理（默认 90 天，AUDIT_RETENTION_DAYS 可配）。D1 只增不减迟早吃满免费档行数。
 * 只清已过期、无排障价值的行：audit、rendezvous_sessions(7d)、invite_codes(30d)、
 * rate_limits(7d)、email_verifications、presence_devices(24h)、presence_nonces(300s)。
 * 清理幂等；dryRun 只统计不删除。
 */
import type { Env } from '../env';

export const DAY_MS = 86_400_000;
export const DEFAULT_AUDIT_RETENTION_DAYS = 90;
export const MIN_AUDIT_RETENTION_DAYS = 1;
export const MAX_AUDIT_RETENTION_DAYS = 3650;
/** 会话索引只服务「最近发生了什么」，7 天足够，保留更久没有意义。 */
export const SESSION_INDEX_RETENTION_MS = 7 * DAY_MS;
/** 邀请码创建 30 天后连同「已用/未用」记录一起清掉。 */
export const INVITE_RETENTION_MS = 30 * DAY_MS;
/** 限流窗口最长 7 天（见 src/lib/ratelimit.ts），超过 7 天没更新的行早已失效。 */
export const RATE_LIMIT_RETENTION_MS = 7 * DAY_MS;
/** 邮箱验证 token TTL 24 小时（见 src/auth-do.ts），过期后再留 7 天足够排障。 */
export const EMAIL_VERIFICATION_RETENTION_MS = 7 * DAY_MS;
/** presence 上报行 24h 未更新即删；查询只认 180s 内的行，留 24h 作为 device_id 抢注缓冲。 */
export const PRESENCE_RETENTION_MS = DAY_MS;
/** 反重放窗口 300s（src/lib/presence.ts 的 PRESENCE_NONCE_TTL_MS），再留 5 分钟足够排障。 */
export const PRESENCE_NONCE_RETENTION_MS = 10 * 60 * 1000;

/** 非法/越界/缺省一律回落到 90 天：坏配置不该让清理变成「删全表」或「永不清理」。 */
export function auditRetentionDays(env: Env): number {
  const raw = typeof env.AUDIT_RETENTION_DAYS === 'string' ? env.AUDIT_RETENTION_DAYS.trim() : '';
  const value = Number(raw);
  if (!Number.isInteger(value) || value < MIN_AUDIT_RETENTION_DAYS || value > MAX_AUDIT_RETENTION_DAYS) {
    return DEFAULT_AUDIT_RETENTION_DAYS;
  }
  return value;
}

export interface CleanupCounts {
  audit: number;
  sessions: number;
  invites: number;
  rateLimits: number;
  emailVerifications: number;
  presenceDevices: number;
  presenceNonces: number;
}

export interface CleanupResult {
  retentionDays: number;
  /** 审计保留期的截止时间：ts 早于它就会被删。 */
  cutoff: number;
  now: number;
  dryRun: boolean;
  deleted: CleanupCounts;
}

export interface CleanupOptions {
  now?: number;
  dryRun?: boolean;
}

export async function cleanupMaintenance(
  env: Env,
  options: CleanupOptions = {},
): Promise<CleanupResult> {
  const now = options.now ?? Date.now();
  const dryRun = options.dryRun === true;
  const retentionDays = auditRetentionDays(env);
  const cutoff = now - retentionDays * DAY_MS;

  const deleted: CleanupCounts = {
    audit: await prune(env, 'audit', 'ts < ?', cutoff, dryRun),
    sessions: await prune(env, 'rendezvous_sessions', 'created_at < ?', now - SESSION_INDEX_RETENTION_MS, dryRun),
    invites: await prune(env, 'invite_codes', 'created_at < ?', now - INVITE_RETENTION_MS, dryRun),
    rateLimits: await prune(env, 'rate_limits', 'window_start < ?', now - RATE_LIMIT_RETENTION_MS, dryRun),
    emailVerifications: await prune(
      env,
      'email_verifications',
      'expires_at < ?',
      now - EMAIL_VERIFICATION_RETENTION_MS,
      dryRun,
    ),
    presenceDevices: await prune(env, 'presence_devices', 'updated_at < ?', now - PRESENCE_RETENTION_MS, dryRun),
    presenceNonces: await prune(env, 'presence_nonces', 'seen_at < ?', now - PRESENCE_NONCE_RETENTION_MS, dryRun),
  };
  return { retentionDays, cutoff, now, dryRun, deleted };
}

/** 表名与条件都是本文件里的字面量，可拼进 SQL；值一律 bind。 */
async function prune(env: Env, table: string, condition: string, value: number, dryRun: boolean): Promise<number> {
  if (dryRun) {
    const row = await env.DB.prepare('SELECT COUNT(*) AS n FROM ' + table + ' WHERE ' + condition)
      .bind(value)
      .first<{ n: number }>();
    return typeof row?.n === 'number' ? row.n : 0;
  }
  const result = await env.DB.prepare('DELETE FROM ' + table + ' WHERE ' + condition).bind(value).run();
  return result.meta.changes ?? 0;
}
