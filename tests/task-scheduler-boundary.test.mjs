import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const source = await readFile(new URL('../server.mjs', import.meta.url), 'utf8');
const date = '2026-12-18';
function original(start, end) {
  const from = source.indexOf(start); const to = source.indexOf(end, from + start.length);
  assert.ok(from >= 0 && to > from, `未找到服务端原始函数：${start}`);
  return source.slice(from, to);
}
function deferred() {
  let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve };
}
const tick = () => new Promise((resolve) => setImmediate(resolve));

function queryBoundary({ queueGate, adapterGate } = {}) {
  const counts = { started: 0, saved: 0 };
  const box = {
    businessDate: (value) => value, beijingToday: () => date, performanceQueries: new Map(),
    withBrowserOperation: async (task, { signal } = {}) => { if (queueGate) await queueGate.promise; signal?.throwIfAborted(); return task(); },
    withPlatformLock: (_id, task) => task(), withTransientPlatformSession: (_id, task) => task(),
    platformById: (id) => ({ id, type: 'audit' }),
    adapters: { audit: { query: async () => { counts.started++; if (adapterGate) await adapterGate.promise; return { businessDate: date }; } } },
    savePerformance: () => { counts.saved++; return { expected_income: '10.00', record_count: 1, order_count_available: 1 }; },
    savePlatformAuthStatus() {}, storedAuthorizationSummary: () => ({ cookieCount: 1 }), recordSyncAttempt() {},
    readableError: (error) => error.message, isAuthenticationError: () => false,
    requestError: (message) => new Error(message),
  };
  vm.createContext(box);
  vm.runInContext(original('async function queryAndSave(', 'async function queryAndSaveRange('), box);
  return { box, counts };
}

test('原始查询执行器：等待浏览器名额期间取消，不启动平台查询或写入', async () => {
  const gate = deferred(); const controller = new AbortController();
  const { box, counts } = queryBoundary({ queueGate: gate });
  const pending = box.queryAndSave(1, date, { trigger: 'interval_sync_09:00', signal: controller.signal });
  const rejected = assert.rejects(pending, { name: 'AbortError' });
  controller.abort(); gate.resolve(); await rejected;
  assert.deepEqual(counts, { started: 0, saved: 0 });
});

test('原始查询执行器：平台响应回来前取消，不保存已取消结果', async () => {
  const gate = deferred(); const controller = new AbortController();
  const { box, counts } = queryBoundary({ adapterGate: gate });
  const pending = box.queryAndSave(1, date, { trigger: 'interval_sync_09:00', signal: controller.signal });
  const rejected = assert.rejects(pending, { name: 'AbortError' });
  await tick(); controller.abort(); gate.resolve(); await rejected;
  assert.deepEqual(counts, { started: 1, saved: 0 });
});

test('原始任务执行器：取消只关闭本用户查询会话，并等待真实清理', async () => {
  const work = deferred(), cleanup = deferred(), controller = new AbortController();
  const closed = []; let sent = false, settled = false;
  const box = {
    sessions: new Map([[1, { userId: 1, mode: 'operation', operationSignal: controller.signal }], [2, { userId: 1, mode: 'login', operationSignal: controller.signal }],
      [3, { userId: 2, mode: 'operation', operationSignal: new AbortController().signal }], [4, { userId: 1, mode: 'operation', operationSignal: new AbortController().signal }]]),
    closePlatformSession: async (id) => { closed.push(id); await cleanup.promise; },
    collectUserPerformances: async () => { await work.promise; return { rows: [], failures: [] }; },
    pushDingTalkByShop: async () => { sent = true; },
  };
  vm.createContext(box); vm.runInContext(original('async function executeScheduledJob(', 'const scheduler = createTaskScheduler('), box);
  const pending = box.executeScheduledJob({ id: 1 }, 'daily_push_14:00', date, 1, { signal: controller.signal });
  const observed = pending.then((value) => { settled = true; return value; }, (error) => { settled = true; throw error; });
  const rejected = assert.rejects(observed, { name: 'AbortError' });
  controller.abort(); work.resolve(); await tick();
  try {
    assert.deepEqual(closed, [1]); assert.equal(sent, false);
    assert.equal(settled, false, '真实会话清理完成前任务不应结束');
  } finally { cleanup.resolve(); await rejected; }
  assert.equal(settled, true);
});

test('原始任务执行器：已取消信号不开始查询，也不发送推送', async () => {
  const controller = new AbortController(); controller.abort(); const calls = [];
  const box = { sessions: new Map(), closePlatformSession: async () => {}, collectUserPerformances: async () => { calls.push('query'); }, pushDingTalkByShop: async () => { calls.push('push'); } };
  vm.createContext(box); vm.runInContext(original('async function executeScheduledJob(', 'const scheduler = createTaskScheduler('), box);
  await assert.rejects(box.executeScheduledJob({ id: 1 }, 'daily_push_14:00', date, 1, { signal: controller.signal }), { name: 'AbortError' });
  assert.deepEqual(calls, []);
});

test('原始采集与任务执行器：部分平台失败仍把成功数据和失败项交给推送', async () => {
  const pushed = []; const box = {
    sessions: new Map(), closePlatformSession: async () => {}, userPlatforms: () => [{ id: 1, name: '平台一', shop_name: '门店' }, { id: 2, name: '平台二', shop_name: '门店' }],
    queryAndSave: async (id) => { if (id === 2) throw new Error('模拟平台失败'); return { expected_income: '10.00' }; },
    performanceForPush: async () => { throw new Error('本场景应强制查询'); }, performancePushRow: (platform, record) => ({ platformId: platform.id, ...record }), readableError: (error) => error.message,
    pushDingTalkByShop: async (_userId, _date, rows, failures) => { pushed.push({ rows, failures }); },
  };
  vm.createContext(box);
  vm.runInContext(original('async function collectUserPerformances(', 'function beijingClock(') + original('async function executeScheduledJob(', 'const scheduler = createTaskScheduler('), box);
  const result = await box.executeScheduledJob({ id: 1 }, 'daily_push_14:00', date, 1, { signal: new AbortController().signal });
  assert.equal(result.rows.length, 1); assert.equal(result.failures.length, 1);
  assert.equal(pushed.length, 1); assert.equal(pushed[0].rows[0].platformId, 1);
  assert.equal(pushed[0].failures[0].error, '模拟平台失败');
});

test('原始关闭流程：先取消调度和停止新查询，等待会话清理再关闭数据库', async () => {
  const cleanup = deferred(), calls = [];
  const box = {
    console: { warn() {} }, clearInterval, clearTimeout, setTimeout,
    server: { close: () => calls.push('server.close') },
    scheduler: { close: async (options) => { calls.push('scheduler.close'); assert.equal(options.wait, false); assert.equal(options.cancelRunning, true); }, drain: async () => { calls.push('scheduler.drain'); } },
    browserOperations: { close: () => calls.push('browser.close'), drain: async () => { calls.push('browser.drain'); } },
    sessions: new Map([[1, {}], [2, {}]]), closePlatformSession: async (id) => { calls.push(`session.${id}`); await cleanup.promise; },
    remoteDesktops: { close: async () => { calls.push('desktop.close'); } },
    db: { close: () => calls.push('db.close') }, process: { exit: (code) => { calls.push(`exit.${code}`); } },
  };
  vm.createContext(box); vm.runInContext(original('let shuttingDown = false;', "process.once('SIGTERM'"), box);
  const pending = box.shutdown('SIGTERM');
  const outcome = pending.then(() => ({}), (error) => ({ error }));
  await tick();
  try {
    assert.ok(calls.indexOf('scheduler.close') < calls.indexOf('browser.close'));
    assert.equal(calls.includes('db.close'), false);
  } finally { cleanup.resolve(); const result = await outcome; if (result.error) throw result.error; }
  assert.ok(calls.indexOf('desktop.close') < calls.indexOf('db.close'));
  assert.equal(calls.at(-1), 'exit.0');
});
