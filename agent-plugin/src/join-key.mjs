// 入网密钥的解析 —— 与控制面 `control-plane/src/join-key.mjs` 是同一个格式的两端实现。
//
// 形状：DFK1-<base64url(JSON{c: 控制面地址, k: 密钥})>
// 密钥里编着地址，所以员工只要粘**一样东西**，插件就知道该找谁入网（不必再填 URL）。
// 格式两端各写一份（两个包不能互相 import：插件要能单独装到任意机器上），
// 一致性由 control-plane/test-e2e.mjs 里的往返断言守着。
const PREFIX = 'DFK1-';

export function decodeJoinKey(text) {
  const raw = String(text ?? '').trim();
  // 允许整段粘贴里带空格/换行（从聊天工具里复制经常带）
  const compact = raw.replace(/\s+/g, '');
  if (!compact.startsWith(PREFIX)) throw new Error(`这不是一份入网密钥（应以 ${PREFIX} 开头）`);
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(compact.slice(PREFIX.length), 'base64url').toString('utf8'));
  } catch {
    throw new Error('入网密钥内容解不开（复制时可能少了字符）');
  }
  const cp = String(parsed?.c ?? '').trim().replace(/\/+$/, '');
  const key = String(parsed?.k ?? '').trim();
  if (!cp || !key) throw new Error('入网密钥里没有控制面地址或密钥');
  if (!/^https?:\/\//i.test(cp)) throw new Error(`入网密钥里的控制面地址不可用：${cp}`);
  return { cp, key };
}

/** 只在测试里用（控制面自己那份才是签发方） */
export function encodeJoinKey({ cp, key }) {
  return PREFIX + Buffer.from(JSON.stringify({ c: String(cp).replace(/\/+$/, ''), k: String(key) }), 'utf8').toString('base64url');
}
