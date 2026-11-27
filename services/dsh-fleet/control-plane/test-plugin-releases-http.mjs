// 实际 Control Plane HTTP adapter：不经过 Gateway，使用真实已入网 Device 令牌。
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store, sha256 } from './src/store.mjs';

const dir = mkdtempSync(path.join(os.tmpdir(), 'fleet-plugin-release-http-'));
const dbPath = path.join(dir, 'cp.db'), rootToken = 'plugin-http-root';
const store = new Store(dbPath);
for (const [name, token] of [['member-a', 'device-a'], ['member-b', 'device-b']]) {
  const member = store.insertEmployee({ name, username: name, policyId: store.listPolicies()[0].id, roleId: store.memberRoleId() });
  store.upsertDevice(member.id, sha256(token), { label: name });
}
const reservation = http.createServer();
await new Promise((resolve) => reservation.listen(0, '127.0.0.1', resolve));
const port = reservation.address().port;
await new Promise((resolve) => reservation.close(resolve));
const base = `http://127.0.0.1:${port}`;
const cp = spawn(process.execPath, [path.join(import.meta.dirname, 'src/server.mjs')], {
  env: { ...process.env, CP_PORT: String(port), CP_HOST: '127.0.0.1', CP_DB: dbPath,
    CP_ADMIN_TOKEN: rootToken, CP_SECRET: 'plugin-http-secret', CP_BOOTSTRAP_ADMIN: 'false',
    GATEWAY_ADMIN_TOKEN: 'unused-test-gateway', GATEWAY_BASE: 'http://127.0.0.1:9' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let output = '', pass = 0, fail = 0;
cp.stdout.on('data', (data) => { output += data; }); cp.stderr.on('data', (data) => { output += data; });
const bytes = Buffer.from('1f8b0800c0414243', 'hex');
const request = async (method, suffix, token = rootToken, body) => {
  const response = await fetch(base + suffix, { method, headers: {
    ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json',
  }, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
  const value = await response.json();
  assert.equal(Object.hasOwn(value, 'status'), false, 'HTTP body 不能泄漏 module status');
  return { status: response.status, body: value };
};
const upload = (token = 'device-a', name = 'example') => request('POST', '/api/plugins', token,
  { name, filename: '../example.tgz', data: bytes.toString('base64') });
const test = async (name, work) => {
  try { await work(); pass++; console.log(`  ✓ ${name}`); }
  catch (error) { fail++; console.log(`  ✗ ${name}\n${error.stack}`); }
};

try {
  let ready = false;
  for (let i = 0; i < 100; i++) {
    try { ready = (await fetch(base + '/health')).ok; } catch {}
    if (ready) break;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  assert.ok(ready, output);
  await test('HTTP 保留未入网401、无审批权403与未知记录404的错误顺序', async () => {
    assert.equal((await request('GET', '/api/plugins', null)).status, 401);
    assert.equal((await request('POST', '/api/plugins/999/review', 'device-a', '{invalid')).status, 403);
    assert.equal((await request('POST', '/api/plugins/999/review', rootToken, '{invalid')).status, 404);
  });
  await test('真正普通成员上传201，待审可见性和审批后的二进制下载兼容', async () => {
    assert.equal((await request('GET', '/api/plugins', 'device-a')).body.canApprove, false);
    const up = await upload(); assert.equal(up.status, 201); assert.equal(up.body.plugin.version, '');
    const id = up.body.plugin.id;
    assert.equal((await request('GET', '/api/plugins', 'device-b')).body.hidden, 1);
    assert.equal((await request('GET', `/api/plugins/${id}/file`, 'device-b')).status, 403);
    assert.equal((await request('POST', `/api/plugins/${id}/review`, rootToken, { approve: true })).status, 200);
    const downloaded = await fetch(`${base}/api/plugins/${id}/file`, { headers: { authorization: 'Bearer device-b' } });
    assert.equal(downloaded.status, 200); assert.equal(downloaded.headers.get('content-type'), 'application/gzip');
    assert.equal(downloaded.headers.get('content-length'), '8');
    assert.equal(downloaded.headers.get('content-disposition'), 'attachment; filename=".._example.tgz"');
    assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), bytes);
    assert.equal((await request('DELETE', `/api/plugins/${id}`, 'device-a')).status, 403);
    assert.equal((await request('DELETE', `/api/plugins/${id}`)).body.deleted, id);
  });
  await test('HTTP 删除保留共享文件，最后删除后下载返回404', async () => {
    const a = await upload(), b = await upload('device-b');
    assert.equal(b.body.dup, true);
    const removed = await request('DELETE', `/api/plugins/${a.body.plugin.id}`, 'device-a');
    assert.deepEqual(removed.body, { ok: true, deleted: a.body.plugin.id, keptFileForOthers: true });
    const downloaded = await fetch(`${base}/api/plugins/${b.body.plugin.id}/file`, { headers: { authorization: 'Bearer device-b' } });
    assert.equal(downloaded.status, 200); assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), bytes);
    assert.equal((await request('DELETE', `/api/plugins/${b.body.plugin.id}`, 'device-b')).body.keptFileForOthers, false);
    assert.equal((await request('GET', `/api/plugins/${b.body.plugin.id}/file`)).status, 404);
  });
  await test('HTTP 返回审计失败500且上传未提交，解除故障可重试', async () => {
    store.db.exec("CREATE TRIGGER unavailable BEFORE INSERT ON audit BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END");
    try {
      const up = await upload(); assert.equal(up.status, 500); assert.match(up.body.error, /audit unavailable/);
      assert.deepEqual((await request('GET', '/api/plugins')).body.plugins, []);
    } finally { store.db.exec('DROP TRIGGER unavailable'); }
    const retry = await upload(); assert.equal(retry.status, 201); assert.equal(retry.body.dup, false);
    assert.equal((await request('DELETE', `/api/plugins/${retry.body.plugin.id}`, 'device-a')).status, 200);
  });
  await test('HTTP 缺包返回410；清理失败仍返回已删除200并留下日志', async () => {
    const up = await upload(), id = up.body.plugin.id;
    const file = path.join(dir, 'plugins', up.body.plugin.sha256); rmSync(file);
    assert.equal((await request('GET', `/api/plugins/${id}/file`, 'device-a')).status, 410);
    mkdirSync(file);
    const removed = await request('DELETE', `/api/plugins/${id}`, 'device-a');
    assert.equal(removed.status, 200); assert.equal(removed.body.deleted, id); assert.equal(existsSync(file), true);
    for (let i = 0; i < 30 && !output.includes('清理失败'); i++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.match(output, /记录已删除.*清理失败/);
  });
} finally {
  if (cp.exitCode === null) { const closed = once(cp, 'close'); cp.kill(); await closed; }
  store.db.close(); rmSync(dir, { recursive: true, force: true });
}
console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exitCode = fail ? 1 : 0;
