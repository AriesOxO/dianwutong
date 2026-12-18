import { randomBytes } from 'node:crypto';

const activeOwners = new Map();
const isPushJob = (type) => String(type).startsWith('daily_push');

export function clockMinutes(value) {
  const match = String(value || '').match(/^([01]\d|2[0-3]):([0-5]\d)$/);
  return match ? Number(match[1]) * 60 + Number(match[2]) : undefined;
}

function timeText(minutes) {
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
}

function beijingClock() {
  const parts = new Intl.DateTimeFormat('en', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date()).reduce((all, part) => ({ ...all, [part.type]: part.value }), {});
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
}

export function dueScheduleSlots(settings, now) {
  const current = clockMinutes(now.time);
  if (!Number.isFinite(current) || !/^\d{4}-\d{2}-\d{2}$/.test(now.date)) return [];
  const slots = [];
  const add = (jobType, businessDate, minutes) => slots.push({
    jobType, businessDate, plannedAt: new Date(`${now.date}T${timeText(minutes)}:00+08:00`).toISOString(),
  });
  if (settings.sync_enabled) {
    const start = clockMinutes(settings.sync_window_start || '09:00');
    const end = clockMinutes(settings.sync_window_end || '23:00');
    const interval = Number(settings.sync_interval_minutes || 120);
    if ([start, end].every(Number.isFinite) && start <= end && Number.isInteger(interval) && interval >= 15 && interval <= 1440) {
      for (let minutes = start; minutes <= Math.min(current, end); minutes += interval) add(`interval_sync_${timeText(minutes)}`, now.date, minutes);
    }
  }
  if (settings.push_enabled) {
    const times = new Set(String(settings.push_times || settings.push_time || '14:00,22:30').split(',').map((value) => value.trim()));
    for (const time of times) {
      const minutes = clockMinutes(time);
      if (Number.isFinite(minutes) && minutes <= current) add(`daily_push_${time}`, now.date, minutes);
    }
  }
  return slots.sort((left, right) => left.plannedAt.localeCompare(right.plannedAt) || Number(isPushJob(left.jobType)) - Number(isPushJob(right.jobType)) || left.jobType.localeCompare(right.jobType));
}

function timestamp(value) {
  if (!value) return NaN;
  const text = String(value).replace(' ', 'T');
  return Date.parse(/Z$|[+-]\d{2}:\d{2}$/.test(text) ? text : `${text}Z`);
}

function ownerIsAlive(ownerId) {
  if (!ownerId) return false;
  const ownerPid = Number(String(ownerId).split('-')[0]);
  if (ownerPid === process.pid) return activeOwners.has(ownerId);
  if (!Number.isInteger(ownerPid) || ownerPid < 1) return false;
  try { process.kill(ownerPid, 0); return true; }
  catch (error) { return error.code === 'EPERM'; }
}

function jobError(message, status = 409) {
  const error = new Error(message); error.status = status; return error;
}

export function createTaskScheduler({ db, execute, getUserSettings, clock = beijingClock, nowMs = Date.now, logger = console, formatError = (error) => String(error?.message || error), leaseMs = 120_000, heartbeatMs = 30_000, executionTimeoutMs = 900_000 } = {}) {
  if (!db || typeof execute !== 'function' || typeof getUserSettings !== 'function') throw new TypeError('调度器需要数据库、任务执行器和用户设置读取函数');
  if (!(leaseMs > 0) || !(heartbeatMs > 0) || heartbeatMs >= leaseMs || !(executionTimeoutMs > 0)) throw new RangeError('调度器租约、心跳与任务截止时间无效');
  db.exec(`CREATE TABLE IF NOT EXISTS sync_jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    job_type TEXT NOT NULL, business_date TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued',
    success_count INTEGER NOT NULL DEFAULT 0, failure_count INTEGER NOT NULL DEFAULT 0,
    error_message TEXT, started_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, finished_at TEXT,
    UNIQUE(user_id, job_type, business_date)
  )`);
  for (const [name, definition] of Object.entries({ planned_at: 'TEXT', owner_id: 'TEXT', run_token: 'TEXT', heartbeat_at: 'TEXT', manual_retry: 'INTEGER NOT NULL DEFAULT 0' })) {
    if (!db.prepare("SELECT 1 FROM pragma_table_info('sync_jobs') WHERE name = ?").get(name)) db.exec(`ALTER TABLE sync_jobs ADD COLUMN ${name} ${definition}`);
  }
  db.exec('CREATE INDEX IF NOT EXISTS sync_jobs_queue ON sync_jobs(status, user_id, planned_at, id)');
  const statements = {
    enqueue: db.prepare(`INSERT OR IGNORE INTO sync_jobs (user_id, job_type, business_date, status, planned_at)
      VALUES (?, ?, ?, 'queued', ?)`),
    find: db.prepare('SELECT * FROM sync_jobs WHERE user_id = ? AND job_type = ? AND business_date = ?'),
    job: db.prepare('SELECT * FROM sync_jobs WHERE id = ?'),
    ownedJob: db.prepare('SELECT * FROM sync_jobs WHERE id = ? AND user_id = ?'),
    users: db.prepare('SELECT * FROM users WHERE enabled = 1 ORDER BY id'),
    user: db.prepare('SELECT * FROM users WHERE id = ? AND enabled = 1'),
    queued: db.prepare(`SELECT sync_jobs.* FROM sync_jobs JOIN users ON users.id = sync_jobs.user_id
      WHERE sync_jobs.status = 'queued' AND users.enabled = 1 ORDER BY COALESCE(sync_jobs.planned_at, sync_jobs.started_at), sync_jobs.id`),
    running: db.prepare("SELECT * FROM sync_jobs WHERE status = 'running'"),
    latestInterval: db.prepare(`SELECT id FROM sync_jobs WHERE user_id = ? AND business_date = ? AND status = 'queued'
      AND job_type LIKE 'interval_sync_%' AND manual_retry = 0 ORDER BY planned_at DESC, id DESC LIMIT 1`),
    coalesceIntervals: db.prepare(`UPDATE sync_jobs SET status = 'skipped', error_message = '已合并到同日较晚时段的同步任务', finished_at = ?
      WHERE user_id = ? AND business_date = ? AND status = 'queued' AND job_type LIKE 'interval_sync_%' AND manual_retry = 0 AND id <> ?`),
    claim: db.prepare(`UPDATE sync_jobs SET status = 'running', success_count = 0, failure_count = 0, error_message = NULL,
      started_at = ?, finished_at = NULL, owner_id = ?, run_token = ?, heartbeat_at = ? WHERE id = ? AND status = 'queued'`),
    heartbeat: db.prepare("UPDATE sync_jobs SET heartbeat_at = ? WHERE id = ? AND status = 'running' AND owner_id = ? AND run_token = ?"),
    finish: db.prepare(`UPDATE sync_jobs SET status = ?, success_count = ?, failure_count = ?, error_message = ?, finished_at = ?, heartbeat_at = NULL
      WHERE id = ? AND status = 'running' AND owner_id = ? AND run_token = ?`),
    interrupted: db.prepare(`UPDATE sync_jobs SET status = 'failed', error_message = ?, finished_at = ?, heartbeat_at = NULL
      WHERE id = ? AND status = 'running' AND COALESCE(run_token, '') = ?`),
    expiredPush: db.prepare(`UPDATE sync_jobs SET status = 'failed', error_message = '推送计划已跨日，需人工确认后重试', finished_at = ?
      WHERE id = ? AND status = 'queued'`),
    skip: db.prepare("UPDATE sync_jobs SET status = 'skipped', error_message = ?, finished_at = ? WHERE id = ? AND status = 'queued'"),
    failQueued: db.prepare("UPDATE sync_jobs SET status = 'failed', error_message = ?, finished_at = ? WHERE id = ? AND status = 'queued'"),
    retry: db.prepare(`UPDATE sync_jobs SET status = 'queued', success_count = 0, failure_count = 0, error_message = NULL,
      owner_id = NULL, run_token = NULL, heartbeat_at = NULL, finished_at = NULL, manual_retry = 1
      WHERE id = ? AND user_id = ? AND status IN ('failed', 'partial')`),
  };
  const ownerId = `${process.pid}-${randomBytes(12).toString('hex')}`;
  const tails = new Map();
  const scheduledIds = new Set();
  const activeJobs = new Map();
  const waiters = new Map();
  let closed = false;
  activeOwners.set(ownerId, activeJobs);
  const isoNow = () => new Date(nowMs()).toISOString();

  function settle(id, error, result) {
    const waiting = waiters.get(id) || [];
    waiters.delete(id);
    for (const waiter of waiting) { if (error) waiter.reject(error); else waiter.resolve(result); }
  }

  function recoverRunning(startup = false) {
    let recovered = 0;
    for (const job of statements.running.all()) {
      // 同进程中的另一个调度器仍在执行时，不能将其任务当作重启遗留任务。
      if (activeJobs.has(job.id) || activeOwners.get(job.owner_id)?.has(job.id)) continue;
      const latest = timestamp(job.heartbeat_at || job.started_at);
      const stale = !Number.isFinite(latest) || nowMs() - latest > leaseMs;
      if (!stale && (!startup || ownerIsAlive(job.owner_id))) continue;
      const message = startup ? '服务重启前任务未完成，请确认结果后重试' : '自动任务执行租约已过期，请确认结果后重试';
      if (statements.interrupted.run(message, isoNow(), job.id, job.run_token || '').changes) {
        recovered++; settle(job.id, jobError(message));
      }
    }
    if (recovered) logger.warn?.(`[调度] 已回收 ${recovered} 个中断任务`);
    return recovered;
  }

  async function runJob(id) {
    if (closed) return;
    const job = statements.job.get(id);
    if (!job || job.status !== 'queued') return;
    const user = statements.user.get(job.user_id);
    if (!user) return;
    if (isPushJob(job.job_type) && job.business_date !== clock().date && !job.manual_retry) {
      statements.expiredPush.run(isoNow(), id);
      settle(id, jobError('推送计划已跨日，需人工确认后重试'));
      return;
    }
    if (!job.manual_retry) {
      let settings;
      try { settings = getUserSettings(user.id); }
      catch (error) { statements.failQueued.run(formatError(error), isoNow(), id); settle(id, error); return; }
      const disabled = isPushJob(job.job_type) ? !settings.push_enabled : !settings.sync_enabled;
      if (disabled || job.job_type === 'previous_day_sync') {
        statements.skip.run(disabled ? '自动任务已停用，未执行等待计划' : '前日同步计划已停用，可按需手动查询历史', isoNow(), id);
        settle(id, jobError('自动任务已停用，未执行等待计划'));
        return;
      }
    }
    const runToken = randomBytes(16).toString('hex');
    const started = isoNow();
    if (!statements.claim.run(started, ownerId, runToken, started, id).changes) return;
    const controller = new AbortController();
    activeJobs.set(id, { runToken, controller });
    const heartbeat = setInterval(() => {
      try { statements.heartbeat.run(isoNow(), id, ownerId, runToken); }
      catch (error) { logger.error?.(`[调度] 任务 ${id} 心跳更新失败：${formatError(error)}`); }
    }, heartbeatMs);
    heartbeat.unref?.();
    let deadline;
    const timedOut = new Promise((_, reject) => {
      deadline = setTimeout(() => { controller.abort(); reject(jobError('自动任务执行超时，请确认结果后重试')); }, executionTimeoutMs);
    });
    const execution = Promise.resolve().then(() => execute(user, job.job_type, job.business_date, id, { signal: controller.signal }));
    try {
      const result = await Promise.race([execution, timedOut]);
      if (controller.signal.aborted) throw jobError('自动任务已取消，请确认结果后重试');
      const rows = result?.rows || [];
      const failures = result?.failures || [];
      const message = failures.map((item) => `${item.name || '平台'}：${item.error || '同步失败'}`).join('\n') || null;
      statements.finish.run(failures.length ? 'partial' : 'success', rows.length, failures.length, message, isoNow(), id, ownerId, runToken);
      settle(id, undefined, { ...result, rows, failures });
    } catch (error) {
      statements.finish.run('failed', 0, 0, formatError(error), isoNow(), id, ownerId, runToken);
      settle(id, error);
      logger.error?.(`[调度] 自动任务 ${id} 执行失败：${formatError(error)}`);
    } finally {
      clearInterval(heartbeat); clearTimeout(deadline);
      // 超时先反馈失败，但必须等执行器取消并清理结束，避免旧操作与下一任务并发写入或发送通知。
      if (controller.signal.aborted) await execution.catch(() => {});
      activeJobs.delete(id);
    }
  }

  function dispatchQueued() {
    if (closed) return;
    for (const job of statements.queued.all()) {
      if (scheduledIds.has(job.id)) continue;
      scheduledIds.add(job.id);
      const current = (tails.get(job.user_id) || Promise.resolve()).then(() => runJob(job.id));
      const tail = current.catch((error) => {
        settle(job.id, error);
        logger.error?.(`[调度] 任务 ${job.id} 调度失败：${formatError(error)}`);
      }).finally(() => {
        scheduledIds.delete(job.id);
        if (tails.get(job.user_id) === tail) tails.delete(job.user_id);
        if (closed && !tails.size) activeOwners.delete(ownerId);
        // 人工重试可能紧随任务结果返回；等上一轮清理完成后继续消费重新排队的同一记录。
        if (!closed) dispatchQueued();
      });
      tails.set(job.user_id, tail);
    }
  }

  function enqueue(user, jobType, businessDate, { plannedAt } = {}) {
    if (closed) return { skipped: true, reason: 'closed' };
    const inserted = statements.enqueue.run(user.id, jobType, businessDate, plannedAt || isoNow());
    const job = statements.find.get(user.id, jobType, businessDate);
    dispatchQueued();
    return { skipped: !inserted.changes, queued: job.status === 'queued', jobId: job.id };
  }

  function scan() {
    if (closed) return { queuedCount: 0, skippedCount: 0, recoveredCount: 0 };
    const recoveredCount = recoverRunning();
    const now = clock();
    let queuedCount = 0;
    let skippedCount = 0;
    for (const user of statements.users.all()) {
      try {
        const settings = getUserSettings(user.id);
        for (const slot of dueScheduleSlots(settings, now)) queuedCount += Number(Boolean(statements.enqueue.run(user.id, slot.jobType, slot.businessDate, slot.plannedAt).changes));
        // 补偿同步只需获取同日最新快照；保留各计划记录，显式说明被较晚时段合并的缺口。
        const latest = statements.latestInterval.get(user.id, now.date);
        if (latest) skippedCount += statements.coalesceIntervals.run(isoNow(), user.id, now.date, latest.id).changes;
      } catch (error) { logger.error?.(`[调度] 用户 ${user.id} 的计划扫描失败：${formatError(error)}`); }
    }
    dispatchQueued();
    return { queuedCount, skippedCount, recoveredCount };
  }

  function retry(user, jobId) {
    if (closed) return Promise.reject(jobError('服务正在停止，请稍后重试', 503));
    recoverRunning();
    const job = statements.ownedJob.get(jobId, user.id);
    if (!job) return Promise.reject(jobError('任务不存在', 404));
    if (!['failed', 'partial'].includes(job.status)) return Promise.reject(jobError(job.status === 'queued' ? '任务正在等待执行' : job.status === 'running' ? '任务正在执行，请稍后查看结果' : '已完成任务不能重复执行'));
    if (!statements.retry.run(jobId, user.id).changes) return Promise.reject(jobError('任务状态已变化，请刷新后重试'));
    const result = new Promise((resolve, reject) => {
      const waiting = waiters.get(jobId) || [];
      waiting.push({ resolve, reject }); waiters.set(jobId, waiting);
    });
    dispatchQueued();
    return result;
  }

  async function drain() {
    while (tails.size) await Promise.allSettled([...tails.values()]);
  }

  async function close({ wait = true, cancelRunning = false } = {}) {
    closed = true;
    if (cancelRunning) for (const job of activeJobs.values()) job.controller.abort();
    for (const id of [...waiters.keys()]) {
      // 超时后的人工重试可与仍在清理的旧执行共用记录 ID，此时新等待者仍属于 queued。
      if (!activeJobs.has(id) || statements.job.get(id)?.status === 'queued') settle(id, jobError('服务正在停止，任务已保留等待恢复', 503));
    }
    if (wait) await drain();
    if (!tails.size) activeOwners.delete(ownerId);
  }

  recoverRunning(true);
  return { scan, enqueue, retry, drain, close, recoverRunning, get pendingCount() { return scheduledIds.size; }, get runningCount() { return activeJobs.size; } };
}
