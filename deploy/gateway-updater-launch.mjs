// 首次安装可临时从 bootstrap 运行，更新完成后始终加载已部署版本。
import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
const repository = process.cwd();
const normal = path.join(repository, 'scripts/gateway-updater.mjs');
const bootstrap = path.join(process.env.FLEET_UPDATE_HOME || path.join(repository, '.dsh-fleet-updater'), 'bootstrap/gateway-updater.mjs');
const { startUpdater } = await import(pathToFileURL(existsSync(normal) ? normal : bootstrap).href);
await startUpdater();
