// 验证实际 npm pack 行为：files 白名单里的 Python 缓存不能随发布包带出。
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(os.tmpdir(), 'fleet-package-'));
let pass = 0, fail = 0;
try {
  const manifest = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify(manifest));
  mkdirSync(path.join(dir, 'src/scripts/__pycache__'), { recursive: true });
  for (const [file, bytes] of [
    ['src/index.js', '// source'], ['src/scripts/tool.py', '# source'], ['cordis.yml', 'fixture'],
    ['src/scripts/__pycache__/tool.cpython-312.pyc', 'compiled fixture'],
    ['src/standalone.pyc', 'compiled fixture'], ['src/standalone.pyo', 'compiled fixture'],
  ]) writeFileSync(path.join(dir, file), bytes);
  // 即使 Git 忽略这些缓存，files 白名单也会收录它们；发布规则必须显式排除。
  writeFileSync(path.join(dir, '.gitignore'), '__pycache__/\n*.pyc\n*.pyo\n');
  const npmCli = process.env.npm_execpath;
  const command = npmCli ? process.execPath : process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const args = [...(npmCli ? [npmCli] : []), 'pack', '--dry-run', '--json', '--ignore-scripts'];
  const packed = spawnSync(command, args, { cwd: dir, encoding: 'utf8', shell: !npmCli && process.platform === 'win32' });
  assert.equal(packed.status, 0, packed.stderr);
  const files = JSON.parse(packed.stdout)[0].files.map((f) => f.path);
  assert.ok(files.includes('src/index.js') && files.includes('src/scripts/tool.py') && files.includes('cordis.yml'));
  assert.ok(!files.some((file) => /(^|\/)__pycache__(\/|$)|\.py[co]$/.test(file)), `发布包含缓存：${files.join(', ')}`);
  pass++; console.log('  ✓ 实际 npm pack 保留源码并排除 Python 缓存');
} catch (e) { fail++; console.log(`  ✗ 实际 npm pack 保留源码并排除 Python 缓存\n${e.stack}`); }
finally { rmSync(dir, { recursive: true, force: true }); }
console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exitCode = fail ? 1 : 0;
