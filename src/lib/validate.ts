/**
 * 输入校验：设备名、ed25519 公钥、候选地址列表、不透明载荷、TTL、密码强度。
 * 服务器不解 E2E 载荷，只做「是合法 base64 且不超过上限」这种形状校验。
 */

const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

export const MAX_DEVICE_NAME_LENGTH = 64;
export const MAX_CANDIDATES = 32;
export const MAX_CANDIDATE_LENGTH = 256;
export const MAX_OPAQUE_BYTES = 4096;
export const MIN_TTL_SECONDS = 1;
export const MAX_TTL_SECONDS = 300;
export const DEFAULT_TTL_SECONDS = 60;
export const ED25519_PUBKEY_BYTES = 32;

export function decodeBase64(value: string): Uint8Array | null {
  if (typeof value !== 'string' || value.length === 0 || value.length % 4 !== 0) return null;
  if (!BASE64_PATTERN.test(value)) return null;
  try {
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

/** 设备身份 = ed25519 公钥，标准 base64 编码后的 32 字节。 */
export function isValidEd25519Pubkey(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const bytes = decodeBase64(value);
  return bytes !== null && bytes.length === ED25519_PUBKEY_BYTES;
}

/** 返回规范化（trim 过）的设备名；不合法返回 null。 */
export function validateDeviceName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const name = value.trim();
  if (name.length === 0 || name.length > MAX_DEVICE_NAME_LENGTH) return null;
  if (/[\u0000-\u001f\u007f]/.test(name)) return null;
  return name;
}

/** 候选地址：1..32 条，每条 1..256 字符，不允许控制字符；内容不解析。 */
export function validateCandidates(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_CANDIDATES) return null;
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') return null;
    const candidate = item.trim();
    if (candidate.length === 0 || candidate.length > MAX_CANDIDATE_LENGTH) return null;
    if (/[\u0000-\u001f\u007f]/.test(candidate)) return null;
    out.push(candidate);
  }
  return out;
}

export type PayloadCheck =
  | { ok: true; value: string; bytes: number }
  | { ok: false; reason: 'invalid' | 'too_large' };

/** 不透明载荷：合法 base64、解码后 <= 4 KiB。服务器不解析内容。 */
export function validateOpaquePayload(value: unknown, maxBytes: number = MAX_OPAQUE_BYTES): PayloadCheck {
  if (typeof value !== 'string') return { ok: false, reason: 'invalid' };
  const trimmed = value.trim();
  const bytes = decodeBase64(trimmed);
  if (!bytes) return { ok: false, reason: 'invalid' };
  if (bytes.length > maxBytes) return { ok: false, reason: 'too_large' };
  return { ok: true, value: trimmed, bytes: bytes.length };
}

/** ttlSeconds：缺省 60，整数 1..300，其它一律非法。 */
export function parseTtlSeconds(value: unknown): number | null {
  if (value === undefined || value === null) return DEFAULT_TTL_SECONDS;
  if (typeof value !== 'number' || !Number.isInteger(value)) return null;
  if (value < MIN_TTL_SECONDS || value > MAX_TTL_SECONDS) return null;
  return value;
}

/** 密码强度：注册与邮件重置共用；只做长度约束，返回错误码，合法返回 null。 */
export const MIN_PASSWORD_LENGTH = 8;
export const MAX_PASSWORD_LENGTH = 512;

export function validatePasswordStrength(value: unknown): string | null {
  const password = typeof value === 'string' ? value : '';
  if (password.length < MIN_PASSWORD_LENGTH) return 'password_too_short';
  if (password.length > MAX_PASSWORD_LENGTH) return 'password_too_long';
  return null;
}
