// 计价引擎回归测试。
//
// 关键断言不是「代码自洽」，而是**对着 new-api 的真实扣费复现**：
//   前两条 calibration 的期望值来自实测日志（见 gateway/DESIGN.md 的校准表）。
// 只要这两条挂了，说明我们算的账和现网不一致 —— 迁移过去历史账就对不上。
import assert from 'node:assert/strict';
import { quotaFor, evaluatePricing } from './src/pricing.mjs';

let pass = 0;
const t = (name, fn) => {
  try { fn(); console.log(`  ✓ ${name}`); pass++; }
  catch (e) { console.log(`  ✗ ${name}\n     ${e.message.split('\n')[0]}`); process.exitCode = 1; }
};

const U = (p = 0, cr = 0, c = 0, extra = {}) => ({ p, cr, c, cc: 0, len: p + c, ...extra });
const quota = (expr, usage, now, opts = {}) => quotaFor({ expr, usage, now, ...opts }).quota;

// 官方价目页上 deepseek-flash 的当前价（USD/百万 token），实质是公开契约
const FLASH = 'weekday("UTC") >= 1 && weekday("UTC") <= 5 && ((hour("UTC") >= 1 && hour("UTC") < 4) || (hour("UTC") >= 6 && hour("UTC") < 10))'
  + ' ? tier("peak", p * 0.3 + cr * 0.006 + c * 1.2) : tier("off_peak", p * 0.15 + cr * 0.003 + c * 0.6)';

console.log('① 校准点（期望值来自 new-api 实测日志）');
t('实扣 7：deepseek-flash 谷时 p=35 c=16 → quota 7', () => {
  assert.equal(quota(FLASH, U(35, 0, 16), new Date('2026-10-01T11:30:00Z')), 7);
});
t('实扣 900：tier("standard", p*1 + c*2) p=1200 c=300 → quota 900', () => {
  assert.equal(quota('tier("standard", p * 1 + c * 2)', U(1200, 0, 300), new Date('2026-10-01T11:30:00Z')), 900);
});
t('两条校准点用的 quota_per_unit 都是 500000', () => {
  assert.equal(quotaFor({ expr: FLASH, usage: U(35, 0, 16), now: new Date('2026-10-01T11:30:00Z') }).usd, 0.00001485);
});

console.log('\n② 对官方价目表（USD / 百万 token）');
const usdPer1M = (expr, usage, now) => Number((quotaFor({ expr, usage, now }).amount).toFixed(6));
t('谷时：输入 0.15 / 缓存命中 0.003 / 输出 0.6', () => {
  const off = new Date('2026-10-01T11:30:00Z');
  assert.equal(usdPer1M(FLASH, U(1e6, 0, 0), off), 150000);       // 1e6 × 0.15
  assert.equal(usdPer1M(FLASH, U(0, 1e6, 0), off), 3000);         // 1e6 × 0.003
  assert.equal(usdPer1M(FLASH, U(0, 0, 1e6), off), 600000);       // 1e6 × 0.6
});
t('峰时：输入 0.30 / 缓存命中 0.006 / 输出 1.2（谷时两倍）', () => {
  const peak = new Date('2026-09-28T02:00:00Z');                  // 周一 02:00 UTC
  assert.equal(usdPer1M(FLASH, U(1e6, 0, 0), peak), 300000);
  assert.equal(usdPer1M(FLASH, U(0, 1e6, 0), peak), 6000);
  assert.equal(usdPer1M(FLASH, U(0, 0, 1e6), peak), 1200000);
});
t('命中档位名字正确', () => {
  assert.equal(evaluatePricing(FLASH, U(1, 0, 1), new Date('2026-09-28T02:00:00Z')).tier, 'peak');
  assert.equal(evaluatePricing(FLASH, U(1, 0, 1), new Date('2026-10-01T11:30:00Z')).tier, 'off_peak');
});

console.log('\n③ 峰谷边界');
const at = (iso) => evaluatePricing(FLASH, U(1, 0, 1), new Date(iso)).tier;
t('周一 00:59 谷 / 01:00 峰 / 03:59 峰 / 04:00 谷', () => {
  assert.equal(at('2026-09-28T00:59:00Z'), 'off_peak');
  assert.equal(at('2026-09-28T01:00:00Z'), 'peak');
  assert.equal(at('2026-09-28T03:59:00Z'), 'peak');
  assert.equal(at('2026-09-28T04:00:00Z'), 'off_peak');
});
t('周一 05:59 谷 / 06:00 峰 / 09:59 峰 / 10:00 谷', () => {
  assert.equal(at('2026-09-28T05:59:00Z'), 'off_peak');
  assert.equal(at('2026-09-28T06:00:00Z'), 'peak');
  assert.equal(at('2026-09-28T09:59:00Z'), 'peak');
  assert.equal(at('2026-09-28T10:00:00Z'), 'off_peak');
});
t('周末全天谷时（周六 02:00 / 周日 08:00）', () => {
  assert.equal(at('2026-10-03T02:00:00Z'), 'off_peak');
  assert.equal(at('2026-10-04T08:00:00Z'), 'off_peak');
});
t('时区按参数走：同一时刻在 Asia/Shanghai 判定为不同钟点', () => {
  const expr = 'hour("Asia/Shanghai") >= 9 && hour("Asia/Shanghai") < 12 ? tier("cn_peak", 1) : tier("cn_off", 1)';
  // 2026-10-01T02:00Z == 上海 10:00 → 落在 9–12 窗口里
  assert.equal(evaluatePricing(expr, U(1, 0, 1), new Date('2026-10-01T02:00:00Z')).tier, 'cn_peak');
  assert.equal(evaluatePricing(expr, U(1, 0, 1), new Date('2026-10-01T04:00:00Z')).tier, 'cn_off');
});

console.log('\n④ 其他形态的表达式');
t('固定价（gpt-4o 口径）：p*2.5 + cr*1.25 + c*10', () => {
  const e = 'tier("standard", p * 2.5 + cr * 1.25 + c * 10)';
  assert.equal(quota(e, U(1000, 200, 100), new Date('2026-10-01T11:30:00Z')), 1875);
});
t('按上下文长度分档（MiniMax-M3 口径）', () => {
  const e = 'len <= 512000 ? tier("0_512k", p * 0.3 + cr * 0.06 + c * 1.2) : tier("512k_plus", p * 0.6 + cr * 0.12 + c * 2.4)';
  const now = new Date('2026-10-01T11:30:00Z');
  assert.equal(evaluatePricing(e, U(1000, 0, 100, { len: 1000 }), now).tier, '0_512k');
  assert.equal(evaluatePricing(e, U(1000, 0, 100, { len: 600000 }), now).tier, '512k_plus');
});
t('group_ratio 参与总价', () => {
  const one = quota(FLASH, U(1e6, 0, 0), new Date('2026-10-01T11:30:00Z'));
  const two = quota(FLASH, U(1e6, 0, 0), new Date('2026-10-01T11:30:00Z'), { groupRatio: 2 });
  assert.equal(two, one * 2);
});
t('缓存命中比未命中便宜一个数量级（拆桶的意义）', () => {
  const now = new Date('2026-10-01T11:30:00Z');
  const miss = quotaFor({ expr: FLASH, usage: U(1e6, 0, 0), now }).usd;
  const hit = quotaFor({ expr: FLASH, usage: U(0, 1e6, 0), now }).usd;
  assert.ok(miss / hit >= 40, `比值只有 ${miss / hit}`);
});

console.log('\n⑤ 配置错误要吵闹，不能悄悄算错');
const bad = (label, expr) => t(label, () => assert.throws(() => evaluatePricing(expr, U(1, 1, 1))));
bad('空表达式', '');
bad('未知变量', 'p * foo');
bad('未知函数', 'wat("UTC") ? 1 : 2');
bad('括号不闭合', '(p + c');
bad('尾部多余内容', 'p + c)');
bad('非法字符', 'p @ c');
bad('tier 缺参数', 'tier("peak")');

console.log(`\n结果：${pass} 通过`);
