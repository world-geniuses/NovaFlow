import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const home = await mkdtemp(path.join(os.tmpdir(), 'fleet-update-routes-'));
process.env.DSH_FLEET_HOME = home;
const { apply } = await import('./src/dsh-plugin.mjs');
const { createPluginUpdater } = await import('./src/plugin-update.mjs');
const originalFetch = globalThis.fetch;
let checks = 0, installs = 0, pass = 0;
globalThis.fetch = async (url) => {
  assert.equal(url, 'https://api.github.com/repos/Prokint/dsh-fleet/releases/latest');
  checks++;
  return new Response('{}', { status: 404 });
};
const manager = { async installBundle() { installs++; throw new Error('No release may be installed'); } };
const routes = new Map(), cleanup = [];
const request = async (method, headers = {}, extra = {}) => {
  let status, body, responseHeaders;
  await routes.get('/api/dsh-fleet/plugin-update')({ method, headers, ...extra }, {
    writeHead(code, values) { status = code; responseHeaders = values; },
    end(value) { body = value ? JSON.parse(value) : null; },
  });
  return { status, body, responseHeaders };
};
const check = async (name, work) => { await work(); pass++; console.log(`  ✓ ${name}`); };
try {
  apply({
    get(name) { return name === 'pluginManager' ? manager : name === 'profileContext' ? { dir: home, name: 'test' } : null; },
    effect(work) { const dispose = work(); if (dispose) cleanup.push(dispose); },
    inject() {},
    webServer: { register(route) { routes.set(route.path, route.handler); return () => routes.delete(route.path); } },
  });
  await check('GET reports update availability without starting an installation; other methods are refused', async () => {
    const get = await request('GET'); assert.equal(get.status, 200); assert.equal(get.body.update.available, true); assert.equal(checks, 0);
    const put = await request('PUT'); assert.equal(put.status, 405); assert.equal(put.responseHeaders.allow, 'GET, POST');
  });
  await check('cross-origin and form submissions cannot start a plugin update', async () => {
    for (const headers of [
      { host: 'localhost:3181', origin: 'https://other.example', 'content-type': 'application/json' },
      { host: 'localhost:3181', 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' },
      { host: 'localhost:3181', origin: 'http://localhost:3181', 'content-type': 'application/x-www-form-urlencoded' },
    ]) assert.equal((await request('POST', headers)).status, 403);
    assert.equal(checks, 0); assert.equal(installs, 0);
  });
  await check('same-origin clicks share one fixed-source job and preserve a truthful no-release result', async () => {
    const headers = { host: 'localhost:3181', origin: 'http://localhost:3181', 'content-type': 'application/json' };
    const results = await Promise.all([request('POST', headers, { body: { source: 'https://other.example' } }), request('POST', headers)]);
    assert.ok(results.every((result) => result.status === 202));
    const handle = createPluginUpdater({ statePath: path.join(home, '.dsh-fleet-update.json'), currentVersion: '0.1.0', getManager: () => manager });
    await handle.wait();
    const get = await request('GET'); assert.equal(get.body.update.phase, 'no-release'); assert.equal(checks, 1); assert.equal(installs, 0);
  });
  console.log(`\n结果：${pass} 通过`);
} finally {
  globalThis.fetch = originalFetch;
  cleanup.reverse().forEach((dispose) => dispose());
  await rm(home, { recursive: true, force: true });
}
