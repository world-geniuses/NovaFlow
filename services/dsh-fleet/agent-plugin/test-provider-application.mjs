// module 的 interface 同时面向宿主与 tests；使用真实临时 profile、凭据 adapter 与目录 adapter。
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createProviderApplication } from './src/provider-application.mjs';

const root = mkdtempSync(path.join(os.tmpdir(), 'fleet-provider-application-'));
let pass = 0, fail = 0, number = 0;
const enrollment = (version = 'v1', baseUrl = 'http://gateway/v1') => ({
  controlPlane: 'http://control', deviceToken: 'private-device-secret', deviceId: 1,
  gateway: { baseUrl, apiKey: 'private-gateway-secret' }, configVersion: version,
  policy: { config: { proxyBaseUrl: baseUrl, modelMode: 'free', allowedModels: [] } },
});
const fixture = () => {
  const dir = path.join(root, `profile-${++number}`); mkdirSync(dir);
  const profile = { name: path.basename(dir), dir, patchPath: path.join(dir, 'cordis.patch.yml') };
  writeFileSync(profile.patchPath, '[]\n');
  const statePath = path.join(dir, '.dsh-fleet-provider.json');
  const keys = new Map();
  let offline = false, failSet = false, failUnset = false;
  let directory = [{ id: 'model-a' }, { id: 'model-b' }];
  const credentials = {
    async set(ref, key) { if (failSet) throw new Error('set failed'); keys.set(ref, key); },
    async unset(ref) { if (failUnset) throw new Error('unset failed'); keys.delete(ref); },
  };
  const make = () => createProviderApplication({ profile, getCredentials: () => credentials,
    fetchImpl: async () => {
      if (offline) throw new DOMException('directory timed out', 'TimeoutError');
      return Response.json({ data: directory });
    },
  });
  return { profile, keys, statePath, make, application: make(),
    directory(value) { directory = value; },
    offline(value = true) { offline = value; },
    failSet(value = true) { failSet = value; }, failUnset(value = true) { failUnset = value; },
  };
};
const test = async (name, work) => {
  try { await work(); pass++; console.log(`  ✓ ${name}`); }
  catch (error) { fail++; console.log(`  ✗ ${name}\n${error.stack}`); }
};

try {
  await test('完成记录按 profile 独立，旧入网 appliedVersion 不等于已应用', async () => {
    const a = fixture(), b = fixture(); const current = enrollment();
    await a.application.apply(current); b.offline();
    const legacy = { ...current, configVersion: undefined, appliedVersion: 'v1' };
    assert.equal(b.application.status(legacy).appliedVersion, null);
    assert.equal((await b.application.apply(legacy)).applied, false);
    assert.equal(a.application.status(current).appliedVersion, 'v1');
    assert.notEqual(a.application.status(current).ref, b.application.status(current).ref);
    assert.equal(readFileSync(b.profile.patchPath, 'utf8'), '[]\n');
  });
  await test('Gateway 地址改变且目录不可达时，旧目录不能用于新入口', async () => {
    const f = fixture(); await f.application.apply(enrollment()); f.offline();
    const moved = enrollment('v1', 'http://other-gateway/v1');
    assert.equal((await f.application.apply(moved)).applied, false);
    assert.equal(f.application.status(moved).appliedVersion, null);
    assert.equal(f.application.status(moved).catalog, null);
  });
  await test('新身份的状态读取不能把进行中的旧目录写入标记成新身份缓存', async () => {
    const f = fixture(); let release, entered;
    const waiting = new Promise((resolve) => { release = resolve; });
    const started = new Promise((resolve) => { entered = resolve; });
    const application = createProviderApplication({ profile: f.profile,
      getCredentials: () => ({ async set() {} }),
      async fetchImpl() { entered(); await waiting; return Response.json({ data: [{ id: 'old-model' }] }); },
    });
    const old = enrollment(), current = { ...enrollment(), deviceToken: 'new-device' };
    const applying = application.apply(old); await started;
    assert.equal(application.status(current).catalog, null);
    release(); await applying;
    assert.equal(application.status(old).appliedVersion, 'v1');
    assert.equal(application.status(current).catalog, null);
    assert.equal(f.make().status(current).appliedVersion, null);
  });
  await test('撤回等待进行中的应用完成，不让目录请求结束后重新写回 Provider', async () => {
    const f = fixture(); let release, entered;
    const waiting = new Promise((resolve) => { release = resolve; });
    const started = new Promise((resolve) => { entered = resolve; });
    const application = createProviderApplication({ profile: f.profile,
      getCredentials: () => ({ async set(ref, key) { f.keys.set(ref, key); }, async unset(ref) { f.keys.delete(ref); } }),
      async fetchImpl() { entered(); await waiting; return Response.json({ data: [{ id: 'model-a' }] }); },
    });
    const applying = application.apply(enrollment()); await started;
    const withdrawing = application.withdraw(); release();
    await applying; await withdrawing;
    assert.equal(readFileSync(f.profile.patchPath, 'utf8'), '[]\n');
    assert.equal(existsSync(f.statePath), false); assert.equal(f.keys.size, 0);
  });
  await test('缓存重启可用，不保存明文凭据；目录超时按当前策略过滤', async () => {
    const f = fixture(); await f.application.apply(enrollment());
    const stored = readFileSync(f.statePath, 'utf8');
    assert.ok(!stored.includes('private-device-secret') && !stored.includes('private-gateway-secret'));
    if (process.platform !== 'win32') assert.equal(statSync(f.statePath).mode & 0o777, 0o600);
    f.offline(); const restarted = f.make(); const current = enrollment('v2');
    current.policy.config = { ...current.policy.config, modelMode: 'allowlist', allowedModels: ['model-a', 'never-seen'] };
    const result = await restarted.apply(current);
    assert.equal(result.applied, true); assert.equal(result.modelsStale, true);
    assert.deepEqual(result.models, ['model-a']); assert.match(result.catalogError, /timed out/);
  });
  await test('畸形目录条目保留完整历史目录，并按当前策略应用；重启断网仍可回退', async () => {
    const f = fixture(); await f.application.apply(enrollment());
    const current = enrollment('v2');
    current.policy.config = { ...current.policy.config, modelMode: 'allowlist', allowedModels: ['model-a'] };
    for (const invalid of [null, {}, { id: 42 }, { id: '' }, { id: '   ' }]) {
      for (const directory of [[invalid], [{ id: 'model-c' }, invalid]]) {
        f.directory(directory);
        const result = await f.application.apply(current);
        assert.equal(result.applied, true); assert.equal(result.modelsStale, true);
        assert.match(result.catalogError, /格式无效/);
        assert.deepEqual(result.catalog, ['model-a', 'model-b']);
        assert.deepEqual(result.models, ['model-a']);
        assert.deepEqual(JSON.parse(readFileSync(f.statePath, 'utf8')).catalog, ['model-a', 'model-b']);
        assert.match(readFileSync(f.profile.patchPath, 'utf8'), /id: model-a/);
        assert.doesNotMatch(readFileSync(f.profile.patchPath, 'utf8'), /id: model-b|id: model-c/);
      }
    }
    f.offline();
    const restored = await f.make().apply(enrollment('v3'));
    assert.equal(restored.modelsStale, true);
    assert.deepEqual(restored.models, ['model-a', 'model-b']);
  });
  await test('首次目录条目畸形时保持待应用，不写 Provider、凭据或缓存', async () => {
    const f = fixture(); f.directory([null, {}, { id: 42 }]);
    const before = readFileSync(f.profile.patchPath, 'utf8');
    const result = await f.application.apply(enrollment());
    assert.equal(result.applied, false); assert.equal(result.phase, 'pending');
    assert.equal(result.appliedVersion, null); assert.equal(result.catalog, null);
    assert.equal(result.modelsStale, true); assert.match(result.catalogError, /格式无效/);
    assert.equal(readFileSync(f.profile.patchPath, 'utf8'), before);
    assert.equal(f.keys.size, 0); assert.equal(existsSync(f.statePath), false);
  });
  await test('合法空目录清空旧模型并持久化；畸形响应回退到已确认的空目录', async () => {
    const f = fixture(); await f.application.apply(enrollment()); f.directory([]);
    const empty = await f.application.apply(enrollment('v2'));
    assert.equal(empty.applied, true); assert.equal(empty.modelsStale, false);
    assert.deepEqual(empty.catalog, []); assert.deepEqual(empty.models, []);
    assert.doesNotMatch(readFileSync(f.profile.patchPath, 'utf8'), /id: model-a|id: model-b/);
    assert.deepEqual(JSON.parse(readFileSync(f.statePath, 'utf8')).catalog, []);
    f.directory([{ id: 'model-c' }, null]);
    const fallback = await f.make().apply(enrollment('v3'));
    assert.equal(fallback.applied, true); assert.equal(fallback.modelsStale, true);
    assert.deepEqual(fallback.catalog, []); assert.deepEqual(fallback.models, []);
  });
  await test('已有成功版本之后的凭据失败，不把新版本记为完成，重启后可重试', async () => {
    const f = fixture(); await f.application.apply(enrollment()); f.failSet();
    await assert.rejects(f.application.apply(enrollment('v2')), /set failed/);
    assert.equal(f.application.status(enrollment('v2')).appliedVersion, 'v1');
    assert.equal(f.application.status(enrollment('v2')).phase, 'failed');
    const restarted = f.make(); assert.equal(restarted.status(enrollment('v2')).appliedVersion, 'v1');
    f.failSet(false); f.offline();
    assert.equal((await restarted.apply(enrollment('v2'))).appliedVersion, 'v2');
  });
  await test('Provider 文件写入失败不会确认版本，目录缓存保留以便重试', async () => {
    const f = fixture(); rmSync(f.profile.patchPath); mkdirSync(f.profile.patchPath);
    await assert.rejects(f.application.apply(enrollment()));
    assert.equal(f.application.status(enrollment()).appliedVersion, null);
    assert.equal(f.keys.size, 0);
    rmSync(f.profile.patchPath, { recursive: true }); f.offline();
    assert.equal((await f.application.apply(enrollment())).applied, true);
  });
  await test('完成记录无法落盘时不能确认新版本；文件问题解决后可重试', async () => {
    const f = fixture(); await f.application.apply(enrollment());
    rmSync(f.statePath); mkdirSync(f.statePath);
    await assert.rejects(f.application.apply(enrollment('v2')));
    assert.equal(f.application.status(enrollment('v2')).appliedVersion, 'v1');
    rmSync(f.statePath, { recursive: true });
    assert.equal((await f.application.apply(enrollment('v2'))).appliedVersion, 'v2');
  });
  await test('缓存损坏视为无历史目录，不能借用 Provider 文件声称应用成功', async () => {
    const f = fixture(); await f.application.apply(enrollment());
    writeFileSync(f.statePath, '{invalid-json'); f.offline(); const restarted = f.make();
    const before = readFileSync(f.profile.patchPath, 'utf8');
    assert.equal((await restarted.apply(enrollment())).applied, false);
    assert.equal(restarted.status(enrollment()).appliedVersion, null);
    assert.equal(readFileSync(f.profile.patchPath, 'utf8'), before);
  });
  await test('撤回的凭据清理失败也先丢弃目录与完成记录，重启后继续清理', async () => {
    const f = fixture(); await f.application.apply(enrollment()); f.failUnset();
    await assert.rejects(f.application.withdraw(), /unset failed/);
    assert.equal(existsSync(f.statePath), false); assert.equal(f.application.status(enrollment()).appliedVersion, null);
    assert.equal(readFileSync(f.profile.patchPath, 'utf8'), '[]\n');
    f.failUnset(false); assert.equal(await f.make().withdraw(), false); assert.equal(f.keys.size, 0);
  });
} finally { rmSync(root, { recursive: true, force: true }); }
console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exitCode = fail ? 1 : 0;
