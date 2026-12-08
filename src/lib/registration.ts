import type { Env } from '../env';
import { ALLOW_REGISTRATION, getSetting, REGISTRATION_EMAIL_VERIFICATION } from './settings';

/**
 * 注册可用性由服务端一处算出，前端只做展示：
 *   bootstrap  users 表为空 —— 首个账号直接放行并写成管理员
 *   open       运行时配置 ALLOW_REGISTRATION=on（库里的值优先于环境变量）
 *   invite     关闸但 INVITE_CODES=on（默认）—— 必须凭一次性邀请码
 *   closed     两个开关都关 —— 一律 403
 *
 * 首个管理员注册成功后，服务端会把 ALLOW_REGISTRATION 写成 off 落库（见 auth-do；部署时显式设 on 的除外），
 * 因此新部署默认是「第一个账号当管理员，随后自动转仅邀请码」，不需要改配置文件再重新部署。
 */
export type RegistrationMode = 'bootstrap' | 'open' | 'invite' | 'closed';

export interface RegistrationConfig {
  registration: RegistrationMode;
  inviteCodes: boolean;
  emailVerificationRequired: boolean;
}

/** INVITE_CODES 缺省视为 on；只有显式 off/false/0 才关闭。 */
export function inviteCodesEnabled(env: Env): boolean {
  const raw = typeof env.INVITE_CODES === 'string' ? env.INVITE_CODES.trim().toLowerCase() : '';
  return raw !== 'off' && raw !== 'false' && raw !== '0';
}

export async function registrationConfig(env: Env): Promise<RegistrationConfig> {
  const row = await env.DB.prepare('SELECT COUNT(*) AS n FROM users').first<{ n: number }>();
  const users = Number(row?.n ?? 0);
  const inviteCodes = inviteCodesEnabled(env);
  if (users === 0) return { registration: 'bootstrap', inviteCodes, emailVerificationRequired: false };
  // 注册门槛不走 15 秒缓存：控制台一关就应立即生效。
  const allow = (await getSetting(env, ALLOW_REGISTRATION, { fresh: true }))?.trim().toLowerCase();
  const registration = allow === 'on' || allow === 'true' || allow === '1' ? 'open' : inviteCodes ? 'invite' : 'closed';
  const emailVerificationRequired = registration !== 'closed' &&
    (await getSetting(env, REGISTRATION_EMAIL_VERIFICATION)) === 'on';
  return { registration, inviteCodes, emailVerificationRequired };
}
