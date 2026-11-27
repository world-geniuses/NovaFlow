import assert from 'node:assert/strict'
import http from 'node:http'
import { test } from 'node:test'
import { createApp } from '../src/server.mjs'
import { openDb } from '../src/db.mjs'
import { tempDbPath, testConfig } from './helpers.mjs'

function fakeUpstream() {
  return http.createServer(async (req, res) => {
    if (req.url !== '/v1/chat/completions') {
      res.writeHead(404)
      res.end()
      return
    }
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw)
    assert.equal(req.headers.authorization, 'Bearer test-upstream')
    if (body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: {"id":"x","choices":[{"delta":{"content":"hi"}}]}\n\n')
      res.write('data: {"id":"x","choices":[],"usage":{"prompt_tokens":10,"completion_tokens":5}}\n\n')
      res.write('data: [DONE]\n\n')
      res.end()
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ id: 'x', choices: [{ message: { content: 'hi' } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }))
  })
}

async function login(base) {
  const login = await fetch(`${base}/sign-in`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ username: 'alice', password: 'secret-password' }),
    redirect: 'manual',
  })
  const setCookie = login.headers.getSetCookie?.()[0] ?? login.headers.get('set-cookie')
  const cookie = setCookie.split(';', 1)[0]
  const refresh = await fetch(`${base}/api/user/auth/refresh`, { method: 'POST', headers: { cookie } })
  const grant = await refresh.json()
  return grant.data.access_token
}

test('proxies Chat Completions and settles points for both modes', async () => {
  const upstream = fakeUpstream()
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  const config = testConfig({ dbPath: tempDbPath(), publicBaseUrl: 'http://127.0.0.1' })
  config.relayBaseUrl = `http://127.0.0.1:${upstream.address().port}`
  const db = openDb(config.dbPath, config)
  const { server } = createApp(config, db)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  config.publicBaseUrl = base
  try {
    await fetch(`${base}/admin/api/users`, {
      method: 'POST',
      headers: { 'x-admin-key': 'test-admin', 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'alice', password: 'secret-password', display_name: 'Alice' }),
    })
    const token = await login(base)
    await fetch(`${base}/admin/api/points`, {
      method: 'POST',
      headers: { 'x-admin-key': 'test-admin', 'content-type': 'application/json' },
      body: JSON.stringify({ user_id: 1, delta: 100, note: 'test' }),
    })
    const self = () => fetch(`${base}/api/user/self`, { headers: { authorization: `Bearer ${token}` } })
      .then(response => response.json())
    assert.equal((await self()).data.quota, 100)

    const chat = await fetch(`${base}/pg/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'DeepSeek V4.1 Flash 1017 Eco', messages: [{ role: 'user', content: 'hi' }], max_tokens: 100 }),
    })
    assert.equal(chat.status, 200)
    assert.equal((await chat.json()).usage.completion_tokens, 5)
    assert.equal((await self()).data.quota, 99)

    const stream = await fetch(`${base}/pg/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'DeepSeek V4.1 Flash 1017 Eco', messages: [{ role: 'user', content: 'hi' }], max_tokens: 100, stream: true }),
    })
    assert.equal(stream.status, 200)
    const text = await stream.text()
    assert.match(text, /\[DONE\]/u)
    assert.equal((await self()).data.quota, 98)
  } finally {
    await new Promise(resolve => server.close(resolve))
    await new Promise(resolve => upstream.close(resolve))
    db.close()
  }
})
