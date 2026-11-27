// 生产栈的配置契约；若本机有 Compose CLI，再跑一层 schema 校验。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const root = path.resolve(import.meta.dirname, '..');
let pass = 0;
let fail = 0;
const t = (name, fn) => {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    pass++;
  } catch (e) {
    console.log(`  ✗ ${name}\n     ${e.message.split('\n')[0]}`);
    fail++;
  }
};

const read = (rel) => readFileSync(path.join(root, rel), 'utf8');

t('compose.yaml defines Gateway, Control Plane, Caddy, backup, and restore verification', () => {
  const compose = read('compose.yaml');
  assert.match(compose, /^\s{2}gateway:\s*$/m);
  assert.match(compose, /^\s{2}control-plane:\s*$/m);
  assert.match(compose, /^\s{2}caddy:\s*$/m);
  assert.match(compose, /^\s{2}backup:\s*$/m);
  assert.match(compose, /^\s{2}restore-verify:\s*$/m);
  assert.match(compose, /^\s{2}alert-monitor:\s*$/m);
});

t('runtime state uses separate named volumes', () => {
  const compose = read('compose.yaml');
  assert.match(compose, /gateway-data:\/var\/lib\/dsh-fleet/);
  assert.match(compose, /control-plane-data:\/var\/lib\/dsh-fleet/);
  assert.match(compose, /caddy-data:\/data/);
  assert.match(compose, /caddy-config:\/config/);
  assert.match(compose, /backups:\/var\/lib\/dsh-fleet-backups/);
  assert.match(compose, /^volumes:\s*$/m);
  assert.doesNotMatch(compose, /- \.\/(?:gateway|control-plane)\/data:/, 'must not bind runtime databases into the source tree');
});

t('services restart, rotate logs, and expose liveness checks', () => {
  const compose = read('compose.yaml');
  assert.equal((compose.match(/restart: unless-stopped/g) ?? []).length, 6);
  assert.match(compose, /driver: json-file/);
  assert.match(compose, /max-size: "50m"/);
  assert.match(compose, /max-file: "5"/);
  assert.equal((compose.match(/\/health/g) ?? []).length >= 2, true);
});

t('images use the portable Node runtime and run as node', () => {
  for (const rel of ['gateway/Dockerfile', 'control-plane/Dockerfile', 'deploy/backup.Dockerfile']) {
    const dockerfile = read(rel);
    assert.match(dockerfile, /^FROM node:24-bookworm-slim$/m);
    assert.match(dockerfile, /^USER node$/m);
    assert.match(dockerfile, /^CMD \["node",/m);
  }
});

t('.env.example documents required secrets without containing values', () => {
  const example = read('.env.example');
  for (const key of [
    'GATEWAY_ADMIN_TOKEN', 'CP_ADMIN_TOKEN', 'CP_SECRET',
    'GATEWAY_PUBLIC_BASE', 'CP_PUBLIC_BASE',
    'CADDY_HTTP_PORT', 'CADDY_HTTPS_PORT', 'CADDY_LEGACY_CP_PORT', 'CADDY_LEGACY_GW_PORT',
    'CUTOVER_LEGACY_ENV_FILE', 'CUTOVER_SMOKE_TOKEN',
  ]) {
    assert.match(example, new RegExp(`^${key}=`, 'm'));
  }
  assert.match(example, /^CP_PUBLIC_BASE=https:\/\//m);
  assert.match(example, /^GATEWAY_PUBLIC_BASE=https:\/\//m);
});

t('production Compose requires externally reachable public bases', () => {
  const compose = read('compose.yaml');
  assert.match(compose, /CP_PUBLIC_BASE: \$\{CP_PUBLIC_BASE:\?/);
  assert.match(compose, /GATEWAY_PUBLIC_BASE: \$\{GATEWAY_PUBLIC_BASE:\?/);
});

t('Caddy separates public hostnames and legacy ports', () => {
  const caddy = read('deploy/Caddyfile');
  assert.match(caddy, /admin off/);
  assert.match(caddy, /\{\$CP_PUBLIC_BASE\}/);
  assert.match(caddy, /\{\$GATEWAY_PUBLIC_BASE\}/);
  assert.match(caddy, /path \/v1\/\* \/health/);
  assert.match(caddy, /handle \{\s*respond 404\s*\}/);
  assert.match(caddy, /http:\/\/:\{\$CADDY_LEGACY_CP_PORT:3400\}/);
  assert.match(caddy, /http:\/\/:\{\$CADDY_LEGACY_GW_PORT:3420\}/);
});

t('backup scheduler runs daily in Asia/Shanghai with seven-day retention', () => {
  const backup = read('scripts/backup.mjs');
  assert.match(backup, /schedule: '04:10'/);
  assert.match(backup, /timeZone: 'Asia\/Shanghai'/);
  assert.match(backup, /retention: 7/);
});

t('restore verification is weekly and isolated from production data', () => {
  const compose = read('compose.yaml');
  const scheduler = read('scripts/restore-verify-scheduler.mjs');
  assert.match(scheduler, /schedule = '04:40'/);
  assert.match(scheduler, /weekdayName !== 'Sun'/);
  assert.match(read('scripts/backup.mjs'), /timeZone: 'Asia\/Shanghai'/);
  const block = compose.slice(compose.indexOf('  restore-verify:'), compose.indexOf('\nvolumes:'));
  assert.match(block, /backups:\/var\/lib\/dsh-fleet-backups/);
  assert.doesNotMatch(block, /gateway-data:|control-plane-data:/);
});

t('alert monitor gets webhook and threshold configuration', () => {
  const compose = read('compose.yaml');
  const block = compose.slice(compose.indexOf('  alert-monitor:'), compose.indexOf('\nvolumes:'));
  for (const key of ['ALERT_WEBHOOK_URL', 'ALERT_READINESS_FAILURES', 'ALERT_DISK_PERCENT', 'ALERT_CHECK_INTERVAL_MS']) {
    assert.match(block, new RegExp(`${key}:`));
  }
  assert.match(block, /backups:\/monitor\/backups:ro/);
  assert.doesNotMatch(block, /gateway-data:|control-plane-data:/);
  assert.doesNotMatch(block, /condition: service_healthy/);
  const backupBlock = compose.slice(compose.indexOf('  backup:'), compose.indexOf('  restore-verify:'));
  const restoreBlock = compose.slice(compose.indexOf('  restore-verify:'), compose.indexOf('  alert-monitor:'));
  assert.match(backupBlock, /ALERT_WEBHOOK_URL:/);
  assert.match(restoreBlock, /ALERT_WEBHOOK_URL:/);
});

t('portable deploy command is exposed through package scripts', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.scripts.deploy, 'node scripts/deploy.mjs deploy');
  assert.equal(pkg.scripts.rollback, 'node scripts/deploy.mjs rollback');
  assert.equal(pkg.scripts['cutover:plan'], 'node scripts/cutover.mjs plan');
  assert.equal(pkg.scripts['cutover:apply'], 'node scripts/cutover.mjs apply');
  assert.equal(pkg.scripts['cutover:resume'], 'node scripts/cutover.mjs resume');
  assert.equal(pkg.scripts['cutover:finalize'], 'node scripts/cutover.mjs finalize');
});

t('.dockerignore keeps runtime state and local dependencies out of images', () => {
  const ignore = read('.dockerignore');
  for (const pattern of ['**/data/', '.git', 'node_modules/', '*.log']) {
    assert.equal(ignore.split(/\r?\n/).includes(pattern), true, `missing ${pattern}`);
  }
});

const composeCommand = (() => {
  if (process.env.DSH_FLEET_COMPOSE_BIN) {
    return [process.env.DSH_FLEET_COMPOSE_BIN, ['-f', path.join(root, 'compose.yaml'), 'config', '--quiet']];
  }
  const docker = spawnSync('docker', ['compose', 'version'], { encoding: 'utf8' });
  if (docker.status === 0) return ['docker', ['compose', '-f', path.join(root, 'compose.yaml'), 'config', '--quiet']];
  const legacy = spawnSync('docker-compose', ['version'], { encoding: 'utf8' });
  if (legacy.status === 0) return ['docker-compose', ['-f', path.join(root, 'compose.yaml'), 'config', '--quiet']];
  return null;
})();

if (composeCommand) {
  t('Compose schema validates', () => {
    const [command, args] = composeCommand;
    const env = {
      ...process.env,
      GATEWAY_ADMIN_TOKEN: 'test-gateway-admin',
      CP_ADMIN_TOKEN: 'test-cp-admin',
      CP_SECRET: 'test-cp-secret',
      CP_PUBLIC_BASE: 'http://127.0.0.1:3400',
      GATEWAY_PUBLIC_BASE: 'http://127.0.0.1:3420',
    };
    const result = spawnSync(command, args, { cwd: root, env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr || result.stdout);
  });
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exitCode = fail === 0 ? 0 : 1;
