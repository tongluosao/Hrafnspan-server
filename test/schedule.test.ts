import { describe, expect, it } from 'vitest';
import { scheduledJobs } from '../src/lib/schedule';

const CRON = '*/5 * * * *';

describe('共享 Cron 调度', () => {
  it('一天 288 次触发，告警每次执行，备份和清理各执行一次', () => {
    let alerts = 0, backups = 0, cleanups = 0;
    for (let minute = 0; minute < 1440; minute += 5) {
      const jobs = scheduledJobs(CRON, Date.UTC(2026, 11, 9, 0, minute));
      expect(jobs.known).toBe(true);
      alerts += Number(jobs.alert);
      backups += Number(jobs.backup);
      cleanups += Number(jobs.cleanup);
    }
    expect({ alerts, backups, cleanups }).toEqual({ alerts: 288, backups: 1, cleanups: 1 });
  });

  it('按 UTC 计划时间分派每日任务，告警仍在同次触发中运行', () => {
    expect(scheduledJobs(CRON, Date.parse('2026-12-09T10:25:00+08:00')))
      .toEqual({ known: true, alert: true, backup: true, cleanup: false });
    expect(scheduledJobs(CRON, Date.parse('2026-12-09T03:20:00Z')))
      .toEqual({ known: true, alert: true, backup: false, cleanup: true });
    expect(scheduledJobs(CRON, Date.parse('2026-12-09T03:25:00Z')).cleanup).toBe(false);
  });

  it('不认识的 Cron 不运行任何任务，无效计划时间不触发每日任务', () => {
    expect(scheduledJobs('0 * * * *', Date.UTC(2026, 11, 9, 3, 20)))
      .toEqual({ known: false, alert: false, backup: false, cleanup: false });
    expect(scheduledJobs(CRON, NaN))
      .toEqual({ known: true, alert: true, backup: false, cleanup: false });
  });

  it('兼容旧 Cron 和本地空 Cron 的清理入口', () => {
    expect(scheduledJobs('23 2 * * *', NaN).backup).toBe(true);
    expect(scheduledJobs('17 3 * * *', NaN).cleanup).toBe(true);
    expect(scheduledJobs('', NaN).cleanup).toBe(true);
  });
});
