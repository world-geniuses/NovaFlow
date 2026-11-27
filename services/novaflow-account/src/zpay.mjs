import crypto from 'node:crypto'
import { audit, withTransaction } from './db.mjs'
import { creditLocked } from './points.mjs'
import { createTeam, grantMonthly, grantTeamPoints, renewTeam } from './teams.mjs'
import { centsToMoney, nowSec, parseMoneyToCents } from './util.mjs'

export class ZPayError extends Error {
  constructor(code, status = 400) {
    super(code)
    this.code = code
    this.status = status
  }
}

export function zpayEnabled(config) {
  return Boolean(config.zpay.pid && config.zpay.key)
}

export function zpaySign(params, key) {
  const pairs = []
  for (const name of Object.keys(params || {})) {
    if (name === 'sign' || name === 'sign_type') continue
    const value = params[name]
    if (value === undefined || value === null) continue
    const text = String(value)
    if (text === '') continue
    pairs.push([name, text])
  }
  pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  const plain = pairs.map(([name, value]) => `${name}=${value}`).join('&') + String(key || '')
  return crypto.createHash('md5').update(plain, 'utf8').digest('hex').toLowerCase()
}

export function zpayVerify(params, key) {
  const got = String(params?.sign || '').trim().toLowerCase()
  if (!/^[0-9a-f]{32}$/u.test(got)) return false
  const want = zpaySign(params, key)
  return crypto.timingSafeEqual(Buffer.from(want, 'hex'), Buffer.from(got, 'hex'))
}

export function findPackage(config, amount) {
  const value = Number(amount)
  if (!Number.isSafeInteger(value) || value < 1 || value > 1_000_000) return null
  return config.packages.find(item => Number(item.points) === value)
    ?? config.packages.find(item => Number(item.money) === value)
    ?? null
}

export function quote(config, amount) {
  return findPackage(config, amount)?.money ?? null
}

export function createOrder(db, config, { userId, amount, method, ip }) {
  const item = findPackage(config, amount)
  if (item === null) throw new ZPayError('invalid_amount')
  if (!['alipay', 'wxpay'].includes(method)) throw new ZPayError('invalid_method')
  if (!zpayEnabled(config)) throw new ZPayError('payment_disabled', 503)
  const outTradeNo = `NFA${Date.now()}${crypto.randomBytes(5).toString('hex')}`
  const amountCents = parseMoneyToCents(item.money)
  if (amountCents === null) throw new ZPayError('invalid_amount')
  const now = nowSec()
  const validDays = Number(item.days) || 0
  db.prepare(`INSERT INTO orders
    (out_trade_no, user_id, amount_cents, points, valid_days, status, provider, payment_method, created_at)
    VALUES (?, ?, ?, ?, ?, 'pending', 'zpay', ?, ?)`).run(
    outTradeNo, userId, amountCents, item.points, validDays, method, now,
  )
  audit(db, { actorUserId: userId, action: 'order.create', targetType: 'order', targetId: outTradeNo, detail: `points=${item.points}`, ip })
  const fields = {
    pid: config.zpay.pid,
    type: method,
    out_trade_no: outTradeNo,
    notify_url: `${config.publicBaseUrl}/zpay/notify`,
    return_url: `${config.publicBaseUrl}/zpay/return`,
    name: item.name,
    money: item.money,
  }
  fields.sign = zpaySign(fields, config.zpay.key)
  fields.sign_type = 'MD5'
  return {
    outTradeNo,
    points: item.points,
    package: item,
    payUrl: `${config.zpay.gateway}/submit.php`,
    fields,
  }
}

export function createTeamPlanOrder(db, config, { userId, method, ip }) {
  if (!['alipay', 'wxpay'].includes(method)) throw new ZPayError('invalid_method')
  if (!zpayEnabled(config)) throw new ZPayError('payment_disabled', 503)
  const outTradeNo = `NFT${Date.now()}${crypto.randomBytes(5).toString('hex')}`
  const now = nowSec()
  db.prepare(`INSERT INTO orders
    (out_trade_no, user_id, amount_cents, points, valid_days, kind, status, provider, payment_method, created_at)
    VALUES (?, ?, 199900, 0, 365, 'team_plan', 'pending', 'zpay', ?, ?)`).run(outTradeNo, userId, method, now)
  audit(db, { actorUserId: userId, action: 'team_plan.create', targetType: 'order', targetId: outTradeNo, ip })
  const fields = {
    pid: config.zpay.pid, type: method, out_trade_no: outTradeNo,
    notify_url: `${config.publicBaseUrl}/zpay/notify`, return_url: `${config.publicBaseUrl}/zpay/return`,
    name: 'NovaFlow 团队版 1999/年', money: '1999.00',
  }
  fields.sign = zpaySign(fields, config.zpay.key)
  fields.sign_type = 'MD5'
  return { outTradeNo, points: 0, package: { name: fields.name, money: fields.money, points: 0 }, payUrl: `${config.zpay.gateway}/submit.php`, fields }
}

export function createTeamTopupOrder(db, config, { teamId, userId, amount, method, ip }) {
  const item = findPackage(config, amount)
  if (item === null) throw new ZPayError('invalid_amount')
  if (!['alipay', 'wxpay'].includes(method)) throw new ZPayError('invalid_method')
  if (!zpayEnabled(config)) throw new ZPayError('payment_disabled', 503)
  const outTradeNo = `NTT${Date.now()}${crypto.randomBytes(5).toString('hex')}`
  const amountCents = parseMoneyToCents(item.money)
  if (amountCents === null) throw new ZPayError('invalid_amount')
  const now = nowSec()
  db.prepare(`INSERT INTO orders
    (out_trade_no, user_id, amount_cents, points, valid_days, kind, team_id, status, provider, payment_method, created_at)
    VALUES (?, ?, ?, ?, ?, 'team_points', ?, 'pending', 'zpay', ?, ?)`).run(
    outTradeNo, userId, amountCents, item.points, Number(item.days) || 0, teamId, method, now,
  )
  audit(db, { actorUserId: userId, action: 'team_topup.create', targetType: 'order', targetId: outTradeNo, ip })
  const fields = {
    pid: config.zpay.pid, type: method, out_trade_no: outTradeNo,
    notify_url: `${config.publicBaseUrl}/zpay/notify`, return_url: `${config.publicBaseUrl}/zpay/return`,
    name: `团队积分 ${item.name}`, money: item.money,
  }
  fields.sign = zpaySign(fields, config.zpay.key)
  fields.sign_type = 'MD5'
  return { outTradeNo, points: item.points, package: item, payUrl: `${config.zpay.gateway}/submit.php`, fields }
}

export function handleNotify(db, config, params, { ip = null } = {}) {
  if (!zpayVerify(params, config.zpay.key)) throw new ZPayError('invalid_sign')
  if (String(params.pid) !== String(config.zpay.pid)) throw new ZPayError('invalid_pid')
  if (String(params.trade_status) !== 'TRADE_SUCCESS') throw new ZPayError('not_success')
  const outTradeNo = String(params.out_trade_no || '').trim()
  if (!/^[A-Za-z0-9_-]{1,128}$/u.test(outTradeNo)) throw new ZPayError('invalid_order')
  const order = db.prepare('SELECT * FROM orders WHERE out_trade_no = ?').get(outTradeNo)
  if (order === undefined) throw new ZPayError('order_not_found', 404)
  const paidCents = parseMoneyToCents(params.money)
  if (paidCents === null || paidCents !== Number(order.amount_cents)) throw new ZPayError('amount_mismatch')
  if (order.status === 'paid') return { ok: true, duplicate: true, order }
  if (order.status !== 'pending') throw new ZPayError('order_not_pending')

  const now = nowSec()
  const markPaid = () => db.prepare(`UPDATE orders SET status = 'paid', paid_at = ?, provider_trade_no = ?, raw_notify = ?
    WHERE out_trade_no = ? AND status = 'pending'`).run(
    now, String(params.trade_no || ''), JSON.stringify(params), outTradeNo,
  ).changes
  if (order.kind === 'team_plan') {
    if (markPaid() === 0) return { ok: true, duplicate: true, order }
    let team = db.prepare('SELECT * FROM teams WHERE owner_user_id = ?').get(order.user_id)
    team = team
      ? renewTeam(db, { teamId: team.id, expiresAt: now + 365 * 86400 })
      : createTeam(db, { ownerUserId: Number(order.user_id), name: '我的团队', expiresAt: now + 365 * 86400 })
    grantMonthly(db, {
      teamId: team.id, period: new Date(now * 1000).toISOString().slice(0, 7),
      points: 1000, validDays: 30,
    })
    audit(db, { actorUserId: Number(order.user_id), action: 'team_plan.paid', targetType: 'team', targetId: String(team.id), ip })
    return { ok: true, order, team }
  }
  if (order.kind === 'team_points') {
    if (markPaid() === 0) return { ok: true, duplicate: true, order }
    const credit = grantTeamPoints(db, {
      teamId: Number(order.team_id), points: Number(order.points),
      expiresAt: Number(order.valid_days) > 0 ? now + Number(order.valid_days) * 86400 : null,
      source: 'team_topup', refId: outTradeNo, idempotencyKey: `zpay:${outTradeNo}`,
    })
    audit(db, { actorUserId: Number(order.user_id), action: 'team_topup.paid', targetType: 'team', targetId: String(order.team_id), ip })
    return { ok: true, order, balance: credit.balance }
  }
  return withTransaction(db, () => {
    if (markPaid() === 0) return { ok: true, duplicate: true, order }
    const credit = creditLocked(db, {
      userId: Number(order.user_id),
      points: Number(order.points),
      kind: 'topup',
      refType: 'order',
      refId: outTradeNo,
      note: `ZPay ${centsToMoney(Number(order.amount_cents))} CNY`,
      idempotencyKey: `zpay:${outTradeNo}`,
      expiresAt: Number(order.valid_days) > 0 ? now + Number(order.valid_days) * 86400 : null,
    })
    audit(db, {
      actorUserId: Number(order.user_id),
      action: 'order.paid',
      targetType: 'order',
      targetId: outTradeNo,
      detail: `points=${order.points} balance=${credit.balance}`,
      ip,
    })
    return { ok: true, duplicate: credit.duplicate, order, balance: credit.balance }
  })
}

export function orderState(db, userId, tradeNo) {
  const row = db.prepare('SELECT status FROM orders WHERE out_trade_no = ? AND user_id = ?').get(tradeNo, userId)
  if (row === undefined) return 'failed'
  if (row.status === 'paid') return 'success'
  if (row.status === 'pending') return 'pending'
  return 'failed'
}

export function topUpItems(db, userId, page = 1, size = 20) {
  const limit = Math.max(1, Math.min(Number(size) || 20, 100))
  const offset = Math.max(0, (Math.max(1, Number(page) || 1) - 1) * limit)
  const rows = db.prepare(`SELECT out_trade_no, amount_cents, points, status, payment_method,
      created_at, paid_at FROM orders WHERE user_id = ? ORDER BY id DESC LIMIT ? OFFSET ?`).all(userId, limit, offset)
  return rows.map(row => ({
    trade_no: row.out_trade_no,
    status: row.status === 'paid' ? 'success' : row.status === 'pending' ? 'pending' : 'failed',
    amount: Number(row.points),
    money: centsToMoney(Number(row.amount_cents)),
    points: Number(row.points),
    payment_method: row.payment_method,
    create_time: Number(row.created_at),
    complete_time: row.paid_at === null ? 0 : Number(row.paid_at),
  }))
}

export function returnPage({ status, points, balance }) {
  const title = status === 'success' ? '支付成功' : '支付确认中'
  const detail = status === 'success'
    ? `已到账 ${points} 积分，当前余额 ${balance} 积分。`
    : '支付结果还在确认中，请稍后刷新订单状态。'
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · NovaFlow</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f6f6f7;color:#111;
font:15px/1.7 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
main{max-width:520px;padding:32px;border:1px solid #e5e5e5;border-radius:16px;background:#fff}
h1{font-size:22px;margin:0 0 12px}p{margin:0;color:#555}</style></head>
<body><main><h1>${title}</h1><p>${detail}</p></main></body></html>`
}
