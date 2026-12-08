import { SELF } from 'cloudflare:test';

export const BASE_URL = 'https://example.com';
export const DEFAULT_PASSWORD = 'correct horse battery staple';

export interface SessionBody {
  ok: boolean;
  error?: string;
  session?: { csrf: string; expiresAt: number };
  user?: { id: string; email: string; role?: string };
  remainingRecoveryCodes?: number;
}

export interface LoginResult {
  response: Response;
  body: SessionBody;
  cookie: string;
  csrf: string;
  token: string;
}

export async function postJson(
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  return SELF.fetch(BASE_URL + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

export async function readJson<T>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

export function sessionCookieHeader(response: Response): string {
  const raw = response.headers.get('set-cookie') ?? '';
  const match = /orm_session=([^;]*)/.exec(raw);
  return match ? `orm_session=${match[1]}` : '';
}

/** 注册按 IP 限流：测试默认给每次 register 不同 IP，否则跑过第 10 个账号后全部 429。 */
let testIpSeq = 0;

export function nextTestIp(): string {
  testIpSeq += 1;
  const block = Math.floor(testIpSeq / 65_536) % 16;
  const host = testIpSeq % 65_536;
  return `198.51.${block}.${host}`;
}

export async function register(
  email: string,
  password: string = DEFAULT_PASSWORD,
  headers: Record<string, string> = {},
): Promise<Response> {
  return postJson('/api/auth/register', { email, password }, {
    'cf-connecting-ip': nextTestIp(),
    ...headers,
  });
}

export async function login(
  email: string,
  password: string = DEFAULT_PASSWORD,
  extra: Record<string, unknown> = {},
): Promise<LoginResult> {
  const response = await postJson('/api/auth/login', { email, password, ...extra });
  const body = await readJson<SessionBody>(response);
  const raw = response.headers.get('set-cookie') ?? '';
  const match = /orm_session=([^;]*)/.exec(raw);
  return {
    response,
    body,
    cookie: match ? `orm_session=${match[1]}` : '',
    csrf: body.session?.csrf ?? '',
    token: match ? match[1] : '',
  };
}

export function authedHeaders(result: LoginResult): Record<string, string> {
  return { cookie: result.cookie, 'x-csrf-token': result.csrf };
}

/** 注册 -> 登录，返回带 Cookie/CSRF 的会话。 */
export async function signUp(
  email: string,
  password: string = DEFAULT_PASSWORD,
): Promise<LoginResult> {
  const registered = await register(email, password);
  if (registered.status !== 201) {
    throw new Error(`register failed: ${registered.status} ${await registered.text()}`);
  }
  const result = await login(email, password);
  if (result.response.status !== 200) {
    throw new Error(`login failed: ${result.response.status}`);
  }
  return result;
}

/** 开启并确认 TOTP，返回 secret / 恢复码 / 已启用的会话。 */
export async function enableTotp(
  session: LoginResult,
  email: string,
): Promise<{ secret: string; recoveryCodes: string[] }> {
  const { generateTotp } = await import('../src/lib/totp');
  const enable = await postJson('/api/auth/totp/enable', {}, authedHeaders(session));
  const enabled = await readJson<{ ok: boolean; secret: string; recoveryCodes: string[] }>(enable);
  if (enable.status !== 200) throw new Error(`totp/enable failed: ${enable.status}`);
  const verify = await postJson(
    '/api/auth/totp/verify',
    { code: await generateTotp(enabled.secret) },
    authedHeaders(session),
  );
  if (verify.status !== 200) throw new Error(`totp/verify failed: ${verify.status}`);
  return { secret: enabled.secret, recoveryCodes: enabled.recoveryCodes };
}


export interface DeviceView {
  id: string;
  name: string;
  pubkey: string;
  createdAt: number;
  lastSeen: number | null;
  online: boolean;
  /** 最近一次上报的首条可拨地址；从未上报为 null。 */
  addr: string | null;
  /** 规范化后的全部地址（0..8 条，保持上报顺序）。 */
  endpoints: string[];
  /** addr 的兼容别名（老客户端键名）。 */
  last_addr: string | null;
  /** 最近一次地址上报时间；从未上报为 null。 */
  addrUpdatedAt: number | null;
}

export interface DeviceEnvelope {
  ok: boolean;
  error?: string;
  device?: DeviceView;
  devices?: DeviceView[];
}

export type SessionState = 'waiting' | 'answered' | 'closed' | 'expired';

export interface SessionView {
  id: string;
  state: SessionState;
  initiatorDeviceId: string;
  targetDeviceId: string;
  candidates: string[];
  offer?: string;
  answer?: string;
  answerCandidates?: string[];
  createdAt: number;
  deadline: number;
  ttlSeconds: number;
}

export interface SessionEnvelope {
  ok: boolean;
  error?: string;
  retryAfterSeconds?: number;
  session?: SessionView;
}

export interface WsMessage {
  type: string;
  deviceId?: string;
  pending?: number;
  delivered?: number;
  sessionId?: string;
  event?: string;
  peerDeviceId?: string;
  deadline?: number;
  ts?: number;
  code?: string;
  message?: string;
  addr?: string;
  endpoints?: string[];
}

export function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export function randomPubkey(): string {
  return toBase64(crypto.getRandomValues(new Uint8Array(32)));
}

/** 把任意文本包成「不透明载荷」，测试里用来验证服务器只搬运不解密。 */
export function opaque(text: string): string {
  return toBase64(new TextEncoder().encode(text));
}

export function unopaque(value: string): string {
  return new TextDecoder().decode(Uint8Array.from(atob(value), (c) => c.charCodeAt(0)));
}

export function authedJsonHeaders(result: LoginResult): Record<string, string> {
  return { 'content-type': 'application/json', ...authedHeaders(result) };
}

export async function createDevice(
  session: LoginResult,
  name: string,
  pubkey: string = randomPubkey(),
): Promise<DeviceView> {
  const response = await postJson('/api/devices', { name, pubkey }, authedHeaders(session));
  const body = await readJson<DeviceEnvelope>(response);
  if (response.status !== 201 || !body.device) {
    throw new Error(`createDevice failed: ${response.status} ${JSON.stringify(body)}`);
  }
  return body.device;
}

export async function listDevices(session: LoginResult): Promise<DeviceView[]> {
  const response = await SELF.fetch(BASE_URL + '/api/devices', { headers: { cookie: session.cookie } });
  const body = await readJson<DeviceEnvelope>(response);
  return body.devices ?? [];
}

export async function getDevice(
  session: LoginResult,
  deviceId: string,
): Promise<{ response: Response; body: DeviceEnvelope }> {
  const response = await SELF.fetch(`${BASE_URL}/api/devices/${deviceId}`, {
    headers: { cookie: session.cookie },
  });
  return { response, body: await readJson<DeviceEnvelope>(response) };
}

export async function createSessionOnServer(
  session: LoginResult,
  body: Record<string, unknown>,
): Promise<{ response: Response; body: SessionEnvelope }> {
  const response = await postJson('/api/sessions', body, authedHeaders(session));
  return { response, body: await readJson<SessionEnvelope>(response) };
}

export async function getSessionOnServer(
  session: LoginResult,
  sessionId: string,
): Promise<{ response: Response; body: SessionEnvelope }> {
  const response = await SELF.fetch(`${BASE_URL}/api/sessions/${sessionId}`, {
    headers: { cookie: session.cookie },
  });
  return { response, body: await readJson<SessionEnvelope>(response) };
}

export async function answerSessionOnServer(
  session: LoginResult,
  sessionId: string,
  body: Record<string, unknown>,
): Promise<{ response: Response; body: SessionEnvelope }> {
  const response = await postJson(`/api/sessions/${sessionId}/answer`, body, authedHeaders(session));
  return { response, body: await readJson<SessionEnvelope>(response) };
}

export async function closeSessionOnServer(
  session: LoginResult,
  sessionId: string,
): Promise<{ response: Response; body: SessionEnvelope }> {
  const response = await SELF.fetch(`${BASE_URL}/api/sessions/${sessionId}`, {
    method: 'DELETE',
    headers: authedHeaders(session),
  });
  return { response, body: await readJson<SessionEnvelope>(response) };
}

export interface OpenSocket {
  response: Response;
  ws: WebSocket;
}

export async function openDeviceSocket(
  deviceId: string,
  cookie: string,
  query = '',
): Promise<OpenSocket> {
  const response = await SELF.fetch(`${BASE_URL}/api/devices/${deviceId}/ws${query}`, {
    headers: { Upgrade: 'websocket', cookie },
  });
  const ws = (response as Response & { webSocket?: WebSocket }).webSocket;
  if (!ws) {
    throw new Error(`ws upgrade failed: ${response.status} ${await response.text()}`);
  }
  ws.accept();
  return { response, ws };
}

export function nextWsMessage(
  ws: WebSocket,
  timeoutMs = 3000,
  accept: (message: WsMessage) => boolean = () => true,
): Promise<WsMessage> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.removeEventListener('message', onMessage);
      reject(new Error('ws message timeout'));
    }, timeoutMs);
    function onMessage(event: MessageEvent) {
      const message = JSON.parse(String(event.data)) as WsMessage;
      if (!accept(message)) return;
      clearTimeout(timer);
      ws.removeEventListener('message', onMessage);
      resolve(message);
    }
    ws.addEventListener('message', onMessage);
  });
}

/** 等一条 session 事件（跳过 ready/pong 等非 session 消息）。 */
export function nextSessionMessage(
  ws: WebSocket,
  event?: string,
  timeoutMs = 3000,
): Promise<WsMessage> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.removeEventListener('message', onMessage);
      reject(new Error('ws session message timeout'));
    }, timeoutMs);
    function onMessage(messageEvent: MessageEvent) {
      const message = JSON.parse(String(messageEvent.data)) as WsMessage;
      if (message.type !== 'session') return;
      if (event !== undefined && message.event !== event) return;
      clearTimeout(timer);
      ws.removeEventListener('message', onMessage);
      resolve(message);
    }
    ws.addEventListener('message', onMessage);
  });
}

/** 收集测试开始后到达的消息，直到测试主动移除监听。 */
export function recordWsMessages(ws: WebSocket) {
  const messages: WsMessage[] = [];
  function onMessage(event: MessageEvent) {
    messages.push(JSON.parse(String(event.data)) as WsMessage);
  }
  ws.addEventListener('message', onMessage);
  return { messages, stop: () => ws.removeEventListener('message', onMessage) };
}

/** 拉取离线积压：发 {"type":"sync"}，收到 synced 为止（含之前到达的 session 消息）。 */
export function syncDeviceSocket(ws: WebSocket, timeoutMs = 3000): Promise<WsMessage[]> {
  return new Promise((resolve) => {
    const messages: WsMessage[] = [];
    const timer = setTimeout(() => {
      cleanup();
      resolve(messages);
    }, timeoutMs);
    function onMessage(event: MessageEvent) {
      const message = JSON.parse(String(event.data)) as WsMessage;
      messages.push(message);
      if (message.type === 'synced') {
        cleanup();
        resolve(messages);
      }
    }
    function cleanup() {
      clearTimeout(timer);
      ws.removeEventListener('message', onMessage);
    }
    ws.addEventListener('message', onMessage);
    ws.send(JSON.stringify({ type: 'sync' }));
  });
}

export function closeSocket(ws: WebSocket): void {
  try {
    ws.close(1000, 'test done');
  } catch {
  // 已经关了
  }
}

/** 从会话消息里挑出指定事件。 */
export function sessionEvents(messages: WsMessage[], event?: string): WsMessage[] {
  return messages.filter((m) => m.type === 'session' && (event === undefined || m.event === event));
}
