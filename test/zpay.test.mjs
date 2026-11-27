import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openDb } from '../src/db.mjs'
import { createUser, hashPassword } from '../src/auth.mjs'
import { createOrder, handleNotify, orderState, zpaySign, zpayVerify } from '../src/zpay.mjs'
import { wallet } from '../src/points.mjs'
import { tempDbPath, testConfig } from './helpers.mjs'

async function setup() {
  const config = testConfig()
  const db = openDb(tempDbPath(), config)
  const hash = await hashPassword('secret-password')
  const user = createUser(db, { username: 'payer', passwordHash: hash })
  return { config, db, user }
}

function notifyParams(order, overrides = {}) {
  const params = {
    pid: '1001',
    trade_no: 'TRADE-1',
    out_trade_no: order.outTradeNo,
    type: 'alipay',
    name: order.package.name,
    money: order.package.money,
    trade_status: 'TRADE_SUCCESS',
    ...overrides,
  }
  params.sign = zpaySign(params, 'test-key')
  params.sign_type = 'MD5'
  return params
}

test('signs and verifies a ZPay callback', () => {
  const params = { pid: '1001', money: '4.00', trade_status: 'TRADE_SUCCESS' }
  const sign = zpaySign(params, 'test-key')
  assert.equal(zpayVerify({ ...params, sign, sign_type: 'MD5' }, 'test-key'), true)
  assert.equal(zpayVerify({ ...params, sign: '0'.repeat(32) }, 'test-key'), false)
})

test('creates an order and credits points exactly once', async () => {
  const { config, db, user } = await setup()
  const order = createOrder(db, config, { userId: user.id, amount: 1500, method: 'alipay', ip: '127.0.0.1' })
  assert.equal(order.points, 1500)
  assert.equal(order.fields.money, '39.90')
  assert.equal(orderState(db, user.id, order.outTradeNo), 'pending')

  const result = handleNotify(db, config, notifyParams(order))
  assert.equal(result.ok, true)
  assert.equal(wallet(db, user.id).balance, 1500)
  assert.equal(orderState(db, user.id, order.outTradeNo), 'success')

  const duplicate = handleNotify(db, config, notifyParams(order))
  assert.equal(duplicate.duplicate, true)
  assert.equal(wallet(db, user.id).balance, 1500)
  db.close()
})

test('rejects an amount mismatch', async () => {
  const { config, db, user } = await setup()
  const order = createOrder(db, config, { userId: user.id, amount: 1500, method: 'alipay', ip: '127.0.0.1' })
  assert.throws(
    () => handleNotify(db, config, notifyParams(order, { money: '5.00' })),
    (error) => error.code === 'amount_mismatch',
  )
  assert.equal(wallet(db, user.id).balance, 0)
  db.close()
})
