// 厂商预设回归：验证「DSH 自带的模型目录 → 渠道新增上游的预设」这段映射。
//
// 目录来自 dsh 安装里的 @earendil-works/pi-ai；本机找不到就跳过第 ③ 段（不算失败），
// 因为纯函数那两段不依赖目录。
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { loadVendorPresets, normalizeBaseUrl, findUp, findPiAiEntry, PI_AI_ENTRY } from './src/vendor-presets.mjs';

let pass = 0;
const t = (name, fn) => {
  try { fn(); console.log(`  ✓ ${name}`); pass++; }
  catch (e) { console.log(`  ✗ ${name}\n     ${e.message.split('\n')[0]}`); process.exitCode = 1; }
};

/**
 * 本机 dsh 安装里的模型目录。测试进程的 argv[1] 是测试文件自己（宿主里才是 dsh 的 bin.js），
 * 所以这里按「环境变量 → 仓库 → dsh CLI 常见安装位」找一遍，找不到就跳过第 ③ 段。
 */
function locateCatalog() {
  if (process.env.DSH_FLEET_PI_AI) return process.env.DSH_FLEET_PI_AI;
  const roots = [process.cwd(), path.join(os.homedir(), '.local/share/dsh-cli'), '/usr/local/lib/node_modules'];
  for (const root of roots) {
    const hit = findUp(root, PI_AI_ENTRY);
    if (hit) return hit;
  }
  return null;
}

console.log('① 地址规范化（网关固定拼 <base>/v1/chat/completions，所以尾巴上的 /v1 要去掉）');
t('去掉尾部的 /v1', () => assert.equal(normalizeBaseUrl('https://api.moonshot.cn/v1'), 'https://api.moonshot.cn'));
t('尾部的斜杠也去掉', () => assert.equal(normalizeBaseUrl('https://api.deepseek.com//'), 'https://api.deepseek.com'));
t('中间的版本段不能动（那是厂商自己的路径）',
  () => assert.equal(normalizeBaseUrl('https://api.z.ai/api/coding/paas/v4'), 'https://api.z.ai/api/coding/paas/v4'));
t('只去尾部的 v1，不动 v1beta 之类',
  () => assert.equal(normalizeBaseUrl('https://x.example/v1beta'), 'https://x.example/v1beta'));
t('空值给 null', () => { assert.equal(normalizeBaseUrl(null), null); assert.equal(normalizeBaseUrl(''), null); });

console.log('\n② 往上层找入口文件');
t('从子目录能往上找到', () => {
  const hit = findUp(path.join(process.cwd(), 'src'), 'package.json');
  assert.ok(hit && hit.endsWith(`${path.sep}package.json`), `实际：${hit}`);
});
t('找不到就是 null（不会死循环）', () => assert.equal(findUp('/tmp', 'no-such-file-xyz-123'), null));
t('没有任何线索时返回 null，而不是硬凑一个路径', () => {
  const saved = process.env.DSH_FLEET_PI_AI;
  delete process.env.DSH_FLEET_PI_AI;
  try { assert.equal(findPiAiEntry({ argv1: '/nonexistent/bin.js', profileDir: '/tmp/no-such-dir' }), null); }
  finally { if (saved !== undefined) process.env.DSH_FLEET_PI_AI = saved; }
});

console.log('\n③ 目录映射（依赖本机 dsh 的模型目录）');
const catalog = locateCatalog();
const result = catalog ? await loadVendorPresets({ argv1: catalog, profileDir: null }) : { ok: false, error: '本机没找到 dsh 的模型目录' };
if (!result.ok) {
  console.log(`  ⚠ 跳过：${result.error}`);
} else {
  const { presets } = result;
  console.log(`  （本机目录：${presets.length} 个厂商，${presets.filter((p) => p.compat).length} 个是 openai-completions）`);
  t('每个预设都有 id / 名称 / 地址 / 至少一个模型',
    () => presets.forEach((p) => {
      assert.ok(p.id && p.name, `缺 id/name：${JSON.stringify(p).slice(0, 80)}`);
      assert.ok(p.baseURL, `${p.id} 没有 baseURL`);
      assert.ok(p.models.length > 0, `${p.id} 没有模型`);
    }));
  t('地址尾部不再带 /v1（否则网关会拼成 /v1/v1/…）',
    () => presets.forEach((p) => assert.ok(!/\/v1$/i.test(p.baseURL), `${p.id} 残留 /v1：${p.baseURL}`)));
  t('endpoint 恰好是 baseURL + /v1/chat/completions',
    () => presets.forEach((p) => assert.equal(p.endpoint, `${p.baseURL}/v1/chat/completions`, p.id)));
  t('模型 id 在同一厂商内不重复',
    () => presets.forEach((p) => assert.equal(new Set(p.models.map((m) => m.id)).size, p.models.length, p.id)));
  t('兼容组里的厂商确实有 openai-completions 的模型（compat 不是拍出来的）',
    () => presets.filter((p) => p.compat).forEach((p) => assert.equal(p.api, 'openai-completions', p.id)));
  t('不兼容的厂商要如实报出目录里的协议名（前端据此提示「加了未必通」）',
    () => presets.filter((p) => !p.compat).forEach((p) => assert.ok(p.api && p.api !== 'openai-completions', `${p.id} 的 api=${p.api}`)));
  t('deepseek 映射成「可查余额」的 deepseek 类型，其余是 openai 兼容',
    () => {
      const ds = presets.find((p) => p.id === 'deepseek');
      if (!ds) { console.log('     （目录里没有 deepseek，跳过这条）'); return; }
      assert.equal(ds.channelType, 'deepseek');
      assert.equal(ds.baseURL, 'https://api.deepseek.com');
      for (const p of presets.filter((x) => x.compat && x.id !== 'deepseek')) assert.equal(p.channelType, 'openai', p.id);
    });
  t('地址里带 {} 占位符的被标成 needsTemplate',
    () => presets.forEach((p) => assert.equal(p.needsTemplate, /\{[^}]+\}/.test(p.baseURL), p.id)));
  t('地址自带版本段（Z.AI 的 /paas/v4 这种）被标成 pathSuspect，别的主流厂商不能误标',
    () => {
      presets.filter((p) => p.pathSuspect).forEach((p) => assert.match(p.baseURL, /\/v\d+$/i, p.id));
      for (const id of ['deepseek', 'moonshotai', 'moonshotai-cn', 'groq', 'together', 'cerebras']) {
        const p = presets.find((x) => x.id === id);
        if (p) assert.equal(p.pathSuspect, false, `${id} 被误标成 pathSuspect`);
      }
    });
}

console.log(`\n结果：${pass} 通过`);
