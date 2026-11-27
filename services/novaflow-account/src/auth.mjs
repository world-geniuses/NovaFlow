import crypto from 'node:crypto'
import { argon2id, argon2Verify, bcryptVerify } from 'hash-wasm'
import { findDeviceToken } from './device-tokens.mjs'
import { nowSec, randomToken, safeEqualHex, sha256 } from './util.mjs'

export const REFRESH_COOKIE = 'new_api_refresh'
export const REFRESH_COOKIE_PATH = '/api/user/auth'

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu
const REFRESH_TOKEN = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([A-Za-z0-9_-]{32,256})$/iu

export class AuthError extends Error {
  constructor(code, status = 401) {
    super(code)
    this.code = code
    this.status = status
  }
}

export function parseRefreshToken(value) {
  const match = REFRESH_TOKEN.exec(String(value || ''))
  if (!match) throw new AuthError('invalid_refresh')
  return { sid: match[1], secret: match[2], token: `${match[1]}.${match[2]}` }
}

export async function hashPassword(password) {
  const salt = crypto.randomBytes(16)
  return argon2id({
    password: String(password),
    salt,
    parallelism: 1,
    iterations: 2,
    memorySize: 19456,
    hashLength: 32,
    outputType: 'encoded',
  })
}

const BCRYPT_HASH = /^\$2[aby]\$\d{2}\$/u

export async function verifyPassword(password, hash) {
  const encoded = String(hash)
  try {
    if (BCRYPT_HASH.test(encoded)) {
      return await bcryptVerify({ password: String(password), hash: encoded })
    }
    return await argon2Verify({ password: String(password), hash: encoded })
  } catch {
    return false
  }
}

export function createUser(db, {
  id = null,
  username,
  displayName = '',
  email = null,
  passwordHash,
  role = 'user',
  status = 1,
  createdAt = nowSec(),
  lastLoginAt = null,
  legacyNewapiId = null,
}) {
  const cleanUsername = String(username || '').trim()
  if (!cleanUsername || cleanUsername.length > 64) throw new Error('invalid username')
  const cleanEmail = email ? String(email).trim().toLowerCase() : null
  if (cleanEmail !== null && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/u.test(cleanEmail)) throw new Error('invalid email')
  const now = nowSec()
  const insert = id === null
    ? db.prepare(`INSERT INTO users
        (username, display_name, email, password_hash, role, status, legacy_newapi_id, created_at, last_login_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    : db.prepare(`INSERT INTO users
        (id, username, display_name, email, password_hash, role, status, legacy_newapi_id, created_at, last_login_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
  const args = id === null
    ? [cleanUsername, String(displayName || ''), cleanEmail, String(passwordHash), role, status, legacyNewapiId, createdAt, lastLoginAt]
    : [id, cleanUsername, String(displayName || ''), cleanEmail, String(passwordHash), role, status, legacyNewapiId, createdAt, lastLoginAt]
  const result = insert.run(...args)
  const userId = id === null ? Number(result.lastInsertRowid) : id
  db.prepare('INSERT INTO wallets (user_id, balance, held, updated_at) VALUES (?, 0, 0, ?)').run(userId, now)
  return getUser(db, userId)
}

export function getUser(db, userId) {
  return db.prepare(`SELECT id, username, display_name, email, role, status, legacy_newapi_id,
    created_at, last_login_at, email_verified_at, auth_version FROM users WHERE id = ?`).get(userId) ?? null
}

export function findUserByLogin(db, login) {
  const value = String(login || '').trim()
  if (!value) return null
  return db.prepare(`SELECT * FROM users
    WHERE username = ? COLLATE NOCASE OR email = ? COLLATE NOCASE
    ORDER BY CASE WHEN username = ? COLLATE NOCASE THEN 0 ELSE 1 END
    LIMIT 1`).get(value, value, value) ?? null
}

function createSession(db, user, { ip, userAgent, config }) {
  const now = nowSec()
  const sid = crypto.randomUUID()
  const secret = randomToken(32)
  const refreshToken = `${sid}.${secret}`
  const refreshExpiresAt = now + Math.floor(config.sessionTtlMs / 1000)
  const accessToken = randomToken(32)
  const accessExpiresAt = now + Math.floor(config.accessTtlMs / 1000)
  db.prepare(`INSERT INTO sessions
    (sid, user_id, refresh_hash, access_hash, access_expires_at, status, login_method, ip, user_agent,
     created_at, last_active_at, expires_at)
    VALUES (?, ?, ?, ?, ?, 'active', 'password', ?, ?, ?, ?, ?)`).run(
    sid, user.id, sha256(refreshToken), sha256(accessToken), accessExpiresAt, ip || null, userAgent || null,
    now, now, refreshExpiresAt,
  )
  return { sid, refreshToken, refreshExpiresAt, accessToken, accessExpiresAt }
}

export async function login(db, { login, password, ip, userAgent, config }) {
  const user = findUserByLogin(db, login)
  if (user === null || Number(user.status) !== 1) throw new AuthError('invalid_credentials')
  if (!await verifyPassword(password, user.password_hash)) throw new AuthError('invalid_credentials')
  // 旧 New API 用户是 bcrypt；登录成功后顺手升级成 Argon2id，旧哈希不再长期保留。
  if (BCRYPT_HASH.test(String(user.password_hash))) {
    const upgraded = await hashPassword(password)
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(upgraded, user.id)
    user.password_hash = upgraded
  }
  const session = createSession(db, user, { ip, userAgent, config })
  db.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').run(nowSec(), user.id)
  return { user, ...session }
}

export function sessionGrant(db, { user, sid, refreshToken, refreshExpiresAt, accessToken, accessExpiresAt }) {
  return {
    accessToken,
    accessExpiresAt,
    refreshToken,
    refreshExpiresAt,
    deviceSessionId: sid,
    group: 'default',
    allowedGroups: ['default'],
    autoGroups: null,
    crossGroupRetry: false,
    canSelectGroup: false,
    profile: { id: String(user.id), displayName: user.display_name || user.username },
  }
}

export function refresh(db, { refreshToken, ip, userAgent, config }) {
  const parsed = parseRefreshToken(refreshToken)
  const now = nowSec()
  const row = db.prepare(`SELECT s.*, u.username, u.display_name, u.email, u.role,
      u.status AS user_status, u.created_at AS user_created_at, u.last_login_at
    FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.sid = ?`).get(parsed.sid)
  if (row === undefined || row.status !== 'active' || Number(row.user_status) !== 1 || Number(row.expires_at) <= now) {
    throw new AuthError('invalid_refresh')
  }
  const tokenHash = sha256(parsed.token)
  const current = safeEqualHex(row.refresh_hash, tokenHash)
  const previous = row.previous_refresh_hash !== null
    && Number(row.previous_valid_until || 0) > now
    && safeEqualHex(row.previous_refresh_hash, tokenHash)
  if (!current && !previous) throw new AuthError('invalid_refresh')

  const secret = randomToken(32)
  const nextToken = `${parsed.sid}.${secret}`
  const nextHash = sha256(nextToken)
  const nextExpiresAt = Math.max(Number(row.expires_at), now + Math.floor(config.sessionTtlMs / 1000))
  const accessToken = randomToken(32)
  const accessExpiresAt = now + Math.floor(config.accessTtlMs / 1000)
  db.prepare(`UPDATE sessions SET
      refresh_hash = ?, previous_refresh_hash = ?, previous_valid_until = ?,
      access_hash = ?, access_expires_at = ?, last_active_at = ?, expires_at = ?
    WHERE sid = ?`).run(
    nextHash, row.refresh_hash, now + Math.floor(config.refreshGraceMs / 1000),
    sha256(accessToken), accessExpiresAt, now, nextExpiresAt, parsed.sid,
  )
  const user = {
    id: row.user_id,
    username: row.username,
    display_name: row.display_name,
    email: row.email,
    role: row.role,
    status: row.user_status,
    created_at: row.user_created_at,
    last_login_at: row.last_login_at,
  }
  return {
    user,
    sid: parsed.sid,
    refreshToken: nextToken,
    refreshExpiresAt: nextExpiresAt,
    accessToken,
    accessExpiresAt,
  }
}

export function authenticate(db, accessToken) {
  if (!accessToken) throw new AuthError('unauthorized')
  const now = nowSec()
  const row = db.prepare(`SELECT s.sid, s.user_id, s.last_active_at, u.username, u.display_name, u.email,
      u.role, u.status AS user_status, u.created_at AS user_created_at, u.last_login_at
    FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.access_hash = ? AND s.status = 'active' AND s.access_expires_at > ? AND u.status = 1`).get(sha256(accessToken), now)
  if (row === undefined) throw new AuthError('unauthorized')
  if (now - Number(row.last_active_at) > 60) {
    db.prepare('UPDATE sessions SET last_active_at = ? WHERE sid = ?').run(now, row.sid)
  }
  return {
    session: { sid: row.sid, user_id: row.user_id },
    user: {
      id: row.user_id,
      username: row.username,
      display_name: row.display_name,
      email: row.email,
      role: row.role,
      status: row.user_status,
      created_at: row.user_created_at,
      last_login_at: row.last_login_at,
    },
  }
}

export function authenticateAny(db, token) {
  const device = findDeviceToken(db, token)
  if (device !== null) return { user: device.user, deviceToken: device.token }
  return authenticate(db, token)
}

export function logout(db, refreshToken, { reason = 'user' } = {}) {
  let parsed
  try { parsed = parseRefreshToken(refreshToken) } catch { return false }
  const tokenHash = sha256(parsed.token)
  const row = db.prepare('SELECT sid, refresh_hash, previous_refresh_hash FROM sessions WHERE sid = ?').get(parsed.sid)
  if (row === undefined) return false
  if (!safeEqualHex(row.refresh_hash, tokenHash)
    && !(row.previous_refresh_hash !== null && safeEqualHex(row.previous_refresh_hash, tokenHash))) return false
  db.prepare(`UPDATE sessions SET status = 'revoked', revoked_at = ?, revoked_reason = ? WHERE sid = ?`)
    .run(nowSec(), reason, parsed.sid)
  return true
}

export function revokeUserSessions(db, userId, reason = 'admin') {
  db.prepare(`UPDATE sessions SET status = 'revoked', revoked_at = ?, revoked_reason = ?
    WHERE user_id = ? AND status = 'active'`).run(nowSec(), reason, userId)
}

export function bearer(req) {
  const header = req.headers.authorization || req.headers.Authorization || ''
  const match = /^Bearer\s+(.+)$/iu.exec(String(header))
  return match ? match[1].trim() : null
}
