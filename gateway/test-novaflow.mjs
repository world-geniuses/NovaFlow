import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGateway } from './src/server.mjs';
import { NovaFlowClient } from './src/novaflow.mjs';

let pass = 0;
let fail = 0;
const t = async (name, fn) => {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    pass++;
  } catch (e) {
    console.log(`  ✗ ${name}\n     ${e.message.split('\n')[0]}`);
    fail++;
  }
};

const calls = [];
const account = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  let body = '';
  for await (const chunk of req) body += chunk;
  calls.push({ path: url.pathname, body });
  const send = (status, value) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(value));
  };
  if (url.pathname === '/internal/introspect') {
    send(200, {
      ok: true, user_id: 1, username: 'alice', display_name: 'Alice',
      device_token_id: 5, model_limits: ['DeepSeek V4.1 Flash 1017 Eco'], model_limits_enabled: true,
    });
    return;
  }
  if (url.pathname === '/internal/models') {
    send(200, { ok: true, models: [{ model: 'DeepSeek V4.1 Flash 1017 Eco' }] });
    return;
  }
  if (url.pathname === '/internal/authorize') {
    send(200, { ok: true, hold_id: 42, hold_points: 1, model: 'DeepSeek V4.1 Flash 1017 Eco', pricing_version: '1' });
    return;
  }
  if (url.pathname === '/internal/settle') {
    send(200, { ok: true, points: 1, balance: 99 });
    return;
  }
  if (url.pathname === '/internal/release') {
    send(200, { ok: true, released: true });
    return;
  }
  send(404, { error: 'not_found' });
});
await new Promise((resolve) => account.listen(0, '127.0.0.1', resolve));

const upstream = http.createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({
    id: 'x', choices: [{ message: { content: 'hi' } }],
    usage: { prompt_tokens: 10, completion_tokens: 5 },
  }));
});
await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));

const dir = mkdtempSync(path.join(os.tmpdir(), 'fleet-novaflow-'));
const gw = createGateway({
  dbPath: path.join(dir, 'gateway.db'),
  adminToken: 'admin',
  log: () => {},
  novaflow: new NovaFlowClient({
    baseUrl: `http://127.0.0.1:${account.address().port}`,
    internalToken: 'test-internal',
  }),
});
gw.store.createChannel({
  name: 'fake-upstream',
  baseURL: `http://127.0.0.1:${upstream.address().port}/v1`,
  apiKey: 'upstream-key',
  models: ['DeepSeek V4.1 Flash 1017 Eco'],
  group: 'default',
});
const addr = await gw.listen(0, '127.0.0.1');
const base = `http://127.0.0.1:${addr.port}`;

await t('models come from NovaFlow', async () => {
  const res = await fetch(`${base}/v1/models`, { headers: { authorization: 'Bearer nf_dt_test' } });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body.data.map((item) => item.id), ['DeepSeek V4.1 Flash 1017 Eco']);
});

await t('chat authorizes, routes and settles through NovaFlow', async () => {
  const res = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: 'Bearer nf_dt_test', 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'DeepSeek V4.1 Flash 1017 Eco',
      messages: [{ role: 'user', content: 'hi' }],
      max_tokens: 100,
    }),
  });
  const text = await res.text();
  assert.equal(res.status, 200, text);
  const body = JSON.parse(text);
  assert.equal(body.usage.completion_tokens, 5);
  const authorize = calls.find((item) => item.path === '/internal/authorize');
  assert.ok(authorize, JSON.stringify(calls));
  assert.equal(JSON.parse(authorize.body).device_token_id, 5);
  for (let i = 0; i < 50 && !calls.some((item) => item.path === '/internal/settle'); i++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const settle = calls.find((item) => item.path === '/internal/settle');
  assert.ok(settle, JSON.stringify(calls));
  assert.equal(JSON.parse(settle.body).hold_id, 42);
  assert.equal(JSON.parse(settle.body).usage.completionTokens, 5);
});

await t('a model outside NovaFlow limits is rejected', async () => {
  const res = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: 'Bearer nf_dt_test', 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'Kimi K3.1 Pro',
      messages: [{ role: 'user', content: 'hi' }],
    }),
  });
  assert.equal(res.status, 403);
});

await new Promise((resolve) => gw.close().then(resolve));
await new Promise((resolve) => account.close(resolve));
await new Promise((resolve) => upstream.close(resolve));
rmSync(dir, { recursive: true, force: true });
console.log(`\n结果：${pass} 通过${fail ? ` / ${fail} 失败` : ''}`);
if (fail) process.exitCode = 1;
