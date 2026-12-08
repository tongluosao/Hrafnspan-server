/**
 * WebCrypto 封装：PBKDF2-SHA256、SHA-256、随机数、base32、定长比较。
 * 只在 Durable Object 里调用（Worker 免费档 10ms CPU 跑不完 PBKDF2）。
 */

const encoder = new TextEncoder();

/**
 * PBKDF2-SHA256 迭代次数。必须是 100_000：Workers 对 WebCrypto PBKDF2 有硬上限，
 * 超过即抛 "iteration counts above 100000 are not supported"；本地 workerd 却接受更高值。
 * users.iterations 逐行保存，平台放宽后可只重算老用户。
 */
export const PBKDF2_ITERATIONS = 100_000;
/** Workers 运行时的硬上限；改大之前先确认平台仍拒绝更高值。 */
export const PBKDF2_MAX_ITERATIONS = 100_000;
export const PBKDF2_HASH = 'SHA-256';
export const PBKDF2_BITS = 256;

export function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0');
  return out;
}

export function hexToBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0) throw new Error('hex length must be even');
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    const byte = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    if (Number.isNaN(byte)) throw new Error('invalid hex');
    out[i] = byte;
  }
  return out;
}

export function randomBytes(size: number): Uint8Array {
  const bytes = new Uint8Array(size);
  crypto.getRandomValues(bytes);
  return bytes;
}

export function randomHex(size: number): string {
  return bytesToHex(randomBytes(size));
}

export async function sha256Hex(input: string | Uint8Array): Promise<string> {
  const data = typeof input === 'string' ? encoder.encode(input) : input;
  const digest = await crypto.subtle.digest('SHA-256', data);
  return bytesToHex(new Uint8Array(digest));
}

/** PBKDF2-SHA256(password, salt) -> 32 字节，返回小写 hex。 */
export async function pbkdf2Hash(
  password: string,
  saltHex: string,
  iterations: number = PBKDF2_ITERATIONS,
): Promise<string> {
  const key = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: hexToBytes(saltHex), iterations, hash: PBKDF2_HASH },
    key,
    PBKDF2_BITS,
  );
  return bytesToHex(new Uint8Array(bits));
}

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** RFC 4648 base32（大写、无填充），TOTP secret 的表示方式。 */
export function base32Encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(input: string): Uint8Array {
  const clean = input.toUpperCase().replace(/[\s=]/g, '');
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const char of clean) {
    const index = BASE32_ALPHABET.indexOf(char);
    if (index < 0) throw new Error('invalid base32 character');
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return new Uint8Array(out);
}

/** 定长字符串比较：长度差异也参与异或，用于抗时序侧信道场景。 */
export function timingSafeEqual(a: string, b: string): boolean {
  let diff = a.length ^ b.length;
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i += 1) {
    diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  }
  return diff === 0;
}
