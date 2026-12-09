import { env } from 'cloudflare:test';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index';
import type { Env } from '../src/env';
import wranglerToml from '../wrangler.toml?raw';

/** cloudflare:test 的 env 是同一份绑定，但类型系统里是 Cloudflare.Env 命名空间，这里统一成 Worker 的 Env。 */
const workerEnv = env as unknown as Env;

const DAY = 86_400_000;

/** 直接调 scheduled 入口（不经 HTTP）：验证会删过期审计、幂等、以及 wrangler.toml 确实登记了 cron。 */
async function insertAudit(ts: number): Promise<string> {
  const id = crypto.randomUUID();
  await env.DB.prepare('INSERT INTO audit (id, user_id, action, device_id, ts) VALUES (?, ?, ?, NULL, ?)')
    .bind(id, 'cron-test-user', 'device_added', ts)
    .run();
  return id;
}

async function auditExists(id: string): Promise<boolean> {
  const row = await env.DB.prepare('SELECT id FROM audit WHERE id = ?').bind(id).first<{ id: string }>();
  return row !== null;
}

interface ScheduledLog {
  evt: string;
  retentionDays: number;
  deleted: { audit: number; sessions: number; invites: number };
}

async function runScheduled(controller = {} as ScheduledController): Promise<ScheduledLog> {
  const spy = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    await worker.scheduled(controller, workerEnv, {
      waitUntil: () => {},
      passThroughOnException: () => {},
    } as unknown as ExecutionContext);
    const lines = spy.mock.calls.map((call) => String(call[0]));
    const line = lines.find((text) => text.includes('"evt":"audit.cleanup_scheduled"'));
    expect(line, 'scheduled 没有打出 cleanup_scheduled 日志：' + lines.join(' | ')).toBeTruthy();
    return JSON.parse(line as string) as ScheduledLog;
  } finally {
    spy.mockRestore();
  }
}

beforeEach(async () => {
  await env.DB.prepare('DELETE FROM audit WHERE user_id = ?').bind('cron-test-user').run();
});

describe('Cron 定时清理', () => {
  it('共享触发器在 UTC 03:20 运行每日清理', async () => {
    const old = await insertAudit(Date.now() - 120 * DAY);
    await runScheduled({ cron: '*/5 * * * *', scheduledTime: Date.UTC(2026, 11, 9, 3, 20) } as ScheduledController);
    expect(await auditExists(old)).toBe(false);
  });

  it('删掉过期审计、保留保留期内的行，并且是幂等的', async () => {
    const old = await insertAudit(Date.now() - 120 * DAY);
    const recent = await insertAudit(Date.now() - 10 * DAY);

    const first = await runScheduled();
    expect(first.evt).toBe('audit.cleanup_scheduled');
    expect(first.retentionDays).toBeGreaterThanOrEqual(1);
    expect(first.deleted.audit).toBeGreaterThanOrEqual(1);
    expect(await auditExists(old)).toBe(false);
    expect(await auditExists(recent)).toBe(true);

    const second = await runScheduled();
    expect(second.deleted.audit).toBe(0);
  });

  it('wrangler.toml 登记了 cron，scheduled 才有人调用', () => {
    expect(wranglerToml).toContain('[triggers]');
    const match = /crons\s*=\s*\[([^\]]*)\]/.exec(wranglerToml);
    expect(match, 'wrangler.toml 缺少 crons 数组').toBeTruthy();
    const expressions = (match as RegExpExecArray)[1]
      .split(',')
      .map((item) => item.trim().replace(/^"|"$/g, ''))
      .filter((item) => item.length > 0);
    expect(expressions.length).toBeGreaterThanOrEqual(1);
    for (const expression of expressions) {
      // 五段式（分 时 日 月 周）；Cloudflare 也接受六段（带秒），但本项目只用五段。
      expect(expression.split(/\s+/).length).toBe(5);
    }
  });
});
