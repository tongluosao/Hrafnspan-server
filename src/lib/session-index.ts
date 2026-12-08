/**
 * 会合会话索引（D1）。SessionDO 是唯一权威，这里只「尽力」同步快照供控制台列表与强制关闭；
 * 写失败只记日志，索引丢了不影响打洞。
 */
import type { Env } from '../env';

export type RendezvousSessionState = 'waiting' | 'answered' | 'closed' | 'expired';

export interface RendezvousSessionRow {
  id: string;
  user_id: string;
  initiator_device_id: string;
  target_device_id: string;
  state: RendezvousSessionState;
  created_at: number;
  deadline: number;
  updated_at: number;
}

export interface SessionIndexInput {
  id: string;
  userId: string;
  initiatorDeviceId: string;
  targetDeviceId: string;
  createdAt: number;
  deadline: number;
}

export async function indexSessionCreated(env: Env, input: SessionIndexInput): Promise<void> {
  try {
    await env.DB.prepare(
      'INSERT OR REPLACE INTO rendezvous_sessions (id, user_id, initiator_device_id, target_device_id, state, created_at, deadline, updated_at) ' +
        'VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    )
      .bind(
        input.id,
        input.userId,
        input.initiatorDeviceId,
        input.targetDeviceId,
        'waiting',
        input.createdAt,
        input.deadline,
        input.createdAt,
      )
      .run();
  } catch (error) {
    console.error(JSON.stringify({ evt: 'session.index_failed', id: input.id, error: String(error) }));
  }
}

export async function indexSessionState(
  env: Env,
  id: string,
  state: RendezvousSessionState,
  now: number = Date.now(),
): Promise<void> {
  try {
    await env.DB.prepare('UPDATE rendezvous_sessions SET state = ?, updated_at = ? WHERE id = ?')
      .bind(state, now, id)
      .run();
  } catch (error) {
    console.error(JSON.stringify({ evt: 'session.index_failed', id, error: String(error) }));
  }
}

export async function listIndexedSessions(
  env: Env,
  userId: string,
  limit: number,
): Promise<RendezvousSessionRow[]> {
  const rows = await env.DB.prepare(
    'SELECT id, user_id, initiator_device_id, target_device_id, state, created_at, deadline, updated_at ' +
      'FROM rendezvous_sessions WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT ?',
  )
    .bind(userId, limit)
    .all<RendezvousSessionRow>();
  return rows.results ?? [];
}
