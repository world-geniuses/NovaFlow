// 跨平台部署入口：preflight → 预升级备份 → checkout → build → up → readiness。
import { existsSync, mkdirSync, readFileSync, writeFileSync, openSync, closeSync, rmSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';

const DEFAULT_COMPOSE_FILE = 'compose.yaml';
const DEFAULT_STATE_FILE = '.dsh-fleet-deploy.json';
const READY_ATTEMPTS = 30;
const READY_DELAY_MS = 2000;

const sleepSync = (ms) => {
  const buffer = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(buffer), 0, 0, ms);
};

export function runCommand(command, args, { cwd = process.cwd(), env = process.env } = {}) {
  const result = spawnSync(command, args, { cwd, env, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  if (result.error) {
    const reason = result.error.code === 'ENOENT'
      ? `找不到命令 ${command}`
      : `命令 ${command} 执行失败`;
    throw new Error(`${reason}：${result.error.message}`);
  }
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || '').trim().slice(-500);
    throw new Error(`${command} ${args.join(' ')} 失败：${detail}`);
  }
  return { stdout: (result.stdout ?? '').trim(), stderr: (result.stderr ?? '').trim() };
}

function compose(runner, composeFile, args, options) {
  return runner('docker', ['compose', '-f', composeFile, ...args], options);
}

function dockerAvailable(runner, options) {
  try {
    runner('docker', ['--version'], options);
    runner('docker', ['compose', 'version'], options);
    runner('docker', ['info'], options);
    return true;
  } catch {
    return false;
  }
}

function installDockerLinux(runner, options) {
  const root = typeof process.getuid === 'function' && process.getuid() === 0;
  const command = root ? 'apt-get' : 'sudo';
  const prefix = root ? [] : ['apt-get'];
  runner(command, [...prefix, 'update'], options);
  runner(command, [...prefix, 'install', '-y', 'docker.io', 'docker-compose-v2'], options);
}

function ensureDocker({ runner, installDocker, platform, options }) {
  if (dockerAvailable(runner, options)) return;
  if (platform === 'linux' && installDocker) {
    try {
      installDockerLinux(runner, options);
      if (dockerAvailable(runner, options)) return;
    } catch { /* fall through to guidance */ }
  }
  const guidance = platform === 'darwin'
    ? '请安装并启动 Docker Desktop for Mac，然后重新运行。'
    : platform === 'win32'
      ? '请安装并启动 Docker Desktop for Windows，然后重新运行。'
      : 'Linux 可重新运行并加 --install-docker（Debian/Ubuntu），或按 Docker 官方文档安装。';
  throw new Error(`Docker 不可用。${guidance}`);
}

function resolveRevision(runner, revision, options) {
  return runner('git', ['rev-parse', '--verify', revision], options).stdout.trim();
}

function ensureCleanWorktree(runner, options) {
  const status = runner('git', ['status', '--porcelain'], options).stdout.trim();
  if (status) throw new Error(`工作区不干净，拒绝切换版本：\n${status}`);
}

function checkout(runner, revision, options) {
  runner('git', ['checkout', '--detach', revision], options);
}

function readState(statePath) {
  if (!existsSync(statePath)) return {};
  try {
    return JSON.parse(readFileSync(statePath, 'utf8'));
  } catch {
    throw new Error(`部署状态文件不是合法 JSON：${statePath}`);
  }
}

function writeState(statePath, state) {
  mkdirSync(path.dirname(statePath), { recursive: true });
  writeFileSync(statePath, JSON.stringify(state, null, 2) + '\n');
}

function backupBeforeUpgrade(runner, composeFile, options) {
  compose(runner, composeFile, ['build', 'backup'], options);
  compose(runner, composeFile, [
    'run', '--rm', '--no-deps', '-T', 'backup', 'node', 'scripts/backup.mjs', '--skip-if-missing',
  ], options);
}

function waitForReady({
  runner,
  composeFile = DEFAULT_COMPOSE_FILE,
  attempts = READY_ATTEMPTS,
  delayMs = READY_DELAY_MS,
  options,
  sleep = sleepSync,
  log = console.log,
} = {}) {
  const script = (port) =>
    `fetch('http://127.0.0.1:${port}/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))`;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      compose(runner, composeFile, ['exec', '-T', 'gateway', 'node', '-e', script(3420)], options);
      compose(runner, composeFile, ['exec', '-T', 'control-plane', 'node', '-e', script(3400)], options);
      return;
    } catch {
      if (attempt === attempts) break;
      log(`[deploy] readiness 未通过，${Math.round(delayMs / 1000)} 秒后重试（${attempt}/${attempts}）`);
      sleep(delayMs);
    }
  }
  throw new Error(`部署后 readiness 超时（gateway/control-plane，共 ${attempts} 次）`);
}

function activateRevision({
  runner,
  composeFile,
  revision,
  currentRevision,
  options,
  waitForReadyImpl,
}) {
  let replaced = false;
  try {
    if (revision !== currentRevision) checkout(runner, revision, options);
    compose(runner, composeFile, ['config', '--quiet'], options);
    compose(runner, composeFile, ['build'], options);
    compose(runner, composeFile, ['up', '-d', '--remove-orphans'], options);
    replaced = true;
    waitForReadyImpl();
  } catch (e) {
    if (!replaced && revision !== currentRevision) {
      try { checkout(runner, currentRevision, options); } catch { /* preserve original error */ }
    }
    throw e;
  }
}

function deployUnlocked({
  revision = 'HEAD',
  yes = false,
  installDocker = false,
  platform = process.platform,
  composeFile = DEFAULT_COMPOSE_FILE,
  stateFile = DEFAULT_STATE_FILE,
  cwd = process.cwd(),
  env = process.env,
  runner = runCommand,
  waitForReadyImpl,
  log = console.log,
  autoRollback = true,
} = {}) {
  if (!yes) throw new Error('非交互部署必须传 --yes');
  const options = { cwd, env };
  const statePath = path.resolve(cwd, stateFile);

  ensureDocker({ runner, installDocker, platform, options });
  const targetRevision = resolveRevision(runner, revision, options);
  const currentRevision = resolveRevision(runner, 'HEAD', options);
  log(`[deploy] current=${currentRevision} target=${targetRevision}`);
  const state = readState(statePath);

  ensureCleanWorktree(runner, options);
  log('[deploy] 创建预升级一致性备份（两个库都未初始化时自动跳过）');
  backupBeforeUpgrade(runner, composeFile, options);

  const previousRevision = targetRevision === state.currentRevision
    ? (state.previousRevision ?? null)
    : (state.currentRevision ?? null);
  const ready = waitForReadyImpl ?? (() => waitForReady({ runner, composeFile, options, log }));

  try {
    log(`[deploy] build + up ${targetRevision}`);
    log('[deploy] 迁移在服务启动时执行，readiness 通过后才算部署成功');
    activateRevision({
      runner,
      composeFile,
      revision: targetRevision,
      currentRevision,
      options,
      waitForReadyImpl: ready,
    });
  } catch (error) {
    if (autoRollback && previousRevision && previousRevision !== targetRevision) {
      log(`[deploy] 部署失败，自动回滚到 ${previousRevision}`);
      try {
        activateRevision({
          runner,
          composeFile,
          revision: previousRevision,
          currentRevision: targetRevision,
          options,
          waitForReadyImpl: ready,
        });
      } catch (rollbackError) {
        throw new Error(`部署失败，自动回滚也失败：${error.message}；回滚：${rollbackError.message}`);
      }
    }
    throw error;
  }

  writeState(statePath, {
    currentRevision: targetRevision,
    previousRevision,
    updatedAt: new Date().toISOString(),
  });
  return { currentRevision: targetRevision, previousRevision };
}

export function deploy(options = {}) {
  if (!options.yes) throw new Error('非交互部署必须传 --yes');
  const lock = path.join(options.cwd || process.cwd(), '.dsh-fleet-deploy.lock');
  let fd;
  for (let attempt = 0; attempt < 2; attempt++) {
    try { fd = openSync(lock, 'wx', 0o600); break; }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const pid = Number(readFileSync(lock, 'utf8'));
      if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('部署锁无效，请管理员核对');
      try { process.kill(pid, 0); throw new Error('已有部署正在运行'); }
      catch (e) { if (e.code !== 'ESRCH') throw e; }
      rmSync(lock);
    }
  }
  if (fd === undefined) throw new Error('未取得部署锁');
  try { writeFileSync(fd, String(process.pid)); return deployUnlocked(options); }
  finally { closeSync(fd); rmSync(lock, { force: true }); }
}

export function rollback({
  yes = false,
  installDocker = false,
  platform = process.platform,
  composeFile = DEFAULT_COMPOSE_FILE,
  stateFile = DEFAULT_STATE_FILE,
  cwd = process.cwd(),
  env = process.env,
  runner = runCommand,
  waitForReadyImpl,
  log = console.log,
} = {}) {
  const statePath = path.resolve(cwd, stateFile);
  const state = readState(statePath);
  if (!state.previousRevision) throw new Error('没有可回滚的上一版本');
  log(`[rollback] ${state.currentRevision} → ${state.previousRevision}`);
  return deploy({
    revision: state.previousRevision,
    yes,
    installDocker,
    platform,
    composeFile,
    stateFile,
    cwd,
    env,
    runner,
    waitForReadyImpl,
    log,
    autoRollback: false,
  });
}

function parseCli(argv) {
  const action = argv[0] === 'rollback' ? 'rollback' : 'deploy';
  const args = ['deploy', 'rollback'].includes(argv[0]) ? argv.slice(1) : argv;
  const options = { action, yes: false, installDocker: false, revision: 'HEAD' };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--yes') options.yes = true;
    else if (arg === '--install-docker') options.installDocker = true;
    else if (arg === '--revision') options.revision = args[++i] ?? '';
    else if (arg.startsWith('--revision=')) options.revision = arg.slice('--revision='.length);
    else throw new Error(`未知参数：${arg}`);
  }
  if (!options.revision) throw new Error('--revision 不能为空');
  return options;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const options = parseCli(process.argv.slice(2));
    const result = options.action === 'rollback'
      ? rollback(options)
      : deploy({ revision: options.revision, yes: options.yes, installDocker: options.installDocker });
    console.log(`[deploy] 完成 current=${result.currentRevision} previous=${result.previousRevision}`);
  } catch (e) {
    console.error(`[deploy] 失败：${String(e?.message ?? e)}`);
    process.exitCode = 1;
  }
}
