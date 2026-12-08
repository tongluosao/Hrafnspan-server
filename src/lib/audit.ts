import type { Env } from '../env';

/**
 * 写一条审计。设备相关动作直接落 D1（会话记录留在 SessionDO 里，到期自毁，不进 D1）。
 * 审计失败不能拖垮主流程。
 */
export async function writeAudit(
  env: Env,
  userId: string | null,
  action: string,
  deviceId: string | null = null,
): Promise<void> {
  try {
    await env.DB.prepare('INSERT INTO audit (id, user_id, action, device_id, ts) VALUES (?, ?, ?, ?, ?)')
      .bind(crypto.randomUUID(), userId, action, deviceId, Date.now())
      .run();
  } catch (error) {
    console.error(JSON.stringify({ evt: 'audit.failed', action, error: String(error) }));
  }
}
