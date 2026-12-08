/**
 * 控制台的 HTTP 客户端：同源 fetch + Cookie，写操作自动带 X-CSRF-Token。
 *
 * 错误一律抛 ApiError，页面只对 code 分支，文案走 messages.ts。
 * 401 时顺手清空内存登录态，页面会退回登录页。
 */
import { errorMessage } from './messages';
import { getSession, setSession } from './session';

export class ApiError extends Error {
  readonly code: string;
  readonly status: number;
  readonly retryAfterSeconds?: number;
  /** 服务端错误响应体原文。relay_misconfigured 要展示 missing / invalid 明细，多数页面只看 code。 */
  readonly body?: Record<string, unknown>;

  constructor(code: string, status: number, message?: string, retryAfterSeconds?: number, body?: Record<string, unknown>) {
    super(message ?? errorMessage(code));
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
    this.retryAfterSeconds = retryAfterSeconds;
    this.body = body;
  }
}

export type ApiMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface ApiOptions {
  method?: ApiMethod;
  body?: unknown;
  signal?: AbortSignal;
}

export async function api<T>(path: string, options: ApiOptions = {}): Promise<T> {
  const method = options.method ?? 'GET';
  const headers: Record<string, string> = { accept: 'application/json' };

  if (options.body !== undefined) headers['content-type'] = 'application/json';
  if (method !== 'GET') {
    const csrf = getSession()?.csrf;
    if (csrf) headers['x-csrf-token'] = csrf;
  }

  let response: Response;
  try {
    response = await fetch(path, {
      method,
      headers,
      credentials: 'same-origin',
      signal: options.signal,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    throw new ApiError('network_error', 0);
  }

  const payload = await readJsonObject(response);
  if (!response.ok) {
    const code = typeof payload?.error === 'string' ? payload.error : 'internal_error';
    const serverMessage = typeof payload?.message === 'string' ? payload.message : undefined;
    const retryAfter = typeof payload?.retryAfterSeconds === 'number' ? payload.retryAfterSeconds : undefined;
    if (response.status === 401) setSession(null);
    throw new ApiError(code, response.status, serverMessage, retryAfter, payload ?? undefined);
  }
  if (!payload) throw new ApiError('bad_response', response.status);
  return payload as T;
}

/** 把 ApiError 之外的意外也压成一句人话，页面直接展示。 */
export function describeError(error: unknown): string {
  if (error instanceof ApiError) return errorMessage(error.code, error.message);
  if (error instanceof Error) return error.message || '未知错误';
  return '未知错误';
}

async function readJsonObject(response: Response): Promise<Record<string, unknown> | null> {
  const text = await response.text();
  if (!text) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}
