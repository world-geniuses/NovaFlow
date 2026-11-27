import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const nodes = new Map();
const node = (selector) => {
  if (!nodes.has(selector)) nodes.set(selector, { textContent: '', innerHTML: '', value: '', hidden: false, open: false,
    dataset: {}, classList: { add() {}, remove() {}, toggle() {} }, setAttribute() {}, addEventListener() {},
    replaceChildren() { this.innerHTML = ''; }, showModal() { this.open = true; }, close() { this.open = false; } });
  return nodes.get(selector);
};
const context = vm.createContext({ console, URLSearchParams, AbortController, setTimeout, clearTimeout, localStorage: { getItem() { return null; } },
  document: { querySelector: node, querySelectorAll: () => [], addEventListener() {}, documentElement: { dataset: {} } },
  window: { addEventListener() {} }, location: { hash: '' }, fetch: () => new Promise(() => {}) });
vm.runInContext(readFileSync(new URL('./src/admin/app.js', import.meta.url), 'utf8'), context);
const run = (code) => vm.runInContext(code, context);
let pass = 0;
const test = async (name, work) => { await work(); pass++; console.log(`  ✓ ${name}`); };
await test('team period summaries charge cached, input and output tokens once and escape Member names', () => {
  const rows = [{ username: '<reader>', usage: { day: { usedQuota: 250000, requests: 2, buckets: { input: 10, output: 5, cacheRead: 3 } }, month: { usedQuota: 750000, requests: 8, buckets: { input: 40, output: 20, cacheRead: 12 } } } }];
  context.rows = rows;
  const day = run('usageSummary(rows, "day", {symbol:"$",quotaPerUnit:500000,rate:1})');
  assert.match(day, /\$0\.5000/); assert.match(day, /&lt;reader&gt;/); assert.doesNotMatch(day, /<reader>|\$1\.500/);
  assert.match(run('usageSummary(rows, "month", {symbol:"$",quotaPerUnit:500000,rate:1})'), /\$1\.500/);
});
await test('Member controls remain available during Gateway outage and never invent zero quota', () => {
  run('session={employeeId:1,permissions:["view","keys:write","members:write"]}; data={members:{employees:[{id:2,username:"member",name:"Member",deviceCount:1}]}, quota:{unavailable:true,error:"Gateway unavailable"}, roles:{roles:[]}};');
  const html = run('renderMembers()');
  assert.match(html, /成员与密钥管理仍可操作/); assert.match(html, /data-action="join-key"/); assert.doesNotMatch(html, /\$0\.0000/);
  run('session.permissions=["view"]');
  const readonly = run('renderMembers()');
  assert.doesNotMatch(readonly, /data-action="(join-key|set-role|reset-password|grant-quota)"/);
});
await test('closing an editor discards a late read response', async () => {
  run('session={csrf:"same"}; edit("test", "", null)');
  let resolve;
  const pending = new Promise((r) => { resolve = r; });
  context.work = () => pending;
  let rendered = false; context.render = () => { rendered = true; };
  const result = run('editorRead(work, render)');
  run('closeEditor()'); resolve({ ok: true }); await result;
  assert.equal(rendered, false);
});
await test('newer pricing reads win over slower responses in the same editor', async () => {
  run('edit("pricing", "", null)');
  let resolve;
  context.slow = () => new Promise((r) => { resolve = r; });
  const results = []; context.render = (r) => { results.push(r); };
  const first = run('editorRead(slow, render)');
  context.fast = async () => 'new'; await run('editorRead(fast, render)');
  resolve('old'); await first; assert.deepEqual(results, ['new']);
});
await test('the standalone catalog contains only normalized, unique public presets', () => {
  const catalog = JSON.parse(readFileSync(new URL('./src/admin/assets/vendor-presets.json', import.meta.url), 'utf8'));
  assert.ok(catalog.generatedAt && catalog.presets.length);
  assert.equal(new Set(catalog.presets.map((p) => p.id)).size, catalog.presets.length);
  for (const p of catalog.presets) {
    assert.equal(p.endpoint, p.baseURL + '/v1/chat/completions');
    assert.ok(p.models.length); assert.equal(new Set(p.models.map((m) => m.id)).size, p.models.length);
    assert.ok(!p.compat || p.api === 'openai-completions');
  }
  assert.doesNotMatch(JSON.stringify(catalog), /\/Users\/|apiKey|password/);
});
await test('Gateway update controls respect permission and running/available states and escape service messages', () => {
  run('session={permissions:["view","system:update"]}; data={update:{update:{enabled:true,available:false,phase:"idle",message:"<failed>",currentRevision:"a".repeat(40)}}}');
  assert.match(run('renderUpdates()'), /data-action="install-update"[^>]*disabled/);
  assert.match(run('renderUpdates()'), /&lt;failed&gt;/);
  run('data.update.update.available=true'); assert.doesNotMatch(run('renderUpdates()'), /data-action="install-update"[^>]*disabled/);
  run('data.update.update.phase="updating"'); assert.match(run('renderUpdates()'), /data-action="check-update"[^>]*disabled/);
  run('session.permissions=["view"]'); assert.doesNotMatch(run('renderUpdates()'), /data-action="(install-update|check-update)"/);
});
console.log(`结果：${pass} 通过 / 0 失败`);
