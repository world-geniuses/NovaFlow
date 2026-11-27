import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { nowSec } from './util.mjs'

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL DEFAULT '',
  email TEXT UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'user',
  status INTEGER NOT NULL DEFAULT 1,
  legacy_newapi_id INTEGER UNIQUE,
  created_at INTEGER NOT NULL,
  last_login_at INTEGER,
  email_verified_at INTEGER,
  auth_version INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);

CREATE TABLE IF NOT EXISTS sessions (
  sid TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  refresh_hash TEXT NOT NULL,
  previous_refresh_hash TEXT,
  previous_valid_until INTEGER,
  access_hash TEXT,
  access_expires_at INTEGER,
  status TEXT NOT NULL DEFAULT 'active',
  login_method TEXT NOT NULL DEFAULT 'password',
  ip TEXT,
  user_agent TEXT,
  created_at INTEGER NOT NULL,
  last_active_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  revoked_reason TEXT
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id, status);
CREATE INDEX IF NOT EXISTS idx_sessions_refresh ON sessions(refresh_hash);
CREATE INDEX IF NOT EXISTS idx_sessions_access ON sessions(access_hash);

CREATE TABLE IF NOT EXISTS wallets (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  balance INTEGER NOT NULL DEFAULT 0,
  held INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS point_batches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  points INTEGER NOT NULL,
  remaining INTEGER NOT NULL,
  expires_at INTEGER,
  source TEXT,
  ref_id TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_point_batches_user ON point_batches(user_id, expires_at, id);

CREATE TABLE IF NOT EXISTS ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  delta INTEGER NOT NULL,
  balance_after INTEGER NOT NULL,
  kind TEXT NOT NULL,
  ref_type TEXT,
  ref_id TEXT,
  note TEXT,
  idempotency_key TEXT UNIQUE,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ledger_user ON ledger(user_id, id DESC);

CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  out_trade_no TEXT NOT NULL UNIQUE,
  user_id INTEGER NOT NULL REFERENCES users(id),
  amount_cents INTEGER NOT NULL,
  points INTEGER NOT NULL,
  valid_days INTEGER NOT NULL DEFAULT 0,
  kind TEXT NOT NULL DEFAULT 'points',
  team_id INTEGER,
  status TEXT NOT NULL DEFAULT 'pending',
  provider TEXT NOT NULL DEFAULT 'zpay',
  payment_method TEXT,
  provider_trade_no TEXT,
  created_at INTEGER NOT NULL,
  paid_at INTEGER,
  raw_notify TEXT
);
CREATE INDEX IF NOT EXISTS idx_orders_user ON orders(user_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status, created_at);

CREATE TABLE IF NOT EXISTS usage_records (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  team_id INTEGER,
  request_id TEXT NOT NULL UNIQUE,
  model TEXT NOT NULL,
  prompt_tokens INTEGER,
  completion_tokens INTEGER,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  hold_points INTEGER NOT NULL,
  points INTEGER,
  status TEXT NOT NULL DEFAULT 'held',
  upstream_request_id TEXT,
  created_at INTEGER NOT NULL,
  settled_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_usage_user ON usage_records(user_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_usage_status ON usage_records(status, created_at);

CREATE TABLE IF NOT EXISTS model_prices (
  model TEXT PRIMARY KEY,
  input_points_per_million INTEGER NOT NULL,
  output_points_per_million INTEGER NOT NULL,
  cache_read_points_per_million INTEGER NOT NULL DEFAULT 0,
  cache_write_points_per_million INTEGER NOT NULL DEFAULT 0,
  pricing_expr TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS device_tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  token_hint TEXT NOT NULL DEFAULT '',
  key_ciphertext TEXT NOT NULL,
  model_limits TEXT NOT NULL DEFAULT '[]',
  model_limits_enabled INTEGER NOT NULL DEFAULT 0,
  status INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,
  revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_device_tokens_user ON device_tokens(user_id, status);

CREATE TABLE IF NOT EXISTS audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_user_id INTEGER,
  action TEXT NOT NULL,
  target_type TEXT,
  target_id TEXT,
  detail TEXT,
  ip TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS teams (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  owner_user_id INTEGER NOT NULL UNIQUE REFERENCES users(id),
  plan TEXT NOT NULL DEFAULT 'team',
  status TEXT NOT NULL DEFAULT 'active',
  max_members INTEGER NOT NULL DEFAULT 100,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS team_members (
  team_id INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'member',
  status TEXT NOT NULL DEFAULT 'active',
  monthly_limit_points INTEGER,
  monthly_used_points INTEGER NOT NULL DEFAULT 0,
  joined_at INTEGER NOT NULL,
  PRIMARY KEY (team_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_team_members_team ON team_members(team_id, status);

CREATE TABLE IF NOT EXISTS team_wallets (
  team_id INTEGER PRIMARY KEY REFERENCES teams(id) ON DELETE CASCADE,
  balance INTEGER NOT NULL DEFAULT 0,
  held INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS team_point_batches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  team_id INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  points INTEGER NOT NULL,
  remaining INTEGER NOT NULL,
  expires_at INTEGER,
  source TEXT,
  ref_id TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_team_batches_team ON team_point_batches(team_id, expires_at, id);

CREATE TABLE IF NOT EXISTS team_ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  team_id INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  delta INTEGER NOT NULL,
  balance_after INTEGER NOT NULL,
  kind TEXT NOT NULL,
  ref_type TEXT,
  ref_id TEXT,
  note TEXT,
  idempotency_key TEXT UNIQUE,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS team_invitations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  team_id INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  inviter_user_id INTEGER NOT NULL REFERENCES users(id),
  email TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending',
  expires_at INTEGER NOT NULL,
  accepted_by INTEGER REFERENCES users(id),
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_team_invitations_team ON team_invitations(team_id, status);

CREATE TABLE IF NOT EXISTS team_monthly_grants (
  team_id INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  period TEXT NOT NULL,
  points INTEGER NOT NULL,
  granted_at INTEGER NOT NULL,
  PRIMARY KEY (team_id, period)
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`

const DEEPSEEK_EXPR = '(weekday("Asia/Shanghai") >= 1 && weekday("Asia/Shanghai") <= 5 && ((hour("Asia/Shanghai") >= 9 && hour("Asia/Shanghai") < 12) || (hour("Asia/Shanghai") >= 14 && hour("Asia/Shanghai") < 18))) ? tier("peak", (p * 1.92 + c * 7.68 + cr * 0.0384) / 7.3) : tier("offpeak", (p * 0.96 + c * 3.84 + cr * 0.0192) / 7.3)'
const KIMI_EXPR = 'tier("standard", (p * 13 + c * 68 + cr * 1.3) / 7.3)'

const DEFAULT_PRICES = [
  ['DeepSeek V4.1 Flash 1017 Eco', 72, 289, DEEPSEEK_EXPR],
  ['deepseek-v4-1-flash-economy-261017', 72, 289, DEEPSEEK_EXPR],
  ['Kimi K3.1 Pro', 489, 2556, KIMI_EXPR],
  ['kimi-k3-1-pro-261024', 489, 2556, KIMI_EXPR],
  ['deepseek-flash', 72, 289, DEEPSEEK_EXPR],
  ['deepseek-v4-flash', 72, 289, DEEPSEEK_EXPR],
]

export function openDb(dbPath, options = {}) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true })
  const db = new DatabaseSync(dbPath)
  db.exec('PRAGMA journal_mode = WAL;')
  db.exec('PRAGMA foreign_keys = ON;')
  db.exec('PRAGMA busy_timeout = 5000;')
  db.exec(SCHEMA)
  ensureColumn(db, 'model_prices', 'pricing_expr', "TEXT NOT NULL DEFAULT ''")
  ensureColumn(db, 'orders', 'valid_days', 'INTEGER NOT NULL DEFAULT 0')
  ensureColumn(db, 'orders', 'kind', "TEXT NOT NULL DEFAULT 'points'")
  ensureColumn(db, 'orders', 'team_id', 'INTEGER')
  ensureColumn(db, 'usage_records', 'team_id', 'INTEGER')
  seed(db, options)
  migrateLegacyBatches(db)
  return db
}

function ensureColumn(db, table, column, definition) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all()
  if (!columns.some(item => item.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
}

function seed(db, options) {
  const now = nowSec()
  const pointsPerCny = Number(options.pointsPerCny || 100)
  db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)').run('schema_version', '1')
  db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)').run('points_per_cny', String(pointsPerCny))
  db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)').run(
    'points_per_usd', String(Math.round(pointsPerCny * (Number(options.usdExchangeRate) || 7.3))),
  )
  const count = db.prepare('SELECT count(*) AS n FROM model_prices').get().n
  if (count === 0) {
    const insert = db.prepare(`INSERT INTO model_prices
      (model, input_points_per_million, output_points_per_million, pricing_expr, enabled, updated_at)
      VALUES (?, ?, ?, ?, 1, ?)`)
    for (const [model, input, output, expr] of DEFAULT_PRICES) insert.run(model, input, output, expr, now)
  }
  const fillExpr = db.prepare(`UPDATE model_prices SET pricing_expr = ?
    WHERE model = ? AND (pricing_expr IS NULL OR pricing_expr = '')`)
  for (const [model, , , expr] of DEFAULT_PRICES) fillExpr.run(expr, model)
}

function migrateLegacyBatches(db) {
  const now = nowSec()
  const wallets = db.prepare(`SELECT w.user_id, w.balance FROM wallets w
    WHERE w.balance > 0 AND NOT EXISTS (SELECT 1 FROM point_batches b WHERE b.user_id = w.user_id)`).all()
  const insert = db.prepare(`INSERT INTO point_batches
    (user_id, points, remaining, expires_at, source, ref_id, created_at)
    VALUES (?, ?, ?, NULL, 'legacy', NULL, ?)`)
  for (const wallet of wallets) insert.run(wallet.user_id, wallet.balance, wallet.balance, now)
}

export function withTransaction(db, fn) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = fn()
    db.exec('COMMIT')
    return result
  } catch (error) {
    try { db.exec('ROLLBACK') } catch { /* keep the original failure */ }
    throw error
  }
}

export function settingGet(db, key, fallback = '') {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key)
  return row ? row.value : fallback
}

export function settingSet(db, key, value) {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, String(value))
}

export function audit(db, { actorUserId = null, action, targetType = null, targetId = null, detail = null, ip = null }) {
  db.prepare(`INSERT INTO audit_logs (actor_user_id, action, target_type, target_id, detail, ip, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(actorUserId, action, targetType, targetId, detail, ip, nowSec())
}
