/**
 * 一次性邀请码：生成、规范化、存储哈希。只存 SHA-256 —— 邀请码等价于一次注册权。
 * 31 字母表（去掉 0/O/1/I/L）避免抄写歧义，20 位约 99 bit 熵；分组只为人读，校验忽略分隔符。
 */
import { randomBytes, sha256Hex } from './crypto';

/** 去掉了 0/O/1/I/L（人工抄写最容易混的字符），共 31 个符号。 */
const INVITE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
export const INVITE_CODE_LENGTH = 20;
const GROUP_SIZE = 4;
/** 默认 7 天有效，最长 30 天：比账号寿命短，丢了就重发，不会留下长期可兑换的码。 */
export const INVITE_DEFAULT_TTL_SECONDS = 7 * 86_400;
export const INVITE_MIN_TTL_SECONDS = 60;
export const INVITE_MAX_TTL_SECONDS = 30 * 86_400;

export function generateInviteCode(): string {
  const chars: string[] = [];
  while (chars.length < INVITE_CODE_LENGTH) {
    for (const byte of randomBytes(64)) {
      // 256 不是 31 的整数倍：只接受 < 248（31 * 8）的样本，避免取模带来的偏置。
      if (byte >= 248) continue;
      chars.push(INVITE_ALPHABET[byte % INVITE_ALPHABET.length]);
      if (chars.length === INVITE_CODE_LENGTH) break;
    }
  }
  return groupInviteCode(chars.join(''));
}

/** 每 4 位加一个连字符，纯展示用。 */
export function groupInviteCode(code: string): string {
  const groups = code.match(new RegExp('.{1,' + GROUP_SIZE + '}', 'g'));
  return groups ? groups.join('-') : code;
}

/** 规范化输入：忽略大小写/空格/连字符；长度或字符集不对返回空串。 */
export function normalizeInviteCode(value: unknown): string {
  if (typeof value !== 'string') return '';
  const compact = value.toUpperCase().replace(/[^0-9A-Z]/g, '');
  if (compact.length !== INVITE_CODE_LENGTH) return '';
  for (const char of compact) {
    if (!INVITE_ALPHABET.includes(char)) return '';
  }
  return compact;
}

/** 加域前缀再哈希，避免与其它 sha256 用途的通用碰撞面。 */
export async function hashInviteCode(code: string): Promise<string> {
  return sha256Hex('invite:' + code);
}

/** expiresInSeconds：缺省 7 天，整数 60 秒..30 天；其它返回 null。 */
export function parseInviteTtlSeconds(value: unknown): number | null {
  if (value === undefined || value === null) return INVITE_DEFAULT_TTL_SECONDS;
  if (typeof value !== 'number' || !Number.isInteger(value)) return null;
  if (value < INVITE_MIN_TTL_SECONDS || value > INVITE_MAX_TTL_SECONDS) return null;
  return value;
}
