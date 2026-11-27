// 控制面存储：Node 24 原生 node:sqlite，无外部依赖。
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes } from 'node:crypto';
import { accessSync, constants, mkdirSync } from 'node:fs';
import path from 'node:path';

// Buffer 按原始字节哈希；先 String() 会把不同非法 UTF-8 字节解码成同一替换字符。
export const sha256 = (s) => createHash('sha256').update(s).digest('hex');
export const newCode = (n = 24) => randomBytes(n).toString('hex');

/**
 * 权限点。**权限组 = 一组权限点**，成员的身份也挂在权限组上；判断权限只看「你是谁、属于哪个权限组」，
 * 不看「你手里哪串钥匙」—— 所以把人升级/降级之后，那台 dsh 下次同步就会换界面，不必重新绑定。
 *
 * 命名约定 `<资源>:write`；`view` 是「能不能看到看板」这条总闸。
 */
export const PERMISSIONS = [
  { id: 'view', label: '看看板', hint: '用量 / 价格表 / 渠道 / 成员 / 审计' },
  { id: 'audit:read', label: '看审计', hint: '谁在什么时候做了什么' },
  { id: 'pricing:write', label: '改价', hint: '改模型单价' },
  { id: 'channels:write', label: '管渠道', hint: '上游渠道增删改' },
  { id: 'members:write', label: '管成员', hint: '建成员 / 发码发额度 / 改策略 / 立即同步' },
  { id: 'keys:write', label: '管密钥与权限', hint: '建密钥、改成员的权限组、把人升级或降级' },
  { id: 'system:update', label: '更新网关', hint: '检测 GitHub 网关版本并部署，含备份与回滚' },
  { id: 'plugins:approve', label: '审批插件', hint: '通过/驳回团队插件库里的上传（上传本身人人可做）' },
];
export const ALL_PERMISSIONS = PERMISSIONS.map((p) => p.id);
export const ADMIN_PERMISSIONS = ALL_PERMISSIONS;

/** 内置分组的定义（播种用；管理员分组拿着全部权限点） */
export const BUILTIN_ROLES = [
  { name: '成员', perms: [] },
  { name: '只读', perms: ['view', 'audit:read'] },
  { name: '运维', perms: ['view', 'channels:write', 'members:write', 'pricing:write'] },
  { name: '管理员', perms: ADMIN_PERMISSIONS, builtin: true, isAdmin: true },
];

/** 策略对象 → 生效配置（这就是下发给各台 dsh 的东西，改它就会变 configVersion） */
export function policyConfig(policy) {
  const models = policy.model_mode === 'free' ? [] : JSON.parse(policy.allowed_models || '[]');
  return {
    modelMode: policy.model_mode,
    allowedModels: models,
    // locked = 令牌只放一个模型（界面不可换）；allowlist = 放多个可自由切；free = 不启用模型限制
    modelLimitsEnabled: policy.model_mode !== 'free',
  };
}

export function configVersion(employee, policy) {
  return sha256(JSON.stringify({
    e: employee.id,
    u: employee.username,
    p: policy.id,
    c: policyConfig(policy),
    q: employee.quota_granted_usd ?? 0,
    // 权限组必须进版本号：否则改完分组版本不变，控制面一直回 changed:false，
    // 那台 dsh 永远看不到新权限 ——「改权限免重新绑定即时生效」就断了。
    r: employee.role_id ?? null,
  })).slice(0, 16);
}

export class Store {
  constructor(dbPath) {
    this.dbPath = dbPath;
    mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS policies (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL UNIQUE,
        model_mode TEXT NOT NULL,             -- locked | allowlist | free
        allowed_models TEXT NOT NULL DEFAULT '[]',
        note TEXT DEFAULT '',
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS roles (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL UNIQUE,
        permissions TEXT NOT NULL DEFAULT '[]',
        -- is_admin：这个分组算不算「管理员」——「至少留一个管理员」这条守卫认它
        is_admin INTEGER NOT NULL DEFAULT 0,
        builtin INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS employees (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        email TEXT DEFAULT '',
        username TEXT NOT NULL UNIQUE,        -- 网关(new-api)里的用户名
        gateway_user_id INTEGER,
        novaflow_user_id INTEGER,
        policy_id INTEGER NOT NULL,
        role_id INTEGER,
        quota_granted_usd REAL NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'active',
        created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS devices (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        employee_id INTEGER NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        label TEXT DEFAULT '',
        profile TEXT DEFAULT '',
        gateway_token_id INTEGER,
        gateway_token_name TEXT DEFAULT '',
        -- 入网用的那把 join key：停用密钥时只切断「用它入网」的设备（#19）
        join_key_id INTEGER,
        last_seen TEXT,
        created_at TEXT NOT NULL,
        revoked_at TEXT
      );
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS join_keys (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        key TEXT NOT NULL UNIQUE,
        label TEXT DEFAULT '',
        -- 绑定到某个成员：绑定后这把钥匙就代表那个人，入网时不再看客户端自报的用户名（也就冒不了名）
        employee_id INTEGER,
        created_at TEXT NOT NULL,
        revoked_at TEXT,
        used_count INTEGER NOT NULL DEFAULT 0,
        last_used_at TEXT
      );
      CREATE TABLE IF NOT EXISTS join_key_revocations (
        employee_id INTEGER PRIMARY KEY,
        key_id INTEGER NOT NULL,
        action TEXT NOT NULL,
        actor TEXT NOT NULL,
        label TEXT NOT NULL DEFAULT '',
        token_ids TEXT NOT NULL DEFAULT '[]',
        inventory_complete INTEGER NOT NULL DEFAULT 0,
        revoked_devices INTEGER NOT NULL,
        started_at TEXT NOT NULL,
        last_error TEXT
      );
      CREATE TABLE IF NOT EXISTS plugins (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        version TEXT NOT NULL DEFAULT '',
        description TEXT DEFAULT '',
        filename TEXT DEFAULT '',
        size INTEGER NOT NULL DEFAULT 0,
        sha256 TEXT NOT NULL,
        -- 内容寻址：文件按 sha256 落盘，同内容多次上传只存一份
        status TEXT NOT NULL DEFAULT 'pending',     -- pending | approved | rejected
        uploader TEXT NOT NULL,
        uploader_employee_id INTEGER,
        created_at TEXT NOT NULL,
        reviewed_by TEXT DEFAULT '',
        reviewed_at TEXT,
        review_note TEXT DEFAULT '',
        downloads INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS reports (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL,
        employee_id INTEGER NOT NULL,
        device_id INTEGER,
        session_id TEXT DEFAULT '',
        workspace TEXT DEFAULT '',
        model TEXT DEFAULT '',
        duration_ms INTEGER DEFAULT 0,
        client_used_quota INTEGER DEFAULT 0,
        authority_used_quota INTEGER DEFAULT 0,
        delta_quota INTEGER DEFAULT 0,
        payload TEXT DEFAULT ''
      );
      CREATE TABLE IF NOT EXISTS audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL,
        actor TEXT NOT NULL,
        action TEXT NOT NULL,
        target TEXT DEFAULT '',
        detail TEXT DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS idx_reports_emp ON reports(employee_id, ts);
    `);
    this.#migrate();
    this.#seed();
  }

  readable() {
    try {
      accessSync(this.dbPath, constants.R_OK);
      this.db.prepare('SELECT name FROM sqlite_master LIMIT 1').get();
      return true;
    } catch {
      return false;
    }
  }

  /** 轻量迁移：老库补列 / 改列名（CREATE TABLE IF NOT EXISTS 不会动已存在的表） */
  #migrate() {
    const colsOf = (t) => this.db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);
    // new-api 已经不在链路里了，列名跟着改掉，免得后来人以为还有个 new-api 在
    if (colsOf('employees').includes('newapi_user_id')) {
      this.db.exec('ALTER TABLE employees RENAME COLUMN newapi_user_id TO gateway_user_id');
    }
    const dcol = colsOf('devices');
    if (dcol.includes('newapi_token_id')) this.db.exec('ALTER TABLE devices RENAME COLUMN newapi_token_id TO gateway_token_id');
    if (dcol.includes('newapi_token_name')) this.db.exec('ALTER TABLE devices RENAME COLUMN newapi_token_name TO gateway_token_name');
    // 入网密钥后来才加「绑定到某个成员」这一列
    if (!colsOf('join_keys').includes('employee_id')) this.db.exec('ALTER TABLE join_keys ADD COLUMN employee_id INTEGER');
    // 单成员单密钥：有冲突的历史库必须显式选择保留项，不自动作废任何凭据。
    const duplicates = this.db.prepare(`SELECT employee_id FROM join_keys WHERE employee_id IS NOT NULL
      GROUP BY employee_id HAVING COUNT(*) > 1`).all();
    if (duplicates.length) throw new Error(`一个成员只能保留一把 Join Key；请先处理重复密钥的 Member：${duplicates.map((r) => r.employee_id).join(', ')}`);
    this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_join_keys_member ON join_keys(employee_id) WHERE employee_id IS NOT NULL');

    if (!colsOf('devices').includes('join_key_id')) this.db.exec('ALTER TABLE devices ADD COLUMN join_key_id INTEGER');
    if (!colsOf('devices').includes('device_uid')) this.db.exec('ALTER TABLE devices ADD COLUMN device_uid TEXT');
    if (!colsOf('devices').includes('identity_secret_hash')) this.db.exec('ALTER TABLE devices ADD COLUMN identity_secret_hash TEXT');
    this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_devices_uid ON devices(device_uid) WHERE device_uid IS NOT NULL');
    // 权限挂在成员上（一人一个分组）
    if (!colsOf('employees').includes('novaflow_user_id')) this.db.exec('ALTER TABLE employees ADD COLUMN novaflow_user_id INTEGER');
    if (!colsOf('employees').includes('role_id')) this.db.exec('ALTER TABLE employees ADD COLUMN role_id INTEGER');
    // #18：密钥只是凭据，不再携带权限组 —— 老库上的这一列删掉，留着会让人以为「密钥有权限」。
    // 权限只属于成员（见 docs/adr/0004）。
    if (colsOf('join_keys').includes('role_id')) {
      this.db.exec('ALTER TABLE join_keys DROP COLUMN role_id');
      console.warn('[store] 已删除 join_keys.role_id（密钥不再携带权限组，权限只属于成员）');
    }
    // 「预算」这个概念已经移除：策略只管模型白名单，花钱由额度管。列留着会误导后来人，删掉。
    const pcol = colsOf('policies');
    for (const col of ['monthly_usd', 'daily_usd']) {
      if (pcol.includes(col)) {
        this.db.exec(`ALTER TABLE policies DROP COLUMN ${col}`);
        console.warn(`[store] 已删除 policies.${col}（预算概念已从系统里移除）`);
      }
    }
    // 注册码（一次性邀请码）那条路已经删掉：没有共享入网、也没有邀请码，入网只有「网关密钥」一种。
    const tables = this.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((t) => t.name);
    if (tables.includes('enrollments')) {
      this.db.exec('DROP TABLE enrollments');
      console.warn('[store] 已删除 enrollments 表（注册码逻辑已从系统里移除）');
    }
  }

  #seed() {
    if (this.db.prepare('SELECT COUNT(*) AS n FROM policies').get().n === 0) {
      const now = new Date().toISOString();
      // 策略只管**能用哪些模型**；花多少钱由额度管（没有"预算"这个概念了）
      const ins = this.db.prepare('INSERT INTO policies (name, model_mode, allowed_models, note, created_at) VALUES (?,?,?,?,?)');
      ins.run('default', 'free', JSON.stringify([]), '不预设模型；可用模型由企业配置的渠道与价格决定', now);
    }
    // 内置分组：管理员 / 运维 / 只读 / 成员
    const roleCount = this.db.prepare('SELECT COUNT(*) AS n FROM roles').get().n;
    if (roleCount === 0) {
      const now = new Date().toISOString();
      const ins = this.db.prepare('INSERT INTO roles (name, permissions, is_admin, builtin, created_at) VALUES (?,?,?,?,?)');
      for (const r of BUILTIN_ROLES) ins.run(r.name, JSON.stringify(r.perms), r.isAdmin ? 1 : 0, 1, now);
      // 老库升级：升级前**没有「按人授权」这回事**（能不能管只取决于那串共享令牌），
      // 所以这里把既有成员设成「管理员」= 保持他们原来的能力，再由你在界面上按人收权。
      // 专属的初始 admin 成员由 server 侧另外保证存在（见 ensureBootstrapAdminKey）。
      // 别按名字找：分组可以被改名。管理员看 is_admin 标记，成员分组有名字回退。
      const adminRole = this.adminRoleId();
      const alice = this.db.prepare('SELECT COUNT(*) AS n FROM employees WHERE role_id IS NULL').get().n;
      if (alice > 0) {
        this.db.prepare('UPDATE employees SET role_id = ? WHERE role_id IS NULL').run(adminRole);
        console.warn(`[store] 已把 ${alice} 个既有成员设为「管理员」分组（升级前没有分组信息，先给管理权限以免失去入口；之后按人调整）`);
      }
    }

    // 「管理员分组 = 全部权限点」这条规则**每次启动**都跑一遍（幂等，只补缺的）：
    // 以后新增权限点（比如 plugins:approve）时，升级过来的老库才会自动给管理员补上 ——
    // 放进上面那个「只在建库时跑」的分支里就等于没写（我第一版就放错了）。
    for (const r of this.db.prepare('SELECT id, permissions FROM roles WHERE is_admin = 1').all()) {
      const have = JSON.parse(r.permissions || '[]');
      const missing = ALL_PERMISSIONS.filter((x) => !have.includes(x));
      if (missing.length) {
        this.db.prepare('UPDATE roles SET permissions = ? WHERE id = ?').run(JSON.stringify([...have, ...missing]), r.id);
        console.warn(`[store] 已给「管理员」分组补上新权限点：${missing.join(', ')}`);
      }
    }
  }

  // ── policies ──
  listPolicies() { return this.db.prepare('SELECT * FROM policies ORDER BY id').all(); }  getPolicy(id) { return this.db.prepare('SELECT * FROM policies WHERE id = ?').get(id) ?? null; }
  createPolicy({ name, modelMode, allowedModels, note }) {
    this.db.prepare('INSERT INTO policies (name, model_mode, allowed_models, note, created_at) VALUES (?,?,?,?,?)')
      .run(name, modelMode, JSON.stringify(allowedModels ?? []), note ?? '', new Date().toISOString());
    return this.db.prepare('SELECT * FROM policies WHERE name = ?').get(name);
  }
  updatePolicy(id, { modelMode, allowedModels, note }) {
    this.db.prepare('UPDATE policies SET model_mode = ?, allowed_models = ?, note = ? WHERE id = ?')
      .run(modelMode, JSON.stringify(allowedModels ?? []), note ?? '', id);
    return this.getPolicy(id);
  }

  // ── employees ──
  listEmployees() {
    return this.db.prepare(`SELECT e.*, p.name AS policy_name, p.model_mode, p.allowed_models,
                            EXISTS (SELECT 1 FROM join_keys k WHERE k.employee_id = e.id AND k.revoked_at IS NULL) AS has_active_join_key
                            FROM employees e JOIN policies p ON p.id = e.policy_id ORDER BY e.id`).all();
  }
  getEmployee(id) {
    return this.db.prepare(`SELECT e.*, p.name AS policy_name, p.model_mode, p.allowed_models
                            FROM employees e JOIN policies p ON p.id = e.policy_id WHERE e.id = ?`).get(id) ?? null;
  }
  getEmployeeByUsername(username) {
    return this.db.prepare(`SELECT e.*, p.name AS policy_name, p.model_mode, p.allowed_models
                            FROM employees e JOIN policies p ON p.id = e.policy_id WHERE e.username = ?`).get(username) ?? null;
  }
  getEmployeeByNovaFlowId(novaflowUserId) {
    return this.db.prepare(`SELECT e.*, p.name AS policy_name, p.model_mode, p.allowed_models
                            FROM employees e JOIN policies p ON p.id = e.policy_id WHERE e.novaflow_user_id = ?`).get(Number(novaflowUserId)) ?? null;
  }
  bindEmployeeNovaFlow(id, novaflowUserId, email) {
    this.db.prepare('UPDATE employees SET novaflow_user_id = ?, email = COALESCE(NULLIF(email, \'\'), ?) WHERE id = ?')
      .run(Number(novaflowUserId), String(email ?? ''), Number(id));
    return this.getEmployee(id);
  }
  insertEmployee(row) {
    // 不指定分组就给「成员」分组（最小权限）：身份要靠管理员显式升级
    this.db.prepare(`INSERT INTO employees (name, email, username, gateway_user_id, novaflow_user_id, policy_id, role_id, quota_granted_usd, created_at)
                     VALUES (?,?,?,?,?,?,?,?,?)`)
      .run(row.name, row.email ?? '', row.username, row.gatewayUserId ?? null, row.novaflowUserId ?? null, row.policyId,
        row.roleId ?? this.memberRoleId(), row.quotaGrantedUsd ?? 0, new Date().toISOString());
    return this.getEmployeeByUsername(row.username);
  }
  setEmployeePolicy(id, policyId) { this.db.prepare('UPDATE employees SET policy_id = ? WHERE id = ?').run(policyId, id); }
  addGrantedQuota(id, usd) {
    this.db.prepare('UPDATE employees SET quota_granted_usd = quota_granted_usd + ? WHERE id = ?').run(usd, id);
  }
  employeePolicy(employee) { return this.getPolicy(employee.policy_id); }

  // ── devices ──
  // 设备 = 一份安装身份。profile 是描述信息；更换成员时复用 id，历史 reports.employee_id 不变。

  upsertDevice(employeeId, deviceTokenHash, { label, profile, joinKeyId, deviceUid, identitySecretHash }) {
    const existing = this.db.prepare('SELECT * FROM devices WHERE token_hash = ?').get(deviceTokenHash);
    if (existing) {
      // 重新入网可能换了一把密钥（管理员给了新的一串）—— 记下这台设备现在是用哪把进来的
      this.db.prepare('UPDATE devices SET last_seen = ?, join_key_id = ? WHERE id = ?')
        .run(new Date().toISOString(), joinKeyId ?? existing.join_key_id ?? null, existing.id);
      return this.db.prepare('SELECT * FROM devices WHERE id = ?').get(existing.id);
    }
    // 身份与设备行一次写入，避免创建途中重启留下无法认领的孤儿行。
    this.db.prepare(`INSERT INTO devices (employee_id, token_hash, label, profile, join_key_id, created_at, last_seen,
      device_uid, identity_secret_hash) VALUES (?,?,?,?,?,?,?,?,?)`)
      .run(employeeId, deviceTokenHash, label ?? '', profile ?? '', joinKeyId ?? null, new Date().toISOString(),
        new Date().toISOString(), deviceUid ?? null, identitySecretHash ?? null);
    return this.db.prepare('SELECT * FROM devices WHERE token_hash = ?').get(deviceTokenHash);
  }
  /**
   * 按令牌找设备。**已吊销的也返回**（调用方要能区分「这枚令牌不存在」和「它被吊销了」——
   * 后者是「管理员删了网关密钥」，界面要给的是「去要一串新的」而不是「凭据无效」）。
   */
  deviceByToken(token) {
    const d = this.db.prepare('SELECT * FROM devices WHERE token_hash = ?').get(sha256(token));
    if (!d) return null;
    if (!d.revoked_at) this.db.prepare('UPDATE devices SET last_seen = ? WHERE id = ?').run(new Date().toISOString(), d.id);
    return d;
  }
  setDeviceToken(id, { gatewayTokenId, gatewayTokenName }) {
    this.db.prepare('UPDATE devices SET gateway_token_id = ?, gateway_token_name = ? WHERE id = ?').run(gatewayTokenId, gatewayTokenName, id);
  }
  deviceByUid(uid) { return this.db.prepare('SELECT * FROM devices WHERE device_uid = ?').get(uid); }
  attachDeviceIdentity(id, uid, secretHash) {
    this.db.prepare('UPDATE devices SET device_uid = ?, identity_secret_hash = ? WHERE id = ?')
      .run(uid, secretHash, id);
  }
  revokeDevice(id) {
    this.db.prepare('UPDATE devices SET revoked_at = ? WHERE id = ?').run(new Date().toISOString(), id);
  }
  revokeDevicesUsingToken(tokenId) {
    this.db.prepare('UPDATE devices SET revoked_at = ? WHERE gateway_token_id = ? AND revoked_at IS NULL')
      .run(new Date().toISOString(), tokenId);
  }
  rebindDevice(id, employeeId, tokenHash, { label, profile, joinKeyId }) {
    this.db.prepare(`UPDATE devices SET employee_id = ?, token_hash = ?, label = ?, profile = ?, join_key_id = ?,
      last_seen = ?, revoked_at = NULL, gateway_token_id = NULL, gateway_token_name = '' WHERE id = ?`)
      .run(employeeId, tokenHash, label ?? '', profile ?? '', joinKeyId, new Date().toISOString(), id);
    return this.db.prepare('SELECT * FROM devices WHERE id = ?').get(id);
  }
  listDevices(employeeId) {
    return this.db.prepare('SELECT * FROM devices WHERE employee_id = ? ORDER BY id').all(employeeId)
      .map(({ identity_secret_hash, ...device }) => device);
  }

  // ── reports / audit ──
  insertReport(row) {
    this.db.prepare(`INSERT INTO reports (ts, employee_id, device_id, session_id, workspace, model, duration_ms,
                                         client_used_quota, authority_used_quota, delta_quota, payload)
                     VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
      .run(new Date().toISOString(), row.employeeId, row.deviceId ?? null, row.sessionId ?? '', row.workspace ?? '',
        row.model ?? '', row.durationMs ?? 0, row.clientUsedQuota ?? 0, row.authorityUsedQuota ?? 0, row.deltaQuota ?? 0,
        JSON.stringify(row.payload ?? {}).slice(0, 2000));
  }
  listReports(limit = 50) {
    return this.db.prepare('SELECT * FROM reports ORDER BY id DESC LIMIT ?').all(limit);
  }
  audit(actor, action, target = '', detail = '') {
    this.db.prepare('INSERT INTO audit (ts, actor, action, target, detail) VALUES (?,?,?,?,?)')
      .run(new Date().toISOString(), actor, action, target, detail);
  }
  listAudit(limit = 100) { return this.db.prepare('SELECT * FROM audit ORDER BY id DESC LIMIT ?').all(limit); }

  // ── roles：权限组 = 一组权限点 ──
  static #shape(r) {
    if (!r) return null;
    const { permissions, ...rest } = r;
    return { ...rest, perms: JSON.parse(permissions || '[]') };
  }
  listRoles() {
    return this.db.prepare('SELECT * FROM roles ORDER BY is_admin DESC, id').all().map(Store.#shape);
  }
  getRole(id) { return Store.#shape(this.db.prepare('SELECT * FROM roles WHERE id = ?').get(Number(id))); }
  roleIdByName(name) { return this.db.prepare('SELECT id FROM roles WHERE name = ?').get(name)?.id ?? null; }
  adminRoleId() { return this.db.prepare('SELECT id FROM roles WHERE is_admin = 1 ORDER BY id LIMIT 1').get()?.id ?? null; }
  memberRoleId() { return this.roleIdByName('成员') ?? this.db.prepare('SELECT id FROM roles ORDER BY id LIMIT 1').get()?.id ?? null; }
  createRole({ name, perms = [], isAdmin = false }) {
    this.db.prepare('INSERT INTO roles (name, permissions, is_admin, builtin, created_at) VALUES (?,?,?,0,?)')
      .run(String(name), JSON.stringify(perms), isAdmin ? 1 : 0, new Date().toISOString());
    return this.listRoles().find((r) => r.name === name) ?? null;
  }
  updateRole(id, { name, perms }) {
    const cur = this.getRole(id);
    if (!cur) return null;
    this.db.prepare('UPDATE roles SET name = ?, permissions = ? WHERE id = ?')
      .run(name ?? cur.name, JSON.stringify(perms ?? cur.perms), cur.id);
    return this.getRole(cur.id);
  }
  /** 分组里还有人就别删（否则那些成员会失去身份）。密钥不挂分组，所以这里只看成员。 */
  roleUsage(id) {
    return { employees: this.db.prepare('SELECT COUNT(*) AS n FROM employees WHERE role_id = ?').get(id).n };
  }
  deleteRole(id) {
    const r = this.getRole(id);
    if (!r) return { ok: false, error: '分组不存在' };
    if (r.builtin) return { ok: false, error: '内置分组不能删' };
    const used = this.roleUsage(r.id);
    if (used.employees) return { ok: false, error: `还有 ${used.employees} 个成员在这个分组` };
    this.db.prepare('DELETE FROM roles WHERE id = ?').run(r.id);
    return { ok: true, role: r };
  }
  /** 某个成员手上的权限（这就是每次请求都要重新解析的那个「事实」） */
  permissionsOf(employeeId) {
    const e = this.db.prepare('SELECT role_id FROM employees WHERE id = ?').get(Number(employeeId));
    const role = e?.role_id ? this.getRole(e.role_id) : null;
    return role ? { role: { id: role.id, name: role.name, is_admin: role.is_admin }, permissions: role.perms } : { role: null, permissions: [] };
  }
  setEmployeeRole(employeeId, roleId) {
    this.db.prepare('UPDATE employees SET role_id = ? WHERE id = ?').run(Number(roleId), Number(employeeId));
    return this.getEmployee(employeeId);
  }
  /** 还剩下几个「管理员分组」的成员（用于「至少留一个管理员」这条守卫） */
  adminCount(excludeEmployeeId = null) {
    const adminRole = this.adminRoleId();
    if (!adminRole) return 0;
    const rows = this.db.prepare(`SELECT e.id FROM employees e WHERE e.role_id = ? AND e.status = ?
      AND EXISTS (SELECT 1 FROM join_keys k WHERE k.employee_id = e.id AND k.revoked_at IS NULL)`)
      .all(adminRole, 'active');
    return rows.filter((r) => r.id !== Number(excludeEmployeeId ?? -1)).length;
  }
  isAdminRole(roleId) { return Boolean(this.db.prepare('SELECT is_admin FROM roles WHERE id = ?').get(Number(roleId))?.is_admin); }

  // ── plugins：团队插件库（上传 → 审批 → 下载）──
  insertPlugin(row) {
    this.db.prepare(`INSERT INTO plugins (name, version, description, filename, size, sha256, status, uploader, uploader_employee_id, created_at)
                     VALUES (?,?,?,?,?,?,?,?,?,?)`)
      .run(String(row.name).slice(0, 80), String(row.version ?? '').slice(0, 40), String(row.description ?? '').slice(0, 400),
        String(row.filename ?? '').slice(0, 200), Number(row.size) || 0, row.sha256, row.status ?? 'pending',
        row.uploader, row.uploaderEmployeeId ?? null, new Date().toISOString());
    return this.db.prepare('SELECT * FROM plugins WHERE rowid = last_insert_rowid()').get();
  }
  listPlugins() { return this.db.prepare('SELECT * FROM plugins ORDER BY id DESC').all(); }
  getPlugin(id) { return this.db.prepare('SELECT * FROM plugins WHERE id = ?').get(Number(id)) ?? null; }
  /** 内容寻址：同一份内容重复上传时复用已有文件，别存两份 */
  findPluginBySha(sha) { return this.db.prepare('SELECT * FROM plugins WHERE sha256 = ?').get(String(sha)) ?? null; }
  reviewPlugin(id, { approve, by, note }) {
    this.db.prepare('UPDATE plugins SET status = ?, reviewed_by = ?, reviewed_at = ?, review_note = ? WHERE id = ?')
      .run(approve ? 'approved' : 'rejected', by, new Date().toISOString(), String(note ?? '').slice(0, 200), Number(id));
    return this.getPlugin(id);
  }
  deletePlugin(id) { this.db.prepare('DELETE FROM plugins WHERE id = ?').run(Number(id)); }
  bumpPluginDownload(id) { this.db.prepare('UPDATE plugins SET downloads = downloads + 1 WHERE id = ?').run(Number(id)); }

  // ── settings：自助入网的开关与默认值 ──
  // 共享入网密钥存在这里。**明文**存：它必须能被管理员再读出来交给成员（跟一次性注册码不同，
  // 注册码是一次性的、存哈希就够；这个是长期共用的，存哈希等于「忘了只能重置」）。
  // 它能做的事也就是「用默认策略+默认额度建一个成员」，比管理员令牌弱得多，且可随时轮换/关掉。
  getSetting(key, fallback = null) {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
    return row ? row.value : fallback;
  }
  setSetting(key, value) {
    this.db.prepare(`INSERT INTO settings (key, value, updated_at) VALUES (?,?,?)
                     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
      .run(key, String(value), new Date().toISOString());
    return this.getSetting(key);
  }

  // ── join_keys：一个 Member 最多保留一把，生命周期由 JoinKeyLifecycle 管理 ──
  // 绑定 employee_id 的密钥「代表某个人」：入网时以绑定的身份为准，客户端自报的用户名被忽略。
  // **密钥只是凭据**：它上面没有权限组（`role_id` 已删除），能做什么由成员所属权限组决定（见 ADR 0004）。
  listJoinKeys() {
    return this.db.prepare(`SELECT k.*, e.username AS employee_username, r.action AS pending_action
                            FROM join_keys k LEFT JOIN employees e ON e.id = k.employee_id
                            LEFT JOIN join_key_revocations r ON r.key_id = k.id
                            ORDER BY k.id DESC`).all();
  }
  createJoinKey(label = '', employeeId = null) {
    const key = newCode(20);
    this.db.prepare('INSERT INTO join_keys (key, label, employee_id, created_at) VALUES (?,?,?,?)')
      .run(key, String(label ?? '').slice(0, 60), employeeId ? Number(employeeId) : null, new Date().toISOString());
    return this.listJoinKeys().find((k) => k.key === key);
  }
  getJoinKey(id) {
    return this.db.prepare(`SELECT k.*, e.username AS employee_username FROM join_keys k
                            LEFT JOIN employees e ON e.id = k.employee_id WHERE k.id = ?`).get(Number(id)) ?? null;
  }
  /** 真删（不是停用）：这串密钥从此不存在，用它的人再也接不进来 */
  deleteJoinKey(id) { this.db.prepare('DELETE FROM join_keys WHERE id = ?').run(Number(id)); }
  /** 吊销某个成员名下所有设备（删密钥时用：一刀两断） */
  revokeDevicesOf(employeeId) {
    const n = this.db.prepare('SELECT COUNT(*) AS n FROM devices WHERE employee_id = ? AND revoked_at IS NULL').get(Number(employeeId)).n;
    this.db.prepare('UPDATE devices SET revoked_at = ? WHERE employee_id = ? AND revoked_at IS NULL')
      .run(new Date().toISOString(), Number(employeeId));
    return n;
  }
  setEmployeeStatus(id, status) { this.db.prepare('UPDATE employees SET status = ? WHERE id = ?').run(String(status), Number(id)); }
  /** 按明文密钥取那一行（**不看停用状态**）—— 调用方要能区分「不存在」和「已停用」 */
  joinKeyBySecret(key) {
    return this.db.prepare(`SELECT k.*, e.username AS employee_username, e.status AS employee_status,
                                   e.policy_id AS employee_policy_id, e.gateway_user_id AS employee_gateway_user_id
                            FROM join_keys k LEFT JOIN employees e ON e.id = k.employee_id
                            WHERE k.key = ?`).get(String(key ?? '')) ?? null;
  }
  touchJoinKey(id) {
    this.db.prepare('UPDATE join_keys SET used_count = used_count + 1, last_used_at = ? WHERE id = ?')
      .run(new Date().toISOString(), id);
  }
  /**
   * 停用：密钥还在，但这串再也换不出设备身份；恢复后同一串又能用（#19 的可逆生命周期）。
   * 列名仍是 `revoked_at`（和设备吊销同名），语义是「这把钥匙停用了」。
   */
  deactivateJoinKey(id) {
    this.db.prepare('UPDATE join_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL')
      .run(new Date().toISOString(), Number(id));
    return this.getJoinKey(id);
  }
  reactivateJoinKey(id) {
    this.db.prepare('UPDATE join_keys SET revoked_at = NULL WHERE id = ?').run(Number(id));
    return this.getJoinKey(id);
  }
}
