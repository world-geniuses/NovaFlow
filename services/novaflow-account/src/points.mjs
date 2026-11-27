import { nowSec } from './util.mjs'
import { withTransaction } from './db.mjs'
import { pointsFor as expressionPoints } from './pricing.mjs'

export class InsufficientPointsError extends Error {
  constructor() {
    super('insufficient_points')
    this.code = 'insufficient_points'
    this.status = 402
  }
}

export function wallet(db, userId) {
  const row = db.prepare('SELECT balance, held, updated_at FROM wallets WHERE user_id = ?').get(userId)
  if (row === undefined) throw new Error('wallet not found')
  return {
    balance: Number(row.balance),
    held: Number(row.held),
    available: Number(row.balance) - Number(row.held),
    updatedAt: Number(row.updated_at),
  }
}

export function creditLocked(db, {
  userId, points, kind, refType = null, refId = null, note = null, idempotencyKey = null, expiresAt = null,
}) {
  const amount = Number(points)
  if (!Number.isSafeInteger(amount) || amount <= 0) throw new Error('invalid points')
  if (idempotencyKey !== null) {
    const existing = db.prepare('SELECT id, balance_after FROM ledger WHERE idempotency_key = ?').get(idempotencyKey)
    if (existing !== undefined) return { duplicate: true, ledgerId: existing.id, balance: Number(existing.balance_after) }
  }
  const now = nowSec()
  db.prepare('UPDATE wallets SET balance = balance + ?, updated_at = ? WHERE user_id = ?').run(amount, now, userId)
  db.prepare(`INSERT INTO point_batches
    (user_id, points, remaining, expires_at, source, ref_id, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(userId, amount, amount, expiresAt, kind, refId, now)
  const balance = Number(db.prepare('SELECT balance FROM wallets WHERE user_id = ?').get(userId).balance)
  const result = db.prepare(`INSERT INTO ledger
    (user_id, delta, balance_after, kind, ref_type, ref_id, note, idempotency_key, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    userId, amount, balance, kind, refType, refId, note, idempotencyKey, now,
  )
  return { duplicate: false, ledgerId: Number(result.lastInsertRowid), balance }
}

function consumeBatches(db, userId, points) {
  let remaining = Math.max(0, Number(points) || 0)
  const rows = db.prepare(`SELECT id, remaining FROM point_batches
    WHERE user_id = ? AND remaining > 0
    ORDER BY CASE WHEN expires_at IS NULL THEN 1 ELSE 0 END, expires_at, id`).all(userId)
  for (const row of rows) {
    if (remaining <= 0) break
    const take = Math.min(remaining, Number(row.remaining))
    db.prepare('UPDATE point_batches SET remaining = remaining - ? WHERE id = ?').run(take, row.id)
    remaining -= take
  }
  return remaining
}

export function credit(db, args) {
  return withTransaction(db, () => creditLocked(db, args))
}

export function debit(db, {
  userId, points, kind, refType = null, refId = null, note = null, idempotencyKey = null, allowNegative = false,
}) {
  const amount = Number(points)
  if (!Number.isSafeInteger(amount) || amount <= 0) throw new Error('invalid points')
  return withTransaction(db, () => {
    if (idempotencyKey !== null) {
      const existing = db.prepare('SELECT id, balance_after FROM ledger WHERE idempotency_key = ?').get(idempotencyKey)
      if (existing !== undefined) return { duplicate: true, ledgerId: existing.id, balance: Number(existing.balance_after) }
    }
    const current = wallet(db, userId)
    if (!allowNegative && current.balance - amount < 0) throw new InsufficientPointsError()
    consumeBatches(db, userId, amount)
    const now = nowSec()
    db.prepare('UPDATE wallets SET balance = balance - ?, updated_at = ? WHERE user_id = ?').run(amount, now, userId)
    const balance = Number(db.prepare('SELECT balance FROM wallets WHERE user_id = ?').get(userId).balance)
    const result = db.prepare(`INSERT INTO ledger
      (user_id, delta, balance_after, kind, ref_type, ref_id, note, idempotency_key, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      userId, -amount, balance, kind, refType, refId, note, idempotencyKey, now,
    )
    return { duplicate: false, ledgerId: Number(result.lastInsertRowid), balance }
  })
}

function activeTeamFor(db, userId, now = nowSec()) {
  return db.prepare(`SELECT t.id, t.status, t.expires_at, m.monthly_limit_points, m.monthly_used_points
    FROM team_members m JOIN teams t ON t.id = m.team_id
    WHERE m.user_id = ? AND m.status = 'active' AND t.status = 'active' AND t.expires_at > ?`).get(userId, now) ?? null
}

function consumeTeamBatches(db, teamId, points) {
  let remaining = Math.max(0, Number(points) || 0)
  const rows = db.prepare(`SELECT id, remaining FROM team_point_batches
    WHERE team_id = ? AND remaining > 0
    ORDER BY CASE WHEN expires_at IS NULL THEN 1 ELSE 0 END, expires_at, id`).all(teamId)
  for (const row of rows) {
    if (remaining <= 0) break
    const take = Math.min(remaining, Number(row.remaining))
    db.prepare('UPDATE team_point_batches SET remaining = remaining - ? WHERE id = ?').run(take, row.id)
    remaining -= take
  }
  return remaining
}

export function hold(db, { userId, points, requestId, model }) {
  const amount = Number(points)
  if (!Number.isSafeInteger(amount) || amount <= 0) throw new Error('invalid points')
  return withTransaction(db, () => {
    const now = nowSec()
    const team = activeTeamFor(db, userId, now)
    if (team !== null) {
      const limit = team.monthly_limit_points === null ? null : Number(team.monthly_limit_points)
      if (limit !== null && Number(team.monthly_used_points) + amount > limit) throw new InsufficientPointsError()
      const teamWallet = db.prepare('SELECT balance, held FROM team_wallets WHERE team_id = ?').get(team.id)
      if (teamWallet === undefined || Number(teamWallet.balance) - Number(teamWallet.held) < amount) {
        throw new InsufficientPointsError()
      }
      db.prepare('UPDATE team_wallets SET held = held + ?, updated_at = ? WHERE team_id = ?').run(amount, now, team.id)
      const result = db.prepare(`INSERT INTO usage_records
        (user_id, team_id, request_id, model, hold_points, status, created_at)
        VALUES (?, ?, ?, ?, ?, 'held', ?)`).run(userId, team.id, requestId, model, amount, now)
      return { usageId: Number(result.lastInsertRowid), holdPoints: amount, teamId: team.id }
    }
    const current = wallet(db, userId)
    if (current.available < amount) throw new InsufficientPointsError()
    db.prepare('UPDATE wallets SET held = held + ?, updated_at = ? WHERE user_id = ?').run(amount, now, userId)
    const result = db.prepare(`INSERT INTO usage_records
      (user_id, request_id, model, hold_points, status, created_at)
      VALUES (?, ?, ?, ?, 'held', ?)`).run(userId, requestId, model, amount, now)
    return { usageId: Number(result.lastInsertRowid), holdPoints: amount }
  })
}

export function settle(db, {
  userId, usageId, points, promptTokens = 0, completionTokens = 0,
  cacheReadTokens = 0, cacheWriteTokens = 0, upstreamRequestId = null,
}) {
  const amount = Math.max(0, Number(points) || 0)
  return withTransaction(db, () => {
    const usage = db.prepare('SELECT * FROM usage_records WHERE id = ? AND user_id = ?').get(usageId, userId)
    if (usage === undefined || usage.status !== 'held') return { settled: false }
    const now = nowSec()
    if (usage.team_id !== null && usage.team_id !== undefined) {
      consumeTeamBatches(db, Number(usage.team_id), amount)
      db.prepare(`UPDATE team_wallets SET held = held - ?, balance = balance - ?, updated_at = ? WHERE team_id = ?`)
        .run(Number(usage.hold_points), amount, now, Number(usage.team_id))
      db.prepare(`UPDATE team_members SET monthly_used_points = monthly_used_points + ?
        WHERE team_id = ? AND user_id = ?`).run(amount, Number(usage.team_id), userId)
      const balance = Number(db.prepare('SELECT balance FROM team_wallets WHERE team_id = ?').get(Number(usage.team_id)).balance)
      db.prepare(`INSERT INTO team_ledger
        (team_id, delta, balance_after, kind, ref_type, ref_id, note, created_at)
        VALUES (?, ?, ?, 'usage', 'usage', ?, ?, ?)`).run(
        Number(usage.team_id), -amount, balance, String(usageId), `model=${usage.model}`, now,
      )
      db.prepare(`UPDATE usage_records SET status = 'settled', points = ?, prompt_tokens = ?, completion_tokens = ?,
        cache_read_tokens = ?, cache_write_tokens = ?, upstream_request_id = ?, settled_at = ? WHERE id = ?`).run(
        amount, promptTokens, completionTokens, cacheReadTokens, cacheWriteTokens, upstreamRequestId, now, usageId,
      )
      return { settled: true, points: amount, balance, teamId: Number(usage.team_id) }
    }
    consumeBatches(db, userId, amount)
    db.prepare(`UPDATE wallets SET held = held - ?, balance = balance - ?, updated_at = ? WHERE user_id = ?`)
      .run(Number(usage.hold_points), amount, now, userId)
    const balance = Number(db.prepare('SELECT balance FROM wallets WHERE user_id = ?').get(userId).balance)
    db.prepare(`INSERT INTO ledger
      (user_id, delta, balance_after, kind, ref_type, ref_id, note, created_at)
      VALUES (?, ?, ?, 'usage', 'usage', ?, ?, ?)`).run(
      userId, -amount, balance, String(usageId), `model=${usage.model}`, now,
    )
    db.prepare(`UPDATE usage_records SET status = 'settled', points = ?, prompt_tokens = ?, completion_tokens = ?,
      cache_read_tokens = ?, cache_write_tokens = ?, upstream_request_id = ?, settled_at = ? WHERE id = ?`).run(
      amount, promptTokens, completionTokens, cacheReadTokens, cacheWriteTokens, upstreamRequestId, now, usageId,
    )
    return { settled: true, points: amount, balance }
  })
}

export function release(db, { userId, usageId, note = null }) {
  return withTransaction(db, () => {
    const usage = db.prepare('SELECT * FROM usage_records WHERE id = ? AND user_id = ?').get(usageId, userId)
    if (usage === undefined || usage.status !== 'held') return { released: false }
    const now = nowSec()
    if (usage.team_id !== null && usage.team_id !== undefined) {
      db.prepare('UPDATE team_wallets SET held = held - ?, updated_at = ? WHERE team_id = ?')
        .run(Number(usage.hold_points), now, Number(usage.team_id))
    } else {
      db.prepare('UPDATE wallets SET held = held - ?, updated_at = ? WHERE user_id = ?')
        .run(Number(usage.hold_points), now, userId)
    }
    db.prepare(`UPDATE usage_records SET status = 'released', settled_at = ? WHERE id = ?`).run(now, usageId)
    return { released: true }
  })
}

export function pointsForUsage(price, {
  promptTokens = 0, completionTokens = 0, cacheReadTokens = 0, cacheWriteTokens = 0,
}) {
  const raw = Number(promptTokens) * Number(price.input_points_per_million)
    + Number(completionTokens) * Number(price.output_points_per_million)
    + Number(cacheReadTokens) * Number(price.cache_read_points_per_million)
    + Number(cacheWriteTokens) * Number(price.cache_write_points_per_million)
  if (!Number.isFinite(raw) || raw <= 0) return 0
  return Math.max(1, Math.ceil(raw / 1_000_000))
}

export function estimateHold(price, promptEstimate, maxOutputTokens) {
  const raw = Math.max(1, promptEstimate) * Number(price.input_points_per_million)
    + Math.max(1, maxOutputTokens) * Number(price.output_points_per_million)
  return Math.max(1, Math.ceil(raw / 1_000_000))
}

export function pointsForPrice(price, usage, pointsPerUsd = 700) {
  if (typeof price.pricing_expr === 'string' && price.pricing_expr.trim()) {
    const prompt = Number(usage.promptTokens || 0)
    const cache = Math.min(Number(usage.cacheReadTokens || 0), prompt)
    return expressionPoints({
      expr: price.pricing_expr,
      usage: {
        p: prompt - cache,
        cr: cache,
        c: Number(usage.completionTokens || 0),
        cc: Number(usage.cacheWriteTokens || 0),
        img: 0,
        img_cr: 0,
        len: prompt,
      },
      pointsPerUsd,
    }).points
  }
  return pointsForUsage(price, usage)
}

export function estimateHoldForPrice(price, promptEstimate, maxOutputTokens, pointsPerUsd = 700) {
  if (typeof price.pricing_expr === 'string' && price.pricing_expr.trim()) {
    return expressionPoints({
      expr: price.pricing_expr,
      usage: {
        p: Math.max(1, promptEstimate),
        cr: 0,
        c: Math.max(1, maxOutputTokens),
        cc: 0,
        img: 0,
        img_cr: 0,
        len: Math.max(1, promptEstimate),
      },
      pointsPerUsd,
    }).points
  }
  return estimateHold(price, promptEstimate, maxOutputTokens)
}

export function expirePoints(db, now = nowSec()) {
  const users = db.prepare(`SELECT user_id, sum(remaining) AS expired FROM point_batches
    WHERE remaining > 0 AND expires_at IS NOT NULL AND expires_at <= ?
    GROUP BY user_id`).all(now)
  let expiredTotal = 0
  for (const row of users) {
    const userId = Number(row.user_id)
    const current = wallet(db, userId)
    if (current.held > 0) continue
    const expired = Math.min(Number(row.expired), current.balance)
    if (expired <= 0) continue
    withTransaction(db, () => {
      db.prepare(`UPDATE point_batches SET remaining = 0
        WHERE user_id = ? AND remaining > 0 AND expires_at IS NOT NULL AND expires_at <= ?`).run(userId, now)
      const balance = current.balance - expired
      db.prepare('UPDATE wallets SET balance = ?, updated_at = ? WHERE user_id = ?').run(balance, now, userId)
      db.prepare(`INSERT INTO ledger
        (user_id, delta, balance_after, kind, ref_type, ref_id, note, created_at)
        VALUES (?, ?, ?, 'expire', 'points', NULL, ?, ?)`).run(
        userId, -expired, balance, '积分过期', now,
      )
    })
    expiredTotal += expired
  }
  return expiredTotal
}

export function ledger(db, userId, limit = 50) {
  const cap = Math.max(1, Math.min(Number(limit) || 50, 500))
  return db.prepare(`SELECT id, delta, balance_after, kind, ref_type, ref_id, note, created_at
    FROM ledger WHERE user_id = ? ORDER BY id DESC LIMIT ?`).all(userId, cap)
}
