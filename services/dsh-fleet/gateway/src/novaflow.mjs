// NovaFlow Account billing adapter for the dsh-fleet gateway.
// The gateway keeps channel routing, retries and logs; identity, points and
// model limits come from NovaFlow Account.
export class NovaFlowError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export class NovaFlowClient {
  constructor({ baseUrl, internalToken }) {
    this.baseUrl = String(baseUrl).replace(/\/+$/, '');
    this.internalToken = internalToken ?? '';
  }

  async #req(method, path, body) {
    let res;
    try {
      res = await fetch(this.baseUrl + path, {
        method,
        signal: AbortSignal.timeout(10_000),
        headers: {
          'x-internal-token': this.internalToken,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    } catch (error) {
      throw new NovaFlowError(502, 'account_unavailable', String(error?.message ?? error));
    }
    const text = await res.text();
    let data;
    try { data = text ? JSON.parse(text) : {}; } catch { data = text; }
    if (!res.ok) {
      throw new NovaFlowError(res.status, data?.error?.code ?? data?.error ?? 'account_error', String(data?.message ?? data?.error ?? 'account error'));
    }
    return data;
  }

  async introspect(token) {
    try {
      const result = await this.#req('POST', '/internal/introspect', { token });
      return result.ok ? result : null;
    } catch (error) {
      if (error.status === 401) return null;
      throw error;
    }
  }

  async models(userId, deviceTokenId) {
    const query = new URLSearchParams({ user_id: String(userId) });
    if (deviceTokenId !== null && deviceTokenId !== undefined) query.set('device_token_id', String(deviceTokenId));
    return (await this.#req('GET', `/internal/models?${query.toString()}`)).models ?? [];
  }

  async authorize({ userId, model, promptTokens, maxTokens, deviceTokenId }) {
    return this.#req('POST', '/internal/authorize', {
      user_id: userId,
      model,
      prompt_tokens: promptTokens,
      max_tokens: maxTokens,
      device_token_id: deviceTokenId,
    });
  }

  async settle({ holdId, usage }) {
    return this.#req('POST', '/internal/settle', { hold_id: holdId, usage });
  }

  async release({ holdId }) {
    return this.#req('POST', '/internal/release', { hold_id: holdId });
  }
}
