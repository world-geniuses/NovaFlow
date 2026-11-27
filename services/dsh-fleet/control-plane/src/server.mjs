// dsh-fleet 控制面：员工开通 / 策略下发 / 用量对账。
//
// 职责边界（重要）：
//   - 凭证下发：用「成员身份」在网关里建子 token，把 key 一次性交给那台 dsh 的插件。
//     控制面自身不存 key，也不存员工密码（密码由 CP_SECRET 派生，可随时重算）。
//   - 权威计量：网关的 /api/log/ 与 /api/data/users；那台 dsh 的上报只作旁证，用于对账。
//
// 启动：CP_ADMIN_TOKEN=... CP_SECRET=... GATEWAY_ADMIN_TOKEN=... node control-plane/src/server.mjs
import http from 'node:http';
import { createHmac, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import { GatewayClient, isTokenNotFound } from './gateway-client.mjs';
import { AccountClient, CompositeClient } from './account-client.mjs';
import { JoinKeyLifecycle } from './join-key-lifecycle.mjs';
import { DeviceEnrollment } from './device-enrollment.mjs';
import { PluginReleases, PLUGIN_MAX_BYTES } from './plugin-releases.mjs';
import { createAdminConsole } from './admin-console.mjs';
import { updateRequest } from './update-client.mjs';
import { GATEWAY_PROTOCOL_VERSION } from './protocol.mjs';
import { Store, policyConfig, configVersion, PERMISSIONS, ALL_PERMISSIONS } from './store.mjs';
import { encodeJoinKey, decodeJoinKey } from './join-key.mjs';

const withoutTrailingSlashes = (value) => String(value).replace(/\/+$/, '');
const internalGatewayBase = withoutTrailingSlashes(process.env.GATEWAY_BASE?.trim() || 'http://127.0.0.1:3420');
const publicGatewayBase = withoutTrailingSlashes(process.env.GATEWAY_PUBLIC_BASE?.trim() || internalGatewayBase);
const configuredControlPlaneBase = (process.env.CP_PUBLIC_BASE ?? '').trim();
const accountBase = (process.env.NOVAFLOW_ACCOUNT_BASE ?? '').trim();
const accountInternalToken = (process.env.NOVAFLOW_INTERNAL_TOKEN ?? '').trim();

const cfg = {
  port: Number(process.env.CP_PORT ?? 3400),
  host: process.env.CP_HOST ?? '127.0.0.1',
  adminToken: process.env.CP_ADMIN_TOKEN ?? '',
  secret: process.env.CP_SECRET ?? '',
  dbPath: process.env.CP_DB ?? path.join(process.cwd(), 'control-plane/data/control-plane.db'),
  gateway: {
    baseUrl: internalGatewayBase,
    publicBaseUrl: publicGatewayBase,
    adminToken: process.env.GATEWAY_ADMIN_TOKEN ?? '',
    quotaPerUnit: Number(process.env.GATEWAY_QUOTA_PER_UNIT ?? 500000),
  },
  account: accountBase && accountInternalToken ? {
    baseUrl: accountBase,
    internalToken: accountInternalToken,
    pointsPerUsd: Number(process.env.NOVAFLOW_POINTS_PER_USD ?? 700),
  } : null,
};
if (!cfg.adminToken) throw new Error('缺 CP_ADMIN_TOKEN（控制面管理令牌）');
if (!cfg.secret) throw new Error('缺 CP_SECRET（用于派生员工在网关里的密码）');
if (!cfg.gateway.adminToken) throw new Error('缺 GATEWAY_ADMIN_TOKEN（自研网关的管理令牌）');

const store = new Store(cfg.dbPath);

/**
 * 首次部署：如果一把「管理员分组」的密钥都没有，就签发一把并打印出来。
 * 这是管理员进门的唯一凭据 —— 没有它谁也开不了管理面（root 令牌只给脚本/运维用）。
 * 打印到启动日志是照抄 dsh 自己的做法（`dsh web: http://…?token=…`）。
 */
/**
 * 保底一个**专属的初始管理员**：成员就叫 `admin`，挂在「管理员」分组，并且一定有他那串网关密钥。
 *
 * 为什么不"从现有成员里挑一个当管理员"：那样会把某个普通同事静默地变成管理员，
 * 既说不清是谁、也不符合"每个成员一串密钥、身份由管理员断言"的模型。
 * 初始管理员是一个明确存在的成员，密钥打印在启动日志里 —— 管理员凭它进门，之后按人授权。
 */
async function ensureBootstrapAdminKey() {
  if (process.env.CP_BOOTSTRAP_ADMIN === 'false') return null;
  const adminRole = store.adminRoleId();
  if (!adminRole) return null;
  let owner = store.getEmployeeByUsername('admin');
  let createdMember = false;
  if (!owner) {
    owner = store.insertEmployee({
      name: 'admin', username: 'admin', policyId: store.listPolicies()[0]?.id ?? 1,
      quotaGrantedUsd: 0, roleId: adminRole,
    });
    // 网关上也要有账号，否则他入网时发不出子令牌
    const gatewayUserId = await ensureGatewayUser(owner);
    setMemberAccountId(owner.id, gatewayUserId);
    // 新企业自行配置渠道、价格和额度；默认不赠送测试额度。
    const initialUsd = Number(process.env.CP_ADMIN_INITIAL_USD ?? 0) || 0;
    if (initialUsd > 0) {
      await api.addQuota(gatewayUserId, initialUsd);
      store.addGrantedQuota(owner.id, grantedUnits(initialUsd));
    }
    owner = store.getEmployee(owner.id);
    createdMember = true;
  } else {
    if (owner.role_id !== adminRole) {
      store.setEmployeeRole(owner.id, adminRole);
      owner = store.getEmployee(owner.id);
    }
    // 补历史账：早先建出来的成员可能在网关上还没有账号，那样他的密钥换不出子令牌（用不了）
    if (!owner.gateway_user_id || (accountApi && !owner.novaflow_user_id)) {
      const gatewayUserId = await ensureGatewayUser(owner);
      setMemberAccountId(owner.id, gatewayUserId);
      owner = store.getEmployee(owner.id);
    }
  }
  const mine = store.listJoinKeys().find((k) => k.employee_id === owner.id);
  if (mine) return { key: null, owner, createdMember, existed: true };
  const issued = await joinKeys.issue({ kind: 'root', label: 'bootstrap' }, { employeeId: owner.id, label: '初始管理员密钥' });
  if (!issued.ok) throw new Error(issued.error);
  const key = issued.key;
  return { key, owner, createdMember };
}
const gatewayApi = new GatewayClient(cfg.gateway);
const accountApi = cfg.account ? new AccountClient(cfg.account) : null;
const api = accountApi ? new CompositeClient(accountApi, gatewayApi) : gatewayApi;
const joinKeys = new JoinKeyLifecycle(store, api);
const deviceEnrollment = new DeviceEnrollment(store, api, joinKeys);
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), '[cp]', ...a);
log(`account=${accountApi ? cfg.account.baseUrl : 'gateway-local'}`);

function setMemberAccountId(employeeId, userId) {
  store.db.prepare('UPDATE employees SET gateway_user_id = ?, novaflow_user_id = ? WHERE id = ?')
    .run(userId, accountApi ? userId : null, employeeId);
}

const accountPointsPerUsd = cfg.account?.pointsPerUsd ?? 700;
const grantedUnits = (usd) => (accountApi ? Math.round(Number(usd) * accountPointsPerUsd) : Number(usd));
const memberAccountId = (employee) => (accountApi
  ? (employee.novaflow_user_id ?? employee.gateway_user_id)
  : employee.gateway_user_id);

const equal = (a, b) => {
  const ba = Buffer.from(String(a)); const bb = Buffer.from(String(b));
  return ba.length === bb.length && timingSafeEqual(ba, bb);
};

/**
 * 各台 dsh 该用哪个地址找控制面 —— 这个地址会被**编进入网密钥**，员工机器按它来入网。
 * 显式配 `CP_PUBLIC_BASE` 优先（内网部署时通常要填一个大家都能访问到的地址）；
 * 没配就按管理员这次请求的 Host 推（本机实验环境就是 127.0.0.1:3400）。
 */
function publicBase(req) {
  if (configuredControlPlaneBase) return withoutTrailingSlashes(configuredControlPlaneBase);
  const proto = String(req.headers['x-forwarded-proto'] ?? '').split(',')[0].trim() || 'http';
  return `${proto}://${req.headers.host ?? `${cfg.host}:${cfg.port}`}`;
}

// ── 管理面鉴权：按「你是谁」授权 ────────────────────────────────
//
// root（CP_ADMIN_TOKEN）：给脚本和运维用，没有身份、全权；但「至少留一个管理员」这类**全局**守卫照样生效。
// 设备令牌（入网时拿到的那枚）：插件转发的就是它 —— 控制面解析成成员 → 拿他所在分组的权限。
// 这样管理动作才有 actor 身份，也才能实现「管理员不能给自己降级」；员工被改分组后，
// 同一台 dsh 下一轮就带着新权限走，不需要重新入网。
function adminActor(req) {
  const token = bearer(req);
  if (!token) return adminConsole.actor(req);
  if (cfg.adminToken && equal(token, cfg.adminToken)) {
    return { kind: 'root', label: 'root', perms: null };   // null = 全权
  }
  const device = store.deviceByToken(token);
  if (!device || device.revoked_at) return null;
  const employee = store.getEmployee(device.employee_id);
  if (!employee || employee.status !== 'active') return null;
  const { role, permissions } = store.permissionsOf(employee.id);
  return { kind: 'employee', label: employee.username, employee, role, perms: permissions };
}

const adminConsole = createAdminConsole({ store, publicBase, gateway: api });

/** 只认白名单里的权限点：写错一个不认识的就拒，免得手滑多给了权限 */
function normalizePerms(input) {
  const arr = Array.isArray(input) ? input : [];
  const bad = arr.filter((x) => !ALL_PERMISSIONS.includes(x));
  if (bad.length) throw new Error(`未知权限点：${bad.join(', ')}`);
  return [...new Set(arr)];
}

function actorHas(actor, permission) {
  if (!actor) return false;
  if (actor.perms === null) return true;                   // root
  return actor.perms.includes(permission);
}

/**
 * 两条守卫（服务端拦，不靠界面兜）：
 *  ① 至少留一个管理员 —— 把最后一个管理员改走 / 删掉他的密钥，都不行；
 *  ② 不能动自己 —— 管理员给自己降级等于把全队锁在门外，让他找另一个管理员改。
 */
function roleChangeGuard(actor, employee, nextRole) {
  if (actor.kind === 'employee' && actor.employee.id === employee.id) {
    return '不能改自己的权限组（找另一个管理员帮你改）';
  }
  const wasAdmin = Boolean(store.permissionsOf(employee.id).role?.is_admin);
  const willBeAdmin = Boolean(nextRole?.is_admin);
  if (wasAdmin && !willBeAdmin && store.adminCount(employee.id) === 0) {
    return `至少要留一个管理员：${employee.username} 是最后一个`;
  }
  return null;
}

/**
 * 管理路由 → 需要的权限点。**认不出来的一律按最敏感的 keys:write** —— 新加路由忘了登记时是拒绝，而不是放行。
 * 读用 view / audit:read；写按资源分：价格 / 渠道 / 成员 / 权限组。
 */
function permissionForAdminRoute(method, p) {
  const read = method === 'GET';
  if (/^\/api\/admin\/employees\/\d+\/(password|role)$/.test(p)) return 'keys:write';
  if (p.startsWith('/api/admin/update')) return read ? 'view' : 'system:update';
  if (p.startsWith('/api/admin/audit')) return 'audit:read';
  // 读分组定义属于「看板」权限（成员页要拿它渲染「权限组」下拉、要算管理员人数）；
  // 只有**改**分组才要 keys:write —— 读被 keys:write 挡住的话，运维看到的分组清单是空的，
  // 计数会错报成「管理员 0 人」。
  if (p.startsWith('/api/admin/roles')) return read ? 'view' : 'keys:write';
  if (p.startsWith('/api/admin/join/keys')) return 'keys:write';
  if (p === '/api/admin/join') return read ? 'view' : 'keys:write';
  if (p.startsWith('/api/admin/policies')) return read ? 'view' : 'members:write';
  if (p.startsWith('/api/admin/employees')) return read ? 'view' : 'members:write';
  if (p.startsWith('/api/admin/reconcile')) return 'members:write';
  if (p.startsWith('/api/admin/models') || p.startsWith('/api/admin/pricing')) return read ? 'view' : 'pricing:write';
  if (p.startsWith('/api/admin/channels')) return read ? 'view' : 'channels:write';
  if (p.startsWith('/api/admin/usage') || p.startsWith('/api/admin/quota')
    || p.startsWith('/api/admin/upstream') || p.startsWith('/api/admin/reports')) return 'view';
  return 'keys:write';
}

const pluginReleases = new PluginReleases(store, {
  directory: path.join(path.dirname(cfg.dbPath), 'plugins'), warn: (message) => log(message),
});

/** 新建成员的初始网关密码；成员改密后以 Gateway 保存的哈希为准。 */
function employeePassword(username) {
  const raw = createHmac('sha256', cfg.secret).update(`emp:${username}`).digest('hex').slice(0, 14);
  return `Df!${raw}`;
}

// ── 展示币种 ──────────────────────────────────────────────────

const CURRENCY_TTL_MS = 60_000;
let currencyCache = { at: 0, value: null };

/** 展示币种跟着网关的系统设置走；网关读不到时沿用上次口径 */
async function currency() {
  if (currencyCache.value && Date.now() - currencyCache.at < CURRENCY_TTL_MS) return currencyCache.value;
  try {
    currencyCache = { at: Date.now(), value: await api.currency() };
  } catch (e) {
    if (currencyCache.value) currencyCache.at = Date.now();
    else currencyCache = { at: Date.now(), value: { code: 'USD', symbol: '$', rate: 1, quotaPerUnit: cfg.gateway.quotaPerUnit } };
    log('读网关币种设置失败，沿用上一口径:', String(e?.message ?? e));
  }
  return currencyCache.value;
}

// ── 上游余额 ──────────────────────────────────────────────────

const BALANCE_TTL_MS = 10 * 60_000;
let balanceCache = { at: 0, value: null };
const publicChannel = ({ api_key, ...channel }) => channel;

/**
 * 渠道列表（全量，含已停用）。
 * 看板只关心启用中的，但**管理界面必须看得到停用的**，否则没法再启用它们 ——
 * 所以这里一次算全量并缓存，看板侧自己过滤。
 */
async function channelRows() {
  if (balanceCache.value && Date.now() - balanceCache.at < BALANCE_TTL_MS) return balanceCache.value;
  const rows = [];
  for (const c of await api.listChannels()) {
    const base = {
      id: c.id, name: c.name, type: c.type, models: c.models, baseURL: c.base_url,
      status: c.status, priority: c.priority, weight: c.weight, group: c.group_name,
    };
    if (c.status !== 1) { rows.push({ ...base, balance: null }); continue; }   // 停用的不查上游
    try {
      const info = await api.channelBalance(c.id);
      // 自研网关会把**上游自己的币种**带回来（不替上游换算），看板照它显示
      rows.push({ ...base, balance: info.balance, currency: info.currency, available: info.available });
    } catch (e) {
      rows.push({ ...base, balance: null, error: String(e?.body?.error?.message || e?.message || e).slice(0, 160) });
    }
  }
  if (rows.length) balanceCache = { at: Date.now(), value: rows };
  return rows;
}

/** 看板用的那份：只保留启用中的渠道 */
const upstreamBalances = async () => (await channelRows()).filter((c) => c.status === 1);

// ── 网关侧开通 ────────────────────────────────────────────────

/** 确保员工在网关里存在；返回网关侧的 user id */
async function ensureGatewayUser(employee) {
  if (accountApi && employee.novaflow_user_id) return employee.novaflow_user_id;
  const username = employee.username;
  const hit = await api.findUserByUsername(username);
  if (hit) return hit.id;
  await api.createUser({ username, password: employeePassword(username), displayName: employee.name });
  const created = await api.findUserByUsername(username);
  if (!created?.id) throw new Error(`网关里建号后未能查到用户 ${username}`);
  return created.id;
}

/**
 * 给某台设备下发子 token：复用本 Member 仍在使用的同名 token，否则新建 → 取明文 key。
 * 自研网关不需要「以员工身份登录」，key 只返回给调用方，不落库。
 */
async function provisionToken(employee, device) {
  const policy = store.getPolicy(employee.policy_id);
  const { modelLimitsEnabled, allowedModels } = policyConfig(policy);
  const tokenName = device.device_uid ? `dsh-fleet:${employee.username}:device:${device.id}`
    : `dsh-fleet:${employee.username}${device.label ? ':' + device.label : ''}`;
  const accountUserId = await ensureGatewayUser(employee);
  if (accountUserId !== employee.gateway_user_id || (accountApi && employee.novaflow_user_id !== accountUserId)) {
    setMemberAccountId(employee.id, accountUserId);
    employee = store.getEmployee(employee.id);
  }

  let token = (await api.listTokens(accountUserId)).find((t) => t.name === tokenName) ?? null;
  // 只复用「本 Member 还有未吊销 Device 在引用」的那一枚。建 token 请求超时后迟到的响应会留下
  // 没人认领的同名 token，复用它等于把上一代的凭据当成新凭据发出去（恢复/重建后必须换新凭据）。
  if (token && !store.listDevices(employee.id).some((d) => d.gateway_token_id === token.id && !d.revoked_at)) {
    try { await api.deleteToken(token.id); }
    catch (error) { if (!isTokenNotFound(error)) throw error; }
    token = null;
  }
  if (!token) {
    token = await api.createToken({
      userId: accountUserId,
      name: tokenName,
      modelLimits: modelLimitsEnabled ? allowedModels : [],
      modelLimitsEnabled,
      // 令牌级额度不设闸门（它是软的、准入也不看它）：唯一闸门是账号额度，见 admission.assertQuota
      remainQuota: 0,
      unlimitedQuota: true,
    });
    if (!token?.id) throw new Error('建令牌后未能拿到 id');
  }
  store.setDeviceToken(device.id, { gatewayTokenId: token.id, gatewayTokenName: token.name });
  const key = await api.getTokenKey(token.id);
  return { key, tokenId: token.id, tokenName: token.name };
}

// ── NovaFlow 账号入网：账号决定成员身份，控制面只校验团队归属 ──────────────

const accountUsername = (value) => String(value ?? '').trim().toLowerCase()
  .replace(/[^a-z0-9_-]/g, '').slice(0, 48) || 'member';

/** Bind this control plane to one NovaFlow team and verify the account belongs to it. */
function accountTeamFor(account) {
  const team = account?.team ?? null;
  if (!team?.id) return { ok: false, status: 403, error: 'NovaFlow 账号还没有加入团队' };
  if (team.status !== 'active') return { ok: false, status: 403, error: '团队已到期或冻结，请先续费' };
  const configured = Number(process.env.NOVAFLOW_TEAM_ID ?? 0) || null;
  if (configured !== null && Number(team.id) !== configured) {
    return { ok: false, status: 403, error: '这个账号不属于当前团队' };
  }
  if (configured === null) {
    const bound = Number(store.getSetting('novaflow_team_id', '0')) || null;
    if (bound === null) store.setSetting('novaflow_team_id', String(team.id));
    else if (bound !== Number(team.id)) return { ok: false, status: 403, error: '这个账号不属于当前团队' };
  }
  return { ok: true, team };
}

/** Find or create the local Member that represents one NovaFlow account. */
function employeeForAccount(account, team) {
  const userId = Number(account.user_id);
  const existing = store.getEmployeeByNovaFlowId(userId);
  if (existing) return existing;
  const base = accountUsername(account.username);
  let username = base;
  const named = store.getEmployeeByUsername(username);
  if (named) {
    if (named.novaflow_user_id == null || Number(named.novaflow_user_id) === userId) {
      return store.bindEmployeeNovaFlow(named.id, userId, account.email);
    }
    let suffix = 1;
    do { username = `${base}-${userId}${suffix === 1 ? '' : `-${suffix}`}`; suffix += 1; }
    while (store.getEmployeeByUsername(username));
  }
  const roleId = team.role === 'owner' ? store.adminRoleId() : store.memberRoleId();
  const created = store.insertEmployee({
    name: String(account.display_name || account.username || username).slice(0, 120),
    email: String(account.email ?? '').slice(0, 254),
    username,
    novaflowUserId: userId,
    policyId: store.listPolicies()[0]?.id ?? 1,
    roleId: roleId ?? store.memberRoleId(),
    quotaGrantedUsd: 0,
  });
  store.audit('account', 'employee.account-create', created.username, `novaflow=${userId} team=${team.id}`);
  return created;
}

// ── 用量窗口与预算 ────────────────────────────────────────────
//
// 口径对齐 dsh-usage-stats：日/月都按「本机日历」切（控制面所在机器的时区），不是 UTC。

const localDayStart = (now = new Date()) => {
  const d = new Date(now); d.setHours(0, 0, 0, 0); return Math.floor(d.getTime() / 1000);
};
const localMonthStart = (now = new Date()) => {
  const d = new Date(now); d.setDate(1); d.setHours(0, 0, 0, 0); return Math.floor(d.getTime() / 1000);
};

/**
 * 从网关按窗口取用量。
 *
 * 走网关的**聚合接口**（一条 SQL），不再翻日志分页 —— 既省事又不会算少，
 * 也因此不需要缓存：请求刚落地就能读到，对账才不会读到滞后的 0。
 */
async function usageSince(username, sinceTs) {
  const r = await api.sumQuota({ username, startTs: sinceTs });
  return {
    quota: r?.quota ?? 0,
    input: r?.input ?? 0,
    output: r?.output ?? 0,
    cacheRead: r?.cacheRead ?? 0,
    requests: r?.requests ?? 0,
  };
}

/** 权威用量（全程）—— 对账用 */
const authorityUsage = (username) => usageSince(username, undefined);


/**
 * 成员的额度快照（页面与管理端看板共用同一份口径）。
 *
 * **没有「预算」这个概念了**：闸门只有一道 —— 网关账号上的余额（额度）。所以这里给的是
 * 「已批 / 已用 / 剩余」三个数，加上本月与今日的 token 分桶（那是"花了多少"的事实，不是上限）。
 */
async function quotaSnapshot(employee) {
  const cur = await currency();
  const [all, month, day] = await Promise.all([
    usageSince(employee.username, undefined),
    usageSince(employee.username, localMonthStart()),
    usageSince(employee.username, localDayStart()),
  ]);
  const grantedQuota = Math.round((employee.quota_granted_usd ?? 0) * cur.quotaPerUnit);
  return {
    currency: cur,
    quota: {
      grantedQuota,
      usedQuota: all.quota,
      remainingQuota: grantedQuota - all.quota,
      requests: all.requests,
      exhausted: grantedQuota - all.quota <= 0,
    },
    usage: {
      month: { usedQuota: month.quota, requests: month.requests, buckets: { input: month.input, output: month.output, cacheRead: month.cacheRead } },
      day: { usedQuota: day.quota, requests: day.requests },
      basis: { dayStart: localDayStart(), monthStart: localMonthStart() },
    },
  };
}

async function agentConfigFor(employee) {
  const policy = store.getPolicy(employee.policy_id);
  const conf = policyConfig(policy);
  const snap = await quotaSnapshot(employee);
  return {
    configVersion: configVersion(employee, policy),
    currency: snap.currency,
    config: {
      proxyBaseUrl: `${cfg.gateway.publicBaseUrl}/v1`,
      modelMode: conf.modelMode,
      allowedModels: conf.allowedModels,
      modelLimitsEnabled: conf.modelLimitsEnabled,
      defaultModel: conf.allowedModels[0] ?? null,
    },
    // 一律给原始 quota；换算成金额由消费方按 currency 描述做（网关切币种时看板不用改）
    quota: snap.quota,
    usage: snap.usage,
    // 身份与权限：插件据此决定渲染哪些分支；改分组后这里跟着变，所以不必重新绑定
    auth: { employee: employee.username, ...store.permissionsOf(employee.id) },
  };
}

/** 把策略里的模型限制同步到网关上那枚 token（策略变更后调用；key 不变） */
async function reconcileDeviceToken(employee, device) {
  if (!device.gateway_token_id) return { deviceId: device.id, changed: false, reason: '该设备还没在网关建 token' };
  const policy = store.getPolicy(employee.policy_id);
  const { modelLimitsEnabled, allowedModels } = policyConfig(policy);
  const expected = modelLimitsEnabled ? allowedModels.join(',') : '';
  const token = (await api.listTokens(memberAccountId(employee))).find((t) => t.id === device.gateway_token_id);
  if (!token) return { deviceId: device.id, changed: false, reason: '网关上的令牌已不存在（下次入网会重建）' };
  const sameLimits = (token.model_limits ?? '') === expected && Boolean(token.model_limits_enabled) === modelLimitsEnabled;
  if (sameLimits) return { deviceId: device.id, changed: false, models: expected };
  await api.updateToken(token.id, {
    modelLimits: expected === '' ? [] : expected.split(','),
    modelLimitsEnabled,
    // 令牌级额度不设闸门：唯一闸门是账号额度（预算概念已移除）
    remainQuota: 0,
    unlimitedQuota: true,
  });
  store.audit('agent', 'token.reconcile', employee.username, `models=${expected || '(不限)'}`);
  return { deviceId: device.id, changed: true, models: expected };
}

// ── HTTP ────────────────────────────────────────────────────

const json = (res, status, body) => {
  const s = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(s) });
  res.end(s);
};
const readBody = (req, limit = 1 << 20) => new Promise((resolve, reject) => {
  const chunks = []; let size = 0;
  req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error(`body too large（上限 ${Math.round(limit / 1048576)}MB）`)); req.destroy(); } chunks.push(c); });
  req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch (e) { reject(new Error('invalid json')); } });
  req.on('error', reject);
});

const bearer = (req) => (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');

function keyResult(res, result, req, encode = false) {
  const { status = 200, ...body } = result;
  if (encode && body.key && !body.pending) body.key = { ...body.key, token: encodeJoinKey({ cp: publicBase(req), key: body.key.key }) };
  return json(res, status, body);
}

function pluginResult(res, result) {
  const { status = 200, ...body } = result;
  return json(res, status, body);
}

async function gatewayReady() {
  try {
    const r = await fetch(`${cfg.gateway.baseUrl}/ready`, { signal: AbortSignal.timeout(1500) });
    return r.ok;
  } catch {
    return false;
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
  const p = url.pathname;
  const method = req.method ?? 'GET';
  try {
    if (await adminConsole.handle(req, res, url)) return;
    if (!bearer(req) && adminConsole.hasCookie(req)) {
      res.setHeader('cache-control', 'no-store');
      if (!['GET', 'HEAD', 'OPTIONS'].includes(method) && !adminConsole.writeAllowed(req)) {
        return json(res, 403, { ok: false, error: '会话校验失败，请刷新管理后台' });
      }
    }
    if (p === '/health') return json(res, 200, { ok: true, time: new Date().toISOString() });
    if (p === '/ready') {
      const database = store.readable() ? 'ok' : 'down';
      const gateway = await gatewayReady() ? 'ok' : 'down';
      const ok = database === 'ok' && gateway === 'ok';
      return json(res, ok ? 200 : 503, { ok, checks: { database, gateway } });
    }

    // ── 管理端 ──
    if (p.startsWith('/api/admin/')) {
      // 两种凭据：
      //   ① root —— CP_ADMIN_TOKEN，给脚本/运维用，**没有身份**、全权（但「至少一个管理员」这类全局守卫照样生效）
      //   ② 设备令牌 —— 插件转发的就是它自己那枚（入网时拿到的），控制面据此解析出「你是谁」，
      //      再按你所在分组的权限放行。管理员/运维的身份因此是**可寻址的**，才谈得上「不能给自己降级」。
      const actor = adminActor(req);
      if (!actor) return json(res, 401, { ok: false, error: '管理凭据无效（root 令牌或已入网的设备令牌）' });
      const need = permissionForAdminRoute(method, p);
      if (!actorHas(actor, need)) {
        store.audit(actor.label, 'deny', need, `${method} ${p}`);
        return json(res, 403, { ok: false, error: `没有「${need}」权限（当前身份：${actor.label}）` });
      }
      const actorName = actor.label;
      if ((p === '/api/admin/update' && ['GET', 'POST'].includes(method)) || (p === '/api/admin/update/check' && method === 'POST')) {
        const action = method === 'GET' ? 'status' : p.endsWith('/check') ? 'check' : 'update';
        const body = method === 'POST' ? await readBody(req, 1024) : undefined;
        if (action !== 'status' && !process.env.CP_UPDATE_SOCKET) return json(res, 503, { ok: false, error: '此服务器未启用更新服务' });
        const result = await updateRequest(process.env.CP_UPDATE_SOCKET, cfg.adminToken, action, body);
        if (method === 'POST' && result.body.ok) store.audit(actorName, `system.${action}`, body?.revision || '', '网关更新服务');
        return json(res, result.status, result.body);
      }

      if (p === '/api/admin/policies' && method === 'GET') return json(res, 200, { ok: true, policies: store.listPolicies() });
      if (p === '/api/admin/policies' && method === 'POST') {
        const b = await readBody(req);
        if (!['locked', 'allowlist', 'free'].includes(b.modelMode)) return json(res, 400, { ok: false, error: 'modelMode 必须是 locked|allowlist|free' });
        if (b.modelMode !== 'free' && !(b.allowedModels ?? []).length) return json(res, 400, { ok: false, error: 'locked/allowlist 需要 allowedModels' });
        const policy = store.createPolicy({ name: b.name, modelMode: b.modelMode, allowedModels: b.allowedModels, note: b.note });
        store.audit(actorName, 'policy.create', policy.name, JSON.stringify(b));
        return json(res, 200, { ok: true, policy });
      }

      // 模型目录会变（换渠道、退役别名）→ 策略必须可改，否则员工会一直卡在过期的白名单上
      const mPol = /^\/api\/admin\/policies\/(\d+)$/.exec(p);
      if (mPol && method === 'PATCH') {
        const b = await readBody(req);
        const current = store.getPolicy(Number(mPol[1]));
        if (!current) return json(res, 404, { ok: false, error: '策略不存在' });
        const modelMode = b.modelMode ?? current.model_mode;
        const allowedModels = b.allowedModels ?? JSON.parse(current.allowed_models || '[]');
        if (!['locked', 'allowlist', 'free'].includes(modelMode)) return json(res, 400, { ok: false, error: 'modelMode 必须是 locked|allowlist|free' });
        if (modelMode !== 'free' && !allowedModels.length) return json(res, 400, { ok: false, error: 'locked/allowlist 需要 allowedModels' });
        const policy = store.updatePolicy(current.id, { modelMode, allowedModels, note: b.note ?? current.note });
        store.audit(actorName, 'policy.update', policy.name, JSON.stringify({ modelMode, allowedModels }));
        return json(res, 200, { ok: true, policy });
      }

      if (p === '/api/admin/employees' && method === 'GET') {
        const list = store.listEmployees().map((e) => ({ ...e, deviceCount: store.listDevices(e.id).length, configVersion: configVersion(e, store.getPolicy(e.policy_id)) }));
        return json(res, 200, { ok: true, currency: await currency().catch(() => null), employees: list });
      }

      if (p === '/api/admin/employees' && method === 'POST') {
        const b = await readBody(req);
        const username = String(b.username ?? b.name ?? '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '');
        if (!username) return json(res, 400, { ok: false, error: '需要 name 或 username（会被规范成 [a-z0-9_-]）' });
        if (store.getEmployeeByUsername(username)) return json(res, 409, { ok: false, error: `员工已存在: ${username}` });
        const policyId = b.policyId ?? store.listPolicies()[0].id;
        const roleId = b.roleId !== undefined ? Number(b.roleId) : store.memberRoleId();
        if (!store.getRole(roleId)) return json(res, 400, { ok: false, error: '分组不存在' });
        if (roleId !== store.memberRoleId() && !actorHas(actor, 'keys:write')) return json(res, 403, { ok: false, error: '指定权限组需要 keys:write 权限' });
        let employee = store.insertEmployee({ name: b.name ?? username, email: b.email, username, policyId, roleId, quotaGrantedUsd: 0 });
        const gatewayUserId = await ensureGatewayUser(employee);
        setMemberAccountId(employee.id, gatewayUserId);
        const quotaUsd = Number(b.quotaUsd ?? 0);
        if (quotaUsd > 0) {
          await api.addQuota(gatewayUserId, quotaUsd);
          store.addGrantedQuota(employee.id, grantedUnits(quotaUsd));
        }
        employee = store.getEmployee(employee.id);
        store.audit(actorName, 'employee.create', username, JSON.stringify({ gatewayUserId, policyId, quotaUsd }));
        return json(res, 200, {
          ok: true, employee,
          gatewayPassword: employeePassword(username),   // 一次性给出（网关侧改密后可重算）
        });
      }

      const mEmp = /^\/api\/admin\/employees\/(\d+)(\/[a-z]+)?$/.exec(p);
      if (mEmp) {
        const employee = store.getEmployee(Number(mEmp[1]));
        if (!employee) return json(res, 404, { ok: false, error: '员工不存在' });
        const sub = mEmp[2] ?? '';

        if (sub === '/password' && method === 'POST') {
          const b = await readBody(req);
          if (typeof b.password !== 'string' || b.password.length < 12 || b.password.length > 128) {
            return json(res, 400, { ok: false, error: '密码需为 12–128 个字符' });
          }
          const gatewayUserId = await ensureGatewayUser(employee);
          await api.setUserPassword(gatewayUserId, b.password);
          setMemberAccountId(employee.id, gatewayUserId);
          adminConsole.invalidate(employee.id);
          store.audit(actorName, 'employee.password', employee.username, '重置登录密码');
          return json(res, 200, { ok: true, relogin: actor.kind === 'employee' && actor.employee.id === employee.id });
        }

        if (sub === '' && method === 'GET') {
          const devices = store.listDevices(employee.id).map(({ id, label, profile, created_at, last_seen, revoked_at, gateway_token_id }) => ({ id, label, profile, created_at, last_seen, revoked_at, gateway_token_id }));
          return json(res, 200, { ok: true, employee, devices, configVersion: configVersion(employee, store.getPolicy(employee.policy_id)) });
        }
        if (sub === '/role' && method === 'PATCH') {
          const b = await readBody(req);
          const role = store.getRole(Number(b.roleId));
          if (!role) return json(res, 400, { ok: false, error: '分组不存在' });
          const guard = roleChangeGuard(actor, employee, role);
          if (guard) return json(res, 400, { ok: false, error: guard });
          const updated = store.setEmployeeRole(employee.id, role.id);
          store.audit(actorName, 'employee.role', employee.username, `→ ${role.name}`);
          return json(res, 200, { ok: true, employee: updated, role: { id: role.id, name: role.name, is_admin: role.is_admin } });
        }
        if (sub === '/policy' && method === 'PATCH') {
          const b = await readBody(req);
          if (!store.getPolicy(b.policyId)) return json(res, 400, { ok: false, error: 'policyId 无效' });
          store.setEmployeePolicy(employee.id, b.policyId);
          store.audit(actorName, 'employee.policy', employee.username, `policyId=${b.policyId}`);
          const updated = store.getEmployee(employee.id);
          return json(res, 200, { ok: true, employee: updated, configVersion: configVersion(updated, store.getPolicy(updated.policy_id)) });
        }
        if (sub === '/quota' && method === 'POST') {
          const b = await readBody(req);
          const usd = Number(b.usd ?? 0);
          if (!(usd > 0)) return json(res, 400, { ok: false, error: 'usd 必须为正数' });
          await api.addQuota(memberAccountId(employee), usd);
          store.addGrantedQuota(employee.id, grantedUnits(usd));
          store.audit(actorName, 'employee.quota', employee.username, `+${usd}（网关记账单位）`);
          return json(res, 200, { ok: true, employee: store.getEmployee(employee.id) });
        }
      }

      // 主动把策略推到网关侧 token（不必等插件下一轮轮询，也不受员工机器是否开机影响）
      if (p === '/api/admin/reconcile' && method === 'POST') {
        const results = [];
        for (const employee of store.listEmployees()) {
          for (const device of store.listDevices(employee.id)) {
            try {
              const r = await reconcileDeviceToken(employee, device);
              results.push({ employee: employee.username, ...r });
            } catch (e) {
              results.push({ employee: employee.username, deviceId: device.id, changed: false, error: String(e?.message ?? e) });
            }
          }
        }
        store.audit(actorName, 'token.reconcile-all', '', JSON.stringify(results).slice(0, 500));
        return json(res, 200, { ok: true, results });
      }

      // 额度 + 用量（口径与页面上那张卡完全一致：都是同一个 quotaSnapshot）。
      // 没有「预算」：闸门只有额度这一道，所以给的就是 已批/已用/剩余 + token 分桶。
      if (p === '/api/admin/quota' && method === 'GET') {
        const cur = await currency();
        const employees = [];
        const totals = {
          quota: { grantedQuota: 0, usedQuota: 0, remainingQuota: 0, requests: 0 },
          usage: { month: { usedQuota: 0, requests: 0 }, day: { usedQuota: 0, requests: 0 }, buckets: { input: 0, output: 0, cacheRead: 0 } },
        };
        for (const e of store.listEmployees()) {
          const snap = await quotaSnapshot(e);
          employees.push({ username: e.username, policy: e.policy_name, quota: snap.quota, usage: snap.usage });
          for (const k of ['grantedQuota', 'usedQuota', 'remainingQuota', 'requests']) totals.quota[k] += snap.quota[k];
          for (const win of ['month', 'day']) {
            totals.usage[win].usedQuota += snap.usage[win].usedQuota;
            totals.usage[win].requests += snap.usage[win].requests;
          }
          for (const k of ['input', 'output', 'cacheRead']) totals.usage.buckets[k] += snap.usage.month.buckets[k];
        }
        return json(res, 200, { ok: true, currency: cur, asOf: new Date().toISOString(), employees, totals });
      }

      // 上游账户余额（网关代查，控制面缓存 10 分钟）
      if (p === '/api/admin/upstream' && method === 'GET') {
        return json(res, 200, { ok: true, asOf: new Date().toISOString(), channels: await upstreamBalances() });
      }

      // ── 分组（权限密钥的「权限」那一半）──
      if (p === '/api/admin/roles' && method === 'GET') {
        return json(res, 200, {
          ok: true, permissions: PERMISSIONS, roles: store.listRoles(),
        });
      }
      if (p === '/api/admin/roles' && method === 'POST') {
        const b = await readBody(req);
        const name = String(b.name ?? '').trim();
        if (!name) return json(res, 400, { ok: false, error: '分组要有名字' });
        if (store.listRoles().some((r) => r.name === name)) return json(res, 409, { ok: false, error: `分组已存在：${name}` });
        let perms;
        try { perms = normalizePerms(b.perms); } catch (e) { return json(res, 400, { ok: false, error: String(e?.message ?? e) }); }
        const role = store.createRole({ name, perms, isAdmin: false });
        store.audit(actorName, 'role.create', name, JSON.stringify(perms));
        return json(res, 200, { ok: true, role });
      }
      const mRole = /^\/api\/admin\/roles\/(\d+)$/.exec(p);
      if (mRole && method === 'PATCH') {
        const b = await readBody(req);
        const cur = store.getRole(mRole[1]);
        if (!cur) return json(res, 404, { ok: false, error: '分组不存在' });
        // 内置分组锁的是**权限**：管理员分组恒等于全部权限点，其余内置分组（成员 / 只读 / 运维）
        // 同样不能改 —— 界面把内置组的权限点画成锁住的，服务端必须按同一口径拦，否则页面承诺的比服务端多。
        // 改名只禁非管理员的内置组（成员 / 只读 / 运维）：它们是按名字回退的引用，改名会打断。
        // 管理员分组改名不禁 —— 以前一刀切把改名也拒了，报的还是「权限不能改」，容易让人以为是别的问题。
        if (cur.builtin && b.perms !== undefined) {
          return json(res, 400, {
            ok: false,
            error: cur.is_admin ? '管理员分组的权限不能改（它就是全部权限）' : '内置分组的权限不能改',
          });
        }
        if (cur.builtin && !cur.is_admin && b.name !== undefined && String(b.name) !== cur.name) {
          return json(res, 400, { ok: false, error: '内置分组不能改名' });
        }
        let perms;
        try { perms = b.perms === undefined ? undefined : normalizePerms(b.perms); }
        catch (e) { return json(res, 400, { ok: false, error: String(e?.message ?? e) }); }
        const role = store.updateRole(cur.id, { name: b.name, perms });
        store.audit(actorName, 'role.update', role.name, JSON.stringify(role.perms));
        return json(res, 200, { ok: true, role });
      }
      if (mRole && method === 'DELETE') {
        const out = store.deleteRole(mRole[1]);
        if (!out.ok) return json(res, 400, { ok: false, error: out.error });
        store.audit(actorName, 'role.delete', out.role.name, '');
        return json(res, 200, { ok: true });
      }

      // ── 网关密钥：一个成员一把，入网全靠它 ──
      // 没有注册码、没有共享密钥：密钥就是「绑在网关上的那串账号密码」，但只有一串东西。
      // **密钥只是凭据**：它不携带权限组，能做什么由成员所属权限组决定（见 ADR 0004）。
      // 管理员建成员时自动签发一把；删掉它，那个成员就接不进来了（同步会被吊销）。
      if (p === '/api/admin/join/keys' && method === 'GET') {
        // 只回密钥本身：密钥上没有权限组可看，权限组清单走 GET /api/admin/roles（另一端取，读只要 view）。
        return json(res, 200, {
          ok: true,
          keys: store.listJoinKeys().map((k) => ({ ...k, token: encodeJoinKey({ cp: publicBase(req), key: k.key }) })),
        });
      }
      if (p === '/api/admin/join/keys' && method === 'POST') {
        const b = await readBody(req);
        return keyResult(res, await joinKeys.issue(actor, { employeeId: b.employeeId, label: b.label }), req, true);
      }
      const mJoinKey = /^\/api\/admin\/join\/keys\/(\d+)$/.exec(p);
      if (mJoinKey && method === 'DELETE') {
        return keyResult(res, await joinKeys.delete(actor, Number(mJoinKey[1])), req);
      }
      const mJoinKeyAct = /^\/api\/admin\/join\/keys\/(\d+)\/(deactivate|reactivate|reissue)$/.exec(p);
      if (mJoinKeyAct && method === 'POST') {
        const keyId = Number(mJoinKeyAct[1]);
        const action = mJoinKeyAct[2];
        if (action === 'reissue') {
          const key = store.getJoinKey(keyId);
          if (!key) return json(res, 404, { ok: false, error: '网关密钥不存在' });
          return keyResult(res, await joinKeys.issue(actor, { employeeId: key.employee_id, replaceKeyId: keyId }), req, true);
        }
        return keyResult(res, await joinKeys[action](actor, keyId), req);
      }

      // ── 团队管理：价格表 ──
      // 改价直接影响所有人的账单，所以**先校验再用**：写错的表达式不会报错，只会算错钱。
      //
      // 这里顺手把表达式**翻译成可读单价**（输入/缓存命中/输出 每百万 token 多少 USD）：
      // 办法是拿计价引擎自己探测（喂 1M token 看它算出多少钱），而不是我们另写一个表达式解析器 ——
      // 解析器会和引擎的口径漂移，探测不会。分时的表达式会给出两个时刻各自的档位与单价。
      if (p === '/api/admin/models' && method === 'GET') {
        const pricing = await api.pricing();
        const probeAt = async (expr, usage, at) => {
          const r = await api.pricingPreview({ expr, usage, now: at });
          return r?.ok ? { tier: r.tier, usd: r.usd } : null;
        };
        const MODELS_LIMIT = 50;
        for (const m of pricing.models.slice(0, MODELS_LIMIT)) {
          if (!m.priced) { m.rates = null; continue; }
          const now = new Date();
          const later = new Date(now.getTime() + 12 * 3600_000);   // 换个时段，用来暴露峰谷两档
          const setAt = async (at) => {
            const [input, cacheRead, output] = await Promise.all([
              probeAt(m.expr, { p: 1_000_000, cr: 0, c: 0 }, at),
              probeAt(m.expr, { p: 0, cr: 1_000_000, c: 0 }, at),
              probeAt(m.expr, { p: 0, cr: 0, c: 1_000_000 }, at),
            ]);
            return input ? { tier: input.tier, input: input.usd, cacheRead: cacheRead?.usd ?? 0, output: output?.usd ?? 0 } : null;
          };
          const [a, b] = await Promise.all([setAt(now), setAt(later)]);
          const same = a && b && a.input === b.input && a.output === b.output && a.cacheRead === b.cacheRead;
          m.rates = same ? [a] : [a, b].filter(Boolean);
        }
        return json(res, 200, { ok: true, currency: await currency(), quotaPerUnit: pricing.quota_per_unit, models: pricing.models });
      }
      /**
       * 一天 24 小时的价格曲线：**逐小时**问计价引擎「这个时刻这份用量算多少钱」。
       * 探的是引擎本身，所以分时规则（峰谷时刻、档位划分）改了，这张图自动跟着变 ——
       * 我们不去解析表达式，也就没有第二套规则可以漂移。
       * 按 **UTC 小时**切分并与规则里的 hour("UTC") 对齐；24 次探测都是网关本地调用，不花上游额度。
       */
      if (p === '/api/admin/models/curve' && method === 'GET') {
        const model = url.searchParams.get('model') ?? '';
        const pricing = await api.pricing();
        const found = pricing.models.find((m) => m.model_name === model);
        if (!found) return json(res, 404, { ok: false, error: `模型不存在：${model}` });
        if (!found.priced) return json(res, 200, { ok: false, error: `${model} 未配价` });
        const usage = {
          p: Number(url.searchParams.get('p') ?? 1_000_000),
          cr: Number(url.searchParams.get('cr') ?? 0),
          c: Number(url.searchParams.get('c') ?? 0),
        };
        const now = new Date();
        const dayStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
        const points = [];
        for (let hour = 0; hour < 24; hour++) {
          const at = new Date(dayStart + hour * 3600_000);
          const r = await api.pricingPreview({ expr: found.expr, usage, now: at });
          points.push({ hour, at: at.toISOString(), tier: r?.ok ? r.tier : null, usd: r?.ok ? r.usd ?? null : null, error: r?.ok ? null : r?.error ?? null });
        }
        return json(res, 200, {
          ok: true, currency: await currency(), model, expr: found.expr, usage,
          currentUtcHour: now.getUTCHours(), points,
        });
      }
      if (p === '/api/admin/models/preview' && method === 'POST') {
        const b = await readBody(req);
        return json(res, 200, { ok: true, preview: await api.pricingPreview({ expr: b.expr, model: b.model, usage: b.usage, now: b.now }) });
      }
      const mModel = /^\/api\/admin\/models\/(.+)$/.exec(p);
      if (mModel && method === 'PUT') {
        const b = await readBody(req);
        const model = decodeURIComponent(mModel[1]);
        const expr = String(b.expr ?? '').trim();
        if (!expr) return json(res, 400, { ok: false, error: '表达式不能为空' });
        const pre = await api.pricingPreview({ expr, usage: b.usage });
        if (!pre?.ok) return json(res, 400, { ok: false, error: `表达式无效：${pre?.error ?? '未知错误'}` });
        const opts = await api.getOptions();
        await api.setOptions({ model_pricing: { ...(opts.model_pricing ?? {}), [model]: expr } });
        store.audit(actorName, 'pricing.set', model, `参考价 quota=${pre.quota} tier=${pre.tier}`);
        return json(res, 200, { ok: true, model, expr, preview: pre });
      }

      // ── 团队管理：渠道 ──
      if (p === '/api/admin/channels' && method === 'GET') {
        // 管理界面要看到全部渠道（含停用的），所以走全量那一份
        return json(res, 200, { ok: true, channels: await channelRows() });
      }
      if (p === '/api/admin/channels' && method === 'POST') {
        const b = await readBody(req);
        if (!b.name || !b.baseURL || !b.apiKey) return json(res, 400, { ok: false, error: '渠道需要 name / baseURL / apiKey' });
        const channel = await api.createChannel({
          name: b.name, type: b.type ?? 'openai', baseURL: b.baseURL, apiKey: b.apiKey,
          models: Array.isArray(b.models) ? b.models : String(b.models ?? '').split(',').map((s) => s.trim()).filter(Boolean),
          group: b.group ?? 'default', priority: Number(b.priority) || 0, weight: Number(b.weight) || 1,
        });
        balanceCache = { at: 0, value: null };
        store.audit(actorName, 'channel.create', b.name, `models=${channel.models}`);
        return json(res, 200, { ok: true, channel: publicChannel(channel) });
      }
      const mChannel = /^\/api\/admin\/channels\/(\d+)$/.exec(p);
      if (mChannel) {
        const id = Number(mChannel[1]);
        if (method === 'PATCH') {
          const b = await readBody(req);
          const patch = {};
          for (const k of ['name', 'type', 'baseURL', 'apiKey', 'group', 'status', 'priority', 'weight']) {
            if (b[k] !== undefined) patch[k] = b[k];
          }
          if (b.models !== undefined) {
            patch.models = Array.isArray(b.models) ? b.models : String(b.models).split(',').map((s) => s.trim()).filter(Boolean);
          }
          const channel = await api.updateChannel(id, patch);
          balanceCache = { at: 0, value: null };
          store.audit(actorName, 'channel.update', channel.name, JSON.stringify(patch, (key, value) => key === 'apiKey' ? '[redacted]' : value).slice(0, 200));
          return json(res, 200, { ok: true, channel: publicChannel(channel) });
        }
        if (method === 'DELETE') {
          const before = (await api.listChannels()).find((c) => c.id === id);
          await api.deleteChannel(id);
          balanceCache = { at: 0, value: null };
          store.audit(actorName, 'channel.delete', before?.name ?? String(id), `models=${before?.models ?? ''}`);
          return json(res, 200, { ok: true });
        }
      }

      if (p === '/api/admin/usage' && method === 'GET') {
        const username = url.searchParams.get('username') ?? undefined;
        const items = (await api.listLogs({ username, pageSize: Number(url.searchParams.get('pageSize') ?? 50) }))?.items ?? [];
        return json(res, 200, {
          ok: true,
          currency: await currency(),
          rows: items.map((l) => ({
            ts: l.created_at, user: l.username, token: l.token_name, model: l.model_name,
            promptTokens: l.prompt_tokens, completionTokens: l.completion_tokens, quota: l.quota, useTime: l.use_time_ms,
          })),
        });
      }
      // 看板图表：按天趋势 + 按模型分布。两者都直接转发网关的聚合结果，
      // 控制面不做二次统计 —— 图上的数和账单必须出自同一份口径。
      if (p === '/api/admin/usage/daily' && method === 'GET') {
        const r = await api.usageDaily(Number(url.searchParams.get('days') ?? 14));
        return json(res, 200, { ok: true, currency: await currency(), quotaPerUnit: r.quotaPerUnit ?? null, days: r.days ?? [] });
      }
      if (p === '/api/admin/usage/by-model' && method === 'GET') {
        const days = Math.min(365, Math.max(1, Number(url.searchParams.get('days') ?? 30)));
        const r = await api.usageByModel({ startTs: Math.floor(Date.now() / 1000) - days * 86400 });
        return json(res, 200, { ok: true, currency: await currency(), windowDays: days, models: r.models ?? [] });
      }
      if (p === '/api/admin/reports' && method === 'GET') return json(res, 200, { ok: true, reports: store.listReports(Number(url.searchParams.get('limit') ?? 50)) });
      if (p === '/api/admin/audit' && method === 'GET') return json(res, 200, { ok: true, audit: store.listAudit(Number(url.searchParams.get('limit') ?? 100)) });
    }

    // ── 各台 dsh 用的接口（入网后凭设备令牌访问）──
    /**
     * 入网：优先用 NovaFlow 账号令牌；账号决定成员身份和团队归属。
     * 旧 Join Key 仍保留为迁移兼容路径，但新客户端不再签发或使用它。
     */
    if (p === '/api/agent/join' && method === 'POST') {
      const b = await readBody(req);
      const provision = async (employee, device, deviceToken) => {
        const { key, tokenId, tokenName } = await provisionToken(employee, device);
        const snapshot = await agentConfigFor(employee);
        return {
          deviceToken, deviceId: device.id,
          employee: { id: employee.id, username: employee.username, policy: store.getPolicy(employee.policy_id)?.name ?? null },
          gateway: { baseUrl: snapshot.config.proxyBaseUrl, apiKey: key, tokenId, tokenName },
          ...snapshot,
        };
      };
      const accountToken = String(b.accountToken ?? '').trim();
      if (accountToken) {
        if (!accountApi) return json(res, 503, { ok: false, error: '控制面未配置 NovaFlow 账号' });
        let account;
        try { account = await accountApi.introspect(accountToken); }
        catch (e) { return json(res, 401, { ok: false, error: 'NovaFlow 账号令牌无效或已过期' }); }
        if (!account) return json(res, 401, { ok: false, error: 'NovaFlow 账号令牌无效或已过期' });
        const team = accountTeamFor(account);
        if (!team.ok) return json(res, team.status, team);
        const employee = employeeForAccount(account, team.team);
        if (employee.status !== 'active') return json(res, 403, { ok: false, error: '成员已被管理员停用' });
        const out = await deviceEnrollment.enrollAccount(employee, b, provision);
        return json(res, out.status ?? 200, { ok: true, ...out });
      }
      let secret = String(b.joinKey ?? '').trim();
      const tokenText = String(b.token ?? '').trim();
      if (tokenText) {
        try { secret = decodeJoinKey(tokenText).key; }
        catch (e) { return json(res, 403, { ok: false, error: String(e?.message ?? e) }); }
      }
      const out = await deviceEnrollment.enroll(secret, b, provision);
      return json(res, out.status ?? 200, out);
    }

    // ── 团队插件库：成员上传 / 审批 / 下载 ──
    // 鉴权走**已入网的设备令牌**（跟管理面同一套身份解析）。上传不需要额外权限，
    // 审批要 plugins:approve —— 这两句话就是这个功能的产品规则。
    if (p.startsWith('/api/plugins')) {
      const actor = adminActor(req);
      if (!actor) return json(res, 401, { ok: false, error: '需要已入网的设备令牌（或 root）' });

      if (p === '/api/plugins' && method === 'GET') {
        return pluginResult(res, await pluginReleases.list(actor));
      }

      if (p === '/api/plugins' && method === 'POST') {
        const b = await readBody(req, PLUGIN_MAX_BYTES * 2);
        let buf;
        try { buf = Buffer.from(String(b.data ?? ''), 'base64'); } catch { return json(res, 400, { ok: false, error: '包体不是合法 base64' }); }
        return pluginResult(res, await pluginReleases.upload(actor, b, buf));
      }

      const mPl = /^\/api\/plugins\/(\d+)(\/file|\/review)?$/.exec(p);

      if (mPl && mPl[2] === '/file' && method === 'GET') {
        const out = await pluginReleases.download(actor, mPl[1]);
        if (!out.ok) return pluginResult(res, out);
        res.writeHead(200, {
          'content-type': out.contentType,
          'content-length': out.bytes.length,
          'content-disposition': `attachment; filename="${out.filename.replace(/[^\w.\-]/g, '_')}"`,
        });
        return res.end(out.bytes), true;
      }

      if (mPl && mPl[2] === '/review' && method === 'POST') {
        return pluginResult(res, await pluginReleases.review(actor, mPl[1], () => readBody(req)));
      }

      if (mPl && !mPl[2] && method === 'DELETE') {
        return pluginResult(res, await pluginReleases.remove(actor, mPl[1]));
      }

      return json(res, 404, { ok: false, error: `no plugin route: ${method} ${p}` });
    }

    if (p.startsWith('/api/agent/')) {
      const device = store.deviceByToken(bearer(req));
      if (!device) return json(res, 401, { ok: false, error: 'device token 无效或已吊销' });
      if (device.revoked_at) {
        return json(res, 401, { ok: false, error: 'REVOKED: 这个凭据已被管理员吊销（Join Key 停用、删除或重建），请恢复密钥或重新入网' });
      }
      const employee = store.getEmployee(device.employee_id);
      if (!employee || employee.status !== 'active') return json(res, 403, { ok: false, error: '成员已被停用，找管理员重新签发网关密钥' });

      if (p === '/api/agent/config' && method === 'GET') {
        res.setHeader('x-fleet-protocol', String(GATEWAY_PROTOCOL_VERSION));
        const current = configVersion(employee, store.getPolicy(employee.policy_id));
        const applied = url.searchParams.get('appliedVersion');
        // 插件每轮都可带上次生效的版本号，未变更时只回一个轻量应答（不碰网关）
        if (applied !== null && applied === current) return json(res, 200, { ok: true, changed: false, configVersion: current });
        await reconcileDeviceToken(employee, device);
        return json(res, 200, { ok: true, changed: true, deviceId: device.id, ...(await agentConfigFor(employee)) });
      }
      // 轻量取数：只回用量/预算快照。插件每轮同步都会拉一次，好让卡片上的百分比不过期
      // （配置没变时 /api/agent/config 只回 changed:false，不带这些会变的数字）
      if (p === '/api/agent/quota' && method === 'GET') {
        // 轻量快照也带上身份与权限：配置没变时（changed:false）插件每轮也走这条路，
        // 权限调整才不用等到下一次 configVersion 变化才生效。
        return json(res, 200, { ok: true, ...(await quotaSnapshot(employee)), auth: { employee: employee.username, ...store.permissionsOf(employee.id) } });
      }

      if (p === '/api/agent/report' && method === 'POST') {
        const b = await readBody(req);
        const used = await authorityUsage(employee.username);
        const clientUsed = Number(b.clientUsedQuota ?? 0);
        store.insertReport({
          employeeId: employee.id, deviceId: device.id, sessionId: b.sessionId, workspace: b.workspace,
          model: b.model, durationMs: b.durationMs, clientUsedQuota: clientUsed,
          authorityUsedQuota: used.quota, deltaQuota: used.quota - clientUsed, payload: b,
        });
        return json(res, 200, {
          ok: true, authorityUsedQuota: used.quota, clientUsedQuota: clientUsed,
          deltaQuota: used.quota - clientUsed,
          note: 'delta≠0 表示那台 dsh 自报的用量与网关权威计量不一致（绕过或上报延迟）',
        });
      }
    }

    json(res, 404, { ok: false, error: `no route: ${method} ${p}` });
  } catch (e) {
    log('error', method, p, String(e));
    json(res, 500, { ok: false, error: String(e?.message ?? e).slice(0, 300) });
  }
});

// 自动重试读取 SQLite 进度，重启后同样恢复；定时器不阻止进程退出。
const retryRevocations = () => joinKeys.retryPending().catch((e) => log('Gateway 吊销重试失败:', String(e?.message ?? e)));
const revocationTimer = setInterval(() => void retryRevocations(), 5000);
revocationTimer.unref();
void retryRevocations();

server.listen(cfg.port, cfg.host, async () => {
  log(`control-plane on http://${cfg.host}:${cfg.port}`);
  log(`gateway = ${cfg.gateway.baseUrl}（自研网关，管理面令牌${cfg.gateway.adminToken ? '已配置' : '缺失'}）`);
  log(`db = ${cfg.dbPath}`);
  try {
    const boot = await ensureBootstrapAdminKey();
    if (boot?.key) {
      const url = configuredControlPlaneBase || `http://${cfg.host}:${cfg.port}`;
      log(`${boot.createdMember ? '首次部署：已建立初始管理员成员' : '已为初始管理员签发网关密钥'}（成员 ${boot.owner.username}）`);
      log(`  ${encodeJoinKey({ cp: url, key: boot.key.key })}`);
      log('  用它入网的那台 dsh 就是管理员；这串在「权限组」页的密钥清单里随时能再取到');
    }
  } catch (e) {
    log(`建立初始管理员失败：${String(e?.message ?? e)}`);
  }
});
