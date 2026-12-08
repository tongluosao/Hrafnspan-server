/**
 * TOTP：RFC 6238，HMAC-SHA1，6 位，30 秒步长，验证允许 ±1 步（时钟漂移）。
 */
import { base32Decode, base32Encode, randomBytes, timingSafeEqual } from './crypto';

export const TOTP_STEP_SECONDS = 30;
export const TOTP_DIGITS = 6;
export const TOTP_WINDOW = 1;
export const TOTP_SECRET_BYTES = 20;

export interface TotpVerifyOptions {
  /** 当前时间（毫秒），测试里注入固定时间用。 */
  nowMs?: number;
  /** 允许前后各几步，默认 1。 */
  window?: number;
  stepSeconds?: number;
  digits?: number;
}

export function generateTotpSecret(): string {
  return base32Encode(randomBytes(TOTP_SECRET_BYTES));
}

/** 用 8 字节大端计数器算 HMAC-SHA1 -> 动态截断 -> 十进制码。 */
export async function hotp(secretBase32: string, counter: number, digits: number = TOTP_DIGITS): Promise<string> {
  const keyBytes = base32Decode(secretBase32);
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const message = new Uint8Array(8);
  let remaining = Math.floor(counter);
  for (let i = 7; i >= 0; i -= 1) {
    message[i] = remaining & 0xff;
    remaining = Math.floor(remaining / 256);
  }
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, message));
  const offset = signature[signature.length - 1] & 0x0f;
  const binary =
    ((signature[offset] & 0x7f) << 24) |
    ((signature[offset + 1] & 0xff) << 16) |
    ((signature[offset + 2] & 0xff) << 8) |
    (signature[offset + 3] & 0xff);
  return String(binary % 10 ** digits).padStart(digits, '0');
}

export function totpCounter(nowMs: number = Date.now(), stepSeconds: number = TOTP_STEP_SECONDS): number {
  return Math.floor(nowMs / 1000 / stepSeconds);
}

export function generateTotp(
  secretBase32: string,
  nowMs: number = Date.now(),
  stepSeconds: number = TOTP_STEP_SECONDS,
): Promise<string> {
  return hotp(secretBase32, totpCounter(nowMs, stepSeconds), TOTP_DIGITS);
}

export async function verifyTotp(
  secretBase32: string,
  code: string,
  options: TotpVerifyOptions = {},
): Promise<boolean> {
  const { nowMs = Date.now(), window = TOTP_WINDOW, stepSeconds = TOTP_STEP_SECONDS, digits = TOTP_DIGITS } = options;
  if (typeof secretBase32 !== 'string' || secretBase32.length === 0) return false;
  const normalized = String(code ?? '').replace(/\s/g, '');
  if (!new RegExp(`^\\d{${digits}}$`).test(normalized)) return false;
  const counter = totpCounter(nowMs, stepSeconds);
  for (let delta = -window; delta <= window; delta += 1) {
    const candidate = await hotp(secretBase32, counter + delta, digits);
    if (timingSafeEqual(candidate, normalized)) return true;
  }
  return false;
}
