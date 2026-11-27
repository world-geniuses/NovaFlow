import { statfsSync } from 'node:fs';

const numberFromEnv = (env, key, fallback) => {
  const value = Number(env[key] ?? fallback);
  return Number.isFinite(value) ? value : fallback;
};

export function alertConfigFromEnv(env = process.env) {
  return {
    webhookUrl: String(env.ALERT_WEBHOOK_URL ?? '').trim(),
    failureThreshold: numberFromEnv(env, 'ALERT_READINESS_FAILURES', 3),
    diskThreshold: numberFromEnv(env, 'ALERT_DISK_PERCENT', 85),
    intervalMs: numberFromEnv(env, 'ALERT_CHECK_INTERVAL_MS', 30_000),
    diskPath: env.ALERT_DISK_PATH ?? '/monitor/backups',
    gatewayReadyUrl: env.GATEWAY_READY_URL ?? 'http://gateway:3420/ready',
    controlPlaneReadyUrl: env.CONTROL_PLANE_READY_URL ?? 'http://control-plane:3400/ready',
  };
}

export async function emitAlert(event, {
  env = process.env,
  fetchImpl = globalThis.fetch,
  log = console.log,
  error = console.error,
} = {}) {
  const payload = {
    at: new Date().toISOString(),
    severity: 'warning',
    ...event,
  };
  log(`[alert] ${JSON.stringify(payload)}`);

  const { webhookUrl } = alertConfigFromEnv(env);
  if (!webhookUrl) return { logged: true, delivered: false, payload };

  try {
    const response = await fetchImpl(webhookUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error(`webhook HTTP ${response.status}`);
    return { logged: true, delivered: true, payload };
  } catch (e) {
    error(`[alert] webhook 失败：${String(e?.message ?? e)}`);
    return { logged: true, delivered: false, payload, error: e };
  }
}

export function failureAlert(type, message, source, error) {
  return {
    type,
    severity: 'critical',
    message,
    details: { source, error: String(error?.message ?? error) },
  };
}

export async function checkReadiness({
  gatewayReadyUrl,
  controlPlaneReadyUrl,
  fetchImpl = globalThis.fetch,
  timeoutMs = 3000,
}) {
  const check = async (service, url) => {
    try {
      const response = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
      return { service, ok: response.ok, status: response.status };
    } catch (e) {
      return { service, ok: false, error: String(e?.message ?? e) };
    }
  };
  const services = await Promise.all([
    check('gateway', gatewayReadyUrl),
    check('control-plane', controlPlaneReadyUrl),
  ]);
  return { ok: services.every((service) => service.ok), services };
}

export function diskUsagePercent(diskPath) {
  const stats = statfsSync(diskPath);
  const total = stats.blocks * stats.bsize;
  const available = stats.bavail * stats.bsize;
  if (!total) throw new Error(`无法计算磁盘容量：${diskPath}`);
  return ((total - available) / total) * 100;
}

export function createAlertMonitor({
  env = process.env,
  emit = (event) => emitAlert(event, { env }),
  log = console.log,
  error = console.error,
  checkReadiness: checkReadinessImpl,
  diskUsage,
  failureThreshold,
  diskThreshold,
  intervalMs,
  diskPath,
} = {}) {
  const config = {
    ...alertConfigFromEnv(env),
    ...(failureThreshold !== undefined ? { failureThreshold } : {}),
    ...(diskThreshold !== undefined ? { diskThreshold } : {}),
    ...(intervalMs !== undefined ? { intervalMs } : {}),
    ...(diskPath !== undefined ? { diskPath } : {}),
  };
  const readinessCheck = checkReadinessImpl ?? (() => checkReadiness({
    gatewayReadyUrl: config.gatewayReadyUrl,
    controlPlaneReadyUrl: config.controlPlaneReadyUrl,
  }));
  const diskUsageImpl = diskUsage ?? (() => diskUsagePercent(config.diskPath));
  let consecutiveFailures = 0;
  let readinessAlerted = false;
  let diskAlerted = false;

  async function tick() {
    let readiness;
    try {
      readiness = await readinessCheck();
    } catch (e) {
      readiness = { ok: false, error: String(e?.message ?? e) };
    }

    if (readiness.ok) {
      consecutiveFailures = 0;
      readinessAlerted = false;
    } else {
      consecutiveFailures++;
      if (consecutiveFailures >= config.failureThreshold && !readinessAlerted) {
        readinessAlerted = true;
        await emit({
          type: 'readiness.failed',
          severity: 'critical',
          message: `readiness 连续失败 ${consecutiveFailures} 次`,
          details: readiness,
        });
      }
    }

    try {
      const usage = Number(diskUsageImpl());
      if (usage >= config.diskThreshold) {
        if (!diskAlerted) {
          diskAlerted = true;
          await emit({
            type: 'disk.threshold',
            severity: 'critical',
            message: `磁盘使用率 ${usage.toFixed(1)}% 达到阈值 ${config.diskThreshold}%`,
            details: { path: config.diskPath, usage, threshold: config.diskThreshold },
          });
        }
      } else {
        diskAlerted = false;
      }
    } catch (e) {
      error(`[alert] 磁盘检查失败：${String(e?.message ?? e)}`);
    }
  }

  function start() {
    void tick();
    const timer = setInterval(() => { void tick(); }, config.intervalMs);
    return () => clearInterval(timer);
  }

  return { tick, start, config };
}
