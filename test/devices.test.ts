import { SELF } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import {
  BASE_URL,
  authedHeaders,
  closeSocket,
  createDevice,
  listDevices,
  login,
  opaque,
  openDeviceSocket,
  postJson,
  randomPubkey,
  readJson,
  signUp,
  toBase64,
} from './helpers';

async function waitFor(predicate: () => Promise<boolean>, timeoutMs = 2000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

describe('设备接口', () => {
  it('新增设备返回固定形状，列表 online=false', async () => {
    const session = await signUp('dev1@example.com');
    const pubkey = randomPubkey();
    const device = await createDevice(session, '工作机', pubkey);

    expect(device.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(device.name).toBe('工作机');
    expect(device.pubkey).toBe(pubkey);
    expect(device.online).toBe(false);
    expect(device.lastSeen).toBeNull();
    expect(typeof device.createdAt).toBe('number');

    const devices = await listDevices(session);
    expect(devices.map((item) => item.id)).toContain(device.id);
  });

  it('公钥必须是 32 字节 base64，名字 1..64', async () => {
    const session = await signUp('dev2@example.com');
    const cases: { name: string; pubkey: string; error: string }[] = [
      { name: 'ok', pubkey: toBase64(new Uint8Array(31)), error: 'invalid_pubkey' },
      { name: 'ok', pubkey: 'not-base64!!', error: 'invalid_pubkey' },
      { name: '', pubkey: randomPubkey(), error: 'invalid_name' },
      { name: 'x'.repeat(65), pubkey: randomPubkey(), error: 'invalid_name' },
    ];
    for (const item of cases) {
      const response = await postJson(
        '/api/devices',
        { name: item.name, pubkey: item.pubkey },
        authedHeaders(session),
      );
      expect(response.status).toBe(400);
      expect((await readJson<{ error: string }>(response)).error).toBe(item.error);
    }
  });

  it('同账号重复公钥 409，不同账号可以各注册一份', async () => {
    const session = await signUp('dev3@example.com');
    const pubkey = randomPubkey();
    await createDevice(session, 'A', pubkey);

    const duplicate = await postJson('/api/devices', { name: 'B', pubkey }, authedHeaders(session));
    expect(duplicate.status).toBe(409);
    expect((await readJson<{ error: string }>(duplicate)).error).toBe('device_exists');

    const other = await signUp('dev3b@example.com');
    const second = await createDevice(other, 'A', pubkey);
    expect(second.pubkey).toBe(pubkey);
  });

  it('吊销后同一把公钥可以重新注册（历史行保留）', async () => {
    const session = await signUp('dev3c@example.com');
    const pubkey = randomPubkey();
    const first = await createDevice(session, '旧机器', pubkey);

    const revoked = await SELF.fetch(`${BASE_URL}/api/devices/${first.id}`, {
      method: 'DELETE',
      headers: authedHeaders(session),
    });
    expect(revoked.status).toBe(200);

    // 客户端重装/重配身份后仍是同一台机器：不能因为历史吊销行永久 device_exists。
    const again = await createDevice(session, '旧机器', pubkey);
    expect(again.id).not.toBe(first.id);
    expect(again.pubkey).toBe(pubkey);

    const live = await listDevices(session);
    expect(live.map((item) => item.id)).toContain(again.id);
    expect(live.map((item) => item.id)).not.toContain(first.id);
  });

  it('改名只作用于自己的设备', async () => {
    const session = await signUp('dev4@example.com');
    const device = await createDevice(session, '旧名');

    const renamed = await SELF.fetch(`${BASE_URL}/api/devices/${device.id}`, {
      method: 'PATCH',
      headers: authedHeaders(session),
      body: JSON.stringify({ name: '新名' }),
    });
    expect(renamed.status).toBe(200);
    const payload = await readJson<{ device: { name: string } }>(renamed);
    expect(payload.device.name).toBe('新名');

    const other = await signUp('dev4b@example.com');
    const denied = await SELF.fetch(`${BASE_URL}/api/devices/${device.id}`, {
      method: 'PATCH',
      headers: authedHeaders(other),
      body: JSON.stringify({ name: '黑' }),
    });
    expect(denied.status).toBe(404);
    expect((await readJson<{ error: string }>(denied)).error).toBe('device_not_found');
  });

  it('吊销后从列表消失、重复吊销 409、WS 与会合都被拒', async () => {
    const session = await signUp('dev5@example.com');
    const device = await createDevice(session, '待吊销');
    const target = await createDevice(session, '对端');

    const revoked = await SELF.fetch(`${BASE_URL}/api/devices/${device.id}`, {
      method: 'DELETE',
      headers: authedHeaders(session),
    });
    expect(revoked.status).toBe(200);
    expect((await listDevices(session)).map((item) => item.id)).not.toContain(device.id);

    const again = await SELF.fetch(`${BASE_URL}/api/devices/${device.id}`, {
      method: 'DELETE',
      headers: authedHeaders(session),
    });
    expect(again.status).toBe(409);
    expect((await readJson<{ error: string }>(again)).error).toBe('device_already_revoked');

    const wsAttempt = await SELF.fetch(`${BASE_URL}/api/devices/${device.id}/ws`, {
      headers: { Upgrade: 'websocket', cookie: session.cookie },
    });
    expect(wsAttempt.status).toBe(409);
    expect((await readJson<{ error: string }>(wsAttempt)).error).toBe('device_revoked');

    const sessionAttempt = await postJson(
      '/api/sessions',
      {
        initiatorDeviceId: device.id,
        targetDeviceId: target.id,
        candidates: ['udp:1.2.3.4:5000'],
        offer: opaque('x'),
      },
      authedHeaders(session),
    );
    expect(sessionAttempt.status).toBe(409);
    expect((await readJson<{ error: string }>(sessionAttempt)).error).toBe('device_revoked');
  });

  it('未登录 401、POST 缺 CSRF 403、非升级请求 426', async () => {
    const unauth = await SELF.fetch(`${BASE_URL}/api/devices`);
    expect(unauth.status).toBe(401);

    const session = await signUp('dev6@example.com');
    const noCsrf = await postJson(
      '/api/devices',
      { name: 'x', pubkey: randomPubkey() },
      { cookie: session.cookie },
    );
    expect(noCsrf.status).toBe(403);
    expect((await readJson<{ error: string }>(noCsrf)).error).toBe('csrf_invalid');

    const device = await createDevice(session, 'plain');
    const notUpgrade = await SELF.fetch(`${BASE_URL}/api/devices/${device.id}/ws`, {
      headers: { cookie: session.cookie },
    });
    expect(notUpgrade.status).toBe(426);
    expect((await readJson<{ error: string }>(notUpgrade)).error).toBe('upgrade_required');
  });

  it('离线删除只撤销目标设备绑定的登录', async () => {
    const email = 'revoke-device-session@example.com';
    const controller = await signUp(email);
    const hostSession = await login(email);
    const otherHostSession = await login(email);
    const host = await createDevice(controller, '离线目标');
    const otherHost = await createDevice(controller, '其他设备');
    const bind = (id: string, session: typeof controller) =>
      postJson(`/api/devices/${id}/login-session`, {}, authedHeaders(session));
    expect((await bind(host.id, hostSession)).status).toBe(200);
    expect((await bind(otherHost.id, otherHostSession)).status).toBe(200);
    expect((await bind(otherHost.id, hostSession)).status).toBe(409);

    const revoked = await SELF.fetch(`${BASE_URL}/api/devices/${host.id}`, {
      method: 'DELETE',
      headers: authedHeaders(controller),
    });
    expect(revoked.status).toBe(200);
    const devices = (session: typeof controller) =>
      SELF.fetch(`${BASE_URL}/api/devices`, { headers: authedHeaders(session) });
    expect((await devices(hostSession)).status).toBe(401);
    expect((await devices(otherHostSession)).status).toBe(200);
    expect((await devices(controller)).status).toBe(200);
    expect((await bind(host.id, await login(email))).status).toBe(409);
  });

  it('WS 连上即在线，断开即离线', async () => {
    const session = await signUp('dev7@example.com');
    const device = await createDevice(session, '在线机');

    const { ws } = await openDeviceSocket(device.id, session.cookie);
    try {
      const becameOnline = await waitFor(async () => {
        const listed = (await listDevices(session)).find((item) => item.id === device.id);
        return listed?.online === true;
      });
      expect(becameOnline).toBe(true);
    } finally {
      closeSocket(ws);
    }

    const becameOffline = await waitFor(async () => {
      const listed = (await listDevices(session)).find((item) => item.id === device.id);
      return listed?.online === false;
    });
    expect(becameOffline).toBe(true);
  });
});
