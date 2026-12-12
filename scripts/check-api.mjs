/**
 * api.ts 的单元测试。
 *
 * 这一层把「网络上的各种失败」翻译成能看懂的话：服务端说没登录、连不上、
 * 等太久。翻译错了不会崩，只会让用户看着一句「请求失败（500）」发呆。
 *
 * 通过 api.health() 走一遍完整链路，给 fetch 打桩。
 *
 * node --import tsx --test scripts/check-api.mjs
 */

import test from 'node:test';
import assert from 'node:assert/strict';

let lastRequest = null;

function installFetch(handler) {
  lastRequest = null;
  Object.defineProperty(globalThis, 'fetch', {
    configurable: true,
    writable: true,
    value: async (url, init) => {
      lastRequest = { url: String(url), init };
      return handler(url, init);
    },
  });
}

const ok = (body) => ({
  ok: true,
  status: 200,
  json: async () => body,
});

const fail = (status, body) => ({
  ok: false,
  status,
  json: async () => body,
});

const { api, ApiError, hasBackend } = await import('../web/src/lib/api.ts');

test('请求打到 /api 下的路径', async () => {
  installFetch(() => ok({ ok: true }));
  await api.health();
  assert.equal(lastRequest.url, '/api/health');
});

test('默认带 content-type: application/json', async () => {
  installFetch(() => ok({ ok: true }));
  await api.health();
  assert.equal(lastRequest.init.headers['content-type'], 'application/json');
});

test('没有 token 时不带 Authorization', async () => {
  installFetch(() => ok({ ok: true }));
  await api.health();
  assert.equal(lastRequest.init.headers.authorization, undefined);
});

test('传了 token 就带 Bearer', async () => {
  installFetch(() => ok({ ok: true, token: 'abc', user: { id: 'u1', email: 'a@b.c' } }));
  await api.login('a@b.c', 'password123');
  assert.equal(lastRequest.init.headers.authorization, undefined, '登录本身不需要 token');

  installFetch(() => ok({ ok: true }));
  await api.sync('tok-123', { since: 0, notes: [] });
  assert.equal(lastRequest.init.headers.authorization, 'Bearer tok-123');
});

test('非 2xx 抛 ApiError，用服务端给的 error 文案', async () => {
  installFetch(() => fail(400, { error: '邮箱或密码不对' }));
  await assert.rejects(
    () => api.login('a@b.c', 'wrong'),
    (error) => {
      assert.ok(error instanceof ApiError);
      assert.equal(error.status, 400);
      assert.equal(error.message, '邮箱或密码不对');
      return true;
    },
  );
});

test('非 2xx 而且没有 error 字段时给个兜底文案', async () => {
  installFetch(() => fail(500, null));
  await assert.rejects(
    () => api.health(),
    (error) => {
      assert.equal(error.status, 500);
      assert.match(error.message, /500/);
      return true;
    },
  );
});

test('网络层抛错翻译成连不上', async () => {
  installFetch(() => {
    throw new TypeError('Failed to fetch');
  });
  await assert.rejects(
    () => api.health(),
    (error) => {
      assert.ok(error instanceof ApiError);
      assert.equal(error.status, 0);
      assert.match(error.message, /连不上/);
      return true;
    },
  );
});

test('超时翻译成等太久', async () => {
  installFetch(() => {
    throw new DOMException('timeout', 'TimeoutError');
  });
  await assert.rejects(
    () => api.health(),
    (error) => {
      assert.match(error.message, /15 秒/);
      return true;
    },
  );
});

test('响应不是 JSON 时按失败处理', async () => {
  installFetch(() => ({
    ok: false,
    status: 502,
    json: async () => {
      throw new SyntaxError('Unexpected token');
    },
  }));
  await assert.rejects(
    () => api.health(),
    (error) => {
      assert.ok(error instanceof ApiError);
      assert.equal(error.status, 502);
      return true;
    },
  );
});

test('hasBackend 在默认配置下是 true', () => {
  assert.equal(hasBackend, true);
});

/* ---------------------------------------------------------------- 路径与动词 */

test('每个端点的路径和动词都对', async () => {
  const okBody = { ok: true, token: 't', user: { id: 'u', email: 'a@b.c' }, versions: [] };
  installFetch(() => ok(okBody));

  await api.register('a@b.c', 'password123');
  assert.equal(lastRequest.url, '/api/auth/register');
  assert.equal(lastRequest.init.method, 'POST');

  await api.login('a@b.c', 'password123');
  assert.equal(lastRequest.url, '/api/auth/login');
  assert.equal(lastRequest.init.method, 'POST');

  await api.me('tok');
  assert.equal(lastRequest.url, '/api/auth/me');
  assert.equal(lastRequest.init.method, undefined, 'me 是 GET，不该带 method');

  await api.logout('tok');
  assert.equal(lastRequest.url, '/api/auth/logout');
  assert.equal(lastRequest.init.method, 'POST');

  await api.changePassword('tok', 'old-pass-123', 'new-pass-123');
  assert.equal(lastRequest.url, '/api/auth/password');
  assert.equal(lastRequest.init.method, 'POST');
});

test('history 的路径里带 noteId', async () => {
  installFetch(() => ok({ versions: [] }));
  await api.history('tok', 'note-abc');
  assert.equal(lastRequest.url, '/api/notes/note-abc/history');
});

test('登录和注册的 body 只有 email 和 password', async () => {
  installFetch(() => ok({ ok: true, token: 't', user: { id: 'u', email: 'a@b.c' } }));
  await api.login('a@b.c', 'secret123');
  const body = JSON.parse(lastRequest.init.body);
  assert.deepEqual(Object.keys(body).sort(), ['email', 'password']);
});

test('改密码的 body 用 currentPassword / newPassword', async () => {
  installFetch(() => ok({ ok: true, revoked: 2 }));
  await api.changePassword('tok', 'old', 'new');
  const body = JSON.parse(lastRequest.init.body);
  assert.deepEqual(body, { currentPassword: 'old', newPassword: 'new' });
});
