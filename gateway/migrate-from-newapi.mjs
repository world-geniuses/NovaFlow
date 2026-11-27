// 把现网 new-api 的状态搬进自研网关。
//
// 三件事必须做对，否则切过去会出问题：
//   1) **令牌 key 原样搬** —— 员工端 dsh 只要改 baseURL 就能继续用，不必重新入网。
//   2) **口令重设** —— new-api 用 bcrypt、我们用 scrypt，哈希搬不过来；
//      但控制面的员工口令本来就是从 CP_SECRET 派生的（`Df!` + HMAC(secret, `emp:<用户名>`)[:14]），
//      按同一规则重设即可，控制面侧无感。
//   3) **计价口径要等价** —— new-api 有两种价：表达式（billing_setting.billing_expr）与倍率
//      （ModelRatio：倍率 1 = $2/百万 输入 token）。后者要合成等价表达式，否则切过去价格就变了。
//
// 用法：
//   node migrate-from-newapi.mjs --from <one-api.db> --to <gateway.db> [--cp-secret <secret>] [--dry-run]
import { DatabaseSync } from 'node:sqlite';
import { createHmac } from 'node:crypto';
import { Store } from './src/store.mjs';

const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > -1 ? (process.argv[i + 1] ?? true) : d; };
const flag = (n) => process.argv.includes(`--${n}`);

const fromPath = arg('from');
const toPath = arg('to');
const cpSecret = arg('cp-secret');
const dryRun = flag('dry-run');
if (!fromPath || !toPath) {
  console.error('用法：node migrate-from-newapi.mjs --from <one-api.db> --to <gateway.db> [--cp-secret <secret>] [--dry-run]');
  process.exit(2);
}

/** 与控制面 employeePassword() 完全一致：换了口径就不一致了 */
const derivedPassword = (username) => `Df!${createHmac('sha256', String(cpSecret)).update(`emp:${username}`).digest('hex').slice(0, 14)}`;
const round = (n, digits = 6) => Number(Number(n).toFixed(digits));

/** new-api 的倍率 → 等价表达式：倍率 1 = $2/百万 输入 token */
function exprFromRatios(model, modelRatio, completionRatio, cacheRatio) {
  if (!Number.isFinite(modelRatio)) return null;
  const input = modelRatio * 2;
  const output = input * (Number.isFinite(completionRatio) ? completionRatio : 1);
  const cache = input * (Number.isFinite(cacheRatio) ? cacheRatio : 1);
  const terms = [`p * ${round(input)}`];
  if (cache) terms.push(`cr * ${round(cache)}`);
  terms.push(`c * ${round(output)}`);
  return `tier("standard", ${terms.join(' + ')})`;
}

const src = new DatabaseSync(fromPath, { readOnly: true });

/** 源库的列名（不是所有表都有 deleted_at —— channels 就没有） */
const columnsOf = (t) => src.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);

/**
 * 读一张表。软删过滤只在**列存在时**加 —— 之前写死 `WHERE deleted_at IS NULL` 让 channels 的
 * SQL 直接报错，而错误又被吞掉，结果 dry-run 报告「0 个渠道」，差点就切过去了。
 */
function readTable(table, { softDelete = false } = {}) {
  const cols = columnsOf(table);
  if (!cols.length) throw new Error(`源库里没有表 ${table}`);
  const where = softDelete && cols.includes('deleted_at') ? ' WHERE deleted_at IS NULL' : '';
  return src.prepare(`SELECT * FROM ${table}${where}`).all();
}

const optionMap = Object.fromEntries(src.prepare('SELECT `key`, value FROM options').all().map((r) => [r.key, r.value]));
/** new-api 的 option 值是 JSON 编码的字符串（`CNY`、`7.3`、`{...}`），要解析 */
const opt = (k) => parseJson(optionMap[k], optionMap[k]);
const parseJson = (s, d) => { try { return JSON.parse(s); } catch { return d; } };

// ── 读现网状态 ──
const users = readTable('users', { softDelete: true });
const tokens = readTable('tokens', { softDelete: true });
const channels = readTable('channels', { softDelete: true });
const pricing = { ...parseJson(optionMap['billing_setting.billing_expr'], {}) };
const ratios = parseJson(optionMap.ModelRatio, {});
const completionRatios = parseJson(optionMap.CompletionRatio, {});
const cacheRatios = parseJson(optionMap.CacheRatio, {});
// 这些**未必在库里**：new-api 只在被改过时才落库，没落库的是它的运行时默认值。
// 所以「库里没有」不等于「没有配置」，下面只搬库里有值的，其余保持我们自己的默认并明确报告。
const optNum = (k) => (optionMap[k] === undefined ? null : Number(opt(k)));
const opted = (k) => optionMap[k] !== undefined;

// 现网每个渠道实际提供的模型 → 决定要给哪些模型配价
const modelsInUse = new Set();
for (const c of channels) for (const m of String(c.models ?? '').split(',').map((s) => s.trim()).filter(Boolean)) modelsInUse.add(m);

const modelPricing = {};
const pricedBy = { expr: [], ratio: [], none: [] };
for (const model of modelsInUse) {
  if (typeof pricing[model] === 'string' && pricing[model].trim()) {
    modelPricing[model] = pricing[model];
    pricedBy.expr.push(model);
  } else if (ratios[model] !== undefined) {
    const e = exprFromRatios(model, Number(ratios[model]), Number(completionRatios[model]), Number(cacheRatios[model]));
    if (e) { modelPricing[model] = e; pricedBy.ratio.push(model); }
  } else {
    pricedBy.none.push(model);
  }
}

console.log(`现网状态：${users.length} 个用户 · ${tokens.length} 枚令牌 · ${channels.length} 个渠道 · 模型 ${modelsInUse.size} 个`);
console.log(`计价：表达式 ${pricedBy.expr.length} 个（${pricedBy.expr.join(', ') || '—'}）`
  + ` · 由倍率合成 ${pricedBy.ratio.length} 个（${pricedBy.ratio.join(', ') || '—'}）`
  + ` · **没有价** ${pricedBy.none.length} 个${pricedBy.none.length ? '（' + pricedBy.none.join(', ') + '）' : ''}`);
if (pricedBy.none.length) console.log('  ⚠ 没价的模型切过去会被网关直接拒绝（自研网关不兜底）—— 需要补价');
const show = (k, v) => (v === null || v === undefined ? '(库里未落库，沿用默认)' : v);
console.log(`币种口径：quota_display_type=${show(null, opt('general_setting.quota_display_type'))} · `
  + `USDExchangeRate=${show(null, optNum('USDExchangeRate'))} · QuotaPerUnit=${show(null, optNum('QuotaPerUnit'))}`);

if (dryRun) {
  console.log('\n--dry-run：只报告不改动。');
  for (const u of users) console.log(`  用户 ${u.username} quota=${u.quota} role=${u.role} status=${u.status}`);
  for (const t of tokens) console.log(`  令牌 ${t.name}（用户 ${t.user_id}）models=${t.model_limits || '(不限)'} remain=${t.remain_quota} used=${t.used_quota}`);
  for (const c of channels) console.log(`  渠道 ${c.name} type=${c.type} base=${c.base_url || '(默认)'} models=${c.models} status=${c.status}`);
  process.exit(0);
}

// ── 写自研网关 ──
const dst = new Store(toPath);
const stats = { users: 0, usersSkipped: 0, tokens: 0, tokensSkipped: 0, channels: 0, channelsSkipped: 0, needsReset: [] };
const userIdMap = new Map();

for (const u of users) {
  const existing = dst.getUserByUsername(u.username);
  if (existing) { userIdMap.set(u.id, existing.id); stats.usersSkipped++; continue; }
  // 口令：控制面能派生的就按同一规则设；派生不出来的（比如手工建的 root）给随机口令并登记待重置
  const password = cpSecret ? derivedPassword(u.username) : `migrated-${createHmac('sha256', String(Date.now())).update(u.username).digest('hex').slice(0, 24)}`;
  if (!cpSecret) stats.needsReset.push(u.username);
  const created = dst.createUser({
    username: u.username,
    password,
    displayName: u.display_name || u.username,
    quota: Number(u.quota) || 0,
    group: u.group || 'default',
    role: Number(u.role) >= 100 ? 'root' : 'user',
  });
  if (Number(u.status) !== 1) dst.setUserStatus(created.id, 2);
  userIdMap.set(u.id, created.id);
  stats.users++;
}

for (const t of tokens) {
  const userId = userIdMap.get(t.user_id);
  if (!userId) continue;
  const already = dst.getTokenByKey(t.key);
  if (already) { stats.tokensSkipped++; continue; }
  const token = dst.createToken({
    userId,
    name: t.name,
    key: t.key,                                   // ← 原样搬，员工端不用重新入网
    modelLimits: String(t.model_limits ?? '').split(',').map((s) => s.trim()).filter(Boolean),
    modelLimitsEnabled: Number(t.model_limits_enabled) === 1,
    remainQuota: Number(t.remain_quota) || 0,
    unlimitedQuota: Number(t.unlimited_quota) === 1,
  });
  if (Number(t.used_quota)) dst.db.prepare('UPDATE tokens SET used_quota = ? WHERE id = ?').run(Number(t.used_quota), token.id);
  if (Number(t.status) !== 1) dst.updateToken(token.id, { status: Number(t.status) });
  stats.tokens++;
}

for (const c of channels) {
  if (dst.getChannelByName(c.name)) { stats.channelsSkipped++; continue; }
  const type = Number(c.type) === 43 ? 'deepseek' : 'openai';
  dst.createChannel({
    name: c.name, type,
    baseURL: c.base_url || (type === 'deepseek' ? 'https://api.deepseek.com' : ''),
    apiKey: c.key,
    models: String(c.models ?? '').split(',').map((s) => s.trim()).filter(Boolean),
    group: c.group || 'default',
    priority: Number(c.priority) || 0,
    weight: Number(c.weight) || 1,
  });
  const created = dst.getChannelByName(c.name);
  if (Number(c.status) !== 1) dst.updateChannel(created.id, { status: Number(c.status) });
  stats.channels++;
}

// 选项：只搬我们有的那几个口径，外加合成好的计价表
// 只搬库里确实有的：没落库的那些是 new-api 的运行时默认，硬写会把我们的默认冲掉
const displayType = opt('general_setting.quota_display_type');
if (opted('QuotaPerUnit')) dst.setOption('quota_per_unit', optNum('QuotaPerUnit'));
if (displayType) dst.setOption('quota_display_type', ['USD', 'CNY', 'CUSTOM'].includes(displayType) ? displayType : 'USD');
if (opted('USDExchangeRate')) dst.setOption('usd_exchange_rate', optNum('USDExchangeRate'));
if (opted('general_setting.custom_currency_symbol')) dst.setOption('custom_currency_symbol', opt('general_setting.custom_currency_symbol'));
if (opted('general_setting.custom_currency_exchange_rate')) dst.setOption('custom_currency_exchange_rate', optNum('general_setting.custom_currency_exchange_rate'));
dst.setOption('model_pricing', modelPricing);
try { const rp = parseJson(optionMap.GroupRatio, null); if (rp) dst.setOption('group_ratio', rp); } catch { /* 无所谓 */ }

// ── 计量日志：权威用量的历史，必须一起搬 ──
// 不搬的话看板和预算会「归零」，对账也失去基线。只在目标库还没有日志时搬（避免重复跑时翻倍）。
const logRows = (() => {
  const cols = columnsOf('logs');
  if (!cols.length) return [];                                         // 源库没有日志表（精简库）
  const typeFilter = cols.includes('type') ? ' WHERE type = 2' : '';   // type=2 是消费日志
  return src.prepare(`SELECT * FROM logs${typeFilter} ORDER BY id`).all();
})();
let logsCopied = 0;
const haveLogs = dst.db.prepare('SELECT COUNT(*) AS n FROM logs').get().n;
if (logRows.length && haveLogs === 0) {
  const tokenIdByName = new Map(dst.db.prepare('SELECT id, name FROM tokens').all().map((t) => [t.name, t.id]));
  const userIdByName = new Map(dst.db.prepare('SELECT id, username FROM users').all().map((u) => [u.username, u.id]));
  const channelIdByName = new Map(dst.db.prepare('SELECT id, name FROM channels').all().map((c) => [c.name, c.id]));
  const tx = dst.db.prepare(`INSERT INTO logs (created_at, ts, request_id, user_id, username, token_id, token_name,
                                                channel_id, model_name, prompt_tokens, completion_tokens, cache_tokens,
                                                quota, use_time_ms, is_stream, status, other)
                             VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  dst.db.exec('BEGIN');
  try {
    for (const l of logRows) {
      const other = parseJson(l.other, {});
      tx.run(
        new Date(Number(l.created_at) * 1000).toISOString(), Number(l.created_at), '',
        userIdByName.get(l.username) ?? null, l.username ?? '',
        tokenIdByName.get(l.token_name) ?? null, l.token_name ?? '',
        channelIdByName.get(l.channel_name ?? '') ?? null, l.model_name ?? '',
        Number(l.prompt_tokens) || 0, Number(l.completion_tokens) || 0, Number(other.cache_tokens) || 0,
        Number(l.quota) || 0, (Number(l.use_time) || 0) * 1000, l.is_stream ? 1 : 0, 'ok', JSON.stringify(other),
      );
      logsCopied++;
    }
    dst.db.exec('COMMIT');
  } catch (e) { dst.db.exec('ROLLBACK'); throw e; }
}

console.log(`\n已迁入 ${toPath}`);
console.log(`  用户 +${stats.users}（跳过 ${stats.usersSkipped}）· 令牌 +${stats.tokens}（跳过 ${stats.tokensSkipped}）· 渠道 +${stats.channels}（跳过 ${stats.channelsSkipped}）`);
console.log(`  计量日志 +${logsCopied} 条${logRows.length && !logsCopied ? '（目标库已有日志，跳过）' : ''}`);
console.log(`  计价表 ${Object.keys(modelPricing).length} 个模型`);
if (stats.needsReset.length) {
  console.log(`  ⚠ 这些账号的口令是随机生成的，需要人工重置：${stats.needsReset.join(', ')}`);
} else if (cpSecret) {
  console.log('  口令已按控制面的派生规则重设（控制面侧无感）');
}

// 控制面 devices 里存的是**旧网关的令牌 id**。id 在新网关里会重新分配，
// 对不上之后策略白名单就再也同步不到网关（reconcile 只会说「令牌已不存在」）——
// 所以按**令牌名**重新对齐一次（令牌名是确定性的：dsh-fleet:<用户名>:<设备标签>）。
const cpDbPath = arg('cp-db');
if (cpDbPath) {
  const cp = new DatabaseSync(cpDbPath);
  // 列名可能是新的 gateway_* 也可能是旧的 newapi_*（取决于控制面代码有没有跑过改名迁移）
  const cols = cp.prepare('PRAGMA table_info(devices)').all().map((c) => c.name);
  const idCol = cols.includes('gateway_token_id') ? 'gateway_token_id' : 'newapi_token_id';
  const nameCol = cols.includes('gateway_token_name') ? 'gateway_token_name' : 'newapi_token_name';
  if (!cols.includes(idCol) || !cols.includes(nameCol)) {
    throw new Error(`控制面库的 devices 表既没有 gateway_token_* 也没有 newapi_token_* 列：${cols.join(', ')}`);
  }
  let fixed = 0;
  const missing = [];
  for (const d of cp.prepare(`SELECT id, ${idCol} AS tid, ${nameCol} AS tname FROM devices`).all()) {
    const t = dst.db.prepare('SELECT id FROM tokens WHERE name = ?').get(d.tname);
    if (!t) { missing.push(d.tname || `device#${d.id}`); continue; }
    if (t.id !== d.tid) {
      cp.prepare(`UPDATE devices SET ${idCol} = ? WHERE id = ?`).run(t.id, d.id);
      fixed++;
    }
  }
  cp.close();
  console.log(`  控制面 devices 的令牌 id 按名字对齐：修正 ${fixed} 条`
    + (missing.length ? `；⚠ ${missing.length} 条在网关里找不到（${missing.join(', ')}）` : ''));
}

console.log('\n切过去之前请先做影子比对（gateway/shadow-compare.mjs）。');
src.close();
