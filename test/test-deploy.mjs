// 部署 CLI 的公开行为：备份先于替换、失败不升级、readiness 失败自动回滚、rollback 只换版本。
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { deploy, rollback } from '../scripts/deploy.mjs';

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

const root = mkdtempSync(path.join(os.tmpdir(), 'fleet-deploy-'));
const stateFile = 'deploy-state.json';
const statePath = path.join(root, stateFile);

const makeRunner = ({ current = 'oldhash', failWhen } = {}) => {
  const calls = [];
  const runner = (command, args, options) => {
    calls.push({ command, args: [...args], options });
    if (failWhen?.({ command, args, calls })) throw new Error('fake command failure');
    if (command === 'docker' && args[0] === '--version') return { stdout: 'Docker version' };
    if (command === 'docker' && args[0] === 'compose' && args[1] === 'version') return { stdout: 'Docker Compose version' };
    if (command === 'docker' && args[0] === 'info') return { stdout: 'Docker info' };
    if (command === 'git' && args[0] === 'status') return { stdout: '' };
    if (command === 'git' && args[0] === 'rev-parse') {
      const ref = args.at(-1);
      return { stdout: ref === 'HEAD' ? current : ref };
    }
    return { stdout: '' };
  };
  return { calls, runner };
};

const hasCommand = (calls, predicate) => calls.some(predicate);
const callIndex = (calls, predicate) => calls.findIndex(predicate);

try {
  await t('non-interactive deploy requires --yes before touching Docker or Git', async () => {
    const { calls, runner } = makeRunner();
    assert.throws(() => deploy({ revision: 'main', runner, cwd: root, stateFile }), /--yes/);
    assert.equal(calls.length, 0);
  });

  await t('active deployment locks reject concurrent work and stale locks can be recovered', async () => {
    const lock = path.join(root, '.dsh-fleet-deploy.lock');
    const { calls, runner } = makeRunner();
    writeFileSync(lock, String(process.pid));
    assert.throws(() => deploy({yes:true,cwd:root,runner}), /已有部署/); assert.equal(calls.length,0);
    writeFileSync(lock,'2147483647');
    assert.throws(() => deploy({yes:true,cwd:root,runner:()=>{throw Error('stop');}}), /Docker/);
    assert.equal(existsSync(lock),false);
  });

  await t('CLI accepts the documented deploy action', async () => {
    const emptyPath = path.join(root, 'empty-path');
    mkdirSync(emptyPath, { recursive: true });
    const result = spawnSync(
      process.execPath,
      [path.resolve(import.meta.dirname, '..', 'scripts', 'deploy.mjs'), 'deploy', '--yes'],
      { cwd: root, env: { ...process.env, PATH: emptyPath }, encoding: 'utf8' },
    );
    assert.doesNotMatch(result.stderr, /未知参数：deploy/);
    assert.match(result.stderr, /Docker 不可用|找不到命令/);
  });

  await t('missing Docker fails with installation guidance', async () => {
    const runner = () => { throw new Error('not found'); };
    assert.throws(
      () => deploy({ revision: 'main', yes: true, runner, cwd: root, stateFile, platform: 'darwin' }),
      /Docker Desktop/,
    );
  });

  await t('successful deploy backs up before replacing containers and records state', async () => {
    const { calls, runner } = makeRunner();
    const result = deploy({
      revision: 'main',
      yes: true,
      runner,
      cwd: root,
      stateFile,
      waitForReadyImpl: () => {},
    });
    assert.deepEqual(result, { currentRevision: 'main', previousRevision: null });
    const backupIndex = callIndex(calls, ({ command, args }) => command === 'docker' && args.includes('scripts/backup.mjs'));
    const upIndex = callIndex(calls, ({ command, args }) => command === 'docker' && args.includes('up'));
    assert.equal(backupIndex >= 0, true);
    assert.equal(backupIndex < upIndex, true);
    assert.equal(calls[backupIndex].args.includes('--skip-if-missing'), true);
    // Fresh/cleared volumes must not be initialized by an old dependency image.
    assert.equal(calls[backupIndex].args.includes('--no-deps'), true);
    assert.deepEqual(JSON.parse(readFileSync(statePath, 'utf8')), {
      currentRevision: 'main',
      previousRevision: null,
      updatedAt: JSON.parse(readFileSync(statePath, 'utf8')).updatedAt,
    });
  });

  await t('backup failure prevents container replacement', async () => {
    const { calls, runner } = makeRunner({
      failWhen: ({ command, args }) => command === 'docker' && args.includes('scripts/backup.mjs'),
    });
    assert.throws(() => deploy({
      revision: 'main',
      yes: true,
      runner,
      cwd: root,
      stateFile,
      waitForReadyImpl: () => {},
    }), /fake command failure/);
    assert.equal(hasCommand(calls, ({ command, args }) => command === 'docker' && args.includes('up')), false);
  });

  await t('readiness failure automatically rolls back the application revision', async () => {
    writeFileSync(statePath, JSON.stringify({
      currentRevision: 'oldhash',
      previousRevision: null,
      updatedAt: new Date().toISOString(),
    }));
    const { calls, runner } = makeRunner();
    let readyCalls = 0;
    assert.throws(() => deploy({
      revision: 'main',
      yes: true,
      runner,
      cwd: root,
      stateFile,
      waitForReadyImpl: () => {
        readyCalls++;
        if (readyCalls === 1) throw new Error('not ready');
      },
    }), /not ready/);
    assert.equal(readyCalls, 2);
    const checkouts = calls
      .filter(({ command, args }) => command === 'git' && args[0] === 'checkout')
      .map(({ args }) => args.at(-1));
    assert.deepEqual(checkouts, ['main', 'oldhash']);
  });

  await t('rollback redeploys the previous application revision without touching databases', async () => {
    writeFileSync(statePath, JSON.stringify({
      currentRevision: 'newhash',
      previousRevision: 'oldhash',
      updatedAt: new Date().toISOString(),
    }));
    const { calls, runner } = makeRunner({ current: 'newhash' });
    const result = rollback({
      yes: true,
      runner,
      cwd: root,
      stateFile,
      waitForReadyImpl: () => {},
    });
    assert.deepEqual(result, { currentRevision: 'oldhash', previousRevision: 'newhash' });
    assert.equal(hasCommand(calls, ({ command, args }) => command === 'git' && args[0] === 'checkout' && args.at(-1) === 'oldhash'), true);
    assert.equal(hasCommand(calls, ({ command, args }) => command === 'docker' && args.includes('scripts/restore-verify.mjs')), false);
    const saved = JSON.parse(readFileSync(statePath, 'utf8'));
    assert.equal(saved.currentRevision, 'oldhash');
    assert.equal(saved.previousRevision, 'newhash');
  });
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exitCode = fail === 0 ? 0 : 1;
