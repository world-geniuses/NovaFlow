import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store, sha256 } from './src/store.mjs';
import { JoinKeyLifecycle } from './src/join-key-lifecycle.mjs';

const root = { kind: 'root', label: 'root' };
let pass = 0, fail = 0, serial = 0;
const test = async (name, work) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'fleet-key-lifecycle-'));
  const dbPath = path.join(dir, 'cp.db');
  let store = new Store(dbPath);
  const gateway = {
    tokens: new Set(), calls: [], unavailable: false,
    async listTokens() { return []; },
    async deleteToken(id) {
      this.calls.push(id);
      if (this.unavailable) throw new Error('Gateway unavailable');
      if (!this.tokens.delete(id)) throw Object.assign(new Error('token missing'), { status: 404, body: { error: { code: 'token_not_found' } } });
    },
  };
  let life = new JoinKeyLifecycle(store, gateway);
  const fleet = {
    get store() { return store; }, get life() { return life; }, gateway,
    member(roleId = store.memberRoleId()) {
      return store.insertEmployee({ name: 'Member', username: `member-${++serial}`, policyId: store.listPolicies()[0].id, roleId, gatewayUserId: 100 });
    },
    device(member, key, tokenId) {
      const token = `device-${++serial}`;
      const d = store.upsertDevice(member.id, sha256(token), { label: token, joinKeyId: key.id });
      if (tokenId != null) { store.setDeviceToken(d.id, { gatewayTokenId: tokenId, gatewayTokenName: token }); gateway.tokens.add(tokenId); }
      return { ...d, token };
    },
    restart() { store.db.close(); store = new Store(dbPath); life = new JoinKeyLifecycle(store, gateway); },
  };
  try { await work(fleet); pass++; console.log(`  ✓ ${name}`); }
  catch (e) { fail++; console.log(`  ✗ ${name}\n${e.stack}`); }
  finally { store.db.close(); rmSync(dir, { recursive: true, force: true }); }
};

await test('单 Member 单密钥，停用的密钥也占据同一个名额', async ({ life, store, member }) => {
  const m = member();
  const { key } = await life.issue(root, { employeeId: m.id });
  assert.equal((await life.issue(root, { employeeId: m.id })).status, 409);
  await life.deactivate(root, key.id);
  assert.equal((await life.issue(root, { employeeId: m.id })).status, 409);
  assert.equal(store.listJoinKeys().filter((k) => k.employee_id === m.id).length, 1);
  assert.throws(() => store.createJoinKey('', m.id), /UNIQUE/);
});

await test('停用撤销全部 Device，共享 Gateway token 只删一次；恢复不会恢复旧 Device', async (f) => {
  const m = f.member(), { key } = await f.life.issue(root, { employeeId: m.id });
  const a = f.device(m, key, 1), b = f.device(m, key, 1);
  const out = await f.life.deactivate(root, key.id);
  assert.equal(out.revokedDevices, 2);
  assert.deepEqual(f.gateway.calls, [1]);
  assert.ok(f.store.deviceByToken(a.token).revoked_at);
  assert.ok(f.store.deviceByToken(b.token).revoked_at);
  assert.equal(f.store.getEmployee(m.id).status, 'active');
  assert.equal((await f.life.enroll(key.key, () => assert.fail('不得 provision'))).status, 403);
  assert.equal((await f.life.reactivate(root, key.id)).key.key, key.key);
  assert.ok(f.store.deviceByToken(a.token).revoked_at);
  assert.equal(f.gateway.tokens.size, 0);
});

await test('删除只在 Gateway 完成后移除 Join Key；未完成时禁止恢复、换发和 Enroll', async (f) => {
  const m = f.member(), { key } = await f.life.issue(root, { employeeId: m.id });
  f.device(m, key, 2); f.gateway.unavailable = true;
  const out = await f.life.delete(root, key.id);
  assert.equal(out.status, 202); assert.equal(out.pending, true);
  assert.ok(f.store.getJoinKey(key.id).revoked_at);
  assert.equal(f.store.getEmployee(m.id).status, 'suspended');
  assert.equal(f.store.listJoinKeys()[0].pending_action, 'delete');
  assert.equal((await f.life.reactivate(root, key.id)).status, 409);
  assert.equal((await f.life.issue(root, { employeeId: m.id, replaceKeyId: key.id })).status, 409);
  assert.equal((await f.life.issue(root, { employeeId: m.id })).status, 409);
  assert.equal((await f.life.enroll(key.key, () => assert.fail())).status, 403);
  f.gateway.unavailable = false;
  await f.life.retryPending();
  assert.equal(f.store.getJoinKey(key.id), null);
  assert.equal(f.gateway.tokens.size, 0);
  assert.equal(f.store.listAudit().filter((a) => a.action === 'gateway-key.delete').length, 1);
});

await test('部分完成的 Gateway 进度在重启后恢复，已完成项不重复发送', async (f) => {
  const m = f.member(), { key } = await f.life.issue(root, { employeeId: m.id });
  f.device(m, key, 3); f.device(m, key, 4);
  const remove = f.gateway.deleteToken.bind(f.gateway);
  let blocked = true;
  f.gateway.deleteToken = async (id) => { if (id === 4 && blocked) throw new Error('interrupted'); return remove(id); };
  assert.equal((await f.life.delete(root, key.id)).pending, true);
  assert.deepEqual(f.gateway.calls, [3]);
  f.restart(); blocked = false;
  await f.life.retryPending();
  assert.deepEqual(f.gateway.calls, [3, 4]);
  assert.equal(f.store.getJoinKey(key.id), null);
});

await test('删除成功但响应丢失，重试遇到明确 token_not_found 后可完成', async (f) => {
  const m = f.member(), { key } = await f.life.issue(root, { employeeId: m.id });
  f.device(m, key, 5);
  const remove = f.gateway.deleteToken.bind(f.gateway);
  let lost = true;
  f.gateway.deleteToken = async (id) => { await remove(id); if (lost) { lost = false; throw new Error('response lost'); } };
  assert.equal((await f.life.delete(root, key.id)).pending, true);
  await f.life.retryPending();
  assert.equal(f.store.getJoinKey(key.id), null);
  assert.deepEqual(f.gateway.calls, [5, 5]);
});

await test('普通 404 不冒充 token 已删除', async (f) => {
  const m = f.member(), { key } = await f.life.issue(root, { employeeId: m.id });
  f.device(m, key, 6);
  f.gateway.deleteToken = async () => { throw Object.assign(new Error('proxy 404'), { status: 404, body: 'not found' }); };
  assert.equal((await f.life.delete(root, key.id)).pending, true);
  assert.ok(f.store.getJoinKey(key.id));
});

await test('重建原子替换密钥，删除旧 Gateway token 后新 Enroll 才能恢复 Member', async (f) => {
  const m = f.member(), { key } = await f.life.issue(root, { employeeId: m.id });
  f.device(m, key, 7);
  const replaced = await f.life.issue(root, { employeeId: m.id, replaceKeyId: key.id });
  assert.notEqual(replaced.key.key, key.key);
  assert.equal(f.store.getJoinKey(key.id), null);
  assert.equal(f.store.getEmployee(m.id).status, 'suspended');
  assert.equal(f.store.listJoinKeys().filter((k) => k.employee_id === m.id).length, 1);
  assert.equal((await f.life.enroll(key.key, () => assert.fail())).status, 403);
  await f.life.enroll(replaced.key.key, async (employee, next) => ({ deviceId: f.device(employee, next, 8).id }));
  assert.equal(f.store.getEmployee(m.id).status, 'active');
  assert.deepEqual([...f.gateway.tokens], [8]);
});

await test('补查响应丢失后没有 Device 关联的团队 token，只删本 Member 的团队凭据', async (f) => {
  const m = f.member(), { key } = await f.life.issue(root, { employeeId: m.id });
  f.gateway.tokens.add(13); f.gateway.tokens.add(14); f.gateway.tokens.add(15);
  f.gateway.listTokens = async () => [
    { id: 13, name: `dsh-fleet:${m.username}:orphan` },
    { id: 14, name: `dsh-fleet:${m.username}-other` },
    { id: 15, name: 'manually-issued' },
  ];
  await f.life.delete(root, key.id);
  assert.deepEqual(f.gateway.calls, [13]);
  assert.deepEqual([...f.gateway.tokens], [14, 15]);
});

await test('Guard 拒绝不产生任何 Gateway 或本地副作用', async (f) => {
  const m = f.member(f.store.adminRoleId()), { key } = await f.life.issue(root, { employeeId: m.id });
  f.device(m, key, 9);
  assert.equal((await f.life.delete(root, key.id)).status, 400);
  const self = { kind: 'employee', label: m.username, employee: m };
  assert.match((await f.life.deactivate(self, key.id)).error, /自己/);
  assert.deepEqual(f.gateway.calls, []);
  assert.equal(f.store.getJoinKey(key.id).revoked_at, null);
});

await test('没有有效 Join Key 的管理员不计入最后一个管理员守卫，清单与守卫口径一致', async (f) => {
  const m = f.member(f.store.adminRoleId()), { key } = await f.life.issue(root, { employeeId: m.id });
  const unreachable = f.member(f.store.adminRoleId());
  assert.equal(f.store.adminCount(), 1);
  assert.equal((await f.life.deactivate(root, key.id)).status, 400);
  const rows = f.store.listEmployees();
  assert.equal(rows.find((e) => e.id === m.id).has_active_join_key, 1);
  assert.equal(rows.find((e) => e.id === unreachable.id).has_active_join_key, 0);
});

await test('本地状态与待处理审计在同一事务，审计写失败则全部回滚', async (f) => {
  const m = f.member(), { key } = await f.life.issue(root, { employeeId: m.id });
  const d = f.device(m, key, 10);
  f.store.db.exec(`CREATE TRIGGER reject_audit BEFORE INSERT ON audit
    WHEN NEW.action = 'gateway-key.deactivate.pending' BEGIN SELECT RAISE(ABORT, 'audit failure'); END;`);
  await assert.rejects(f.life.deactivate(root, key.id), /audit failure/);
  assert.equal(f.store.getJoinKey(key.id).revoked_at, null);
  assert.equal(f.store.deviceByToken(d.token).revoked_at, null);
  assert.deepEqual(f.gateway.calls, []);
  f.store.db.exec('DROP TRIGGER reject_audit');
  await f.life.retryPending();
  assert.deepEqual(f.gateway.calls, []);
});

await test('最终审计失败不丢进度，重试只完成本地事务', async (f) => {
  const m = f.member(), { key } = await f.life.issue(root, { employeeId: m.id });
  f.device(m, key, 11);
  f.store.db.exec(`CREATE TRIGGER reject_completion BEFORE INSERT ON audit
    WHEN NEW.action = 'gateway-key.delete' BEGIN SELECT RAISE(ABORT, 'final audit failure'); END;`);
  await assert.rejects(f.life.delete(root, key.id), /final audit failure/);
  assert.ok(f.store.getJoinKey(key.id).revoked_at);
  f.store.db.exec('DROP TRIGGER reject_completion');
  await f.life.retryPending();
  assert.equal(f.store.getJoinKey(key.id), null);
  assert.deepEqual(f.gateway.calls, [11]);
});

await test('已开始的 Enroll 与删除串行，删除会收回它后来创建的 Gateway token', async (f) => {
  const m = f.member(), { key } = await f.life.issue(root, { employeeId: m.id });
  let entered, release;
  const started = new Promise((r) => { entered = r; });
  const waiting = new Promise((r) => { release = r; });
  const joining = f.life.enroll(key.key, async (employee, accepted) => {
    entered(); await waiting;
    return { deviceId: f.device(employee, accepted, 12).id };
  });
  await started;
  const deleting = f.life.delete(root, key.id);
  release(); await joining; await deleting;
  assert.deepEqual(f.gateway.calls, [12]);
  assert.equal(f.gateway.tokens.size, 0);
  assert.equal(f.store.getJoinKey(key.id), null);
});

await test('历史停用只吊销了本地、Gateway token 还在时，恢复会先收掉旧凭据', async (f) => {
  const m = f.member(), { key } = await f.life.issue(root, { employeeId: m.id });
  f.device(m, key, 41);
  // 模拟旧版本「停用」：本地 Device 已吊销、Join Key 已停用，Gateway token 却没有被删。
  f.store.revokeDevicesOf(m.id);
  f.store.deactivateJoinKey(key.id);
  assert.deepEqual([...f.gateway.tokens], [41]);
  const out = await f.life.reactivate(root, key.id);
  assert.equal(out.ok, true);
  assert.equal(f.store.getJoinKey(key.id).revoked_at, null);
  assert.equal(f.gateway.tokens.size, 0);
  assert.ok(f.gateway.calls.includes(41));
});

await test('删除期间迟到的 Gateway token 会被完成前的核对收掉，之后才报完成', async (f) => {
  const m = f.member(), { key } = await f.life.issue(root, { employeeId: m.id });
  f.device(m, key, 51);
  let listings = 0, lateArrived = false;
  f.gateway.listTokens = async () => {
    listings += 1;
    if (listings === 1) return [];                 // 第一次快照：迟到的建 token 请求还没落地
    if (!lateArrived) { lateArrived = true; f.gateway.tokens.add(52); }   // 第二次核对：它才出现
    return [{ id: 52, name: `dsh-fleet:${m.username}:late` }];
  };
  const out = await f.life.delete(root, key.id);
  assert.equal(out.pending, undefined);
  assert.equal(f.store.getJoinKey(key.id), null);
  assert.equal(f.gateway.tokens.size, 0);
  assert.deepEqual(f.gateway.calls, [51, 52]);
  assert.ok(listings >= 2);
});

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exitCode = fail ? 1 : 0;
