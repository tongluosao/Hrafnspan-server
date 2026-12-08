/**
 * 邮箱验证的客户端入口：verify-email 匿名凭 token 一次性；resend-verification 需登录且按账号限流；
 * GET /api/auth/me 读 emailVerified。未验证不阻断登录，这里只负责状态、发信与展示。
 */
import { api } from './api';

export interface MeUser {
  id: string;
  email: string;
  role: string;
  emailVerified: boolean;
  emailVerifiedAt: number | null;
}

interface MeResponse {
  ok: boolean;
  user: MeUser;
}

/** 发信失败/没发的可能原因，与服务端 VerificationMailResult 的枚举保持一致。 */
export type VerificationSendReason =
  | 'already_verified'
  | 'disabled'
  | 'not_configured'
  | 'base_url_missing'
  | 'error';

export interface ResendResponse {
  ok: boolean;
  sent: boolean;
  reason?: VerificationSendReason;
}

export async function fetchMe(): Promise<MeUser> {
  const data = await api<MeResponse>('/api/auth/me');
  return data.user;
}

export async function verifyEmail(token: string): Promise<void> {
  await api('/api/auth/verify-email', { method: 'POST', body: { token: token.trim() } });
}

export async function resendVerificationEmail(): Promise<ResendResponse> {
  return api<ResendResponse>('/api/auth/resend-verification', { method: 'POST', body: {} });
}

/** 把「没发出去」的原因翻成一句人话，页面与提示条共用。 */
export function verificationSendHint(reason: VerificationSendReason | undefined): string {
  switch (reason) {
    case 'already_verified':
      return '该邮箱已经验证过了，无需重复发送。';
    case 'disabled':
      return '服务端没有启用邮件发送（EMAIL_PROVIDER=off），暂时无法发送验证邮件。';
    case 'not_configured':
      return '邮件服务尚未配置完整（EMAIL_PROVIDER / EMAIL_FROM / RESEND_API_KEY），请联系管理员。';
    case 'base_url_missing':
      return '服务端没有配置控制台地址（RESET_BASE_URL），验证链接无法生成，请联系管理员。';
    case 'error':
      return '发信服务暂时不可用，请稍后重试。';
    default:
      return '验证邮件已发送，请查收（24 小时内有效）。';
  }
}
