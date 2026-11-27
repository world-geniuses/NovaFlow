// 自研网关的管理面客户端（控制面用）。
//
// 相比 new-api 那个客户端，这里没有绕路：
//   - 管任何人的令牌都不需要「以员工身份登录」
//   - 取明文 key 是一等接口
//   - 金额一律传**货币单位**，乘 quota_per_unit 由网关负责，客户端不做单位换算
export class GatewayError extends Error {
  constructor(method, path, status, body) {
    const detail = typeof body === 'string' ? body.slice(0, 200) : JSON.stringify(body ?? {}).slice(0, 200);
    super(`gateway ${method} ${path} → HTTP ${status}: ${detail}`);
    this.status = status;
    this.body = body;
  }
}

/** Gateway 明确的「token 不存在」：删除重放时算已完成，不算失败 */
export const isTokenNotFound = (error) =>
  error?.status === 404 && error?.body?.error?.code === 'token_not_found';

export class GatewayClient {
  constructor({ baseUrl, adminToken, quotaPerUnit = 500000 }) {
    this.baseUrl = String(baseUrl).replace(/\/+$/, '');
    this.adminToken = adminToken ?? '';
    this.quotaPerUnit = quotaPerUnit;
  }

  async #req(method, path, body) {
    const res = await fetch(this.baseUrl + path, {
      method,
      signal: AbortSignal.timeout(5000),
      headers: {
        authorization: `Bearer ${this.adminToken}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data;
    try { data = text ? JSON.parse(text) : {}; } catch { data = text; }
    if (!res.ok) throw new GatewayError(method, path, res.status, data);
    return data;
  }

  // ── 币种口径（跟网关的系统设置走） ──
  async getOptions() { return (await this.#req('GET', '/api/options')).options ?? {}; }
  async setOptions(patch) { return (await this.#req('PUT', '/api/options', patch)).options ?? {}; }

  async currency() {
    const o = await this.getOptions();
    const quotaPerUnit = Number(o.quota_per_unit) || this.quotaPerUnit;
    if (o.quota_display_type === 'CNY') {
      return { code: 'CNY', symbol: '¥', rate: Number(o.usd_exchange_rate) || 1, quotaPerUnit };
    }
    if (o.quota_display_type === 'CUSTOM') {
      const symbol = String(o.custom_currency_symbol ?? '').trim() || '¤';
      return { code: 'CUSTOM', symbol, rate: Number(o.custom_currency_exchange_rate) || 1, quotaPerUnit };
    }
    return { code: 'USD', symbol: '$', rate: 1, quotaPerUnit };
  }

  // ── 成员 ──
  async listUsers() { return (await this.#req('GET', '/api/users')).users ?? []; }
  async verifyLogin(username, password) {
    return (await this.#req('POST', '/api/users/verify-login', { username, password })).user ?? null;
  }
  async setUserPassword(id, password) { return this.#req('POST', `/api/users/${id}/password`, { password }); }
  async findUserByUsername(username) {
    return (await this.#req('GET', `/api/users/find?username=${encodeURIComponent(username)}`)).user ?? null;
  }
  async createUser({ username, password, displayName, quota = 0, group = 'default' }) {
    return (await this.#req('POST', '/api/users', { username, password, displayName, quota, group })).user;
  }
  async getUser(id) { return (await this.#req('GET', `/api/users/${id}`)).user ?? null; }
  /** 加/减额度；amount 是**货币单位**（如 5 = 5 美元额度） */
  async addQuota(userId, amount) {
    return (await this.#req('POST', `/api/users/${userId}/quota`, { amount })).user;
  }

  // ── 令牌 ──
  async listTokens(userId) { return (await this.#req('GET', `/api/tokens?userId=${userId}`)).tokens ?? []; }
  /** 建令牌会**同时返回明文 key** —— 入网时要一次性交给那台 dsh */
  async createToken({ userId, name, modelLimits = [], modelLimitsEnabled = false, remainQuota = 0 }) {
    return (await this.#req('POST', '/api/tokens', { userId, name, modelLimits, modelLimitsEnabled, remainQuota })).token;
  }
  async updateToken(id, { modelLimits, modelLimitsEnabled, remainQuota, status }) {
    const body = {};
    if (modelLimits !== undefined) body.modelLimits = modelLimits;
    if (modelLimitsEnabled !== undefined) body.modelLimitsEnabled = modelLimitsEnabled;
    if (remainQuota !== undefined) body.remainQuota = remainQuota;
    if (status !== undefined) body.status = status;
    return (await this.#req('PATCH', `/api/tokens/${id}`, body)).token;
  }
  async getTokenKey(id) { return (await this.#req('GET', `/api/tokens/${id}/key`)).key; }
  async deleteToken(id) { return this.#req('DELETE', `/api/tokens/${id}`); }

  // ── 渠道 ──
  async listChannels() { return (await this.#req('GET', '/api/channels')).channels ?? []; }
  async createChannel({ name, type = 'openai', baseURL, apiKey, models = [], group = 'default', priority = 0, weight = 1 }) {
    return (await this.#req('POST', '/api/channels', { name, type, baseURL, apiKey, models, group, priority, weight })).channel;
  }
  async updateChannel(id, patch) { return (await this.#req('PATCH', `/api/channels/${id}`, patch)).channel; }
  async deleteChannel(id) { return this.#req('DELETE', `/api/channels/${id}`); }
  /** 上游账户余额：**带币种**（网关不替上游换算，只如实转述） */
  async channelBalance(id) { return this.#req('GET', `/api/channels/${id}/balance`); }

  // ── 计量 ──
  async listLogs({ username, model, startTs, endTs, page = 1, pageSize = 100 } = {}) {
    const q = new URLSearchParams({ page: String(page), pageSize: String(pageSize) });
    if (username) q.set('username', username);
    if (model) q.set('model', model);
    if (startTs) q.set('start', String(startTs));
    if (endTs) q.set('end', String(endTs));
    return this.#req('GET', `/api/logs?${q.toString()}`);
  }
  async sumQuota({ username, startTs } = {}) {
    const q = new URLSearchParams();
    if (username) q.set('username', username);
    if (startTs) q.set('start', String(startTs));
    return this.#req('GET', `/api/usage?${q.toString()}`);
  }
  /** 按天聚合（看板画趋势）：网关按本地日历切天，缺数据的天补 0，不会断成一段一段 */
  async usageDaily(days = 14) { return this.#req('GET', `/api/usage/daily?days=${Math.round(Number(days) || 14)}`); }
  /** 按模型聚合（看板画分布） */
  async usageByModel({ startTs } = {}) {
    const q = new URLSearchParams();
    if (startTs) q.set('start', String(startTs));
    return this.#req('GET', `/api/usage/by-model?${q.toString()}`);
  }
  async pricing() { return this.#req('GET', '/api/pricing'); }
  /** 价格预览/校验：改价前先看算出来多少钱；表达式写错也会从 ok:false 里看出来 */
  async pricingPreview({ expr, model, usage, now }) {
    return this.#req('POST', '/api/pricing/preview', { expr, model, usage, now });
  }
}
