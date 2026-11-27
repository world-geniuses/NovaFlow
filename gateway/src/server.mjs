// 网关 HTTP 服务：数据面（对 dsh）+ 最小管理面（对控制面）。
//
// 数据面必须严格 OpenAI 兼容 —— 装了插件的 dsh 只认这一面，所以切网关时它一行都不用改。
import http from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { Store } from './store.mjs';
import { callUpstream } from './relay.mjs';
import { settle, priceFor, estimatePromptTokens } from './metering.mjs';
import { NovaFlowClient, NovaFlowError } from './novaflow.mjs';
import { json, sendError, readJson } from './http-util.mjs';
import { createAdminApi } from './admin-api.mjs';
import {
  GateError, authenticate, allowedModels, assertQuota, routeChannels, pickChannel,
} from './admission.mjs';

const RETRYABLE = new Set([0, 408, 409, 429, 500, 502, 503, 504]);

export function createGateway({
  dbPath, adminToken = process.env.GATEWAY_ADMIN_TOKEN ?? '', fetchImpl = fetch,
  rng = Math.random, log = console.log, novaflow = null,
}) {
  const store = new Store(dbPath);
  const handleAdmin = createAdminApi({ store, adminToken, fetchImpl });
  const billing = novaflow ?? (process.env.NOVAFLOW_ACCOUNT_BASE && process.env.NOVAFLOW_INTERNAL_TOKEN
    ? new NovaFlowClient({
      baseUrl: process.env.NOVAFLOW_ACCOUNT_BASE,
      internalToken: process.env.NOVAFLOW_INTERNAL_TOKEN,
    })
    : null);

  const bearer = (header) => String(header ?? '').replace(/^Bearer\s+/i, '').trim();

  /** 记账统一走这里：任何路径都必须恰好记一次，否则账就飘了 */
  const meter = async (ctx, extra) => {
    if (billing) {
      const usage = extra.usage ?? {
        promptTokens: estimatePromptTokens(ctx.body),
        completionTokens: 0,
      };
      try {
        const result = await billing.settle({ holdId: ctx.holdId, usage });
        ctx.metered = true;
        try {
          store.insertLog({
            userId: ctx.user.id, username: ctx.user.username,
            tokenId: ctx.token.id, tokenName: ctx.token.name,
            channelId: extra.channelId ?? ctx.channel?.id ?? null,
            modelName: ctx.model,
            promptTokens: usage.promptTokens ?? 0,
            completionTokens: usage.completionTokens ?? 0,
            cacheTokens: usage.cacheReadTokens ?? 0,
            quota: result.points,
            useTimeMs: Date.now() - (extra.startedAt ?? Date.now()),
            isStream: ctx.isStream,
            status: extra.status ?? 'ok',
            other: { source: 'novaflow', points: result.points, ...(extra.other ?? {}) },
          });
        } catch (e) {
          log('[gateway] 本地日志写入失败:', e?.message ?? e);
        }
        return { quota: result.points, usd: null, tier: null, points: result.points };
      } catch (e) {
        log('[gateway] NovaFlow 记账失败:', e?.message ?? e);
        try { await billing.release({ holdId: ctx.holdId }); } catch { /* keep the original failure */ }
        return null;
      }
    }
    try {
      return settle({
        store, token: ctx.token, user: ctx.user, model: ctx.model,
        body: ctx.body, isStream: ctx.isStream, ...extra,
      });
    } catch (e) {
      log('[gateway] 记账失败:', e?.message ?? e);
      return null;
    }
  };

  async function handleChat(req, res) {
    const startedAt = Date.now();
    let ctx = null;
    try {
      const body = await readJson(req);
      if (typeof body?.model !== 'string' || !body.model) throw new GateError(400, 'model_required', '请求体里缺少 model');
      let token;
      let user;
      if (billing) {
        const auth = await billing.introspect(bearer(req.headers.authorization));
        if (!auth) throw new GateError(401, 'invalid_token', '令牌无效');
        token = {
          id: auth.device_token_id,
          name: `novaflow:${auth.device_token_id ?? 'session'}`,
          model_limits: auth.model_limits ?? [],
          model_limits_enabled: auth.model_limits_enabled === true,
          status: 1,
        };
        user = {
          id: auth.user_id, username: auth.username, display_name: auth.display_name,
          quota: 1, group_name: 'default', status: 1,
        };
      } else {
        ({ token, user } = authenticate(store, req.headers.authorization));
      }
      ctx = { token, user, model: body.model, body, isStream: body.stream === true, holdId: null };

      // 准入四关：白名单 → 配价 → 额度 → 有渠道
      const allowed = billing
        ? (await billing.models(user.id, token.id)).map(item => item.model)
        : allowedModels(store, token, user);
      if (!allowed.includes(ctx.model)) {
        throw new GateError(403, 'model_forbidden', `令牌无权访问模型 ${ctx.model}`);
      }
      if (!billing && !priceFor(store, ctx.model)) {
        throw new GateError(403, 'model_unpriced', `模型 ${ctx.model} 未配置价格，请联系管理员`);
      }
      if (billing) {
        const maxTokens = Math.max(1, Math.min(
          Number(body.max_tokens ?? body.max_completion_tokens ?? 1024) || 1024, 100_000,
        ));
        const held = await billing.authorize({
          userId: user.id, model: ctx.model,
          promptTokens: estimatePromptTokens(body), maxTokens, deviceTokenId: token.id,
        });
        ctx.holdId = held.hold_id;
      } else {
        assertQuota(user);
      }

      const cands = routeChannels(store, user, ctx.model);
      const first = pickChannel(cands, rng);
      const ordered = [first, ...cands.filter((c) => c.id !== first.id)];

      let attempt = null;
      for (const channel of ordered) {
        attempt = { channel, r: await callUpstream({ channel, body, fetchImpl }) };
        if (attempt.r.ok) break;
        if (!RETRYABLE.has(attempt.r.error?.status)) break;   // 不可重试就别再打下一家
      }
      ctx.channel = attempt.channel;

      if (attempt.r.ok) {
        if (attempt.r.stream) {
          res.writeHead(200, {
            'content-type': attempt.r.contentType || 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache',
            connection: 'keep-alive',
          });
          try { await pipeline(Readable.fromWeb(attempt.r.stream), res); }
          catch { /* 客户端断开等情况：流没走完也要把已经收到的部分记上 */ }
          const usage = attempt.r.state.usage ?? null;
          const settled = await meter(ctx, {
            channelId: ctx.channel.id, usage, startedAt,
            status: usage ? 'ok' : 'incomplete',
            other: { finish_reason: attempt.r.state.finishReason, chunks: attempt.r.state.chunks },
          });
          if (settled) log(`[gateway] ${ctx.user.username} ${ctx.model} stream quota=${settled.quota} tier=${settled.tier}`);
          return;
        }
        json(res, 200, attempt.r.json);
        const settled = await meter(ctx, { channelId: ctx.channel.id, usage: attempt.r.usage, startedAt, status: 'ok' });
        if (settled) log(`[gateway] ${ctx.user.username} ${ctx.model} quota=${settled.quota} tier=${settled.tier}`);
        return;
      }

      // 上游失败：**也要计 prompt 费**（已拍板，与现网一致），然后如实把上游的错误透给客户端
      const status = attempt.r.error?.status ?? 502;
      const settled = await meter(ctx, {
        channelId: ctx.channel.id, usage: null, startedAt, status: 'upstream_error',
        other: { upstream_status: status, upstream_body: String(attempt.r.error?.body ?? '').slice(0, 300) },
      });
      if (settled) log(`[gateway] ${ctx.user.username} ${ctx.model} 上游失败(${status})，仍计 prompt 费 quota=${settled.quota}`);
      sendError(res, status || 502, 'upstream_error',
        `上游返回 ${status}：${String(attempt.r.error?.body ?? '').slice(0, 200)}`);
    } catch (e) {
      if (billing && ctx?.holdId && !ctx.metered) {
        try { await billing.release({ holdId: ctx.holdId }); } catch { /* keep the original failure */ }
      }
      if (e instanceof GateError) return sendError(res, e.status, e.code, e.message);
      if (e instanceof NovaFlowError) return sendError(res, e.status, e.code, e.message);
      log('[gateway] 未预期错误:', e?.stack ?? e);
      if (!res.headersSent) sendError(res, 500, 'internal_error', String(e?.message ?? e));
      else res.end();
    }
  }

  async function handleModels(req, res) {
    try {
      let token;
      let user;
      if (billing) {
        const auth = await billing.introspect(bearer(req.headers.authorization));
        if (!auth) throw new GateError(401, 'invalid_token', '令牌无效');
        token = { id: auth.device_token_id };
        user = { id: auth.user_id };
      } else {
        ({ token, user } = authenticate(store, req.headers.authorization));
      }
      const names = billing
        ? (await billing.models(user.id, token.id)).map(item => item.model)
        : allowedModels(store, token, user);
      const data = names.map((id) => ({ id, object: 'model', owned_by: 'fleet' }));
      json(res, 200, { object: 'list', data });
    } catch (e) {
      if (e instanceof GateError) return sendError(res, e.status, e.code, e.message);
      if (e instanceof NovaFlowError) return sendError(res, e.status, e.code, e.message);
      return sendError(res, 500, 'internal_error', String(e?.message ?? e));
    }
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    if (url.pathname === '/health') return json(res, 200, { ok: true });
    if (url.pathname === '/ready') {
      const database = store.readable() ? 'ok' : 'down';
      return json(res, database === 'ok' ? 200 : 503, { ok: database === 'ok', checks: { database } });
    }
    if (url.pathname.startsWith('/api/')) return void handleAdmin(req, res, url);   // 管理面（控制面用）
    if (url.pathname === '/v1/models' && req.method === 'GET') return handleModels(req, res);
    if (url.pathname === '/v1/chat/completions' && req.method === 'POST') return void handleChat(req, res);
    return json(res, 404, { error: { message: `no route: ${req.method} ${url.pathname}`, type: 'fleet_error', code: 'not_found' } });
  });

  return {
    store,
    server,
    listen: (port, host = '127.0.0.1') => new Promise((resolve) => server.listen(port, host, () => resolve(server.address()))),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

// 直接 `node src/server.mjs` 时按环境变量起服务。
// 这里必须比对完整 URL 而不是 endsWith('server.mjs') —— 否则 `test-server.mjs` 这种文件名
// 只要以 server.mjs 结尾，被测模块一 import 就会顺手把服务起起来（并卡住进程不退）。
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // 默认库按本文件位置解析，不按 cwd —— 写相对路径的话，在 gateway/ 目录下不带 GATEWAY_DB
  // 启动就会在 gateway/gateway/data/ 另起一个空库（历史上真发生过，留下过一个空壳目录）。
  const dbPath = process.env.GATEWAY_DB ?? fileURLToPath(new URL('../data/gateway.db', import.meta.url));
  const gw = createGateway({ dbPath });
  const port = Number(process.env.GATEWAY_PORT ?? 3420);
  const host = process.env.GATEWAY_HOST ?? '127.0.0.1';
  gw.listen(port, host).then((addr) => {
    console.log(`[gateway] http://${host}:${addr.port}  db=${dbPath}`
      + `  管理面 ${process.env.GATEWAY_ADMIN_TOKEN ? '已启用' : '未启用（缺 GATEWAY_ADMIN_TOKEN）'}`);
  });
}
