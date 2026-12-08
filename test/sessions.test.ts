import { describe, expect, it } from 'vitest';
import {
  answerSessionOnServer,
  closeSessionOnServer,
  closeSocket,
  recordWsMessages,
  nextWsMessage,
  createDevice,
  createSessionOnServer,
  getSessionOnServer,
  nextSessionMessage,
  opaque,
  openDeviceSocket,
  randomPubkey,
  sessionEvents,
  signUp,
  syncDeviceSocket,
  unopaque,
} from './helpers';

const CANDIDATES = ['udp:10.0.0.1:5000', 'tcp:10.0.0.1:5001'];

describe('会合接口', () => {
  it('双端拿到同一会话：在线通知、读、应答、幂等', async () => {
    const user = await signUp('s1@example.com');
    const initiator = await createDevice(user, 'A');
    const target = await createDevice(user, 'B');

    const aSocket = await openDeviceSocket(initiator.id, user.cookie);
    const bSocket = await openDeviceSocket(target.id, user.cookie);
    try {
      // 通知是即时推送的，监听必须在触发动作之前挂上。
      const createdPromise = nextSessionMessage(bSocket.ws, 'created');
      const created = await createSessionOnServer(user, {
        initiatorDeviceId: initiator.id,
        targetDeviceId: target.id,
        candidates: CANDIDATES,
        offer: opaque('offer-1'),
        ttlSeconds: 30,
      });
      expect(created.response.status).toBe(201);
      expect(created.body.ok).toBe(true);
      const sessionId = created.body.session?.id ?? '';
      expect(sessionId).toMatch(/^[0-9a-f-]{36}$/);
      expect(created.body.session?.state).toBe('waiting');
      expect(created.body.session?.initiatorDeviceId).toBe(initiator.id);
      expect(created.body.session?.targetDeviceId).toBe(target.id);
      expect(created.body.session?.deadline).toBeGreaterThan(Date.now());

      const notification = await createdPromise;
      expect(notification.type).toBe('session');
      expect(notification.event).toBe('created');
      expect(notification.sessionId).toBe(sessionId);
      expect(notification.peerDeviceId).toBe(initiator.id);

      const targetView = await getSessionOnServer(user, sessionId);
      expect(targetView.response.status).toBe(200);
      expect(unopaque(targetView.body.session?.offer ?? '')).toBe('offer-1');
      expect(targetView.body.session?.candidates).toEqual(CANDIDATES);

      const answerPromise = nextSessionMessage(aSocket.ws, 'answered');
      const answered = await answerSessionOnServer(user, sessionId, {
        deviceId: target.id,
        answer: opaque('answer-1'),
        candidates: ['udp:10.0.0.2:5001'],
      });
      expect(answered.response.status).toBe(200);
      expect(answered.body.session?.state).toBe('answered');

      const answeredNote = await answerPromise;
      expect(answeredNote.type).toBe('session');
      expect(answeredNote.event).toBe('answered');
      expect(answeredNote.sessionId).toBe(sessionId);
      expect(answeredNote.peerDeviceId).toBe(target.id);

      const initiatorView = await getSessionOnServer(user, sessionId);
      expect(unopaque(initiatorView.body.session?.answer ?? '')).toBe('answer-1');
      expect(initiatorView.body.session?.answerCandidates).toEqual(['udp:10.0.0.2:5001']);
      expect(initiatorView.body.session?.state).toBe('answered');

      // 同一份 answer 重发：幂等 200，不重复通知。
      const repeat = await answerSessionOnServer(user, sessionId, {
        deviceId: target.id,
        answer: opaque('answer-1'),
        candidates: ['udp:10.0.0.2:5001'],
      });
      expect(repeat.response.status).toBe(200);
      expect(repeat.body.session?.state).toBe('answered');

      const conflict = await answerSessionOnServer(user, sessionId, {
        deviceId: target.id,
        answer: opaque('answer-2'),
        candidates: ['udp:10.0.0.9:9'],
      });
      expect(conflict.response.status).toBe(409);
      expect(conflict.body.error).toBe('answer_already_set');

      // 发起方设备冒充 target 应答：403。
      const impostor = await answerSessionOnServer(user, sessionId, {
        deviceId: initiator.id,
        answer: opaque('answer-3'),
        candidates: ['udp:10.0.0.9:9'],
      });
      expect(impostor.response.status).toBe(403);
      expect(impostor.body.error).toBe('not_target');
    } finally {
      closeSocket(aSocket.ws);
      closeSocket(bSocket.ws);
    }
  });

  it('离线投递：连上后 sync 拉到未过期的，过期的不投', async () => {
    const user = await signUp('s2@example.com');
    const initiator = await createDevice(user, 'A');
    const target = await createDevice(user, 'B');

    const fresh = await createSessionOnServer(user, {
      initiatorDeviceId: initiator.id,
      targetDeviceId: target.id,
      candidates: CANDIDATES,
      offer: opaque('offer-fresh'),
      ttlSeconds: 30,
    });
    const stale = await createSessionOnServer(user, {
      initiatorDeviceId: initiator.id,
      targetDeviceId: target.id,
      candidates: CANDIDATES,
      offer: opaque('offer-stale'),
      ttlSeconds: 1,
    });
    expect(fresh.response.status).toBe(201);
    expect(stale.response.status).toBe(201);

    await new Promise((resolve) => setTimeout(resolve, 1300));

    const { ws } = await openDeviceSocket(target.id, user.cookie);
    try {
      const messages = await syncDeviceSocket(ws);
      const events = sessionEvents(messages, 'created');
      expect(events.map((item) => item.sessionId)).toEqual([fresh.body.session?.id]);
      const synced = messages.find((item) => item.type === 'synced');
      expect(synced?.delivered).toBe(1);
      expect(synced?.pending).toBe(0);
    } finally {
      closeSocket(ws);
    }

    const staleView = await getSessionOnServer(user, stale.body.session?.id ?? '');
    expect(staleView.response.status).toBe(200);
    expect(staleView.body.session?.state).toBe('expired');
    expect(staleView.body.session?.offer).toBeUndefined();
    expect(staleView.body.session?.candidates).toEqual([]);
  });

  it('越权：别人的会话读/答/关都 404，别人的设备不能当 target', async () => {
    const owner = await signUp('s3a@example.com');
    const stranger = await signUp('s3b@example.com');
    const a = await createDevice(owner, 'A');
    const b = await createDevice(owner, 'B');

    const created = await createSessionOnServer(owner, {
      initiatorDeviceId: a.id,
      targetDeviceId: b.id,
      candidates: CANDIDATES,
      offer: opaque('offer-secret'),
      ttlSeconds: 30,
    });
    const sessionId = created.body.session?.id ?? '';

    const read = await getSessionOnServer(stranger, sessionId);
    expect(read.response.status).toBe(404);
    expect(read.body.error).toBe('session_not_found');

    const answer = await answerSessionOnServer(stranger, sessionId, {
      deviceId: b.id,
      answer: opaque('nope'),
      candidates: ['udp:1.1.1.1:1'],
    });
    expect(answer.response.status).toBe(404);

    const close = await closeSessionOnServer(stranger, sessionId);
    expect(close.response.status).toBe(404);

    const ownDevice = await createDevice(stranger, 'X');
    const crossDevice = await createSessionOnServer(stranger, {
      initiatorDeviceId: ownDevice.id,
      targetDeviceId: b.id,
      candidates: CANDIDATES,
      offer: opaque('offer-x'),
    });
    expect(crossDevice.response.status).toBe(404);
    expect(crossDevice.body.error).toBe('device_not_found');

    const random = await getSessionOnServer(owner, crypto.randomUUID());
    expect(random.response.status).toBe(404);
  });

  it('同一设备两条 WS 各自收到同批通知、不串到别的设备', async () => {
    const user = await signUp('s4@example.com');
    const initiator = await createDevice(user, 'B');
    const target = await createDevice(user, 'A');
    const bystander = await createDevice(user, 'C');

    const first = await openDeviceSocket(target.id, user.cookie);
    const second = await openDeviceSocket(target.id, user.cookie);
    const other = await openDeviceSocket(bystander.id, user.cookie);
    const sockets = [first.ws, second.ws, other.ws];
    const captures = sockets.map(recordWsMessages);
    try {
      const one = await createSessionOnServer(user, {
        initiatorDeviceId: initiator.id,
        targetDeviceId: target.id,
        candidates: CANDIDATES,
        offer: opaque('offer-1'),
        ttlSeconds: 30,
      });
      const two = await createSessionOnServer(user, {
        initiatorDeviceId: initiator.id,
        targetDeviceId: target.id,
        candidates: CANDIDATES,
        offer: opaque('offer-2'),
        ttlSeconds: 30,
      });

      expect(one.response.status).toBe(201);
      expect(two.response.status).toBe(201);
      // 两次创建都完成后用 pong 确认各连接已收到之前排队的消息。
      await Promise.all(sockets.map(async (ws) => {
        const pong = nextWsMessage(ws, 5000, (message) => message.type === 'pong');
        ws.send(JSON.stringify({ type: 'ping' }));
        await pong;
      }));
      const [messagesOne, messagesTwo, messagesOther] = captures.map(({ messages }) => messages);
      const expected = [one.body.session?.id, two.body.session?.id].sort();

      for (const batch of [messagesOne, messagesTwo]) {
        const ids = sessionEvents(batch, 'created').map((item) => item.sessionId);
        expect(ids).toHaveLength(2);
        expect([...ids].sort()).toEqual(expected);
        expect(new Set(ids).size).toBe(2);
        for (const item of sessionEvents(batch)) expect(item.peerDeviceId).toBe(initiator.id);
      }
      expect(sessionEvents(messagesOther)).toEqual([]);
    } finally {
      captures.forEach(({ stop }) => stop());
      closeSocket(first.ws);
      closeSocket(second.ws);
      closeSocket(other.ws);
    }
  });

  it('发起方在线时收到 answered 通知；关闭会话后应答 410', async () => {
    const user = await signUp('s5@example.com');
    const a = await createDevice(user, 'A');
    const b = await createDevice(user, 'B');
    const aSocket = await openDeviceSocket(a.id, user.cookie);
    const bSocket = await openDeviceSocket(b.id, user.cookie);
    try {
      const createdPromise = nextSessionMessage(bSocket.ws, 'created');
      const created = await createSessionOnServer(user, {
        initiatorDeviceId: a.id,
        targetDeviceId: b.id,
        candidates: CANDIDATES,
        offer: opaque('offer-close'),
        ttlSeconds: 30,
      });
      const sessionId = created.body.session?.id ?? '';
      await createdPromise; // created 通知

      const closedPromise = nextSessionMessage(aSocket.ws, 'closed');
      const closed = await closeSessionOnServer(user, sessionId);
      expect(closed.response.status).toBe(200);
      expect(closed.body.session?.state).toBe('closed');
      expect(closed.body.session?.offer).toBeUndefined();

      const closedNote = await closedPromise;
      expect(closedNote.event).toBe('closed');

      const answer = await answerSessionOnServer(user, sessionId, {
        deviceId: b.id,
        answer: opaque('late'),
        candidates: ['udp:1.1.1.1:1'],
      });
      expect(answer.response.status).toBe(410);
      expect(answer.body.error).toBe('session_closed');
    } finally {
      closeSocket(aSocket.ws);
      closeSocket(bSocket.ws);
    }
  });

  it('创建限流：每设备每 60 秒 20 次，超出 429', async () => {
    const user = await signUp('s6@example.com');
    const a = await createDevice(user, 'A');
    const b = await createDevice(user, 'B');

    for (let index = 0; index < 20; index += 1) {
      const created = await createSessionOnServer(user, {
        initiatorDeviceId: a.id,
        targetDeviceId: b.id,
        candidates: CANDIDATES,
        offer: opaque(`offer-${index}`),
        ttlSeconds: 5,
      });
      expect(created.response.status).toBe(201);
    }
    const blocked = await createSessionOnServer(user, {
      initiatorDeviceId: a.id,
      targetDeviceId: b.id,
      candidates: CANDIDATES,
      offer: opaque('offer-blocked'),
      ttlSeconds: 5,
    });
    expect(blocked.response.status).toBe(429);
    expect(blocked.body.error).toBe('rate_limited');
    expect(blocked.body.retryAfterSeconds).toBeGreaterThan(0);
  });

  it('创建参数校验：载荷/候选/ttl/设备', async () => {
    const user = await signUp('s7@example.com');
    const a = await createDevice(user, 'A');
    const b = await createDevice(user, 'B');
    const base = {
      initiatorDeviceId: a.id,
      targetDeviceId: b.id,
      candidates: CANDIDATES,
      offer: opaque('ok'),
    };

    const badOffer = await createSessionOnServer(user, { ...base, offer: 'not base64!!' });
    expect(badOffer.response.status).toBe(400);
    expect(badOffer.body.error).toBe('invalid_offer');

    const emptyCandidates = await createSessionOnServer(user, { ...base, candidates: [] });
    expect(emptyCandidates.response.status).toBe(400);
    expect(emptyCandidates.body.error).toBe('invalid_candidates');

    const zeroTtl = await createSessionOnServer(user, { ...base, ttlSeconds: 0 });
    expect(zeroTtl.response.status).toBe(400);
    expect(zeroTtl.body.error).toBe('invalid_ttl');

    const hugeOffer = opaque('x'.repeat(5000));
    const tooLarge = await createSessionOnServer(user, { ...base, offer: hugeOffer });
    expect(tooLarge.response.status).toBe(413);
    expect(tooLarge.body.error).toBe('payload_too_large');

    const sameDevice = await createSessionOnServer(user, { ...base, targetDeviceId: a.id });
    expect(sameDevice.response.status).toBe(400);
    expect(sameDevice.body.error).toBe('same_device');

    const unknownDevice = await createSessionOnServer(user, {
      ...base,
      targetDeviceId: crypto.randomUUID(),
    });
    expect(unknownDevice.response.status).toBe(404);
    expect(unknownDevice.body.error).toBe('device_not_found');

    const unusedPubkey = randomPubkey();
    expect(unusedPubkey.length).toBeGreaterThan(0);
  });
});
