// 与上游对话：转发请求，并**边透传边截获 usage**。
//
// 两条从现网踩出来的硬约束（见 gateway/DESIGN.md）：
//   1) 上游必须是 SSE 流式，且末块要给 finish_reason —— 少了它 dsh 会报
//      `Stream ended without finish_reason` 然后重试 5 次。
//   2) usage 取**上游回报值**，不本地估算；缓存命中要单独拆出来（单价差 50 倍）。
//
// 透传原则：**字节原样转发**。我们只在旁路解析一份副本用于计量，
// 绝不重写流 —— 一旦重写就可能动到上游的 finish_reason / 空行格式。

const joinURL = (base, suffix) => `${String(base).replace(/\/+$/, '')}${suffix}`;

/** 上游 usage → 统一四桶。兼容 DeepSeek 的 prompt_cache_hit_tokens 与 OpenAI 的 prompt_tokens_details.cached_tokens */
export function normalizeUsage(u) {
  if (!u || typeof u !== 'object') return null;
  const promptTokens = Number(u.prompt_tokens ?? 0) || 0;
  const completionTokens = Number(u.completion_tokens ?? 0) || 0;
  const cached = Number(
    u.prompt_cache_hit_tokens
      ?? u.prompt_cache_hit
      ?? u.prompt_tokens_details?.cached_tokens
      ?? 0,
  ) || 0;
  const cacheWrite = Number(u.cache_creation_input_tokens ?? u.prompt_cache_write_tokens ?? 0) || 0;
  return {
    promptTokens,
    completionTokens,
    // 命中部分已含在 prompt_tokens 里，这里只做「拆桶」：未命中 = 总输入 − 命中
    cacheTokens: Math.min(cached, promptTokens),
    cacheWriteTokens: cacheWrite,
    totalTokens: Number(u.total_tokens ?? promptTokens + completionTokens) || 0,
    raw: u,
  };
}

/**
 * 把上游 SSE 包一层「扫描器」：逐块原样下发，同时旁路解析 data: 行收集 usage / finish_reason。
 * @param {ReadableStream<Uint8Array>} upstreamBody
 * @param {{usage:object|null, finishReason:string|null, chunks:number}} state 就地更新
 */
function scanningStream(upstreamBody, state, onEnd) {
  const reader = upstreamBody.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let ended = false;
  const finish = () => { if (!ended) { ended = true; onEnd?.(); } };
  const feed = (line) => {
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) return;
    const payload = trimmed.slice(5).trim();
    if (!payload || payload === '[DONE]') return;
    let j;
    try { j = JSON.parse(payload); } catch { return; }   // 非 JSON 的 data: 行忽略，不影响透传
    state.chunks++;
    if (j.usage) { const n = normalizeUsage(j.usage); if (n) state.usage = { ...n, raw: undefined }; }
    const fr = j.choices?.[0]?.finish_reason;
    if (fr) state.finishReason = fr;
  };
  return new ReadableStream({
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) { finish(); controller.close(); return; }
      // 解码副本用于旁路；用 stream:true 让跨块的多字节字符能正确拼接
      buf += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        feed(buf.slice(0, idx));
        buf = buf.slice(idx + 1);
      }
      controller.enqueue(value);                          // ← 原字节透传
    },
    cancel(reason) { finish(); return reader.cancel(reason); },
  });
}

/**
 * 调一次上游。
 * @returns {Promise<{ok:boolean, status:number, contentType:string,
 *   stream?:ReadableStream, state?:object, json?:object, usage?:object|null, error?:{status:number, body:string}}>}
 */
export async function callUpstream({ channel, path: reqPath = '/v1/chat/completions', body, timeoutMs = 300000, fetchImpl = fetch }) {
  const url = joinURL(channel.base_url, reqPath);
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error('上游超时')), timeoutMs);
  let res;
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: body?.stream ? 'text/event-stream' : 'application/json',
        authorization: `Bearer ${channel.api_key}`,
      },
      body: JSON.stringify(body),
      signal: ac.signal,
    });
  } catch (e) {
    clearTimeout(timer);
    return { ok: false, status: 0, contentType: '', error: { status: 0, body: String(e?.message ?? e) } };
  }
  const contentType = res.headers.get('content-type') ?? '';

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    clearTimeout(timer);
    return { ok: false, status: res.status, contentType, error: { status: res.status, body: text.slice(0, 500) } };
  }

  if (/text\/event-stream/i.test(contentType)) {
    const state = { usage: null, finishReason: null, chunks: 0 };
    return {
      ok: true,
      status: res.status,
      contentType,
      state,
      stream: scanningStream(res.body, state, () => clearTimeout(timer)),
    };
  }

  let json;
  try {
    json = await res.json();
  } catch (e) {
    clearTimeout(timer);
    return { ok: false, status: res.status, contentType, error: { status: res.status, body: `上游返回的不是 JSON：${String(e?.message ?? e)}` } };
  }
  clearTimeout(timer);
  return { ok: true, status: res.status, contentType, json, usage: normalizeUsage(json?.usage) };
}

export const __internals = { joinURL, scanningStream };
