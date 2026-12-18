import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createLoginGuard, fetchWithTimeout, isTrustedOrigin, verifyPassword } from '../lib/http-utils.mjs';
import { hashPassword } from './helpers/test-server.mjs';

test('异步口令验证兼容已有 scrypt 哈希，拒绝错误和损坏凭据', async () => {
  const password = '仅用于测试的旧版口令';
  const stored = hashPassword(password);
  assert.equal(await verifyPassword(password, stored), true);
  assert.equal(await verifyPassword('错误口令', stored), false);
  for (const invalid of ['', 'scrypt$$', 'bcrypt$placeholder$placeholder', 'scrypt$c2FsdA$YQ']) {
    assert.equal(await verifyPassword(password, invalid), false);
  }
});

test('登录失败达到上限后拒绝请求，窗口到期和成功清理后恢复', () => {
  let now = 1000;
  const guard = createLoginGuard({ now: () => now });
  for (let index = 0; index < 10; index++) guard.enter('test-address')();
  assert.throws(() => guard.enter('test-address'), (error) => error.status === 429 && error.retryAfter > 0);
  now += 60_001;
  guard.enter('test-address')();
  guard.clear('test-address');
  guard.enter('test-address')();
});

test('登录并发释放是幂等的，不会因重复释放突破限制', () => {
  const guard = createLoginGuard();
  const releases = Array.from({ length: 4 }, (_, index) => guard.enter(`test-address-${index}`));
  assert.throws(() => guard.enter('test-overflow'), (error) => error.status === 429);
  releases[0](); releases[0]();
  const fifth = guard.enter('test-new-address');
  assert.throws(() => guard.enter('test-still-overflow'), (error) => error.status === 429);
  fifth(); releases.slice(1).forEach((release) => release());
});

test('来源校验支持可信反向代理配置并拒绝陌生来源', () => {
  const request = (origin, extra = {}) => ({ headers: { host: 'app.example', ...(origin ? { origin } : {}), ...extra } });
  assert.equal(isTrustedOrigin(request('https://app.example'), ''), true);
  assert.equal(isTrustedOrigin(request('https://other.example'), ''), false);
  assert.equal(isTrustedOrigin(request('null'), ''), false);
  assert.equal(isTrustedOrigin(request(undefined), ''), true);
  assert.equal(isTrustedOrigin(request(undefined, { 'sec-fetch-site': 'cross-site' }), ''), false);
  assert.equal(isTrustedOrigin(request('https://public.example', { host: 'internal:3000' }), 'https://public.example'), true);
  assert.equal(isTrustedOrigin(request('http://public.example'), 'https://public.example'), false);
});

test('真实本地挂起响应被超时取消，调用方取消信号也被保留', { timeout: 5000 }, async () => {
  let received = 0;
  const sockets = new Set();
  const server = createServer(() => { received++; });
  server.on('connection', (socket) => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}/hanging-test`;
  let timer;
  try {
    await assert.rejects(fetchWithTimeout(url, {}, 150), (error) => ['TimeoutError', 'AbortError'].includes(error.name));
    assert.ok(received > 0, '请求必须到达本地挂起服务');
    const controller = new AbortController();
    timer = setTimeout(() => controller.abort(new Error('测试调用方取消')), 30);
    await assert.rejects(fetchWithTimeout(url, { signal: controller.signal }, 1000), /测试调用方取消/);
  } finally {
    clearTimeout(timer);
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  }
});
