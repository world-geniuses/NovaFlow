// 存储层回归测试：建库迁移、口令、令牌、渠道、日志窗口聚合。
// 跑在临时目录里的独立 DB，不碰任何现网数据。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store, DEFAULT_OPTIONS } from './src/store.mjs';
import { verifyPassword, hashPassword, keyFingerprint } from './src/auth.mjs';

const dir = mkdtempSync(path.join(os.tmpdir(), 'fleet-gateway-test-'));
const dbPath = path.join(dir, 'nested', 'gateway.db');   // 故意多一层，验证会自动建目录

let pass = 0;
const t = (name, fn) => {
  try { fn(); console.log(`  ✓ ${name}`); pass++; }
  catch (e) { console.log(`  ✗ ${name}\n     ${e.message.split('\n')[0]}`); process.exitCode = 1; }
};

console.log('① 建库与迁移');
const s = new Store(dbPath);
t('自动创建目录并建库', () => assert.ok(existsSync(dbPath)));
t('user_version 落在最新版本', () => assert.equal(s.db.prepare('PRAGMA user_version').get().user_version, 1));
t('默认选项已写入', () => {
  const o = s.allOptions();
  for (const [k, v] of Object.entries(DEFAULT_OPTIONS)) assert.equal(o[k], v, k);
});
t('重复打开是幂等的（不会重复迁移/覆盖选项）', () => {
  s.setOption('quota_display_type', 'CNY');
  const again = new Store(dbPath);
  assert.equal(again.getOption('quota_display_type'), 'CNY');
});
s.setOption('quota_display_type', DEFAULT_OPTIONS.quota_display_type);

console.log('\n② 口令');
t('scrypt 自描述格式', () => {
  const h = hashPassword('Df!abc');
  assert.match(h, /^scrypt\$16384\$8\$1\$[0-9a-f]{32}\$[0-9a-f]{64}$/);
});
t('正确/错误口令', () => {
  const h = hashPassword('Df!abc');
  assert.equal(verifyPassword('Df!abc', h), true);
  assert.equal(verifyPassword('Df!abd', h), false);
  assert.equal(verifyPassword('', h), false);
});
t('垃圾哈希不抛错、只返回 false', () => {
  for (const junk of ['', 'nonsense', 'scrypt$1$2$3$4', 'bcrypt$xx']) assert.equal(verifyPassword('x', junk), false);
});

console.log('\n③ 用户');
const wang = s.createUser({ username: 'wangwu', password: 'Df!wangwu', displayName: '王五' });
t('建号并回读', () => {
  assert.equal(wang.username, 'wangwu');
  assert.equal(wang.display_name, '王五');
  assert.equal(wang.role, 'user');
});
t('用户名唯一', () => assert.throws(() => s.createUser({ username: 'wangwu', password: 'x' })));
t('登录：对的口令过，错的不过，查无此人也不过', () => {
  assert.equal(s.verifyLogin('wangwu', 'Df!wangwu').id, wang.id);
  assert.equal(s.verifyLogin('wangwu', 'nope'), null);
  assert.equal(s.verifyLogin('nobody', 'Df!wangwu'), null);
});
t('停用后登录被拒', () => {
  s.setUserStatus(wang.id, 2);
  assert.equal(s.verifyLogin('wangwu', 'Df!wangwu'), null);
  s.setUserStatus(wang.id, 1);
});
t('加额度 / 扣额度（可到负数，硬闸门在调用方判定）', () => {
  assert.equal(s.addQuota(wang.id, 500000).quota, 500000);
  assert.equal(s.addQuota(wang.id, -5000000).quota, -4500000);
  s.addQuota(wang.id, 4500000);
});

console.log('\n④ 令牌');
const tok = s.createToken({ userId: wang.id, name: 'dsh-fleet:wangwu:fleet-mac', modelLimits: ['deepseek-flash'], modelLimitsEnabled: true, remainQuota: 5000000 });
t('key 形如 sk-<48 hex> 且存的是明文', () => {
  assert.match(tok.key, /^sk-[0-9a-f]{48}$/);
  assert.equal(s.getTokenByKey(tok.key).id, tok.id);
});
t('指纹不泄露 key', () => {
  const fp = keyFingerprint(tok.key);
  assert.equal(fp.length, 12);
  assert.ok(!tok.key.includes(fp));
});
t('按用户列令牌', () => assert.equal(s.listTokens(wang.id).length, 1));
t('改模型白名单', () => {
  s.updateToken(tok.id, { modelLimits: ['deepseek-flash', 'deepseek-v4-pro'] });
  assert.deepEqual(JSON.parse(s.getToken(tok.id).model_limits), ['deepseek-flash', 'deepseek-v4-pro']);
});
t('记账：已用累加、软额度可以扣成负数（软额度不是闸门）', () => {
  s.addTokenUsage(tok.id, 900);
  const after = s.getToken(tok.id);
  assert.equal(after.used_quota, 900);
  assert.equal(after.remain_quota, 5000000 - 900);
  s.addTokenUsage(tok.id, 99999999);
  assert.ok(s.getToken(tok.id).remain_quota < 0);
});
t('删令牌', () => {
  const tmp = s.createToken({ userId: wang.id, name: 'tmp' });
  s.deleteToken(tmp.id);
  assert.equal(s.getToken(tmp.id), null);
});

console.log('\n⑤ 渠道');
const ch1 = s.createChannel({ name: 'DeepSeek', baseURL: 'https://api.deepseek.com', apiKey: 'sk-real', models: ['deepseek-flash', 'deepseek-v4-pro'] });
const ch2 = s.createChannel({ name: 'mock', baseURL: 'http://127.0.0.1:3320', apiKey: 'sk-mock', models: ['test-a', 'test-b', 'deepseek-flash'], priority: -1 });
t('建渠道并回读', () => {
  assert.equal(ch1.models, 'deepseek-flash,deepseek-v4-pro');
  assert.equal(ch1.status, 1);
});
t('渠道名唯一', () => assert.throws(() => s.createChannel({ name: 'DeepSeek', baseURL: 'x', apiKey: 'y' })));
t('可用模型目录 = 启用渠道的并集（去重）', () => {
  assert.deepEqual(s.channelModels().sort(), ['deepseek-flash', 'deepseek-v4-pro', 'test-a', 'test-b']);
});
t('停用的渠道不进目录', () => {
  s.updateChannel(ch2.id, { status: 2 });
  assert.deepEqual(s.channelModels().sort(), ['deepseek-flash', 'deepseek-v4-pro']);
  s.updateChannel(ch2.id, { status: 1 });
});
t('按分组过滤', () => {
  const g = s.createChannel({ name: 'other-group', baseURL: 'x', apiKey: 'y', models: ['zzz'], group: 'vip' });
  assert.ok(s.channelModels({ group: 'default' }).includes('deepseek-flash'));
  assert.ok(!s.channelModels({ group: 'default' }).includes('zzz'));
  assert.ok(s.channelModels({ group: 'vip' }).includes('zzz'));
  s.deleteChannel(g.id);
});
t('余额写入带更新时间', () => {
  s.setChannelBalance(ch1.id, 8.968);
  const c = s.getChannel(ch1.id);
  assert.equal(c.balance, 8.968);
  assert.ok(c.balance_updated_at);
});

console.log('\n⑥ 计量日志');
const base = Math.floor(Date.now() / 1000);
s.insertLog({ ts: base - 7200, username: 'wangwu', tokenName: 'fleet-mac', modelName: 'deepseek-flash', promptTokens: 35, completionTokens: 16, cacheTokens: 0, quota: 7, isStream: true, status: 'ok', other: { tier: 'off_peak' } });
s.insertLog({ ts: base - 3600, username: 'wangwu', tokenName: 'fleet-mac', modelName: 'deepseek-flash', promptTokens: 1200, completionTokens: 300, cacheTokens: 800, quota: 900, status: 'ok', other: { tier: 'standard' } });
s.insertLog({ ts: base - 60, username: 'lisi', modelName: 'test-a', promptTokens: 10, completionTokens: 0, quota: 3, status: 'upstream_error', other: { note: '失败也计 prompt 费' } });
t('按用户过滤 + 分页', () => {
  const r = s.listLogs({ username: 'wangwu', page: 1, pageSize: 1 });
  assert.equal(r.total, 2);
  assert.equal(r.items.length, 1);
  assert.equal(r.items[0].model_name, 'deepseek-flash');
  const p2 = s.listLogs({ username: 'wangwu', page: 2, pageSize: 1 });
  assert.notEqual(p2.items[0].id, r.items[0].id);
});
t('按模型过滤', () => assert.equal(s.listLogs({ model: 'test-a' }).total, 1));
t('按时间窗过滤', () => assert.equal(s.listLogs({ startTs: base - 4000 }).total, 2));
t('窗口汇总给的是控制面要的四桶 + 请求数', () => {
  const sum = s.sumQuota({ username: 'wangwu', startTs: base - 7200 });
  assert.equal(sum.quota, 907);
  assert.equal(sum.input, 1235);
  assert.equal(sum.output, 316);
  assert.equal(sum.cacheRead, 800);
  assert.equal(sum.requests, 2);
});
t('按模型聚合：分组求和、按额度降序', () => {
  const rows = s.sumQuotaByModel({ startTs: base - 7200 });
  assert.equal(rows.length, 2);
  assert.equal(rows[0].model, 'deepseek-flash');
  assert.equal(rows[0].quota, 907);
  assert.equal(rows[0].input, 1235);
  assert.equal(rows[0].output, 316);
  assert.equal(rows[0].cacheRead, 800);
  assert.equal(rows[0].requests, 2);
  assert.equal(rows[1].model, 'test-a');
  assert.equal(rows[1].quota, 3);
});
t('按模型聚合：时间窗之外的模型不出现', () => assert.equal(s.sumQuotaByModel({ startTs: base - 100 }).length, 1));
t('失败请求也进了计量（status=upstream_error）', () => {
  const r = s.listLogs({ model: 'test-a' });
  assert.equal(r.items[0].status, 'upstream_error');
  assert.equal(r.items[0].quota, 3);
});
t('other 里的档位信息能读回来', () => {
  const r = s.listLogs({ username: 'wangwu', page: 1, pageSize: 10 });
  const tiers = r.items.map((x) => JSON.parse(x.other).tier);
  assert.ok(tiers.includes('off_peak') && tiers.includes('standard'));
});

rmSync(dir, { recursive: true, force: true });
console.log(`\n结果：${pass} 通过`);
