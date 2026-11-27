// 管理面 API 回归测试：成员、令牌、渠道、余额、计量、选项、价格表。
// 上游余额用一个假接口来喂，所以不碰真实额度。
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGateway } from './src/server.mjs';

const ADMIN = 'test-admin-token';

let pass = 0;
const t = async (name, fn) => {
  try { await fn(); console.log(`  ✓ ${name}`); pass++; }
  catch (e) { console.log(`  ✗ ${name}\n     ${e.message.split('\n')[0]}`); process.exitCode = 1; }
};

// 假上游：只要余额接口（形状照抄实测的 DeepSeek /user/balance）
const upstream = http.createServer((req, res) => {
  if (req.url === '/user/balance') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      is_available: true,
      balance_infos: [{ currency: 'CNY', total_balance: '62.78', granted_balance: '0.00', topped_up_balance: '62.78' }],
    }));
    return;
  }
  res.writeHead(404).end('{}');
});
await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
const upstreamBase = `http://127.0.0.1:${upstream.address().port}`;

const dir = mkdtempSync(path.join(os.tmpdir(), 'fleet-gateway-admin-'));
const gw = createGateway({ dbPath: path.join(dir, 'gw.db'), adminToken: ADMIN, log: () => {} });
const addr = await gw.listen(0, '127.0.0.1');
const base = `http://127.0.0.1:${addr.port}`;
const H = { authorization: `Bearer ${ADMIN}`, 'content-type': 'application/json' };
const api = async (method, p, body) => {
  const r = await fetch(base + p, { method, headers: H, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, body: await r.json() };
};

console.log('① 鉴权');
await t('不带令牌 → 401', async () => {
  const r = await fetch(`${base}/api/users`);
  assert.equal(r.status, 401);
  assert.equal((await r.json()).error.code, 'admin_unauthorized');
});
await t('令牌错 → 401', async () => {
  const r = await fetch(`${base}/api/users`, { headers: { authorization: 'Bearer wrong' } });
  assert.equal(r.status, 401);
});
await t('未配置管理令牌的网关：管理面整体不可用 → 503', async () => {
  const gw2 = createGateway({ dbPath: path.join(dir, 'gw2.db'), adminToken: '', log: () => {} });
  const a2 = await gw2.listen(0, '127.0.0.1');
  const r = await fetch(`http://127.0.0.1:${a2.port}/api/users`);
  assert.equal(r.status, 503);
  assert.equal((await r.json()).error.code, 'admin_disabled');
  await gw2.close();
});
await t('数据面不受影响（/health 仍 200）', async () => {
  assert.equal((await fetch(`${base}/health`)).status, 200);
});

console.log('\n② 成员');
const created = await api('POST', '/api/users', { username: 'wangwu', password: 'Df!wangwu', displayName: '王五', quota: 5 });
const userId = created.body.user.id;
await t('建号：金额按 quota_per_unit 折算成 quota', () => assert.equal(created.body.user.quota, 5 * 500000));
await t('返回体不含口令哈希', () => assert.equal(created.body.user.password_hash, undefined));
await t('重名 → 409', async () => {
  const r = await api('POST', '/api/users', { username: 'wangwu', password: 'x' });
  assert.equal(r.status, 409);
  assert.equal(r.body.error.code, 'user_exists');
});
await t('按用户名查（控制面用它判断员工是否已建）', async () => {
  assert.equal((await api('GET', '/api/users/find?username=wangwu')).body.user.id, userId);
  assert.equal((await api('GET', '/api/users/find?username=nobody')).body.user, null);
});
await t('加额度 / 扣额度', async () => {
  assert.equal((await api('POST', `/api/users/${userId}/quota`, { amount: 1 })).body.user.quota, 6 * 500000);
  assert.equal((await api('POST', `/api/users/${userId}/quota`, { amount: -6 })).body.user.quota, 0);
});
await t('查不存在的成员 → 404', async () => {
  assert.equal((await api('GET', '/api/users/9999')).status, 404);
});

await t('密码校验和改密必须通过管理令牌，返回体不含凭据', async () => {
  const body = { username:'wangwu', password:'Df!wangwu' };
  assert.equal((await fetch(base+'/api/users/verify-login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)})).status,401);
  assert.deepEqual((await api('POST','/api/users/verify-login',body)).body.user,{id:userId,username:'wangwu'});
  assert.equal((await api('POST','/api/users/verify-login',{...body,password:'wrong'})).body.user,null);
  assert.equal((await api('POST','/api/users/verify-login',{username:'unknown',password:'wrong'})).body.user,null);
  assert.equal((await api('POST',`/api/users/${userId}/password`,{password:'short'})).status,400);
  const password='changed-user-password';
  assert.deepEqual((await api('POST',`/api/users/${userId}/password`,{password})).body,{ok:true});
  assert.notEqual(gw.store.getUser(userId).password_hash,password);
  assert.equal((await api('POST','/api/users/verify-login',body)).body.user,null);
  assert.equal((await api('POST','/api/users/verify-login',{...body,password})).body.user.id,userId);
  gw.store.setUserStatus(userId,2);
  assert.equal((await api('POST','/api/users/verify-login',{...body,password})).body.user,null);
  gw.store.setUserStatus(userId,1);
});

console.log('\n③ 令牌');
const tk = await api('POST', '/api/tokens', { userId, name: 'dsh-fleet:wangwu:fleet-mac', modelLimits: ['deepseek-flash'], modelLimitsEnabled: true, remainQuota: 10 });
const tokenId = tk.body.token.id;
await t('建令牌会**连明文 key 一起返回**（入网时要一次性交给员工端）', () => {
  assert.match(tk.body.token.key, /^sk-[0-9a-f]{48}$/);
});
await t('列令牌**不带 key**（日常读取不该暴露密钥）', async () => {
  const r = await api('GET', `/api/tokens?userId=${userId}`);
  assert.equal(r.body.tokens.length, 1);
  assert.equal(r.body.tokens[0].key, undefined);
  assert.equal(r.body.tokens[0].name, 'dsh-fleet:wangwu:fleet-mac');
});
await t('取 key 是一等接口（不用先过一套安全校验）', async () => {
  assert.equal((await api('GET', `/api/tokens/${tokenId}/key`)).body.key, tk.body.token.key);
});
await t('改白名单与软额度（金额口径同样是货币单位）', async () => {
  const r = await api('PATCH', `/api/tokens/${tokenId}`, { modelLimits: ['deepseek-flash', 'deepseek-v4-pro'], remainQuota: 3 });
  assert.deepEqual(JSON.parse(r.body.token.model_limits), ['deepseek-flash', 'deepseek-v4-pro']);
  assert.equal(r.body.token.remain_quota, 3 * 500000);
});
await t('删令牌', async () => {
  const tmp = await api('POST', '/api/tokens', { userId, name: 'tmp' });
  assert.equal((await api('DELETE', `/api/tokens/${tmp.body.token.id}`)).body.ok, true);
  assert.equal((await api('GET', `/api/tokens/${tmp.body.token.id}/key`)).status, 404);
});

console.log('\n④ 渠道与上游余额');
const ch = await api('POST', '/api/channels', { name: 'DeepSeek', type: 'deepseek', baseURL: upstreamBase, apiKey: 'sk-upstream', models: ['deepseek-flash', 'deepseek-v4-pro'] });
const chId = ch.body.channel.id;
await t('建渠道', () => assert.equal(ch.body.channel.models, 'deepseek-flash,deepseek-v4-pro'));
await t('重名 → 409', async () => assert.equal((await api('POST', '/api/channels', { name: 'DeepSeek', baseURL: 'x', apiKey: 'y' })).status, 409));
await t('缺字段 → 400', async () => assert.equal((await api('POST', '/api/channels', { name: 'x' })).status, 400));
await t('查余额：把**币种**带回来（new-api 会丢）', async () => {
  const r = await api('GET', `/api/channels/${chId}/balance`);
  assert.equal(r.status, 200);
  assert.equal(r.body.balance, 62.78);
  assert.equal(r.body.currency, 'CNY');
  assert.equal(r.body.available, true);
  assert.equal(r.body.toppedUp, 62.78);
});
await t('余额顺带落库到渠道上', () => assert.equal(gw.store.getChannel(chId).balance, 62.78));
await t('不支持的渠道类型：报错而不是返回 0', async () => {
  const other = await api('POST', '/api/channels', { name: 'other', type: 'openai', baseURL: 'https://example.com', apiKey: 'k', models: ['m'] });
  const r = await api('GET', `/api/channels/${other.body.channel.id}/balance`);
  assert.equal(r.status, 500);
  assert.match(r.body.error.message, /暂不支持查余额/);
});
await t('改渠道（含启停）', async () => {
  const r = await api('PATCH', `/api/channels/${chId}`, { status: 2, priority: 5 });
  assert.equal(r.body.channel.status, 2);
  assert.equal(r.body.channel.priority, 5);
  await api('PATCH', `/api/channels/${chId}`, { status: 1 });
});

console.log('\n⑤ 计量视图');
gw.store.insertLog({ username: 'wangwu', tokenName: 'fleet-mac', modelName: 'deepseek-flash', promptTokens: 1200, completionTokens: 300, cacheTokens: 800, quota: 900, status: 'ok' });
gw.store.insertLog({ username: 'wangwu', modelName: 'deepseek-flash', promptTokens: 35, completionTokens: 16, quota: 7, status: 'ok' });
await t('日志按用户名过滤 + 分页', async () => {
  const r = await api('GET', '/api/logs?username=wangwu&pageSize=1');
  assert.equal(r.body.total, 2);
  assert.equal(r.body.items.length, 1);
});
await t('窗口汇总给四桶 + 请求数', async () => {
  const r = await api('GET', '/api/usage?username=wangwu');
  assert.equal(r.body.quota, 907);
  assert.equal(r.body.input, 1235);
  assert.equal(r.body.cacheRead, 800);
  assert.equal(r.body.requests, 2);
});
// 看板要的两张图：按天趋势、按模型分布。口径必须与 /api/usage 同源，否则腿上的图和账单会对不上。
await t('按天聚合：缺数据的天补 0，天数是整数', async () => {
  const r = await api('GET', '/api/usage/daily?days=7');
  assert.equal(r.body.days.length, 7);
  assert.equal(r.body.quotaPerUnit, 500000);
  const today = r.body.days[r.body.days.length - 1];
  assert.equal(today.requests, 2);                 // 上面两条日志都在今天
  assert.equal(today.quota, 907);
  assert.ok(r.body.days.every((d) => typeof d.day === 'string' && d.day.length === 10));
  assert.ok(r.body.days.every((d) => Number.isFinite(d.quota)));
});
await t('按天聚合：days 超范围被夹住', async () => {
  assert.equal((await api('GET', '/api/usage/daily?days=9999')).body.days.length, 90);
  assert.equal((await api('GET', '/api/usage/daily?days=0')).body.days.length, 1);
});
await t('按模型聚合：分组求和并按额度降序', async () => {
  gw.store.insertLog({ username: 'lisi', modelName: 'test-a', promptTokens: 10, quota: 3, status: 'ok' });
  const r = await api('GET', '/api/usage/by-model');
  assert.equal(r.body.models.length, 2);
  assert.equal(r.body.models[0].model, 'deepseek-flash');
  assert.equal(r.body.models[0].quota, 907);
  assert.equal(r.body.models[0].requests, 2);
  assert.equal(r.body.models[1].model, 'test-a');
  assert.equal(r.body.models[1].quota, 3);
});
await t('按模型聚合：时间窗之外的不算进来', async () => {
  const future = Math.floor(Date.now() / 1000) + 60;
  assert.equal((await api(`GET`, `/api/usage/by-model?start=${future}`)).body.models.length, 0);
});

console.log('\n⑥ 选项与价格表');
await t('读选项', async () => assert.equal((await api('GET', '/api/options')).body.options.quota_per_unit, 500000));
await t('写选项（合并）', async () => {
  await api('PUT', '/api/options', { quota_display_type: 'CNY', model_pricing: { 'deepseek-flash': 'tier("standard", p * 1 + c * 2)' } });
  const o = (await api('GET', '/api/options')).body.options;
  assert.equal(o.quota_display_type, 'CNY');
  assert.equal(o.quota_per_unit, 500000);        // 没被冲掉
  assert.equal(o.model_pricing['deepseek-flash'], 'tier("standard", p * 1 + c * 2)');
});
await t('价格表：标注哪些模型配了价、由哪些渠道提供', async () => {
  const r = await api('GET', '/api/pricing');
  const flash = r.body.models.find((m) => m.model_name === 'deepseek-flash');
  const pro = r.body.models.find((m) => m.model_name === 'deepseek-v4-pro');
  assert.equal(flash.priced, true);
  assert.equal(pro.priced, false);
  assert.equal(pro.expr, null);
  assert.deepEqual(flash.channels, [{ id: chId, name: 'DeepSeek' }]);
  assert.equal(r.body.quota_per_unit, 500000);
});
await t('价格预览：给定用量算出 quota 与档位', async () => {
  const r = await api('POST', '/api/pricing/preview', { expr: 'tier("standard", p * 1 + c * 2)', usage: { p: 1200, c: 300 } });
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);
  assert.equal(r.body.quota, 900);
  assert.equal(r.body.tier, 'standard');
});
await t('价格预览：不传 expr 就用该模型已配的价', async () => {
  const r = await api('POST', '/api/pricing/preview', { model: 'deepseek-flash', usage: { p: 100, c: 0 } });
  assert.equal(r.body.ok, true);
  assert.equal(r.body.quota, 50);       // p*1 → 100/1e6 × 500000 = 50
});
await t('价格预览：表达式写错要看得见（200 + ok:false，不是 500）', async () => {
  const r = await api('POST', '/api/pricing/preview', { expr: 'p * ' });
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, false);
  assert.match(r.body.error, /表达式/);
});
await t('价格预览：分时表达式会带出命中的档位', async () => {
  const r = await api('POST', '/api/pricing/preview', { expr: 'hour("UTC") < 4 ? tier("a", p * 1) : tier("b", p * 2)', usage: { p: 1000000 }, now: '2026-10-02T02:00:00Z' });
  assert.equal(r.body.tier, 'a');
  assert.equal(r.body.quota, 500000);
});
await t('未知管理路由 → 404', async () => assert.equal((await api('GET', '/api/nope')).status, 404));

await gw.close();
upstream.close();
rmSync(dir, { recursive: true, force: true });
console.log(`\n结果：${pass} 通过`);
