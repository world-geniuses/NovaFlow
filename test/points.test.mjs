import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openDb } from '../src/db.mjs'
import { createUser, hashPassword } from '../src/auth.mjs'
import {
  InsufficientPointsError, credit, estimateHold, hold, ledger, pointsForUsage, release, settle, wallet,
} from '../src/points.mjs'
import { tempDbPath, testConfig } from './helpers.mjs'

async function userWithWallet(db) {
  const hash = await hashPassword('secret-password')
  return createUser(db, { username: `u${Math.random().toString(16).slice(2)}`, passwordHash: hash })
}

test('credit, hold, settle and ledger', async () => {
  const db = openDb(tempDbPath(), testConfig())
  const user = await userWithWallet(db)
  credit(db, { userId: user.id, points: 100, kind: 'topup' })
  assert.equal(wallet(db, user.id).balance, 100)
  const held = hold(db, { userId: user.id, points: 30, requestId: 'req-1', model: 'm' })
  assert.equal(wallet(db, user.id).held, 30)
  assert.equal(wallet(db, user.id).available, 70)
  const settled = settle(db, {
    userId: user.id, usageId: held.usageId, points: 10, promptTokens: 10, completionTokens: 5,
  })
  assert.equal(settled.points, 10)
  assert.equal(wallet(db, user.id).balance, 90)
  assert.equal(wallet(db, user.id).held, 0)
  assert.equal(ledger(db, user.id).length, 2)
  db.close()
})

test('rejects a hold above the available balance and releases cleanly', async () => {
  const db = openDb(tempDbPath(), testConfig())
  const user = await userWithWallet(db)
  credit(db, { userId: user.id, points: 10, kind: 'topup' })
  assert.throws(
    () => hold(db, { userId: user.id, points: 11, requestId: 'req-2', model: 'm' }),
    InsufficientPointsError,
  )
  const held = hold(db, { userId: user.id, points: 5, requestId: 'req-3', model: 'm' })
  assert.equal(wallet(db, user.id).available, 5)
  assert.equal(release(db, { userId: user.id, usageId: held.usageId }).released, true)
  assert.equal(wallet(db, user.id).balance, 10)
  assert.equal(wallet(db, user.id).held, 0)
  db.close()
})

test('credit is idempotent by key', async () => {
  const db = openDb(tempDbPath(), testConfig())
  const user = await userWithWallet(db)
  credit(db, { userId: user.id, points: 50, kind: 'topup', idempotencyKey: 'same' })
  const second = credit(db, { userId: user.id, points: 50, kind: 'topup', idempotencyKey: 'same' })
  assert.equal(second.duplicate, true)
  assert.equal(wallet(db, user.id).balance, 50)
  db.close()
})

test('computes points from token usage and a hold estimate', () => {
  const price = { input_points_per_million: 192, output_points_per_million: 768, cache_read_points_per_million: 0, cache_write_points_per_million: 0 }
  assert.equal(pointsForUsage(price, { promptTokens: 10, completionTokens: 5 }), 1)
  assert.equal(pointsForUsage(price, { promptTokens: 1_000_000, completionTokens: 0 }), 192)
  assert.equal(estimateHold(price, 1, 100), 1)
  assert.equal(estimateHold(price, 1_000_000, 1_000_000), 960)
})
