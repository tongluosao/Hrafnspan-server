import { api } from './api';

/** 与服务端 src/lib/registration.ts 保持一致的四种注册可用性。 */
export type RegistrationMode = 'bootstrap' | 'open' | 'invite' | 'closed';

export interface AuthConfig {
  registration: RegistrationMode;
  inviteCodes: boolean;
  emailVerificationRequired: boolean;
}

/** 关闭态之外都能注册；invite 才需要填码。 */
export function canRegister(mode: RegistrationMode): boolean {
  return mode !== 'closed';
}

export function needsInviteCode(mode: RegistrationMode): boolean {
  return mode === 'invite';
}

export function registrationLabel(mode: RegistrationMode): string {
  switch (mode) {
    case 'bootstrap':
      return '首次部署';
    case 'open':
      return '开放注册';
    case 'invite':
      return '邀请码注册';
    case 'closed':
      return '注册已关闭';
  }
}

export function registrationHint(mode: RegistrationMode): string {
  switch (mode) {
    case 'bootstrap':
      return '数据库里还没有账号：第一个注册的账号会自动成为管理员。';
    case 'open':
      return '当前开放注册，填写邮箱和密码即可创建账号。';
    case 'invite':
      return '当前只允许凭邀请码注册，请向管理员索取一次性邀请码。';
    case 'closed':
      return '管理员已关闭注册，请联系管理员开通账号。';
  }
}

/** 读不到配置就按 closed 处理：宁可少显示注册入口，也不要给出会 403 的按钮。 */
export async function fetchAuthConfig(signal?: AbortSignal): Promise<AuthConfig> {
  try {
    const data = await api<AuthConfig>(
      '/api/auth/config',
      { signal },
    );
    return {
      registration: data.registration,
      inviteCodes: data.inviteCodes === true,
      emailVerificationRequired: data.emailVerificationRequired === true,
    };
  } catch {
    return { registration: 'closed', inviteCodes: false, emailVerificationRequired: false };
  }
}
