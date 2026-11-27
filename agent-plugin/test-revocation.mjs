// 通过插件的宿主入口、同步定时器与可见状态验证吊销清理，避免只测 YAML helper。
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { Readable } from 'node:stream';
import os from 'node:os';
import path from 'node:path';
import { upsertProvider, providerRefName, ROUTE_ID } from './src/dsh-apply.mjs';
import { encodeJoinKey } from './src/join-key.mjs';

const tmp = mkdtempSync(path.join(os.tmpdir(), 'fleet-revocation-'));
const home = path.join(tmp, 'enrollment'); mkdirSync(home);
process.env.DSH_FLEET_HOME = home;
const { apply } = await import('./src/dsh-plugin.mjs');
const saved = { fetch: globalThis.fetch, setTimeout: globalThis.setTimeout, setInterval: globalThis.setInterval };
const baseline = '- id: llm-pi-ai\n  name: "@deepseek-ai/dsh-llm-pi-ai"\n  config:\n    providers:\n      other:\n        apiKeyEnv: OTHER_KEY\n';
const configPath = path.join(home, 'config.json');
let pass = 0, fail = 0, number = 0;
const response = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const test = async (name, work) => {
  const profileName = `profile-${++number}`;
  const dir = path.join(tmp, profileName); mkdirSync(dir);
  const patchPath = path.join(dir, 'cordis.patch.yml');
  const ref = providerRefName(ROUTE_ID, profileName);
  const original = upsertProvider(baseline, ROUTE_ID, { apiKeyEnv: ref, baseURL: 'http://gateway/v1', models: [{ id: 'model-a', name: 'model-a' }] }).text;
  writeFileSync(patchPath, original);
  writeFileSync(configPath, JSON.stringify({ controlPlane: 'http://control', deviceToken: 'old-device', appliedVersion: 'v1',
    auth: { employee: 'member', permissions: ['view'] }, gateway: { baseUrl: 'http://gateway/v1', apiKey: 'old-gateway-key' } }));
  const routes = new Map(), effects = [], timers = {}, keys = new Map([[ref, 'old-gateway-key'], ['OTHER_KEY', 'other']]), unsetCalls = [];
  let unsetFailures = 0;
  const ctx = {
    get(key) { return key === 'profileContext' ? { name: profileName, dir, patchPath } : null; },
    effect(fn) { const dispose = fn(); if (dispose) effects.push(dispose); },
    inject(_names, fn) { fn(ctx); },
    webServer: { register(route) { routes.set(route.path, route.handler); return () => routes.delete(route.path); } },
    credentials: { async set(name, key) { keys.set(name, key); }, async unset(name) {
      unsetCalls.push(name); if (unsetFailures-- > 0) throw new Error('credentials unavailable'); keys.delete(name);
    } },
  };
  globalThis.setTimeout = (fn, ms, ...args) => ms === 500 ? (timers.kick = fn, 0) : saved.setTimeout(fn, ms, ...args);
  globalThis.setInterval = (fn, ms, ...args) => ms === 60000 ? (timers.tick = fn, 0) : saved.setInterval(fn, ms, ...args);
  globalThis.fetch = async () => response(401, { error: 'REVOKED: 管理员吊销了设备' });
  const invoke = (route, body) => new Promise((resolve, reject) => {
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
    const res = { writeHead() {}, end(text) { resolve(JSON.parse(text)); } };
    Promise.resolve(routes.get(route)(req, res)).catch(reject);
  });
  const status = () => invoke('/api/dsh-fleet/status');
  const until = async (check) => {
    for (let i = 0; i < 100; i++) { if (await check()) return; await new Promise((r) => saved.setTimeout(r, 5)); }
    throw new Error('同步未完成');
  };
  const f = { ctx, timers, keys, ref, unsetCalls, patchPath, original, invoke, status, until,
    failUnset(n) { unsetFailures = n; }, dispose() { for (const effect of effects.splice(0).reverse()) effect(); } };
  try { apply(ctx); await work(f); pass++; console.log(`  ✓ ${name}`); }
  catch (e) { fail++; console.log(`  ✗ ${name}\n${e.stack}`); }
  finally { f.dispose(); globalThis.fetch = saved.fetch; globalThis.setTimeout = saved.setTimeout; globalThis.setInterval = saved.setInterval; }
};

try {
  await test('Gateway 不可达时，管理清单仍显示本地待完成吊销状态', async (f) => {
    globalThis.fetch = async (url) => {
      const pathname = new URL(url).pathname;
      if (['/api/admin/models', '/api/admin/channels', '/api/admin/quota'].includes(pathname)) return response(502, { ok: false, error: 'Gateway unavailable' });
      if (pathname === '/api/admin/employees') return response(200, { ok: true, employees: [{ id: 1, username: 'member', has_active_join_key: 0 }] });
      if (pathname === '/api/admin/policies') return response(200, { ok: true, policies: [] });
      if (pathname === '/api/admin/roles') return response(200, { ok: true, roles: [] });
      if (pathname === '/api/admin/join/keys') return response(200, { ok: true, keys: [{ id: 1, employee_id: 1, pending_action: 'delete' }] });
      return response(502, { ok: false, error: 'Gateway unavailable' });
    };
    const team = await f.invoke('/api/dsh-fleet/admin/team');
    assert.equal(team.ok, true); assert.equal(team.gatewayUnavailable, true);
    assert.equal(team.employees[0].has_active_join_key, 0);
    assert.equal(team.join.keys[0].pending_action, 'delete');
  });
  await test('REVOKED 撤掉团队 Provider 和当前 profile 凭据，保留其他 Provider 与重新入网状态', async (f) => {
    f.timers.kick(); await f.until(async () => (await f.status()).lastError);
    assert.equal(readFileSync(f.patchPath, 'utf8'), baseline);
    assert.equal(f.keys.has(f.ref), false); assert.equal(f.keys.get('OTHER_KEY'), 'other');
    const state = await f.status(); assert.equal(state.revoked, true); assert.deepEqual(state.provider.models, []);
    const enrollment = JSON.parse(readFileSync(configPath, 'utf8'));
    assert.equal(enrollment.revoked, true); assert.equal(enrollment.gateway.apiKey, undefined); assert.equal(enrollment.auth, null);
    assert.equal(existsSync(configPath), true);
    f.timers.tick(); await f.until(() => f.unsetCalls.length === 2);
    assert.equal(readFileSync(f.patchPath, 'utf8'), baseline);
    // 宿主重启立刻知道已经吊销，不必等待首轮同步。
    f.dispose(); apply(f.ctx); assert.equal((await f.status()).revoked, true);
  });
  await test('明确的 Member 停用也撤掉 Provider 与凭据', async (f) => {
    globalThis.fetch = async () => response(403, { error: '成员已被停用，找管理员重新签发网关密钥' });
    f.timers.kick(); await f.until(async () => (await f.status()).lastError);
    assert.equal(readFileSync(f.patchPath, 'utf8'), baseline); assert.equal(f.keys.has(f.ref), false);
  });
  await test('网络失败和普通 401 不清理本机 Provider', async (f) => {
    globalThis.fetch = async () => { throw new Error('connection refused'); };
    f.timers.kick(); await f.until(async () => (await f.status()).lastError);
    assert.equal(readFileSync(f.patchPath, 'utf8'), f.original); assert.equal(f.keys.get(f.ref), 'old-gateway-key');
    globalThis.fetch = async () => response(401, { error: '暂时无效，非明确吊销' });
    f.timers.tick(); await f.until(async () => /暂时无效/.test((await f.status()).lastError));
    assert.equal((await f.status()).revoked, false); assert.deepEqual(f.unsetCalls, []);
  });
  await test('credentials 清理失败后重启，控制面不可达仍按本地吊销标记重试', async (f) => {
    f.failUnset(1); f.timers.kick(); await f.until(async () => /credentials unavailable/.test((await f.status()).lastError));
    assert.equal((await f.status()).revoked, true); assert.equal(f.keys.has(f.ref), true);
    f.dispose(); apply(f.ctx);
    let fetched = false;
    globalThis.fetch = async () => { fetched = true; throw new Error('control plane unavailable'); };
    f.timers.kick(); await f.until(() => f.unsetCalls.length === 2 && !f.keys.has(f.ref));
    assert.equal(readFileSync(f.patchPath, 'utf8'), baseline);
    assert.equal(fetched, false);
  });
  await test('同步请求没有响应时会超时释放本地队列，仍能主动解绑', async (f) => {
    const timeout = AbortSignal.timeout;
    AbortSignal.timeout = () => timeout(20);
    try {
      globalThis.fetch = (_url, { signal }) => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
      f.timers.kick(); await f.until(async () => (await f.status()).lastError);
      assert.equal((await f.status()).revoked, false);
      assert.equal(readFileSync(f.patchPath, 'utf8'), f.original);
      assert.equal((await f.invoke('/api/dsh-fleet/unbind')).ok, true);
      assert.equal(readFileSync(f.patchPath, 'utf8'), baseline);
      assert.equal(f.keys.has(f.ref), false);
    } finally { AbortSignal.timeout = timeout; }
  });
  await test('旧同步与重新 Enroll 串行，旧吊销清理不会删掉新凭据', async (f) => {
    let release, entered;
    const waiting = new Promise((r) => { release = r; });
    const started = new Promise((r) => { entered = r; });
    let first = true;
    globalThis.fetch = async (url) => {
      if (String(url).includes('/api/agent/config') && first) { first = false; entered(); await waiting; return response(401, { error: 'REVOKED: old' }); }
      if (String(url).endsWith('/api/agent/join')) return response(200, { ok: true, deviceToken: 'new-device', deviceId: 2,
        employee: { username: 'member' }, gateway: { baseUrl: 'http://gateway/v1', apiKey: 'new-gateway-key' }, configVersion: 'v2' });
      if (String(url).includes('/api/agent/config')) return response(200, { ok: true, changed: true, configVersion: 'v2',
        config: { proxyBaseUrl: 'http://gateway/v1', modelMode: 'allowlist', allowedModels: ['model-a'] },
        auth: { employee: 'member', permissions: ['view'] } });
      if (String(url).endsWith('/v1/models')) return response(200, { data: [{ id: 'model-a' }] });
      throw new Error('unexpected URL: ' + url);
    };
    f.timers.kick(); await started;
    const joining = f.invoke('/api/dsh-fleet/join', { key: encodeJoinKey({ cp: 'http://control', key: 'new-join-key' }), force: true });
    release(); assert.equal((await joining).ok, true);
    assert.equal(f.keys.get(f.ref), 'new-gateway-key'); assert.equal((await f.status()).revoked, false);
    assert.match(readFileSync(f.patchPath, 'utf8'), /dshfleet:/);
    assert.equal(JSON.parse(readFileSync(configPath, 'utf8')).deviceToken, 'new-device');
  });
} finally { rmSync(tmp, { recursive: true, force: true }); }
console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exitCode = fail ? 1 : 0;
