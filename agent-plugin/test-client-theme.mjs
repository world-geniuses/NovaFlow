import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import nodeTest from 'node:test';
let passed = 0, total = 0;
const test = (name, work) => { total++; return nodeTest(name, () => { work(); passed++; }); };
process.on('beforeExit', () => console.log(`结果：${passed} 通过 / ${total - passed} 失败`));
import vm from 'node:vm';

// Exercise the shipped classic-script hook without booting DSH or a Control Plane.
const client = await readFile(new URL('./src/client/index.js', import.meta.url), 'utf8');
const start = client.indexOf('    function useFleetTheme(');
const end = client.indexOf('    // ── 基础件', start);
assert.ok(start >= 0 && end > start, 'The actual theme hook must be present');

function mountTheme({ scheme = 'light', label = '#0f1115' } = {}) {
  const html = { parentElement: null };
  const head = { parentElement: html };
  const body = { parentElement: html };
  const host = { parentElement: body };
  const root = { parentElement: host, appendChild() {} };
  const observers = [];
  const effects = [];
  const frames = new Map();
  let state, frameId = 0, currentScheme = scheme, currentLabel = label;
  const mq = { matches: false, addEventListener() {}, removeEventListener() {} };
  const context = {
    root,
    React: {
      useCallback: (callback) => callback,
      useState: (initial) => { state = initial; return [state, (next) => { state = next; }]; },
      useEffect: (effect) => effects.push(effect),
    },
    document: { documentElement: html, head, body, createElement: () => ({ style: {}, remove() {} }) },
    window: { matchMedia: () => mq },
    MutationObserver: class {
      constructor(callback) { this.callback = callback; this.targets = []; observers.push(this); }
      observe(target, options) { this.targets.push({ target, options }); }
      disconnect() { this.targets = []; }
    },
    requestAnimationFrame: (callback) => { frames.set(++frameId, callback); return frameId; },
    cancelAnimationFrame: (id) => frames.delete(id),
    getComputedStyle: (element) => {
      const raw = element.style?.color || currentLabel;
      const hex = raw.match(/^#([\da-f]{6})$/i);
      const color = hex ? `rgb(${[0, 2, 4].map((offset) => parseInt(hex[1].slice(offset, offset + 2), 16)).join(', ')})` : raw;
      return { colorScheme: currentScheme, color, getPropertyValue: () => currentLabel };
    },
  };
  vm.runInNewContext(`${client.slice(start, end)}\nuseFleetTheme({ current: root });`, context);
  const cleanup = effects.map((effect) => effect());
  const flush = () => { for (const [id, callback] of [...frames]) { frames.delete(id); callback(); } };
  flush();
  return {
    get theme() { return state; },
    change(scheme, label, target) {
      currentScheme = scheme; currentLabel = label;
      for (const observer of observers) {
        if (observer.targets.some((entry) => entry.target === { head, host, html, body }[target])) {
          observer.callback([{ type: target === 'head' ? 'childList' : 'attributes' }]);
        }
      }
      flush();
    },
    unmount() { cleanup.forEach((fn) => fn?.()); },
    get activeObservers() { return observers.filter((observer) => observer.targets.length).length; },
  };
}

test('follow DSH updates when the host replaces its theme stylesheet', () => {
  const mounted = mountTheme();
  mounted.change('dark', '#f9fafb', 'head');
  assert.equal(mounted.theme, 'dark');
  mounted.change('light', '#0f1115', 'head');
  assert.equal(mounted.theme, 'cloud');
  mounted.unmount();
  assert.equal(mounted.activeObservers, 0);
});

test('follow DSH uses its declared color scheme even if label tokens are stale', () => {
  const mounted = mountTheme({ scheme: 'dark', label: '#0f1115' });
  assert.equal(mounted.theme, 'dark');
  mounted.change('light', '#f9fafb', 'host');
  assert.equal(mounted.theme, 'cloud');
  mounted.unmount();
});

test('hosts without color-scheme still follow resolved label colors', () => {
  const mounted = mountTheme({ scheme: 'normal', label: '#f9fafb' });
  assert.equal(mounted.theme, 'dark');
  mounted.change('normal', '#0f1115', 'head');
  assert.equal(mounted.theme, 'cloud');
  mounted.unmount();
});
