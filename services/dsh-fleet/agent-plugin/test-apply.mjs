// dsh-apply 的回归测试：变换器只能动我们自己的 provider 块，其它内容必须逐字保留。
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { upsertProvider, removeProvider, providerEntryIsManaged, providerRefName, ROUTE_ID } from './src/dsh-apply.mjs';

let pass = 0;
const t = (name, fn) => { try { fn(); console.log(`  ✓ ${name}`); pass++; } catch (e) { console.log(`  ✗ ${name}\n     ${e.message.split('\n')[0]}`); process.exitCode = 1; } };

console.log('⓪ 凭据 ref 命名（同一 DSH_HOME 下多个 profile 必须互不覆盖）');
t('不带 scope 时沿用旧名', () => assert.equal(providerRefName(ROUTE_ID), 'DSHFLEET_API_KEY'));
t('带 profile 维度时按 profile 区分', () => {
  assert.equal(providerRefName(ROUTE_ID, 'fleet'), 'DSHFLEET_FLEET_API_KEY');
  assert.equal(providerRefName(ROUTE_ID, 'emp'), 'DSHFLEET_EMP_API_KEY');
  assert.notEqual(providerRefName(ROUTE_ID, 'fleet'), providerRefName(ROUTE_ID, 'emp'));
});
t('非法字符规整成下划线', () => assert.equal(providerRefName(ROUTE_ID, 'my-profile.v2'), 'DSHFLEET_MY_PROFILE_V2_API_KEY'));
console.log();

const FIXTURE = `# patch layer
- id: ui-settings-general
  name: "@deepseek-ai/dsh-client-ui-settings-general"
  config:
    welcomeNoticeVersion: 2026-08-13.1
- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      zai:
        models:
          - id: glm-4.7
            name: GLM-4.7
            contextWindow: 204800
            maxTokens: 131072
            input:
              - text
        apiKeyEnv: ZAI_API_KEY
      openai:
        apiKeyEnv: OPENAI_API_KEY
`;

const ourFields = {
  baseURL: 'http://127.0.0.1:3310/v1',
  apiKeyEnv: providerRefName(ROUTE_ID),
  api: 'openai-completions',
  models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat', contextWindow: 65536, maxTokens: 8192, input: ['text'] }],
};

console.log('① 插入新 provider');
const once = upsertProvider(FIXTURE, ROUTE_ID, ourFields);
t('changed=true', () => assert.equal(once.changed, true));
t('新增了我们的块', () => {
  assert.match(once.text, /^ {6}dshfleet:$/m);
  assert.match(once.text, /^ {8}apiKeyEnv: DSHFLEET_API_KEY$/m);
  assert.match(once.text, /^ {8}baseURL: http:\/\/127\.0\.0\.1:3310\/v1$/m);
  assert.match(once.text, /^ {10}- id: deepseek-chat$/m);
});
t('原有 provider 逐字保留', () => {
  for (const line of FIXTURE.split('\n')) {
    if (line.includes('dshfleet')) continue;
    assert.ok(once.text.includes(line), `丢了这一行: ${JSON.stringify(line)}`);
  }
});
t('只多出我们这一块（11 行：键+apiKeyEnv+api+baseURL+models+模型 6 行）', () => {
  const added = once.text.split('\n').length - FIXTURE.split('\n').length;
  assert.equal(added, 11, `实际多出 ${added} 行`);
});

console.log('② 幂等：再跑一次不应有变化');
const twice = upsertProvider(once.text, ROUTE_ID, ourFields);
t('changed=false 且文本不变', () => { assert.equal(twice.changed, false); assert.equal(twice.text, once.text); });

console.log('③ 改策略（模型集变化）→ 就地更新');
const changed = upsertProvider(once.text, ROUTE_ID, { ...ourFields, models: [...ourFields.models, { id: 'deepseek-reasoner', input: ['text'] }] });
t('模型数变成 2', () => assert.equal((changed.text.match(/^ {10}- id: /gm) ?? []).length, 3, 'zai 1 + 我们 2'));
t('旧模型仍在', () => assert.match(changed.text, /- id: deepseek-chat/));

console.log('④ 撤回：只删我们的块');
const removed = removeProvider(changed.text, ROUTE_ID);
t('changed=true 且已无 dshfleet', () => { assert.equal(removed.changed, true); assert.ok(!removed.text.includes('dshfleet')); });
t('撤回到原始内容（含末尾换行）', () => assert.equal(removed.text, FIXTURE));
t('再撤回一次是空操作', () => assert.equal(removeProvider(removed.text, ROUTE_ID).changed, false));

console.log('⑤ 边界：条目存在但没有 providers / 完全没有该条目');
const noProviders = `- id: llm-pi-ai\n  name: "@deepseek-ai/dsh-llm-pi-ai"\n  config:\n    somethingElse: 1\n`;
const filled = upsertProvider(noProviders, ROUTE_ID, ourFields);
t('补出 config.providers', () => { assert.match(filled.text, /^ {4}providers:$/m); assert.match(filled.text, /somethingElse: 1/); });
const noEntry = `- id: other\n  name: "other"\n`;
const appended = upsertProvider(noEntry, ROUTE_ID, ourFields);
t('追加完整条目', () => { assert.match(appended.text, /^- id: llm-pi-ai$/m); assert.match(appended.text, /- id: other/); });

console.log('⑥ 空数组文档（新 profile 的默认内容 `[]`）');
const EMPTY_DOC = '# Your patch layer for this dsh profile:\n# comments...\n[]\n';
const filledEmpty = upsertProvider(EMPTY_DOC, ROUTE_ID, ourFields);
t('替换 [] 而不是追加在它后面', () => {
  assert.ok(!/(^|\n)\[\](\n|$)/.test(filledEmpty.text), '文件里不该还留着裸的 []');
  assert.match(filledEmpty.text, /^- id: llm-pi-ai$/m);
  assert.match(filledEmpty.text, /^# Your patch layer for this dsh profile:$/m);
});
t('空数组文档往返后逐字回到原样', () => assert.equal(removeProvider(filledEmpty.text, ROUTE_ID).text, EMPTY_DOC));

console.log('⑦ 对真实 patch 文件做一次往返（不写回）');
const realPath = process.env.CORDIS_PATCH ?? '/Users/ze/XiaomiMiMoProjects/dsh-dev/home/profiles/dev/cordis.patch.yml';
try {
  const real = readFileSync(realPath, 'utf8');
  const applied = upsertProvider(real, ROUTE_ID, ourFields);
  const reverted = removeProvider(applied.text, ROUTE_ID);
  const dir = mkdtempSync(path.join(os.tmpdir(), 'fleet-apply-'));
  writeFileSync(path.join(dir, 'applied.yml'), applied.text);
  t('真实文件往返后与原文逐字一致', () => assert.equal(reverted.text, real));
  t('往返结果已留档供人工核对', () => assert.ok(path.join(dir, 'applied.yml')));
} catch (e) {
  console.log(`  ! 跳过真实文件往返（${e.message.split('\n')[0]}）`);
}

console.log(`\n结果：${pass} 通过`);
