// 最小 OpenAI 兼容假上游（支持流式）：
//   - 非流式：一次返回带 usage 的 chat completion
//   - 流式（stream:true）：按 OpenAI 的 SSE 格式逐块下发，最后给 finish_reason:stop + usage + [DONE]
// 之前只实现了非流式，导致 dsh 报 "Stream ended without finish_reason"（客户端收流结束却没有结束标记）。
import http from 'node:http';
import { pathToFileURL } from 'node:url';

const PROMPT_TOKENS = 1200;
const COMPLETION_TOKENS = 300;

const sendChunk = (res, chunk) => res.write(`data: ${JSON.stringify(chunk)}\n\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 起一个假上游。**测试直接调用它**（listen 0 拿随机端口，不用先去起一个常驻进程），
 * 命令行跑这个文件时才会用 MOCK_PORT（默认 3320）——那里给的是人工实验用的固定端口。
 * @returns {Promise<{server: import('node:http').Server, port: number, url: string, close: () => Promise<void>}>}
 */
export function startMockUpstream({ port = Number(process.env.MOCK_PORT ?? 3320), quiet = false, log = console.log } = {}) {
  const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', async () => {
    const raw = chunks.length ? Buffer.concat(chunks).toString('utf8') : '';
    let body = {};
    try { body = JSON.parse(raw); } catch { /* 忽略 */ }
    if (!quiet) log(`[mock] ${req.method} ${req.url} stream=${body.stream === true} model=${body.model ?? '-'} auth=${(req.headers.authorization ?? '').slice(0, 18)}…`);

    if (!req.url.startsWith('/v1/chat/completions')) {
      // 账户余额：形状照抄实测的 DeepSeek /user/balance（自研网关按这个形状解析）
      if (req.url.startsWith('/user/balance')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          is_available: true,
          balance_infos: [{ currency: 'CNY', total_balance: '12.34', granted_balance: '0.00', topped_up_balance: '12.34' }],
        }));
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{"error":{"message":"not found"}}');
      return;
    }

    const id = `chatcmpl-mock-${Date.now()}`;
    const created = Math.floor(Date.now() / 1000);
    // 影子比对用的钩子：请求里给 `mock_cache_hit: N` 就回报 N 个缓存命中 token。
    // 真缓存命中要长前缀 + 真花钱，假上游上比不出来，所以留这个注入口。
    const cacheHit = Math.min(Number(body.mock_cache_hit) || 0, PROMPT_TOKENS);
    const usage = {
      prompt_tokens: PROMPT_TOKENS,
      completion_tokens: COMPLETION_TOKENS,
      total_tokens: PROMPT_TOKENS + COMPLETION_TOKENS,
      prompt_cache_hit_tokens: cacheHit,                     // DeepSeek 形状
      prompt_cache_miss_tokens: PROMPT_TOKENS - cacheHit,
      prompt_tokens_details: { cached_tokens: cacheHit },     // OpenAI 形状（两个都给，免得比对时把字段名差异当成计费差异）
    };

    if (body.stream === true) {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      const base = { id, object: 'chat.completion.chunk', created, model: body.model ?? 'mock-model' };
      sendChunk(res, { ...base, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] });
      for (const piece of ['po', 'ng']) {
        sendChunk(res, { ...base, choices: [{ index: 0, delta: { content: piece }, finish_reason: null }] });
        await sleep(30);
      }
      // 结束块：finish_reason 必须给，否则客户端会报 Stream ended without finish_reason
      sendChunk(res, { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
      // 用量块：带上 usage 网关才能计费
      sendChunk(res, { ...base, choices: [], usage });
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id, object: 'chat.completion', created, model: body.model ?? 'mock-model',
      choices: [{ index: 0, message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }],
      usage,
    }));
  });
});

  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      const actual = server.address().port;
      log(`[mock] listening on http://127.0.0.1:${actual}（支持流式）`);
      resolve({
        server, port: actual, url: `http://127.0.0.1:${actual}`,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

// 命令行入口：node test/mock-upstream.mjs（人工实验时用固定端口 3320）
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await startMockUpstream();
}
