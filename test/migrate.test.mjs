import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { openDb } from '../src/db.mjs'
import { migrateUsers } from '../src/migrate.mjs'
import { tempDbPath, testConfig } from './helpers.mjs'

function sourceDb() {
  const db = new DatabaseSync(':memory:')
  db.exec(`CREATE TABLE users (
    id INTEGER PRIMARY KEY, username TEXT, display_name TEXT, email TEXT, password TEXT,
    role INTEGER, status INTEGER, created_at INTEGER, last_login_at INTEGER)`)
  const insert = db.prepare('INSERT INTO users VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
  insert.run(1, 'alice', 'Alice', 'alice@example.com', '$2a$04$KBCwKxOzLha2MUDgW0PjXeQPUcV7WD2vvReHtTjv54GaFKzYoX4y6', 100, 1, 100, 200)
  insert.run(2, 'bob', '', '', '$argon2id$v=19$m=19456,t=2,p=1$ghi$jkl', 1, 2, 101, 0)
  return db
}

test('migrates users with their legacy ids and zero wallets', () => {
  const source = sourceDb()
  const target = openDb(tempDbPath(), testConfig())
  const summary = migrateUsers(source, target)
  assert.equal(summary.total, 2)
  assert.equal(summary.imported, 2)
  const users = target.prepare('SELECT id, username, display_name, email, role, status FROM users ORDER BY id').all()
    .map(row => ({ ...row }))
  assert.deepEqual(users, [
    { id: 1, username: 'alice', display_name: 'Alice', email: 'alice@example.com', role: 'root', status: 1 },
    { id: 2, username: 'bob', display_name: 'bob', email: null, role: 'user', status: 2 },
  ])
  const wallets = target.prepare('SELECT user_id, balance FROM wallets ORDER BY user_id').all()
    .map(row => ({ ...row }))
  assert.deepEqual(wallets, [{ user_id: 1, balance: 0 }, { user_id: 2, balance: 0 }])
  const second = migrateUsers(source, target)
  assert.equal(second.updated, 2)
  source.close()
  target.close()
})

test('dry run does not write', () => {
  const source = sourceDb()
  const target = openDb(tempDbPath(), testConfig())
  const summary = migrateUsers(source, target, { dryRun: true })
  assert.equal(summary.imported, 2)
  assert.equal(target.prepare('SELECT count(*) AS n FROM users').get().n, 0)
  source.close()
  target.close()
})
