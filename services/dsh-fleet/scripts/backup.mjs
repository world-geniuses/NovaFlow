// 一致性备份两个权威 SQLite 库：SQLite backup API → integrity_check → 7 天滚动保留。
import { backup, DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DATABASES } from './database-catalog.mjs';
import { emitAlert, failureAlert } from './alerting.mjs';

const SCHEDULE_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
export const DEFAULT_BACKUP_CONFIG = Object.freeze({
  schedule: '04:10',
  timeZone: 'Asia/Shanghai',
  retention: 7,
  gatewayDb: '/var/lib/dsh-fleet/gateway/gateway.db',
  controlPlaneDb: '/var/lib/dsh-fleet/control-plane/control-plane.db',
  backupDir: '/var/lib/dsh-fleet-backups',
});

const removeBackupFiles = (targetPath) => {
  rmSync(targetPath, { force: true });
  rmSync(`${targetPath}-wal`, { force: true });
  rmSync(`${targetPath}-shm`, { force: true });
};

export function zonedParts(now, timeZone) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  return Object.fromEntries(parts.filter((part) => part.type !== 'literal').map((part) => [part.type, part.value]));
}

function parseSchedule(schedule) {
  if (!SCHEDULE_RE.test(schedule)) throw new Error(`备份计划必须是 HH:mm，收到：${schedule}`);
  const [hour, minute] = schedule.split(':').map(Number);
  return { hour, minute };
}

export function dateKey(now = new Date(), timeZone = DEFAULT_BACKUP_CONFIG.timeZone) {
  const parts = zonedParts(now, timeZone);
  return `${parts.year}-${parts.month}-${parts.day}`;
}

export function isDue(now, schedule = DEFAULT_BACKUP_CONFIG.schedule, timeZone = DEFAULT_BACKUP_CONFIG.timeZone) {
  const { hour, minute } = parseSchedule(schedule);
  const parts = zonedParts(now, timeZone);
  return Number(parts.hour) * 60 + Number(parts.minute) >= hour * 60 + minute;
}

function normalizeRetention(retention) {
  const limit = Number(retention);
  if (!Number.isInteger(limit) || limit < 1) throw new Error(`备份保留数量必须是正整数，收到：${retention}`);
  return limit;
}

export async function backupDatabase(sourcePath, targetPath) {
  if (!existsSync(sourcePath)) throw new Error(`数据库不存在：${sourcePath}`);
  mkdirSync(path.dirname(targetPath), { recursive: true });

  const source = new DatabaseSync(sourcePath, { readOnly: true });
  try {
    await backup(source, targetPath);
  } catch (e) {
    removeBackupFiles(targetPath);
    throw e;
  } finally {
    source.close();
  }

  const verificationDb = new DatabaseSync(targetPath);
  try {
    const row = verificationDb.prepare('PRAGMA integrity_check').get();
    const result = row?.integrity_check;
    if (result !== 'ok') throw new Error(`完整性检查失败：${targetPath} → ${JSON.stringify(row)}`);
    verificationDb.exec('PRAGMA journal_mode = DELETE');
  } catch (e) {
    removeBackupFiles(targetPath);
    throw e;
  } finally {
    verificationDb.close();
  }
  rmSync(`${targetPath}-wal`, { force: true });
  rmSync(`${targetPath}-shm`, { force: true });

  return targetPath;
}

export function pruneBackups(backupDir, retention = DEFAULT_BACKUP_CONFIG.retention) {
  const limit = normalizeRetention(retention);
  const files = readdirSync(backupDir);
  const removed = [];
  for (const { prefix } of DATABASES) {
    const pattern = new RegExp(`^${prefix}-\\d{4}-\\d{2}-\\d{2}\\.sqlite$`);
    const generations = files.filter((file) => pattern.test(file)).sort().reverse();
    for (const stale of generations.slice(limit)) {
      rmSync(path.join(backupDir, stale), { force: true });
      removed.push(stale);
    }
  }
  return removed;
}

export async function runBackup({
  gatewayDb,
  controlPlaneDb,
  backupDir,
  retention = DEFAULT_BACKUP_CONFIG.retention,
  now = new Date(),
  timeZone = DEFAULT_BACKUP_CONFIG.timeZone,
  skipIfMissing = false,
} = {}) {
  const limit = normalizeRetention(retention);
  if (!gatewayDb || !controlPlaneDb) throw new Error('缺少 GATEWAY_DB 或 CP_DB');
  if (!backupDir) throw new Error('缺少 BACKUP_DIR');

  mkdirSync(backupDir, { recursive: true });
  const date = dateKey(now, timeZone);
  const sources = { gateway: gatewayDb, controlPlane: controlPlaneDb };
  const existing = DATABASES.filter((database) => existsSync(sources[database.key]));
  if (skipIfMissing && existing.length === 0) {
    return { date, files: [], removed: [], skipped: true };
  }
  if (existing.length !== DATABASES.length) {
    const missing = DATABASES.filter((database) => !existsSync(sources[database.key]));
    throw new Error(`数据库不完整：缺少 ${missing.map((database) => database.label).join('、')}`);
  }
  const files = [];
  for (const { key, prefix } of DATABASES) {
    files.push(await backupDatabase(sources[key], path.join(backupDir, `${prefix}-${date}.sqlite`)));
  }
  const removed = pruneBackups(backupDir, limit);
  return { date, files, removed };
}

export const formatBackupResult = (result) =>
  `[backup] ${result.date} files=${result.files.join(',')} removed=${result.removed.length}`;
export const formatBackupError = (error) => `[backup] 失败：${String(error?.stack ?? error)}`;

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = await runBackup({
      gatewayDb: process.env.GATEWAY_DB ?? DEFAULT_BACKUP_CONFIG.gatewayDb,
      controlPlaneDb: process.env.CP_DB ?? DEFAULT_BACKUP_CONFIG.controlPlaneDb,
      backupDir: process.env.BACKUP_DIR ?? DEFAULT_BACKUP_CONFIG.backupDir,
      retention: DEFAULT_BACKUP_CONFIG.retention,
      timeZone: DEFAULT_BACKUP_CONFIG.timeZone,
      skipIfMissing: process.argv.includes('--skip-if-missing'),
    });
    console.log(result.skipped ? `[backup] ${result.date} 跳过：数据库尚未初始化` : formatBackupResult(result));
  } catch (e) {
    console.error(formatBackupError(e));
    await emitAlert(failureAlert('backup.failed', '手工或预升级 SQLite 备份失败', 'cli', e));
    process.exitCode = 1;
  }
}
