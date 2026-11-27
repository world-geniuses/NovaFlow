// 原始字节哈希及现有 Device 令牌、configVersion 的兼容性；上传/下载由 test-e2e.mjs 覆盖。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store, sha256, configVersion } from './src/store.mjs';

let pass = 0, fail = 0;
const test = (name, work) => {
  try { work(); pass++; console.log(`  ✓ ${name}`); }
  catch (e) { fail++; console.log(`  ✗ ${name}\n${e.stack}`); }
};

// 摘要由独立的 Python hashlib 计算；两份包只在非法 UTF-8 字节处不同。
test('不同 Plugin Release 按原始字节哈希，即使 UTF-8 解码后相同', () => {
  const a = Buffer.from('1f8b0800c0414243', 'hex');
  const b = Buffer.from('1f8b0800c1414243', 'hex');
  assert.equal(String(a), String(b));
  assert.equal(sha256(a), '19a0b16c101260a1bdd9b191c24629a38fccbd9a2ca3e576a3dec81ca77dadc5');
  assert.equal(sha256(b), '23036eafd3958024c466446e433538ef17665abad5f764ae3a67350749ab6542');
});

test('字符串仍按 UTF-8 哈希', () => {
  assert.equal(sha256('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(sha256('中文令牌-abc'), '9d48546086d81acf790d29b31b68a2573e1a89041a7eb77c1c0141d750ded0d8');
});

test('已有 Device 令牌哈希仍可鉴权', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'fleet-plugin-library-'));
  let store;
  try {
    store = new Store(path.join(dir, 'cp.db'));
    const member = store.insertEmployee({ name: 'Member', username: 'member-1',
      policyId: store.listPolicies()[0].id, roleId: store.memberRoleId(), gatewayUserId: 1 });
    // 用修复前保存的摘要模拟已有凭据，避免写入与查询同时变化掩盖回归。
    store.upsertDevice(member.id, 'd28bdcdf42f6a8c315bbd97addb0c1c252aa285d964848e09b1eb4f8faa5e7e0', { label: 'dev', joinKeyId: null });
    assert.equal(store.deviceByToken('device-token-abcdef').employee_id, member.id);
  } finally {
    store?.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('已有 configVersion 保持不变', () => {
  assert.equal(configVersion(
    { id: 1, username: 'member-1', quota_granted_usd: 10, role_id: 2 },
    { id: 3, model_mode: 'locked', allowed_models: '["model-a"]' },
  ), 'c2e696406f5b7a31');
});

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exitCode = fail ? 1 : 0;
