// Provider 的应用与撤回共用这个 module；目录、凭据和完成记录留在同一个 implementation。
import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { providerRefName, removeProvider, ROUTE_ID, upsertProvider } from './dsh-apply.mjs';

const initial = () => ({ phase: 'pending', appliedVersion: null, appliedAt: null, models: [],
  catalog: null, modelsStale: false, catalogError: null, baseUrl: null });
const strings = (value) => Array.isArray(value) && value.every((item) => typeof item === 'string');

function replaceFile(filename, text, options) {
  const temporary = `${filename}.${randomUUID()}.tmp`;
  try { writeFileSync(temporary, text, options); renameSync(temporary, filename); }
  finally { rmSync(temporary, { force: true }); }
}

/**
 * profile 是宿主确定的落点；credentials 与目录 HTTP 在真实宿主和 tests 上使用同一个 seam。
 * appliedVersion 只属于此 profile 的完成记录，不能取自安装级入网凭据里的旧同名字段。
 */
export function createProviderApplication({ profile, getCredentials, fetchImpl = (...args) => fetch(...args) }) {
  const ref = providerRefName(ROUTE_ID, profile.name);
  const statePath = profile.dir ? path.join(profile.dir, '.dsh-fleet-provider.json') : null;
  let scope = null, state = initial(), work = Promise.resolve();
  const serial = (run) => {
    const next = work.then(run);
    work = next.catch(() => {});
    return next;
  };

  const target = (enrollment) => {
    const config = enrollment.policy?.config ?? enrollment.config ?? {};
    const baseUrl = (config.proxyBaseUrl ?? enrollment.gateway.baseUrl).replace(/\/+$/, '');
    // Enroll 可保留 Device ID 却轮换凭据；缓存不能跨 Member、令牌或 Gateway 地址使用。
    const scope = createHash('sha256').update(JSON.stringify([
      enrollment.controlPlane, enrollment.deviceToken, enrollment.gateway.apiKey, baseUrl,
    ])).digest('hex');
    return { config, baseUrl, scope };
  };

  function restored(next) {
    const empty = initial();
    if (!next || !statePath) return empty;
    let stored;
    try { stored = JSON.parse(readFileSync(statePath, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT' || error instanceof SyntaxError) return empty; throw error; }
    if (!stored || stored.scope !== next || !strings(stored.catalog) || !strings(stored.models)) return empty;
    const confirmed = typeof stored.appliedVersion === 'string' && typeof stored.appliedAt === 'string'
      && typeof stored.baseUrl === 'string';
    return { ...empty, catalog: stored.catalog,
      ...(confirmed ? { phase: 'applied', appliedVersion: stored.appliedVersion, appliedAt: stored.appliedAt,
        models: stored.models, baseUrl: stored.baseUrl } : {}) };
  }

  function persist(next) {
    replaceFile(statePath, JSON.stringify({ scope, catalog: next.catalog, models: next.models,
      appliedVersion: next.appliedVersion, appliedAt: next.appliedAt, baseUrl: next.baseUrl }) + '\n', { mode: 0o600 });
  }

  const status = (enrollment) => {
    const next = enrollment && !enrollment.revoked ? target(enrollment).scope : null;
    // 状态读取不能重置尚在等待目录／凭据的应用；另一个 CLI 可能刚写入新入网身份。
    let observed;
    try { observed = next === scope ? state : restored(next); }
    catch (error) { observed = { ...initial(), phase: 'failed', error: String(error.message ?? error) }; }
    return { ...observed, ref, models: [...observed.models], catalog: observed.catalog === null ? null : [...observed.catalog] };
  };

  return {
    status,
    apply(enrollment) { return serial(async () => {
      if (!profile.dir || !profile.patchPath) throw new Error('定位不到正在运行的 profile 目录，无法应用 Provider');
      const { config, baseUrl, scope: nextScope } = target(enrollment);
      if (scope !== nextScope) {
        const next = restored(nextScope);
        scope = nextScope; state = next;
      }
      let catalogError = null, catalog = null;
      try {
        const response = await fetchImpl(`${baseUrl.replace(/\/v1$/, '')}/v1/models`, {
          signal: AbortSignal.timeout(10000), headers: { authorization: `Bearer ${enrollment.gateway.apiKey}` },
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const body = await response.json();
        // 任一畸形条目都使整份目录无效；不能过滤后把它误记成真实空目录。
        if (!Array.isArray(body?.data) || !body.data.every((model) =>
          typeof model?.id === 'string' && model.id.trim().length > 0)) {
          throw new Error('Gateway 模型目录格式无效');
        }
        catalog = [...new Set(body.data.map((model) => model.id))];
      } catch (error) {
        catalogError = String(error.message ?? error);
      }
      if (catalog !== null) {
        // 目录成功独立于 Provider 写入成功；落盘失败则不能伪装成目录回退。
        try { persist({ ...state, catalog }); state.catalog = catalog; }
        catch (error) { state.phase = 'failed'; throw error; }
      }
      state.modelsStale = catalogError !== null;
      state.catalogError = catalogError;
      if (state.catalog === null) {
        state.phase = 'pending';
        return { ...status(enrollment), applied: false, providerChanged: false,
          note: `Gateway 模型目录暂不可用，等待重试：${catalogError}` };
      }

      const models = config.modelMode === 'free' ? state.catalog
        : (config.allowedModels ?? []).filter((id) => state.catalog.includes(id));
      try {
        const latest = existsSync(profile.patchPath) ? readFileSync(profile.patchPath, 'utf8') : '';
        const result = upsertProvider(latest, ROUTE_ID, {
          baseURL: baseUrl, apiKeyEnv: ref, api: config.api ?? 'openai-completions',
          models: models.map((id) => ({ id, name: id, input: ['text'] })),
        });
        if (result.changed) {
          if (latest !== '') copyFileSync(profile.patchPath, `${profile.patchPath}.fleet-bak`);
          replaceFile(profile.patchPath, result.text);
        }
        await getCredentials().set(ref, enrollment.gateway.apiKey);
        const completed = { ...state, phase: 'applied', models, baseUrl,
          appliedVersion: enrollment.configVersion ?? enrollment.appliedVersion ?? null,
          appliedAt: new Date().toISOString() };
        persist(completed);
        state = completed;
        return { ...status(enrollment), applied: true, providerChanged: result.changed };
      } catch (error) { state.phase = 'failed'; throw error; }
    }); },
    withdraw() { return serial(async () => {
      if (!profile.patchPath) throw new Error('定位不到正在运行的 profile，无法撤回 Provider');
      // 即使凭据清理失败，重启也不能把这份旧目录和完成记录恢复成已应用。
      state = { ...initial(), phase: 'removed' };
      if (statePath) rmSync(statePath, { force: true });
      let changed = false;
      if (existsSync(profile.patchPath)) {
        const result = removeProvider(readFileSync(profile.patchPath, 'utf8'), ROUTE_ID);
        if (result.changed) { replaceFile(profile.patchPath, result.text); changed = true; }
      }
      const credentials = getCredentials();
      if (!credentials?.unset) throw new Error('DSH credentials 尚不能删除凭据，清理将在下轮重试');
      await credentials.unset(ref);
      return changed;
    }); },
  };
}
