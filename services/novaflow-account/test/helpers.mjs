import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export function tempDbPath() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'novaflow-account-'))
  return path.join(root, 'account.db')
}

export function testConfig(overrides = {}) {
  return {
    port: 0,
    host: '127.0.0.1',
    dataRoot: path.dirname(overrides.dbPath || tempDbPath()),
    dbPath: tempDbPath(),
    publicBaseUrl: 'http://127.0.0.1',
    relayBaseUrl: 'http://127.0.0.1:1',
    relayServiceToken: 'test-upstream',
    zpay: { pid: '1001', key: 'test-key', gateway: 'https://zpayz.cn' },
    adminKey: 'test-admin',
    adminIpAllow: [],
    internalApiToken: 'test-internal',
    pointsPerCny: 100,
    sessionTtlMs: 30 * 24 * 60 * 60 * 1000,
    accessTtlMs: 60 * 60 * 1000,
    refreshGraceMs: 60 * 1000,
    loginRatePerMin: 100,
    payRatePerMin: 100,
    packages: [
      { id: 'p399', name: '1500 积分 / 30 天', money: '39.90', points: 1500, days: 30 },
      { id: 'p899', name: '3600 积分 / 30 天', money: '89.90', points: 3600, days: 30 },
    ],
    logLevel: 'error',
    ...overrides,
  }
}
