/**
 * 每日 D1 备份：关键表导出成 NDJSON 存进 R2，按 UTC 日期分目录。
 * 安全边界：备份是完整快照，含 password_hash / salt / totp_secret / 邀请码哈希 / settings 密文；
 * R2 桶必须私有。CONFIG_KEK 不在备份里，密文离开 Worker 解不开。
 * 只导出 migrations/ 里存在的应用表；rate_limits 可重建，排除。
 * 没有 BACKUP_BUCKET 就跳过并记日志，绝不抛异常。
 */
import type { Env } from '../env';
import { writeAudit } from './audit';
import { DAY_MS } from './retention';

/** 备份 Cron 表达式（wrangler.toml 的 [triggers] crons 必须有一模一样的值）。 */
export const BACKUP_CRON = '23 2 * * *';
/** 对象前缀；保留期只在这个前缀下生效，不会误删同桶其它对象。 */
export const BACKUP_PREFIX = 'backups';
/** 保留最近 14 天（含今天）：更早的对象在每次备份成功后删除。 */
export const BACKUP_RETENTION_DAYS = 14;
/** 单个对象的最大行数：避免一条 NDJSON 大到 R2 单次 put / Worker 内存吃不消。 */
export const BACKUP_CHUNK_ROWS = 1_000;
/** 备份成功后写进审计的动作名：/api/admin/metrics 的「最后一次备份成功时间」读它。 */
export const BACKUP_COMPLETED_ACTION = 'backup_completed';

/** 导出表清单（顺序固定，manifest 同序）；加新表时同步这里。 */
export const BACKUP_TABLES = [
  'users',
  'sessions',
  'devices',
  'audit',
  'invite_codes',
  'rendezvous_sessions',
  'password_resets',
  'settings',
  'email_verifications',
  'schema_migrations',
] as const;

export type BackupTable = (typeof BACKUP_TABLES)[number];

export interface BackupTableSummary {
  table: string;
  /** 该表导出的总行数。 */
  rows: number;
  /** 写出的 NDJSON 对象个数（空表为 0，只体现在 manifest 里）。 */
  parts: number;
}

export interface BackupResult {
  ok: boolean;
  /** 绑定缺失时为 true：明确「跳过」而不是「失败」。 */
  skipped: boolean;
  reason?: 'bucket_missing' | 'error';
  /** UTC 日期目录（YYYY-MM-DD）。 */
  date: string;
  prefix: string;
  tables: BackupTableSummary[];
  totalRows: number;
  /** 本次删除的过期对象数。 */
  deleted: number;
  error?: string;
  startedAt: number;
  finishedAt: number;
}

export interface BackupManifest {
  version: 1;
  createdAt: number;
  date: string;
  prefix: string;
  retentionDays: number;
  tables: BackupTableSummary[];
  totalRows: number;
}

export interface BackupOptions {
  now?: number;
  /** 测试用：缩小分块行数，验证分片命名与 manifest。 */
  chunkRows?: number;
}

/** UTC 日期串：与对象键一致，跨时区不会出现两套目录。 */
export function isoDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** 跑一次备份，永不抛异常；成功才写 backup_completed 审计（metrics 据此报告最后成功时间）。 */
export async function runBackup(env: Env, options: BackupOptions = {}): Promise<BackupResult> {
  const startedAt = options.now ?? Date.now();
  const date = isoDate(startedAt);
  const prefix = `${BACKUP_PREFIX}/${date}`;
  const chunkRows = options.chunkRows ?? BACKUP_CHUNK_ROWS;
  const bucket = env.BACKUP_BUCKET;

  if (!bucket) {
    console.log(JSON.stringify({ evt: 'backup.skipped', reason: 'bucket_missing' }));
    return {
      ok: true,
      skipped: true,
      reason: 'bucket_missing',
      date,
      prefix,
      tables: [],
      totalRows: 0,
      deleted: 0,
      startedAt,
      finishedAt: Math.max(startedAt, Date.now()),
    };
  }

  try {
    const tables: BackupTableSummary[] = [];
    let totalRows = 0;
    for (const table of BACKUP_TABLES) {
      const summary = await dumpTable(env, bucket, prefix, table, chunkRows);
      tables.push(summary);
      totalRows += summary.rows;
    }

    const manifest: BackupManifest = {
      version: 1,
      createdAt: startedAt,
      date,
      prefix,
      retentionDays: BACKUP_RETENTION_DAYS,
      tables,
      totalRows,
    };
    await bucket.put(`${prefix}/manifest.json`, JSON.stringify(manifest, null, 2), {
      httpMetadata: { contentType: 'application/json; charset=utf-8' },
    });

    const deleted = await pruneBackups(bucket, startedAt);
    // 成功才写审计：失败/跳过不能污染「最后一次备份成功时间」。
    await writeAudit(env, null, BACKUP_COMPLETED_ACTION);
    const result: BackupResult = {
      ok: true,
      skipped: false,
      date,
      prefix,
      tables,
      totalRows,
      deleted,
      startedAt,
      finishedAt: Math.max(startedAt, Date.now()),
    };
    console.log(JSON.stringify({ evt: 'backup.completed', ...result }));
    return result;
  } catch (error) {
    console.error(JSON.stringify({ evt: 'backup.failed', error: String(error) }));
    return {
      ok: false,
      skipped: false,
      reason: 'error',
      date,
      prefix,
      tables: [],
      totalRows: 0,
      deleted: 0,
      error: String(error),
      startedAt,
      finishedAt: Math.max(startedAt, Date.now()),
    };
  }
}

/** 导出单表：按 rowid 分页，每 chunkRows 行一个对象。表名来自本文件常量，行值全走 bind。 */
async function dumpTable(
  env: Env,
  bucket: R2Bucket,
  prefix: string,
  table: BackupTable,
  chunkRows: number,
): Promise<BackupTableSummary> {
  let offset = 0;
  let part = 0;
  let rows = 0;
  const safeChunk = Math.max(1, Math.floor(chunkRows));
  for (;;) {
    const page = await env.DB.prepare(
      `SELECT * FROM ${table} ORDER BY rowid LIMIT ? OFFSET ?`,
    )
      .bind(safeChunk, offset)
      .all<Record<string, unknown>>();
    const batch = page.results ?? [];
    if (batch.length === 0) break;
    part += 1;
    const key = `${prefix}/${table}-${String(part).padStart(4, '0')}.ndjson`;
    const body = batch.map((row) => JSON.stringify(row)).join('\n') + '\n';
    await bucket.put(key, body, {
      httpMetadata: { contentType: 'application/x-ndjson; charset=utf-8' },
    });
    rows += batch.length;
    offset += batch.length;
    if (batch.length < safeChunk) break;
  }
  return { table, rows, parts: part };
}

/** 删除保留期外对象：只认 backups/YYYY-MM-DD/... 键，按 UTC 保留今天与前 13 天。 */
export async function pruneBackups(bucket: R2Bucket, now: number = Date.now()): Promise<number> {
  const cutoff = isoDate(now - (BACKUP_RETENTION_DAYS - 1) * DAY_MS);
  const doomed: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix: `${BACKUP_PREFIX}/`, cursor });
    for (const object of page.objects ?? []) {
      const match = /^backups\/(\d{4}-\d{2}-\d{2})\//.exec(object.key);
      if (match && match[1] < cutoff) doomed.push(object.key);
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);

  // R2 delete 单次最多 1000 个键；分片删除避免一次请求过大。
  for (let index = 0; index < doomed.length; index += 1000) {
    await bucket.delete(doomed.slice(index, index + 1000));
  }
  return doomed.length;
}
