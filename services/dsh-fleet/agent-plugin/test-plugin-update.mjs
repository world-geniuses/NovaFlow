import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { createPluginUpdater, releasePackage } from './src/plugin-update.mjs';

const home = await mkdtemp(path.join(os.tmpdir(), 'fleet-update-test-'));
let passed = 0;
const check = async (name, run) => { await run(); passed++; console.log(`  ✓ ${name}`); };
const bytes = Buffer.from('a verified bundle fixture');
const version = '0.2.0';
const filename = `dsh-fleet-agent-${version}.tgz`;
const base = `https://github.com/Prokint/dsh-fleet/releases/download/fleet-agent-v${version}/`;
const release = {
  tag_name: `fleet-agent-v${version}`, draft: false, prerelease: false,
  assets: [
    { name: filename, size: bytes.length, browser_download_url: base + filename },
    { name: filename + '.sha256', size: 96, browser_download_url: base + filename + '.sha256' },
  ],
};
const manifest = { name: 'dsh-fleet-agent', version, dsh: { bundle: { patch: './cordis.yml' } } };
function fixture(id, { application = 'applied', badChecksum = false, packageName = manifest.name, missing = false, unavailable = false, delay = false, bundleBytes = bytes, useRealInspector = false } = {}) {
  let calls = 0, installed;
  const manager = { async installBundle(file, options) { calls++; installed = file; assert.equal(options.enabled, true); assert.equal(options.approvedBuilds, undefined); assert.ok(options.requestId); return { application, bundle: manifest.name }; } };
  const getManager = () => unavailable ? null : manager;
  const updater = createPluginUpdater({ statePath: path.join(home, id, 'state.json'), currentVersion: '0.1.0', getManager,
    async fetchImpl(url) {
      if (delay) await new Promise((resolve) => setTimeout(resolve, 5));
      if (url.endsWith('/releases/latest')) return missing ? new Response('{}', { status: 404 }) : Response.json({ ...release, assets: [{ ...release.assets[0], size: bundleBytes.length }, release.assets[1]] });
      if (url.endsWith('.sha256')) return new Response(`${badChecksum ? '0'.repeat(64) : createHash('sha256').update(bundleBytes).digest('hex')}  ${filename}\n`);
      return new Response(bundleBytes);
    },
    ...useRealInspector ? {} : { async inspectArchive(file) { assert.deepEqual(await readFile(file), bundleBytes); return { ...manifest, name: packageName }; } },
  });
  return { updater, get calls() { return calls; }, get installed() { return installed; }, getManager };
}
try {
  await check('install only the verified Fleet bundle and retain the archive for future pnpm operations', async () => {
    const f = fixture('success'); await f.updater.start(); const result = await f.updater.wait();
    assert.equal(result.phase, 'complete'); assert.equal(f.calls, 1);
    assert.deepEqual(await readFile(f.installed), bytes);
    assert.ok(f.installed.includes('.dsh-fleet-updates'));
    assert.equal(JSON.parse(await readFile(path.join(home, 'success/state.json'))).phase, 'complete');
  });
  await check('the real tar inspection validates a packaged manifest before handing it to DSH', async () => {
    const folder = path.join(home, 'archive-input'); await mkdir(path.join(folder, 'package'), { recursive: true });
    await writeFile(path.join(folder, 'package/package.json'), JSON.stringify(manifest));
    await writeFile(path.join(folder, 'package/cordis.yml'), '[]\n');
    const archive = path.join(home, 'fixture.tgz');
    execFileSync('tar', ['-czf', archive, '-C', folder, 'package']);
    const f = fixture('real-inspect', { bundleBytes: await readFile(archive), useRealInspector: true });
    await f.updater.start(); assert.equal((await f.updater.wait()).phase, 'complete'); assert.equal(f.calls, 1);
  });
  await check('duplicate clicks and live reload share one update job with the current runtime version', async () => {
    const f = fixture('reload', { delay: true });
    await Promise.all([f.updater.start(), f.updater.start()]);
    const rebound = createPluginUpdater({ statePath: path.join(home, 'reload/state.json'), currentVersion: '0.1.1', getManager: f.getManager });
    await rebound.start(); await rebound.wait();
    assert.equal(f.calls, 1); assert.equal((await rebound.status()).currentVersion, '0.1.1');
  });
  await check('a missing release never claims success or invokes installation', async () => {
    const f = fixture('missing', { missing: true }); await f.updater.start();
    assert.equal((await f.updater.wait()).phase, 'no-release'); assert.equal(f.calls, 0);
  });
  await check('checksum or manifest mismatch prevents installation', async () => {
    for (const options of [{ badChecksum: true }, { packageName: 'another-plugin' }]) {
      const f = fixture('invalid-' + JSON.stringify(options), options); await f.updater.start();
      assert.equal((await f.updater.wait()).phase, 'failed'); assert.equal(f.calls, 0);
    }
  });
  await check('restart-required and failed install outcomes are not reported as live completion', async () => {
    for (const [application, phase] of [['restart-required', 'restart-required'], ['failed', 'failed'], ['overridden', 'failed']]) {
      const f = fixture(application, { application }); await f.updater.start(); assert.equal((await f.updater.wait()).phase, phase);
    }
  });
  await check('release sources cannot redirect the installation to another repository or package', async () => {
    assert.throws(() => releasePackage({ ...release, prerelease: true }));
    assert.throws(() => releasePackage({ ...release, assets: [{ ...release.assets[0], browser_download_url: 'https://example.org/' + filename }, release.assets[1]] }));
    assert.throws(() => releasePackage({ ...release, assets: [release.assets[0]] }));
  });
  await check('unavailable managers and interrupted jobs remain recoverable without installation', async () => {
    const f = fixture('unavailable', { unavailable: true }); await assert.rejects(f.updater.start(), /未提供插件安装管理器/);
    assert.equal(f.calls, 0);
    const statePath = path.join(home, 'interrupted.json'); await writeFile(statePath, JSON.stringify({ phase: 'installing' }));
    const restored = createPluginUpdater({ statePath, currentVersion: '0.1.0', getManager: () => null });
    assert.equal((await restored.status()).phase, 'interrupted');
  });
  console.log(`\n结果：${passed} 通过`);
} finally { await rm(home, { recursive: true, force: true }); }
