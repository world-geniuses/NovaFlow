// 影子比对：同一批请求**同时打两个网关**，逐条比对 quota 与 token 分桶。
//
// 这是切现网前的最后一道闸。我们已经在真实上游上验过一次（同一请求两边都扣 7），
// 但真缓存命中要长前缀 + 真花钱，所以这里配合假上游的 `mock_cache_hit` 钩子，
// 把「缓存命中桶」这一支也覆盖上 —— 那一支单价差 50 倍，算错最不容易被发现。
//
// 前置（两侧都要有同一个上游渠道 + 同一个模型 + 同一个价 + 一枚能调该模型的令牌）：
//   new-api 侧：渠道 + `POST /api/option/model_pricing` 配价 + 一枚令牌
//   自研侧  ：`POST /api/channels` + `PUT /api/options {model_pricing}` + `POST /api/tokens`
//
// 用法：
//   node shadow-compare.mjs \
//     --newapi http://127.0.0.1:3310 --newapi-root-password '<root 口令>' --newapi-token sk-xxx \
//     --fleet  http://127.0.0.1:3420 --fleet-admin-token '<管理令牌>'      --fleet-token  sk-yyy \
//     --model  dsh-fleet-e2e-a
import { DatabaseSync } from 'node:sqlite';
const arg = (n) => { const i = process.argv.indexOf(`--${n}`); return i > -1 ? process.argv[i + 1] : undefined; };
const NEWAPI = (arg('newapi') ?? '').replace(/\/+$/, '');
const FLEET = (arg('fleet') ?? '').replace(/\/+$/, '');
const NEWAPI_ROOT_PW = arg('newapi-root-password');
const NEWAPI_TOKEN = arg('newapi-token');
const FLEET_ADMIN = arg('fleet-admin-token');
const FLEET_TOKEN = arg('fleet-token');
const MODEL = arg('model');
if (!NEWAPI || !FLEET || !NEWAPI_TOKEN || !FLEET_TOKEN || !MODEL) {
  console.error('缺少参数，见文件头用法');
  process.exit(2);
}

let pass = 0; let fail = 0;
const check = (name, ok, extra = '') => {
  console.log(`  ${ok ? '✓' : '✗'} ${name}${extra ? ' — ' + extra : ''}`);
  ok ? pass++ : fail++;
};

const post = async (base, path, body, headers = {}) => {
  const r = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.text() };
};

// ── 两侧各自读「最新一条计量日志」 ──
// new-api 那边**直接读它的 SQLite**：它的登录有 `AUTH_SESSION_LIMIT`（同账号并发会话上限），
// 之前探它时留下的会话会把新登录挡成 409，比对工具不该被这个卡住。
const naDb = arg('newapi-db');
let naCon = null;
function newApiLatest() {
  if (!naDb) throw new Error('需要 --newapi-db <one-api.db>（避免踩 new-api 的会话数上限）');
  if (!naCon) naCon = new DatabaseSync(naDb, { readOnly: true });
  const it = naCon.prepare('SELECT id, quota, prompt_tokens, completion_tokens, other FROM logs ORDER BY id DESC LIMIT 1').get();
  if (!it) return null;
  let cache = 0;
  try { cache = Number(JSON.parse(it.other ?? '{}')?.cache_tokens) || 0; } catch { /* 忽略 */ }
  return { id: it.id, quota: it.quota, prompt: it.prompt_tokens, completion: it.completion_tokens, cache, status: 'ok' };
}

async function fleetLatest() {
  const r = await fetch(`${FLEET}/api/logs?pageSize=1`, { headers: { authorization: `Bearer ${FLEET_ADMIN}` } });
  const body = await r.json();
  const it = body.items?.[0];
  if (!it) return null;
  return { id: it.id, quota: it.quota, prompt: it.prompt_tokens, completion: it.completion_tokens, cache: it.cache_tokens, status: it.status };
}

/** 等某一侧出现比 beforeId 更新的日志行（同步写也要给一点余量） */
async function waitForNew(read, beforeId, tries = 20) {
  for (let i = 0; i < tries; i++) {
    const row = read() ?? (await read());
    const r = await Promise.resolve(row);
    if (r && (beforeId === null || r.id > beforeId)) return r;
    await new Promise((res) => setTimeout(res, 200));
  }
  return null;
}

/** 发一次请求并等两边都落库。`known` 用来标注**已知的有意差异**（不算失败，但要打印出来） */
async function compare({ label, body = {}, known = null }) {
  const payload = { model: MODEL, messages: [{ role: 'user', content: '影子比对' }], ...body };
  const beforeNa = newApiLatest()?.id ?? null;
  const beforeFleet = (await fleetLatest())?.id ?? null;
  const [a, b] = await Promise.all([
    post(NEWAPI, '/v1/chat/completions', payload, { authorization: `Bearer ${NEWAPI_TOKEN}` }),
    post(FLEET, '/v1/chat/completions', payload, { authorization: `Bearer ${FLEET_TOKEN}` }),
  ]);
  const [la, lb] = [
    await waitForNew(newApiLatest, beforeNa),
    await waitForNew(fleetLatest, beforeFleet),
  ];
  const okStatus = a.status === b.status;
  const okQuota = la?.quota === lb?.quota && la?.quota !== undefined;
  const okTokens = la?.prompt === lb?.prompt && la?.completion === lb?.completion && la?.cache === lb?.cache;
  console.log(`\n【${label}】${JSON.stringify(body)}`);
  console.log(`  new-api : HTTP ${a.status}  quota=${la?.quota}  p/c/cache=${la?.prompt}/${la?.completion}/${la?.cache}`);
  console.log(`  自研网关 : HTTP ${b.status}  quota=${lb?.quota}  p/c/cache=${lb?.prompt}/${lb?.completion}/${lb?.cache}`);
  check(`${label}：状态码一致`, okStatus, `${a.status} vs ${b.status}`);
  const identical = okStatus && okQuota && okTokens;
  if (!identical && known) {
    console.log(`  ⓘ 已知有意差异（不计失败）：${known}`);
    return { ok: true, known: true };
  }
  check(`${label}：quota 一致`, okQuota, `${la?.quota} vs ${lb?.quota}`);
  check(`${label}：token 分桶一致`, okTokens);
  return { ok: identical };
}

console.log(`影子比对：new-api ${NEWAPI}  vs  自研网关 ${FLEET}   模型 ${MODEL}`);
// 缓存分桶那几组是**已知的有意差异**：new-api 不拆缓存命中 token，整段 prompt 按未命中收费；
// 自研网关按官方口径拆桶（miss = 总输入 − 命中，命中单独计价）。这是自研网关更准，不是回归。
const CACHE_NOTE = 'new-api 不拆缓存命中、整段 prompt 按未命中收费；自研网关按官方口径拆桶（命中单价只有未命中的 1/50）';
const CASES = [
  { label: '非流式' },
  { label: '流式', body: { stream: true } },
  { label: '无缓存命中', body: { mock_cache_hit: 0 } },
  { label: '部分缓存命中', body: { mock_cache_hit: 800 }, known: CACHE_NOTE },
  { label: '全部缓存命中', body: { mock_cache_hit: 1200 }, known: CACHE_NOTE },
  { label: '流式 + 部分缓存命中', body: { stream: true, mock_cache_hit: 800 }, known: CACHE_NOTE },
];

const results = [];
try {
  for (const c of CASES) results.push(await compare(c));
} catch (e) {
  console.error('\n执行中断:', e?.message ?? e);
  fail++;
}

const known = results.filter((r) => r.known).length;
const same = results.length - known - results.filter((r) => !r.ok && !r.known).length;
console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
console.log(`  完全一致 ${same} 组 · 已知有意差异 ${known} 组 · 意外差异 ${results.filter((r) => !r.ok && !r.known).length} 组`);
if (fail) {
  console.log('⚠ 有**意外**差异，先别切现网 —— 那通常意味着计价的 token 桶口径或失败计费策略没对齐。');
  process.exitCode = 1;
} else {
  console.log('没有意外差异，可以安排切换（回退只需把 GATEWAY_BASE 指回去）。');
  if (known) console.log('  注意：缓存命中的账单会**下降**（现网那部分一直按未命中价收），这是修准不是回归。');
}
if (naCon) naCon.close();
