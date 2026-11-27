// Device 收到的 provider 地址必须使用公开入口；Control Plane 对 Gateway 的管理调用仍走内部地址。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGateway } from '../gateway/src/server.mjs';
import { decodeJoinKey } from './src/join-key.mjs';

const CP_PORT = 3698;
const GW_ADMIN = 'url-split-gw-admin';
const CP_ADMIN = 'url-split-cp-admin';
const CP_SECRET = 'url-split-cp-secret';
const PUBLIC_CONTROL_PLANE = 'https://cp.example.test';
const PUBLIC_GATEWAY = 'https://gw.example.test';
const CP = `http://127.0.0.1:${CP_PORT}`;
const dir = mkdtempSync(path.join(os.tmpdir(), 'fleet-gateway-urls-'));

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

const j = async (url, init) => {
  const r = await fetch(url, init);
  const text = await r.text();
  let body; try { body = JSON.parse(text); } catch { body = text; }
  return { status: r.status, body };
};

const admin = (p, init = {}) => j(CP + p, {
  ...init,
  headers: { authorization: `Bearer ${CP_ADMIN}`, 'content-type': 'application/json', ...(init.headers ?? {}) },
});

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

const gw = createGateway({
  dbPath: path.join(dir, 'gateway.db'),
  adminToken: GW_ADMIN,
  log: () => {},
});
const gwAddr = await gw.listen(0, '127.0.0.1');
const gwBase = `http://127.0.0.1:${gwAddr.port}`;
const cpProc = spawn(process.execPath, [path.join(import.meta.dirname, 'src', 'server.mjs')], {
  env: {
    ...process.env,
    CP_PORT: String(CP_PORT),
    CP_HOST: '127.0.0.1',
    CP_ADMIN_TOKEN: CP_ADMIN,
    CP_SECRET,
    CP_DB: path.join(dir, 'control-plane.db'),
    CP_PUBLIC_BASE: PUBLIC_CONTROL_PLANE,
    GATEWAY_BASE: gwBase,
    GATEWAY_PUBLIC_BASE: PUBLIC_GATEWAY,
    GATEWAY_ADMIN_TOKEN: GW_ADMIN,
    CP_ADMIN_INITIAL_USD: '0',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let cpOut = '';
cpProc.stdout.on('data', (chunk) => { cpOut += chunk; });
cpProc.stderr.on('data', (chunk) => { cpOut += chunk; });

const waitForOutput = async (pattern, tries = 60) => {
  for (let i = 0; i < tries; i++) {
    const match = cpOut.match(pattern);
    if (match) return match;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return null;
};

try {
  assert.ok(await waitFor(`${CP}/health`), '控制面没起来');

  const created = await admin('/api/admin/employees', {
    method: 'POST',
    body: JSON.stringify({ name: 'URL Split', username: 'url-split' }),
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));

  const key = await admin('/api/admin/join/keys', {
    method: 'POST',
    body: JSON.stringify({ employeeId: created.body.employee.id }),
  });
  assert.equal(key.status, 200, JSON.stringify(key.body));

  const enroll = await j(`${CP}/api/agent/join`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: key.body.key.token, deviceLabel: 'url-split-mac', profile: 'url-split' }),
  });

  await t('Control Plane admin calls use the internal Gateway address', async () => {
    assert.equal(created.status, 200);
    assert.equal(key.status, 200);
  });

  await t('Device provider config uses GATEWAY_PUBLIC_BASE', async () => {
    assert.equal(enroll.status, 200, JSON.stringify(enroll.body));
    assert.equal(enroll.body.config.proxyBaseUrl, `${PUBLIC_GATEWAY}/v1`);
    assert.equal(enroll.body.gateway.baseUrl, `${PUBLIC_GATEWAY}/v1`);
  });

  await t('bootstrap admin key uses CP_PUBLIC_BASE', async () => {
    const match = await waitForOutput(/DFK1-[A-Za-z0-9_-]+/);
    assert.ok(match, `初始管理员密钥没有打印：${cpOut}`);
    assert.equal(decodeJoinKey(match[0]).cp, PUBLIC_CONTROL_PLANE);
  });
} finally {
  cpProc.kill('SIGTERM');
  await new Promise((resolve) => cpProc.once('close', resolve));
  await gw.close();
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exitCode = fail === 0 ? 0 : 1;
