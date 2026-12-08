/**
 * POST /api/admin/cleanup：维护清理（仅管理员）。
 * 放在受保护 API 而不是定时器：复用 Cookie + CSRF + 审计链路，不必新增绑定；
 * 可手动触发并先用 dryRun 看会删多少。scheduled 入口与本接口共用 cleanupMaintenance。
 * 请求体：{} 或 {"dryRun":true}（只统计不删除）。
 */
import type { Env } from '../env';
import { isAdmin } from '../lib/admin';
import { writeAudit } from '../lib/audit';
import { errorJson, json, readJsonObject } from '../lib/http';
import { cleanupMaintenance } from '../lib/retention';
import type { AuthContext } from './session-auth';

export async function handleMaintenance(
  request: Request,
  env: Env,
  auth: AuthContext,
): Promise<Response> {
  if (request.method !== 'POST') return errorJson(405, 'method_not_allowed');
  if (!(await isAdmin(env, auth.userId))) return errorJson(403, 'admin_required');

  const body = (await readJsonObject(request)) ?? {};
  const dryRun = body.dryRun === true;
  try {
    const result = await cleanupMaintenance(env, { dryRun });
    console.log(JSON.stringify({ evt: 'maintenance.cleanup', ...result }));
    if (!dryRun) await writeAudit(env, auth.userId, 'maintenance_cleanup');
    return json({ ok: true, ...result });
  } catch (error) {
    console.error(JSON.stringify({ evt: 'maintenance.failed', error: String(error) }));
    return errorJson(500, 'internal_error');
  }
}
