import { SELF } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import {
  BASE_URL,
  answerSessionOnServer,
  authedHeaders,
  closeSocket,
  createDevice,
  createSessionOnServer,
  getSessionOnServer,
  nextSessionMessage,
  nextWsMessage,
  opaque,
  openDeviceSocket,
  postJson,
  readJson,
  signUp,
} from './helpers';

async function waitFor(predicate: () => Promise<boolean>, timeoutMs = 2000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

interface CloseInfo {
  code: number;
  reason: string;
}

/** 等 close 事件：服务端踢人时用 4001，正常关闭是 1000，这里要拿到真实值。 */
function waitForClose(ws: WebSocket, timeoutMs = 3000): Promise<CloseInfo> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.removeEventListener('close', onClose);
      reject(new Error('ws close timeout'));
    }, timeoutMs);
    function onClose(event: Event) {
      clearTimeout(timer);
      ws.removeEventListener('close', onClose);
      const closeEvent = event as CloseEvent;
      resolve({ code: closeEvent.code, reason: closeEvent.reason });
    }
    ws.addEventListener('close', onClose);
  });
}

async function presenceOnline(
  session: Awaited<ReturnType<typeof signUp>>,
  deviceId: string,
): Promise<boolean> {
  const response = await SELF.fetch(`${BASE_URL}/api/devices/${deviceId}`, {
    headers: { cookie: session.cookie },
  });
  const body = await readJson<{ device?: { online: boolean } }>(response);
  return body.device?.online === true;
}

interface Queue {
  next(predicate: (message: Record<string, unknown>) => boolean, timeoutMs?: number): Promise<Record<string, unknown>>;
}

/** 消息可能在任何 await 之间到达：用常驻监听 + 队列收集，避免「消息先到、监听后挂」的竞态。 */
function queueMessages(ws: WebSocket): Queue {
  const received: Record<string, unknown>[] = [];
  const waiters: { predicate: (message: Record<string, unknown>) => boolean; resolve: (m: Record<string, unknown>) => void }[] = [];
  ws.addEventListener('message', (event) => {
    const message = JSON.parse(String(event.data)) as Record<string, unknown>;
    received.push(message);
    for (const waiter of [...waiters]) {
      if (waiter.predicate(message)) {
        waiters.splice(waiters.indexOf(waiter), 1);
        waiter.resolve(message);
      }
    }
  });
  return {
    next(predicate, timeoutMs = 3000) {
      const existing = received.find(predicate);
      if (existing) {
        received.splice(received.indexOf(existing), 1);
        return Promise.resolve(existing);
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          waiters.splice(waiters.findIndex((item) => item.resolve === onResolve), 1);
          reject(new Error('ws queued message timeout'));
        }, timeoutMs);
        function onResolve(message: Record<string, unknown>) {
          clearTimeout(timer);
          resolve(message);
        }
        waiters.push({ predicate, resolve: onResolve });
      });
    },
  };
}

describe('强制下线', () => {
  it('踢设备：DO 主动发 kicked 并以 4001 关闭连接，在线状态回到离线', async () => {
    const session = await signUp('kick-dev1@example.com');
    const device = await createDevice(session, '要被踢的机器');
    const { ws } = await openDeviceSocket(device.id, session.cookie);
    try {
      const ready = await nextWsMessage(ws);
      expect(ready.type).toBe('ready');

      const messages: string[] = [];
      ws.addEventListener('message', (event) => messages.push(String(event.data)));
      const closedPromise = waitForClose(ws);

      const kick = await SELF.fetch(`${BASE_URL}/api/devices/${device.id}/kick`, {
        method: 'POST',
        headers: authedHeaders(session),
      });
      expect(kick.status).toBe(200);
      const payload = await readJson<{ ok: boolean; closed: number }>(kick);
      expect(payload.closed).toBe(1);

      const closed = await closedPromise;
      expect(closed.code).toBe(4001);
      expect(messages.join('\n')).toContain('kicked');

      const becameOffline = await waitFor(async () => !(await presenceOnline(session, device.id)));
      expect(becameOffline).toBe(true);
    } finally {
      closeSocket(ws);
    }
  });

  it('踢设备：未登录 401、缺 CSRF 403、别人的设备 404', async () => {
    const session = await signUp('kick-dev2@example.com');
    const device = await createDevice(session, '在线机');

    const unauth = await SELF.fetch(`${BASE_URL}/api/devices/${device.id}/kick`, { method: 'POST' });
    expect(unauth.status).toBe(401);

    const noCsrf = await SELF.fetch(`${BASE_URL}/api/devices/${device.id}/kick`, {
      method: 'POST',
      headers: { cookie: session.cookie },
    });
    expect(noCsrf.status).toBe(403);
    expect((await readJson<{ error: string }>(noCsrf)).error).toBe('csrf_invalid');

    const other = await signUp('kick-dev2b@example.com');
    const denied = await SELF.fetch(`${BASE_URL}/api/devices/${device.id}/kick`, {
      method: 'POST',
      headers: authedHeaders(other),
    });
    expect(denied.status).toBe(404);
    expect((await readJson<{ error: string }>(denied)).error).toBe('device_not_found');

    // 没人在线时踢也返回 200（closed: 0），前端不必区分在线/离线。
    const offline = await SELF.fetch(`${BASE_URL}/api/devices/${device.id}/kick`, {
      method: 'POST',
      headers: authedHeaders(session),
    });
    expect(offline.status).toBe(200);
    expect((await readJson<{ closed: number }>(offline)).closed).toBe(0);
  });

  it('踢会话：两端收到 closed，旧会话应答 410，列表显示 closed', async () => {
    const session = await signUp('kick-session@example.com');
    const initiator = await createDevice(session, '发起机');
    const target = await createDevice(session, '目标机');

    const { ws: wsA } = await openDeviceSocket(initiator.id, session.cookie);
    const { ws: wsB } = await openDeviceSocket(target.id, session.cookie);
    try {
      const queueA = queueMessages(wsA);
      const queueB = queueMessages(wsB);

      const created = await createSessionOnServer(session, {
        initiatorDeviceId: initiator.id,
        targetDeviceId: target.id,
        candidates: ['203.0.113.10:5010'],
        offer: opaque('offer-payload'),
      });
      expect(created.response.status).toBe(201);
      const sessionId = created.body.session?.id ?? '';
      expect(sessionId).not.toBe('');

      // 目标设备会收到 created。
      const createdEvent = await queueB.next((message) => message.type === 'session' && message.event === 'created');
      expect(createdEvent.sessionId).toBe(sessionId);

      let closedA: Record<string, unknown> | undefined;
      let closedB: Record<string, unknown> | undefined;
      const waitA = queueA.next((message) => message.type === 'session' && message.event === 'closed').then((m) => (closedA = m));
      const waitB = queueB.next((message) => message.type === 'session' && message.event === 'closed').then((m) => (closedB = m));

      const kick = await SELF.fetch(`${BASE_URL}/api/sessions/${sessionId}/kick`, {
        method: 'POST',
        headers: authedHeaders(session),
      });
      expect(kick.status).toBe(200);
      const kicked = await readJson<{ session: { state: string; offer?: string } }>(kick);
      expect(kicked.session.state).toBe('closed');
      expect(kicked.session.offer).toBeUndefined();

      await Promise.all([waitA, waitB]);
      expect(closedA?.sessionId).toBe(sessionId);
      expect(closedB?.sessionId).toBe(sessionId);

      const answered = await answerSessionOnServer(session, sessionId, {
        deviceId: target.id,
        answer: opaque('late-answer'),
        candidates: ['203.0.113.11:5020'],
      });
      expect(answered.response.status).toBe(410);
      expect(answered.body.error).toBe('session_closed');

      const read = await getSessionOnServer(session, sessionId);
      expect(read.body.session?.state).toBe('closed');

      // 重复踢幂等：仍 200，不再重复通知。
      const again = await SELF.fetch(`${BASE_URL}/api/sessions/${sessionId}/kick`, {
        method: 'POST',
        headers: authedHeaders(session),
      });
      expect(again.status).toBe(200);
      expect((await readJson<{ alreadyClosed?: boolean }>(again)).alreadyClosed).toBe(true);

      const listed = await SELF.fetch(BASE_URL + '/api/sessions', { headers: { cookie: session.cookie } });
      expect(listed.status).toBe(200);
      const index = await readJson<{ sessions: { id: string; state: string }[] }>(listed);
      expect(index.sessions.some((item) => item.id === sessionId && item.state === 'closed')).toBe(true);
    } finally {
      closeSocket(wsA);
      closeSocket(wsB);
    }
  });

  it('会话接口权限：未登录 401、缺 CSRF 403、别人的会话 404', async () => {
    const session = await signUp('kick-perm@example.com');
    const initiator = await createDevice(session, 'A');
    const target = await createDevice(session, 'B');
    const created = await createSessionOnServer(session, {
      initiatorDeviceId: initiator.id,
      targetDeviceId: target.id,
      candidates: ['203.0.113.20:6010'],
      offer: opaque('x'),
    });
    const sessionId = created.body.session?.id ?? '';

    const unauth = await SELF.fetch(`${BASE_URL}/api/sessions/${sessionId}/kick`, { method: 'POST' });
    expect(unauth.status).toBe(401);

    const noCsrf = await postJson(`/api/sessions/${sessionId}/kick`, {}, { cookie: session.cookie });
    expect(noCsrf.status).toBe(403);

    const other = await signUp('kick-perm2@example.com');
    const denied = await postJson(
      `/api/sessions/${sessionId}/kick`,
      {},
      authedHeaders(other),
    );
    expect(denied.status).toBe(404);
    expect((await readJson<{ error: string }>(denied)).error).toBe('session_not_found');
  });
});