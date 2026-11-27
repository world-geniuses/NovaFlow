// 把「团队网关」写进 dsh profile 的 provider 配置。
//
// 实测依据（2026-10-01，在 dev profile 里用官方 UI 添加一个 provider 后 diff 得到）：
//   1) provider 配置落在 <profile>/cordis.patch.yml，合并进【已存在】的
//      `- id: llm-pi-ai` 条目的 config.providers.<route> 下；字段：baseURL / apiKeyEnv / models。
//      所以绝不能新加一个同 id 的顶层条目，只能就地合并（本文件做的就是这件事）。
//   2) 密钥不写在这里，而是 `apiKeyEnv: <REF>` 引用 $DSH_HOME/.credentials.yaml 的 refs；
//      UI 生成的名字是「路由名大写 + _API_KEY」。凭据写入走 DSH 的 credentials 服务，不手改 YAML。
//
// 本文件只做纯文本变换，便于单测；不碰网络、不碰凭据。

export const PLUGIN_ID = 'llm-pi-ai';
export const PLUGIN_NAME = '@deepseek-ai/dsh-llm-pi-ai';
export const ROUTE_ID = 'dshfleet';

const upperSnake = (s) => String(s).toUpperCase().replace(/[^A-Z0-9]+/g, '_');

/**
 * 路由名 → 凭据引用名（与 UI 同口径：OPENAI_API_KEY）。
 * 凭据存在 `$DSH_HOME/.credentials.yaml`，是**整个 DSH_HOME 共享**的、不按 profile 分，
 * 所以同一个 DSH_HOME 下跑多个已入网的 profile 时必须带上 profile 维度 ——
 * 否则两边每轮同步都在覆写同一个 ref，请求会被算到另一台设备头上。
 */
export const providerRefName = (routeId = ROUTE_ID, scope = '') =>
  `${upperSnake(routeId)}${scope ? '_' + upperSnake(scope) : ''}_API_KEY`;

const indentOf = (line) => line.match(/^\s*/)[0].length;
const isBlank = (line) => line.trim() === '';
const isComment = (line) => line.trim().startsWith('#');

/** 找到顶层 `- id: <PLUGIN_ID>` 条目的行范围 [start, end)，end 为下一个顶层条目的起始行 */
function findEntry(lines) {
  let start = lines.findIndex((l) => indentOf(l) === 0 && /^-\s+id:\s*['"]?llm-pi-ai['"]?\s*$/.test(l));
  if (start < 0) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (indentOf(lines[i]) === 0 && /^-\s/.test(lines[i])) { end = i; break; }
  }
  return { start, end };
}

/** 在条目块内找 `providers:` 的键缩进；返回 { index, indent }（`providers: {}` 也算命中） */
function findProvidersKey(lines, entry) {
  for (let i = entry.start + 1; i < entry.end; i++) {
    const t = lines[i].trim();
    if (/^providers:(\s*\{\s*\})?\s*$/.test(t)) return { index: i, indent: indentOf(lines[i]) };
  }
  return null;
}

/** 找到某个 provider 键的范围 [start, end)（含其所有子行） */
function findProviderKey(lines, providersKey, routeId) {
  const childIndent = providersKey.indent + 2;
  let start = -1;
  for (let i = providersKey.index + 1; i < lines.length; i++) {
    const line = lines[i];
    if (isBlank(line) || isComment(line)) continue;
    if (indentOf(line) <= providersKey.indent) break;          // 走出 providers 块
    if (indentOf(line) === childIndent && new RegExp(`^${routeId}:\\s*$`).test(line.trim())) { start = i; break; }
  }
  if (start < 0) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (isBlank(line) || isComment(line)) continue;
    if (indentOf(line) <= childIndent) { end = i; break; }
  }
  return { start, end };
}

/** 渲染一个 provider 块（键缩进 = providers 的子级） */
function renderProviderBlock(routeId, { baseURL, apiKeyEnv, api, models }, keyIndent) {
  const p = ' '.repeat(keyIndent);
  const p2 = ' '.repeat(keyIndent + 2);
  const p3 = ' '.repeat(keyIndent + 4);
  const p4 = ' '.repeat(keyIndent + 6);
  const out = [`${p}${routeId}:`];
  out.push(`${p2}apiKeyEnv: ${apiKeyEnv}`);
  // 自定义 route 必须显式声明协议：pi-ai 只对目录里认识的 provider 才从 id/baseURL 推断
  if (api) out.push(`${p2}api: ${api}`);
  if (baseURL) out.push(`${p2}baseURL: ${baseURL}`);
  if (models && models.length) {
    out.push(`${p2}models:`);
    for (const m of models) {
      out.push(`${p3}- id: ${m.id}`);
      if (m.name) out.push(`${p4}name: ${m.name}`);
      if (m.contextWindow) out.push(`${p4}contextWindow: ${m.contextWindow}`);
      if (m.maxTokens) out.push(`${p4}maxTokens: ${m.maxTokens}`);
      out.push(`${p4}input:`);
      for (const kind of (m.input ?? ['text'])) out.push(`${p4}  - ${kind}`);
    }
  }
  return out;
}

const isEmptyArrayDoc = (lines) => {
  const meaningful = lines.filter((l) => !isBlank(l) && !isComment(l));
  return meaningful.length === 1 && meaningful[0].trim() === '[]';
};

/** 空数组文档（新 profile 的默认内容就是 `[]`）→ 换成我们的条目，而不是追加在它后面 */
function replaceEmptyArrayDoc(lines, block) {
  const idx = lines.findIndex((l) => l.trim() === '[]' && !isComment(l));
  if (idx < 0) return null;
  lines.splice(idx, 1, ...block);
  return lines;
}

/**
 * 就地把 provider 合并进 patch 文本。
 * @returns {{ text: string, changed: boolean }}
 */
export function upsertProvider(yamlText, routeId = ROUTE_ID, fields = {}) {
  const hadTrailingNewline = yamlText.endsWith('\n');
  const lines = yamlText.split('\n');
  if (hadTrailingNewline) lines.pop();

  const entry = findEntry(lines);
  if (entry === null) {
    // 没有该插件条目：空数组文档就替换它，否则追加一个完整的顶层条目
    const block = [
      `- id: ${PLUGIN_ID}`,
      `  name: "${PLUGIN_NAME}"`,
      '  config:',
      '    providers:',
      ...renderProviderBlock(routeId, fields, 6),
    ];
    if (replaceEmptyArrayDoc(lines, block) !== null) {
      return { text: lines.join('\n') + '\n', changed: true };
    }
    const text = [...lines, ...block].join('\n') + '\n';
    return { text, changed: true };
  }

  const providersKey = findProvidersKey(lines, entry);
  if (providersKey === null) {
    // 有条目但没有 providers：在 config 下补出来（没有 config 就一并补）
    const hasConfig = lines.slice(entry.start + 1, entry.end).some((l) => indentOf(l) === 2 && l.trim() === 'config:');
    const insertAt = hasConfig ? entry.end : entry.end;
    const block = hasConfig
      ? ['    providers:', ...renderProviderBlock(routeId, fields, 6)]
      : ['  config:', '    providers:', ...renderProviderBlock(routeId, fields, 6)];
    lines.splice(insertAt, 0, ...block);
    return { text: lines.join('\n') + '\n', changed: true };
  }

  const existing = findProviderKey(lines, providersKey, routeId);
  const block = renderProviderBlock(routeId, fields, providersKey.indent + 2);
  if (existing) {
    const current = lines.slice(existing.start, existing.end).join('\n');
    if (current === block.join('\n')) return { text: yamlText, changed: false };   // 幂等
    lines.splice(existing.start, existing.end - existing.start, ...block);
  } else {
    // 空 map 标记（providers: {}）要先展开成块，否则子键会挂在 {} 后面
    if (/\{\s*\}/.test(lines[providersKey.index])) {
      lines[providersKey.index] = `${' '.repeat(providersKey.indent)}providers:`;
    }
    let insertAt = providersKey.index + 1;
    for (let i = providersKey.index + 1; i < lines.length; i++) {
      const line = lines[i];
      if (isBlank(line) || isComment(line)) { insertAt = i + 1; continue; }
      if (indentOf(line) <= providersKey.indent) break;
      insertAt = i + 1;
    }
    lines.splice(insertAt, 0, ...block);
  }
  return { text: lines.join('\n') + '\n', changed: true };
}

/** 撤销：从 patch 文本里删掉我们的 provider 块（幂等；保留原文件的末尾换行） */
export function removeProvider(yamlText, routeId = ROUTE_ID) {
  const hadTrailingNewline = yamlText.endsWith('\n');
  const lines = yamlText.split('\n');
  if (hadTrailingNewline) lines.pop();
  const entry = findEntry(lines);
  if (entry === null) return { text: yamlText, changed: false };
  const providersKey = findProvidersKey(lines, entry);
  if (providersKey === null) return { text: yamlText, changed: false };
  const target = findProviderKey(lines, providersKey, routeId);
  if (target === null) return { text: yamlText, changed: false };
  lines.splice(target.start, target.end - target.start);

  // 删掉我们这块之后，providers 可能变成空 map
  const nextMeaningful = (from) => {
    for (let i = from; i < lines.length; i++) if (!isBlank(lines[i]) && !isComment(lines[i])) return i;
    return -1;
  };
  const after = nextMeaningful(providersKey.index + 1);
  const providersEmpty = after < 0 || indentOf(lines[after]) <= providersKey.indent;
  if (providersEmpty) {
    // 条目里是否还有我们的骨架之外的内容？（id/name/config/providers 四行属于骨架）
    const skeleton = new Set(['- id:', 'name:', 'config:', 'providers:']);
    const extra = lines.slice(entry.start, entry.end).filter((l) => {
      if (isBlank(l) || isComment(l)) return false;
      const t = l.trim();
      return ![...skeleton].some((s) => t.startsWith(s));
    });
    if (extra.length === 0) {
      // 整条就是为我们的 provider 建的：一起撤掉，文档空了就还原成 []
      const entryEnd = (() => {
        for (let i = entry.start + 1; i < lines.length; i++) {
          if (indentOf(lines[i]) === 0 && /^-\s/.test(lines[i])) return i;
        }
        return lines.length;
      })();
      lines.splice(entry.start, entryEnd - entry.start);
      if (lines.filter((l) => !isBlank(l) && !isComment(l)).length === 0) {
        let last = -1;
        for (let i = 0; i < lines.length; i++) if (!isBlank(lines[i])) last = i;
        lines.splice(last + 1, 0, '[]');
      }
    } else {
      lines[providersKey.index] = `${' '.repeat(providersKey.indent)}providers: {}`;
    }
  }
  return { text: lines.join('\n') + (hadTrailingNewline ? '\n' : ''), changed: true };
}

/** 插件要记住「哪些是我写的」，撤回时据此清理 */
export function providerEntryIsManaged(yamlText, routeId = ROUTE_ID) {
  const lines = yamlText.split('\n');
  const entry = findEntry(lines);
  if (entry === null) return false;
  const providersKey = findProvidersKey(lines, entry);
  return providersKey !== null && findProviderKey(lines, providersKey, routeId) !== null;
}
