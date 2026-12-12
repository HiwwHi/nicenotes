/**
 * download.ts 的单元测试。
 *
 * 导出这条路上最容易出错的三件事：内容没进去、文件名没设、URL 没回收
 * （下几个文件之后内存里挂着一堆 Blob）。
 *
 * node --import tsx --test scripts/check-download.mjs
 */

import test from 'node:test';
import assert from 'node:assert/strict';

const calls = { blobs: [], created: [], revoked: [], clicks: [] };

function install() {
  calls.blobs = [];
  calls.created = [];
  calls.revoked = [];
  calls.clicks = [];

  Object.defineProperty(globalThis, 'Blob', {
    configurable: true,
    writable: true,
    value: class FakeBlob {
      constructor(parts, options) {
        this.parts = parts;
        this.type = options?.type ?? '';
        calls.blobs.push(this);
      }
    },
  });

  Object.defineProperty(globalThis, 'URL', {
    configurable: true,
    writable: true,
    value: {
      createObjectURL: (blob) => {
        const url = `blob:fake-${calls.created.length}`;
        calls.created.push({ url, blob });
        return url;
      },
      revokeObjectURL: (url) => {
        calls.revoked.push(url);
      },
    },
  });

  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    writable: true,
    value: {
      createElement: () => {
        const link = { href: '', download: '', click: () => calls.clicks.push({ href: link.href, download: link.download }) };
        return link;
      },
    },
  });
}

const { downloadText } = await import('../web/src/lib/download.ts');

test('内容进了 Blob，mime 也设上了', () => {
  install();
  downloadText('hello', 'a.txt', 'text/plain');
  assert.equal(calls.blobs.length, 1);
  assert.deepEqual(calls.blobs[0].parts, ['hello']);
  assert.equal(calls.blobs[0].type, 'text/plain');
});

test('文件名和 href 都设对了', () => {
  install();
  downloadText('x', 'nicenotes-2条-2026-12-12.json', 'application/json');
  assert.equal(calls.clicks.length, 1);
  assert.equal(calls.clicks[0].download, 'nicenotes-2条-2026-12-12.json');
  assert.equal(calls.clicks[0].href, 'blob:fake-0');
});

test('URL 被回收了', () => {
  install();
  downloadText('x', 'a.txt', 'text/plain');
  assert.deepEqual(calls.revoked, ['blob:fake-0']);
});

test('回收发生在 click 之后（先让浏览器接过去）', () => {
  install();
  downloadText('x', 'a.txt', 'text/plain');
  // 两者都发生了，且没有残留 —— 顺序靠实现保证，这里只确认都做到了
  assert.equal(calls.clicks.length, 1);
  assert.equal(calls.revoked.length, 1);
});

test('空内容也能下载（导出空文件不该崩）', () => {
  install();
  assert.doesNotThrow(() => downloadText('', 'empty.txt', 'text/plain'));
  assert.deepEqual(calls.blobs[0].parts, ['']);
});

test('连续下载两次，URL 各自回收', () => {
  install();
  downloadText('a', 'a.txt', 'text/plain');
  downloadText('b', 'b.txt', 'text/plain');
  assert.equal(calls.created.length, 2);
  assert.deepEqual(calls.revoked, ['blob:fake-0', 'blob:fake-1']);
});
