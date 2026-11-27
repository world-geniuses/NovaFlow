// 历史插件摘要：默认只读核查，停机后复制到真实摘要路径，再事务更新记录；保留旧文件。
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { closeSync, constants, copyFileSync, existsSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { backupDatabase } from './backup.mjs';

const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
// 仅用于验证旧记录；新内容寻址不可使用这个算法。
const legacyDigest = (bytes) => digest(String(bytes));

function readPackage(file) {
  try {
    if (!lstatSync(file).isFile()) return { reason: 'not_regular_file' };
    return { bytes: readFileSync(file) };
  } catch (e) {
    if (e.code === 'ENOENT') return { reason: 'missing_file' };
    throw e;
  }
}

function inspect(db, pluginDir) {
  const groups = new Map();
  for (const row of db.prepare('SELECT id, name, filename, size, sha256, uploader FROM plugins ORDER BY id').all()) {
    if (!groups.has(row.sha256)) groups.set(row.sha256, []);
    groups.get(row.sha256).push(row);
  }
  return [...groups].map(([sha256, records]) => {
    const entry = { sha256, records, status: 'needs_review' };
    if (!/^[a-f0-9]{64}$/.test(sha256)) return { ...entry, reason: 'invalid_hash' };
    const source = readPackage(path.join(pluginDir, sha256));
    if (source.reason) return { ...entry, reason: source.reason };
    const newSha256 = digest(source.bytes);
    if (records.some((r) => r.size !== source.bytes.length)) return { ...entry, newSha256, reason: 'size_mismatch' };
    if (newSha256 === sha256) return { ...entry, newSha256, status: 'current' };
    if (legacyDigest(source.bytes) !== sha256) return { ...entry, newSha256, reason: 'legacy_hash_mismatch' };
    // 相同旧摘要可能是重复上传，也可能是碰撞；现存文件不能证明每条记录的原始内容。
    if (records.length > 1) return { ...entry, newSha256, reason: 'shared_legacy_hash' };
    const destination = readPackage(path.join(pluginDir, newSha256));
    if (destination.reason && destination.reason !== 'missing_file') return { ...entry, newSha256, reason: 'destination_not_regular_file' };
    if (destination.bytes && !destination.bytes.equals(source.bytes)) return { ...entry, newSha256, reason: 'destination_conflict' };
    return { ...entry, newSha256, status: 'repairable' };
  });
}

export async function repairPluginHashes({ dbPath, apply = false, sourceStopped = false, backupDir } = {}) {
  if (!dbPath) throw new Error('需要 --db 或 CP_DB，拒绝猜测生产数据库路径');
  if (apply && (!sourceStopped || !backupDir)) throw new Error('--apply 需要 --source-stopped 和 --backup-dir');
  dbPath = path.resolve(dbPath);
  if (!lstatSync(dbPath).isFile()) throw new Error('数据库必须是普通文件');
  const pluginDir = path.join(path.dirname(dbPath), 'plugins');
  if (existsSync(pluginDir) && !lstatSync(pluginDir).isDirectory()) throw new Error('plugins 必须是普通目录');
  const db = new DatabaseSync(dbPath, { readOnly: !apply });
  let transaction = false;
  try {
    if (apply) { db.exec('BEGIN IMMEDIATE'); transaction = true; }
    const entries = inspect(db, pluginDir);
    let backupPath = null;
    const candidates = entries.filter((e) => e.status === 'repairable');
    if (apply && candidates.length) {
      mkdirSync(backupDir, { recursive: true, mode: 0o700 });
      const backupRoot = mkdtempSync(path.join(path.resolve(backupDir), 'plugin-hashes-'));
      backupPath = await backupDatabase(dbPath, path.join(backupRoot, 'control-plane.sqlite'));
      const update = db.prepare('UPDATE plugins SET sha256 = ? WHERE id = ? AND sha256 = ?');
      for (const entry of candidates) {
        const source = path.join(pluginDir, entry.sha256), destination = path.join(pluginDir, entry.newSha256);
        const bytes = readPackage(source).bytes;
        if (!bytes || digest(bytes) !== entry.newSha256 || legacyDigest(bytes) !== entry.sha256) {
          throw new Error(`源文件已变化，未提交数据库修改：Plugin Release ${entry.records[0].id}`);
        }
        try { copyFileSync(source, destination, constants.COPYFILE_EXCL); }
        catch (e) { if (e.code !== 'EEXIST') throw e; }
        const copied = readPackage(destination).bytes;
        if (!copied || !copied.equals(bytes)) throw new Error(`目标内容校验失败：Plugin Release ${entry.records[0].id}`);
        const fd = openSync(destination, 'r+');
        try { fsyncSync(fd); } finally { closeSync(fd); }
        // POSIX 上持久化新目录项；Windows 不支持按此方式打开目录。
        if (process.platform !== 'win32') {
          const directory = openSync(pluginDir, 'r');
          try { fsyncSync(directory); } finally { closeSync(directory); }
        }
        const result = update.run(entry.newSha256, entry.records[0].id, entry.sha256);
        if (result.changes !== 1) throw new Error('记录已变化，未提交数据库修改');
        entry.status = 'repaired';
      }
    }
    if (transaction) { db.exec('COMMIT'); transaction = false; }
    return { mode: apply ? 'apply' : 'audit', dbPath, backupPath, entries,
      summary: Object.fromEntries(['current', 'repairable', 'repaired', 'needs_review'].map((status) =>
        [status, entries.filter((e) => e.status === status).length])) };
  } catch (e) {
    if (transaction) db.exec('ROLLBACK');
    throw e;
  } finally { db.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({ options: {
      db: { type: 'string' }, apply: { type: 'boolean', default: false },
      'source-stopped': { type: 'boolean', default: false }, 'backup-dir': { type: 'string' }, help: { type: 'boolean' },
    } });
    if (values.help) console.log('node scripts/plugin-hash-repair.mjs --db <CP_DB> [--apply --source-stopped --backup-dir <dir>]\n默认只读核查；apply 前须停 Control Plane。旧文件保留；共享旧摘要等不确定记录需人工核对。');
    else {
      const result = await repairPluginHashes({ dbPath: values.db ?? process.env.CP_DB,
        apply: values.apply, sourceStopped: values['source-stopped'], backupDir: values['backup-dir'] });
      console.log(JSON.stringify(result, null, 2));
      if (result.summary.needs_review) process.exitCode = 2;
    }
  } catch (e) { console.error(`[plugin-hash-repair] ${e.message}`); process.exitCode = 1; }
}
