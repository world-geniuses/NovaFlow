import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openDb, withTransaction } from './db.mjs'
import { nowSec } from './util.mjs'

function roleOf(value) {
  const role = Number(value)
  if (role === 100) return 'root'
  if (role === 10) return 'admin'
  return 'user'
}

function cleanEmail(value) {
  const email = String(value || '').trim().toLowerCase()
  return email === '' ? null : email
}

export function migrateUsers(sourceDb, targetDb, { dryRun = false } = {}) {
  const rows = sourceDb.prepare(`SELECT id, username, display_name, email, password, role, status,
    created_at, last_login_at FROM users ORDER BY id`).all()
  const now = nowSec()
  const summary = { total: rows.length, imported: 0, updated: 0, skipped: 0, ids: [] }
  if (dryRun) {
    for (const row of rows) {
      summary.ids.push(Number(row.id))
      summary.imported += 1
    }
    return summary
  }
  withTransaction(targetDb, () => {
    const insert = targetDb.prepare(`INSERT INTO users
      (id, username, display_name, email, password_hash, role, status, legacy_newapi_id, created_at, last_login_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        username = excluded.username,
        display_name = excluded.display_name,
        email = excluded.email,
        password_hash = excluded.password_hash,
        role = excluded.role,
        status = excluded.status,
        legacy_newapi_id = excluded.legacy_newapi_id,
        created_at = excluded.created_at,
        last_login_at = excluded.last_login_at`)
    const wallet = targetDb.prepare('INSERT OR IGNORE INTO wallets (user_id, balance, held, updated_at) VALUES (?, 0, 0, ?)')
    for (const row of rows) {
      const id = Number(row.id)
      const username = String(row.username || '').trim()
      if (!Number.isSafeInteger(id) || id < 1 || username === '') {
        summary.skipped += 1
        continue
      }
      const exists = targetDb.prepare('SELECT id FROM users WHERE id = ?').get(id)
      // 旧 New API 的 bcrypt 哈希原样保留；首次登录时 auth.verifyPassword 兼容校验并升级为 Argon2id。
      insert.run(
        id,
        username,
        String(row.display_name || '').trim() || username,
        cleanEmail(row.email),
        String(row.password || ''),
        roleOf(row.role),
        Number(row.status) === 2 ? 2 : 1,
        id,
        Number(row.created_at) || now,
        Number(row.last_login_at) || null,
      )
      wallet.run(id, now)
      summary.ids.push(id)
      if (exists === undefined) summary.imported += 1
      else summary.updated += 1
    }
  })
  return summary
}

function parseArgs(argv) {
  const out = { source: '', target: path.join(process.cwd(), 'data', 'account.db'), dryRun: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--source') out.source = argv[++i] || ''
    else if (arg === '--target') out.target = argv[++i] || ''
    else if (arg === '--dry-run') out.dryRun = true
    else if (arg === '--help' || arg === '-h') out.help = true
  }
  return out
}

const isMain = (() => {
  try {
    return Boolean(process.argv[1]) && /migrate\.mjs$/u.test(process.argv[1])
  } catch {
    return false
  }
})()

if (isMain) {
  const args = parseArgs(process.argv.slice(2))
  if (args.help || !args.source) {
    console.log('Usage: node src/migrate.mjs --source /path/to/one-api.db [--target ./data/account.db] [--dry-run]')
    process.exit(args.help ? 0 : 1)
  }
  if (!fs.existsSync(args.source)) {
    console.error(`source database not found: ${args.source}`)
    process.exit(1)
  }
  const source = new DatabaseSync(args.source, { readOnly: true })
  source.exec('PRAGMA query_only = ON;')
  const target = openDb(args.target)
  const summary = migrateUsers(source, target, { dryRun: args.dryRun })
  console.log(JSON.stringify(summary, null, 2))
  source.close()
  target.close()
}
