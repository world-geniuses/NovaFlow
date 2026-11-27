// 厂商预设：把 **DSH 自带的模型目录**映射成我们渠道表单能直接用的形状。
//
// 数据源是 dsh 安装里的 `@earendil-works/pi-ai` —— DSH 的「模型配置」页列的就是这份目录
// （builtinProviders / getBuiltinModels）。所以这里不维护任何厂商清单：
// DSH 升级目录、多一个厂商，插件这边跟着就有，不会漂。
//
// 为什么是**动态解析路径**而不是直接 `import '@earendil-works/pi-ai/providers/all'`：
// 插件在 profile 的 node_modules 里是软链（pnpm 风格），Node 按真实路径解析依赖，
// 从我们的仓库目录往上走是碰不到 dsh 安装里的 node_modules 的。所以从宿主进程的
// argv[1]（dsh 的 bin.js）往上找那份真实存在的入口文件。
//
// 目录里每个厂商自带 `api`（openai-completions / anthropic-messages / google-generative-ai …）：
// 自研网关只转发 `/v1/chat/completions`，所以把厂商分成「网关能直接转发」与「目录里是别的协议、
// 加了未必通」两组如实呈现，而不是替用户把不兼容的也标成可用。
import { existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const PI_AI_ENTRY = 'node_modules/@earendil-works/pi-ai/dist/providers/all.js';
const COMPAT_API = 'openai-completions';

/** 从 startDir 逐级向上找某个相对路径（找不到返回 null） */
export function findUp(startDir, rel) {
  if (!startDir) return null;
  let dir = path.resolve(startDir);
  for (;;) {
    const candidate = path.join(dir, rel);
    if (existsSync(candidate)) return candidate;
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

/** 候选位置：显式覆盖 → 宿主 dsh 安装 → profile 目录 → cwd */
export function findPiAiEntry({ profileDir, argv1 = process.argv[1] } = {}) {
  const explicit = process.env.DSH_FLEET_PI_AI;
  if (explicit) return existsSync(explicit) ? explicit : null;
  const dirs = [argv1 && path.dirname(argv1), profileDir, process.cwd()].filter(Boolean);
  for (const dir of dirs) {
    const hit = findUp(dir, PI_AI_ENTRY);
    if (hit) return hit;
  }
  return null;
}

/**
 * 一个厂商的模型清单：只留网关能转发的那一类；一个都没有时保留全部（例如 openai/xai 目录里
 * 记的是 openai-responses，但它们的模型同样能走 chat/completions —— 由调用方按 compat 标出风险）。
 * 同时把**目录里这些模型的 baseUrl** 带出来：有些厂商（cloudflare/opencode）不在 provider 上给地址，
 * 只在模型上给。
 */
export function modelsOf(all, providerId) {
  let rows;
  try { rows = all.getBuiltinModels(providerId) ?? []; } catch { rows = []; }
  const list = Array.isArray(rows) ? rows : [...rows];
  const compat = list.filter((m) => m?.api === COMPAT_API);
  const picked = compat.length ? compat : list;
  const seen = new Set();
  const models = [];
  for (const m of picked) {
    if (!m?.id || seen.has(m.id)) continue;
    seen.add(m.id);
    models.push({ id: m.id, name: m.name ?? m.id });
  }
  // 取出现次数最多的那个 baseUrl（同一厂商偶尔混合两三种写法）
  const tally = new Map();
  for (const m of picked) if (m?.baseUrl) tally.set(m.baseUrl, (tally.get(m.baseUrl) ?? 0) + 1);
  const modelBaseUrl = [...tally.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  // 目录给这组模型记的协议（不兼容时要如实报出来，所以不能跟着 id/name 一起丢掉）
  const apiTally = new Map();
  for (const m of picked) if (m?.api) apiTally.set(m.api, (apiTally.get(m.api) ?? 0) + 1);
  const modelApi = [...apiTally.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  return { models, compat: compat.length > 0, total: new Set(list.map((m) => m?.id).filter(Boolean)).size, modelBaseUrl, modelApi };
}

/**
 * 目录里的 baseUrl 是「SDK 再拼 /chat/completions」那种（就已经带 /v1 了），
 * 而自研网关固定拼 `<base_url>/v1/chat/completions`。所以要把尾部的 /v1 去掉，
 * 拼出来的才是同一个地址。去掉后两者的最终路径不一致的（Z.ai 的 /paas/v4 这类），
 * 我们如实把两个地址都摆出来给用户看，而不是假装能用。
 */
export function normalizeBaseUrl(url) {
  if (!url) return null;
  return String(url).trim().replace(/\/+$/, '').replace(/\/v1$/i, '');
}

/**
 * 读 DSH 的模型目录，产出渠道表单用的预设。
 * @returns {Promise<{ok:boolean, source:string|null, error?:string, presets:Array}>}
 */
export async function loadVendorPresets({ profileDir, argv1 } = {}) {
  const entry = findPiAiEntry({ profileDir, argv1 });
  if (!entry) {
    return { ok: false, source: null, presets: [], error: '这台机器上没找到 DSH 的模型目录（@earendil-works/pi-ai）' };
  }
  let all;
  try {
    all = await import(pathToFileURL(entry).href);
  } catch (e) {
    return { ok: false, source: entry, presets: [], error: `加载模型目录失败：${e?.message ?? e}` };
  }

  const providers = typeof all.builtinProviders === 'function' ? all.builtinProviders() : [];
  const presets = [];
  for (const p of providers) {
    if (!p?.id || !p?.name) continue;
    const { models, compat, total, modelBaseUrl, modelApi } = modelsOf(all, p.id);
    const baseURL = normalizeBaseUrl(p.baseUrl ?? modelBaseUrl);
    if (!baseURL || !models.length) continue;                 // 没有可填的地址/模型的厂商不进下拉框
    const endpoint = `${baseURL}/v1/chat/completions`;
    presets.push({
      id: p.id,
      name: p.name,
      baseURL,
      // 自研网关**固定**拼 /v1/chat/completions，所以把最终会请求的地址摆出来给用户核对
      // （地址形状与这个拼法不一致的厂商，一眼就能看出来）
      endpoint,
      // 地址尾部自带版本段（Z.AI 的 /paas/v4 这种）：网关再拼 /v1 就不是厂商的路径了
      pathSuspect: /\/v\d+$/i.test(baseURL),
      // 网关里 type=deepseek 才会去查 /user/balance，其余统一走 openai 兼容
      channelType: p.id === 'deepseek' ? 'deepseek' : 'openai',
      api: compat ? COMPAT_API : modelApi,
      compat,
      // 地址里带 {ACCOUNT_ID} 之类占位符的，得用户自己补
      needsTemplate: /\{[^}]+\}/.test(baseURL),
      modelCount: models.length,
      catalogCount: total,
      models,
    });
  }
  presets.sort((a, b) => a.name.localeCompare(b.name, 'en'));
  let generatedAt = null;
  try { generatedAt = all.getBuiltinModelDataGeneratedAt?.() ?? null; } catch { generatedAt = null; }
  return { ok: true, source: entry, generatedAt, presets };
}

/** 进程内缓存一次：目录跟着 DSH 安装固定，不必每轮请求都读 */
let cached = null;
export async function vendorPresetsCached(opts) {
  if (!cached) cached = loadVendorPresets(opts);
  const result = await cached;
  if (!result.ok) cached = null;      // 失败别把空结果钉死，下轮可以重试
  return result;
}
