import type { Env } from '../env';
import { randomHex, sha256Hex, timingSafeEqual } from './crypto';
import { sendMail } from './email';
import { errorJson, json } from './http';

const CODE_KEY = 'registration_email_code';
const CODE_TTL_MS = 10 * 60_000;
const RESEND_COOLDOWN_MS = 60_000;
const MAX_ATTEMPTS = 5;
const CODE_SPACE = 1_000_000;

interface Challenge {
  id: string;
  digest: string;
  inviteId: string | null;
  issuedAt: number;
  expiresAt: number;
  remaining: number;
  sent: boolean;
}

function randomCode(): string {
  const sample = new Uint32Array(1);
  const limit = Math.floor(2 ** 32 / CODE_SPACE) * CODE_SPACE;
  do {
    crypto.getRandomValues(sample);
  } while (sample[0] >= limit);
  return String(sample[0] % CODE_SPACE).padStart(6, '0');
}

/** AuthDO 按邮箱分派，挑战和冷却都与该邮箱绑定。 */
export async function sendRegistrationEmailCode(
  storage: DurableObjectStorage,
  env: Env,
  email: string,
  inviteId: string | null,
): Promise<Response> {
  const id = randomHex(16);
  const code = randomCode();
  const digest = await sha256Hex(`${id}:${code}`);
  const retryAfterSeconds = await storage.transaction(async (txn) => {
    const current = await txn.get<Challenge>(CODE_KEY);
    const now = Date.now();
    if (current && current.issuedAt + RESEND_COOLDOWN_MS > now) {
      return Math.ceil((current.issuedAt + RESEND_COOLDOWN_MS - now) / 1000);
    }
    const expiresAt = now + CODE_TTL_MS;
    await txn.put<Challenge>(CODE_KEY, {
      id, digest, inviteId, issuedAt: now, expiresAt, remaining: MAX_ATTEMPTS, sent: false,
    });
    await txn.setAlarm(expiresAt);
    return 0;
  });
  if (retryAfterSeconds > 0) {
    return errorJson(429, 'registration_email_code_cooldown', { retryAfterSeconds }, undefined, {
      'retry-after': String(retryAfterSeconds),
    });
  }

  const result = await sendMail(env, {
    to: email,
    subject: 'Hrafnspan 注册验证码',
    html: `<p>你的 Hrafnspan 注册验证码是 <strong>${code}</strong>，10 分钟内有效。</p><p>如非本人操作，请忽略这封邮件。</p>`,
  }, { fresh: true });
  if (!result.sent) return errorJson(503, 'registration_email_delivery_failed');

  await storage.transaction(async (txn) => {
    const current = await txn.get<Challenge>(CODE_KEY);
    if (current?.id === id) await txn.put<Challenge>(CODE_KEY, { ...current, sent: true });
  });
  return json({ ok: true, challengeId: id, expiresInSeconds: CODE_TTL_MS / 1000 });
}

export async function consumeRegistrationEmailCode(
  storage: DurableObjectStorage,
  challengeId: unknown,
  emailCode: unknown,
  inviteId: string | null,
): Promise<boolean> {
  if (
    typeof challengeId !== 'string' || !/^[a-f0-9]{32}$/.test(challengeId) ||
    typeof emailCode !== 'string' || !/^\d{6}$/.test(emailCode)
  ) return false;
  const digest = await sha256Hex(`${challengeId}:${emailCode}`);
  return storage.transaction(async (txn) => {
    const current = await txn.get<Challenge>(CODE_KEY);
    if (!current || current.id !== challengeId || !current.sent || current.remaining === 0 ||
      current.inviteId !== inviteId || current.expiresAt <= Date.now()) return false;
    const matches = timingSafeEqual(current.digest, digest);
    await txn.put<Challenge>(CODE_KEY, { ...current, remaining: matches ? 0 : current.remaining - 1 });
    return matches;
  });
}

export async function expireRegistrationEmailCode(storage: DurableObjectStorage): Promise<void> {
  await storage.transaction(async (txn) => {
    const current = await txn.get<Challenge>(CODE_KEY);
    if (!current) return;
    if (current.expiresAt <= Date.now()) await txn.delete(CODE_KEY);
    else await txn.setAlarm(current.expiresAt);
  });
}
