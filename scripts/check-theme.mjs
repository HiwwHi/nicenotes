/**
 * theme.ts 的单元测试。
 *
 * 这一层管「深浅色怎么定的」。错的话不会崩，但会出现「选了深色、刷新后
 * 又变回浅色」这种让人怀疑设置没保存的问题。
 *
 * 在 node 里跑需要给 localStorage / window / document 打桩 —— 这个模块只在
 * 函数体里用它们，import 的时候不碰，所以可以在 import 之后再造。
 *
 * node --import tsx --test scripts/check-theme.mjs
 */

import test from 'node:test';
import assert from 'node:assert/strict';

/** 一个最小的 localStorage 桩 */
function fakeStorage(initial = {}) {
  const store = { ...initial };
  return {
    store,
    getItem: (key) => (key in store ? store[key] : null),
    setItem: (key, value) => {
      store[key] = String(value);
    },
  };
}

function install(env) {
  globalThis.localStorage = env.storage ?? fakeStorage();
  globalThis.window = {
    matchMedia: () => ({ matches: env.prefersDark ?? false }),
  };
  const attributes = new Map();
  globalThis.document = {
    documentElement: {
      setAttribute: (name, value) => attributes.set(name, value),
      getAttribute: (name) => attributes.get(name) ?? null,
    },
    querySelector: () => null,
  };
  return attributes;
}

const { readTheme, applyTheme, systemPrefersDark } = await import('../web/src/lib/theme.ts');

/* ---------------------------------------------------------------- readTheme */

test('没存过的时候是 auto', () => {
  install({});
  assert.equal(readTheme(), 'auto');
});

test('存了 light / dark / auto 都能读回来', () => {
  for (const value of ['light', 'dark', 'auto']) {
    install({ storage: fakeStorage({ 'nicenotes.theme': value }) });
    assert.equal(readTheme(), value);
  }
});

test('存了乱七八糟的值按 auto 处理', () => {
  install({ storage: fakeStorage({ 'nicenotes.theme': 'rainbow' }) });
  assert.equal(readTheme(), 'auto');
});

test('localStorage 抛错（无痕模式）时不炸，退回 auto', () => {
  globalThis.localStorage = {
    getItem: () => {
      throw new Error('SecurityError');
    },
    setItem: () => {},
  };
  globalThis.window = { matchMedia: () => ({ matches: false }) };
  globalThis.document = { documentElement: { setAttribute: () => {} }, querySelector: () => null };
  assert.equal(readTheme(), 'auto');
});

/* ---------------------------------------------------------------- systemPrefersDark */

test('systemPrefersDark 跟着系统走', () => {
  install({ prefersDark: true });
  assert.equal(systemPrefersDark(), true);
  install({ prefersDark: false });
  assert.equal(systemPrefersDark(), false);
});

/* ---------------------------------------------------------------- applyTheme */

test('applyTheme 写对 data-theme（显式）', () => {
  const attributes = install({ prefersDark: true });
  applyTheme('light');
  assert.equal(attributes.get('data-theme'), 'light');
});

test('applyTheme 在 auto 下用系统偏好', () => {
  const attributes = install({ prefersDark: true });
  applyTheme('auto');
  assert.equal(attributes.get('data-theme'), 'dark');

  const light = install({ prefersDark: false });
  applyTheme('auto');
  assert.equal(light.get('data-theme'), 'light');
});

test('applyTheme 把选择存下来', () => {
  const storage = fakeStorage();
  install({ storage });
  applyTheme('dark');
  assert.equal(storage.store['nicenotes.theme'], 'dark');
});

test('applyTheme 存的是选项本身（auto 不存成 dark）', () => {
  // 如果 auto 下把「当前实际是深色」存进去，下次系统切成浅色就跟不上了
  const storage = fakeStorage();
  install({ storage, prefersDark: true });
  applyTheme('auto');
  assert.equal(storage.store['nicenotes.theme'], 'auto');
});

test('applyTheme 在 localStorage 写不进去时不抛错', () => {
  globalThis.localStorage = {
    getItem: () => null,
    setItem: () => {
      throw new Error('QuotaExceededError');
    },
  };
  globalThis.window = { matchMedia: () => ({ matches: false }) };
  const attributes = new Map();
  globalThis.document = {
    documentElement: { setAttribute: (n, v) => attributes.set(n, v) },
    querySelector: () => null,
  };
  assert.doesNotThrow(() => applyTheme('dark'));
  assert.equal(attributes.get('data-theme'), 'dark');
});

/* ---------------------------------------------------------------- theme-color */

test('applyTheme 顺手改 meta[name=theme-color]', () => {
  const attrs = new Map();
  globalThis.localStorage = fakeStorage();
  globalThis.window = { matchMedia: () => ({ matches: false }) };
  const meta = { content: '', setAttribute: (k, v) => { meta.content = v; } };
  globalThis.document = {
    documentElement: { setAttribute: (n, v) => attrs.set(n, v) },
    querySelector: (sel) => (sel.includes('theme-color') ? meta : null),
  };

  applyTheme('dark');
  assert.equal(meta.content, '#14130F');
  applyTheme('light');
  assert.equal(meta.content, '#F7F4EE');
});

test('meta 不存在时不抛错', () => {
  globalThis.localStorage = fakeStorage();
  globalThis.window = { matchMedia: () => ({ matches: false }) };
  globalThis.document = {
    documentElement: { setAttribute: () => {} },
    querySelector: () => null,
  };
  assert.doesNotThrow(() => applyTheme('dark'));
});
