// 每周日 04:40 Asia/Shanghai 执行恢复验证；成功后当周不重复，失败 5 分钟后重试。
import { pathToFileURL } from 'node:url';
import { dateKey, DEFAULT_BACKUP_CONFIG, isDue } from './backup.mjs';
import {
  formatRestoreError,
  formatRestoreResult,
  runRestoreVerification,
} from './restore-verify.mjs';
import { createDueScheduler } from './due-scheduler.mjs';
import { emitAlert, failureAlert } from './alerting.mjs';

export function isRestoreDue(
  now,
  schedule = '04:40',
  timeZone = DEFAULT_BACKUP_CONFIG.timeZone,
) {
  const weekdayName = new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short' }).format(now);
  if (weekdayName !== 'Sun') return false;
  return isDue(now, schedule, timeZone);
}

export function createRestoreScheduler({
  backupDir = process.env.BACKUP_DIR ?? DEFAULT_BACKUP_CONFIG.backupDir,
  schedule = '04:40',
  timeZone = DEFAULT_BACKUP_CONFIG.timeZone,
  retryMs = 5 * 60_000,
  runRestoreImpl = runRestoreVerification,
  alert = (event) => emitAlert(event, { env: process.env }),
  log = console.log,
  error = console.error,
} = {}) {
  return createDueScheduler({
    due: (now) => isRestoreDue(now, schedule, timeZone),
    successKey: (now) => dateKey(now, timeZone),
    run: () => runRestoreImpl({ backupDir }),
    formatResult: formatRestoreResult,
    formatError: formatRestoreError,
    onFailure: (e) => alert(failureAlert('restore-verification.failed', 'SQLite 恢复验证或调度失败', 'scheduler', e)),
    retryMs,
    log,
    error,
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const scheduler = createRestoreScheduler();
  await scheduler.tick();
  setInterval(() => { void scheduler.tick(); }, 30_000);
}
