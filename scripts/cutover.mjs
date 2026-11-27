// 首切 Docker：源库一致性备份 → 复制进 named volumes → 校验 → deploy → smoke → 记录回滚信息。
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { runBackup } from './backup.mjs';
import { DATABASES } from './database-catalog.mjs';
import { deploy, runCommand } from './deploy.mjs';
import { verifyDatabase } from './sqlite-health.mjs';

const REQUIRED_ENV = [
  'GATEWAY_ADMIN_TOKEN',
  'CP_ADMIN_TOKEN',
  'CP_SECRET',
  'CP_PUBLIC_BASE',
  'GATEWAY_PUBLIC_BASE',
  'CUTOVER_LEGACY_ENV_FILE',
  'CUTOVER_SMOKE_TOKEN',
  'CUTOVER_GATEWAY_TOKEN',
];
const PRESERVED_SECRETS = ['GATEWAY_ADMIN_TOKEN', 'CP_ADMIN_TOKEN', 'CP_SECRET'];
const MANUAL_CHECK = 'Agent Plugin Team Settings page remains functional';

const databaseByKey = Object.fromEntries(DATABASES.map((database) => [database.key, database]));

function hashFile(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

export function readEnvFile(filePath) {
  if (!existsSync(filePath)) throw new Error(`环境文件不存在：${filePath}`);
  const env = {};
  for (const line of readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const match = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (match) env[match[1]] = match[2];
  }
  return env;
}

function assertEnvironment(env) {
  const missing = REQUIRED_ENV.filter((key) => !String(env[key] ?? '').trim());
  if (missing.length) throw new Error(`缺少 cutover 环境变量：${missing.join('、')}`);
  for (const key of ['CP_PUBLIC_BASE', 'GATEWAY_PUBLIC_BASE']) {
    if (!String(env[key]).startsWith('https://')) throw new Error(`${key} 必须是 https:// 地址`);
  }
}

function assertPreservedSecrets(env, legacyEnv) {
  if (!legacyEnv || !Object.keys(legacyEnv).length) throw new Error('缺少旧服务环境变量，无法确认 secrets 原样保留');
  for (const key of PRESERVED_SECRETS) {
    if (!legacyEnv[key] || env[key] !== legacyEnv[key]) throw new Error(`${key} 与旧服务不一致，首次 cutover 不允许轮换`);
  }
}

function composeConfig({ runner, composeFile, options }) {
  const output = runner('docker', ['compose', '-f', composeFile, 'config', '--format', 'json'], options).stdout;
  return JSON.parse(output);
}

function volumeNames(config) {
  return {
    gateway: config?.volumes?.['gateway-data']?.name,
    controlPlane: config?.volumes?.['control-plane-data']?.name,
  };
}

function validateSources(gatewayDb, controlPlaneDb) {
  verifyDatabase(gatewayDb, databaseByKey.gateway.coreTables);
  verifyDatabase(controlPlaneDb, databaseByKey.controlPlane.coreTables);
}

export function planCutover({
  gatewayDb,
  controlPlaneDb,
  runner = runCommand,
  composeFile = 'compose.yaml',
  cwd = process.cwd(),
  env = process.env,
  legacyEnv,
} = {}) {
  if (!gatewayDb || !controlPlaneDb) throw new Error('缺少 --gateway-db 或 --control-plane-db');
  assertEnvironment(env);
  assertPreservedSecrets(env, legacyEnv ?? readEnvFile(env.CUTOVER_LEGACY_ENV_FILE));
  validateSources(gatewayDb, controlPlaneDb);
  const config = composeConfig({ runner, composeFile, options: { cwd, env } });
  const volumes = volumeNames(config);
  if (!volumes.gateway || !volumes.controlPlane) throw new Error('Compose 中没有解析到目标 named volumes');
  return { gatewayDb, controlPlaneDb, volumes, composeFile };
}

function copyBackupsToVolumes({ runner, options, backupDir, volumes, gatewayBackup, controlPlaneBackup }) {
  const copyScript = `
    const fs = require('node:fs');
    const [gateway, controlPlane] = process.argv.slice(1, 3);
    fs.mkdirSync('/gateway', { recursive: true });
    fs.mkdirSync('/control-plane', { recursive: true });
    fs.copyFileSync('/source/' + gateway, '/gateway/gateway.db');
    fs.copyFileSync('/source/' + controlPlane, '/control-plane/control-plane.db');
    for (const target of ['/gateway', '/gateway/gateway.db', '/control-plane', '/control-plane/control-plane.db']) {
      try { fs.chownSync(target, 1000, 1000); } catch {}
    }
  `;
  runner('docker', [
    'run', '--rm',
    '--mount', `type=bind,source=${backupDir},target=/source,readonly`,
    '--mount', `type=volume,source=${volumes.gateway},target=/gateway`,
    '--mount', `type=volume,source=${volumes.controlPlane},target=/control-plane`,
    'node:24-bookworm-slim', 'node', '-e', copyScript, gatewayBackup, controlPlaneBackup,
  ], options);
}

function verifyCopiedVolumes({ runner, composeFile, options }) {
  runner('docker', ['compose', '-f', composeFile, 'build', 'backup'], options);
  runner('docker', [
    'compose', '-f', composeFile,
    'run', '--rm', '--no-deps', '-T', 'backup',
    'node', 'scripts/cutover.mjs', 'verify-volumes',
  ], options);
}

function backupAndVerifyProduction({ runner, composeFile, options }) {
  runner('docker', [
    'compose', '-f', composeFile,
    'run', '--rm', '--no-deps', '-T', 'backup',
    'node', 'scripts/backup.mjs',
  ], options);
  runner('docker', [
    'compose', '-f', composeFile,
    'run', '--rm', '--no-deps', '-T', 'restore-verify',
    'node', 'scripts/restore-verify.mjs',
  ], options);
}

export async function smokeCutover({ env, fetchImpl = fetch } = {}) {
  const cpBase = String(env.CP_PUBLIC_BASE ?? '').replace(/\/+$/, '');
  const gwBase = String(env.GATEWAY_PUBLIC_BASE ?? '').replace(/\/+$/, '');
  const deviceToken = String(env.CUTOVER_SMOKE_TOKEN ?? '');
  const gatewayToken = String(env.CUTOVER_GATEWAY_TOKEN ?? '');
  if (!cpBase || !gwBase || !deviceToken || !gatewayToken) {
    throw new Error('缺少 public base、CUTOVER_SMOKE_TOKEN 或 CUTOVER_GATEWAY_TOKEN');
  }

  const request = async (url, init = {}) => {
    const response = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error(`${url} → HTTP ${response.status}`);
    return response;
  };
  const deviceAuth = { headers: { authorization: `Bearer ${deviceToken}` } };
  const gatewayAuth = { headers: { authorization: `Bearer ${gatewayToken}` } };
  const legacyCp = env.CADDY_LEGACY_CP_PORT ?? '3400';
  const legacyGw = env.CADDY_LEGACY_GW_PORT ?? '3420';
  const configResponse = await request(`${cpBase}/api/agent/config`, deviceAuth);
  const providerConfig = await configResponse.json();
  const expectedProviderBase = `${gwBase}/v1`;
  if (providerConfig?.config?.proxyBaseUrl !== expectedProviderBase) {
    throw new Error(`Device provider base 不正确：${providerConfig?.config?.proxyBaseUrl ?? '(missing)'}`);
  }
  return {
    controlPlanePublic: (await request(`${cpBase}/health`)).status,
    gatewayPublicHealth: (await request(`${gwBase}/health`)).status,
    gatewayDevice: (await request(`${gwBase}/v1/models`, gatewayAuth)).status,
    legacyControlPlane: (await request(`http://127.0.0.1:${legacyCp}/health`)).status,
    legacyGatewayDevice: (await request(`http://127.0.0.1:${legacyGw}/v1/models`, gatewayAuth)).status,
    providerBase: providerConfig.config.proxyBaseUrl,
  };
}

function writeReport({
  reportDir,
  timestamp,
  status,
  plan,
  backupDir,
  backup,
  smoke,
  envHash,
  manualChecksConfirmed,
}) {
  mkdirSync(reportDir, { recursive: true });
  const reportPath = path.join(reportDir, `${timestamp}.md`);
  const manualChecks = [{ name: MANUAL_CHECK, confirmed: manualChecksConfirmed }];
  const lines = [
    `# Docker cutover ${timestamp}`,
    '',
    `Status: ${status}`,
    '',
    '## Source',
    '',
    `- Gateway DB: ${plan.gatewayDb}`,
    `- Control Plane DB: ${plan.controlPlaneDb}`,
    `- .env SHA-256: ${envHash}`,
    '',
    '## Target',
    '',
    `- Gateway volume: ${plan.volumes.gateway}`,
    `- Control Plane volume: ${plan.volumes.controlPlane}`,
    `- Backup directory: ${backupDir}`,
    `- Backup files: ${backup.files.join(', ')}`,
    '',
    '## Smoke checks',
    '',
    ...Object.entries(smoke ?? {}).map(([name, value]) => `- ${name}: ${value}`),
    '',
    '## Manual checks',
    '',
    `- [${manualChecksConfirmed ? 'x' : ' '}] ${MANUAL_CHECK}`,
    '',
    '## Rollback',
    '',
    '1. Stop the new stack: `docker compose down`.',
    `2. Restart the previous manual services using their original environment and source DB paths.`,
    `3. If volume data was modified, restore from: ${backupDir}`,
    '',
  ];
  writeFileSync(reportPath, lines.join('\n'));
  const statePath = `${reportPath}.json`;
  writeFileSync(statePath, JSON.stringify({
    timestamp,
    status,
    plan,
    backupDir,
    backup,
    smoke,
    envHash,
    manualChecks,
  }, null, 2) + '\n');
  return { reportPath, statePath, manualChecks };
}

export async function applyCutover({
  gatewayDb,
  controlPlaneDb,
  runner = runCommand,
  composeFile = 'compose.yaml',
  cwd = process.cwd(),
  envFile = path.join(cwd, '.env'),
  env = process.env,
  legacyEnv,
  yes = false,
  sourceStopped = false,
  backupDir,
  reportDir = path.join(cwd, 'docs', 'cutover'),
  now = new Date(),
  backupImpl = runBackup,
  deployImpl = deploy,
  smokeImpl = smokeCutover,
} = {}) {
  if (!yes) throw new Error('首切会修改运行数据，必须显式传 --yes');
  if (!sourceStopped) throw new Error('必须确认旧 source 服务已停机（--source-stopped）');
  const plan = planCutover({ gatewayDb, controlPlaneDb, runner, composeFile, cwd, env, legacyEnv });
  const envHash = hashFile(envFile);
  const timestamp = now.toISOString().replace(/[:.]/g, '-');
  const actualBackupDir = backupDir ?? path.join(cwd, '.dsh-fleet-cutover', timestamp);
  const options = { cwd, env };

  let backup;
  let smoke;
  try {
    backup = await backupImpl({
      gatewayDb,
      controlPlaneDb,
      backupDir: actualBackupDir,
      now,
      timeZone: env.BACKUP_TIMEZONE ?? 'Asia/Shanghai',
    });
    const backupFiles = Object.fromEntries(DATABASES.map((database) => [
      database.key,
      backup.files.find((candidate) => path.basename(candidate).startsWith(`${database.prefix}-`)),
    ]));
    for (const database of DATABASES) {
      const file = backupFiles[database.key];
      if (!file) throw new Error(`cutover backup 缺少 ${database.label}`);
      verifyDatabase(file, database.coreTables);
    }

    copyBackupsToVolumes({
      runner,
      options,
      backupDir: actualBackupDir,
      volumes: plan.volumes,
      gatewayBackup: path.basename(backupFiles.gateway),
      controlPlaneBackup: path.basename(backupFiles.controlPlane),
    });
    verifyCopiedVolumes({ runner, composeFile, options });
    await deployImpl({ revision: 'HEAD', yes: true, composeFile, cwd, env, runner });
    smoke = await smokeImpl({ env });
    backupAndVerifyProduction({ runner, composeFile, options });
    if (hashFile(envFile) !== envHash) throw new Error('.env 在 cutover 过程中发生变化，拒绝记录成功');
  } catch (e) {
    if (backup) {
      writeReport({
        reportDir,
        timestamp,
        status: 'failed',
        plan,
        backupDir: actualBackupDir,
        backup,
        smoke,
        envHash,
        manualChecksConfirmed: false,
      });
    }
    throw new Error(`${e.message}；回滚信息：${actualBackupDir}`);
  }

  const status = 'manual-pending';
  const report = writeReport({
    reportDir,
    timestamp,
    status,
    plan,
    backupDir: actualBackupDir,
    backup,
    smoke,
    envHash,
    manualChecksConfirmed: false,
  });
  return {
    status,
    reportPath: report.reportPath,
    statePath: report.statePath,
    backupDir: actualBackupDir,
    smoke,
    manualChecks: report.manualChecks,
  };
}

export function finalizeCutover({ reportPath, yes = false } = {}) {
  if (!yes) throw new Error('确认人工检查需要显式传 --yes');
  if (!reportPath) throw new Error('缺少 --report');
  const statePath = reportPath.endsWith('.json') ? reportPath : `${reportPath}.json`;
  const state = JSON.parse(readFileSync(statePath, 'utf8'));
  if (state.status !== 'manual-pending') {
    throw new Error(`只能确认 manual-pending 的 cutover 报告，当前状态：${state.status}`);
  }
  state.status = 'complete';
  state.manualChecks = [{ name: MANUAL_CHECK, confirmed: true }];
  const rendered = writeReport({
    reportDir: path.dirname(reportPath),
    timestamp: state.timestamp,
    status: state.status,
    plan: state.plan,
    backupDir: state.backupDir,
    backup: state.backup,
    smoke: state.smoke,
    envHash: state.envHash,
    manualChecksConfirmed: true,
  });
  return { ...state, reportPath: rendered.reportPath, statePath: rendered.statePath };
}

export async function resumeCutover({
  reportPath,
  runner = runCommand,
  composeFile = 'compose.yaml',
  cwd = process.cwd(),
  env = process.env,
  smokeImpl = smokeCutover,
} = {}) {
  if (!reportPath) throw new Error('缺少 --report');
  const statePath = reportPath.endsWith('.json') ? reportPath : `${reportPath}.json`;
  const state = JSON.parse(readFileSync(statePath, 'utf8'));
  if (state.status === 'complete') throw new Error('该 cutover 已经完成');
  const smoke = await smokeImpl({ env });
  backupAndVerifyProduction({ runner, composeFile, options: { cwd, env } });
  const report = writeReport({
    reportDir: path.dirname(reportPath),
    timestamp: state.timestamp,
    status: 'manual-pending',
    plan: state.plan,
    backupDir: state.backupDir,
    backup: state.backup,
    smoke,
    envHash: state.envHash,
    manualChecksConfirmed: false,
  });
  return {
    ...state,
    status: 'manual-pending',
    smoke,
    reportPath: report.reportPath,
    statePath: report.statePath,
    manualChecks: report.manualChecks,
  };
}

function parseArgs(argv) {
  const command = argv[0] ?? 'plan';
  const options = { command, yes: false, sourceStopped: false };
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--yes') options.yes = true;
    else if (arg === '--source-stopped') options.sourceStopped = true;
    else if (arg === '--gateway-db') options.gatewayDb = argv[++i] ?? '';
    else if (arg === '--control-plane-db') options.controlPlaneDb = argv[++i] ?? '';
    else if (arg === '--backup-dir') options.backupDir = argv[++i] ?? '';
    else if (arg === '--report-dir') options.reportDir = argv[++i] ?? '';
    else if (arg === '--report') options.reportPath = argv[++i] ?? '';
    else if (arg === '--env-file') options.envFile = argv[++i] ?? '';
    else if (arg === '--legacy-env-file') options.legacyEnvFile = argv[++i] ?? '';
    else throw new Error(`未知参数：${arg}`);
  }
  return options;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const options = parseArgs(process.argv.slice(2));
  try {
    if (options.command === 'verify-volumes') {
      for (const database of DATABASES) {
        const file = database.key === 'gateway' ? process.env.GATEWAY_DB : process.env.CP_DB;
        verifyDatabase(file, database.coreTables);
      }
      console.log('[cutover] volume databases verified');
    } else if (options.command === 'plan') {
      const fileEnv = readEnvFile(options.envFile ?? path.join(process.cwd(), '.env'));
      const env = { ...fileEnv, ...process.env };
      const legacyEnv = readEnvFile(options.legacyEnvFile ?? env.CUTOVER_LEGACY_ENV_FILE);
      const plan = planCutover({ ...options, env, legacyEnv });
      console.log(JSON.stringify(plan, null, 2));
    } else if (options.command === 'apply') {
      const fileEnv = readEnvFile(options.envFile ?? path.join(process.cwd(), '.env'));
      const env = { ...fileEnv, ...process.env };
      const legacyEnv = readEnvFile(options.legacyEnvFile ?? env.CUTOVER_LEGACY_ENV_FILE);
      const result = await applyCutover({ ...options, env, legacyEnv });
      console.log(`[cutover] ${result.status} report=${result.reportPath} backup=${result.backupDir}`);
    } else if (options.command === 'resume') {
      const fileEnv = readEnvFile(options.envFile ?? path.join(process.cwd(), '.env'));
      const result = await resumeCutover({
        reportPath: options.reportPath,
        env: { ...fileEnv, ...process.env },
      });
      console.log(`[cutover] ${result.status} report=${result.reportPath}`);
    } else if (options.command === 'finalize') {
      const result = finalizeCutover({ reportPath: options.reportPath, yes: options.yes });
      console.log(`[cutover] complete report=${result.reportPath}`);
    } else {
      throw new Error(`未知命令：${options.command}`);
    }
  } catch (e) {
    console.error(`[cutover] 失败：${String(e?.message ?? e)}`);
    process.exitCode = 1;
  }
}
