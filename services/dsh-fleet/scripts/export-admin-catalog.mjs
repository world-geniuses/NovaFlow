// ponytail: 目录快照随发布更新；DSH 目录升级后运行此脚本重新导出。
// 导出插件使用的同一份 DSH 目录；云端只读取快照，不依赖 DSH 安装。
import { writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadVendorPresets } from '../agent-plugin/src/vendor-presets.mjs';
const catalog = await loadVendorPresets({ argv1: process.argv[2] || path.join(os.homedir(), '.local/share/dsh-cli/bin.js') });
if (!catalog.ok || !catalog.presets.length) throw new Error(catalog.error || '模型目录为空');
writeFileSync(new URL('../control-plane/src/admin/assets/vendor-presets.json', import.meta.url), JSON.stringify({
  ok: true, source: 'DSH builtin model catalog', generatedAt: catalog.generatedAt, presets: catalog.presets,
}) + '\n');
console.log(`已导出 ${catalog.presets.length} 个厂商预设`);
