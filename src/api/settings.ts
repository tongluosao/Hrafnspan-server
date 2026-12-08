/**
 * 管理台运行时配置（仅管理员，写操作要 CSRF）。
 * GET /api/admin/settings → 允许配置的键（机密只回「已配置」）；PUT → { values: { KEY: 值 | null } }，
 * null/空串 = 删除并回落环境变量；POST /api/admin/settings/test-email → { to } 用当前配置发一封测试信。
 * 审计只记改了哪些键，不记值。
 */
import type { Env } from '../env';
import { isAdmin } from '../lib/admin';
import { writeAudit } from '../lib/audit';
import { sendMail } from '../lib/email';
import { errorJson, json, readJsonObject } from '../lib/http';
import { parseRelayEndpoint } from '../lib/relay-endpoint';
import {
  ALLOW_REGISTRATION,
  getSetting,
  isSecretKey,
  isSettingKey,
  kekConfigured,
  listSettings,
  REGISTRATION_EMAIL_VERIFICATION,
  setSetting,
  SettingsError,
} from '../lib/settings';
import type { SettingKey } from '../lib/settings';
import type { AuthContext } from './session-auth';

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** 必须是 host:port 的中继地址键（与 src/api/relay.ts 用同一份解析器）。 */
const RELAY_ENDPOINT_KEYS = new Set(['RELAY_URL', 'RELAY_ADDR']);
const MAIL_SETUP_KEYS = ['EMAIL_PROVIDER', 'EMAIL_FROM', 'RESEND_API_KEY'] as const;

export async function handleSettings(
  request: Request,
  env: Env,
  auth: AuthContext,
): Promise<Response> {
  if (!(await isAdmin(env, auth.userId))) return errorJson(403, 'admin_required');

  if (request.method === 'GET') {
    return json({ ok: true, kekConfigured: kekConfigured(env), items: await listSettings(env) });
  }
  if (request.method !== 'PUT') return errorJson(405, 'method_not_allowed');

  const body = (await readJsonObject(request)) ?? {};
  const values = body.values;
  if (typeof values !== 'object' || values === null || Array.isArray(values)) {
    return errorJson(400, 'invalid_values');
  }

  const entries = Object.entries(values as Record<string, unknown>);
  // 先整单校验、再整单写入：一次 PUT 里前面的键合法、后面的键非法时，
  // 不能把前半截悄悄落库（否则客户端会看到「400 但模式已经变了」的中间状态，
  // 且这次写入没有 settings_updated 审计可追）。
  const pending = new Map<SettingKey, string | null>();
  for (const [key, raw] of entries) {
    if (!isSettingKey(key)) return errorJson(400, 'unknown_key', { key });
    if (raw !== null && typeof raw !== 'string') return errorJson(400, 'invalid_value', { key });
    const value = raw === null ? null : raw.trim();
    // 两个注册开关都只接受 on/off，避免写入 "true"/"yes" 这类没人认的值。
    if (
      (key === REGISTRATION_EMAIL_VERIFICATION || key === ALLOW_REGISTRATION) &&
      value &&
      value !== 'on' &&
      value !== 'off'
    ) {
      return errorJson(400, 'invalid_value', { key });
    }
    // 地址格式在写入时就拒：坏值一旦落库，GET /api/relay 会对所有客户端 500。
    // 环境变量没有写入路径，由 src/api/relay.ts 的运行时校验兜底（同一个解析器）。
    if (
      value !== null &&
      value.trim().length > 0 &&
      RELAY_ENDPOINT_KEYS.has(key) &&
      parseRelayEndpoint(value) === null
    ) {
      return errorJson(400, 'invalid_relay_endpoint', { key });
    }
    if (value !== null && value.trim().length > 0 && isSecretKey(key) && !kekConfigured(env)) {
      // 没有 CONFIG_KEK 就拒绝存机密：绝不能把明文密钥落库。
      return errorJson(400, 'kek_missing', { key });
    }
    pending.set(key, value);
  }

  let verificationEnabled = false;
  if (pending.has(REGISTRATION_EMAIL_VERIFICATION) || MAIL_SETUP_KEYS.some((key) => pending.has(key))) {
    const effective = (key: typeof MAIL_SETUP_KEYS[number] | typeof REGISTRATION_EMAIL_VERIFICATION) =>
      pending.has(key) ? pending.get(key) || env[key]?.trim() : getSetting(env, key, { fresh: true });
    verificationEnabled = (await effective(REGISTRATION_EMAIL_VERIFICATION)) === 'on';
    if (verificationEnabled) {
      const [provider, from, apiKey] = await Promise.all(MAIL_SETUP_KEYS.map(effective));
      if (provider?.toLowerCase() !== 'resend' || !from || !apiKey) {
        return errorJson(400, 'registration_email_verification_unconfigured');
      }
    }
  }

  // 同时改邮件配置和注册门槛时，启用门槛最后写，关闭门槛最先写。
  const writes = [...pending];
  const policy = writes.findIndex(([key]) => key === REGISTRATION_EMAIL_VERIFICATION);
  if (policy >= 0) {
    const [entry] = writes.splice(policy, 1);
    if (verificationEnabled) writes.push(entry);
    else writes.unshift(entry);
  }
  const changed: string[] = [];
  for (const [key, value] of writes) {
    try {
      await setSetting(env, key, value, auth.userId);
      changed.push(key);
    } catch (error) {
      if (error instanceof SettingsError) {
        return errorJson(400, error.reason, { key });
      }
      console.error(JSON.stringify({ evt: 'settings.write_failed', key, error: String(error) }));
      return errorJson(500, 'internal_error');
    }
  }

  if (changed.length > 0) {
    // 审计只落「改了哪几个键」这一个字符串，值绝不进审计表。
    await writeAudit(env, auth.userId, 'settings_updated', changed.sort().join(','));
  }
  console.log(JSON.stringify({ evt: 'settings.updated', keys: changed.sort() }));
  return json({ ok: true, kekConfigured: kekConfigured(env), items: await listSettings(env) });
}

export async function handleSettingsTestEmail(
  request: Request,
  env: Env,
  auth: AuthContext,
): Promise<Response> {
  if (request.method !== 'POST') return errorJson(405, 'method_not_allowed');
  if (!(await isAdmin(env, auth.userId))) return errorJson(403, 'admin_required');

  const body = (await readJsonObject(request)) ?? {};
  const to = typeof body.to === 'string' ? body.to.trim() : '';
  if (!EMAIL_PATTERN.test(to) || to.length > 254) return errorJson(400, 'invalid_email');

  const result = await sendMail(env, {
    to,
    subject: 'Hrafnspan 测试邮件',
    html: '<p>这是一封来自 Hrafnspan 服务端管理台的测试邮件。</p><p>看到它说明 Resend 的发信配置（发件人 / API Key / 域名验证）已经生效。</p>',
  });
  if (!result.sent) {
    return json({ ok: true, sent: false, reason: result.reason, detail: result.detail ?? null });
  }
  console.log(JSON.stringify({ evt: 'settings.test_email_sent', userId: auth.userId }));
  return json({ ok: true, sent: true });
}
