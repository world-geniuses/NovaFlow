// 安装身份独立于 config.json；解绑只移除成员凭据，保留设备身份。
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const normalize = (cp) => String(cp ?? '').replace(/\/+$/, '');

export function deviceIdentity(home, enrollment = null) {
  const file = path.join(home, 'device-identity.json');
  if (!existsSync(file)) {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const identity = {
      deviceUid: randomUUID(), deviceSecret: randomBytes(32).toString('hex'),
      // 升级后的首次解绑也能保留旧行的认领凭据，不能按主机名猜测。
      legacyEnrollment: enrollment?.deviceToken
        ? { controlPlane: normalize(enrollment.controlPlane), deviceToken: enrollment.deviceToken } : null,
    };
    const temp = `${file}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temp, JSON.stringify(identity, null, 2), { mode: 0o600, flag: 'wx' });
      // 先完整写入再原子发布；并发首登只有一个身份获胜。
      try { linkSync(temp, file); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    } finally { rmSync(temp, { force: true }); }
  }
  const identity = JSON.parse(readFileSync(file, 'utf8'));
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(identity.deviceUid ?? '') || !/^[0-9a-f]{64}$/.test(identity.deviceSecret ?? '')) {
    throw new Error('本机设备身份文件损坏，请恢复 device-identity.json');
  }
  return identity;
}

export function identityForJoin(home, cp, enrollment = null) {
  const identity = deviceIdentity(home, enrollment);
  const prior = enrollment?.deviceToken ? enrollment : identity.legacyEnrollment;
  return {
    deviceUid: identity.deviceUid, deviceSecret: identity.deviceSecret,
    ...(prior?.deviceToken && normalize(prior.controlPlane) === normalize(cp)
      ? { previousDeviceToken: prior.deviceToken } : {}),
  };
}
