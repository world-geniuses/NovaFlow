import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openDb } from '../src/db.mjs'
import { createUser, hashPassword } from '../src/auth.mjs'
import { InsufficientPointsError, hold, settle, wallet } from '../src/points.mjs'
import { acceptInvitation, createTeam, expireTeamPoints, grantTeamPoints, inviteMember, teamWallet } from '../src/teams.mjs'
import { nowSec } from '../src/util.mjs'
import { tempDbPath, testConfig } from './helpers.mjs'

test('team members consume the shared pool and enforce the 1000 point limit', async () => {
  const db = openDb(tempDbPath(), testConfig())
  const owner = createUser(db, { username: 'team-owner', passwordHash: await hashPassword('secret-password') })
  const member = createUser(db, { username: 'team-member', passwordHash: await hashPassword('secret-password') })
  const now = nowSec()
  const team = createTeam(db, { ownerUserId: owner.id, name: 'Usage Team', expiresAt: now + 86400 })
  grantTeamPoints(db, { teamId: team.id, points: 5000, expiresAt: now + 3600, source: 'test' })
  inviteMember(db, {
    teamId: team.id, inviterUserId: owner.id, email: 'member@example.com',
    tokenHash: 'usage-hash', expiresAt: now + 3600,
  })
  acceptInvitation(db, { tokenHash: 'usage-hash', userId: member.id })

  const first = hold(db, { userId: member.id, points: 600, requestId: 'team-1', model: 'm' })
  assert.equal(teamWallet(db, team.id).held, 600)
  assert.equal(wallet(db, member.id).balance, 0)
  const settled = settle(db, { userId: member.id, usageId: first.usageId, points: 600 })
  assert.equal(settled.teamId, team.id)
  assert.equal(teamWallet(db, team.id).balance, 4400)
  assert.equal(teamWallet(db, team.id).held, 0)
  assert.equal(db.prepare('SELECT monthly_used_points FROM team_members WHERE team_id = ? AND user_id = ?').get(team.id, member.id).monthly_used_points, 600)

  assert.throws(
    () => hold(db, { userId: member.id, points: 500, requestId: 'team-2', model: 'm' }),
    InsufficientPointsError,
  )
  const second = hold(db, { userId: member.id, points: 400, requestId: 'team-3', model: 'm' })
  settle(db, { userId: member.id, usageId: second.usageId, points: 400 })
  assert.throws(
    () => hold(db, { userId: member.id, points: 1, requestId: 'team-4', model: 'm' }),
    InsufficientPointsError,
  )

  const ownerHold = hold(db, { userId: owner.id, points: 100, requestId: 'team-owner-1', model: 'm' })
  assert.equal(ownerHold.teamId, team.id)
  settle(db, { userId: owner.id, usageId: ownerHold.usageId, points: 100 })
  db.close()
})

test('team points expire and a frozen team cannot spend', async () => {
  const db = openDb(tempDbPath(), testConfig())
  const owner = createUser(db, { username: 'team-owner-2', passwordHash: await hashPassword('secret-password') })
  const now = nowSec()
  const team = createTeam(db, { ownerUserId: owner.id, name: 'Expiry Team', expiresAt: now + 86400 })
  grantTeamPoints(db, { teamId: team.id, points: 100, expiresAt: now - 1, source: 'test' })
  assert.equal(expireTeamPoints(db, now), 100)
  assert.equal(teamWallet(db, team.id).balance, 0)
  db.prepare('UPDATE teams SET expires_at = ? WHERE id = ?').run(now - 1, team.id)
  assert.throws(
    () => hold(db, { userId: owner.id, points: 1, requestId: 'frozen-team', model: 'm' }),
    InsufficientPointsError,
  )
  db.close()
})
