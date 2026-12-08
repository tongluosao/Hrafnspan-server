/**
 * GET /api/relay：把部署者的中继配置下发给客户端。需要登录：TURN 短期凭据是可消耗配额。
 * 三种模式只在 Worker 侧决定：
 * - off：只打洞，失败时给连接码；
 * - vps：自建 relay，下发明文地址；
 * - turn：Realtime TURN，Worker 用 Key Secret 换短期凭据，Secret 不出现在响应/日志/D1。
 */
import { connect } from 'cloudflare:sockets';
import type { Env } from '../env';
import { parseRelayEndpoint } from '../lib/relay-endpoint';
import type { RelayEndpoint } from '../lib/relay-endpoint';
import { getSetting, getSettingNumber } from '../lib/settings';
import type { AuthContext } from './session-auth';
import { errorJson, json } from '../lib/http';

/** 与 wrangler.toml 的注释共用同一份枚举。 */
const RELAY_MODES = ['off', 'vps', 'turn'] as const;

/** Cloudflare Realtime TURN 签发短期凭据的固定端点。 */
const TURN_UPSTREAM_BASE = 'https://rtc.live.cloudflare.com/v1/turn/keys';
const TURN_DEFAULT_TTL_SECONDS = 86_400;
/** 缓存提前 60 秒失效：保证发出去的凭据至少还能用 1 分钟，不会刚下发就过期。 */
const TURN_CACHE_SKEW_MS = 60_000;
/** 上游硬超时：Cloudflare 正常 1 秒内返回；不设超时会吊到平台上限，客户端拿到 1101 而非 502。 */
const TURN_UPSTREAM_TIMEOUT_MS = 8_000;

/**
 * vps 可达性探测（RELAY_PROBE=on 时才跑）：只做一次 TCP 握手，不发任何字节。
 * 默认关：/healthz 是公开端点，跟着每个请求探测会把监控变成压测。
 */
const RELAY_PROBE_DEFAULT_TIMEOUT_MS = 1_500;
const RELAY_PROBE_MIN_TIMEOUT_MS = 100;
/** 硬上限：即使部署者把 RELAY_PROBE_TIMEOUT_MS 填成 600000，/healthz 也最多等 5 秒。 */
const RELAY_PROBE_MAX_TIMEOUT_MS = 5_000;

export interface RelayProbeResult {
  ok: boolean;
  /** true = 在超时上限内没有完成握手；false = 被拒绝/解析失败/主动失败。 */
  timedOut: boolean;
}

/** 探测函数：测试注入假实现，生产用下面的 probeRelayTcp。 */
export type RelayProbe = (endpoint: RelayEndpoint, timeoutMs: number) => Promise<RelayProbeResult>;

export interface TurnIceServers {
  urls: string[];
  username: string;
  credential: string;
}

export interface TurnCredentials {
  mode: 'turn';
  iceServers: TurnIceServers;
  /** 毫秒时间戳，与其它接口的时间字段单位一致。 */
  expiresAt: number;
}

interface TurnCacheEntry {
  payload: TurnCredentials;
  expiresAt: number;
}

/**
 * 进程内缓存（每个 isolate 一份）：TTL 内凭据就是同一份；键里带 keyId，
 * 轮换 TURN Key 后不会误用旧凭据。只放内存，不进 D1 / KV。
 */
const TURN_CACHE = new Map<string, TurnCacheEntry>();

export async function handleRelay(request: Request, env: Env, _auth: AuthContext): Promise<Response> {
  if (request.method !== 'GET') return errorJson(405, 'method_not_allowed');

  const mode = await rawMode(env);
  switch (mode) {
    case 'off':
      // off 明确下发 relay:null，客户端据此走「只打洞 + 连接码」路径，不用猜字段缺失的含义。
      return json({ mode: 'off', relay: null });
    case 'vps':
      return handleVps(env);
    case 'turn':
      return handleTurn(env);
    default:
      // 不认识的字符串按配置错误处理：静默回落 off 会让部署者以为中继开着。
      console.error(JSON.stringify({ evt: 'relay.mode_invalid', mode }));
      return misconfigured(
        [],
        [],
        `RELAY_MODE 只支持 ${RELAY_MODES.join(' | ')}，当前值无法识别`,
      );
  }
}

/**
 * /healthz 的 relayOk：按当前模式判断中继是否可用。
 * - off：恒 true；
 * - vps：变量都在且地址格式合法；RELAY_PROBE=on 时再做一次 TCP 探测，失败即 relayOk:false；
 * - turn：变量都在（不在这里打 Cloudflare，否则 /healthz 变成计费入口）。
 */
export async function relayConfigured(
  env: Env,
  probe: RelayProbe = probeRelayTcp,
): Promise<boolean> {
  switch (await rawMode(env)) {
    case 'off':
      return true;
    case 'vps': {
      const config = await readVpsConfig(env);
      // 缺变量或格式非法都算「配置不健康」，且不浪费一次拨号 —— 先修配置再看可达性。
      if (config.missing.length > 0 || config.invalid.length > 0 || !config.endpoint) return false;
      if (!probeEnabled(env)) return true;
      const timeoutMs = probeTimeoutMs(env);
      const result = await probe(config.endpoint, timeoutMs);
      if (!result.ok) {
        console.warn(
          JSON.stringify({
            evt: 'relay.vps_unreachable',
            target: `${config.endpoint.host}:${config.endpoint.port}`,
            timedOut: result.timedOut,
            timeoutMs,
          }),
        );
      }
      return result.ok;
    }
    case 'turn':
      return (
        hasValue(await getSetting(env, 'TURN_KEY_ID')) &&
        hasValue(await getSetting(env, 'TURN_KEY_SECRET'))
      );
    default:
      return false;
  }
}

export async function rawMode(env: Env): Promise<string> {
  // 未配置等同于 off：不要因为部署者没写这一行就让 /api/relay 变成 500。
  const raw = ((await getSetting(env, 'RELAY_MODE')) ?? 'off').trim().toLowerCase();
  return raw.length > 0 ? raw : 'off';
}

function hasValue(value: string | undefined): boolean {
  return typeof value === 'string' && value.trim().length > 0;
}

interface VpsConfig {
  url: string;
  addr: string;
  /** addr 的解析结果；地址缺失或格式非法时为 null（此时不探测）。 */
  endpoint: RelayEndpoint | null;
  missing: string[];
  invalid: string[];
}

async function readVpsConfig(env: Env): Promise<VpsConfig> {
  const url = ((await getSetting(env, 'RELAY_URL')) ?? '').trim();
  const addr = ((await getSetting(env, 'RELAY_ADDR')) ?? '').trim();
  const missing: string[] = [];
  const invalid: string[] = [];
  if (!url) missing.push('RELAY_URL');
  else if (!parseRelayEndpoint(url)) invalid.push('RELAY_URL');
  if (!addr) missing.push('RELAY_ADDR');
  else if (!parseRelayEndpoint(addr)) invalid.push('RELAY_ADDR');
  return {
    url,
    addr,
    endpoint: invalid.length === 0 ? parseRelayEndpoint(addr) : null,
    missing,
    invalid,
  };
}

/**
 * vps 档下发。这里不做可达性探测（属于 /healthz）：端点暂时不可达时配置仍应发下去；
 * 格式非法则必须报错而不是 200。
 */
async function handleVps(env: Env): Promise<Response> {
  const config = await readVpsConfig(env);
  // 只回显缺了/错了哪个变量名，不回显任何值：变量名能排障，值可能是内网地址。
  if (config.missing.length > 0) {
    return misconfigured(config.missing, [], 'vps 模式需要 RELAY_URL 与 RELAY_ADDR');
  }
  if (config.invalid.length > 0) {
    console.error(JSON.stringify({ evt: 'relay.vps_invalid_endpoint', invalid: config.invalid }));
    return misconfigured(
      [],
      config.invalid,
      'vps 地址必须是 host:port（不要带 scheme/路径，端口 1..65535；IPv6 用 [addr]:port）',
    );
  }

  return json({ mode: 'vps', relay: { url: config.url, addr: config.addr } });
}

/** RELAY_PROBE：on/true/1/yes 开启，off/false/0/no/未设 关闭；其它值按关闭处理并告警一次。 */
const WARNED_PROBE_VALUES = new Set<string>();

function probeEnabled(env: Env): boolean {
  const raw = typeof env.RELAY_PROBE === 'string' ? env.RELAY_PROBE.trim().toLowerCase() : '';
  if (raw === '' || raw === 'off' || raw === 'false' || raw === '0' || raw === 'no') return false;
  if (raw === 'on' || raw === 'true' || raw === '1' || raw === 'yes') return true;
  // 拼错（如 `RELAY_PROBE=enable`）如果静默当关闭，监控会一直绿而实际没探测过 —— 必须吭声。
  if (!WARNED_PROBE_VALUES.has(raw)) {
    WARNED_PROBE_VALUES.add(raw);
    console.warn(JSON.stringify({ evt: 'relay.probe_value_invalid', value: raw }));
  }
  return false;
}

/** 探测超时：默认 1500ms，可配但夹在 100..5000ms；非法值回落默认。 */
function probeTimeoutMs(env: Env): number {
  const raw = typeof env.RELAY_PROBE_TIMEOUT_MS === 'string' ? env.RELAY_PROBE_TIMEOUT_MS.trim() : '';
  if (!/^[0-9]{1,6}$/.test(raw)) return RELAY_PROBE_DEFAULT_TIMEOUT_MS;
  const value = Number(raw);
  return Math.min(RELAY_PROBE_MAX_TIMEOUT_MS, Math.max(RELAY_PROBE_MIN_TIMEOUT_MS, value));
}

type TcpConnector = (address: { hostname: string; port: number }) => Socket;

/**
 * 对 host:port 做一次 TCP 握手（不写任何字节），带硬超时。
 * 自建 relay 是裸 TCP 服务（握手魔数 ORLY），用 fetch 探测会把健康中继判成不可达。
 * openTcp 可注入，便于测试覆盖探测超时分支。
 */
export async function probeRelayTcp(
  endpoint: RelayEndpoint,
  timeoutMs: number,
  openTcp: TcpConnector = connect,
): Promise<RelayProbeResult> {
  let socket: Socket | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    socket = openTcp({ hostname: endpoint.host, port: endpoint.port });
    // connect() 只建对象；opened 才代表三次握手完成，被拒绝/解析失败都在这里 reject。
    const opened = socket.opened.then(
      () => ({ ok: true, timedOut: false }),
      () => ({ ok: false, timedOut: false }),
    );
    const timedOut = new Promise<RelayProbeResult>((resolve) => {
      timer = setTimeout(() => resolve({ ok: false, timedOut: true }), timeoutMs);
    });
    return await Promise.race([opened, timedOut]);
  } catch {
    return { ok: false, timedOut: false };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (socket) {
      // 握手成功也要立刻关掉：探测只需要「端口活着」，不占着中继的连接配额。
      try {
        void socket.close().catch(() => {});
      } catch {
      // 已经关了
      }
    }
  }
}

async function handleTurn(env: Env): Promise<Response> {
  const keyId = ((await getSetting(env, 'TURN_KEY_ID')) ?? '').trim();
  const secret = ((await getSetting(env, 'TURN_KEY_SECRET')) ?? '').trim();
  const missing: string[] = [];
  if (!keyId) missing.push('TURN_KEY_ID');
  if (!secret) missing.push('TURN_KEY_SECRET');
  if (missing.length > 0) return misconfigured(missing, [], 'turn 模式需要 TURN_KEY_ID 与 TURN_KEY_SECRET');

  const ttl = await turnTtlSeconds(env);
  const cacheKey = `${keyId}:${ttl}`;
  const now = Date.now();

  const cached = TURN_CACHE.get(cacheKey);
  if (cached && cached.expiresAt - TURN_CACHE_SKEW_MS > now) {
    console.log(JSON.stringify({ evt: 'relay.turn_cache_hit', expiresAt: cached.expiresAt }));
    return json(cached.payload);
  }

  const endpoint = `${TURN_UPSTREAM_BASE}/${encodeURIComponent(keyId)}/credentials/generate-ice-servers`;
  let upstream: Response;
  try {
    upstream = await fetch(endpoint, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${secret}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ ttl }),
      // 超时后 fetch 以 TimeoutError/AbortError 拒绝，走下面同一个 502 分支。
      signal: AbortSignal.timeout(TURN_UPSTREAM_TIMEOUT_MS),
    });
  } catch (error) {
    // 网络层失败没有状态码；日志只写错误类型，不写 headers/body（里面可能有 Secret）。
    // 超时单独记一个事件名，排障时能和「连不上」区分开（两者对外都是 502）。
    const timedOut = isTimeoutError(error);
    console.error(
      JSON.stringify({
        evt: timedOut ? 'relay.turn_upstream_timeout' : 'relay.turn_upstream_failed',
        error: String(error),
      }),
    );
    return errorJson(502, 'turn_error', { upstreamStatus: null });
  }

  if (!upstream.ok) {
    // 只记状态码：上游错误正文可能回显 Key 信息，原样转发或落盘都等于二次泄露。
    console.error(JSON.stringify({ evt: 'relay.turn_upstream_error', status: upstream.status }));
    return errorJson(502, 'turn_error', { upstreamStatus: upstream.status });
  }

  let data: unknown = null;
  try {
    data = await upstream.json();
  } catch {
    data = null;
  }

  const iceServers = parseIceServers(data);
  if (!iceServers) {
    // 200 但结构不对（改版/被中间层改写）：按上游失败处理，不把半截配置发给客户端。
    console.error(JSON.stringify({ evt: 'relay.turn_bad_payload' }));
    return errorJson(502, 'turn_error', { upstreamStatus: upstream.status });
  }

  const expiresAt = now + ttl * 1000;
  const payload: TurnCredentials = { mode: 'turn', iceServers, expiresAt };
  TURN_CACHE.set(cacheKey, { payload, expiresAt });
  console.log(JSON.stringify({ evt: 'relay.turn_issued', expiresAt }));
  return json(payload);
}

/**
 * Cloudflare 响应有两种形状：iceServers 单对象，或 iceServers 数组（现网实际返回）。
 * urls 单个字符串统一成数组；缺 username/credential 视为失败。
 * 数组形状合并成一条：同一份 credential 对所有 turn: 地址有效。只保留 turn:，丢弃 stun:。
 */
function parseIceServers(data: unknown): TurnIceServers | null {
  if (typeof data !== 'object' || data === null) return null;
  const ice = (data as { iceServers?: unknown }).iceServers;
  if (ice === null || typeof ice !== 'object') return null;

  const entries: Record<string, unknown>[] = Array.isArray(ice)
    ? ice.filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null)
    : [ice as Record<string, unknown>];
  if (entries.length === 0) return null;

  const urls: string[] = [];
  const seen = new Set<string>();
  let username = '';
  let credential = '';
  for (const record of entries) {
    const rawUrls = record.urls;
    const list = typeof rawUrls === 'string'
      ? [rawUrls]
      : Array.isArray(rawUrls)
        ? rawUrls.filter((item): item is string => typeof item === 'string')
        : [];
    for (const item of list) {
      const url = item.trim();
      if (!/^turns?:/.test(url) || seen.has(url)) continue;
      seen.add(url);
      urls.push(url);
    }
    if (!username && typeof record.username === 'string') username = record.username;
    if (!credential && typeof record.credential === 'string') credential = record.credential;
  }
  if (urls.length === 0 || !username || !credential) return null;

  return { urls, username, credential };
}

/** AbortSignal.timeout 在运行时抛的是 TimeoutError（DOMException），Node 里可能是 AbortError。 */
function isTimeoutError(error: unknown): boolean {
  const name = typeof error === 'object' && error !== null ? (error as { name?: unknown }).name : undefined;
  return name === 'TimeoutError' || name === 'AbortError';
}

async function turnTtlSeconds(env: Env): Promise<number> {
  const value = await getSettingNumber(env, 'TURN_TTL_SECONDS');
  // 只接受正整数秒，配错时回落默认值：可选参数写错不该让整个中继不可用。
  return value !== undefined && Number.isInteger(value) && value > 0 ? value : TURN_DEFAULT_TTL_SECONDS;
}

function misconfigured(
  missing: string[],
  invalid: string[],
  errorDetail: string,
): Response {
  // missing = 没配；invalid = 配了但不是 host:port。两个数组都只放变量名，绝不回显值。
  return errorJson(500, 'relay_misconfigured', { missing, invalid, errorDetail });
}
