import test from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { hashPassword, startTestServer } from './helpers/test-server.mjs';

test('真实服务接口：数据、权限、配置与异常恢复', { timeout: 60_000 }, async (t) => {
  const server = await startTestServer();
  t.after(server.stop);
  const { api, cookie, db } = server;
  const shopId = await server.addShop('共享名称门店');
  const platformId = await server.addPlatform(shopId);
  const other = await server.addUser();

  await t.test('认证与普通 API 用户归属', async () => {
    assert.equal((await api('/api/dashboard')).status, 401);
    assert.equal((await api('/api/auth/login', { method: 'POST', body: { username: 'test_admin', password: '错误口令' } })).status, 401);
    assert.equal((await api(`/api/platforms/${platformId}/performances`, { cookie: other.cookie })).status, 404);
    assert.equal((await api(`/api/platforms/${platformId}`, { method: 'PATCH', body: { name: '越权名称' }, cookie: other.cookie })).status, 404);
    assert.equal((await api(`/api/shops/${shopId}`, { method: 'DELETE', cookie: other.cookie })).status, 404);
    assert.equal((await api('/api/dashboard', { cookie: other.cookie })).data.shops.length, 0);
  });

  await t.test('不同用户同名门店可以创建，同一用户重复名称被拒绝', async () => {
    assert.equal((await api('/api/shops', { method: 'POST', body: { name: '共享名称门店' }, cookie: other.cookie })).status, 201);
    const duplicate = await api('/api/shops', { method: 'POST', body: { name: '共享名称门店' }, cookie });
    assert.ok([400, 409].includes(duplicate.status));
    assert.doesNotMatch(duplicate.data.error, /UNIQUE constraint|SQLITE|shops\.name/);
  });

  await t.test('同类型多个平台实例独立创建，修改名称成功', async () => {
    const secondId = await server.addPlatform(shopId, { name: '第二闪购平台' });
    assert.notEqual(platformId, secondId);
    assert.equal((await api(`/api/platforms/${platformId}`, { method: 'PATCH', body: { name: '更新后的平台' }, cookie })).status, 204);
    const dashboard = await api('/api/dashboard', { cookie });
    assert.equal(dashboard.data.shops[0].platforms.find((item) => item.id === platformId).name, '更新后的平台');
  });

  await t.test('写接口拒绝不可信来源，可信来源可正常操作', async () => {
    const rejected = await api(`/api/platforms/${platformId}`, { method: 'PATCH', body: { name: '不应保存的名称' }, cookie, headers: { origin: 'https://untrusted.invalid' } });
    assert.equal(rejected.status, 403);
    assert.equal(db.prepare('SELECT name FROM platforms WHERE id = ?').get(platformId).name, '更新后的平台');
    assert.equal((await api(`/api/platforms/${platformId}`, { method: 'PATCH', body: { name: '更新后的平台' }, cookie, headers: { origin: server.baseUrl } })).status, 204);
  });

  await t.test('轮询不能覆盖真实同步确认的授权失效状态', async () => {
    db.prepare(`INSERT INTO platform_auth_status(platform_id, status, message, cookie_count, source, checked_at)
      VALUES (?, 'expired', '测试真实会话失效', 1, 'manual-sync', '2026-01-01 12:00:00')`).run(platformId);
    for (let index = 0; index < 2; index++) {
      const response = await api(`/api/platforms/${platformId}/login/check`, { method: 'POST', cookie });
      assert.equal(response.status, 200);
      assert.equal(response.data.ok, false);
      assert.equal(response.data.status, 'expired');
      assert.equal(response.data.error, '测试真实会话失效');
    }
    const stored = db.prepare('SELECT source, checked_at FROM platform_auth_status WHERE platform_id = ?').get(platformId);
    assert.equal(stored.source, 'manual-sync');
    assert.equal(stored.checked_at, '2026-01-01 12:00:00');
  });

  await t.test('非法名称、日期、JSON 和不存在 API 返回稳定错误', async () => {
    for (const name of [42, null, {}, ' ', 'x'.repeat(121)]) {
      const response = await api('/api/shops', { method: 'POST', body: { name }, cookie });
      assert.ok([400, 422].includes(response.status));
      assert.equal(typeof response.data.error, 'string');
      assert.doesNotMatch(response.data.error, /is not a function|SQLITE|constraint failed/);
    }
    assert.equal((await api('/api/dashboard?date=2026-02-30', { cookie })).status, 400);
    const malformed = await api('/api/shops', { method: 'POST', rawBody: '{', cookie });
    assert.equal(malformed.status, 400);
    assert.equal(typeof malformed.data.error, 'string');
    const missing = await api('/api/unknown-test-route', { cookie });
    assert.equal(missing.status, 404);
    assert.equal(typeof missing.data.error, 'string');
  });

  await t.test('超大请求被拒绝，服务仍能处理后续请求', async () => {
    const oversized = await api('/api/shops', { method: 'POST', rawBody: JSON.stringify({ name: 'x'.repeat(1_100_000) }), cookie });
    assert.equal(oversized.status, 413);
    assert.equal(typeof oversized.data.error, 'string');
    assert.equal((await api('/api/auth/status', { cookie })).data.authenticated, true);
  });

  await t.test('120 天历史支持旧日期区间、分页及全区间汇总', async () => {
    for (let index = 0; index < 120; index++) {
      const date = new Date(Date.UTC(2026, 0, 1 + index)).toISOString().slice(0, 10);
      server.seedPerformance(platformId, date, { expected: '10.00', count: 2, available: 1, average: '5.00' });
    }
    const params = 'startDate=2026-01-01&endDate=2026-04-30&page=1&pageSize=25';
    const response = await api(`/api/platforms/${platformId}/performances?${params}`, { cookie });
    assert.equal(response.status, 200);
    assert.equal(response.data.total, 120);
    assert.equal(response.data.records.length, 25);
    assert.equal(response.data.hasMore, true);
    assert.equal(response.data.summary.expectedTotal, '1200.00');
    assert.equal(response.data.summary.averageOrderValue, '5.00');
    assert.equal(response.data.records[0].payload_json, undefined);
    const earliest = await api(`/api/platforms/${platformId}/performances?startDate=2026-01-01&endDate=2026-01-05&page=1&pageSize=25`, { cookie });
    assert.equal(earliest.data.total, 5);
    assert.equal(earliest.data.records.at(-1).business_date, '2026-01-01');
    const last = await api(`/api/platforms/${platformId}/performances?${params.replace('page=1', 'page=5')}`, { cookie });
    assert.equal(last.data.records.length, 20);
    assert.equal(last.data.hasMore, false);
    const legacy = await api(`/api/platforms/${platformId}/performances`, { cookie });
    assert.ok(Array.isArray(legacy.data));
    assert.equal(legacy.data.length, 90);
  });

  await t.test('看板只返回指标，不携带原始平台响应', async () => {
    const response = await api('/api/dashboard?date=2026-01-01', { cookie });
    const performance = response.data.shops[0].platforms.find((item) => item.id === platformId).performance;
    assert.equal(performance.expected_income, '10.00');
    assert.equal(performance.payload_json, undefined);
    assert.doesNotMatch(JSON.stringify(response.data), /privateFixture|不应出现在看板指标中/);
  });

  await t.test('定时配置、非法时刻与机器人配置保留', async () => {
    const settings = await api('/api/settings', { method: 'PATCH', cookie, body: { syncEnabled: false, pushEnabled: false, syncIntervalMinutes: 60, syncWindowStart: '09:00', syncWindowEnd: '23:00', pushTimes: ['14:30', '22:15'] } });
    assert.equal(settings.status, 200);
    assert.equal(settings.data.syncIntervalMinutes, 60);
    assert.equal((await api('/api/settings', { method: 'PATCH', cookie, body: { pushTimes: ['14:30', '14:30'] } })).status, 400);
    assert.equal((await api('/api/settings', { method: 'PATCH', cookie, body: { syncWindowStart: '24:00' } })).status, 400);
    const config = await api('/api/settings/dingtalk', { method: 'POST', cookie, body: { token: 'A'.repeat(32), secret: 'SEC' + 'B'.repeat(32) } });
    assert.equal(config.status, 200);
    const stored = db.prepare('SELECT dingtalk_token, dingtalk_secret FROM user_settings WHERE user_id = ?').get(server.userId);
    assert.notEqual(stored.dingtalk_token, 'A'.repeat(32));
    assert.notEqual(stored.dingtalk_secret, 'SEC' + 'B'.repeat(32));
    const unchanged = await api('/api/settings/dingtalk', { method: 'POST', cookie, body: { token: '', secret: '' } });
    assert.equal(unchanged.data.configured, true);
    assert.equal(unchanged.data.signed, true);
    assert.equal((await api('/api/dashboard', { cookie: other.cookie })).data.dingtalk.configured, false);
  });

  await t.test('低星评价 DTO 保留本地处理状态，过滤原始敏感响应并校验权限', async () => {
    db.prepare(`INSERT INTO reviews(platform_id, platform_review_id, merchant_shop_id, rating, content, rating_at,
      platform_status, local_status, raw_payload) VALUES (?, 'test-review', '12345678', 2, '测试低星评价',
      '2026-01-01T12:00:00Z', 'eligible', 'draft_ready', '{"privateFixture":"原始响应"}')`).run(platformId);
    const response = await api(`/api/platforms/${platformId}/reviews`, { cookie });
    assert.equal(response.status, 200);
    assert.equal(response.data[0].local_status, 'draft_ready');
    assert.equal(response.data[0].raw_payload, undefined);
    assert.equal((await api(`/api/platforms/${platformId}/reviews`, { cookie: other.cookie })).status, 404);
  });

  await t.test('删除门店级联清理平台、业绩、授权和评价', async () => {
    db.prepare("INSERT INTO auth_sessions(platform_id, storage_state) VALUES (?, '测试占位授权')").run(platformId);
    assert.equal((await api(`/api/shops/${shopId}`, { method: 'DELETE', cookie })).status, 204);
    for (const table of ['performances', 'auth_sessions', 'reviews']) assert.equal(db.prepare(`SELECT COUNT(*) AS total FROM ${table} WHERE platform_id = ?`).get(platformId).total, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS total FROM platforms WHERE shop_id = ?').get(shopId).total, 0);
  });

  await t.test('当天已过期会话失效，正常退出清理会话', async () => {
    server.expireSession(other.cookie, new Date(Date.now() - 60_000).toISOString());
    assert.equal((await api('/api/auth/status', { cookie: other.cookie })).data.authenticated, false);
    assert.equal((await api('/api/dashboard', { cookie: other.cookie })).status, 401);
    assert.equal((await api('/api/auth/logout', { method: 'POST', cookie })).status, 204);
    assert.equal((await api('/api/auth/status', { cookie })).data.authenticated, false);
  });
});

test('旧版全局机器人升级后仅原用户继承，新增用户不会串用', { timeout: 20_000 }, async (t) => {
  const server = await startTestServer({ prepareDatabase: async (db, { password, encryptionKey }) => {
    db.prepare('INSERT INTO users(username, password_hash) VALUES (?, ?)').run('test_admin', hashPassword(password));
    db.prepare('INSERT INTO user_settings(user_id, sync_enabled, push_enabled) VALUES (1, 0, 0)').run();
    const iv = randomBytes(12);
    const key = createHash('sha256').update(encryptionKey).digest();
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const content = Buffer.concat([cipher.update('A'.repeat(32), 'utf8'), cipher.final()]);
    const encrypted = [iv, cipher.getAuthTag(), content].map((part) => part.toString('base64url')).join('.');
    db.prepare('INSERT INTO settings(key,value) VALUES (?,?)').run('dingtalk_token', encrypted);
  } });
  t.after(server.stop);
  assert.equal((await server.api('/api/dashboard', { cookie: server.cookie })).data.dingtalk.configured, true);
  const second = await server.addUser();
  assert.equal((await server.api('/api/dashboard', { cookie: second.cookie })).data.dingtalk.configured, false);
  assert.equal(server.db.prepare('SELECT sync_enabled, push_enabled FROM user_settings WHERE user_id=1').get().push_enabled, 0);
});
