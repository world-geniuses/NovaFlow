import crypto from 'node:crypto'
import { authenticate } from './auth.mjs'
import { settingGet } from './db.mjs'
import { deviceTokenAllows, findDeviceToken } from './device-tokens.mjs'
import {
  estimateHoldForPrice, hold, pointsForPrice, release, settle,
} from './points.mjs'
import { teamOfUser } from './teams.mjs'

export class InternalError extends Error {
  constructor(code, status = 400) {
    super(code)
    this.code = code
    this.status = status
  }
}

function constantTimeEqual(left, right) {
  const a = Buffer.from(String(left || ''))
  const b = Buffer.from(String(right || ''))
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}

export function internalAuth(req, config) {
  if (!config.internalApiToken) throw new InternalError('internal_disabled', 404)
  if (!constantTimeEqual(req.headers['x-internal-token'], config.internalApiToken)) {
    throw new InternalError('forbidden', 403)
  }
}

function priceOf(db, model) {
  return db.prepare(`SELECT model, input_points_per_million, output_points_per_million,
    cache_read_points_per_million, cache_write_points_per_million, pricing_expr, updated_at
    FROM model_prices WHERE model = ? AND enabled = 1`).get(model) ?? null
}

function pointsPerUsd(db) {
  const value = Number(settingGet(db, 'points_per_usd', '700'))
  return Number.isFinite(value) && value > 0 ? value : 700
}

function deviceTokenRow(db, id) {
  if (id === null || id === undefined) return null
  const row = db.prepare('SELECT * FROM device_tokens WHERE id = ? AND status = 1').get(id)
  if (row === undefined) return null
  let limits = []
  try { limits = JSON.parse(row.model_limits || '[]') } catch { limits = [] }
  return {
    id: Number(row.id), user_id: Number(row.user_id), name: row.name,
    model_limits: Array.isArray(limits) ? limits : [],
    model_limits_enabled: Number(row.model_limits_enabled) === 1,
  }
}

function accountView(db, user) {
  const team = teamOfUser(db, user.id)
  return {
    user_id: user.id,
    username: user.username,
    display_name: user.display_name,
    email: user.email ?? '',
    team: team === null ? null : {
      id: Number(team.id),
      name: team.name,
      role: team.member_role,
      status: team.status,
      expires_at: Number(team.expires_at),
    },
  }
}

export function introspect(db, token) {
  const device = findDeviceToken(db, token)
  if (device !== null) {
    return {
      ...accountView(db, device.user),
      device_token_id: device.token.id,
      model_limits: device.token.model_limits,
      model_limits_enabled: device.token.model_limits_enabled,
    }
  }
  try {
    const auth = authenticate(db, token)
    return {
      ...accountView(db, auth.user),
      device_token_id: null,
      model_limits: [],
      model_limits_enabled: false,
    }
  } catch {
    return null
  }
}

export function modelsFor(db, { userId, deviceTokenId = null }) {
  const device = deviceTokenRow(db, deviceTokenId)
  const rows = db.prepare(`SELECT model, input_points_per_million, output_points_per_million,
    cache_read_points_per_million, cache_write_points_per_million, pricing_expr, updated_at
    FROM model_prices WHERE enabled = 1 ORDER BY model`).all()
  return rows.filter(row => device === null || deviceTokenAllows(device, row.model)).map(row => ({
    model: row.model,
    input_points_per_million: Number(row.input_points_per_million),
    output_points_per_million: Number(row.output_points_per_million),
    cache_read_points_per_million: Number(row.cache_read_points_per_million),
    cache_write_points_per_million: Number(row.cache_write_points_per_million),
    pricing_expr: row.pricing_expr,
    pricing_version: String(row.updated_at),
  }))
}

export function authorize(db, { userId, model, promptTokens = 0, maxTokens = 1024, deviceTokenId = null }) {
  const user = db.prepare('SELECT id, status FROM users WHERE id = ?').get(userId)
  if (user === undefined || Number(user.status) !== 1) throw new InternalError('user_not_found', 404)
  const price = priceOf(db, model)
  if (price === null) throw new InternalError('model_not_available', 400)
  const device = deviceTokenRow(db, deviceTokenId)
  if (device !== null) {
    if (device.user_id !== Number(userId)) throw new InternalError('device_token_mismatch', 403)
    if (!deviceTokenAllows(device, model)) throw new InternalError('model_forbidden', 403)
  }
  const prompt = Math.max(1, Math.min(Number(promptTokens) || 1, 10_000_000))
  const maxOutput = Math.max(1, Math.min(Number(maxTokens) || 1024, 100_000))
  const holdPoints = estimateHoldForPrice(price, prompt, maxOutput, pointsPerUsd(db))
  const requestId = crypto.randomUUID()
  const held = hold(db, { userId: Number(userId), points: holdPoints, requestId, model })
  return {
    hold_id: held.usageId,
    hold_points: held.holdPoints,
    model,
    pricing_version: String(price.updated_at),
  }
}

export function settleHold(db, { holdId, usage = {} }) {
  const record = db.prepare('SELECT * FROM usage_records WHERE id = ?').get(holdId)
  if (record === undefined || record.status !== 'held') throw new InternalError('hold_not_found', 404)
  const price = priceOf(db, record.model)
  if (price === null) {
    release(db, { userId: Number(record.user_id), usageId: Number(holdId) })
    throw new InternalError('model_not_available', 400)
  }
  const points = pointsForPrice(price, usage, pointsPerUsd(db))
  const result = settle(db, {
    userId: Number(record.user_id),
    usageId: Number(holdId),
    points,
    promptTokens: Number(usage.promptTokens) || 0,
    completionTokens: Number(usage.completionTokens) || 0,
    cacheReadTokens: Number(usage.cacheReadTokens) || 0,
    cacheWriteTokens: Number(usage.cacheWriteTokens) || 0,
    upstreamRequestId: usage.upstreamRequestId ?? null,
  })
  return { points: result.points ?? points, balance: result.balance ?? null, pricing_version: String(price.updated_at) }
}

export function releaseHold(db, { holdId }) {
  const record = db.prepare('SELECT * FROM usage_records WHERE id = ?').get(holdId)
  if (record === undefined) throw new InternalError('hold_not_found', 404)
  return release(db, { userId: Number(record.user_id), usageId: Number(holdId) })
}
