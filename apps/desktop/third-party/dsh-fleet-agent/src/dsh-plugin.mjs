// NovaFlow team client: enrollment, team status and the shared plugin library.
// The team model provider and plugin self-update are intentionally not part of
// this bundle. NovaFlow Account remains the only model provider.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loginAccount, DEFAULT_ACCOUNT_BASE } from './account-login.mjs'
import { decodeJoinKey } from './join-key.mjs'
import { deviceIdentity, identityForJoin } from './device-identity.mjs'

export const name = 'dsh-fleet-agent'

const PACKAGE_INFO = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const PLUGIN_VERSION = PACKAGE_INFO.version
const FLEET_HOME = process.env.DSH_FLEET_HOME ?? path.join(os.homedir(), '.dsh-fleet')
const CONFIG_PATH = path.join(FLEET_HOME, 'config.json')
const CLIENT_ASSETS = ['satoshi-400.woff2', 'satoshi-500.woff2', 'satoshi-700.woff2', 'team.jpg']
const SYNC_INTERVAL_MS = 60_000

export const inject = ['webServer']

const readEnrollment = () => (existsSync(CONFIG_PATH) ? JSON.parse(readFileSync(CONFIG_PATH, 'utf8')) : null)

function writeEnrollment(value, home = FLEET_HOME) {
  mkdirSync(home, { recursive: true })
  writeFileSync(path.join(home, 'config.json'), `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) })
  res.end(body)
}

function readBody(req, limit = 1 << 20) {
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

function currentProfile(ctx) {
  const profile = ctx?.get?.('profileContext') ?? null
  return { name: profile?.name ?? '', dir: profile?.dir ?? null }
}

function controlPlane() {
  const enrollment = readEnrollment()
  const cp = String(process.env.DSH_FLEET_CP ?? enrollment?.controlPlane ?? '').replace(/\/$/, '')
  const token = enrollment?.deviceToken ?? process.env.DSH_FLEET_ADMIN_TOKEN
  return token && cp ? { token, cp, kind: enrollment?.deviceToken ? 'device' : 'root' } : null
}

async function cpFetch(method, route, body) {
  const current = controlPlane()
  if (!current) throw new Error('未配置团队控制面')
  const res = await fetch(current.cp + route, {
    method,
    signal: AbortSignal.timeout(10_000),
    headers: { authorization: `Bearer ${current.token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  let data
  try { data = text ? JSON.parse(text) : {} } catch { data = {} }
  if (!res.ok || data?.ok === false) throw new Error(data?.error ?? `HTTP ${res.status}`)
  return data
}

const cpGet = (route) => cpFetch('GET', route)
const cpTry = (route, fallback) => cpGet(route).catch(() => fallback)

async function cpRaw(route) {
  const current = controlPlane()
  if (!current) throw new Error('未入网：没有可用的控制面凭据')
  const res = await fetch(current.cp + route, { headers: { authorization: `Bearer ${current.token}` } })
  const buf = Buffer.from(await res.arrayBuffer())
  if (!res.ok) {
    let message = `HTTP ${res.status}`
    try { message = JSON.parse(buf.toString('utf8')).error ?? message } catch { /* keep status */ }
    throw new Error(message)
  }
  return { buf, headers: res.headers }
}

async function joinWithAccount(accountToken, { controlPlane: cpInput, deviceLabel, profile } = {}) {
  const cp = String(cpInput ?? process.env.DSH_FLEET_CP ?? '').trim().replace(/\/+$/, '')
  if (!cp) throw new Error('缺少控制面地址（DSH_FLEET_CP）')
  const res = await fetch(`${cp}/api/agent/join`, {
    method: 'POST',
    signal: AbortSignal.timeout(30_000),
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      accountToken,
      deviceLabel: deviceLabel ?? os.hostname(),
      profile: profile ?? '',
      ...identityForJoin(FLEET_HOME, cp, readEnrollment()),
    }),
  })
  const body = await res.json().catch(() => ({}))
  if (!res.ok || body?.ok === false) throw new Error(body?.error ?? `HTTP ${res.status}`)
  writeEnrollment({
    controlPlane: cp,
    deviceToken: body.deviceToken,
    deviceId: body.deviceId,
    enrolledAt: new Date().toISOString(),
    auth: body.auth ?? null,
    configVersion: body.configVersion,
    policy: { config: body.config, currency: body.currency, quota: body.quota, usage: body.usage },
  })
  return { cp, ...body }
}

async function joinWithKey(keyText, { deviceLabel, profile } = {}) {
  const { cp } = decodeJoinKey(keyText)
  const res = await fetch(`${cp}/api/agent/join`, {
    method: 'POST',
    signal: AbortSignal.timeout(30_000),
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      token: keyText,
      deviceLabel: deviceLabel ?? os.hostname(),
      profile: profile ?? '',
      ...identityForJoin(FLEET_HOME, cp, readEnrollment()),
    }),
  })
  const body = await res.json().catch(() => ({}))
  if (!res.ok || body?.ok === false) throw new Error(body?.error ?? `HTTP ${res.status}`)
  writeEnrollment({
    controlPlane: cp,
    deviceToken: body.deviceToken,
    deviceId: body.deviceId,
    enrolledAt: new Date().toISOString(),
    auth: body.auth ?? null,
    configVersion: body.configVersion,
    policy: { config: body.config, currency: body.currency, quota: body.quota, usage: body.usage },
  })
  return { cp, ...body }
}

const ACTIONS = {
  'create-employee': (b) => cpFetch('POST', '/api/admin/employees', {
    name: b.name, username: b.username, email: b.email, policyId: b.policyId, roleId: b.roleId, quotaUsd: b.quotaUsd,
  }),
  'grant-quota': (b) => cpFetch('POST', `/api/admin/employees/${Number(b.id)}/quota`, { usd: Number(b.usd) }),
  'set-policy': (b) => cpFetch('PATCH', `/api/admin/employees/${Number(b.id)}/policy`, { policyId: Number(b.policyId) }),
  'reconcile': () => cpFetch('POST', '/api/admin/reconcile', {}),
  'create-gateway-key': (b) => cpFetch('POST', '/api/admin/join/keys', { employeeId: Number(b.employeeId) }),
  'deactivate-gateway-key': (b) => cpFetch('POST', `/api/admin/join/keys/${Number(b.id)}/deactivate`, {}),
  'delete-gateway-key': (b) => cpFetch('DELETE', `/api/admin/join/keys/${Number(b.id)}`),
  'reissue-gateway-key': (b) => cpFetch('POST', `/api/admin/join/keys/${Number(b.id)}/reissue`, {}),
  'create-role': (b) => cpFetch('POST', '/api/admin/roles', { name: b.name, permissions: b.permissions }),
  'update-role': (b) => cpFetch('PATCH', `/api/admin/roles/${Number(b.id)}`, { name: b.name, permissions: b.permissions }),
  'delete-role': (b) => cpFetch('DELETE', `/api/admin/roles/${Number(b.id)}`),
}

export function apply(ctx) {
  const state = { lastSyncAt: null, lastError: null, revoked: false }
  const enrollment = readEnrollment()
  if (enrollment) state.revoked = Boolean(enrollment.revoked)

  const sync = async () => {
    try {
      const current = readEnrollment()
      if (!current) return
      if (current.revoked) { state.revoked = true; return }
      const url = `${current.controlPlane}/api/agent/config?appliedVersion=${encodeURIComponent(current.configVersion ?? '')}`
      const res = await fetch(url, { signal: AbortSignal.timeout(10_000), headers: { authorization: `Bearer ${current.deviceToken}` } })
      const body = await res.json().catch(() => ({}))
      if ((res.status === 401 && /REVOKED/.test(body?.error ?? '')) || (res.status === 403 && /停用/.test(body?.error ?? ''))) {
        state.revoked = true
        writeEnrollment({ ...current, revoked: true, auth: null })
        return
      }
      if (!res.ok) throw new Error(body?.error ?? `HTTP ${res.status}`)
      state.lastError = null
      if (body.changed !== false) {
        writeEnrollment({
          ...current,
          policy: { config: body.config, currency: body.currency, quota: body.quota, usage: body.usage },
          auth: body.auth ?? current.auth ?? null,
          configVersion: body.configVersion,
        })
      } else {
        const quotaRes = await fetch(`${current.controlPlane}/api/agent/quota`, {
          signal: AbortSignal.timeout(10_000), headers: { authorization: `Bearer ${current.deviceToken}` },
        })
        const quota = await quotaRes.json().catch(() => ({}))
        if (quotaRes.ok && quota?.ok) {
          writeEnrollment({
            ...current,
            policy: { ...(current.policy ?? {}), currency: quota.currency, quota: quota.quota, usage: quota.usage },
            auth: quota.auth ?? current.auth ?? null,
          })
        }
      }
      state.lastSyncAt = new Date().toISOString()
    } catch (error) {
      state.lastError = String(error?.message ?? error)
      console.warn(`[dsh-fleet] 同步失败（下轮重试）: ${state.lastError}`)
    }
  }

  ctx.effect(() => {
    const route = (pathname, handler) => ({ kind: 'exact', path: pathname, handler })
    const routes = [
      ...CLIENT_ASSETS.map((filename) => route(`/api/dsh-fleet/assets/${filename}`, (req, res) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, { allow: 'GET, HEAD' }); res.end(); return }
        try {
          const body = readFileSync(new URL(`./client/assets/${filename}`, import.meta.url))
          res.writeHead(200, {
            'content-type': filename.endsWith('.woff2') ? 'font/woff2' : 'image/jpeg',
            'content-length': body.length, 'cache-control': 'no-cache',
          })
          res.end(req.method === 'HEAD' ? undefined : body)
        } catch { res.writeHead(404); res.end() }
      })),
      route('/api/dsh-fleet/status', (_req, res) => {
        const current = readEnrollment()
        sendJson(res, 200, {
          ok: true, plugin: name, pluginVersion: PLUGIN_VERSION,
          enrolled: current !== null,
          controlPlane: current?.controlPlane ?? null,
          defaultControlPlane: process.env.DSH_FLEET_CP ?? null,
          deviceId: current?.deviceId ?? null,
          configVersion: current?.configVersion ?? null,
          currency: current?.policy?.currency ?? null,
          quota: current?.policy?.quota ?? null,
          usage: current?.policy?.usage ?? null,
          lastSyncAt: state.lastSyncAt, lastError: state.lastError,
          since: current?.enrolledAt ?? null,
          auth: current?.auth ?? null,
          permissions: current?.auth?.permissions ?? [],
          selfRole: current?.auth?.role ?? null,
          revoked: state.revoked,
        })
      }),
      route('/api/dsh-fleet/join', async (req, res) => {
        try {
          const body = await readBody(req)
          const existing = readEnrollment()
          if (existing && !state.revoked && !body?.force) {
            return sendJson(res, 200, { ok: false, error: '本机已经入网了；要换团队先取消绑定' })
          }
          let out
          if (body?.key) {
            out = await joinWithKey(String(body.key), {
              deviceLabel: body?.deviceLabel || os.hostname(),
              profile: currentProfile(ctx).name,
            })
          } else {
            let accountToken = String(body?.accountToken ?? '').trim()
            if (!accountToken) {
              const username = String(body?.username ?? body?.account ?? '').trim()
              const password = String(body?.password ?? '')
              const accountBase = String(body?.accountBase ?? process.env.NOVAFLOW_ACCOUNT_BASE ?? DEFAULT_ACCOUNT_BASE)
              accountToken = (await loginAccount(accountBase, username, password)).accessToken
            }
            out = await joinWithAccount(accountToken, {
              controlPlane: body?.controlPlane,
              deviceLabel: body?.deviceLabel || os.hostname(),
              profile: currentProfile(ctx).name,
            })
          }
          state.revoked = false
          state.lastError = null
          void sync()
          sendJson(res, 200, { ok: true, username: out.employee?.username ?? null, policy: out.employee?.policy ?? null })
        } catch (error) { sendJson(res, 200, { ok: false, error: String(error?.message ?? error) }) }
      }),
      route('/api/dsh-fleet/unbind', async (_req, res) => {
        try {
          if (existsSync(CONFIG_PATH)) { deviceIdentity(FLEET_HOME, readEnrollment()); rmSync(CONFIG_PATH) }
          state.revoked = false; state.lastError = null; state.lastSyncAt = null
          sendJson(res, 200, { ok: true })
        } catch (error) { sendJson(res, 200, { ok: false, error: String(error?.message ?? error) }) }
      }),
      route('/api/dsh-fleet/plugins', async (_req, res) => {
        try { sendJson(res, 200, await cpGet('/api/plugins')) }
        catch (error) { sendJson(res, 200, { ok: false, error: String(error?.message ?? error) }) }
      }),
      route('/api/dsh-fleet/plugin-upload', async (req, res) => {
        try { sendJson(res, 200, { ok: true, result: await cpFetch('POST', '/api/plugins', await readBody(req, 48 * 1024 * 1024)) }) }
        catch (error) { sendJson(res, 200, { ok: false, error: String(error?.message ?? error) }) }
      }),
      route('/api/dsh-fleet/plugin-review', async (req, res) => {
        try {
          const body = await readBody(req)
          sendJson(res, 200, { ok: true, result: await cpFetch('POST', `/api/plugins/${Number(body.id)}/review`, { approve: Boolean(body.approve), note: body.note ?? '' }) })
        } catch (error) { sendJson(res, 200, { ok: false, error: String(error?.message ?? error) }) }
      }),
      route('/api/dsh-fleet/plugin-delete', async (req, res) => {
        try { const body = await readBody(req); sendJson(res, 200, { ok: true, result: await cpFetch('DELETE', `/api/plugins/${Number(body.id)}`) }) }
        catch (error) { sendJson(res, 200, { ok: false, error: String(error?.message ?? error) }) }
      }),
      route('/api/dsh-fleet/plugin-file', async (req, res) => {
        try {
          const id = Number(new URL(req.url ?? '/', 'http://x').searchParams.get('id') ?? 0)
          if (!id) return sendJson(res, 400, { ok: false, error: '缺 id' })
          const { buf, headers } = await cpRaw(`/api/plugins/${id}/file`)
          res.writeHead(200, {
            'content-type': headers.get('content-type') ?? 'application/octet-stream',
            'content-length': String(buf.length),
            'content-disposition': headers.get('content-disposition') ?? `attachment; filename="plugin-${id}.tgz"`,
          })
          res.end(buf)
        } catch (error) { sendJson(res, 200, { ok: false, error: String(error?.message ?? error) }) }
      }),
      route('/api/dsh-fleet/admin/summary', async (_req, res) => {
        if (!controlPlane()) return sendJson(res, 200, { ok: false, error: '未配置团队控制面' })
        try {
          const [quota, daily, byModel] = await Promise.all([
            cpTry('/api/admin/quota', {}), cpTry('/api/admin/usage/daily?days=14', {}), cpTry('/api/admin/usage/by-model?days=30', {}),
          ])
          sendJson(res, 200, { ok: true, currency: quota.currency ?? null, employees: quota.employees ?? [], totals: quota.totals ?? null, daily: daily.days ?? null, byModel: byModel.models ?? null })
        } catch (error) { sendJson(res, 200, { ok: false, error: String(error?.message ?? error) }) }
      }),
      route('/api/dsh-fleet/admin/team', async (_req, res) => {
        if (!controlPlane()) return sendJson(res, 200, { ok: false, error: '未配置团队控制面' })
        try {
          const [employees, policies, quota, daily, byModel, roles, join] = await Promise.all([
            cpGet('/api/admin/employees'), cpGet('/api/admin/policies'), cpTry('/api/admin/quota', {}),
            cpTry('/api/admin/usage/daily?days=14', {}), cpTry('/api/admin/usage/by-model?days=30', {}),
            cpTry('/api/admin/roles', {}), cpTry('/api/admin/join/keys', {}),
          ])
          sendJson(res, 200, {
            ok: true, currency: quota.currency ?? null, controlPlane: controlPlane()?.cp ?? null,
            employees: employees.employees ?? [], policies: policies.policies ?? [], quota: quota.employees ?? [],
            totals: quota.totals ?? null, daily: daily.days ?? null, byModel: byModel.models ?? null,
            join: join.ok ? join : null, roles: roles.roles ?? null, permissions: roles.permissions ?? null,
          })
        } catch (error) { sendJson(res, 200, { ok: false, error: String(error?.message ?? error) }) }
      }),
      route('/api/dsh-fleet/admin/action', async (req, res) => {
        if (!controlPlane()) return sendJson(res, 200, { ok: false, error: '未配置团队控制面' })
        try {
          const body = await readBody(req)
          const handler = ACTIONS[body?.action]
          if (!handler) return sendJson(res, 400, { ok: false, error: `未知操作 ${body?.action}` })
          sendJson(res, 200, { ok: true, action: body.action, result: await handler(body) })
        } catch (error) { sendJson(res, 200, { ok: false, error: String(error?.message ?? error) }) }
      }),
    ]
    const disposers = routes.map((entry) => ctx.webServer.register(entry))
    const kick = setTimeout(() => void sync(), 500)
    const timer = setInterval(() => void sync(), SYNC_INTERVAL_MS)
    return () => { for (const dispose of disposers) dispose(); clearTimeout(kick); clearInterval(timer) }
  }, 'dsh-fleet: team routes')
}

export { writeEnrollment as _writeEnrollment }
