// Caddy 可用时验证公开 hostname 与 legacy port 的实际路由边界。
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';

const root = path.resolve(import.meta.dirname, '..');
const caddyBin = process.env.DSH_FLEET_CADDY_BIN
  || (spawnSync('caddy', ['version'], { encoding: 'utf8' }).status === 0 ? 'caddy' : null);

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

if (!caddyBin) {
  console.log('  跳过：Caddy 二进制不可用');
  console.log('\n结果：0 通过 / 0 失败');
  process.exit(0);
}

const freePort = () => new Promise((resolve, reject) => {
  const server = net.createServer();
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    server.close(() => resolve(port));
  });
});

const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const close = (server) => new Promise((resolve) => server.close(resolve));

const cpHits = [];
const gwHits = [];
const cpBackend = http.createServer((req, res) => {
  cpHits.push(req.url);
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ backend: 'control-plane', url: req.url }));
});
const gwBackend = http.createServer((req, res) => {
  gwHits.push(req.url);
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ backend: 'gateway', url: req.url }));
});

const cpBackendPort = await listen(cpBackend);
const gwBackendPort = await listen(gwBackend);
const httpPort = await freePort();
const httpsPort = await freePort();
const legacyCpPort = await freePort();
const legacyGwPort = await freePort();
const stateDir = mkdtempSync(path.join(os.tmpdir(), 'fleet-caddy-'));
const caddyProc = spawn(caddyBin, ['run', '--config', path.join(root, 'deploy', 'Caddyfile'), '--adapter', 'caddyfile'], {
  env: {
    ...process.env,
    XDG_CONFIG_HOME: path.join(stateDir, 'config'),
    XDG_DATA_HOME: path.join(stateDir, 'data'),
    CP_PUBLIC_BASE: 'http://cp.localhost',
    GATEWAY_PUBLIC_BASE: 'http://gw.localhost',
    CP_UPSTREAM: `http://127.0.0.1:${cpBackendPort}`,
    GATEWAY_UPSTREAM: `http://127.0.0.1:${gwBackendPort}`,
    CADDY_HTTP_PORT: String(httpPort),
    CADDY_HTTPS_PORT: String(httpsPort),
    CADDY_LEGACY_CP_PORT: String(legacyCpPort),
    CADDY_LEGACY_GW_PORT: String(legacyGwPort),
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let caddyOut = '';
caddyProc.stdout.on('data', (chunk) => { caddyOut += chunk; });
caddyProc.stderr.on('data', (chunk) => { caddyOut += chunk; });

const requestViaCaddy = (host, pathname, init = {}) => new Promise((resolve, reject) => {
  const req = http.request({
    hostname: '127.0.0.1',
    port: httpPort,
    path: pathname,
    method: init.method ?? 'GET',
    headers: { host, ...(init.headers ?? {}) },
  }, (res) => {
    const chunks = [];
    res.on('data', (chunk) => chunks.push(chunk));
    res.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      resolve({
        status: res.statusCode ?? 0,
        ok: (res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300,
        json: async () => JSON.parse(text),
        text: async () => text,
      });
    });
  });
  req.on('error', reject);
  if (init.body !== undefined) req.write(init.body);
  req.end();
});

const waitFor = async (request, tries = 80) => {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await request();
      if (r.ok) return true;
    } catch { /* retry */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
};

try {
  assert.ok(await waitFor(() => requestViaCaddy('cp.localhost', '/health')), `Caddy 没起来：${caddyOut}`);

  await t('Control Plane public hostname proxies the API surface', async () => {
    const r = await requestViaCaddy('cp.localhost', '/api/admin/policies');
    assert.equal(r.status, 200);
    assert.equal((await r.json()).backend, 'control-plane');
  });

  await t('Gateway public hostname proxies inference and health routes', async () => {
    const [models, health] = await Promise.all([
      requestViaCaddy('gw.localhost', '/v1/models'),
      requestViaCaddy('gw.localhost', '/health'),
    ]);
    assert.equal(models.status, 200);
    assert.equal(health.status, 200);
    assert.equal((await models.json()).backend, 'gateway');
  });

  await t('Gateway public hostname blocks Admin Plane routes', async () => {
    const before = gwHits.length;
    const r = await requestViaCaddy('gw.localhost', '/api/admin/channels');
    assert.equal(r.status, 404);
    assert.equal(gwHits.length, before);
  });

  await t('Legacy HTTP ports preserve the same route boundaries', async () => {
    const cpBefore = cpHits.length;
    const gwBefore = gwHits.length;
    const [cpHealth, gwHealth, gwAdmin] = await Promise.all([
      fetch(`http://127.0.0.1:${legacyCpPort}/health`),
      fetch(`http://127.0.0.1:${legacyGwPort}/v1/models`),
      fetch(`http://127.0.0.1:${legacyGwPort}/api/admin/channels`),
    ]);
    assert.equal(cpHealth.status, 200);
    assert.equal(gwHealth.status, 200);
    assert.equal(gwAdmin.status, 404);
    assert.equal(cpHits.length, cpBefore + 1);
    assert.equal(gwHits.length, gwBefore + 1);
  });
} finally {
  caddyProc.kill('SIGTERM');
  await new Promise((resolve) => caddyProc.once('close', resolve));
  await Promise.all([close(cpBackend), close(gwBackend)]);
  rmSync(stateDir, { recursive: true, force: true });
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exitCode = fail === 0 ? 0 : 1;
