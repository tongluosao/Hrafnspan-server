import { SELF, env } from 'cloudflare:test';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { probeRelayTcp, relayConfigured } from '../src/api/relay';
import { parseRelayEndpoint } from '../src/lib/relay-endpoint';
import type { Env } from '../src/env';
import { authedHeaders, postJson, signUp } from './helpers';
import type { LoginResult } from './helpers';

/** Cloudflare.Env 由 wrangler types 生成为字面量，可选中继变量不在其中；运行时 env 仍可写，故用 Record 视图改值。 */
type RelayEnv = Record<string, string | undefined>;
const relayEnv = env as unknown as RelayEnv;

const OPTIONAL_KEYS = [
  'RELAY_URL',
  'RELAY_ADDR',
  'RELAY_PROBE',
  'RELAY_PROBE_TIMEOUT_MS',
  'TURN_KEY_ID',
  'TURN_KEY_SECRET',
  'TURN_TTL_SECONDS',
] as const;

type RelayEnvPatch = Partial<Record<'RELAY_MODE' | (typeof OPTIONAL_KEYS)[number], string>>;

const ORIGINAL: RelayEnvPatch = {
  RELAY_MODE: relayEnv.RELAY_MODE,
  RELAY_URL: relayEnv.RELAY_URL,
  RELAY_ADDR: relayEnv.RELAY_ADDR,
  RELAY_PROBE: relayEnv.RELAY_PROBE,
  RELAY_PROBE_TIMEOUT_MS: relayEnv.RELAY_PROBE_TIMEOUT_MS,
  TURN_KEY_ID: relayEnv.TURN_KEY_ID,
  TURN_KEY_SECRET: relayEnv.TURN_KEY_SECRET,
  TURN_TTL_SECONDS: relayEnv.TURN_TTL_SECONDS,
};

/** 每个用例前把中继变量重置成 patch 描述的样子，未给出的可选变量一律删掉，避免串味。 */
function setRelayEnv(patch: RelayEnvPatch): void {
  relayEnv.RELAY_MODE = patch.RELAY_MODE ?? 'off';
  for (const key of OPTIONAL_KEYS) {
    const value = patch[key];
    if (value === undefined) delete relayEnv[key];
    else relayEnv[key] = value;
  }
}

let session: LoginResult;

beforeAll(async () => {
  session = await signUp('relay@example.com');
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  setRelayEnv(ORIGINAL);
});

function getRelay(): Promise<Response> {
  return SELF.fetch('https://example.com/api/relay', { headers: { cookie: session.cookie } });
}

function putSettings(body: unknown, headers: Record<string, string>): Promise<Response> {
  return SELF.fetch('https://example.com/api/admin/settings', {
    method: 'PUT',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

interface UpstreamCall {
  url: string;
  authorization: string | null;
  body: string | undefined;
  /** relay.ts 必须给上游请求带超时信号，否则上游挂住会把请求吊到平台上限。 */
  hasSignal?: boolean;
  /** 调用那一刻信号是否已被中止（应当还没到点，否则等于没发起请求）。 */
  signalAborted?: boolean;
}

const ICE_SERVERS = {
  urls: [
    'stun:stun.cloudflare.com:3478',
    'turn:turn.cloudflare.com:3478?transport=udp',
    'turns:turn.cloudflare.com:5349?transport=tcp',
  ],
  username: 'turn-user-1',
  credential: 'turn-credential-1',
};

/** 拦截上游 fetch；SELF 与测试同 isolate，vi.stubGlobal('fetch') 对 Worker 代码同样生效。 */
function stubUpstream(options: { status?: number; payload?: unknown; calls: UpstreamCall[] }): void {
  const status = options.status ?? 200;
  const payload = options.payload ?? { iceServers: ICE_SERVERS };
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const signal = init?.signal;
    options.calls.push({
      url: String(input),
      authorization: new Headers(init?.headers).get('authorization'),
      body: typeof init?.body === 'string' ? init.body : undefined,
      hasSignal: signal instanceof AbortSignal,
      signalAborted: signal?.aborted,
    });
    return new Response(typeof payload === 'string' ? payload : JSON.stringify(payload), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  });
}

describe('GET /api/relay 鉴权与方法', () => {
  it('未登录返回 401', async () => {
    setRelayEnv({ RELAY_MODE: 'off' });
    const response = await SELF.fetch('https://example.com/api/relay');
    expect(response.status).toBe(401);
    expect(((await response.json()) as { error: string }).error).toBe('unauthorized');
  });

  it('POST 即使带 CSRF 也返回 405', async () => {
    setRelayEnv({ RELAY_MODE: 'off' });
    const response = await postJson('/api/relay', {}, authedHeaders(session));
    expect(response.status).toBe(405);
    expect(((await response.json()) as { error: string }).error).toBe('method_not_allowed');
  });
});

describe('off 模式', () => {
  it('返回 {mode:"off", relay:null}，不带任何地址', async () => {
    setRelayEnv({ RELAY_MODE: 'off' });
    const response = await getRelay();
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ mode: 'off', relay: null });
  });
});

describe('vps 模式', () => {
  it('下发明文 url 与 addr', async () => {
    setRelayEnv({
      RELAY_MODE: 'vps',
      RELAY_URL: 'relay.example.com:9802',
      RELAY_ADDR: '203.0.113.7:9802',
    });
    const response = await getRelay();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      mode: 'vps',
      relay: { url: 'relay.example.com:9802', addr: '203.0.113.7:9802' },
    });
  });

  it('缺变量 500 relay_misconfigured，只回显变量名不回显值', async () => {
    setRelayEnv({ RELAY_MODE: 'vps', RELAY_URL: 'relay.example.com:9802' });
    const response = await getRelay();
    expect(response.status).toBe(500);
    const text = await response.text();
    const body = JSON.parse(text) as Record<string, unknown>;
    expect(body.error).toBe('relay_misconfigured');
    expect(body.missing).toEqual(['RELAY_ADDR']);
    expect(text).not.toContain('relay.example.com');
  });

  it('两个变量都缺时 missing 同时列出', async () => {
    setRelayEnv({ RELAY_MODE: 'vps' });
    const response = await getRelay();
    expect(response.status).toBe(500);
    const body = (await response.json()) as { missing: string[] };
    expect(body.missing).toEqual(['RELAY_URL', 'RELAY_ADDR']);
  });
});

/** vps 档要求非空 + host:port 格式校验：客户端把 relay.addr 直接交给 TcpStream::connect，带 scheme/缺端口就是永远连不上。 */
describe('vps 地址格式校验', () => {
  it('合法 host:port（主机名 / IPv4 / 带括号的 IPv6）原样下发', async () => {
    const cases = [
      { url: 'relay.example.com:9802', addr: '203.0.113.7:9802' },
      { url: 'localhost:3478', addr: '[2001:db8::1]:9802' },
      // 前后空白在读取时 trim，下发的是去空白后的值（与旧行为一致）。
      { url: '  relay-1.example.com:443  ', addr: 'relay.example.com:9802' },
    ];
    for (const item of cases) {
      setRelayEnv({ RELAY_MODE: 'vps', RELAY_URL: item.url, RELAY_ADDR: item.addr });
      const response = await getRelay();
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        mode: 'vps',
        relay: { url: item.url.trim(), addr: item.addr.trim() },
      });
    }
  });

  it('带 scheme 的地址不再 200：500 relay_misconfigured + invalid，且不回显值', async () => {
    setRelayEnv({
      RELAY_MODE: 'vps',
      RELAY_URL: 'https://relay.example.com:9802',
      RELAY_ADDR: '203.0.113.7:9802',
    });
    const response = await getRelay();
    expect(response.status).toBe(500);
    const text = await response.text();
    const body = JSON.parse(text) as Record<string, unknown>;
    expect(body.error).toBe('relay_misconfigured');
    expect(body.missing).toEqual([]);
    expect(body.invalid).toEqual(['RELAY_URL']);
    expect(String(body.errorDetail)).toContain('host:port');
    expect(text).not.toContain('relay.example.com');
  });

  it('缺端口 / 端口越界 / 缺主机 / 非法 IPv4 都算 invalid，两个字段同时列出', async () => {
    const cases: Array<[string, string]> = [
      ['relay.example.com', '999.1.1.1:9802'],
      ['relay.example.com:99999', ':9802'],
      ['relay.example.com:0', 'relay.example.com:9802/path'],
    ];
    for (const [url, addr] of cases) {
      setRelayEnv({ RELAY_MODE: 'vps', RELAY_URL: url, RELAY_ADDR: addr });
      const response = await getRelay();
      expect(response.status).toBe(500);
      const body = (await response.json()) as Record<string, unknown>;
      expect(body.error).toBe('relay_misconfigured');
      expect(body.missing).toEqual([]);
      expect(body.invalid).toEqual(['RELAY_URL', 'RELAY_ADDR']);
    }
  });

  it('缺变量优先按 missing 报，invalid 为空', async () => {
    setRelayEnv({ RELAY_MODE: 'vps', RELAY_URL: 'https://relay.example.com:9802' });
    const response = await getRelay();
    expect(response.status).toBe(500);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.missing).toEqual(['RELAY_ADDR']);
    expect(body.invalid).toEqual([]);
  });

  it('healthz 对非法地址报 relayOk:false（与探测开关无关）', async () => {
    setRelayEnv({
      RELAY_MODE: 'vps',
      RELAY_URL: 'https://relay.example.com:9802',
      RELAY_ADDR: '203.0.113.7:9802',
    });
    expect(await readHealthz()).toMatchObject({ relayMode: 'vps', relayOk: false });
  });

  it('管理台写入时就拒非法地址（400 invalid_relay_endpoint），坏值不落库', async () => {
    const response = await putSettings(
      { values: { RELAY_URL: 'https://relay.example.com:9802' } },
      authedHeaders(session),
    );
    expect(response.status).toBe(400);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.error).toBe('invalid_relay_endpoint');
    expect(body.key).toBe('RELAY_URL');

    const row = await env.DB.prepare('SELECT value FROM settings WHERE key = ?')
      .bind('RELAY_URL')
      .first<{ value: string }>();
    expect(row).toBeNull();
  });
});

/** 解析器本身的边界（不走 HTTP，纯函数）。 */
describe('parseRelayEndpoint', () => {
  it('接受 host:port / IPv4 / [IPv6] 三种形状', () => {
    expect(parseRelayEndpoint('relay.example.com:9802')).toEqual({ host: 'relay.example.com', port: 9802 });
    expect(parseRelayEndpoint('  localhost:3478  ')).toEqual({ host: 'localhost', port: 3478 });
    expect(parseRelayEndpoint('203.0.113.7:9802')).toEqual({ host: '203.0.113.7', port: 9802 });
    expect(parseRelayEndpoint('[2001:db8::1]:9802')).toEqual({ host: '2001:db8::1', port: 9802 });
    expect(parseRelayEndpoint('[::1]:443')).toEqual({ host: '::1', port: 443 });
    expect(parseRelayEndpoint('[::ffff:192.0.2.1]:9802')).toEqual({
      host: '::ffff:192.0.2.1',
      port: 9802,
    });
  });

  it('拒绝 scheme / 路径 / userinfo / 空白 / 缺端口 / 端口越界 / 前导零 IPv4', () => {
    const invalid = [
      'https://relay.example.com:9802',
      'relay.example.com',
      ':9802',
      'relay.example.com:',
      'relay.example.com:0',
      'relay.example.com:65536',
      'relay.example.com:99999',
      'relay example.com:9802',
      'relay.example.com:9802/path',
      'relay.example.com:9802?x=1',
      'user@relay.example.com:9802',
      'relay..example.com:9802',
      'relay.example.com:98o2',
      '999.1.1.1:9802',
      '010.1.1.1:9802',
      '[2001:db8::1]',
      '[2001:db8::1:9802',
      '[2001:db8:::1]:9802',
    ];
    for (const value of invalid) {
      expect(parseRelayEndpoint(value), value).toBeNull();
    }
  });
});

/** RELAY_PROBE 默认关是硬要求：/healthz 是公开端点，跟每个请求打远端等于把监控变成压测。 */
describe('vps 可达性探测（RELAY_PROBE）', () => {
  const VPS = {
    RELAY_MODE: 'vps',
    RELAY_URL: 'relay.example.com:9802',
    RELAY_ADDR: '203.0.113.7:9802',
  } as const;

  it('默认关：不调用探测器，healthz 恒 true（地址不可达也一样）', async () => {
    // 127.0.0.1:1 是必然被拒的地址：如果默认偷偷探测，这个用例会变 false。
    setRelayEnv({ ...VPS, RELAY_ADDR: '127.0.0.1:1' });
    const probe = vi.fn(async () => ({ ok: false, timedOut: false }));
    expect(await relayConfigured(env as unknown as Env, probe)).toBe(true);
    expect(probe).not.toHaveBeenCalled();
    expect(await readHealthz()).toMatchObject({ relayMode: 'vps', relayOk: true });
  });

  it('配置错优先于可达性：地址非法/变量缺失时不拨号，也不产生「不可达」告警', async () => {
    /** 「配置错」与「暂不可达」对外都是 relayOk:false；差异是前者不发起拨号、也不写 relay.vps_unreachable 日志。 */
    const warnSpy = vi.spyOn(console, 'warn');
    const probe = vi.fn(async () => ({ ok: false, timedOut: false }));

    // 端口 0：格式非法（与端口越界同一分支，parseRelayEndpoint 直接判 null）。
    setRelayEnv({ ...VPS, RELAY_ADDR: 'relay.example.com:0', RELAY_PROBE: 'on' });
    expect(await relayConfigured(env as unknown as Env, probe)).toBe(false);

    // 两个变量都空：走 missing 分支。
    setRelayEnv({ RELAY_MODE: 'vps', RELAY_URL: '', RELAY_ADDR: '', RELAY_PROBE: 'on' });
    expect(await relayConfigured(env as unknown as Env, probe)).toBe(false);

    expect(probe).not.toHaveBeenCalled();
    const events = warnSpy.mock.calls.map((call) => JSON.parse(String(call[0])) as Record<string, unknown>);
    expect(events.filter((event) => event.evt === 'relay.vps_unreachable')).toHaveLength(0);
  });

  it('开启 + 不可达：healthz relayOk:false，日志 relay.vps_unreachable', async () => {
    // 真实拨号（不注入）：本环境对 127.0.0.1 的关闭端口可能秒拒、也可能挂到超时，
    // 两者都算「不可达」，所以这里只锁结论与日志；两个具体分支由下面假连接器的用例覆盖。
    setRelayEnv({ ...VPS, RELAY_ADDR: '127.0.0.1:45872', RELAY_PROBE: 'on', RELAY_PROBE_TIMEOUT_MS: '150' });
    const warnSpy = vi.spyOn(console, 'warn');

    const health = await readHealthz();
    expect(health).toMatchObject({ relayMode: 'vps', relayOk: false });

    const events = warnSpy.mock.calls.map((call) => JSON.parse(String(call[0])) as Record<string, unknown>);
    expect(events).toContainEqual(
      expect.objectContaining({ evt: 'relay.vps_unreachable', target: '127.0.0.1:45872', timeoutMs: 150 }),
    );
  });

  it('开启 + 可达：relayOk:true，探测器收到 RELAY_ADDR 与默认 1500ms 上限', async () => {
    setRelayEnv({ ...VPS, RELAY_PROBE: 'on' });
    const probe = vi.fn(async () => ({ ok: true, timedOut: false }));
    expect(await relayConfigured(env as unknown as Env, probe)).toBe(true);
    expect(probe).toHaveBeenCalledWith({ host: '203.0.113.7', port: 9802 }, 1500);
  });

  it('探测拒绝（opened reject）：timedOut:false，失败也关连接', async () => {
    const close = vi.fn(async () => {});
    const openTcp = () =>
      ({ opened: Promise.reject(new Error('ECONNREFUSED')), close }) as unknown as Socket;

    const result = await probeRelayTcp({ host: '203.0.113.7', port: 9802 }, 1_500, openTcp);
    expect(result).toEqual({ ok: false, timedOut: false });
    expect(close).toHaveBeenCalled();
  });

  it('探测成功（opened 落定）：ok:true 并立刻关连接', async () => {
    const close = vi.fn(async () => {});
    const openTcp = () =>
      ({ opened: Promise.resolve({ remoteAddress: '203.0.113.7' }), close }) as unknown as Socket;

    const result = await probeRelayTcp({ host: '203.0.113.7', port: 9802 }, 1_500, openTcp);
    expect(result).toEqual({ ok: true, timedOut: false });
    expect(close).toHaveBeenCalled();
  });

  it('连接器同步抛错：按不可达（timedOut:false）处理，不让异常冒到 /healthz', async () => {
    // connect() 在地址族不支持等情况下可能同步抛错；/healthz 是公开端点，
    // 一次探测器异常不能变成 500（那会被监控误读成数据库挂了）。
    const openTcp = () => {
      throw new Error('sockets unsupported');
    };
    const result = await probeRelayTcp({ host: '203.0.113.7', port: 9802 }, 1_000, openTcp);
    expect(result).toEqual({ ok: false, timedOut: false });
  });

  it('探测超时：probeRelayTcp 在超时后返回 timedOut:true 并关闭连接', async () => {
    // 假连接器：opened 永不落定，模拟「TCP 握手没有回应」；不需要依赖黑洞 IP。
    const close = vi.fn(async () => {});
    const openTcp = () =>
      ({ opened: new Promise<SocketInfo>(() => {}), close }) as unknown as Socket;

    const started = Date.now();
    const result = await probeRelayTcp({ host: '203.0.113.7', port: 9802 }, 120, openTcp);
    expect(result).toEqual({ ok: false, timedOut: true });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(close).toHaveBeenCalled();
  });

  it('探测超时计入 relayOk:false，日志标 timedOut:true', async () => {
    setRelayEnv({ ...VPS, RELAY_PROBE: 'on', RELAY_PROBE_TIMEOUT_MS: '250' });
    const probe = vi.fn(async () => ({ ok: false, timedOut: true }));
    const warnSpy = vi.spyOn(console, 'warn');

    expect(await relayConfigured(env as unknown as Env, probe)).toBe(false);
    expect(probe).toHaveBeenCalledWith({ host: '203.0.113.7', port: 9802 }, 250);

    const events = warnSpy.mock.calls.map((call) => JSON.parse(String(call[0])) as Record<string, unknown>);
    expect(events).toContainEqual(
      expect.objectContaining({ evt: 'relay.vps_unreachable', timedOut: true, timeoutMs: 250 }),
    );
  });

  it('超时上限：RELAY_PROBE_TIMEOUT_MS 再大也只等 5000ms', async () => {
    setRelayEnv({ ...VPS, RELAY_PROBE: '1', RELAY_PROBE_TIMEOUT_MS: '600000' });
    const probe = vi.fn(async () => ({ ok: true, timedOut: false }));
    await relayConfigured(env as unknown as Env, probe);
    expect(probe).toHaveBeenCalledWith({ host: '203.0.113.7', port: 9802 }, 5_000);
  });

  it('RELAY_PROBE 拼错时按关闭处理并告警（不静默）', async () => {
    setRelayEnv({ ...VPS, RELAY_PROBE: 'enable' });
    const warnSpy = vi.spyOn(console, 'warn');
    const probe = vi.fn(async () => ({ ok: false, timedOut: false }));

    expect(await relayConfigured(env as unknown as Env, probe)).toBe(true);
    expect(probe).not.toHaveBeenCalled();

    const events = warnSpy.mock.calls.map((call) => JSON.parse(String(call[0])) as Record<string, unknown>);
    expect(events).toContainEqual(expect.objectContaining({ evt: 'relay.probe_value_invalid' }));
  });

  it('/api/relay 不做探测：端点不可达时仍 200 下发配置（探测只影响 /healthz）', async () => {
    setRelayEnv({ ...VPS, RELAY_ADDR: '127.0.0.1:45872', RELAY_PROBE: 'on' });
    const started = Date.now();
    const response = await getRelay();
    expect(response.status).toBe(200);
    // 不探测的证据：没有等满 1500ms 的握手超时，响应是立即回来的。
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(await response.json()).toEqual({
      mode: 'vps',
      relay: { url: 'relay.example.com:9802', addr: '127.0.0.1:45872' },
    });
  });
});

describe('turn 模式', () => {
  it('用 Bearer Secret 调上游并以 ttl 换回短期凭据', async () => {
    setRelayEnv({
      RELAY_MODE: 'turn',
      TURN_KEY_ID: 'key-id-123',
      TURN_KEY_SECRET: 'turn-secret-abc',
      TURN_TTL_SECONDS: '900',
    });
    const calls: UpstreamCall[] = [];
    stubUpstream({ calls });

    const before = Date.now();
    const response = await getRelay();
    const after = Date.now();
    const text = await response.text();
    expect(response.status).toBe(200);

    const body = JSON.parse(text) as {
      mode: string;
      iceServers: typeof ICE_SERVERS;
      expiresAt: number;
    };
    expect(body.mode).toBe('turn');
    // stun: 条目不带凭据，只下发 turn:/turns:，客户端拿到的是一份可用于中继的地址。
    expect(body.iceServers).toEqual({
      urls: ICE_SERVERS.urls.filter((url) => /^turns?:/.test(url)),
      username: ICE_SERVERS.username,
      credential: ICE_SERVERS.credential,
    });
    expect(body.expiresAt).toBeGreaterThanOrEqual(before + 900_000);
    expect(body.expiresAt).toBeLessThanOrEqual(after + 900_000);
    // Secret 只能出现在对上游的 Authorization 头里，响应正文绝不能有。
    expect(text).not.toContain('turn-secret-abc');

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(
      'https://rtc.live.cloudflare.com/v1/turn/keys/key-id-123/credentials/generate-ice-servers',
    );
    expect(calls[0]?.authorization).toBe('Bearer turn-secret-abc');
    expect(calls[0]?.body).toBe(JSON.stringify({ ttl: 900 }));
  });

  it('第二次调用命中进程内缓存，不再打上游', async () => {
    setRelayEnv({
      RELAY_MODE: 'turn',
      TURN_KEY_ID: 'key-id-123',
      TURN_KEY_SECRET: 'turn-secret-abc',
      TURN_TTL_SECONDS: '901',
    });
    const calls: UpstreamCall[] = [];
    stubUpstream({ calls });
    const logSpy = vi.spyOn(console, 'log');

    const first = await getRelay();
    const firstBody = await first.json();
    const second = await getRelay();
    const secondBody = await second.json();

    expect(calls).toHaveLength(1);
    // 整份 payload（含 expiresAt）都复用：客户端两次拿到的就是同一份凭据。
    expect(secondBody).toEqual(firstBody);
    const logged = JSON.stringify(logSpy.mock.calls);
    expect(logged).toContain('relay.turn_issued');
    expect(logged).toContain('relay.turn_cache_hit');
  });

  it('上游非 2xx → 502 turn_error，带状态码但不转发正文', async () => {
    setRelayEnv({
      RELAY_MODE: 'turn',
      TURN_KEY_ID: 'key-id-123',
      TURN_KEY_SECRET: 'turn-secret-abc',
      TURN_TTL_SECONDS: '902',
    });
    stubUpstream({ status: 503, payload: 'upstream secret body', calls: [] });

    const response = await getRelay();
    expect(response.status).toBe(502);
    const text = await response.text();
    const body = JSON.parse(text) as Record<string, unknown>;
    expect(body.error).toBe('turn_error');
    expect(body.upstreamStatus).toBe(503);
    expect(text).not.toContain('upstream secret body');
    expect(text).not.toContain('turn-secret-abc');
  });

  it('上游网络失败 → 502 turn_error，upstreamStatus 为 null', async () => {
    setRelayEnv({
      RELAY_MODE: 'turn',
      TURN_KEY_ID: 'key-id-123',
      TURN_KEY_SECRET: 'turn-secret-abc',
      TURN_TTL_SECONDS: '903',
    });
    vi.stubGlobal('fetch', async () => {
      throw new Error('connect timeout');
    });

    const response = await getRelay();
    expect(response.status).toBe(502);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.error).toBe('turn_error');
    expect(body.upstreamStatus).toBeNull();
  });

  // Cloudflare 现网返回 iceServers 数组而不是单对象，下面两组用例锁住两种形状都能用。
  it('上游返回 iceServers 数组形状时同样能解析（现网形状）', async () => {
    setRelayEnv({
      RELAY_MODE: 'turn',
      TURN_KEY_ID: 'key-id-123',
      TURN_KEY_SECRET: 'turn-secret-abc',
      TURN_TTL_SECONDS: '904',
    });
    stubUpstream({
      calls: [],
      payload: {
        iceServers: [
          { urls: ['stun:stun.cloudflare.com:3478'] },
          {
            urls: ['turn:turn.cloudflare.com:3478?transport=udp', 'turn:turn.cloudflare.com:3478?transport=tcp'],
            username: 'array-user',
            credential: 'array-credential',
          },
          { urls: 'turns:turn.cloudflare.com:5349?transport=tcp', username: 'array-user', credential: 'array-credential' },
        ],
      },
    });

    const response = await getRelay();
    expect(response.status).toBe(200);
    const body = (await response.json()) as { iceServers: { urls: string[]; username: string; credential: string } };
    expect(body.iceServers.username).toBe('array-user');
    expect(body.iceServers.credential).toBe('array-credential');
    expect(body.iceServers.urls).toEqual([
      'turn:turn.cloudflare.com:3478?transport=udp',
      'turn:turn.cloudflare.com:3478?transport=tcp',
      'turns:turn.cloudflare.com:5349?transport=tcp',
    ]);
  });

  it('数组里没有 turn: 地址或缺凭据 → 502 turn_error（不把半截配置发出去）', async () => {
    setRelayEnv({
      RELAY_MODE: 'turn',
      TURN_KEY_ID: 'key-id-123',
      TURN_KEY_SECRET: 'turn-secret-abc',
      TURN_TTL_SECONDS: '905',
    });
    stubUpstream({
      status: 201,
      calls: [],
      payload: { iceServers: [{ urls: ['stun:stun.cloudflare.com:3478'] }] },
    });

    const response = await getRelay();
    expect(response.status).toBe(502);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.error).toBe('turn_error');
    expect(body.upstreamStatus).toBe(201);
  });

  it('缺 TURN_KEY_SECRET → 500 relay_misconfigured', async () => {
    setRelayEnv({ RELAY_MODE: 'turn', TURN_KEY_ID: 'key-id-123' });
    const response = await getRelay();
    expect(response.status).toBe(500);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.error).toBe('relay_misconfigured');
    expect(body.missing).toEqual(['TURN_KEY_SECRET']);
  });
});

describe('未知模式与 healthz', () => {
  it('不认识的 RELAY_MODE → 500 relay_misconfigured（missing 为空并说明枚举）', async () => {
    setRelayEnv({ RELAY_MODE: 'bogus' });
    const response = await getRelay();
    expect(response.status).toBe(500);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.error).toBe('relay_misconfigured');
    expect(body.missing).toEqual([]);
    expect(String(body.errorDetail)).toContain('off');
    expect(String(body.errorDetail)).toContain('turn');
  });

  it('healthz 的 relayOk 按模式判断变量是否齐全', async () => {
    setRelayEnv({ RELAY_MODE: 'off' });
    expect(await readHealthz()).toMatchObject({ relayMode: 'off', relayOk: true });

    setRelayEnv({ RELAY_MODE: 'vps', RELAY_URL: 'relay.example.com:9802' });
    expect(await readHealthz()).toMatchObject({ relayMode: 'vps', relayOk: false });

    setRelayEnv({
      RELAY_MODE: 'vps',
      RELAY_URL: 'relay.example.com:9802',
      RELAY_ADDR: '203.0.113.7:9802',
    });
    expect(await readHealthz()).toMatchObject({ relayMode: 'vps', relayOk: true });

    setRelayEnv({ RELAY_MODE: 'turn', TURN_KEY_ID: 'key-id-123', TURN_KEY_SECRET: 's' });
    expect(await readHealthz()).toMatchObject({ relayMode: 'turn', relayOk: true });

    setRelayEnv({ RELAY_MODE: 'bogus' });
    expect(await readHealthz()).toMatchObject({ relayMode: 'bogus', relayOk: false });
  });
});

/**
 * 上游异常形状与故障的降级：拿不到「至少一条 turn:/turns: 地址 + username + credential」就 502 turn_error，
 * 不把半截配置下发给客户端；上游正文不转发、Secret 不回显。
 */
describe('上游异常形状与故障的降级', () => {
  function turnEnv(ttl: string): void {
    setRelayEnv({
      RELAY_MODE: 'turn',
      TURN_KEY_ID: 'key-id-123',
      TURN_KEY_SECRET: 'turn-secret-abc',
      TURN_TTL_SECONDS: ttl,
    });
  }

  it('上游 500 → 502 turn_error，带状态码但不转发正文', async () => {
    turnEnv('906');
    stubUpstream({ status: 500, payload: 'internal upstream detail', calls: [] });

    const response = await getRelay();
    expect(response.status).toBe(502);
    const text = await response.text();
    const body = JSON.parse(text) as Record<string, unknown>;
    expect(body.error).toBe('turn_error');
    expect(body.upstreamStatus).toBe(500);
    expect(text).not.toContain('internal upstream detail');
    expect(text).not.toContain('turn-secret-abc');
  });

  it('上游超时（fetch 抛 AbortError）→ 502 turn_error，upstreamStatus 为 null', async () => {
    turnEnv('907');
    vi.stubGlobal('fetch', async () => {
      const error = new Error('The operation was aborted');
      error.name = 'AbortError';
      throw error;
    });

    const response = await getRelay();
    expect(response.status).toBe(502);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.error).toBe('turn_error');
    expect(body.upstreamStatus).toBeNull();
  });

  it('上游 200 但正文不是 JSON → 502 turn_error（按坏结构处理）', async () => {
    turnEnv('908');
    stubUpstream({ status: 200, payload: '<html>gateway</html>', calls: [] });

    const response = await getRelay();
    expect(response.status).toBe(502);
    const text = await response.text();
    expect((JSON.parse(text) as Record<string, unknown>).error).toBe('turn_error');
    expect(text).not.toContain('turn-secret-abc');
  });

  it('iceServers 为 null / 空数组 → 502 turn_error', async () => {
    turnEnv('909');
    stubUpstream({ calls: [], payload: { iceServers: null } });
    let response = await getRelay();
    expect(response.status).toBe(502);
    expect(((await response.json()) as Record<string, unknown>).upstreamStatus).toBe(200);

    turnEnv('910');
    stubUpstream({ calls: [], payload: { iceServers: [] } });
    response = await getRelay();
    expect(response.status).toBe(502);
    expect(((await response.json()) as Record<string, unknown>).error).toBe('turn_error');
  });

  it('只有 stun 地址（对象形状）→ 502，响应里不出现 stun:', async () => {
    turnEnv('911');
    stubUpstream({
      calls: [],
      payload: {
        iceServers: {
          urls: ['stun:stun.cloudflare.test:3478'],
          username: 'only-stun',
          credential: 'only-stun-credential',
        },
      },
    });

    const response = await getRelay();
    expect(response.status).toBe(502);
    const text = await response.text();
    expect((JSON.parse(text) as Record<string, unknown>).error).toBe('turn_error');
    expect(text).not.toContain('stun:');
  });

  it('数组条目混入字符串/无 urls 对象时被忽略；turn 地址去重并按 trim 归一', async () => {
    turnEnv('912');
    stubUpstream({
      calls: [],
      payload: {
        iceServers: [
          'not-an-object',
          { urls: null },
          {
            urls: [
              123,
              'turn:turn.cloudflare.test:3478?transport=udp',
              ' turn:turn.cloudflare.test:3478?transport=udp ',
            ],
            username: 'mixed-user',
            credential: 'mixed-credential',
          },
          {
            urls: ['turns:turn.cloudflare.test:5349?transport=tcp'],
            username: 'second-user-ignored',
            credential: 'second-credential-ignored',
          },
        ],
      },
    });

    const response = await getRelay();
    expect(response.status).toBe(200);
    const body = (await response.json()) as { iceServers: { urls: string[]; username: string; credential: string } };
    expect(body.iceServers).toEqual({
      urls: [
        'turn:turn.cloudflare.test:3478?transport=udp',
        'turns:turn.cloudflare.test:5349?transport=tcp',
      ],
      username: 'mixed-user',
      credential: 'mixed-credential',
    });
  });

  // 上游挂住时必须有硬超时：否则请求吊到 Worker 平台上限，客户端拿到 1101 而不是 502 turn_error。
  it('调上游时带未中止的 AbortSignal（8 秒硬超时）', async () => {
    turnEnv('914');
    const calls: UpstreamCall[] = [];
    stubUpstream({ calls });

    const response = await getRelay();
    expect(response.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.hasSignal).toBe(true);
    expect(calls[0]?.signalAborted).toBe(false);
  });

  it('上游超时（TimeoutError）→ 502 turn_error，日志用 relay.turn_upstream_timeout 区分', async () => {
    turnEnv('915');
    const errorSpy = vi.spyOn(console, 'error');
    vi.stubGlobal('fetch', async () => {
      const error = new Error('The operation was aborted due to timeout');
      error.name = 'TimeoutError';
      throw error;
    });

    const response = await getRelay();
    expect(response.status).toBe(502);
    const text = await response.text();
    const body = JSON.parse(text) as Record<string, unknown>;
    expect(body.error).toBe('turn_error');
    expect(body.upstreamStatus).toBeNull();
    expect(text).not.toContain('turn-secret-abc');

    const logged = JSON.stringify(errorSpy.mock.calls);
    expect(logged).toContain('relay.turn_upstream_timeout');
    expect(logged).not.toContain('relay.turn_upstream_failed');
  });

  it('单对象 + urls 是单个字符串（个别版本形状）→ 200 且 urls 归一成数组', async () => {
    turnEnv('913');
    stubUpstream({
      calls: [],
      payload: {
        iceServers: {
          urls: 'turns:turn.cloudflare.test:5349?transport=tcp',
          username: 'single-user',
          credential: 'single-credential',
        },
      },
    });

    const response = await getRelay();
    expect(response.status).toBe(200);
    const body = (await response.json()) as { iceServers: { urls: string[]; username: string; credential: string } };
    expect(body.iceServers).toEqual({
      urls: ['turns:turn.cloudflare.test:5349?transport=tcp'],
      username: 'single-user',
      credential: 'single-credential',
    });
  });
});

async function readHealthz(): Promise<Record<string, unknown>> {
  const response = await SELF.fetch('https://example.com/healthz');
  expect(response.status).toBe(200);
  return (await response.json()) as Record<string, unknown>;
}
