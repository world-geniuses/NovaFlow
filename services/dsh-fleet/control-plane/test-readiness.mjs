// 控制面的 readiness 同时覆盖自身数据库与 Gateway 依赖。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGateway } from '../gateway/src/server.mjs';

const CP_PORT = 3598;
const GW_ADMIN = 'readiness-gw-admin';
const CP_ADMIN = 'readiness-cp-admin';
const CP_SECRET = 'readiness-cp-secret';
const CP = `http://127.0.0.1:${CP_PORT}`;
const dir = mkdtempSync(path.join(os.tmpdir(), 'fleet-cp-ready-'));
const cpDb = path.join(dir, 'control-plane.db');
const gwDb = path.join(dir, 'gateway.db');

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

const gw = createGateway({ dbPath: gwDb, adminToken: GW_ADMIN, log: () => {} });
const gwAddr = await gw.listen(0, '127.0.0.1');
const gwBase = `http://127.0.0.1:${gwAddr.port}`;
const cpProc = spawn(process.execPath, [path.join(import.meta.dirname, 'src', 'server.mjs')], {
  env: {
    ...process.env,
    CP_PORT: String(CP_PORT),
    CP_HOST: '127.0.0.1',
    CP_ADMIN_TOKEN: CP_ADMIN,
    CP_SECRET,
    CP_DB: cpDb,
    GATEWAY_BASE: gwBase,
    GATEWAY_ADMIN_TOKEN: GW_ADMIN,
    CP_ADMIN_INITIAL_USD: '0',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let gatewayClosed = false;

const ready = async () => {
  const r = await fetch(`${CP}/ready`);
  return { status: r.status, body: await r.json() };
};

const waitFor = async (url, tries = 40) => {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(url);
      if (r.ok) return true;
    } catch { /* retry */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
};

try {
  assert.ok(await waitFor(`${CP}/health`), '控制面没起来');

  await t('GET /ready 200 when database and Gateway are available', async () => {
    const r = await ready();
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { ok: true, checks: { database: 'ok', gateway: 'ok' } });
  });

  if (process.platform !== 'win32') {
    chmodSync(cpDb, 0o000);
    await t('GET /ready 503 when the Control Plane database is unreadable', async () => {
      const r = await ready();
      assert.equal(r.status, 503);
      assert.deepEqual(r.body, { ok: false, checks: { database: 'down', gateway: 'ok' } });
    });
    chmodSync(cpDb, 0o644);

    chmodSync(gwDb, 0o000);
    await t('GET /ready 503 when Gateway is not ready', async () => {
      const r = await ready();
      assert.equal(r.status, 503);
      assert.deepEqual(r.body, { ok: false, checks: { database: 'ok', gateway: 'down' } });
    });
    chmodSync(gwDb, 0o644);
  }

  await gw.close();
  gatewayClosed = true;
  await t('GET /ready 503 when Gateway is unreachable', async () => {
    const r = await ready();
    assert.equal(r.status, 503);
    assert.deepEqual(r.body, { ok: false, checks: { database: 'ok', gateway: 'down' } });
  });
} finally {
  cpProc.kill('SIGTERM');
  await new Promise((resolve) => cpProc.once('close', resolve));
  if (!gatewayClosed) await gw.close();
  if (process.platform !== 'win32') chmodSync(cpDb, 0o644);
  if (process.platform !== 'win32') chmodSync(gwDb, 0o644);
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exitCode = fail === 0 ? 0 : 1;
