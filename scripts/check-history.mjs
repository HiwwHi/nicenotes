/**
 * history.ts 的单元测试。
 *
 * 搜索历史是「省掉重打一遍」的小东西，但它有几条容易被忽略的约定：
 * 上限 8 条、新的排最前、重复的提到最前而不是再塞一条、空白词不进去。
 *
 * node --import tsx --test scripts/check-history.mjs
 */

import test from 'node:test';
import assert from 'node:assert/strict';

function fakeStorage(initial = {}) {
  const store = { ...initial };
  return {
    store,
    getItem: (key) => (key in store ? store[key] : null),
    setItem: (key, value) => {
      store[key] = String(value);
    },
    removeItem: (key) => {
      delete store[key];
    },
  };
}

function install(storage) {
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    writable: true,
    value: storage,
  });
}

const { readSearches, rememberSearch, clearSearches, writeSearches } = await import(
  '../web/src/lib/history.ts'
);

const KEY = 'nicenotes.searches';

/* ---------------------------------------------------------------- readSearches */

test('没存过时返回空数组', () => {
  install(fakeStorage());
  assert.deepEqual(readSearches(), []);
});

test('存了合法列表能读回来', () => {
  install(fakeStorage({ [KEY]: JSON.stringify(['probe', 'dmesg']) }));
  assert.deepEqual(readSearches(), ['probe', 'dmesg']);
});

test('存了非数组当空处理', () => {
  install(fakeStorage({ [KEY]: '"not-an-array"' }));
  assert.deepEqual(readSearches(), []);
});

test('列表里的非字符串被过滤掉', () => {
  install(fakeStorage({ [KEY]: JSON.stringify(['ok', 42, null, 'ok2']) }));
  assert.deepEqual(readSearches(), ['ok', 'ok2']);
});

test('坏 JSON 不抛错', () => {
  install(fakeStorage({ [KEY]: '{坏掉的' }));
  assert.deepEqual(readSearches(), []);
});

test('超长的存档读的时候被截到 8 条', () => {
  const many = Array.from({ length: 20 }, (_, i) => `q${i}`);
  install(fakeStorage({ [KEY]: JSON.stringify(many) }));
  assert.equal(readSearches().length, 8);
});

/* ---------------------------------------------------------------- rememberSearch */

test('新的排在最前', () => {
  install(fakeStorage());
  assert.deepEqual(rememberSearch(['a'], 'b'), ['b', 'a']);
});

test('重复的提到最前，不产生第二条', () => {
  install(fakeStorage());
  const out = rememberSearch(['a', 'b', 'c'], 'c');
  assert.deepEqual(out, ['c', 'a', 'b']);
});

test('空白词不进去', () => {
  install(fakeStorage());
  assert.deepEqual(rememberSearch(['a'], '   '), ['a']);
});

test('多余空格被压成一个', () => {
  install(fakeStorage());
  assert.deepEqual(rememberSearch([], '  a   b  '), ['a b']);
});

test('超过 8 条时最老的被挤掉', () => {
  install(fakeStorage());
  let list = [];
  for (let i = 0; i < 10; i += 1) list = rememberSearch(list, `q${i}`);
  assert.equal(list.length, 8);
  assert.equal(list[0], 'q9');
  assert.ok(!list.includes('q0'));
});

test('没有变化时返回原引用（省一次重渲染）', () => {
  install(fakeStorage());
  const original = ['a'];
  // 同样的词、同样的位置 —— 内容没变
  const out = rememberSearch(original, 'a');
  assert.equal(out, original);
});

/* ---------------------------------------------------------------- clear / write */

test('clearSearches 清掉存储', () => {
  const storage = fakeStorage({ [KEY]: JSON.stringify(['a']) });
  install(storage);
  clearSearches();
  assert.equal(storage.store[KEY], undefined);
});

test('writeSearches 覆盖整个列表', () => {
  const storage = fakeStorage();
  install(storage);
  writeSearches(['x', 'y']);
  assert.deepEqual(JSON.parse(storage.store[KEY]), ['x', 'y']);
});

test('writeSearches 也守住 8 条', () => {
  const storage = fakeStorage();
  install(storage);
  writeSearches(Array.from({ length: 20 }, (_, i) => `q${i}`));
  assert.equal(JSON.parse(storage.store[KEY]).length, 8);
});
