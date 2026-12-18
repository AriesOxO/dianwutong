import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

// 使用服务原始会话函数验证生命周期；浏览器、网络和文件清理均替换为受控对象。
const source = await readFile(new URL('../server.mjs', import.meta.url), 'utf8');
const core = source.slice(source.indexOf('async function sessionFor('), source.indexOf('async function withTransientPlatformSession('));
const processCleanup = source.slice(source.indexOf('async function stopBrowserProcess('), source.indexOf('async function connectMeituanBrowser('));
const owners = source.slice(source.indexOf('function loginIdentity('), source.indexOf('async function remoteLoginAction('));
const deferred = () => { let done; const promise = new Promise((resolve) => { done = resolve; }); return { promise, done }; };

function harness(options = {}) {
  const browsers = [], removed = [], released = [], saved = [], leaseMap = new Map();
  const sessions = new Map();
  const createBrowser = () => {
    const browser = new EventEmitter(); browser.closed = false;
    const page = { closed: false, isClosed() { return this.closed; }, url: () => 'https://example.invalid/home', title: async () => '模拟页面', evaluate: async () => ({ width: 1280, height: 900 }), screenshot: async () => Buffer.from('模拟截图'), bringToFront: async () => {}, goto: async () => {} };
    const context = {
      closed: false, pages: () => [], addCookies: async () => {}, cookies: async () => [],
      newPage: async () => { if (options.newPage) await options.newPage(browser); return page; },
      close: async () => { if (options.closeContext) await options.closeContext(browser); context.closed = true; page.closed = true; },
      newCDPSession: async () => ({ send: async () => {}, detach: async () => {} }),
    };
    browser.page = page; browser.context = context;
    browser.newContext = async () => context; browser.contexts = () => [];
    browser.close = async () => { browser.closed = true; browser.emit('disconnected'); };
    browsers.push(browser); return browser;
  };
  const browserProcess = new EventEmitter(); Object.assign(browserProcess, { exitCode: null, killed: false, signals: [] });
  browserProcess.kill = (signal) => { browserProcess.signals.push(signal); browserProcess.killed = true; browserProcess.exitCode = 0; browserProcess.emit('exit', 0); browserProcess.emit('close', 0); return true; };
  const remoteDesktops = {
    enabled: options.remote === true,
    acquire: async (identity) => { const lease = { id: `lease-${identity.platformId}`, platformId: identity.platformId, desktopUrl: '/vnc/mock/vnc.html', env: { DISPLAY: ':100' } }; leaseMap.set(identity.platformId, lease); return lease; },
    get: (id) => leaseMap.get(id),
    release: async (id) => { released.push(id); leaseMap.delete(id); },
    renew: (id) => leaseMap.has(id),
    releaseUser: async () => {},
  };
  const box = {
    console, Buffer, AbortSignal, setTimeout: (callback, ms) => setTimeout(callback, ms === 1000 ? 0 : ms), clearTimeout,
    process: { env: {}, pid: 12345 }, sessions, closingPlatformSessions: new Map(), platformOperationSignals: new Map(), remoteDesktops,
    remoteBrowserWidth: 1280, remoteBrowserHeight: 900, sessionCookieName: 'shop_session',
    businessTimezone: 'Asia/Shanghai', loginUrl: 'https://example.invalid/login', meituanLoginUrl: 'https://example.invalid/login', jdHomeUrl: 'https://example.invalid/home', shuttingDown: false,
    platformById: (id) => ({ id, user_id: 1, type: options.platformType || 'taobao_flash' }), savedStorageState: () => undefined,
    requestError: (message, status) => Object.assign(new Error(message), { status }),
    db: { prepare: () => ({ get: () => options.sessionActive === false ? undefined : 1 }) },
    createSession: (context, page, extra) => ({ context, page, ...extra }),
    saveStorageState: async (id) => saved.push(id), removeBrowserProfile: async (directory) => { if (directory) removed.push(directory); },
    browserOptions: (desktop) => ({ desktop }),
    chromium: { launch: async () => { const browser = createBrowser(); if (options.launch) await options.launch(browser); return browser; } },
    connectMeituanBrowser: async () => ({ browser: createBrowser(), browserProcess, profileDirectory: 'mock-profile' }), applyMeituanDesktopIdentity: async () => undefined,
    withBrowserOperation: (task) => task(), withPlatformLock: (_id, task) => task(),
    renewLoginLease: (_id, session) => { session.mode = 'login'; session.keepAlive = true; }, hideBrowserWindow: async () => {},
    sessionHash: (token) => token, requestCookieValue: () => 'session-one', requireUser: () => ({ id: 1 }), cookieValue: () => undefined,
  };
  vm.createContext(box); vm.runInContext(processCleanup + core + owners, box);
  return { box, browsers, removed, released, saved, browserProcess, sessions, leaseMap };
}

test('本机截图模式为平台创建独立浏览器，关闭一个平台不影响另一个', async () => {
  const f = harness(); const first = await f.box.sessionFor(1), second = await f.box.sessionFor(2);
  assert.notEqual(first.browser, second.browser); assert.equal(f.browsers.length, 2);
  await f.box.closePlatformSession(1);
  assert.equal(first.browser.closed, true); assert.equal(second.browser.closed, false); assert.ok(f.sessions.has(2));
  await f.box.closePlatformSession(2);
});

test('页面初始化失败回收已启动浏览器，不登记半初始化会话', async () => {
  const f = harness({ newPage: async () => { throw new Error('模拟页面初始化失败'); } });
  await assert.rejects(f.box.sessionFor(1), /模拟页面初始化失败/);
  assert.equal(f.browsers[0].closed, true); assert.equal(f.sessions.size, 0); assert.deepEqual(f.released, [1]);
});

test('浏览器崩溃后释放上下文和租约，不把失效登录态写入数据库', async () => {
  const f = harness({ remote: true }); const session = await f.box.sessionFor(1);
  session.browser.emit('disconnected'); await new Promise((done) => setImmediate(done));
  await f.box.closingPlatformSessions.get(1);
  assert.equal(f.sessions.size, 0); assert.equal(session.context.closed, true); assert.equal(f.leaseMap.size, 0); assert.equal(f.saved.length, 0);
});

test('浏览器创建期间注销使租约失效时拒绝登记并关闭浏览器', async () => {
  const entered = deferred(), pending = deferred();
  const f = harness({ remote: true, launch: async () => { entered.done(); await pending.promise; } });
  const creating = f.box.sessionFor(1, { userId: 1, sessionId: 'session-one' });
  const rejected = assert.rejects(creating, { status: 409 }); await entered.promise;
  await f.box.remoteDesktops.release(1); pending.done(); await rejected;
  assert.equal(f.sessions.size, 0); assert.equal(f.browsers[0].closed, true);
});

test('上一次关闭完成前不会创建替代浏览器，重复关闭只执行一次', async () => {
  const entered = deferred(), pending = deferred(); let blocked = false;
  const f = harness({ closeContext: async () => { if (!blocked) { blocked = true; entered.done(); await pending.promise; } } });
  const old = await f.box.sessionFor(1); const closing = f.box.closePlatformSession(1); await entered.promise;
  const duplicate = f.box.closePlatformSession(1); const creating = f.box.sessionFor(1);
  await new Promise((done) => setImmediate(done)); assert.equal(f.browsers.length, 1);
  pending.done(); await closing; await duplicate; const current = await creating;
  assert.equal(old.browser.closed, true); assert.notEqual(current.browser, old.browser); assert.equal(f.released.length, 1);
  await f.box.closePlatformSession(1);
});

test('登录窗口的应用会话归属检查和本机截图回显仍有效', async () => {
  const f = harness(); await f.box.openLogin(1, { userId: 1, sessionId: 'session-one' });
  const state = await f.box.remoteLoginState(1, { userId: 1, sessionId: 'session-one' });
  assert.ok(state.image.startsWith('data:image/png;base64,')); assert.equal(state.metrics.width, 1280);
  await assert.rejects(f.box.remoteLoginState(1, { userId: 1, sessionId: 'session-two' }), { status: 404 });
  await f.box.closePlatformSession(1);
});

test('登录期间应用会话已撤销则关闭窗口，不能返回成功登录入口', async () => {
  const f = harness({ sessionActive: false });
  await assert.rejects(f.box.openLogin(1, { userId: 1, sessionId: 'session-one' }), { status: 401 });
  assert.equal(f.sessions.size, 0);
});

test('外部浏览器正常关闭会终止服务拥有的进程并清理临时配置', async () => {
  const f = harness({ platformType: 'meituan_waimai' }); await f.box.sessionFor(1); await f.box.closePlatformSession(1);
  assert.equal(f.browserProcess.killed, true); assert.ok(f.browserProcess.signals.includes('SIGTERM')); assert.deepEqual(f.removed, ['mock-profile']);
});

test('旧页面已经关闭时先回收旧浏览器，再创建新的平台会话', async () => {
  const f = harness(); const old = await f.box.sessionFor(1); old.page.closed = true;
  const current = await f.box.sessionFor(1);
  assert.equal(old.browser.closed, true); assert.notEqual(current.browser, old.browser); assert.equal(f.saved.length, 0);
  await f.box.closePlatformSession(1);
});

test('外部浏览器页面初始化失败也终止所属进程并清理配置', async () => {
  const f = harness({ platformType: 'meituan_waimai', newPage: async () => { throw new Error('模拟外部浏览器页面初始化失败'); } });
  await assert.rejects(f.box.sessionFor(1), /模拟外部浏览器页面初始化失败/);
  assert.equal(f.browsers[0].closed, true); assert.equal(f.browserProcess.killed, true); assert.deepEqual(f.removed, ['mock-profile']); assert.equal(f.sessions.size, 0);
});
