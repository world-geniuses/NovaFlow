export function createDueScheduler({
  due,
  run,
  successKey,
  formatResult,
  formatError,
  onFailure = async () => {},
  retryMs = 5 * 60_000,
  log = console.log,
  error = console.error,
}) {
  let lastSuccessKey = null;
  let retryAfter = 0;
  let running = false;

  async function fail(failure, now) {
    retryAfter = now.getTime() + retryMs;
    error(formatError(failure));
    try { await onFailure(failure, now); } catch { /* alerting must not break scheduling */ }
    return { status: 'failed', error: failure };
  }

  async function tick(now = new Date()) {
    if (running) return { status: 'running' };
    if (now.getTime() < retryAfter) return { status: 'retry-wait' };
    let key;
    try {
      key = successKey(now);
      if (lastSuccessKey === key) return { status: 'already-succeeded' };
      if (!due(now)) return { status: 'not-due' };
    } catch (e) {
      return fail(e, now);
    }

    running = true;
    try {
      const result = await run(now);
      lastSuccessKey = key;
      log(formatResult(result));
      return { status: 'ok', result };
    } catch (e) {
      return fail(e, now);
    } finally {
      running = false;
    }
  }

  return { tick, lastSuccessDate: () => lastSuccessKey };
}
