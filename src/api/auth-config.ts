/**
 * GET /api/auth/config：匿名可读的注册可用性。前端据此显示注册入口与邀请码输入框；
 * 服务端按同一套规则校验，改客户端配置不会放宽限制。
 */
import type { Env } from '../env';
import { errorJson, json } from '../lib/http';
import { registrationConfig } from '../lib/registration';

export async function handleAuthConfig(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'GET') return errorJson(405, 'method_not_allowed');
  const config = await registrationConfig(env);
  return json({ ok: true, ...config });
}
