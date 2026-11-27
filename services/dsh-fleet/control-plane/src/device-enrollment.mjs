import { timingSafeEqual } from 'node:crypto';
import { isTokenNotFound } from './gateway-client.mjs';
import { newCode, sha256 } from './store.mjs';

const reject = (error, status = 403) => ({ ok: false, status, error });
const sameHash = (actual, expected) => typeof actual === 'string' && actual.length === expected.length
  && timingSafeEqual(Buffer.from(actual), Buffer.from(expected));

// 一次 Enroll 轮换凭据；安装身份决定是否复用 Device。网络调用不持有 SQLite 事务。
export class DeviceEnrollment {
  #locks = new Map();

  constructor(store, gateway, joinKeys) {
    this.store = store;
    this.gateway = gateway;
    this.joinKeys = joinKeys;
  }

  async enroll(secret, body, provision) {
    const { deviceUid, deviceSecret, previousDeviceToken } = body;
    const stable = deviceUid !== undefined || deviceSecret !== undefined;
    if (stable && (typeof deviceUid !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(deviceUid)
      || typeof deviceSecret !== 'string' || !/^[0-9a-f]{64}$/.test(deviceSecret))) {
      return reject('设备身份格式无效', 400);
    }
    // 兼容旧客户端；它们尚无稳定身份，仍沿用一次入网一行的协议。
    if (!stable) return this.joinKeys.enroll(secret, async (member, key) => {
      const deviceToken = newCode(32);
      const device = this.store.upsertDevice(member.id, sha256(deviceToken), {
        label: body.deviceLabel, profile: body.profile, joinKeyId: key.id,
      });
      return provision(member, device, deviceToken);
    });

    const previous = this.#locks.get(deviceUid) ?? Promise.resolve();
    const current = previous.catch(() => {}).then(async () => {
      const secretHash = sha256(deviceSecret);
      const resolveDevice = () => {
        const known = this.store.deviceByUid(deviceUid);
        if (known) return sameHash(known.identity_secret_hash, secretHash) ? known : reject('设备身份验证失败');
        // 旧行只允许凭其旧令牌认领，包括已经吊销的令牌；新 Join Key 仍须正常验证。
        const legacy = typeof previousDeviceToken === 'string' ? this.store.deviceByToken(previousDeviceToken) : null;
        if (legacy?.device_uid) return reject('旧设备已经绑定另一份安装身份');
        return legacy;
      };
      const initial = resolveDevice();
      if (initial?.ok === false) return initial;
      return this.joinKeys.enroll(secret, async (member, key) => {
        const existing = resolveDevice();
        if (existing?.ok === false) return existing;
        const deviceToken = newCode(32);
        const fields = { label: body.deviceLabel, profile: body.profile, joinKeyId: key.id };
        let device;
        if (existing) {
          // 先记下可重试的安装身份、使旧控制面令牌失效；Gateway 确认收回后才迁移。
          this.store.attachDeviceIdentity(existing.id, deviceUid, secretHash);
          this.store.revokeDevice(existing.id);
          if (existing.gateway_token_id != null) {
            // 老版本按 label 共享 token；不能留下仍自称有效却已失去网关凭据的旧行。
            this.store.revokeDevicesUsingToken(existing.gateway_token_id);
            try { await this.gateway.deleteToken(existing.gateway_token_id); }
            catch (error) { if (!isTokenNotFound(error)) throw error; }
          }
          device = this.store.rebindDevice(existing.id, member.id, sha256(deviceToken), fields);
          if (existing.employee_id !== member.id) this.store.audit('agent', 'device.rebind', member.username,
            `device=${device.id} fromMember=${existing.employee_id} toMember=${member.id}`);
        } else {
          device = this.store.upsertDevice(member.id, sha256(deviceToken), {
            ...fields, deviceUid, identitySecretHash: secretHash,
          });
        }
        return provision(member, device, deviceToken);
      }, initial ? [initial.employee_id] : []);
    });
    this.#locks.set(deviceUid, current);
    try { return await current; }
    finally { if (this.#locks.get(deviceUid) === current) this.#locks.delete(deviceUid); }
  }

  // 账户制入网：成员已经由 NovaFlow 账号确定，设备逻辑与 Join Key 入网一致。
  async enrollAccount(employee, body, provision) {
    const { deviceUid, deviceSecret, previousDeviceToken } = body;
    const stable = deviceUid !== undefined || deviceSecret !== undefined;
    if (stable && (typeof deviceUid !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(deviceUid)
      || typeof deviceSecret !== 'string' || !/^[0-9a-f]{64}$/.test(deviceSecret))) {
      return reject('设备身份格式无效', 400);
    }
    if (!stable) {
      const deviceToken = newCode(32);
      const device = this.store.upsertDevice(employee.id, sha256(deviceToken), {
        label: body.deviceLabel, profile: body.profile,
      });
      return provision(employee, device, deviceToken);
    }

    const previous = this.#locks.get(deviceUid) ?? Promise.resolve();
    const current = previous.catch(() => {}).then(async () => {
      const secretHash = sha256(deviceSecret);
      const resolveDevice = () => {
        const known = this.store.deviceByUid(deviceUid);
        if (known) return sameHash(known.identity_secret_hash, secretHash) ? known : reject('设备身份验证失败');
        const legacy = typeof previousDeviceToken === 'string' ? this.store.deviceByToken(previousDeviceToken) : null;
        if (legacy?.device_uid) return reject('旧设备已经绑定另一份安装身份');
        return legacy;
      };
      const initial = resolveDevice();
      if (initial?.ok === false) return initial;
      const existing = resolveDevice();
      if (existing?.ok === false) return existing;
      const deviceToken = newCode(32);
      const fields = { label: body.deviceLabel, profile: body.profile, joinKeyId: null };
      let device;
      if (existing) {
        this.store.attachDeviceIdentity(existing.id, deviceUid, secretHash);
        this.store.revokeDevice(existing.id);
        if (existing.gateway_token_id != null) {
          this.store.revokeDevicesUsingToken(existing.gateway_token_id);
          try { await this.gateway.deleteToken(existing.gateway_token_id); }
          catch (error) { if (!isTokenNotFound(error)) throw error; }
        }
        device = this.store.rebindDevice(existing.id, employee.id, sha256(deviceToken), fields);
        if (existing.employee_id !== employee.id) this.store.audit('account', 'device.rebind', employee.username,
          `device=${device.id} fromMember=${existing.employee_id} toMember=${employee.id}`);
      } else {
        device = this.store.upsertDevice(employee.id, sha256(deviceToken), {
          ...fields, deviceUid, identitySecretHash: secretHash,
        });
      }
      return provision(employee, device, deviceToken);
    });
    this.#locks.set(deviceUid, current);
    try { return await current; }
    finally { if (this.#locks.get(deviceUid) === current) this.#locks.delete(deviceUid); }
  }
}
