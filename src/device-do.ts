/**
 * 每台设备一个 DO（key = 设备 id）：WebSocket 长连接与在线状态、离线通知收件箱、
 * 创建会话的限流计数（每设备 60 秒 20 次）、设备自报的最近可直连地址。
 * 不存储任何 offer/answer 内容，通知只带 sessionId 与设备 id。
 */
import type { Env } from './env';
import { endpointsFromQuery, endpointsFromRecord, recordDeviceAddresses } from './lib/addr';
import { errorJson, json } from './lib/http';

type SessionEvent = 'created' | 'answered' | 'closed';

interface InboxEntry {
  sessionId: string;
  event: SessionEvent;
  peerDeviceId: string;
  deadline: number;
  queuedAt: number;
}

interface RateState {
  windowStart: number;
  count: number;
}

const PRESENCE_KEY = 'presence';
const INBOX_KEY = 'inbox';
const RATE_KEY = 'rate';

/** 客户端建议每 25 秒 ping 一次；90 秒没有任何消息就认为连接已死。 */
export const PRESENCE_TTL_MS = 90_000;
const PRESENCE_WRITE_INTERVAL_MS = 10_000;
/** D1 devices.last_seen 的刷新间隔：必须小于 PRESENCE_TTL_MS，同时别让每个 ping 都写 D1。 */
const LAST_SEEN_WRITE_INTERVAL_MS = 60_000;
const ALARM_INTERVAL_MS = 30_000;
export const SESSION_LIMIT = 20;
export const SESSION_WINDOW_MS = 60_000;
const INBOX_MAX_ENTRIES = 32;

export class DeviceDO {
  /** 上次写 D1 last_seen 的时间（实例内节流；DO 被回收后归零只会多写一次）。 */
  private lastSeenWriteAt = 0;

  constructor(
    private readonly state: DurableObjectState,
    private readonly env: Env,
  ) {}

  async fetch(request: Request): Promise<Response> {
    const op = new URL(request.url).pathname;
    try {
      switch (op) {
        case '/ws':
          return await this.connect(request);
        case '/presence':
          return await this.presence();
        case '/notify':
          return await this.notify(request);
        case '/rate':
          return await this.rate();
        case '/revoke':
          return await this.revoke();
        case '/kick':
          return await this.kick();
        default:
          return errorJson(404, 'unknown_operation');
      }
    } catch (error) {
      console.error(JSON.stringify({ evt: 'device.failed', op, error: String(error) }));
      return errorJson(500, 'internal_error');
    }
  }

  private async connect(request: Request): Promise<Response> {
    const deviceId = request.headers.get('x-orm-device');
    if (!deviceId) return errorJson(400, 'device_required');
    if ((request.headers.get('upgrade') ?? '').toLowerCase() !== 'websocket') {
      return errorJson(426, 'upgrade_required');
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    // 设备 id 挂在连接上：DO 休眠后实例字段会丢，消息处理时靠附件还原。
    server.serializeAttachment({ deviceId });
    this.state.acceptWebSocket(server, [deviceId]);

    await this.touchPresence(true);
    // 握手 query 里带 ?addr= / ?endpoints= 就是一次「注册时上报地址」；没有就保持原值。
    const reported = endpointsFromQuery(new URL(request.url).searchParams);
    if (reported.length > 0) await recordDeviceAddresses(this.env, deviceId, reported);
    await this.refreshLastSeen(deviceId, true);

    // 只报 ready 与积压条数；离线通知要客户端发 {"type":"sync"} 才下发（拉模式，避免连上瞬间的快照丢消息）。
    this.send(server, { type: 'ready', deviceId, ts: Date.now(), pending: await this.pendingCount() });
    await this.scheduleAlarm();
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    await this.touchPresence(false);
    let data: unknown = null;
    try {
      data = typeof message === 'string' ? JSON.parse(message) : null;
    } catch {
      data = null;
    }
    const record =
      typeof data === 'object' && data !== null ? (data as Record<string, unknown>) : null;
    const type = record?.type;
    const deviceId = this.connectionDeviceId(ws);
    // 心跳顺带刷新 D1 的 last_seen（最多每 60 秒一次）：metrics 的在线数依赖它。
    await this.refreshLastSeen(deviceId);

    if (type === 'ping') {
      // 心跳可以顺带上报地址（端口变化、换网卡时不必重连）；不合法就只当普通心跳。
      if (record && deviceId) {
        const reported = endpointsFromRecord(record);
        if (reported.length > 0) await recordDeviceAddresses(this.env, deviceId, reported);
      }
      const ts = record?.ts;
      this.send(ws, {
        type: 'pong',
        ts: typeof ts === 'number' ? ts : Date.now(),
        serverTs: Date.now(),
      });
      return;
    }
    if (type === 'addr') {
      const reported = record ? endpointsFromRecord(record) : [];
      const stored =
        deviceId && reported.length > 0
          ? await recordDeviceAddresses(this.env, deviceId, reported)
          : null;
      if (!stored) {
        this.send(ws, {
          type: 'error',
          code: 'invalid_addr',
          message: 'addr 必须是 ip:port（如 192.168.1.20:9500），端口 1..65535；回环/未指定地址不接受',
        });
        return;
      }
      this.send(ws, {
        type: 'addr_ack',
        addr: stored.addr,
        endpoints: stored.endpoints,
        ts: stored.updatedAt,
      });
      return;
    }
    if (type === 'sync') {
      const delivered = await this.flushInbox(ws);
      this.send(ws, { type: 'synced', delivered, pending: await this.pendingCount() });
      return;
    }
    this.send(ws, {
      type: 'error',
      code: 'invalid_message',
      message:
        'accepted messages: {"type":"ping"}[,addr/endpoints], {"type":"addr","addr":"ip:port"}, {"type":"sync"}',
    });
  }

  /** 连接所属设备 id：优先用握手时写入的附件，老连接回落到 DO 名字（= 设备 id）。 */
  private connectionDeviceId(ws: WebSocket): string | null {
    const attachment = ws.deserializeAttachment() as { deviceId?: unknown } | null;
    const fromAttachment = attachment?.deviceId;
    if (typeof fromAttachment === 'string' && fromAttachment.length > 0) return fromAttachment;
    const fromName = this.state.id.name;
    return typeof fromName === 'string' && fromName.length > 0 ? fromName : null;
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    try {
      ws.close(code === 1006 ? 1000 : code, reason);
    } catch {
    // 已经关了
    }
    const others = this.state.getWebSockets().filter((socket) => socket !== ws);
    if (others.length === 0) {
      await this.state.storage.put(PRESENCE_KEY, 0);
    }
    await this.scheduleAlarm();
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    const others = this.state.getWebSockets().filter((socket) => socket !== ws);
    if (others.length === 0) await this.state.storage.put(PRESENCE_KEY, 0);
    await this.scheduleAlarm();
  }

  async alarm(): Promise<void> {
    const now = Date.now();
    const lastActivity = await this.state.storage.get<number>(PRESENCE_KEY);
    const sockets = this.state.getWebSockets();
    if (
      sockets.length > 0 &&
      typeof lastActivity === 'number' &&
      lastActivity > 0 &&
      now - lastActivity > PRESENCE_TTL_MS
    ) {
      for (const socket of sockets) {
        try {
          socket.close(1001, 'idle timeout');
        } catch {
        // 忽略
        }
      }
      await this.state.storage.put(PRESENCE_KEY, 0);
    }

    const inbox = await this.state.storage.get<Record<string, InboxEntry>>(INBOX_KEY);
    if (inbox) {
      let changed = false;
      for (const [key, entry] of Object.entries(inbox)) {
        if (entry.deadline <= now) {
          delete inbox[key];
          changed = true;
        }
      }
      if (Object.keys(inbox).length === 0) {
        await this.state.storage.delete(INBOX_KEY);
      } else if (changed) {
        await this.state.storage.put(INBOX_KEY, inbox);
      }
    }
    await this.scheduleAlarm();
  }

  private async presence(): Promise<Response> {
    const sockets = this.state.getWebSockets();
    const lastActivity = await this.state.storage.get<number>(PRESENCE_KEY);
    const fresh =
      typeof lastActivity === 'number' &&
      lastActivity > 0 &&
      Date.now() - lastActivity <= PRESENCE_TTL_MS;
    return json({
      ok: true,
      online: sockets.length > 0 && fresh,
      sockets: sockets.length,
      lastActivity: typeof lastActivity === 'number' && lastActivity > 0 ? lastActivity : null,
    });
  }

  private async notify(request: Request): Promise<Response> {
    let data: Record<string, unknown> | null = null;
    try {
      data = (await request.json()) as Record<string, unknown>;
    } catch {
      data = null;
    }
    if (!data) return errorJson(400, 'invalid_body');
    const sessionId = typeof data.sessionId === 'string' ? data.sessionId : '';
    const peerDeviceId = typeof data.peerDeviceId === 'string' ? data.peerDeviceId : '';
    const deadline = typeof data.deadline === 'number' ? data.deadline : NaN;
    const event =
      data.event === 'created' || data.event === 'answered' || data.event === 'closed'
        ? data.event
        : null;
    if (!sessionId || !peerDeviceId || !Number.isFinite(deadline) || !event) {
      return errorJson(400, 'invalid_body');
    }

    const message = {
      type: 'session',
      sessionId,
      event,
      peerDeviceId,
      deadline,
      ts: Date.now(),
    };
    const sockets = this.state.getWebSockets();
    let delivered = 0;
    for (const socket of sockets) {
      if (this.send(socket, message)) delivered += 1;
    }
    if (delivered > 0) return json({ ok: true, delivered, queued: false });

    const inbox =
      (await this.state.storage.get<Record<string, InboxEntry>>(INBOX_KEY)) ?? {};
    const now = Date.now();
    inbox[`${sessionId}:${event}`] = {
      sessionId,
      event,
      peerDeviceId,
      deadline,
      queuedAt: now,
    };
    for (const [key, entry] of Object.entries(inbox)) {
      if (entry.deadline <= now) delete inbox[key];
    }
    const keys = Object.keys(inbox);
    if (keys.length > INBOX_MAX_ENTRIES) {
      keys.sort((a, b) => inbox[a].queuedAt - inbox[b].queuedAt);
      for (const key of keys.slice(0, keys.length - INBOX_MAX_ENTRIES)) delete inbox[key];
    }
    await this.state.storage.put(INBOX_KEY, inbox);
    await this.scheduleAlarm();
    return json({ ok: true, delivered: 0, queued: true });
  }

  /** 把收件箱里未过期的通知推给这个连接；推成功的删除，失败的留到下次。返回投递条数。 */
  private async flushInbox(ws: WebSocket): Promise<number> {
    const inbox = await this.state.storage.get<Record<string, InboxEntry>>(INBOX_KEY);
    if (!inbox) return 0;
    const now = Date.now();
    const remaining: Record<string, InboxEntry> = {};
    let sent = 0;
    for (const [key, entry] of Object.entries(inbox)) {
      if (entry.deadline <= now) continue;
      const ok = this.send(ws, {
        type: 'session',
        sessionId: entry.sessionId,
        event: entry.event,
        peerDeviceId: entry.peerDeviceId,
        deadline: entry.deadline,
        ts: Date.now(),
      });
      if (ok) sent += 1;
      else remaining[key] = entry;
    }
    if (Object.keys(remaining).length === 0) await this.state.storage.delete(INBOX_KEY);
    else await this.state.storage.put(INBOX_KEY, remaining);
    if (sent > 0) console.log(JSON.stringify({ evt: 'device.inbox_flushed', sent }));
    return sent;
  }

  /** 未过期的积压通知条数（ready 时告诉客户端是否该 sync）。 */
  private async pendingCount(): Promise<number> {
    const inbox = await this.state.storage.get<Record<string, InboxEntry>>(INBOX_KEY);
    if (!inbox) return 0;
    const now = Date.now();
    return Object.values(inbox).filter((entry) => entry.deadline > now).length;
  }

  private async rate(): Promise<Response> {
    const now = Date.now();
    const stored = await this.state.storage.get<RateState>(RATE_KEY);
    let windowStart = stored?.windowStart ?? now;
    let count = stored?.count ?? 0;
    if (now - windowStart >= SESSION_WINDOW_MS) {
      windowStart = now;
      count = 0;
    }
    if (count >= SESSION_LIMIT) {
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((windowStart + SESSION_WINDOW_MS - now) / 1000),
      );
      return json({ ok: false, error: 'rate_limited', retryAfterSeconds }, 429);
    }
    count += 1;
    await this.state.storage.put(RATE_KEY, { windowStart, count });
    return json({ ok: true, remaining: SESSION_LIMIT - count });
  }

  /** 强制下线（不吊销）：给每条连接发 kicked 再以 4001 关闭，可立刻重连；不动 D1 行与离线收件箱。 */
  private async kick(): Promise<Response> {
    const sockets = this.state.getWebSockets();
    for (const socket of sockets) {
      // 先发业务消息再关：客户端据此区分「被管理员踢下线」与网络掉线。
      this.send(socket, {
        type: 'kicked',
        code: 'kicked',
        message: '已被管理员强制下线，请重新连接',
        ts: Date.now(),
      });
      try {
        socket.close(4001, 'kicked');
      } catch {
      // 已经关了
      }
    }
    await this.state.storage.put(PRESENCE_KEY, 0);
    await this.scheduleAlarm();
    console.log(JSON.stringify({ evt: 'device.kicked', closed: sockets.length }));
    return json({ ok: true, closed: sockets.length });
  }

  private async revoke(): Promise<Response> {
    for (const socket of this.state.getWebSockets()) {
      try {
        socket.close(1001, 'device revoked');
      } catch {
      // 忽略
      }
    }
    await this.state.storage.deleteAll();
    await this.state.storage.deleteAlarm();
    return json({ ok: true });
  }

  /** 把「在线」投影到 D1 的 devices.last_seen 供 metrics 统计；连接时立即写，心跳按间隔节流。 */
  private async refreshLastSeen(deviceId: string | null, force = false): Promise<void> {
    if (!deviceId) return;
    const now = Date.now();
    if (!force && now - this.lastSeenWriteAt < LAST_SEEN_WRITE_INTERVAL_MS) return;
    this.lastSeenWriteAt = now;
    try {
      await this.env.DB.prepare('UPDATE devices SET last_seen = ? WHERE id = ? AND revoked_at IS NULL')
        .bind(now, deviceId)
        .run();
    } catch (error) {
      console.error(JSON.stringify({ evt: 'device.last_seen_failed', deviceId, error: String(error) }));
    }
  }

  private async touchPresence(force: boolean): Promise<void> {
    const now = Date.now();
    const stored = await this.state.storage.get<number>(PRESENCE_KEY);
    if (!force && typeof stored === 'number' && now - stored < PRESENCE_WRITE_INTERVAL_MS) return;
    await this.state.storage.put(PRESENCE_KEY, now);
  }

  private async scheduleAlarm(): Promise<void> {
    const now = Date.now();
    const sockets = this.state.getWebSockets().length;
    const inbox = (await this.state.storage.get<Record<string, InboxEntry>>(INBOX_KEY)) ?? {};
    let at: number | null = sockets > 0 ? now + ALARM_INTERVAL_MS : null;
    for (const entry of Object.values(inbox)) {
      const target = Math.max(now + 1000, entry.deadline);
      at = at === null ? target : Math.min(at, target);
    }
    if (at === null) {
      await this.state.storage.deleteAlarm();
      return;
    }
    await this.state.storage.setAlarm(at);
  }

  private send(ws: WebSocket, payload: unknown): boolean {
    try {
      ws.send(JSON.stringify(payload));
      return true;
    } catch (error) {
      console.warn(JSON.stringify({ evt: 'device.send_failed', error: String(error) }));
      return false;
    }
  }
}
