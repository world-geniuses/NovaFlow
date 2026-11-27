// relay 回归测试：对上游的 SSE 透传必须**字节原样**，同时 usage 要被正确截获。
//
// 用进程内的假上游（不是 test/mock-upstream.mjs），因为它要能主动把一行 SSE
// 劈成两段发出来，专门验证「跨块的 data: 行仍能解析」。
import assert from 'node:assert/strict';
import http from 'node:http';
import { callUpstream, normalizeUsage } from './src/relay.mjs';

let pass = 0;
const t = async (name, fn) => {
  try { await fn(); console.log(`  ✓ ${name}`); pass++; }
  catch (e) { console.log(`  ✗ ${name}\n     ${e.message.split('\n')[0]}`); process.exitCode = 1; }
};

const seen = { auth: null, body: null, path: null };
const SSE_LINES = [
  'data: {"id":"c1","choices":[{"index":0,"delta":{"role":"assistant","content":""},"finish_reason":null}]}',
  'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"收"},"finish_reason":null}]}',
  'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"到"},"finish_reason":null}]}',
  'data: {"id":"c1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
  'data: {"id":"c1","choices":[],"usage":{"prompt_tokens":35,"completion_tokens":16,"total_tokens":51,"prompt_cache_hit_tokens":8}}',
  'data: [DONE]',
];
const SSE_BODY = SSE_LINES.map((l) => l + '\n\n').join('');

const upstream = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    seen.auth = req.headers.authorization;
    seen.path = req.url;
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    seen.body = body;

    if (body.model === 'boom') {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: '上游炸了' } }));
      return;
    }
    if (body.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' });
      res.write(SSE_BODY.slice(0, 40));                       // ↑ 故意劈开第一行
      setTimeout(() => {
        res.write(SSE_BODY.slice(40, 120));                    // ↑ 再劈一次
        setTimeout(() => { res.write(SSE_BODY.slice(120)); res.end(); }, 5);
      }, 5);
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: 'c2', model: body.model,
      choices: [{ index: 0, message: { role: 'assistant', content: '收到' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1200, completion_tokens: 300, total_tokens: 1500, prompt_tokens_details: { cached_tokens: 800 } },
    }));
  });
});
await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
const baseURL = `http://127.0.0.1:${upstream.address().port}`;
const channel = { base_url: baseURL, api_key: 'sk-channel-secret' };

const readAll = async (stream) => {
  const reader = stream.getReader();
  const parts = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(Buffer.from(value));
  }
  return Buffer.concat(parts).toString('utf8');
};

console.log('① 流式：字节原样透传 + 截获 usage');
const s1 = await callUpstream({ channel, body: { model: 'deepseek-flash', stream: true, messages: [] } });
await t('走的是 event-stream', () => assert.match(s1.contentType, /text\/event-stream/));
const got = await readAll(s1.stream);
await t('透传字节与上游发出的完全一致（劈成 3 段也一样）', () => assert.equal(got, SSE_BODY));
await t('usage 被截获（含缓存命中拆分）', () => {
  assert.equal(s1.state.usage.promptTokens, 35);
  assert.equal(s1.state.usage.completionTokens, 16);
  assert.equal(s1.state.usage.cacheTokens, 8);
});
await t('finish_reason 被截获（缺了它 dsh 会重试 5 次）', () => assert.equal(s1.state.finishReason, 'stop'));
await t('看到了 5 个数据块（[DONE] 不算）', () => assert.equal(s1.state.chunks, 5));
await t('渠道 key 以 Bearer 形式带给上游', () => assert.equal(seen.auth, 'Bearer sk-channel-secret'));
await t('请求体原样转发', () => assert.equal(seen.body.model, 'deepseek-flash'));
await t('路径拼成 /v1/chat/completions', () => assert.equal(seen.path, '/v1/chat/completions'));

console.log('\n② 非流式');
const s2 = await callUpstream({ channel, body: { model: 'deepseek-flash', messages: [] } });
await t('拿到 JSON 与 usage', () => {
  assert.equal(s2.ok, true);
  assert.equal(s2.json.choices[0].message.content, '收到');
  assert.equal(s2.usage.promptTokens, 1200);
  assert.equal(s2.usage.completionTokens, 300);
});
await t('OpenAI 形状的缓存命中（prompt_tokens_details.cached_tokens）也能拆出来', () => {
  assert.equal(s2.usage.cacheTokens, 800);
  assert.equal(s2.usage.promptTokens - s2.usage.cacheTokens, 400);   // 未命中 = 总输入 − 命中
});

console.log('\n③ 上游报错');
const s3 = await callUpstream({ channel, body: { model: 'boom', stream: true, messages: [] } });
await t('ok=false 且带状态码与响应体（失败也要能记账，得知道错在哪）', () => {
  assert.equal(s3.ok, false);
  assert.equal(s3.error.status, 500);
  assert.match(s3.error.body, /上游炸了/);
});

console.log('\n④ usage 归一化的边角');
await t('没有 usage 时返回 null，不当成 0', () => assert.equal(normalizeUsage(undefined), null));
await t('缺字段按 0 处理', () => {
  const n = normalizeUsage({ prompt_tokens: 10 });
  assert.equal(n.completionTokens, 0);
  assert.equal(n.cacheTokens, 0);
});
await t('命中断言不会超过总输入（上游乱报时不许把未命中算成负数）', () => {
  const n = normalizeUsage({ prompt_tokens: 5, prompt_cache_hit_tokens: 99 });
  assert.equal(n.cacheTokens, 5);
});
await t('cache write 也认', () => {
  const n = normalizeUsage({ prompt_tokens: 10, cache_creation_input_tokens: 4 });
  assert.equal(n.cacheWriteTokens, 4);
});

upstream.close();
console.log(`\n结果：${pass} 通过`);
