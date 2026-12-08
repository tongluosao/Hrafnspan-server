/**
 * 会话会合 DO（key = 会话 id）：存双方不透明载荷、推事件、去重、deadline 到点自毁。
 * offer / answer 一律按 base64 原样保存与转发，不解析、不打日志。
 */
import type { Env } from './env';
import { recordDeviceAddresses } from './lib/addr';
import { sha256Hex } from './lib/crypto';
import { errorJson, json, readJsonObject } from './lib/http';
import { indexSessionCreated, indexSessionState } from './lib/session-index';
import { validateCandidates, validateOpaquePayload } from './lib/validate';

type SessionState = 'waiting' | 'answered' | 'closed' | 'expired';

interface SessionRelayRecord {
  id: string;
  name: string;
  mode: 'vps';
  url: string;
  addr: string;
  room: string;
  token?: string;
  expiresAt?: number;
}

interface SessionRecord {
  id: string;
  userId: string;
  initiatorDeviceId: string;
  targetDeviceId: string;
  candidates: string[];
  offer?: string;
  answer?: string;
  answerCandidates?: string[];
  answerHash?: string;
  relay?: SessionRelayRecord;
  state: SessionState;
  createdAt: number;
  deadline: number;
  ttlSeconds: number;
}

const KEY = 'session';
/** deadline 到点后保留 60 秒，期间 GET 仍能看到 state=expired；之后整条清掉。 */
export const EXPIRE_GRACE_MS = 60_000;

export class SessionDO {
  constructor(
    private readonly state: DurableObjectState,
    private readonly env: Env,
  ) {}

  async fetch(request: Request): Promise<Response> {
    const op = new URL(request.url).pathname;
    const userId = request.headers.get('x-orm-user');
    if (!userId) return errorJson(401, 'unauthorized');
    try {
      switch (op) {
        case '/create':
          return await this.create(request, userId);
        case '/session':
          return await this.read(userId);
        case '/answer':
          return await this.answer(request, userId);
        case '/close':
          return await this.close(userId);
        case '/kick':
          return await this.kick(userId);
        default:
          return errorJson(404, 'unknown_operation');
      }
    } catch (error) {
      console.error(JSON.stringify({ evt: 'session.failed', op, error: String(error) }));
      return errorJson(500, 'internal_error');
    }
  }

  async alarm(): Promise<void> {
    const record = await this.load();
    if (!record) {
      await this.state.storage.deleteAlarm();
      return;
    }
    const now = Date.now();
    if (
      (record.state === 'waiting' || record.state === 'answered') &&
      now >= record.deadline
    ) {
      await this.expire(record);
      return;
    }
    if (record.state === 'closed' || record.state === 'expired') {
      if (now >= record.deadline + EXPIRE_GRACE_MS) {
        await this.state.storage.delete(KEY);
        await this.state.storage.deleteAlarm();
        return;
      }
      await this.state.storage.setAlarm(record.deadline + EXPIRE_GRACE_MS);
      return;
    }
    await this.state.storage.setAlarm(record.deadline);
  }

  private async create(request: Request, userId: string): Promise<Response> {
    const body = await readJsonObject(request);
    if (!body) return errorJson(400, 'invalid_body');
    const id = typeof body.id === 'string' ? body.id.trim() : '';
    const initiatorDeviceId =
      typeof body.initiatorDeviceId === 'string' ? body.initiatorDeviceId.trim() : '';
    const targetDeviceId =
      typeof body.targetDeviceId === 'string' ? body.targetDeviceId.trim() : '';
    const ttlSeconds = typeof body.ttlSeconds === 'number' ? body.ttlSeconds : NaN;
    const candidates = validateCandidates(body.candidates);
    const offer = validateOpaquePayload(body.offer);
    const relay = parseSessionRelay(body.relay);
    if (body.relay !== undefined && !relay) return errorJson(400, 'invalid_relay');
    if (!id || !initiatorDeviceId || !targetDeviceId) return errorJson(400, 'invalid_body');
    if (!candidates || !offer.ok) return errorJson(400, 'invalid_body');
    if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > 300) {
      return errorJson(400, 'invalid_ttl');
    }

    const existing = await this.load();
    if (existing) return errorJson(409, 'session_exists');

    const now = Date.now();
    const record: SessionRecord = {
      id,
      userId,
      initiatorDeviceId,
      targetDeviceId,
      candidates,
      offer: offer.value,
      ...(relay ? { relay } : {}),
      state: 'waiting',
      createdAt: now,
      deadline: now + ttlSeconds * 1000,
      ttlSeconds,
    };
    await this.state.storage.put(KEY, record);
    await this.state.storage.setAlarm(record.deadline);
    // 控制台的「会话」页靠 D1 索引列出最近会话；写失败只记日志，不影响会话本身。
    await indexSessionCreated(this.env, {
      id,
      userId,
      initiatorDeviceId,
      targetDeviceId,
      createdAt: now,
      deadline: record.deadline,
    });
    // candidates 就是发起设备自己的可拨地址，顺手记成它的「最近观察地址」（尽力而为，失败不影响会话）。
    await recordDeviceAddresses(this.env, initiatorDeviceId, candidates);
    await this.notify(record.targetDeviceId, 'created', record.initiatorDeviceId, record);
    console.log(
      JSON.stringify({
        evt: 'session.created',
        id,
        initiator: record.initiatorDeviceId,
        target: record.targetDeviceId,
        ttlSeconds,
      }),
    );
    return json({ ok: true, session: view(record, now) }, 201);
  }

  private async read(userId: string): Promise<Response> {
    const record = await this.load();
    if (!record || record.userId !== userId) return errorJson(404, 'session_not_found');
    const now = Date.now();
    if (
      (record.state === 'waiting' || record.state === 'answered') &&
      now >= record.deadline
    ) {
      await this.expire(record);
    }
    const fresh = (await this.load()) ?? record;
    return json({ ok: true, session: view(fresh, Date.now()) });
  }

  private async answer(request: Request, userId: string): Promise<Response> {
    const body = await readJsonObject(request);
    if (!body) return errorJson(400, 'invalid_body');
    const deviceId = typeof body.deviceId === 'string' ? body.deviceId.trim() : '';
    const answer = validateOpaquePayload(body.answer);
    const candidates = validateCandidates(body.candidates);
    if (!deviceId) return errorJson(400, 'invalid_body');
    if (!answer.ok) {
      return answer.reason === 'too_large'
        ? errorJson(413, 'payload_too_large')
        : errorJson(400, 'invalid_answer');
    }
    if (!candidates) return errorJson(400, 'invalid_candidates');

    const record = await this.load();
    if (!record || record.userId !== userId) return errorJson(404, 'session_not_found');
    const now = Date.now();
    if (record.state === 'closed') return errorJson(410, 'session_closed');
    if (record.state === 'expired' || now >= record.deadline) {
      if (record.state !== 'expired') await this.expire(record);
      return errorJson(410, 'session_timeout');
    }
    if (record.targetDeviceId !== deviceId) return errorJson(403, 'not_target');

    const hash = await sha256Hex(answer.value);
    if (record.state === 'answered') {
      // 去重：同一份 answer 重发按幂等处理，不重复通知发起方。
      if (record.answerHash === hash) return json({ ok: true, session: view(record, now) });
      return errorJson(409, 'answer_already_set');
    }

    record.answer = answer.value;
    record.answerCandidates = candidates;
    record.answerHash = hash;
    record.state = 'answered';
    await this.state.storage.put(KEY, record);
    await indexSessionState(this.env, record.id, 'answered', now);
    // 同理：answer 里的 candidates 是目标设备自己的地址。
    await recordDeviceAddresses(this.env, deviceId, candidates);
    await this.notify(record.initiatorDeviceId, 'answered', record.targetDeviceId, record);
    console.log(JSON.stringify({ evt: 'session.answered', id: record.id }));
    return json({ ok: true, session: view(record, now) });
  }

  private async close(userId: string): Promise<Response> {
    const record = await this.load();
    if (!record || record.userId !== userId) return errorJson(404, 'session_not_found');
    if (record.state === 'closed') return json({ ok: true, session: view(record, Date.now()) });
    const now = Date.now();
    if (
      (record.state === 'waiting' || record.state === 'answered') &&
      now >= record.deadline
    ) {
      await this.expire(record);
      return errorJson(410, 'session_timeout');
    }

    record.state = 'closed';
    delete record.offer;
    delete record.answer;
    delete record.answerCandidates;
    delete record.answerHash;
    delete record.relay;
    record.candidates = [];
    await this.state.storage.put(KEY, record);
    await this.state.storage.setAlarm(now + EXPIRE_GRACE_MS);
    await indexSessionState(this.env, record.id, 'closed', now);
    await this.notify(record.initiatorDeviceId, 'closed', record.targetDeviceId, record);
    await this.notify(record.targetDeviceId, 'closed', record.initiatorDeviceId, record);
    return json({ ok: true, session: view(record, now) });
  }

  /** 管理员强制关闭：不管 waiting/answered 一律置 closed、清空载荷、推两端并同步 D1 索引；之后一律 410。 */
  private async kick(userId: string): Promise<Response> {
    const record = await this.load();
    if (!record || record.userId !== userId) return errorJson(404, 'session_not_found');
    const now = Date.now();
    if (record.state === 'closed') return json({ ok: true, session: view(record, now), alreadyClosed: true });

    record.state = 'closed';
    delete record.offer;
    delete record.answer;
    delete record.answerCandidates;
    delete record.answerHash;
    delete record.relay;
    record.candidates = [];
    await this.state.storage.put(KEY, record);
    await this.state.storage.setAlarm(now + EXPIRE_GRACE_MS);
    await indexSessionState(this.env, record.id, 'closed', now);
    await this.notify(record.initiatorDeviceId, 'closed', record.targetDeviceId, record);
    await this.notify(record.targetDeviceId, 'closed', record.initiatorDeviceId, record);
    console.log(JSON.stringify({ evt: 'session.kicked', id: record.id }));
    return json({ ok: true, session: view(record, now) });
  }

  private async expire(record: SessionRecord): Promise<void> {
    record.state = 'expired';
    delete record.offer;
    delete record.answer;
    delete record.answerCandidates;
    delete record.answerHash;
    delete record.relay;
    record.candidates = [];
    await this.state.storage.put(KEY, record);
    await this.state.storage.setAlarm(record.deadline + EXPIRE_GRACE_MS);
    await indexSessionState(this.env, record.id, 'expired', Date.now());
    console.log(JSON.stringify({ evt: 'session.expired', id: record.id }));
  }

  private async load(): Promise<SessionRecord | null> {
    return (await this.state.storage.get<SessionRecord>(KEY)) ?? null;
  }

  private async notify(
    deviceId: string,
    event: 'created' | 'answered' | 'closed',
    peerDeviceId: string,
    record: SessionRecord,
  ): Promise<void> {
    try {
      await this.env.DEVICES.get(this.env.DEVICES.idFromName(deviceId)).fetch(
        new Request('https://device.internal/notify', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            sessionId: record.id,
            event,
            peerDeviceId,
            deadline: record.deadline,
          }),
        }),
      );
    } catch (error) {
      // 通知失败不影响会话本身；对方下次连上仍能通过收件箱/主动 GET 拿到。
      console.warn(
        JSON.stringify({ evt: 'session.notify_failed', id: record.id, deviceId, error: String(error) }),
      );
    }
  }
}

function parseSessionRelay(value: unknown): SessionRelayRecord | null {
  if (!value || typeof value !== 'object') return null;
  const body = value as Record<string, unknown>;
  const text = (key: string): string | null => {
    const raw = body[key];
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    return trimmed && trimmed.length <= 512 ? trimmed : null;
  };
  const id = text('id');
  const name = text('name');
  const mode = text('mode');
  const url = text('url');
  const addr = text('addr');
  const room = text('room');
  if (!id || !name || mode !== 'vps' || !url || !addr || !room || room.length > 64) return null;
  const token = text('token');
  const expiresAt = typeof body.expiresAt === 'number' && Number.isFinite(body.expiresAt)
    ? body.expiresAt
    : undefined;
  return {
    id,
    name,
    mode: 'vps',
    url,
    addr,
    room,
    ...(token ? { token } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
  };
}

function view(record: SessionRecord, now: number): Record<string, unknown> {
  const state: SessionState =
    (record.state === 'waiting' || record.state === 'answered') && now >= record.deadline
      ? 'expired'
      : record.state;
  return {
    id: record.id,
    state,
    initiatorDeviceId: record.initiatorDeviceId,
    targetDeviceId: record.targetDeviceId,
    candidates: record.candidates,
    ...(record.offer !== undefined ? { offer: record.offer } : {}),
    ...(record.answer !== undefined ? { answer: record.answer } : {}),
    ...(record.answerCandidates !== undefined
      ? { answerCandidates: record.answerCandidates }
      : {}),
    ...(record.relay !== undefined ? { relay: record.relay } : {}),
    createdAt: record.createdAt,
    deadline: record.deadline,
    ttlSeconds: record.ttlSeconds,
  };
}
