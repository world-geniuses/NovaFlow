// 与 HTTP caller 使用同一个 module interface，带真实临时 SQLite 和包目录。
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from './src/store.mjs';
import { PluginReleases } from './src/plugin-releases.mjs';

const rootActor = { kind: 'root', label: 'root', perms: null };
const member = { kind: 'employee', label: 'member-a', employee: { id: 1, username: 'member-a' }, perms: [] };
const outsider = { kind: 'employee', label: 'member-b', employee: { id: 2, username: 'member-b' }, perms: [] };
const bytes = Buffer.from('1f8b0800c0414243', 'hex');
const metadata = { name: 'example', filename: 'example.tgz' };
let pass = 0, fail = 0;
const test = async (name, work) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'fleet-plugin-releases-'));
  const store = new Store(path.join(dir, 'cp.db'));
  const packageDir = path.join(dir, 'plugins'), warnings = [];
  const releases = new PluginReleases(store, { directory: packageDir, warn: (message) => warnings.push(message) });
  try { await work({ releases, store, packageDir, warnings }); pass++; console.log(`  ✓ ${name}`); }
  catch (error) { fail++; console.log(`  ✗ ${name}\n${error.stack}`); }
  finally { store.db.close(); rmSync(dir, { recursive: true, force: true }); }
};

await test('成员可列出插件库，无身份被拒，root 可审批', async ({ releases }) => {
  assert.deepEqual(await releases.list(member), { ok: true, plugins: [], hidden: 0, me: 'member-a', canApprove: false, maxBytes: 33554432 });
  assert.equal((await releases.list(rootActor)).canApprove, true);
  assert.equal((await releases.list(null)).status, 401);
});

await test('真正普通 Member 可上传无版本待审包，只有上传者和审批者可见', async ({ releases, store }) => {
  const uploaded = await releases.upload(member, metadata, bytes);
  assert.equal(uploaded.status, 201); assert.equal(uploaded.plugin.status, 'pending');
  assert.equal(uploaded.plugin.version, ''); assert.equal(uploaded.plugin.uploader, 'member-a');
  assert.equal(uploaded.plugin.sha256, '19a0b16c101260a1bdd9b191c24629a38fccbd9a2ca3e576a3dec81ca77dadc5');
  assert.equal(uploaded.dup, false);
  assert.equal((await releases.list(member)).plugins[0].id, uploaded.plugin.id);
  assert.equal((await releases.list(rootActor)).plugins[0].id, uploaded.plugin.id);
  assert.equal((await releases.list(outsider)).plugins.length, 0);
  assert.equal((await releases.list(outsider)).hidden, 1);
  assert.equal(store.listAudit()[0].action, 'plugin.upload');
});

await test('上传成功审计失败时，不留下可见记录；解除故障后可重试', async ({ releases, store }) => {
  store.db.exec("CREATE TRIGGER audit_unavailable BEFORE INSERT ON audit BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END");
  await assert.rejects(releases.upload(member, metadata, bytes), /audit unavailable/);
  assert.deepEqual((await releases.list(rootActor)).plugins, []);
  assert.deepEqual(store.listAudit(), []);
  store.db.exec('DROP TRIGGER audit_unavailable');
  const retry = await releases.upload(member, metadata, bytes);
  assert.equal(retry.status, 201); assert.equal(retry.dup, false);
  assert.equal((await releases.list(member)).plugins.length, 1);
});

await test('审批由权限决定：原上传者无审批权，root 可反复通过或驳回无版本包', async ({ releases, store }) => {
  const { plugin } = await releases.upload(member, metadata, bytes);
  let read = false;
  const denied = await releases.review(member, plugin.id, () => { read = true; throw new Error('不得读取'); });
  assert.equal(denied.status, 403); assert.equal(read, false);
  assert.equal(store.listAudit()[0].action, 'deny');
  assert.equal((await releases.review(rootActor, 999, () => { read = true; })).status, 404);
  assert.equal(read, false);
  const approved = await releases.review(rootActor, plugin.id, { approve: true, note: 'ok' });
  assert.equal(approved.plugin.status, 'approved'); assert.equal(approved.plugin.version, '');
  assert.equal((await releases.list(outsider)).plugins[0].id, plugin.id);
  const rejected = await releases.review(rootActor, plugin.id, { approve: false, note: 'withdraw approval' });
  assert.equal(rejected.plugin.status, 'rejected'); assert.equal(rejected.plugin.reviewNote, 'withdraw approval');
  assert.equal((await releases.list(outsider)).plugins.length, 0);
  assert.equal((await releases.list(member)).plugins[0].status, 'rejected');
});

await test('下载保留原始字节：待审包仅授权者可取，通过后全团队可取', async ({ releases }) => {
  const { plugin } = await releases.upload(member, metadata, bytes);
  assert.equal((await releases.download(outsider, plugin.id)).status, 403);
  assert.equal((await releases.download(rootActor, 999)).status, 404);
  const got = await releases.download(member, plugin.id);
  assert.equal(got.ok, true); assert.deepEqual(got.bytes, bytes);
  assert.equal(got.filename, 'example.tgz'); assert.equal(got.contentType, 'application/gzip');
  assert.equal((await releases.list(member)).plugins[0].downloads, 1);
  await releases.review(rootActor, plugin.id, { approve: true });
  assert.deepEqual((await releases.download(outsider, plugin.id)).bytes, bytes);
  assert.equal((await releases.list(member)).plugins[0].downloads, 2);
});

await test('删除遵守归属和审批权限；共享包保留到最后一条记录删除', async ({ releases, packageDir }) => {
  const a = (await releases.upload(member, metadata, bytes)).plugin;
  const b = (await releases.upload(outsider, metadata, bytes)).plugin;
  assert.equal((await releases.remove(outsider, a.id)).status, 403);
  await releases.review(rootActor, a.id, { approve: true });
  assert.equal((await releases.remove(member, a.id)).status, 403);
  const removed = await releases.remove(rootActor, a.id);
  assert.deepEqual(removed, { ok: true, deleted: a.id, keptFileForOthers: true });
  assert.equal((await releases.download(rootActor, a.id)).status, 404);
  assert.deepEqual((await releases.download(outsider, b.id)).bytes, bytes);
  assert.deepEqual(await releases.remove(outsider, b.id), { ok: true, deleted: b.id, keptFileForOthers: false });
  assert.equal(existsSync(path.join(packageDir, a.sha256)), false);
});

await test('已有共享包被破坏时重复上传不得认证为成功，也不覆盖已有内容', async ({ releases, packageDir }) => {
  const { plugin } = await releases.upload(member, metadata, bytes);
  const file = path.join(packageDir, plugin.sha256);
  writeFileSync(file, 'broken package');
  await assert.rejects(releases.upload(outsider, metadata, bytes), /内容|校验/);
  assert.equal((await releases.list(rootActor)).plugins.length, 1);
  assert.equal(readFileSync(file, 'utf8'), 'broken package');
  writeFileSync(file, bytes);
  const retry = await releases.upload(outsider, metadata, bytes);
  assert.equal(retry.dup, true);
  assert.deepEqual((await releases.download(outsider, retry.plugin.id)).bytes, bytes);
});

await test('文件保存失败不留下记录与成功审计，解决故障后可重试', async ({ releases, packageDir, store }) => {
  writeFileSync(packageDir, 'not a directory');
  await assert.rejects(releases.upload(member, metadata, bytes));
  assert.deepEqual((await releases.list(rootActor)).plugins, []); assert.deepEqual(store.listAudit(), []);
  rmSync(packageDir);
  assert.equal((await releases.upload(member, metadata, bytes)).status, 201);
});

await test('上传记录写入失败允许无引用完整包残留，重试只使用一份文件', async ({ releases, packageDir, store }) => {
  store.db.exec("CREATE TRIGGER insert_unavailable BEFORE INSERT ON plugins BEGIN SELECT RAISE(ABORT, 'insert unavailable'); END");
  await assert.rejects(releases.upload(member, metadata, bytes), /insert unavailable/);
  assert.deepEqual((await releases.list(rootActor)).plugins, []); assert.deepEqual(store.listAudit(), []);
  const files = readdirSync(packageDir); assert.equal(files.length, 1);
  assert.deepEqual(readFileSync(path.join(packageDir, files[0])), bytes);
  store.db.exec('DROP TRIGGER insert_unavailable');
  const retry = await releases.upload(member, metadata, bytes);
  assert.equal(retry.dup, false); assert.deepEqual(readdirSync(packageDir), files);
  assert.deepEqual((await releases.download(member, retry.plugin.id)).bytes, bytes);
});

await test('审批成功审计失败回滚审批状态，旧包仍对其他成员不可见', async ({ releases, store }) => {
  const { plugin } = await releases.upload(member, metadata, bytes);
  store.db.exec("CREATE TRIGGER audit_unavailable BEFORE INSERT ON audit BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END");
  await assert.rejects(releases.review(rootActor, plugin.id, { approve: true }), /audit unavailable/);
  assert.equal((await releases.list(member)).plugins[0].status, 'pending');
  assert.equal((await releases.list(outsider)).plugins.length, 0);
  assert.deepEqual(store.listAudit().map((row) => row.action), ['plugin.upload']);
});

await test('删除成功审计失败回滚记录并保留包，可解除故障后再删除', async ({ releases, store }) => {
  const { plugin } = await releases.upload(member, metadata, bytes);
  store.db.exec("CREATE TRIGGER audit_unavailable BEFORE INSERT ON audit BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END");
  await assert.rejects(releases.remove(member, plugin.id), /audit unavailable/);
  assert.deepEqual((await releases.download(member, plugin.id)).bytes, bytes);
  assert.deepEqual(store.listAudit().map((row) => row.action), ['plugin.upload']);
  store.db.exec('DROP TRIGGER audit_unavailable');
  assert.equal((await releases.remove(member, plugin.id)).ok, true);
});

await test('记录已删除后的清理失败如实返回成功，保留残留并记录日志', async ({ releases, packageDir, warnings, store }) => {
  const { plugin } = await releases.upload(member, metadata, bytes);
  const file = path.join(packageDir, plugin.sha256); rmSync(file); mkdirSync(file);
  const deleted = await releases.remove(member, plugin.id);
  assert.deepEqual(deleted, { ok: true, deleted: plugin.id, keptFileForOthers: false });
  assert.deepEqual((await releases.list(rootActor)).plugins, []);
  assert.equal(existsSync(file), true); assert.equal(warnings.length, 1);
  assert.match(warnings[0], /记录已删除.*清理失败/);
  assert.equal(store.listAudit()[0].action, 'plugin.delete');
});

await test('校验拒绝空包、非法扩展名、错误魔数和超过32MB的包，不新增记录', async ({ releases }) => {
  for (const [meta, content, status] of [
    [{ filename: 'a.tgz' }, bytes, 400], [{ name: 'a', filename: 'a.tar' }, bytes, 400],
    [metadata, Buffer.alloc(0), 400], [metadata, Buffer.from('invalid'), 400],
    [metadata, Buffer.alloc(33554433), 413],
  ]) assert.equal((await releases.upload(member, meta, content)).status, status);
  assert.deepEqual((await releases.list(rootActor)).plugins, []);
});

await test('原始字节不同的包各自下载自己的内容，同内容重复上传只保存一份', async ({ releases, packageDir }) => {
  const otherBytes = Buffer.from('1f8b0800c1414243', 'hex');
  const a = await releases.upload(member, metadata, bytes);
  const b = await releases.upload(member, metadata, otherBytes);
  const again = await releases.upload(member, metadata, bytes);
  assert.equal(b.plugin.sha256, '23036eafd3958024c466446e433538ef17665abad5f764ae3a67350749ab6542');
  assert.equal(again.dup, true); assert.notEqual(a.plugin.id, again.plugin.id);
  assert.equal(readdirSync(packageDir).length, 2);
  assert.deepEqual((await releases.download(member, a.plugin.id)).bytes, bytes);
  assert.deepEqual((await releases.download(member, b.plugin.id)).bytes, otherBytes);
});

await test('历史包仍按已有摘要路径下载，缺文件返回410且不增加下载计数', async ({ releases, packageDir, store }) => {
  const legacy = store.insertPlugin({ ...metadata, size: bytes.length,
    sha256: '07ad7523100b7cb84cd27ae60503cae7f7c1610a3c1365ebbcd493dfed847399',
    status: 'approved', uploader: 'root' });
  mkdirSync(packageDir); const file = path.join(packageDir, legacy.sha256); writeFileSync(file, bytes);
  assert.deepEqual((await releases.download(outsider, legacy.id)).bytes, bytes);
  rmSync(file);
  assert.equal((await releases.download(outsider, legacy.id)).status, 410);
  assert.equal((await releases.list(rootActor)).plugins[0].downloads, 1);
});

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exitCode = fail ? 1 : 0;
