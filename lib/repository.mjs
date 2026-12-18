export function requestError(message, status = 400) {
  return Object.assign(new Error(message), { status });
}

export function businessDate(value, fallback) {
  const date = value === undefined || value === null || value === '' ? fallback : value;
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw requestError('日期格式必须为 YYYY-MM-DD');
  const parsed = new Date(`${date}T00:00:00Z`);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) throw requestError('日期格式必须为 YYYY-MM-DD');
  return date;
}

export function inputName(value, label, maxLength = 40) {
  if (typeof value !== 'string' || !value.trim()) throw requestError(`请输入${label}`);
  const name = value.trim();
  if (name.length > maxLength) throw requestError(`${label}最多 ${maxLength} 个字符`);
  return name;
}

export function integerParameter(value, fallback, min, max, label) {
  if (value === null || value === undefined || value === '') return fallback;
  if (typeof value !== 'number' && typeof value !== 'string') throw requestError(`${label}必须是 ${min} 至 ${max} 的整数`);
  const number = Number(value);
  if (!Number.isInteger(number) || number < min || number > max) throw requestError(`${label}必须是 ${min} 至 ${max} 的整数`);
  return number;
}

export function migrateRepository(db) {
  const sql = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'shops'").get()?.sql || '';
  if (/name\s+TEXT\s+NOT\s+NULL\s+UNIQUE/i.test(sql)) {
    // 重建表前关闭外键检查，避免删除旧表时级联删除平台；事务保留全部原始 ID 和引用。
    db.pragma('foreign_keys = OFF');
    try {
      db.transaction(() => {
        db.exec(`CREATE TABLE shops_scoped (
          id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL,
          user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
          created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
          UNIQUE(user_id, name)
        );
        INSERT INTO shops_scoped(id, name, user_id, created_at) SELECT id, name, user_id, created_at FROM shops;
        DROP TABLE shops;
        ALTER TABLE shops_scoped RENAME TO shops;`);
        if (db.pragma('foreign_key_check').length) throw new Error('门店数据迁移未通过外键检查');
      })();
    } finally { db.pragma('foreign_keys = ON'); }
  }
  if (!db.prepare("SELECT 1 FROM pragma_table_info('performances') WHERE name = 'metric_source'").get()) {
    db.transaction(() => {
      db.exec('ALTER TABLE performances ADD COLUMN metric_source TEXT');
      const update = db.prepare('UPDATE performances SET metric_source = ? WHERE id = ?');
      const read = db.prepare('SELECT id,payload_json FROM performances WHERE id > ? ORDER BY id LIMIT 500');
      let lastId = 0;
      while (true) {
        const rows = read.all(lastId);
        if (!rows.length) break;
        for (const row of rows) {
          let payload; try { payload = JSON.parse(row.payload_json); } catch { payload = {}; }
          update.run(payload?.metricSource || payload?.source || '平台接口', row.id);
        }
        lastId = rows.at(-1).id;
      }
    })();
  }
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS shops_user_name_unique ON shops(user_id, name);
    CREATE INDEX IF NOT EXISTS performances_date_platform ON performances(business_date, platform_id);
    CREATE INDEX IF NOT EXISTS shops_user_id ON shops(user_id, id);
    CREATE INDEX IF NOT EXISTS sync_jobs_user_id ON sync_jobs(user_id, id DESC);
    CREATE INDEX IF NOT EXISTS user_sessions_expires_at ON user_sessions(expires_at);`);
}

function amount(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' && typeof value !== 'number') throw requestError('业绩金额格式无效');
  if (typeof value === 'string' && !value.trim()) throw requestError('业绩金额格式无效');
  const number = Number(value);
  if (!Number.isFinite(number)) throw requestError('业绩金额格式无效');
  return number.toFixed(2);
}

export function createPerformanceStore(db) {
  const get = db.prepare('SELECT * FROM performances WHERE platform_id = ? AND business_date = ?');
  const save = db.prepare(`INSERT INTO performances (
      platform_id, business_date, settle_amount, order_trans_amount, other_trans_amount, record_count,
      expected_income, actual_income, pending_income, average_order_value, order_count_available,
      payload_json, queried_at, metric_source
    ) VALUES (@platformId,@businessDate,@settleAmount,@orderTransAmount,@otherTransAmount,@recordCount,
      @expectedIncome,@actualIncome,@pendingIncome,@averageOrderValue,@orderCountAvailable,@payloadJson,@queriedAt,@metricSource)
    ON CONFLICT(platform_id,business_date) DO UPDATE SET
      settle_amount=excluded.settle_amount,order_trans_amount=excluded.order_trans_amount,other_trans_amount=excluded.other_trans_amount,
      record_count=CASE WHEN @recordCountProvided THEN excluded.record_count ELSE performances.record_count END,
      order_count_available=CASE WHEN @recordCountProvided THEN excluded.order_count_available ELSE performances.order_count_available END,
      expected_income=CASE WHEN @expectedProvided THEN excluded.expected_income ELSE performances.expected_income END,
      actual_income=CASE WHEN @actualProvided THEN excluded.actual_income ELSE performances.actual_income END,
      pending_income=CASE WHEN @pendingProvided THEN excluded.pending_income ELSE performances.pending_income END,
      average_order_value=CASE WHEN @averageProvided THEN excluded.average_order_value ELSE performances.average_order_value END,
      payload_json=excluded.payload_json,queried_at=excluded.queried_at,metric_source=excluded.metric_source`);
  return {
    get: (platformId, date) => get.get(platformId, date),
    save(platformId, performance) {
      if (!performance || typeof performance !== 'object') throw requestError('未获取到可保存的业绩数据');
      const date = businessDate(performance.businessDate);
      const count = performance.recordCount;
      if (count !== undefined && count !== null && (!Number.isInteger(count) || count < 0)) throw requestError('有效订单数必须是非负整数');
      const previous = get.get(platformId, date);
      const clearAverage = count === 0 || count === null || performance.expectedIncome === null;
      let payload = performance.payload ?? {};
      const retainedMetrics = ['expectedIncome','actualIncome','pendingIncome','averageOrderValue'].filter((name) => {
        const field = name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
        return performance[name] === undefined && previous?.[field] !== undefined && previous?.[field] !== null && !(name === 'averageOrderValue' && clearAverage);
      });
      if (count === undefined && previous?.order_count_available) retainedMetrics.push('recordCount');
      if (retainedMetrics.length) {
        let oldPayload; try { oldPayload = JSON.parse(previous.payload_json); } catch { oldPayload = {}; }
        payload = { ...payload, retainedMetrics,
          retainedSnapshot: oldPayload?.retainedSnapshot || { metricSource: previous.metric_source, queriedAt: previous.queried_at } };
      }
      save.run({
        platformId, businessDate: date, settleAmount: amount(performance.settleAmount) ?? '0.00',
        orderTransAmount: amount(performance.orderTransAmount) ?? '0.00', otherTransAmount: amount(performance.otherTransAmount) ?? '0.00',
        recordCount: count ?? 0, recordCountProvided: Number(count !== undefined), orderCountAvailable: Number(count !== undefined && count !== null),
        expectedIncome: amount(performance.expectedIncome), actualIncome: amount(performance.actualIncome), pendingIncome: amount(performance.pendingIncome),
        averageOrderValue: clearAverage ? null : amount(performance.averageOrderValue),
        expectedProvided: Number(performance.expectedIncome !== undefined), actualProvided: Number(performance.actualIncome !== undefined),
        pendingProvided: Number(performance.pendingIncome !== undefined), averageProvided: Number(performance.averageOrderValue !== undefined || clearAverage),
        payloadJson: JSON.stringify(payload), queriedAt: new Date().toISOString(),
        metricSource: String(performance.payload?.metricSource || performance.payload?.source || '平台接口'),
      });
      return get.get(platformId, date);
    },
  };
}

const performanceColumns = `id,platform_id,business_date,settle_amount,order_trans_amount,other_trans_amount,
  record_count,expected_income,actual_income,pending_income,average_order_value,order_count_available,queried_at,metric_source`;

function summaryResult(row) {
  return {
    total: row.total, expectedTotal: row.expectedCount ? (row.expectedCents / 100).toFixed(2) : null,
    pendingTotal: row.pendingCount ? (row.pendingCents / 100).toFixed(2) : null,
    orderTotal: row.orderCount ? row.orderTotal : null,
    averageOrderValue: row.averageOrders ? (row.averageCents / 100 / row.averageOrders).toFixed(2) : null,
    expectedCount: row.expectedCount, pendingCount: row.pendingCount, orderCount: row.orderCount, averageCount: row.averageCount,
  };
}

export function summarizePerformances(records) {
  const row = { total: records.length, expectedCount: 0, pendingCount: 0, orderCount: 0, averageCount: 0, expectedCents: 0, pendingCents: 0, orderTotal: 0, averageCents: 0, averageOrders: 0 };
  for (const record of records) {
    const expected = record.expected_income !== null && record.expected_income !== undefined && Number.isFinite(Number(record.expected_income));
    const pending = record.pending_income !== null && record.pending_income !== undefined && Number.isFinite(Number(record.pending_income));
    const orders = record.order_count_available !== 0 && record.record_count !== null && record.record_count !== undefined && Number.isFinite(Number(record.record_count));
    if (expected) { row.expectedCount++; row.expectedCents += Math.round(Number(record.expected_income) * 100); }
    if (pending) { row.pendingCount++; row.pendingCents += Math.round(Number(record.pending_income) * 100); }
    if (orders) { row.orderCount++; row.orderTotal += Number(record.record_count); }
    if (expected && orders && Number(record.record_count) > 0) { row.averageCount++; row.averageCents += Math.round(Number(record.expected_income) * 100); row.averageOrders += Number(record.record_count); }
  }
  return summaryResult(row);
}

export function performanceHistory(db, platformId, params) {
  const read = (name) => params?.get ? params.get(name) : params?.[name];
  const paged = ['startDate', 'endDate', 'page', 'pageSize'].some((name) => read(name) !== undefined && read(name) !== null);
  if (!paged) return db.prepare('SELECT * FROM performances WHERE platform_id = ? ORDER BY business_date DESC LIMIT 90').all(platformId);
  const start = read('startDate') ? businessDate(read('startDate')) : '0001-01-01';
  const end = read('endDate') ? businessDate(read('endDate')) : '9999-12-31';
  if (start > end) throw requestError('开始日期不能晚于结束日期');
  const page = integerParameter(read('page'), 1, 1, 100000, '页码');
  const pageSize = integerParameter(read('pageSize'), 100, 1, 200, '每页记录数');
  const where = 'WHERE platform_id = ? AND business_date >= ? AND business_date <= ?';
  const row = db.prepare(`SELECT COUNT(*) AS total,
    COUNT(expected_income) AS expectedCount,COALESCE(SUM(ROUND(CAST(expected_income AS REAL)*100)),0) AS expectedCents,
    COUNT(pending_income) AS pendingCount,COALESCE(SUM(ROUND(CAST(pending_income AS REAL)*100)),0) AS pendingCents,
    COALESCE(SUM(CASE WHEN order_count_available != 0 THEN 1 ELSE 0 END),0) AS orderCount,
    COALESCE(SUM(CASE WHEN order_count_available != 0 THEN record_count ELSE 0 END),0) AS orderTotal,
    COALESCE(SUM(CASE WHEN expected_income IS NOT NULL AND order_count_available != 0 AND record_count > 0 THEN 1 ELSE 0 END),0) AS averageCount,
    COALESCE(SUM(CASE WHEN expected_income IS NOT NULL AND order_count_available != 0 AND record_count > 0 THEN ROUND(CAST(expected_income AS REAL)*100) ELSE 0 END),0) AS averageCents,
    COALESCE(SUM(CASE WHEN expected_income IS NOT NULL AND order_count_available != 0 AND record_count > 0 THEN record_count ELSE 0 END),0) AS averageOrders
    FROM performances ${where}`).get(platformId, start, end);
  const records = db.prepare(`SELECT ${performanceColumns} FROM performances ${where} ORDER BY business_date DESC LIMIT ? OFFSET ?`).all(platformId, start, end, pageSize, (page - 1) * pageSize);
  return { records, total: row.total, page, pageSize, hasMore: page * pageSize < row.total, summary: summaryResult(row) };
}

export function createDashboardQueries(db) {
  return {
    shops: db.prepare('SELECT * FROM shops WHERE user_id = ? ORDER BY name COLLATE NOCASE'),
    platforms: db.prepare(`SELECT platforms.* FROM platforms JOIN shops ON shops.id = platforms.shop_id WHERE shops.user_id = ? ORDER BY platforms.shop_id, platforms.id`),
    performances: db.prepare(`SELECT ${performanceColumns.split(',').map((column) => `performances.${column.trim()}`).join(',')}
      FROM performances JOIN platforms ON platforms.id = performances.platform_id JOIN shops ON shops.id = platforms.shop_id
      WHERE performances.business_date = ? AND shops.user_id = ?`),
    statuses: db.prepare(`SELECT platform_auth_status.* FROM platform_auth_status JOIN platforms ON platforms.id=platform_auth_status.platform_id
      JOIN shops ON shops.id=platforms.shop_id WHERE shops.user_id=?`),
    recentJobs: db.prepare(`SELECT id,job_type,business_date,status,success_count,failure_count,error_message,started_at,finished_at
      FROM sync_jobs WHERE user_id=? ORDER BY id DESC LIMIT 6`),
  };
}
