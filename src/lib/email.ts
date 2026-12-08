/**
 * 邮件发送适配器：只把一封信交给服务商，业务侧不关心实现。
 * 只用 Resend HTTP API（fetch），不引 SDK；关闭状态返回 {sent:false, reason:"disabled"}。
 * 任何失败（未配置、超时、非 2xx、网络异常）都只返回结果并记日志，永不抛异常。
 */
import type { Env } from '../env';
import { getSetting } from './settings';

export interface MailMessage {
  to: string;
  subject: string;
  html: string;
}

export type MailResult =
  | { sent: true; provider: 'resend' }
  | { sent: false; reason: 'disabled' | 'not_configured' | 'error'; detail?: string };

const RESEND_ENDPOINT = 'https://api.resend.com/emails';
/** 发信是旁路动作，10 秒还没回来就当失败：不能让用户对着「提交中」等到 DO 的 30 秒上限。 */
const SEND_TIMEOUT_MS = 10_000;

/** EMAIL_PROVIDER 未设置、空串、off/false/0 都视为关闭；目前只认 resend。值可来自管理台或环境变量。 */
export async function emailProvider(env: Env, options?: { fresh?: boolean }): Promise<'resend' | null> {
  const raw = (await getSetting(env, 'EMAIL_PROVIDER', options)) ?? '';
  return raw.trim().toLowerCase() === 'resend' ? 'resend' : null;
}

/** 「能真的发出去」= 选了 resend 且密钥与发件人都配了。缺一项就当没配置，只记日志。 */
export async function emailConfigured(env: Env): Promise<boolean> {
  if ((await emailProvider(env)) === null) return false;
  const [apiKey, from] = await Promise.all([
    getSetting(env, 'RESEND_API_KEY'),
    getSetting(env, 'EMAIL_FROM'),
  ]);
  return Boolean(apiKey) && Boolean(from);
}

export async function sendMail(env: Env, message: MailMessage, options?: { fresh?: boolean }): Promise<MailResult> {
  const provider = await emailProvider(env, options);
  if (!provider) {
    console.log(JSON.stringify({ evt: 'email.disabled' }));
    return { sent: false, reason: 'disabled' };
  }

  const apiKey = await getSetting(env, 'RESEND_API_KEY', options);
  const from = await getSetting(env, 'EMAIL_FROM', options);
  if (!apiKey || !from) {
    const missing = [!apiKey ? 'RESEND_API_KEY' : null, !from ? 'EMAIL_FROM' : null].filter(
      (name): name is string => name !== null,
    );
    console.error(JSON.stringify({ evt: 'email.not_configured', provider, missing }));
    return { sent: false, reason: 'not_configured', detail: missing.join(',') };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SEND_TIMEOUT_MS);
  try {
    const response = await fetch(RESEND_ENDPOINT, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${apiKey}`,
        'content-type': 'application/json',
      },
      // Resend 的 to 接受数组；只发一封。
      body: JSON.stringify({ from, to: [message.to], subject: message.subject, html: message.html }),
      signal: controller.signal,
    });
    if (!response.ok) {
      // 不转发上游正文：它可能回显收件人地址；只要状态码足够定位。
      console.error(JSON.stringify({ evt: 'email.send_failed', provider, status: response.status }));
      return { sent: false, reason: 'error', detail: `http_${response.status}` };
    }
    console.log(JSON.stringify({ evt: 'email.sent', provider }));
    return { sent: true, provider };
  } catch (error) {
    // 超时（AbortError）与网络错误都落在这里；只记错误类型，不记地址与正文。
    const detail = error instanceof Error ? error.name : String(error);
    console.error(JSON.stringify({ evt: 'email.send_failed', provider, detail }));
    return { sent: false, reason: 'error', detail };
  } finally {
    clearTimeout(timer);
  }
}
