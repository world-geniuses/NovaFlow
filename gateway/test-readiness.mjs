// readiness 是给容器编排看的，不走数据面鉴权；数据库不可读时进程仍可存活。
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGateway } from './src/server.mjs';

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

const dir = mkdtempSync(path.join(os.tmpdir(), 'fleet-gateway-ready-'));
const dbPath = path.join(dir, 'gateway.db');
const gw = createGateway({ dbPath, log: () => {} });
const addr = await gw.listen(0, '127.0.0.1');
const base = `http://127.0.0.1:${addr.port}`;

try {
  await t('GET /ready 200 when the database is readable', async () => {
    const r = await fetch(`${base}/ready`);
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { ok: true, checks: { database: 'ok' } });
  });

  if (process.platform !== 'win32') {
    chmodSync(dbPath, 0o000);
    await t('GET /ready 503 when the database is unreadable', async () => {
      const r = await fetch(`${base}/ready`);
      assert.equal(r.status, 503);
      assert.deepEqual(await r.json(), { ok: false, checks: { database: 'down' } });
    });
    await t('GET /health remains a liveness signal', async () => {
      const r = await fetch(`${base}/health`);
      assert.equal(r.status, 200);
      assert.deepEqual(await r.json(), { ok: true });
    });
  }
} finally {
  if (process.platform !== 'win32') chmodSync(dbPath, 0o644);
  await gw.close();
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exitCode = fail === 0 ? 0 : 1;
