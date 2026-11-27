// 上游账户余额。
//
// 比 new-api 多做一件事：**把币种带回来**。
// 实测 DeepSeek 的 /user/balance 返回 { is_available, balance_infos:[{currency, total_balance, ...}] }，
// 币种是 CNY；new-api 把它归一成一个裸数字交给我们，于是看板上只能标「原始值」。
// 自研网关不再丢这个信息 —— 但**也绝不替上游换算币种**，只如实转述。
export const BALANCE_SUPPORTED = new Set(['deepseek']);

export function balanceSupported(channel) {
  if (BALANCE_SUPPORTED.has(channel.type)) return true;
  try { return /(^|\.)deepseek\.com$/i.test(new URL(channel.base_url).hostname); } catch { return false; }
}

/**
 * @returns {Promise<{balance:number, currency:string|null, available:boolean|null, granted:number|null, toppedUp:number|null}>}
 * 查不到就**抛错**，不返回 0 —— 未知不能伪装成余额为零。
 */
export async function fetchBalance(channel, { fetchImpl = fetch, timeoutMs = 15000 } = {}) {
  if (!balanceSupported(channel)) {
    throw new Error(`渠道「${channel.name}」的类型暂不支持查余额（type=${channel.type}）`);
  }
  const base = String(channel.base_url).replace(/\/+$/, '');
  let res;
  try {
    res = await fetchImpl(`${base}/user/balance`, {
      headers: { authorization: `Bearer ${channel.api_key}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw new Error(`连不上上游余额接口：${e?.message ?? e}`);
  }
  if (!res.ok) throw new Error(`上游余额接口返回 ${res.status}`);
  let body;
  try { body = await res.json(); } catch { throw new Error('上游余额接口返回的不是 JSON'); }
  const info = body?.balance_infos?.[0];
  const num = Number(info?.total_balance);
  if (!info || !Number.isFinite(num)) throw new Error('上游未返回可识别的余额');
  return {
    balance: num,
    currency: typeof info.currency === 'string' ? info.currency : null,
    available: typeof body.is_available === 'boolean' ? body.is_available : null,
    granted: Number.isFinite(Number(info.granted_balance)) ? Number(info.granted_balance) : null,
    toppedUp: Number.isFinite(Number(info.topped_up_balance)) ? Number(info.topped_up_balance) : null,
  };
}
