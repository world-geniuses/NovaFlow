// 账户制入网：NovaFlow access token → 控制面成员/设备凭据，不再使用 Join Key。
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGateway } from '../gateway/src/server.mjs';

const dir = mkdtempSync(path.join(os.tmpdir(), 'fleet-account-join-'));
const gw = createGateway({ dbPath: path.join(dir, 'gw.db'), adminToken: 'account-gateway', log: () => {} });
const gwAddr = await gw.listen(0, '127.0.0.1');
const gwBase = `http://127.0.0.1:${gwAddr.port}`;

const users = {
  'owner-token': {
    user_id: 101, username: 'owner', display_name: 'Owner', email: 'owner@example.com',
    team: { id: 1, name: 'Acme', role: 'owner', status: 'active', expires_at: 1_900_000_000 },
  },
  'member-token': {
    user_id: 102, username: 'member', display_name: 'Member', email: 'member@example.com',
    team: { id: 1, name: 'Acme', role: 'member', status: 'active', expires_at: 1_900_000_000 },
  },
  'other-team-token': {
    user_id: 103, username: 'outsider', display_name: 'Outsider', email: 'out@example.com',
    team: { id: 2, name: 'Other', role: 'owner', status: 'active', expires_at: 1_900_000_000 },
  },
};
const account = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://account');
  if (req.method === 'POST' && url.pathname === '/internal/introspect') {
    if (req.headers['x-internal-token'] !== 'account-internal') {
      res.writeHead(403); res.end('{}'); return;
    }
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const token = JSON.parse(body || '{}').token;
      const user = users[token];
      if (!user) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'invalid_token' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, ...user }));
    });
    return;
  }
  if (req.method === 'GET' && url.pathname === '/admin/api/users') {
    const query = String(url.searchParams.get('q') ?? '');
    const user = Object.values(users).find((item) => item.username === query);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ users: user ? [{ id: user.user_id, username: user.username }] : [] }));
    return;
  }
  if (req.method === 'GET' && url.pathname === '/admin/api/device-tokens') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ tokens: [] }));
    return;
  }
  if (req.method === 'POST' && url.pathname === '/admin/api/device-tokens') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ token: { id: 1, name: 'mock-device', model_limits: [], model_limits_enabled: false } }));
    return;
  }
  if (req.method === 'GET' && url.pathname === '/admin/api/device-tokens/1/key') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ key: 'nf_dt_mock_device' }));
    return;
  }
  if (req.method === 'POST' && url.pathname === '/admin/api/device-tokens/1/revoke') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  res.writeHead(404); res.end();
});
const accountAddr = await new Promise((resolve) => {
  account.listen(0, '127.0.0.1', () => resolve(account.address()));
});
const accountBase = `http://127.0.0.1:${accountAddr.port}`;

const reservation = http.createServer();
await new Promise((resolve) => reservation.listen(0, '127.0.0.1', resolve));
const cpPort = reservation.address().port;
await new Promise((resolve) => reservation.close(resolve));
const cpBase = `http://127.0.0.1:${cpPort}`;

let log = '';
const cp = spawn(process.execPath, [path.join(import.meta.dirname, 'src/server.mjs')], {
  env: {
    ...process.env,
    CP_DB: path.join(dir, 'cp.db'), CP_HOST: '127.0.0.1', CP_PORT: String(cpPort),
    CP_ADMIN_TOKEN: 'account-root', CP_SECRET: 'account-secret', CP_PUBLIC_BASE: cpBase,
    CP_BOOTSTRAP_ADMIN: 'false',
    GATEWAY_ADMIN_TOKEN: 'account-gateway', GATEWAY_BASE: gwBase, GATEWAY_PUBLIC_BASE: gwBase,
    NOVAFLOW_ACCOUNT_BASE: accountBase, NOVAFLOW_INTERNAL_TOKEN: 'account-internal', NOVAFLOW_TEAM_ID: '1',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
cp.stdout.on('data', (chunk) => { log += chunk; });
cp.stderr.on('data', (chunk) => { log += chunk; });

const request = async (url, body, token) => {
  const response = await fetch(url, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json().catch(() => ({})) };
};
const join = (accountToken, extra = {}) => request(`${cpBase}/api/agent/join`, { accountToken, deviceLabel: 'account-device', ...extra });
const admin = (suffix) => request(`${cpBase}/api/admin${suffix}`, undefined, 'account-root');

let pass = 0, fail = 0;
const test = async (name, work) => {
  try { await work(); pass += 1; console.log(`  ✓ ${name}`); }
  catch (error) { fail += 1; console.log(`  ✗ ${name}\n${error.stack}`); }
};

try {
  let ready = false;
  for (let i = 0; i < 100; i++) {
    try { ready = (await fetch(`${cpBase}/health`)).ok; } catch { /* retry */ }
    if (ready) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(ready, log);

  let ownerDevice;
  await test('团队 owner 用账号令牌入网，自动建立管理员成员并签发设备凭据', async () => {
    const out = await join('owner-token', { deviceUid: '11111111-1111-4111-8111-111111111111', deviceSecret: 'a'.repeat(64) });
    assert.equal(out.status, 200, JSON.stringify(out.body));
    assert.equal(out.body.ok, true);
    assert.equal(out.body.employee.username, 'owner');
    assert.equal(typeof out.body.deviceToken, 'string');
    assert.equal(typeof out.body.gateway.apiKey, 'string');
    ownerDevice = out.body.deviceToken;
    const employees = (await admin('/employees')).body.employees;
    const employee = employees.find((row) => row.username === 'owner');
    assert.equal(employee.novaflow_user_id, 101);
    const roles = (await admin('/roles')).body.roles;
    assert.equal(roles.find((role) => role.id === employee.role_id)?.is_admin, 1);
  });

  await test('同一团队普通成员入网得到成员权限，而不是管理员', async () => {
    const out = await join('member-token');
    assert.equal(out.status, 200, JSON.stringify(out.body));
    assert.equal(out.body.employee.username, 'member');
    const employees = (await admin('/employees')).body.employees;
    const employee = employees.find((row) => row.username === 'member');
    assert.equal(employee.novaflow_user_id, 102);
    const roles = (await admin('/roles')).body.roles;
    assert.equal(roles.find((role) => role.id === employee.role_id)?.is_admin, 0);
  });

  await test('设备令牌可立即读取团队配置', async () => {
    const config = await request(`${cpBase}/api/agent/config`, undefined, ownerDevice);
    assert.equal(config.status, 200, JSON.stringify(config.body));
    assert.equal(config.body.ok, true);
  });

  await test('其他团队账号被拒绝，无效账号令牌被拒绝', async () => {
    assert.equal((await join('other-team-token')).status, 403);
    assert.equal((await join('missing-token')).status, 401);
  });

  await test('同一安装身份重新入网复用同一 Device', async () => {
    const first = await join('owner-token', { deviceUid: '22222222-2222-4222-8222-222222222222', deviceSecret: 'b'.repeat(64) });
    const second = await join('owner-token', { deviceUid: '22222222-2222-4222-8222-222222222222', deviceSecret: 'b'.repeat(64) });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(second.status, 200, JSON.stringify(second.body));
    assert.equal(first.body.deviceId, second.body.deviceId);
    assert.notEqual(first.body.deviceToken, second.body.deviceToken);
  });
} finally {
  cp.kill('SIGTERM');
  await new Promise((resolve) => account.close(resolve));
  await gw.close();
  rmSync(dir, { recursive: true, force: true });
}

console.log(`结果：${pass} 通过${fail ? ` / ${fail} 失败` : ''}`);
process.exit(fail ? 1 : 0);
