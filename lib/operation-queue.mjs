/** 限制浏览器并发和等待容量；任务结束后才释放执行名额。 */
export function createOperationQueue({ concurrency = 2, maxPending = 128 } = {}) {
  if (!Number.isInteger(concurrency) || concurrency < 1 || !Number.isInteger(maxPending) || maxPending < 1) throw new Error('浏览器队列配置无效');
  const pending = [];
  const keyed = new Map();
  const idleWaiters = new Set();
  let active = 0;
  let sequence = 0;
  let closed = false;

  const settleIdle = () => {
    if (active || pending.length) return;
    for (const resolve of idleWaiters) resolve();
    idleWaiters.clear();
  };
  function pump() {
    while (active < concurrency && pending.length) {
      // 等待时间参与排序，避免持续的高优先级操作饿死同步任务。
      pending.sort((left, right) => (right.priority + Math.floor((Date.now() - right.createdAt) / 10_000)) - (left.priority + Math.floor((Date.now() - left.createdAt) / 10_000)) || left.sequence - right.sequence);
      const item = pending.shift();
      item.signal?.removeEventListener('abort', item.abort);
      if (item.signal?.aborted) { item.reject(item.signal.reason || new Error('操作已取消')); continue; }
      active += 1;
      Promise.resolve().then(item.task).then(item.resolve, item.reject).finally(() => { active -= 1; pump(); settleIdle(); });
    }
    settleIdle();
  }
  function run(task, { priority = 0, key, signal } = {}) {
    if (closed) return Promise.reject(Object.assign(new Error('服务正在停止，请稍后重试'), { status: 503 }));
    if (signal?.aborted) return Promise.reject(signal.reason || new Error('操作已取消'));
    if (key !== undefined && keyed.has(key)) return keyed.get(key);
    if (pending.length >= maxPending) return Promise.reject(Object.assign(new Error('浏览器任务较多，请稍后重试'), { status: 429 }));
    let item;
    const result = new Promise((resolve, reject) => {
      item = { task, priority, signal, resolve, reject, createdAt: Date.now(), sequence: sequence++ };
      item.abort = () => {
        const index = pending.indexOf(item);
        if (index < 0) return;
        pending.splice(index, 1);
        reject(signal.reason || new Error('操作已取消'));
        settleIdle();
      };
      pending.push(item);
      signal?.addEventListener('abort', item.abort, { once: true });
    });
    if (key !== undefined) {
      keyed.set(key, result);
      result.then(() => { if (keyed.get(key) === result) keyed.delete(key); }, () => { if (keyed.get(key) === result) keyed.delete(key); });
    }
    pump();
    return result;
  }
  function close() {
    closed = true;
    for (const item of pending.splice(0)) {
      item.signal?.removeEventListener('abort', item.abort);
      item.reject(Object.assign(new Error('服务停止，操作尚未执行'), { status: 503 }));
    }
    settleIdle();
  }
  return { run, close, drain: () => active || pending.length ? new Promise((resolve) => idleWaiters.add(resolve)) : Promise.resolve(), stats: () => ({ active, pending: pending.length, closed }) };
}
