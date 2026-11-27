// 口令与令牌的密码学原语。只用 node:crypto，不引外部依赖。
//
// 口令用 scrypt（内置、够强、无需 bcrypt 依赖），存成自描述字符串：
//   scrypt$N$r$p$<salt hex>$<hash hex>
// 令牌 key 按 DESIGN.md 的决定**存明文**（本地团队网关，控制面要能把 key 一次性交给那台 dsh），
// 所以直接用 key 建索引查，不做哈希 —— 这一点和存口令是不同的取舍，别混。
import { randomBytes, scryptSync, timingSafeEqual, createHash } from 'node:crypto';

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 32 };

export function hashPassword(password) {
  if (typeof password !== 'string' || password.length === 0) throw new Error('口令不能为空');
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, SCRYPT.keylen, SCRYPT);
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString('hex')}$${hash.toString('hex')}`;
}

export function verifyPassword(password, stored) {
  if (typeof password !== 'string' || typeof stored !== 'string') return false;
  const parts = stored.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, N, r, p, saltHex, hashHex] = parts;
  let expected;
  try {
    expected = Buffer.from(hashHex, 'hex');
    const actual = scryptSync(password, Buffer.from(saltHex, 'hex'), expected.length, {
      N: Number(N), r: Number(r), p: Number(p),
    });
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

/** 生成一枚网关令牌 key（明文存库，见上面的取舍） */
export const newTokenKey = () => `sk-${randomBytes(24).toString('hex')}`;

/** 取 token 的稳定指纹，日志/审计里用它代替明文 key */
export const keyFingerprint = (key) => createHash('sha256').update(String(key)).digest('hex').slice(0, 12);
