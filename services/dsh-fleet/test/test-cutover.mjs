// Cutover CLI 的公开行为：plan 不改数据，apply 要求显式停机确认，技术步骤与人工确认分开记录。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store as GatewayStore } from '../gateway/src/store.mjs';
import { Store as ControlPlaneStore } from '../control-plane/src/store.mjs';
import { applyCutover, finalizeCutover, planCutover, readEnvFile, smokeCutover } from '../scripts/cutover.mjs';

let pass = 0;
let fail = 0;
const t = async (name, fn) => {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    pass++;
  } catch (e) {
    console.log(`  ✗ ${name}\n     ${e.message.split('\n')[0]}`);
    fail++;
  }
};

const root = mkdtempSync(path.join(os.tmpdir(), 'fleet-cutover-'));
const gatewayDb = path.join(root, 'gateway.db');
const controlPlaneDb = path.join(root, 'control-plane.db');
const backupDir = path.join(root, 'cutover-backups');
const reportDir = path.join(root, 'reports');
const envPath = path.join(root, '.env');
const legacyEnvPath = path.join(root, 'legacy.env');
mkdirSync(reportDir, { recursive: true });
const envLines = [
  'GATEWAY_ADMIN_TOKEN=gateway-secret',
  'CP_ADMIN_TOKEN=cp-secret',
  'CP_SECRET=cp-derived-secret',
  'CP_PUBLIC_BASE=https://cp.example.com',
  'GATEWAY_PUBLIC_BASE=https://gw.example.com',
  'CUTOVER_SMOKE_TOKEN=device-token',
  'CUTOVER_GATEWAY_TOKEN=gateway-token',
  `CUTOVER_LEGACY_ENV_FILE=${legacyEnvPath}`,
  '',
].join('\n');
writeFileSync(envPath, envLines);
writeFileSync(legacyEnvPath, envLines);

const gateway = new GatewayStore(gatewayDb);
gateway.db.close();
const controlPlane = new ControlPlaneStore(controlPlaneDb);
controlPlane.db.close();
const cutoverEnv = readEnvFile(envPath);
const legacyEnv = readEnvFile(legacyEnvPath);

const hash = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

const makeRunner = () => {
  const calls = [];
  const runner = (command, args, options) => {
    calls.push({ command, args: [...args], options });
    if (command === 'docker' && args.includes('config') && args.includes('--format') && args.includes('json')) {
      return {
        stdout: JSON.stringify({
          volumes: {
            'gateway-data': { name: 'dsh-fleet_gateway-data' },
            'control-plane-data': { name: 'dsh-fleet_control-plane-data' },
          },
        }),
      };
    }
    return { stdout: '' };
  };
  return { calls, runner };
};

try {
  await t('plan validates source databases and reports target volumes without mutation', () => {
    const { calls, runner } = makeRunner();
    const plan = planCutover({
      gatewayDb,
      controlPlaneDb,
      cwd: root,
      composeFile: 'compose.yaml',
      runner,
      env: cutoverEnv,
      legacyEnv,
    });
    assert.equal(plan.volumes.gateway, 'dsh-fleet_gateway-data');
    assert.equal(plan.volumes.controlPlane, 'dsh-fleet_control-plane-data');
    assert.equal(calls.some(({ command, args }) => command === 'docker' && args[0] === 'run'), false);
    assert.equal(existsSync(backupDir), false);
  });

  await t('apply refuses to touch production without explicit confirmation', async () => {
    const { runner } = makeRunner();
    await assert.rejects(() => applyCutover({
      gatewayDb,
      controlPlaneDb,
      cwd: root,
      composeFile: 'compose.yaml',
      runner,
      env: cutoverEnv,
      legacyEnv,
      yes: false,
      sourceStopped: true,
    }), /--yes/);
    await assert.rejects(() => applyCutover({
      gatewayDb,
      controlPlaneDb,
      cwd: root,
      composeFile: 'compose.yaml',
      runner,
      env: cutoverEnv,
      legacyEnv,
      yes: true,
      sourceStopped: false,
    }), /source-stopped|停机/);
  });

  await t('apply backs up, copies into named volumes, deploys, and records manual checks', async () => {
    const { calls, runner } = makeRunner();
    const beforeHash = hash(envPath);
    const deployed = [];
    const result = await applyCutover({
      gatewayDb,
      controlPlaneDb,
      cwd: root,
      composeFile: 'compose.yaml',
      envFile: envPath,
      backupDir,
      reportDir,
      runner,
      env: cutoverEnv,
      yes: true,
      sourceStopped: true,
      now: new Date('2026-10-03T04:00:00Z'),
      deployImpl: async (options) => { deployed.push(options); return { currentRevision: 'abc123' }; },
      smokeImpl: async () => ({
        controlPlanePublic: 200,
        gatewayPublicHealth: 200,
        gatewayDevice: 200,
        legacyControlPlane: 200,
        legacyGatewayDevice: 200,
      }),
    });

    assert.equal(result.status, 'manual-pending');
    assert.equal(result.manualChecks[0].confirmed, false);
    assert.equal(deployed.length, 1);
    assert.equal(hash(envPath), beforeHash);
    assert.equal(readdirSync(backupDir).filter((file) => file.endsWith('.sqlite')).length, 2);
    assert.equal(
      calls.some(({ command, args }) => command === 'docker' && args[0] === 'run' && args.includes('type=volume,source=dsh-fleet_gateway-data,target=/gateway')),
      true,
    );
    assert.equal(
      calls.some(({ command, args }) => command === 'docker' && args.includes('scripts/restore-verify.mjs')),
      true,
    );
    assert.equal(existsSync(result.reportPath), true);
    assert.match(readFileSync(result.reportPath, 'utf8'), /Rollback/);
    const callsBeforeFinalize = calls.length;
    const finalized = finalizeCutover({ reportPath: result.reportPath, yes: true });
    assert.equal(finalized.status, 'complete');
    assert.equal(calls.length, callsBeforeFinalize);
    assert.match(readFileSync(result.reportPath, 'utf8'), /Status: complete/);
  });

  await t('smoke rejects provider configuration that points at the internal Gateway', async () => {
    const env = {
      ...cutoverEnv,
      CADDY_LEGACY_CP_PORT: '3400',
      CADDY_LEGACY_GW_PORT: '3420',
    };
    const fetchImpl = async (url) => {
      if (url.endsWith('/api/agent/config')) {
        return { ok: true, status: 200, json: async () => ({ config: { proxyBaseUrl: 'http://gateway:3420/v1' } }) };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    };
    await assert.rejects(() => smokeCutover({ env, fetchImpl }), /provider base/i);
  });

  await t('finalize refuses failed reports', () => {
    const failedReport = path.join(reportDir, 'failed.md');
    writeFileSync(`${failedReport}.json`, JSON.stringify({ status: 'failed' }));
    assert.throws(() => finalizeCutover({ reportPath: failedReport, yes: true }), /manual-pending|failed/);
  });
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exitCode = fail === 0 ? 0 : 1;
