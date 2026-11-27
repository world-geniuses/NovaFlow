import { withTransaction } from './db.mjs'
import { nowSec } from './util.mjs'

export function teamWallet(db, teamId) {
  const row = db.prepare('SELECT balance, held, updated_at FROM team_wallets WHERE team_id = ?').get(teamId)
  if (row === undefined) throw new Error('team wallet not found')
  return {
    balance: Number(row.balance),
    held: Number(row.held),
    available: Number(row.balance) - Number(row.held),
    updatedAt: Number(row.updated_at),
  }
}

export function teamOfUser(db, userId) {
  return db.prepare(`SELECT t.*, m.role AS member_role, m.status AS member_status,
      m.monthly_limit_points, m.monthly_used_points
    FROM team_members m JOIN teams t ON t.id = m.team_id
    WHERE m.user_id = ? AND m.status = 'active'`).get(userId) ?? null
}

export function teamActive(team, now = nowSec()) {
  return team !== null && team.status === 'active' && Number(team.expires_at) > now
}

function convertPersonalLocked(db, teamId, userId) {
  const wallet = db.prepare('SELECT balance, held FROM wallets WHERE user_id = ?').get(userId)
  if (wallet === undefined) throw new Error('wallet not found')
  if (Number(wallet.held) > 0) throw new Error('cannot convert points while a request is in flight')
  const batches = db.prepare(`SELECT id, remaining, expires_at, source, ref_id FROM point_batches
    WHERE user_id = ? AND remaining > 0 ORDER BY id`).all(userId)
  const total = batches.reduce((sum, batch) => sum + Number(batch.remaining), 0)
  const now = nowSec()
  const insert = db.prepare(`INSERT INTO team_point_batches
    (team_id, points, remaining, expires_at, source, ref_id, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`)
  for (const batch of batches) {
    insert.run(teamId, Number(batch.remaining), Number(batch.remaining), batch.expires_at,
      `personal:${batch.source ?? 'points'}`, batch.ref_id, now)
    db.prepare('UPDATE point_batches SET remaining = 0 WHERE id = ?').run(batch.id)
  }
  db.prepare('UPDATE wallets SET balance = 0, updated_at = ? WHERE user_id = ?').run(now, userId)
  if (total > 0) {
    db.prepare(`INSERT INTO ledger
      (user_id, delta, balance_after, kind, ref_type, ref_id, note, created_at)
      VALUES (?, ?, 0, 'team_convert_out', 'team', ?, ?, ?)`).run(
      userId, -total, String(teamId), '个人积分转入团队', now,
    )
    db.prepare('UPDATE team_wallets SET balance = balance + ?, updated_at = ? WHERE team_id = ?').run(total, now, teamId)
    const balance = teamWallet(db, teamId).balance
    db.prepare(`INSERT INTO team_ledger
      (team_id, delta, balance_after, kind, ref_type, ref_id, note, created_at)
      VALUES (?, ?, ?, 'member_convert_in', 'user', ?, ?, ?)`).run(
      teamId, total, balance, String(userId), '成员个人积分转入', now,
    )
  }
  return total
}

export function convertPersonalToTeam(db, teamId, userId) {
  return withTransaction(db, () => convertPersonalLocked(db, teamId, userId))
}

export function createTeam(db, { ownerUserId, name, expiresAt, plan = 'team', maxMembers = 100 }) {
  return withTransaction(db, () => {
    if (teamOfUser(db, ownerUserId) !== null) throw new Error('user already belongs to a team')
    const now = nowSec()
    const result = db.prepare(`INSERT INTO teams
      (name, owner_user_id, plan, status, max_members, expires_at, created_at, updated_at)
      VALUES (?, ?, ?, 'active', ?, ?, ?, ?)`).run(
      String(name || '我的团队'), ownerUserId, plan, maxMembers, expiresAt, now, now,
    )
    const teamId = Number(result.lastInsertRowid)
    db.prepare('INSERT INTO team_wallets (team_id, balance, held, updated_at) VALUES (?, 0, 0, ?)').run(teamId, now)
    db.prepare(`INSERT INTO team_members
      (team_id, user_id, role, status, monthly_limit_points, monthly_used_points, joined_at)
      VALUES (?, ?, 'owner', 'active', NULL, 0, ?)`).run(teamId, ownerUserId, now)
    convertPersonalLocked(db, teamId, ownerUserId)
    return db.prepare('SELECT * FROM teams WHERE id = ?').get(teamId)
  })
}

function grantLocked(db, { teamId, points, expiresAt = null, source = 'team', refId = null, idempotencyKey = null }) {
  const amount = Number(points)
  if (!Number.isSafeInteger(amount) || amount <= 0) throw new Error('invalid points')
  if (idempotencyKey !== null) {
    const existing = db.prepare('SELECT id, balance_after FROM team_ledger WHERE idempotency_key = ?').get(idempotencyKey)
    if (existing !== undefined) return { duplicate: true, ledgerId: existing.id, balance: Number(existing.balance_after) }
  }
  const now = nowSec()
  db.prepare('UPDATE team_wallets SET balance = balance + ?, updated_at = ? WHERE team_id = ?').run(amount, now, teamId)
  db.prepare(`INSERT INTO team_point_batches
    (team_id, points, remaining, expires_at, source, ref_id, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`).run(teamId, amount, amount, expiresAt, source, refId, now)
  const balance = teamWallet(db, teamId).balance
  const result = db.prepare(`INSERT INTO team_ledger
    (team_id, delta, balance_after, kind, ref_type, ref_id, note, idempotency_key, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    teamId, amount, balance, source, 'team', refId, source, idempotencyKey, now,
  )
  return { duplicate: false, ledgerId: Number(result.lastInsertRowid), balance }
}

export function grantTeamPoints(db, args) {
  return withTransaction(db, () => grantLocked(db, args))
}

export function inviteMember(db, { teamId, inviterUserId, email, tokenHash, expiresAt }) {
  return withTransaction(db, () => {
    const team = db.prepare('SELECT * FROM teams WHERE id = ?').get(teamId)
    if (!teamActive(team)) throw new Error('team is not active')
    if (Number(team.owner_user_id) !== Number(inviterUserId)) throw new Error('only the team owner can invite')
    const count = db.prepare(`SELECT count(*) AS n FROM team_members WHERE team_id = ? AND status = 'active' AND role = 'member'`).get(teamId).n
    if (Number(count) >= Number(team.max_members)) throw new Error('team is full')
    const cleanEmail = String(email || '').trim().toLowerCase()
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/u.test(cleanEmail)) throw new Error('invalid email')
    const pending = db.prepare(`SELECT id FROM team_invitations WHERE team_id = ? AND email = ? AND status = 'pending'`).get(teamId, cleanEmail)
    if (pending !== undefined) throw new Error('invitation already pending')
    const now = nowSec()
    const result = db.prepare(`INSERT INTO team_invitations
      (team_id, inviter_user_id, email, token_hash, status, expires_at, created_at)
      VALUES (?, ?, ?, ?, 'pending', ?, ?)`).run(teamId, inviterUserId, cleanEmail, tokenHash, expiresAt, now)
    return db.prepare('SELECT * FROM team_invitations WHERE id = ?').get(Number(result.lastInsertRowid))
  })
}

export function acceptInvitation(db, { tokenHash, userId }) {
  return withTransaction(db, () => {
    const invitation = db.prepare(`SELECT * FROM team_invitations
      WHERE token_hash = ? AND status = 'pending'`).get(tokenHash)
    if (invitation === undefined || Number(invitation.expires_at) <= nowSec()) throw new Error('invitation is invalid or expired')
    const team = db.prepare('SELECT * FROM teams WHERE id = ?').get(invitation.team_id)
    if (!teamActive(team)) throw new Error('team is not active')
    if (teamOfUser(db, userId) !== null) throw new Error('user already belongs to a team')
    const count = db.prepare(`SELECT count(*) AS n FROM team_members WHERE team_id = ? AND status = 'active' AND role = 'member'`).get(team.id).n
    if (Number(count) >= Number(team.max_members)) throw new Error('team is full')
    const now = nowSec()
    db.prepare(`INSERT INTO team_members
      (team_id, user_id, role, status, monthly_limit_points, monthly_used_points, joined_at)
      VALUES (?, ?, 'member', 'active', 1000, 0, ?)`).run(team.id, userId, now)
    db.prepare(`UPDATE team_invitations SET status = 'accepted', accepted_by = ? WHERE id = ?`).run(userId, invitation.id)
    convertPersonalLocked(db, team.id, userId)
    return { team: db.prepare('SELECT * FROM teams WHERE id = ?').get(team.id), member: db.prepare('SELECT * FROM team_members WHERE team_id = ? AND user_id = ?').get(team.id, userId) }
  })
}

export function listTeamMembers(db, teamId) {
  return db.prepare(`SELECT m.*, u.username, u.display_name, u.email
    FROM team_members m JOIN users u ON u.id = m.user_id
    WHERE m.team_id = ? ORDER BY m.role = 'owner' DESC, m.joined_at`).all(teamId)
}

export function setMemberLimit(db, { teamId, ownerUserId, userId, limitPoints }) {
  return withTransaction(db, () => {
    const team = db.prepare('SELECT * FROM teams WHERE id = ?').get(teamId)
    if (!teamActive(team)) throw new Error('team is not active')
    if (Number(team.owner_user_id) !== Number(ownerUserId)) throw new Error('only the team owner can change limits')
    const limit = limitPoints === null ? null : Number(limitPoints)
    if (limit !== null && (!Number.isSafeInteger(limit) || limit < 0)) throw new Error('invalid limit')
    db.prepare('UPDATE team_members SET monthly_limit_points = ? WHERE team_id = ? AND user_id = ?').run(limit, teamId, userId)
    return db.prepare('SELECT * FROM team_members WHERE team_id = ? AND user_id = ?').get(teamId, userId)
  })
}

export function grantMonthly(db, { teamId, period, points = 1000, validDays = 30 }) {
  return withTransaction(db, () => {
    const now = nowSec()
    const inserted = db.prepare(`INSERT OR IGNORE INTO team_monthly_grants
      (team_id, period, points, granted_at) VALUES (?, ?, ?, ?)`).run(teamId, period, points, now)
    if (Number(inserted.changes) === 0) return { granted: false, duplicate: true }
    const expiresAt = now + Number(validDays) * 86400
    const result = grantLocked(db, {
      teamId, points, expiresAt, source: 'team_monthly',
      refId: period, idempotencyKey: `team_monthly:${teamId}:${period}`,
    })
    return { granted: true, ...result }
  })
}

export function grantMonthlyForAll(db, { period, points = 1000, validDays = 30 }) {
  const now = nowSec()
  const teams = db.prepare(`SELECT id FROM teams WHERE status = 'active' AND expires_at > ?`).all(now)
  let granted = 0
  for (const team of teams) {
    if (grantMonthly(db, { teamId: Number(team.id), period, points, validDays }).granted) granted++
  }
  return granted
}

export function expireTeamPoints(db, now = nowSec()) {
  const rows = db.prepare(`SELECT team_id, sum(remaining) AS expired FROM team_point_batches
    WHERE remaining > 0 AND expires_at IS NOT NULL AND expires_at <= ?
    GROUP BY team_id`).all(now)
  let total = 0
  for (const row of rows) {
    const teamId = Number(row.team_id)
    const current = teamWallet(db, teamId)
    if (current.held > 0) continue
    const expired = Math.min(Number(row.expired), current.balance)
    if (expired <= 0) continue
    withTransaction(db, () => {
      db.prepare(`UPDATE team_point_batches SET remaining = 0
        WHERE team_id = ? AND remaining > 0 AND expires_at IS NOT NULL AND expires_at <= ?`).run(teamId, now)
      const balance = current.balance - expired
      db.prepare('UPDATE team_wallets SET balance = ?, updated_at = ? WHERE team_id = ?').run(balance, now, teamId)
      db.prepare(`INSERT INTO team_ledger
        (team_id, delta, balance_after, kind, ref_type, ref_id, note, created_at)
        VALUES (?, ?, ?, 'expire', 'points', NULL, ?, ?)`).run(
        teamId, -expired, balance, '团队积分过期', now,
      )
    })
    total += expired
  }
  return total
}

export function expireTeams(db, now = nowSec()) {
  return db.prepare(`UPDATE teams SET status = 'expired', updated_at = ?
    WHERE status = 'active' AND expires_at <= ?`).run(now, now).changes
}

export function renewTeam(db, { teamId, expiresAt }) {
  return withTransaction(db, () => {
    db.prepare(`UPDATE teams SET status = 'active', expires_at = ?, updated_at = ? WHERE id = ?`)
      .run(expiresAt, nowSec(), teamId)
    return db.prepare('SELECT * FROM teams WHERE id = ?').get(teamId)
  })
}
