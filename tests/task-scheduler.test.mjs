import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { clockMinutes, dueScheduleSlots, createTaskScheduler } from '../lib/task-scheduler.mjs';

const date = '2026-12-18';
const settings = { sync_enabled: 1, push_enabled: 1, sync_time: '12:00', sync_interval_minutes: 120, sync_window_start: '09:00', sync_window_end: '23:00', push_times: '14:00,22:30' };
const quiet = { warn() {}, error() {} };
function fixture(options = {}) {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE users (id INTEGER PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 1); INSERT INTO users(id) VALUES(1),(2)');
  const scheduler = createTaskScheduler({ db, execute: async () => ({ rows: [], failures: [] }), getUserSettings: () => ({ ...settings }), clock: () => ({ date, time: '12:00' }), logger: quiet, ...options });
  return { db, scheduler, async close() { await scheduler.close(); db.close(); } };
}
function deferred() {
  let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve };
}
const tick = () => new Promise((resolve) => setImmediate(resolve));

test('到期补偿保留新版同步窗口和推送唯一计划，不生成前日任务', () => {
  const slots = dueScheduleSlots(settings, { date, time: '14:03' });
  assert.deepEqual(slots.map((slot) => slot.jobType), ['interval_sync_09:00', 'interval_sync_11:00', 'interval_sync_13:00', 'daily_push_14:00']);
  assert.equal(slots.some((slot) => slot.jobType === 'previous_day_sync'), false);
  assert.equal(slots.at(-1).plannedAt, '2026-12-18T06:00:00.000Z');
  assert.deepEqual(dueScheduleSlots({ ...settings, sync_enabled: 0, push_enabled: 0 }, { date, time: '23:59' }), []);
  assert.equal(clockMinutes('24:00'), undefined);
  assert.equal(clockMinutes('09:15'), 555);
});

test('慢任务不阻塞扫描，越过计划分钟仍发现后续任务', async () => {
  let time = '12:00'; const held = deferred(); const calls = [];
  const f = fixture({ clock: () => ({ date, time }), getUserSettings: () => ({ sync_enabled: 1, push_enabled: 1, sync_time: '12:01', sync_window_start: '12:01', sync_window_end: '12:01', sync_interval_minutes: 120, push_times: '12:00' }), execute: async (user, type) => { calls.push([user.id, type]); if (type === 'daily_push_12:00') await held.promise; return { rows: [], failures: [] }; } });
  try {
    assert.equal(f.scheduler.scan().queuedCount, 2);
    await tick(); assert.equal(f.scheduler.runningCount, 2);
    time = '12:02'; assert.equal(f.scheduler.scan().queuedCount, 2);
    assert.equal(f.scheduler.scan().queuedCount, 0);
    held.resolve(); await f.scheduler.drain();
    assert.equal(calls.length, 4);
    assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM sync_jobs WHERE status='success'").get().n, 4);
  } finally { held.resolve(); await f.close(); }
});

test('同用户任务串行，不同用户可执行，成功任务不自动重放', async () => {
  const held = deferred(), calls = [];
  const f = fixture({ execute: async (user, type) => { calls.push([user.id, type]); if (user.id === 1 && type === 'interval_sync_09:00') await held.promise; return { rows: [{ id: 1 }], failures: [] }; } });
  try {
    f.scheduler.enqueue({ id: 1 }, 'interval_sync_09:00', date);
    f.scheduler.enqueue({ id: 1 }, 'interval_sync_11:00', date);
    f.scheduler.enqueue({ id: 2 }, 'interval_sync_09:00', date);
    await tick(); assert.deepEqual(calls, [[1, 'interval_sync_09:00'], [2, 'interval_sync_09:00']]);
    held.resolve(); await f.scheduler.drain(); assert.equal(calls.length, 3);
    assert.equal(f.scheduler.enqueue({ id: 1 }, 'interval_sync_09:00', date).skipped, true);
    await f.scheduler.drain(); assert.equal(calls.length, 3);
  } finally { held.resolve(); await f.close(); }
});

test('重启立即恢复无租约遗留 running，queued继续执行', async () => {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE users(id INTEGER PRIMARY KEY,enabled INTEGER DEFAULT 1); INSERT INTO users(id) VALUES(1);
    CREATE TABLE sync_jobs(id INTEGER PRIMARY KEY,user_id INTEGER,job_type TEXT,business_date TEXT,status TEXT,
    success_count INTEGER DEFAULT 0,failure_count INTEGER DEFAULT 0,error_message TEXT,started_at TEXT DEFAULT CURRENT_TIMESTAMP,finished_at TEXT,UNIQUE(user_id,job_type,business_date));
    INSERT INTO sync_jobs(user_id,job_type,business_date,status) VALUES(1,'daily_push_14:00','2026-12-18','running'),(1,'interval_sync_11:00','2026-12-18','queued')`);
  const scheduler = createTaskScheduler({ db, execute: async () => ({ rows: [], failures: [] }), getUserSettings: () => ({ sync_enabled: 1, push_enabled: 0, sync_window_start: '23:00', sync_window_end: '23:00' }), clock: () => ({ date, time: '14:00' }), logger: quiet });
  try {
    assert.equal(db.prepare('SELECT status FROM sync_jobs WHERE id=1').get().status, 'failed');
    scheduler.scan(); await scheduler.drain();
    assert.equal(db.prepare('SELECT status FROM sync_jobs WHERE id=2').get().status, 'success');
  } finally { await scheduler.close(); db.close(); }
});

test('第二个调度器不误回收同进程仍活跃的任务', async () => {
  const held = deferred(); const f = fixture({ execute: async () => { await held.promise; return { rows: [], failures: [] }; } });
  let another;
  try {
    const job = f.scheduler.enqueue({ id: 1 }, 'interval_sync_09:00', date);
    await tick();
    another = createTaskScheduler({ db: f.db, execute: async () => ({ rows: [], failures: [] }), getUserSettings: () => ({ sync_enabled: 0, push_enabled: 0 }), clock: () => ({ date, time: '12:00' }), logger: quiet });
    assert.equal(f.db.prepare('SELECT status FROM sync_jobs WHERE id=?').get(job.jobId).status, 'running');
    held.resolve(); await f.scheduler.drain();
    assert.equal(f.db.prepare('SELECT status FROM sync_jobs WHERE id=?').get(job.jobId).status, 'success');
  } finally { held.resolve(); await another?.close(); await f.close(); }
});

test('失败与部分任务可人工重试，越权和成功重复执行被拒绝', async () => {
  let attempt = 0;
  const f = fixture({ execute: async () => { attempt++; if (attempt === 1) throw new Error('模拟网络错误'); if (attempt === 2) return { rows: [{ id: 1 }], failures: [{ name: '平台二', error: '尚未登录' }] }; return { rows: [{ id: 1 }, { id: 2 }], failures: [] }; } });
  try {
    const { jobId } = f.scheduler.enqueue({ id: 1 }, 'daily_push_14:00', date);
    await f.scheduler.drain(); assert.equal(f.db.prepare('SELECT status FROM sync_jobs WHERE id=?').get(jobId).status, 'failed');
    await assert.rejects(f.scheduler.retry({ id: 2 }, jobId), { status: 404 });
    const partial = await f.scheduler.retry({ id: 1 }, jobId); assert.equal(partial.failures.length, 1);
    assert.equal(f.db.prepare('SELECT status FROM sync_jobs WHERE id=?').get(jobId).status, 'partial');
    await f.scheduler.retry({ id: 1 }, jobId); assert.equal(f.db.prepare('SELECT status FROM sync_jobs WHERE id=?').get(jobId).status, 'success');
    await assert.rejects(f.scheduler.retry({ id: 1 }, jobId), /已完成任务不能重复执行/);
  } finally { await f.close(); }
});

test('跨日推送不会自动发送，人工重试明确允许历史任务', async () => {
  const calls = []; const f = fixture({ execute: async (_user, _type, businessDate) => { calls.push(businessDate); return { rows: [], failures: [] }; } });
  try {
    const { jobId } = f.scheduler.enqueue({ id: 1 }, 'daily_push_14:00', '2026-12-17');
    await f.scheduler.drain(); assert.deepEqual(calls, []);
    assert.equal(f.db.prepare('SELECT status FROM sync_jobs WHERE id=?').get(jobId).status, 'failed');
    await f.scheduler.retry({ id: 1 }, jobId); assert.deepEqual(calls, ['2026-12-17']);
  } finally { await f.close(); }
});

test('停止后不执行等待任务，重建调度器恢复剩余队列', async () => {
  const held = deferred(); const calls = []; const f = fixture({ execute: async (_user, type) => { calls.push(type); await held.promise; return { rows: [], failures: [] }; } });
  let restarted;
  try {
    f.scheduler.enqueue({ id: 1 }, 'interval_sync_09:00', date);
    const pending = f.scheduler.enqueue({ id: 1 }, 'interval_sync_11:00', date);
    await tick(); await f.scheduler.close({ wait: false });
    assert.equal(f.scheduler.enqueue({ id: 2 }, 'interval_sync_09:00', date).reason, 'closed');
    held.resolve(); await f.scheduler.drain(); assert.deepEqual(calls, ['interval_sync_09:00']);
    assert.equal(f.db.prepare('SELECT status FROM sync_jobs WHERE id=?').get(pending.jobId).status, 'queued');
    restarted = createTaskScheduler({ db: f.db, execute: async (_user, type) => { calls.push(type); return { rows: [], failures: [] }; }, getUserSettings: () => ({ sync_enabled: 1, push_enabled: 0, sync_window_start: '23:00', sync_window_end: '23:00' }), clock: () => ({ date, time: '12:00' }), logger: quiet });
    restarted.scan(); await restarted.drain(); assert.deepEqual(calls, ['interval_sync_09:00', 'interval_sync_11:00']);
  } finally { held.resolve(); await restarted?.close(); await f.close(); }
});

test('任务截止时间发送取消信号，清理完成前不释放用户队列', async () => {
  let aborted = false; const cleanup = deferred(); const calls = [];
  const f = fixture({ executionTimeoutMs: 30, execute: async (_user, type, _date, _id, { signal }) => { calls.push(type); if (type === 'interval_sync_09:00') { signal.addEventListener('abort', () => { aborted = true; }); await cleanup.promise; } return { rows: [], failures: [] }; } });
  try {
    const first = f.scheduler.enqueue({ id: 1 }, 'interval_sync_09:00', date);
    const second = f.scheduler.enqueue({ id: 1 }, 'interval_sync_11:00', date);
    await new Promise((resolve) => setTimeout(resolve, 50)); assert.equal(aborted, true);
    assert.equal(f.db.prepare('SELECT status FROM sync_jobs WHERE id=?').get(first.jobId).status, 'failed');
    assert.deepEqual(calls, ['interval_sync_09:00']);
    cleanup.resolve(); await f.scheduler.drain();
    assert.equal(f.db.prepare('SELECT status FROM sync_jobs WHERE id=?').get(second.jobId).status, 'success');
  } finally { cleanup.resolve(); await f.close(); }
});

test('租约扫描保留新鲜外部任务，回收已过期任务', async () => {
  let logicalTime = Date.parse('2026-12-18T04:00:00.000Z');
  const f = fixture({ nowMs: () => logicalTime, getUserSettings: () => ({ sync_enabled: 0, push_enabled: 0 }), leaseMs: 100, heartbeatMs: 25 });
  try {
    const row = f.db.prepare(`INSERT INTO sync_jobs(user_id,job_type,business_date,status,owner_id,run_token,heartbeat_at)
      VALUES(1,'interval_sync_09:00',?,'running','99999999-test','外部任务令牌',?)`).run(date, new Date(logicalTime).toISOString());
    assert.equal(f.scheduler.scan().recoveredCount, 0);
    logicalTime += 101;
    assert.equal(f.scheduler.scan().recoveredCount, 1);
    assert.equal(f.db.prepare('SELECT status FROM sync_jobs WHERE id=?').get(row.lastInsertRowid).status, 'failed');
  } finally { await f.close(); }
});

test('活跃任务写心跳，重复人工重试不会并发执行', async () => {
  let logicalTime = Date.parse('2026-12-18T04:00:00.000Z');
  const held = deferred();
  const f = fixture({ nowMs: () => logicalTime, leaseMs: 100, heartbeatMs: 10, execute: async () => { await held.promise; return { rows: [], failures: [] }; } });
  try {
    const { jobId } = f.scheduler.enqueue({ id: 1 }, 'interval_sync_09:00', date);
    await tick(); logicalTime += 25;
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(f.db.prepare('SELECT heartbeat_at FROM sync_jobs WHERE id=?').get(jobId).heartbeat_at, new Date(logicalTime).toISOString());
    await assert.rejects(f.scheduler.retry({ id: 1 }, jobId), /任务正在执行/);
    held.resolve(); await f.scheduler.drain();
  } finally { held.resolve(); await f.close(); }
});

test('一个用户设置异常不阻断其他用户的计划扫描', async () => {
  const f = fixture({ getUserSettings: (id) => { if (id === 1) throw new Error('模拟用户配置损坏'); return { sync_enabled: 1, push_enabled: 0, sync_time: '12:00', sync_window_start: '12:00', sync_window_end: '12:00', sync_interval_minutes: 120 }; } });
  try {
    assert.equal(f.scheduler.scan().queuedCount, 1);
    await f.scheduler.drain();
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM sync_jobs WHERE user_id=2 AND status=?').get('success').n, 1);
  } finally { await f.close(); }
});

test('较早同日补偿同步明确合并，仅执行最新快照', async () => {
  const calls = []; const f = fixture({ execute: async (user, type) => { calls.push([user.id, type]); return { rows: [], failures: [] }; } });
  try {
    const scanned = f.scheduler.scan(); assert.equal(scanned.queuedCount, 4); assert.equal(scanned.skippedCount, 2);
    await f.scheduler.drain(); assert.deepEqual(calls, [[1, 'interval_sync_11:00'], [2, 'interval_sync_11:00']]);
    assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM sync_jobs WHERE status='skipped'").get().n, 2);
    assert.equal(f.scheduler.scan().queuedCount, 0); await f.scheduler.drain(); assert.equal(calls.length, 2);
  } finally { await f.close(); }
});

test('存量前日同步任务仍可人工重试，自动扫描不恢复旧计划', async () => {
  const calls = []; const f = fixture({ execute: async (_user, type, businessDate) => { calls.push([type, businessDate]); return { rows: [], failures: [] }; } });
  try {
    const id = f.db.prepare("INSERT INTO sync_jobs(user_id,job_type,business_date,status) VALUES(1,'previous_day_sync','2026-12-17','failed')").run().lastInsertRowid;
    await f.scheduler.retry({ id: 1 }, id); assert.deepEqual(calls, [['previous_day_sync', '2026-12-17']]);
    f.scheduler.scan(); await f.scheduler.drain();
    assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM sync_jobs WHERE job_type='previous_day_sync'").get().n, 1);
  } finally { await f.close(); }
});

test('自动开关关闭后等待任务跳过，未开始的前日计划也不自动恢复', async () => {
  let enabled = 1; const calls = [];
  const f = fixture({ getUserSettings: () => ({ ...settings, sync_enabled: enabled, push_enabled: enabled }), execute: async (_user, type) => { calls.push(type); return { rows: [], failures: [] }; } });
  try {
    const push = f.scheduler.enqueue({ id: 1 }, 'daily_push_14:00', date);
    enabled = 0; await f.scheduler.drain();
    assert.equal(f.db.prepare('SELECT status FROM sync_jobs WHERE id=?').get(push.jobId).status, 'skipped');
    enabled = 1;
    const previous = f.scheduler.enqueue({ id: 1 }, 'previous_day_sync', '2026-12-17');
    await f.scheduler.drain();
    assert.equal(f.db.prepare('SELECT status FROM sync_jobs WHERE id=?').get(previous.jobId).status, 'skipped');
    assert.deepEqual(calls, []);
  } finally { await f.close(); }
});

test('关闭服务可协作取消执行中任务，保留未开始队列', async () => {
  let aborted = false;
  const f = fixture({ execute: async (_user, _type, _date, _id, { signal }) => {
    await new Promise((resolve) => signal.addEventListener('abort', () => { aborted = true; resolve(); }, { once: true }));
    return { rows: [], failures: [] };
  } });
  try {
    const first = f.scheduler.enqueue({ id: 1 }, 'interval_sync_09:00', date);
    const second = f.scheduler.enqueue({ id: 1 }, 'interval_sync_11:00', date);
    await tick(); await f.scheduler.close({ wait: true, cancelRunning: true });
    assert.equal(aborted, true);
    assert.equal(f.db.prepare('SELECT status FROM sync_jobs WHERE id=?').get(first.jobId).status, 'failed');
    assert.equal(f.db.prepare('SELECT status FROM sync_jobs WHERE id=?').get(second.jobId).status, 'queued');
  } finally { await f.close(); }
});

test('补偿合并不改变正在运行的旧时段或人工重试任务', async () => {
  const held = deferred(); const calls = [];
  const f = fixture({ execute: async (user, type) => { calls.push([user.id, type]); if (user.id === 1 && type === 'interval_sync_09:00') await held.promise; return { rows: [], failures: [] }; } });
  let retry;
  try {
    const running = f.scheduler.enqueue({ id: 1 }, 'interval_sync_09:00', date);
    await tick();
    const manualId = Number(f.db.prepare("INSERT INTO sync_jobs(user_id,job_type,business_date,status) VALUES(1,'interval_sync_10:00',?,'failed')").run(date).lastInsertRowid);
    retry = f.scheduler.retry({ id: 1 }, manualId);
    f.scheduler.scan();
    assert.equal(f.db.prepare('SELECT status FROM sync_jobs WHERE id=?').get(running.jobId).status, 'running');
    assert.deepEqual(f.db.prepare('SELECT status,manual_retry FROM sync_jobs WHERE id=?').get(manualId), { status: 'queued', manual_retry: 1 });
    held.resolve(); await retry; await f.scheduler.drain();
    assert.deepEqual(calls.filter(([userId]) => userId === 1).map(([, type]) => type), ['interval_sync_09:00', 'interval_sync_10:00', 'interval_sync_11:00']);
  } finally { held.resolve(); await retry?.catch(() => {}); await f.close(); }
});

test('超时清理期间排队的同记录人工重试，在关闭时明确拒绝并保留', async () => {
  const cleanup = deferred();
  const f = fixture({ executionTimeoutMs: 20, execute: async () => { await cleanup.promise; return { rows: [], failures: [] }; } });
  let retry;
  try {
    const { jobId } = f.scheduler.enqueue({ id: 1 }, 'interval_sync_09:00', date);
    await new Promise((resolve) => setTimeout(resolve, 35));
    assert.equal(f.db.prepare('SELECT status FROM sync_jobs WHERE id=?').get(jobId).status, 'failed');
    retry = f.scheduler.retry({ id: 1 }, jobId);
    const rejected = assert.rejects(retry, { status: 503 });
    await f.scheduler.close({ wait: false }); await rejected;
    cleanup.resolve(); await f.scheduler.drain();
    assert.equal(f.db.prepare('SELECT status FROM sync_jobs WHERE id=?').get(jobId).status, 'queued');
  } finally { cleanup.resolve(); await retry?.catch(() => {}); await f.close(); }
});

test('旧超时执行清理后不能结算新人工重试，结果必须来自新执行', async () => {
  const cleanup = deferred(), nextResult = deferred(); let attempt = 0, settled = false;
  const f = fixture({ executionTimeoutMs: 25, execute: async () => { attempt++; if (attempt === 1) { await cleanup.promise; return { rows: [{ source: '旧执行' }], failures: [] }; } await nextResult.promise; return { rows: [{ source: '新执行' }], failures: [] }; } });
  let retry;
  try {
    const { jobId } = f.scheduler.enqueue({ id: 1 }, 'interval_sync_09:00', date);
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(f.db.prepare('SELECT status FROM sync_jobs WHERE id=?').get(jobId).status, 'failed');
    retry = f.scheduler.retry({ id: 1 }, jobId).then((result) => { settled = true; return result; });
    assert.equal(f.db.prepare('SELECT status FROM sync_jobs WHERE id=?').get(jobId).status, 'queued');
    cleanup.resolve(); await tick();
    assert.equal(attempt, 2); assert.equal(settled, false);
    assert.equal(f.db.prepare('SELECT status FROM sync_jobs WHERE id=?').get(jobId).status, 'running');
    nextResult.resolve(); const result = await retry; await f.scheduler.drain();
    assert.equal(result.rows[0].source, '新执行');
    assert.equal(f.db.prepare('SELECT status FROM sync_jobs WHERE id=?').get(jobId).status, 'success');
  } finally { cleanup.resolve(); nextResult.resolve(); await retry?.catch(() => {}); await f.close(); }
});
