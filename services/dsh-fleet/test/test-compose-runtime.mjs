// Docker 可用时验证真实 Compose + Caddy 栈能在容器重启后保留两端 named-volume 数据。
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const root = path.resolve(import.meta.dirname, '..');
const composePath = path.join(root, 'compose.yaml');
const project = `dsh-fleet-test-${process.pid}-${Date.now()}`;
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

const compose = (() => {
  if (process.env.DSH_FLEET_COMPOSE_BIN) {
    const bin = process.env.DSH_FLEET_COMPOSE_BIN;
    const version = spawnSync(bin, ['version'], { encoding: 'utf8' });
    if (version.status === 0) return { bin, prefix: [] };
  }
  const docker = spawnSync('docker', ['compose', 'version'], { encoding: 'utf8' });
  const daemon = spawnSync('docker', ['info'], { encoding: 'utf8' });
  if (docker.status === 0 && daemon.status === 0) return { bin: 'docker', prefix: ['compose'] };
  return null;
})();

if (!compose) {
  console.log('  跳过：Docker daemon / Compose CLI 不可用');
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

const httpPort = await freePort();
const httpsPort = await freePort();
const legacyCpPort = await freePort();
const legacyGwPort = await freePort();
const gatewayToken = `gw-${project}`;
const cpToken = `cp-${project}`;
const cpSecret = `secret-${project}`;
const policyName = `persist-policy-${Date.now()}`;
const channelName = `persist-channel-${Date.now()}`;
const env = {
  ...process.env,
  CADDY_HTTP_PORT: String(httpPort),
  CADDY_HTTPS_PORT: String(httpsPort),
  CADDY_LEGACY_CP_PORT: String(legacyCpPort),
  CADDY_LEGACY_GW_PORT: String(legacyGwPort),
  CP_PUBLIC_BASE: 'http://cp.localhost',
  GATEWAY_PUBLIC_BASE: 'http://gw.localhost',
  GATEWAY_ADMIN_TOKEN: gatewayToken,
  CP_ADMIN_TOKEN: cpToken,
  CP_SECRET: cpSecret,
  CP_ADMIN_INITIAL_USD: '0',
};

const runCompose = (args) => spawnSync(
  compose.bin,
  [...compose.prefix, '-p', project, '-f', composePath, ...args],
  { cwd: root, env, encoding: 'utf8', timeout: 180_000 },
);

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

const waitFor = async (request, tries = 120) => {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await request();
      if (r.ok) return true;
    } catch { /* retry */ }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return false;
};

const admin = (host, pathname, init = {}) => requestViaCaddy(host, pathname, {
  ...init,
  headers: { authorization: `Bearer ${cpToken}`, 'content-type': 'application/json', ...(init.headers ?? {}) },
});

try {
  const up = runCompose(['up', '-d', '--build']);
  await t('Compose stack starts', () => {
    assert.equal(up.status, 0, up.stderr || up.stdout);
  });

  await t('Caddy exposes Gateway and Control Plane public health routes', async () => {
    const ready = await Promise.all([
      waitFor(() => requestViaCaddy('gw.localhost', '/health')),
      waitFor(() => requestViaCaddy('cp.localhost', '/health')),
    ]);
    assert.deepEqual(ready, [true, true]);
  });

  await t('Gateway public entry rejects Admin Plane routes', async () => {
    const r = await requestViaCaddy('gw.localhost', '/api/admin/channels');
    assert.equal(r.status, 404);
  });

  await t('Control Plane persists a test policy before restart', async () => {
    const created = await admin('cp.localhost', '/api/admin/policies', {
      method: 'POST',
      body: JSON.stringify({ name: policyName, modelMode: 'free', allowedModels: [], note: 'restart persistence' }),
    });
    assert.equal(created.status, 200, `seed policy HTTP ${created.status}: ${await created.text()}`);
  });

  await t('Gateway persists a test channel before restart', async () => {
    const created = await admin('cp.localhost', '/api/admin/channels', {
      method: 'POST',
      body: JSON.stringify({ name: channelName, type: 'openai', baseURL: 'http://example.test', apiKey: 'ci-dummy', models: ['persist-model'] }),
    });
    assert.equal(created.status, 200, `seed channel HTTP ${created.status}: ${await created.text()}`);
  });

  await t('Gateway and Control Plane restart successfully', () => {
    const restart = runCompose(['restart', 'gateway', 'control-plane']);
    assert.equal(restart.status, 0, restart.stderr || restart.stdout);
  });

  await t('both services become healthy after restart', async () => {
    const ready = await Promise.all([
      waitFor(() => requestViaCaddy('gw.localhost', '/health')),
      waitFor(() => requestViaCaddy('cp.localhost', '/health')),
    ]);
    assert.deepEqual(ready, [true, true]);
  });

  await t('named-volume state survives container restarts', async () => {
    const [channelsResult, policiesResult] = await Promise.all([
      admin('cp.localhost', '/api/admin/channels'),
      admin('cp.localhost', '/api/admin/policies'),
    ]);
    assert.equal(channelsResult.status, 200);
    assert.equal(policiesResult.status, 200);
    const channelsBody = await channelsResult.json();
    const policiesBody = await policiesResult.json();
    assert.equal(channelsBody.channels.some((channel) => channel.name === channelName), true);
    assert.equal(policiesBody.policies.some((policy) => policy.name === policyName), true);
  });

  await t('legacy Caddy ports remain available', async () => {
    const [cpHealth, gwHealth, gwAdmin] = await Promise.all([
      fetch(`http://127.0.0.1:${legacyCpPort}/health`),
      fetch(`http://127.0.0.1:${legacyGwPort}/health`),
      fetch(`http://127.0.0.1:${legacyGwPort}/api/admin/channels`),
    ]);
    assert.equal(cpHealth.status, 200);
    assert.equal(gwHealth.status, 200);
    assert.equal(gwAdmin.status, 404);
  });
} finally {
  runCompose(['down', '-v', '--remove-orphans']);
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exitCode = fail === 0 ? 0 : 1;
