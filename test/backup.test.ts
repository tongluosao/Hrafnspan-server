import { env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index';
import type { Env } from '../src/env';
import {
  BACKUP_CRON,
  BACKUP_PREFIX,
  BACKUP_RETENTION_DAYS,
  BACKUP_TABLES,
  pruneBackups,
  runBackup,
} from '../src/lib/backup';
import wranglerToml from '../wrangler.toml?raw';

/** 备份用例：按天目录导出 NDJSON + manifest 并写审计；chunkRows 分片；无绑定时跳过；保留期只删 backups/ 前缀。 */

const workerEnv = env as unknown as Env;
/** cloudflare:test 的 env 是同一份绑定，测试里按需注入假 R2 桶。 */
const mutable = env as unknown as Record<string, unknown>;
const ORIGINAL_BUCKET = mutable.BACKUP_BUCKET;

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 10, 29, 2, 30); // 2026-11-29T02:30Z
const USER_ID = 'backup-test-user';

/** 只实现备份用到的 put/list/delete，行为对齐 R2Bucket 的相关子集。 */
class FakeBucket {
  readonly objects = new Map<string, string>();

  async put(key: string, value: unknown): Promise<{ key: string }> {
    this.objects.set(key, typeof value === 'string' ? value : String(value));
    return { key };
  }

  async list(options: { prefix?: string; cursor?: string } = {}): Promise<{
    objects: Array<{ key: string }>;
    truncated: boolean;
  }> {
    const keys = [...this.objects.keys()]
      .filter((key) => !options.prefix || key.startsWith(options.prefix))
      .sort();
    return { objects: keys.map((key) => ({ key })), truncated: false };
  }

  async delete(keys: string | string[]): Promise<void> {
    for (const key of Array.isArray(keys) ? keys : [keys]) this.objects.delete(key);
  }

  text(key: string): string {
    const value = this.objects.get(key);
    if (value === undefined) throw new Error('missing object: ' + key);
    return value;
  }
}

function setBucket(bucket: FakeBucket | undefined): void {
  if (bucket === undefined) delete mutable.BACKUP_BUCKET;
  else mutable.BACKUP_BUCKET = bucket as unknown as R2Bucket;
}

async function resetFixtures(): Promise<void> {
  await env.DB.prepare('DELETE FROM audit').run();
  await env.DB.prepare('DELETE FROM devices WHERE user_id = ?').bind(USER_ID).run();
  await env.DB.prepare('DELETE FROM users WHERE id = ?').bind(USER_ID).run();
  await env.DB.prepare("DELETE FROM users WHERE email LIKE 'backup-%'").run();
}

async function seedUser(): Promise<void> {
  await env.DB.prepare(
    'INSERT INTO users (id, email, password_hash, salt, iterations, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  )
    .bind(USER_ID, 'backup-owner@example.com', 'hash', 'salt', 100_000, NOW - DAY)
    .run();
}

async function countAudit(action: string): Promise<number> {
  const row = await env.DB.prepare('SELECT COUNT(*) AS n FROM audit WHERE action = ?')
    .bind(action)
    .first<{ n: number }>();
  return Number(row?.n ?? 0);
}

beforeEach(async () => {
  await resetFixtures();
});

afterEach(() => {
  setBucket(ORIGINAL_BUCKET as FakeBucket | undefined);
});

describe('D1 -> R2 备份', () => {
  it('按天目录导出 NDJSON + manifest，并写 backup_completed 审计', async () => {
    await seedUser();
    await env.DB.prepare(
      'INSERT INTO devices (id, user_id, pubkey, name, created_at) VALUES (?, ?, ?, ?, ?)',
    )
      .bind('backup-device', USER_ID, 'pk-backup', 'backup device', NOW - DAY)
      .run();
    await env.DB.prepare(
      'INSERT INTO audit (id, user_id, action, device_id, ts) VALUES (?, ?, ?, NULL, ?)',
    )
      .bind(crypto.randomUUID(), USER_ID, 'device_added', NOW - 2 * DAY)
      .run();

    const bucket = new FakeBucket();
    setBucket(bucket);

    const result = await runBackup(workerEnv, { now: NOW });
    expect(result.ok).toBe(true);
    expect(result.skipped).toBe(false);
    expect(result.date).toBe('2026-11-29');
    expect(result.prefix).toBe(`${BACKUP_PREFIX}/2026-11-29`);
    expect(result.tables.map((entry) => entry.table)).toEqual([...BACKUP_TABLES]);
    expect(result.totalRows).toBe(result.tables.reduce((sum, entry) => sum + entry.rows, 0));

    const manifestKey = `${BACKUP_PREFIX}/2026-11-29/manifest.json`;
    const manifest = JSON.parse(bucket.text(manifestKey)) as {
      version: number;
      retentionDays: number;
      totalRows: number;
      tables: Array<{ table: string; rows: number; parts: number }>;
    };
    expect(manifest.version).toBe(1);
    expect(manifest.retentionDays).toBe(BACKUP_RETENTION_DAYS);
    expect(manifest.totalRows).toBe(result.totalRows);
    expect(manifest.tables.find((entry) => entry.table === 'users')?.rows).toBe(1);

    const userLine = bucket.text(`${BACKUP_PREFIX}/2026-11-29/users-0001.ndjson`).trim();
    expect(JSON.parse(userLine)).toMatchObject({
      id: USER_ID,
      email: 'backup-owner@example.com',
    });
    expect(bucket.text(`${BACKUP_PREFIX}/2026-11-29/devices-0001.ndjson`)).toContain('backup-device');

    expect(await countAudit('backup_completed')).toBe(1);
  });

  it('大表按 chunkRows 分片：users 5 行 / 每片 2 行 => 3 个对象', async () => {
    for (let index = 0; index < 5; index += 1) {
      await env.DB.prepare(
        'INSERT INTO users (id, email, password_hash, salt, iterations, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
        .bind(`backup-chunk-${index}`, `backup-chunk-${index}@example.com`, 'h', 's', 100_000, NOW)
        .run();
    }

    const bucket = new FakeBucket();
    setBucket(bucket);
    const result = await runBackup(workerEnv, { now: NOW, chunkRows: 2 });
    const users = result.tables.find((entry) => entry.table === 'users');
    expect(users).toMatchObject({ rows: 5, parts: 3 });

    const parts = [...bucket.objects.keys()].filter((key) => key.includes('/users-'));
    expect(parts).toHaveLength(3);
    const rows = parts
      .flatMap((key) => bucket.text(key).trim().split('\n'))
      .map((line) => JSON.parse(line) as { email: string });
    expect(rows.map((row) => row.email).sort()).toEqual(
      [0, 1, 2, 3, 4].map((index) => `backup-chunk-${index}@example.com`).sort(),
    );
  });

  it('没有 BACKUP_BUCKET 时明确跳过：不抛错、不写 backup_completed', async () => {
    setBucket(undefined);
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const result = await runBackup(workerEnv, { now: NOW });
      expect(result).toMatchObject({ ok: true, skipped: true, reason: 'bucket_missing' });
      expect(spy.mock.calls.some((call) => String(call[0]).includes('"evt":"backup.skipped"'))).toBe(
        true,
      );
    } finally {
      spy.mockRestore();
    }
    expect(await countAudit('backup_completed')).toBe(0);
  });

  it('保留最近 14 天：更早的 backups/ 目录删除，其它 key 不碰', async () => {
    const bucket = new FakeBucket();
    bucket.objects.set('backups/2026-10-01/users-0001.ndjson', 'old');
    bucket.objects.set('backups/2026-11-15/manifest.json', 'old-boundary');
    bucket.objects.set('backups/2026-11-16/manifest.json', 'keep-boundary');
    bucket.objects.set('backups/2026-11-29/keep.ndjson', 'keep-today');
    bucket.objects.set('other/keep.txt', 'untouched');

    const deleted = await pruneBackups(bucket as unknown as R2Bucket, NOW);
    expect(deleted).toBe(2);
    expect(bucket.objects.has('backups/2026-11-16/manifest.json')).toBe(true);
    expect(bucket.objects.has('backups/2026-11-29/keep.ndjson')).toBe(true);
    expect(bucket.objects.has('other/keep.txt')).toBe(true);
  });

  it('scheduled 按 BACKUP_CRON 分派备份；wrangler.toml 登记了 cron 与 R2 绑定示例', async () => {
    const bucket = new FakeBucket();
    setBucket(bucket);
    const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await worker.scheduled({ cron: BACKUP_CRON } as ScheduledController, workerEnv, {
        waitUntil: () => {},
        passThroughOnException: () => {},
      } as unknown as ExecutionContext);
      const lines = spy.mock.calls.map((call) => String(call[0]));
      expect(lines.some((line) => line.includes('"evt":"backup.cron"'))).toBe(true);
      expect(lines.some((line) => line.includes('"evt":"backup.completed"'))).toBe(true);
    } finally {
      spy.mockRestore();
    }
    expect([...bucket.objects.keys()].some((key) => key.endsWith('/manifest.json'))).toBe(true);
    expect(await countAudit('backup_completed')).toBe(1);

    expect(wranglerToml).toContain(BACKUP_CRON);
    expect(wranglerToml).toContain('BACKUP_BUCKET');
    const match = /crons\s*=\s*\[([^\]]*)\]/.exec(wranglerToml);
    expect(match).toBeTruthy();
    const expressions = (match as RegExpExecArray)[1]
      .split(',')
      .map((item) => item.trim().replace(/^"|"$/g, ''))
      .filter((item) => item.length > 0);
    expect(expressions).toContain(BACKUP_CRON);
    for (const expression of expressions) expect(expression.split(/\s+/).length).toBe(5);
  });
});
