// Alerting 公开行为：先记本地日志，再尝试 webhook；readiness/disk 告警去重且可恢复。
import assert from 'node:assert/strict';
import { createAlertMonitor, emitAlert } from '../scripts/alerting.mjs';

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

try {
  await t('alerts are logged before the webhook is delivered', async () => {
    const events = [];
    const result = await emitAlert(
      { type: 'backup.failed', severity: 'critical', message: 'backup failed', details: { reason: 'disk' } },
      {
        env: { ALERT_WEBHOOK_URL: 'https://hooks.example.test/alerts' },
        log: (line) => events.push(['log', line]),
        error: (line) => events.push(['error', line]),
        fetchImpl: async (url, init) => {
          events.push(['webhook', url, JSON.parse(init.body)]);
          return { ok: true, status: 200 };
        },
      },
    );
    assert.equal(result.logged, true);
    assert.equal(result.delivered, true);
    assert.equal(events[0][0], 'log');
    assert.equal(events[0][1].includes('backup.failed'), true);
    assert.equal(events[1][0], 'webhook');
    assert.equal(events[1][2].message, 'backup failed');
  });

  await t('webhook failure does not erase the local alert record', async () => {
    const events = [];
    const result = await emitAlert(
      { type: 'restore.failed', severity: 'critical', message: 'restore failed' },
      {
        env: { ALERT_WEBHOOK_URL: 'https://hooks.example.test/alerts' },
        log: (line) => events.push(['log', line]),
        error: (line) => events.push(['error', line]),
        fetchImpl: async () => { throw new Error('webhook down'); },
      },
    );
    assert.equal(result.logged, true);
    assert.equal(result.delivered, false);
    assert.equal(events[0][0], 'log');
    assert.equal(events.some(([kind]) => kind === 'error'), true);
  });

  await t('readiness alerts fire only after the configured consecutive failures', async () => {
    const emitted = [];
    let healthy = false;
    const monitor = createAlertMonitor({
      failureThreshold: 2,
      diskThreshold: 200,
      diskPath: '/tmp',
      checkReadiness: async () => ({ ok: healthy }),
      diskUsage: () => 1,
      emit: async (event) => { emitted.push(event); },
    });
    await monitor.tick();
    await monitor.tick();
    assert.equal(emitted.filter((event) => event.type === 'readiness.failed').length, 1);
    await monitor.tick();
    assert.equal(emitted.filter((event) => event.type === 'readiness.failed').length, 1);
    healthy = true;
    await monitor.tick();
    healthy = false;
    await monitor.tick();
    await monitor.tick();
    assert.equal(emitted.filter((event) => event.type === 'readiness.failed').length, 2);
  });

  await t('disk alerts fire once per crossing and reset below the threshold', async () => {
    const emitted = [];
    let usage = 90;
    const monitor = createAlertMonitor({
      failureThreshold: 2,
      diskThreshold: 80,
      diskPath: '/tmp',
      checkReadiness: async () => ({ ok: true }),
      diskUsage: () => usage,
      emit: async (event) => { emitted.push(event); },
    });
    await monitor.tick();
    await monitor.tick();
    assert.equal(emitted.filter((event) => event.type === 'disk.threshold').length, 1);
    usage = 50;
    await monitor.tick();
    usage = 90;
    await monitor.tick();
    assert.equal(emitted.filter((event) => event.type === 'disk.threshold').length, 2);
  });
} finally {
  // no persistent state: the monitor is explicitly stopped or timers are never started in tests
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exitCode = fail === 0 ? 0 : 1;
