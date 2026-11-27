// 通过宿主的 join、状态与同步入口验证 Provider 应用结果，不直接调用内部 helper。
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import os from 'node:os';
import path from 'node:path';
import { encodeJoinKey } from './src/join-key.mjs';
import { providerRefName } from './src/dsh-apply.mjs';

const root = mkdtempSync(path.join(os.tmpdir(), 'fleet-provider-sync-'));
const home = path.join(root, 'enrollment');
mkdirSync(home);
process.env.DSH_FLEET_HOME = home;
const { apply } = await import('./src/dsh-plugin.mjs');
const saved = { fetch: globalThis.fetch, setTimeout: globalThis.setTimeout, setInterval: globalThis.setInterval };
const configPath = path.join(home, 'config.json');
const baseline = '- id: llm-pi-ai\n  name: "@deepseek-ai/dsh-llm-pi-ai"\n  config:\n    providers:\n      other:\n        apiKeyEnv: OTHER_KEY\n';
let pass = 0, fail = 0, number = 0;

async function test(name, work) {
  rmSync(configPath, { force: true });
  const dir = path.join(root, `profile-${++number}`);
  mkdirSync(dir);
  const patchPath = path.join(dir, 'cordis.patch.yml');
  writeFileSync(patchPath, baseline);
  const ref = providerRefName('dshfleet', path.basename(dir));
  const keys = new Map([['OTHER_KEY', 'other']]);
  const routes = new Map(), effects = [], timers = {}, queries = [];
  let version = 'v1', modelMode = 'free', allowedModels = [], catalog = ['model-a', 'model-b'];
  let directoryFailure = false, setFailure = false, malformed = false, deviceToken = 'device-1';
  let permissions = ['view'];
  const auth = () => ({ employee: 'member', permissions });
  const snapshot = () => ({ ok: true, configVersion: version,
    config: { proxyBaseUrl: 'http://gateway/v1', modelMode, allowedModels }, auth: auth() });
  const ctx = {
    get(name) { return name === 'profileContext' ? { name: path.basename(dir), dir, patchPath } : null; },
    effect(work) { const dispose = work(); if (dispose) effects.push(dispose); },
    inject(_names, work) { work(ctx); },
    webServer: { register(route) { routes.set(route.path, route.handler); return () => routes.delete(route.path); } },
    credentials: {
      async set(name, key) { if (setFailure) throw new Error('credential write failed'); keys.set(name, key); },
      async unset(name) { keys.delete(name); },
    },
  };
  globalThis.setTimeout = (work, ms, ...args) => ms === 500 ? (timers.kick = work, 0) : saved.setTimeout(work, ms, ...args);
  globalThis.setInterval = (work, ms, ...args) => ms === 60000 ? (timers.tick = work, 0) : saved.setInterval(work, ms, ...args);
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname === '/api/agent/join') return Response.json({ ...snapshot(), deviceId: 1, deviceToken,
      gateway: { baseUrl: 'http://gateway/v1', apiKey: `${deviceToken}-gateway-key` }, employee: { username: 'member' } });
    if (parsed.pathname === '/api/agent/config') {
      queries.push(parsed.searchParams.get('appliedVersion'));
      return Response.json(parsed.searchParams.get('appliedVersion') === version
        ? { ok: true, changed: false, configVersion: version } : { ...snapshot(), changed: true });
    }
    if (parsed.pathname === '/api/agent/quota') return Response.json({ ok: true, auth: auth() });
    if (parsed.pathname === '/v1/models') return directoryFailure ? new Response('{}', { status: 502 })
      : Response.json(malformed ? {} : { data: catalog.map((id) => ({ id })) });
    throw new Error(`Unexpected request: ${url}`);
  };
  const invoke = (route, body) => new Promise((resolve, reject) => {
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
    const res = { writeHead() {}, end(text) { resolve(JSON.parse(text)); } };
    Promise.resolve(routes.get(route)(req, res)).catch(reject);
  });
  const status = () => invoke('/api/dsh-fleet/status');
  const until = async (predicate) => {
    for (let i = 0; i < 100; i++) {
      if (await predicate(await status())) return;
      await new Promise((resolve) => saved.setTimeout(resolve, 5));
    }
    throw new Error('Provider state did not settle');
  };
  const f = {
    dir, patchPath, ref, keys, queries, status, until, invoke,
    join: () => invoke('/api/dsh-fleet/join', { key: encodeJoinKey({ cp: 'http://control', key: 'join-key' }), force: true }),
    tick: () => timers.tick(),
    policy(nextVersion, mode, models = []) { version = nextVersion; modelMode = mode; allowedModels = models; },
    directoryFails(value = true) { directoryFailure = value; },
    credentialsFail(value = true) { setFailure = value; },
    malformedDirectory(value = true) { malformed = value; },
    catalog(value) { catalog = value; },
    permissions(value) { permissions = value; },
    newBinding() { deviceToken = 'device-2'; },
    restart() { for (const dispose of effects.splice(0).reverse()) dispose(); apply(ctx); },
  };
  try { apply(ctx); await work(f); pass++; console.log(`  ✓ ${name}`); }
  catch (error) { fail++; console.log(`  ✗ ${name}\n${error.stack}`); }
  finally {
    for (const dispose of effects.reverse()) dispose();
    globalThis.fetch = saved.fetch; globalThis.setTimeout = saved.setTimeout; globalThis.setInterval = saved.setInterval;
  }
}

try {
  await test('首次目录失败保持待应用；join 不报已生效，恢复后才确认版本', async (f) => {
    f.directoryFails();
    const joined = await f.join();
    assert.equal(joined.ok, true); assert.equal(joined.applied, false); assert.match(joined.note, /目录|重试/);
    const state = await f.status();
    assert.equal(state.configVersion, 'v1'); assert.equal(state.appliedVersion, null);
    assert.equal(state.provider.phase, 'pending'); assert.equal(state.provider.appliedAt, null);
    assert.equal(readFileSync(f.patchPath, 'utf8'), baseline); assert.equal(f.keys.has(f.ref), false);
    const received = JSON.parse(readFileSync(configPath, 'utf8'));
    assert.equal(received.configVersion, 'v1'); assert.equal(received.appliedVersion, undefined);
    f.directoryFails(false); f.tick(); await f.until((s) => s.appliedVersion === 'v1');
    assert.deepEqual((await f.status()).provider.models, ['model-a', 'model-b']);
  });
  await test('凭据写入失败不确认版本；下一轮仍请求完整配置并可恢复', async (f) => {
    f.credentialsFail();
    const joined = await f.join();
    assert.equal(joined.applied, false); assert.match(joined.note, /credential write failed/);
    assert.equal((await f.status()).appliedVersion, null);
    f.credentialsFail(false); f.tick(); await f.until((s) => s.appliedVersion === 'v1');
    assert.deepEqual(f.queries.slice(0, 2), ['', '']);
    assert.equal(f.keys.get(f.ref), 'device-1-gateway-key');
  });
  await test('成功目录跨重启保留；不可达时按新策略过滤，恢复后重新发现模型', async (f) => {
    assert.equal((await f.join()).applied, true);
    f.restart(); f.directoryFails(); f.policy('v2', 'allowlist', ['model-a']);
    f.tick(); await f.until((s) => s.appliedVersion === 'v2');
    let state = await f.status();
    assert.deepEqual(state.provider.models, ['model-a']); assert.equal(state.modelsStale, true);
    assert.deepEqual(state.gatewayCatalog, ['model-a', 'model-b']);
    assert.doesNotMatch(readFileSync(f.patchPath, 'utf8'), /id: model-b/);
    f.policy('v3', 'free'); f.tick(); await f.until((s) => s.appliedVersion === 'v3');
    assert.deepEqual((await f.status()).provider.models, ['model-a', 'model-b']);
    f.directoryFails(false); f.catalog(['model-c']); f.tick();
    await f.until((s) => s.modelsStale === false && s.provider.models[0] === 'model-c');
    state = await f.status(); assert.deepEqual(state.gatewayCatalog, ['model-c']);
  });
  await test('首次真实空目录可应用；之后失败仍保持空目录而非退回策略模型', async (f) => {
    f.catalog([]); f.policy('v1', 'allowlist', ['model-a']);
    assert.equal((await f.join()).applied, true);
    f.directoryFails(); f.tick(); await f.until((s) => s.modelsStale === true);
    assert.equal((await f.status()).appliedVersion, 'v1'); assert.deepEqual((await f.status()).provider.models, []);
  });
  await test('目录响应格式错误不清空已有模型', async (f) => {
    await f.join(); f.malformedDirectory(); f.tick(); await f.until((s) => s.modelsStale === true);
    assert.deepEqual((await f.status()).provider.models, ['model-a', 'model-b']);
  });
  await test('同一 Device 换凭据后不复用之前的目录和应用版本', async (f) => {
    await f.join(); f.directoryFails(); f.newBinding();
    assert.equal((await f.join()).applied, false);
    const state = await f.status();
    assert.equal(state.appliedVersion, null); assert.equal(state.gatewayCatalog, null);
    assert.deepEqual(state.provider.models, []);
  });
  await test('配置版本不变时仍刷新 Member 的 Permission', async (f) => {
    await f.join(); f.permissions(['view', 'channels:write']); f.tick();
    await f.until((s) => s.permissions.includes('channels:write'));
    assert.equal((await f.status()).appliedVersion, 'v1');
  });
  await test('解绑清理应用结果和缓存；重新接入时目录失败不能借用旧结果', async (f) => {
    await f.join(); const cachePath = path.join(f.dir, '.dsh-fleet-provider.json');
    assert.equal(existsSync(cachePath), true);
    assert.equal((await f.invoke('/api/dsh-fleet/unbind')).ok, true);
    assert.equal(existsSync(cachePath), false); assert.equal(f.keys.has(f.ref), false);
    assert.equal(readFileSync(f.patchPath, 'utf8'), baseline); assert.equal(f.keys.get('OTHER_KEY'), 'other');
    assert.equal((await f.status()).appliedVersion, null);
    f.directoryFails(); assert.equal((await f.join()).applied, false);
  });
} finally { rmSync(root, { recursive: true, force: true }); }
console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exitCode = fail ? 1 : 0;
