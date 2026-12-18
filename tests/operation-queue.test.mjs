import test from 'node:test';
import assert from 'node:assert/strict';
import { createOperationQueue } from '../lib/operation-queue.mjs';

function gate() { let release; const promise = new Promise((resolve) => { release = resolve; }); return { promise, release }; }

test('浏览器队列限制并发并在真实任务结束后执行等待操作', async () => {
  const queue = createOperationQueue({ concurrency: 2 });
  const first = gate(), second = gate();
  const events = [];
  const a = queue.run(async () => { events.push('甲开始'); await first.promise; events.push('甲结束'); });
  const b = queue.run(async () => { events.push('乙开始'); await second.promise; events.push('乙结束'); });
  const c = queue.run(() => { events.push('丙开始'); });
  await Promise.resolve();
  assert.deepEqual(events, ['甲开始', '乙开始']);
  first.release(); await a; await c;
  assert.deepEqual(events, ['甲开始', '乙开始', '甲结束', '丙开始']);
  second.release(); await b; await queue.drain();
  assert.equal(queue.stats().active, 0);
});

test('重复键合并请求，失败后可以重新执行', async () => {
  const queue = createOperationQueue();
  const hold = gate(); let called = 0;
  const a = queue.run(async () => { called++; await hold.promise; throw new Error('模拟失败'); }, { key: '平台1:日期' });
  const b = queue.run(() => { called++; }, { key: '平台1:日期' });
  assert.equal(a, b);
  const failure = assert.rejects(a, /模拟失败/);
  hold.release(); await failure;
  assert.equal(called, 1);
  assert.equal(await queue.run(() => 7, { key: '平台1:日期' }), 7);
});

test('取消等待操作不会执行任务，队列容量错误可恢复', async () => {
  const queue = createOperationQueue({ concurrency: 1, maxPending: 1 });
  const hold = gate(); const running = queue.run(() => hold.promise);
  const controller = new AbortController(); let executed = false;
  const waiting = queue.run(() => { executed = true; }, { signal: controller.signal });
  await assert.rejects(queue.run(() => {}), { status: 429 });
  const cancelled = assert.rejects(waiting, /取消/);
  controller.abort(new Error('用户取消')); await cancelled;
  hold.release(); await running; await queue.drain();
  assert.equal(executed, false);
});

test('停止队列拒绝未执行任务但等待运行任务完成', async () => {
  const queue = createOperationQueue({ concurrency: 1 });
  const hold = gate(); const running = queue.run(() => hold.promise);
  const pending = queue.run(() => {}); const rejected = assert.rejects(pending, { status: 503 });
  queue.close(); await rejected;
  await assert.rejects(queue.run(() => {}), { status: 503 });
  assert.equal(queue.stats().active, 1);
  hold.release(); await running; await queue.drain();
});
