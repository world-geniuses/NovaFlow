// 首次入网的回归：全新机器上 `~/.dsh-fleet` 还不存在（Windows 尤其如此），
// 写凭据必须自建目录 —— 以前这里漏了 mkdirSync，页面入网会以原生 ENOENT 崩掉。
import assert from 'node:assert/strict';
import { existsSync, readFileSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { _writeEnrollment } from './src/dsh-plugin.mjs';
import { deviceIdentity, identityForJoin } from './src/device-identity.mjs';

let pass = 0;
const t = (name, fn) => {
  try { fn(); console.log(`  ✓ ${name}`); pass++; }
  catch (e) { console.log(`  ✗ ${name}\n     ${e.message.split('\n')[0]}`); process.exitCode = 1; }
};

console.log('① 首登：FLEET_HOME 不存在时要自建目录再写 config.json');
const tmp = mkdtempSync(path.join(os.tmpdir(), 'dsh-fleet-enroll-'));
// 中间层级也不存在，模拟「用户目录下从没有过 .dsh-fleet」的真实首登
const home = path.join(tmp, 'sub', '.dsh-fleet');
const configPath = path.join(home, 'config.json');

t('目录不存在也能写入（不再 ENOENT）', () => {
  assert.equal(existsSync(home), false, '前置：目录本来不该存在');
  _writeEnrollment({ controlPlane: 'https://cp.example', deviceToken: 'tok' }, home);
  assert.ok(existsSync(configPath), 'config.json 应被创建');
  const cfg = JSON.parse(readFileSync(configPath, 'utf8'));
  assert.equal(cfg.controlPlane, 'https://cp.example');
  assert.equal(cfg.deviceToken, 'tok');
});

t('重复写入幂等（覆盖，不删别的）', () => {
  _writeEnrollment({ controlPlane: 'https://cp2.example' }, home);
  assert.equal(JSON.parse(readFileSync(configPath, 'utf8')).controlPlane, 'https://cp2.example');
});

t('安装身份在解绑、切换成员和重启后保持；不同安装使用不同身份', () => {
  const first = identityForJoin(home, 'https://cp.example/', { controlPlane: 'https://cp.example', deviceToken: 'legacy' });
  rmSync(configPath);
  const second = identityForJoin(home, 'https://cp.example');
  assert.deepEqual(second, first);
  assert.equal(identityForJoin(home, 'https://other.example').previousDeviceToken, undefined);
  assert.equal(identityForJoin(home, 'https://cp.example', { controlPlane: 'https://cp.example', deviceToken: 'new' }).previousDeviceToken, 'new');
  const other = deviceIdentity(path.join(tmp, 'other-install'));
  assert.notEqual(other.deviceUid, first.deviceUid);
  assert.notEqual(other.deviceSecret, first.deviceSecret);
  if (process.platform !== 'win32') assert.equal(statSync(path.join(home, 'device-identity.json')).mode & 0o777, 0o600);
});

t('身份损坏时报告错误，不能静默生成新身份增加设备', () => {
  writeFileSync(path.join(home, 'device-identity.json'), '{}');
  assert.throws(() => deviceIdentity(home), /身份文件损坏/);
});

rmSync(tmp, { recursive: true, force: true });

console.log(`\n结果：${pass} 通过`);
