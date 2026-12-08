/**
 * GET /api/audit：操作审计（只读、筛选、分页、时间倒序、字段脱敏）。
 * 可见范围：普通账号只看自己；管理员默认全站，并可按邮箱模糊搜索。
 * 用 offset 分页：流水只追加，页面需要总条数与页码。
 * 所有筛选项走参数绑定，动态部分只有占位符个数与固定的 LIKE 转义。
 */
import type { Env } from '../env';
import { isAdmin } from '../lib/admin';
import { writeAudit } from '../lib/audit';
import { errorJson, json } from '../lib/http';
import type { AuthContext } from './session-auth';

interface AuditRow {
  id: string;
  action: string;
  device_id: string | null;
  ts: number;
  email: string | null;
}

/** 控制台只提供 50/100/200；服务端放宽到 1..200，便于脚本取小页。 */
export const DEFAULT_PAGE_SIZE = 50;
export const MAX_PAGE_SIZE = 200;
const MAX_PAGE = 100_000;
/** CSV 导出是一次性快照：不分页，最多最近 10000 条，避免一次响应过大。 */
export const MAX_CSV_ROWS = 10_000;
/** 动作筛选最多 20 个：再多的组合对排障没有意义，也避免超长 IN 列表。 */
export const MAX_ACTION_FILTERS = 20;
const MAX_ACTION_LENGTH = 64;
const MAX_EMAIL_FILTER_LENGTH = 100;

export type AuditScope = 'all' | 'self';

interface AuditFilters {
  /** 空数组表示不限动作。 */
  actions: string[];
  /** 毫秒时间戳，含端点；null 表示不限。 */
  from: number | null;
  to: number | null;
  /** 邮箱子串（已 trim），仅管理员可用；null 表示不限。 */
  email: string | null;
}

export async function handleAudit(
  request: Request,
  env: Env,
  url: URL,
  auth: AuthContext,
): Promise<Response> {
  if (request.method !== 'GET') return errorJson(405, 'method_not_allowed');

  try {
    const admin = await isAdmin(env, auth.userId);
    const parsed = parseFilters(url, admin);
    if (!parsed.ok) return parsed.response;

    // 导出分支不读 page/pageSize：返回「当前筛选结果」里最多 MAX_CSV_ROWS 条。
    if ((url.searchParams.get('format') ?? '').toLowerCase() === 'csv') {
      return await exportCsv(env, auth, parsed.filters, parsed.scope);
    }
    return await listAudit(env, auth, url, parsed.filters, parsed.scope);
  } catch (error) {
    console.error(JSON.stringify({ evt: 'audit.list_failed', error: String(error) }));
    return errorJson(500, 'internal_error');
  }
}

async function listAudit(
  env: Env,
  auth: AuthContext,
  url: URL,
  filters: AuditFilters,
  scope: AuditScope,
): Promise<Response> {
  const page = parseBoundedInt(url.searchParams.get('page'), 1, 1, MAX_PAGE);
  const pageSize = parseBoundedInt(url.searchParams.get('pageSize'), DEFAULT_PAGE_SIZE, 1, MAX_PAGE_SIZE);
  const offset = (page - 1) * pageSize;
  const userId = scope === 'all' ? null : auth.userId;
  const where = buildWhere(filters, userId);

  const totalRow = await env.DB.prepare(
    `SELECT COUNT(*) AS total FROM audit a LEFT JOIN users u ON u.id = a.user_id ${where.sql}`,
  )
    .bind(...where.binds)
    .first<{ total: number }>();
  const total = typeof totalRow?.total === 'number' ? totalRow.total : 0;

  const rows = await env.DB.prepare(
    `SELECT a.id, a.action, a.device_id, a.ts, u.email AS email FROM audit a
       LEFT JOIN users u ON u.id = a.user_id
       ${where.sql}
       ORDER BY a.ts DESC, a.id DESC
       LIMIT ? OFFSET ?`,
  )
    .bind(...where.binds, pageSize, offset)
    .all<AuditRow>();

  const events = (rows.results ?? []).map((row) => ({
    id: row.id,
    action: row.action,
    // 设备 id 在页面上只用来区分「哪台设备」，不需要完整 UUID；前端也只展示前 8 位。
    deviceId: maskDeviceId(row.device_id),
    // 管理员需要知道「这是谁的操作」；普通账号只会拿到自己那一行，邮箱就是登录邮箱。
    email: row.email,
    ts: row.ts,
  }));

  return json({
    ok: true,
    scope,
    events,
    page,
    pageSize,
    total,
    hasMore: offset + events.length < total,
  });
}

/**
 * GET /api/audit?format=csv：当前筛选结果的 CSV 快照（同一套 where/排序）。
 * 列固定 ts,email,action,deviceId；审计表从未采集来源 IP，故不导出 ip。
 * 值按 RFC 4180 转义，以 = + - @ 开头的值前置单引号中和公式注入；文件头写 UTF-8 BOM。
 * ts 是 epoch 毫秒（UTC），与 JSON 分支一致；导出本身也写一条 audit_export 审计。
 */
async function exportCsv(
  env: Env,
  auth: AuthContext,
  filters: AuditFilters,
  scope: AuditScope,
): Promise<Response> {
  const userId = scope === 'all' ? null : auth.userId;
  const where = buildWhere(filters, userId);

  try {
    const rows = await env.DB.prepare(
      `SELECT a.action, a.device_id, a.ts, u.email AS email FROM audit a
         LEFT JOIN users u ON u.id = a.user_id
         ${where.sql}
         ORDER BY a.ts DESC, a.id DESC
         LIMIT ?`,
    )
      .bind(...where.binds, MAX_CSV_ROWS)
      .all<Pick<AuditRow, 'action' | 'device_id' | 'ts' | 'email'>>();

    const lines = ['ts,email,action,deviceId'];
    for (const row of rows.results ?? []) {
      lines.push(
        [
          row.ts,
          csvCell(row.email ?? ''),
          csvCell(row.action),
          csvCell(maskDeviceId(row.device_id) ?? ''),
        ].join(','),
      );
    }
    const filename = `audit-${csvTimestamp(new Date())}.csv`;
    await writeAudit(env, auth.userId, 'audit_export');
    return new Response('\uFEFF' + lines.join('\r\n') + '\r\n', {
      status: 200,
      headers: {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': `attachment; filename="${filename}"`,
        'cache-control': 'no-store',
      },
    });
  } catch (error) {
    console.error(JSON.stringify({ evt: 'audit.csv_failed', error: String(error) }));
    return errorJson(500, 'internal_error');
  }
}

type ParseResult =
  | { ok: true; filters: AuditFilters; scope: AuditScope }
  | { ok: false; response: Response };

function parseFilters(url: URL, admin: boolean): ParseResult {
  const params = url.searchParams;
  const filters: AuditFilters = {
    actions: parseActions(params),
    from: parseTimestamp(params.get('from')),
    to: parseTimestamp(params.get('to')),
    email: null,
  };

  // 起止矛盾是明确错误：静默交换会让人以为筛选生效了，实际查的是另一段区间。
  if (filters.from !== null && filters.to !== null && filters.from > filters.to) {
    return { ok: false, response: errorJson(400, 'invalid_time_range') };
  }

  const email = (params.get('email') ?? '').trim();
  if (email.length > 0) {
    // 邮箱过滤等于「看别人的审计」，只有管理员可以；普通账号显式 403，而不是悄悄忽略。
    if (!admin) return { ok: false, response: errorJson(403, 'admin_required') };
    if (email.length > MAX_EMAIL_FILTER_LENGTH) {
      return { ok: false, response: errorJson(400, 'invalid_email_filter') };
    }
    filters.email = email;
  }

  return { ok: true, filters, scope: admin ? 'all' : 'self' };
}

/** 动作可重复传（action=a&action=b）也可逗号分隔；去空、去重、限长限量后用于 IN (...)。 */
function parseActions(params: URLSearchParams): string[] {
  const actions: string[] = [];
  const seen = new Set<string>();
  for (const raw of params.getAll('action')) {
    for (const item of raw.split(',')) {
      const action = item.trim();
      if (action.length === 0 || action.length > MAX_ACTION_LENGTH) continue;
      if (seen.has(action)) continue;
      seen.add(action);
      actions.push(action);
      if (actions.length >= MAX_ACTION_FILTERS) return actions;
    }
  }
  return actions;
}

/** 只接受非负整数毫秒时间戳；空串/非法值当作「不限」，不因手改 URL 打回 400。 */
function parseTimestamp(raw: string | null): number | null {
  if (raw === null || raw.trim() === '') return null;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return null;
  return Math.floor(value);
}

interface WhereClause {
  sql: string;
  binds: Array<string | number>;
}

/**
 * 拼 WHERE 只拼固定片段与占位符，用户输入全部 bind。
 * userId 为 null 表示管理员的全站视图。
 */
function buildWhere(filters: AuditFilters, userId: string | null): WhereClause {
  const clauses: string[] = [];
  const binds: Array<string | number> = [];

  if (userId !== null) {
    clauses.push('a.user_id = ?');
    binds.push(userId);
  }
  if (filters.actions.length > 0) {
    clauses.push(`a.action IN (${filters.actions.map(() => '?').join(', ')})`);
    binds.push(...filters.actions);
  }
  if (filters.from !== null) {
    clauses.push('a.ts >= ?');
    binds.push(filters.from);
  }
  if (filters.to !== null) {
    clauses.push('a.ts <= ?');
    binds.push(filters.to);
  }
  if (filters.email !== null) {
    // 子串搜索用不上 users.email 唯一索引（% 开头），但审计页一次最多 10000 行，代价可接受。
    clauses.push("LOWER(u.email) LIKE ? ESCAPE '\\'");
    binds.push(`%${escapeLike(filters.email.toLowerCase())}%`);
  }

  return { sql: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '', binds };
}

/** LIKE 里 % _ \ 是元字符：先转义，用户搜的才是字面量。 */
function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

/**
 * CSV 公式注入防护：表格软件会把以 = + - @ 开头的单元格当公式执行。
 * 按「去掉前导空白后仍是引导符」判定，命中时前置单引号强制为文本。
 */
const CSV_FORMULA_LEAD = /^\s*[=+\-@]/;

/** RFC 4180：含逗号、双引号、CR/LF 的单元格整体加引号，内部双引号翻倍。 */
function csvCell(value: string | number): string {
  let text = String(value);
  if (typeof value === 'string' && CSV_FORMULA_LEAD.test(text)) text = `'${text}`;
  if (!/[",\r\n]/.test(text)) return text;
  return `"${text.replace(/"/g, '""')}"`;
}

/** 文件名日期用 UTC：Worker 没有本地时区，跨时区导出不会重名。 */
function csvTimestamp(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0');
  return (
    `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
    `-${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`
  );
}

/** 非法/越界参数回落或夹紧，不因一个查询串把整页打成 400。 */
function parseBoundedInt(raw: string | null, fallback: number, min: number, max: number): number {
  if (raw === null || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min) return fallback;
  return Math.min(value, max);
}

/** 脱敏：只留前 8 位，足以在同一页面里区分设备，又不足以在别处复用它。 */
function maskDeviceId(value: string | null): string | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  if (value.length <= 8) return '****';
  return `${value.slice(0, 8)}…`;
}
