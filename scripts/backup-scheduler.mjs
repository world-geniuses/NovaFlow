// 常驻 scheduler：到 04:10 Asia/Shanghai 后执行一次；成功后当天不再重复，失败 5 分钟后重试。
import { pathToFileURL } from 'node:url';
import {
  DEFAULT_BACKUP_CONFIG,
  dateKey,
  formatBackupError,
  formatBackupResult,
  isDue,
  runBackup,
} from './backup.mjs';
import { emitAlert, failureAlert } from './alerting.mjs';
import { createDueScheduler } from './due-scheduler.mjs';

export function createBackupScheduler({
  gatewayDb = process.env.GATEWAY_DB ?? DEFAULT_BACKUP_CONFIG.gatewayDb,
  controlPlaneDb = process.env.CP_DB ?? DEFAULT_BACKUP_CONFIG.controlPlaneDb,
  backupDir = process.env.BACKUP_DIR ?? DEFAULT_BACKUP_CONFIG.backupDir,
  schedule = DEFAULT_BACKUP_CONFIG.schedule,
  timeZone = DEFAULT_BACKUP_CONFIG.timeZone,
  retention = DEFAULT_BACKUP_CONFIG.retention,
  retryMs = 5 * 60_000,
  runBackupImpl = runBackup,
  alert = (event) => emitAlert(event, { env: process.env }),
  log = console.log,
  error = console.error,
} = {}) {
  return createDueScheduler({
    due: (now) => isDue(now, schedule, timeZone),
    successKey: (now) => dateKey(now, timeZone),
    run: (now) => runBackupImpl({ gatewayDb, controlPlaneDb, backupDir, retention, now, timeZone }),
    formatResult: formatBackupResult,
    formatError: formatBackupError,
    onFailure: (e) => alert(failureAlert('backup.failed', '每日 SQLite 备份或调度失败', 'scheduler', e)),
    retryMs,
    log,
    error,
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const scheduler = createBackupScheduler();
  await scheduler.tick();
  setInterval(() => { void scheduler.tick(); }, 30_000);
}
