import assert from 'node:assert/strict';
import { loginAccount } from './src/account-login.mjs';

let pass = 0, fail = 0;
const test = async (name, work) => {
  try { await work(); pass += 1; console.log(`  ✓ ${name}`); }
  catch (error) { fail += 1; console.log(`  ✗ ${name}\n${error.stack}`); }
};

const response = (status, body, headers = {}) => new Response(body === undefined ? undefined : JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json', ...headers },
});

await test('用户名密码换 access token，密码不进入返回值和落盘路径', async () => {
  const calls = [];
  const fetcher = async (url, init) => {
    calls.push({ url, init });
    if (url.endsWith('/sign-in')) {
      const headers = new Headers();
      headers.append('set-cookie', 'new_api_refresh=refresh-1; Path=/; HttpOnly; SameSite=Strict');
      return new Response(null, { status: 302, headers });
    }
    if (url.endsWith('/api/user/auth/refresh')) {
      return response(200, { success: true, data: { access_token: 'access-1', user: { id: 7, username: 'alice' } } });
    }
    throw new Error(`unexpected ${url}`);
  };
  const out = await loginAccount('https://account.test/', 'alice', 'secret', fetcher);
  assert.equal(out.accessToken, 'access-1');
  assert.equal(out.user.username, 'alice');
  assert.equal(calls[0].url, 'https://account.test/sign-in');
  assert.equal(calls[0].init.body.toString(), 'username=alice&password=secret');
  assert.equal(calls[1].init.headers.cookie, 'new_api_refresh=refresh-1');
  assert.equal(JSON.stringify(out).includes('secret'), false);
});

await test('错误密码和缺失会话都报错', async () => {
  await assert.rejects(
    loginAccount('https://account.test', 'alice', 'bad', async () => new Response('no', { status: 401 })),
    /账号或密码错误/,
  );
  await assert.rejects(
    loginAccount('https://account.test', 'alice', 'secret', async () => new Response(null, { status: 302 })),
    /没有返回会话/,
  );
});

console.log(`结果：${pass} 通过${fail ? ` / ${fail} 失败` : ''}`);
process.exit(fail ? 1 : 0);
