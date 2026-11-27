import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createApp } from '../src/server.mjs'
import { openDb } from '../src/db.mjs'
import { zpaySign } from '../src/zpay.mjs'
import { tempDbPath, testConfig } from './helpers.mjs'

test('New API-compatible facade: login, refresh, catalog, pay and notify', async () => {
  const config = testConfig({ dbPath: tempDbPath(), publicBaseUrl: 'http://127.0.0.1' })
  const db = openDb(config.dbPath, config)
  const { server } = createApp(config, db)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  config.publicBaseUrl = base
  try {
    const status = await fetch(`${base}/api/status`).then(response => response.json())
    assert.equal(status.success, true)
    assert.equal(status.data.quota_display_type, 'CUSTOM')
    assert.equal(status.data.custom_currency_symbol, '积分')

    const denied = await fetch(`${base}/admin/api/users`)
    assert.equal(denied.status, 403)

    const created = await fetch(`${base}/admin/api/users`, {
      method: 'POST',
      headers: { 'x-admin-key': 'test-admin', 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'alice', password: 'secret-password', display_name: 'Alice' }),
    })
    assert.equal(created.status, 200)

    const login = await fetch(`${base}/sign-in`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ username: 'alice', password: 'secret-password' }),
      redirect: 'manual',
    })
    assert.equal(login.status, 302)
    const setCookie = login.headers.getSetCookie?.()[0] ?? login.headers.get('set-cookie')
    assert.match(setCookie, /^new_api_refresh=/u)
    const cookie = setCookie.split(';', 1)[0]

    const refresh = await fetch(`${base}/api/user/auth/refresh`, {
      method: 'POST', headers: { cookie },
    })
    assert.equal(refresh.status, 200)
    const grant = await refresh.json()
    assert.equal(grant.success, true)
    assert.equal(grant.data.user.username, 'alice')
    assert.match(grant.data.session.sid, /^[0-9a-f-]{36}$/u)
    const token = grant.data.access_token

    const self = await fetch(`${base}/api/user/self`, {
      headers: { authorization: `Bearer ${token}` },
    }).then(response => response.json())
    assert.equal(self.success, true)
    assert.equal(self.data.quota, 0)

    const pricing = await fetch(`${base}/api/pricing`).then(response => response.json())
    assert.equal(pricing.success, true)
    assert.ok(pricing.data.some(row => row.model_name === 'DeepSeek V4.1 Flash 1017 Eco'))

    const info = await fetch(`${base}/api/user/topup/info`, {
      headers: { authorization: `Bearer ${token}` },
    }).then(response => response.json())
    assert.deepEqual(info.data.amount_options, [1500, 3600])

    const pay = await fetch(`${base}/api/user/pay`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ amount: 1500, payment_method: 'alipay' }),
    }).then(response => response.json())
    assert.equal(pay.message, 'success')
    assert.equal(pay.data.money, '39.90')

    const params = {
      pid: pay.data.pid,
      trade_no: 'TRADE-1',
      out_trade_no: pay.data.out_trade_no,
      type: pay.data.type,
      name: pay.data.name,
      money: pay.data.money,
      trade_status: 'TRADE_SUCCESS',
    }
    params.sign = zpaySign(params, 'test-key')
    params.sign_type = 'MD5'
    const notify = await fetch(`${base}/zpay/notify`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(params),
    })
    assert.equal(notify.status, 200)
    assert.equal(await notify.text(), 'success')

    const after = await fetch(`${base}/api/user/self`, {
      headers: { authorization: `Bearer ${token}` },
    }).then(response => response.json())
    assert.equal(after.data.quota, 1500)
  } finally {
    await new Promise(resolve => server.close(resolve))
    db.close()
  }
})
