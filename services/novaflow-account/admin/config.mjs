export function loadAdminConfig(env = process.env) {
  const publicBaseUrl = String(env.ADMIN_PUBLIC_BASE || 'https://admin.lanjiaotrade.com').replace(/\/+$/u, '')
  return {
    port: Number(env.ADMIN_PORT || 8791),
    host: env.ADMIN_HOST || '127.0.0.1',
    publicBaseUrl,
    accountBase: String(env.ACCOUNT_BASE || 'http://127.0.0.1:8790').replace(/\/+$/u, ''),
    accountAdminKey: String(env.ACCOUNT_ADMIN_KEY || '').trim(),
    accountInternalToken: String(env.ACCOUNT_INTERNAL_TOKEN || '').trim(),
    collectBase: String(env.COLLECT_BASE || 'http://127.0.0.1:8788').replace(/\/+$/u, ''),
    collectAdminKey: String(env.COLLECT_ADMIN_KEY || '').trim(),
    fleetBase: String(env.FLEET_BASE || 'http://127.0.0.1:3400').replace(/\/+$/u, ''),
    fleetAdminToken: String(env.FLEET_ADMIN_TOKEN || '').trim(),
    sessionSecret: String(env.ADMIN_SESSION_SECRET || '').trim(),
    sessionTtlMs: Number(env.ADMIN_SESSION_TTL_MS || 12 * 60 * 60 * 1000),
    ipAllow: String(env.ADMIN_IP_ALLOW || '').split(',').map(item => item.trim()).filter(Boolean),
  }
}
