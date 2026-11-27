// 入网密钥解析的回归：格式两端各写一份（控制面签发、插件解析），这里守住插件这一侧。
import assert from 'node:assert/strict';
import { decodeJoinKey, encodeJoinKey } from './src/join-key.mjs';

let pass = 0;
const t = (name, fn) => {
  try { fn(); console.log(`  ✓ ${name}`); pass++; }
  catch (e) { console.log(`  ✗ ${name}\n     ${e.message.split('\n')[0]}`); process.exitCode = 1; }
};

console.log('① 往返');
t('编出来能解回去', () => {
  const tok = encodeJoinKey({ cp: 'http://127.0.0.1:3400', key: 'abc123' });
  assert.deepEqual(decodeJoinKey(tok), { cp: 'http://127.0.0.1:3400', key: 'abc123' });
});
t('地址尾部的斜杠会被去掉（拼路径时不会出现 //）',
  () => assert.equal(decodeJoinKey(encodeJoinKey({ cp: 'http://x:1/', key: 'k' })).cp, 'http://x:1'));
t('前缀是 DFK1-（换格式时能明确报错，而不是解出乱码）',
  () => assert.ok(encodeJoinKey({ cp: 'http://x', key: 'k' }).startsWith('DFK1-')));

console.log('\n② 容错与拒绝');
t('从聊天工具里粘过来带的空格/换行能容忍', () => {
  const tok = encodeJoinKey({ cp: 'http://x:1', key: 'k' });
  assert.deepEqual(decodeJoinKey(`  ${tok.slice(0, 12)}\n${tok.slice(12)}  `), { cp: 'http://x:1', key: 'k' });
});
t('空/别的字符串直接拒绝', () => {
  assert.throws(() => decodeJoinKey(''), /入网密钥/);
  assert.throws(() => decodeJoinKey('sk-abcdef'), /入网密钥/);
});
t('前缀对但内容坏了要报「复制少了字符」，而不是抛底层异常',
  () => assert.throws(() => decodeJoinKey('DFK1-%%%%'), /复制/));
t('缺地址或缺密钥都要拒绝', () => {
  const noCp = 'DFK1-' + Buffer.from(JSON.stringify({ k: 'x' }), 'utf8').toString('base64url');
  const noKey = 'DFK1-' + Buffer.from(JSON.stringify({ c: 'http://x' }), 'utf8').toString('base64url');
  assert.throws(() => decodeJoinKey(noCp), /没有控制面地址/);
  assert.throws(() => decodeJoinKey(noKey), /没有控制面地址/);
});
t('地址必须是 http(s)（避免有人粘进来一段任意字符串当地址）', () => {
  const bad = 'DFK1-' + Buffer.from(JSON.stringify({ c: 'file:///etc', k: 'x' }), 'utf8').toString('base64url');
  assert.throws(() => decodeJoinKey(bad), /地址不可用/);
});

console.log(`\n结果：${pass} 通过`);
