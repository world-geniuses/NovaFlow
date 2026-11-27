import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openDb } from '../src/db.mjs'
import { createUser, hashPassword } from '../src/auth.mjs'
import { credit, wallet } from '../src/points.mjs'
import { createDeviceToken } from '../src/device-tokens.mjs'
import { authorize, introspect, modelsFor, releaseHold, settleHold } from '../src/internal.mjs'
import { pointsFor } from '../src/pricing.mjs'
import { tempDbPath, testConfig } from './helpers.mjs'

async function setup() {
  const config = testConfig({ dbPath: tempDbPath() })
  const db = openDb(config.dbPath, config)
  const hash = await hashPassword('secret-password')
  const user = createUser(db, { username: 'internal-user', passwordHash: hash })
  credit(db, { userId: user.id, points: 1000, kind: 'topup' })
  return { config, db, user }
}

test('expression pricing follows peak and offpeak tiers', () => {
  const expr = '(weekday("Asia/Shanghai") >= 1 && weekday("Asia/Shanghai") <= 5 && ((hour("Asia/Shanghai") >= 9 && hour("Asia/Shanghai") < 12) || (hour("Asia/Shanghai") >= 14 && hour("Asia/Shanghai") < 18))) ? tier("peak", (p * 1.92 + c * 7.68 + cr * 0.0384) / 7.3) : tier("offpeak", (p * 0.96 + c * 3.84 + cr * 0.0192) / 7.3)'
  const usage = { p: 1_000_000, cr: 0, c: 0, cc: 0, img: 0, img_cr: 0, len: 1_000_000 }
  const peak = pointsFor({ expr, usage, pointsPerUsd: 700, now: new Date('2026-11-26T02:00:00Z') })
  const offpeak = pointsFor({ expr, usage, pointsPerUsd: 700, now: new Date('2026-11-26T05:00:00Z') })
  assert.equal(peak.tier, 'peak')
  assert.equal(offpeak.tier, 'offpeak')
  assert.ok(peak.points > offpeak.points)
  assert.equal(peak.points, 185)
  assert.equal(offpeak.points, 93)
})

test('authorize, settle and release use the points wallet', async () => {
  const { config, db, user } = await setup()
  const device = createDeviceToken(db, {
    dataRoot: config.dataRoot, userId: user.id, name: 'device',
    modelLimits: ['DeepSeek V4.1 Flash 1017 Eco'], modelLimitsEnabled: true,
  })
  const introspected = introspect(db, device.token)
  assert.equal(introspected.user_id, user.id)
  assert.equal(introspected.device_token_id, device.id)
  assert.equal(introspected.team, null)
  assert.equal(typeof introspected.email, 'string')

  const models = modelsFor(db, { userId: user.id, deviceTokenId: device.id })
  assert.deepEqual(models.map(item => item.model), ['DeepSeek V4.1 Flash 1017 Eco'])

  const auth = authorize(db, {
    userId: user.id, model: 'DeepSeek V4.1 Flash 1017 Eco',
    promptTokens: 10, maxTokens: 100, deviceTokenId: device.id,
  })
  assert.ok(auth.hold_id > 0)
  assert.ok(auth.hold_points >= 1)
  assert.equal(wallet(db, user.id).held, auth.hold_points)

  const settled = settleHold(db, {
    holdId: auth.hold_id,
    usage: { promptTokens: 10, completionTokens: 5 },
  })
  assert.ok(settled.points >= 1)
  assert.equal(wallet(db, user.id).held, 0)
  assert.ok(wallet(db, user.id).balance < 1000)

  const second = authorize(db, {
    userId: user.id, model: 'DeepSeek V4.1 Flash 1017 Eco',
    promptTokens: 10, maxTokens: 100, deviceTokenId: device.id,
  })
  assert.equal(releaseHold(db, { holdId: second.hold_id }).released, true)
  assert.equal(wallet(db, user.id).held, 0)
  db.close()
})

test('authorize rejects a model outside the device limits', async () => {
  const { config, db, user } = await setup()
  const device = createDeviceToken(db, {
    dataRoot: config.dataRoot, userId: user.id, name: 'device',
    modelLimits: ['DeepSeek V4.1 Flash 1017 Eco'], modelLimitsEnabled: true,
  })
  assert.throws(
    () => authorize(db, {
      userId: user.id, model: 'Kimi K3.1 Pro', promptTokens: 10, maxTokens: 100, deviceTokenId: device.id,
    }),
    (error) => error.code === 'model_forbidden',
  )
  db.close()
})
