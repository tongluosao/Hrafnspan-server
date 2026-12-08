/**
 * GET /healthz：无鉴权，503 也带完整 JSON（D1 没迁移或不可用），
 * 所以这里不走 api() 的抛错路径，直接把状态码和正文一起交给页面。
 */
export interface HealthReport {
  ok: boolean;
  version?: string;
  d1Migration?: string | null;
  relayMode?: string;
  /** 服务端按当前 RELAY_MODE 判断必需变量是否齐全（不发起上游请求）。 */
  relayOk?: boolean;
  now?: string;
}

export interface HealthResult {
  status: number;
  report: HealthReport | null;
  error?: string;
}

export async function fetchHealth(signal?: AbortSignal): Promise<HealthResult> {
  let response: Response;
  try {
    response = await fetch('/healthz', { headers: { accept: 'application/json' }, signal });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    return { status: 0, report: null, error: '连不上服务端' };
  }

  const text = await response.text();
  let report: HealthReport | null = null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      report = parsed as HealthReport;
    }
  } catch {
    report = null;
  }
  return report
    ? { status: response.status, report }
    : { status: response.status, report: null, error: '响应不是 JSON（可能被静态资源兜底成了 index.html）' };
}
