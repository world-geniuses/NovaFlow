// 端到端验证：**自研网关** + 控制面 + 假上游。
// 覆盖：起网关并备夹具 → 建员工 → 发注册码 → 员工端入网(拿 key) → 真实调用 → 模型越界拦截 →
//       按配置价格计费 → 员工端上报对账 → 改策略 → 网关侧立刻生效 → 预算/分桶/上游余额。
//
// 两个进程都是本脚本自己拉起来的（网关用临时 DB），所以**不依赖实验环境当前的网关状态**，
// 也**不花真实额度**；假上游由脚本自己拉起来（随机端口），提供 1200/300 tokens 的固定回报与一个余额接口。
import { spawn } from 'node:child_process';
import zlib from 'node:zlib';
import { createHash } from 'node:crypto';
import { startMockUpstream } from '../test/mock-upstream.mjs';
const require$ = () => zlib;
import { rmSync } from 'node:fs';
import path from 'node:path';

const GATEWAY_PORT = Number(process.env.GATEWAY_PORT ?? 3497);
const CP_PORT = Number(process.env.CP_PORT ?? 3498);
const GW = `http://127.0.0.1:${GATEWAY_PORT}`;
const CP = `http://127.0.0.1:${CP_PORT}`;
const GW_ADMIN = 'e2e-gateway-admin-token';
const ADMIN_TOKEN = 'lab-admin-token';
// 假上游**由本脚本自己拉起**（listen 0 拿空闲端口）：测试自包含，不必先去起一个常驻进程，
// 也就不存在「忘了起假上游 → 一堆转发断言莫名其妙全红」这种事。
const mockUpstream = await startMockUpstream({ port: 0, quiet: true, log: () => {} });
const MOCK_BASE = process.env.MOCK_BASE ?? mockUpstream.url;
const GW_DB = process.env.GW_DB ?? '/tmp/dsh-fleet-e2e/gateway.db';
const CP_DB = process.env.CP_DB ?? '/tmp/dsh-fleet-e2e/control-plane.db';

const MOCK_CHANNEL = 'e2e-mock';
const MODEL_A = 'dsh-fleet-e2e-a';
const MODEL_B = 'dsh-fleet-e2e-b';
const TEST_USER = 'e2e-tester';
// 假上游固定回报 prompt=1200 / completion=300，配上确定价 → 每请求应为固定 quota
const PRICING_EXPR = 'tier("standard", p * 1 + c * 2)';
const EXPECTED_QUOTA = (1200 * 1 + 300 * 2) / 1e6 * 500000;      // = 900
const FALLBACK_NOTE = '没配价的话自研网关直接拒绝（不再有 37.5 那种兜底）';

let pass = 0; let fail = 0;
const check = (name, ok, extra = '') => {
  console.log(`${ok ? '  ✓' : '  ✗'} ${name}${extra ? ' — ' + extra : ''}`);
  ok ? pass++ : fail++;
};
const j = async (url, init) => {
  const r = await fetch(url, init);
  const t = await r.text();
  let body; try { body = JSON.parse(t); } catch { body = t; }
  return { status: r.status, body };
};
const admin = (p, init = {}) => j(CP + p, { ...init, headers: { authorization: `Bearer ${ADMIN_TOKEN}`, 'content-type': 'application/json', ...(init.headers ?? {}) } });
const agent = (p, token, init = {}) => j(CP + p, { ...init, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(init.headers ?? {}) } });
const gwApi = (p, init = {}) => j(GW + p, { ...init, headers: { authorization: `Bearer ${GW_ADMIN}`, 'content-type': 'application/json', ...(init.headers ?? {}) } });

async function waitFor(url, tries = 40) {
  for (let i = 0; i < tries; i++) {
    try { const r = await fetch(url); if (r.ok) return true; } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

// ── 拉起自研网关 ──
rmSync(path.dirname(GW_DB), { recursive: true, force: true });
const gwProc = spawn(process.execPath, [path.join(import.meta.dirname, '..', 'gateway', 'src', 'server.mjs')], {
  env: { ...process.env, GATEWAY_DB: GW_DB, GATEWAY_PORT: String(GATEWAY_PORT), GATEWAY_HOST: '127.0.0.1', GATEWAY_ADMIN_TOKEN: GW_ADMIN },
  stdio: ['ignore', 'pipe', 'pipe'],
});
gwProc.stdout.on('data', (d) => process.stdout.write('    ' + d));
gwProc.stderr.on('data', (d) => process.stdout.write('    [gw:err] ' + d));

// 初始化管理员依赖 Gateway，不能在它就绪前启动控制面。
await waitFor(`${GW}/ready`);

// ── 拉起控制面（指向自研网关） ──
const cpProc = spawn(process.execPath, [path.join(import.meta.dirname, 'src/server.mjs')], {
  env: {
    ...process.env,
    CP_PORT: String(CP_PORT),
    CP_ADMIN_TOKEN: ADMIN_TOKEN,
    CP_BOOTSTRAP_ADMIN: 'true',
    CP_SECRET: 'lab-cp-secret',
    CP_DB,
    GATEWAY_BASE: GW,
    GATEWAY_PUBLIC_BASE: '',
    GATEWAY_ADMIN_TOKEN: GW_ADMIN,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
cpProc.stdout.on('data', (d) => process.stdout.write('    ' + d));
cpProc.stderr.on('data', (d) => process.stdout.write('    [cp:err] ' + d));

try {
  if (!(await waitFor(`${GW}/health`))) throw new Error('自研网关没起来');
  if (!(await waitFor(`${CP}/health`))) throw new Error('控制面没起来');
  if (!(await waitFor(`${MOCK_BASE}/v1/chat/completions`, 4))) console.log('  ! 假上游未就绪（调用会失败）');
  let initialized = false;
  for (let attempt = 0; attempt < 40; attempt++) {
    if (((await admin('/api/admin/join/keys')).body.keys ?? []).some((key) => key.employee_username === 'admin')) { initialized = true; break; }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (!initialized) throw new Error('初始管理员未完成初始化');
  console.log('① 自研网关与控制面都已就绪\n');

  console.log('② 备好网关夹具：假上游渠道 + 测试模型价格 + 币种口径');
  const ch = await gwApi('/api/channels', { method: 'POST', body: JSON.stringify({
    name: MOCK_CHANNEL, type: 'deepseek', baseURL: MOCK_BASE, apiKey: 'sk-mock', models: [MODEL_A, MODEL_B],
  }) });
  check(`网关里建好渠道 ${MOCK_CHANNEL}`, ch.status === 200 && !!ch.body.channel?.id, `id=${ch.body.channel?.id}`);
  await gwApi('/api/options', { method: 'PUT', body: JSON.stringify({
    quota_per_unit: 500000,
    quota_display_type: 'CNY',
    usd_exchange_rate: 7.3,
    model_pricing: { [MODEL_A]: PRICING_EXPR, [MODEL_B]: PRICING_EXPR },
  }) });
  const pricing = (await gwApi('/api/pricing')).body;
  check('测试模型已配上确定价格', [MODEL_A, MODEL_B].every((m) => pricing.models.find((x) => x.model_name === m)?.priced));

  console.log('\n③ 管理员建策略与员工（allowlist = 两个测试模型，额度 5，日预算 1）');
  const policyAB = (await admin('/api/admin/policies', { method: 'POST', body: JSON.stringify({ name: 'e2e-allow-ab', modelMode: 'allowlist', allowedModels: [MODEL_A, MODEL_B], monthlyUsd: 5, dailyUsd: 1 }) })).body.policy;
  const policyA = (await admin('/api/admin/policies', { method: 'POST', body: JSON.stringify({ name: 'e2e-locked-a', modelMode: 'locked', allowedModels: [MODEL_A], monthlyUsd: 5, dailyUsd: 1 }) })).body.policy;
  check('两条测试策略已建立', !!policyAB?.id && !!policyA?.id, `${policyAB?.name} / ${policyA?.name}`);
  const created = await admin('/api/admin/employees', {
    method: 'POST',
    body: JSON.stringify({ name: '端到端测试', username: TEST_USER, policyId: policyAB.id, quotaUsd: 5 }),
  });
  const emp = created.body.employee;
  check('建员工成功（网关侧账号自动创建）', created.status === 200 && !!emp, `id=${emp?.id} username=${emp?.username} 网关用户=${emp?.gateway_user_id}`);

  console.log('\n④ 签发网关密钥 → 员工端凭它入网（没有注册码，也没有账号密码）');
  const empKey = (await admin('/api/admin/join/keys', { method: 'POST', body: JSON.stringify({ employeeId: emp.id }) })).body.key;
  check('网关密钥已签发（绑到该成员、自带控制面地址）',
    typeof empKey?.token === 'string' && empKey.token.startsWith('DFK1-') && empKey.employee_id === emp.id);
  const enroll = await j(`${CP}/api/agent/join`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: empKey.token, deviceLabel: 'e2e-mac', profile: 'e2e' }) });
  const deviceToken = enroll.body.deviceToken;
  const gateway = enroll.body.gateway;
  check('入网成功并拿到网关配置', enroll.status === 200 && !!deviceToken && !!gateway?.apiKey,
    `baseUrl=${enroll.body.config?.proxyBaseUrl} models=${JSON.stringify(enroll.body.config?.allowedModels)}`);
  check('未配置 public base 时，Device provider 回退到内部网关地址', gateway?.baseUrl === `${GW}/v1`, gateway?.baseUrl);
  check('用户名由密钥决定，客户端说什么都不算（自报别的名字也还是这个成员）',
    (await j(`${CP}/api/agent/join`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: empKey.token, username: 'someone-else' }) })).body.employee?.username === TEST_USER);

  console.log('\n⑤ 员工端用这枚 key 真实调用（经自研网关 → 假上游）');
  const call = (model) => j(`${gateway.baseUrl}/chat/completions`, {
    method: 'POST', headers: { authorization: `Bearer ${gateway.apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }] }),
  });
  const ok1 = await call(MODEL_A);
  check('允许的模型调用成功', ok1.status === 200, `HTTP ${ok1.status}`);
  const bad = await call('gpt-4o');
  check('白名单外的模型被网关拦截', bad.status === 403, String(bad.body?.error?.message ?? '').slice(0, 60));
  const unpriced = await call(MODEL_B === MODEL_A ? 'x' : 'nope-model');
  check('目录里没有的模型也被拦（不留「点了就报错」的余地）', unpriced.status === 403);
  const latest = ((await admin(`/api/admin/usage?username=${TEST_USER}&pageSize=1`)).body.rows ?? [])[0];
  check(`按配置价格计费（期望 quota=${EXPECTED_QUOTA}）`, latest?.quota === EXPECTED_QUOTA,
    `实际 quota=${latest?.quota} model=${latest?.model}（${FALLBACK_NOTE}）`);
  const models = await j(`${gateway.baseUrl}/models`, { headers: { authorization: `Bearer ${gateway.apiKey}` } });
  check('网关 /v1/models 只列白名单 ∩ 渠道实际提供', JSON.stringify(models.body.data?.map((m) => m.id) ?? []) === JSON.stringify([MODEL_A, MODEL_B]),
    JSON.stringify(models.body.data?.map((m) => m.id)));

  console.log('\n⑥ 员工端上报 → 与网关权威计量对账');
  const rep = await agent('/api/agent/report', deviceToken, { method: 'POST', body: JSON.stringify({ sessionId: 's-1', workspace: '/tmp/ws', model: MODEL_A, durationMs: 1200, clientUsedQuota: 0 }) });
  check('上报成功且返回对账差额', rep.status === 200, `权威=${rep.body.authorityUsedQuota} 自报=${rep.body.clientUsedQuota} delta=${rep.body.deltaQuota}`);
  check('权威计量 > 0（说明真实调用被记到该员工名下）', (rep.body.authorityUsedQuota ?? 0) > 0);

  console.log('\n⑦ 员工端轮询配置：未变更时轻量返回');
  const v1 = (await agent('/api/agent/config', deviceToken)).body;
  const again = await agent(`/api/agent/config?appliedVersion=${v1.configVersion}`, deviceToken);
  check('未变更 → changed=false', again.body.changed === false, `configVersion=${v1.configVersion}`);
  check('币种口径来自自研网关的设置（CNY）', v1.currency?.code === 'CNY' && v1.currency?.rate === 7.3, JSON.stringify(v1.currency));

  console.log(`\n⑧ 管理员改策略为 locked（只允许 ${MODEL_A}）`);
  const patched = await admin(`/api/admin/employees/${emp.id}/policy`, { method: 'PATCH', body: JSON.stringify({ policyId: policyA.id }) });
  check('策略已切换', patched.status === 200 && patched.body.configVersion !== v1.configVersion, `新 configVersion=${patched.body.configVersion}`);
  const v2 = (await agent(`/api/agent/config?appliedVersion=${v1.configVersion}`, deviceToken)).body;
  check('插件下次轮询发现变更并拿到新模型集',
    v2.changed === true && JSON.stringify(v2.config.allowedModels) === JSON.stringify([MODEL_A]), `modelMode=${v2.config?.modelMode}`);
  const nowBad = await call(MODEL_B);
  check('新策略已在网关侧生效（原允许的模型现在被拒）', nowBad.status === 403, String(nowBad.body?.error?.message ?? '').slice(0, 60));
  const stillOk = await call(MODEL_A);
  check('允许的模型仍可调用', stillOk.status === 200);

  console.log('\n⑨ 管理端用量视图');
  const usage = await admin(`/api/admin/usage?username=${TEST_USER}`);
  check('能按员工查权威用量明细', usage.status === 200 && usage.body.rows.length > 0, `行数=${usage.body.rows.length}`);
  check('用量响应带币种描述', !!usage.body.currency?.symbol, JSON.stringify(usage.body.currency));
  const detail = await admin(`/api/admin/employees/${emp.id}`);
  check('员工详情含设备与配置版本', detail.status === 200 && detail.body.devices.length >= 1 && !!detail.body.configVersion,
    `HTTP ${detail.status} 设备数=${detail.body.devices?.length} 版本=${detail.body.configVersion}`);

  console.log('\n⑩ 额度（唯一闸门）、token 分桶、上游余额');
  const quotaSnap = (await admin('/api/admin/quota')).body;
  const row = (quotaSnap.employees ?? []).find((e) => e.username === TEST_USER);
  check('额度接口给出该员工的 已批/已用/剩余', !!row?.quota && row.quota.grantedQuota > 0
    && row.quota.remainingQuota === row.quota.grantedQuota - row.quota.usedQuota,
    `已批 ${row?.quota?.grantedQuota} 已用 ${row?.quota?.usedQuota} 剩余 ${row?.quota?.remainingQuota}`);
  check('已批额度 = 建员工时发的 5 美元（× quota_per_unit）', row?.quota?.grantedQuota === 5 * 500000,
    `granted=${row?.quota?.grantedQuota}`);
  check('没有「预算」这个概念了（策略只管模型白名单）',
    row?.budget === undefined && !JSON.stringify(quotaSnap).includes('budgetQuota'));
  check('token 分桶统计到输入与输出', (row?.usage?.month?.buckets?.input ?? 0) > 0 && (row?.usage?.month?.buckets?.output ?? 0) > 0,
    JSON.stringify(row?.usage?.month?.buckets));
  const up = (await admin('/api/admin/upstream')).body;
  const deepseekLike = (up.channels ?? []).find((c) => c.name === MOCK_CHANNEL);
  check('上游余额带**币种**（自研网关不再把币种丢掉）',
    deepseekLike?.balance === 12.34 && deepseekLike?.currency === 'CNY',
    JSON.stringify(deepseekLike));
  const aq = await agent('/api/agent/quota', deviceToken);
  check('实例侧 quota 接口可用（插件每轮同步靠它刷新额度数字）',
    aq.status === 200 && !!aq.body.quota && !!aq.body.usage?.month, JSON.stringify(aq.body.quota));
  check('实例侧的轻量快照也带上身份与权限（改权限免重新绑定）', Array.isArray(aq.body.auth?.permissions));
  console.log('\n⑪ 团队管理（价格表 / 渠道）—— 写操作');
  const table = (await admin('/api/admin/models')).body;
  check('价格表接口可用', table.models?.some((m) => m.model_name === MODEL_A && m.priced), JSON.stringify(table.models?.map((m) => m.model_name)));
  const preview = (await admin('/api/admin/models/preview', { method: 'POST', body: JSON.stringify({ expr: 'tier("standard", p * 2 + c * 4)', usage: { p: 1200, c: 300 } }) })).body.preview;
  check('价格预览算出 1800', preview?.ok === true && preview.quota === 1800, `quota=${preview?.quota}`);
  const badExpr = await admin(`/api/admin/models/${encodeURIComponent(MODEL_A)}`, { method: 'PUT', body: JSON.stringify({ expr: 'p * ' }) });
  check('写错的表达式被拒（400，不会静默存进去）', badExpr.status === 400, String(badExpr.body?.error).slice(0, 40));
  const saved = await admin(`/api/admin/models/${encodeURIComponent(MODEL_A)}`, { method: 'PUT', body: JSON.stringify({ expr: 'tier("standard", p * 2 + c * 4)' }) });
  check('改价保存成功', saved.status === 200 && saved.body.preview?.quota === 1800);
  await call(MODEL_A);
  const billed = ((await admin(`/api/admin/usage?username=${TEST_USER}&pageSize=1`)).body.rows ?? [])[0];
  check('改价**立刻生效**（同一次调用现在按新价扣）', billed?.quota === 1800, `实际 quota=${billed?.quota}`);
  await admin(`/api/admin/models/${encodeURIComponent(MODEL_A)}`, { method: 'PUT', body: JSON.stringify({ expr: PRICING_EXPR }) });

  const chans = (await admin('/api/admin/channels')).body.channels;
  check('渠道接口带上游余额与币种', chans.length > 0 && chans[0].balance === 12.34 && chans[0].currency === 'CNY', JSON.stringify(chans[0]).slice(0, 120));
  const newCh = await admin('/api/admin/channels', { method: 'POST', body: JSON.stringify({ name: 'e2e-备用', type: 'openai', baseURL: MOCK_BASE, apiKey: 'sk-mock2', models: [MODEL_A] }) });
  check('新增渠道', newCh.status === 200 && !!newCh.body.channel?.id, `id=${newCh.body.channel?.id}`);
  const off = await admin(`/api/admin/channels/${newCh.body.channel.id}`, { method: 'PATCH', body: JSON.stringify({ status: 2 }) });
  check('停用渠道', off.status === 200 && off.body.channel.status === 2);
  const del = await admin(`/api/admin/channels/${newCh.body.channel.id}`, { method: 'DELETE' });
  check('删除渠道', del.status === 200 && del.body.ok === true);
  check('删除后确实没了', !((await admin('/api/admin/channels')).body.channels ?? []).some((c) => c.name === 'e2e-备用'));

  console.log('\n⑫ 看板图表接口（趋势 / 分布 / 价格曲线）');
  const daily = (await admin('/api/admin/usage/daily?days=7')).body;
  check('按天趋势：7 天、缺的补 0、当天有真实用量',
    daily.ok === true && daily.days?.length === 7 && daily.days[6].requests > 0 && daily.days[0].requests >= 0,
    `今天 requests=${daily.days?.[6]?.requests} quota=${daily.days?.[6]?.quota}`);
  check('按天趋势带币种与 quota_per_unit', daily.currency?.quotaPerUnit === 500000 && daily.quotaPerUnit === 500000);
  const byModel = (await admin('/api/admin/usage/by-model?days=30')).body;
  const hit = (byModel.models ?? []).find((m) => m.model === MODEL_A);
  check('按模型分布：能查到刚才真实调用过的模型，且额度与趋势同源',
    byModel.ok === true && hit && hit.quota > 0 && hit.requests > 0,
    `${MODEL_A} quota=${hit?.quota}`);
  check('按模型分布带窗口天数', byModel.windowDays === 30);
  const curve = (await admin(`/api/admin/models/curve?model=${encodeURIComponent(MODEL_A)}`)).body;
  check('价格曲线逐小时探测 24 个点', curve.ok === true && curve.points?.length === 24, `points=${curve.points?.length}`);
  check('曲线每点都有价与档位', curve.points.every((p) => typeof p.usd === 'number' && p.tier));
  check('当前 UTC 小时在 0..23 内且与探测点对齐',
    curve.currentUtcHour >= 0 && curve.currentUtcHour <= 23 && curve.points[curve.currentUtcHour].hour === curve.currentUtcHour);
  const samePrice = new Set(curve.points.map((p) => p.usd)).size === 1;
  check('非分时表达式：24 小时同价（曲线不会假装有峰谷）', samePrice, `distinct=${new Set(curve.points.map((p) => p.usd)).size}`);
  const noCurve = await admin('/api/admin/models/curve?model=e2e-不存在');
  check('不存在的模型 → 404', noCurve.status === 404);

  console.log('\n⑫b 初始管理员：首次部署就该有一个专属的 admin，而不是把某个同事变成管理员');
  const adminMember = ((await admin('/api/admin/employees')).body.employees ?? []).find((e) => e.username === 'admin');
  check('首次部署建立了专属的 admin 成员', !!adminMember?.id, `id=${adminMember?.id}`);
  check('它挂在管理员分组、且网关上已有账号（否则密钥换不出子令牌）',
    !!adminMember?.role_id && adminMember.role_id === (await admin('/api/admin/roles')).body.roles.find((r) => r.is_admin)?.id
    && !!adminMember.gateway_user_id,
    `role=${adminMember?.role_id} 网关账号=${adminMember?.gateway_user_id}`);
  const bootKey = ((await admin('/api/admin/join/keys')).body.keys ?? []).find((k) => k.employee_username === 'admin');
  check('它有一串可直接用的网关密钥', !!bootKey?.token?.startsWith('DFK1-'), `#${bootKey?.id}`);
  const bootJoin = await j(`${CP}/api/agent/join`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: bootKey.token, profile: 'e2e-boot' }) });
  check('拿它入网 = 管理员身份（这是管理员进门的那条路）',
    bootJoin.status === 200 && bootJoin.body.employee?.username === 'admin' && bootJoin.body.auth?.permissions?.includes('keys:write'),
    `身份=${bootJoin.body.employee?.username} 权限=${bootJoin.body.auth?.permissions?.length}`);
  check('跑 e2e 之前并没有把测试成员偷偷提成管理员',
    ((await admin('/api/admin/employees')).body.employees ?? []).find((e) => e.username === TEST_USER)?.role_id !== adminMember.role_id);

  console.log('\n⑬ 权限密钥：分组、越权、守卫');
  const roles0 = (await admin('/api/admin/roles')).body;
  check('内置分组与权限点都可读', (roles0.roles ?? []).length >= 4 && (roles0.permissions ?? []).length >= 5,
    roles0.roles?.map((r) => r.name).join('/'));
  // 两端实现（控制面签发 / 插件解析）必须认同一串。这里直接做模块往返，不碰数据库 ——
  // 顺手建一把再删会触发「删密钥=吊销+挂起该成员」，把后续断言的前提打乱。
  try {
    const cpMod = await import('./src/join-key.mjs');
    const pluginMod = await import('../agent-plugin/src/join-key.mjs');
    const tok = cpMod.encodeJoinKey({ cp: 'http://cp.example:3400', key: 'secret-abc' });
    const back = pluginMod.decodeJoinKey(tok);
    check('插件侧的解析器能解开控制面签发的网关密钥（两端格式一致）',
      back.key === 'secret-abc' && back.cp === 'http://cp.example:3400', `${tok.slice(0, 16)}… → ${back.cp}`);
} catch (e) {
    console.log(`  ⚠ 跳过跨包校验（读不到插件侧解析器）：${String(e?.message ?? e).slice(0, 60)}`);
  }

  const adminRole = roles0.roles.find((r) => r.is_admin);
  const viewerRole = roles0.roles.find((r) => r.name === '只读');
  const operatorRole = roles0.roles.find((r) => r.name === '运维');
  check('管理员分组拿全部权限点', adminRole.perms.length === roles0.permissions.length);
  check('运维分组没有「管密钥与权限」', !operatorRole.perms.includes('keys:write'), operatorRole.perms.join(','));

  // 给自己建一把「只读」分组的密钥：它入网后是个只读身份
  const viewerEmp = (await admin('/api/admin/employees', { method: 'POST', body: JSON.stringify({ name: '只读甲', username: 'e2e-viewer', policyId: policyAB.id }) })).body.employee;
  await admin(`/api/admin/employees/${viewerEmp.id}/role`, { method: 'PATCH', body: JSON.stringify({ roleId: viewerRole.id }) });
  const viewerKey = (await admin('/api/admin/join/keys', { method: 'POST', body: JSON.stringify({ employeeId: viewerEmp.id }) })).body.key;
  const viewer = await j(`${CP}/api/agent/join`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: viewerKey.token, profile: 'e2e-viewer' }) });
  const viewerTok = viewer.body.deviceToken;
  const asViewer = (method, path, body) => j(`${CP}${path}`, { method, headers: { authorization: `Bearer ${viewerTok}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  check('只读身份能看额度与用量（view 放行）', (await asViewer('GET', '/api/admin/quota')).status === 200);
  // 分组定义（读）必须只要 view：成员页要拿它渲染「权限组」下拉、要算「管理员 N 人」。
  // 曾经它跟 keys:write 捆在一起，结果没有 keys:write 的身份看到的 roles 是空的 →
  // 界面错报「管理员 0 人」、下拉也是空的。
  const rolesAsViewer = await asViewer('GET', '/api/admin/roles');
  check('只读身份也能读分组定义（否则界面算不出管理员人数）',
    rolesAsViewer.status === 200 && (rolesAsViewer.body.roles ?? []).length >= 4 && (rolesAsViewer.body.permissions ?? []).length >= 5,
    `HTTP ${rolesAsViewer.status} roles=${rolesAsViewer.body.roles?.length}`);
  check('但改分组仍然要 keys:write',
    (await asViewer('POST', '/api/admin/roles', { name: 'x', perms: ['view'] })).status === 403);
  check('只读身份改价被拒（403 pricing:write）', (await asViewer('PUT', `/api/admin/models/${encodeURIComponent(MODEL_A)}`, { expr: 'p' })).status === 403);
  check('只读身份建成员被拒（403 members:write）', (await asViewer('POST', '/api/admin/employees', { username: 'nope' })).status === 403);
  check('只读身份碰密钥被拒（403 keys:write）', (await asViewer('GET', '/api/admin/join/keys')).status === 403);
  check('只读分组含 audit:read，所以审计是放行的（观察者身份）', (await asViewer('GET', '/api/admin/audit')).status === 200);
  check('root 令牌仍能全量访问（脚本/运维用）', (await admin('/api/admin/audit')).status === 200);

  console.log('\n⑭ 改权限立刻生效 + 两条守卫');
  // 把他升成运维：同一枚设备令牌，下一次请求就该多出渠道权限
  check('升级前碰渠道写被拒', (await asViewer('POST', '/api/admin/channels', { name: 'x', baseURL: 'http://x', apiKey: 'k' })).status === 403);
  await admin(`/api/admin/employees/${viewerEmp.id}/role`, { method: 'PATCH', body: JSON.stringify({ roleId: operatorRole.id }) });
  check('升级成运维后，同一枚令牌立刻能建渠道（不用重新入网）',
    (await asViewer('POST', '/api/admin/channels', { name: 'e2e-viewer-ch', baseURL: MOCK_BASE, apiKey: 'sk-x' })).status === 200);
  check('权限随配置下发到那台 dsh（插件据此换界面）',
    (await asViewer('GET', '/api/agent/config')).body.auth?.permissions?.includes('channels:write') === true);
  check('但运维仍然碰不了密钥（keys:write 没有）', (await asViewer('GET', '/api/admin/join/keys')).status === 403);
  // 这条守着一个真 bug：configVersion 里漏了 role_id，改分组版本不变 → 控制面一直回 changed:false
  // → 那台 dsh 永远看不到新权限（「改权限免重新绑定」就断了）。改的是**成员所属权限组**，
  // 不是密钥 —— 密钥上根本没有分组（#18）。
  const vBefore = (await asViewer('GET', '/api/agent/config')).body.configVersion;
  await admin('/api/admin/roles', { method: 'POST', body: JSON.stringify({ name: 'e2e-临时只读', perms: ['view'] }) });
  const tmpRole2 = ((await admin('/api/admin/roles')).body.roles).find((r) => r.name === 'e2e-临时只读');
  await admin(`/api/admin/employees/${viewerEmp.id}/role`, { method: 'PATCH', body: JSON.stringify({ roleId: tmpRole2.id }) });
  const vAfter = (await asViewer('GET', '/api/agent/config')).body;
  check('改分组后 configVersion 必须变（否则插件永远等不到新权限）',
    vAfter.changed !== false && vAfter.configVersion && vAfter.configVersion !== vBefore,
    `${vBefore} → ${vAfter.configVersion ?? '(changed:false)'}`);
  check('新权限随配置一起下发', Array.isArray(vAfter.auth?.permissions) && vAfter.auth.permissions.length === 1,
    JSON.stringify(vAfter.auth?.permissions));
  check('轻量快照（配置没变时走的那条路）也带权限',
    Array.isArray((await asViewer('GET', '/api/agent/quota')).body.auth?.permissions));

  // 自己不能改自己
  await admin(`/api/admin/employees/${viewerEmp.id}/role`, { method: 'PATCH', body: JSON.stringify({ roleId: operatorRole.id }) });
  const otherAdmin = (await admin('/api/admin/employees', { method: 'POST', body: JSON.stringify({ name: '管理员乙', username: 'e2e-admin2', policyId: policyAB.id, roleId: adminRole.id }) })).body.employee;
  const otherKey = (await admin('/api/admin/join/keys', { method: 'POST', body: JSON.stringify({ employeeId: otherAdmin.id }) })).body.key;
  const otherAdminTok = (await j(`${CP}/api/agent/join`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: otherKey.token, profile: 'e2e-admin2' }) })).body.deviceToken;
  const asOtherAdmin = (method, path, body) => j(`${CP}${path}`, { method, headers: { authorization: `Bearer ${otherAdminTok}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const otherAdminRole = ((await admin('/api/admin/employees')).body.employees ?? []).find((e) => e.id === otherAdmin.id)?.role_id;
  const selfDemote = await asOtherAdmin('PATCH', `/api/admin/employees/${otherAdmin.id}/role`, { roleId: viewerRole.id });
  check('管理员不能给自己降级（400）', selfDemote.status === 400 && /自己/.test(selfDemote.body.error ?? ''),
    `HTTP ${selfDemote.status} 他的分组=${otherAdminRole} ${String(selfDemote.body.error).slice(0, 50)}`);
  // 把另一个管理员降级 → 只剩 root 之外一个管理员？这里先把它升成管理员再验「最后一个」
  // 首次部署会自动建一个管理员成员（admin），而且别的成员也可能被升过管理员，
  // 所以这里把「除 emp 外所有还活着的管理员」都降下去，emp 才是最后一个 —— 不靠假设。
  const promo = await admin(`/api/admin/employees/${emp.id}/role`, { method: 'PATCH', body: JSON.stringify({ roleId: adminRole.id }) });
  const stillAdmin = ((await admin('/api/admin/employees')).body.employees ?? [])
    .filter((e) => e.role_id === adminRole.id && e.id !== emp.id && e.status === 'active');
  for (const e of stillAdmin) await admin(`/api/admin/employees/${e.id}/role`, { method: 'PATCH', body: JSON.stringify({ roleId: viewerRole.id }) });
  const demoteLast = await admin(`/api/admin/employees/${emp.id}/role`, { method: 'PATCH', body: JSON.stringify({ roleId: viewerRole.id }) });
  check('至少一个管理员：把最后一个管理员降级被拒（400）', demoteLast.status === 400,
    `升级 HTTP ${promo.status}（${String(promo.body.error ?? '').slice(0, 30)}）→ 降级 HTTP ${demoteLast.status} ${String(demoteLast.body.error ?? '').slice(0, 40)}`);
  const delLastKey = await admin(`/api/admin/join/keys/${empKey.id}`, { method: 'DELETE' });
  check('删最后一个管理员的那串密钥也被拒（400）', delLastKey.status === 400, `HTTP ${delLastKey.status} ${String(delLastKey.body.error ?? '').slice(0, 50)}`);
  // 「失去他的钥匙」包括停用 —— 否则停用就成了绕过这条守卫的后门。
  const deactLastKey = await admin(`/api/admin/join/keys/${empKey.id}/deactivate`, { method: 'POST' });
  check('停用最后一个管理员的那串密钥同样被拒（400）', deactLastKey.status === 400, `HTTP ${deactLastKey.status} ${String(deactLastKey.body.error ?? '').slice(0, 50)}`);

  console.log('\n⑮ 删密钥 = 立刻切断那台 dsh');
  const doomed = (await admin('/api/admin/employees', { method: 'POST', body: JSON.stringify({ name: '临时丙', username: 'e2e-doomed', policyId: policyAB.id }) })).body.employee;
  const doomedKey = (await admin('/api/admin/join/keys', { method: 'POST', body: JSON.stringify({ employeeId: doomed.id }) })).body.key;
  const doomedTok = (await j(`${CP}/api/agent/join`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: doomedKey.token, profile: 'e2e-doomed' }) })).body.deviceToken;
  const asDoomed = (path) => j(`${CP}${path}`, { headers: { authorization: `Bearer ${doomedTok}` } });
  check('删之前那台 dsh 能同步', (await asDoomed('/api/agent/config')).status === 200);
  const delKey = await admin(`/api/admin/join/keys/${doomedKey.id}`, { method: 'DELETE' });
  check('删密钥成功并报告吊销了几台设备', delKey.status === 200 && delKey.body.revokedDevices === 1, `revoked=${delKey.body.revokedDevices}`);
  const after = await asDoomed('/api/agent/config');
  check('删之后那台 dsh 同步被拒（凭据已吊销）', after.status === 401 && /REVOKED/.test(after.body.error ?? ''), `HTTP ${after.status}`);
  check('那串密钥也不存在了（不是停用，是真删）',
    !((await admin('/api/admin/join/keys')).body.keys ?? []).some((k) => k.id === doomedKey.id));
  const back = await j(`${CP}/api/agent/join`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: doomedKey.token, profile: 'e2e-doomed2' }) });
  check('拿被删的那串再也入不了网（403）', back.status === 403, String(back.body.error).slice(0, 40));
  const rekey = (await admin('/api/admin/join/keys', { method: 'POST', body: JSON.stringify({ employeeId: doomed.id }) })).body.key;
  const rejoined = await j(`${CP}/api/agent/join`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: rekey.token, profile: 'e2e-doomed3' }) });
  check('管理员重新签发一串，他贴新的就接回来了', rejoined.status === 200 && !!rejoined.body.deviceToken);

  console.log('\n⑯ 网关密钥的几个边界');
  const noBind = await admin('/api/admin/join/keys', { method: 'POST', body: JSON.stringify({ label: '没绑成员' }) });
  check('网关密钥必须绑到成员（400）', noBind.status === 400, String(noBind.body.error).slice(0, 30));
  const wrongKey = await j(`${CP}/api/agent/join`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ joinKey: 'nope' }) });
  check('乱写的密钥入不了网（403）', wrongKey.status === 403);

  // #18：密钥只是凭据，不再携带权限组。
  //  · 签发时不接受分组（传了也不改成员身份）
  //  · 密钥对象上不再有分组字段，也没有任何「改一把密钥的分组」的接口
  //  · 一个成员能做什么只由他所属权限组决定，与他用哪串钥匙入网无关
  const asDev = (tok, method, path, body) => j(`${CP}${path}`, {
    method, headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const credEmp = (await admin('/api/admin/employees', { method: 'POST', body: JSON.stringify({ name: '凭据丙', username: 'e2e-cred', policyId: policyAB.id }) })).body.employee;
  check('新建成员默认落在「成员」权限组（没有管理权限）',
    credEmp.role_id === roles0.roles.find((r) => r.name === '成员')?.id, `role=${credEmp.role_id}`);
  // 签发时故意塞一个管理员分组：它不该改变成员身份，也不该出现在密钥上。
  const credKey = (await admin('/api/admin/join/keys', { method: 'POST', body: JSON.stringify({ employeeId: credEmp.id, roleId: adminRole.id }) })).body.key;
  const credAfter = ((await admin('/api/admin/employees')).body.employees).find((e) => e.id === credEmp.id);
  check('签发密钥不接受权限组（传了也不改成员身份）',
    credAfter.role_id === credEmp.role_id,
    `成员分组=${credAfter.role_id} 密钥带的分组=${credKey.role_id ?? '（无）'}`);
  check('密钥对象上不再有权限组字段（role_id / role 都没有）',
    credKey.role_id === undefined && credKey.role === undefined, JSON.stringify(Object.keys(credKey)));
  const noKeyRoleRoute = await admin(`/api/admin/join/keys/${credKey.id}`, { method: 'PATCH', body: JSON.stringify({ roleId: adminRole.id }) });
  check('没有任何「改密钥权限组」的接口（PATCH 已移除 → 404）', noKeyRoleRoute.status === 404, `HTTP ${noKeyRoleRoute.status}`);

  // 「能做什么」跟着成员所属权限组走，不跟着钥匙走：
  // 一个「成员」组的人，即使签发密钥时被塞了管理员分组，入网后仍是普通身份。
  const credDev1 = (await j(`${CP}/api/agent/join`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: credKey.token, profile: 'e2e-cred-1' }) })).body;
  check('入网拿到的权限来自成员所属权限组（成员组 = 没有 keys:write / pricing:write）',
    Array.isArray(credDev1.auth?.permissions) && !credDev1.auth.permissions.includes('keys:write') && !credDev1.auth.permissions.includes('pricing:write'),
    JSON.stringify(credDev1.auth?.permissions));
  check('成员身份碰密钥被拒（403，与签发时塞没塞分组无关）', (await asDev(credDev1.deviceToken, 'GET', '/api/admin/join/keys')).status === 403);
  const beforePromote = await asDev(credDev1.deviceToken, 'GET', '/api/admin/channels');
  // 同一个人换一串钥匙重新入网：权限完全一样 —— 权限来自「他是谁」，不来自「他拿哪串钥匙」。
  const credKey2 = (await admin(`/api/admin/join/keys/${credKey.id}/reissue`, { method: 'POST' })).body.key;
  const credDev2 = (await j(`${CP}/api/agent/join`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: credKey2.token, profile: 'e2e-cred-2' }) })).body;
  check('同一个人换一串钥匙入网，拿到的权限完全一样（钥匙不带权限）',
    JSON.stringify(credDev1.auth?.permissions) === JSON.stringify(credDev2.auth?.permissions),
    `${JSON.stringify(credDev1.auth?.permissions)} vs ${JSON.stringify(credDev2.auth?.permissions)}`);
  // 换的是「他的权限组」，不是「他的钥匙」：同一枚设备令牌下一轮立刻换权限。
  await admin(`/api/admin/employees/${credEmp.id}/role`, { method: 'PATCH', body: JSON.stringify({ roleId: operatorRole.id }) });
  const afterPromote = await asDev(credDev2.deviceToken, 'GET', '/api/admin/channels');
  check('改成员所属权限组后，同一枚设备令牌立刻换权限（钥匙没动）',
    beforePromote.status === 403 && afterPromote.status === 200, `改前 ${beforePromote.status} → 改后 ${afterPromote.status}`);

  const badRole = await admin('/api/admin/roles', { method: 'POST', body: JSON.stringify({ name: '越权组', perms: ['view', 'root:everything'] }) });
  check('写错的权限点被拒（400）', badRole.status === 400, String(badRole.body.error).slice(0, 30));
  const tmpRole = (await admin('/api/admin/roles', { method: 'POST', body: JSON.stringify({ name: 'e2e-临时组', perms: ['view'] }) })).body.role;
  check('自建分组可以用', !!tmpRole?.id && tmpRole.perms.length === 1);
  // #17：内置分组的「锁」不能只在界面上 —— 界面把内置组的权限点画成锁住的，
  // 服务端就得按同一口径拦，否则页面承诺的比服务端多。
  const roPerm = await admin(`/api/admin/roles/${viewerRole.id}`, { method: 'PATCH', body: JSON.stringify({ perms: ['view', 'keys:write'] }) });
  check('内置分组（只读）改权限被拒（400）', roPerm.status === 400, `HTTP ${roPerm.status} ${String(roPerm.body.error).slice(0, 40)}`);
  const opPerm = await admin(`/api/admin/roles/${operatorRole.id}`, { method: 'PATCH', body: JSON.stringify({ perms: ['view'] }) });
  check('内置分组（运维）改权限被拒（400）', opPerm.status === 400, `HTTP ${opPerm.status}`);
  const adminPerm = await admin(`/api/admin/roles/${adminRole.id}`, { method: 'PATCH', body: JSON.stringify({ perms: [] }) });
  check('管理员分组改权限仍被拒（400）', adminPerm.status === 400);
  const viewerUnchanged = ((await admin('/api/admin/roles')).body.roles).find((r) => r.name === '只读');
  check('被拒之后只读分组的权限原样不变', viewerUnchanged.perms.includes('view') && !viewerUnchanged.perms.includes('keys:write'));
  const roRename = await admin(`/api/admin/roles/${viewerRole.id}`, { method: 'PATCH', body: JSON.stringify({ name: '只读x' }) });
  check('内置分组不能改名（400）', roRename.status === 400, `HTTP ${roRename.status}`);
  // 管理员分组改名不禁（历史上特意放开：改名被一刀切拒时报成「权限不能改」，太误导）
  const adminRename = await admin(`/api/admin/roles/${adminRole.id}`, { method: 'PATCH', body: JSON.stringify({ name: '管理员(测试)' }) });
  check('管理员分组可以改名（200）', adminRename.status === 200, `HTTP ${adminRename.status}`);
  await admin(`/api/admin/roles/${adminRole.id}`, { method: 'PATCH', body: JSON.stringify({ name: adminRole.name }) });
  const tmpPerm = await admin(`/api/admin/roles/${tmpRole.id}`, { method: 'PATCH', body: JSON.stringify({ perms: ['view', 'audit:read'] }) });
  check('自建分组的权限照样能改（200）', tmpPerm.status === 200 && tmpPerm.body.role?.perms?.includes('audit:read'));
  const delBuiltin = await admin(`/api/admin/roles/${adminRole.id}`, { method: 'DELETE' });
  check('内置分组删不掉（400）', delBuiltin.status === 400);
  const delUsed = await admin(`/api/admin/roles/${tmpRole.id}`, { method: 'DELETE' });
  check('没人用的自建分组删得掉', delUsed.status === 200);

  // ── #19：密钥可逆生命周期 —— 日常动作是「停用」，「删除」才是一刀两断 ──
  console.log('\n⑰ 密钥可逆生命周期：停用 → 恢复 → 真删');
  const life = (await admin('/api/admin/employees', { method: 'POST', body: JSON.stringify({ name: '可逆丁', username: 'e2e-lifecycle', policyId: policyAB.id }) })).body.employee;
  const lifeKey = (await admin('/api/admin/join/keys', { method: 'POST', body: JSON.stringify({ employeeId: life.id, label: '可逆丁的钥匙' }) })).body.key;
  const lifeEnrollment = (await j(`${CP}/api/agent/join`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: lifeKey.token, profile: 'e2e-lifecycle' }) })).body;
  const lifeTok = lifeEnrollment.deviceToken;
  const asLife = (path) => j(`${CP}${path}`, { headers: { authorization: `Bearer ${lifeTok}` } });
  check('停用前那台 dsh 能同步', (await asLife('/api/agent/config')).status === 200);

  const deact = await admin(`/api/admin/join/keys/${lifeKey.id}/deactivate`, { method: 'POST' });
  check('停用成功并报告切断了几台设备', deact.status === 200 && deact.body.revokedDevices === 1,
    `HTTP ${deact.status} revoked=${deact.body.revokedDevices}`);
  const lifeAfterDeact = ((await admin('/api/admin/join/keys')).body.keys ?? []).find((k) => k.id === lifeKey.id);
  check('密钥还在（不是真删），状态是已停用', Boolean(lifeAfterDeact?.revoked_at), `revoked_at=${lifeAfterDeact?.revoked_at}`);
  const deactSync = await asLife('/api/agent/config');
  check('停用之后那台 dsh 同步被拒（设备已切断）', deactSync.status === 401 && /REVOKED/.test(deactSync.body.error ?? ''), `HTTP ${deactSync.status}`);
  const deactJoin = await j(`${CP}/api/agent/join`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: lifeKey.token, profile: 'e2e-lifecycle-2' }) });
  check('被停用的那串不能再入网（403）', deactJoin.status === 403 && /停用/.test(deactJoin.body.error ?? ''),
    String(deactJoin.body.error).slice(0, 40));

  check('停用后旧 Gateway 凭据也被拒绝（401）', (await j(`${GW}/v1/models`, { headers: { authorization: `Bearer ${lifeEnrollment.gateway.apiKey}` } })).status === 401);
  const react = await admin(`/api/admin/join/keys/${lifeKey.id}/reactivate`, { method: 'POST' });
  check('恢复成功，密钥重新有效', react.status === 200 && !react.body.key?.revoked_at, `revoked_at=${react.body.key?.revoked_at}`);
  const rejoin = await j(`${CP}/api/agent/join`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: lifeKey.token, profile: 'e2e-lifecycle-3' }) });
  check('恢复之后同一串又能入网（可逆，不用换串）', rejoin.status === 200 && !!rejoin.body.deviceToken,
    String(rejoin.body.error ?? '').slice(0, 40));

  check('恢复后必须拿到新的 Gateway 凭据', rejoin.body.gateway?.apiKey !== lifeEnrollment.gateway.apiKey);
  check('恢复后旧 Device 仍被拒绝', (await asLife('/api/agent/config')).status === 401);
  const delLife = await admin(`/api/admin/join/keys/${lifeKey.id}`, { method: 'DELETE' });
  check('真删仍然永久移除那串密钥', delLife.status === 200
    && !((await admin('/api/admin/join/keys')).body.keys ?? []).some((k) => k.id === lifeKey.id));
  check('删除后新 Gateway 凭据也被拒绝（401）', (await j(`${GW}/v1/models`, { headers: { authorization: `Bearer ${rejoin.body.gateway.apiKey}` } })).status === 401);
  const delLifeJoin = await j(`${CP}/api/agent/join`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: lifeKey.token, profile: 'e2e-lifecycle-4' }) });
  check('被删的那串再也入不了网（和停用不同，不可逆）', delLifeJoin.status === 403, String(delLifeJoin.body.error).slice(0, 40));

  // 一个 Member 只保留一把 Join Key，供多台 Device 入网。
  const twin = (await admin('/api/admin/employees', { method: 'POST', body: JSON.stringify({ name: '双设备戊', username: 'e2e-twin', policyId: policyAB.id }) })).body.employee;
  const twinA = (await admin('/api/admin/join/keys', { method: 'POST', body: JSON.stringify({ employeeId: twin.id, label: '唯一密钥' }) })).body.key;
  const duplicate = await admin('/api/admin/join/keys', { method: 'POST', body: JSON.stringify({ employeeId: twin.id }) });
  check('普通签发拒绝第二把密钥（409）', duplicate.status === 409);
  const tokA = (await j(`${CP}/api/agent/join`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: twinA.token, deviceLabel: 'twin-a' }) })).body;
  const tokB = (await j(`${CP}/api/agent/join`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: twinA.token, deviceLabel: 'twin-b' }) })).body;
  const replaced = await admin(`/api/admin/join/keys/${twinA.id}/reissue`, { method: 'POST' });
  check('重建返回新的唯一密钥', replaced.status === 200 && replaced.body.key.token !== twinA.token
    && ((await admin('/api/admin/join/keys')).body.keys ?? []).filter((k) => k.employee_id === twin.id).length === 1);
  check('重建会吊销全部旧 Device', [tokA, tokB].every((t) => !!t.deviceToken)
    && (await asDev(tokA.deviceToken, 'GET', '/api/agent/config')).status === 401
    && (await asDev(tokB.deviceToken, 'GET', '/api/agent/config')).status === 401);
  check('重建会删除两枚旧 Gateway token',
    (await j(`${GW}/v1/models`, { headers: { authorization: `Bearer ${tokA.gateway.apiKey}` } })).status === 401
    && (await j(`${GW}/v1/models`, { headers: { authorization: `Bearer ${tokB.gateway.apiKey}` } })).status === 401);

  // 守卫：不能对自己那把动手（停用也一样）—— 用一个有 keys:write 的身份试自己
  const selfGuardEmp = (await admin('/api/admin/employees', { method: 'POST', body: JSON.stringify({ name: '自刀己', username: 'e2e-selfkey', policyId: policyAB.id, roleId: adminRole.id }) })).body.employee;
  const selfGuardKey = (await admin('/api/admin/join/keys', { method: 'POST', body: JSON.stringify({ employeeId: selfGuardEmp.id }) })).body.key;
  const selfGuardTok = (await j(`${CP}/api/agent/join`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: selfGuardKey.token, profile: 'e2e-selfkey' }) })).body.deviceToken;
  const selfDeact = await j(`${CP}/api/admin/join/keys/${selfGuardKey.id}/deactivate`, {
    method: 'POST', headers: { authorization: `Bearer ${selfGuardTok}` },
  });
  check('停用自己的那把密钥被拒（400）', selfDeact.status === 400 && /自己/.test(selfDeact.body.error ?? ''),
    `HTTP ${selfDeact.status} ${String(selfDeact.body.error ?? '').slice(0, 40)}`);
  const selfDel = await j(`${CP}/api/admin/join/keys/${selfGuardKey.id}`, {
    method: 'DELETE', headers: { authorization: `Bearer ${selfGuardTok}` },
  });
  check('删自己的那把密钥同样被拒（400）', selfDel.status === 400 && /自己/.test(selfDel.body.error ?? ''),
    `HTTP ${selfDel.status} ${String(selfDel.body.error ?? '').slice(0, 40)}`);

  console.log('\n⑱ 团队插件库：上传人人可做，审批要权限');
  const gz = (text) => Buffer.from(require$('node:zlib').gzipSync(Buffer.from(text)));
  const uploadAs = (token, body) => j(`${CP}/api/plugins`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const makePkg = (text, name) => ({ name, version: '1.0.0', description: 'e2e 测试包', filename: `${name}-1.0.0.tgz`, data: gz(text).toString('base64') });

  // 使用已入网的成员令牌；真正无审批权成员的上传由独立插件库 HTTP 测试覆盖。
  const up1 = await uploadAs(deviceToken, makePkg('plugin payload one', 'e2e-plugin-a'));
  check('已入网成员能上传待审包', up1.status === 201 && up1.body.plugin?.status === 'pending',
    `HTTP ${up1.status} 状态=${up1.body.plugin?.status}`);
  check('上传立刻是待审、记下上传人与内容摘要',
    up1.body.plugin.uploader === TEST_USER && /^[0-9a-f]{64}$/.test(up1.body.plugin.sha256 ?? ''));
  const pl1 = up1.body.plugin.id;

  const listAsUploader = (await j(`${CP}/api/plugins`, { headers: { authorization: `Bearer ${deviceToken}` } })).body;
  // 注意：跑到这里 e2e-tester 已经被升过管理员，所以**别**拿它来验「没有审批权」，
  // 那是下面的 outsider（运维身份）负责的事。
  check('上传者能看到自己刚传的待审包', listAsUploader.plugins.some((x) => x.id === pl1), `可见 ${listAsUploader.plugins.length} 条`);
  check('待审包上传者本人能下载',
    (await j(`${CP}/api/plugins/${pl1}/file`, { headers: { authorization: `Bearer ${deviceToken}` } })).status === 200);

  // 另一个没有审批权的人看不到别人的待审包（用只读那位）
  const outsider = await j(`${CP}/api/plugins`, { headers: { authorization: `Bearer ${viewerTok}` } });
  check('别人（无审批权）看不到我的待审包，但会被告知有几条被藏起来',
    !outsider.body.plugins.some((x) => x.id === pl1) && outsider.body.hidden >= 1, `hidden=${outsider.body.hidden}`);
  check('别人也取不到那条待审包（403）',
    (await j(`${CP}/api/plugins/${pl1}/file`, { headers: { authorization: `Bearer ${viewerTok}` } })).status === 403);

  // 用**运维**身份的令牌来验「无审批权」（它确实没有 plugins:approve）
  const noPerm = await j(`${CP}/api/plugins/${pl1}/review`, { method: 'POST', headers: { authorization: `Bearer ${viewerTok}`, 'content-type': 'application/json' }, body: JSON.stringify({ approve: true }) });
  check('没有 plugins:approve 的人审批被拒（403）', noPerm.status === 403 && /审批插件/.test(noPerm.body.error ?? ''),
    `HTTP ${noPerm.status} ${String(noPerm.body.error).slice(0, 40)}`);

  // 给测试成员加上审批权限（管理员分组自带，也可以单独给别的分组）
  await admin('/api/admin/roles', { method: 'POST', body: JSON.stringify({ name: 'e2e-审批组', perms: ['view', 'plugins:approve'] }) });
  const approverRole = ((await admin('/api/admin/roles')).body.roles).find((r) => r.name === 'e2e-审批组');
  await admin(`/api/admin/employees/${emp.id}/role`, { method: 'PATCH', body: JSON.stringify({ roleId: approverRole.id }) });
  const approved = await j(`${CP}/api/plugins/${pl1}/review`, { method: 'POST', headers: { authorization: `Bearer ${deviceToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ approve: true, note: '看过了' }) });
  check('拿到 plugins:approve 后审批通过', approved.status === 200 && approved.body.plugin?.status === 'approved');
  const nowVisible = await j(`${CP}/api/plugins`, { headers: { authorization: `Bearer ${viewerTok}` } });
  check('通过之后全团队都看得见、也下得下来',
    nowVisible.body.plugins.some((x) => x.id === pl1)
    && (await j(`${CP}/api/plugins/${pl1}/file`, { headers: { authorization: `Bearer ${viewerTok}` } })).status === 200);

  // 驳回与理由
  const up2 = await uploadAs(deviceToken, makePkg('plugin payload two', 'e2e-plugin-b'));
  const rejected = await j(`${CP}/api/plugins/${up2.body.plugin.id}/review`, { method: 'POST', headers: { authorization: `Bearer ${deviceToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ approve: false, note: '来路不明' }) });
  check('驳回带理由，状态变 rejected', rejected.body.plugin?.status === 'rejected' && rejected.body.plugin.reviewNote === '来路不明');

  // 同内容再传一次：内容寻址，不重复落盘
  const dup = await uploadAs(deviceToken, makePkg('plugin payload one', 'e2e-plugin-a-again'));
  check('同样的内容再传一次仍能入库（内容寻址，文件不重复存）',
    dup.status === 201 && dup.body.plugin.sha256 === up1.body.plugin.sha256);

  // 0xC0 / 0xC1 是非法 UTF-8 字节；解码后相同的两个包仍须按原始字节分别寻址。
  // 旧哈希会让它们共用路径，existsSync 留下先传的包，导致后传那条下载到错误内容。
  const collideA = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0xc0, 0x41, 0x42, 0x43]);
  const collideB = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0xc1, 0x41, 0x42, 0x43]);
  const upA = await uploadAs(deviceToken, { name: 'e2e-collide-a', filename: 'e2e-collide-a.tgz', data: collideA.toString('base64') });
  const upB = await uploadAs(deviceToken, { name: 'e2e-collide-b', filename: 'e2e-collide-b.tgz', data: collideB.toString('base64') });
  check('上传成功且响应里的 sha256 是包内容的真实哈希',
    upA.status === 201 && upB.status === 201
    && upA.body.plugin?.sha256 === createHash('sha256').update(collideA).digest('hex')
    && upB.body.plugin?.sha256 === createHash('sha256').update(collideB).digest('hex'),
    String(upA.body.plugin?.sha256).slice(0, 12));
  check('只差一个字节的两个包摘要不同（不同内容不能被塌成同一个哈希）',
    upA.body.plugin?.sha256 && upB.body.plugin?.sha256 && upA.body.plugin.sha256 !== upB.body.plugin.sha256,
    `${String(upA.body.plugin?.sha256).slice(0, 12)} vs ${String(upB.body.plugin?.sha256).slice(0, 12)}`);
  const fetchPkg = async (id) => {
    const response = await fetch(`${CP}/api/plugins/${id}/file`, { headers: { authorization: `Bearer ${deviceToken}` } });
    if (response.status !== 200) throw new Error(`Plugin Release ${id}: HTTP ${response.status}`);
    return Buffer.from(await response.arrayBuffer());
  };
  const gotA = await fetchPkg(upA.body.plugin.id);
  const gotB = await fetchPkg(upB.body.plugin.id);
  check('两个包各自下载回来都是自己那份字节',
    gotA.equals(collideA) && gotB.equals(collideB),
    `A=${gotA.toString('hex')} B=${gotB.toString('hex')}`);

  console.log('\n⑲ 插件库的边界');
  const notArchive = await uploadAs(deviceToken, { name: 'fake', filename: 'fake.tgz', data: Buffer.from('no').toString('base64') });
  check('不是 gzip/zip 的包被拒（魔数）', notArchive.status === 400 && /魔数|gzip/.test(notArchive.body.error ?? ''), String(notArchive.body.error).slice(0, 40));
  const badExt = await uploadAs(deviceToken, { name: 'x', filename: 'x.tar', data: gz('x').toString('base64') });
  check('扩展名不在白名单被拒', badExt.status === 400 && /tgz|zip/.test(badExt.body.error ?? ''));
  const noName = await uploadAs(deviceToken, { filename: 'x.tgz', data: gz('x').toString('base64') });
  check('不给名字被拒', noName.status === 400);
  const empty = await uploadAs(deviceToken, { name: 'x', filename: 'x.tgz', data: '' });
  check('空包被拒', empty.status === 400);
  const anon = await j(`${CP}/api/plugins`, {});
  check('没入网的机器读插件库被拒（401）', anon.status === 401);
  check('管理员分组默认带 plugins:approve（新加的权限点会自动补上）',
    ((await admin('/api/admin/roles')).body.roles.find((r) => r.is_admin).perms).includes('plugins:approve'));
} catch (e) {
  console.error('\n执行中断:', e.message);
  fail++;
} finally {
  gwProc.kill('SIGTERM');
  cpProc.kill('SIGTERM');
  await mockUpstream.close();
  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  process.exitCode = fail === 0 ? 0 : 1;
}
