import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createApp } from '../src/server.mjs'
import { openDb } from '../src/db.mjs'
import { tempDbPath, testConfig } from './helpers.mjs'

test('internal device token, authorize, settle and models routes', async () => {
  const config = testConfig({ dbPath: tempDbPath(), publicBaseUrl: 'http://127.0.0.1' })
  const db = openDb(config.dbPath, config)
  const { server } = createApp(config, db)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  config.publicBaseUrl = base
  const internal = { 'x-internal-token': 'test-internal', 'content-type': 'application/json' }
  try {
    const created = await fetch(`${base}/admin/api/users`, {
      method: 'POST',
      headers: { 'x-admin-key': 'test-admin', 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'device-api', password: 'secret-password', display_name: 'Device API' }),
    }).then(response => response.json())
    const userId = created.user.id
    await fetch(`${base}/admin/api/points`, {
      method: 'POST',
      headers: { 'x-admin-key': 'test-admin', 'content-type': 'application/json' },
      body: JSON.stringify({ user_id: userId, delta: 1000, note: 'test' }),
    })
    const tokenResponse = await fetch(`${base}/admin/api/device-tokens`, {
      method: 'POST',
      headers: { 'x-admin-key': 'test-admin', 'content-type': 'application/json' },
      body: JSON.stringify({ user_id: userId, name: 'dsh-device', model_limits_enabled: true, model_limits: ['DeepSeek V4.1 Flash 1017 Eco'] }),
    }).then(response => response.json())
    const token = tokenResponse.token.token
    assert.match(token, /^nf_dt_/u)

    const introspected = await fetch(`${base}/internal/introspect`, {
      method: 'POST', headers: internal, body: JSON.stringify({ token }),
    }).then(response => response.json())
    assert.equal(introspected.ok, true)
    assert.equal(introspected.user_id, userId)
    assert.equal(introspected.device_token_id, tokenResponse.token.id)

    const models = await fetch(`${base}/internal/models?user_id=${userId}&device_token_id=${tokenResponse.token.id}`, {
      headers: internal,
    }).then(response => response.json())
    assert.deepEqual(models.models.map(item => item.model), ['DeepSeek V4.1 Flash 1017 Eco'])

    const authorized = await fetch(`${base}/internal/authorize`, {
      method: 'POST',
      headers: internal,
      body: JSON.stringify({
        user_id: userId, model: 'DeepSeek V4.1 Flash 1017 Eco',
        prompt_tokens: 10, max_tokens: 100, device_token_id: tokenResponse.token.id,
      }),
    }).then(response => response.json())
    assert.equal(authorized.ok, true)
    assert.ok(authorized.hold_id > 0)

    const settled = await fetch(`${base}/internal/settle`, {
      method: 'POST',
      headers: internal,
      body: JSON.stringify({ hold_id: authorized.hold_id, usage: { promptTokens: 10, completionTokens: 5 } }),
    }).then(response => response.json())
    assert.equal(settled.ok, true)
    assert.ok(settled.points >= 1)

    const verify = await fetch(`${base}/internal/verify-login`, {
      method: 'POST', headers: internal,
      body: JSON.stringify({ username: 'device-api', password: 'secret-password' }),
    }).then(response => response.json())
    assert.equal(verify.ok, true)
    assert.equal(verify.user.id, userId)
  } finally {
    await new Promise(resolve => server.close(resolve))
    db.close()
  }
})
