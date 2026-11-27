import crypto from 'node:crypto'
import http from 'node:http'
import { loadConfig } from './config.mjs'
import { audit, openDb, settingGet, settingSet } from './db.mjs'
import {
  AuthError, REFRESH_COOKIE, REFRESH_COOKIE_PATH, authenticate, authenticateAny, bearer, createUser,
  findUserByLogin, getUser, hashPassword, login, logout, refresh, revokeUserSessions, verifyPassword,
} from './auth.mjs'
import {
  createDeviceToken, deviceTokenKey, listDeviceTokens, revokeDeviceToken,
} from './device-tokens.mjs'
import {
  InternalError, authorize, internalAuth, introspect, modelsFor, releaseHold, settleHold,
} from './internal.mjs'
import { InsufficientPointsError, credit, debit, expirePoints, ledger, wallet } from './points.mjs'
import { ZPayError, createOrder, createTeamPlanOrder, createTeamTopupOrder, handleNotify, returnPage } from './zpay.mjs'
import {
  amountQuote, grantResponse, groups, models, payResponse, pricing, siteStatus, topUpInfo, topUpSelf, userSelf,
} from './compat.mjs'
import { handleChat } from './gateway.mjs'
import { createMailer } from './mailer.mjs'
import {
  acceptInvitation, expireTeamPoints, expireTeams, grantMonthlyForAll, inviteMember,
  listTeamMembers, setMemberLimit, teamOfUser, teamWallet,
} from './teams.mjs'
import {
  clientIp, htmlEscape, nowSec, parseCookies, randomToken, readForm, readJson, redirect, sendHtml,
  sendJson, sendText, serializeCookie, sha256,
} from './util.mjs'

function constantTimeEqual(left, right) {
  const a = Buffer.from(String(left || ''))
  const b = Buffer.from(String(right || ''))
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}

function rateLimiter(perMinute) {
  const hits = new Map()
  return (ip) => {
    const now = Date.now()
    const key = ip || 'unknown'
    const recent = (hits.get(key) || []).filter(at => now - at < 60_000)
    if (recent.length >= perMinute) {
      hits.set(key, recent)
      return false
    }
    recent.push(now)
    hits.set(key, recent)
    if (hits.size > 5000) {
      for (const [candidate, times] of hits) {
        if (!times.some(at => now - at < 60_000)) hits.delete(candidate)
      }
    }
    return true
  }
}

function setRefreshCookie(res, token, config) {
  res.setHeader('set-cookie', serializeCookie(REFRESH_COOKIE, token, {
    maxAge: Math.floor(config.sessionTtlMs / 1000),
    path: REFRESH_COOKIE_PATH,
    httpOnly: true,
    secure: config.publicBaseUrl.startsWith('https:'),
    sameSite: 'Lax',
  }))
}

function clearRefreshCookie(res, config) {
  res.setHeader('set-cookie', serializeCookie(REFRESH_COOKIE, '', {
    maxAge: 0,
    path: REFRESH_COOKIE_PATH,
    httpOnly: true,
    secure: config.publicBaseUrl.startsWith('https:'),
    sameSite: 'Lax',
  }))
}

function loginPage({ done = false, error = '', next = '' } = {}) {
  if (done) {
    return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>登录成功 · NovaFlow</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f6f6f7;color:#111;
font:15px/1.7 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
main{max-width:460px;padding:32px;border:1px solid #e5e5e5;border-radius:16px;background:#fff;text-align:center}
h1{font-size:22px;margin:0 0 12px}p{margin:0;color:#555}</style></head>
<body><main><h1>登录成功</h1><p>可以关闭此窗口，回到 NovaFlow 继续使用。</p></main></body></html>`
  }
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>登录 NovaFlow</title>
<style>
:root{--fg:#111;--muted:#6b7280;--line:#e5e5e5;--soft:#f7f7f7}
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f6f6f7;color:var(--fg);
font:15px/1.7 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
main{width:100%;max-width:420px;padding:32px;border:1px solid var(--line);border-radius:16px;background:#fff}
h1{font-size:24px;margin:0 0 6px}p{margin:0 0 22px;color:var(--muted);font-size:14px}
label{display:block;margin:0 0 14px;font-size:14px}input{display:block;width:100%;margin-top:6px;padding:11px 12px;
border:1px solid var(--line);border-radius:10px;font:inherit;background:#fff}
button{width:100%;padding:11px 16px;border:1px solid #111;border-radius:10px;background:#111;color:#fff;
font:inherit;cursor:pointer}button:hover{background:#333}.error{margin:0 0 16px;padding:10px 12px;border-radius:10px;
background:#fef2f2;color:#991b1b;font-size:14px}.foot{margin:18px 0 0;color:var(--muted);font-size:12px}
</style></head><body><main><h1>登录 NovaFlow</h1><p>使用你的 NovaFlow 账号，模型按积分计费。</p>
${error ? `<div class="error">${htmlEscape(error)}</div>` : ''}
<form method="post" action="/sign-in">
<label>用户名或邮箱<input name="username" autocomplete="username" autocapitalize="none" required></label>
<label>密码<input name="password" type="password" autocomplete="current-password" required></label>
<input type="hidden" name="next" value="${htmlEscape(next)}">
<button type="submit">登录</button></form>
<p class="foot">登录即表示你同意 NovaFlow 的服务条款。</p></main></body></html>`
}

function teamAcceptPage(token) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>加入团队 · NovaFlow</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f6f7f0;color:#252a21;
font:14px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif}main{width:400px;padding:30px;background:#fff;
border:1px solid #dce1d0;border-radius:16px;text-align:center}h1{font-size:21px;margin:0 0 8px}p{color:#616b54;margin:0 0 20px}
button{width:100%;padding:11px;border:0;border-radius:10px;background:#34452a;color:#fff;font:inherit;cursor:pointer}
.error{color:#a94235;margin:12px 0 0;font-size:13px}</style></head><body><main><h1>加入 NovaFlow 团队</h1>
<p id="msg">接受邀请后，你的个人积分会转入团队积分池。</p><button id="accept">接受邀请</button><p id="error" class="error"></p></main>
<script>
const token = ${JSON.stringify(token)};
document.getElementById('accept').addEventListener('click', async () => {
  const error = document.getElementById('error'); error.textContent = '';
  if (!token) { error.textContent = '邀请链接缺少 token'; return }
  const res = await fetch('/api/team/accept', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token }) });
  if (res.status === 401) { location.href = '/sign-in?next=' + encodeURIComponent(location.pathname + location.search); return }
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.ok) { error.textContent = body.error || '接受邀请失败'; return }
  document.getElementById('msg').textContent = '已加入团队：' + (body.team?.name || '');
  document.getElementById('accept').style.display = 'none';
});
</script></body></html>`
}

function errorMessage(error) {
  if (error instanceof AuthError) return error.code
  if (error instanceof ZPayError) return error.code
  if (error instanceof InternalError) return error.code
  if (error instanceof InsufficientPointsError) return 'insufficient_points'
  if (error?.message === 'invalid json' || error?.message === 'body too large') return 'invalid_request'
  return 'internal_error'
}

function statusFor(error) {
  if (error instanceof AuthError || error instanceof ZPayError || error instanceof InternalError
    || error instanceof InsufficientPointsError) return error.status
  if (error?.message === 'invalid json') return 400
  if (error?.message === 'body too large') return 413
  return 500
}

export function createApp(config = loadConfig(), db = openDb(config.dbPath, config)) {
  const loginLimit = rateLimiter(config.loginRatePerMin)
  const payLimit = rateLimiter(config.payRatePerMin)
  const mailer = createMailer(config)

  function requireUser(req) {
    return authenticate(db, bearer(req)).user
  }

  function requireGatewayUser(req) {
    return authenticateAny(db, bearer(req)).user
  }

  function requireAdmin(req, ip) {
    if (config.internalApiToken && constantTimeEqual(req.headers['x-internal-token'], config.internalApiToken)) return
    if (!config.adminKey) throw new AuthError('admin_disabled', 404)
    if (config.adminIpAllow.length > 0 && !config.adminIpAllow.includes(ip)) throw new AuthError('forbidden', 403)
    if (!constantTimeEqual(req.headers['x-admin-key'], config.adminKey)) throw new AuthError('forbidden', 403)
  }

  async function handleAdmin(req, res, url, ip) {
    requireAdmin(req, ip)
    if (req.method === 'GET' && url.pathname === '/admin/api/users') {
      const q = String(url.searchParams.get('q') || '').trim()
      const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit')) || 500, 2000))
      const pattern = `%${q}%`
      const rows = db.prepare(`SELECT u.id, u.username, u.display_name, u.email, u.role, u.status,
          u.created_at, u.last_login_at, w.balance, w.held
        FROM users u LEFT JOIN wallets w ON w.user_id = u.id
        WHERE ? = '' OR u.username LIKE ? OR u.display_name LIKE ? OR u.email LIKE ?
        ORDER BY u.id LIMIT ?`).all(q, pattern, pattern, pattern, limit)
      return sendJson(res, 200, { users: rows })
    }
    if (req.method === 'POST' && url.pathname === '/admin/api/users') {
      const body = await readJson(req, 32 * 1024)
      const passwordHash = await hashPassword(String(body.password || ''))
      let user
      try {
        user = createUser(db, {
          username: body.username,
          displayName: body.display_name || '',
          email: body.email || null,
          passwordHash,
          role: body.role === 'admin' || body.role === 'root' ? body.role : 'user',
          status: Number(body.status) === 2 ? 2 : 1,
        })
      } catch (error) {
        if (/UNIQUE constraint failed/iu.test(String(error?.message))) {
          return sendJson(res, 409, { error: 'user_exists' })
        }
        throw error
      }
      audit(db, { actorUserId: null, action: 'admin.user.create', targetType: 'user', targetId: String(user.id), ip })
      return sendJson(res, 200, { user })
    }
    if (req.method === 'GET' && /^\/admin\/api\/users\/\d+$/u.test(url.pathname)) {
      const userId = Number(url.pathname.split('/').pop())
      const user = getUser(db, userId)
      if (user === null) return sendJson(res, 404, { error: 'user_not_found' })
      return sendJson(res, 200, { user })
    }
    if (req.method === 'GET' && url.pathname === '/admin/api/device-tokens') {
      const userId = Number(url.searchParams.get('user_id'))
      if (!Number.isSafeInteger(userId) || userId < 1) return sendJson(res, 400, { error: 'invalid_user' })
      return sendJson(res, 200, { tokens: listDeviceTokens(db, userId) })
    }
    if (req.method === 'POST' && url.pathname === '/admin/api/device-tokens') {
      const body = await readJson(req, 32 * 1024)
      const userId = Number(body.user_id)
      if (!Number.isSafeInteger(userId) || userId < 1) return sendJson(res, 400, { error: 'invalid_user' })
      if (getUser(db, userId) === null) return sendJson(res, 404, { error: 'user_not_found' })
      const token = createDeviceToken(db, {
        dataRoot: config.dataRoot,
        userId,
        name: body.name,
        modelLimits: body.model_limits,
        modelLimitsEnabled: body.model_limits_enabled === true,
      })
      audit(db, { actorUserId: null, action: 'admin.device_token.create', targetType: 'user', targetId: String(userId), detail: `token=${token.id}`, ip })
      return sendJson(res, 200, { token })
    }
    if (req.method === 'PATCH' && /^\/admin\/api\/device-tokens\/\d+$/u.test(url.pathname)) {
      const id = Number(url.pathname.split('/').pop())
      const body = await readJson(req, 32 * 1024)
      const row = db.prepare('SELECT * FROM device_tokens WHERE id = ?').get(id)
      if (row === undefined) return sendJson(res, 404, { error: 'token_not_found' })
      const limits = Array.isArray(body.model_limits)
        ? JSON.stringify(body.model_limits.filter(item => typeof item === 'string'))
        : row.model_limits
      const limitsEnabled = body.model_limits_enabled === undefined
        ? Number(row.model_limits_enabled) : (body.model_limits_enabled ? 1 : 0)
      const status = body.status === undefined ? Number(row.status) : (Number(body.status) === 1 ? 1 : 0)
      db.prepare(`UPDATE device_tokens SET model_limits = ?, model_limits_enabled = ?, status = ?,
        revoked_at = CASE WHEN ? = 0 AND revoked_at IS NULL THEN ? ELSE revoked_at END WHERE id = ?`).run(
        limits, limitsEnabled, status, status, nowSec(), id,
      )
      const updated = listDeviceTokens(db, Number(row.user_id)).find(item => item.id === id)
      return sendJson(res, 200, { token: updated })
    }
    if (req.method === 'POST' && /^\/admin\/api\/device-tokens\/\d+\/revoke$/u.test(url.pathname)) {
      const id = Number(url.pathname.split('/')[4])
      if (!Number.isSafeInteger(id) || id < 1) return sendJson(res, 400, { error: 'invalid_token' })
      const ok = revokeDeviceToken(db, id)
      audit(db, { actorUserId: null, action: 'admin.device_token.revoke', targetType: 'device_token', targetId: String(id), ip })
      return sendJson(res, ok ? 200 : 404, ok ? { ok: true } : { error: 'token_not_found' })
    }
    if (req.method === 'GET' && /^\/admin\/api\/device-tokens\/\d+\/key$/u.test(url.pathname)) {
      const id = Number(url.pathname.split('/')[4])
      const key = deviceTokenKey(db, { dataRoot: config.dataRoot, id })
      if (key === null) return sendJson(res, 404, { error: 'token_not_found' })
      return sendJson(res, 200, { key })
    }
    if (req.method === 'POST' && url.pathname === '/admin/api/password') {
      const body = await readJson(req, 32 * 1024)
      const userId = Number(body.user_id)
      const password = String(body.password || '')
      if (!Number.isSafeInteger(userId) || userId < 1 || password.length < 8) {
        return sendJson(res, 400, { error: 'invalid_request' })
      }
      const passwordHash = await hashPassword(password)
      db.prepare('UPDATE users SET password_hash = ?, auth_version = auth_version + 1 WHERE id = ?').run(passwordHash, userId)
      revokeUserSessions(db, userId, 'password_reset')
      audit(db, { actorUserId: null, action: 'admin.password', targetType: 'user', targetId: String(userId), ip })
      return sendJson(res, 200, { ok: true })
    }
    if (req.method === 'POST' && url.pathname === '/admin/api/status') {
      const body = await readJson(req, 16 * 1024)
      const userId = Number(body.user_id)
      const status = Number(body.status) === 2 ? 2 : 1
      if (!Number.isSafeInteger(userId) || userId < 1) return sendJson(res, 400, { error: 'invalid_user' })
      db.prepare('UPDATE users SET status = ? WHERE id = ?').run(status, userId)
      if (status !== 1) revokeUserSessions(db, userId, 'disabled')
      audit(db, { actorUserId: null, action: 'admin.status', targetType: 'user', targetId: String(userId), detail: `status=${status}`, ip })
      return sendJson(res, 200, { ok: true })
    }
    if (req.method === 'POST' && url.pathname === '/admin/api/points') {
      const body = await readJson(req, 32 * 1024)
      const userId = Number(body.user_id)
      const delta = Number(body.delta)
      if (!Number.isSafeInteger(userId) || userId < 1 || !Number.isSafeInteger(delta) || delta === 0) {
        return sendJson(res, 400, { error: 'invalid_request' })
      }
      const result = delta > 0
        ? credit(db, { userId, points: delta, kind: 'admin_credit', note: String(body.note || ''), idempotencyKey: body.idempotency_key || null })
        : debit(db, { userId, points: -delta, kind: 'admin_debit', note: String(body.note || ''), idempotencyKey: body.idempotency_key || null })
      audit(db, { actorUserId: null, action: 'admin.points', targetType: 'user', targetId: String(userId), detail: `delta=${delta}`, ip })
      return sendJson(res, 200, { ...result, wallet: wallet(db, userId) })
    }
    if (req.method === 'GET' && url.pathname === '/admin/api/orders') {
      const userId = Number(url.searchParams.get('user_id') || 0)
      const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit')) || 100, 1000))
      const rows = userId > 0
        ? db.prepare('SELECT * FROM orders WHERE user_id = ? ORDER BY id DESC LIMIT ?').all(userId, limit)
        : db.prepare('SELECT * FROM orders ORDER BY id DESC LIMIT ?').all(limit)
      return sendJson(res, 200, { orders: rows })
    }
    if (req.method === 'GET' && url.pathname === '/admin/api/usage') {
      const userId = Number(url.searchParams.get('user_id') || 0)
      const limit = Math.max(1, Math.min(Number(url.searchParams.get('limit')) || 100, 1000))
      const rows = userId > 0
        ? db.prepare('SELECT * FROM usage_records WHERE user_id = ? ORDER BY id DESC LIMIT ?').all(userId, limit)
        : db.prepare('SELECT * FROM usage_records ORDER BY id DESC LIMIT ?').all(limit)
      return sendJson(res, 200, { usage: rows })
    }
    if (req.method === 'GET' && url.pathname === '/admin/api/ledger') {
      const userId = Number(url.searchParams.get('user_id'))
      if (!Number.isSafeInteger(userId) || userId < 1) return sendJson(res, 400, { error: 'invalid_user' })
      return sendJson(res, 200, { ledger: ledger(db, userId, url.searchParams.get('limit') || 100) })
    }
    if (req.method === 'GET' && url.pathname === '/admin/api/settings') {
      const rows = db.prepare('SELECT key, value FROM settings ORDER BY key').all()
      return sendJson(res, 200, { settings: rows })
    }
    if (req.method === 'POST' && url.pathname === '/admin/api/settings') {
      const body = await readJson(req, 16 * 1024)
      const key = String(body.key || '').trim()
      if (!/^[a-z0-9_.-]{1,64}$/u.test(key)) return sendJson(res, 400, { error: 'invalid_key' })
      settingSet(db, key, String(body.value ?? ''))
      audit(db, { actorUserId: null, action: 'admin.setting', targetType: 'setting', targetId: key, ip })
      return sendJson(res, 200, { key, value: settingGet(db, key) })
    }
    if (req.method === 'POST' && url.pathname === '/admin/api/prices') {
      const body = await readJson(req, 32 * 1024)
      const model = String(body.model || '').trim()
      if (!model) return sendJson(res, 400, { error: 'invalid_model' })
      db.prepare(`INSERT INTO model_prices
        (model, input_points_per_million, output_points_per_million, cache_read_points_per_million,
         cache_write_points_per_million, enabled, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(model) DO UPDATE SET
          input_points_per_million = excluded.input_points_per_million,
          output_points_per_million = excluded.output_points_per_million,
          cache_read_points_per_million = excluded.cache_read_points_per_million,
          cache_write_points_per_million = excluded.cache_write_points_per_million,
          enabled = excluded.enabled,
          updated_at = excluded.updated_at`).run(
        model,
        Math.max(0, Number(body.input_points_per_million) || 0),
        Math.max(0, Number(body.output_points_per_million) || 0),
        Math.max(0, Number(body.cache_read_points_per_million) || 0),
        Math.max(0, Number(body.cache_write_points_per_million) || 0),
        body.enabled === false ? 0 : 1,
        nowSec(),
      )
      audit(db, { actorUserId: null, action: 'admin.price', targetType: 'model', targetId: model, ip })
      return sendJson(res, 200, { ok: true })
    }
    if (req.method === 'POST' && url.pathname === '/admin/api/revoke') {
      const body = await readJson(req, 16 * 1024)
      const userId = Number(body.user_id)
      if (!Number.isSafeInteger(userId) || userId < 1) return sendJson(res, 400, { error: 'invalid_user' })
      revokeUserSessions(db, userId)
      audit(db, { actorUserId: null, action: 'admin.revoke', targetType: 'user', targetId: String(userId), ip })
      return sendJson(res, 200, { ok: true })
    }
    return sendJson(res, 404, { error: 'not_found' })
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`)
    const ip = clientIp(req)
    const userAgent = String(req.headers['user-agent'] || '')
    try {
      if (req.method === 'GET' && url.pathname === '/health') {
        return sendJson(res, 200, { ok: true, service: 'novaflow-account', time: nowSec() })
      }
      if (req.method === 'GET' && url.pathname === '/api/status') {
        return sendJson(res, 200, siteStatus(config))
      }
      if (url.pathname.startsWith('/internal/')) {
        internalAuth(req, config)
        if (req.method === 'POST' && url.pathname === '/internal/introspect') {
          const body = await readJson(req, 16 * 1024)
          const result = introspect(db, String(body.token || ''))
          if (result === null) return sendJson(res, 401, { ok: false, error: 'invalid_token' })
          return sendJson(res, 200, { ok: true, ...result })
        }
        if (req.method === 'POST' && url.pathname === '/internal/authorize') {
          const body = await readJson(req, 32 * 1024)
          const result = authorize(db, {
            userId: Number(body.user_id),
            model: String(body.model || ''),
            promptTokens: Number(body.prompt_tokens) || 0,
            maxTokens: Number(body.max_tokens) || 1024,
            deviceTokenId: body.device_token_id === null || body.device_token_id === undefined ? null : Number(body.device_token_id),
          })
          return sendJson(res, 200, { ok: true, ...result })
        }
        if (req.method === 'POST' && url.pathname === '/internal/settle') {
          const body = await readJson(req, 32 * 1024)
          const result = settleHold(db, { holdId: Number(body.hold_id), usage: body.usage || {} })
          return sendJson(res, 200, { ok: true, ...result })
        }
        if (req.method === 'POST' && url.pathname === '/internal/release') {
          const body = await readJson(req, 16 * 1024)
          const result = releaseHold(db, { holdId: Number(body.hold_id) })
          return sendJson(res, 200, { ok: true, ...result })
        }
        if (req.method === 'POST' && url.pathname === '/internal/collector-bonus') {
          const body = await readJson(req, 16 * 1024)
          const userId = Number(body.user_id)
          const orderId = String(body.order_id || '').trim()
          if (!Number.isSafeInteger(userId) || userId < 1 || !orderId) {
            return sendJson(res, 400, { ok: false, error: 'invalid_request' })
          }
          const expiresAt = nowSec() + config.collectorBonusDays * 86400
          const result = credit(db, {
            userId,
            points: config.collectorBonusPoints,
            kind: 'collector_bonus',
            refType: 'collector_order',
            refId: orderId,
            note: '抖音采集年卡赠送积分',
            idempotencyKey: `collector:${orderId}`,
            expiresAt,
          })
          return sendJson(res, 200, { ok: true, points: config.collectorBonusPoints, expires_at: expiresAt, ...result })
        }
        if (req.method === 'GET' && url.pathname === '/internal/models') {
          const userId = Number(url.searchParams.get('user_id'))
          const deviceTokenId = Number(url.searchParams.get('device_token_id') || 0) || null
          if (!Number.isSafeInteger(userId) || userId < 1) return sendJson(res, 400, { ok: false, error: 'invalid_user' })
          return sendJson(res, 200, { ok: true, models: modelsFor(db, { userId, deviceTokenId }) })
        }
        if (req.method === 'POST' && url.pathname === '/internal/verify-login') {
          const body = await readJson(req, 16 * 1024)
          const user = findUserByLogin(db, String(body.username || ''))
          if (user === null || Number(user.status) !== 1 || !await verifyPassword(String(body.password || ''), user.password_hash)) {
            return sendJson(res, 401, { ok: false, error: 'invalid_credentials' })
          }
          return sendJson(res, 200, {
            ok: true,
            user: {
              id: user.id, username: user.username, display_name: user.display_name,
              email: user.email, role: user.role, status: user.status,
            },
          })
        }
        return sendJson(res, 404, { ok: false, error: 'not_found' })
      }
      if (url.pathname.startsWith('/admin/')) {
        return await handleAdmin(req, res, url, ip)
      }
      if (req.method === 'GET' && url.pathname === '/sign-in') {
        return sendHtml(res, 200, loginPage({
          done: url.searchParams.get('done') === '1',
          next: url.searchParams.get('next') || '',
        }))
      }
      if (req.method === 'POST' && url.pathname === '/sign-in') {
        if (!loginLimit(ip)) return sendHtml(res, 429, loginPage({ error: '请求过于频繁，请稍后再试' }))
        const form = await readForm(req, 16 * 1024)
        try {
          const grant = await login(db, {
            login: form.username, password: form.password, ip, userAgent, config,
          })
          setRefreshCookie(res, grant.refreshToken, config)
          const next = String(form.next || '')
          return redirect(res, next.startsWith('/') && !next.startsWith('//') ? next : '/sign-in?done=1')
        } catch (error) {
          if (error instanceof AuthError) return sendHtml(res, 401, loginPage({ error: '用户名或密码错误' }))
          throw error
        }
      }
      if (req.method === 'GET' && url.pathname === '/team/accept') {
        const token = String(url.searchParams.get('token') || '')
        return sendHtml(res, 200, teamAcceptPage(token))
      }
      if (req.method === 'POST' && url.pathname === '/api/user/auth/refresh') {
        const token = parseCookies(req.headers.cookie)[REFRESH_COOKIE]
        if (!token) return sendJson(res, 401, { success: false, message: 'Unauthorized' })
        const grant = refresh(db, { refreshToken: token, ip, userAgent, config })
        setRefreshCookie(res, grant.refreshToken, config)
        return sendJson(res, 200, grantResponse(db, grant))
      }
      if (req.method === 'POST' && url.pathname === '/api/user/auth/logout') {
        const token = parseCookies(req.headers.cookie)[REFRESH_COOKIE]
        if (token) logout(db, token)
        clearRefreshCookie(res, config)
        return sendJson(res, 200, { success: true })
      }

      if (req.method === 'POST' && url.pathname === '/api/team/plan') {
        const user = requireUser(req)
        if (teamOfUser(db, user.id)?.member_role === 'member') {
          return sendJson(res, 403, { ok: false, error: 'team members cannot buy the team plan' })
        }
        const body = await readJson(req, 16 * 1024)
        const created = createTeamPlanOrder(db, config, {
          userId: user.id, method: body.payment_method, ip,
        })
        return sendJson(res, 200, payResponse(created))
      }
      if (req.method === 'POST' && url.pathname === '/api/team/topup') {
        const user = requireUser(req)
        const team = teamOfUser(db, user.id)
        if (team === null || Number(team.owner_user_id) !== Number(user.id)) {
          return sendJson(res, 403, { ok: false, error: 'only the team owner can top up team points' })
        }
        const body = await readJson(req, 16 * 1024)
        const created = createTeamTopupOrder(db, config, {
          teamId: team.id, userId: user.id, amount: body.amount, method: body.payment_method, ip,
        })
        return sendJson(res, 200, payResponse(created))
      }
      if (req.method === 'GET' && url.pathname === '/api/team/topup/info') {
        const user = requireUser(req)
        const team = teamOfUser(db, user.id)
        if (team === null || Number(team.owner_user_id) !== Number(user.id)) {
          return sendJson(res, 403, { ok: false, error: 'only the team owner can top up team points' })
        }
        return sendJson(res, 200, {
          ok: true,
          packages: config.packages.map(item => ({
            points: item.points, money: item.money, name: item.name, days: item.days,
          })),
          pay_methods: [{ type: 'alipay', name: '支付宝' }],
        })
      }

      if (req.method === 'GET' && url.pathname === '/api/team') {
        const user = requireUser(req)
        const team = teamOfUser(db, user.id)
        if (team === null) return sendJson(res, 404, { ok: false, error: 'not_in_team' })
        const owner = Number(team.owner_user_id) === Number(user.id)
        return sendJson(res, 200, {
          ok: true,
          team: {
            id: team.id, name: team.name, status: team.status, expires_at: team.expires_at,
            role: team.member_role, monthly_limit_points: team.monthly_limit_points,
            monthly_used_points: team.monthly_used_points,
          },
          wallet: teamWallet(db, team.id),
          members: owner ? listTeamMembers(db, team.id) : undefined,
        })
      }
      if (req.method === 'GET' && url.pathname === '/api/team/invitations') {
        const user = requireUser(req)
        const team = teamOfUser(db, user.id)
        if (team === null || Number(team.owner_user_id) !== Number(user.id)) {
          return sendJson(res, 403, { ok: false, error: 'only the team owner can invite' })
        }
        const invitations = db.prepare(`SELECT id, email, status, expires_at, created_at
          FROM team_invitations WHERE team_id = ? AND status = 'pending' ORDER BY id DESC`).all(team.id)
        return sendJson(res, 200, { ok: true, invitations })
      }
      if (req.method === 'POST' && /^\/api\/team\/members\/\d+\/limit$/u.test(url.pathname)) {
        const user = requireUser(req)
        const team = teamOfUser(db, user.id)
        if (team === null || Number(team.owner_user_id) !== Number(user.id)) {
          return sendJson(res, 403, { ok: false, error: 'only the team owner can change limits' })
        }
        const memberId = Number(url.pathname.split('/')[4])
        const body = await readJson(req, 16 * 1024)
        try {
          const member = setMemberLimit(db, {
            teamId: team.id, ownerUserId: user.id, userId: memberId,
            limitPoints: body.limit_points === null ? null : Number(body.limit_points),
          })
          return sendJson(res, 200, { ok: true, member })
        } catch (error) {
          return sendJson(res, 400, { ok: false, error: String(error?.message || error) })
        }
      }

      if (req.method === 'POST' && url.pathname === '/api/team/accept') {
        const user = requireUser(req)
        const body = await readJson(req, 16 * 1024)
        const token = String(body.token || '')
        if (!token) return sendJson(res, 400, { ok: false, error: 'missing token' })
        try {
          const result = acceptInvitation(db, { tokenHash: sha256(token), userId: user.id })
          return sendJson(res, 200, { ok: true, team: { id: result.team.id, name: result.team.name } })
        } catch (error) {
          return sendJson(res, 400, { ok: false, error: String(error?.message || error) })
        }
      }
      if (req.method === 'POST' && url.pathname === '/api/team/invitations') {
        const user = requireUser(req)
        const team = teamOfUser(db, user.id)
        if (team === null || Number(team.owner_user_id) !== Number(user.id)) {
          return sendJson(res, 403, { ok: false, error: 'only the team owner can invite' })
        }
        const body = await readJson(req, 16 * 1024)
        const email = String(body.email || '').trim().toLowerCase()
        const token = randomToken(32)
        const expiresAt = nowSec() + 7 * 86400
        try {
          const invitation = inviteMember(db, {
            teamId: team.id, inviterUserId: user.id, email,
            tokenHash: sha256(token), expiresAt,
          })
          const link = `${config.publicBaseUrl}/team/accept?token=${encodeURIComponent(token)}`
          let emailSent = false
          if (mailer !== null) {
            try {
              await mailer.send({
                to: email,
                subject: '加入 NovaFlow 团队',
                text: `你被邀请加入团队「${team.name}」。打开链接接受邀请：${link}`,
                html: `<p>你被邀请加入团队「${htmlEscape(team.name)}」。</p><p><a href="${htmlEscape(link)}">接受邀请</a></p>`,
              })
              emailSent = true
            } catch (error) {
              console.error('[novaflow-account] invitation email failed', error)
            }
          }
          return sendJson(res, 200, { ok: true, invitation, link, email_sent: emailSent })
        } catch (error) {
          return sendJson(res, 400, { ok: false, error: String(error?.message || error) })
        }
      }

      if (req.method === 'GET' && url.pathname === '/api/user/self') {
        const user = requireUser(req)
        return sendJson(res, 200, userSelf(db, user))
      }
      if (req.method === 'GET' && url.pathname === '/api/user/self/groups') {
        requireUser(req)
        return sendJson(res, 200, groups())
      }
      if (req.method === 'GET' && url.pathname === '/api/user/models') {
        requireUser(req)
        return sendJson(res, 200, models(db))
      }
      if (req.method === 'GET' && url.pathname === '/api/pricing') {
        return sendJson(res, 200, pricing(db))
      }
      if (req.method === 'GET' && url.pathname === '/api/user/topup/info') {
        const user = requireUser(req)
        if (teamOfUser(db, user.id) !== null) {
          return sendJson(res, 200, { success: true, data: { amount_options: [], min_topup: 0, enable_online_topup: false, pay_methods: [] } })
        }
        return sendJson(res, 200, topUpInfo(config))
      }
      if (req.method === 'POST' && url.pathname === '/api/user/amount') {
        requireUser(req)
        const body = await readJson(req, 16 * 1024)
        const quote = amountQuote(config, body.amount)
        if (quote === null) return sendJson(res, 400, { message: 'error', data: null })
        return sendJson(res, 200, quote)
      }
      if (req.method === 'POST' && url.pathname === '/api/user/pay') {
        const user = requireUser(req)
        if (teamOfUser(db, user.id) !== null) {
          return sendJson(res, 403, { message: 'error', data: null, error: '团队账号请使用团队积分充值' })
        }
        if (!payLimit(ip)) return sendJson(res, 429, { message: 'error', data: null })
        const body = await readJson(req, 16 * 1024)
        const created = createOrder(db, config, {
          userId: user.id, amount: body.amount, method: body.payment_method, ip,
        })
        return sendJson(res, 200, payResponse(created))
      }
      if (req.method === 'GET' && url.pathname === '/api/user/topup/self') {
        const user = requireUser(req)
        return sendJson(res, 200, topUpSelf(db, user.id, url.searchParams.get('p'), url.searchParams.get('size')))
      }

      if (req.method === 'POST' && (url.pathname === '/pg/chat/completions' || url.pathname === '/v1/chat/completions')) {
        const user = requireGatewayUser(req)
        return await handleChat(db, config, req, res, user)
      }

      if ((req.method === 'POST' || req.method === 'GET') && url.pathname === '/zpay/notify') {
        const params = req.method === 'POST'
          ? await readForm(req, 64 * 1024)
          : Object.fromEntries(url.searchParams.entries())
        try {
          const result = handleNotify(db, config, params, { ip })
          return sendText(res, 200, 'success')
        } catch (error) {
          if (error instanceof ZPayError) return sendText(res, error.status, 'fail')
          throw error
        }
      }
      if (req.method === 'GET' && url.pathname === '/zpay/return') {
        const tradeNo = String(url.searchParams.get('out_trade_no') || '')
        const order = db.prepare('SELECT * FROM orders WHERE out_trade_no = ?').get(tradeNo)
        if (order === undefined) return sendHtml(res, 404, '<h1>订单不存在</h1>')
        const status = order.status === 'paid' ? 'success' : 'pending'
        const balance = order.status === 'paid' ? wallet(db, Number(order.user_id)).balance : 0
        return sendHtml(res, 200, returnPage({ status, points: Number(order.points), balance }))
      }

      return sendJson(res, 404, { error: 'not_found' })
    } catch (error) {
      const status = statusFor(error)
      if (status >= 500) console.error('[novaflow-account]', error)
      if (res.headersSent) {
        if (!res.writableEnded) res.end()
        return
      }
      return sendJson(res, status, { error: errorMessage(error) })
    }
  })

  return { server, db, config }
}

const isMain = (() => {
  try {
    return Boolean(process.argv[1]) && /server\.mjs$/u.test(process.argv[1])
  } catch {
    return false
  }
})()

if (isMain) {
  const config = loadConfig()
  const db = openDb(config.dbPath, config)
  const runExpiry = () => {
    expirePoints(db)
    expireTeamPoints(db)
    expireTeams(db)
    grantMonthlyForAll(db, { period: new Date().toISOString().slice(0, 7) })
  }
  runExpiry()
  const expiryTimer = setInterval(runExpiry, 60 * 60 * 1000)
  expiryTimer.unref()
  const { server } = createApp(config, db)
  server.listen(config.port, config.host, () => {
    console.log(`[novaflow-account] listening on http://${config.host}:${config.port} db=${config.dbPath}`)
    console.log(`[novaflow-account] public=${config.publicBaseUrl} relay=${config.relayBaseUrl}`)
  })
}
