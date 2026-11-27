// CI workflow 的可执行契约：触发范围、测试、Compose 校验与两镜像构建缺一不可。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
let pass = 0;
let fail = 0;
const t = (name, fn) => {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    pass++;
  } catch (e) {
    console.log(`  ✗ ${name}\n     ${e.message.split('\n')[0]}`);
    fail++;
  }
};

const workflow = readFileSync(path.join(root, '.github', 'workflows', 'ci.yml'), 'utf8');

t('CI runs for pull requests and pushes to main', () => {
  assert.match(workflow, /^\s{2}pull_request:\s*$/m);
  assert.match(workflow, /^\s{2}push:\s*$/m);
  assert.match(workflow, /^\s{6}- main\s*$/m);
});

t('CI runs the full test suite on Node 24', () => {
  assert.match(workflow, /node-version: 24/);
  assert.match(workflow, /run: npm test/);
});

t('CI validates Compose without production secrets', () => {
  assert.match(workflow, /run: docker compose config --quiet/);
  assert.doesNotMatch(workflow, /secrets\./);
  for (const key of ['GATEWAY_ADMIN_TOKEN', 'CP_ADMIN_TOKEN', 'CP_SECRET', 'CP_PUBLIC_BASE', 'GATEWAY_PUBLIC_BASE']) {
    assert.match(workflow, new RegExp(`${key}:`));
  }
});

t('CI builds both production images', () => {
  assert.match(workflow, /docker build -f gateway\/Dockerfile/);
  assert.match(workflow, /docker build -f control-plane\/Dockerfile/);
});

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exitCode = fail === 0 ? 0 : 1;
