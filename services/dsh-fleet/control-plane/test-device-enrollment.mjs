import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store, sha256 } from './src/store.mjs';
import { JoinKeyLifecycle } from './src/join-key-lifecycle.mjs';
import { DeviceEnrollment } from './src/device-enrollment.mjs';

let pass = 0, fail = 0;
const root = { kind: 'root', label: 'root' };
const identity = () => ({ deviceUid: randomUUID(), deviceSecret: randomBytes(32).toString('hex'), deviceLabel: 'same-host' });
const test = async (name, work) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'fleet-device-enroll-'));
  let store = new Store(path.join(dir, 'cp.db'));
  const gateway = {
    tokens: new Set(), blocked: false, next: 0,
    async listTokens() { return []; },
    async deleteToken(id) {
      if (this.blocked) throw new Error('Gateway unavailable');
      if (!this.tokens.delete(id)) throw Object.assign(new Error('missing'), { status: 404, body: { error: { code: 'token_not_found' } } });
    },
  };
  let life = new JoinKeyLifecycle(store, gateway), enrollment = new DeviceEnrollment(store, gateway, life);
  const fixture = {
    get store() { return store; }, get life() { return life; }, gateway,
    async member(username) {
      const member = store.insertEmployee({ name: username, username, policyId: store.listPolicies()[0].id,
        roleId: store.memberRoleId(), gatewayUserId: ++gateway.next });
      const { key } = await life.issue(root, { employeeId: member.id });
      return { ...member, key };
    },
    provision(member, device, deviceToken) {
      const tokenId = ++gateway.next; gateway.tokens.add(tokenId);
      store.setDeviceToken(device.id, { gatewayTokenId: tokenId, gatewayTokenName: `dsh-fleet:${member.username}:device:${device.id}` });
      return { deviceId: device.id, deviceToken, tokenId };
    },
    join(member, body, provision = fixture.provision) { return enrollment.enroll(member.key.key, body, provision); },
    restart() {
      store.db.close(); store = new Store(path.join(dir, 'cp.db'));
      life = new JoinKeyLifecycle(store, gateway); enrollment = new DeviceEnrollment(store, gateway, life);
    },
  };
  try { await work(fixture); pass++; console.log(`  ✓ ${name}`); }
  catch (e) { fail++; console.log(`  ✗ ${name}\n${e.stack}`); }
  finally { store.db.close(); rmSync(dir, { recursive: true, force: true }); }
};

await test('三台设备中一台换 Member、profile 和标签，再换回来始终只有三行；历史用量留在原 Member', async (f) => {
  const a = await f.member('a'), b = await f.member('b'), uid = identity();
  const first = await f.join(a, uid);
  await f.join(a, identity()); await f.join(a, identity());
  f.store.insertReport({ employeeId: a.id, deviceId: first.deviceId, sessionId: 'before', clientUsedQuota: 3 });
  const second = await f.join(b, { ...uid, profile: 'other', deviceLabel: 'renamed' });
  assert.equal(second.deviceId, first.deviceId);
  assert.equal(f.store.deviceByToken(first.deviceToken), null);
  assert.equal(f.gateway.tokens.has(first.tokenId), false);
  assert.equal(f.store.deviceByToken(second.deviceToken).employee_id, b.id);
  assert.equal(f.store.listDevices(a.id).length, 2); assert.equal(f.store.listDevices(b.id).length, 1);
  f.store.insertReport({ employeeId: b.id, deviceId: second.deviceId, sessionId: 'after', clientUsedQuota: 4 });
  const third = await f.join(a, uid);
  assert.equal(third.deviceId, first.deviceId);
  assert.equal(f.store.db.prepare('SELECT COUNT(*) AS n FROM devices').get().n, 3);
  assert.deepEqual(f.store.listReports().map((r) => [r.employee_id, r.device_id]), [[b.id, first.deviceId], [a.id, first.deviceId]]);
  assert.equal(f.store.listDevices(a.id)[0].identity_secret_hash, undefined);
});

await test('同一 Member 重新 Enroll 轮换两种令牌、保留 id 和 created_at；重启后仍识别身份', async (f) => {
  const a = await f.member('a'), uid = identity(), first = await f.join(a, uid);
  const createdAt = f.store.deviceByUid(uid.deviceUid).created_at;
  f.restart();
  const second = await f.join(a, uid);
  assert.equal(second.deviceId, first.deviceId); assert.notEqual(second.deviceToken, first.deviceToken);
  assert.equal(f.gateway.tokens.has(first.tokenId), false);
  assert.equal(f.store.deviceByUid(uid.deviceUid).created_at, createdAt);
});

await test('不能凭公开 deviceUid 或主机名接管设备；错误身份与不完整参数没有副作用', async (f) => {
  const a = await f.member('a'), b = await f.member('b'), uid = identity(), first = await f.join(a, uid);
  assert.equal((await f.join(b, { ...uid, deviceSecret: 'f'.repeat(64) })).status, 403);
  assert.equal((await f.join(b, { deviceUid: uid.deviceUid })).status, 400);
  assert.equal((await f.join(b, { deviceUid: null, deviceSecret: null })).status, 400);
  assert.equal(f.store.deviceByToken(first.deviceToken).employee_id, a.id);
  assert.ok(f.gateway.tokens.has(first.tokenId));
  assert.notEqual((await f.join(b, identity())).deviceId, first.deviceId);
});

await test('Gateway 吊销失败不迁移；旧控制面令牌失效，重启后可安全重试同一 id', async (f) => {
  const a = await f.member('a'), b = await f.member('b'), uid = identity(), first = await f.join(a, uid);
  f.gateway.blocked = true;
  await assert.rejects(f.join(b, uid), /Gateway unavailable/);
  assert.equal(f.store.deviceByUid(uid.deviceUid).employee_id, a.id);
  assert.ok(f.store.deviceByToken(first.deviceToken).revoked_at);
  assert.ok(f.gateway.tokens.has(first.tokenId));
  f.restart(); f.gateway.blocked = false;
  const second = await f.join(b, uid);
  assert.equal(second.deviceId, first.deviceId); assert.equal(f.gateway.tokens.has(first.tokenId), false);
});

await test('旧客户端行可凭原设备令牌认领，包括吊销后的重新 Enroll；再次认领须有安装证明', async (f) => {
  const a = await f.member('a'), b = await f.member('b'), first = await f.join(a, {}), uid = identity();
  f.store.revokeDevice(first.deviceId);
  const second = await f.join(b, { ...uid, previousDeviceToken: first.deviceToken });
  assert.equal(second.deviceId, first.deviceId);
  assert.equal(f.store.deviceByUid(uid.deviceUid).employee_id, b.id);
  assert.equal((await f.join(a, { ...identity(), previousDeviceToken: second.deviceToken })).status, 403);
});

await test('停用新 Join Key 不允许迁移；旧 Member 待完成吊销期间拒绝迁移，完成后允许', async (f) => {
  const a = await f.member('a'), b = await f.member('b'), uid = identity(), first = await f.join(a, uid);
  await f.life.deactivate(root, b.key.id);
  assert.equal((await f.join(b, uid)).status, 403);
  assert.equal(f.store.deviceByToken(first.deviceToken).revoked_at, null);
  await f.life.reactivate(root, b.key.id);
  f.gateway.blocked = true; await f.life.deactivate(root, a.key.id);
  assert.equal((await f.join(b, uid)).status, 409);
  f.gateway.blocked = false; await f.life.retryPending();
  assert.equal((await f.join(b, uid)).deviceId, first.deviceId);
});

await test('同一安装并发 Enroll 串行，最终一行一枚有效令牌；两台设备交叉换 Member 不死锁', async (f) => {
  const a = await f.member('a'), b = await f.member('b'), uid = identity(), other = identity();
  const [first, second] = await Promise.all([f.join(a, uid), f.join(b, uid)]);
  assert.equal(first.deviceId, second.deviceId); assert.equal(f.gateway.tokens.has(first.tokenId), false);
  const third = await f.join(a, other);
  const moved = await Promise.all([f.join(a, uid), f.join(b, other)]);
  assert.deepEqual(moved.map((r) => r.deviceId), [first.deviceId, third.deviceId]);
  assert.equal(f.store.db.prepare('SELECT COUNT(*) AS n FROM devices').get().n, 2);
});

await test('Device 迁移与旧 Member 密钥吊销共享锁；吊销旧成员不会删掉新成员凭据', async (f) => {
  const a = await f.member('a'), b = await f.member('b'), uid = identity(), first = await f.join(a, uid);
  let entered, release;
  const ready = new Promise((r) => { entered = r; }), wait = new Promise((r) => { release = r; });
  const deleting = f.gateway.deleteToken.bind(f.gateway);
  f.gateway.deleteToken = async (id) => { if (id === first.tokenId) { entered(); await wait; } return deleting(id); };
  const moving = f.join(b, uid); await ready;
  const revoking = f.life.deactivate(root, a.key.id); release();
  const [moved] = await Promise.all([moving, revoking]);
  assert.equal(moved.deviceId, first.deviceId); assert.ok(f.gateway.tokens.has(moved.tokenId));
  assert.equal(f.store.deviceByToken(moved.deviceToken).revoked_at, null);
});

await test('旧 schema 追加身份列，不改变已有设备和历史上报，也不按同名设备合并', async (f) => {
  const a = await f.member('a'), first = await f.join(a, {}); await f.join(a, {});
  f.store.insertReport({ employeeId: a.id, deviceId: first.deviceId, sessionId: 'legacy' });
  f.store.db.exec('DROP INDEX idx_devices_uid; ALTER TABLE devices DROP COLUMN device_uid; ALTER TABLE devices DROP COLUMN identity_secret_hash');
  f.restart();
  assert.equal(f.store.listDevices(a.id).length, 2); assert.equal(f.store.listReports()[0].employee_id, a.id);
  const adopted = await f.join(a, { ...identity(), previousDeviceToken: first.deviceToken });
  assert.equal(adopted.deviceId, first.deviceId); assert.equal(f.store.listDevices(a.id).length, 2);
});

await test('首次 Enroll 在 Gateway 建凭据后失败，重启重试仍保留原行且收回未交付的 token', async (f) => {
  const a = await f.member('a'), uid = identity();
  let failed;
  await assert.rejects(f.join(a, uid, (...args) => {
    failed = f.provision(...args); throw new Error('response unavailable');
  }), /response unavailable/);
  f.restart();
  const next = await f.join(a, uid);
  assert.equal(next.deviceId, failed.deviceId);
  assert.equal(f.gateway.tokens.has(failed.tokenId), false);
  assert.equal(f.store.listDevices(a.id).length, 1);
});

await test('接续旧版本共享 token 时一并吊销引用行；新身份不再共享凭据', async (f) => {
  const a = await f.member('a'), first = await f.join(a, {}), second = await f.join(a, {});
  f.gateway.tokens.delete(second.tokenId);
  f.store.setDeviceToken(second.deviceId, { gatewayTokenId: first.tokenId, gatewayTokenName: 'shared' });
  const joined = await f.join(a, { ...identity(), previousDeviceToken: first.deviceToken });
  assert.equal(joined.deviceId, first.deviceId);
  assert.ok(f.store.deviceByToken(second.deviceToken).revoked_at);
  assert.equal(f.gateway.tokens.has(first.tokenId), false);
  assert.ok(f.gateway.tokens.has(joined.tokenId));
});

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exitCode = fail ? 1 : 0;
