/**
 * 中继地址（RELAY_URL / RELAY_ADDR）的格式校验。
 * 这不是 URL 而是「拨号目标」host:port（客户端直接交给 TcpStream::connect），故不用 new URL()。
 * 接受：RFC 1123 主机名、IPv4（不允许前导零）、方括号 IPv6；端口 1..65535。
 * 拒绝：scheme、路径/查询/片段、userinfo、空白、缺端口。只校验形状，不探测可达性。
 */

export interface RelayEndpoint {
  host: string;
  port: number;
}

/** RFC 1123 标签：首尾字母/数字，中间可带连字符，长度 1..63。 */
const HOST_LABEL = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/;

export function parseRelayEndpoint(raw: string): RelayEndpoint | null {
  const value = raw.trim();
  // 260 = 最长主机名 253 + ':' + 5 位端口；超长一定不是合法 host:port。
  if (value.length === 0 || value.length > 260) return null;
  // scheme/路径/查询/片段/userinfo/空白/反斜杠：出现任意一个就说明不是拨号目标。
  if (/[\s/?#@\\]/.test(value)) return null;

  let host: string;
  let portText: string;
  if (value.startsWith('[')) {
    const close = value.indexOf(']');
    if (close < 0) return null;
    host = value.slice(1, close);
    if (value[close + 1] !== ':') return null;
    portText = value.slice(close + 2);
    if (!isIpv6Literal(host)) return null;
  } else {
    const separator = value.lastIndexOf(':');
    // separator <= 0：没有端口，或 `:9802` 这种缺主机。
    if (separator <= 0) return null;
    host = value.slice(0, separator);
    portText = value.slice(separator + 1);
    if (!isHostname(host) && !isIpv4(host)) return null;
  }

  if (!/^[0-9]{1,5}$/.test(portText)) return null;
  const port = Number(portText);
  if (port < 1 || port > 65_535) return null;

  return { host, port };
}

function isHostname(host: string): boolean {
  if (host.length === 0 || host.length > 253) return false;
  // 纯数字点分（含 999.1.1.1 这种）只按 IPv4 判定，不再当主机名放行：
  // 否则一个打错的 IPv4 会悄悄变成 DNS 查询。
  if (/^[0-9.]+$/.test(host)) return false;
  return host.split('.').every((label) => HOST_LABEL.test(label));
}

function isIpv4(value: string): boolean {
  const parts = value.split('.');
  if (parts.length !== 4) return false;
  return parts.every((part) => /^(?:0|[1-9][0-9]{0,2})$/.test(part) && Number(part) <= 255);
}

function isIpv6Literal(host: string): boolean {
  if (!/^[0-9a-fA-F:.]+$/.test(host)) return false;
  const compressionCount = host.split('::').length - 1;
  if (compressionCount > 1) return false;

  const [left, right] = compressionCount === 1 ? host.split('::') : [host, ''];
  const groups = [...(left ? left.split(':') : []), ...(right ? right.split(':') : [])];
  // `::` 本身是合法的（未指定地址）；其余空分组一律非法（`1:::2`、`1::2:` 等）。
  if (groups.length === 0) return compressionCount === 1;

  let slots = 0;
  for (let index = 0; index < groups.length; index += 1) {
    const group = groups[index] ?? '';
    if (index === groups.length - 1 && group.includes('.')) {
      // 末尾 IPv4（如 ::ffff:192.0.2.1）占两个 16 位槽。
      if (!isIpv4(group)) return false;
      slots += 2;
      continue;
    }
    if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return false;
    slots += 1;
  }
  // 有压缩时给定位数必须 < 8（压缩至少代表一个全零组）；无压缩必须正好 8 组。
  return compressionCount === 1 ? slots <= 7 : slots === 8;
}
