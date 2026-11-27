// Join Key 的四种动作拥有守卫、本地事务和 Gateway 吊销进度。
// HTTP adapter 与测试 adapter 使用同一个 deleteToken seam；网络请求不持有 SQLite 事务。
import { isTokenNotFound } from './gateway-client.mjs';

export class JoinKeyLifecycle {
  #locks = new Map();
  #retrying = null;

  constructor(store, gateway) {
    this.store = store;
    this.gateway = gateway;
  }

  #transaction(work) {
    const db = this.store.db;
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  async #locked(memberId, work) {
    const previous = this.#locks.get(memberId) ?? Promise.resolve();
    const current = previous.catch(() => {}).then(work);
    this.#locks.set(memberId, current);
    try { return await current; }
    finally { if (this.#locks.get(memberId) === current) this.#locks.delete(memberId); }
  }

  #pending(memberId) {
    return this.store.db.prepare('SELECT * FROM join_key_revocations WHERE employee_id = ?').get(memberId);
  }

  #blocked() {
    return { ok: false, status: 409, error: 'Gateway 吊销未完成，暂不能恢复或换发密钥' };
  }

  #guard(actor, member) {
    if (!member) return null;
    if (actor.kind === 'employee' && actor.employee.id === member.id) return '不能对自己那把密钥动手（会立刻把自己断开）';
    if (this.store.permissionsOf(member.id).role?.is_admin && this.store.adminCount(member.id) === 0) {
      return `至少要留一个管理员：${member.username} 是最后一个，别动他的密钥`;
    }
    return null;
  }

  async issue(actor, { employeeId, label, replaceKeyId } = {}) {
    const memberId = Number(employeeId);
    if (!Number.isSafeInteger(memberId) || memberId <= 0) return { ok: false, status: 400, error: '网关密钥必须绑到一个成员（employeeId）' };
    return this.#locked(memberId, async () => {
      if (this.#pending(memberId)) return this.#blocked();
      const member = this.store.getEmployee(memberId);
      if (!member) return { ok: false, status: 400, error: '网关密钥必须绑到一个成员（employeeId）' };
      const existing = this.store.listJoinKeys().find((k) => k.employee_id === memberId);
      if (replaceKeyId !== undefined) {
        if (!existing || existing.id !== Number(replaceKeyId)) return { ok: false, status: 404, error: '网关密钥不存在' };
        return this.#begin(actor, existing, member, 'reissue', label ?? existing.label);
      }
      if (existing) return { ok: false, status: 409, error: '这个成员已有 Join Key；请恢复现有密钥或明确重建' };
      return this.#transaction(() => {
        const key = this.store.createJoinKey(label ?? `给 ${member.username}`, member.id);
        this.store.audit(actor.label, 'gateway-key.create', member.username, `key#${key.id}`);
        return { ok: true, key };
      });
    });
  }

  async #action(actor, keyId, action) {
    const initial = this.store.getJoinKey(keyId);
    if (!initial) return { ok: false, status: 404, error: '网关密钥不存在' };
    return this.#locked(initial.employee_id ?? `unbound:${initial.id}`, async () => {
      const key = this.store.getJoinKey(keyId);
      if (!key) return { ok: false, status: 404, error: '网关密钥不存在' };
      const pending = key.employee_id ? this.#pending(key.employee_id) : null;
      if (pending) return pending.action === action ? this.#drain(pending) : this.#blocked();
      // 恢复一把本来就有效的密钥是空操作。真正要恢复时也必须先收掉旧 Gateway 凭据：
      // 老版本「停用」只吊销本地 Device、不删 token，直接放行会让重新 Enroll 复用旧凭据。
      if (action === 'reactivate' && !key.revoked_at) return { ok: true, key };
      const member = key.employee_id ? this.store.getEmployee(key.employee_id) : null;
      return this.#begin(actor, key, member, action);
    });
  }

  deactivate(actor, keyId) { return this.#action(actor, keyId, 'deactivate'); }
  reactivate(actor, keyId) { return this.#action(actor, keyId, 'reactivate'); }
  delete(actor, keyId) { return this.#action(actor, keyId, 'delete'); }

  async #begin(actor, key, member, action, label = '') {
    // 恢复是「解除限制」，不是「动别人的钥匙」：最后一名管理员的钥匙被停用时，
    // 必须还能靠恢复救回来，所以恢复不套用「不能动自己 / 最后一个管理员」两条守卫。
    const guard = action === 'reactivate' ? null : this.#guard(actor, member);
    if (guard) return { ok: false, status: 400, error: guard };
    if (!member) {
      return this.#transaction(() => {
        if (action === 'delete') this.store.deleteJoinKey(key.id);
        else if (action === 'reactivate') this.store.reactivateJoinKey(key.id);
        else this.store.deactivateJoinKey(key.id);
        this.store.audit(actor.label, `gateway-key.${action}`, '', `key#${key.id}`);
        return { ok: true, key: this.store.getJoinKey(key.id) ?? key, revokedDevices: 0 };
      });
    }
    // 包括已吊销的历史 Device，确保之前尚未删掉的 Gateway token 也被收回；共享 token 去重。
    const tokenIds = [...new Set(this.store.listDevices(member.id).map((d) => d.gateway_token_id).filter((id) => id != null))];
    this.#transaction(() => {
      const revoked = this.store.revokeDevicesOf(member.id);
      this.store.deactivateJoinKey(key.id);
      if (action === 'delete' || action === 'reissue') this.store.setEmployeeStatus(member.id, 'suspended');
      this.store.db.prepare(`INSERT INTO join_key_revocations
        (employee_id, key_id, action, actor, label, token_ids, revoked_devices, started_at)
        VALUES (?,?,?,?,?,?,?,?)`).run(member.id, key.id, action, actor.label, String(label).slice(0, 60),
        JSON.stringify(tokenIds), revoked, new Date().toISOString());
      this.store.audit(actor.label, `gateway-key.${action}.pending`, member.username, `key#${key.id} Gateway 吊销待完成`);
    });
    return this.#drain(this.#pending(member.id));
  }

  async #drain(operation) {
    let remaining = JSON.parse(operation.token_ids);
    const member = this.store.getEmployee(operation.employee_id);
    const prefix = member ? `dsh-fleet:${member.username}` : null;
    // 本 Member 名下的团队 token（含响应丢失后没记下 id 的那些）
    const teamTokenIds = async () => {
      const accountUserId = member?.novaflow_user_id ?? member?.gateway_user_id;
      if (!prefix || !accountUserId) return [];
      const tokens = await this.gateway.listTokens(accountUserId);
      return tokens.filter((t) => t.name === prefix || t.name.startsWith(prefix + ':')).map((t) => t.id);
    };
    const pendingResult = (error) => {
      this.store.db.prepare('UPDATE join_key_revocations SET last_error = ? WHERE employee_id = ?')
        .run(String(error?.message ?? error).slice(0, 300), operation.employee_id);
      return { ok: true, status: 202, pending: true, message: 'Gateway 吊销未完成，旧 Join Key 和 Device 已在本地失效，正在自动重试',
        key: this.store.getJoinKey(operation.key_id), revokedDevices: operation.revoked_devices };
    };
    if (!operation.inventory_complete) {
      // Enroll 建 token 后若响应丢失，Device 可能尚未记下 ID。补查本 Member 的团队 token，避免漏收。
      try { remaining = [...new Set([...remaining, ...await teamTokenIds()])]; }
      catch (error) { return pendingResult(error); }
      this.store.db.prepare('UPDATE join_key_revocations SET token_ids = ?, inventory_complete = 1 WHERE employee_id = ?')
        .run(JSON.stringify(remaining), operation.employee_id);
    }
    const removed = new Set();
    // 删完再核对一轮：建 token 请求超时后迟到的响应可能带着新 id 才落地，
    // 只有连续一轮不再发现新 token，才算 Gateway 确认旧凭据失效。
    for (let round = 0; ; round++) {
      while (remaining.length) {
        const id = remaining[0];
        try { await this.gateway.deleteToken(id); }
        catch (error) {
          // 请求已成功但响应丢失 / 重启后重放，只有明确的 token_not_found 才算完成。
          if (!isTokenNotFound(error)) return pendingResult(error);
        }
        removed.add(id);
        remaining.shift();
        this.store.db.prepare('UPDATE join_key_revocations SET token_ids = ?, last_error = NULL WHERE employee_id = ?')
          .run(JSON.stringify(remaining), operation.employee_id);
      }
      let leaked;
      try { leaked = (await teamTokenIds()).filter((id) => !removed.has(id)); }
      catch (error) { return pendingResult(error); }
      if (!leaked.length) break;
      if (round >= 3) return pendingResult(new Error('Gateway 持续出现新的团队 token，继续自动重试'));
      remaining = leaked;
      this.store.db.prepare('UPDATE join_key_revocations SET token_ids = ? WHERE employee_id = ?')
        .run(JSON.stringify(remaining), operation.employee_id);
    }
    return this.#transaction(() => {
      let key = this.store.getJoinKey(operation.key_id);
      const username = key?.employee_username ?? '';
      if (operation.action === 'delete' || operation.action === 'reissue') {
        this.store.deleteJoinKey(operation.key_id);
        if (operation.action === 'reissue') key = this.store.createJoinKey(operation.label, operation.employee_id);
      } else if (operation.action === 'reactivate') {
        key = this.store.reactivateJoinKey(operation.key_id);
      }
      this.store.audit(operation.actor, `gateway-key.${operation.action}`, username,
        `key#${operation.key_id} Gateway 吊销完成，吊销 ${operation.revoked_devices} 台设备`);
      this.store.db.prepare('DELETE FROM join_key_revocations WHERE employee_id = ?').run(operation.employee_id);
      return { ok: true, key, revokedDevices: operation.revoked_devices };
    });
  }

  #rejectEnroll(error, reason) {
    this.store.audit('agent', 'join.reject', '', reason);
    return { ok: false, status: 403, error };
  }

  // 与生命周期动作共享 Member 锁，防止已开始的 Enroll 在 token 清单快照之后创建新凭据。
  async enroll(secret, provision, otherMemberIds = []) {
    const initial = this.store.joinKeyBySecret(secret);
    if (!initial?.employee_id) return this.#rejectEnroll('网关密钥无效或没有绑定成员', 'key_invalid');
    // Device 迁移同时锁住旧、新 Member；排序防止两台设备交叉换成员时死锁。
    const ids = [...new Set([initial.employee_id, ...otherMemberIds])].sort((a, b) => a - b);
    const locked = (index, work) => index === ids.length ? work() : this.#locked(ids[index], () => locked(index + 1, work));
    return locked(0, async () => {
      const key = this.store.joinKeyBySecret(secret);
      if (!key) return this.#rejectEnroll('网关密钥无效（可能已被管理员删除）', 'key_invalid');
      if (this.#pending(key.employee_id) || key.revoked_at) {
        return this.#rejectEnroll('网关密钥已被停用或 Gateway 吊销未完成，找管理员恢复后再入网', 'key_deactivated');
      }
      if (otherMemberIds.some((id) => this.#pending(id))) return this.#blocked();
      const member = this.store.getEmployee(key.employee_id);
      if (!member) return { ok: false, status: 403, error: '这把密钥绑定的成员已被删除' };
      const result = await provision(member, key);
      if (result.ok === false) return result;
      this.#transaction(() => {
        this.store.setEmployeeStatus(member.id, 'active');
        this.store.touchJoinKey(key.id);
        this.store.audit('agent', 'join', member.username, `device=${result.deviceId} key#${key.id}`);
      });
      return { ok: true, ...result };
    });
  }

  retryPending() {
    if (this.#retrying) return this.#retrying;
    this.#retrying = (async () => {
      const members = this.store.db.prepare('SELECT employee_id FROM join_key_revocations').all();
      for (const { employee_id: id } of members) {
        await this.#locked(id, async () => {
          const operation = this.#pending(id);
          if (!operation) return;
          try { await this.#drain(operation); }
          catch (error) {
            this.store.db.prepare('UPDATE join_key_revocations SET last_error = ? WHERE employee_id = ?')
              .run(String(error?.message ?? error).slice(0, 300), id);
          }
        });
      }
    })().finally(() => { this.#retrying = null; });
    return this.#retrying;
  }
}
