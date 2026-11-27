// DSH 插件（宿主侧）：把团队网关写进本 profile 的 provider 配置，并按策略/权限同步。
// 每台装了插件的 dsh 都跑这一份；它是哪一种身份取决于入网用的网关密钥绑到了谁。
//
// 落点与格式由实测确定（见 README「插件在 DSH 宿主里怎么落地」）：
//   - provider → <profile>/cordis.patch.yml 里 `- id: llm-pi-ai` 条目的 config.providers.dshfleet
//   - 密钥    → DSH 的 credentials 服务，ref 名 DSHFLEET_API_KEY（不手改 .credentials.yaml）
//   - 模型集  → 由控制面策略决定（locked 一个 / allowlist 多个 / free 则问网关要 /v1/models）
//
// 入网凭据来自本机 ~/.dsh-fleet/config.json（由 fleet-agent enroll 写入，权限 0600）。
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ROUTE_ID } from './dsh-apply.mjs';
import { createProviderApplication } from './provider-application.mjs';
import { vendorPresetsCached } from './vendor-presets.mjs';
import { loginAccount, DEFAULT_ACCOUNT_BASE } from './account-login.mjs';
import { decodeJoinKey } from './join-key.mjs';
import { deviceIdentity, identityForJoin } from './device-identity.mjs';
import { assertGatewayProtocol } from './gateway-compatibility.mjs';
import { createPluginUpdater } from './plugin-update.mjs';

export const name = 'dsh-fleet-agent';
const PACKAGE_INFO = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const PLUGIN_VERSION = PACKAGE_INFO.version;
const CLIENT_ASSETS = ['satoshi-400.woff2', 'satoshi-500.woff2', 'satoshi-700.woff2', 'team.jpg'];
// credentials：写/撤网关 key；webServer：给页面提供状态与写操作接口
export const inject = ['credentials', 'webServer'];

const FLEET_HOME = process.env.DSH_FLEET_HOME ?? path.join(os.homedir(), '.dsh-fleet');
const CONFIG_PATH = path.join(FLEET_HOME, 'config.json');
const PKG_NAME = 'dsh-fleet-agent';
const SYNC_INTERVAL_MS = 60_000;
// 对账只看「最近 N 条」且「X 小时内」的上报：一条远古的不一致不该长期挂在看板上当告警。
// 光按条数不够 —— 历史上总共没几条时，任意 N 都会把旧记录算进去，所以再加一道时间界。
const RECONCILE_WINDOW = 20;
const RECONCILE_MAX_AGE_HOURS = 24;

const readEnrollment = () => (existsSync(CONFIG_PATH) ? JSON.parse(readFileSync(CONFIG_PATH, 'utf8')) : null);

/**
 * 把入网凭据落盘。**必须先建目录**：全新机器（尤其 Windows）上 `~/.dsh-fleet` 还不存在，
 * 直接 writeFileSync 会以 ENOENT 失败 —— 首次入网必踩。CLI 的 save() 一直是这么做的，这里以前漏了。
 */
function writeEnrollment(cfg, home = FLEET_HOME) {
  mkdirSync(home, { recursive: true });
  writeFileSync(path.join(home, 'config.json'), JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
}

const sendJson = (res, status, payload) => {
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
  res.end(body);
};

/**
 * 兜底定位 profile 目录：按「哪个 profile 的 node_modules 里装了我们」猜（link 安装是软链）。
 * 这招只在「一个 DSH_HOME 里只有本插件装在一个 profile」时成立 ——
 * 装了多个 profile 时会认错，所以正常路径必须走 currentProfile() 的 profileContext。
 */
function findProfileDir() {
  if (process.env.DSH_FLEET_PROFILE_DIR) return process.env.DSH_FLEET_PROFILE_DIR;
  const home = process.env.DSH_HOME;
  if (!home) return null;
  const profilesRoot = path.join(home, 'profiles');
  if (!existsSync(profilesRoot)) return null;
  const candidates = readdirSync(profilesRoot, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .filter((e) => existsSync(path.join(profilesRoot, e.name, 'node_modules', PKG_NAME, 'package.json')))
    .map((e) => e.name);
  if (candidates.length > 1) {
    console.warn(`[dsh-fleet] 有多个 profile 装了本插件（${candidates.join(', ')}），目录启发式只能猜一个；`
      + '请用 DSH_FLEET_PROFILE_DIR 显式指定');
  }
  return candidates.length ? path.join(profilesRoot, candidates[0]) : null;
}

/**
 * 当前运行的 profile。DSH 通过 profileContext 提供权威的 name/dir/patchPath，
 * 优先用它；拿不到才退回目录启发式（多 profile 场景下启发式会认错）。
 */
function currentProfile(ctx) {
  const pc = ctx?.get?.('profileContext') ?? null;
  const dir = pc?.dir ?? findProfileDir();
  return {
    name: pc?.name ?? (dir ? path.basename(dir) : ''),
    dir,
    patchPath: pc?.patchPath ?? (dir ? path.join(dir, 'cordis.patch.yml') : null),
  };
}

// ── 自助入网：用当前 NovaFlow 账号接进来 ─────────────────────
// 账号决定成员身份和团队归属；控制面不再签发或接受 Join Key。
// 入网动作等价于跑一次 `fleet-agent enroll`：拿设备令牌 + 网关子令牌，把凭据写到本机（0600），随后照常同步。
// 建号/发策略/发默认额度都在控制面那侧完成（那侧才有网关管理令牌）。

async function joinWithAccount(accountToken, { controlPlane: cpInput, deviceLabel, profile } = {}) {
  const cp = String(cpInput ?? process.env.DSH_FLEET_CP ?? '').trim().replace(/\/+$/, '')
  if (!cp) throw new Error('缺少控制面地址（DSH_FLEET_CP）')
  const res = await fetch(`${cp}/api/agent/join`, {
    method: 'POST',
    signal: AbortSignal.timeout(30000),
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      accountToken,
      deviceLabel: deviceLabel ?? os.hostname(),
      profile: profile ?? '',
      ...identityForJoin(FLEET_HOME, cp, readEnrollment()),
    }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body?.ok === false) throw new Error(body?.error ?? `HTTP ${res.status}`);
  writeEnrollment({
    controlPlane: cp,
    deviceToken: body.deviceToken,
    deviceId: body.deviceId,
    enrolledAt: new Date().toISOString(),
    gateway: body.gateway,          // 含 apiKey：本机私有文件，0600
    // 入网那一刻就把身份与权限落盘：界面立刻能按权限渲染，不必等下一轮同步
    auth: body.auth ?? null,
    configVersion: body.configVersion,
    policy: { config: body.config, currency: body.currency, quota: body.quota, usage: body.usage },
  });
  return { cp, ...body };
}

// 迁移兼容：旧 Join Key 仍可入网，但新界面不再展示或签发它。
async function joinWithKey(keyText, { deviceLabel, profile } = {}) {
  const { cp } = decodeJoinKey(keyText);
  const res = await fetch(`${cp}/api/agent/join`, {
    method: 'POST',
    signal: AbortSignal.timeout(30000),
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      token: keyText, deviceLabel: deviceLabel ?? os.hostname(), profile: profile ?? '',
      ...identityForJoin(FLEET_HOME, cp, readEnrollment()),
    }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body?.ok === false) throw new Error(body?.error ?? `HTTP ${res.status}`);
  writeEnrollment({
    controlPlane: cp, deviceToken: body.deviceToken, deviceId: body.deviceId,
    enrolledAt: new Date().toISOString(), gateway: body.gateway, auth: body.auth ?? null,
    configVersion: body.configVersion,
    policy: { config: body.config, currency: body.currency, quota: body.quota, usage: body.usage },
  });
  return { cp, ...body };
}

// ── 控制面管理端助手 ──────────────────────────────────────────
// 管理员令牌只留在服务端进程里，浏览器永远拿不到；写操作也全部经这里转发。

function controlPlane() {
  const enrollment = readEnrollment();
  const cp = (process.env.DSH_FLEET_CP ?? enrollment?.controlPlane ?? '').replace(/\/$/, '');
  // 优先发自己的**设备令牌**：控制面据此知道「你是谁」，权限按你所在的分组算 ——
  // 这样把人升级/降级之后，同一台 dsh 下一轮就换界面，不必重新入网。
  // 环境里的 root 令牌（DSH_FLEET_ADMIN_TOKEN）只是兜底：它没有身份、全权，留给运维脚本场景。
  const token = enrollment?.deviceToken ?? process.env.DSH_FLEET_ADMIN_TOKEN;
  return token && cp ? { token, cp, kind: enrollment?.deviceToken ? 'device' : 'root' } : null;
}

async function cpFetch(method, path, body) {
  const c = controlPlane();
  if (!c) throw new Error('未配置 DSH_FLEET_ADMIN_TOKEN / DSH_FLEET_CP');
  const res = await fetch(c.cp + path, {
    method,
    headers: { authorization: `Bearer ${c.token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data; try { data = text ? JSON.parse(text) : {}; } catch { data = {}; }
  // 控制面用 {ok:false,error} 表达业务失败，别让它变成"看起来成功"
  if (!res.ok || data?.ok === false) throw new Error(data?.error ?? `HTTP ${res.status}`);
  return data;
}
/** 取原始响应（不走 JSON 解析）：插件包的下载是二进制流，不能用 cpFetch */
async function cpRaw(path) {
  const c = controlPlane();
  if (!c) throw new Error('未入网：没有可用的控制面凭据');
  const res = await fetch(c.cp + path, { headers: { authorization: `Bearer ${c.token}` } });
  const buf = Buffer.from(await res.arrayBuffer());
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try { msg = JSON.parse(buf.toString('utf8')).error ?? msg; } catch { /* 不是 JSON 就用状态码 */ }
    throw new Error(msg);
  }
  return { buf, headers: res.headers };
}
const cpGet = (p) => cpFetch('GET', p);
const cpTry = async (p, fallback) => { try { return await cpGet(p); } catch { return fallback; } };

/** 写操作统一一个入口，按 action 分派 —— 浏览器侧不拼路径，也就没有越权的余地 */
const ACTIONS = {
  'preview-price': (b) => cpFetch('POST', '/api/admin/models/preview', { expr: b.expr, usage: b.usage }),
  'set-price': (b) => cpFetch('PUT', `/api/admin/models/${encodeURIComponent(b.model)}`, { expr: b.expr, usage: b.usage }),
  'create-channel': (b) => cpFetch('POST', '/api/admin/channels', b.channel),
  'update-channel': (b) => cpFetch('PATCH', `/api/admin/channels/${Number(b.id)}`, b.patch),
  'delete-channel': (b) => cpFetch('DELETE', `/api/admin/channels/${Number(b.id)}`),
  'grant-quota': (b) => cpFetch('POST', `/api/admin/employees/${Number(b.employeeId)}/quota`, { usd: b.usd }),
  'set-policy': (b) => cpFetch('PATCH', `/api/admin/employees/${Number(b.employeeId)}/policy`, { policyId: Number(b.policyId) }),
  // 建员工会**一次性**回一串网关密码（服务端按用户名派生），发注册码也是**一次性**的 ——
  // 两者都只在这一次响应里存在，界面必须当场把它显示出来，别指望还能再取回。
  'create-employee': (b) => cpFetch('POST', '/api/admin/employees', {
    username: String(b.username ?? '').trim(),
    ...(b.name ? { name: b.name } : {}),
    policyId: Number(b.policyId),
    quotaUsd: Number(b.quotaUsd) || 0,
  }),

  // 网关密钥：一个成员一把（建/停用/恢复/删）；它是凭据，不带权限组 —— 分组改的是成员，不是密钥
  'create-gateway-key': (b) => cpFetch('POST', '/api/admin/join/keys', {
    employeeId: Number(b.employeeId),
    ...(b.label ? { label: String(b.label) } : {}),
  }),
  // 日常动作是「停用」（可逆）：切断那台 dsh，但密钥留着，恢复后同一串又能入网
  'reissue-gateway-key': (b) => cpFetch('POST', `/api/admin/join/keys/${Number(b.id)}/reissue`),
  'deactivate-gateway-key': (b) => cpFetch('POST', `/api/admin/join/keys/${Number(b.id)}/deactivate`),
  'reactivate-gateway-key': (b) => cpFetch('POST', `/api/admin/join/keys/${Number(b.id)}/reactivate`),
  // 真删不可逆：那串从此不存在，成员需要重新签发一串
  'delete-gateway-key': (b) => cpFetch('DELETE', `/api/admin/join/keys/${Number(b.id)}`),
  'set-role': (b) => cpFetch('PATCH', `/api/admin/employees/${Number(b.employeeId)}/role`, { roleId: Number(b.roleId) }),
  'create-role': (b) => cpFetch('POST', '/api/admin/roles', { name: String(b.name), perms: b.perms ?? [] }),
  'update-role': (b) => cpFetch('PATCH', `/api/admin/roles/${Number(b.id)}`, {
    ...(b.name ? { name: String(b.name) } : {}), ...(b.perms ? { perms: b.perms } : {}),
  }),
  'delete-role': (b) => cpFetch('DELETE', `/api/admin/roles/${Number(b.id)}`),
  'reconcile': () => cpFetch('POST', '/api/admin/reconcile', {}),
  // 价格曲线是**读**，只是参数多，走 action 通道省一个接口
  'price-curve': (b) => cpFetch('GET', `/api/admin/models/curve?model=${encodeURIComponent(b.model)}`
    + `&p=${Number(b.usage?.p ?? 1_000_000)}&cr=${Number(b.usage?.cr ?? 0)}&c=${Number(b.usage?.c ?? 0)}`),
};

function readBody(req, limit = 1 << 20) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('请求体过大')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); }
      catch { reject(new Error('请求体不是合法 JSON')); }
    });
    req.on('error', reject);
  });
}

/**
 * 网关地址以**控制面下发的**为准，本地 config.json 里那份只是入网时的快照。
 * 这样公司换网关（比如从 new-api 换成自研网关）时，各台 dsh 下一轮同步就会自己跟过去，
 * 不必挨个重新入网。
 */
const gatewayBaseUrl = (enrollment, config) => config?.proxyBaseUrl ?? enrollment.gateway.baseUrl;

export function apply(ctx) {
  const profile = currentProfile(ctx);
  let credentialsContext = null;
  const provider = createProviderApplication({ profile, getCredentials: () => (credentialsContext ?? ctx).credentials });
  const updater = createPluginUpdater({
    statePath: path.join(profile.dir || FLEET_HOME, '.dsh-fleet-update.json'),
    currentVersion: PLUGIN_VERSION,
    getManager: () => ctx.get?.('pluginManager') ?? ctx.pluginManager ?? null,
  });
  const state = {
    lastSyncAt: null, lastError: null,
    // 管理员把网关密钥删了 → 本机同步会被拒，界面据此提示「贴新的密钥」
    revoked: false,
  };
  // 入网、同步、解绑顺序执行，避免旧同步把新身份的 Provider 覆盖或删掉。
  let localWork = Promise.resolve();
  const serial = (work) => {
    const next = localWork.then(work);
    localWork = next.catch(() => {});
    return next;
  };

  // 入网接口要能「入完立刻推一次 provider」，而同步只能在 credentials 就绪的上下文里跑，
  // 所以把那个上下文里的 sync 句柄留出来（注入回调比路由注册晚，见下面的等待逻辑）。
  let runSync = null;

  // 状态与页面用的接口（身份与权限都从这里取）
  ctx.effect(() => {
    // 路由只按路径匹配（DSH 的 webServer 不看 method），handler 拿到的是原始 req/res —— 所以 POST 也能读 body
    const route = (handler) => ({ kind: 'exact', path: handler.path, handler: handler.fn });
    const routes = [
      // Only packaged, public presentation assets are exposed. No request-controlled filesystem paths.
      ...CLIENT_ASSETS.map((filename) => route({ path: `/api/dsh-fleet/assets/${filename}`, fn: (req, res) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.writeHead(405, { allow: 'GET, HEAD' }); res.end(); return;
        }
        try {
          const body = readFileSync(new URL(`./client/assets/${filename}`, import.meta.url));
          res.writeHead(200, { 'content-type': filename.endsWith('.woff2') ? 'font/woff2' : 'image/jpeg', 'content-length': body.length, 'cache-control': 'no-cache' });
          res.end(req.method === 'HEAD' ? undefined : body);
        } catch { res.writeHead(404); res.end(); }
      } })),
      route({ path: '/api/dsh-fleet/plugin-update', fn: async (req, res) => {
        if (req.method === 'GET') return sendJson(res, 200, { ok: true, update: await updater.status() });
        if (req.method !== 'POST') { res.writeHead(405, { allow: 'GET, POST' }); res.end(); return; }
        // No caller-controlled source, package name, version or script approval.
        const origin = req.headers?.origin;
        let foreign = req.headers?.['sec-fetch-site'] === 'cross-site';
        if (origin) {
          try { const url = new URL(origin); foreign ||= !['http:', 'https:'].includes(url.protocol) || url.host !== req.headers?.host; }
          catch { foreign = true; }
        }
        if (foreign || !req.headers?.['content-type']?.startsWith('application/json')) return sendJson(res, 403, { ok: false, error: '请从当前 DSH 页面发起插件更新。' });
        try { sendJson(res, 202, { ok: true, update: await updater.start() }); }
        catch (error) { sendJson(res, 409, { ok: false, error: String(error.message || error) }); }
      } }),
      route({ path: '/api/dsh-fleet/status', fn: (_req, res) => {
        const enrollment = existsSync(CONFIG_PATH) ? JSON.parse(readFileSync(CONFIG_PATH, 'utf8')) : null;
        const application = provider.status(enrollment);
        sendJson(res, 200, {
          ok: true,
          plugin: name,
          pluginVersion: PLUGIN_VERSION,
          enrolled: enrollment !== null,
          controlPlane: enrollment?.controlPlane ?? null,
          defaultControlPlane: process.env.DSH_FLEET_CP ?? null,
          deviceId: enrollment?.deviceId ?? null,
          // 显示控制面下发的入口；Provider 的实际应用版本与时间另列。
          gatewayBaseUrl: enrollment ? gatewayBaseUrl(enrollment, enrollment.policy?.config ?? enrollment.config) : null,
          configVersion: enrollment?.configVersion ?? enrollment?.appliedVersion ?? null,
          appliedVersion: application.appliedVersion,
          provider: { route: ROUTE_ID, ref: application.ref, phase: application.phase,
            appliedAt: application.appliedAt, models: application.models },
          gatewayCatalog: application.catalog,
          modelsStale: application.modelsStale,
          catalogError: application.catalogError,
          // 额度与用量来自控制面（同步时落到本机 config.json），页面据此渲染自己的数字
          currency: enrollment?.policy?.currency ?? null,
          quota: enrollment?.policy?.quota ?? null,
          usage: enrollment?.policy?.usage ?? null,
          lastSyncAt: state.lastSyncAt,
          lastError: state.lastError ?? application.error ?? null,
          since: enrollment?.enrolledAt ?? null,
          // 身份与权限：跟着同步下来，改分组后下一轮就变 —— 界面按它决定渲染哪些分支
          auth: enrollment?.auth ?? null,
          permissions: enrollment?.auth?.permissions ?? [],
          selfRole: enrollment?.auth?.role ?? null,
          revoked: state.revoked,
        });
      } }),
      // 连通性探测：用本机子 token 问网关要模型列表（不产生计费请求）
      route({ path: '/api/dsh-fleet/probe', fn: async (_req, res) => {
        const enrollment = existsSync(CONFIG_PATH) ? JSON.parse(readFileSync(CONFIG_PATH, 'utf8')) : null;
        if (!enrollment) return sendJson(res, 200, { ok: false, error: '未入网' });
        const started = Date.now();
        try {
          const base = enrollment.gateway.baseUrl.replace(/\/v1$/, '');
          const r = await fetch(`${base}/v1/models`, { headers: { authorization: `Bearer ${enrollment.gateway.apiKey}` } });
          const body = await r.json().catch(() => ({}));
          const models = (body?.data ?? []).map((m) => m.id);
          sendJson(res, 200, { ok: r.ok, status: r.status, ms: Date.now() - started, models });
        } catch (e) {
          sendJson(res, 200, { ok: false, ms: Date.now() - started, error: String(e?.message ?? e) });
        }
      } }),
      // 厂商预设：读 **DSH 自带的模型目录**（@earendil-works/pi-ai 的 builtinProviders）给
      // 「新增上游」的下拉框用。只读、不含任何密钥，所以不需要管理员令牌 —— 它就是一份公开的厂商清单。
      // 目录跟着 DSH 安装走：DSH 升级多一个厂商，这里跟着就有。
      route({ path: '/api/dsh-fleet/vendors', fn: async (_req, res) => {
        try {
          const r = await vendorPresetsCached({ profileDir: currentProfile(ctx).dir });
          sendJson(res, 200, { ok: r.ok, error: r.error ?? null, generatedAt: r.generatedAt ?? null, presets: r.presets ?? [] });
        } catch (e) {
          sendJson(res, 200, { ok: false, error: String(e?.message ?? e), presets: [] });
        }
      } }),
      // 入网：员工在「团队设置」页用当前 NovaFlow 账号接入（没有注册码，也没有 Join Key）。
      // 已入网且凭据没被吊销时拒绝覆盖，避免把本机身份悄悄换掉；被吊销时允许重新接回来。
      route({ path: '/api/dsh-fleet/join', fn: async (req, res) => serial(async () => {
        try {
          const existing = readEnrollment();
          const body = await readBody(req);
          const force = Boolean(body?.force);
          if (existing && !force && !state.revoked) {
            return sendJson(res, 200, { ok: false, error: '本机已经入网了；要换网关先跑 fleet-agent unenroll' });
          }
          let accountToken = String(body?.accountToken ?? '').trim();
          if (!accountToken && body?.key) {
            const legacy = await joinWithKey(String(body.key), {
              deviceLabel: body?.deviceLabel || os.hostname(), profile: currentProfile(ctx).name,
            });
            state.revoked = false;
            for (let i = 0; i < 10 && !runSync; i++) await new Promise((r) => setTimeout(r, 300));
            const application = runSync ? await runSync() : null;
            const applied = application?.applied === true;
            return sendJson(res, 200, {
              ok: true, applied, replaced: Boolean(existing),
              username: legacy.employee?.username ?? null, policy: legacy.employee?.policy ?? null,
              gatewayBaseUrl: legacy.gateway?.baseUrl ?? null, models: application?.models ?? [],
              note: applied ? null : application?.note ?? application?.error ?? '已入网；Provider 会在下一次同步（≤60 秒）重试应用',
            });
          }
          if (!accountToken) {
            const username = String(body?.username ?? body?.account ?? '').trim();
            const password = String(body?.password ?? '');
            const accountBase = String(body?.accountBase ?? process.env.NOVAFLOW_ACCOUNT_BASE ?? DEFAULT_ACCOUNT_BASE);
            accountToken = (await loginAccount(accountBase, username, password)).accessToken;
          }
          const profile = currentProfile(ctx).name;
          const out = await joinWithAccount(accountToken, {
            controlPlane: body?.controlPlane,
            deviceLabel: body?.deviceLabel || os.hostname(), profile,
          });
          state.revoked = false;
          for (let i = 0; i < 10 && !runSync; i++) await new Promise((r) => setTimeout(r, 300));
          const application = runSync ? await runSync() : null;
          const applied = application?.applied === true;
          sendJson(res, 200, {
            ok: true, applied, replaced: Boolean(existing),
            username: out.employee?.username ?? null,
            policy: out.employee?.policy ?? null,
            gatewayBaseUrl: out.gateway?.baseUrl ?? null,
            models: application?.models ?? [],
            note: applied ? null : application?.note ?? application?.error ?? '已入网；Provider 会在下一次同步（≤60 秒）重试应用',
          });
        } catch (e) {
          sendJson(res, 200, { ok: false, error: String(e?.message ?? e) });
        }
      }) }),
      // 取消绑定：删掉本机凭据、把写进 profile 的 provider 与凭据 ref 一起撤掉，
      // 页面就回到「刚装插件」那一页（可以再贴一串新的网关密钥接别的网关）。
      route({ path: '/api/dsh-fleet/unbind', fn: async (_req, res) => serial(async () => {
        try {
          const changed = await provider.withdraw();
          if (existsSync(CONFIG_PATH)) { deviceIdentity(FLEET_HOME, readEnrollment()); rmSync(CONFIG_PATH); }
          state.revoked = false;
          state.lastError = null;
          state.lastSyncAt = null;
          sendJson(res, 200, { ok: true, providerRemoved: changed });
        } catch (e) {
          sendJson(res, 200, { ok: false, error: String(e?.message ?? e) });
        }
      }) }),
      // ── 团队插件库（转发到控制面）──
      // 上传人人可做；审批走控制面的 plugins:approve 判定（这里只转发，不自己判 —— 权限不靠 UI 兜）。
      route({ path: '/api/dsh-fleet/plugins', fn: async (_req, res) => {
        try { sendJson(res, 200, await cpGet('/api/plugins')); }
        catch (e) { sendJson(res, 200, { ok: false, error: String(e?.message ?? e) }); }
      } }),
      route({ path: '/api/dsh-fleet/plugin-upload', fn: async (req, res) => {
        try {
          const body = await readBody(req, 48 * 1024 * 1024);   // 包体 base64 会比原始大 ~33%
          sendJson(res, 200, { ok: true, result: await cpFetch('POST', '/api/plugins', body) });
        } catch (e) { sendJson(res, 200, { ok: false, error: String(e?.message ?? e) }); }
      } }),
      route({ path: '/api/dsh-fleet/plugin-review', fn: async (req, res) => {
        try {
          const b = await readBody(req);
          const out = await cpFetch('POST', `/api/plugins/${Number(b.id)}/review`, { approve: Boolean(b.approve), note: b.note ?? '' });
          sendJson(res, 200, { ok: true, result: out });
        } catch (e) { sendJson(res, 200, { ok: false, error: String(e?.message ?? e) }); }
      } }),
      route({ path: '/api/dsh-fleet/plugin-delete', fn: async (req, res) => {
        try {
          const b = await readBody(req);
          sendJson(res, 200, { ok: true, result: await cpFetch('DELETE', `/api/plugins/${Number(b.id)}`) });
        } catch (e) { sendJson(res, 200, { ok: false, error: String(e?.message ?? e) }); }
      } }),
      // 下载：把控制面那份字节流原样转给浏览器（浏览器不持有令牌，令牌只在宿主进程里）
      route({ path: '/api/dsh-fleet/plugin-file', fn: async (req, res) => {
        try {
          const id = Number(new URL(req.url ?? '/', 'http://x').searchParams.get('id') ?? 0);
          if (!id) return sendJson(res, 400, { ok: false, error: '缺 id' });
          const { buf, headers } = await cpRaw(`/api/plugins/${id}/file`);
          res.writeHead(200, {
            'content-type': headers.get('content-type') ?? 'application/octet-stream',
            'content-length': String(buf.length),
            'content-disposition': headers.get('content-disposition') ?? `attachment; filename="plugin-${id}.tgz"`,
          });
          res.end(buf);
        } catch (e) { sendJson(res, 200, { ok: false, error: String(e?.message ?? e) }); }
      } }),
      // 管理端看板：仅当本实例配置了控制面管理员令牌时可用（令牌只留在服务端，不下发浏览器）
      route({ path: '/api/dsh-fleet/admin/summary', fn: async (_req, res) => {
        if (!controlPlane()) {
          return sendJson(res, 200, { ok: false, error: '未配置 DSH_FLEET_ADMIN_TOKEN / DSH_FLEET_CP，管理端看板不可用' });
        }
        try {
          // 一次 /api/admin/quota 就够：员工、额度（已批/已用/剩余）、token 分桶、合计都在里面
          const [quotaSnap, upstream, reports, daily, byModel] = await Promise.all([
            cpTry('/api/admin/quota', {}),
            cpTry('/api/admin/upstream', {}),
            cpTry('/api/admin/reports?limit=100', {}),
            cpTry('/api/admin/usage/daily?days=14', {}),
            cpTry('/api/admin/usage/by-model?days=30', {}),
          ]);
          const since = Date.now() - RECONCILE_MAX_AGE_HOURS * 3600_000;
          const recent = (reports.reports ?? []).filter((r) => Date.parse(r.ts) >= since).slice(0, RECONCILE_WINDOW);
          const mismatched = recent.filter((r) => (r.delta_quota ?? 0) !== 0).length;
          // currency 来自控制面（它跟着网关的系统设置走），浏览器侧只做渲染
          sendJson(res, 200, {
            ok: true,
            currency: quotaSnap.currency ?? null,
            employees: (quotaSnap.employees ?? []).map((e) => ({
              username: e.username, policy: e.policy,
              quota: e.quota ?? null, usage: e.usage ?? null,
            })),
            totals: quotaSnap.totals ?? null,
            daily: daily.days ?? null,
            byModel: byModel.models ?? null,
            byModelWindowDays: byModel.windowDays ?? null,
            upstream: (upstream.channels ?? []).map((c) => ({ name: c.name, balance: c.balance ?? null, currency: c.currency ?? null, error: c.error ?? null })),
            reconciliation: { window: RECONCILE_WINDOW, maxAgeHours: RECONCILE_MAX_AGE_HOURS, checked: recent.length, mismatched },
          });
        } catch (e) {
          sendJson(res, 200, { ok: false, error: String(e?.message ?? e) });
        }
      } }),
      // 团队管理：把三个分支要的数据一次聚合回来（价格表 / 渠道 / 成员与配额）
      route({ path: '/api/dsh-fleet/admin/team', fn: async (_req, res) => {
        if (!controlPlane()) return sendJson(res, 200, { ok: false, error: '未配置 DSH_FLEET_ADMIN_TOKEN / DSH_FLEET_CP，管理端不可用' });
        try {
          // Gateway 不可达正是吊销可能进入 pending 的时候；不能让额度/渠道读取遮住本地成员与密钥状态。
          const gatewayPart = async (p) => {
            try { return await cpGet(p); }
            catch (e) { return { unavailable: true, error: String(e?.message ?? e) }; }
          };
          const [models, channels, employees, policies, quotaSnap, daily, byModel, roleList, join] = await Promise.all([
            gatewayPart('/api/admin/models'), gatewayPart('/api/admin/channels'),
            cpGet('/api/admin/employees'), cpGet('/api/admin/policies'), gatewayPart('/api/admin/quota'),
            cpTry('/api/admin/usage/daily?days=14', {}), cpTry('/api/admin/usage/by-model?days=30', {}),
            // 分组定义单独取一份（读只要 view）：界面上「权限组」下拉、管理员人数都靠它，
            // 不能跟下面那份要 keys:write 的密钥数据捆在一起 —— 否则运维看到的分组是空的。
            cpTry('/api/admin/roles', {}),
            cpTry('/api/admin/join/keys', {}),
          ]);
          sendJson(res, 200, {
            ok: true,
            gatewayUnavailable: Boolean(models.unavailable || channels.unavailable || quotaSnap.unavailable),
            currency: quotaSnap.currency ?? models.currency ?? null,
            quotaPerUnit: models.quotaPerUnit ?? null,
            // 界面上要拼入网命令（fleet-agent enroll --cp …），所以把控制面地址带下去
            controlPlane: controlPlane()?.cp ?? null,
            models: models.models ?? [],
            channels: channels.channels ?? [],
            employees: employees.employees ?? [],
            policies: policies.policies ?? [],
            quota: quotaSnap.employees ?? [],
            totals: quotaSnap.totals ?? null,
            daily: daily.days ?? null,
            byModel: byModel.models ?? null,
            byModelWindowDays: byModel.windowDays ?? null,
            join: join.ok ? join : null,
            roles: roleList.roles ?? null,
            permissions: roleList.permissions ?? null,
          });
        } catch (e) { sendJson(res, 200, { ok: false, error: String(e?.message ?? e) }); }
      } }),
      // 写操作：POST /api/dsh-fleet/admin/action { action, ... }
      route({ path: '/api/dsh-fleet/admin/action', fn: async (req, res) => {
        if (!controlPlane()) return sendJson(res, 200, { ok: false, error: '未配置 DSH_FLEET_ADMIN_TOKEN / DSH_FLEET_CP，管理端不可用' });
        try {
          const body = await readBody(req);
          const handler = ACTIONS[body?.action];
          if (!handler) return sendJson(res, 400, { ok: false, error: `未知操作 ${body?.action}` });
          const result = await handler(body);
          sendJson(res, 200, { ok: true, action: body.action, result });
        } catch (e) { sendJson(res, 200, { ok: false, error: String(e?.message ?? e) }); }
      } }),
    ];
    const disposers = routes.map((route) => ctx.webServer.register(route));
    return () => { for (const dispose of disposers) dispose(); };
  }, 'dsh-fleet: status routes');

  const enrollment = readEnrollment();
  if (!enrollment) {
    // 未入网**不再提前返回**：员工可以在「团队设置」页粘一份入网密钥就接进来，
    // 那条路要借下面的同步循环立刻下发 provider。同步函数自己在没凭据时是空转的。
    console.warn(`[dsh-fleet] 未入网：还没有 ${CONFIG_PATH}。可在「团队设置」页粘入网密钥，或跑 fleet-agent enroll`);
  } else {
    state.revoked = Boolean(enrollment.revoked);
  }

  const sync = async () => {
    try {
      const current = readEnrollment();
      if (!current) return;
      if (current.revoked) {
        state.revoked = true;
        await provider.withdraw();
        throw new Error('凭据已被管理员吊销或停用——在下面重新入网即可接入');
      }
      let merged = current;

      // ① 问控制面要策略（未变更时它只回 changed:false，几乎零成本）
      const confirmed = provider.status(current).appliedVersion;
      // 旧记录即使带 appliedVersion，也可能从未收到可应用的完整策略。
      const url = `${current.controlPlane}/api/agent/config?appliedVersion=${encodeURIComponent(current.policy?.config ? confirmed ?? '' : '')}`;
      const res = await fetch(url, { signal: AbortSignal.timeout(10000), headers: { authorization: `Bearer ${current.deviceToken}` } });
      const body = await res.json();
      if ((res.status === 401 && /REVOKED/.test(body?.error ?? ''))
        || (res.status === 403 && /停用/.test(body?.error ?? ''))) {
        state.revoked = true;
        // 留下 Device 身份与吊销标记以便重试清理、展示重新入网，旧 Gateway 明文凭据从本机记录移除。
        writeEnrollment({ ...current, revoked: true, auth: null, gateway: { ...(current.gateway ?? {}), apiKey: undefined } });
        await provider.withdraw();
        throw new Error('凭据已被管理员吊销或停用——在下面重新入网即可接入');
      }
      if (!res.ok) throw new Error(body?.error ?? `HTTP ${res.status}`);
      assertGatewayProtocol(res.headers.get('x-fleet-protocol'), PACKAGE_INFO.dshFleet.minGatewayProtocol);
      state.lastError = null;
      if (body.changed !== false) {
        merged = { ...current, policy: { config: body.config, currency: body.currency, quota: body.quota, usage: body.usage },
          auth: body.auth ?? current.auth ?? null, configVersion: body.configVersion, appliedVersion: undefined };
        writeEnrollment(merged);
      } else {
        // 配置没变，但用量和预算每轮都在动：单独取一次轻量快照，
        // 否则卡片上的百分比会一直停在配置最后一次变更时的值。
        const r = await fetch(`${current.controlPlane}/api/agent/quota`, { signal: AbortSignal.timeout(10000), headers: { authorization: `Bearer ${current.deviceToken}` } });
        const q = await r.json().catch(() => ({}));
        if (r.ok && q?.ok) {
          const next = { ...current, policy: { ...(current.policy ?? {}), currency: q.currency, quota: q.quota, usage: q.usage }, auth: q.auth ?? current.auth ?? null };
          // 落盘条件必须**同时**看 policy 和 auth：只改某个分组的权限集（成员的分组 id 没变）时
          // configVersion 不会变，走的就是这条轻量快照 —— 只看 policy 的话新权限永远写不进凭据文件。
          if (JSON.stringify(next.policy) !== JSON.stringify(current.policy ?? {})
            || JSON.stringify(next.auth ?? null) !== JSON.stringify(current.auth ?? null)) {
            merged = next;
            writeEnrollment(next);
          }
        }
      }

      // ② 本机 config.json 里的 gateway.baseUrl 是**入网时的快照**；网关地址以控制面下发的为准。
      //    顺手把快照对齐，免得它退化成一个指向已下线服务的回退值（公司换网关时尤其要紧）。
      const effective = merged.policy?.config?.proxyBaseUrl;
      if (effective && merged.gateway?.baseUrl !== effective) {
        merged = { ...merged, gateway: { ...(merged.gateway ?? {}), baseUrl: effective } };
        writeEnrollment(merged);
        console.log(`[dsh-fleet] 网关地址跟随控制面更新：${effective}`);
      }

      // ③ 无论策略变没变，都把模型集与网关实际目录对齐一次（幂等：没变就不写文件）。
      //    这样网关侧删渠道/加模型都会在下一轮反映到 dsh 的模型列表里。
      const applied = await provider.apply(merged);
      state.lastError = applied.applied ? null : applied.note;
      if (applied.applied) state.lastSyncAt = applied.appliedAt;
      if (applied.providerChanged) {
        console.log(`[dsh-fleet] provider 已更新：${applied.models.join(', ') || '(网关当前无可用模型)'}`
          + (applied.modelsStale ? `（目录取不到：${applied.catalogError}）` : ''));
      }
      return applied;
    } catch (e) {
      state.lastError = String(e?.message ?? e);
      console.warn(`[dsh-fleet] 同步失败（下轮重试）: ${state.lastError}`);
      return { applied: false, error: state.lastError };
    }
  };

  // 关键：服务要在【已激活】的上下文里访问。写成 apply 里的直接调用会得到
  // “cannot get required service "credentials" in inactive context” —— 用 ctx.inject 的回调，
  // cordis 会在 credentials 就绪、且上下文激活后才执行。
  ctx.inject(['credentials'], (cctx) => {
    credentialsContext = cctx;
    // 入网接口要能立刻推一次，所以把句柄留给它（见上面 /api/dsh-fleet/join）
    runSync = sync;
    cctx.effect(() => {
      const kick = setTimeout(() => void serial(sync), 500);
      const timer = setInterval(() => void serial(sync), SYNC_INTERVAL_MS);
      return () => { clearTimeout(kick); clearInterval(timer); };
    }, 'dsh-fleet: policy sync');
  });

  // 不在卸载/重启时自动撤回 provider：插件每次重启都会走一遍 apply（幂等），
  // 而 DSH 自己也会写这个 patch 文件，频繁改只会制造冲突窗口。要撤销用
  // `fleet-agent unenroll`（显式动作），或直接在设置页删掉那个 provider。
}

export { findProfileDir as _findProfileDir, writeEnrollment as _writeEnrollment };
