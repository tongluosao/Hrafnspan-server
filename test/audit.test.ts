import { SELF, env } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import { BASE_URL, authedHeaders, signUp } from './helpers';
import type { LoginResult } from './helpers';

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

const BASE_TS = Date.UTC(2026, 10, 26, 10, 0, 0);

/** 同文件共享 D1：第一个账号是管理员，第二个是普通账号；邮箱转义用例直接插最小 users 行，省掉 PBKDF2。 */
let admin: LoginResult;
let member: LoginResult;
let underscoreUser: string;
let wildcardUser: string;
let percentUser: string;
let percentWildcardUser: string;

async function createUser(email: string, role = 'user'): Promise<string> {
  const id = crypto.randomUUID();
  await env.DB.prepare(
    "INSERT INTO users (id, email, password_hash, salt, iterations, created_at, role) VALUES (?, ?, 'x', 'x', 1, ?, ?)",
  )
    .bind(id, email.toLowerCase(), Date.now(), role)
    .run();
  return id;
}

beforeAll(async () => {
  admin = await signUp('audit-admin@example.com');
  member = await signUp('audit-member@example.com');
  expect(admin.body.user?.role).toBe('admin');
  expect(member.body.user?.role).toBe('user');
  underscoreUser = await createUser('audit_foo@example.com');
  wildcardUser = await createUser('auditxfoo@example.com');
  percentUser = await createUser('audit%bar@example.com');
  percentWildcardUser = await createUser('auditZbar@example.com');
});

function getAudit(session: LoginResult | null, query = ''): Promise<Response> {
  return SELF.fetch(BASE_URL + '/api/audit' + query, session ? { headers: { cookie: session.cookie } } : {});
}

function getCsv(session: LoginResult | null, query = '?format=csv'): Promise<Response> {
  return SELF.fetch(BASE_URL + '/api/audit' + query, session ? { headers: { cookie: session.cookie } } : {});
}

async function readAudit(response: Response): Promise<AuditBody> {
  return (await response.json()) as AuditBody;
}

/** 清掉注册/登录本身写入的审计行，让断言只受本用例插入的数据影响。 */
async function clearAudit(): Promise<void> {
  await env.DB.prepare('DELETE FROM audit').run();
}

async function insertAudit(
  userId: string,
  count: number,
  options: { action?: string; deviceId?: string | null; baseTs?: number; stepMs?: number } = {},
): Promise<void> {
  const baseTs = options.baseTs ?? BASE_TS;
  const stepMs = options.stepMs ?? 1000;
  for (let index = 0; index < count; index += 1) {
    await env.DB.prepare('INSERT INTO audit (id, user_id, action, device_id, ts) VALUES (?, ?, ?, ?, ?)')
      .bind(
        crypto.randomUUID(),
        userId,
        options.action ?? `probe_${index}`,
        options.deviceId === undefined ? null : options.deviceId,
        baseTs + index * stepMs,
      )
      .run();
  }
}

/** 10000 行上限用递归 CTE 一次插入，避免 1 万次往返把用例拖到超时。 */
async function insertBulk(userId: string, count: number): Promise<void> {
  await env.DB.prepare(
    `WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < ?)
     INSERT INTO audit (id, user_id, action, device_id, ts)
     SELECT 'bulk-' || n, ?, 'probe_bulk', NULL, ? + n FROM seq`,
  )
    .bind(count, userId, BASE_TS)
    .run();
}

function csvLines(text: string): string[] {
  return text.replace(/^\uFEFF/, '').trimEnd().split('\r\n');
}

describe('GET /api/audit 鉴权', () => {
  it('未登录 401（JSON 与 CSV 同一套 Cookie 鉴权）', async () => {
    for (const response of [await getAudit(null), await getCsv(null)]) {
      expect(response.status).toBe(401);
      expect(((await response.json()) as { error: string }).error).toBe('unauthorized');
    }
  });

  it('POST 先过 CSRF：缺 CSRF 403，带对了才 405（审计只读）', async () => {
    const withoutCsrf = await SELF.fetch(BASE_URL + '/api/audit', {
      method: 'POST',
      headers: { cookie: member.cookie },
    });
    expect(withoutCsrf.status).toBe(403);

    const post = await SELF.fetch(BASE_URL + '/api/audit', {
      method: 'POST',
      headers: authedHeaders(member),
    });
    expect(post.status).toBe(405);
    expect(((await post.json()) as { error: string }).error).toBe('method_not_allowed');
  });
});

describe('GET /api/audit 可见范围', () => {
  it('普通账号只看自己的记录，scope=self，别人的行不可见', async () => {
    await clearAudit();
    await insertAudit(member.body.user!.id, 2, { action: 'device_added' });
    await insertAudit(admin.body.user!.id, 3, { action: 'device_revoked' });

    const body = await readAudit(await getAudit(member));
    expect(body.scope).toBe('self');
    expect(body.total).toBe(2);
    expect(body.events.every((event) => event.action === 'device_added')).toBe(true);
    expect(body.events.every((event) => event.email === 'audit-member@example.com')).toBe(true);
  });

  it('管理员默认看全站，scope=all，事件带账号邮箱', async () => {
    await clearAudit();
    await insertAudit(member.body.user!.id, 2, { action: 'login' });
    await insertAudit(admin.body.user!.id, 1, { action: 'device_added' });

    const body = await readAudit(await getAudit(admin));
    expect(body.scope).toBe('all');
    expect(body.total).toBe(3);
    const emails = new Set(body.events.map((event) => event.email));
    expect(emails).toEqual(new Set(['audit-admin@example.com', 'audit-member@example.com']));
  });

  it('普通账号带 email 过滤 → 403 admin_required（不悄悄忽略）', async () => {
    for (const query of ['?email=member', '?format=csv&email=member']) {
      const response = await getAudit(member, query);
      expect(response.status).toBe(403);
      expect(((await response.json()) as { error: string }).error).toBe('admin_required');
    }
  });
});

describe('GET /api/audit 筛选', () => {
  it('动作多选（重复参数/逗号分隔）+ 时间范围（含端点）组合生效', async () => {
    await clearAudit();
    await insertAudit(member.body.user!.id, 3, { action: 'login', baseTs: BASE_TS });
    await insertAudit(admin.body.user!.id, 2, { action: 'device_added', baseTs: BASE_TS + 10_000 });
    await insertAudit(member.body.user!.id, 1, { action: 'logout', baseTs: BASE_TS + 20_000 });

    const onlyLogin = await readAudit(
      await getAudit(admin, `?action=login&from=${BASE_TS}&to=${BASE_TS + 2000}`),
    );
    expect(onlyLogin.total).toBe(3);
    expect(onlyLogin.events.every((event) => event.action === 'login')).toBe(true);

    const commaSeparated = await readAudit(await getAudit(admin, '?action=login,logout'));
    expect(commaSeparated.total).toBe(4);

    // to 是闭区间：刚好落在 to 上的行要算进来。
    const boundary = await readAudit(
      await getAudit(admin, `?from=${BASE_TS + 9000}&to=${BASE_TS + 10_000}`),
    );
    expect(boundary.total).toBe(1);
    expect(boundary.events[0].action).toBe('device_added');

    const later = await readAudit(
      await getAudit(admin, `?from=${BASE_TS + 9000}&to=${BASE_TS + 20_000}`),
    );
    expect(later.total).toBe(3);
    expect(later.events[0].ts).toBe(BASE_TS + 20_000);
  });

  it('普通账号的筛选只作用于自己的记录', async () => {
    await clearAudit();
    await insertAudit(member.body.user!.id, 1, { action: 'device_added' });
    await insertAudit(member.body.user!.id, 2, { action: 'login' });
    await insertAudit(admin.body.user!.id, 4, { action: 'device_added' });

    const body = await readAudit(await getAudit(member, '?action=device_added'));
    expect(body.scope).toBe('self');
    expect(body.total).toBe(1);
    expect(body.events[0].email).toBe('audit-member@example.com');
  });

  it('邮箱模糊搜索：大小写不敏感、子串匹配', async () => {
    await clearAudit();
    await insertAudit(member.body.user!.id, 2, { action: 'login' });
    await insertAudit(admin.body.user!.id, 1, { action: 'login' });

    const body = await readAudit(await getAudit(admin, '?email=MEMBER'));
    expect(body.total).toBe(2);
    expect(body.events.every((event) => event.email === 'audit-member@example.com')).toBe(true);
  });

  it('邮箱里的 _ 与 % 按字面量匹配（LIKE 元字符已转义）', async () => {
    await clearAudit();
    await insertAudit(underscoreUser, 1, { action: 'login' });
    await insertAudit(wildcardUser, 2, { action: 'login' });
    await insertAudit(percentUser, 1, { action: 'login' });
    await insertAudit(percentWildcardUser, 2, { action: 'login' });

    // 不转义时 '_' 会当通配符，把 auditxfoo 也匹配进来。
    const underscore = await readAudit(await getAudit(admin, '?email=audit_foo'));
    expect(underscore.total).toBe(1);
    expect(underscore.events[0].email).toBe('audit_foo@example.com');

    const percent = await readAudit(await getAudit(admin, '?email=audit%25bar'));
    expect(percent.total).toBe(1);
    expect(percent.events[0].email).toBe('audit%bar@example.com');
  });

  it('起止矛盾 400 invalid_time_range；非法时间戳当作不限，不返回 400', async () => {
    const invalid = await getAudit(admin, '?from=2000&to=1000');
    expect(invalid.status).toBe(400);
    expect(((await invalid.json()) as { error: string }).error).toBe('invalid_time_range');

    await clearAudit();
    await insertAudit(member.body.user!.id, 2, { action: 'login' });
    const fallback = await readAudit(await getAudit(admin, '?from=abc&to=-1'));
    expect(fallback.total).toBe(2);
  });

  it('空动作/超长动作被忽略，未知动作照常查询（服务端先写入新动作也能查）', async () => {
    await clearAudit();
    await insertAudit(member.body.user!.id, 1, { action: 'future_action' });

    const blank = await readAudit(await getAudit(admin, `?action=&action=${'x'.repeat(80)}`));
    expect(blank.total).toBe(1);

    const unknown = await readAudit(await getAudit(admin, '?action=future_action'));
    expect(unknown.total).toBe(1);
  });
});

describe('GET /api/audit 分页', () => {
  it('默认 50/页；>200 夹紧到 200；非法值回落 50', async () => {
    await clearAudit();
    await insertAudit(member.body.user!.id, 3);

    const fallback = await readAudit(await getAudit(member, '?page=abc&pageSize=0'));
    expect(fallback.page).toBe(1);
    expect(fallback.pageSize).toBe(50);

    const clamped = await readAudit(await getAudit(member, '?page=1&pageSize=1000'));
    expect(clamped.pageSize).toBe(200);
    expect(clamped.events).toHaveLength(3);

    const allowed = await readAudit(await getAudit(member, '?page=1&pageSize=100'));
    expect(allowed.pageSize).toBe(100);
  });

  it('时间倒序 + 页码分页：25 条按 10/页翻三页，末页 5 条', async () => {
    await clearAudit();
    await insertAudit(member.body.user!.id, 25);

    const first = await readAudit(await getAudit(member, '?page=1&pageSize=10'));
    expect(first.total).toBe(25);
    expect(first.hasMore).toBe(true);
    expect(first.events).toHaveLength(10);
    expect(first.events[0].ts).toBe(BASE_TS + 24_000);
    expect(first.events[9].ts).toBe(BASE_TS + 15_000);
    const descending = first.events.every((event, index) =>
      index === 0 ? true : event.ts < first.events[index - 1].ts,
    );
    expect(descending).toBe(true);

    const third = await readAudit(await getAudit(member, '?page=3&pageSize=10'));
    expect(third.events).toHaveLength(5);
    expect(third.hasMore).toBe(false);
    expect(third.events[4].ts).toBe(BASE_TS);
  });

  it('越界分页：筛选不变、total 不变，events 为空且 hasMore=false', async () => {
    await clearAudit();
    await insertAudit(member.body.user!.id, 12, { action: 'login' });
    await insertAudit(member.body.user!.id, 3, { action: 'logout' });

    const beyond = await readAudit(await getAudit(member, '?action=login&page=99&pageSize=50'));
    expect(beyond.total).toBe(12);
    expect(beyond.events).toEqual([]);
    expect(beyond.hasMore).toBe(false);
    expect(beyond.page).toBe(99);
  });
});

describe('GET /api/audit?format=csv 导出', () => {
  it('BOM + 列名 + 文件名时间戳 + 按筛选与时间倒序，忽略分页参数', async () => {
    await clearAudit();
    const deviceId = crypto.randomUUID();
    await insertAudit(member.body.user!.id, 2, {
      action: 'login',
      deviceId,
      baseTs: BASE_TS + 5000,
    });
    await insertAudit(member.body.user!.id, 1, { action: 'logout', baseTs: BASE_TS + 9000 });

    const response = await getCsv(admin, '?format=csv&action=login&page=9&pageSize=1');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/csv; charset=utf-8');
    expect(response.headers.get('content-disposition')).toMatch(
      /^attachment; filename="audit-\d{8}-\d{6}\.csv"$/,
    );
    expect(response.headers.get('cache-control')).toBe('no-store');

    // Response.text() 的 UTF-8 解码会吞掉 BOM，必须看原始字节。
    const bytes = new Uint8Array(await response.arrayBuffer());
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    const text = new TextDecoder().decode(bytes);
    const lines = csvLines(text);
    expect(lines[0]).toBe('ts,email,action,deviceId');
    expect(lines).toHaveLength(3);
    expect(lines[1]).toBe(
      `${BASE_TS + 6000},audit-member@example.com,login,${deviceId.slice(0, 8)}…`,
    );
    expect(text).not.toContain(deviceId);
  });

  it('RFC 4180 转义：中文/逗号/双引号/换行都安全，邮箱列也参与转义', async () => {
    await clearAudit();
    const trickyEmail = await createUser('audit,"quote"@example.com');
    const rows: Array<[string, number]> = [
      ['登录,失败', BASE_TS],
      ['say "hi"', BASE_TS + 1000],
      ['第一行\n第二行', BASE_TS + 2000],
    ];
    for (const [action, ts] of rows) {
      await env.DB.prepare('INSERT INTO audit (id, user_id, action, device_id, ts) VALUES (?, ?, ?, ?, ?)')
        .bind(crypto.randomUUID(), trickyEmail, action, null, ts)
        .run();
    }

    const text = await (await getCsv(admin)).text();
    expect(text).toContain(`${BASE_TS},"audit,""quote""@example.com","登录,失败",`);
    expect(text).toContain(`${BASE_TS + 1000},"audit,""quote""@example.com","say ""hi""",`);
    expect(text).toContain(`${BASE_TS + 2000},"audit,""quote""@example.com","第一行\n第二行",`);
  });

  it('导出本身写一条 audit_export，且这次快照不含自己（先取样再写审计）', async () => {
    await clearAudit();
    await insertAudit(member.body.user!.id, 2, { action: 'login' });

    const text = await (await getCsv(admin, '?format=csv&action=login')).text();
    expect(csvLines(text)).toHaveLength(3);

    const row = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM audit WHERE action = 'audit_export' AND user_id = ?",
    )
      .bind(admin.body.user!.id)
      .first<{ n: number }>();
    expect(row?.n).toBe(1);

    // 再查一次列表：导出动作现在应该可见，且不影响之前的快照。
    const body = await readAudit(await getAudit(admin, '?action=audit_export'));
    expect(body.total).toBe(1);
  });

  it('普通账号导出只含自己的行', async () => {
    await clearAudit();
    await insertAudit(member.body.user!.id, 1, { action: 'login' });
    await insertAudit(admin.body.user!.id, 2, { action: 'login' });

    const text = await (await getCsv(member)).text();
    const lines = csvLines(text);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain('audit-member@example.com');
    expect(text).not.toContain('audit-admin@example.com');
  });

  it('最多 10000 行：插 10005 行，导出恰好 10000 行数据', async () => {
    await clearAudit();
    await insertBulk(member.body.user!.id, 10_005);

    const text = await (await getCsv(admin, '?format=csv&action=probe_bulk')).text();
    const lines = csvLines(text);
    expect(lines).toHaveLength(10_001);
    expect(lines[1]).toContain(',probe_bulk,');
  });
});

describe('GET /api/audit 字段脱敏', () => {
  it('deviceId 只留前 8 位；响应不含完整 UUID 与 userId', async () => {
    await clearAudit();
    const deviceId = crypto.randomUUID();
    await insertAudit(member.body.user!.id, 1, { action: 'device_added', deviceId });

    const response = await getAudit(member);
    const text = await response.text();
    const body = JSON.parse(text) as AuditBody;
    expect(body.events[0].deviceId).toBe(`${deviceId.slice(0, 8)}…`);
    expect(text).not.toContain(deviceId);
    expect(text).not.toContain(member.body.user!.id);
    expect(body.events[0]).not.toHaveProperty('userId');
  });
});
