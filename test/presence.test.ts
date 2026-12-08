/**
 * presence 安全回归用例 S-1..S-10 + 正向上报/查询/TTL。
 * canonical 串在测试里按契约手写，不复用实现，避免「实现写错、测试也写错」。
 * 每个用例用独立来源 IP，避免 30 次/分钟限流串台；S-9 故意固定同一 IP 触发 429。
 */
import { SELF, env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { sha256Hex } from '../src/lib/crypto';
import { handlePresence, PRESENCE_MAX_BODY_BYTES } from '../src/api/presence';
import type { Env } from '../src/env';
import { BASE_URL, nextTestIp, toBase64 } from './helpers';

const ED25519 = 'Ed25519';
const encoder = new TextEncoder();

const REPORT_PATH = '/api/presence/report';
const LOOKUP_PATH = '/api/presence/lookup';
const NOT_FOUND_BODY = '{"ok":false,"error":"not_found"}';

describe('presence 资源限制', () => {
  it('上报在验签和读取正文前按来源限流，且不消耗查询额度', async () => {
    const ip = nextTestIp();
    const request = () => new Request(BASE_URL + REPORT_PATH, {
      method: 'POST', headers: { 'cf-connecting-ip': ip }, body: '{}',
    });
    const boundedEnv = { ...env, PRESENCE_REPORT_MAX_PER_WINDOW: '2' } as unknown as Env;
    expect((await handlePresence(request(), boundedEnv, REPORT_PATH)).status).toBe(401);
    expect((await handlePresence(request(), boundedEnv, REPORT_PATH)).status).toBe(401);
    const blocked = await handlePresence(request(), boundedEnv, REPORT_PATH);
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('retry-after')).toBeTruthy();
    const lookup = new Request(BASE_URL + LOOKUP_PATH, {
      method: 'POST', headers: { 'cf-connecting-ip': ip }, body: '{}',
    });
    expect((await handlePresence(lookup, boundedEnv, LOOKUP_PATH)).status).toBe(401);
  });

  it('未声明长度的正文也按实际字节数限制', async () => {
    const request = new Request(BASE_URL + REPORT_PATH, {
      method: 'POST', headers: { 'cf-connecting-ip': nextTestIp() },
      body: 'a'.repeat(PRESENCE_MAX_BODY_BYTES + 1),
    });
    const response = await handlePresence(request, env as unknown as Env, REPORT_PATH);
    expect(response.status).toBe(413);
    expect(await response.text()).not.toContain('a'.repeat(100));
  });
});

interface Identity {
  /** 32 hex：设备是 device_id，控制端是 client_id。 */
  id: string;
  /** 32 字节 ed25519 公钥的 base64。 */
  pubkey: string;
  key: CryptoKey;
}

function randomHex(bytes: number): string {
  const buffer = crypto.getRandomValues(new Uint8Array(bytes));
  let out = '';
  for (const byte of buffer) out += byte.toString(16).padStart(2, '0');
  return out;
}

function pubkeyBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

async function newIdentity(): Promise<Identity> {
  const pair = (await crypto.subtle.generateKey(ED25519, true, ['sign', 'verify'])) as CryptoKeyPair;
  const raw = new Uint8Array((await crypto.subtle.exportKey('raw', pair.publicKey)) as ArrayBuffer);
  return { id: randomHex(16), pubkey: toBase64(raw), key: pair.privateKey };
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

async function sign(key: CryptoKey, message: string): Promise<string> {
  const signature = new Uint8Array(await crypto.subtle.sign(ED25519, key, encoder.encode(message)));
  let out = '';
  for (const byte of signature) out += byte.toString(16).padStart(2, '0');
  return out;
}

/** 翻掉签名的最后一个 nibble：形状仍然合法（128 hex），但验签必然失败。 */
function corruptSignature(signature: string): string {
  const last = signature.slice(-1) === '0' ? '1' : '0';
  return signature.slice(0, -1) + last;
}


function reportCanonical(id: string, ts: string, nonce: string, bodyHash: string): string {
  return 'ORP1-PRESENCE-REPORT\nPOST\n/api/presence/report\n'
    + id + '\n' + ts + '\n' + nonce + '\n' + bodyHash;
}

function queryCanonical(
  clientId: string,
  target: string,
  ts: string,
  nonce: string,
  bodyHash: string,
): string {
  return 'ORP1-PRESENCE-QUERY\nPOST\n/api/presence/lookup\n'
    + clientId + '\n' + target + '\n' + ts + '\n' + nonce + '\n' + bodyHash;
}


interface ReportOptions {
  endpoints?: unknown;
  allow?: unknown;
  ts?: number;
  nonce?: string;
  /** 请求头 X-OR-Presence-Id；默认 identity.id。 */
  headerId?: string;
  /** canonical 里的 id；默认 identity.id。S-7 里要「用自己的钥匙签别人的 id」，两者才会分开。 */
  canonicalId?: string;
  bodyText?: string;
  tamperSignature?: boolean;
  ip?: string;
}

async function sendReport(identity: Identity, options: ReportOptions = {}): Promise<Response> {
  const ts = options.ts ?? nowSeconds();
  const nonce = options.nonce ?? randomHex(16);
  const bodyText = options.bodyText ?? JSON.stringify({
    endpoints: options.endpoints ?? ['203.0.113.10:9500'],
    allow: options.allow ?? [],
    pubkey: identity.pubkey,
  });
  const bodyHash = await sha256Hex(bodyText);
  const canonical = reportCanonical(options.canonicalId ?? identity.id, String(ts), nonce, bodyHash);
  const signature = await sign(identity.key, canonical);

  return SELF.fetch(BASE_URL + REPORT_PATH, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'cf-connecting-ip': options.ip ?? nextTestIp(),
      'x-or-presence-id': options.headerId ?? identity.id,
      'x-or-presence-ts': String(ts),
      'x-or-presence-nonce': nonce,
      'x-or-presence-sig': options.tamperSignature ? corruptSignature(signature) : signature,
    },
    body: bodyText,
  });
}

interface LookupOptions {
  target: string;
  ts?: number;
  nonce?: string;
  /** 请求头 X-OR-Presence-Id；默认 identity.id。 */
  headerId?: string;
  /** canonical 里的 client_id；默认 identity.id。 */
  canonicalClientId?: string;
  bodyText?: string;
  tamperSignature?: boolean;
  ip?: string;
}

async function sendLookup(identity: Identity, options: LookupOptions): Promise<Response> {
  const ts = options.ts ?? nowSeconds();
  const nonce = options.nonce ?? randomHex(16);
  const bodyText = options.bodyText ?? JSON.stringify({ target: options.target });
  const bodyHash = await sha256Hex(bodyText);
  const clientId = options.canonicalClientId ?? identity.id;
  const canonical = queryCanonical(clientId, options.target, String(ts), nonce, bodyHash);
  const signature = await sign(identity.key, canonical);

  return SELF.fetch(BASE_URL + LOOKUP_PATH, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'cf-connecting-ip': options.ip ?? nextTestIp(),
      'x-or-presence-id': options.headerId ?? clientId,
      'x-or-presence-ts': String(ts),
      'x-or-presence-nonce': nonce,
      'x-or-presence-sig': options.tamperSignature ? corruptSignature(signature) : signature,
    },
    body: bodyText,
  });
}

interface PairOptions {
  endpoints?: string[];
}

/** 一台被控端 + 一台已进入它 allow 列表的控制端。 */
async function paired(options: PairOptions = {}): Promise<{ device: Identity; client: Identity }> {
  const device = await newIdentity();
  const client = await newIdentity();
  const response = await sendReport(device, {
    endpoints: options.endpoints ?? ['203.0.113.10:9500'],
    allow: [{ id: client.id, pubkey: client.pubkey }],
  });
  expect(response.status).toBe(200);
  return { device, client };
}

async function errorOf(response: Response): Promise<string> {
  const body = (await response.json()) as { error?: string };
  return body.error ?? '';
}


describe('presence：上报、查询与 TTL', () => {
  it('报告后可查到端点：保序、支持 IPv6 字面量、expires_at 落在 180s TTL 内', async () => {
    const endpoints = ['203.0.113.10:9500', '[2001:db8::1]:9501'];
    const { device, client } = await paired({ endpoints });

    const response = await sendLookup(client, { target: device.id });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      ok: boolean;
      device_id: string;
      endpoints: string[];
      expires_at: number;
    };
    expect(body.ok).toBe(true);
    expect(body.device_id).toBe(device.id);
    expect(body.endpoints).toEqual(endpoints);
    expect(body.expires_at).toBeGreaterThan(Date.now() + 170_000);
    expect(body.expires_at).toBeLessThanOrEqual(Date.now() + 181_000);
  });

  it('TTL 180s：过期记录返回 not_found，未过期仍可查，重新上报后恢复', async () => {
    const { device, client } = await paired();
    const allow = [{ id: client.id, pubkey: client.pubkey }];

    // 差 10 秒到 TTL：仍然可查。
    await env.DB.prepare('UPDATE presence_devices SET updated_at = ? WHERE device_id = ?')
      .bind(Date.now() - 170_000, device.id)
      .run();
    expect((await sendLookup(client, { target: device.id })).status).toBe(200);

    // 超过 TTL 1 秒：查不到，且响应与「从未上报」完全一样。
    await env.DB.prepare('UPDATE presence_devices SET updated_at = ? WHERE device_id = ?')
      .bind(Date.now() - 181_000, device.id)
      .run();
    const expired = await sendLookup(client, { target: device.id });
    expect(expired.status).toBe(404);
    expect(await expired.text()).toBe(NOT_FOUND_BODY);

    // 心跳回来即恢复。
    expect((await sendReport(device, { allow })).status).toBe(200);
    expect((await sendLookup(client, { target: device.id })).status).toBe(200);
  });

  it('上报参数校验：端点/allow/公钥/JSON 不合法 → 400', async () => {
    const device = await newIdentity();
    const sample = await newIdentity();

    expect((await sendReport(device, { endpoints: [] })).status).toBe(400);
    expect((await sendReport(device, { endpoints: ['127.0.0.1:9500'] })).status).toBe(400); // 回环不可拨
    expect(await errorOf(await sendReport(device, { endpoints: [] }))).toBe('invalid_endpoints');

    // 裸 id 字符串没有公钥，无法验签，按无效条目拒收（见 src/lib/presence.ts 的 parsePresenceAllow）。
    const bareId = await sendReport(device, { allow: [sample.id] });
    expect(bareId.status).toBe(400);
    expect(await errorOf(bareId)).toBe('invalid_allow');

    // 超过 32 条上限。
    const tooMany = Array.from({ length: 33 }, () => ({ id: randomHex(16), pubkey: sample.pubkey }));
    expect((await sendReport(device, { allow: tooMany })).status).toBe(400);

    // 公钥不是 32 字节 base64。
    const badPubkey = await sendReport(device, {
      bodyText: JSON.stringify({ endpoints: ['203.0.113.10:9500'], allow: [], pubkey: 'AAAA' }),
    });
    expect(badPubkey.status).toBe(400);
    expect(await errorOf(badPubkey)).toBe('invalid_pubkey');

    // body 不是 JSON 对象。
    expect((await sendReport(device, { bodyText: 'not-json' })).status).toBe(400);
  });

  it('§3.4 canonical 待签串逐字节固定（金标）', async () => {
    const presence = await import('../src/lib/presence');
    const id = 'a'.repeat(32);
    const target = 'd'.repeat(32);
    const nonce = 'b'.repeat(32);
    const bodyHash = 'c'.repeat(64);

    expect(presence.presenceReportCanonical(id, '1700000000', nonce, bodyHash)).toBe(
      'ORP1-PRESENCE-REPORT\nPOST\n/api/presence/report\n'
        + id + '\n1700000000\n' + nonce + '\n' + bodyHash,
    );
    expect(presence.presenceQueryCanonical(id, target, '1700000000', nonce, bodyHash)).toBe(
      'ORP1-PRESENCE-QUERY\nPOST\n/api/presence/lookup\n'
        + id + '\n' + target + '\n1700000000\n' + nonce + '\n' + bodyHash,
    );
  });
});

describe('presence：安全回归 S-1..S-10', () => {
  it('S-1 未配对控制端查询已配对被控端 → 404，响应不含任何端点，连查 3 次逐字节一致', async () => {
    const { device } = await paired();
    const unpaired = await newIdentity();

    const first = await sendLookup(unpaired, { target: device.id });
    expect(first.status).toBe(404);
    const text = await first.text();
    expect(text).toBe(NOT_FOUND_BODY);
    expect(text).not.toContain('203.0.113');

    for (let i = 0; i < 2; i += 1) {
      const again = await sendLookup(unpaired, { target: device.id });
      expect(again.status).toBe(404);
      expect(await again.text()).toBe(text);
    }
  });

  it('S-2 随机 32 hex device_id 与 S-1 的 404 完全相同（不可枚举）', async () => {
    const { device } = await paired();
    const unpaired = await newIdentity();

    const pairedTarget = await sendLookup(unpaired, { target: device.id });
    const randomTarget = await sendLookup(unpaired, { target: randomHex(16) });

    expect(pairedTarget.status).toBe(404);
    expect(randomTarget.status).toBe(pairedTarget.status);
    // 逐字节一致 = 「存在但未授权」与「不存在」不可区分。
    expect(await randomTarget.text()).toBe(await pairedTarget.text());
  });

  it('S-3 body 合法但签名错（改 1 nibble）→ 401，不是 500', async () => {
    const { device, client } = await paired();

    const badReport = await sendReport(device, { tamperSignature: true });
    expect(badReport.status).toBe(401);
    expect(await errorOf(badReport)).toBe('presence_auth_invalid');

    const badLookup = await sendLookup(client, { target: device.id, tamperSignature: true });
    expect(badLookup.status).toBe(401);
    expect(await errorOf(badLookup)).toBe('presence_auth_invalid');
  });

  it('S-4 重放已用过的 nonce → 401（不是 500）', async () => {
    const { device, client } = await paired();
    const ts = nowSeconds();
    const nonce = randomHex(16);

    const first = await sendLookup(client, { target: device.id, ts, nonce });
    expect(first.status).toBe(200);

    // Ed25519 签名是确定性的：同一 (ts, nonce, body) 重放时字节完全相同。
    const replay = await sendLookup(client, { target: device.id, ts, nonce });
    expect(replay.status).toBe(401);
    expect(await errorOf(replay)).toBe('presence_auth_invalid');
  });

  it('S-5 ts 偏差 300 秒（过去/未来）→ 401', async () => {
    const { device, client } = await paired();

    const stale = await sendLookup(client, { target: device.id, ts: nowSeconds() - 300 });
    expect(stale.status).toBe(401);

    const future = await sendLookup(client, { target: device.id, ts: nowSeconds() + 300 });
    expect(future.status).toBe(401);

    const reportStale = await sendReport(device, { ts: nowSeconds() - 300 });
    expect(reportStale.status).toBe(401);
  });

  it('S-6 用 A 的签名上报 B 的 device_id → 401（canonical 里的 id 与请求头不一致）', async () => {
    const a = await newIdentity();
    const b = await newIdentity();
    // 两台都先正常登记：401 不能是因为「B 根本不存在」。
    expect((await sendReport(a)).status).toBe(200);
    expect((await sendReport(b)).status).toBe(200);

    // A 签的是 canonical(A.id)，请求头却自称 B。
    const stolen = await sendReport(a, { headerId: b.id });
    expect(stolen.status).toBe(401);
  });

  it('S-7 同一 device_id 换公钥重复上报 → 409 + 已登记指纹，且不覆盖旧记录', async () => {
    const original = await newIdentity();
    const attacker = await newIdentity();
    const originalEndpoints = ['203.0.113.10:9500'];

    expect((await sendReport(original, { endpoints: originalEndpoints })).status).toBe(200);

    // 攻击者用自己的钥匙签「目标的 device_id」：签名本身有效，但公钥已登记为另一把。
    const conflict = await sendReport(attacker, {
      headerId: original.id,
      canonicalId: original.id,
      endpoints: ['198.51.100.9:9999'],
    });
    expect(conflict.status).toBe(409);
    const body = (await conflict.json()) as { error: string; registeredFingerprint: string };
    expect(body.error).toBe('presence_id_conflict');
    expect(body.registeredFingerprint).toBe(await sha256Hex(pubkeyBytes(original.pubkey)));

    // 旧记录原封不动（公钥与端点都没被改）。
    const row = await env.DB.prepare(
      'SELECT pubkey, endpoints_json FROM presence_devices WHERE device_id = ?',
    )
      .bind(original.id)
      .first<{ pubkey: string; endpoints_json: string }>();
    expect(row?.pubkey).toBe(original.pubkey);
    expect(JSON.parse(row?.endpoints_json ?? '[]')).toEqual(originalEndpoints);
  });

  it('S-8 GET /api/presence/report 与 /api/presence/lookup → 405', async () => {
    for (const path of [REPORT_PATH, LOOKUP_PATH]) {
      const response = await SELF.fetch(BASE_URL + path);
      expect(response.status).toBe(405);
      expect(await errorOf(response)).toBe('method_not_allowed');

      const put = await SELF.fetch(BASE_URL + path, { method: 'PUT' });
      expect(put.status).toBe(405);
    }
  });

  it('S-9 1 分钟内 40 次查询：第 1..30 次 200，第 31 次起 429', async () => {
    const { device, client } = await paired();
    const ip = '203.0.113.250';
    const statuses: number[] = [];

    for (let i = 0; i < 40; i += 1) {
      const response = await sendLookup(client, { target: device.id, ip });
      statuses.push(response.status);
      if (response.status === 429) {
        expect(response.headers.get('retry-after')).toBeTruthy();
        expect(await errorOf(response)).toBe('presence_rate_limited');
      }
    }

    expect(statuses.slice(0, 30).every((status) => status === 200)).toBe(true);
    expect(statuses.slice(30).every((status) => status === 429)).toBe(true);
  });

  it('S-10 allow 为空时查询 → 404（而不是返回端点）', async () => {
    const device = await newIdentity();
    const stranger = await newIdentity();
    expect((await sendReport(device, { allow: [] })).status).toBe(200);

    const response = await sendLookup(stranger, { target: device.id });
    expect(response.status).toBe(404);
    expect(await response.text()).toBe(NOT_FOUND_BODY);
  });
});
