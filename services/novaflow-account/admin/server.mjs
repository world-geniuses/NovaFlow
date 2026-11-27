import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadAdminConfig } from './config.mjs'

const ROOT = path.dirname(fileURLToPath(import.meta.url))
const COOKIE = 'nf_admin_session'

function sendJson(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body), 'cache-control': 'no-store' })
  res.end(body)
}

function sendHtml(res, status, value) {
  const body = String(value)
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'content-length': Buffer.byteLength(body), 'cache-control': 'no-store' })
  res.end(body)
}

function redirect(res, location) {
  res.writeHead(302, { location, 'cache-control': 'no-store' })
  res.end()
}

function parseCookies(header) {
  const out = {}
  for (const part of String(header || '').split(';')) {
    const index = part.indexOf('=')
    if (index < 1) continue
    out[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim())
  }
  return out
}

function serializeCookie(name, value, options = {}) {
  const parts = [`${name}=${encodeURIComponent(value)}`]
  if (options.maxAge !== undefined) parts.push(`Max-Age=${Math.max(0, Math.floor(options.maxAge))}`)
  if (options.path) parts.push(`Path=${options.path}`)
  if (options.httpOnly) parts.push('HttpOnly')
  if (options.secure) parts.push('Secure')
  if (options.sameSite) parts.push(`SameSite=${options.sameSite}`)
  return parts.join('; ')
}

function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) { reject(new Error('body too large')); req.destroy(); return }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

async function readJson(req) {
  const body = await readBody(req)
  if (!body.length) return {}
  try { return JSON.parse(body.toString('utf8')) } catch { throw new Error('invalid json') }
}

async function readForm(req) {
  const body = await readBody(req)
  return Object.fromEntries(new URLSearchParams(body.toString('utf8')))
}

function clientIp(req) {
  const forwarded = req.headers['x-real-ip'] || req.headers['x-forwarded-for']
  const value = Array.isArray(forwarded) ? forwarded[0] : forwarded
  return String(value || '').split(',')[0].trim() || req.socket.remoteAddress || ''
}

function loginPage(error = '') {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>登录 NovaFlow Admin</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f6f7f0;color:#252a21;
font:14px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif}main{width:360px;padding:28px;background:#fff;
border:1px solid #dce1d0;border-radius:16px}h1{font-size:20px;margin:0 0 6px}p{color:#616b54;margin:0 0 20px}
label{display:block;font-size:13px;margin:0 0 12px}input{display:block;width:100%;box-sizing:border-box;margin-top:6px;padding:10px 12px;
border:1px solid #dce1d0;border-radius:10px;font:inherit}button{width:100%;padding:11px;border:0;border-radius:10px;background:#34452a;color:#fff;
font:inherit;cursor:pointer}.error{margin:0 0 14px;padding:9px 11px;border-radius:9px;background:#fef2f2;color:#991b1b;font-size:13px}</style>
</head><body><main><h1>NovaFlow Admin</h1><p>统一后台：用户与积分、抖音采集、团队</p>
${error ? `<div class="error">${error}</div>` : ''}
<form method="post" action="/login"><label>管理员账号<input name="username" autocomplete="username" required></label>
<label>密码<input name="password" type="password" autocomplete="current-password" required></label>
<button type="submit">登录</button></form></main></body></html>`
}

export function createAdminApp(config = loadAdminConfig()) {
  const secret = config.sessionSecret || crypto.randomBytes(32).toString('hex')
  const indexHtml = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8')
  let collectCookie = ''
  let collectCookieAt = 0

  const sign = (value) => crypto.createHmac('sha256', secret).update(value).digest('base64url')
  const sessionValue = (user) => {
    const payload = Buffer.from(JSON.stringify({ username: user.username, role: user.role, exp: Date.now() + config.sessionTtlMs })).toString('base64url')
    return `${payload}.${sign(payload)}`
  }
  const sessionOf = (req) => {
    const token = parseCookies(req.headers.cookie)[COOKIE]
    if (!token) return null
    const [payload, signature] = token.split('.')
    if (!payload || !signature || sign(payload) !== signature) return null
    try {
      const value = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
      if (Number(value.exp) <= Date.now()) return null
      return value
    } catch { return null }
  }

  const accountHeaders = () => config.accountAdminKey
    ? { 'x-admin-key': config.accountAdminKey }
    : { 'x-internal-token': config.accountInternalToken }

  async function accountFetch(pathname, init = {}) {
    const res = await fetch(config.accountBase + pathname, {
      ...init,
      signal: AbortSignal.timeout(8000),
      headers: { ...accountHeaders(), ...(init.body ? { 'content-type': 'application/json' } : {}), ...(init.headers || {}) },
    })
    const text = await res.text()
    let body
    try { body = text ? JSON.parse(text) : {} } catch { body = { error: text } }
    return { status: res.status, body }
  }

  async function collectLogin() {
    if (collectCookie && Date.now() - collectCookieAt < 10 * 60_000) return collectCookie
    const res = await fetch(`${config.collectBase}/admin/login`, {
      method: 'POST',
      redirect: 'manual',
      signal: AbortSignal.timeout(8000),
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ key: config.collectAdminKey }),
    })
    const setCookie = res.headers.getSetCookie?.()[0] ?? res.headers.get('set-cookie')
    if (!setCookie) throw new Error('collect admin login failed')
    collectCookie = setCookie.split(';', 1)[0]
    collectCookieAt = Date.now()
    return collectCookie
  }

  async function collectFetch(pathname) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const cookie = await collectLogin()
      const res = await fetch(config.collectBase + pathname, {
        signal: AbortSignal.timeout(8000),
        headers: { cookie, accept: 'application/json' },
        redirect: 'manual',
      })
      if (res.status === 401 || res.status === 302) { collectCookie = ''; continue }
      const text = await res.text()
      let body
      try { body = text ? JSON.parse(text) : {} } catch { body = { error: text.slice(0, 300) } }
      return { status: res.status, body }
    }
    throw new Error('collect admin session failed')
  }

  async function fleetFetch(pathname) {
    const res = await fetch(config.fleetBase + pathname, {
      signal: AbortSignal.timeout(8000),
      headers: { authorization: `Bearer ${config.fleetAdminToken}`, accept: 'application/json' },
    })
    const text = await res.text()
    let body
    try { body = text ? JSON.parse(text) : {} } catch { body = { error: text.slice(0, 300) } }
    return { status: res.status, body }
  }

  async function health() {
    const checks = await Promise.all([
      accountFetch('/health').then(r => ({ name: 'NovaFlow Account', ok: r.status === 200 })).catch(() => ({ name: 'NovaFlow Account', ok: false })),
      fetch(`${config.collectBase}/v1/health`, { signal: AbortSignal.timeout(3000) }).then(r => ({ name: '抖音采集', ok: r.ok })).catch(() => ({ name: '抖音采集', ok: false })),
      fetch(`${config.fleetBase}/health`, { signal: AbortSignal.timeout(3000) }).then(r => ({ name: 'dsh-fleet', ok: r.ok })).catch(() => ({ name: 'dsh-fleet', ok: false })),
    ])
    return checks
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    const ip = clientIp(req)
    try {
      if (config.ipAllow.length > 0 && !config.ipAllow.includes(ip)) return sendHtml(res, 403, '<h1>403</h1>')
      if (req.method === 'GET' && url.pathname === '/login') return sendHtml(res, 200, loginPage())
      if (req.method === 'POST' && url.pathname === '/login') {
        const form = await readForm(req)
        const account = await fetch(`${config.accountBase}/internal/verify-login`, {
          method: 'POST',
          signal: AbortSignal.timeout(8000),
          headers: { 'x-internal-token': config.accountInternalToken, 'content-type': 'application/json' },
          body: JSON.stringify({ username: form.username, password: form.password }),
        })
        const body = await account.json().catch(() => ({}))
        if (!account.ok || !body.ok || !['root', 'admin'].includes(body.user?.role)) {
          return sendHtml(res, 401, loginPage('账号或密码错误，或没有后台权限'))
        }
        res.setHeader('set-cookie', serializeCookie(COOKIE, sessionValue(body.user), {
          maxAge: Math.floor(config.sessionTtlMs / 1000),
          path: '/', httpOnly: true, secure: config.publicBaseUrl.startsWith('https:'), sameSite: 'Strict',
        }))
        return redirect(res, '/')
      }
      if (req.method === 'POST' && url.pathname === '/logout') {
        res.setHeader('set-cookie', serializeCookie(COOKIE, '', { maxAge: 0, path: '/', httpOnly: true, secure: config.publicBaseUrl.startsWith('https:'), sameSite: 'Strict' }))
        return sendJson(res, 200, { ok: true })
      }

      const session = sessionOf(req)
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        if (!session) return redirect(res, '/login')
        return sendHtml(res, 200, indexHtml)
      }
      if (!session) return sendJson(res, 401, { error: 'unauthorized' })

      if (req.method === 'GET' && url.pathname === '/api/me') return sendJson(res, 200, { user: session })
      if (req.method === 'GET' && url.pathname === '/api/health') return sendJson(res, 200, { checks: await health() })
      if (req.method === 'GET' && url.pathname === '/api/users') {
        const result = await accountFetch('/admin/api/users?limit=2000')
        return sendJson(res, result.status, result.body)
      }
      if (req.method === 'POST' && url.pathname === '/api/points') {
        const body = await readJson(req)
        const result = await accountFetch('/admin/api/points', { method: 'POST', body: JSON.stringify(body) })
        return sendJson(res, result.status, result.body)
      }
      if (req.method === 'GET' && url.pathname === '/api/collect/orders') {
        const result = await collectFetch('/admin/api/orders')
        return sendJson(res, result.status, result.body)
      }
      if (req.method === 'GET' && url.pathname === '/api/collect/codes') {
        const result = await collectFetch('/admin/api/codes')
        return sendJson(res, result.status, result.body)
      }
      if (req.method === 'GET' && url.pathname === '/api/fleet/employees') {
        const result = await fleetFetch('/api/admin/employees')
        return sendJson(res, result.status, result.body)
      }
      return sendJson(res, 404, { error: 'not_found' })
    } catch (error) {
      return sendJson(res, 500, { error: String(error?.message || error) })
    }
  })

  return { server, config }
}

const isMain = (() => {
  try { return Boolean(process.argv[1]) && /admin\/server\.mjs$/u.test(process.argv[1]) } catch { return false }
})()

if (isMain) {
  const config = loadAdminConfig()
  const { server } = createAdminApp(config)
  server.listen(config.port, config.host, () => {
    console.log(`[novaflow-admin] listening on http://${config.host}:${config.port}`)
    console.log(`[novaflow-admin] account=${config.accountBase} collect=${config.collectBase} fleet=${config.fleetBase}`)
  })
}
