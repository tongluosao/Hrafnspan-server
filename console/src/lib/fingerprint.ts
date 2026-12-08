/** 公钥指纹：对 32 字节 ed25519 公钥做 SHA-256，按 4 字符分组展示；只用于人眼核对。 */
const cache = new Map<string, string | null>();

export async function pubkeyFingerprint(pubkeyBase64: string): Promise<string | null> {
  if (!pubkeyBase64) return null;
  if (cache.has(pubkeyBase64)) return cache.get(pubkeyBase64) ?? null;

  const bytes = base64ToBytes(pubkeyBase64);
  if (!bytes) {
    cache.set(pubkeyBase64, null);
    return null;
  }
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const fingerprint = formatFingerprint(new Uint8Array(digest));
  cache.set(pubkeyBase64, fingerprint);
  return fingerprint;
}

/** 64 位十六进制，大写、每 4 位一组：AB12 CD34 ...（共 8 组）。 */
export function formatFingerprint(bytes: Uint8Array): string {
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('').toUpperCase();
  return hex.match(/.{1,4}/g)?.join(' ') ?? hex;
}

// 显式写 ArrayBuffer 而不是 ArrayBufferLike：WebCrypto 的 BufferSource 不接受 SharedArrayBuffer 底层的视图。
function base64ToBytes(value: string): Uint8Array<ArrayBuffer> | null {
  try {
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}
