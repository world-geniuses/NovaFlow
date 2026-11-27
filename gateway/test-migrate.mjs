// 迁移脚本回归测试：造一个 new-api 形状的库，迁进自研网关，逐项比对。
// 最要紧的三条断言（错了切过去就出事）：
//   ① 令牌 key **逐字不变**（否则员工端全要重新入网）
//   ② 口令按控制面的派生规则重设（否则控制面登录不上网关）
//   ③ 倍率价合成成等价表达式（否则切过去价格就变了）
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store } from './src/store.mjs';
import { quotaFor } from './src/pricing.mjs';

const CP_SECRET = 'unit-test-secret';
let pass = 0;
const t = (name, fn) => {
  try { fn(); console.log(`  ✓ ${name}`); pass++; }
  catch (e) { console.log(`  ✗ ${name}\n     ${e.message.split('\n')[0]}`); process.exitCode = 1; }
};

const dir = mkdtempSync(path.join(os.tmpdir(), 'fleet-migrate-'));
const srcPath = path.join(dir, 'one-api.db');
const dstPath = path.join(dir, 'gateway.db');

// ── 造一个 new-api 形状的库 ──
const src = new DatabaseSync(srcPath);
src.exec(`
  CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT, password TEXT, display_name TEXT,
                      quota INTEGER, \`group\` TEXT, role INTEGER, status INTEGER);
  CREATE TABLE tokens (id INTEGER PRIMARY KEY, user_id INTEGER, name TEXT, key TEXT,
                       model_limits TEXT, model_limits_enabled INTEGER, remain_quota INTEGER,
                       unlimited_quota INTEGER, used_quota INTEGER, status INTEGER, deleted_at TEXT);
  CREATE TABLE channels (id INTEGER PRIMARY KEY, name TEXT, type INTEGER, base_url TEXT, key TEXT,
                         models TEXT, \`group\` TEXT, status INTEGER, priority INTEGER, weight INTEGER, deleted_at TEXT);
  CREATE TABLE options (\`key\` TEXT PRIMARY KEY, value TEXT);
  CREATE TABLE logs (id INTEGER PRIMARY KEY, created_at INTEGER, type INTEGER, username TEXT,
                     token_name TEXT, channel_name TEXT, model_name TEXT, prompt_tokens INTEGER,
                     completion_tokens INTEGER, quota INTEGER, use_time INTEGER, is_stream INTEGER, other TEXT);
`);
// 两行消费日志（type=2）+ 一行非消费日志（type=1，应被过滤）
src.prepare('INSERT INTO logs VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)').run(1, 1790784000, 2, 'wangwu', 'dsh-fleet:wangwu:fleet-mac', 'DeepSeek', 'deepseek-flash', 1200, 300, 900, 2, 1, '{"cache_tokens":800}');
src.prepare('INSERT INTO logs VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)').run(2, 1790787600, 2, 'wangwu', 'dsh-fleet:wangwu:fleet-mac', 'DeepSeek', 'deepseek-flash', 35, 16, 7, 1, 1, '{"cache_tokens":0}');
src.prepare('INSERT INTO logs VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)').run(3, 1790787700, 1, 'root', '', '', '', 0, 0, 0, 0, 0, '{}');
src.prepare('INSERT INTO users VALUES (?,?,?,?,?,?,?,?)').run(1, 'wangwu', 'bcrypt-hash', '王五', 1483812, 'default', 1, 1);
src.prepare('INSERT INTO users VALUES (?,?,?,?,?,?,?,?)').run(2, 'root', 'bcrypt-hash', 'root', 99999, 'default', 100, 1);
src.prepare('INSERT INTO tokens VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(9, 1, 'dsh-fleet:wangwu:fleet-mac', 'sk-KEEPMEVERBATIM0123456789abcdef', 'deepseek-flash', 1, 9999797, 0, 210, 1, null);
src.prepare('INSERT INTO tokens VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(11, 1, 'price-probe', 'sk-DELETED', '', 0, 1, 0, 7, 1, '2026-10-01 19:31:07');
src.prepare('INSERT INTO channels VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(2, 'DeepSeek', 43, '', 'sk-UPSTREAMKEY', 'deepseek-flash', 'default', 1, 0, 0, null);
src.prepare('INSERT INTO channels VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(3, 'e2e-mock', 1, 'http://127.0.0.1:3320', 'sk-mock', 'dsh-fleet-e2e-a,deepseek-v4-pro,deepseek-chat', 'default', 1, 0, 0, null);
const opt = src.prepare('INSERT INTO options VALUES (?,?)');
opt.run('QuotaPerUnit', '500000');
opt.run('general_setting.quota_display_type', 'CNY');
opt.run('USDExchangeRate', '7.3');
opt.run('GroupRatio', '{"default":1,"vip":2}');
opt.run('billing_setting.billing_expr', JSON.stringify({
  'deepseek-flash': 'weekday("UTC") >= 1 ? tier("peak", p * 0.3 + cr * 0.006 + c * 1.2) : tier("off_peak", p * 0.15 + cr * 0.003 + c * 0.6)',
}));
opt.run('ModelRatio', JSON.stringify({ 'deepseek-v4-pro': 0.66, 'deepseek-chat': 0.135 }));
opt.run('CompletionRatio', JSON.stringify({ 'deepseek-chat': 4 }));
opt.run('CacheRatio', JSON.stringify({ 'deepseek-chat': 0.25 }));
src.close();

const migrate = (extra = []) => execFileSync(process.execPath, [
  path.join(import.meta.dirname, 'migrate-from-newapi.mjs'),
  '--from', srcPath, '--to', dstPath, '--cp-secret', CP_SECRET, ...extra,
], { encoding: 'utf8' });

console.log('① dry-run 不该写任何东西');
t('--dry-run 之后目标库仍不存在', () => {
  const out = migrate(['--dry-run']);
  assert.match(out, /dry-run/);
  assert.equal(existsSync(dstPath), false);
});

console.log('\n② 正式迁移');
const out = migrate();
t('报告里点出了「没配价的模型」', () => assert.match(out, /没有价/));

const dst = new Store(dstPath);
t('用户都搬过来了（role 100 → root）', () => {
  assert.equal(dst.listUsers().length, 2);
  assert.equal(dst.getUserByUsername('wangwu').role, 'user');
  assert.equal(dst.getUserByUsername('root').role, 'root');
  assert.equal(dst.getUserByUsername('wangwu').quota, 1483812);
});

console.log('\n③ 最关键：令牌 key 逐字不变');
const migrated = dst.getTokenByKey('sk-KEEPMEVERBATIM0123456789abcdef');
t('同一条 key 能原样查到（员工端只改 baseURL 就能继续用）', () => {
  assert.ok(migrated, '没查到 → 员工端得全部重新入网');
  assert.equal(migrated.name, 'dsh-fleet:wangwu:fleet-mac');
  assert.equal(migrated.user_id, dst.getUserByUsername('wangwu').id);
});
t('白名单 / 软额度 / 已用量都跟着搬', () => {
  assert.deepEqual(JSON.parse(migrated.model_limits), ['deepseek-flash']);
  assert.equal(migrated.model_limits_enabled, 1);
  assert.equal(migrated.remain_quota, 9999797);
  assert.equal(migrated.used_quota, 210);
});
t('已软删的令牌不搬', () => assert.equal(dst.getTokenByKey('sk-DELETED'), null));

console.log('\n④ 口令按控制面规则重设（否则控制面登录不上）');
t('派生口令能登录（与控制面 employeePassword() 同口径）', () => {
  const expected = `Df!${createHmac('sha256', CP_SECRET).update('emp:wangwu').digest('hex').slice(0, 14)}`;
  assert.equal(dst.verifyLogin('wangwu', expected)?.id, dst.getUserByUsername('wangwu').id);
  assert.equal(dst.verifyLogin('wangwu', 'bcrypt-hash'), null);   // 老哈希搬不过来，也不该能登
});

console.log('\n⑤ 渠道');
t('DeepSeek 渠道：空 base_url 补默认端点、type 映射成 deepseek', () => {
  const c = dst.getChannelByName('DeepSeek');
  assert.equal(c.type, 'deepseek');
  assert.equal(c.base_url, 'https://api.deepseek.com');
  assert.equal(c.api_key, 'sk-UPSTREAMKEY');
});
t('测试渠道：原样搬 base_url 与模型', () => {
  const c = dst.getChannelByName('e2e-mock');
  assert.equal(c.base_url, 'http://127.0.0.1:3320');
  assert.equal(c.models, 'dsh-fleet-e2e-a,deepseek-v4-pro,deepseek-chat');
});

console.log('\n⑥ 计价：表达式照搬，倍率合成等价表达式');
const pricing = dst.getOption('model_pricing', {});
t('有表达式的模型照搬', () => assert.match(pricing['deepseek-flash'], /tier\("peak"/));
t('只有倍率的模型合成出等价表达式', () => {
  // 倍率 0.66 → 输入 $1.32/百万。1M token 的花费就是 $1.32，quota = 1.32 × 500000
  const q = quotaFor({ expr: pricing['deepseek-v4-pro'], usage: { p: 1e6, cr: 0, c: 0, cc: 0, len: 1e6 } });
  assert.equal(q.usd, 1.32, `usd 实际 ${q.usd}`);
  assert.equal(q.quota, Math.round(1.32 * 500000), `quota 实际 ${q.quota}`);
});
t('补全倍率与缓存倍率也换算对了', () => {
  // deepseek-chat：输入 0.135*2=0.27、缓存 0.27*0.25=0.0675、输出 0.27*4=1.08
  const expr = pricing['deepseek-chat'];
  const at = (usage) => quotaFor({ expr, usage }).quota;
  assert.equal(at({ p: 1e6, cr: 0, c: 0, cc: 0, len: 1e6 }), Math.round(0.27 * 500000));
  assert.equal(at({ p: 0, cr: 1e6, c: 0, cc: 0, len: 1e6 }), Math.round(0.0675 * 500000));
  assert.equal(at({ p: 0, cr: 0, c: 1e6, cc: 0, len: 1e6 }), Math.round(1.08 * 500000));
});

console.log('\n⑦ 选项');
t('币种与单位口径搬过来', () => {
  assert.equal(dst.getOption('quota_per_unit'), 500000);
  assert.equal(dst.getOption('quota_display_type'), 'CNY');
  assert.equal(dst.getOption('usd_exchange_rate'), 7.3);
});
t('分组倍率搬过来', () => assert.equal(dst.getOption('group_ratio').vip, 2));

console.log('\n⑧ 计量日志：历史要跟着搬，否则看板与预算会归零');
t('消费日志搬过来了（非消费日志被过滤、缓存命中从 other 里拆出来）', () => {
  const rows = dst.listLogs({ username: 'wangwu', pageSize: 10 }).items;
  assert.equal(rows.length, 2);
  const withCache = rows.find((r) => r.cache_tokens === 800);
  assert.ok(withCache, `没找到带缓存命中的那行：${JSON.stringify(rows.map((r) => r.cache_tokens))}`);
  assert.equal(withCache.quota, 900);
  assert.equal(withCache.token_name, 'dsh-fleet:wangwu:fleet-mac');
  assert.equal(withCache.is_stream, 1);
});
t('日志的窗口汇总与源库一致', () => {
  const sum = dst.sumQuota({ username: 'wangwu' });
  assert.equal(sum.quota, 907);
  assert.equal(sum.input, 1235);
  assert.equal(sum.cacheRead, 800);
  assert.equal(sum.requests, 2);
});

console.log('\n⑨ 幂等：再跑一次不该重复');
const before = { u: dst.listUsers().length, c: dst.listChannels().length };
const out2 = migrate();
t('第二次跑全部跳过', () => {
  assert.match(out2, /跳过/);
  assert.equal(dst.listUsers().length, before.u);
  assert.equal(dst.listChannels().length, before.c);
});

rmSync(dir, { recursive: true, force: true });
console.log(`\n结果：${pass} 通过`);
