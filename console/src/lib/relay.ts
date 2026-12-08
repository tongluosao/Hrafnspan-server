/** 中继页的纯函数：模式中文名、到期时间、凭据脱敏与复制文本；不碰 DOM，便于 node 下单测。 */
import { formatAbsolute } from './devices';

export interface RelayIceServers {
  urls: string[];
  username: string;
  credential: string;
}

/** GET /api/relay 的三种响应：mode 决定字段集，off 无 relay，vps 给 url/addr，turn 给 iceServers + expiresAt。 */
export type RelayView =
  | { mode: 'off'; relay: null }
  | { mode: 'vps'; relay: { url: string; addr: string } }
  | { mode: 'turn'; iceServers: RelayIceServers; expiresAt: number };

const MODE_LABELS: Record<string, string> = {
  off: '关闭',
  vps: '自建 VPS',
  turn: 'Cloudflare TURN',
};

/** 「服务端还没配中继」时给用户的完整操作手册；文档由构建脚本复制到 console/public/docs/，链接不依赖 GitHub。 */
export const RELAY_TURN_DOC_PATH = '/docs/relay-turn.md';

/** relay_misconfigured 明细：missing = 缺哪些变量，invalid = 哪些格式非法；旧部署没有这两个数组。 */
export interface RelayMisconfiguredDetail {
  missing: string[];
  invalid: string[];
  /** 服务端给的排障提示（例如「vps 地址必须是 host:port」），不回显变量值。 */
  hint: string | null;
}

function names(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string' && item.trim() !== '').map((item) => item.trim());
}

/** 从错误响应体里取 relay_misconfigured 明细；没有数组字段时各项为空。 */
export function relayMisconfiguredDetail(body: unknown): RelayMisconfiguredDetail {
  const source = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
  const hint = typeof source.errorDetail === 'string' && source.errorDetail.trim() !== '' ? source.errorDetail.trim() : null;
  return { missing: names(source.missing), invalid: names(source.invalid), hint };
}

/** 只有「变量缺失/模式不认识」才引导去配置文档；上游 502 是另一类故障。 */
export function relayNeedsSetup(errorCode: string | null | undefined): boolean {
  return errorCode === 'relay_misconfigured';
}

/** 未知模式不静默当 off：服务端可能升级了枚举，页面要让人看见「不认识」。 */
export function relayModeLabel(mode: string | null | undefined): string {
  const key = (mode ?? '').trim().toLowerCase();
  return MODE_LABELS[key] ?? `未知模式（${key || '空'}）`;
}

/** 旧版色板名（off 灰、vps 蓝、turn 金），保留给测试与调用方；页面用 modeTone 映射 StatusChip。 */
export function relayModeTagColor(mode: string | null | undefined): string {
  switch ((mode ?? '').trim().toLowerCase()) {
    case 'vps':
      return 'blue';
    case 'turn':
      return 'gold';
    default:
      return 'default';
  }
}

/** 到期时间：绝对时间 + 相对剩余量；判断过期以 expiresAt 为准，非法值显示「—」。 */
export function formatRelayExpiry(expiresAt: number | null | undefined, now: number = Date.now()): string {
  if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt) || expiresAt <= 0) return '—';
  const absolute = formatAbsolute(expiresAt);
  const diff = expiresAt - now;
  if (diff <= 0) return `${absolute}（已过期）`;

  const minutes = Math.floor(diff / 60_000);
  if (minutes < 1) return `${absolute}（不足 1 分钟）`;
  if (minutes < 60) return `${absolute}（约 ${minutes} 分钟后）`;

  const hours = Math.floor(minutes / 60);
  const restMinutes = minutes % 60;
  if (hours < 48) {
    return restMinutes > 0
      ? `${absolute}（约 ${hours} 小时 ${restMinutes} 分后）`
      : `${absolute}（约 ${hours} 小时后）`;
  }
  return `${absolute}（约 ${Math.floor(hours / 24)} 天后）`;
}

/** TURN 凭据是短期口令：页面上默认只露末 4 位，防止截图泄露；过短则全遮。 */
export function maskCredential(credential: string | null | undefined, visible: number = 4): string {
  const value = (credential ?? '').trim();
  if (!value) return '—';
  if (value.length <= visible * 2) return '****';
  return `****${value.slice(-visible)}`;
}

/** 「复制全部」的文本：地址一行一个，凭据完整给出（复制这个动作本身是用户明确要求的）。 */
export function turnCopyText(
  view: { iceServers: RelayIceServers; expiresAt: number } | null | undefined,
): string {
  if (!view) return '';
  const { urls, username, credential } = view.iceServers;
  return [
    'Hrafnspan TURN 临时凭据',
    `到期时间：${formatRelayExpiry(view.expiresAt)}`,
    `用户名：${username}`,
    `密码：${credential}`,
    '中继地址：',
    ...urls.map((url) => `  ${url}`),
  ].join('\n');
}
