// 入网密钥的字符串格式 —— 两端（这里是控制面，插件侧在 agent-plugin/src/join-key.mjs）
// 各实现一份，格式写在 README 里，e2e 里有一致性断言。
//
// 为什么要自带地址：员工只该粘**一样东西**。密钥里带上控制面地址，插件粘完就知道该找谁入网，
// 不必再让员工填 URL（填错一个端口就是一次失败的排查）。
//
// 形状：DFK1-<base64url(JSON{c: 控制面地址, k: 密钥)>  —— 一整串、无分隔符，不会因为复制时漏了某一段而错位。
// 版本前缀 DFK1 是为了以后换格式时能明确报「这串不是我这版能认的」，而不是解出一堆乱码。
const PREFIX = 'DFK1-';

export function encodeJoinKey({ cp, key }) {
  if (!cp || !key) throw new Error('encodeJoinKey 需要 cp 与 key');
  const payload = JSON.stringify({ c: String(cp).replace(/\/+$/, ''), k: String(key) });
  return PREFIX + Buffer.from(payload, 'utf8').toString('base64url');
}

export function decodeJoinKey(text) {
  const raw = String(text ?? '').trim();
  if (!raw.startsWith(PREFIX)) throw new Error(`这不是一份入网密钥（应以 ${PREFIX} 开头）`);
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(raw.slice(PREFIX.length), 'base64url').toString('utf8'));
  } catch {
    throw new Error('入网密钥内容解不开（复制时可能少了字符）');
  }
  const cp = String(parsed?.c ?? '').trim();
  const key = String(parsed?.k ?? '').trim();
  if (!cp || !key) throw new Error('入网密钥里没有控制面地址或密钥');
  return { cp, key };
}
