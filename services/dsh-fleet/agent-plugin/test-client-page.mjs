import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import nodeTest from 'node:test';

let passed = 0, total = 0;
const test = (name, work) => { total++; return nodeTest(name, async () => { await work(); passed++; }); };
process.on('beforeExit', () => console.log(`结果：${passed} 通过 / ${total - passed} 失败`));
const client = await readFile(new URL('./src/client/index.js', import.meta.url), 'utf8');
const tick = () => new Promise((resolve) => setImmediate(resolve));

// Render the host-registered page. Hook/browser doubles are adapters; no client code is sliced or replaced.
function mountPage(status = {}) {
  let registration, page, current, cursor, dirty = true, tree, timerId = 0;
  const instances = new Map(), timers = new Map(), effects = [], writes = [], storageWrites = [];
  let self = { ok: true, enrolled: true, revoked: false, controlPlane: 'https://team.example', deviceId: 7,
    auth: { employee: 'alice' }, permissions: ['view', 'members:write', 'keys:write'], ...status };
  let team = { ok: true, employees: [], policies: [{ id: 1, name: 'default' }], roles: [], join: { keys: [] } };
  const same = (a, b) => a && b && a.length === b.length && a.every((value, i) => Object.is(value, b[i]));
  const React = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: { ...props, children: children.flat(Infinity) } }),
    useState(initial) {
      const slot = cursor++;
      current[slot] ??= { value: typeof initial === 'function' ? initial() : initial };
      const entry = current[slot];
      return [entry.value, (value) => { const next = typeof value === 'function' ? value(entry.value) : value;
        if (!Object.is(next, entry.value)) { entry.value = next; dirty = true; } }];
    },
    useRef(initial) { const slot = cursor++; current[slot] ??= { current: initial }; return current[slot]; },
    useCallback(callback, deps) { const slot = cursor++; if (!same(current[slot]?.deps, deps)) current[slot] = { deps, callback }; return current[slot].callback; },
    useMemo(factory, deps) { const slot = cursor++; if (!same(current[slot]?.deps, deps)) current[slot] = { deps, value: factory() }; return current[slot].value; },
    useEffect(callback, deps) { const slot = cursor++, owner = current;
      if (!same(owner[slot]?.deps, deps)) {
        const cleanup = owner[slot]?.cleanup;
        owner[slot] = { deps };
        effects.push(() => { cleanup?.(); owner[slot].cleanup = callback(); });
      }
    },
  };
  const environment = {
    window: { __ModuleLoader__: { load: (value) => { registration = value; } },
      setInterval: (callback) => { timers.set(++timerId, callback); return timerId; },
      clearInterval: (id) => timers.delete(id), setTimeout: () => 0 },
    document: { body: {}, head: null }, MutationObserver: class { observe() {} disconnect() {} },
    getComputedStyle: () => ({ colorScheme: 'light' }), requestAnimationFrame: () => 1, cancelAnimationFrame() {},
    localStorage: { getItem: () => null, setItem: (...args) => storageWrites.push(args) },
    fetch: async (url, options) => {
      let data;
      if (url.endsWith('/status')) data = self;
      else if (url.endsWith('/admin/team')) data = team;
      else if (url.endsWith('/admin/action')) {
        const body = JSON.parse(options.body); writes.push(body);
        if (body.action === 'create-employee') {
          const employee = { id: 42, username: body.username, role_id: 1 };
          team = { ...team, employees: [...team.employees, employee] }; data = { ok: true, result: { employee } };
        } else {
          const key = { id: 8, employee_id: 42, token: 'DFK1-page-test' };
          team = { ...team, join: { keys: [key] } }; data = { ok: true, result: { key } };
        }
      } else data = { ok: true, plugins: [] };
      return { ok: true, json: async () => data };
    },
  };
  vm.runInNewContext(client, environment);
  registration.factory((id) => { assert.equal(id, 'react'); return React; }).apply({ slots: {
    inject: (_slot, callback) => callback(), register: (descriptor, component) => { if (descriptor.name === 'settings.section') page = component; },
  } });
  function render(node, path, used) {
    if (Array.isArray(node)) return node.map((child, i) => render(child, `${path}.${i}`, used));
    if (!node || typeof node !== 'object') return node;
    const identity = `${path}:${node.props?.key || ''}`;
    if (typeof node.type === 'function') {
      used.add(identity); if (!instances.has(identity)) instances.set(identity, []);
      current = instances.get(identity); cursor = 0;
      return render(node.type(node.props), `${identity}.child`, used);
    }
    return { ...node, props: { ...node.props, children: render(node.props.children, identity, used) } };
  }
  function redraw() {
    for (let turn = 0; dirty && turn < 20; turn++) {
      dirty = false; const used = new Set(); tree = render(React.createElement(page), 'root', used);
      for (const [key, slots] of instances) if (!used.has(key)) { for (const slot of slots) slot?.cleanup?.(); instances.delete(key); }
      while (effects.length) effects.shift()();
    }
    assert.equal(dirty, false, 'render must settle');
  }
  const nodes = () => { const all = []; const walk = (node) => { if (Array.isArray(node)) return node.forEach(walk);
    if (node && typeof node === 'object') { all.push(node); walk(node.props.children); } }; walk(tree); return all; };
  const text = (node) => Array.isArray(node) ? node.map(text).join('') : node && typeof node === 'object' ? text(node.props.children) : node == null ? '' : String(node);
  const button = (label) => { const result = nodes().find((node) => node.type === 'button' && (node.props['aria-label'] === label || text(node) === label)); assert.ok(result, `button ${label}`); return result; };
  return {
    async settle() { for (let i = 0; i < 5; i++) { redraw(); await tick(); } redraw(); },
    click: (label) => button(label).props.onClick({ currentTarget: {} }),
    type: (placeholder, value) => { const input = nodes().find((node) => node.type === 'input' && node.props.placeholder === placeholder); assert.ok(input, placeholder); input.props.onChange({ target: { value } }); },
    text: () => text(tree), nodes, writes, storageWrites,
    switchMember: (username) => { self = { ...self, auth: { employee: username } }; for (const callback of [...timers.values()]) callback(); },
    unmount() { for (const slots of instances.values()) for (const slot of slots) slot?.cleanup?.(); instances.clear(); },
  };
}

test('join page accepts NovaFlow account credentials and a control plane address', async () => {
  const page = mountPage({ enrolled: false, revoked: false, auth: null });
  await page.settle();
  page.type('用户名或邮箱', 'alice');
  page.type('NovaFlow 账号密码', 'secret');
  page.type('https://cp.example.com', 'https://cp.example.com');
  await page.click('接入');
  await page.settle();
  assert.match(page.text(), /已接入/);
  assert.equal(page.storageWrites.length, 0);
  page.unmount();
});

test('team settings renders a top navigation without a nested sidebar or appearance page', async () => {
  const page = mountPage(); await page.settle();
  assert.ok(page.nodes().some((node) => node.props?.className === 'fl-topnav'));
  assert.equal(page.nodes().some((node) => typeof node.props?.className === 'string' && node.props.className.includes('fl-sidebar')), false);
  assert.doesNotMatch(page.text(), /外观管理/);
  page.unmount();
});

test('host page creates a Member and retains Join Key delivery across navigation', async () => {
  const page = mountPage(); await page.settle(); page.click('成员与设备'); await page.settle();
  page.type('如 zhangsan（会被规范成 a-z0-9_-）', 'new-member'); await page.settle();
  await page.click('新增成员并签发密钥'); await page.settle();
  assert.deepEqual(page.writes.map((body) => body.action), ['create-employee', 'create-gateway-key']);
  assert.match(page.text(), /DFK1-page-test/);
  page.click('团队概览'); await page.settle(); assert.match(page.text(), /DFK1-page-test/);
  page.click('成员与设备'); await page.settle(); assert.match(page.text(), /DFK1-page-test/);
  assert.equal(page.storageWrites.length, 0);
  page.unmount();
});

test('host page clears previous Member credentials on the next status refresh', async () => {
  const page = mountPage(); await page.settle(); page.click('成员与设备'); await page.settle();
  page.type('如 zhangsan（会被规范成 a-z0-9_-）', 'new-member'); await page.settle();
  await page.click('新增成员并签发密钥'); await page.settle();
  page.switchMember('bob'); await page.settle();
  // Snapshot keys remain available to an authorized Member, but the prior delivery/reveal is cleared.
  assert.doesNotMatch(page.text(), /DFK1-page-test/);
  assert.match(page.text(), /bob/); page.unmount();
});

test('gateway quota keeps full amounts separate from its bounded usage meter', async () => {
  for (const scenario of [
    { quota: { grantedQuota: 5000000, usedQuota: 1250000, remainingQuota: 3750000 }, currency: { symbol: '$', quotaPerUnit: 500000 },
      amounts: ['$7.500', '$2.500', '$10.000'], percent: '25.0%', meter: 25 },
    { quota: { grantedQuota: 0, usedQuota: 0, remainingQuota: 0, exhausted: true },
      amounts: ['0 quota', '0 quota', '0 quota'], percent: '未发额度', meter: 0, exhausted: true },
    { quota: { grantedQuota: 100, usedQuota: 120, remainingQuota: -20, exhausted: true },
      amounts: ['-20 quota', '120 quota', '100 quota'], percent: '120.0%', meter: 100, exhausted: true },
    { quota: { grantedQuota: 9999999999, usedQuota: 1, remainingQuota: 9999999998 },
      amounts: ['9999999998 quota', '1 quota', '9999999999 quota'], percent: '0.00%', meter: 1 / 9999999999 * 100 },
  ]) {
    const page = mountPage({ quota: scenario.quota, currency: scenario.currency });
    await page.settle(); page.click('模型网关'); await page.settle();
    const quota = page.nodes().find((node) => node.props.className === 'fl-quota');
    assert.ok(quota, 'quota details are rendered');
    const amounts = page.nodes().filter((node) => node.type === 'dd').map((node) => node.props.children.join(''));
    assert.deepEqual(amounts, scenario.amounts);
    assert.equal(page.nodes().some((node) => node.props.className === 'fl-ringset'), false);
    const meter = page.nodes().find((node) => node.props.role === 'meter');
    assert.equal(meter.props['aria-valuenow'], scenario.meter);
    assert.equal(meter.props['aria-valuetext'], scenario.percent);
    assert.equal(page.text().includes('额度已用尽'), Boolean(scenario.exhausted));
    assert.deepEqual(page.writes, []); page.unmount();
  }
  const page = mountPage(); await page.settle(); page.click('模型网关'); await page.settle();
  assert.match(page.text(), /控制面还没下发额度/);
  assert.equal(page.nodes().some((node) => node.props.role === 'meter'), false);
  page.unmount();
});
