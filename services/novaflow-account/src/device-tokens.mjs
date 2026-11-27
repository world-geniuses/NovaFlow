import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { nowSec, randomToken, sha256 } from './util.mjs'

const TOKEN_PREFIX = 'nf_dt_'
const KEY_FILE = 'device-token.key'

function loadKey(dataRoot) {
  const file = path.join(dataRoot, KEY_FILE)
  fs.mkdirSync(dataRoot, { recursive: true })
  try {
    const value = fs.readFileSync(file, 'utf8').trim()
    const key = Buffer.from(value, 'base64')
    if (key.length === 32) return key
  } catch { /* create below */ }
  const key = crypto.randomBytes(32)
  fs.writeFileSync(file, key.toString('base64'), { mode: 0o600 })
  return key
}

function encrypt(key, value) {
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
  const ciphertext = Buffer.concat([cipher.update(String(value), 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return `v1:${iv.toString('base64url')}:${tag.toString('base64url')}:${ciphertext.toString('base64url')}`
}

function decrypt(key, value) {
  const [version, ivText, tagText, cipherText] = String(value).split(':')
  if (version !== 'v1' || !ivText || !tagText || cipherText === undefined) throw new Error('invalid device token key')
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivText, 'base64url'))
  decipher.setAuthTag(Buffer.from(tagText, 'base64url'))
  return Buffer.concat([decipher.update(Buffer.from(cipherText, 'base64url')), decipher.final()]).toString('utf8')
}

function parseLimits(value) {
  try {
    const parsed = JSON.parse(value || '[]')
    return Array.isArray(parsed) ? parsed.filter(item => typeof item === 'string') : []
  } catch {
    return []
  }
}

function view(row) {
  return {
    id: Number(row.id),
    user_id: Number(row.user_id),
    name: row.name,
    token_hint: row.token_hint,
    model_limits: parseLimits(row.model_limits),
    model_limits_enabled: Number(row.model_limits_enabled) === 1,
    status: Number(row.status),
    created_at: Number(row.created_at),
    last_used_at: row.last_used_at === null ? null : Number(row.last_used_at),
    revoked_at: row.revoked_at === null ? null : Number(row.revoked_at),
  }
}

export function createDeviceToken(db, { dataRoot, userId, name, modelLimits = [], modelLimitsEnabled = false }) {
  const key = loadKey(dataRoot)
  const token = `${TOKEN_PREFIX}${randomToken(32)}`
  const now = nowSec()
  const result = db.prepare(`INSERT INTO device_tokens
    (user_id, name, token_hash, token_hint, key_ciphertext, model_limits, model_limits_enabled, status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)`).run(
    userId,
    String(name || 'device').slice(0, 80),
    sha256(token),
    token.slice(0, 16),
    encrypt(key, token),
    JSON.stringify(Array.isArray(modelLimits) ? modelLimits.filter(item => typeof item === 'string') : []),
    modelLimitsEnabled ? 1 : 0,
    now,
  )
  const row = db.prepare('SELECT * FROM device_tokens WHERE id = ?').get(Number(result.lastInsertRowid))
  return { ...view(row), token }
}

export function listDeviceTokens(db, userId) {
  return db.prepare('SELECT * FROM device_tokens WHERE user_id = ? ORDER BY id DESC').all(userId).map(view)
}

export function revokeDeviceToken(db, id) {
  return db.prepare(`UPDATE device_tokens SET status = 0, revoked_at = ? WHERE id = ?`).run(nowSec(), id).changes > 0
}

export function deviceTokenKey(db, { dataRoot, id }) {
  const row = db.prepare('SELECT key_ciphertext FROM device_tokens WHERE id = ?').get(id)
  if (row === undefined) return null
  return decrypt(loadKey(dataRoot), row.key_ciphertext)
}

export function findDeviceToken(db, token) {
  if (!String(token).startsWith(TOKEN_PREFIX)) return null
  const row = db.prepare(`SELECT t.*, u.username, u.display_name, u.email, u.status AS user_status
    FROM device_tokens t JOIN users u ON u.id = t.user_id
    WHERE t.token_hash = ? AND t.status = 1 AND u.status = 1`).get(sha256(token))
  if (row === undefined) return null
  db.prepare('UPDATE device_tokens SET last_used_at = ? WHERE id = ?').run(nowSec(), row.id)
  return {
    token: view(row),
    user: {
      id: Number(row.user_id),
      username: row.username,
      display_name: row.display_name,
      email: row.email,
      status: Number(row.user_status),
    },
  }
}

export function deviceTokenAllows(token, model) {
  if (!token.model_limits_enabled) return true
  return token.model_limits.length === 0 || token.model_limits.includes(model)
}
