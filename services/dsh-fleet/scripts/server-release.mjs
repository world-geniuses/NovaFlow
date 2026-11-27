import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
export const SERVER_REPOSITORY = 'Prokint/dsh-fleet';
export const SERVER_REMOTE = `ssh://git@ssh.github.com:443/${SERVER_REPOSITORY}.git`;
export const serverPath = (p) => /^(gateway\/|control-plane\/|scripts\/|deploy\/|compose\.yaml$|package\.json$)/.test(p);
export function serverFingerprint(tree) {
  const lines = tree.trim().split('\n').filter((line) => serverPath(line.slice(line.indexOf('\t') + 1))).sort();
  if (!lines.length) throw new Error('缺少网关代码');
  return createHash('sha256').update(lines.join('\n')).digest('hex');
}
export function gatewayReleases(refs) {
  return refs.trim().split('\n').flatMap((line) => {
    const match = /^([a-f0-9]{40})\s+refs\/tags\/(fleet-gateway-\d{14}-([a-f0-9]{12}))$/.exec(line);
    return match && match[1].startsWith(match[3]) ? [{ revision: match[1], version: match[2] }] : [];
  }).sort((a, b) => b.version.localeCompare(a.version));
}
export function publishServerRelease(before, { run = (args) => execFileSync('git', args, { encoding: 'utf8' }).trim(), log = console.log } = {}) {
  const revision = run(['rev-parse', 'HEAD']);
  if (!/^[a-f0-9]{40}$/.test(revision)) throw new Error('无效构建版本');
  const base = /^[a-f0-9]{40}$/.test(before || '') && !/^0+$/.test(before) ? before : run(['hash-object', '-t', 'tree', '/dev/null']);
  if (!run(['diff', '--name-only', base, revision]).split('\n').some(serverPath)) { log('仅插件或文档改动，不发布网关更新'); return null; }
  const stamp = new Date(run(['show', '-s', '--format=%cI', revision])).toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
  const version = `fleet-gateway-${stamp}-${revision.slice(0, 12)}`;
  if (!run(['tag', '--list', version])) run(['tag', version, revision]);
  if (run(['rev-parse', `refs/tags/${version}`]) !== revision) throw new Error('发布标记与构建版本不一致');
  run(['push', 'origin', `refs/tags/${version}`]);
  log(version); return version;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) publishServerRelease(process.argv[2]);
