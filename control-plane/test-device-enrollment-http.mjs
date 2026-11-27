// 实际 Gateway / Control Plane / CLI / 插件路由，覆盖更换 Member 和解绑后接续安装身份。
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import os from 'node:os';
import path from 'node:path';
import { createGateway } from '../gateway/src/server.mjs';

const dir = mkdtempSync(path.join(os.tmpdir(), 'fleet-device-http-'));
const home = path.join(dir, 'installation');
const dshHome = path.join(dir, 'dsh-home');
mkdirSync(home);
const configPath = path.join(home, 'config.json');
const gw = createGateway({ dbPath: path.join(dir, 'gw.db'), adminToken: 'device-http-gateway', log: () => {} });
const addr = await gw.listen(0, '127.0.0.1');
const gwBase = `http://127.0.0.1:${addr.port}`;
const reservation = http.createServer();
await new Promise((r) => reservation.listen(0, '127.0.0.1', r));
const port = reservation.address().port;
await new Promise((r) => reservation.close(r));
const cpBase = `http://127.0.0.1:${port}`;
let cpLog = '', pass = 0, fail = 0;
const effects = [];
const cpProc = spawn(process.execPath, [path.join(import.meta.dirname, 'src/server.mjs')], { env: { ...process.env,
  CP_DB: path.join(dir, 'cp.db'), CP_HOST: '127.0.0.1', CP_PORT: String(port), CP_ADMIN_TOKEN: 'device-http-root',
  CP_SECRET: 'device-http-secret', CP_PUBLIC_BASE: cpBase, CP_BOOTSTRAP_ADMIN: 'false',
  GATEWAY_ADMIN_TOKEN: 'device-http-gateway', GATEWAY_BASE: gwBase, GATEWAY_PUBLIC_BASE: gwBase },
  stdio: ['ignore', 'pipe', 'pipe'] });
cpProc.stdout.on('data', (b) => { cpLog += b; }); cpProc.stderr.on('data', (b) => { cpLog += b; });
const request = async (url, body, token = 'device-http-root') => {
  const r = await fetch(url, { method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};
const admin = (suffix, body) => request(cpBase + '/api/admin' + suffix, body);
const join = (key, body = {}) => request(cpBase + '/api/agent/join', { token: key.token, deviceLabel: 'same-host', ...body });
const test = async (name, work) => { try { await work(); pass++; console.log(`  ✓ ${name}`); } catch (e) { fail++; console.log(`  ✗ ${name}\n${e.stack}`); } };
const cli = async (...args) => {
  const child = spawn(process.execPath, [path.join(import.meta.dirname, '../agent-plugin/src/cli.mjs'), ...args], {
    env: { ...process.env, DSH_FLEET_HOME: home, DSH_HOME: dshHome }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = ''; child.stdout.on('data', (b) => { output += b; }); child.stderr.on('data', (b) => { output += b; });
  const [code] = await once(child, 'close'); assert.equal(code, 0, output);
  return existsSync(configPath) ? JSON.parse(readFileSync(configPath, 'utf8')) : null;
};

try {
  let ready = false;
  for (let i = 0; i < 100; i++) {
    try { ready = (await fetch(cpBase + '/health')).ok; } catch {}
    if (ready) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(ready, cpLog);
  const a = (await admin('/employees', { name: 'A', username: 'device-a', quotaUsd: 2 })).body.employee;
  const b = (await admin('/employees', { name: 'B', username: 'device-b', quotaUsd: 1 })).body.employee;
  const keyA = (await admin('/join/keys', { employeeId: a.id })).body.key;
  const keyB = (await admin('/join/keys', { employeeId: b.id })).body.key;
  let original, current;

  await test('CLI 接续已有设备行；同名的另外两份安装获得独立设备和网关令牌', async () => {
    original = (await join(keyA)).body;
    writeFileSync(configPath, JSON.stringify({ controlPlane: cpBase, ...original }));
    current = await cli('enroll', '--key', keyA.token, '--label', 'same-host');
    assert.ok(current.configVersion); assert.equal(current.appliedVersion, undefined);
    assert.ok(current.policy.config); assert.equal(current.auth.employee, a.username);
    assert.equal(current.deviceId, original.deviceId);
    assert.notEqual(current.gateway.apiKey, original.gateway.apiKey);
    const others = await Promise.all([0, 1].map(() => join(keyA, { deviceUid: randomUUID(), deviceSecret: randomBytes(32).toString('hex') })));
    assert.ok(others.every((r) => r.status === 200));
    assert.equal(new Set([current.gateway.tokenId, ...others.map((r) => r.body.gateway.tokenId)]).size, 3);
    assert.equal((await admin(`/employees/${a.id}`)).body.devices.length, 3);
  });

  await test('CLI 换 Member 后仍只有三台设备，两种旧令牌失效；历史上报和网关账单仍归原 Member', async () => {
    const old = current;
    const reported = await request(cpBase + '/api/agent/report', { sessionId: 'member-a-before', clientUsedQuota: 7 }, old.deviceToken);
    assert.equal(reported.status, 200);
    // 固定历史计量记录；更换 Device 后按 Gateway 的 user_id 查询不会搬走这条。
    gw.store.insertLog({ userId: a.gateway_user_id, username: a.username, tokenId: old.gateway.tokenId,
      modelName: 'historical-model', quota: 123 });
    current = await cli('enroll', '--key', keyB.token, '--label', 'new-host', '--profile', 'other');
    assert.equal(current.deviceId, old.deviceId);
    assert.equal((await request(cpBase + '/api/agent/config', undefined, old.deviceToken)).status, 401);
    assert.equal((await request(gwBase + '/v1/models', undefined, old.gateway.apiKey)).status, 401);
    assert.equal((await request(cpBase + '/api/agent/config', undefined, current.deviceToken)).body.auth.employee, b.username);
    assert.equal((await request(gwBase + '/v1/models', undefined, current.gateway.apiKey)).status, 200);
    const devicesA = (await admin(`/employees/${a.id}`)).body.devices, devicesB = (await admin(`/employees/${b.id}`)).body.devices;
    assert.equal(devicesA.length, 2); assert.equal(devicesB.length, 1);
    assert.ok(devicesB.every((d) => !('identity_secret_hash' in d)));
    assert.equal((await admin('/reports')).body.reports.find((r) => r.session_id === 'member-a-before').employee_id, a.id);
    assert.ok((await admin(`/usage?username=${a.username}`)).body.rows.some((r) => r.quota === 123));
    assert.ok(!(await admin(`/usage?username=${b.username}`)).body.rows.some((r) => r.quota === 123));
  });

  await test('插件解绑后重新 Enroll，再由 CLI 解绑重新接入，沿用同一安装身份和设备 ID', async () => {
    process.env.DSH_FLEET_HOME = home;
    const { apply } = await import('../agent-plugin/src/dsh-plugin.mjs');
    const routes = new Map(), keys = new Map();
    const profileDir = path.join(dshHome, 'profiles', 'http-profile'); mkdirSync(profileDir, { recursive: true });
    const ctx = {
      get(key) { return key === 'profileContext' ? { name: 'http-profile', dir: profileDir, patchPath: path.join(profileDir, 'cordis.patch.yml') } : null; },
      effect(fn) { const dispose = fn(); if (dispose) effects.push(dispose); }, inject(_names, fn) { fn(ctx); },
      webServer: { register(route) { routes.set(route.path, route.handler); return () => routes.delete(route.path); } },
      credentials: { async set(name, key) { keys.set(name, key); }, async unset(name) { keys.delete(name); } },
    };
    const invoke = (route, body) => new Promise((resolve, reject) => {
      const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
      const res = { writeHead() {}, end(text) { resolve(JSON.parse(text)); } };
      Promise.resolve(routes.get(route)(req, res)).catch(reject);
    });
    apply(ctx);
    assert.equal((await invoke('/api/dsh-fleet/unbind')).ok, true);
    assert.equal(existsSync(configPath), false);
    assert.equal(existsSync(path.join(home, 'device-identity.json')), true);
    const joined = await invoke('/api/dsh-fleet/join', { key: keyA.token });
    assert.equal(joined.ok, true, JSON.stringify(joined));
    assert.equal(joined.applied, true);
    assert.ok(existsSync(path.join(profileDir, '.dsh-fleet-provider.json')));
    assert.equal(JSON.parse(readFileSync(configPath, 'utf8')).deviceId, original.deviceId);
    for (const dispose of effects.splice(0).reverse()) dispose();
    // CLI 和插件即使选择不同 profile，也共用同一安装身份。
    await cli('unenroll', '--profile', 'http-profile');
    assert.equal(existsSync(configPath), false);
    assert.equal(existsSync(path.join(profileDir, '.dsh-fleet-provider.json')), false);
    assert.doesNotMatch(readFileSync(path.join(profileDir, 'cordis.patch.yml'), 'utf8'), /dshfleet:/);
    current = await cli('enroll', '--key', keyB.token);
    assert.equal(current.deviceId, original.deviceId);
    assert.equal((await admin(`/employees/${a.id}`)).body.devices.length + (await admin(`/employees/${b.id}`)).body.devices.length, 3);
    assert.equal((await admin('/reports')).body.reports[0].employee_id, a.id);
  });
} catch (e) { fail++; console.log(e.stack); }
finally {
  for (const dispose of effects.reverse()) dispose();
  if (cpProc.exitCode === null && cpProc.signalCode === null) { const closed = once(cpProc, 'close'); cpProc.kill(); await closed; }
  await gw.close(); gw.store.db.close(); rmSync(dir, { recursive: true, force: true });
}
console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exitCode = fail ? 1 : 0;
