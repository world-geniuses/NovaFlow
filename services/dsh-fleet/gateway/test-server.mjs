// 端到端：真请求 → 准入 → 上游 → 计费 → 扣额度 → 落日志。
// 上游是进程内的假上游，所以不花任何真实额度。
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGateway } from './src/server.mjs';
import { quotaFor } from './src/pricing.mjs';
import { estimatePromptTokens } from './src/metering.mjs';
import { routeChannels } from './src/admission.mjs';

let pass = 0;
const t = async (name, fn) => {
  try { await fn(); console.log(`  ✓ ${name}`); pass++; }
  catch (e) { console.log(`  ✗ ${name}\n     ${e.message.split('\n')[0]}`); process.exitCode = 1; }
};

// 固定价：不随时段变化，端到端断言才好写；峰谷逻辑由 test-pricing 覆盖
const STANDARD = 'tier("standard", p * 1 + c * 2)';
const TIERED = 'weekday("UTC") >= 1 && weekday("UTC") <= 5 && ((hour("UTC") >= 1 && hour("UTC") < 4) || (hour("UTC") >= 6 && hour("UTC") < 10))'
  + ' ? tier("peak", p * 0.3 + c * 1.2) : tier("off_peak", p * 0.15 + c * 0.6)';

const SSE_LINES = [
  'data: {"id":"c1","choices":[{"index":0,"delta":{"role":"assistant","content":""},"finish_reason":null}]}',
  'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"收到"},"finish_reason":null}]}',
  'data: {"id":"c1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
  'data: {"id":"c1","choices":[],"usage":{"prompt_tokens":1200,"completion_tokens":300,"total_tokens":1500,"prompt_cache_hit_tokens":800}}',
  'data: [DONE]',
];
const SSE_BODY = SSE_LINES.map((l) => l + '\n\n').join('');
const USAGE = { promptTokens: 1200, completionTokens: 300, cacheTokens: 800, cacheWriteTokens: 0 };

const upstream = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    if (body.model === 'boom') {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: '上游炸了' } }));
      return;
    }
    if (body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      res.end(SSE_BODY);
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: 'c2', model: body.model,
      choices: [{ index: 0, message: { role: 'assistant', content: '收到' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1200, completion_tokens: 300, total_tokens: 1500, prompt_cache_hit_tokens: 800 },
    }));
  });
});
await new Promise((r) => upstream.listen(0, '127.0.0.1', r));

const dir = mkdtempSync(path.join(os.tmpdir(), 'fleet-gateway-e2e-'));
const gw = createGateway({ dbPath: path.join(dir, 'gw.db'), log: () => {} });
const { store } = gw;

// ── 夹具 ──
const user = store.createUser({ username: 'wangwu', password: 'Df!wangwu', displayName: '王五', quota: 10_000_000 });
store.setOption('model_pricing', {
  'deepseek-flash': STANDARD,
  'tiered-flash': TIERED,
  'boom': STANDARD,                 // 配了价，用来演上游 500
  'ghost-model': STANDARD,          // 配了价、白名单里也有，但没有任何渠道提供
});
const token = store.createToken({
  userId: user.id, name: 'dsh-fleet:wangwu:fleet-mac',
  modelLimits: ['deepseek-flash', 'tiered-flash', 'ghost-model', 'boom'],
  modelLimitsEnabled: true, remainQuota: 10_000_000,
});
store.createChannel({
  name: 'fake-upstream', baseURL: `http://127.0.0.1:${upstream.address().port}`, apiKey: 'sk-channel',
  models: ['deepseek-flash', 'tiered-flash', 'boom'],
});

const addr = await gw.listen(0, '127.0.0.1');
const base = `http://127.0.0.1:${addr.port}`;
const auth = { authorization: `Bearer ${token.key}` };
const call = (body, headers = auth) => fetch(`${base}/v1/chat/completions`, {
  method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
});
const quotaOf = () => store.getUser(user.id).quota;
const lastLog = () => store.listLogs({ username: 'wangwu', pageSize: 1 }).items[0];

console.log('① 健康检查与模型目录');
await t('GET /health 200', async () => assert.equal((await fetch(`${base}/health`)).status, 200));
await t('GET /v1/models 无令牌 → 401', async () => assert.equal((await fetch(`${base}/v1/models`)).status, 401));
await t('GET /v1/models 带令牌 → 白名单 ∩ 渠道', async () => {
  const r = await fetch(`${base}/v1/models`, { headers: auth });
  assert.equal(r.status, 200);
  const ids = (await r.json()).data.map((m) => m.id).sort();
  // ghost-model 白名单里有、但没有任何渠道提供 → 不该出现（前端才不会显示点了就报错的模型）
  assert.deepEqual(ids, ['boom', 'deepseek-flash', 'tiered-flash']);
});

console.log('\n② 流式请求：字节透传 + 计费 + 落库');
const before = quotaOf();
const sres = await call({ model: 'deepseek-flash', stream: true, messages: [{ role: 'user', content: '你好' }] });
const sbody = await sres.text();
await t('HTTP 200 且字节与上游完全一致', () => {
  assert.equal(sres.status, 200);
  assert.match(sres.headers.get('content-type'), /event-stream/);
  assert.equal(sbody, SSE_BODY);
});
const expected = quotaFor({
  expr: STANDARD, usage: { p: USAGE.promptTokens - USAGE.cacheTokens, cr: USAGE.cacheTokens, c: USAGE.completionTokens, cc: 0, len: USAGE.promptTokens },
}).quota;
await t(`扣了正确的额度（期望 ${expected}）`, () => assert.equal(before - quotaOf(), expected));
await t('日志里有四桶、档位、分组倍率', () => {
  const log = lastLog();
  assert.equal(log.model_name, 'deepseek-flash');
  assert.equal(log.prompt_tokens, 1200);
  assert.equal(log.completion_tokens, 300);
  assert.equal(log.cache_tokens, 800);
  assert.equal(log.quota, expected);
  assert.equal(log.is_stream, 1);
  assert.equal(log.status, 'ok');
  const other = JSON.parse(log.other);
  assert.equal(other.tier, 'standard');
  assert.equal(other.group_ratio, 1);
  assert.equal(other.estimated_tokens, false);
});
await t('令牌已用量与软额度同步扣减', () => {
  const tk = store.getToken(token.id);
  assert.equal(tk.used_quota, expected);
  assert.equal(tk.remain_quota, 10_000_000 - expected);
});

console.log('\n③ 非流式请求');
const before2 = quotaOf();
const nres = await call({ model: 'deepseek-flash', messages: [{ role: 'user', content: '你好' }] });
const njson = await nres.json();
await t('返回上游 JSON 原文', () => {
  assert.equal(nres.status, 200);
  assert.equal(njson.choices[0].message.content, '收到');
});
await t('同样按 usage 计费', () => assert.equal(before2 - quotaOf(), expected));

console.log('\n④ 分时计价端到端（档位随当前时段变化）');
const tbefore = quotaOf();
await call({ model: 'tiered-flash', messages: [{ role: 'user', content: '你好' }] });
await t('日志里的档位是 peak 或 off_peak，且额度与引擎一致', () => {
  const log = lastLog();
  const other = JSON.parse(log.other);
  assert.ok(['peak', 'off_peak'].includes(other.tier), other.tier);
  const exp = quotaFor({
    expr: TIERED, usage: { p: 400, cr: 800, c: 300, cc: 0, len: 1200 },
  }).quota;
  assert.equal(tbefore - quotaOf(), exp);
});

console.log('\n⑤ 准入四关');
await t('白名单外的模型 → 403 model_forbidden', async () => {
  const r = await call({ model: 'gpt-4o', messages: [] });
  assert.equal(r.status, 403);
  assert.equal((await r.json()).error.code, 'model_forbidden');
});
await t('没配价的模型 → 403 model_unpriced（不兜底）', async () => {
  store.updateChannel(store.getChannelByName('fake-upstream').id, { models: 'deepseek-flash,tiered-flash,boom,unpriced-model' });
  store.updateToken(token.id, { modelLimits: [...JSON.parse(store.getToken(token.id).model_limits), 'unpriced-model'] });
  const r = await call({ model: 'unpriced-model', messages: [] });
  assert.equal(r.status, 403);
  assert.equal((await r.json()).error.code, 'model_unpriced');
});
await t('额度归零 → 403 quota_exhausted', async () => {
  store.addQuota(user.id, -quotaOf());
  const r = await call({ model: 'deepseek-flash', messages: [] });
  assert.equal(r.status, 403);
  assert.equal((await r.json()).error.code, 'quota_exhausted');
  store.addQuota(user.id, 10_000_000);
});
await t('目录里没有的模型 → 403 model_forbidden（白名单∩目录先挡住）', async () => {
  const r = await call({ model: 'ghost-model', messages: [] });
  assert.equal(r.status, 403);
  assert.equal((await r.json()).error.code, 'model_forbidden');
});
await t('路由层兜底：没有渠道提供该模型时抛 503 no_channel', () => {
  let err = null;
  try { routeChannels(store, store.getUser(user.id), 'ghost-model'); } catch (e) { err = e; }
  assert.ok(err, '应当抛错');
  assert.equal(err.status, 503);
  assert.equal(err.code, 'no_channel');
});
await t('缺少 model → 400 model_required', async () => {
  const r = await call({ messages: [] });
  assert.equal(r.status, 400);
  assert.equal((await r.json()).error.code, 'model_required');
});

console.log('\n⑥ 上游失败：也要计 prompt 费（已拍板的账单政策）');
const failBefore = quotaOf();
const fres = await call({ model: 'boom', stream: true, messages: [{ role: 'user', content: '这是一段用来估算的中文提示词' }] });
await t('错误如实透给客户端（状态码与文案）', async () => {
  assert.equal(fres.status, 500);
  assert.equal((await fres.json()).error.code, 'upstream_error');
});
await t('仍然扣了 prompt 费，且额度与「按请求体估算」的公式一致', () => {
  const est = estimatePromptTokens({ messages: [{ role: 'user', content: '这是一段用来估算的中文提示词' }] });
  const exp = quotaFor({ expr: STANDARD, usage: { p: est, cr: 0, c: 0, cc: 0, len: est } }).quota;
  assert.equal(failBefore - quotaOf(), exp);
});
await t('日志标了 upstream_error 并记下上游状态码', () => {
  const log = lastLog();
  assert.equal(log.status, 'upstream_error');
  const other = JSON.parse(log.other);
  assert.equal(other.upstream_status, 500);
  assert.equal(other.estimated_tokens, true);
});

await gw.close();
upstream.close();
rmSync(dir, { recursive: true, force: true });
console.log(`\n结果：${pass} 通过`);
