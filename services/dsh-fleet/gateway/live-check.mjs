// 对着**真实上游**跑一次最小请求，验证真实 SSE 帧格式与 usage 字段名能被正确解析。
//
// 这不是回归测试的一部分 —— 它会花真实额度，所以单列成一个手动脚本。
//
// 用法：
//   UPSTREAM_KEY=sk-xxx node live-check.mjs
//   node live-check.mjs --from-newapi /path/to/one-api.db    # 迁移期：直接借用现网渠道里的 key
//
// 会打印状态码、收到的正文片段、解析出的 usage、算出的 quota 与落库日志。
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createGateway } from './src/server.mjs';

const arg = (name) => { const i = process.argv.indexOf(`--${name}`); return i > -1 ? process.argv[i + 1] : undefined; };
const O = (o) => JSON.stringify(o, null, 1);

function upstreamKey() {
  if (process.env.UPSTREAM_KEY) return process.env.UPSTREAM_KEY.trim();
  const db = arg('from-newapi');
  if (!db) throw new Error('需要 UPSTREAM_KEY=sk-... 或 --from-newapi <one-api.db>');
  const con = new DatabaseSync(db, { readOnly: true });
  const row = con.prepare('SELECT key FROM channels WHERE status = 1 AND key LIKE ? ORDER BY id LIMIT 1').get('sk-%');
  con.close();
  if (!row) throw new Error(`没在 ${db} 里找到可用的渠道 key`);
  return row.key;
}

const key = upstreamKey();
const model = arg('model') ?? 'deepseek-flash';
const baseURL = arg('base') ?? 'https://api.deepseek.com';

const dir = mkdtempSync(path.join(os.tmpdir(), 'fleet-gateway-live-'));
const gw = createGateway({ dbPath: path.join(dir, 'gw.db'), log: (m) => console.log(`  [gw] ${m}`) });
const { store } = gw;

const user = store.createUser({ username: 'live-check', password: 'x', displayName: '联调自检', quota: 5 * 500000 });
store.setOption('model_pricing', {
  [model]: 'weekday("UTC") >= 1 && weekday("UTC") <= 5 && ((hour("UTC") >= 1 && hour("UTC") < 4) || (hour("UTC") >= 6 && hour("UTC") < 10))'
    + ' ? tier("peak", p * 0.3 + cr * 0.006 + c * 1.2) : tier("off_peak", p * 0.15 + cr * 0.003 + c * 0.6)',
});
const token = store.createToken({
  userId: user.id, name: 'live-check', modelLimits: [model], modelLimitsEnabled: true, remainQuota: 5 * 500000,
});
store.createChannel({ name: 'live', baseURL, apiKey: key, models: [model] });

const addr = await gw.listen(0, '127.0.0.1');
console.log(`自研网关已起在 http://127.0.0.1:${addr.port}，上游 ${baseURL}，模型 ${model}`);
console.log(`用户额度 ${user.quota} quota，令牌 ${token.key.slice(0, 10)}…\n`);

const started = Date.now();
let raw = '';
try {
  const res = await fetch(`http://127.0.0.1:${addr.port}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token.key}` },
    body: JSON.stringify({ model, stream: true, max_tokens: 24, messages: [{ role: 'user', content: '只回复两个字：收到' }] }),
  });
  raw = await res.text();
  console.log(`HTTP ${res.status}  ${res.headers.get('content-type')}  ${Date.now() - started}ms`);
  console.log(`收到 ${raw.length} 字节，末尾：\n${raw.slice(-420)}\n`);
} catch (e) {
  console.log(`请求失败：${e?.message ?? e}`);
  process.exitCode = 1;
}

const log = store.listLogs({ pageSize: 1 }).items[0];
if (log) {
  const after = store.getUser(user.id);
  console.log('落库日志：');
  console.log(O({
    model: log.model_name, status: log.status,
    prompt_tokens: log.prompt_tokens, completion_tokens: log.completion_tokens, cache_tokens: log.cache_tokens,
    quota: log.quota, is_stream: log.is_stream, use_time_ms: log.use_time_ms, other: JSON.parse(log.other),
  }));
  console.log(`\n额度：${user.quota} → ${after.quota}（本轮 ${user.quota - after.quota} quota）`);
} else {
  console.log('没有落库日志 —— 说明请求没走到计费，需要排查');
  process.exitCode = 1;
}

await gw.close();
rmSync(dir, { recursive: true, force: true });
