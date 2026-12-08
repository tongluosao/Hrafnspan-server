import { SELF, env } from 'cloudflare:test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { LoginResult } from './helpers';
import { authedHeaders, authedJsonHeaders, readJson, signUp } from './helpers';

const mutableEnv = env as unknown as Record<string, string | undefined>;
const ORIGINAL_KEK = mutableEnv.CONFIG_KEK;
const ORIGINAL_RELAY_MODE = mutableEnv.RELAY_MODE;
const ORIGINAL_RELAY_URL = mutableEnv.RELAY_URL;
const ORIGINAL_RELAY_ADDR = mutableEnv.RELAY_ADDR;

interface ErrorBody { ok: boolean; error: string; emails?: string[] }
interface RelayView {
  id: string; name: string; mode: string; url: string; addr: string;
  priority: number; token?: string; hasToken: boolean; owner: string; region?: string;
}
interface RelayList { ok: boolean; relays: RelayView[] }
interface AdminRelayView extends Omit<RelayView, 'token' | 'owner'> {
  enabled: boolean; visibility: string; ownerUserId: string | null; ownerEmail: string | null;
  hasToken: boolean; grantEmails: string[]; grantUserIds: string[];
  grants: Array<{ id: string; email: string }>;
}
interface AdminList { ok: boolean; relays: AdminRelayView[] }

let admin: LoginResult;
let alice: LoginResult;
let bob: LoginResult;
let carol: LoginResult;

function fetchJson(path: string, session: LoginResult, init: RequestInit = {}): Promise<Response> {
  return SELF.fetch('https://example.com' + path, {
    ...init,
    headers: { ...authedHeaders(session), ...(init.headers as Record<string, string> | undefined) },
  });
}

function get(path: string, session: LoginResult): Promise<Response> {
  return fetchJson(path, session);
}

function post(path: string, session: LoginResult, body: unknown): Promise<Response> {
  return SELF.fetch('https://example.com' + path, {
    method: 'POST',
    headers: authedJsonHeaders(session),
    body: JSON.stringify(body),
  });
}

function patch(path: string, session: LoginResult, body: unknown): Promise<Response> {
  return SELF.fetch('https://example.com' + path, {
    method: 'PATCH',
    headers: authedJsonHeaders(session),
    body: JSON.stringify(body),
  });
}

function del(path: string, session: LoginResult): Promise<Response> {
  return SELF.fetch('https://example.com' + path, {
    method: 'DELETE',
    headers: authedHeaders(session),
  });
}

function put(path: string, session: LoginResult, body: unknown): Promise<Response> {
  return SELF.fetch('https://example.com' + path, {
    method: 'PUT',
    headers: authedJsonHeaders(session),
    body: JSON.stringify(body),
  });
}

beforeAll(async () => {
  admin = await signUp('relay-admin@example.com');
  const row = await env.DB.prepare('SELECT id FROM users WHERE email = ?')
    .bind('relay-admin@example.com')
    .first<{ id: string }>();
  if (!row) throw new Error('admin missing');
  await env.DB.prepare("UPDATE users SET role = 'admin' WHERE id = ?").bind(row.id).run();
  mutableEnv.CONFIG_KEK = 'test-relay-kek-0123456789';
  alice = await signUp('relay-alice@example.com');
  bob = await signUp('relay-bob@example.com');
  carol = await signUp('relay-carol@example.com');
});

afterAll(() => {
  mutableEnv.CONFIG_KEK = ORIGINAL_KEK;
  if (ORIGINAL_KEK === undefined) delete mutableEnv.CONFIG_KEK;
  mutableEnv.RELAY_MODE = ORIGINAL_RELAY_MODE;
  if (ORIGINAL_RELAY_URL === undefined) delete mutableEnv.RELAY_URL;
  else mutableEnv.RELAY_URL = ORIGINAL_RELAY_URL;
  if (ORIGINAL_RELAY_ADDR === undefined) delete mutableEnv.RELAY_ADDR;
  else mutableEnv.RELAY_ADDR = ORIGINAL_RELAY_ADDR;
});

describe('旧部署回落', () => {
  it('目录为空时返回 RELAY_MODE=vps 的单个中继', async () => {
    mutableEnv.RELAY_MODE = 'vps';
    mutableEnv.RELAY_URL = 'relay.legacy.example.com:9802';
    mutableEnv.RELAY_ADDR = '203.0.113.9:9802';
    const response = await get('/api/relays', alice);
    expect(response.status).toBe(200);
    const body = await readJson<RelayList>(response);
    expect(body.relays).toHaveLength(1);
    expect(body.relays[0]).toMatchObject({
      id: 'legacy',
      mode: 'vps',
      addr: '203.0.113.9:9802',
      owner: 'global',
    });
  });
});

describe('管理员创建与可见性', () => {
  it('全局中继对所有登录用户可见，token 以密文落库且目录不再下发', async () => {
    const response = await post('/api/admin/relays', admin, {
      name: 'global-relay',
      url: 'relay.example.com:9802',
      addr: '198.51.100.7:9802',
      token: '0123456789abcdef-global',
      priority: 50,
      region: 'ap-east',
      visibility: 'global',
    });
    expect(response.status).toBe(201);
    const created = await readJson<{ relay: AdminRelayView }>(response);
    expect(created.relay.hasToken).toBe(true);
    expect((created.relay as unknown as Record<string, unknown>).token).toBeUndefined();

    const stored = await env.DB.prepare('SELECT secret_ciphertext FROM relay_servers WHERE id = ?')
      .bind(created.relay.id)
      .first<{ secret_ciphertext: string | null }>();
    expect(stored?.secret_ciphertext).toMatch(/^v1:/);
    expect(stored?.secret_ciphertext).not.toContain('0123456789abcdef-global');

    const list = await readJson<RelayList>(await get('/api/relays', alice));
    const relay = list.relays.find((item) => item.id === created.relay.id);
    expect(relay).toMatchObject({
      addr: '198.51.100.7:9802',
      owner: 'global',
      priority: 50,
      region: 'ap-east',
      hasToken: true,
    });
    expect(relay?.token).toBeUndefined();
  });

  it('按用户 id 授权：勾选用户可见，未勾选不可见，grants 返回对象', async () => {
    const bobId = bob.body.user?.id;
    if (!bobId) throw new Error('bob missing');
    const response = await post('/api/admin/relays', admin, {
      name: 'by-user-id',
      addr: '198.51.100.11:9802',
      visibility: 'users',
      grantUserIds: [bobId],
    });
    expect(response.status).toBe(201);
    const { relay } = await readJson<{ relay: AdminRelayView }>(response);
    expect(relay.grantUserIds).toEqual([bobId]);
    expect(relay.grants).toEqual([{ id: bobId, email: 'relay-bob@example.com' }]);

    const bobList = await readJson<RelayList>(await get('/api/relays', bob));
    expect(bobList.relays.find((item) => item.id === relay.id)?.owner).toBe('granted');
    const carolList = await readJson<RelayList>(await get('/api/relays', carol));
    expect(carolList.relays.some((item) => item.id === relay.id)).toBe(false);

    const users = await readJson<{ users: Array<{ id: string; email: string }> }>(
      await get('/api/admin/users?query=relay-bob', admin),
    );
    expect(users.users).toContainEqual({ id: bobId, email: 'relay-bob@example.com' });

    const grantsResponse = await put('/api/admin/relays/' + relay.id + '/grants', admin, {
      userIds: [],
    });
    expect(grantsResponse.status).toBe(200);
    const after = await readJson<{ grants: Array<{ id: string; email: string }> }>(grantsResponse);
    expect(after.grants).toEqual([]);
    const bobAfter = await readJson<RelayList>(await get('/api/relays', bob));
    expect(bobAfter.relays.some((item) => item.id === relay.id)).toBe(false);
  });

  it('只授权的用户可见，未授权用户看不到也改不了', async () => {
    const response = await post('/api/admin/relays', admin, {
      name: 'granted-relay',
      addr: '198.51.100.8:9802',
      visibility: 'users',
      grantEmails: ['relay-bob@example.com'],
      token: '0123456789abcdef-grant',
    });
    expect(response.status).toBe(201);
    const { relay } = await readJson<{ relay: AdminRelayView }>(response);
    expect(relay.grantEmails).toEqual(['relay-bob@example.com']);

    const bobList = await readJson<RelayList>(await get('/api/relays', bob));
    expect(bobList.relays.find((item) => item.id === relay.id)?.owner).toBe('granted');

    const carolList = await readJson<RelayList>(await get('/api/relays', carol));
    expect(carolList.relays.some((item) => item.id === relay.id)).toBe(false);

    const denied = await patch('/api/relays/' + relay.id, carol, { name: 'hijack' });
    expect(denied.status).toBe(403);
    expect((await readJson<ErrorBody>(denied)).error).toBe('relay_forbidden');
  });
});

describe('用户自建', () => {
  it('自建中继只属于自己，可改可删，管理员能在全量列表看到', async () => {
    const response = await post('/api/relays', alice, {
      name: 'alice-home',
      addr: '198.51.100.20:9802',
      token: '0123456789abcdef-alice',
    });
    expect(response.status).toBe(201);
    const { relay } = await readJson<{ relay: RelayView }>(response);
    expect(relay.owner).toBe('self');
    expect(relay.hasToken).toBe(true);
    expect(relay.token).toBeUndefined();

    const own = await readJson<RelayList>(await get('/api/relays', alice));
    expect(own.relays.some((item) => item.id === relay.id)).toBe(true);
    const other = await readJson<RelayList>(await get('/api/relays', bob));
    expect(other.relays.some((item) => item.id === relay.id)).toBe(false);

    const updated = await patch('/api/relays/' + relay.id, alice, { name: 'alice-home-2', priority: 9 });
    expect(updated.status).toBe(200);

    const adminList = await readJson<AdminList>(await get('/api/admin/relays', admin));
    expect(adminList.relays.find((item) => item.id === relay.id)?.ownerEmail).toBe('relay-alice@example.com');

    const removed = await del('/api/relays/' + relay.id, alice);
    expect(removed.status).toBe(200);
    const after = await readJson<RelayList>(await get('/api/relays', alice));
    expect(after.relays.some((item) => item.id === relay.id)).toBe(false);
  });

  it('普通用户不能调用管理员接口，也不能把自建设成全局', async () => {
    const denied = await get('/api/admin/relays', alice);
    expect(denied.status).toBe(403);

    const response = await post('/api/relays', alice, {
      name: 'sneaky',
      addr: '198.51.100.21:9802',
      visibility: 'global',
    });
    expect(response.status).toBe(201);
    const { relay } = await readJson<{ relay: RelayView }>(response);
    expect(relay.owner).toBe('self');
    const bobList = await readJson<RelayList>(await get('/api/relays', bob));
    expect(bobList.relays.some((item) => item.id === relay.id)).toBe(false);
  });
});

describe('校验与 token 安全', () => {
  it('非法地址、过短 token、无效授权邮箱都被拒', async () => {
    const badAddr = await post('/api/relays', alice, { name: 'bad', addr: 'https://x' });
    expect(badAddr.status).toBe(400);
    expect((await readJson<ErrorBody>(badAddr)).error).toBe('invalid_relay_endpoint');

    const short = await post('/api/relays', alice, { name: 'short', addr: '198.51.100.30:9802', token: 'short' });
    expect(short.status).toBe(400);
    expect((await readJson<ErrorBody>(short)).error).toBe('invalid_relay_token');

    const unknown = await post('/api/admin/relays', admin, {
      name: 'unknown-grant',
      addr: '198.51.100.31:9802',
      visibility: 'users',
      grantEmails: ['nobody@example.com'],
    });
    expect(unknown.status).toBe(400);
    expect((await readJson<ErrorBody>(unknown)).error).toBe('unknown_user');
  });

  it('没有 CONFIG_KEK 时拒绝保存 token', async () => {
    mutableEnv.CONFIG_KEK = '';
    const response = await post('/api/relays', alice, {
      name: 'no-kek',
      addr: '198.51.100.32:9802',
      token: '0123456789abcdef-nokek',
    });
    expect(response.status).toBe(400);
    expect((await readJson<ErrorBody>(response)).error).toBe('kek_missing');
    mutableEnv.CONFIG_KEK = 'test-relay-kek-0123456789';
  });

  it('授权替换接口按邮箱生效', async () => {
    const created = await post('/api/admin/relays', admin, {
      name: 'grant-swap',
      addr: '198.51.100.33:9802',
      visibility: 'users',
      grantEmails: ['relay-bob@example.com'],
    });
    const { relay } = await readJson<{ relay: AdminRelayView }>(created);

    const swapped = await put('/api/admin/relays/' + relay.id + '/grants', admin, {
      emails: ['relay-carol@example.com'],
    });
    expect(swapped.status).toBe(200);
    const { grants } = await readJson<{ grants: Array<{ id: string; email: string }> }>(swapped);
    expect(grants.map((grant) => grant.email)).toEqual(['relay-carol@example.com']);

    const bobList = await readJson<RelayList>(await get('/api/relays', bob));
    expect(bobList.relays.some((item) => item.id === relay.id)).toBe(false);
    const carolList = await readJson<RelayList>(await get('/api/relays', carol));
    expect(carolList.relays.some((item) => item.id === relay.id)).toBe(true);
  });
});
