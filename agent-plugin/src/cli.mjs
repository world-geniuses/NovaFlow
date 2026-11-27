// 命令行：入网 + 拉配置 + 上报旁证（任何一台装了插件的机器都能用）。
//
// 现在能用（不依赖 DSH 宿主）：
//   fleet-agent enroll --account <NovaFlow 账号> --password <密码> --cp <控制面地址> [--label <设备名>]
//   fleet-agent enroll --token <NovaFlow access token> --cp <控制面地址> [--label <设备名>]
//   fleet-agent status [--probe]      # 看策略/配额；--probe 会真发一次最小请求验证连通
//   fleet-agent report [--session s1] # 把本地观察到的事实上报，与控制面对账
//
// 待接 DSH 宿主（见 dsh-plugin.mjs 的 TODO）：把拿到的 provider 配置写进 dsh profile，
// 让员工 dsh 的模型请求走团队网关。
import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loginAccount, DEFAULT_ACCOUNT_BASE } from './account-login.mjs';
import { decodeJoinKey } from './join-key.mjs';
import { deviceIdentity, identityForJoin } from './device-identity.mjs';

const HOME = process.env.DSH_FLEET_HOME ?? path.join(os.homedir(), '.dsh-fleet');
const CONFIG = path.join(HOME, 'config.json');

const arg = (name, def = undefined) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? (process.argv[i + 1] ?? true) : def;
};

/** 金额按控制面带来的网关币种口径渲染（内部记账单位 = quota / QuotaPerUnit） */
const money = (quota, cur) => {
  if (!cur) return `${Math.round(quota ?? 0)} quota`;
  const amount = (Number(quota ?? 0) / (cur.quotaPerUnit || 500000)) * (cur.rate ?? 1);
  return `${cur.symbol}${amount.toFixed(4)}`;
};

const load = () => {
  if (!existsSync(CONFIG)) throw new Error(`未入网：找不到 ${CONFIG}，先跑 fleet-agent enroll`);
  return JSON.parse(readFileSync(CONFIG, 'utf8'));
};
const save = (cfg) => {
  mkdirSync(HOME, { recursive: true });
  writeFileSync(CONFIG, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
};

const api = async (cp, p, { token, method = 'GET', body } = {}) => {
  const res = await fetch(cp.replace(/\/$/, '') + p, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  if (!res.ok) throw new Error(`HTTP ${res.status} ${JSON.stringify(data).slice(0, 200)}`);
  return data;
};

const cmd = process.argv[2];

if (cmd === 'enroll') {
  const legacyKey = String(arg('key', '')).trim();
  let cp = String(arg('cp', process.env.DSH_FLEET_CP ?? '')).trim().replace(/\/+$/, '');
  if (!cp && legacyKey) cp = decodeJoinKey(legacyKey).cp;
  if (!cp) throw new Error('用法：enroll --account <NovaFlow 账号> --password <密码> --cp <控制面地址>');
  const label = String(arg('label', os.hostname()));
  const profile = String(arg('profile', 'fleet'));
  let accountToken = String(arg('token', '')).trim();
  if (!accountToken && !legacyKey) {
    const username = String(arg('account', '')).trim();
    const password = String(arg('password', ''));
    const accountBase = String(arg('account-base', process.env.NOVAFLOW_ACCOUNT_BASE ?? DEFAULT_ACCOUNT_BASE));
    accountToken = (await loginAccount(accountBase, username, password)).accessToken;
  }
  const out = await api(cp, '/api/agent/join', {
    method: 'POST',
    body: {
      ...(legacyKey ? { token: legacyKey } : { accountToken }),
      deviceLabel: label, profile,
      ...identityForJoin(HOME, cp, existsSync(CONFIG) ? load() : null),
    },
  });
  save({
    controlPlane: cp, deviceToken: out.deviceToken, deviceId: out.deviceId,
    enrolledAt: new Date().toISOString(),
    gateway: out.gateway,          // 含 apiKey：本机私有文件，权限 0600
    configVersion: out.configVersion,
    policy: { config: out.config, currency: out.currency, quota: out.quota, usage: out.usage },
    auth: out.auth ?? null,
  });
  console.log(`已入网 → ${CONFIG}（权限 0600）`);
  console.log(`  身份      : ${out.employee?.username ?? '—'}（策略 ${out.employee?.policy ?? '—'}）`);
  console.log(`  设备      : #${out.deviceId} ${label}`);
  console.log(`  网关入口  : ${out.gateway.baseUrl}`);
  console.log(`  子 token  : ${String(out.gateway.apiKey).slice(0, 8)}…（${out.gateway.tokenName}）`);
  console.log(`  模型策略  : ${out.config.modelMode} → ${out.config.allowedModels.join(', ') || '(不限)'}`);
  console.log(`  额度      : 已批 ${money(out.quota.grantedQuota, out.currency)}，已用 ${money(out.quota.usedQuota, out.currency)}（权威计量 · ${out.currency?.code ?? 'quota'}）`);
} else if (cmd === 'status') {
  const cfg = load();
  const out = await api(cfg.controlPlane, `/api/agent/config?appliedVersion=${encodeURIComponent(cfg.configVersion ?? cfg.appliedVersion ?? '')}`, { token: cfg.deviceToken });
  if (out.changed === false) {
    console.log('配置无变更');
  } else {
    cfg.configVersion = out.configVersion;
    delete cfg.appliedVersion;
    cfg.policy = { config: out.config, currency: out.currency, quota: out.quota, usage: out.usage };
    cfg.auth = out.auth ?? cfg.auth ?? null;
    save(cfg);
    console.log('已获取配置（configVersion ' + out.configVersion + '）；Provider 由宿主应用');
  }
  const snap = out.changed === false
    ? await api(cfg.controlPlane, '/api/agent/config', { token: cfg.deviceToken })
    : out;
  console.log(`  模型策略 : ${snap.config.modelMode} → ${snap.config.allowedModels.join(', ') || '(不限)'}`);
  console.log(`  已用     : ${money(snap.quota.usedQuota, snap.currency)} / 已批 ${money(snap.quota.grantedQuota, snap.currency)}，请求 ${snap.quota.requests} 次`);
  const b = snap.budget;
  if (b) {
    const pct = (w) => (w && w.ratio != null ? `${(w.ratio * 100).toFixed(w.ratio < 0.01 ? 2 : 1)}% ${w.level}` : '未设预算');
    console.log(`  本月预算 : ${money(b.month.usedQuota, snap.currency)} / ${money(b.month.budgetQuota, snap.currency)}（${pct(b.month)}）`);
    console.log(`  今日预算 : ${money(b.day.usedQuota, snap.currency)} / ${money(b.day.budgetQuota, snap.currency)}（${pct(b.day)}）`);
    console.log(`  token 分桶: 输入 ${b.buckets.input} · 输出 ${b.buckets.output} · 缓存命中 ${b.buckets.cacheRead}`);
  }
  if (arg('probe')) {
    const model = snap.config.defaultModel;
    if (!model) { console.log('  probe 跳过：策略未限定模型，无法自动选一个'); }
    else {
      const res = await fetch(`${snap.config.proxyBaseUrl}/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${cfg.gateway.apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model, messages: [{ role: 'user', content: 'fleet-agent probe' }] }),
      });
      console.log(`  probe    : ${model} → HTTP ${res.status}${res.ok ? ' ✓ 链路通' : ' ✗ ' + (await res.text()).slice(0, 120)}`);
    }
  }
} else if (cmd === 'report') {
  const cfg = load();
  const out = await api(cfg.controlPlane, '/api/agent/report', {
    token: cfg.deviceToken,
    method: 'POST',
    body: {
      sessionId: String(arg('session', '')), workspace: String(arg('workspace', '')),
      model: String(arg('model', '')), durationMs: Number(arg('durationMs', 0)),
      clientUsedQuota: Number(arg('clientUsedQuota', 0)),
    },
  });
  console.log(`已上报：权威 ${out.authorityUsedQuota} / 自报 ${out.clientUsedQuota} → delta ${out.deltaQuota}`);
  if (out.deltaQuota !== 0) console.log('  提示：delta≠0 说明本地自报与网关权威计量不一致（绕过或上报延迟）');
} else if (cmd === 'unenroll') {
  // 显式撤销：把我们的 provider 从 profile 的 patch 里删掉（凭据 ref 留在 DSH 里，可在设置页删）。
  const { createProviderApplication } = await import('./provider-application.mjs');
  const { ROUTE_ID, providerRefName } = await import('./dsh-apply.mjs');
  const { _findProfileDir } = await import('./dsh-plugin.mjs');
  // 同一 DSH_HOME 下可能多个 profile 装了本插件，目录启发式会认错 —— 用 --profile 显式指定更稳
  const asked = arg('profile');
  const dir = asked
    ? path.join(process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh'), 'profiles', String(asked))
    : _findProfileDir();
  if (!dir) throw new Error('定位不到 profile 目录（可用 DSH_FLEET_PROFILE_DIR 显式指定）');
  const patchPath = path.join(dir, 'cordis.patch.yml');
  const application = createProviderApplication({ profile: { name: path.basename(dir), dir, patchPath },
    // CLI 没有宿主的 credentials；保留原有语义，在下方提示成员手动删除 ref。
    getCredentials: () => ({ unset() {} }),
  });
  if (await application.withdraw()) console.log(`已从 ${patchPath} 撤掉 provider ${ROUTE_ID}`);
  else console.log('配置文件里没有我们的 provider（已撤过）');
  if (existsSync(CONFIG)) { deviceIdentity(HOME, load()); rmSync(CONFIG); console.log(`已删除本机入网凭据 ${CONFIG}`); }
  console.log(`提醒：DSH 凭据里还留着 ref ${providerRefName(ROUTE_ID, dir ? path.basename(dir) : '')}，可在设置页删除。`);
} else {
  console.log('用法：');
  console.log('  fleet-agent enroll --key DFK1-… [--cp <覆盖地址>] [--label <设备名>]  # 网关密钥（管理员签发，自带控制面地址）');
  console.log('  fleet-agent status [--probe]');
  console.log('  fleet-agent report [--session s1] [--model deepseek-flash]');
  console.log('  fleet-agent unenroll [--profile <profile 名>]   # 从 profile 撤掉 provider 并删除本机凭据');
}
