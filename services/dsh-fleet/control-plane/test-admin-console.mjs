import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store, sha256 } from './src/store.mjs';
import { createGateway } from '../gateway/src/server.mjs';
import { createAdminConsole } from './src/admin-console.mjs';
import { GatewayClient } from './src/gateway-client.mjs';
const PASSWORD = 'console-test-password';

const dir = mkdtempSync(path.join(os.tmpdir(), 'fleet-console-'));
const store = new Store(path.join(dir, 'cp.db'));
const policyId = store.listPolicies()[0].id;
const admin = store.insertEmployee({ name: 'Console Admin', username: 'console-admin', policyId, roleId: store.adminRoleId() });
const reader = store.insertEmployee({ name: 'Reader', username: 'reader', policyId, roleId: store.listRoles().find((r) => r.name === '只读').id });
const member = store.insertEmployee({ name: 'Member', username: 'member', policyId, roleId: store.memberRoleId() });
const key = store.createJoinKey('admin', admin.id), readerKey = store.createJoinKey('reader', reader.id), memberKey = store.createJoinKey('member', member.id);
store.upsertDevice(admin.id, sha256('console-device'), { label: 'existing-device' });
const gateway = createGateway({ dbPath: path.join(dir, 'gw.db'), adminToken: 'console-gateway', log: () => {} });
const gwAddr = await gateway.listen(0);
for (const employee of [admin, reader, member]) {
  const user = gateway.store.createUser({ username: employee.username, password: PASSWORD });
  store.db.prepare('UPDATE employees SET gateway_user_id=? WHERE id=?').run(user.id, employee.id);
  employee.gateway_user_id = user.id;
}
const client = new GatewayClient({ baseUrl: `http://127.0.0.1:${gwAddr.port}`, adminToken: 'console-gateway' });
const reservation = http.createServer();
await new Promise((r) => reservation.listen(0, '127.0.0.1', r));
const port = reservation.address().port;
await new Promise((r) => reservation.close(r));
const base = `http://127.0.0.1:${port}`;
const updateCalls = [], updateSocket = path.join(dir, 'update.sock');
const updateService = http.createServer(async (req,res) => {
  let raw=''; for await (const chunk of req) raw+=chunk;
  updateCalls.push({path:req.url,auth:req.headers.authorization,body:raw && JSON.parse(raw)});
  res.writeHead(200,{'content-type':'application/json'}); res.end(JSON.stringify({ok:true,update:{enabled:true,phase:'idle',available:false}}));
});
await new Promise(r=>updateService.listen(updateSocket,r));
const cp = spawn(process.execPath, [path.join(import.meta.dirname, 'src/server.mjs')], { env: { ...process.env,
  CP_DB: path.join(dir, 'cp.db'), CP_PORT: String(port), CP_HOST: '127.0.0.1', CP_ADMIN_TOKEN: 'console-root',
  CP_UPDATE_SOCKET: updateSocket, CP_SECRET: 'console-test-secret', CP_PUBLIC_BASE: base, CP_BOOTSTRAP_ADMIN: 'false',
  GATEWAY_BASE: `http://127.0.0.1:${gwAddr.port}`, GATEWAY_ADMIN_TOKEN: 'console-gateway' }, stdio: ['ignore', 'pipe', 'pipe'] });
let logs = '', pass = 0, fail = 0;
cp.stdout.on('data', (chunk) => { logs += chunk; }); cp.stderr.on('data', (chunk) => { logs += chunk; });
const request = async (suffix, { method = 'GET', body, cookie, csrf, origin = base, token } = {}) => {
  const response = await fetch(base + suffix, { method, headers: { origin, ...(cookie ? { cookie } : {}),
    ...(csrf ? { 'x-fleet-csrf': csrf } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}),
    ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, body: method === 'GET' || body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json(), headers: response.headers };
};
const login = async (username = admin.username, password = PASSWORD) => {
  const result = await request('/admin/session', { method: 'POST', body: { username, password } });
  return { ...result, cookie: result.headers.get('set-cookie')?.split(';')[0], csrf: result.body.csrf };
};
const test = async (name, work) => { try { await work(); pass++; console.log(`  ✓ ${name}`); } catch (error) { fail++; console.log(`  ✗ ${name}\n${error.stack}`); } };
try {
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(base + '/health')).ok) break; } catch {}
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.equal((await fetch(base + '/health')).status, 200, logs);
  await test('console serves only whitelisted assets, CSP and root redirect', async () => {
    const root = await fetch(base + '/', { redirect: 'manual' }); assert.equal(root.headers.get('location'), '/admin/');
    for (const asset of ['', 'app.js', 'style.css', 'assets/satoshi-400.woff2']) {
      const response = await fetch(base + '/admin/' + asset);
      assert.equal(response.status, 200); assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
      assert.match(response.headers.get('content-security-policy'), /frame-ancestors 'none'/);
      if (asset === '') { const html = await response.text(); assert.match(html, /登录网关管理/); assert.doesNotMatch(html, /console-root|console-gateway/); }
    }
    assert.equal((await fetch(base + '/admin/assets/satoshi-400.woff2', { method: 'HEAD' })).status, 200);
    assert.equal((await fetch(base + '/admin/server.mjs')).status, 404);
  });
  await test('password login rejects invalid credentials, ordinary members, Join Keys and cross-origin requests', async () => {
    for (const [username,password] of [[admin.username,'console-root'],[admin.username,key.key],[member.username,PASSWORD],['unknown',PASSWORD],[admin.username,'wrong']]) {
      assert.equal((await login(username,password)).status, 401);
    }
    assert.equal((await request('/admin/session', { method: 'POST', body: { token: key.key } })).status, 401);
    assert.equal((await request('/admin/session', { method: 'POST', body: { username: admin.username, password: PASSWORD }, origin: 'https://elsewhere.invalid' })).status, 403);
    gateway.store.setUserStatus(admin.gateway_user_id, 2);
    assert.equal((await login()).status, 401); gateway.store.setUserStatus(admin.gateway_user_id, 1);
    const original = admin.gateway_user_id;
    store.db.prepare('UPDATE employees SET gateway_user_id=? WHERE id=?').run(reader.gateway_user_id,admin.id);
    assert.equal((await login()).status, 401);
    store.db.prepare('UPDATE employees SET gateway_user_id=? WHERE id=?').run(original,admin.id);
    assert.equal((await request('/admin/session')).status, 401);
    assert.equal((await request('/api/admin/employees')).status, 401);
  });
  await test('session is HttpOnly and authenticates the existing APIs without creating a Device', async () => {
    const count = store.listDevices(admin.id).length;
    const signed = await login(); assert.equal(signed.status, 200);
    assert.match(signed.headers.get('set-cookie'), /HttpOnly; SameSite=Strict; Max-Age=28800/);
    assert.doesNotMatch(JSON.stringify(signed.body), new RegExp(`${key.key}|${PASSWORD}|password_hash`));
    assert.equal(signed.body.username, admin.username);
    assert.equal((await request('/api/admin/employees', signed)).status, 200);
    assert.equal(store.listDevices(admin.id).length, count);
    assert.equal((await request('/api/admin/employees', { token: 'console-device' })).status, 200);
  });
  await test('cookie writes require both matching Origin and CSRF; bearer callers remain compatible', async () => {
    const signed = await login();
    for (const overrides of [{ csrf: '' }, { csrf: 'wrong' }, { origin: 'https://elsewhere.invalid' }]) {
      assert.equal((await request('/api/admin/employees', { ...signed, ...overrides, method: 'POST', body: { username: 'must-not-create' } })).status, 403);
    }
    assert.equal(store.getEmployeeByUsername('must-not-create'), null);
    const created = await request('/api/admin/employees', { ...signed, method: 'POST', body: { username: 'web-member', quotaUsd: 0 } });
    assert.equal(created.status, 200);
    assert.equal((await request(`/api/admin/employees/${created.body.employee.id}/quota`, { ...signed, method: 'POST', body: { usd: 3 } })).status, 200);
    assert.equal((await request('/api/admin/employees', { method: 'POST', token: 'console-root', origin: '', body: { username: 'script-member' } })).status, 200);
    assert.equal(store.listAudit().find((r) => r.action === 'employee.quota').actor, admin.username);
  });
  await test('channel CRUD and price writes keep stored API keys out of responses and audit', async () => {
    const signed = await login();
    const created = await request('/api/admin/channels', { ...signed, method: 'POST', body: { name: 'web-channel', type: 'openai', baseURL: 'http://127.0.0.1:9', apiKey: 'private-channel-key', models: ['web-model'] } });
    assert.equal(created.status, 200); assert.doesNotMatch(JSON.stringify(created.body), /private-channel-key|api_key/);
    const id = created.body.channel.id;
    const updated = await request(`/api/admin/channels/${id}`, { ...signed, method: 'PATCH', body: { apiKey: 'replacement-secret', priority: 3 } });
    assert.equal(updated.status, 200); assert.doesNotMatch(JSON.stringify(updated.body), /replacement-secret|api_key/);
    assert.doesNotMatch(JSON.stringify(store.listAudit()), /replacement-secret/);
    const list = await request('/api/admin/channels', signed);
    assert.equal(list.body.channels[0].baseURL, 'http://127.0.0.1:9');
    assert.doesNotMatch(JSON.stringify(list.body), /replacement-secret|api_key/);
    const priced = await request('/api/admin/models/web-model', { ...signed, method: 'PUT', body: { expr: 'p * 0.28 + cr * 0.028 + c * 0.42' } });
    assert.equal(priced.status, 200);
    assert.equal((await request(`/api/admin/channels/${id}`, { ...signed, method: 'DELETE' })).status, 200);
  });
  await test('cookie management preserves Role permission boundaries, including Member creation', async () => {
    const signed = await login();
    const operator = store.insertEmployee({ username: 'operator', name: 'Operator', policyId, roleId: store.listRoles().find((r) => r.name === '运维').id });
    const user = gateway.store.createUser({ username: operator.username, password: PASSWORD });
    store.db.prepare('UPDATE employees SET gateway_user_id=? WHERE id=?').run(user.id, operator.id);
    const limited = await login(operator.username);
    assert.equal((await request(`/api/admin/employees/${member.id}/role`, { ...limited, method: 'PATCH', body: { roleId: store.adminRoleId() } })).status, 403);
    assert.equal((await request('/api/admin/employees', { ...limited, method: 'POST', body: { username: 'forbidden-admin', roleId: store.adminRoleId() } })).status, 403);
    assert.equal(store.getEmployeeByUsername('forbidden-admin'), null);
    assert.equal((await request('/api/admin/employees', { ...limited, method: 'POST', body: { username: 'operator-created' } })).status, 200);
    assert.equal((await request('/api/admin/roles', { ...limited, method: 'POST', body: { name: 'forbidden', perms: ['view'] } })).status, 403);
    const created = await request('/api/admin/roles', { ...signed, method: 'POST', body: { name: 'Web reviewers', perms: ['view', 'plugins:approve'] } });
    assert.equal(created.status, 200); const id = created.body.role.id;
    assert.equal((await request(`/api/admin/roles/${id}`, { ...signed, method: 'PATCH', body: { perms: ['view'] } })).status, 200);
    assert.equal((await request(`/api/admin/employees/${member.id}/role`, { ...signed, method: 'PATCH', body: { roleId: id } })).status, 200);
    assert.equal((await request(`/api/admin/roles/${id}`, { ...signed, method: 'DELETE' })).status, 400);
    assert.equal((await request(`/api/admin/employees/${member.id}/role`, { ...signed, method: 'PATCH', body: { roleId: store.memberRoleId() } })).status, 200);
    assert.equal((await request(`/api/admin/roles/${id}`, { ...signed, method: 'DELETE' })).status, 200);
    const policy = await request('/api/admin/policies', { ...limited, method: 'POST', body: { name: 'Web models', modelMode: 'locked', allowedModels: ['web-model'] } });
    assert.equal(policy.status, 200);
    assert.equal((await request(`/api/admin/policies/${policy.body.policy.id}`, { ...signed, method: 'PATCH', body: { modelMode: 'allowlist', allowedModels: ['updated-model'] } })).status, 200);
  });
  await test('Gateway updates require explicit update permission and CSRF and use private IPC auth', async () => {
    const signed=await login();
    assert.equal((await request('/api/admin/update',signed)).body.update.enabled,true);
    assert.equal(updateCalls.at(-1).auth,'Bearer console-root');
    for(const username of ['reader','operator']){
      const limited=await login(username);
      assert.equal((await request('/api/admin/update',limited)).status,200);
      const before=updateCalls.length;
      assert.equal((await request('/api/admin/update/check',{...limited,method:'POST',body:{}})).status,403);
      assert.equal((await request('/api/admin/update',{...limited,method:'POST',body:{revision:'b'.repeat(40)}})).status,403);
      assert.equal(updateCalls.length,before);
    }
    assert.equal((await request('/api/admin/update/check',{...signed,csrf:'',method:'POST',body:{}})).status,403);
    assert.equal((await request('/api/admin/update/check',{...signed,method:'POST',body:{}})).status,200);
    assert.equal((await request('/api/admin/update',{...signed,method:'POST',body:{revision:'b'.repeat(40)}})).status,200);
    assert.deepEqual(updateCalls.at(-1).body,{revision:'b'.repeat(40)});
    assert.equal(store.listAudit().find(r=>r.action==='system.update').actor,admin.username);
    assert.doesNotMatch(JSON.stringify(store.listAudit()),/console-root/);
  });
  await test('cookie Join Key lifecycle revokes Device and Gateway credentials while preserving Member identity', async () => {
    const signed = await login(), employee = store.getEmployeeByUsername('web-member');
    const issued = await request('/api/admin/join/keys', { ...signed, method: 'POST', body: { employeeId: employee.id } });
    assert.equal(issued.status, 200); assert.match(issued.body.key.token, /^DFK1-/);
    const id = issued.body.key.id;
    const enrollment = await request('/api/agent/join', { method: 'POST', body: { token: issued.body.key.token, deviceUid: randomUUID(), deviceSecret: randomBytes(32).toString('hex'), deviceLabel: 'web-device' } });
    assert.equal(enrollment.status, 200);
    assert.equal((await request('/api/agent/config', {token:enrollment.body.deviceToken})).headers.get('x-fleet-protocol'),'1');
    const snapshot = await request(`/api/admin/employees/${employee.id}`, signed);
    assert.equal(snapshot.body.devices.length, 1);
    assert.doesNotMatch(JSON.stringify(snapshot.body), /token_hash|identity_secret_hash|console-device-identity-secret/);
    const reconcile = await request('/api/admin/reconcile', { ...signed, method: 'POST', body: {} });
    assert.equal(reconcile.status, 200); assert.ok(reconcile.body.results.some((r) => r.deviceId === enrollment.body.deviceId));
    assert.equal((await request(`/api/admin/join/keys/${id}/deactivate`, { ...signed, method: 'POST', body: {} })).status, 200);
    assert.equal((await request('/api/agent/config', { token: enrollment.body.deviceToken })).status, 401);
    assert.equal((await fetch(`http://127.0.0.1:${gwAddr.port}/v1/models`, { headers: { authorization: `Bearer ${enrollment.body.gateway.apiKey}` } })).status, 401);
    assert.equal((await request(`/api/admin/join/keys/${id}/reactivate`, { ...signed, method: 'POST', body: {} })).status, 200);
    const replaced = await request(`/api/admin/join/keys/${id}/reissue`, { ...signed, method: 'POST', body: {} });
    assert.equal(replaced.status, 200); assert.notEqual(replaced.body.key.token, issued.body.key.token);
    assert.equal((await request(`/api/admin/join/keys/${replaced.body.key.id}`, { ...signed, method: 'DELETE' })).status, 200);
    assert.equal(store.getEmployee(employee.id).username, 'web-member');
    assert.equal((await request('/admin/session', signed)).status, 200);
  });
  await test('cookie plugin library supports upload, review, download and deletion with CSRF and live permissions', async () => {
    const signed = await login();
    const archive = Buffer.from([0x50, 0x4b, 3, 4, 5, 6]);
    const body = { name: 'Web package', version: '1.0.0', filename: 'web.zip', data: archive.toString('base64') };
    assert.equal((await request('/api/plugins', { ...signed, csrf: '', method: 'POST', body })).status, 403);
    const uploaded = await request('/api/plugins', { ...signed, method: 'POST', body });
    assert.equal(uploaded.status, 201); const id = uploaded.body.plugin.id;
    assert.equal(uploaded.body.plugin.status, 'pending');
    const limited = await login('operator');
    assert.equal((await request(`/api/plugins/${id}/review`, { ...limited, method: 'POST', body: { approve: true } })).status, 403);
    assert.ok(!(await request('/api/plugins', limited)).body.plugins.some((p) => p.id === id));
    assert.equal((await request(`/api/plugins/${id}/review`, { ...signed, method: 'POST', body: { approve: true, note: 'verified' } })).status, 200);
    assert.ok((await request('/api/plugins', limited)).body.plugins.some((p) => p.id === id));
    const download = await fetch(`${base}/api/plugins/${id}/file`, { headers: { cookie: limited.cookie } });
    assert.equal(download.status, 200); assert.deepEqual(Buffer.from(await download.arrayBuffer()), archive);
    assert.equal((await request(`/api/plugins/${id}`, { ...limited, method: 'DELETE' })).status, 403);
    assert.equal((await request(`/api/plugins/${id}/review`, { ...signed, method: 'POST', body: { approve: false } })).status, 200);
    assert.equal((await fetch(`${base}/api/plugins/${id}/file`, { headers: { cookie: limited.cookie } })).status, 403);
    assert.equal((await request(`/api/plugins/${id}`, { ...signed, method: 'DELETE' })).status, 200);
  });
  await test('pricing trials and UTC curve use the saved Gateway engine; team aggregates and diagnostics are accessible', async () => {
    const signed = await login();
    const created = await request('/api/admin/channels', { ...signed, method: 'POST', body: { name: 'curve', baseURL: 'http://127.0.0.1:9', apiKey: 'private', models: ['web-curve'] } });
    const expr = 'hour("UTC") < 12 ? tier("low", p * 0.5) : tier("high", p * 1)';
    assert.equal((await request('/api/admin/models/web-curve', { ...signed, method: 'PUT', body: { expr } })).status, 200);
    const preview = await request('/api/admin/models/preview', { ...signed, method: 'POST', body: { expr, usage: { p: 1000000, cr: 0, c: 0 }, now: '2026-10-08T01:00:00Z' } });
    assert.equal(preview.body.preview.usd, 0.5);
    const curve = await request('/api/admin/models/curve?model=web-curve&p=1000000&cr=0&c=0', signed);
    assert.equal(curve.body.points.length, 24); assert.equal(curve.body.points[0].usd, 0.5); assert.equal(curve.body.points[12].usd, 1);
    for (const suffix of ['quota', 'usage/daily', 'usage/by-model', 'reports', 'upstream']) assert.equal((await request('/api/admin/' + suffix, signed)).status, 200);
    assert.equal((await request(`/api/admin/channels/${created.body.channel.id}`, { ...signed, method: 'DELETE' })).status, 200);
  });
  await test('permissions are resolved live and cannot bypass the existing self-role guard', async () => {
    const signed = await login();
    assert.equal((await request(`/api/admin/employees/${admin.id}/role`, { ...signed, method: 'PATCH', body: { roleId: store.memberRoleId() } })).status, 400);
    const readonly = await login(reader.username); assert.equal(readonly.status, 200);
    assert.equal((await request('/api/admin/channels', { ...readonly, method: 'POST', body: {} })).status, 403);
    store.setEmployeeRole(reader.id, store.memberRoleId());
    assert.equal((await request('/admin/session', readonly)).status, 401);
    assert.equal((await request('/api/admin/employees', readonly)).status, 401);
  });
  await test('web login is independent of Join Keys; member deactivation and logout invalidate sessions', async () => {
    let signed = await login(); store.deactivateJoinKey(key.id);
    assert.equal((await request('/admin/session', signed)).status, 200);
    assert.equal((await login()).status, 200); store.reactivateJoinKey(key.id);
    store.db.prepare('INSERT INTO join_key_revocations (employee_id,key_id,action,actor,revoked_devices,started_at) VALUES (?,?,?,?,?,?)').run(admin.id,key.id,'deactivate','test',0,new Date().toISOString());
    assert.equal((await request('/api/admin/employees', signed)).status, 200);
    store.db.prepare('DELETE FROM join_key_revocations WHERE employee_id=?').run(admin.id);
    store.deleteJoinKey(key.id);
    assert.equal((await request('/admin/session', signed)).status, 200);
    store.db.prepare('UPDATE employees SET status=? WHERE id=?').run('inactive',admin.id);
    assert.equal((await request('/admin/session', signed)).status, 401);
    store.db.prepare('UPDATE employees SET status=? WHERE id=?').run('active',admin.id);
    signed = await login();
    assert.equal((await request('/admin/session', { ...signed, method: 'DELETE', csrf: '' })).status, 403);
    const out = await request('/admin/session', { ...signed, method: 'DELETE' }); assert.equal(out.status, 200);
    assert.match(out.headers.get('set-cookie'), /Max-Age=0/);
    assert.equal((await request('/admin/session', signed)).status, 401);
  });
  await test('all members can change their own password; reset requires credential permission and invalidates every web session', async () => {
    store.setEmployeeRole(reader.id,store.listRoles().find(r=>r.name==='只读').id);
    const first = await login(reader.username), second = await login(reader.username), signed = await login();
    const changed = 'new-reader-password';
    for (const [body,status,overrides] of [
      [{currentPassword:'wrong',password:changed},400,{}],
      [{currentPassword:PASSWORD,password:'short'},400,{}],
      [{currentPassword:PASSWORD,password:changed},403,{csrf:''}],
      [{currentPassword:PASSWORD,password:changed},403,{origin:'https://elsewhere.invalid'}],
    ]) assert.equal((await request('/admin/password',{...first,...overrides,method:'POST',body})).status,status);
    assert.equal((await request('/admin/session',first)).status,200);
    assert.equal((await request(`/api/admin/employees/${admin.id}/password`,{...first,method:'POST',body:{password:changed}})).status,403);
    const success = await request('/admin/password',{...first,method:'POST',body:{currentPassword:PASSWORD,password:changed}});
    assert.equal(success.status,200); assert.match(success.headers.get('set-cookie'),/Max-Age=0/);
    for (const old of [first,second]) assert.equal((await request('/admin/session',old)).status,401);
    assert.equal((await login(reader.username)).status,401);
    assert.equal((await login(reader.username,changed)).status,200);
    assert.equal((await request(`/api/admin/employees/${reader.id}/password`,{...signed,method:'POST',body:{password:'short'}})).status,400);
    const newSession = await login(reader.username,changed);
    store.db.prepare('UPDATE employees SET gateway_user_id=NULL WHERE id=?').run(reader.id);
    assert.equal((await request(`/api/admin/employees/${reader.id}/password`,{...signed,method:'POST',body:{password:PASSWORD}})).status,200);
    assert.equal(store.getEmployee(reader.id).gateway_user_id,reader.gateway_user_id);
    assert.equal((await request('/admin/session',newSession)).status,401);
    assert.equal((await login(reader.username)).status,200);
    const ops = store.listRoles().find(r=>r.name==='运维');
    store.setEmployeeRole(reader.id,ops.id); const operator = await login(reader.username);
    assert.equal((await request(`/api/admin/employees/${admin.id}/password`,{...operator,method:'POST',body:{password:changed}})).status,403);
    store.setEmployeeRole(reader.id,store.listRoles().find(r=>r.name==='只读').id);
    assert.doesNotMatch(JSON.stringify(store.listAudit()),new RegExp(`${PASSWORD}|${changed}`));
  });
  await test('a password reset blocks an in-flight login using the previous credential', async () => {
    let release, started;
    const verifying = new Promise((r) => { started = r; });
    const verified = new Promise((r) => { release = r; });
    const local = http.createServer((req,res) => console.handle(req,res,new URL(req.url,url)));
    let url;
    const console = createAdminConsole({ store, publicBase: () => url, gateway: {
      verifyLogin: async () => { started(); return verified; },
    } });
    await new Promise((r) => local.listen(0,'127.0.0.1',r));
    url = `http://127.0.0.1:${local.address().port}`;
    try {
      const pending = fetch(url+'/admin/session',{method:'POST',headers:{origin:url,'content-type':'application/json'},body:JSON.stringify({username:admin.username,password:PASSWORD})});
      await verifying; console.invalidate(admin.id); release({id:admin.gateway_user_id,username:admin.username});
      const result = await pending; assert.equal(result.status,401); assert.equal(result.headers.get('set-cookie'),null);
    } finally { await new Promise((r) => local.close(r)); }
  });
  await test('expiry and HTTPS cookies are enforced without relying on browser storage', async () => {
    let time = Date.now();
    const local = http.createServer(async (req, res) => {
      try { await console.handle(req, res, new URL(req.url, 'https://console.invalid')); }
      catch (error) { res.writeHead(500); res.end(String(error)); }
    });
    const console = createAdminConsole({ store, publicBase: () => 'https://console.invalid', gateway: client, now: () => time });
    await new Promise((r) => local.listen(0, '127.0.0.1', r));
    try {
      const url = `http://127.0.0.1:${local.address().port}/admin/session`;
      const attempt = async (extra = {}) => fetch(url, { method: 'POST', headers: { origin: 'https://console.invalid', 'content-type': 'application/json', ...extra }, body: JSON.stringify({ username: reader.username, password: PASSWORD }) });
      store.setEmployeeRole(reader.id, store.listRoles().find((r) => r.name === '只读').id);
      assert.equal((await attempt()).status, 403);
      const signed = await attempt({ 'x-forwarded-proto': 'https' }); assert.equal(signed.status, 200);
      const cookie = signed.headers.get('set-cookie'); assert.match(cookie, /; Secure/);
      time += 8 * 60 * 60 * 1000 + 1;
      assert.equal((await fetch(url, { headers: { cookie: cookie.split(';')[0] } })).status, 401);
      for (let i = 0; i < 20; i++) {
        const invalid = await fetch(url, { method: 'POST', headers: { origin: 'https://console.invalid', 'x-forwarded-proto': 'https' }, body: '{malformed' });
        assert.equal(invalid.status, 401);
      }
      const limited = await attempt({ 'x-forwarded-proto': 'https' });
      assert.equal(limited.status, 429); assert.equal(limited.headers.get('retry-after'), '60');
      time += 60_001;
      assert.equal((await attempt({ 'x-forwarded-proto': 'https' })).status, 200);
    } finally { await new Promise((r) => local.close(r)); }
  });
} finally {
  cp.kill('SIGTERM'); await once(cp, 'close'); await gateway.close(); await new Promise(r=>updateService.close(r)); store.db.close(); rmSync(dir, { recursive: true, force: true });
}
console.log(`结果：${pass} 通过 / ${fail} 失败`); if (fail) process.exitCode = 1;
