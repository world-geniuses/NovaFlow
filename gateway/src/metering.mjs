// 计价与计量落库：一次请求收尾时算钱、扣额度、写日志。
//
// 两条口径：
//   1) usage 优先取**上游回报值**；拿不到（上游失败/提前断开）就按请求体估算 prompt 长度。
//   2) **失败请求也计 prompt 费** —— 已拍板保留，与现网一致（上游确实收了这笔钱）。
import { quotaFor } from './pricing.mjs';

/** 模型价：options.model_pricing = { "<model>": "<表达式>" }。没配就是没配，不兜底。 */
export function priceFor(store, model) {
  const table = store.getOption('model_pricing', {}) || {};
  const expr = table[model];
  return typeof expr === 'string' && expr.trim() ? { expr } : null;
}

/**
 * 估算 prompt token（上游没回报 usage 时用）。
 * 中日韩字符按 1 token、其余按 4 字符 1 token —— 只用于失败请求计费，不用于正常计量。
 */
export function estimatePromptTokens(body) {
  const msgs = Array.isArray(body?.messages) ? body.messages : [];
  const text = msgs.map((m) => (typeof m?.content === 'string' ? m.content : JSON.stringify(m?.content ?? ''))).join('\n');
  let cjk = 0; let other = 0;
  for (const ch of text) (ch.codePointAt(0) >= 0x2e80 ? cjk++ : other++);
  return Math.max(1, cjk + Math.ceil(other / 4));
}

/**
 * 收尾：算 quota → 扣账号额度 → 记令牌用量 → 写计量日志。
 * @returns {{quota:number, usd:number, tier:string|null, logId:number, usage:object, estimated:boolean}}
 */
export function settle({ store, token, user, model, channelId = null, usage, body, startedAt = Date.now(), isStream = false, status = 'ok', other = {} }) {
  const priced = priceFor(store, model);
  if (!priced) throw new Error(`模型 ${model} 未配置价格，不该走到计费`);

  const estimated = !usage;
  const u = usage ?? { promptTokens: estimatePromptTokens(body), completionTokens: 0, cacheTokens: 0, cacheWriteTokens: 0 };
  const cacheHit = Math.min(u.cacheTokens ?? 0, u.promptTokens ?? 0);
  const args = {
    expr: priced.expr,
    usage: {
      p: (u.promptTokens ?? 0) - cacheHit,     // 未命中 = 总输入 − 命中
      cr: cacheHit,
      c: u.completionTokens ?? 0,
      cc: u.cacheWriteTokens ?? 0,
      len: u.promptTokens ?? 0,                // 上下文长度按输入侧算
    },
    quotaPerUnit: store.getOption('quota_per_unit', 500000),
    groupRatio: groupRatioFor(store, user),
  };
  const { quota, usd, tier } = quotaFor(args);

  store.addQuota(user.id, -quota);
  store.addTokenUsage(token.id, quota);
  const logId = store.insertLog({
    userId: user.id, username: user.username,
    tokenId: token.id, tokenName: token.name,
    channelId, modelName: model,
    promptTokens: u.promptTokens ?? 0,
    completionTokens: u.completionTokens ?? 0,
    cacheTokens: cacheHit,
    quota, useTimeMs: Date.now() - startedAt, isStream, status,
    other: { ...other, tier, group_ratio: args.groupRatio, usd, estimated_tokens: estimated },
  });
  return { quota, usd, tier, logId, usage: u, estimated };
}

/** 分组倍率（团队/分组加价）；未配置就是 1 */
export function groupRatioFor(store, user) {
  const table = store.getOption('group_ratio', {}) || {};
  const r = Number(table[user?.group_name ?? 'default']);
  return Number.isFinite(r) && r > 0 ? r : 1;
}
