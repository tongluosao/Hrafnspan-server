/**
 * 运行时配置（管理台可改，优先于环境变量）。
 * 普通配置明文存 D1；机密（RESEND_API_KEY / TURN_KEY_SECRET）AES-GCM 加密后存 D1。
 * 环境变量兜底：库里没有该键时才读。加密密钥来自 CONFIG_KEK，缺失时机密写不进、读不出。
 * 缓存：isolate 内 15 秒 TTL，写入即失效（跨 isolate 最多 15 秒）。
 * 空串 / 纯空白 / 解不开 / NULL 一律等同「库里没有」，继续回落环境变量。
 */
import type { Env } from '../env';

export const REGISTRATION_EMAIL_VERIFICATION = 'REGISTRATION_EMAIL_VERIFICATION';
/** 公开注册开关：首个管理员注册后自动写成 off，之后要重开得在这里显式写 on。 */
export const ALLOW_REGISTRATION = 'ALLOW_REGISTRATION';

export const SETTING_KEYS = [
  'EMAIL_PROVIDER',
  'EMAIL_FROM',
  'RESEND_API_KEY',
  'RESET_BASE_URL',
  ALLOW_REGISTRATION,
  REGISTRATION_EMAIL_VERIFICATION,
  'RELAY_MODE',
  'RELAY_URL',
  'RELAY_ADDR',
  'TURN_KEY_ID',
  'TURN_KEY_SECRET',
  'TURN_TTL_SECONDS',
] as const;

export type SettingKey = (typeof SETTING_KEYS)[number];

const SETTING_KEY_SET = new Set<string>(SETTING_KEYS);

/** 需要加密存储的键：其余按明文存。 */
export const SECRET_KEYS = new Set<SettingKey>(['RESEND_API_KEY', 'TURN_KEY_SECRET']);

export function isSettingKey(key: string): key is SettingKey {
  return SETTING_KEY_SET.has(key);
}

export function isSecretKey(key: string): boolean {
  return SECRET_KEYS.has(key as SettingKey);
}

const CACHE_TTL_MS = 15_000;
interface CacheEntry {
  value: string | undefined;
  expiresAt: number;
}
const CACHE = new Map<string, CacheEntry>();

export function invalidateSettingsCache(): void {
  CACHE.clear();
}

function envFallback(env: Env, key: string): string | undefined {
  const raw = (env as unknown as Record<string, unknown>)[key];
  return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : undefined;
}

/** CONFIG_KEK 存在才算「能读写机密」。不要求长度，但会拒绝明显太短的（< 16 字符）。 */
export function kekConfigured(env: Env): boolean {
  const kek = typeof env.CONFIG_KEK === 'string' ? env.CONFIG_KEK.trim() : '';
  return kek.length >= 16;
}

async function aesKey(env: Env): Promise<CryptoKey> {
  const kek = String(env.CONFIG_KEK ?? '');
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(kek));
  return crypto.subtle.importKey('raw', digest, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function fromBase64(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** 密文格式：v1:<iv b64>:<ciphertext b64>；版本前缀给将来换算法留余地。 */
export async function encryptValue(env: Env, plaintext: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await aesKey(env);
  const cipher = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv },
    key,
    new TextEncoder().encode(plaintext),
  );
  return `v1:${toBase64(iv)}:${toBase64(new Uint8Array(cipher))}`;
}

export async function decryptValue(env: Env, stored: string): Promise<string | undefined> {
  const parts = stored.split(':');
  if (parts.length !== 3 || parts[0] !== 'v1') return undefined;
  try {
    const iv = fromBase64(parts[1]);
    const cipher = fromBase64(parts[2]);
    const key = await aesKey(env);
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, cipher);
    return new TextDecoder().decode(plain);
  } catch {
    // 换了 CONFIG_KEK、或密文损坏：当作未配置，不要抛异常把整个请求打挂。
    console.error(JSON.stringify({ evt: 'settings.decrypt_failed' }));
    return undefined;
  }
}

interface SettingRow {
  key: string;
  value: string;
  is_secret: number;
  updated_at: number;
  updated_by: string | null;
}

async function readRow(env: Env, key: string): Promise<SettingRow | null> {
  const row = await env.DB.prepare(
    'SELECT key, value, is_secret, updated_at, updated_by FROM settings WHERE key = ?',
  )
    .bind(key)
    .first<SettingRow>();
  return row ?? null;
}

/** 空串/纯空白/NULL 都等于没有，避免一行坏数据永久遮蔽环境变量。 */
function usableDbValue(value: string | null | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  return value.trim().length > 0 ? value : undefined;
}

/**
 * 只读 D1 那一层（机密解密），不回落环境变量；undefined = 库里没有可用值。
 * 缓存只缓存这一层，环境变量每次现读。
 */
async function storedSetting(env: Env, key: string, fresh = false): Promise<string | undefined> {
  const now = Date.now();
  const cached = CACHE.get(key);
  // 注册门槛每次读当前值，避免不同 Worker 或 AuthDO 在开关切换后继续用旧策略。
  const isRegistrationGate = key === REGISTRATION_EMAIL_VERIFICATION || key === ALLOW_REGISTRATION;
  if (!fresh && !isRegistrationGate && cached && cached.expiresAt > now) return cached.value;

  let value: string | undefined;
  const row = await readRow(env, key);
  if (row) {
    value = row.is_secret === 1
      ? (kekConfigured(env) ? usableDbValue(await decryptValue(env, row.value)) : undefined)
      : usableDbValue(row.value);
  }
  CACHE.set(key, { value, expiresAt: now + CACHE_TTL_MS });
  return value;
}

/** 取配置值（机密解密）；库里与环境变量都没有时返回 undefined。 */
export async function getSetting(env: Env, key: SettingKey, options?: { fresh?: boolean }): Promise<string | undefined> {
  return (await storedSetting(env, key, options?.fresh)) ?? envFallback(env, key);
}

/** 数字型配置：解析失败按 undefined 处理，调用方自己决定默认值。 */
export async function getSettingNumber(env: Env, key: SettingKey): Promise<number | undefined> {
  const raw = await getSetting(env, key);
  if (!raw) return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export type SettingError = 'unknown_key' | 'kek_missing' | 'db_failed';

export class SettingsError extends Error {
  constructor(readonly reason: SettingError) {
    super(reason);
  }
}

/** 写配置；null / 空串即删除（回落环境变量）。机密缺 CONFIG_KEK 时拒绝写入。 */
export async function setSetting(
  env: Env,
  key: string,
  value: string | null,
  updatedBy: string,
): Promise<void> {
  if (!isSettingKey(key)) throw new SettingsError('unknown_key');
  const secret = isSecretKey(key);
  const trimmed = typeof value === 'string' ? value.trim() : '';

  if (trimmed.length === 0) {
    await env.DB.prepare('DELETE FROM settings WHERE key = ?').bind(key).run();
    CACHE.delete(key);
    return;
  }
  if (secret && !kekConfigured(env)) throw new SettingsError('kek_missing');

  const stored = secret ? await encryptValue(env, trimmed) : trimmed;
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO settings (key, value, is_secret, updated_at, updated_by)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET
       value = excluded.value,
       is_secret = excluded.is_secret,
       updated_at = excluded.updated_at,
       updated_by = excluded.updated_by`,
  )
    .bind(key, stored, secret ? 1 : 0, now, updatedBy)
    .run();
  CACHE.delete(key);
}

export interface SettingView {
  key: string;
  secret: boolean;
  /**
   * db = 库里有可用值；env = 只有环境变量；unset = 都没有。
   * 库里有一行但值不可用时，运行时实际走环境变量，故报 env/unset。
   */
  source: 'db' | 'env' | 'unset';
  hasValue: boolean;
  /** 非机密才回显值；机密只回显是否已配置。 */
  value?: string;
  updatedAt?: number;
  updatedBy?: string;
}

/** 管理台用：列出全部允许键的来源与是否已配置（机密绝不回显值）。 */
export async function listSettings(env: Env): Promise<SettingView[]> {
  const rows = await env.DB.prepare('SELECT key, is_secret, updated_at, updated_by FROM settings')
    .all<{ key: string; is_secret: number; updated_at: number; updated_by: string | null }>();
  const byKey = new Map((rows.results ?? []).map((row) => [row.key, row]));
  const out: SettingView[] = [];
  for (const key of SETTING_KEYS) {
    const row = byKey.get(key);
    const secret = isSecretKey(key);
    // 库里那行存在 ≠ 运行时用得上；source 必须跟实际生效的值走。
    const stored = await storedSetting(env, key);
    if (row && stored !== undefined) {
      out.push({
        key,
        secret,
        source: 'db',
        hasValue: true,
        ...(secret ? {} : { value: stored }),
        updatedAt: row.updated_at,
        ...(row.updated_by ? { updatedBy: row.updated_by } : {}),
      });
      continue;
    }
    const fallback = envFallback(env, key);
    out.push({
      key,
      secret,
      source: fallback ? 'env' : 'unset',
      hasValue: Boolean(fallback),
      ...(secret || !fallback ? {} : { value: fallback }),
    });
  }
  return out;
}