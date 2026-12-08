/**
 * 忘记密码 / 重置密码的客户端入口与表单校验。请求重置永远 200，
 * 所以结果文案必须固定，不按返回内容变化，否则控制台自己就成了邮箱枚举工具。
 */
import { api } from './api';

/** 提交后固定文案：邮箱存在与否都显示这一句。 */
export const RESET_REQUEST_NOTICE = '如果该邮箱存在，我们已发送重置链接';

/** 与服务端 lib/validate.ts 的 MIN_PASSWORD_LENGTH 对齐；服务端仍会再校验一次。 */
export const MIN_PASSWORD_LENGTH = 8;

/** 表单层校验：返回中文错误，合法返回 null。 */
export function validateNewPassword(password: string, confirm: string): string | null {
  if (password.length < MIN_PASSWORD_LENGTH) return `密码至少 ${MIN_PASSWORD_LENGTH} 位`;
  if (password !== confirm) return '两次输入的密码不一致';
  return null;
}

export async function requestPasswordReset(email: string): Promise<void> {
  await api('/api/auth/password/request', { method: 'POST', body: { email: email.trim() } });
}

export async function resetPassword(token: string, password: string): Promise<void> {
  await api('/api/auth/password/reset', { method: 'POST', body: { token, password } });
}
