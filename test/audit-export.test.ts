import { SELF, env } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import { BASE_URL, signUp } from './helpers';
import type { LoginResult } from './helpers';

/** 审计导出：同一 where 下证明「分页拼接 == total」「导出 == 列表」「排序可复现」，并覆盖 CSV 注入与敏感字段。 */

interface AuditEvent {
  id: string;
  action: string;
  deviceId: string | null;
  email: string | null;
  ts: number;
}

interface AuditBody {
  ok: boolean;
  scope: 'all' | 'self';
  events: AuditEvent[];
  page: number;
  pageSize: number;
  total: number;
  hasMore: boolean;
}

/** 基准时间戳，与其它测试文件错开。 */
const BASE_TS = Date.UTC(2026, 10, 27, 0, 0, 0);

let admin: LoginResult;
let member: LoginResult;

beforeAll(async () => {
  admin = await signUp('s8-admin@example.com');
  member = await signUp('s8-member@example.com');
  expect(admin.body.user?.role).toBe('admin');
  expect(member.body.user?.role).toBe('user');
});

async function clearAudit(): Promise<void> {
  await env.DB.prepare('DELETE FROM audit').run();
}

async function insertRow(options: {
  id?: string;
  userId: string | null;
  action: string;
  deviceId?: string | null;
  ts?: number;
}): Promise<string> {
  const id = options.id ?? crypto.randomUUID();
  await env.DB.prepare('INSERT INTO audit (id, user_id, action, device_id, ts) VALUES (?, ?, ?, ?, ?)')
    .bind(id, options.userId, options.action, options.deviceId ?? null, options.ts ?? BASE_TS)
    .run();
  return id;
}

function get(session: LoginResult, query = ''): Promise<Response> {
  return SELF.fetch(BASE_URL + '/api/audit' + query, { headers: { cookie: session.cookie } });
}

async function getList(session: LoginResult, query = ''): Promise<AuditBody> {
  const response = await get(session, query);
  expect(response.status).toBe(200);
  return (await response.json()) as AuditBody;
}

/** RFC 4180 解析（足够校验收到的 CSV；与生产实现互相独立，避免用被测代码验证自己）。 */
function parseCsv(text: string): string[][] {
  const input = text.replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  for (let index = 0; index < input.length; index += 1) {
    const char = input[index];
    if (inQuotes) {
      if (char === '"') {
        if (input[index + 1] === '"') {
          field += '"';
          index += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += char;
      }
      continue;
    }
    if (char === '"') {
      inQuotes = true;
      continue;
    }
    if (char === ',') {
      row.push(field);
      field = '';
      continue;
    }
    if (char === '\r' || char === '\n') {
      if (char === '\r' && input[index + 1] === '\n') index += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      continue;
    }
    field += char;
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

async function getCsv(session: LoginResult, query = '?format=csv'): Promise<{ response: Response; rows: string[][]; text: string }> {
  const response = await get(session, query);
  const bytes = new Uint8Array(await response.arrayBuffer());
  const text = new TextDecoder().decode(bytes);
  return { response, rows: parseCsv(text), text };
}

/** (ts,email,action,deviceId) 四元组：列表与导出能直接对齐的比较口径。 */
function tuplesFromEvents(events: AuditEvent[]): string[][] {
  return events.map((event) => [
    String(event.ts),
    event.email ?? '',
    event.action,
    event.deviceId ?? '',
  ]);
}

function tuplesFromCsv(rows: string[][]): string[][] {
  return rows.slice(1);
}

async function dbOrderedIds(where = '', binds: Array<string | number> = []): Promise<string[]> {
  const result = await env.DB.prepare(
    `SELECT id FROM audit ${where} ORDER BY ts DESC, id DESC`,
  )
    .bind(...binds)
    .all<{ id: string }>();
  return (result.results ?? []).map((row) => row.id);
}

describe('a. 分页拼接不丢行、不重复：行数 == total，且与导出逐行一致', () => {
  it('23 行按 7/页翻 4 页：拼接后 23 个唯一 id，顺序 == DB ORDER BY，CSV 行数 == total', async () => {
    await clearAudit();
    for (let index = 0; index < 23; index += 1) {
      await insertRow({
        id: `page-${String(index).padStart(2, '0')}`,
        userId: member.body.user!.id,
        action: index % 2 === 0 ? 'login' : 'logout',
        ts: BASE_TS + index * 1000,
      });
    }

    const stitched: AuditEvent[] = [];
    let total = 0;
    for (let page = 1; page <= 4; page += 1) {
      const body = await getList(member, `?page=${page}&pageSize=7`);
      total = body.total;
      expect(body.pageSize).toBe(7);
      stitched.push(...body.events);
    }

    expect(total).toBe(23);
    expect(stitched).toHaveLength(23);
    expect(new Set(stitched.map((event) => event.id)).size).toBe(23);
    expect(stitched.map((event) => event.id)).toEqual(await dbOrderedIds("WHERE user_id = ?", [member.body.user!.id]));

    // 末页：23 行 7/页 => 第 4 页 2 行，hasMore=false。
    const lastPage = await getList(member, '?page=4&pageSize=7');
    expect(lastPage.events).toHaveLength(2);
    expect(lastPage.hasMore).toBe(false);

    // 导出放在最后：导出本身会写一条 audit_export，快照取在写之前（不污染本次文件）。
    const { rows, text } = await getCsv(member, '?format=csv');
    expect(rows[0]).toEqual(['ts', 'email', 'action', 'deviceId']);
    expect(tuplesFromCsv(rows)).toHaveLength(total);
    expect(tuplesFromCsv(rows)).toEqual(tuplesFromEvents(stitched));
    expect(text.trimEnd().split('\r\n')).toHaveLength(total + 1);
  });
});

describe('b. 筛选条件在列表与导出里完全一致', () => {
  it('动作多选 + 时间闭区间 + 邮箱：列表 total 与导出数据行逐行相同，区间外的行两边都不出现', async () => {
    await clearAudit();
    const memberId = member.body.user!.id;
    await insertRow({ userId: memberId, action: 'login', ts: BASE_TS });
    await insertRow({ userId: memberId, action: 'logout', ts: BASE_TS + 1000 });
    await insertRow({ userId: memberId, action: 'login', ts: BASE_TS + 5000 });
    await insertRow({ userId: memberId, action: 'device_added', ts: BASE_TS + 1200 });
    await insertRow({ userId: admin.body.user!.id, action: 'login', ts: BASE_TS + 1300 });

    const query = `?action=login,logout&from=${BASE_TS}&to=${BASE_TS + 1500}&email=s8-member`;
    const list = await getList(admin, `${query}&page=1&pageSize=200`);
    expect(list.scope).toBe('all');
    expect(list.total).toBe(2);
    // 同一筛选下页大小只影响 JSON 分页，不影响导出的行集。
    const oneRowPage = await getList(admin, `${query}&page=1&pageSize=1`);
    expect(oneRowPage.events).toHaveLength(1);

    const { rows, text } = await getCsv(admin, `${query}&format=csv&page=5&pageSize=1`);
    expect(tuplesFromCsv(rows)).toEqual(tuplesFromEvents(list.events));
    expect(tuplesFromCsv(rows).map((row) => row[2])).toEqual(['logout', 'login']);
    expect(text).not.toContain('device_added');
    expect(text).not.toContain('s8-admin@example.com');

    // 导出忽略 page/pageSize：上面的 page=5 只有 0 行，但导出仍有 2 行。
    const onlyPage = await getList(admin, `${query}&page=5&pageSize=1`);
    expect(onlyPage.events).toHaveLength(0);
    expect(rows).toHaveLength(3);
  });

  it('普通账号（scope=self）两份分支只含自己，筛选口径一致', async () => {
    await clearAudit();
    await insertRow({ userId: member.body.user!.id, action: 'login', ts: BASE_TS });
    await insertRow({ userId: admin.body.user!.id, action: 'login', ts: BASE_TS + 1 });

    const list = await getList(member, '?action=login');
    const { rows, text } = await getCsv(member, '?format=csv&action=login');
    expect(list.scope).toBe('self');
    expect(list.total).toBe(1);
    expect(tuplesFromCsv(rows)).toEqual(tuplesFromEvents(list.events));
    expect(text).not.toContain('s8-admin@example.com');
  });
});

describe('c. 同一时间戳的排序稳定可复现', () => {
  it('12 行同一 ts：两次请求两页顺序完全一致，且 == DB ORDER BY ts DESC,id DESC；导出顺序同列表', async () => {
    await clearAudit();
    for (let index = 1; index <= 12; index += 1) {
      await insertRow({
        id: `tie-${String(index).padStart(2, '0')}`,
        userId: member.body.user!.id,
        action: 'login',
        ts: BASE_TS,
      });
    }

    async function readTwoPages(): Promise<string[]> {
      const ids: string[] = [];
      for (const page of [1, 2]) {
        const body = await getList(member, `?page=${page}&pageSize=6`);
        expect(body.total).toBe(12);
        ids.push(...body.events.map((event) => event.id));
      }
      return ids;
    }

    const first = await readTwoPages();
    const second = await readTwoPages();
    expect(first).toHaveLength(12);
    expect(first).toEqual(second);
    expect(first).toEqual(await dbOrderedIds("WHERE user_id = ?", [member.body.user!.id]));

    // 同 ts 下按 id 倒序：tie-12 在最前，tie-01 在最后。
    expect(first[0]).toBe('tie-12');
    expect(first[11]).toBe('tie-01');

    // 先把列表快照取全（12 行），再导出：导出不含 id，但四列与列表逐行一致（含同 ts 的相对顺序）。
    const snapshot = await getList(member, '?page=1&pageSize=200');
    expect(snapshot.total).toBe(12);
    const { rows } = await getCsv(member, '?format=csv');
    expect(tuplesFromCsv(rows)).toHaveLength(12);
    expect(tuplesFromCsv(rows)).toEqual(tuplesFromEvents(snapshot.events));
  });
});

describe('d. CSV 注入防护：逗号/双引号/换行与 = + - @ 开头', () => {
  it('= + - @ 开头的值被强制成文本（前置单引号），普通值不受影响', async () => {
    await clearAudit();
    const dangerous = [
      '=1+1',
      '+SUM(A1:A2)',
      '-2+3',
      '@SUM(A1)',
      '=HYPERLINK("http://evil.example","x")',
      // Excel 可能剥掉前导空白后再当公式执行，这种绕过同样要中和。
      ' =1+1',
      '\t=1+1',
    ];
    for (const [index, action] of dangerous.entries()) {
      await insertRow({ userId: member.body.user!.id, action, ts: BASE_TS + index });
    }
    await insertRow({ userId: member.body.user!.id, action: 'login', ts: BASE_TS + 100 });

    const { rows, text } = await getCsv(member);
    const data = tuplesFromCsv(rows);
    expect(data).toHaveLength(dangerous.length + 1);

    for (const [index, action] of dangerous.entries()) {
      // ts 倒序：最后插入的 login 在首位，其余按 ts 倒序 => dangerous 逆序（data[7] 最早）。
      const row = data[dangerous.length - index];
      expect(row[2]).toBe(`'${action}`);
    }
    expect(data[0][2]).toBe('login');
    expect(text).not.toMatch(/^[^\r\n]*,[^\r\n]*,=/m);

    // 每一行的每一格都不允许以公式引导字符开头（ts 是纯数字，不会被误伤）。
    for (const row of data) {
      for (const cell of row) {
        expect(cell).not.toMatch(/^[=+\-@\t\r]/);
      }
    }
  });

  it('逗号/双引号/换行仍按 RFC 4180 转义，并能逐格还原', async () => {
    await clearAudit();
    const cases = ['登录,失败', 'say "hi"', '第一行\n第二行', ' 前后有空格 '];
    for (const [index, action] of cases.entries()) {
      await insertRow({ userId: member.body.user!.id, action, ts: BASE_TS + index });
    }

    const { rows, text } = await getCsv(member);
    const data = tuplesFromCsv(rows);
    expect(data.map((row) => row[2])).toEqual([...cases].reverse());
    expect(text).toContain('"say ""hi"""');
    expect(text).toContain('"第一行\n第二行"');
    expect(text).toContain('"登录,失败"');
    // 首尾空白不加引号也仍能逐格还原（RFC 4180 不要求为空白加引号）。
    expect(data[0][2]).toBe(' 前后有空格 ');
  });

  it('邮箱列同样被中和（账号名本身以 = 开头时也不构成公式）', async () => {
    await clearAudit();
    const evilId = crypto.randomUUID();
    await env.DB.prepare(
      "INSERT INTO users (id, email, password_hash, salt, iterations, created_at, role) VALUES (?, '=cmd@example.com', 'x', 'x', 1, ?, 'user')",
    )
      .bind(evilId, Date.now())
      .run();
    await insertRow({ userId: evilId, action: 'login', ts: BASE_TS });

    const { rows } = await getCsv(admin);
    expect(tuplesFromCsv(rows)[0][1]).toBe("'=cmd@example.com");
  });
});

describe('e. 敏感字段不外泄', () => {
  it('导出列只有 ts,email,action,deviceId；密码哈希/TOTP 密钥/恢复码哈希/会话 CSRF 都不出现', async () => {
    await clearAudit();
    const userId = crypto.randomUUID();
    const secrets = [
      'PBKDF2-HASH-SECRET',
      'SALT-SECRET',
      'TOTP-SECRET-JBSWY3DP',
      'RECOVERY-HASH-SECRET',
      'CSRF-TOKEN-SECRET',
      'SESSION-ID-SECRET',
    ];
    await env.DB.prepare(
      `INSERT INTO users (id, email, password_hash, salt, iterations, created_at, totp_secret, totp_enabled, recovery_codes_hash, role)
       VALUES (?, 's8-secret@example.com', ?, ?, 100000, ?, ?, 1, ?, 'user')`,
    )
      .bind(userId, secrets[0], secrets[1], Date.now(), secrets[2], secrets[3])
      .run();
    await env.DB.prepare('INSERT INTO sessions (id, user_id, expires_at, csrf) VALUES (?, ?, ?, ?)')
      .bind(secrets[5], userId, Date.now() + 86_400_000, secrets[4])
      .run();
    await insertRow({ id: 'secret-row', userId, action: 'login', ts: BASE_TS });

    const { response, rows, text } = await getCsv(admin);
    expect(response.status).toBe(200);
    expect(rows[0]).toEqual(['ts', 'email', 'action', 'deviceId']);
    for (const row of tuplesFromCsv(rows)) expect(row).toHaveLength(4);
    for (const secret of secrets) expect(text).not.toContain(secret);
    expect(text).not.toContain(userId);
    expect(text).not.toContain('user_id');

    // 导出内容与写入时那一行逐字段一致（除 deviceId 的既有脱敏规则）。
    const stored = await env.DB.prepare('SELECT action, device_id, ts FROM audit WHERE id = ?')
      .bind('secret-row')
      .first<{ action: string; device_id: string | null; ts: number }>();
    const row = tuplesFromCsv(rows)[0];
    expect(row[0]).toBe(String(stored!.ts));
    expect(row[1]).toBe('s8-secret@example.com');
    expect(row[2]).toBe(stored!.action);
    expect(row[3]).toBe('');
  });
});

describe('f. 空结果导出仍给表头', () => {
  it('无匹配行时是「BOM + 表头 + CRLF」，不是空文件也不是 404', async () => {
    await clearAudit();
    const response = await get(admin, '?format=csv&action=never_exists');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/csv; charset=utf-8');

    const bytes = new Uint8Array(await response.arrayBuffer());
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(bytes.length).toBeGreaterThan(3);
    // Response.text()/TextDecoder 的 UTF-8 解码会吞 BOM（既有 audit.test.ts 同样注明）；
    // BOM 的存在由上面的原始字节证明，正文按去掉 BOM 后比较。
    const body = new TextDecoder().decode(bytes);
    expect(body).toBe('ts,email,action,deviceId\r\n');
    expect(parseCsv(body)).toEqual([['ts', 'email', 'action', 'deviceId']]);
  });
});

describe('g. 时间戳口径：epoch 毫秒（UTC 绝对时刻），无本地时区换算', () => {
  it('CSV 的 ts 与写入的毫秒值逐位相同，ISO 表示为 UTC；文件名时间戳为 UTC', async () => {
    await clearAudit();
    const ts = BASE_TS;
    expect(new Date(ts).toISOString()).toBe('2026-11-27T00:00:00.000Z');
    await insertRow({ userId: member.body.user!.id, action: 'login', ts });

    const { response, rows } = await getCsv(member);
    expect(tuplesFromCsv(rows)[0][0]).toBe(String(ts));
    expect(new Date(Number(tuplesFromCsv(rows)[0][0])).toISOString()).toBe('2026-11-27T00:00:00.000Z');

    // 列表 JSON 与 CSV 是同一个整数，不存在「一个本地化、一个 UTC」的偏差。
    // 导出会写一条 audit_export（ts=当前时刻），所以这里按 action 过滤回被测行。
    const list = await getList(member, '?action=login');
    expect(list.events[0].ts).toBe(Number(tuplesFromCsv(rows)[0][0]));

    const disposition = response.headers.get('content-disposition') ?? '';
    const match = /filename="audit-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})\.csv"/.exec(disposition);
    expect(match).not.toBeNull();
    const parsed = Date.UTC(
      Number(match![1]),
      Number(match![2]) - 1,
      Number(match![3]),
      Number(match![4]),
      Number(match![5]),
      Number(match![6]),
    );
    expect(Math.abs(Date.now() - parsed)).toBeLessThan(120_000);
  });
});

describe('h. 脱敏字段：deviceId 与 IP 列边界', () => {
  it('CSV 四列固定顺序；deviceId 与 JSON 同一脱敏值；完整 UUID/IPv4 不出现', async () => {
    await clearAudit();
    const deviceId = '12345678-90ab-cdef-1234-567890abcdef';
    await insertRow({ userId: member.body.user!.id, action: 'device_added', deviceId, ts: BASE_TS });

    const list = await getList(admin, '?action=device_added&page=1&pageSize=200');
    expect(list.events).toHaveLength(1);
    expect(list.events[0].deviceId).toBe('12345678…');

    const { rows, text } = await getCsv(admin, '?action=device_added&format=csv');
    expect(rows[0]).toEqual(['ts', 'email', 'action', 'deviceId']);
    expect(rows[1]).toHaveLength(4);
    // CSV 与 JSON 必须是同一个脱敏值，不能一个给全量、一个给前 8 位。
    expect(rows[1][3]).toBe(list.events[0].deviceId);
    expect(text).not.toContain(deviceId);
    expect(text).not.toContain('12345678-90ab');

    // 审计表从未采集来源 IP：既没有 ip 列，也不该有 IPv4 字面量。
    expect(text.toLowerCase()).not.toContain('ip');
    expect(text).not.toMatch(/\b\d{1,3}(?:\.\d{1,3}){3}\b/);

    // 邮箱列存在且可见（管理员排障需要），但审计主键 user_id 不外泄。
    expect(rows[1][1]).toBe('s8-member@example.com');
    expect(text).not.toContain(member.body.user!.id);
  });
});

describe('i. 时间范围是闭区间', () => {
  it('ts == from / to 的行保留，区间外两侧排除；列表与 CSV 行集逐行一致', async () => {
    await clearAudit();
    const from = BASE_TS + 1_000;
    const to = BASE_TS + 3_000;
    await insertRow({ userId: member.body.user!.id, action: 'out_before', ts: from - 1 });
    await insertRow({ userId: member.body.user!.id, action: 'in_from', ts: from });
    await insertRow({ userId: member.body.user!.id, action: 'in_mid', ts: BASE_TS + 2_000 });
    await insertRow({ userId: member.body.user!.id, action: 'in_to', ts: to });
    await insertRow({ userId: member.body.user!.id, action: 'out_after', ts: to + 1 });

    const query = `?from=${from}&to=${to}&page=1&pageSize=200`;
    const list = await getList(member, query);
    expect(list.total).toBe(3);
    expect(list.events.map((event) => event.action)).toEqual(['in_to', 'in_mid', 'in_from']);

    const { rows, text } = await getCsv(member, `${query}&format=csv`);
    expect(tuplesFromCsv(rows)).toHaveLength(3);
    expect(tuplesFromCsv(rows)).toEqual(tuplesFromEvents(list.events));
    expect(text).not.toContain('out_before');
    expect(text).not.toContain('out_after');
  });
});
