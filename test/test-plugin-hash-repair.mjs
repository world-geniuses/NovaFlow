import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../control-plane/src/store.mjs';
import { repairPluginHashes } from '../scripts/plugin-hash-repair.mjs';

const bytes = Buffer.from('1f8b0800c0414243', 'hex');
const legacySha = '07ad7523100b7cb84cd27ae60503cae7f7c1610a3c1365ebbcd493dfed847399';
const realSha = '19a0b16c101260a1bdd9b191c24629a38fccbd9a2ca3e576a3dec81ca77dadc5';
let pass = 0, fail = 0;
const test = async (name, work) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'fleet-plugin-hash-repair-'));
  const dbPath = path.join(dir, 'cp.db'), pluginDir = path.join(dir, 'plugins');
  const store = new Store(dbPath);
  mkdirSync(pluginDir);
  const row = store.insertPlugin({ name: 'original', version: '1.0.0', filename: 'original.tgz',
    size: bytes.length, sha256: legacySha, status: 'approved', uploader: 'member-a' });
  store.db.close();
  writeFileSync(path.join(pluginDir, legacySha), bytes);
  try { await work({ dir, dbPath, pluginDir, row }); pass++; console.log(`  ✓ ${name}`); }
  catch (e) { fail++; console.log(`  ✗ ${name}\n${e.stack}`); }
  finally { rmSync(dir, { recursive: true, force: true }); }
};

await test('默认只读核查：识别旧摘要，不改数据库或文件', async ({ dbPath, pluginDir }) => {
  const before = readFileSync(dbPath);
  const report = await repairPluginHashes({ dbPath });
  assert.equal(report.mode, 'audit');
  assert.equal(report.entries[0].status, 'repairable');
  assert.equal(report.entries[0].newSha256, realSha);
  assert.deepEqual(readFileSync(dbPath), before);
  assert.deepEqual(readdirSync(pluginDir), [legacySha]);
});

await test('停机 apply 备份数据库、先保存新路径，再更新摘要；旧文件和审批状态保留', async ({ dir, dbPath, pluginDir, row }) => {
  const report = await repairPluginHashes({ dbPath, apply: true, sourceStopped: true, backupDir: path.join(dir, 'backups') });
  assert.equal(report.summary.repaired, 1);
  const store = new Store(dbPath), snapshot = new DatabaseSync(report.backupPath, { readOnly: true });
  try {
    const after = store.getPlugin(row.id);
    assert.deepEqual({ ...after }, { ...row, sha256: realSha });
    assert.deepEqual(readFileSync(path.join(pluginDir, after.sha256)), bytes);
    assert.deepEqual(readFileSync(path.join(pluginDir, legacySha)), bytes);
    assert.equal(snapshot.prepare('SELECT sha256 FROM plugins WHERE id = ?').get(row.id).sha256, legacySha);
  } finally { store.db.close(); snapshot.close(); }
  const again = await repairPluginHashes({ dbPath, apply: true, sourceStopped: true, backupDir: path.join(dir, 'backups') });
  assert.equal(again.summary.current, 1);
  assert.equal(again.backupPath, null);
});

await test('多个记录共用旧哈希时保留原状，并列出上传者供人工核对', async ({ dir, dbPath, row }) => {
  const store = new Store(dbPath);
  const other = store.insertPlugin({ name: 'other', filename: 'other.tgz', size: bytes.length,
    sha256: legacySha, uploader: 'member-b' });
  store.db.close();
  const report = await repairPluginHashes({ dbPath, apply: true, sourceStopped: true, backupDir: path.join(dir, 'backups') });
  assert.equal(report.entries[0].status, 'needs_review');
  assert.equal(report.entries[0].reason, 'shared_legacy_hash');
  assert.deepEqual(report.entries[0].records.map((r) => [r.id, r.uploader]), [[row.id, 'member-a'], [other.id, 'member-b']]);
  assert.equal(report.backupPath, null);
  const verify = new Store(dbPath);
  try { assert.equal(verify.getPlugin(other.id).sha256, legacySha); }
  finally { verify.db.close(); }
});

await test('新路径已有相同内容可复用，不覆盖其他内容', async ({ dir, dbPath, pluginDir }) => {
  const destination = path.join(pluginDir, realSha);
  writeFileSync(destination, Buffer.from('unrelated bytes'));
  const blocked = await repairPluginHashes({ dbPath, apply: true, sourceStopped: true, backupDir: path.join(dir, 'backups') });
  assert.equal(blocked.entries[0].reason, 'destination_conflict');
  assert.equal(readFileSync(destination, 'utf8'), 'unrelated bytes');
  writeFileSync(destination, bytes);
  const repaired = await repairPluginHashes({ dbPath, apply: true, sourceStopped: true, backupDir: path.join(dir, 'backups') });
  assert.equal(repaired.summary.repaired, 1);
  assert.deepEqual(readFileSync(destination), bytes);
});

await test('缺文件、旧算法不符或大小不符均不回填', async ({ dir, dbPath, pluginDir }) => {
  const source = path.join(pluginDir, legacySha);
  rmSync(source);
  assert.equal((await repairPluginHashes({ dbPath })).entries[0].reason, 'missing_file');
  writeFileSync(source, Buffer.from('12345678'));
  assert.equal((await repairPluginHashes({ dbPath })).entries[0].reason, 'legacy_hash_mismatch');
  writeFileSync(source, Buffer.from('wrong size'));
  const report = await repairPluginHashes({ dbPath, apply: true, sourceStopped: true, backupDir: path.join(dir, 'backups') });
  assert.equal(report.entries[0].reason, 'size_mismatch');
  assert.equal(report.backupPath, null);
});

await test('数据库写入失败回滚全部记录，保留旧文件，重试可复用已复制文件', async ({ dir, dbPath, pluginDir, row }) => {
  const secondBytes = Buffer.from('1f8b0800c0444546', 'hex');
  const secondOld = createHash('sha256').update(String(secondBytes)).digest('hex');
  const store = new Store(dbPath);
  const second = store.insertPlugin({ name: 'second', filename: 'second.tgz', size: secondBytes.length,
    sha256: secondOld, uploader: 'member-b' });
  store.db.exec(`CREATE TRIGGER interrupted BEFORE UPDATE OF sha256 ON plugins WHEN OLD.id = ${second.id}
    BEGIN SELECT RAISE(ABORT, 'fixture interrupted'); END`);
  store.db.close();
  writeFileSync(path.join(pluginDir, secondOld), secondBytes);
  const options = { dbPath, apply: true, sourceStopped: true, backupDir: path.join(dir, 'backups') };
  await assert.rejects(() => repairPluginHashes(options), /fixture interrupted/);
  const verify = new Store(dbPath);
  try {
    assert.equal(verify.getPlugin(row.id).sha256, legacySha);
    assert.equal(verify.getPlugin(second.id).sha256, secondOld);
    verify.db.exec('DROP TRIGGER interrupted');
  } finally { verify.db.close(); }
  assert.deepEqual(readFileSync(path.join(pluginDir, legacySha)), bytes);
  assert.deepEqual(readFileSync(path.join(pluginDir, secondOld)), secondBytes);
  assert.equal((await repairPluginHashes(options)).summary.repaired, 2);
});

await test('CLI 默认只读，apply 缺停机声明或备份目录时拒绝；未知参数非零退出', async ({ dir, dbPath, pluginDir }) => {
  const cli = (...args) => spawnSync(process.execPath, [path.resolve(import.meta.dirname, '../scripts/plugin-hash-repair.mjs'), ...args],
    { encoding: 'utf8', env: { ...process.env, CP_DB: dbPath } });
  const audit = cli();
  assert.equal(audit.status, 0, audit.stderr);
  assert.equal(JSON.parse(audit.stdout).mode, 'audit');
  assert.equal(cli('--apply', '--backup-dir', path.join(dir, 'backups')).status, 1);
  assert.equal(cli('--apply', '--source-stopped').status, 1);
  assert.equal(cli('--unexpected').status, 1);
  assert.deepEqual(readdirSync(pluginDir), [legacySha]);
});

await test('非法路径摘要不读取库外文件，需要人工核对时 CLI 返回 2', async ({ dir, dbPath, row }) => {
  const store = new Store(dbPath);
  store.db.prepare('UPDATE plugins SET sha256 = ? WHERE id = ?').run('../outside', row.id);
  store.db.close();
  writeFileSync(path.join(dir, 'outside'), bytes);
  const result = spawnSync(process.execPath, [path.resolve(import.meta.dirname, '../scripts/plugin-hash-repair.mjs'), '--db', dbPath], { encoding: 'utf8' });
  assert.equal(result.status, 2);
  assert.equal(JSON.parse(result.stdout).entries[0].reason, 'invalid_hash');
  assert.deepEqual(readFileSync(path.join(dir, 'outside')), bytes);
});

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exitCode = fail ? 1 : 0;
