// 网关存储：Node 24 原生 node:sqlite，零外部依赖。
//
// 与 new-api 的两处有意不同（见 gateway/DESIGN.md）：
//   - tokens.key 存明文（控制面要一次性把 key 交给那台 dsh）；口令才走 scrypt 哈希。
//   - 不再有 mode:"add" 之类的怪接口，方法名直接说人话。
import { DatabaseSync } from 'node:sqlite';
import { accessSync, constants, mkdirSync } from 'node:fs';
import path from 'node:path';
import { hashPassword, verifyPassword, newTokenKey } from './auth.mjs';
let dummyPasswordHash;

// ── 迁移 ──────────────────────────────────────────────────────
// 只增不改：新库一次建齐，老库按 user_version 往后补。
const MIGRATIONS = [
  `
  CREATE TABLE users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    display_name TEXT NOT NULL DEFAULT '',
    quota INTEGER NOT NULL DEFAULT 0,          -- 账号额度（硬闸门），单位 quota
    group_name TEXT NOT NULL DEFAULT 'default',
    role TEXT NOT NULL DEFAULT 'user',         -- root | admin | user
    status INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL
  );
  CREATE TABLE tokens (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    key TEXT NOT NULL UNIQUE,
    model_limits TEXT NOT NULL DEFAULT '[]',   -- JSON 数组
    model_limits_enabled INTEGER NOT NULL DEFAULT 0,
    remain_quota INTEGER NOT NULL DEFAULT 0,   -- 令牌级**软**额度，可以扣成负数
    unlimited_quota INTEGER NOT NULL DEFAULT 0,
    used_quota INTEGER NOT NULL DEFAULT 0,
    status INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    accessed_at TEXT
  );
  CREATE INDEX idx_tokens_user ON tokens(user_id);
  CREATE TABLE channels (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    type TEXT NOT NULL DEFAULT 'openai',
    base_url TEXT NOT NULL,
    api_key TEXT NOT NULL,
    models TEXT NOT NULL DEFAULT '',           -- 逗号分隔
    group_name TEXT NOT NULL DEFAULT 'default',
    status INTEGER NOT NULL DEFAULT 1,
    priority INTEGER NOT NULL DEFAULT 0,
    weight INTEGER NOT NULL DEFAULT 1,
    balance REAL,
    balance_updated_at TEXT,
    created_at TEXT NOT NULL
  );
  CREATE TABLE logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at TEXT NOT NULL,
    ts INTEGER NOT NULL,
    request_id TEXT NOT NULL DEFAULT '',
    user_id INTEGER,
    username TEXT NOT NULL DEFAULT '',
    token_id INTEGER,
    token_name TEXT NOT NULL DEFAULT '',
    channel_id INTEGER,
    model_name TEXT NOT NULL DEFAULT '',
    prompt_tokens INTEGER NOT NULL DEFAULT 0,
    completion_tokens INTEGER NOT NULL DEFAULT 0,
    cache_tokens INTEGER NOT NULL DEFAULT 0,   -- 缓存命中；单价只有未命中的 1/50，必须单独记账
    quota INTEGER NOT NULL DEFAULT 0,
    use_time_ms INTEGER NOT NULL DEFAULT 0,
    is_stream INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'ok',         -- ok | upstream_error | rejected ...
    other TEXT NOT NULL DEFAULT '{}'
  );
  CREATE INDEX idx_logs_ts ON logs(ts);
  CREATE INDEX idx_logs_user_ts ON logs(username, ts);
  CREATE INDEX idx_logs_model_ts ON logs(model_name, ts);
  CREATE TABLE options (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `,
];

const nowIso = () => new Date().toISOString();
const parseJson = (s, fallback) => { try { return JSON.parse(s); } catch { return fallback; } };

/** 选项默认值：币种只影响展示，内部记账恒为 quota */
export const DEFAULT_OPTIONS = {
  quota_per_unit: 500000,
  quota_display_type: 'USD',       // USD | CNY | CUSTOM
  usd_exchange_rate: 7.3,
  custom_currency_symbol: '',
  custom_currency_exchange_rate: 1,
};

export class Store {
  constructor(dbPath) {
    this.dbPath = dbPath;
    mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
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

  #migrate() {
    const current = Number(this.db.prepare('PRAGMA user_version').get().user_version ?? 0);
    for (let v = current; v < MIGRATIONS.length; v++) {
      this.db.exec('BEGIN');
      try {
        this.db.exec(MIGRATIONS[v]);
        this.db.exec(`PRAGMA user_version = ${v + 1}`);
        this.db.exec('COMMIT');
      } catch (e) { this.db.exec('ROLLBACK'); throw e; }
    }
  }

  #seed() {
    for (const [k, v] of Object.entries(DEFAULT_OPTIONS)) {
      this.db.prepare('INSERT OR IGNORE INTO options (key, value) VALUES (?, ?)').run(k, JSON.stringify(v));
    }
  }

  // ── 选项 ────────────────────────────────────────────────────
  getOption(key, fallback = null) {
    const row = this.db.prepare('SELECT value FROM options WHERE key = ?').get(key);
    return row ? parseJson(row.value, fallback) : fallback;
  }
  setOption(key, value) {
    this.db.prepare('INSERT INTO options (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, JSON.stringify(value));
    return value;
  }
  allOptions() {
    const out = {};
    for (const r of this.db.prepare('SELECT key, value FROM options').all()) out[r.key] = parseJson(r.value, null);
    return out;
  }

  // ── 用户 ────────────────────────────────────────────────────
  createUser({ username, password, displayName = '', quota = 0, group = 'default', role = 'user' }) {
    this.db.prepare(`INSERT INTO users (username, password_hash, display_name, quota, group_name, role, created_at)
                     VALUES (?,?,?,?,?,?,?)`)
      .run(username, hashPassword(password), displayName || username, Math.round(quota), group, role, nowIso());
    return this.getUserByUsername(username);
  }
  getUser(id) { return this.db.prepare('SELECT * FROM users WHERE id = ?').get(id) ?? null; }
  getUserByUsername(username) { return this.db.prepare('SELECT * FROM users WHERE username = ?').get(username) ?? null; }
  listUsers() { return this.db.prepare('SELECT * FROM users ORDER BY id').all(); }
  /** 登录校验：只认 scrypt 哈希；用户不存在也要走一遍假比对，避免用响应时间探用户名 */
  verifyLogin(username, password) {
    dummyPasswordHash ??= hashPassword('__nonexistent__');
    const user = this.getUserByUsername(username);
    const valid = verifyPassword(password, user?.password_hash ?? dummyPasswordHash);
    return user?.status === 1 && valid ? user : null;
  }
  /** 加减账号额度（硬闸门就是它归零），返回更新后的用户 */
  addQuota(id, deltaQuota) {
    this.db.prepare('UPDATE users SET quota = quota + ? WHERE id = ?').run(Math.round(deltaQuota), id);
    return this.getUser(id);
  }
  setUserStatus(id, status) { this.db.prepare('UPDATE users SET status = ? WHERE id = ?').run(status, id); }
  setUserPassword(id, password) {
    this.db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(password), id);
  }

  // ── 令牌 ────────────────────────────────────────────────────
  /**
   * 建令牌。`key` 只在**迁移**时传：把 new-api 里的令牌原样搬过来，
   * 装了插件的 dsh 就只需要改 baseURL、不必重新入网。
   */
  createToken({ userId, name, modelLimits = [], modelLimitsEnabled = false, remainQuota = 0, unlimitedQuota = false, key = null }) {
    const tokenKey = key ?? newTokenKey();
    this.db.prepare(`INSERT INTO tokens (user_id, name, key, model_limits, model_limits_enabled, remain_quota, unlimited_quota, created_at)
                     VALUES (?,?,?,?,?,?,?,?)`)
      .run(userId, name, tokenKey, JSON.stringify(modelLimits), modelLimitsEnabled ? 1 : 0, Math.round(remainQuota), unlimitedQuota ? 1 : 0, nowIso());
    return this.getTokenByKey(tokenKey);
  }
  getToken(id) { return this.db.prepare('SELECT * FROM tokens WHERE id = ?').get(id) ?? null; }
  getTokenByKey(key) { return this.db.prepare('SELECT * FROM tokens WHERE key = ?').get(key) ?? null; }
  listTokens(userId) { return this.db.prepare('SELECT * FROM tokens WHERE user_id = ? ORDER BY id').all(userId); }
  updateToken(id, patch) {
    const sets = [];
    const vals = [];
    if (patch.name !== undefined) { sets.push('name = ?'); vals.push(patch.name); }
    if (patch.modelLimits !== undefined) { sets.push('model_limits = ?'); vals.push(JSON.stringify(patch.modelLimits)); }
    if (patch.modelLimitsEnabled !== undefined) { sets.push('model_limits_enabled = ?'); vals.push(patch.modelLimitsEnabled ? 1 : 0); }
    if (patch.remainQuota !== undefined) { sets.push('remain_quota = ?'); vals.push(Math.round(patch.remainQuota)); }
    if (patch.unlimitedQuota !== undefined) { sets.push('unlimited_quota = ?'); vals.push(patch.unlimitedQuota ? 1 : 0); }
    if (patch.status !== undefined) { sets.push('status = ?'); vals.push(patch.status); }
    if (sets.length) this.db.prepare(`UPDATE tokens SET ${sets.join(', ')} WHERE id = ?`).run(...vals, id);
    return this.getToken(id);
  }
  deleteToken(id) { this.db.prepare('DELETE FROM tokens WHERE id = ?').run(id); }
  /** 记账：令牌软额度与已用量一起累加（软额度允许变负） */
  addTokenUsage(id, quota) {
    this.db.prepare('UPDATE tokens SET used_quota = used_quota + ?, remain_quota = remain_quota - ?, accessed_at = ? WHERE id = ?')
      .run(Math.round(quota), Math.round(quota), nowIso(), id);
  }

  // ── 渠道 ────────────────────────────────────────────────────
  createChannel({ name, type = 'openai', baseURL, apiKey, models = [], group = 'default', priority = 0, weight = 1 }) {
    this.db.prepare(`INSERT INTO channels (name, type, base_url, api_key, models, group_name, priority, weight, created_at)
                     VALUES (?,?,?,?,?,?,?,?,?)`)
      .run(name, type, baseURL, apiKey, models.join(','), group, priority, weight, nowIso());
    return this.getChannelByName(name);
  }
  getChannel(id) { return this.db.prepare('SELECT * FROM channels WHERE id = ?').get(id) ?? null; }
  getChannelByName(name) { return this.db.prepare('SELECT * FROM channels WHERE name = ?').get(name) ?? null; }
  listChannels({ onlyEnabled = false } = {}) {
    const sql = `SELECT * FROM channels ${onlyEnabled ? 'WHERE status = 1' : ''} ORDER BY priority DESC, id`;
    return this.db.prepare(sql).all();
  }
  updateChannel(id, patch) {
    const map = { name: 'name', type: 'type', baseURL: 'base_url', apiKey: 'api_key', group: 'group_name', priority: 'priority', weight: 'weight', status: 'status' };
    const sets = [];
    const vals = [];
    for (const [k, col] of Object.entries(map)) {
      if (patch[k] !== undefined) { sets.push(`${col} = ?`); vals.push(patch[k]); }
    }
    if (patch.models !== undefined) { sets.push('models = ?'); vals.push(Array.isArray(patch.models) ? patch.models.join(',') : String(patch.models)); }
    if (sets.length) this.db.prepare(`UPDATE channels SET ${sets.join(', ')} WHERE id = ?`).run(...vals, id);
    return this.getChannel(id);
  }
  setChannelBalance(id, balance) {
    this.db.prepare('UPDATE channels SET balance = ?, balance_updated_at = ? WHERE id = ?').run(balance, nowIso(), id);
  }
  deleteChannel(id) { this.db.prepare('DELETE FROM channels WHERE id = ?').run(id); }
  /** 可用模型目录 = 所有启用渠道提供的模型并集（令牌白名单是另一次求交，见 resolvableModels） */
  channelModels({ group = null } = {}) {
    const out = new Set();
    for (const c of this.listChannels({ onlyEnabled: true })) {
      if (group && c.group_name !== group) continue;
      for (const m of c.models.split(',').map((x) => x.trim()).filter(Boolean)) out.add(m);
    }
    return [...out];
  }

  // ── 计量日志（唯一权威计量来源） ─────────────────────────────
  insertLog(row) {
    const ts = row.ts ?? Math.floor(Date.now() / 1000);
    this.db.prepare(`INSERT INTO logs (created_at, ts, request_id, user_id, username, token_id, token_name,
                                       channel_id, model_name, prompt_tokens, completion_tokens, cache_tokens,
                                       quota, use_time_ms, is_stream, status, other)
                     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(row.createdAt ?? new Date(ts * 1000).toISOString(), ts, row.requestId ?? '',
        row.userId ?? null, row.username ?? '', row.tokenId ?? null, row.tokenName ?? '',
        row.channelId ?? null, row.modelName ?? '', row.promptTokens ?? 0, row.completionTokens ?? 0,
        row.cacheTokens ?? 0, Math.round(row.quota ?? 0), row.useTimeMs ?? 0, row.isStream ? 1 : 0,
        row.status ?? 'ok', JSON.stringify(row.other ?? {}));
    return this.db.prepare('SELECT last_insert_rowid() AS id').get().id;
  }
  listLogs({ username, model, startTs, endTs, page = 1, pageSize = 100 } = {}) {
    const where = [];
    const params = [];
    if (username) { where.push('username = ?'); params.push(username); }
    if (model) { where.push('model_name = ?'); params.push(model); }
    if (startTs) { where.push('ts >= ?'); params.push(startTs); }
    if (endTs) { where.push('ts <= ?'); params.push(endTs); }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = this.db.prepare(`SELECT COUNT(*) AS n FROM logs ${clause}`).get(...params).n;
    const items = this.db.prepare(`SELECT * FROM logs ${clause} ORDER BY id DESC LIMIT ? OFFSET ?`)
      .all(...params, pageSize, (page - 1) * pageSize);
    return { total, page, pageSize, items };
  }
  /** 按模型聚合（看板画用量分布用；口径与 sumQuota 同源，只是多切一维） */
  sumQuotaByModel({ startTs } = {}) {
    const clause = startTs ? 'WHERE ts >= ?' : '';
    const params = startTs ? [startTs] : [];
    return this.db.prepare(`SELECT model_name AS model,
                                   COALESCE(SUM(quota), 0) AS quota,
                                   COALESCE(SUM(prompt_tokens), 0) AS input,
                                   COALESCE(SUM(completion_tokens), 0) AS output,
                                   COALESCE(SUM(cache_tokens), 0) AS cacheRead,
                                   COUNT(*) AS requests
                            FROM logs ${clause}
                            GROUP BY model_name ORDER BY quota DESC`).all(...params);
  }
  /** 窗口内用量汇总（控制面的预算/对账都吃这个口径） */
  sumQuota({ username, startTs } = {}) {
    const where = []; const params = [];
    if (username) { where.push('username = ?'); params.push(username); }
    if (startTs) { where.push('ts >= ?'); params.push(startTs); }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    return this.db.prepare(`SELECT COALESCE(SUM(quota),0) AS quota,
                                   COALESCE(SUM(prompt_tokens),0) AS input,
                                   COALESCE(SUM(completion_tokens),0) AS output,
                                   COALESCE(SUM(cache_tokens),0) AS cacheRead,
                                   COUNT(*) AS requests
                            FROM logs ${clause}`).get(...params);
  }
}
