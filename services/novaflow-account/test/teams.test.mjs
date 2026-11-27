import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openDb } from '../src/db.mjs'
import { createUser, hashPassword } from '../src/auth.mjs'
import { credit, wallet } from '../src/points.mjs'
import {
  acceptInvitation, createTeam, expireTeams, grantMonthly, inviteMember, listTeamMembers,
  setMemberLimit, teamOfUser, teamWallet,
} from '../src/teams.mjs'
import { nowSec } from '../src/util.mjs'
import { tempDbPath, testConfig } from './helpers.mjs'

async function user(db, name) {
  return createUser(db, { username: name, passwordHash: await hashPassword('secret-password') })
}

test('creating a team converts the owner personal batches into the shared pool', async () => {
  const db = openDb(tempDbPath(), testConfig())
  const owner = await user(db, 'owner')
  const now = nowSec()
  credit(db, { userId: owner.id, points: 100, kind: 'topup', expiresAt: now + 3600 })
  credit(db, { userId: owner.id, points: 50, kind: 'topup', expiresAt: now + 7200 })
  const team = createTeam(db, { ownerUserId: owner.id, name: 'Team A', expiresAt: now + 86400 })
  assert.equal(team.owner_user_id, owner.id)
  assert.equal(wallet(db, owner.id).balance, 0)
  assert.equal(teamWallet(db, team.id).balance, 150)
  const batches = db.prepare('SELECT remaining, expires_at FROM team_point_batches WHERE team_id = ? ORDER BY id').all(team.id)
  assert.deepEqual(batches.map(row => Number(row.remaining)), [100, 50])
  assert.equal(teamOfUser(db, owner.id).member_role, 'owner')
  db.close()
})

test('email invitation accepts, sets 1000 default limit and converts invitee points', async () => {
  const db = openDb(tempDbPath(), testConfig())
  const owner = await user(db, 'owner2')
  const invitee = await user(db, 'member2')
  const now = nowSec()
  const team = createTeam(db, { ownerUserId: owner.id, name: 'Team B', expiresAt: now + 86400 })
  credit(db, { userId: invitee.id, points: 30, kind: 'topup', expiresAt: now + 3600 })
  const invitation = inviteMember(db, {
    teamId: team.id, inviterUserId: owner.id, email: 'member@example.com',
    tokenHash: 'hash-1', expiresAt: now + 3600,
  })
  assert.equal(invitation.status, 'pending')
  const accepted = acceptInvitation(db, { tokenHash: 'hash-1', userId: invitee.id })
  assert.equal(accepted.member.monthly_limit_points, 1000)
  assert.equal(wallet(db, invitee.id).balance, 0)
  assert.equal(teamWallet(db, team.id).balance, 30)
  assert.equal(listTeamMembers(db, team.id).length, 2)
  assert.equal(setMemberLimit(db, { teamId: team.id, ownerUserId: owner.id, userId: invitee.id, limitPoints: 500 }).monthly_limit_points, 500)
  db.close()
})

test('monthly grant is idempotent and expiry freezes the team', async () => {
  const db = openDb(tempDbPath(), testConfig())
  const owner = await user(db, 'owner3')
  const now = nowSec()
  const team = createTeam(db, { ownerUserId: owner.id, name: 'Team C', expiresAt: now + 86400 })
  const first = grantMonthly(db, { teamId: team.id, period: '2026-11', points: 1000 })
  assert.equal(first.granted, true)
  assert.equal(teamWallet(db, team.id).balance, 1000)
  const second = grantMonthly(db, { teamId: team.id, period: '2026-11', points: 1000 })
  assert.equal(second.duplicate, true)
  assert.equal(teamWallet(db, team.id).balance, 1000)
  assert.equal(expireTeams(db, now + 86401), 1)
  assert.equal(db.prepare('SELECT status FROM teams WHERE id = ?').get(team.id).status, 'expired')
  assert.equal(teamWallet(db, team.id).balance, 1000)
  db.close()
})
