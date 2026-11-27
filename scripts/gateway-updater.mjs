// 宿主执行更新；Control Plane 只有受认证的 IPC 入口，不持有 Docker socket 或 GitHub 密钥。
import http from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, readFile, writeFile, rename, rm, chmod } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { SERVER_REMOTE, gatewayReleases, serverFingerprint } from './server-release.mjs';
const exec = promisify(execFile);
const busyPhases = new Set(['checking', 'updating']);
export function createGatewayUpdater({ cwd, stateFile, run = (command, args) => exec(command, args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, timeout: command === process.execPath ? 20 * 60_000 : 60_000, maxBuffer: 2 * 1024 * 1024 }), now = () => new Date(), onUpdated = () => {} }) {
  let state = { enabled: true, phase: 'idle', currentRevision: null, available: false, latest: null }, task;
  const loaded = readFile(stateFile, 'utf8').then((raw) => { state = { ...state, ...JSON.parse(raw) }; if (busyPhases.has(state.phase)) state = { ...state, phase: 'interrupted', available: false, message: '上次操作被中断，请重新检测更新。' }; }).catch((e) => { if (e.code !== 'ENOENT') throw e; });
  const save = async (patch) => {
    state = { ...state, ...patch, updatedAt: now().toISOString() };
    await mkdir(path.dirname(stateFile), { recursive: true });
    const temporary = stateFile + '.tmp';
    await writeFile(temporary, JSON.stringify(state), { mode: 0o600 }); await rename(temporary, stateFile);
  };
  const git = async (...args) => (await run('git', args)).stdout.trim();
  const current = async () => {
    const deployment = JSON.parse(await readFile(path.join(cwd, '.dsh-fleet-deploy.json'), 'utf8'));
    if (!/^[a-f0-9]{40}$/.test(deployment.currentRevision)) throw new Error('当前部署版本不明确，拒绝更新');
    return deployment.currentRevision;
  };
  const inspect = async () => {
    const currentRevision = await current();
    const refs = await git('ls-remote', '--tags', SERVER_REMOTE, 'refs/tags/fleet-gateway-*');
    const latest = gatewayReleases(refs)[0];
    if (!latest) return { currentRevision, latest: null, available: false, checkedAt: now().toISOString(), message: '尚无通过 CI 的网关发布。' };
    await git('fetch', '--no-tags', SERVER_REMOTE, `${latest.revision}:refs/remotes/gateway-update/release`);
    const [a, b] = await Promise.all([git('ls-tree', '-r', currentRevision), git('ls-tree', '-r', latest.revision)]);
    const available = serverFingerprint(a) !== serverFingerprint(b);
    if (available) await git('merge-base', '--is-ancestor', currentRevision, latest.revision);
    return { currentRevision, latest, available, checkedAt: now().toISOString(), message: available ? '发现新的网关发布，可手动更新。' : '网关已是最新业务版本。插件更新单独判断。' };
  };
  const start = async (work) => {
    await loaded;
    if (task) return { ok: false, status: 409, error: '已有检测或更新任务正在运行' };
    let resolve; task = new Promise((r) => { resolve = r; });
    try { await work.prepare(); }
    catch (e) { task = null; resolve(); throw e; }
    const completion = task;
    void (async () => {
      try { await work.run(); }
      catch (e) { await save({ phase: 'failed', available: false, message: `操作未完成：${String(e.message).slice(0, 500)}。可重新检测；失败部署由部署脚本回滚。` }); }
      finally { task = null; resolve(); }
    })().catch(() => { task = null; resolve(); });
    return { ok: true, status: 202, update: { ...state }, completion };
  };
  return {
    status: async () => { await loaded; return { ...state, currentRevision: await current() }; },
    wait: async () => { await task; },
    check: () => start({ prepare: () => save({ phase: 'checking', available: false, message: '正在检测 GitHub 网关发布…' }), run: async () => save({ ...await inspect(), phase: 'idle' }) }),
    update: (revision) => start({ prepare: async () => {
      if (!state.available || state.latest?.revision !== revision || !/^[a-f0-9]{40}$/.test(revision || '')) { const e = new Error('版本已变化或不可更新，请重新检测'); e.status = 409; throw e; }
      await save({ phase: 'updating', available: false, targetRevision: revision, message: '正在拉取、备份、构建并检查启动状态…' });
    }, run: async () => {
      const checked = await inspect();
      if (!checked.available || checked.latest?.revision !== revision) throw new Error('发布已变化，请重新检测并确认');
      if (await git('rev-parse', 'HEAD') !== checked.currentRevision) throw new Error('宿主代码与运行版本不同，拒绝覆盖');
      await run(process.execPath, [path.join(cwd, 'scripts/deploy.mjs'), 'deploy', '--revision', revision, '--yes']);
      if (await current() !== revision) throw new Error('部署版本核对失败');
      await save({ phase: 'complete', currentRevision: revision, available: false, message: '网关更新完成，启动检查通过。请重新登录管理后台。' });
      onUpdated();
    } }),
  };
}
export async function startUpdater({ cwd = process.cwd(), home = process.env.FLEET_UPDATE_HOME || path.join(cwd, '.dsh-fleet-updater'), token = process.env.CP_ADMIN_TOKEN, intervalMs = 30 * 60_000, onUpdated = () => setTimeout(() => process.exit(0), 2000) } = {}) {
  if (!token) throw new Error('缺少更新服务认证令牌');
  const socket = path.join(home, 'ipc/control.sock');
  await mkdir(path.dirname(socket), { recursive: true, mode: 0o700 });
  // 同一服务的旧 socket 仅在无监听者时清理。
  const net = await import('node:net');
  const active = await new Promise((resolve) => { const connection = net.createConnection(socket); connection.once('connect', () => { connection.destroy(); resolve(true); }); connection.once('error', () => resolve(false)); });
  if (active) throw new Error('更新服务已经运行');
  await rm(socket, { force: true });
  const updater = createGatewayUpdater({ cwd, stateFile: path.join(home, 'status.json'), onUpdated });
  const server = http.createServer(async (req, res) => {
    const reply = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    try {
      const supplied = Buffer.from(String(req.headers.authorization || '')), expected = Buffer.from(`Bearer ${token}`);
      if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return reply(401, { ok: false, error: '更新服务认证失败' });
      if (req.method === 'GET' && req.url === '/status') return reply(200, { ok: true, update: await updater.status() });
      if (req.method !== 'POST' || !['/check', '/update'].includes(req.url)) return reply(404, { ok: false, error: '无此更新操作' });
      let size = 0, raw = ''; for await (const chunk of req) { size += chunk.length; if (size > 1024) return reply(413, { ok: false, error: '请求过长' }); raw += chunk; }
      let body; try { body = JSON.parse(raw || '{}'); } catch { return reply(400, { ok: false, error: '无效 JSON' }); }
      const { status = 202, completion, ...result } = await (req.url === '/check' ? updater.check() : updater.update(body?.revision));
      reply(status, result);
    } catch (e) { reply(e.status || 503, { ok: false, error: e.message }); }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socket, resolve); });
  await chmod(socket, 0o600);
  const timer = setInterval(() => void updater.check().catch(() => {}), intervalMs);
  void updater.check().catch(() => {});
  server.on('close', () => clearInterval(timer));
  console.log('[gateway-update] IPC 服务已启动；每 30 分钟检测，仅手动触发部署');
  return { server, updater, socket };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await startUpdater();
