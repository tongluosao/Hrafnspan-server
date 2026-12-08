/**
 * 告警：把运行事件走邮件通道发出，失败只记日志，绝不抛异常。
 * 通道复用 src/lib/email.ts（settings / 环境变量）；未配置时只记审计。
 * 去重复用 rate_limits 表，同一 key 15 分钟一次；限流器故障时按放行处理。
 * 正文只写排障量级信息，来源 IP 只留哈希前缀。
 */
import type { Env } from '../env';
import { writeAudit } from './audit';
import { sha256Hex } from './crypto';
import { emailConfigured, sendMail } from './email';
import { hitRateLimit } from './ratelimit';

/** 告警评估 Cron：每 5 分钟看一次登录失败率（wrangler.toml 必须登记同一个表达式）。 */
export const ALERT_CRON = '*/5 * * * *';
/** 同一 key 的告警去重窗口。 */
export const ALERT_DEDUPE_WINDOW_MS = 15 * 60 * 1000;
/** 触发条件一：同一来源 IP 5 分钟内被限流（429）达到 50 次。 */
export const RATE_LIMIT_ALERT_THRESHOLD = 50;
export const RATE_LIMIT_ALERT_WINDOW_MS = 5 * 60 * 1000;
/** 触发条件二：登录失败率 > 80%，样本（成功+失败）≥ 50，窗口 15 分钟。 */
export const LOGIN_FAILURE_ALERT_WINDOW_MS = 15 * 60 * 1000;
export const LOGIN_FAILURE_ALERT_MIN_SAMPLE = 50;
export const LOGIN_FAILURE_ALERT_RATE = 0.8;
/** 一次最多通知几个管理员：再多只多花发信额度。 */
const MAX_RECIPIENTS = 5;
/** 审计动作名：触发过一次告警（无论邮件是否真的发出）。 */
export const ALERT_AUDIT_ACTION = 'alert_triggered';

export type AlertLevel = 'warning' | 'critical';

export interface AlertOptions {
  /** 去重键；同一键 15 分钟内只发一次。缺省用正文哈希，调用方一般应显式传。 */
  key?: string;
  /** 测试用：固定「现在」，避免依赖真实时钟。 */
  now?: number;
}

export type AlertReason =
  | 'deduped'
  | 'no_recipients'
  | 'email_disabled'
  | 'email_failed'
  | 'error';

export interface AlertOutcome {
  /** 条件成立并进入通知流程（即使随后被去重/没配邮件）。 */
  triggered: boolean;
  deduped: boolean;
  /** 至少有一封邮件被服务商接受。 */
  emailed: boolean;
  recipients: number;
  reason?: AlertReason;
}

/** 发一条告警，永不抛异常：失败返回结构体并记日志，调用方不会因此 5xx。 */
export async function notifyAlert(
  env: Env,
  level: AlertLevel,
  text: string,
  options: AlertOptions = {},
): Promise<AlertOutcome> {
  const now = options.now ?? Date.now();
  try {
    const dedupeKey = options.key ?? `text:${await sha256Hex(text)}`;
    let deduped = false;
    try {
      const gate = await hitRateLimit(
        env,
        { key: `alert:dedupe:${await sha256Hex(dedupeKey)}`, max: 1, windowMs: ALERT_DEDUPE_WINDOW_MS },
        now,
      );
      deduped = !gate.allowed;
    } catch (error) {
        // 去重表不可用：照常发。多一封比静默失败安全。
      console.error(JSON.stringify({ evt: 'alert.dedupe_failed', error: String(error) }));
    }
    if (deduped) {
      console.log(JSON.stringify({ evt: 'alert.deduped', level, key: options.key ?? null }));
      return { triggered: true, deduped: true, emailed: false, recipients: 0, reason: 'deduped' };
    }

    // 审计先写：邮件通道没配好也留下「触发过」的事实。
    await writeAudit(env, null, ALERT_AUDIT_ACTION);
    console.log(JSON.stringify({ evt: 'alert.triggered', level, key: options.key ?? null, text }));

    const recipients = await resolveRecipients(env);
    if (recipients.length === 0) {
      console.log(JSON.stringify({ evt: 'alert.no_recipients', level }));
      return { triggered: true, deduped: false, emailed: false, recipients: 0, reason: 'no_recipients' };
    }
    if (!(await emailConfigured(env))) {
      console.log(JSON.stringify({ evt: 'alert.email_disabled', level, recipients: recipients.length }));
      return {
        triggered: true,
        deduped: false,
        emailed: false,
        recipients: recipients.length,
        reason: 'email_disabled',
      };
    }

    const subject = `[Hrafnspan][${level}] 服务告警`;
    const html =
      '<p>Hrafnspan 服务触发了一条运行告警。</p>' +
      `<p><strong>级别：</strong>${escapeHtml(level)}</p>` +
      `<p><strong>内容：</strong>${escapeHtml(text)}</p>` +
      `<p><strong>时间：</strong>${new Date(now).toISOString()}</p>`;
    let sent = 0;
    for (const to of recipients) {
      const result = await sendMail(env, { to, subject, html });
      if (result.sent) sent += 1;
    }
    if (sent === 0) {
      console.error(JSON.stringify({ evt: 'alert.email_failed', level }));
      return {
        triggered: true,
        deduped: false,
        emailed: false,
        recipients: recipients.length,
        reason: 'email_failed',
      };
    }
    console.log(JSON.stringify({ evt: 'alert.emailed', level, sent }));
    return { triggered: true, deduped: false, emailed: true, recipients: sent };
  } catch (error) {
    console.error(JSON.stringify({ evt: 'alert.failed', level, error: String(error) }));
    return { triggered: true, deduped: false, emailed: false, recipients: 0, reason: 'error' };
  }
}

/** 429 计数：同一 IP 5 分钟内限流达阈值时告警一次；计数失败只记日志。 */
export async function trackBlockedRequest(env: Env, ip: string, now: number = Date.now()): Promise<void> {
  try {
    const ipHash = await sha256Hex(ip);
    const counterKey = `alert:blocked:ip:${ipHash}`;
    const result = await hitRateLimit(
      env,
      { key: counterKey, max: RATE_LIMIT_ALERT_THRESHOLD, windowMs: RATE_LIMIT_ALERT_WINDOW_MS },
      now,
    );
    // 只在恰好到达阈值那一次触发；同窗口后续由 notifyAlert 的 15 分钟去重兜住。
    if (result.count !== RATE_LIMIT_ALERT_THRESHOLD) return;
    await notifyAlert(
      env,
      'critical',
      `同一来源 IP 在 5 分钟内被限流（429）${RATE_LIMIT_ALERT_THRESHOLD} 次，疑似撞库或刷接口（IP 哈希 ${ipHash.slice(0, 12)}…）。`,
      { key: counterKey, now },
    );
  } catch (error) {
    console.error(JSON.stringify({ evt: 'alert.blocked_counter_failed', error: String(error) }));
  }
}

export interface LoginFailureEvaluation {
  /** 统计窗口内的登录成功 + 失败总数。 */
  sample: number;
  failures: number;
  /** 0..1；样本为 0 时为 0。 */
  rate: number;
  triggered: boolean;
}

/** 登录失败率 > 80% 且样本 ≥ 50（15 分钟窗口，数据取自 audit 表）。 */
export async function evaluateLoginFailureAlert(
  env: Env,
  now: number = Date.now(),
): Promise<LoginFailureEvaluation> {
  const since = now - LOGIN_FAILURE_ALERT_WINDOW_MS;
  const rows = await env.DB.prepare(
    `SELECT action, COUNT(*) AS n FROM audit
       WHERE ts >= ? AND action IN ('login', 'login_totp', 'login_failed', 'login_totp_failed')
       GROUP BY action`,
  )
    .bind(since)
    .all<{ action: string; n: number }>();

  let sample = 0;
  let failures = 0;
  for (const row of rows.results ?? []) {
    const count = Number(row.n ?? 0);
    sample += count;
    if (row.action === 'login_failed' || row.action === 'login_totp_failed') failures += count;
  }
  const rate = sample > 0 ? failures / sample : 0;
  const triggered = sample >= LOGIN_FAILURE_ALERT_MIN_SAMPLE && rate > LOGIN_FAILURE_ALERT_RATE;
  if (triggered) {
    await notifyAlert(
      env,
      'warning',
      `最近 15 分钟登录失败率 ${(rate * 100).toFixed(1)}%（${failures}/${sample}），超过 80% 阈值，疑似撞库或密码喷洒。`,
      { key: 'login_failure_rate', now },
    );
  }
  return { sample, failures, rate, triggered };
}

/** 收件人：ALERT_EMAIL 优先；否则 users 里 role='admin' 的前几个账号。 */
async function resolveRecipients(env: Env): Promise<string[]> {
  const configured = parseEmails(env.ALERT_EMAIL);
  if (configured.length > 0) return configured.slice(0, MAX_RECIPIENTS);
  try {
    const rows = await env.DB.prepare(
      `SELECT email FROM users WHERE role = 'admin' ORDER BY created_at LIMIT ?`,
    )
      .bind(MAX_RECIPIENTS)
      .all<{ email: string }>();
    return (rows.results ?? [])
      .map((row) => row.email.trim())
      .filter((email) => email.length > 0)
      .slice(0, MAX_RECIPIENTS);
  } catch (error) {
    console.error(JSON.stringify({ evt: 'alert.recipients_failed', error: String(error) }));
    return [];
  }
}

/** 与 ADMIN_EMAILS 同口径：逗号/分号/空白分隔，大小写不敏感。 */
function parseEmails(raw: string | undefined): string[] {
  if (typeof raw !== 'string') return [];
  return raw
    .split(/[,;\s]+/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
