import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { delay, startTestServer } from './helpers/test-server.mjs';

test('浏览器回归：编辑保护、历史恢复、同步状态与窄屏', { timeout: 120_000 }, async (t) => {
  const server = await startTestServer();
  let browser;
  t.after(async () => { await browser?.close(); await server.stop(); });
  browser = await chromium.launch({ headless: true });
  const shopId = await server.addShop('浏览器测试门店');
  const platformId = await server.addPlatform(shopId);
  const secondPlatformId = await server.addPlatform(shopId, { name: '测试京东平台', type: 'jd_dada' });
  const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date());
  const dates = Array.from({ length: 120 }, (_, index) => new Date(Date.parse(`${today}T00:00:00Z`) - index * 86_400_000).toISOString().slice(0, 10));
  for (const date of dates) server.seedPerformance(platformId, date);

  const withPage = async (action, view = 'shops') => {
    const context = await browser.newContext({ viewport: { width: 375, height: 812 } });
    await context.addCookies([{ name: 'shop_session', value: server.cookie.split('=')[1], url: server.baseUrl }]);
    // 本测试只操作本地页面，阻断全部第三方页面和通知地址。
    await context.route('**/*', (route) => new URL(route.request().url()).origin === server.baseUrl ? route.continue() : route.abort());
    await context.route('**/api/platforms/*/login/check', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true, cookieCount: 1, checkedAt: new Date().toISOString() }) }));
    await context.route('**/api/platforms/*/login', (route) => route.fulfill({ status: 204 }));
    const page = await context.newPage();
    page.setDefaultTimeout(8_000);
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    try {
      await page.goto(`${server.baseUrl}/#${view}`);
      await page.waitForFunction(() => typeof allPlatforms === 'function' && allPlatforms().length === 2);
      await action(page, errors);
    } finally { await context.close(); }
  };

  await t.test('历史记录连续加载及失败后按钮均恢复', async () => withPage(async (page, errors) => {
    await page.locator('#history-platform').selectOption(String(platformId));
    await page.locator('#history-start').fill(dates.at(-1));
    await page.locator('#history-end').fill(today);
    for (let index = 0; index < 2; index++) {
      await page.locator('#history-load').click();
      await page.waitForFunction(() => !document.querySelector('#history-load').disabled && document.querySelectorAll('.history-data-row').length > 0);
      assert.equal(await page.locator('.history-data-row').count(), 120);
    }
    await page.route(`**/api/platforms/${platformId}/performances?**`, (route) => route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"测试历史读取失败"}' }));
    await page.locator('#history-load').click();
    await page.waitForFunction(() => !document.querySelector('#history-load').disabled && document.body.textContent.includes('测试历史读取失败'));
    assert.deepEqual(errors, []);
  }, 'history'));

  await t.test('后台检查和完整重绘保留草稿、焦点与设置', async () => withPage(async (page, errors) => {
    const input = page.locator('.platform-name').first();
    await input.fill('尚未保存的平台草稿');
    await page.evaluate(() => refreshAuthorizationStatuses());
    assert.equal(await input.inputValue(), '尚未保存的平台草稿');
    assert.equal(await page.evaluate(() => document.activeElement.classList.contains('platform-name')), true);
    await page.evaluate(() => load());
    assert.equal(await page.locator('.platform-name').first().inputValue(), '尚未保存的平台草稿');
    assert.equal(await page.evaluate(() => document.activeElement.classList.contains('platform-name')), true);
    await page.locator('[data-view="settings"]').click();
    await page.locator('#sync-enabled').check();
    await page.locator('#sync-window-start').fill('10:15');
    await page.evaluate(() => refreshAuthorizationStatuses());
    await page.evaluate(() => load());
    assert.equal(await page.locator('#sync-window-start').inputValue(), '10:15');
    assert.deepEqual(errors, []);
  }));

  await t.test('同步中的平台按钮在重绘后仍被保护', async () => withPage(async (page, errors) => {
    let requests = 0;
    let release;
    const pending = new Promise((resolve) => { release = resolve; });
    await page.route(`**/api/platforms/${platformId}/query`, async (route) => {
      requests++;
      await pending;
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
    });
    try {
      await page.locator('.platform .primary-action').first().click();
      await page.waitForFunction(() => document.querySelector('.platform .primary-action').disabled);
      await page.evaluate(() => refreshAuthorizationStatuses());
      await page.evaluate(() => render());
      assert.equal(await page.locator('.platform .primary-action').first().isDisabled(), true);
      assert.equal(requests, 1);
    } finally { release(); }
    await page.waitForFunction(() => !document.querySelector('.platform .primary-action').disabled);
    assert.deepEqual(errors, []);
  }));

  await t.test('未提供的经营指标不显示为真实零', async () => withPage(async (page) => {
    assert.doesNotMatch(await page.locator('.shop-header .total').first().innerText(), /预计\s*0(?:\.00)?(?:\s*元)?/);
    await page.locator('[data-view="overview"]').click();
    assert.doesNotMatch(await page.locator('#overview-shops').innerText(), /有效订单\s*0\s*单/);
    assert.match(await page.locator('#overview-shops').innerText(), /10\.00/);
    await page.evaluate(() => {
      Object.assign(model.shops[0].platforms[0].performance, { expected_income: '0.00', record_count: 0, order_count_available: 1 });
      render();
    });
    assert.match(await page.locator('#overview-total').innerText(), /0\.00/);
    assert.match(await page.locator('#overview-shops').innerText(), /有效订单\s*0\s*单/);
  }));

  await t.test('历史日期变更同步更新展示并保留成功平台的部分结果', async () => withPage(async (page, errors) => {
    await page.locator('#history-platform').selectOption(String(platformId));
    await page.locator('#history-start').fill(dates.at(-1));
    await page.locator('#history-end').fill(today);
    await page.locator('#history-load').click();
    await page.waitForFunction(() => !document.querySelector('#history-load').disabled && document.querySelectorAll('.history-data-row').length === 120);
    await page.locator('#history-start').fill(today);
    await page.locator('#history-start').dispatchEvent('change');
    await page.waitForFunction(() => document.querySelectorAll('.history-data-row').length === 1);
    await page.route(`**/api/platforms/${secondPlatformId}/performances?**`, (route) => route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"测试京东历史失败"}' }));
    await page.locator('#history-platform').selectOption('all');
    await page.locator('#history-load').click();
    await page.waitForFunction(() => !document.querySelector('#history-load').disabled && document.body.textContent.includes('测试京东历史失败'));
    assert.equal(await page.locator('.history-data-row').count(), 1);
    assert.deepEqual(errors, []);
  }, 'history'));

  await t.test('多页历史全部读取并逐步展示，旧请求不能覆盖新筛选', async () => withPage(async (page, errors) => {
    await page.locator('#history-platform').selectOption(String(platformId));
    await page.locator('#history-start').fill('2026-01-01');
    await page.locator('#history-end').fill('2026-12-31');
    const requestedPages = [];
    const rows = Array.from({ length: 250 }, (_, index) => ({
      business_date: new Date(Date.UTC(2026, 0, 1 + index)).toISOString().slice(0, 10),
      expected_income: '10.00', pending_income: '8.00', record_count: 2, order_count_available: 1,
      average_order_value: '5.00', queried_at: new Date().toISOString(), metric_source: '测试分页账单',
    }));
    const paginationRoute = async (route) => {
      const pageNumber = Number(new URL(route.request().url()).searchParams.get('page'));
      requestedPages.push(pageNumber);
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ records: rows.slice((pageNumber - 1) * 200, pageNumber * 200), page: pageNumber, pageSize: 200, total: 250, hasMore: pageNumber === 1 }) });
    };
    await page.route(`**/api/platforms/${platformId}/performances?**`, paginationRoute);
    await page.locator('#history-load').click();
    await page.waitForFunction(() => !document.querySelector('#history-load').disabled && document.querySelectorAll('.history-data-row').length === 200);
    assert.deepEqual(requestedPages, [1, 2]);
    await page.getByRole('button', { name: /显示更多/ }).click();
    assert.equal(await page.locator('.history-data-row').count(), 250);
    await page.unroute(`**/api/platforms/${platformId}/performances?**`, paginationRoute);
    const oldStart = dates[5];
    await page.locator('#history-start').fill(oldStart);
    await page.locator('#history-end').fill(today);
    let releaseOld;
    let markSeen;
    const oldGate = new Promise((resolve) => { releaseOld = resolve; });
    const oldSeen = new Promise((resolve) => { markSeen = resolve; });
    await page.route(`**/api/platforms/${platformId}/performances?**`, async (route) => {
      if (new URL(route.request().url()).searchParams.get('startDate') !== oldStart) return route.continue();
      markSeen();
      await oldGate;
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ records: [{ ...rows[0], business_date: oldStart }], total: 1, hasMore: false }) });
    });
    const oldRun = page.evaluate(() => loadHistoryRecords());
    try {
      await oldSeen;
      await page.locator('#history-start').fill(today);
      await page.locator('#history-start').dispatchEvent('change');
      await page.evaluate(() => loadHistoryRecords());
      assert.equal(await page.locator('.history-data-row').count(), 1);
    } finally { releaseOld(); }
    await oldRun;
    assert.equal(await page.locator('.history-data-row').count(), 1);
    assert.match(await page.locator('.history-data-row').innerText(), new RegExp(String(Number(today.slice(-2)))));
    assert.deepEqual(errors, []);
  }, 'history'));

  await t.test('补录跳过日期显示缺口，失败创建保留原输入', async () => withPage(async (page, errors) => {
    await page.locator('#shop-name').fill('浏览器测试门店');
    await page.locator('#shop-form button').click();
    await page.waitForFunction(() => !document.querySelector('#shop-form button').disabled);
    assert.equal(await page.locator('#shop-name').inputValue(), '浏览器测试门店');
    await page.route(`**/api/platforms/${platformId}/query-range`, (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '{"savedCount":1,"skippedCount":29}' }));
    await page.locator('[data-view="history"]').click();
    await page.locator('#history-platform').selectOption(String(platformId));
    await page.locator('#history-start').fill('2026-11-01');
    await page.locator('#history-end').fill('2026-11-30');
    await page.locator('#history-sync').click();
    await page.waitForFunction(() => !document.querySelector('#history-sync').disabled && document.querySelector('#operation-report').textContent.includes('29'));
    assert.match(await page.locator('#operation-report').innerText(), /跳过|缺口|暂无/);
    assert.deepEqual(errors, []);
  }));

  await t.test('隐藏控件不参与布局，手机长名称不撑破页面', async () => withPage(async (page, errors) => {
    await page.evaluate(() => {
      lastOperation = undefined;
      renderOperationReport();
      document.querySelector('#confirm-refresh-option').hidden = true;
      model.shops[0].platforms[0].name = 'M'.repeat(120);
      render();
    });
    assert.equal(await page.locator('#operation-report').isVisible(), false);
    assert.equal(await page.locator('#confirm-refresh-option').isVisible(), false);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    for (const width of [320, 375, 768, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      for (const view of ['overview', 'shops', 'history', 'reviews', 'settings']) {
        await page.locator(`[data-view="${view}"]`).click();
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `${width}px ${view} 不应横向溢出`);
      }
    }
    assert.deepEqual(errors, []);
  }));

  await t.test('菜单与远程登录可通过 Escape 关闭并恢复焦点', async () => withPage(async (page, errors) => {
    await page.locator('.platform-menu summary').first().click();
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('.platform-menu').first().getAttribute('open'), null);
    await page.route('**/api/platforms/*/login/state', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ loggedIn: false, title: '测试登录页面', metrics: { width: 1280, height: 900 } }) }));
    await page.locator('#shop-name').focus();
    await page.evaluate((id) => openRemoteLogin(allPlatforms().find((platform) => platform.id === id)), platformId);
    assert.equal(await page.evaluate(() => document.querySelector('#remote-login').contains(document.activeElement)), true);
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#remote-login').isVisible(), false);
    assert.equal(await page.evaluate(() => document.activeElement.id), 'shop-name');
    assert.deepEqual(errors, []);
  }));

  await t.test('退出断网有可见反馈且不产生未处理拒绝', async () => withPage(async (page, errors) => {
    await page.route('**/api/auth/logout', (route) => route.abort());
    await page.locator('#logout').click();
    await page.waitForFunction(() => /失败|网络|连接/.test(document.querySelector('#notice').textContent));
    await delay(100);
    assert.deepEqual(errors, []);
    assert.notEqual(new URL(page.url()).pathname, '/login');
  }));

  await t.test('远程窗口过期停止轮询，重连获得新租约且不会误删新窗口', async () => withPage(async (page, errors) => {
    let alive = false;
    let stateRequests = 0;
    let loginPosts = 0;
    let loginDeletes = 0;
    await page.route('**/vnc/**', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<!doctype html><title>测试远程桌面</title>' }));
    await page.route(`**/api/platforms/${platformId}/login/state`, (route) => {
      stateRequests++;
      return route.fulfill({ status: alive ? 200 : 404, contentType: 'application/json', body: JSON.stringify(alive
        ? { loggedIn: false, title: '重新打开的登录窗口', metrics: { width: 1280, height: 900 } }
        : { error: '远程登录窗口已过期，请重新打开' }) });
    });
    await page.route(`**/api/platforms/${platformId}/login`, (route) => {
      if (route.request().method() === 'DELETE') { loginDeletes++; return route.fulfill({ status: 204 }); }
      loginPosts++; alive = true;
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ remoteDesktopUrl: '/vnc/test-lease-1/vnc.html?path=vnc/test-lease-1/websockify' }) });
    });
    await page.evaluate((id) => openRemoteLogin(allPlatforms().find((platform) => platform.id === id)), platformId);
    await page.waitForFunction(() => remoteLogin?.closed === true);
    assert.match(await page.locator('#remote-status').innerText(), /登录窗口已关闭.*重连/);
    assert.equal(await page.locator('#remote-text').isDisabled(), true);
    // 等待完整的真实 1500ms 轮询周期，确认结束状态不会继续请求。
    await delay(1700);
    assert.equal(stateRequests, 1);
    await page.locator('#remote-reconnect').click();
    await page.waitForFunction(() => remoteLogin && !remoteLogin.closed && remoteLogin.desktopUrl.includes('test-lease-1') && !document.querySelector('#remote-reconnect').disabled);
    assert.equal(loginPosts, 1);
    assert.equal(loginDeletes, 0);
    assert.equal(new URL(await page.locator('#remote-vnc').getAttribute('src')).searchParams.get('path'), 'vnc/test-lease-1/websockify');
    await page.locator('#remote-reconnect').click();
    await page.waitForFunction(() => document.querySelector('#remote-vnc').src.includes('reconnectAt='));
    assert.equal(loginPosts, 1);
    assert.equal(loginDeletes, 0);
    assert.deepEqual(errors, []);
  }));

  await t.test('活动远程窗口重连保留待输入内容，授权失败不无限重试', async () => withPage(async (page, errors) => {
    let authorizationMode = false;
    let stateRequests = 0;
    let authorizationRequests = 0;
    let loginPosts = 0;
    await page.route(`**/api/platforms/${platformId}/login/state`, (route) => {
      stateRequests++;
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ loggedIn: authorizationMode, title: '测试活动登录窗口', image: '', metrics: { width: 1280, height: 900 } }) });
    });
    await page.route(`**/api/platforms/${platformId}/login`, (route) => {
      if (route.request().method() === 'POST') loginPosts++;
      return route.fulfill({ status: 204 });
    });
    await page.route(`**/api/platforms/${platformId}/authorization`, (route) => {
      authorizationRequests++;
      return route.fulfill({ status: 400, contentType: 'application/json', body: '{"error":"平台店铺 ID 已被其他实例绑定"}' });
    });
    await page.evaluate((id) => openRemoteLogin(allPlatforms().find((platform) => platform.id === id)), platformId);
    await page.waitForFunction(() => document.querySelector('#remote-status').textContent === '测试活动登录窗口');
    await page.locator('#remote-text').fill('尚未提交的验证码');
    await page.locator('#remote-reconnect').click();
    await page.waitForFunction(() => !document.querySelector('#remote-reconnect').disabled);
    assert.equal(await page.locator('#remote-text').inputValue(), '尚未提交的验证码');
    assert.equal(loginPosts, 0);
    assert.equal(stateRequests, 2);
    authorizationMode = true;
    await page.evaluate(() => refreshRemoteLogin());
    await page.waitForFunction(() => remoteLogin?.closed === true);
    assert.match(await page.locator('#remote-status').innerText(), /授权读取未完成.*平台店铺 ID.*登录窗口已关闭/);
    const terminalRequests = stateRequests;
    await delay(1700);
    assert.equal(stateRequests, terminalRequests);
    assert.equal(authorizationRequests, 1);
    assert.equal(await page.locator('#remote-login').isVisible(), true);
    await page.locator('#remote-close').click();
    assert.equal(await page.locator('#remote-login').isVisible(), false);
    assert.deepEqual(errors, []);
  }));

  await t.test('切换远程平台后旧状态响应不能覆盖当前窗口', async () => withPage(async (page, errors) => {
    let releaseOld;
    let markSeen;
    const oldGate = new Promise((resolve) => { releaseOld = resolve; });
    const oldSeen = new Promise((resolve) => { markSeen = resolve; });
    await page.route(`**/api/platforms/${platformId}/login/state`, async (route) => {
      markSeen(); await oldGate;
      await route.fulfill({ status: 200, contentType: 'application/json', body: '{"loggedIn":false,"title":"已经关闭的旧平台窗口","metrics":{"width":1280,"height":900}}' });
    });
    await page.route(`**/api/platforms/${secondPlatformId}/login/state`, (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '{"loggedIn":false,"title":"当前京东窗口","metrics":{"width":1280,"height":900}}' }));
    await page.evaluate((id) => openRemoteLogin(allPlatforms().find((platform) => platform.id === id)), platformId);
    try {
      await oldSeen;
      await page.evaluate((id) => openRemoteLogin(allPlatforms().find((platform) => platform.id === id)), secondPlatformId);
      await page.waitForFunction(() => document.querySelector('#remote-status').textContent === '当前京东窗口');
    } finally { releaseOld(); }
    await delay(100);
    assert.equal(await page.locator('#remote-status').innerText(), '当前京东窗口');
    assert.equal(await page.evaluate(() => remoteLogin.platformId), secondPlatformId);
    assert.deepEqual(errors, []);
  }));

  await t.test('部分推送及随后刷新失败保留已发送结果，不会自动再次发送', async () => withPage(async (page, errors) => {
    let pushRequests = 0;
    let failRefresh = false;
    await page.route('**/api/dashboard?**', (route) => failRefresh
      ? route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"测试通知发送后的页面刷新失败"}' })
      : route.continue());
    await page.route('**/api/push/shops', (route) => {
      pushRequests++; failRefresh = true;
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: 'partial', successCount: 1, failureCount: 1, failures: [{ name: '测试京东平台', shopName: '浏览器测试门店', error: '测试平台登录失效' }] }) });
    });
    await page.locator('#push-all').click();
    await page.locator('#confirm-submit').click();
    await page.waitForFunction(() => !document.querySelector('#push-all').disabled && document.querySelector('#operation-report-message').textContent.includes('已发送 1 个平台'));
    assert.match(await page.locator('#operation-report-message').innerText(), /1 个平台失败/);
    assert.doesNotMatch(await page.locator('#operation-report-message').innerText(), /已按已同步数据推送|数据已刷新并推送/);
    assert.match(await page.locator('#operation-report-details').innerText(), /测试京东平台.*测试平台登录失效/);
    assert.match(await page.locator('#operation-report-details').innerText(), /通知已发送，页面刷新失败/);
    await page.waitForFunction(() => /页面刷新失败/.test(document.querySelector('#notice').textContent)
      && getComputedStyle(document.querySelector('#notice')).visibility === 'visible');
    assert.match(await page.locator('#notice').innerText(), /页面刷新失败/);
    await delay(200);
    assert.equal(pushRequests, 1);
    assert.deepEqual(errors, []);
  }, 'overview'));

  await t.test('京东预计财务指标在概览、门店、平台及历史中明确标识', async () => {
    server.seedPerformance(secondPlatformId, today, { expected: '20.00', pending: '20.00', count: 2, available: 1, average: '10.00', payload: '{"metricSource":"jd-home-overview"}' });
    server.db.prepare("UPDATE performances SET metric_source = 'jd-home-overview' WHERE platform_id = ? AND business_date = ?").run(secondPlatformId, today);
    await withPage(async (page, errors) => {
      const record = await page.evaluate((id) => allPlatforms().find((platform) => platform.id === id).performance, secondPlatformId);
      assert.equal(record.pending_income_estimated, true);
      assert.equal(record.metric_source, 'jd-home-overview');
      assert.match(await page.locator('#overview-shops').innerText(), /含预计值/);
      await page.locator('[data-view="shops"]').click();
      assert.match(await page.locator('.shop-header .total').first().innerText(), /含预计值/);
      assert.match(await page.locator('.platform').filter({ hasText: '测试京东平台' }).innerText(), /财务待结算为预计值/);
      await page.locator('[data-view="history"]').click();
      await page.locator('#history-platform').selectOption(String(secondPlatformId));
      await page.locator('#history-start').fill(today);
      await page.locator('#history-end').fill(today);
      await page.locator('#history-load').click();
      await page.waitForFunction(() => !document.querySelector('#history-load').disabled && document.querySelectorAll('.history-data-row').length === 1);
      assert.match(await page.locator('#history-list').innerText(), /（预计）/);
      assert.match(await page.locator('#history-summary').innerText(), /含预计值/);
      assert.deepEqual(errors, []);
    }, 'overview');
  });
});
