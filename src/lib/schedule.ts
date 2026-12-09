import { ALERT_CRON } from './alert';
import { BACKUP_CRON } from './backup';

/** One five-minute trigger dispatches alerts plus the two daily jobs, in UTC. */
export function scheduledJobs(cron: string, scheduledTime: number) {
  const time = new Date(scheduledTime);
  const tick = cron === ALERT_CRON;
  return {
    known: tick || cron === '' || cron === '17 3 * * *' || cron === BACKUP_CRON,
    alert: tick,
    // Use the event's planned time, not wall-clock time: delayed delivery must
    // still run the daily job. Old expressions remain accepted during rollout.
    backup: cron === BACKUP_CRON || (tick && time.getUTCHours() === 2 && time.getUTCMinutes() === 25),
    cleanup: cron === '' || cron === '17 3 * * *'
      || (tick && time.getUTCHours() === 3 && time.getUTCMinutes() === 20),
  };
}
