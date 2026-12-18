import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import Database from 'better-sqlite3';

const source = await readFile(new URL('../server.mjs', import.meta.url), 'utf8');
const reviewSource = source.slice(source.indexOf('function reviewRating('), source.indexOf('function jdNumericCandidates('));

function fixture(responses) {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE platforms (id INTEGER PRIMARY KEY); INSERT INTO platforms VALUES (1);');
  const schema = source.match(/CREATE TABLE IF NOT EXISTS reviews \([\s\S]*?\n  \);/);
  assert.ok(schema, '评价表定义必须可用于隔离验证');
  db.exec(schema[0]);
  const requests = [];
  const authorizationUpdates = [];
  const platform = { id: 1, type: 'taobao_flash', merchant_shop_id: '123456' };
  const page = {
    url: () => 'https://melody.shop.ele.me/app/shop/123456/comments',
    goto: async () => {},
    evaluate: async (task, argument) => task(argument),
  };
  const context = {
    db, URL, AbortController, setTimeout, clearTimeout,
    taobaoRatingQueryUrl: 'https://audit.invalid/reviews',
    encrypt: (value) => `审计加密占位:${value}`,
    platformById: () => platform,
    withBrowserOperation: (task) => task(),
    withPlatformLock: (_id, task) => task(),
    withTransientPlatformSession: (_id, task) => task(),
    sessionFor: async () => ({ page, context: {} }),
    taobaoCommentsUrl: () => page.url(),
    dayRange: (date) => ({ date }),
    beijingToday: () => '2026-12-18',
    saveStorageState: async () => {},
    storedAuthorizationSummary: () => ({ cookieCount: 1 }),
    savePlatformAuthStatus: (_id, status) => authorizationUpdates.push(status),
    isAuthenticationError: (message) => /登录态已失效|尚未登录/.test(message),
    readableError: (error) => error.message,
    fetch: async (_url, options) => {
      requests.push(options?.body ? JSON.parse(options.body) : {});
      const response = responses.shift();
      assert.ok(response, '测试不能产生额外的网络请求');
      if (response.error) throw new Error(response.error);
      return {
        status: response.status ?? 200,
        ok: response.status === undefined || response.status < 400,
        json: async () => {
          if (response.invalidJson) throw new SyntaxError('模拟非 JSON');
          return response.body;
        },
      };
    },
  };
  vm.createContext(context);
  vm.runInContext(reviewSource, context);
  return { db, context, requests, authorizationUpdates, sync: (options) => context.syncTaobaoReviews(1, options) };
}

function page(items, hasMore = false) {
  return { body: { success: true, data: { items, hasMore } } };
}

test('一页评价准确计数，只保存低星且允许无文字评价', async (t) => {
  const state = fixture([page([{ rateId: 'low', rating: 2 }, { rateId: 'high', rating: 5 }])]);
  t.after(() => state.db.close());
  const result = await state.sync();
  assert.equal(state.requests.length, 1);
  assert.equal(result.pages, 1);
  assert.equal(result.fetched, 2);
  assert.equal(result.matched, 1);
  assert.equal(result.created, 1);
  assert.equal(result.incomplete, false);
  assert.equal(state.db.prepare('SELECT COUNT(*) AS count FROM reviews').get().count, 1);
  assert.equal(state.db.prepare('SELECT content FROM reviews').get().content, null);
});

test('平台明确返回空列表时成功结束，不把空页视作页数上限', async (t) => {
  const state = fixture([page([])]);
  t.after(() => state.db.close());
  const result = await state.sync();
  assert.equal(result.pages, 1);
  assert.equal(result.matched, 0);
  assert.equal(result.reachedPageLimit, false);
  assert.equal(result.incomplete, false);
});

test('HTTP 200 的非 JSON 和未知结构不能被报告为空同步成功', async (t) => {
  for (const response of [{ invalidJson: true }, { body: { success: true, data: { unknown: '结构已变更' } } }]) {
    const state = fixture([response]);
    t.after(() => state.db.close());
    await assert.rejects(() => state.sync(), /无法解析|结构无法识别/);
    assert.equal(state.db.prepare('SELECT COUNT(*) AS count FROM reviews').get().count, 0);
    assert.equal(state.authorizationUpdates.length, 0);
  }
});

test('第二页失败时保留第一页面评价并返回失败页和缺口', async (t) => {
  const state = fixture([page([{ rateId: 'saved', rating: 1 }], true), { error: '模拟第二页连接失败' }]);
  t.after(() => state.db.close());
  const result = await state.sync();
  assert.equal(result.incomplete, true);
  assert.equal(result.failurePage, 2);
  assert.match(result.error, /第二页连接失败/);
  assert.equal(result.pages, 1);
  assert.equal(result.created, 1);
  assert.equal(result.matched, 1);
  assert.equal(result.reachedPageLimit, false);
  assert.equal(state.db.prepare('SELECT platform_review_id FROM reviews').get().platform_review_id, 'saved');
  assert.equal(state.authorizationUpdates.length, 0);
});

test('达到最大页数时明确提示未完成，已有记录保持可读', async (t) => {
  const state = fixture([page([{ rateId: 'limited', rating: 4 }], true)]);
  t.after(() => state.db.close());
  const result = await state.sync({ maxPages: 1 });
  assert.equal(result.pages, 1);
  assert.equal(result.reachedPageLimit, true);
  assert.equal(result.incomplete, true);
  assert.equal(result.error, undefined);
  assert.equal(result.created, 1);
});

test('跨页重复评价不增加匹配或创建计数，保存最新平台内容', async (t) => {
  const state = fixture([page([{ rateId: 'repeat', rating: 1 }], true), page([{ rateId: 'repeat', rating: 3 }])]);
  t.after(() => state.db.close());
  const result = await state.sync();
  assert.equal(result.pages, 2);
  assert.equal(result.fetched, 2);
  assert.equal(result.matched, 1);
  assert.equal(result.created, 1);
  assert.equal(result.updated, 0);
  assert.equal(state.db.prepare('SELECT rating FROM reviews').get().rating, 3);
});

test('重复同步幂等且不覆盖本地申诉处理状态', async (t) => {
  const responses = [page([{ rateId: 'keep', rating: 2 }])];
  const state = fixture(responses);
  t.after(() => state.db.close());
  await state.sync();
  state.db.prepare("UPDATE reviews SET local_status = 'skipped' WHERE platform_review_id = 'keep'").run();
  responses.push(page([{ rateId: 'keep', rating: 3, ratingContent: '平台更新内容' }]));
  const result = await state.sync();
  assert.equal(result.created, 0);
  assert.equal(result.updated, 1);
  const stored = state.db.prepare('SELECT rating, content, local_status FROM reviews').get();
  assert.deepEqual(stored, { rating: 3, content: '平台更新内容', local_status: 'skipped' });
});

test('字符串 false 与数字布尔值正确归一化，平台已处理状态优先', async (t) => {
  const state = fixture([page([
    { rateId: 'false', rating: 1, replied: 'false', canAppeal: 'false', appealed: 'false' },
    { rateId: 'true', rating: 2, canAppeal: 'true', appealed: 0 },
    { rateId: 'pending', rating: 3, orderRateInfos: [{ appealed: 1 }] },
    { rateId: 'resolved', rating: 4, canAppeal: true, appealStatusDesc: '申诉成功，评分不计入总分' },
  ])]);
  t.after(() => state.db.close());
  await state.sync();
  const row = (id) => state.db.prepare('SELECT replied,can_appeal,appealed,platform_status FROM reviews WHERE platform_review_id=?').get(id);
  assert.deepEqual(row('false'), { replied: 0, can_appeal: 0, appealed: 0, platform_status: 'needs_verification' });
  assert.equal(row('true').platform_status, 'eligible');
  assert.equal(row('pending').platform_status, 'platform_pending');
  assert.equal(row('resolved').platform_status, 'platform_resolved');
});

test('第二页登录失效保留成功数据并标记平台登录状态', async (t) => {
  const state = fixture([page([{ rateId: 'before-expiry', rating: 1 }], true), { body: { success: false, message: '登录态已失效' } }]);
  t.after(() => state.db.close());
  const result = await state.sync();
  assert.equal(result.failurePage, 2);
  assert.equal(result.created, 1);
  assert.deepEqual(state.authorizationUpdates, ['expired']);
});

test('评价成功保存后会话持久化失败仍返回可审查的部分结果', async (t) => {
  const state = fixture([page([{ rateId: 'persisted', rating: 2 }])]);
  t.after(() => state.db.close());
  state.context.saveStorageState = async () => { throw new Error('模拟浏览器已关闭'); };
  const result = await state.sync();
  assert.equal(result.incomplete, true);
  assert.equal(result.created, 1);
  assert.match(result.error, /评价已保存.*会话保存失败/);
  assert.equal(state.db.prepare('SELECT COUNT(*) AS count FROM reviews').get().count, 1);
});

test('评价临时数据拒绝非 HTTPS 或非受信任地址', async (t) => {
  for (const url of ['http://data.ele.me/reviews', 'https://audit.invalid/reviews', 'https://token@data.ele.me/reviews']) {
    const state = fixture([{ body: { success: true, data: { url } } }]);
    t.after(() => state.db.close());
    await assert.rejects(() => state.sync(), /数据地址异常/);
    assert.equal(state.requests.length, 1);
  }
});
