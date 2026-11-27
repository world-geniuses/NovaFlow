import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openDb } from '../src/db.mjs'
import { createUser, hashPassword } from '../src/auth.mjs'
import { credit, expirePoints, hold, settle, wallet } from '../src/points.mjs'
import { nowSec } from '../src/util.mjs'
import { tempDbPath, testConfig } from './helpers.mjs'

test('expires only unused points from expired batches', async () => {
  const db = openDb(tempDbPath(), testConfig())
  const user = createUser(db, { username: 'expiry-user', passwordHash: await hashPassword('secret-password') })
  const now = nowSec()
  credit(db, { userId: user.id, points: 100, kind: 'topup', expiresAt: now - 1 })
  credit(db, { userId: user.id, points: 50, kind: 'topup', expiresAt: now + 3600 })
  assert.equal(wallet(db, user.id).balance, 150)
  assert.equal(expirePoints(db, now), 100)
  assert.equal(wallet(db, user.id).balance, 50)
  assert.equal(expirePoints(db, now), 0)
  db.close()
})

test('settlement consumes the earliest expiring batch first', async () => {
  const db = openDb(tempDbPath(), testConfig())
  const user = createUser(db, { username: 'batch-user', passwordHash: await hashPassword('secret-password') })
  const now = nowSec()
  credit(db, { userId: user.id, points: 100, kind: 'topup', expiresAt: now + 60 })
  credit(db, { userId: user.id, points: 50, kind: 'topup', expiresAt: now + 120 })
  const held = hold(db, { userId: user.id, points: 60, requestId: 'batch-request', model: 'm' })
  settle(db, { userId: user.id, usageId: held.usageId, points: 60 })
  const batches = db.prepare('SELECT remaining FROM point_batches WHERE user_id = ? ORDER BY id').all(user.id)
  assert.deepEqual(batches.map(row => Number(row.remaining)), [40, 50])
  assert.equal(wallet(db, user.id).balance, 90)
  db.close()
})
