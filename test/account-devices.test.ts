/**
 * GET /api/account/devices 与 /api/account/devices/{id}。
 * 同文件共享 D1：首个注册账号由 bootstrap 写成管理员；isolatedStorage 保证用例隔离。
 */
import { SELF } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  BASE_URL,
  authedHeaders,
  createDevice,
  postJson,
  randomPubkey,
  readJson,
  signUp,
} from './helpers';
import type { LoginResult } from './helpers';

interface AccountDevice {
  id: string;
  name: string;
  pubkeyFingerprint: string;
  createdAt: number;
  lastSeen: number | null;
  online: boolean;
  revoked: boolean;
  revokedAt: number | null;
  email: string | null;
}

interface AccountDevicesBody {
  ok: boolean;
  scope: 'self' | 'all';
  devices: AccountDevice[];
  page: number;
  pageSize: number;
  total: number;
  hasMore: boolean;
  error?: string;
}

interface AccountDeviceBody {
  ok: boolean;
  device?: AccountDevice;
  error?: string;
}

let admin: LoginResult;
let member: LoginResult;

beforeAll(async () => {
  admin = await signUp('acct-admin@example.com');
  member = await signUp('acct-member@example.com');
  expect(admin.body.user?.role).toBe('admin');
  expect(member.body.user?.role).toBe('user');
});

function getAccountDevices(session: LoginResult | null, query = ''): Promise<Response> {
  return SELF.fetch(BASE_URL + '/api/account/devices' + query, session ? { headers: { cookie: session.cookie } } : {});
}

async function listAccountDevices(
  session: LoginResult | null,
  query = '',
): Promise<{ response: Response; body: AccountDevicesBody }> {
  const response = await getAccountDevices(session, query);
  return { response, body: await readJson<AccountDevicesBody>(response) };
}

async function getAccountDevice(
  session: LoginResult,
  deviceId: string,
): Promise<{ response: Response; body: AccountDeviceBody }> {
  const response = await SELF.fetch(`${BASE_URL}/api/account/devices/${deviceId}`, {
    headers: { cookie: session.cookie },
  });
  return { response, body: await readJson<AccountDeviceBody>(response) };
}

/** 与服务端同一定义：sha256(32 字节公钥) 的小写 hex，前缀 sha256:。 */
async function expectedFingerprint(pubkey: string): Promise<string> {
  const bytes = Uint8Array.from(atob(pubkey), (char) => char.charCodeAt(0));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  const hex = [...digest].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return `sha256:${hex}`;
}

describe('账号设备表 GET /api/account/devices', () => {
  it('未登录 401 unauthorized，写方法 405 / 缺 CSRF 403', async () => {
    const unauth = await getAccountDevices(null);
    expect(unauth.status).toBe(401);
    expect((await readJson<{ error: string }>(unauth)).error).toBe('unauthorized');

    const withCsrf = await postJson('/api/account/devices', {}, authedHeaders(member));
    expect(withCsrf.status).toBe(405);
    expect((await readJson<{ error: string }>(withCsrf)).error).toBe('method_not_allowed');

    // 写方法先过 CSRF 才到 handler：没有令牌一律 403，不泄露 405。
    const noCsrf = await postJson('/api/account/devices', {}, { cookie: member.cookie });
    expect(noCsrf.status).toBe(403);
    expect((await readJson<{ error: string }>(noCsrf)).error).toBe('csrf_invalid');
  });

  it('只列自己的设备：形状、指纹可复算、分页字段与审计同形', async () => {
    const first = await createDevice(member, '笔记本');
    const second = await createDevice(member, '台式机');
    await createDevice(admin, '管理员的机器');

    const { response, body } = await listAccountDevices(member);
    expect(response.status).toBe(200);
    expect(body.ok).toBe(true);
    // member 不是管理员 -> 只能看自己
    expect(body.scope).toBe('self');
    expect(body.page).toBe(1);
    expect(body.pageSize).toBe(50);
    expect(body.total).toBe(2);
    expect(body.hasMore).toBe(false);

    const ids = body.devices.map((item) => item.id);
    expect(ids.sort()).toEqual([first.id, second.id].sort());

    for (const device of body.devices) {
      expect(Object.keys(device).sort()).toEqual(
        [
          'createdAt',
          'email',
          'id',
          'lastSeen',
          'name',
          'online',
          'pubkeyFingerprint',
          'revoked',
          'revokedAt',
        ].sort(),
      );
      expect(device.email).toBe('acct-member@example.com');
      expect(device.revoked).toBe(false);
      expect(device.revokedAt).toBeNull();
      expect(device.online).toBe(false);
      expect(device.lastSeen).toBeNull();
      expect(typeof device.createdAt).toBe('number');
    }

    const laptop = body.devices.find((item) => item.id === first.id)!;
    expect(laptop.pubkeyFingerprint).toBe(await expectedFingerprint(first.pubkey));
    expect(laptop.pubkeyFingerprint).toMatch(/^sha256:[0-9a-f]{64}$/);
    // 新设备在前：createdAt 非递增
    for (let i = 1; i < body.devices.length; i += 1) {
      expect(body.devices[i - 1]!.createdAt).toBeGreaterThanOrEqual(body.devices[i]!.createdAt);
    }
  });

  it('分页：pageSize 夹紧到 200，page 非法回落 1，跨页不重不漏', async () => {
    const owner = await signUp('acct-pager@example.com');
    const created: string[] = [];
    for (let i = 0; i < 5; i += 1) created.push((await createDevice(owner, `设备${i}`)).id);

    const firstPage = await listAccountDevices(owner, '?pageSize=2&page=1');
    expect(firstPage.body.pageSize).toBe(2);
    expect(firstPage.body.total).toBe(5);
    expect(firstPage.body.devices).toHaveLength(2);
    expect(firstPage.body.hasMore).toBe(true);

    const secondPage = await listAccountDevices(owner, '?pageSize=2&page=2');
    const thirdPage = await listAccountDevices(owner, '?pageSize=2&page=3');
    expect(thirdPage.body.devices).toHaveLength(1);
    expect(thirdPage.body.hasMore).toBe(false);

    const seen = [...firstPage.body.devices, ...secondPage.body.devices, ...thirdPage.body.devices].map(
      (item) => item.id,
    );
    expect(new Set(seen).size).toBe(5);
    expect(seen.sort()).toEqual([...created].sort());

    // 夹紧：pageSize 超上限 -> 200；page<=0/非整数 -> 1
    const clamped = await listAccountDevices(owner, '?pageSize=1000');
    expect(clamped.body.pageSize).toBe(200);
    expect((await listAccountDevices(owner, '?page=0')).body.page).toBe(1);
    expect((await listAccountDevices(owner, '?page=abc')).body.page).toBe(1);

    // 越界页：空数组，total 仍是 5
    const beyond = await listAccountDevices(owner, '?page=999&pageSize=50');
    expect(beyond.response.status).toBe(200);
    expect(beyond.body.devices).toEqual([]);
    expect(beyond.body.total).toBe(5);
    expect(beyond.body.hasMore).toBe(false);
  });

  it('已吊销设备默认可见且 revoked=true、online=false；includeRevoked=0 隐藏', async () => {
    const owner = await signUp('acct-revoke@example.com');
    const kept = await createDevice(owner, '保留');
    const revokedDevice = await createDevice(owner, '待吊销');

    const revokedAt = Date.now();
    const revoke = await SELF.fetch(`${BASE_URL}/api/devices/${revokedDevice.id}`, {
      method: 'DELETE',
      headers: authedHeaders(owner),
    });
    expect(revoke.status).toBe(200);

    const all = await listAccountDevices(owner);
    expect(all.body.total).toBe(2);
    const revokedRow = all.body.devices.find((item) => item.id === revokedDevice.id)!;
    expect(revokedRow.revoked).toBe(true);
    expect(revokedRow.online).toBe(false);
    expect(typeof revokedRow.revokedAt).toBe('number');
    expect(revokedRow.revokedAt!).toBeGreaterThanOrEqual(revokedAt);

    const keptRow = all.body.devices.find((item) => item.id === kept.id)!;
    expect(keptRow.revoked).toBe(false);
    expect(keptRow.revokedAt).toBeNull();

    const hidden = await listAccountDevices(owner, '?includeRevoked=0');
    expect(hidden.body.total).toBe(1);
    expect(hidden.body.devices.map((item) => item.id)).toEqual([kept.id]);
  });

  it('跨账号不可见：列表不含别人设备，单条 404 device_not_found', async () => {
    const other = await signUp('acct-other@example.com');
    const foreign = await createDevice(other, '别人的设备');

    // 同文件 D1 是累积的，这里只断言「列表里全是自己的、总条数与可见条数一致」。
    const { body } = await listAccountDevices(member);
    expect(body.devices.map((item) => item.id)).not.toContain(foreign.id);
    expect(body.devices.every((item) => item.email === 'acct-member@example.com')).toBe(true);
    expect(body.total).toBe(body.devices.length);

    const denied = await getAccountDevice(member, foreign.id);
    expect(denied.response.status).toBe(404);
    expect(denied.body.error).toBe('device_not_found');
  });

  it('单条读取：自己 200 且形状与列表一致，管理员可读他人，随机 id 404', async () => {
    const device = await createDevice(member, '单条');

    const mine = await getAccountDevice(member, device.id);
    expect(mine.response.status).toBe(200);
    const listed = (await listAccountDevices(member)).body.devices.find((item) => item.id === device.id)!;
    expect(mine.body.device).toEqual(listed);

    const byAdmin = await getAccountDevice(admin, device.id);
    expect(byAdmin.response.status).toBe(200);
    expect(byAdmin.body.device?.id).toBe(device.id);

    const missing = await getAccountDevice(member, crypto.randomUUID());
    expect(missing.response.status).toBe(404);
    expect(missing.body.error).toBe('device_not_found');
  });

  it('管理员默认全站、可按邮箱过滤；普通账号传 email → 403 admin_required', async () => {
    const alice = await signUp('acct-alice@example.com');
    const bob = await signUp('acct-bob@example.com');
    const aliceDevice = await createDevice(alice, 'alice 的设备');
    const bobDevice = await createDevice(bob, 'bob 的设备');

    const all = await listAccountDevices(admin);
    expect(all.body.scope).toBe('all');
    const allIds = all.body.devices.map((item) => item.id);
    expect(allIds).toContain(aliceDevice.id);
    expect(allIds).toContain(bobDevice.id);

    const filtered = await listAccountDevices(admin, '?email=acct-bob@');
    expect(filtered.body.scope).toBe('all');
    expect(filtered.body.devices.map((item) => item.id)).toEqual([bobDevice.id]);
    expect(filtered.body.devices.every((item) => item.email === 'acct-bob@example.com')).toBe(true);
    expect(filtered.body.total).toBe(1);

    // 邮箱过滤是字面量匹配：% 不能当通配符
    const percent = await listAccountDevices(admin, '?email=%25');
    expect(percent.body.devices).toEqual([]);

    const denied = await listAccountDevices(member, '?email=acct-bob@example.com');
    expect(denied.response.status).toBe(403);
    expect(denied.body.error).toBe('admin_required');

    const tooLong = await listAccountDevices(admin, `?email=${'a'.repeat(101)}`);
    expect(tooLong.response.status).toBe(400);
    expect(tooLong.body.error).toBe('invalid_email_filter');
  });

  it('未知子路径 404 not_found', async () => {
    const response = await SELF.fetch(`${BASE_URL}/api/account/devices/${crypto.randomUUID()}/extra`, {
      headers: { cookie: member.cookie },
    });
    expect(response.status).toBe(404);
    expect((await readJson<{ error: string }>(response)).error).toBe('not_found');
  });
});
