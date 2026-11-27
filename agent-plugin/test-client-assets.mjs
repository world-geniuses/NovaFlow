// Verify the real host routes serving the new client UI without enrolling a Device.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = mkdtempSync(path.join(os.tmpdir(), 'fleet-client-assets-'));
process.env.DSH_FLEET_HOME = home;
const { apply } = await import('./src/dsh-plugin.mjs');
const routes = new Map();
const disposers = [];
let pass = 0;
const test = (name, work) => { work(); pass++; console.log(`  ✓ ${name}`); };
const request = (url, method = 'GET') => {
  let status, headers, body;
  routes.get(url)({ method }, {
    writeHead(code, values) { status = code; headers = values; },
    end(bytes) { body = bytes; },
  });
  return { status, headers, body };
};

try {
  apply({
    get() { return null; },
    effect(work) { const dispose = work(); if (dispose) disposers.push(dispose); },
    inject() {},
    webServer: { register(route) { routes.set(route.path, route.handler); return () => routes.delete(route.path); } },
  });
  test('packaged font bytes and MIME are served without reading enrollment credentials', () => {
    const result = request('/api/dsh-fleet/assets/satoshi-400.woff2');
    assert.equal(result.status, 200);
    assert.equal(result.headers['content-type'], 'font/woff2');
    assert.deepEqual(result.body, readFileSync(new URL('./src/client/assets/satoshi-400.woff2', import.meta.url)));
  });
  test('HEAD returns asset metadata without a body; POST cannot mutate assets', () => {
    const head = request('/api/dsh-fleet/assets/team.jpg', 'HEAD');
    assert.equal(head.status, 200);
    assert.equal(head.headers['content-type'], 'image/jpeg');
    assert.equal(head.body, undefined);
    assert.equal(request('/api/dsh-fleet/assets/team.jpg', 'POST').status, 405);
  });
  test('only explicit public assets are registered, with no path-controlled file lookup', () => {
    const assets = [...routes.keys()].filter((p) => p.startsWith('/api/dsh-fleet/assets/'));
    assert.equal(assets.length, 4);
    assert.equal(routes.has('/api/dsh-fleet/assets/../config.json'), false);
    assert.equal(routes.has('/api/dsh-fleet/assets/config.json'), false);
  });
  test('status supplies the installed plugin version for the settings page', () => {
    const result = request('/api/dsh-fleet/status');
    const status = JSON.parse(result.body);
    assert.equal(status.enrolled, false);
    assert.equal(status.pluginVersion, JSON.parse(readFileSync(new URL('./package.json', import.meta.url))).version);
  });
  console.log(`\n结果：${pass} 通过`);
} finally {
  for (const dispose of disposers.reverse()) dispose();
  rmSync(home, { recursive: true, force: true });
}
