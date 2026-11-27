import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openDb } from '../src/db.mjs'
import { createUser, hashPassword } from '../src/auth.mjs'
import {
  createDeviceToken, deviceTokenAllows, deviceTokenKey, findDeviceToken, listDeviceTokens, revokeDeviceToken,
} from '../src/device-tokens.mjs'
import { tempDbPath, testConfig } from './helpers.mjs'

test('creates, resolves, reads and revokes a device token', async () => {
  const config = testConfig({ dbPath: tempDbPath() })
  const db = openDb(config.dbPath, config)
  const hash = await hashPassword('secret-password')
  const user = createUser(db, { username: 'device-user', passwordHash: hash })
  const created = createDeviceToken(db, {
    dataRoot: config.dataRoot, userId: user.id, name: 'dsh-device',
    modelLimits: ['DeepSeek V4.1 Flash 1017 Eco'], modelLimitsEnabled: true,
  })
  assert.match(created.token, /^nf_dt_[A-Za-z0-9_-]{32,}$/u)
  assert.equal(created.model_limits_enabled, true)
  assert.equal(deviceTokenAllows(created, 'DeepSeek V4.1 Flash 1017 Eco'), true)
  assert.equal(deviceTokenAllows(created, 'Kimi K3.1 Pro'), false)

  const listed = listDeviceTokens(db, user.id)
  assert.equal(listed.length, 1)
  assert.equal(listed[0].token_hint, created.token.slice(0, 16))

  const resolved = findDeviceToken(db, created.token)
  assert.equal(resolved.user.id, user.id)
  assert.equal(resolved.token.id, created.id)
  assert.equal(deviceTokenKey(db, { dataRoot: config.dataRoot, id: created.id }), created.token)

  assert.equal(revokeDeviceToken(db, created.id), true)
  assert.equal(findDeviceToken(db, created.token), null)
  db.close()
})
