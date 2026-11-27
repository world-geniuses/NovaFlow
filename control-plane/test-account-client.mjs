import assert from 'node:assert/strict';
import http from 'node:http';
import { AccountClient, CompositeClient } from './src/account-client.mjs';

let pass = 0;
let fail = 0;
const t = async (name, fn) => {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    pass++;
  } catch (e) {
    console.log(`  ✗ ${name}\n     ${e.message.split('\n')[0]}`);
    fail++;
  }
};

const calls = [];
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  let body = '';
  for await (const chunk of req) body += chunk;
  calls.push({ method: req.method, path: url.pathname, query: url.search, token: req.headers['x-internal-token'], body });
  const send = (value) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(value));
  };
  if (url.pathname === '/admin/api/users' && req.method === 'GET') {
    send({ users: [{ id: 12, username: 'alice', display_name: 'Alice' }] });
    return;
  }
  if (url.pathname === '/admin/api/users' && req.method === 'POST') {
    send({ user: { id: 13, username: 'bob', display_name: 'Bob' } });
    return;
  }
  if (url.pathname === '/admin/api/users/13') {
    send({ user: { id: 13, username: 'bob', display_name: 'Bob' } });
    return;
  }
  if (url.pathname === '/internal/verify-login') {
    send({ ok: true, user: { id: 12, username: 'alice' } });
    return;
  }
  if (url.pathname === '/admin/api/password') {
    send({ ok: true });
    return;
  }
  if (url.pathname === '/admin/api/points') {
    send({ balance: 700 });
    return;
  }
  if (url.pathname === '/admin/api/device-tokens' && req.method === 'GET') {
    send({ tokens: [{ id: 5, name: 'device', model_limits: [], model_limits_enabled: false, status: 1 }] });
    return;
  }
  if (url.pathname === '/admin/api/device-tokens' && req.method === 'POST') {
    send({ token: { id: 5, name: 'device', token: 'nf_dt_test', model_limits: [], model_limits_enabled: false, status: 1 } });
    return;
  }
  if (url.pathname === '/admin/api/device-tokens/5' && req.method === 'PATCH') {
    send({ token: { id: 5, name: 'device', model_limits: ['m'], model_limits_enabled: true, status: 1 } });
    return;
  }
  if (url.pathname === '/admin/api/device-tokens/5/key') {
    send({ key: 'nf_dt_test' });
    return;
  }
  if (url.pathname === '/admin/api/device-tokens/5/revoke') {
    send({ ok: true });
    return;
  }
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: 'not_found' }));
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;

const account = new AccountClient({ baseUrl: base, internalToken: 'test-internal', pointsPerUsd: 700 });

await t('lists and finds users', async () => {
  const users = await account.listUsers();
  assert.equal(users.length, 1);
  const alice = await account.findUserByUsername('alice');
  assert.equal(alice.id, 12);
});

await t('creates a user and reads it back', async () => {
  const created = await account.createUser({ username: 'bob', password: 'secret-password', displayName: 'Bob' });
  assert.equal(created.id, 13);
  assert.equal((await account.getUser(13)).username, 'bob');
});

await t('verifies login and resets password', async () => {
  assert.equal((await account.verifyLogin('alice', 'secret-password')).id, 12);
  assert.equal((await account.setUserPassword(12, 'new-password')).ok, true);
});

await t('converts USD quota to points', async () => {
  await account.addQuota(12, 5);
  const call = calls.find((item) => item.path === '/admin/api/points');
  assert.equal(JSON.parse(call.body).delta, 3500);
});

await t('creates, updates, reads and revokes a device token', async () => {
  const token = await account.createToken({ userId: 12, name: 'device', modelLimits: ['m'], modelLimitsEnabled: true });
  assert.equal(token.id, 5);
  assert.equal((await account.getTokenKey(5)), 'nf_dt_test');
  assert.equal((await account.listTokens(12))[0].id, 5);
  assert.equal((await account.updateToken(5, { modelLimits: ['m'], modelLimitsEnabled: true })).id, 5);
  assert.equal((await account.deleteToken(5)).ok, true);
});

await t('all account calls carry the internal token', async () => {
  assert.ok(calls.every((item) => item.token === 'test-internal'));
});

await t('composite delegates gateway-only calls', async () => {
  const gateway = {
    listChannels: async () => [{ id: 1, name: 'wawa-claude' }],
    pricing: async () => ({ ok: true }),
  };
  const composite = new CompositeClient(account, gateway);
  assert.equal((await composite.listChannels())[0].name, 'wawa-claude');
  assert.equal((await composite.pricing()).ok, true);
});

await new Promise((resolve) => server.close(resolve));
console.log(`\n结果：${pass} 通过${fail ? ` / ${fail} 失败` : ''}`);
if (fail) process.exitCode = 1;
