// 实际 Gateway + 可故障 HTTP adapter + Control Plane 子进程，验证重启后的自动恢复。
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { createGateway } from '../gateway/src/server.mjs';

const dir = mkdtempSync(path.join(os.tmpdir(), 'fleet-key-recovery-'));
const gw = createGateway({ dbPath: path.join(dir, 'gw.db'), adminToken: 'recovery-gateway', log: () => {} });
const addr = await gw.listen(0);
const gatewayBase = `http://127.0.0.1:${addr.port}`;
let blocked = false, cpProc, cpLog = '', pass = 0, fail = 0;
const proxy = http.createServer(async (req, res) => {
  try {
    if (blocked && req.method === 'DELETE' && req.url.startsWith('/api/tokens/')) {
      res.writeHead(503, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { code: 'unavailable' } })); return;
    }
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const response = await fetch(gatewayBase + req.url, { method: req.method,
      headers: { authorization: req.headers.authorization ?? '', 'content-type': 'application/json' },
      body: body.length ? body : undefined });
    res.writeHead(response.status, { 'content-type': response.headers.get('content-type') ?? 'application/json' });
    res.end(Buffer.from(await response.arrayBuffer()));
  } catch { res.writeHead(502); res.end(); }
});
await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
const proxyBase = `http://127.0.0.1:${proxy.address().port}`;
const reservation = http.createServer();
await new Promise((r) => reservation.listen(0, '127.0.0.1', r));
const port = reservation.address().port;
await new Promise((r) => reservation.close(r));
const cpBase = `http://127.0.0.1:${port}`;
const waitUntil = async (check) => {
  for (let i = 0; i < 100; i++) { if (await check()) return; await new Promise((r) => setTimeout(r, 100)); }
  throw new Error('Control Plane timed out: ' + cpLog.slice(-500));
};
const start = async () => {
  cpProc = spawn(process.execPath, [path.join(import.meta.dirname, 'src/server.mjs')], { env: { ...process.env,
    CP_DB: path.join(dir, 'cp.db'), CP_HOST: '127.0.0.1', CP_PORT: String(port), CP_ADMIN_TOKEN: 'recovery-root',
    CP_SECRET: 'recovery-secret', CP_PUBLIC_BASE: cpBase, CP_ADMIN_INITIAL_USD: '0', GATEWAY_ADMIN_TOKEN: 'recovery-gateway',
    GATEWAY_BASE: proxyBase, GATEWAY_PUBLIC_BASE: gatewayBase }, stdio: ['ignore', 'pipe', 'pipe'] });
  cpProc.stdout.on('data', (b) => { cpLog += b; }); cpProc.stderr.on('data', (b) => { cpLog += b; });
  await waitUntil(async () => { try { return (await fetch(cpBase + '/health')).ok; } catch { return false; } });
};
const stop = async () => { if (cpProc && cpProc.exitCode === null && cpProc.signalCode === null) { const closed = once(cpProc, 'close'); cpProc.kill(); await closed; } };
const request = async (url, body, method = body === undefined ? 'GET' : 'POST', token = 'recovery-root') => {
  const r = await fetch(url, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};
const admin = (suffix, body, method) => request(cpBase + '/api/admin' + suffix, body, method);
const test = async (name, work) => { try { await work(); pass++; console.log(`  ✓ ${name}`); } catch (e) { fail++; console.log(`  ✗ ${name}\n${e.stack}`); } };

try {
  await start();
  const member = (await admin('/employees', { username: 'recover', name: 'Recovery' })).body.employee;
  const key = (await admin('/join/keys', { employeeId: member.id })).body.key;
  const first = (await request(cpBase + '/api/agent/join', { token: key.token, deviceLabel: 'same' })).body;
  const second = (await request(cpBase + '/api/agent/join', { token: key.token, deviceLabel: 'same' })).body;
  assert.equal(first.gateway.tokenId, second.gateway.tokenId, '夹具：相同 label 共享 token');
  const orphan = gw.store.createToken({ userId: member.gateway_user_id, name: 'dsh-fleet:recover:response-lost' });
  blocked = true;
  await test('Gateway 故障返回 202 与 pending，旧 Device 已失效但不报完成', async () => {
    const out = await admin(`/join/keys/${key.id}`, undefined, 'DELETE');
    assert.equal(out.status, 202); assert.equal(out.body.pending, true); assert.equal(out.body.revokedDevices, 2);
    assert.match(out.body.message, /Gateway 吊销未完成/);
    assert.equal((await request(cpBase + '/api/agent/config', undefined, 'GET', first.deviceToken)).status, 401);
    assert.equal((await request(cpBase + '/api/agent/join', { token: key.token })).status, 403);
    assert.equal((await request(gatewayBase + '/v1/models', undefined, 'GET', first.gateway.apiKey)).status, 200);
  });
  await test('pending 可读取，恢复与换发都被服务端阻止', async () => {
    const row = (await admin('/join/keys')).body.keys.find((k) => k.id === key.id);
    assert.equal(row.pending_action, 'delete');
    assert.equal((await admin(`/join/keys/${key.id}/reactivate`, {})).status, 409);
    assert.equal((await admin(`/join/keys/${key.id}/reissue`, {})).status, 409);
    assert.equal((await admin('/join/keys', { employeeId: member.id })).status, 409);
  });
  await stop(); await start();
  await test('重启仍保持 pending；Gateway 恢复后定时重试自动完成', async () => {
    assert.equal((await admin('/join/keys')).body.keys.find((k) => k.id === key.id)?.pending_action, 'delete');
    blocked = false;
    await waitUntil(async () => !(await admin('/join/keys')).body.keys.some((k) => k.id === key.id));
    assert.equal((await request(gatewayBase + '/v1/models', undefined, 'GET', first.gateway.apiKey)).status, 401);
    assert.equal((await request(gatewayBase + '/v1/models', undefined, 'GET', orphan.key)).status, 401);
  });
  await test('吊销完成后可签发新串；重新 Enroll 获得新 Gateway 凭据与 active Member', async () => {
    const next = await admin('/join/keys', { employeeId: member.id });
    assert.equal(next.status, 200); assert.notEqual(next.body.key.token, key.token);
    const joined = await request(cpBase + '/api/agent/join', { token: next.body.key.token, deviceLabel: 'same' });
    assert.equal(joined.status, 200); assert.notEqual(joined.body.gateway.apiKey, first.gateway.apiKey);
    assert.equal((await admin(`/employees/${member.id}`)).body.employee.status, 'active');
  });
  await test('没人认领的同名 token 不会被复用，重新 Enroll 拿到新凭据', async () => {
    const m = (await admin('/employees', { username: 'orphan', name: 'Orphan' })).body.employee;
    const k = (await admin('/join/keys', { employeeId: m.id })).body.key;
    const ghost = gw.store.createToken({ userId: m.gateway_user_id, name: 'dsh-fleet:orphan:ghost' });
    const joined = await request(cpBase + '/api/agent/join', { token: k.token, deviceLabel: 'ghost' });
    assert.equal(joined.status, 200);
    assert.notEqual(joined.body.gateway.tokenId, ghost.id);
    assert.notEqual(joined.body.gateway.apiKey, ghost.key);
    assert.equal(gw.store.getTokenByKey(ghost.key), null, '孤儿 token 应被收掉');
    assert.equal((await request(gatewayBase + '/v1/models', undefined, 'GET', joined.body.gateway.apiKey)).status, 200);
  });
} catch (e) { fail++; console.log(e.stack); }
finally { await stop(); await new Promise((r) => proxy.close(r)); await gw.close(); gw.store.db.close(); rmSync(dir, { recursive: true, force: true }); }
console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exitCode = fail ? 1 : 0;
