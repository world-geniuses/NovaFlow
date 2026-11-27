import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const DEFAULT_PACKAGES = [
  { id: 'p399', name: '1500 积分 / 30 天', money: '39.90', points: 1500, days: 30 },
  { id: 'p899', name: '3600 积分 / 30 天', money: '89.90', points: 3600, days: 30 },
  { id: 'p1799', name: '7500 积分 / 30 天', money: '179.90', points: 7500, days: 30 },
  { id: 'p3399', name: '15000 积分 / 60 天', money: '339.90', points: 15000, days: 60 },
  { id: 'p15999', name: '75000 积分 / 90 天', money: '1599.90', points: 75000, days: 90 },
]

function positiveInt(value, fallback) {
  const n = Number(value)
  return Number.isInteger(n) && n > 0 ? n : fallback
}

function parsePackages(raw) {
  if (!raw || !String(raw).trim()) return DEFAULT_PACKAGES.map(item => ({ ...item }))
  let parsed
  try {
    parsed = JSON.parse(String(raw))
  } catch (error) {
    throw new Error(`POINT_PACKAGES is not valid JSON: ${error.message}`)
  }
  if (!Array.isArray(parsed) || parsed.length === 0) throw new Error('POINT_PACKAGES must be a non-empty array')
  const seen = new Set()
  return parsed.map((item, index) => {
    const id = String(item?.id || '').trim()
    const name = String(item?.name || '').trim()
    const money = String(item?.money || '').trim()
    const points = Number(item?.points)
    const days = Number(item?.days)
    if (!/^[A-Za-z0-9_-]{1,32}$/u.test(id)) throw new Error(`POINT_PACKAGES[${index}].id is invalid`)
    if (seen.has(id)) throw new Error(`POINT_PACKAGES[${index}].id is duplicated`)
    seen.add(id)
    if (!name || name.length > 80) throw new Error(`POINT_PACKAGES[${index}].name is invalid`)
    if (!/^\d{1,9}(?:\.\d{1,2})?$/u.test(money)) throw new Error(`POINT_PACKAGES[${index}].money is invalid`)
    if (!Number.isSafeInteger(points) || points <= 0) throw new Error(`POINT_PACKAGES[${index}].points is invalid`)
    if (!Number.isSafeInteger(days) || days <= 0) throw new Error(`POINT_PACKAGES[${index}].days is invalid`)
    return { id, name, money: Number(money).toFixed(2), points, days }
  })
}

function parseIpAllow(raw) {
  return String(raw || '').split(',').map(item => item.trim()).filter(Boolean)
}

function readEnvFile(filename) {
  try {
    const out = {}
    for (const line of fs.readFileSync(filename, 'utf8').split('\n')) {
      const text = line.trim()
      if (!text || text.startsWith('#') || !text.includes('=')) continue
      const index = text.indexOf('=')
      out[text.slice(0, index).trim()] = text.slice(index + 1).trim()
    }
    return out
  } catch {
    return {}
  }
}

export function loadConfig(env = process.env) {
  const smtpFile = env.SMTP_ENV_FILE || path.join(os.homedir(), '.config', 'novaflow', 'smtp.env')
  const smtpEnv = { ...readEnvFile(smtpFile), ...env }
  const root = path.resolve(env.DATA_ROOT || path.join(process.cwd(), 'data'))
  const publicBaseUrl = String(env.PUBLIC_BASE_URL || 'https://account.lanjiaotrade.com').replace(/\/+$/u, '')
  return {
    port: Number(env.PORT || 8790),
    host: env.HOST || '127.0.0.1',
    dataRoot: root,
    dbPath: path.resolve(env.DB_PATH || path.join(root, 'account.db')),
    publicBaseUrl,
    relayBaseUrl: String(env.NOWAPI_BASE_URL || env.NEWAPI_BASE_URL || 'https://api.lanjiaotrade.com').replace(/\/+$/u, ''),
    relayServiceToken: String(env.NOWAPI_SERVICE_TOKEN || env.NEWAPI_SERVICE_TOKEN || '').trim(),
    zpay: {
      pid: String(env.ZPAY_PID || '').trim(),
      key: String(env.ZPAY_KEY || '').trim(),
      gateway: String(env.ZPAY_GATEWAY || 'https://zpayz.cn').replace(/\/+$/u, ''),
    },
    adminKey: String(env.ADMIN_KEY || '').trim(),
    adminIpAllow: parseIpAllow(env.ADMIN_IP_ALLOW),
    internalApiToken: String(env.INTERNAL_API_TOKEN || '').trim(),
    pointsPerCny: Number(env.POINTS_PER_CNY) > 0 ? Number(env.POINTS_PER_CNY) : 1500 / 39.9,
    usdExchangeRate: Number(env.USD_EXCHANGE_RATE) > 0 ? Number(env.USD_EXCHANGE_RATE) : 7.3,
    collectorBonusPoints: positiveInt(env.COLLECTOR_BONUS_POINTS, 1500),
    collectorBonusDays: positiveInt(env.COLLECTOR_BONUS_DAYS, 30),
    smtp: {
      host: String(smtpEnv.SMTP_HOST || '').trim(),
      port: positiveInt(smtpEnv.SMTP_PORT, 465),
      secure: String(smtpEnv.SMTP_SECURE || 'true') !== 'false',
      user: String(smtpEnv.SMTP_USER || '').trim(),
      pass: String(smtpEnv.SMTP_PASS || ''),
      from: String(smtpEnv.SMTP_FROM || smtpEnv.SMTP_USER || '').trim(),
    },
    sessionTtlMs: positiveInt(env.SESSION_TTL_MS, 30 * 24 * 60 * 60 * 1000),
    accessTtlMs: positiveInt(env.ACCESS_TTL_MS, 60 * 60 * 1000),
    refreshGraceMs: positiveInt(env.REFRESH_GRACE_MS, 60 * 1000),
    loginRatePerMin: positiveInt(env.LOGIN_RATE_PER_MIN, 10),
    payRatePerMin: positiveInt(env.PAY_RATE_PER_MIN, 20),
    packages: parsePackages(env.POINT_PACKAGES),
    logLevel: env.LOG_LEVEL || 'info',
  }
}
