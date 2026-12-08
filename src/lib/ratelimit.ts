/**
 * 认证路径的固定窗口限流（D1 实现，Worker / DO 通用）。
 * 每次请求先原子自增再判定（单条 UPSERT ... RETURNING），并发不会多放行。
 * 固定窗口只在边界多放行 max 次，换来每请求一次写入、无后台任务。
 * key 只含 sha256(邮箱)/sha256(IP)；阈值可被 env 覆盖，非法值回落默认。
 */
import type { Env } from '../env';
import { sha256Hex } from './crypto';

/** 登录：同一 (邮箱, IP) 15 分钟内最多 10 次尝试（成功登录会清零）。 */
export const LOGIN_MAX_PER_WINDOW = 10;
export const LOGIN_WINDOW_MS = 15 * 60 * 1000;
/** 登录：同一来源 IP 15 分钟内最多 100 次。不因登录成功清零，否则换邮箱撞库挡不住。 */
export const LOGIN_IP_MAX_PER_WINDOW = 100;
export const LOGIN_IP_WINDOW_MS = 15 * 60 * 1000;
/** 注册：同一来源 IP 每小时最多 5 次。 */
export const REGISTER_MAX_PER_WINDOW = 5;
export const REGISTER_WINDOW_MS = 60 * 60 * 1000;
/** 重置密码：同一 (邮箱, IP) 15 分钟内最多 3 次申请。 */
export const RESET_MAX_PER_WINDOW = 3;
export const RESET_WINDOW_MS = 15 * 60 * 1000;
/** 重发验证邮件：同一 user_id 15 分钟内最多 3 次（额度挂在账号上，换 IP 不重置）。 */
export const RESEND_VERIFY_MAX_PER_WINDOW = 3;
export const RESEND_VERIFY_WINDOW_MS = 15 * 60 * 1000;

/** 单条上限/窗口的硬顶：防止 env 写了个天文数字把限流变成摆设。 */
const MAX_LIMIT = 100_000;
const MAX_WINDOW_SECONDS = 7 * 24 * 60 * 60;

export interface RateLimitPolicy {
  /** 维度 key（本文件里的 builders 生成，只含哈希）。 */
  key: string;
  /** 窗口内允许的次数；第 max + 1 次开始拒绝。 */
  max: number;
  windowMs: number;
}

export interface RateLimitResult {
  allowed: boolean;
  /** 当前窗口内已计数的次数（含本次）。 */
  count: number;
  /** 本窗口还能试几次（被拒时为 0）。 */
  remaining: number;
  /** 被拒时建议的 Retry-After（秒，至少 1）；放行时为 0。 */
  retryAfterSeconds: number;
}

export interface RateLimitKeys {
  /** 登录：(邮箱 + IP)。 */
  loginEmailIp: string;
  /** 登录：纯 IP。 */
  loginIp: string;
  /** 注册：纯 IP。 */
  registerIp: string;
  /** 重置密码：(邮箱 + IP)。 */
  resetEmailIp: string;
}

export async function rateLimitKeys(email: string, ip: string): Promise<RateLimitKeys> {
  const emailHash = await sha256Hex(email);
  const ipHash = await sha256Hex(ip);
  return {
    loginEmailIp: `login:email:${emailHash}:ip:${ipHash}`,
    loginIp: `login:ip:${ipHash}`,
    registerIp: `register:ip:${ipHash}`,
    resetEmailIp: `reset:email:${emailHash}:ip:${ipHash}`,
  };
}

/** 计数并判定；单条 UPSERT 的 RETURNING 直接给出 window_start / count。 */
export async function hitRateLimit(
  env: Env,
  policy: RateLimitPolicy,
  now: number = Date.now(),
): Promise<RateLimitResult> {
  const { key, max, windowMs } = policy;
  const row = await env.DB.prepare(
    `INSERT INTO rate_limits (key, window_start, count, blocked_until, updated_at)
     VALUES (?, ?, 1, NULL, ?)
     ON CONFLICT(key) DO UPDATE SET
       count = CASE WHEN ? - rate_limits.window_start >= ? THEN 1 ELSE rate_limits.count + 1 END,
       window_start = CASE WHEN ? - rate_limits.window_start >= ? THEN ? ELSE rate_limits.window_start END,
       blocked_until = CASE WHEN ? - rate_limits.window_start >= ? THEN NULL ELSE rate_limits.blocked_until END,
       updated_at = ?
     RETURNING window_start, count`,
  )
    .bind(key, now, now, now, windowMs, now, windowMs, now, now, windowMs, now)
    .first<{ window_start: number; count: number }>();

  const windowStart = Number(row?.window_start ?? now);
  const count = Number(row?.count ?? 1);
  if (count <= max) {
    return { allowed: true, count, remaining: Math.max(0, max - count), retryAfterSeconds: 0 };
  }

  const retryAfterSeconds = Math.max(1, Math.ceil((windowStart + windowMs - now) / 1000));
  // blocked_until 只是排障信息，写失败不影响 429 判定。
  try {
    await env.DB.prepare('UPDATE rate_limits SET blocked_until = ? WHERE key = ?')
      .bind(windowStart + windowMs, key)
      .run();
  } catch (error) {
    console.error(JSON.stringify({ evt: 'rate_limit.blocked_until_failed', error: String(error) }));
  }
  return { allowed: false, count, remaining: 0, retryAfterSeconds };
}

/** 重发验证邮件的维度 key：只有 user_id 可依，存 sha256(user_id)。 */
export async function resendVerifyKey(userId: string): Promise<string> {
  return `verify:user:${await sha256Hex(userId)}`;
}

/** 成功登录后清零该 (邮箱, IP) 维度的计数；纯 IP 维度不动。 */
export async function resetRateLimit(env: Env, key: string): Promise<void> {
  await env.DB.prepare('DELETE FROM rate_limits WHERE key = ?').bind(key).run();
}


function positiveInt(raw: string | undefined, fallback: number, max: number): number {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (text === '') return fallback;
  const value = Number(text);
  if (!Number.isInteger(value) || value <= 0 || value > max) return fallback;
  return value;
}

function windowMsFromSeconds(raw: string | undefined, fallbackMs: number): number {
  const seconds = positiveInt(raw, fallbackMs / 1000, MAX_WINDOW_SECONDS);
  return seconds * 1000;
}

export function loginMaxPerWindow(env: Env): number {
  return positiveInt(env.LOGIN_MAX_PER_WINDOW, LOGIN_MAX_PER_WINDOW, MAX_LIMIT);
}

export function loginIpMaxPerWindow(env: Env): number {
  return positiveInt(env.LOGIN_IP_MAX_PER_WINDOW, LOGIN_IP_MAX_PER_WINDOW, MAX_LIMIT);
}

export function registerMaxPerWindow(env: Env): number {
  return positiveInt(env.REGISTER_MAX_PER_WINDOW, REGISTER_MAX_PER_WINDOW, MAX_LIMIT);
}

export function resetMaxPerWindow(env: Env): number {
  return positiveInt(env.RESET_MAX_PER_WINDOW, RESET_MAX_PER_WINDOW, MAX_LIMIT);
}

export function resendVerifyMaxPerWindow(env: Env): number {
  return positiveInt(env.RESEND_VERIFY_MAX_PER_WINDOW, RESEND_VERIFY_MAX_PER_WINDOW, MAX_LIMIT);
}

export function loginWindowMs(env: Env): number {
  return windowMsFromSeconds(env.LOGIN_WINDOW_SECONDS, LOGIN_WINDOW_MS);
}

export function loginIpWindowMs(env: Env): number {
  return windowMsFromSeconds(env.LOGIN_IP_WINDOW_SECONDS, LOGIN_IP_WINDOW_MS);
}

export function registerWindowMs(env: Env): number {
  return windowMsFromSeconds(env.REGISTER_WINDOW_SECONDS, REGISTER_WINDOW_MS);
}

export function resetWindowMs(env: Env): number {
  return windowMsFromSeconds(env.RESET_WINDOW_SECONDS, RESET_WINDOW_MS);
}

export function resendVerifyWindowMs(env: Env): number {
  return windowMsFromSeconds(env.RESEND_VERIFY_WINDOW_SECONDS, RESEND_VERIFY_WINDOW_MS);
}
