// 恢复验证公开行为：使用最新 backup，在临时目录恢复并检查核心表，不碰生产库。
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store as GatewayStore } from '../gateway/src/store.mjs';
import { Store as ControlPlaneStore } from '../control-plane/src/store.mjs';
import { runBackup } from '../scripts/backup.mjs';
import { runRestoreVerification } from '../scripts/restore-verify.mjs';
import { createRestoreScheduler, isRestoreDue } from '../scripts/restore-verify-scheduler.mjs';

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

const dir = mkdtempSync(path.join(os.tmpdir(), 'fleet-restore-verify-'));
const backupDir = path.join(dir, 'backups');
const tempRoot = path.join(dir, 'restore-temp');
const gatewayDb = path.join(dir, 'gateway.db');
const controlPlaneDb = path.join(dir, 'control-plane.db');
mkdirSync(tempRoot, { recursive: true });

const gateway = new GatewayStore(gatewayDb);
gateway.setOption('restore_marker', 'live-gateway');
gateway.db.close();
const controlPlane = new ControlPlaneStore(controlPlaneDb);
controlPlane.db.close();

try {
  await t('weekly schedule is due on Sunday after 04:40 Asia/Shanghai', () => {
    assert.equal(isRestoreDue(new Date('2026-10-03T20:39:00Z')), false);
    assert.equal(isRestoreDue(new Date('2026-10-03T20:40:00Z')), true);
    assert.equal(isRestoreDue(new Date('2026-10-04T20:40:00Z')), false);
  });

  await t('weekly scheduler runs once and retries after failure', async () => {
    let attempts = 0;
    const alerts = [];
    const scheduler = createRestoreScheduler({
      retryMs: 1000,
      runRestoreImpl: async () => {
        attempts++;
        if (attempts === 1) throw new Error('transient restore failure');
        return {
          date: '2026-10-04',
          gateway: { tables: ['users'] },
          controlPlane: { tables: ['employees'] },
        };
      },
      alert: async (event) => { alerts.push(event); },
      log: () => {},
      error: () => {},
    });
    assert.equal((await scheduler.tick(new Date('2026-10-03T20:40:00Z'))).status, 'failed');
    assert.equal((await scheduler.tick(new Date('2026-10-03T20:40:00.500Z'))).status, 'retry-wait');
    assert.equal((await scheduler.tick(new Date('2026-10-03T20:40:02Z'))).status, 'ok');
    assert.equal((await scheduler.tick(new Date('2026-10-03T20:41:00Z'))).status, 'already-succeeded');
    assert.equal(attempts, 2);
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].type, 'restore-verification.failed');
  });

  await t('latest Gateway and Control Plane backups restore into isolated temp storage', async () => {
    await runBackup({
      gatewayDb,
      controlPlaneDb,
      backupDir,
      now: new Date('2026-10-03T20:10:00Z'),
      timeZone: 'Asia/Shanghai',
    });
    await runBackup({
      gatewayDb,
      controlPlaneDb,
      backupDir,
      now: new Date('2026-10-04T20:10:00Z'),
      timeZone: 'Asia/Shanghai',
    });
    const result = await runRestoreVerification({ backupDir, tempRoot });
    assert.equal(result.date, '2026-10-05');
    assert.equal(result.gateway.tables.includes('users'), true);
    assert.equal(result.controlPlane.tables.includes('employees'), true);
    assert.deepEqual(readdirSync(tempRoot), []);

    const live = new DatabaseSync(gatewayDb, { readOnly: true });
    assert.equal(live.prepare("SELECT value FROM options WHERE key='restore_marker'").get().value, JSON.stringify('live-gateway'));
    live.close();
  });

  await t('missing latest backup is detected', async () => {
    const empty = path.join(dir, 'empty-backups');
    mkdirSync(empty, { recursive: true });
    await assert.rejects(() => runRestoreVerification({ backupDir: empty, tempRoot }), /没有可用|missing|latest/i);
  });

  await t('an incomplete newest generation is detected', async () => {
    const incompleteDir = path.join(dir, 'incomplete-backups');
    mkdirSync(incompleteDir, { recursive: true });
    await runBackup({
      gatewayDb,
      controlPlaneDb,
      backupDir: incompleteDir,
      now: new Date('2026-10-05T20:10:00Z'),
      timeZone: 'Asia/Shanghai',
    });
    await runBackup({
      gatewayDb,
      controlPlaneDb,
      backupDir: incompleteDir,
      now: new Date('2026-10-06T20:10:00Z'),
      timeZone: 'Asia/Shanghai',
    });
    rmSync(path.join(incompleteDir, 'control-plane-2026-10-07.sqlite'), { force: true });
    await assert.rejects(
      () => runRestoreVerification({ backupDir: incompleteDir, tempRoot }),
      /不完整|Control Plane|control-plane/,
    );
  });

  await t('corrupt latest backup is detected', async () => {
    const corruptDir = path.join(dir, 'corrupt-backups');
    mkdirSync(corruptDir, { recursive: true });
    writeFileSync(path.join(corruptDir, 'gateway-2026-10-06.sqlite'), 'not a sqlite database');
    writeFileSync(path.join(corruptDir, 'control-plane-2026-10-06.sqlite'), 'not a sqlite database');
    await assert.rejects(() => runRestoreVerification({ backupDir: corruptDir, tempRoot }), /database|SQLITE|integrity|完整性/i);
  });

  await t('missing core table is detected', async () => {
    const partialDir = path.join(dir, 'partial-backups');
    mkdirSync(partialDir, { recursive: true });
    await runBackup({
      gatewayDb,
      controlPlaneDb,
      backupDir: partialDir,
      now: new Date('2026-10-07T20:10:00Z'),
      timeZone: 'Asia/Shanghai',
    });
    const partialPath = path.join(partialDir, 'gateway-2026-10-08.sqlite');
    rmSync(partialPath, { force: true });
    const partial = new DatabaseSync(partialPath);
    partial.exec('CREATE TABLE unrelated (id INTEGER)');
    partial.close();
    await assert.rejects(() => runRestoreVerification({ backupDir: partialDir, tempRoot }), /核心表|users/);
  });
} finally {
  if (existsSync(gatewayDb)) rmSync(gatewayDb, { force: true });
  if (existsSync(`${gatewayDb}-wal`)) rmSync(`${gatewayDb}-wal`, { force: true });
  if (existsSync(`${gatewayDb}-shm`)) rmSync(`${gatewayDb}-shm`, { force: true });
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exitCode = fail === 0 ? 0 : 1;
