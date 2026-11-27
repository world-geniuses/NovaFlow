// 备份 CLI 的公开行为：一致性备份、完整性检查、保留策略与失败退出。
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDue, runBackup } from '../scripts/backup.mjs';
import { createBackupScheduler } from '../scripts/backup-scheduler.mjs';

let pass = 0;
let fail = 0;
const t = async (name, fn) => {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    pass++;
  } catch (e) {
    console.log(`  ✗ ${name}\n     ${e.message.split('\n')[0]}`);
    fail++;
  }
};

const dir = mkdtempSync(path.join(os.tmpdir(), 'fleet-backup-'));
const backupDir = path.join(dir, 'backups');
const gatewayDb = path.join(dir, 'gateway.db');
const controlPlaneDb = path.join(dir, 'control-plane.db');

const seed = (file, value) => {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; CREATE TABLE marker (value TEXT NOT NULL)');
  db.prepare('INSERT INTO marker (value) VALUES (?)').run(value);
  db.close();
};

const valueOf = (file) => {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare('SELECT value FROM marker').get().value;
  } finally {
    db.close();
  }
};

seed(gatewayDb, 'gateway');
seed(controlPlaneDb, 'control-plane');

try {
  await t('checking the schedule uses the configured timezone', () => {
    assert.equal(isDue(new Date('2026-10-03T20:09:00Z'), '04:10', 'Asia/Shanghai'), false);
    assert.equal(isDue(new Date('2026-10-03T20:10:00Z'), '04:10', 'Asia/Shanghai'), true);
    assert.equal(isDue(new Date('2026-10-03T21:00:00Z'), '04:10', 'Asia/Shanghai'), true);
  });

  await t('scheduler runs once after the daily due time', async () => {
    const calls = [];
    const scheduler = createBackupScheduler({
      runBackupImpl: async (job) => {
        calls.push(job);
        return { date: '2026-10-04', files: ['gateway.sqlite', 'control-plane.sqlite'], removed: [] };
      },
      log: () => {},
      error: () => {},
    });
    assert.equal((await scheduler.tick(new Date('2026-10-03T20:09:00Z'))).status, 'not-due');
    assert.equal((await scheduler.tick(new Date('2026-10-03T20:10:00Z'))).status, 'ok');
    assert.equal((await scheduler.tick(new Date('2026-10-03T20:11:00Z'))).status, 'already-succeeded');
    assert.equal(calls.length, 1);
  });

  await t('scheduler retries after a failed run', async () => {
    let attempts = 0;
    const alerts = [];
    const scheduler = createBackupScheduler({
      retryMs: 1000,
      runBackupImpl: async () => {
        attempts++;
        if (attempts === 1) throw new Error('transient failure');
        return { date: '2026-10-04', files: ['gateway.sqlite', 'control-plane.sqlite'], removed: [] };
      },
      alert: async (event) => { alerts.push(event); },
      log: () => {},
      error: () => {},
    });
    assert.equal((await scheduler.tick(new Date('2026-10-03T20:10:00Z'))).status, 'failed');
    assert.equal((await scheduler.tick(new Date('2026-10-03T20:10:00.500Z'))).status, 'retry-wait');
    assert.equal((await scheduler.tick(new Date('2026-10-03T20:10:02Z'))).status, 'ok');
    assert.equal(attempts, 2);
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].type, 'backup.failed');
  });

  await t('scheduler configuration failures are also alerted', async () => {
    const alerts = [];
    const scheduler = createBackupScheduler({
      schedule: 'not-a-time',
      alert: async (event) => { alerts.push(event); },
      log: () => {},
      error: () => {},
    });
    assert.equal((await scheduler.tick(new Date('2026-10-03T20:10:00Z'))).status, 'failed');
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].details.source, 'scheduler');
  });

  await t('backing up both databases produces readable consistent copies', async () => {
    const result = await runBackup({
      gatewayDb,
      controlPlaneDb,
      backupDir,
      retention: 7,
      now: new Date('2026-10-03T20:10:00Z'),
      timeZone: 'Asia/Shanghai',
    });
    assert.deepEqual(result.files.sort(), [
      path.join(backupDir, 'control-plane-2026-10-04.sqlite'),
      path.join(backupDir, 'gateway-2026-10-04.sqlite'),
    ].sort());
    assert.equal(valueOf(result.files.find((file) => file.includes('gateway-'))), 'gateway');
    assert.equal(valueOf(result.files.find((file) => file.includes('control-plane-'))), 'control-plane');
    assert.equal(readdirSync(backupDir).some((file) => file.endsWith('-wal') || file.endsWith('-shm')), false);
  });

  await t('retention keeps only the latest seven daily generations', async () => {
    for (let offset = 0; offset < 7; offset++) {
      const now = new Date(Date.UTC(2026, 8, 26 + offset, 20, 10));
      await runBackup({
        gatewayDb,
        controlPlaneDb,
        backupDir,
        retention: 7,
        now,
        timeZone: 'Asia/Shanghai',
      });
    }
    const files = readdirSync(backupDir).filter((file) => file.endsWith('.sqlite'));
    const gatewayFiles = files.filter((file) => file.startsWith('gateway-')).sort();
    const controlPlaneFiles = files.filter((file) => file.startsWith('control-plane-')).sort();
    assert.equal(gatewayFiles.length, 7);
    assert.equal(controlPlaneFiles.length, 7);
    assert.equal(existsSync(path.join(backupDir, 'gateway-2026-09-28.sqlite')), true);
    assert.equal(existsSync(path.join(backupDir, 'gateway-2026-09-27.sqlite')), false);
  });

  await t('skip-if-missing skips only when neither database exists', async () => {
    const emptyBackupDir = path.join(dir, 'empty-backups');
    const result = await runBackup({
      gatewayDb: path.join(dir, 'missing-gateway.db'),
      controlPlaneDb: path.join(dir, 'missing-control-plane.db'),
      backupDir: emptyBackupDir,
      skipIfMissing: true,
    });
    assert.equal(result.skipped, true);
    assert.deepEqual(result.files, []);
    assert.deepEqual(readdirSync(emptyBackupDir), []);
  });

  await t('missing source databases fail loudly', async () => {
    await assert.rejects(() => runBackup({
      gatewayDb: path.join(dir, 'missing.db'),
      controlPlaneDb,
      backupDir,
      retention: 7,
      now: new Date('2026-10-03T20:10:00Z'),
      timeZone: 'Asia/Shanghai',
    }), /missing|不存在|not found|不完整/i);
  });

  await t('corrupt source databases fail and do not leave the day target behind', async () => {
    const corruptDb = path.join(dir, 'corrupt.db');
    writeFileSync(corruptDb, 'not a sqlite database');
    const target = path.join(backupDir, 'gateway-2026-10-10.sqlite');
    await assert.rejects(() => runBackup({
      gatewayDb: corruptDb,
      controlPlaneDb,
      backupDir,
      retention: 7,
      now: new Date('2026-10-10T20:10:00Z'),
      timeZone: 'Asia/Shanghai',
    }), /database|SQLITE|file is encrypted|not a database/i);
    assert.equal(existsSync(target), false);
  });
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exitCode = fail === 0 ? 0 : 1;
