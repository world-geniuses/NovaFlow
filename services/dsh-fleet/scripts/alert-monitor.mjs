import { createAlertMonitor } from './alerting.mjs';

const monitor = createAlertMonitor();
const stop = monitor.start();
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    stop();
    process.exit(0);
  });
}
