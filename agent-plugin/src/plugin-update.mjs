// Update this bundle only from this project's published, stable GitHub releases.
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, rename, rm, writeFile, mkdir, copyFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const UPDATE_REPOSITORY = 'Prokint/dsh-fleet';
const PACKAGE = 'dsh-fleet-agent';
const RELEASE_API = `https://api.github.com/repos/${UPDATE_REPOSITORY}/releases/latest`;
const MAX_BYTES = 32 * 1024 * 1024;
const BUSY = new Set(['checking', 'downloading', 'installing']);
const runFile = promisify(execFile);
// A bundle can unload itself during installation. Keep its job across that live reload.
const liveJobs = globalThis[Symbol.for('dsh-fleet.plugin-updates')] ??= new Map();

function newer(next, current) {
  const a = next.split('.').map(Number), b = current.split('-')[0].split('.').map(Number);
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return current.includes('-');
}
export function releasePackage(release) {
  if (release.draft || release.prerelease) throw new Error('发布源没有可用的稳定版本');
  const version = /^(?:fleet-agent-)?v?(\d+\.\d+\.\d+)$/.exec(release.tag_name || '')?.[1];
  if (!version) throw new Error('发布版本号不符合插件版本格式');
  const filename = `${PACKAGE}-${version}.tgz`;
  const archive = release.assets?.find((asset) => asset.name === filename);
  const checksum = release.assets?.find((asset) => asset.name === `${filename}.sha256`);
  if (!archive || !checksum) throw new Error('该发布缺少插件安装包或校验文件');
  for (const asset of [archive, checksum]) {
    const url = new URL(asset.browser_download_url);
    const expectedPath = `/${UPDATE_REPOSITORY}/releases/download/${encodeURIComponent(release.tag_name)}/${asset.name}`;
    if (url.protocol !== 'https:' || url.hostname !== 'github.com' || url.pathname !== expectedPath || url.search || url.hash || url.username || url.password) throw new Error('插件发布包地址不属于指定的 GitHub 发布源');
  }
  if (!(archive.size > 0 && archive.size <= MAX_BYTES) || !(checksum.size > 0 && checksum.size <= 1024)) throw new Error('插件发布包大小超出限制');
  return { version, filename, archive, checksum };
}
async function responseBytes(response, limit) {
  if (!response.ok) throw new Error(`发布源请求失败（HTTP ${response.status}）`);
  const chunks = []; let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > limit) throw new Error('发布源返回的文件超出大小限制');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export function createPluginUpdater({ statePath, currentVersion, getManager, fetchImpl = fetch, inspectArchive = async (filename) => {
  try {
    const result = await runFile('tar', ['-xOf', filename, 'package/package.json'], { maxBuffer: 64 * 1024, timeout: 10_000 });
    return JSON.parse(result.stdout);
  } catch (error) {
    throw new Error(error.code === 'ENOENT' ? '本机缺少 tar 工具，无法校验插件安装包。' : '插件安装包缺少有效的 package.json，未安装。');
  }
} }) {
  let runtimeVersion = currentVersion, managerProvider = getManager;
  let state = { phase: 'idle', currentVersion, source: `https://github.com/${UPDATE_REPOSITORY}/releases` };
  let task = null;
  const loaded = readFile(statePath, 'utf8').then((raw) => {
    const saved = JSON.parse(raw);
    state = { ...state, ...saved, currentVersion };
    if (BUSY.has(state.phase) && !liveJobs.has(statePath)) state = { ...state, phase: 'interrupted', message: '上次更新被中断，请重新点击一键更新。' };
  }).catch(() => {});
  const save = async (patch) => {
    state = { ...state, ...patch, updatedAt: new Date().toISOString() };
    await mkdir(path.dirname(statePath), { recursive: true });
    const temp = `${statePath}.${randomUUID()}.tmp`;
    try { await writeFile(temp, JSON.stringify(state), { mode: 0o600 }); await rename(temp, statePath); }
    finally { await rm(temp, { force: true }); }
  };
  const request = (url, timeout = 15_000) => fetchImpl(url, { headers: { accept: 'application/vnd.github+json', 'user-agent': PACKAGE }, signal: AbortSignal.timeout(timeout) });
  const work = async (manager) => {
    let dir;
    try {
      const response = await request(RELEASE_API);
      if (response.status === 404) { await save({ phase: 'no-release', message: '未找到可访问的插件发布包，当前版本保持不变。可能尚未发布，或仓库为私有；当前更新器尚不支持 GitHub 认证下载。' }); return; }
      const release = JSON.parse((await responseBytes(response, 512 * 1024)).toString('utf8'));
      const pkg = releasePackage(release);
      if (!newer(pkg.version, runtimeVersion)) { await save({ phase: 'up-to-date', targetVersion: pkg.version, message: '当前已是最新发布版本。' }); return; }
      await save({ phase: 'downloading', targetVersion: pkg.version, message: `正在下载 ${pkg.version} 并校验安装包…` });
      const checksumText = (await responseBytes(await request(pkg.checksum.browser_download_url), 1024)).toString('utf8');
      const expected = /^([a-f\d]{64})\s+\*?([^\r\n]+)\s*$/i.exec(checksumText);
      if (!expected || expected[2].trim() !== pkg.filename) throw new Error('发布包校验文件格式不正确');
      const archive = await responseBytes(await request(pkg.archive.browser_download_url, 60_000), MAX_BYTES);
      if (archive.length !== pkg.archive.size || createHash('sha256').update(archive).digest('hex') !== expected[1].toLowerCase()) throw new Error('插件安装包校验失败，未安装');
      dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-fleet-update-'));
      const filename = path.join(dir, pkg.filename);
      await writeFile(filename, archive, { mode: 0o600 });
      const manifest = await inspectArchive(filename);
      if (manifest.name !== PACKAGE || manifest.version !== pkg.version || manifest.dsh?.bundle?.patch !== './cordis.yml') throw new Error('安装包的插件名称、版本或 DSH Bundle 配置不匹配');
      // pnpm retains a file: dependency. Keep the verified archive in this profile,
      // rather than deleting the file it needs for later installs or rollback.
      const cache = path.join(path.dirname(statePath), '.dsh-fleet-updates');
      await mkdir(cache, { recursive: true });
      const cachedFile = path.join(cache, pkg.filename);
      const stagedFile = `${cachedFile}.${randomUUID()}.tmp`;
      try { await copyFile(filename, stagedFile); await rename(stagedFile, cachedFile); }
      finally { await rm(stagedFile, { force: true }); }
      await save({ phase: 'installing', message: `正在通过 DSH 安装 ${pkg.version}…` });
      // DSH retains its compatibility and build-script approval checks; never auto-approve scripts.
      const result = await manager.installBundle(cachedFile, { enabled: true, requestId: randomUUID() });
      if (result.application !== 'applied' && result.application !== 'restart-required') {
        const message = result.pendingBuilds?.length ? '更新需要批准安装脚本，请到 DSH 插件管理中处理。'
          : result.error?.code === 'incompatible-version' ? '新版本与当前 DSH 不兼容，请先更新 DSH。'
          : result.application === 'overridden' ? '更新被更高优先级配置覆盖，请检查 DSH 插件管理。'
          : 'DSH 未完成插件更新，请检查插件管理中的安装结果后重试。';
        throw new Error(message);
      }
      if (result.bundle !== PACKAGE) throw new Error('DSH 返回的更新目标与本插件不一致，请检查插件管理。');
      await save({ phase: result.application === 'restart-required' ? 'restart-required' : 'complete', message: result.application === 'restart-required' ? `已安装 ${pkg.version}，重启 DSH 后生效。` : `已更新到 ${pkg.version}。` });
    } catch (error) {
      await save({ phase: 'failed', message: String(error.message || error) }).catch(() => { state = { ...state, phase: 'failed', message: '无法保存更新进度，请检查本机文件权限。' }; });
    } finally { if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {}); }
  };
  const updater = {
    async status() {
      await loaded;
      const running = liveJobs.get(statePath);
      if (running && running !== updater) return { ...await running.status(), available: Boolean(managerProvider()?.installBundle), currentVersion: runtimeVersion };
      if (!task) {
        try {
          state = { ...state, ...JSON.parse(await readFile(statePath, 'utf8')) };
          if (BUSY.has(state.phase)) state = { ...state, phase: 'interrupted', message: '上次更新被中断，请重新点击一键更新。' };
        } catch { /* A new profile has no previous update state. */ }
      }
      return { ...state, available: Boolean(managerProvider()?.installBundle), currentVersion: runtimeVersion };
    },
    async start() {
      await loaded;
      const running = liveJobs.get(statePath);
      if (running && running !== updater) return running.status();
      if (task) return { ...state };
      const manager = managerProvider();
      if (!manager?.installBundle) throw new Error('当前 DSH 未提供插件安装管理器，请先更新 DSH。');
      // Assign the lock before the first asynchronous filesystem operation.
      task = (async () => {
        try { await save({ phase: 'checking', targetVersion: null, message: '正在检查 GitHub 发布版本…' }); await work(manager); }
        catch { state = { ...state, phase: 'failed', message: '无法保存更新进度，请检查本机文件权限。' }; }
        finally { task = null; if (liveJobs.get(statePath) === updater) liveJobs.delete(statePath); }
      })();
      liveJobs.set(statePath, updater);
      // Wait for the initial persisted state, not for a download/install that can unload this plugin.
      await new Promise((resolve) => setImmediate(resolve));
      return { ...state };
    },
    async wait() {
      const running = liveJobs.get(statePath);
      if (running && running !== updater) await running.wait();
      await task;
      return updater.status();
    },
  };
  return updater;
}
