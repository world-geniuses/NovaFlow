// Fresh installations contain system definitions only until bootstrap is enabled.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createGateway } from '../gateway/src/server.mjs';

const dir = mkdtempSync(path.join(os.tmpdir(), 'fleet-bootstrap-'));
const cpDb = path.join(dir, 'control-plane.db');
const gw = createGateway({ dbPath: path.join(dir, 'gateway.db'), adminToken: 'bootstrap-test-gw', log: () => {} });
const address = await gw.listen(0, '127.0.0.1');
let child;
let closed;
let pass = 0;
let fail = 0;

async function stop() {
  if (!child) return;
  child.kill('SIGTERM');
  await closed;
  child = null;
}

async function start(bootstrap) {
  const reservation = net.createServer();
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const port = reservation.address().port;
  await new Promise((resolve) => reservation.close(resolve));
  const env = { ...process.env };
  delete env.CP_ADMIN_INITIAL_USD;
  child = spawn(process.execPath, [path.join(import.meta.dirname, 'src/server.mjs')], {
    env: {
      ...env, CP_HOST: '127.0.0.1', CP_PORT: String(port), CP_DB: cpDb,
      CP_ADMIN_TOKEN: 'bootstrap-test-cp', CP_SECRET: 'bootstrap-test-secret',
      CP_BOOTSTRAP_ADMIN: String(bootstrap),
      GATEWAY_BASE: `http://127.0.0.1:${address.port}`, GATEWAY_ADMIN_TOKEN: 'bootstrap-test-gw',
    },
    stdio: ['ignore', 'ignore', 'ignore'],
  });
  closed = once(child, 'close');
  for (let attempt = 0; attempt < 100; attempt++) {
    if (child.exitCode !== null) throw new Error('Control Plane exited during startup');
    try {
      const ready = await fetch(`http://127.0.0.1:${port}/ready`);
      if (ready.ok && (!bootstrap || rows('join_keys').length === 1)) return;
    } catch { /* wait for listen/bootstrap */ }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error('Control Plane startup timed out');
}

function rows(table) {
  const db = new DatabaseSync(cpDb, { readOnly: true });
  try { return db.prepare(`SELECT * FROM "${table}"`).all(); }
  finally { db.close(); }
}

async function test(name, fn) {
  try { await fn(); console.log(`  ✓ ${name}`); pass++; }
  catch (error) { console.log(`  ✗ ${name}\n     ${error.message.split('\n')[0]}`); fail++; }
}

function assertEmpty() {
  for (const table of ['employees', 'devices', 'join_keys', 'join_key_revocations', 'reports', 'audit', 'settings', 'plugins']) {
    assert.equal(rows(table).length, 0, `${table} must be empty`);
  }
  assert.equal(gw.store.listUsers().length, 0);
  assert.equal(gw.store.listChannels().length, 0);
}

try {
  await start(false);
  await test('disabled bootstrap starts ready with zero business data and no vendor-specific policy', () => {
    assertEmpty();
    assert.equal(rows('roles').length, 4);
    const policies = rows('policies');
    assert.equal(policies.length, 1);
    assert.equal(policies[0].model_mode, 'free');
    assert.deepEqual(JSON.parse(policies[0].allowed_models), []);
  });
  await stop();
  await start(false);
  await test('restart keeps a cleared installation empty', assertEmpty);
  await stop();
  await start(true);
  let originalKey;
  await test('enabling bootstrap creates a fresh administrator with zero default quota', () => {
    const members = rows('employees');
    assert.equal(members.length, 1);
    assert.equal(members[0].username, 'admin');
    assert.equal(members[0].quota_granted_usd, 0);
    assert.equal(gw.store.listUsers().length, 1);
    assert.equal(gw.store.listUsers()[0].quota, 0);
    assert.equal(rows('devices').length, 0);
    originalKey = rows('join_keys')[0].key;
    assert.ok(originalKey);
  });
  await stop();
  await start(true);
  await test('bootstrap restart retains the administrator and key without duplication', () => {
    assert.equal(rows('employees').length, 1);
    assert.equal(rows('join_keys').length, 1);
    assert.equal(rows('join_keys')[0].key, originalKey);
    assert.equal(gw.store.listUsers().length, 1);
  });
} finally {
  await stop();
  await gw.close();
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exitCode = fail ? 1 : 0;
