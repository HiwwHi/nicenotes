/**
 * clipboard.ts 的单元测试。
 *
 * 剪贴板是「点了复制，但什么都没进剪贴板」的经典事故现场：现代 API 在没有
 * 焦点、没有权限、或者非 https 页面下会直接抛错，得退回老接口。
 *
 * node --import tsx --test scripts/check-clipboard.mjs
 */

import test from 'node:test';
import assert from 'node:assert/strict';

function install(env) {
  // Node 22 的 navigator 是只读的全局 getter，直接赋值无效，得用 defineProperty 盖掉
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    writable: true,
    value: {
    clipboard:
      env.clipboard === 'reject'
        ? {
            writeText: () => {
              throw new Error('NotAllowedError');
            },
          }
        : env.clipboard === 'throw-sync'
          ? {
              writeText: () => {
                throw new Error('boom');
              },
            }
          : { writeText: async () => {} },
    },
  });

  const created = [];
  globalThis.document = {
    createElement: () => {
      const el = {
        value: '',
        style: {},
        setAttribute: () => {},
        select: () => {},
        remove: () => {},
      };
      created.push(el);
      return el;
    },
    body: {
      appendChild: () => {},
      removeChild: () => {},
    },
    execCommand: () => env.execResult ?? true,
  };

  return created;
}

const { writeClipboard } = await import('../web/src/lib/clipboard.ts');

test('现代 API 成功时不走退路', async () => {
  const created = install({});
  assert.equal(await writeClipboard('内容'), true);
  assert.equal(created.length, 0, '不该创建 textarea');
});

test('现代 API 抛错时退回 execCommand 并成功', async () => {
  const created = install({ clipboard: 'reject', execResult: true });
  assert.equal(await writeClipboard('内容'), true);
  assert.equal(created.length, 1, '应该建了一个临时 textarea');
});

test('退路也失败时返回 false', async () => {
  install({ clipboard: 'reject', execResult: false });
  assert.equal(await writeClipboard('内容'), false);
});

test('临时 textarea 放在视口外（不闪一下）', async () => {
  const created = install({ clipboard: 'reject', execResult: true });
  await writeClipboard('内容');
  const area = created[0];
  assert.equal(area.value, '内容');
  assert.equal(area.style.top, '-9999px');
  assert.equal(area.style.opacity, '0');
});

test('同步抛错的实现也能被 catch 住', async () => {
  // 有的实现 writeText 不是 async 函数，直接同步抛
  install({ clipboard: 'throw-sync' });
  assert.equal(await writeClipboard('内容'), true);
});

test('空字符串也算成功（粘贴空内容不报错）', async () => {
  install({});
  assert.equal(await writeClipboard(''), true);
});
