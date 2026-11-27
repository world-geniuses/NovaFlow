// NovaFlow 账号登录：用用户名/密码换一个短期 access token。
// 只用于入网；密码不落盘，access token 也不落盘，设备凭据由控制面另行签发。

const trimBase = (value) => String(value ?? '').trim().replace(/\/+$/, '');

export const DEFAULT_ACCOUNT_BASE = 'https://account.lanjiaotrade.com';

/**
 * @param {string} accountBase - NovaFlow Account origin.
 * @param {string} username - NovaFlow username or email.
 * @param {string} password - Account password.
 * @param {typeof fetch} [fetcher] - Test seam.
 * @returns {Promise<{ accessToken: string, user: object | null }>}
 */
export async function loginAccount(accountBase, username, password, fetcher = fetch) {
  const base = trimBase(accountBase) || DEFAULT_ACCOUNT_BASE;
  if (!username || !password) throw new Error('需要 NovaFlow 账号和密码');
  const signIn = await fetcher(`${base}/sign-in`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ username, password }),
    redirect: 'manual',
  });
  if (signIn.status !== 302 && signIn.status !== 200) throw new Error('NovaFlow 账号或密码错误');
  const cookies = signIn.headers.getSetCookie?.() ?? [];
  const raw = cookies[0] ?? signIn.headers.get('set-cookie') ?? '';
  const cookie = raw.split(';', 1)[0];
  if (!cookie) throw new Error('NovaFlow 登录没有返回会话');
  const refresh = await fetcher(`${base}/api/user/auth/refresh`, {
    method: 'POST',
    headers: { cookie },
  });
  const body = await refresh.json().catch(() => ({}));
  const accessToken = body?.data?.access_token;
  if (!refresh.ok || typeof accessToken !== 'string' || accessToken === '') {
    throw new Error(body?.message || 'NovaFlow 登录失败');
  }
  return { accessToken, user: body?.data?.user ?? null };
}
