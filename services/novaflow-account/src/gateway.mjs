import crypto from 'node:crypto'
import { estimateHoldForPrice, hold, pointsForPrice, release, settle, InsufficientPointsError } from './points.mjs'
import { sendJson } from './util.mjs'

function estimateTokens(messages) {
  let total = 0
  for (const message of Array.isArray(messages) ? messages : []) {
    total += 4
    const content = message?.content
    if (typeof content === 'string') total += Math.ceil(content.length / 3)
    else if (content !== undefined && content !== null) total += Math.ceil(JSON.stringify(content).length / 3)
  }
  return Math.max(1, total)
}

function number(value, fallback = 0) {
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? n : fallback
}

function usageOf(value) {
  const usage = value && typeof value === 'object' ? value : {}
  return {
    promptTokens: number(usage.prompt_tokens ?? usage.input_tokens),
    completionTokens: number(usage.completion_tokens ?? usage.output_tokens),
    cacheReadTokens: number(usage.prompt_tokens_details?.cached_tokens
      ?? usage.prompt_cache_hit_tokens ?? usage.cache_read_input_tokens),
    cacheWriteTokens: number(usage.cache_creation_input_tokens),
  }
}

function priceOf(db, model) {
  return db.prepare(`SELECT model, input_points_per_million, output_points_per_million,
    cache_read_points_per_million, cache_write_points_per_million, pricing_expr
    FROM model_prices WHERE model = ? AND enabled = 1`).get(model) ?? null
}

function pointsPerUsd(db) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get('points_per_usd')
  const value = Number(row?.value)
  return Number.isFinite(value) && value > 0 ? value : 700
}

function upstreamError(res, status, message) {
  sendJson(res, status, { error: { message, type: 'upstream_error' } })
}

function insufficient(res) {
  sendJson(res, 402, { error: { message: '积分不足，请先充值', type: 'insufficient_points' } })
}

function stripRouting(body) {
  const clean = { ...body }
  delete clean.group
  delete clean.auto_groups
  delete clean.cross_group_retry
  return clean
}

export async function handleChat(db, config, req, res, user) {
  if (!config.relayServiceToken) {
    sendJson(res, 503, { error: { message: '中转站未配置', type: 'gateway_unavailable' } })
    return
  }
  let body
  try {
    const chunks = []
    let size = 0
    for await (const chunk of req) {
      size += chunk.length
      if (size > 20 * 1024 * 1024) {
        sendJson(res, 413, { error: { message: 'request too large', type: 'invalid_request_error' } })
        return
      }
      chunks.push(chunk)
    }
    body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    sendJson(res, 400, { error: { message: 'invalid json', type: 'invalid_request_error' } })
    return
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    sendJson(res, 400, { error: { message: 'invalid request', type: 'invalid_request_error' } })
    return
  }
  const model = String(body.model || '').trim()
  const price = priceOf(db, model)
  if (price === null) {
    sendJson(res, 400, { error: { message: `model not available: ${model}`, type: 'invalid_request_error' } })
    return
  }
  const promptEstimate = estimateTokens(body.messages)
  const maxOutput = Math.max(1, Math.min(Number(body.max_completion_tokens ?? body.max_tokens ?? 1024) || 1024, 100_000))
  const holdPoints = estimateHoldForPrice(price, promptEstimate, maxOutput, pointsPerUsd(db))
  const requestId = crypto.randomUUID()
  let usageId
  try {
    usageId = hold(db, { userId: user.id, points: holdPoints, requestId, model }).usageId
  } catch (error) {
    if (error instanceof InsufficientPointsError) return insufficient(res)
    throw error
  }

  const stream = body.stream === true
  const upstreamBody = stripRouting(body)
  if (stream) {
    upstreamBody.stream_options = { ...(upstreamBody.stream_options || {}), include_usage: true }
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 300_000)
  let settled = false
  const finish = (points, usage) => {
    if (settled) return
    settled = true
    try {
      settle(db, {
        userId: user.id, usageId, points,
        promptTokens: usage.promptTokens, completionTokens: usage.completionTokens,
        cacheReadTokens: usage.cacheReadTokens, cacheWriteTokens: usage.cacheWriteTokens,
      })
    } catch (error) {
      console.error('[gateway] settle failed', error)
      try { release(db, { userId: user.id, usageId }) } catch (releaseError) {
        console.error('[gateway] release after settle failure failed', releaseError)
      }
    }
  }
  const fail = () => {
    if (settled) return
    settled = true
    try { release(db, { userId: user.id, usageId }) } catch (error) { console.error('[gateway] release failed', error) }
  }

  let upstream
  try {
    upstream = await fetch(`${config.relayBaseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${config.relayServiceToken}`,
        'content-type': 'application/json',
        accept: stream ? 'text/event-stream' : 'application/json',
      },
      body: JSON.stringify(upstreamBody),
      signal: controller.signal,
    })
  } catch (error) {
    clearTimeout(timer)
    fail()
    upstreamError(res, 502, error?.name === 'AbortError' ? 'upstream timeout' : 'upstream unavailable')
    return
  }

  if (!upstream.ok) {
    clearTimeout(timer)
    fail()
    const text = await upstream.text().catch(() => '')
    let parsed = null
    try { parsed = JSON.parse(text) } catch { /* plain text */ }
    if (parsed && typeof parsed === 'object') {
      sendJson(res, upstream.status, parsed)
    } else {
      upstreamError(res, upstream.status, text.slice(0, 500) || 'upstream error')
    }
    return
  }

  if (!stream) {
    let json
    try {
      json = await upstream.json()
    } catch {
      clearTimeout(timer)
      fail()
      upstreamError(res, 502, 'invalid upstream response')
      return
    }
    clearTimeout(timer)
    const usage = usageOf(json.usage)
    finish(pointsForPrice(price, usage, pointsPerUsd(db)), usage)
    sendJson(res, 200, json)
    return
  }

  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  })
  let buffer = ''
  let usage = { promptTokens: 0, completionTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
  let completionChars = 0
  let closed = false
  const decoder = new TextDecoder('utf-8')
  res.on('close', () => {
    if (!res.writableEnded) {
      closed = true
      controller.abort()
    }
  })
  const consume = (text) => {
    buffer += text
    let index
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).replace(/\r$/u, '')
      buffer = buffer.slice(index + 1)
      if (!line.startsWith('data:')) continue
      const data = line.slice(5).trim()
      if (!data || data === '[DONE]') continue
      try {
        const value = JSON.parse(data)
        if (value.usage) usage = usageOf(value.usage)
        const delta = value.choices?.[0]?.delta?.content
        if (typeof delta === 'string') completionChars += delta.length
      } catch { /* ignore keepalive or partial data */ }
    }
  }
  try {
    for await (const chunk of upstream.body) {
      if (closed) break
      res.write(chunk)
      consume(decoder.decode(chunk, { stream: true }))
    }
    if (buffer) consume('\n')
    if (!res.writableEnded) res.end()
    clearTimeout(timer)
    if (closed) {
      fail()
      return
    }
    if (usage.promptTokens === 0 && usage.completionTokens === 0) {
      usage = {
        promptTokens: promptEstimate,
        completionTokens: Math.max(1, Math.ceil(completionChars / 3)),
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      }
    }
    finish(pointsForPrice(price, usage, pointsPerUsd(db)), usage)
  } catch (error) {
    clearTimeout(timer)
    if (!res.writableEnded) res.end()
    fail()
    console.error('[gateway] stream failed', error?.message || error)
  }
}
