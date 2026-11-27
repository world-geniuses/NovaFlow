// 把最新完整备份恢复到临时目录并检查核心表；只接触 backup volume，不接触生产数据库。
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { backupDatabase, DEFAULT_BACKUP_CONFIG } from './backup.mjs';
import { DATABASES } from './database-catalog.mjs';
import { emitAlert, failureAlert } from './alerting.mjs';
import { verifyDatabase } from './sqlite-health.mjs';

function latestGeneration(backupDir) {
  const byDate = new Map();
  for (const database of DATABASES) {
    const pattern = new RegExp(`^${database.prefix}-(\\d{4}-\\d{2}-\\d{2})\\.sqlite$`);
    for (const name of readdirSync(backupDir)) {
      const match = pattern.exec(name);
      if (!match) continue;
      const entry = byDate.get(match[1]) ?? {};
      entry[database.key] = { name, date: match[1], path: path.join(backupDir, name) };
      byDate.set(match[1], entry);
    }
  }

  const date = [...byDate.keys()].sort().at(-1);
  if (!date) throw new Error('没有可用的备份代次');
  const generation = byDate.get(date);
  const missing = DATABASES.filter((database) => !generation[database.key]);
  if (missing.length) {
    throw new Error(`最新备份代次 ${date} 不完整：缺少 ${missing.map((database) => database.label).join('、')}`);
  }
  return { date, ...generation };
}

async function restoreAndCheck(sourcePath, targetPath, coreTables) {
  await backupDatabase(sourcePath, targetPath);
  return verifyDatabase(targetPath, coreTables);
}

export async function runRestoreVerification({
  backupDir = process.env.BACKUP_DIR ?? DEFAULT_BACKUP_CONFIG.backupDir,
  tempRoot = os.tmpdir(),
} = {}) {
  if (!backupDir) throw new Error('缺少 BACKUP_DIR');
  mkdirSync(tempRoot, { recursive: true });
  const workDir = mkdtempSync(path.join(tempRoot, 'dsh-fleet-restore-'));
  try {
    const generation = latestGeneration(backupDir);
    const verified = {};
    for (const database of DATABASES) {
      const source = generation[database.key];
      verified[database.key] = {
        date: source.date,
        source: source.path,
        tables: await restoreAndCheck(
          source.path,
          path.join(workDir, `${database.prefix}.sqlite`),
          database.coreTables,
        ),
      };
    }
    return { date: generation.date, ...verified };
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

export const formatRestoreResult = (result) =>
  `[restore-verify] ${result.date} gateway=${result.gateway.tables.length} control-plane=${result.controlPlane.tables.length}`;
export const formatRestoreError = (error) => `[restore-verify] 失败：${String(error?.stack ?? error)}`;

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = await runRestoreVerification({
      backupDir: process.env.BACKUP_DIR ?? DEFAULT_BACKUP_CONFIG.backupDir,
    });
    console.log(formatRestoreResult(result));
  } catch (e) {
    console.error(formatRestoreError(e));
    await emitAlert(failureAlert('restore-verification.failed', 'SQLite 恢复验证失败', 'cli', e));
    process.exitCode = 1;
  }
}
