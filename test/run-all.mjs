// 统一测试入口：把每个包的 `test-*.mjs` 跑一遍，汇总「通过 / 失败」，有失败就非零退出。
//
//   node test/run-all.mjs              # 全跑
//   node test/run-all.mjs gateway      # 只跑某个包（gateway / control-plane / agent-plugin）
//
// 为什么各包的测试仍留在包内（gateway/test-*.mjs 等）：它们直接 import 隔壁的 `src/`，
// 挨着代码放，改一处就能顺手跑一处（`node gateway/test-store.mjs`）。这个目录管的统一入口与共用夹具。
import { spawn } from 'node:child_process';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PACKAGES = ['gateway', 'control-plane', 'agent-plugin', 'test'];
const only = process.argv[2] ?? null;

/** 某个包里的 test-*.mjs（按文件名排序，顺序稳定才好对比两轮结果） */
function testsOf(pkg) {
  const dir = path.join(ROOT, pkg);
  return readdirSync(dir).filter((f) => /^test-.*\.mjs$/.test(f)).sort().map((f) => path.join(dir, f));
}

/** 从测试输出里读 结果：N 通过[/ M 失败] —— 这是各包测试统一的收尾格式 */
function parseResult(out) {
  const hits = [...out.matchAll(/结果：(\d+)\s*通过(?:\s*\/\s*(\d+)\s*失败)?/g)];
  if (!hits.length) return null;
  const last = hits[hits.length - 1];
  return { pass: Number(last[1]), fail: Number(last[2] ?? 0) };
}

const runOne = (file) => new Promise((resolve) => {
  const child = spawn(process.execPath, [file], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  child.on('close', (code) => {
    const parsed = parseResult(out);
    resolve({ file: path.relative(ROOT, file), code, out, parsed });
  });
});

const targets = (only ? [only] : PACKAGES).flatMap((pkg) => testsOf(pkg).map((f) => ({ pkg, file: f })));
if (!targets.length) {
  console.error(only ? `没有这个包或它没有测试：${only}` : '没找到任何 test-*.mjs');
  process.exit(1);
}

console.log(`跑 ${targets.length} 个测试文件${only ? `（只跑 ${only}）` : ''}\n`);
let pass = 0;
let fail = 0;
const failed = [];
const byPkg = new Map();

for (const { pkg, file } of targets) {
  const rel = path.relative(ROOT, file);
  process.stdout.write(`  ${rel} … `);
  const r = await runOne(file);
  if (r.parsed) {
    pass += r.parsed.pass;
    fail += r.parsed.fail;
    const acc = byPkg.get(pkg) ?? { pass: 0, fail: 0 };
    acc.pass += r.parsed.pass;
    acc.fail += r.parsed.fail;
    byPkg.set(pkg, acc);
    console.log(`${r.parsed.pass} 通过${r.parsed.fail ? ` / ${r.parsed.fail} 失败` : ''}`);
  } else {
    // 输出里没有「结果：」这一行 —— 说明它中途崩了（语法错、端口占着…），原文打出来才好定位
    fail += 1;
    console.log(`异常退出（code=${r.code}）`);
    console.log(r.out.split('\n').slice(-12).map((l) => `      ${l}`).join('\n'));
  }
  if (r.code !== 0 || (r.parsed && r.parsed.fail > 0)) {
    failed.push(rel);
    if (r.parsed) console.log(r.out);
  }
}

console.log('\n按包汇总：');
for (const [pkg, acc] of byPkg) console.log(`  ${pkg.padEnd(14)} ${acc.pass} 通过${acc.fail ? ` / ${acc.fail} 失败` : ''}`);
console.log(`\n合计：${pass} 通过${fail ? ` / ${fail} 失败` : ''}`);
if (failed.length) {
  console.log(`失败的文件：\n  ${failed.join('\n  ')}`);
  process.exitCode = 1;
}
