// NovaFlow Account client: the account, points and device-token authority.
// Channels, pricing preview and usage aggregation stay on the dsh-fleet Gateway.
export class AccountError extends Error {
  constructor(method, path, status, body) {
    const detail = typeof body === 'string' ? body.slice(0, 200) : JSON.stringify(body ?? {}).slice(0, 200);
    super(`account ${method} ${path} → HTTP ${status}: ${detail}`);
    this.status = status;
    this.body = body;
  }
}

export const isTokenNotFound = (error) => error?.status === 404
  && (error?.body?.error?.code === 'token_not_found' || error?.body?.error === 'token_not_found');

export class AccountClient {
  constructor({ baseUrl, internalToken, pointsPerUsd = 700 }) {
    this.baseUrl = String(baseUrl).replace(/\/+$/, '');
    this.internalToken = internalToken ?? '';
    this.pointsPerUsd = Number(pointsPerUsd) > 0 ? Number(pointsPerUsd) : 700;
  }

  async #req(method, path, body) {
    const res = await fetch(this.baseUrl + path, {
      method,
      signal: AbortSignal.timeout(5000),
      headers: {
        'x-internal-token': this.internalToken,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data;
    try { data = text ? JSON.parse(text) : {}; } catch { data = text; }
    if (!res.ok) {
      if (res.status === 404 && (data?.error === 'token_not_found' || data?.error?.code === 'token_not_found')) {
        throw new AccountError(method, path, 404, { error: { code: 'token_not_found' } });
      }
      throw new AccountError(method, path, res.status, data);
    }
    return data;
  }

  async currency() {
    return { code: 'CUSTOM', symbol: '积分', rate: 1, quotaPerUnit: 1 };
  }

  async listUsers() {
    return (await this.#req('GET', '/admin/api/users?limit=2000')).users ?? [];
  }

  async verifyLogin(username, password) {
    const result = await this.#req('POST', '/internal/verify-login', { username, password });
    return result.user ?? null;
  }

  /** Resolve a NovaFlow access or device token to its account and team. */
  async introspect(token) {
    const result = await this.#req('POST', '/internal/introspect', { token });
    return result?.user_id ? result : null;
  }

  async setUserPassword(id, password) {
    return this.#req('POST', '/admin/api/password', { user_id: Number(id), password });
  }

  async findUserByUsername(username) {
    const users = (await this.#req('GET', `/admin/api/users?q=${encodeURIComponent(username)}&limit=2000`)).users ?? [];
    return users.find(user => user.username === username) ?? null;
  }

  async createUser({ username, password, displayName }) {
    const result = await this.#req('POST', '/admin/api/users', {
      username, password, display_name: displayName ?? '',
    });
    return result.user;
  }

  async getUser(id) {
    return (await this.#req('GET', `/admin/api/users/${Number(id)}`)).user ?? null;
  }

  async addQuota(id, amount) {
    const points = Math.round(Number(amount) * this.pointsPerUsd);
    if (!Number.isSafeInteger(points) || points === 0) throw new Error('invalid points amount');
    return this.#req('POST', '/admin/api/points', {
      user_id: Number(id), delta: points, note: 'dsh-fleet quota',
    });
  }

  async listTokens(userId) {
    return (await this.#req('GET', `/admin/api/device-tokens?user_id=${Number(userId)}`)).tokens ?? [];
  }

  async createToken({ userId, name, modelLimits = [], modelLimitsEnabled = false }) {
    const result = await this.#req('POST', '/admin/api/device-tokens', {
      user_id: Number(userId),
      name,
      model_limits: modelLimits,
      model_limits_enabled: modelLimitsEnabled === true,
    });
    return result.token;
  }

  async updateToken(id, { modelLimits, modelLimitsEnabled, status }) {
    const body = {};
    if (modelLimits !== undefined) body.model_limits = modelLimits;
    if (modelLimitsEnabled !== undefined) body.model_limits_enabled = modelLimitsEnabled;
    if (status !== undefined) body.status = status;
    return (await this.#req('PATCH', `/admin/api/device-tokens/${Number(id)}`, body)).token;
  }

  async getTokenKey(id) {
    return (await this.#req('GET', `/admin/api/device-tokens/${Number(id)}/key`)).key;
  }

  async deleteToken(id) {
    return this.#req('POST', `/admin/api/device-tokens/${Number(id)}/revoke`);
  }
}

export class CompositeClient {
  constructor(account, gateway) {
    this.account = account;
    this.gateway = gateway;
  }

  currency(...args) { return this.account.currency(...args); }
  listUsers(...args) { return this.account.listUsers(...args); }
  verifyLogin(...args) { return this.account.verifyLogin(...args); }
  introspect(...args) { return this.account.introspect(...args); }
  setUserPassword(...args) { return this.account.setUserPassword(...args); }
  findUserByUsername(...args) { return this.account.findUserByUsername(...args); }
  createUser(...args) { return this.account.createUser(...args); }
  getUser(...args) { return this.account.getUser(...args); }
  addQuota(...args) { return this.account.addQuota(...args); }
  listTokens(...args) { return this.account.listTokens(...args); }
  createToken(...args) { return this.account.createToken(...args); }
  updateToken(...args) { return this.account.updateToken(...args); }
  getTokenKey(...args) { return this.account.getTokenKey(...args); }
  deleteToken(...args) { return this.account.deleteToken(...args); }

  getOptions(...args) { return this.gateway.getOptions(...args); }
  setOptions(...args) { return this.gateway.setOptions(...args); }
  listChannels(...args) { return this.gateway.listChannels(...args); }
  createChannel(...args) { return this.gateway.createChannel(...args); }
  updateChannel(...args) { return this.gateway.updateChannel(...args); }
  deleteChannel(...args) { return this.gateway.deleteChannel(...args); }
  channelBalance(...args) { return this.gateway.channelBalance(...args); }
  listLogs(...args) { return this.gateway.listLogs(...args); }
  sumQuota(...args) { return this.gateway.sumQuota(...args); }
  usageDaily(...args) { return this.gateway.usageDaily(...args); }
  usageByModel(...args) { return this.gateway.usageByModel(...args); }
  pricing(...args) { return this.gateway.pricing(...args); }
  pricingPreview(...args) { return this.gateway.pricingPreview(...args); }
}
