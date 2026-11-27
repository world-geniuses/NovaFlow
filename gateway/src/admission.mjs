// 准入与路由：令牌 → 白名单 → 配额 → 渠道。
//
// 状态码沿用现网语义（控制面与 e2e 断言都依赖它们）：
//   401 令牌问题 · 403 无权/额度不足/未配价 · 503 没有可用渠道
// 「未配价」故意归到 4xx：它是配置问题，用 5xx 会被客户端当成可重试而反复打上游。

export class GateError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** 校验 Authorization: Bearer <key>，返回 { token, user } */
export function authenticate(store, authHeader) {
  const key = String(authHeader ?? '').replace(/^Bearer\s+/i, '').trim();
  if (!key) throw new GateError(401, 'missing_token', '缺少令牌：请求头需要 Authorization: Bearer <key>');
  const token = store.getTokenByKey(key);
  if (!token) throw new GateError(401, 'invalid_token', '令牌无效');
  if (token.status !== 1) throw new GateError(401, 'token_disabled', '令牌已停用');
  const user = store.getUser(token.user_id);
  if (!user) throw new GateError(401, 'user_missing', '令牌对应的账号不存在');
  if (user.status !== 1) throw new GateError(403, 'user_disabled', '账号已停用');
  store.db.prepare('UPDATE tokens SET accessed_at = ? WHERE id = ?').run(new Date().toISOString(), token.id);
  return { token, user };
}

/**
 * 这个令牌实际能用哪些模型 = **策略允许 ∩ 网关实际提供**。
 * 只声明网关真有的模型，前端才不会出现「点了就报错」的模型。
 */
export function allowedModels(store, token, user) {
  const catalog = store.channelModels({ group: user.group_name });
  if (!token.model_limits_enabled) return catalog;
  const limits = JSON.parse(token.model_limits || '[]');
  return limits.filter((m) => catalog.includes(m));
}

/** 额度是**硬闸门**；令牌级额度是软的（可扣成负数），不在这里拦 */
export function assertQuota(user) {
  if (user.quota <= 0) throw new GateError(403, 'quota_exhausted', '账号额度不足，剩余额度为 0');
}

/** 挑候选渠道：启用的、提供该模型的、同分组的；返回优先级最高的一组（同优先级内按权重随机） */
export function routeChannels(store, user, model) {
  const cands = store.listChannels({ onlyEnabled: true }).filter((c) => (
    c.group_name === user.group_name
    && c.models.split(',').map((s) => s.trim()).includes(model)
  ));
  if (!cands.length) throw new GateError(503, 'no_channel', `没有可用渠道提供模型 ${model}`);
  const best = Math.max(...cands.map((c) => c.priority));
  return cands.filter((c) => c.priority === best);
}

/** 同优先级里按 weight 加权随机；只有一个就直接返回（保证测试可预期） */
export function pickChannel(cands, rng = Math.random) {
  if (cands.length === 1) return cands[0];
  const total = cands.reduce((s, c) => s + Math.max(1, c.weight ?? 1), 0);
  let x = rng() * total;
  for (const c of cands) {
    x -= Math.max(1, c.weight ?? 1);
    if (x <= 0) return c;
  }
  return cands[cands.length - 1];
}
