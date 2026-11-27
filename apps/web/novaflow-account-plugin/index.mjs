import crypto from 'node:crypto'

export const name = 'novaflow-web-account'
export const inject = ['webServer', 'credentials']

let credentialStore

const ACCOUNT_BASE = String(process.env.NOVAFLOW_ACCOUNT_BASE ?? 'https://account.lanjiaotrade.com').replace(/\/+$/, '')
const COOKIE = 'novaflow_web_session'
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000
const sessions = new Map()

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body), 'cache-control': 'no-store' })
  res.end(body)
}

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) { reject(new Error('请求体过大')); req.destroy(); return }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}) }
      catch { reject(new Error('请求体不是合法 JSON')) }
    })
    req.on('error', reject)
  })
}

function cookieOf(req, name) {
  for (const pair of String(req.headers.cookie ?? '').split(';')) {
    const index = pair.indexOf('=')
    if (index < 0) continue
    if (pair.slice(0, index).trim() === name) return pair.slice(index + 1).trim()
  }
  return undefined
}

function setSessionCookie(res, id) {
  res.setHeader('set-cookie', `${COOKIE}=${id}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`)
}

function clearSessionCookie(res) {
  res.setHeader('set-cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`)
}

function sessionOf(req) {
  const id = cookieOf(req, COOKIE)
  if (id === undefined) return undefined
  const session = sessions.get(id)
  if (session === undefined) return undefined
  if (session.expiresAt <= Date.now()) { sessions.delete(id); return undefined }
  return session
}

async function loginAccount(username, password) {
  const signIn = await fetch(`${ACCOUNT_BASE}/sign-in`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ username, password }),
    redirect: 'manual',
  })
  if (signIn.status !== 302 && signIn.status !== 200) throw new Error('NovaFlow 账号或密码错误')
  const cookies = signIn.headers.getSetCookie?.() ?? []
  const raw = cookies[0] ?? signIn.headers.get('set-cookie') ?? ''
  const refreshCookie = raw.split(';', 1)[0]
  if (!refreshCookie) throw new Error('NovaFlow 登录没有返回会话')
  const refresh = await fetch(`${ACCOUNT_BASE}/api/user/auth/refresh`, { method: 'POST', headers: { cookie: refreshCookie } })
  const value = await refresh.json().catch(() => ({}))
  const data = value?.data
  if (!refresh.ok || typeof data?.access_token !== 'string' || data.access_token === '') {
    throw new Error(value?.message || 'NovaFlow 登录失败')
  }
  return {
    refreshCookie,
    accessToken: data.access_token,
    accessExpiresAt: Number(data.access_expires_at) || 0,
    refreshExpiresAt: Number(data.session?.expires_at) || 0,
    user: data.user ?? null,
  }
}

async function refreshSession(session) {
  const refresh = await fetch(`${ACCOUNT_BASE}/api/user/auth/refresh`, { method: 'POST', headers: { cookie: session.refreshCookie } })
  const value = await refresh.json().catch(() => ({}))
  const data = value?.data
  if (!refresh.ok || typeof data?.access_token !== 'string' || data.access_token === '') throw new Error('session_expired')
  session.accessToken = data.access_token
  session.accessExpiresAt = Number(data.access_expires_at) || 0
  session.refreshExpiresAt = Number(data.session?.expires_at) || session.refreshExpiresAt
  session.user = data.user ?? session.user
  void credentialStore?.set('NOVAFLOW_ACCESS_TOKEN', session.accessToken).catch(() => {})
  session.expiresAt = Math.min(Date.now() + SESSION_TTL_MS, (session.refreshExpiresAt || 0) * 1000 || Date.now() + SESSION_TTL_MS)
}

async function accountRequest(path, session, { method = 'GET', body, allow404 = false, allow403 = false, retry = true } = {}) {
  if (!session.accessToken || (session.accessExpiresAt > 0 && session.accessExpiresAt <= Math.floor(Date.now() / 1000) + 30)) {
    await refreshSession(session)
  }
  const response = await fetch(`${ACCOUNT_BASE}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${session.accessToken}`,
      accept: 'application/json',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'error',
    credentials: 'omit',
    cache: 'no-store',
  })
  if (response.status === 401 && retry) {
    await refreshSession(session)
    return accountRequest(path, session, { method, body, allow404, allow403, retry: false })
  }
  if (allow404 && response.status === 404) return null
  if (allow403 && response.status === 403) return null
  const text = await response.text()
  let value
  try { value = text === '' ? {} : JSON.parse(text) } catch { throw new Error('NovaFlow 返回了无效响应') }
  if (!response.ok || value.ok === false || value.success === false) {
    throw new Error(typeof value.error === 'string' ? value.error : typeof value.message === 'string' ? value.message : `HTTP ${response.status}`)
  }
  return value
}

function teamView(value) {
  const team = value?.team
  if (team === undefined || team === null) return null
  const wallet = value.wallet ?? {}
  const members = Array.isArray(value.members) ? value.members : []
  return {
    id: Number(team.id),
    name: String(team.name ?? ''),
    status: String(team.status ?? ''),
    expiresAt: Number(team.expires_at) || 0,
    role: String(team.role ?? ''),
    balance: Number(wallet.balance) || 0,
    held: Number(wallet.held) || 0,
    monthlyLimit: team.monthly_limit_points === null || team.monthly_limit_points === undefined ? null : Number(team.monthly_limit_points),
    monthlyUsed: Number(team.monthly_used_points) || 0,
    members: members.map((member) => ({
      userId: Number(member.user_id),
      username: String(member.username ?? ''),
      displayName: String(member.display_name ?? ''),
      role: String(member.role ?? ''),
      limitPoints: member.monthly_limit_points === null || member.monthly_limit_points === undefined ? null : Number(member.monthly_limit_points),
      usedPoints: Number(member.monthly_used_points) || 0,
    })),
  }
}

function topupView(value) {
  if (value === null || value === undefined) return { packages: [], payMethods: [] }
  if (Array.isArray(value.packages)) {
    return {
      packages: value.packages.map((item) => ({ points: Number(item.points) || 0, money: String(item.money ?? ''), name: String(item.name ?? '') })).filter((item) => item.points > 0),
      payMethods: Array.isArray(value.pay_methods) ? value.pay_methods : [],
    }
  }
  const options = Array.isArray(value.data?.amount_options) ? value.data.amount_options : []
  return {
    packages: options.map((points) => ({ points: Number(points) || 0, money: '', name: `${points} 积分` })).filter((item) => item.points > 0),
    payMethods: Array.isArray(value.data?.pay_methods) ? value.data.pay_methods : [],
  }
}

function orderView(value) {
  const data = value?.data ?? {}
  const fields = {}
  for (const [key, item] of Object.entries(data)) if (typeof item === 'string') fields[key] = item
  return { tradeNo: String(data.out_trade_no ?? ''), payUrl: String(value?.url ?? ''), fields }
}

async function readState(session) {
  const [self, team, topup, teamTopup] = await Promise.all([
    accountRequest('/api/user/self', session),
    accountRequest('/api/team', session, { allow404: true }),
    accountRequest('/api/user/topup/info', session, { allow403: true }),
    accountRequest('/api/team/topup/info', session, { allow403: true }),
  ])
  const user = self.data ?? {}
  return {
    ok: true,
    account: {
      id: Number(user.id) || 0,
      username: String(user.username ?? ''),
      displayName: String(user.display_name ?? user.username ?? ''),
      email: String(user.email ?? ''),
      balance: Number(user.quota) || 0,
    },
    team: teamView(team),
    topup: topupView(topup),
    teamTopup: topupView(teamTopup),
  }
}

function withSession(handler) {
  return async (req, res) => {
    const session = sessionOf(req)
    if (session === undefined) return sendJson(res, 401, { ok: false, error: 'unauthorized' })
    try { await handler(req, res, session) }
    catch (error) {
      const message = String(error?.message ?? error)
      sendJson(res, message === 'session_expired' ? 401 : 400, { ok: false, error: message })
    }
  }
}

export function apply(ctx) {
  credentialStore = ctx.credentials
  ctx.effect(() => {
    const route = (path, handler) => ({ kind: 'exact', path, handler })
    const routes = [
      route('/api/novaflow/login', async (req, res) => {
        try {
          const body = await readBody(req)
          const username = String(body.username ?? '').trim()
          const password = String(body.password ?? '')
          if (!username || !password) return sendJson(res, 400, { ok: false, error: '需要 NovaFlow 账号和密码' })
          const account = await loginAccount(username, password)
          const id = crypto.randomBytes(32).toString('base64url')
          const session = {
            ...account,
            expiresAt: Math.min(Date.now() + SESSION_TTL_MS, (account.refreshExpiresAt || 0) * 1000 || Date.now() + SESSION_TTL_MS),
          }
          sessions.set(id, session)
          void credentialStore?.set('NOVAFLOW_ACCESS_TOKEN', session.accessToken).catch(() => {})
          setSessionCookie(res, id)
          sendJson(res, 200, await readState(session))
        } catch (error) {
          sendJson(res, 401, { ok: false, error: String(error?.message ?? error) })
        }
      }),
      route('/api/novaflow/state', withSession(async (_req, res, session) => {
        sendJson(res, 200, await readState(session))
      })),
      route('/api/novaflow/logout', async (req, res) => {
        const id = cookieOf(req, COOKIE)
        if (id !== undefined) sessions.delete(id)
        clearSessionCookie(res)
        sendJson(res, 200, { ok: true })
      }),
      route('/api/novaflow/team/invite', withSession(async (req, res, session) => {
        const body = await readBody(req)
        const email = String(body.email ?? '').trim()
        if (!email) return sendJson(res, 400, { ok: false, error: '需要成员邮箱' })
        sendJson(res, 200, await accountRequest('/api/team/invitations', session, { method: 'POST', body: { email } }))
      })),
      route('/api/novaflow/team/limit', withSession(async (req, res, session) => {
        const body = await readBody(req)
        const userId = Number(body.userId)
        const limitPoints = body.limitPoints === null || body.limitPoints === undefined ? null : Number(body.limitPoints)
        if (!Number.isSafeInteger(userId) || userId < 1) return sendJson(res, 400, { ok: false, error: '成员无效' })
        if (limitPoints !== null && (!Number.isSafeInteger(limitPoints) || limitPoints < 0)) return sendJson(res, 400, { ok: false, error: '限额无效' })
        sendJson(res, 200, await accountRequest(`/api/team/members/${userId}/limit`, session, { method: 'POST', body: { limit_points: limitPoints } }))
      })),
      route('/api/novaflow/team/topup', withSession(async (req, res, session) => {
        const body = await readBody(req)
        const amount = Number(body.amount)
        if (!Number.isSafeInteger(amount) || amount < 1) return sendJson(res, 400, { ok: false, error: '充值档位无效' })
        const value = await accountRequest('/api/team/topup', session, { method: 'POST', body: { amount, payment_method: 'alipay' } })
        sendJson(res, 200, { ok: true, order: orderView(value) })
      })),
      route('/api/novaflow/team/plan', withSession(async (_req, res, session) => {
        const value = await accountRequest('/api/team/plan', session, { method: 'POST', body: { payment_method: 'alipay' } })
        sendJson(res, 200, { ok: true, order: orderView(value) })
      })),
      route('/api/novaflow/topup', withSession(async (req, res, session) => {
        const body = await readBody(req)
        const amount = Number(body.amount)
        if (!Number.isSafeInteger(amount) || amount < 1) return sendJson(res, 400, { ok: false, error: '充值档位无效' })
        const value = await accountRequest('/api/user/pay', session, { method: 'POST', body: { amount, payment_method: 'alipay' } })
        sendJson(res, 200, { ok: true, order: orderView(value) })
      })),
    ]
    const disposers = routes.map((entry) => ctx.webServer.register(entry))
    return () => { for (const dispose of disposers) dispose() }
  }, 'novaflow-web-account: routes')

  ctx.effect(() => {
    const timer = setInterval(() => {
      const now = Date.now()
      for (const [id, session] of sessions) if (session.expiresAt <= now) sessions.delete(id)
    }, 60 * 60 * 1000)
    timer.unref()
    return () => clearInterval(timer)
  }, 'novaflow-web-account: session cleanup')
}
