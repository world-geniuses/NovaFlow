import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openDb } from '../src/db.mjs'
import {
  AuthError, authenticate, createUser, hashPassword, login, logout, refresh,
} from '../src/auth.mjs'
import { tempDbPath, testConfig } from './helpers.mjs'

test('login, rotate refresh, authenticate and revoke', async () => {
  const config = testConfig()
  const db = openDb(tempDbPath(), config)
  const passwordHash = await hashPassword('secret-password')
  const user = createUser(db, { username: 'alice', displayName: 'Alice', passwordHash })
  const grant = await login(db, {
    login: 'alice', password: 'secret-password', ip: '127.0.0.1', userAgent: 'test', config,
  })
  assert.equal(grant.user.id, user.id)
  assert.match(grant.refreshToken, /^[0-9a-f-]{36}\.[A-Za-z0-9_-]{32,}$/u)
  assert.ok(grant.accessExpiresAt > Math.floor(Date.now() / 1000))

  const rotated = refresh(db, {
    refreshToken: grant.refreshToken, ip: '127.0.0.1', userAgent: 'test', config,
  })
  assert.equal(rotated.user.id, user.id)
  assert.notEqual(rotated.refreshToken, grant.refreshToken)
  assert.equal(rotated.sid, grant.sid)

  const auth = authenticate(db, rotated.accessToken)
  assert.equal(auth.user.id, user.id)
  assert.equal(auth.user.username, 'alice')

  assert.equal(logout(db, rotated.refreshToken), true)
  assert.throws(() => authenticate(db, rotated.accessToken), AuthError)
  db.close()
})

test('rejects a wrong password and an unknown login', async () => {
  const config = testConfig()
  const db = openDb(tempDbPath(), config)
  const passwordHash = await hashPassword('secret-password')
  createUser(db, { username: 'bob', passwordHash })
  await assert.rejects(
    login(db, { login: 'bob', password: 'wrong', ip: '127.0.0.1', userAgent: 'test', config }),
    (error) => error instanceof AuthError && error.code === 'invalid_credentials',
  )
  await assert.rejects(
    login(db, { login: 'nobody', password: 'x', ip: '127.0.0.1', userAgent: 'test', config }),
    (error) => error instanceof AuthError && error.code === 'invalid_credentials',
  )
  db.close()
})

test('accepts a legacy bcrypt password and upgrades it to Argon2id', async () => {
  const config = testConfig()
  const db = openDb(tempDbPath(), config)
  // 旧 New API 的 bcrypt 哈希；迁移脚本原样复制，登录时按 bcrypt 校验并升级。
  const legacy = '$2a$04$KBCwKxOzLha2MUDgW0PjXeQPUcV7WD2vvReHtTjv54GaFKzYoX4y6'
  const user = createUser(db, { username: 'legacy', passwordHash: legacy })
  const first = await login(db, {
    login: 'legacy', password: 'secret-password', ip: '127.0.0.1', userAgent: 'test', config,
  })
  assert.equal(first.user.id, user.id)
  const stored = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(user.id).password_hash
  assert.match(stored, /^\$argon2id\$/u)
  const second = await login(db, {
    login: 'legacy', password: 'secret-password', ip: '127.0.0.1', userAgent: 'test', config,
  })
  assert.equal(second.user.id, user.id)
  await assert.rejects(
    login(db, { login: 'legacy', password: 'wrong', ip: '127.0.0.1', userAgent: 'test', config }),
    (error) => error instanceof AuthError && error.code === 'invalid_credentials',
  )
  db.close()
})

test('accepts a previous refresh token inside the grace window', async () => {
  const config = testConfig()
  const db = openDb(tempDbPath(), config)
  const passwordHash = await hashPassword('secret-password')
  createUser(db, { username: 'carol', passwordHash })
  const first = await login(db, {
    login: 'carol', password: 'secret-password', ip: '127.0.0.1', userAgent: 'test', config,
  })
  const second = refresh(db, { refreshToken: first.refreshToken, ip: '127.0.0.1', userAgent: 'test', config })
  const third = refresh(db, { refreshToken: first.refreshToken, ip: '127.0.0.1', userAgent: 'test', config })
  assert.equal(third.user.id, first.user.id)
  assert.notEqual(third.refreshToken, second.refreshToken)
  db.close()
})
