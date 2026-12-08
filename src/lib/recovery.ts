/**
 * 恢复码：10 个，一次生成、只在开启 TOTP 时返回一次，库里只存 SHA-256 哈希。
 * 用掉一个就从数组里删掉一个，所以每个码天然只能用一次。
 */
import { randomBytes, sha256Hex } from './crypto';

/** 去掉 I / O / 0 / 1，避免手抄歧义。 */
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const RECOVERY_CODE_COUNT = 10;
export const RECOVERY_CODE_BYTES = 10;

export function normalizeRecoveryCode(input: string): string {
  return String(input ?? '').replace(/[^A-Za-z0-9]/g, '').toUpperCase();
}

/** 生成形如 XXXXX-XXXXX 的恢复码明文（只用于一次性返回）。 */
export function generateRecoveryCodes(count: number = RECOVERY_CODE_COUNT): string[] {
  const codes: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const bytes = randomBytes(RECOVERY_CODE_BYTES);
    let raw = '';
    for (const byte of bytes) raw += ALPHABET[byte % ALPHABET.length];
    codes.push(`${raw.slice(0, 5)}-${raw.slice(5, 10)}`);
  }
  return codes;
}

export async function hashRecoveryCode(code: string): Promise<string> {
  return sha256Hex(`orm-recovery:${normalizeRecoveryCode(code)}`);
}

export async function hashRecoveryCodes(codes: string[]): Promise<string[]> {
  const hashes: string[] = [];
  for (const code of codes) hashes.push(await hashRecoveryCode(code));
  return hashes;
}

export interface RecoveryConsumeResult {
  ok: boolean;
  remaining: string[];
}

/** 命中则从剩余哈希里删掉该码。 */
export async function consumeRecoveryCode(
  storedHashes: string[] | null | undefined,
  input: string,
): Promise<RecoveryConsumeResult> {
  const hashes = Array.isArray(storedHashes) ? storedHashes : [];
  if (hashes.length === 0) return { ok: false, remaining: hashes };
  const target = await hashRecoveryCode(input);
  const index = hashes.indexOf(target);
  if (index < 0) return { ok: false, remaining: hashes };
  const remaining = hashes.slice();
  remaining.splice(index, 1);
  return { ok: true, remaining };
}
