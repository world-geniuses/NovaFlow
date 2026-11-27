// 管理面 API：只给控制面用，鉴权走一个静态管理令牌（`Authorization: Bearer <GATEWAY_ADMIN_TOKEN>`）。
//
// 形状由我们自己定，所以没有 new-api 那些历史包袱：
//   - 不需要「以员工身份登录」才能管他的令牌（那是 new-api 的权限模型）
//   - 取令牌明文 key 是一等接口，不用先过一套安全校验
//   - 余额把**币种**带回来
//
// 金额口径：接口里的 amount / quota 一律是**货币单位**（如 1 = 1 美元额度），
// 乘 quota_per_unit 换成内部 quota 由网关负责。
import { json, sendError, readJson } from './http-util.mjs';
import { GateError } from './admission.mjs';
import { fetchBalance, balanceSupported } from './balance.mjs';
import { priceFor } from './metering.mjs';
import { quotaFor } from './pricing.mjs';

const sanitizeToken = (t) => { const { key, ...rest } = t; return rest; };
const num = (v, fallback = 0) => (Number.isFinite(Number(v)) ? Number(v) : fallback);
const toQuota = (store, amount) => Math.round(num(amount) * store.getOption('quota_per_unit', 500000));

export function createAdminApi({ store, adminToken, fetchImpl = fetch }) {
  const authed = (req) => {
    if (!adminToken) throw new GateError(503, 'admin_disabled', '网关未配置 GATEWAY_ADMIN_TOKEN，管理面不可用');
    const got = String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '').trim();
    if (got !== adminToken) throw new GateError(401, 'admin_unauthorized', '管理令牌无效');
  };

  /** @returns {boolean} 是否已处理该请求 */
  return async function handleAdmin(req, res, url) {
    const p = url.pathname;
    if (!p.startsWith('/api/')) return false;
    try {
      authed(req);
      const method = req.method ?? 'GET';
      const q = url.searchParams;

      // ── 成员 ──
      if (p === '/api/users/verify-login' && method === 'POST') {
        const b = await readJson(req);
        if (typeof b.username !== 'string' || b.username.length > 60 || typeof b.password !== 'string' || b.password.length > 128) {
          throw new GateError(400, 'invalid_credentials', '账号或密码格式无效');
        }
        const user = store.verifyLogin(b.username, b.password);
        return json(res, 200, { user: user ? { id: user.id, username: user.username } : null }), true;
      }
      if (p === '/api/users' && method === 'GET') return json(res, 200, { users: store.listUsers().map((u) => ({ ...u, password_hash: undefined })) }), true;
      if (p === '/api/users/find' && method === 'GET') {
        const u = store.getUserByUsername(q.get('username') ?? '');
        return json(res, 200, { user: u ? { ...u, password_hash: undefined } : null }), true;
      }
      if (p === '/api/users' && method === 'POST') {
        const b = await readJson(req);
        if (!b.username) throw new GateError(400, 'username_required', '缺少 username');
        if (store.getUserByUsername(b.username)) throw new GateError(409, 'user_exists', `用户已存在：${b.username}`);
        const user = store.createUser({
          username: b.username, password: b.password ?? '', displayName: b.displayName,
          quota: toQuota(store, b.quota ?? 0), group: b.group ?? 'default', role: b.role ?? 'user',
        });
        return json(res, 200, { user: { ...user, password_hash: undefined } }), true;
      }
      const mUser = /^\/api\/users\/(\d+)(\/quota|\/password)?$/.exec(p);
      if (mUser) {
        const id = Number(mUser[1]);
        const user = store.getUser(id);
        if (!user) throw new GateError(404, 'user_not_found', '用户不存在');
        if (mUser[2] === '/password' && method === 'POST') {
          const b = await readJson(req);
          if (typeof b.password !== 'string' || b.password.length < 12 || b.password.length > 128) {
            throw new GateError(400, 'invalid_password', '密码需为 12–128 个字符');
          }
          store.setUserPassword(id, b.password);
          return json(res, 200, { ok: true }), true;
        }
        if (mUser[2] === '/quota' && method === 'POST') {
          const b = await readJson(req);
          const updated = store.addQuota(id, toQuota(store, b.amount));
          return json(res, 200, { user: { ...updated, password_hash: undefined } }), true;
        }
        if (!mUser[2] && method === 'GET') return json(res, 200, { user: { ...user, password_hash: undefined } }), true;
      }

      // ── 令牌 ──
      if (p === '/api/tokens' && method === 'GET') {
        const userId = q.get('userId');
        const rows = userId ? store.listTokens(Number(userId)) : [];
        return json(res, 200, { tokens: rows.map(sanitizeToken) }), true;
      }
      if (p === '/api/tokens' && method === 'POST') {
        const b = await readJson(req);
        const user = store.getUser(Number(b.userId));
        if (!user) throw new GateError(404, 'user_not_found', '用户不存在');
        const token = store.createToken({
          userId: user.id, name: b.name ?? `token-${Date.now()}`,
          modelLimits: b.modelLimits ?? [], modelLimitsEnabled: b.modelLimitsEnabled ?? false,
          remainQuota: toQuota(store, b.remainQuota ?? 0), unlimitedQuota: b.unlimitedQuota ?? false,
        });
        // 建令牌这一次**要连明文 key 一起返回**：控制面要在入网时一次性交给那台 dsh
        return json(res, 200, { token }), true;
      }
      const mTok = /^\/api\/tokens\/(\d+)(\/key)?$/.exec(p);
      if (mTok) {
        const id = Number(mTok[1]);
        const token = store.getToken(id);
        if (!token) throw new GateError(404, 'token_not_found', '令牌不存在');
        if (mTok[2] === '/key' && method === 'GET') return json(res, 200, { key: token.key }), true;
        if (method === 'PATCH') {
          const b = await readJson(req);
          const patch = {};
          for (const k of ['name', 'modelLimits', 'modelLimitsEnabled', 'status']) if (b[k] !== undefined) patch[k] = b[k];
          if (b.remainQuota !== undefined) patch.remainQuota = toQuota(store, b.remainQuota);
          return json(res, 200, { token: sanitizeToken(store.updateToken(id, patch)) }), true;
        }
        if (method === 'DELETE') { store.deleteToken(id); return json(res, 200, { ok: true }), true; }
      }

      // ── 渠道 ──
      if (p === '/api/channels' && method === 'GET') return json(res, 200, { channels: store.listChannels() }), true;
      if (p === '/api/channels' && method === 'POST') {
        const b = await readJson(req);
        if (!b.name || !b.baseURL || !b.apiKey) throw new GateError(400, 'channel_fields_required', '渠道需要 name / baseURL / apiKey');
        if (store.getChannelByName(b.name)) throw new GateError(409, 'channel_exists', `渠道已存在：${b.name}`);
        const ch = store.createChannel({
          name: b.name, type: b.type ?? 'openai', baseURL: b.baseURL, apiKey: b.apiKey,
          models: b.models ?? [], group: b.group ?? 'default', priority: b.priority ?? 0, weight: b.weight ?? 1,
        });
        return json(res, 200, { channel: ch }), true;
      }
      const mCh = /^\/api\/channels\/(\d+)(\/balance)?$/.exec(p);
      if (mCh) {
        const id = Number(mCh[1]);
        const channel = store.getChannel(id);
        if (!channel) throw new GateError(404, 'channel_not_found', '渠道不存在');
        if (mCh[2] === '/balance' && method === 'GET') {
          const info = await fetchBalance(channel, { fetchImpl });   // 查不到就抛错，不返回 0
          store.setChannelBalance(id, info.balance);
          return json(res, 200, { id, name: channel.name, ...info, supported: balanceSupported(channel) }), true;
        }
        if (method === 'PATCH') {
          const b = await readJson(req);
          return json(res, 200, { channel: store.updateChannel(id, b) }), true;
        }
        if (method === 'DELETE') { store.deleteChannel(id); return json(res, 200, { ok: true }), true; }
      }

      // ── 计量与只读视图 ──
      if (p === '/api/logs' && method === 'GET') {
        const r = store.listLogs({
          username: q.get('username') ?? undefined,
          model: q.get('model') ?? undefined,
          startTs: q.get('start') ? Number(q.get('start')) : undefined,
          endTs: q.get('end') ? Number(q.get('end')) : undefined,
          page: q.get('page') ? Number(q.get('page')) : 1,
          pageSize: q.get('pageSize') ? Number(q.get('pageSize')) : 100,
        });
        return json(res, 200, r), true;
      }
      if (p === '/api/usage' && method === 'GET') {
        return json(res, 200, store.sumQuota({
          username: q.get('username') ?? undefined,
          startTs: q.get('start') ? Number(q.get('start')) : undefined,
        })), true;
      }
      /**
       * 按天聚合（看板画趋势用）。按**本地日历**切天，与预算口径一致；
       * 缺数据的那天补 0，否则图上会断成一段一段。
       */
      if (p === '/api/usage/daily' && method === 'GET') {
        const days = Math.min(90, Math.max(1, Math.round(num(q.get('days'), 14))));
        const start = new Date();
        start.setHours(0, 0, 0, 0);
        start.setDate(start.getDate() - (days - 1));
        const startTs = Math.floor(start.getTime() / 1000);
        const tzShift = -new Date().getTimezoneOffset() * 60;    // 本地时区相对 UTC 的秒数
        const rows = store.db.prepare(`
          SELECT date(ts + ?, 'unixepoch') AS day,
                 COALESCE(SUM(quota), 0) AS quota,
                 COALESCE(SUM(prompt_tokens), 0) AS input,
                 COALESCE(SUM(completion_tokens), 0) AS output,
                 COALESCE(SUM(cache_tokens), 0) AS cacheRead,
                 COUNT(*) AS requests
          FROM logs WHERE ts >= ?
          GROUP BY day ORDER BY day
        `).all(tzShift, startTs);
        const byDay = new Map(rows.map((r) => [r.day, r]));
        const out = [];
        for (let i = 0; i < days; i++) {
          const d = new Date(start);
          d.setDate(start.getDate() + i);
          const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
          const hit = byDay.get(key);
          out.push(hit
            ? { day: key, ...hit }
            : { day: key, quota: 0, input: 0, output: 0, cacheRead: 0, requests: 0 });
        }
        return json(res, 200, { days: out, quotaPerUnit: store.getOption('quota_per_unit', 500000) }), true;
      }
      /** 按模型聚合（看板画分布环图用） */
      if (p === '/api/usage/by-model' && method === 'GET') {
        return json(res, 200, {
          models: store.sumQuotaByModel({ startTs: q.get('start') ? Number(q.get('start')) : undefined }),
          quotaPerUnit: store.getOption('quota_per_unit', 500000),
        }), true;
      }
      if (p === '/api/options' && method === 'GET') return json(res, 200, { options: store.allOptions() }), true;
      if (p === '/api/options' && method === 'PUT') {
        const b = await readJson(req);
        for (const [k, v] of Object.entries(b ?? {})) store.setOption(k, v);
        return json(res, 200, { options: store.allOptions() }), true;
      }
      if (p === '/api/pricing' && method === 'GET') {
        const byModel = new Map();
        for (const c of store.listChannels({ onlyEnabled: true })) {
          for (const m of c.models.split(',').map((s) => s.trim()).filter(Boolean)) {
            if (!byModel.has(m)) byModel.set(m, []);
            byModel.get(m).push({ id: c.id, name: c.name });
          }
        }
        const models = [...byModel.entries()].map(([model_name, channels]) => {
          const priced = priceFor(store, model_name);
          return { model_name, priced: !!priced, expr: priced?.expr ?? null, channels };
        });
        return json(res, 200, { models, quota_per_unit: store.getOption('quota_per_unit', 500000) }), true;
      }

      // 价格预览 / 校验：改价时必须能立刻看到「这条表达式算出来多少钱」，
      // 而不是先把字符串存进去再说。表达式写错要能被看见，所以这里用 200 + ok:false 回。
      if (p === '/api/pricing/preview' && method === 'POST') {
        const b = await readJson(req);
        const expr = typeof b.expr === 'string' && b.expr.trim()
          ? b.expr
          : (b.model ? priceFor(store, b.model)?.expr : null);
        if (!expr) throw new GateError(400, 'expr_required', '需要 expr，或者给一个已配价的 model');
        const u = b.usage ?? {};
        const usage = {
          p: num(u.p, 1200), cr: num(u.cr, 0), c: num(u.c, 300), cc: num(u.cc, 0), len: num(u.len, num(u.p, 1200)),
        };
        const quotaPerUnit = store.getOption('quota_per_unit', 500000);
        const groupRatio = num(b.groupRatio, 1) || 1;
        try {
          const r = quotaFor({ expr, usage, quotaPerUnit, groupRatio, now: b.now ? new Date(b.now) : new Date() });
          return json(res, 200, { ok: true, expr, usage, quotaPerUnit, groupRatio, ...r }), true;
        } catch (e) {
          return json(res, 200, { ok: false, error: String(e?.message ?? e), expr }), true;
        }
      }

      return sendError(res, 404, 'not_found', `no admin route: ${method} ${p}`), true;
    } catch (e) {
      if (e instanceof GateError) return sendError(res, e.status, e.code, e.message), true;
      return sendError(res, 500, 'internal_error', String(e?.message ?? e)), true;
    }
  };
}
