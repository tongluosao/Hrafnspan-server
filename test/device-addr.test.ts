import { SELF } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import {
  BASE_URL,
  authedHeaders,
  closeSocket,
  createDevice,
  createSessionOnServer,
  answerSessionOnServer,
  getDevice,
  listDevices,
  nextWsMessage,
  opaque,
  openDeviceSocket,
  postJson,
  randomPubkey,
  readJson,
  signUp,
} from './helpers';

describe('设备可直连地址', () => {
  it('新设备默认没有地址，字段形状固定', async () => {
    const session = await signUp('addr1@example.com');
    const device = await createDevice(session, '默认设备');
    expect(device.addr).toBeNull();
    expect(device.endpoints).toEqual([]);
    expect(device.last_addr).toBeNull();
    expect(device.addrUpdatedAt).toBeNull();

    const listed = (await listDevices(session)).find((item) => item.id === device.id);
    expect(listed?.addr).toBeNull();
    expect(listed?.endpoints).toEqual([]);
  });

  it('WS 握手 query 上报后，列表与单设备接口都能读到', async () => {
    const session = await signUp('addr2@example.com');
    const device = await createDevice(session, '上报机');

    const { ws } = await openDeviceSocket(
      device.id,
      session.cookie,
      '?addr=192.168.1.20:9500&endpoints=10.0.0.5:9500,192.168.1.20:9600',
    );
    try {
      const ready = await nextWsMessage(ws);
      expect(ready.type).toBe('ready');

      const listed = (await listDevices(session)).find((item) => item.id === device.id);
      expect(listed?.addr).toBe('192.168.1.20:9500');
      expect(listed?.endpoints).toEqual([
        '192.168.1.20:9500',
        '10.0.0.5:9500',
        '192.168.1.20:9600',
      ]);
      expect(listed?.last_addr).toBe('192.168.1.20:9500');
      expect(typeof listed?.addrUpdatedAt).toBe('number');

      const single = await getDevice(session, device.id);
      expect(single.response.status).toBe(200);
      expect(single.body.device?.addr).toBe('192.168.1.20:9500');
    } finally {
      closeSocket(ws);
    }
  });

  it('心跳可顺带上报地址；独立 addr 消息可更新，非法地址被拒且不覆盖旧值', async () => {
    const session = await signUp('addr3@example.com');
    const device = await createDevice(session, '换网卡');

    const { ws } = await openDeviceSocket(device.id, session.cookie);
    try {
      expect((await nextWsMessage(ws)).type).toBe('ready');

      ws.send(JSON.stringify({ type: 'ping', ts: 123, addr: '10.0.0.9:9700' }));
      const pong = await nextWsMessage(ws);
      expect(pong.type).toBe('pong');
      expect(pong.ts).toBe(123);
      let listed = (await listDevices(session)).find((item) => item.id === device.id);
      expect(listed?.addr).toBe('10.0.0.9:9700');

      // 回环、0.0.0.0、非 ip:port 都不接受，旧值保持不变。
      for (const bad of ['not-an-addr', '127.0.0.1:9500', '0.0.0.0:9500', 'udp:1.2.3.4:5000']) {
        ws.send(JSON.stringify({ type: 'addr', addr: bad }));
        const rejected = await nextWsMessage(ws);
        expect(rejected.type).toBe('error');
        expect(rejected.code).toBe('invalid_addr');
        listed = (await listDevices(session)).find((item) => item.id === device.id);
        expect(listed?.addr, bad).toBe('10.0.0.9:9700');
      }

      ws.send(
        JSON.stringify({ type: 'addr', endpoints: ['203.0.113.9:9800', '192.168.1.21:9801'] }),
      );
      const ack = await nextWsMessage(ws);
      expect(ack.type).toBe('addr_ack');
      expect(ack.addr).toBe('203.0.113.9:9800');
      expect(ack.endpoints).toEqual(['203.0.113.9:9800', '192.168.1.21:9801']);
      listed = (await listDevices(session)).find((item) => item.id === device.id);
      expect(listed?.addr).toBe('203.0.113.9:9800');
      expect(listed?.last_addr).toBe('203.0.113.9:9800');
    } finally {
      closeSocket(ws);
    }
  });

  it('会话建立时把双方 candidates 记为各自的最近地址', async () => {
    const session = await signUp('addr4@example.com');
    const initiator = await createDevice(session, '发起端');
    const target = await createDevice(session, '被控端');

    const created = await createSessionOnServer(session, {
      initiatorDeviceId: initiator.id,
      targetDeviceId: target.id,
      candidates: ['192.168.1.30:9500', 'udp:203.0.113.7:5010'],
      offer: opaque('offer'),
      ttlSeconds: 45,
    });
    expect(created.response.status).toBe(201);

    let devices = await listDevices(session);
    expect(devices.find((item) => item.id === initiator.id)?.addr).toBe('192.168.1.30:9500');
    expect(devices.find((item) => item.id === initiator.id)?.endpoints).toEqual([
      '192.168.1.30:9500',
    ]);
    expect(devices.find((item) => item.id === target.id)?.addr).toBeNull();

    const answered = await answerSessionOnServer(session, created.body.session?.id ?? '', {
      deviceId: target.id,
      answer: opaque('answer'),
      candidates: ['10.1.1.2:9600'],
    });
    expect(answered.response.status).toBe(200);

    devices = await listDevices(session);
    expect(devices.find((item) => item.id === target.id)?.addr).toBe('10.1.1.2:9600');
  });

  it('只对当前账号可见：他人设备列表不可见、单设备 404', async () => {
    const owner = await signUp('addr5a@example.com');
    const device = await createDevice(owner, '有地址');
    const { ws } = await openDeviceSocket(device.id, owner.cookie, '?addr=192.168.1.40:9500');
    try {
      expect((await nextWsMessage(ws)).type).toBe('ready');
    } finally {
      closeSocket(ws);
    }

    const other = await signUp('addr5b@example.com');
    expect((await listDevices(other)).some((item) => item.id === device.id)).toBe(false);
    const denied = await getDevice(other, device.id);
    expect(denied.response.status).toBe(404);
    expect(denied.body.error).toBe('device_not_found');
  });

  it('未登录 401；写操作缺 CSRF 403', async () => {
    const unauthList = await SELF.fetch(`${BASE_URL}/api/devices`);
    expect(unauthList.status).toBe(401);
    const unauthOne = await SELF.fetch(`${BASE_URL}/api/devices/whatever`);
    expect(unauthOne.status).toBe(401);

    const session = await signUp('addr6@example.com');
    const noCsrf = await postJson(
      '/api/devices',
      { name: 'x', pubkey: randomPubkey() },
      { cookie: session.cookie },
    );
    expect(noCsrf.status).toBe(403);
    expect((await readJson<{ error: string }>(noCsrf)).error).toBe('csrf_invalid');
  });

  it('吊销后地址不再对外返回', async () => {
    const session = await signUp('addr7@example.com');
    const device = await createDevice(session, '待吊销');
    const { ws } = await openDeviceSocket(device.id, session.cookie, '?addr=192.168.1.50:9500');
    try {
      expect((await nextWsMessage(ws)).type).toBe('ready');
    } finally {
      closeSocket(ws);
    }

    const revoked = await SELF.fetch(`${BASE_URL}/api/devices/${device.id}`, {
      method: 'DELETE',
      headers: authedHeaders(session),
    });
    expect(revoked.status).toBe(200);
    expect((await getDevice(session, device.id)).response.status).toBe(404);
    expect((await listDevices(session)).some((item) => item.id === device.id)).toBe(false);
  });
});
