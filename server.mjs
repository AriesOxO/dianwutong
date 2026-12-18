import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { createServer, request as httpRequest } from 'node:http';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import Database from 'better-sqlite3';
import { chromium } from 'playwright';

const port = Number(process.env.PORT || 3000);
const databaseFile = process.env.DATABASE_FILE || './data/flash-sale.sqlite';
const loginUrl = 'https://melody.shop.ele.me/login';
const taobaoDashboardUrl = (shopId) => `https://melody.shop.ele.me/app/shop/${shopId}/dashboard#app.shop.dashboard`;
const taobaoCommentsUrl = (shopId) => `https://melody.shop.ele.me/app/shop/${shopId}/comments#app.shop.comments`;
const billUrl = 'https://napos-bill-pc.faas.ele.me/napos-bill-pc/v2/bill-checking?shopType=SINGLE';
const queryUrl = 'https://agw.alsc.taobao.com/gw/h5api/ele-shop-bill-query.ShopSummaryQueryFacade.queryShopSettleSummaryInfoListByPage?source=ELE&h=napos-bill-pc.faas.ele.me';
const taobaoRatingQueryUrl = 'https://app-api.shop.ele.me/ugc/invoke/?method=ShopRatingService.getRateResult';
const meituanLoginUrl = 'https://e.waimai.meituan.com/new_fe/login_gw#/login';
const meituanHomeUrl = 'https://e.waimai.meituan.com/';
// 新版 Flutter 财务壳在部分账号上会白屏；桌面端旧财务统计页仍稳定生成每日收入趋势请求。
const meituanFinanceRoute = 'https://e.waimai.meituan.com/?time=__TIME__#https://waimaieapp.meituan.com/finance/page/pc/month-daily-bill';
// “对账首页 -> 账单信息 -> 待结算”加载新版财务壳，并请求 settleBillList。
const meituanReconciliationRoute = 'https://e.waimai.meituan.com/?time=__TIME__#https://waimaieapp.meituan.com/gw/static_resource/finance';
const meituanSettleListPath = '/finance/waimai/poiSettleBill/api/v2/settleBillList';
const meituanFinanceOrigin = 'https://waimaieapp.meituan.com';
const meituanDebugPortBase = Number(process.env.MEITUAN_DEBUG_PORT_BASE || 9400);
const meituanDesktopUserAgent = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36 Edg/151.0.0.0';
const jdLoginUrl = 'https://store.jddj.com/base/login';
const jdHomeUrl = 'https://store.jddj.com/';
const jdStatementUrl = 'https://store.jddj.com/financial/statement';
const jdMonthUrl = 'https://store.jddj.com/v3/financial/month/index';
const jdDailyQueryUrl = 'https://kunce-store.jddj.com/api/wm/view/data/realOverview';
const jdMonthApi = 'dsm.o2o.settlement.store.stats.getBillOrderMonthStatsDetail';
const macEdge = '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge';
const platformTypes = { taobao_flash: { name: '淘宝闪购' }, meituan_waimai: { name: '美团外卖' }, jd_dada: { name: '京东秒送' } };
const businessTimezone = 'Asia/Shanghai';
const remoteBrowserWidth = Number(process.env.REMOTE_BROWSER_WIDTH || 1280);
const remoteBrowserHeight = Number(process.env.REMOTE_BROWSER_HEIGHT || (process.env.REMOTE_DESKTOP === 'true' ? 1400 : 900));
const loginSessionTtlMs = Number(process.env.LOGIN_SESSION_TTL_MS || 10 * 60 * 1000);

const packageMetadata = JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8'));
const versionHistory = JSON.parse(await readFile(new URL('./version.json', import.meta.url), 'utf8'));
const appVersion = packageMetadata.version;

const dataDirectory = new URL('./data/', import.meta.url);
const settingsKeyFile = new URL('./data/.settings-key', import.meta.url);
await mkdir(dataDirectory, { recursive: true });
async function loadSettingsKey() {
  if (process.env.APP_ENCRYPTION_KEY) return createHash('sha256').update(process.env.APP_ENCRYPTION_KEY).digest();
  try { return await readFile(settingsKeyFile); }
  catch {
    const key = randomBytes(32);
    await writeFile(settingsKeyFile, key, { mode: 0o600 });
    return key;
  }
}
const settingsKey = await loadSettingsKey();
const db = new Database(databaseFile);
db.pragma('foreign_keys = ON');
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS user_sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS shops (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS platforms (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    shop_id INTEGER NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
    type TEXT NOT NULL,
    name TEXT NOT NULL,
    merchant_shop_id TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(shop_id, type, merchant_shop_id)
  );
  CREATE TABLE IF NOT EXISTS performances (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    platform_id INTEGER NOT NULL REFERENCES platforms(id) ON DELETE CASCADE,
    business_date TEXT NOT NULL,
    settle_amount TEXT NOT NULL,
    order_trans_amount TEXT NOT NULL,
    other_trans_amount TEXT NOT NULL,
    record_count INTEGER NOT NULL,
    expected_income TEXT,
    actual_income TEXT,
    pending_income TEXT,
    average_order_value TEXT,
    order_count_available INTEGER NOT NULL DEFAULT 1,
    payload_json TEXT NOT NULL,
    queried_at TEXT NOT NULL,
    UNIQUE(platform_id, business_date)
  );
  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS auth_sessions (
    platform_id INTEGER PRIMARY KEY REFERENCES platforms(id) ON DELETE CASCADE,
    storage_state TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS user_settings (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    dingtalk_token TEXT,
    dingtalk_secret TEXT,
    sync_enabled INTEGER NOT NULL DEFAULT 1,
    push_enabled INTEGER NOT NULL DEFAULT 1,
    sync_time TEXT NOT NULL DEFAULT '12:00',
    sync_interval_minutes INTEGER NOT NULL DEFAULT 120,
    sync_window_start TEXT NOT NULL DEFAULT '09:00',
    sync_window_end TEXT NOT NULL DEFAULT '23:00',
    push_time TEXT NOT NULL DEFAULT '22:30',
    push_times TEXT NOT NULL DEFAULT '14:00,22:30',
    timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
    updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS sync_jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    job_type TEXT NOT NULL,
    business_date TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'running',
    success_count INTEGER NOT NULL DEFAULT 0,
    failure_count INTEGER NOT NULL DEFAULT 0,
    error_message TEXT,
    started_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    finished_at TEXT,
    UNIQUE(user_id, job_type, business_date)
  );
  CREATE TABLE IF NOT EXISTS platform_auth_status (
    platform_id INTEGER PRIMARY KEY REFERENCES platforms(id) ON DELETE CASCADE,
    status TEXT NOT NULL,
    message TEXT,
    cookie_count INTEGER NOT NULL DEFAULT 0,
    source TEXT NOT NULL,
    checked_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE IF NOT EXISTS sync_attempt_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    platform_id INTEGER NOT NULL REFERENCES platforms(id) ON DELETE CASCADE,
    trigger TEXT NOT NULL,
    business_date TEXT NOT NULL,
    status TEXT NOT NULL,
    duration_ms INTEGER NOT NULL,
    error_message TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS sync_attempt_logs_platform_created_at
    ON sync_attempt_logs(platform_id, created_at DESC);
  CREATE TABLE IF NOT EXISTS reviews (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    platform_id INTEGER NOT NULL REFERENCES platforms(id) ON DELETE CASCADE,
    platform_review_id TEXT NOT NULL,
    merchant_shop_id TEXT NOT NULL,
    rating INTEGER NOT NULL,
    service_rating INTEGER,
    quality_rating INTEGER,
    package_rating INTEGER,
    content TEXT,
    image_urls_json TEXT,
    item_names_json TEXT,
    order_created_at TEXT,
    rating_at TEXT,
    replied INTEGER NOT NULL DEFAULT 0,
    reply_content TEXT,
    can_appeal INTEGER,
    appealed INTEGER,
    appeal_status TEXT,
    intercept_status_json TEXT,
    platform_status TEXT NOT NULL DEFAULT 'needs_verification',
    platform_status_reason TEXT,
    local_status TEXT NOT NULL DEFAULT 'pending_review',
    raw_payload TEXT NOT NULL,
    first_seen_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_seen_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(platform_id, platform_review_id)
  );
  CREATE INDEX IF NOT EXISTS reviews_platform_rating_at
    ON reviews(platform_id, rating_at DESC);
  CREATE INDEX IF NOT EXISTS reviews_platform_status
    ON reviews(platform_id, platform_status, local_status);
`);

if (!db.prepare("SELECT 1 FROM pragma_table_info('shops') WHERE name = 'user_id'").get()) {
  db.exec('ALTER TABLE shops ADD COLUMN user_id INTEGER REFERENCES users(id) ON DELETE CASCADE');
}
for (const [name, definition] of Object.entries({
  expected_income: 'TEXT', actual_income: 'TEXT', pending_income: 'TEXT', average_order_value: 'TEXT', order_count_available: 'INTEGER NOT NULL DEFAULT 1',
})) {
  if (!db.prepare("SELECT 1 FROM pragma_table_info('performances') WHERE name = ?").get(name)) db.exec(`ALTER TABLE performances ADD COLUMN ${name} ${definition}`);
}
if (!db.prepare("SELECT 1 FROM pragma_table_info('user_settings') WHERE name = 'push_times'").get()) {
  db.exec("ALTER TABLE user_settings ADD COLUMN push_times TEXT NOT NULL DEFAULT '14:00,22:30'");
}
for (const [name, definition] of Object.entries({
  sync_interval_minutes: "INTEGER NOT NULL DEFAULT 120",
  sync_window_start: "TEXT NOT NULL DEFAULT '09:00'",
  sync_window_end: "TEXT NOT NULL DEFAULT '23:00'",
})) {
  if (!db.prepare("SELECT 1 FROM pragma_table_info('user_settings') WHERE name = ?").get(name)) {
    db.exec(`ALTER TABLE user_settings ADD COLUMN ${name} ${definition}`);
  }
}
db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS platforms_type_merchant_shop_unique
  ON platforms(type, merchant_shop_id) WHERE merchant_shop_id NOT LIKE 'pending-%'`);

// 服务重启或浏览器异常退出后，释放遗留的执行中任务，避免任务永久卡住。
const recoveredJobs = db.prepare(`UPDATE sync_jobs
  SET status = 'failed', error_message = COALESCE(error_message, '服务重启前任务未完成'), finished_at = CURRENT_TIMESTAMP
  WHERE status = 'running' AND started_at < datetime('now', '-15 minutes')`).run();
if (recoveredJobs.changes) console.warn(`已回收 ${recoveredJobs.changes} 个超时自动任务`);

function passwordHash(password) {
  const salt = randomBytes(16);
  return `scrypt$${salt.toString('base64url')}$${scryptSync(password, salt, 64).toString('base64url')}`;
}

function passwordMatches(password, stored) {
  const [, saltText, hashText] = String(stored || '').split('$');
  if (!saltText || !hashText) return false;
  try {
    const actual = scryptSync(password, Buffer.from(saltText, 'base64url'), 64);
    const expected = Buffer.from(hashText, 'base64url');
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  } catch { return false; }
}

function ensureInitialUser() {
  const count = db.prepare('SELECT COUNT(*) AS count FROM users').get().count;
  if (!count) {
    const username = process.env.ADMIN_USERNAME?.trim();
    const password = process.env.ADMIN_PASSWORD;
    if (!username || !password) {
      if (db.prepare('SELECT COUNT(*) AS count FROM shops').get().count > 0) {
        throw new Error('数据库尚未初始化用户，请设置 ADMIN_USERNAME 和 ADMIN_PASSWORD 后重启服务');
      }
      return;
    }
    if (password.length < 8) throw new Error('ADMIN_PASSWORD 至少需要 8 个字符');
    db.prepare('INSERT INTO users (username, password_hash) VALUES (?, ?)').run(username, passwordHash(password));
  }
  const user = db.prepare('SELECT id FROM users ORDER BY id LIMIT 1').get();
  db.prepare('UPDATE shops SET user_id = ? WHERE user_id IS NULL').run(user.id);
  const legacy = db.prepare('SELECT key, value FROM settings WHERE key IN (?, ?)').all('dingtalk_token', 'dingtalk_secret');
  if (legacy.length) {
    const token = legacy.find((item) => item.key === 'dingtalk_token');
    const secret = legacy.find((item) => item.key === 'dingtalk_secret');
    db.prepare(`INSERT INTO user_settings (user_id, dingtalk_token, dingtalk_secret)
      VALUES (?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET
      dingtalk_token = COALESCE(user_settings.dingtalk_token, excluded.dingtalk_token),
      dingtalk_secret = COALESCE(user_settings.dingtalk_secret, excluded.dingtalk_secret)`).run(user.id, token?.value || null, secret?.value || null);
  }
  db.prepare('INSERT INTO user_settings (user_id) VALUES (?) ON CONFLICT(user_id) DO NOTHING').run(user.id);
}
ensureInitialUser();

let browser;
const sessions = new Map();
const platformLocks = new Map();
let browserOperationTail = Promise.resolve();
const execFileAsync = promisify(execFile);

const sessionCookieName = 'shop_session';
const sessionTtlMs = 7 * 24 * 60 * 60 * 1000;

function sessionHash(token) { return createHash('sha256').update(token).digest('hex'); }
function requestCookieValue(request, name) {
  const header = request.headers.cookie || '';
  return header.split(';').map((part) => part.trim()).find((part) => part.startsWith(`${name}=`))?.slice(name.length + 1);
}
function currentUser(request) {
  const token = requestCookieValue(request, sessionCookieName);
  if (!token) return undefined;
  const session = db.prepare(`SELECT users.* FROM user_sessions JOIN users ON users.id = user_sessions.user_id
    WHERE user_sessions.token_hash = ? AND user_sessions.expires_at > CURRENT_TIMESTAMP AND users.enabled = 1`).get(sessionHash(token));
  return session;
}
function issueSession(userId) {
  const token = randomBytes(32).toString('base64url');
  db.prepare('INSERT INTO user_sessions (user_id, token_hash, expires_at) VALUES (?, ?, ?)')
    .run(userId, sessionHash(token), new Date(Date.now() + sessionTtlMs).toISOString());
  return token;
}
function expireSession(request) {
  const token = requestCookieValue(request, sessionCookieName);
  if (token) db.prepare('DELETE FROM user_sessions WHERE token_hash = ?').run(sessionHash(token));
}
function requireUser(request) {
  const user = currentUser(request);
  if (!user) { const error = new Error('请先登录'); error.status = 401; throw error; }
  return user;
}
function setSessionCookie(response, token, maxAge = sessionTtlMs / 1000) {
  response.setHeader('set-cookie', `${sessionCookieName}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`);
}

function userSettings(userId) {
  db.prepare('INSERT INTO user_settings (user_id) VALUES (?) ON CONFLICT(user_id) DO NOTHING').run(userId);
  return db.prepare('SELECT * FROM user_settings WHERE user_id = ?').get(userId);
}
function publicUserSettings(userId) {
  const settings = userSettings(userId);
  const pushTimes = String(settings.push_times || settings.push_time || '14:00,22:30').split(',').map((time) => time.trim()).filter(Boolean);
  return {
    syncEnabled: Boolean(settings.sync_enabled), pushEnabled: Boolean(settings.push_enabled),
    syncTime: settings.sync_time,
    syncIntervalMinutes: Number(settings.sync_interval_minutes || 120),
    syncWindowStart: settings.sync_window_start || '09:00',
    syncWindowEnd: settings.sync_window_end || '23:00',
    pushTimes, pushTime: pushTimes[0], timezone: settings.timezone,
  };
}

function browserOptions() {
  const executablePath = process.env.BROWSER_EXECUTABLE || (existsSync(macEdge) ? macEdge : undefined);
  return {
    headless: process.env.HEADLESS === 'true',
    args: process.env.REMOTE_DESKTOP === 'true' ? [`--window-size=${remoteBrowserWidth},${remoteBrowserHeight}`] : ['--window-position=-32000,-32000', '--window-size=1280,900'],
    ...(executablePath ? { executablePath } : {}),
  };
}

function withBrowserOperation(task) {
  const previous = browserOperationTail;
  let release;
  browserOperationTail = new Promise((resolve) => { release = resolve; });
  return previous.catch(() => {}).then(task).finally(release);
}

function waitForJsonResponse(page, predicate, options) {
  // 页面跳转或浏览器被关闭时，Playwright 可能无法再读取已匹配响应的 body。
  // 始终将该错误转换为结果，避免在调用方开始 await 前触发未处理拒绝并退出 Node 进程。
  return page.waitForResponse(predicate, options).then(async (response) => {
    try {
      return { status: response.status(), payload: await response.json(), url: response.url() };
    } catch (error) {
      return { error };
    }
  }, (error) => ({ error }));
}

async function ensureBrowser() {
  if (browser?.isConnected()) return browser;
  browser = await chromium.launch(browserOptions());
  browser.on('disconnected', () => {
    browser = undefined;
    for (const [platformId, session] of sessions) {
      if (!session.external) sessions.delete(platformId);
    }
  });
  return browser;
}

function createSession(context, page, extra = {}) {
  const session = { context, page, authorization: undefined, capturedKsid: undefined, detectedShopId: undefined, ...extra };
  page.on('request', async (request) => {
    const headers = await request.headers();
    if (headers.ksid) session.capturedKsid = headers.ksid;
    const contextShopId = headers['x-agw-biz-context']?.match(/currentShopId=(\d+)/)?.[1];
    const shopId = headers['current-shop-id'] || contextShopId;
    if (/^\d{6,}$/.test(String(shopId || ''))) session.detectedShopId = String(shopId);
    if (request.url().includes('/finance/v4/h5/api/')) {
      const query = new URL(request.url()).searchParams;
      session.meituanQueryParams = {
        yodaReady: query.get('yodaReady') || 'h5',
        csecplatform: query.get('csecplatform') || '4',
        csecversion: query.get('csecversion') || '4.3.0',
      };
    }
    if (request.url().includes('/finance/v4/h5/api/statistics/incomeList')) {
      const query = new URL(request.url()).searchParams;
      session.meituanIncomeRequest = { url: request.url(), startDate: query.get('startDate'), endDate: query.get('endDate') };
    }
    if (new URL(request.url()).pathname === meituanSettleListPath) {
      const allowedHeaders = ['accept', 'accept-language', 'referer', 'user-agent', 'x-requested-with'];
      session.meituanSettleListRequest = {
        url: request.url(),
        headers: Object.fromEntries(allowedHeaders.filter((name) => headers[name]).map((name) => [name, headers[name]])),
      };
    }
    if (new URL(request.url()).pathname === '/v2/index/r/businessOverview') {
      const headers = await request.headers();
      session.meituanBusinessRequest = {
        url: request.url(), method: request.method(), body: request.postData() || undefined,
        contentType: headers['content-type'] || undefined,
      };
    }
    if (/(^|\.)jddj\.com\b/.test(new URL(request.url()).hostname)) {
      const refererShopId = headers.referer && new URL(headers.referer).searchParams.get('shopId');
      let body = {};
      try { body = JSON.parse(request.postData() || '{}'); } catch { /* 非 JSON 请求无需处理。 */ }
      const bodyShopId = body.searchParam?.shop_id_list?.[0] || body.stationNo;
      const shopId = headers.sno || refererShopId || bodyShopId;
      if (/^\d{6,}$/.test(String(shopId || ''))) session.detectedShopId = String(shopId);
    }
    if (new URL(request.url()).searchParams.get('api') === jdMonthApi) {
      const allowedHeaders = ['dsm-eid', 'dsm-platform', 'h5st', 'sno', 'x-referer-page', 'x-rp-client'];
      let body = {};
      const rawBody = request.postData() || '';
      try { body = JSON.parse(rawBody || '{}'); } catch { /* 非 JSON 请求无需处理。 */ }
      session.jdMonthRequest = {
        headers: Object.fromEntries(allowedHeaders.filter((name) => headers[name]).map((name) => [name, headers[name]])),
        body, month: body.month || rawBody.match(/"month"\s*:\s*"(\d{4}-\d{2})"/)?.[1],
      };
    }
    const jdApi = new URL(request.url()).searchParams.get('api');
    if (new URL(request.url()).pathname === '/api/wm/view/data/realOverview') {
      let body = {};
      try { body = JSON.parse(request.postData() || '{}'); } catch { /* 非 JSON 请求无需处理。 */ }
      session.jdRealOverviewRequest = { body, url: request.url() };
    }
    if (jdApi === 'dsm.newStore.settle.query.todayOrderSummary') session.jdTodaySummaryRequest = request.postData();
    if (jdApi === 'dsm.newStore.settle.bill.listSettleOrderByPage') session.jdSettledListRequest = request.postData();
  });
  page.on('response', async (response) => {
    const responseUrl = new URL(response.url());
    if (responseUrl.hostname === 'app-api.shop.ele.me' && responseUrl.pathname === '/ugc/invoke/') {
      try { session.taobaoReviewResponse = { status: response.status(), payload: await response.json(), url: response.url() }; } catch { /* 评价响应由同步流程自行读取。 */ }
      return;
    }
    if (responseUrl.pathname === '/api/naposOverview/queryOverviewRealTimeData') {
      try {
        session.taobaoDashboardResponse = { status: response.status(), payload: await response.json(), url: response.url() };
      } catch { /* 首页经营概况响应不可读取时，由查询流程给出明确错误。 */ }
      return;
    }
    if (responseUrl.pathname.includes('/finance/v4/h5/api/statistics/incomeList')) {
      try {
        session.meituanIncomeResponse = {
          status: response.status(), payload: await response.json(),
          startDate: responseUrl.searchParams.get('startDate'), endDate: responseUrl.searchParams.get('endDate'),
        };
      } catch { /* 响应不是 JSON 或不可读取。 */ }
      return;
    }
    if (responseUrl.pathname === '/v2/index/r/businessOverview') {
      try { session.meituanBusinessResponse = { status: response.status(), payload: await response.json() }; } catch { /* 响应不可读取时由查询流程报错。 */ }
      return;
    }
    if (responseUrl.pathname === meituanSettleListPath) {
      try { session.meituanSettleListResponse = { status: response.status(), payload: await response.json() }; } catch { /* 响应不可读取时由查询流程报错。 */ }
      return;
    }
    const jdApi = responseUrl.searchParams.get('api');
    if (jdApi === jdMonthApi) {
      try { session.jdMonthResponse = await response.json(); } catch { /* 响应不是 JSON 或不可读取。 */ }
      return;
    }
    if (jdApi === 'dsm.newStore.settle.query.todayOrderSummary') {
      try { session.jdTodaySummaryResponse = { status: response.status(), payload: await response.json() }; } catch { /* 响应不可读取时由查询流程报错。 */ }
      return;
    }
    if (jdApi === 'dsm.newStore.settle.bill.listSettleOrderByPage') {
      try { session.jdSettledListResponse = { status: response.status(), payload: await response.json() }; } catch { /* 响应不可读取时由查询流程报错。 */ }
    }
    if (responseUrl.pathname === '/api/wm/view/data/realOverview') {
      try { session.jdRealOverviewResponse = { status: response.status(), payload: await response.json() }; } catch { /* 响应不可读取时由查询流程报错。 */ }
    }
  });
  return Object.assign(session, extra);
}

function savedStorageState(platformId) {
  const value = db.prepare('SELECT storage_state FROM auth_sessions WHERE platform_id = ?').get(platformId)?.storage_state;
  if (!value) return undefined;
  try { return JSON.parse(decrypt(value)); }
  catch {
    db.prepare('DELETE FROM auth_sessions WHERE platform_id = ?').run(platformId);
    return undefined;
  }
}

function hasSavedStorageState(platformId) {
  return Boolean(db.prepare('SELECT 1 FROM auth_sessions WHERE platform_id = ?').get(platformId));
}

async function saveStorageState(platformId, context) {
  const state = await context.storageState();
  db.prepare(`INSERT INTO auth_sessions (platform_id, storage_state, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(platform_id) DO UPDATE SET storage_state = excluded.storage_state, updated_at = CURRENT_TIMESTAMP`).run(platformId, encrypt(JSON.stringify(state)));
}

function activeCookie(cookie) {
  return cookie.expires === -1 || cookie.expires > Date.now() / 1000;
}

function storedAuthorizationSummary(platform) {
  const state = savedStorageState(platform.id);
  const cookies = (state?.cookies || []).filter(activeCookie);
  const matches = (name, pattern) => cookies.some((cookie) => cookie.name === name && pattern.test(cookie.domain));
  const platformCookies = platform.type === 'meituan_waimai'
    ? cookies.filter(({ domain }) => /(^|\.)meituan\.com$/.test(domain))
    : platform.type === 'jd_dada'
      ? cookies.filter(({ domain }) => /(^|\.)(jddj|jd)\.com$/.test(domain))
      : cookies.filter(({ domain }) => /(^|\.)(ele\.me|taobao\.com)$/.test(domain));
  const ok = platform.type === 'meituan_waimai'
    ? ['wmPoiId', 'acctId', 'token'].every((name) => matches(name, /(^|\.)meituan\.com$/))
    : platform.type === 'jd_dada'
      ? ['thor', 'sdtoken', 'pin'].every((name) => matches(name, /(^|\.)(jddj|jd)\.com$/))
      : matches('ksid', /(^|\.)(ele\.me|taobao\.com)$/);
  return { ok, cookieCount: platformCookies.length };
}

function platformAuthStatus(platformId) {
  return db.prepare('SELECT * FROM platform_auth_status WHERE platform_id = ?').get(platformId);
}

function savePlatformAuthStatus(platformId, status, { message, cookieCount = 0, source = 'runtime' } = {}) {
  db.prepare(`INSERT INTO platform_auth_status (platform_id, status, message, cookie_count, source, checked_at)
    VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(platform_id) DO UPDATE SET status = excluded.status, message = excluded.message,
      cookie_count = excluded.cookie_count, source = excluded.source, checked_at = CURRENT_TIMESTAMP`)
    .run(platformId, status, message || null, cookieCount, source);
}

function isAuthenticationError(message) {
  return /尚未登录|登录态已失效|会话 Cookie|未获取到.*会话|登录成功但未获取到|请重新登录/i.test(message);
}

function recordSyncAttempt(platform, trigger, businessDate, startedAt, error) {
  const message = error ? readableError(error) : undefined;
  db.prepare(`INSERT INTO sync_attempt_logs (user_id, platform_id, trigger, business_date, status, duration_ms, error_message)
    VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(platform.user_id, platform.id, trigger, businessDate, error ? 'failed' : 'success', Date.now() - startedAt, message || null);
  const outcome = error ? `失败：${message}` : '成功';
  console[error ? 'warn' : 'info'](`[同步] ${trigger} ${platform.shop_name} · ${platform.name}（${platform.id}）${businessDate} ${outcome}，耗时 ${Date.now() - startedAt}ms`);
}

function renewLoginLease(platformId, session) {
  if (session.loginTimeout) clearTimeout(session.loginTimeout);
  session.mode = 'login';
  session.keepAlive = true;
  session.loginTimeout = setTimeout(() => {
    withPlatformLock(platformId, async () => {
      if (sessions.get(platformId) !== session || session.mode !== 'login') return;
      console.warn(`[登录] 平台 ${platformId} 登录窗口超时，已自动关闭`);
      await closePlatformSession(platformId);
    }).catch(() => {});
  }, loginSessionTtlMs);
  session.loginTimeout.unref?.();
}

async function connectMeituanBrowser(platformId) {
  const debugPort = meituanDebugPortBase + platformId;
  const profile = `/tmp/merchant-performance-meituan-${platformId}-${process.pid}`;
  let existingConnectionError;
  try {
    const existing = await fetch(`http://127.0.0.1:${debugPort}/json/version`);
    if (existing.ok) {
      try {
        return { browser: await chromium.connectOverCDP(`http://127.0.0.1:${debugPort}`) };
      } catch (error) {
        existingConnectionError = error;
      }
    }
  } catch {
    // 尚未启动独立浏览器。
  }
  if (existingConnectionError) throw new Error(`美团浏览器调试连接失败：${existingConnectionError.message}`);
  const executablePath = process.env.BROWSER_EXECUTABLE || (existsSync(macEdge) ? macEdge : chromium.executablePath());
  // 独立 Chromium 不带 Playwright 自动化标识，适合美团的真实交互登录。
  const child = spawn(executablePath, [
    `--remote-debugging-port=${debugPort}`, `--user-data-dir=${profile}`,
    '--remote-debugging-address=127.0.0.1', '--remote-allow-origins=*', '--disable-dev-shm-usage', '--renderer-process-limit=4',
    '--disable-blink-features=AutomationControlled', '--no-first-run', '--no-default-browser-check',
    '--lang=zh-CN', '--no-sandbox', '--disable-gpu', '--disable-gpu-sandbox',
    ...(process.env.REMOTE_DESKTOP === 'true' ? [] : ['--window-position=-32000,-32000']), `--window-size=${remoteBrowserWidth},${remoteBrowserHeight}`, meituanLoginUrl,
  ], { detached: false, stdio: 'ignore', env: { ...process.env, TZ: businessTimezone } });
  let launchError;
  let exitDescription;
  let lastConnectionError;
  child.once('error', (error) => { launchError = error; });
  child.once('exit', (code, signal) => { exitDescription = signal ? `被 ${signal} 终止` : `退出码 ${code}`; });
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (launchError || exitDescription) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
    try {
      const response = await fetch(`http://127.0.0.1:${debugPort}/json/version`);
      if (response.ok) {
        const connected = await chromium.connectOverCDP(`http://127.0.0.1:${debugPort}`);
        if (connected.contexts().length) return { browser: connected, browserProcess: child };
        await connected.close();
      }
    } catch (error) {
      // 浏览器正在启动，或 DevTools WebSocket 尚未就绪。
      lastConnectionError = error;
    }
  }
  try { child.kill('SIGTERM'); } catch { /* 浏览器可能已自行退出。 */ }
  const detail = exitDescription || launchError?.message || lastConnectionError?.message;
  throw new Error(`美团浏览器启动失败${detail ? `：${detail}` : ''}`);
}

async function applyMeituanDesktopIdentity(context, page) {
  try {
    const cdp = await context.newCDPSession(page);
    await cdp.send('Emulation.setTimezoneOverride', { timezoneId: businessTimezone });
    await cdp.send('Emulation.setUserAgentOverride', { userAgent: meituanDesktopUserAgent, platform: 'macOS' });
    return cdp;
  } catch {
    // 浏览器不支持 DevTools 覆盖时保留默认标识，后续由正常接口错误提示。
    return undefined;
  }
}

async function sessionFor(platformId) {
  const current = sessions.get(platformId);
  if (current?.page && !current.page.isClosed()) return current;
  const platform = db.prepare('SELECT type FROM platforms WHERE id = ?').get(platformId);
  if (!platform) throw new Error('平台不存在');
  if (platform.type === 'meituan_waimai') {
    const { browser: externalBrowser, browserProcess } = await connectMeituanBrowser(platformId);
    const context = externalBrowser.contexts()[0] || await externalBrowser.newContext({ locale: 'zh-CN', timezoneId: businessTimezone });
    const state = savedStorageState(platformId);
    if (state?.cookies?.length) await context.addCookies(state.cookies);
    const page = context.pages().find((candidate) => !candidate.url().startsWith('about:blank')) || await context.newPage();
    const identityCdp = await applyMeituanDesktopIdentity(context, page);
    const session = createSession(context, page, { platformId, browser: externalBrowser, browserProcess, external: true, identityCdp });
    externalBrowser.on('disconnected', () => sessions.delete(platformId));
    sessions.set(platformId, session);
    return session;
  }
  const state = savedStorageState(platformId);
  const context = await (await ensureBrowser()).newContext({ locale: 'zh-CN', timezoneId: businessTimezone, viewport: { width: remoteBrowserWidth, height: remoteBrowserHeight }, ...(state ? { storageState: state } : {}) });
  const page = await context.newPage();
  const session = createSession(context, page, { platformId });
  sessions.set(platformId, session);
  return session;
}

async function closePlatformSession(platformId, { persist = true } = {}) {
  const session = sessions.get(platformId);
  if (!session) return;
  sessions.delete(platformId);
  if (session.loginTimeout) clearTimeout(session.loginTimeout);
  if (persist && session.context && !session.page?.isClosed()) {
    await saveStorageState(platformId, session.context).catch(() => {});
  }
  if (session.external) {
    try {
      const cdp = await session.context.newCDPSession(session.page);
      await cdp.send('Browser.close');
      await cdp.detach();
    } catch { /* CDP 已断开时继续释放当前上下文和服务拥有的进程。 */ }
    if (session.identityCdp) await session.identityCdp.detach().catch(() => {});
    await session.context.close().catch(() => {});
    await session.browser?.close().catch(() => {});
    if (session.browserProcess?.exitCode === null && !session.browserProcess.killed) {
      session.browserProcess.kill('SIGTERM');
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      if (session.browserProcess.exitCode === null) session.browserProcess.kill('SIGKILL');
    }
    return;
  }
  await session.context.close().catch(() => {});
  if (![...sessions.values()].some((item) => !item.external) && browser?.isConnected()) {
    await browser.close().catch(() => {});
  }
}

async function withTransientPlatformSession(platformId, task) {
  if (sessions.get(platformId)?.mode === 'login') throw new Error('该平台正在等待登录，请完成登录或关闭登录窗口后再同步');
  if (sessions.get(platformId)?.keepAlive) return task();
  try {
    return await task();
  } finally {
    if (!sessions.get(platformId)?.keepAlive) await closePlatformSession(platformId);
  }
}

async function hideBrowserWindow(page) {
  try {
    const cdp = await page.context().newCDPSession(page);
    const { windowId } = await cdp.send('Browser.getWindowForTarget');
    await cdp.send('Browser.setWindowBounds', { windowId, bounds: { left: -32000, top: -32000, width: 1280, height: 900, windowState: 'normal' } });
    await cdp.detach();
  } catch {
    // 无窗口的浏览器（例如 HEADLESS=true）无需处理。
  }
}

function platformById(id, userId) {
  const platform = db.prepare(`
    SELECT platforms.*, shops.name AS shop_name, shops.user_id
    FROM platforms JOIN shops ON shops.id = platforms.shop_id WHERE platforms.id = ?
  `).get(id);
  if (!platform) throw new Error('平台不存在');
  if (userId !== undefined && platform.user_id !== userId) { const error = new Error('平台不存在'); error.status = 404; throw error; }
  if (!platform.enabled) throw new Error('该平台已停用');
  if (!platformTypes[platform.type]) throw new Error('暂不支持该平台');
  return platform;
}

function updateDetectedMerchantShopId(platform, merchantShopId) {
  const normalized = String(merchantShopId || '').trim();
  if (!/^\d{6,}$/.test(normalized)) throw new Error('平台店铺 ID 格式异常');
  const conflict = db.prepare(`SELECT platforms.id, platforms.name, shops.name AS shop_name
    FROM platforms JOIN shops ON shops.id = platforms.shop_id
    WHERE platforms.type = ? AND platforms.merchant_shop_id = ? AND platforms.id <> ? AND platforms.enabled = 1`).get(platform.type, normalized, platform.id);
  if (conflict) {
    const error = new Error(`该平台店铺已存在：${conflict.shop_name} · ${conflict.name}（平台实例 ${conflict.id}）。请删除重复的平台配置，或使用不同的账号后再登录。`);
    error.status = 409;
    throw error;
  }
  db.prepare('UPDATE platforms SET merchant_shop_id = ? WHERE id = ?').run(normalized, platform.id);
  return normalized;
}

function withPlatformLock(platformId, task) {
  const previous = platformLocks.get(platformId) || Promise.resolve();
  const current = previous.catch(() => {}).then(task);
  const tail = current.catch(() => {});
  platformLocks.set(platformId, tail);
  return current.finally(() => {
    if (platformLocks.get(platformId) === tail) platformLocks.delete(platformId);
  });
}

async function openLogin(platformId) {
  return withBrowserOperation(() => withPlatformLock(platformId, async () => {
    const platform = platformById(platformId);
    const session = await sessionFor(platformId);
    renewLoginLease(platformId, session);
    const target = platform.type === 'meituan_waimai' ? meituanLoginUrl : platform.type === 'jd_dada' ? jdHomeUrl : loginUrl;
    // noVNC 共享同一个 X 桌面，切换平台时必须将目标页面置前，避免显示上一个平台的窗口。
    await session.page.bringToFront();
    try {
      await session.page.goto(target, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    } catch (error) {
      await closePlatformSession(platformId);
      throw error;
    }
    await session.page.bringToFront();
    if (process.env.REMOTE_DESKTOP !== 'true') await hideBrowserWindow(session.page);
  }));
}

async function remoteLoginState(platformId) {
  const platform = platformById(platformId);
  const session = sessions.get(platformId);
  if (!session?.page || session.page.isClosed()) throw new Error('登录窗口尚未打开');
  const metrics = await session.page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight, devicePixelRatio: window.devicePixelRatio }));
  const image = process.env.REMOTE_DESKTOP === 'true' ? undefined : await session.page.screenshot({ type: 'png' });
  const cookies = await session.context.cookies();
  const loggedIn = platform.type === 'meituan_waimai'
    ? !session.page.url().includes('/login') && Boolean(cookieValue(cookies, 'wmPoiId') && cookieValue(cookies, 'acctId') && cookieValue(cookies, 'token'))
    : platform.type === 'jd_dada'
      ? !session.page.url().includes('/login') && Boolean(cookies.some(({ name, domain }) => /(^|\.)jddj\.com$|(^|\.)jd\.com$/.test(domain) && ['thor', 'sdtoken', 'pin'].includes(name)))
      : !session.page.url().includes('/login') && cookies.some(({ domain }) => /(^|\.)ele\.me$|(^|\.)taobao\.com$/.test(domain));
  return {
    ...(image ? { image: `data:image/png;base64,${image.toString('base64')}` } : {}),
    url: session.page.url(), title: await session.page.title().catch(() => ''), metrics,
    loggedIn,
  };
}

async function remoteLoginAction(platformId, action) {
  return withPlatformLock(platformId, async () => {
    platformById(platformId);
    const session = sessions.get(platformId);
    if (!session?.page || session.page.isClosed()) throw new Error('登录窗口尚未打开');
    const page = session.page;
    if (session.mode === 'login') renewLoginLease(platformId, session);
    if (!action || typeof action.type !== 'string') throw new Error('无效的登录操作');
    if (action.type === 'click') {
      const x = Number(action.x); const y = Number(action.y);
      if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0) throw new Error('点击坐标无效');
      await page.mouse.click(x, y);
    } else if (action.type === 'type') {
      if (typeof action.text !== 'string' || action.text.length > 200) throw new Error('输入内容无效');
      await page.keyboard.insertText(action.text);
    } else if (action.type === 'key') {
      const allowed = new Set(['Enter', 'Tab', 'Escape', 'Backspace', 'Delete', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown']);
      if (!allowed.has(action.key)) throw new Error('按键不受支持');
      await page.keyboard.press(action.key);
    } else if (action.type === 'scroll') {
      const delta = Number(action.deltaY);
      if (!Number.isFinite(delta) || Math.abs(delta) > 2000) throw new Error('滚动参数无效');
      await page.mouse.wheel(0, delta);
    } else {
      throw new Error('不支持的登录操作');
    }
    await page.waitForTimeout(250);
    return remoteLoginState(platformId);
  });
}

async function localKsid(page) {
  return page.evaluate(() => {
    for (const store of [window.localStorage, window.sessionStorage]) {
      for (let index = 0; index < store.length; index += 1) {
        const key = store.key(index);
        if (key?.toLowerCase().includes('ksid')) return store.getItem(key);
      }
    }
    return undefined;
  });
}

async function localShopId(page) {
  return page.evaluate(() => {
    const exactKeys = new Set(['shopId', 'shopID', 'currentShopId', 'currentShopID', 'current-shop-id']);
    for (const store of [window.localStorage, window.sessionStorage]) {
      for (let index = 0; index < store.length; index += 1) {
        const key = store.key(index);
        if (!exactKeys.has(key)) continue;
        const value = store.getItem(key)?.match(/\d{6,}/)?.[0];
        if (value) return value;
      }
    }
    return undefined;
  });
}

async function localJdShopId(page) {
  return page.evaluate(() => {
    for (const store of [window.localStorage, window.sessionStorage]) {
      for (let index = 0; index < store.length; index += 1) {
        const key = store.key(index);
        if (!/(shop|station|store)/i.test(key || '')) continue;
        const value = store.getItem(key)?.match(/\b\d{6,}\b/)?.[0];
        if (value) return value;
      }
    }
    return undefined;
  });
}

async function visibleJdShopId(page) {
  const text = await page.locator('body').innerText({ timeout: 8_000 }).catch(() => '');
  // 新版首页在店铺名称后直接展示店铺编号，优先使用这个当前可见值而非可能遗留的本地缓存。
  return (text.match(/\b\d{7,10}\b/g) || [])[0];
}

function cookieValue(cookies, name) {
  return cookies.find((cookie) => cookie.name === name && /(^|\.)meituan\.com$/.test(cookie.domain))?.value;
}

async function captureMeituanAuthorization(platformId) {
  const session = await sessionFor(platformId);
  await session.page.goto(meituanHomeUrl, { waitUntil: 'domcontentloaded', timeout: 45_000 });
  await session.page.waitForTimeout(2_000);
  if (session.page.url().includes('/login')) throw new Error('尚未登录成功，请在美团商家版窗口完成登录');
  const cookies = await session.context.cookies();
  const meituanCookies = cookies.filter(({ domain }) => /(^|\.)meituan\.com$/.test(domain));
  const shopId = cookieValue(meituanCookies, 'wmPoiId');
  const acctId = cookieValue(meituanCookies, 'acctId');
  const token = cookieValue(meituanCookies, 'token');
  const bsid = cookieValue(meituanCookies, 'bsid');
  if (!shopId || !acctId || !token) throw new Error('美团登录成功但未获取到 wmPoiId/acctId/token');
  if (!/^\d+$/.test(shopId)) throw new Error('美团门店 ID 格式异常');
  session.detectedShopId = shopId;
  updateDetectedMerchantShopId(platformById(platformId), shopId);
  session.authorization = {
    provider: 'meituan_waimai', cookieCount: meituanCookies.length, capturedAt: new Date().toISOString(),
    shopId, acctId, token, bsid,
  };
  session.loginStatus = 'ok';
  await saveStorageState(platformId, session.context);
  session.mode = 'authorized'; session.keepAlive = false;
  savePlatformAuthStatus(platformId, 'ok', { cookieCount: meituanCookies.length, source: 'login' });
  return session.authorization;
}

async function captureJdAuthorization(platformId) {
  const session = await sessionFor(platformId);
  await session.page.goto(jdHomeUrl, { waitUntil: 'domcontentloaded', timeout: 45_000 });
  await session.page.waitForTimeout(2_000);
  if (session.page.url().includes('/login')) throw new Error('尚未登录成功，请在京东秒送商家版窗口完成登录');
  const cookies = (await session.context.cookies()).filter(({ domain }) => /(^|\.)jddj\.com$|(^|\.)jd\.com$/.test(domain));
  if (cookies.length === 0) throw new Error('未获取到京东秒送会话 Cookie，请确认商家版登录成功');
  session.detectedShopId = await visibleJdShopId(session.page) || await localJdShopId(session.page) || session.detectedShopId;
  if (!session.detectedShopId) throw new Error('登录成功但未自动识别京东门店 ID，请在商家版打开经营概览或月度财务页后再读取授权');
  updateDetectedMerchantShopId(platformById(platformId), session.detectedShopId);
  session.authorization = {
    provider: 'jd_dada', cookieCount: cookies.length, capturedAt: new Date().toISOString(), shopId: session.detectedShopId,
  };
  session.loginStatus = 'ok';
  await saveStorageState(platformId, session.context);
  session.mode = 'authorized'; session.keepAlive = false;
  savePlatformAuthStatus(platformId, 'ok', { cookieCount: cookies.length, source: 'login' });
  return session.authorization;
}

async function captureAuthorization(platformId) {
  const platform = platformById(platformId);
  if (platform.type === 'meituan_waimai') return captureMeituanAuthorization(platformId);
  if (platform.type === 'jd_dada') return captureJdAuthorization(platformId);
  const session = await sessionFor(platformId);
  await session.page.goto(billUrl, { waitUntil: 'domcontentloaded', timeout: 45_000 });
  await session.page.waitForTimeout(1_500);
  if (session.page.url().includes('/login')) throw new Error('尚未登录成功，请在浏览器窗口完成扫码或验证码登录');
  const cookies = (await session.context.cookies()).filter(({ domain }) => /(^|\.)ele\.me$|(^|\.)taobao\.com$/.test(domain));
  if (cookies.length === 0) throw new Error('未获取到闪购会话 Cookie，请确认商家版登录成功');
  const ksid = session.capturedKsid || await localKsid(session.page);
  session.detectedShopId = session.detectedShopId || await localShopId(session.page);
  if (!session.detectedShopId) throw new Error('登录成功但未自动识别店铺 ID，请在商家版打开结算页面后再读取授权');
  updateDetectedMerchantShopId(platformById(platformId), session.detectedShopId);
  session.authorization = {
    cookie: cookies.map(({ name, value }) => `${name}=${value}`).join('; '),
    ksid: ksid ? decodeURIComponent(ksid) : undefined,
    shopId: session.detectedShopId,
    cookieCount: cookies.length,
    capturedAt: new Date().toISOString(),
  };
  session.loginStatus = 'ok';
  await saveStorageState(platformId, session.context);
  session.mode = 'authorized'; session.keepAlive = false;
  savePlatformAuthStatus(platformId, 'ok', { cookieCount: cookies.length, source: 'login' });
  return session.authorization;
}

function beijingToday() {
  const parts = new Intl.DateTimeFormat('en', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(new Date()).reduce((all, part) => ({ ...all, [part.type]: part.value }), {});
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function dayRange(date) {
  const normalized = date || beijingToday();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(normalized)) throw new Error('日期格式必须为 YYYY-MM-DD');
  const [year, month, day] = normalized.split('-').map(Number);
  const checked = new Date(Date.UTC(year, month - 1, day));
  if (checked.getUTCFullYear() !== year || checked.getUTCMonth() !== month - 1 || checked.getUTCDate() !== day) throw new Error('日期格式必须为 YYYY-MM-DD');
  const start = new Date(`${normalized}T00:00:00+08:00`).getTime();
  return { date: normalized, start, end: start + 86_399_999 };
}

function dateSequence(startDate, endDate, maxDays = 366) {
  const start = dayRange(startDate).date; const end = dayRange(endDate).date;
  if (start > end) throw new Error('开始日期不能晚于结束日期');
  const dates = [];
  for (let timestamp = Date.parse(`${start}T00:00:00Z`); timestamp <= Date.parse(`${end}T00:00:00Z`); timestamp += 86_400_000) {
    dates.push(new Date(timestamp).toISOString().slice(0, 10));
    if (dates.length > maxDays) throw new Error(`单次最多补录 ${maxDays} 天历史数据`);
  }
  return dates;
}

function sumMoney(...values) { return values.reduce((total, value) => total + number(value), 0).toFixed(2); }

async function queryTaobaoSettlement(platform, range, auth, settleStatus) {
  const currentPlatform = platformById(platform.id);
  const headers = {
    accept: '*/*', 'content-type': 'application/json', cookie: auth.cookie,
    'current-shop-id': currentPlatform.merchant_shop_id, origin: 'https://napos-bill-pc.faas.ele.me',
    referer: billUrl, 'x-agw-biz-context': `currentShopId=${currentPlatform.merchant_shop_id}`,
  };
  if (auth.ksid) headers.ksid = auth.ksid;
  const response = await fetch(queryUrl, {
    method: 'POST', headers,
    body: JSON.stringify({ params: [{
      shopId: Number(currentPlatform.merchant_shop_id), settleStatus, pageNo: 1, pageSize: 10,
      startBillDate: range.start, endBillDate: range.end,
    }] }),
  });
  const payload = await response.json();
  if (!response.ok || !payload.success) throw new Error(payload.resultMsg || payload.resultMessage || '淘宝闪购结算接口请求失败');
  return { status: settleStatus, data: payload.data || {}, payload };
}

function taobaoHistoricalPerformance(range, pending) {
  const pendingData = pending.data;
  return {
    businessDate: range.date,
    settleAmount: number(pendingData.settleAmount).toFixed(2),
    orderTransAmount: number(pendingData.orderTransAmount).toFixed(2),
    otherTransAmount: number(pendingData.otherTransAmount).toFixed(2),
    recordCount: undefined,
    expectedIncome: undefined, actualIncome: undefined, averageOrderValue: undefined,
    pendingIncome: number(pendingData.settleAmount).toFixed(2),
    list: [{ settleStatus: 'TO_BE_SETTLED', list: pendingData.list || [] }],
    payload: { metricSource: 'pending-settlement-history', pending: pending.payload },
  };
}

function taobaoTodayPerformance(range, pending, dashboard) {
  const data = dashboard.payload?.data;
  const expectedIncome = numeric(data?.income?.itemValue);
  const recordCount = numeric(data?.validOrder?.itemValue);
  const orderAmount = numeric(data?.orderAmount?.itemValue);
  if (!dashboard.payload || dashboard.status < 200 || dashboard.status >= 300 || dashboard.payload.code !== 0 || !data) {
    throw new Error(dashboard.payload?.message || '淘宝闪购商家首页经营概况请求失败');
  }
  if (!Number.isFinite(expectedIncome) || !Number.isFinite(recordCount) || !Number.isFinite(orderAmount)) {
    throw new Error('淘宝闪购商家首页经营概况数据格式异常');
  }
  return {
    businessDate: range.date,
    // 兼容旧字段；页面及推送统一使用 expected_income / actual_income。
    settleAmount: expectedIncome.toFixed(2),
    orderTransAmount: orderAmount.toFixed(2),
    otherTransAmount: '0.00',
    recordCount,
    expectedIncome: expectedIncome.toFixed(2), actualIncome: undefined,
    // 财务账单页“待结算”的结算金额，与商家首页的预计收入分开统计。
    pendingIncome: number(pending.data.settleAmount).toFixed(2),
    averageOrderValue: recordCount ? Number((expectedIncome / recordCount).toFixed(2)) : undefined,
    list: [{ metricSource: 'merchant-dashboard', income: data.income, validOrder: data.validOrder, orderAmount: data.orderAmount }],
    payload: { metricSource: 'merchant-dashboard', dashboard: dashboard.payload, pending: pending.payload },
  };
}

async function queryTaobaoDashboardMetrics(platform) {
  const session = await sessionFor(platform.id);
  const currentPlatform = platformById(platform.id);
  if (!/^\d{6,}$/.test(String(currentPlatform.merchant_shop_id))) throw new Error('尚未自动识别淘宝闪购店铺 ID，请重新读取授权');
  session.taobaoDashboardResponse = undefined;
  const responsePromise = waitForJsonResponse(session.page,
    (response) => new URL(response.url()).pathname === '/api/naposOverview/queryOverviewRealTimeData',
    { timeout: 35_000 },
  );
  await session.page.goto(taobaoDashboardUrl(currentPlatform.merchant_shop_id), { waitUntil: 'domcontentloaded', timeout: 45_000 });
  let dashboard;
  try {
    dashboard = await responsePromise;
    if (dashboard.error) throw dashboard.error;
  }
  catch {
    if (session.page.url().includes('/login')) throw new Error('淘宝闪购登录态已失效，请重新登录');
    throw new Error('未获取到淘宝闪购商家首页经营概况，请稍后重试');
  }
  await saveStorageState(platform.id, session.context);
  return dashboard;
}

async function queryTaobaoFlashWithAuth(platform, date, auth) {
  const range = dayRange(date);
  if (range.date === beijingToday()) {
    const [pending, dashboard] = await Promise.all([
      queryTaobaoSettlement(platform, range, auth, 'TO_BE_SETTLED'),
      queryTaobaoDashboardMetrics(platform),
    ]);
    return taobaoTodayPerformance(range, pending, dashboard);
  }
  const pending = await queryTaobaoSettlement(platform, range, auth, 'TO_BE_SETTLED');
  return taobaoHistoricalPerformance(range, pending);
}

async function queryTaobaoFlash(platform, date) {
  const auth = await captureAuthorization(platform.id);
  return queryTaobaoFlashWithAuth(platform, date, auth);
}

async function queryTaobaoFlashRange(platform, startDate, endDate) {
  const auth = await captureAuthorization(platform.id);
  const performances = [];
  for (const date of dateSequence(startDate, endDate)) performances.push(await queryTaobaoFlashWithAuth(platform, date, auth));
  return performances;
}

function reviewRating(value) {
  const numericValue = typeof value === 'number' ? value : Number(String(value ?? '').trim());
  return Number.isInteger(numericValue) && numericValue >= 1 && numericValue <= 5 ? numericValue : undefined;
}

function reviewString(value) {
  return value === undefined || value === null ? '' : String(value).trim();
}

function nestedValue(value, keys, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 5) return undefined;
  for (const key of keys) if (value[key] !== undefined && value[key] !== null) return value[key];
  for (const item of Object.values(value)) {
    const found = nestedValue(item, keys, depth + 1);
    if (found !== undefined) return found;
  }
  return undefined;
}

function taobaoReviewItems(payload) {
  const candidates = [];
  function visit(value, depth = 0) {
    if (!value || typeof value !== 'object' || depth > 8) return;
    if (Array.isArray(value)) {
      const matches = value.filter((item) => item && typeof item === 'object' && (
        item.orderRateInfos || item.rateId || item.ratingContent || item.serviceRating || item.qualityRating || item.packageRating
      ));
      if (matches.length) candidates.push(matches);
      value.forEach((item) => visit(item, depth + 1));
      return;
    }
    Object.values(value).forEach((item) => visit(item, depth + 1));
  }
  visit(payload);
  const values = candidates.sort((left, right) => right.length - left.length)[0] || [];
  const unique = new Map();
  for (const item of values) {
    const order = Array.isArray(item.orderRateInfos) ? item.orderRateInfos[0] : undefined;
    const id = reviewString(item.rateId || order?.rateId || item.id);
    if (id) unique.set(id, item);
  }
  return [...unique.values()];
}

function unwrapTaobaoReviewPayload(payload) {
  if (typeof payload?.data !== 'string') return payload;
  try { return { ...payload, data: JSON.parse(payload.data) }; }
  catch { return payload; }
}

function taobaoReviewPayloadShape(payload) {
  const arrays = []; const objects = [];
  function visit(value, path = 'root', depth = 0) {
    if (!value || typeof value !== 'object' || depth > 5) return;
    if (Array.isArray(value)) {
      const sample = value.find((item) => item && typeof item === 'object');
      if (sample) arrays.push({ path, length: value.length, keys: Object.keys(sample).slice(0, 16) });
      value.slice(0, 2).forEach((item, index) => visit(item, `${path}[${index}]`, depth + 1));
      return;
    }
    objects.push({ path, keys: Object.keys(value).slice(0, 16) });
    Object.entries(value).forEach(([key, item]) => visit(item, `${path}.${key}`, depth + 1));
  }
  visit(payload);
  return {
    keys: Object.keys(payload || {}), arrays: arrays.slice(0, 12), objects: objects.slice(0, 16),
    dataType: typeof payload?.data, dataLength: typeof payload?.data === 'string' ? payload.data.length : undefined,
  };
}

function taobaoReviewHasMore(payload, itemCount, pageSize) {
  const value = nestedValue(payload, ['hasNext', 'hasMore', 'hasNextPage']);
  if (typeof value === 'boolean') return value;
  if (value === 0 || value === '0' || value === 'false') return false;
  if (value === 1 || value === '1' || value === 'true') return true;
  return itemCount >= pageSize;
}

function normalizedTaobaoAppealStatus(item) {
  const order = Array.isArray(item.orderRateInfos) ? item.orderRateInfos[0] : {};
  const intercept = item.interceptStatus || order?.interceptStatus || {};
  const appealStatus = item.appealStatus ?? order?.appealStatus;
  const statusText = [
    item.appealStatusDesc, item.appealStatusText, appealStatus,
    intercept.desc, intercept.message, item.statusDesc, item.status,
  ].map(reviewString).filter(Boolean).join(' · ');
  const resolved = Number(intercept.status) === 9
    || /申诉成功|评分不计入|不计入总分|已拦截|已删除/.test(statusText);
  if (resolved) return { status: 'platform_resolved', reason: statusText || '平台已处理该评价' };
  if (item.appealed === true || /审核中|处理中|申诉中|补充材料/.test(statusText)) {
    return { status: 'platform_pending', reason: statusText || '平台申诉处理中' };
  }
  if (item.canAppeal === true || order?.canAppeal === true) return { status: 'eligible', reason: '平台当前允许申诉' };
  return { status: 'needs_verification', reason: statusText || '平台未明确返回可申诉状态' };
}

function normalizeTaobaoReview(item, platform) {
  const order = Array.isArray(item.orderRateInfos) ? item.orderRateInfos[0] || {} : {};
  const platformReviewId = reviewString(item.rateId || order.rateId || item.id);
  const serviceRating = reviewRating(item.serviceRating ?? order.serviceRating);
  const qualityRating = reviewRating(item.qualityRating ?? order.qualityRating);
  const packageRating = reviewRating(item.packageRating ?? order.packageRating);
  const genericRating = reviewRating(item.rating ?? item.rate ?? item.score ?? order.rating ?? order.rate);
  const rating = Math.min(...[serviceRating, qualityRating, packageRating, genericRating].filter(Number.isFinite));
  if (!platformReviewId || !Number.isFinite(rating)) return undefined;
  const appeal = normalizedTaobaoAppealStatus(item);
  const imageUrls = item.imageUrls || order.imageUrls || item.images || order.images || [];
  const itemNames = item.itemNames || order.itemNames || item.orderItemRateInfos?.map((entry) => entry.itemName || entry.name).filter(Boolean) || [];
  return {
    platformReviewId, rating, serviceRating, qualityRating, packageRating,
    content: reviewString(item.ratingContent ?? order.ratingContent),
    imageUrls: Array.isArray(imageUrls) ? imageUrls : [imageUrls].filter(Boolean),
    itemNames: Array.isArray(itemNames) ? itemNames : [itemNames].filter(Boolean),
    orderCreatedAt: reviewString(item.orderCreatedAt ?? order.orderCreatedAt) || null,
    ratingAt: reviewString(item.ratingAt ?? order.ratingAt) || null,
    replied: Boolean(item.replied ?? order.replied),
    replyContent: reviewString(item.replyContent ?? order.replyContent) || null,
    canAppeal: item.canAppeal ?? order.canAppeal,
    appealed: item.appealed ?? order.appealed,
    appealStatus: reviewString(item.appealStatus ?? order.appealStatus) || null,
    interceptStatus: item.interceptStatus ?? order.interceptStatus ?? null,
    platformStatus: appeal.status,
    platformStatusReason: appeal.reason,
    rawPayload: encrypt(JSON.stringify(item)),
  };
}

async function taobaoReviewPage(page, payload) {
  const result = await page.evaluate(async ({ url, requestPayload }) => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30_000);
    try {
      const response = await fetch(url, {
        method: 'POST', credentials: 'include',
        headers: { accept: 'application/json, text/plain, */*', 'content-type': 'application/json' },
        body: JSON.stringify(requestPayload), signal: controller.signal,
      });
      const body = await response.json().catch(() => ({}));
      return { status: response.status, body };
    } catch (error) { return { error: error instanceof Error ? error.message : String(error) }; }
    finally { clearTimeout(timeout); }
  }, { url: taobaoRatingQueryUrl, requestPayload: payload });
  if (result.error) throw new Error(`淘宝闪购评价请求失败：${result.error}（页面：${page.url()}）`);
  if (result.status < 200 || result.status >= 300 || result.body?.success === false || (result.body?.code !== undefined && Number(result.body.code) !== 0)) {
    throw new Error(result.body?.resultMsg || result.body?.resultMessage || result.body?.message || `淘宝闪购评价接口请求失败（HTTP ${result.status}）`);
  }
  if (Array.isArray(result.body?.ret) && !result.body.ret.some((item) => String(item).startsWith('SUCCESS'))) {
    throw new Error(result.body.ret.map(String).join('；') || '淘宝闪购评价服务调用失败');
  }
  let body = result.body;
  if (body?.data?.url) {
    const dataUrl = new URL(body.data.url);
    if (!/(^|\.)ele\.me$|(^|\.)aliyuncs\.com$|(^|\.)taobao\.com$/.test(dataUrl.hostname)) throw new Error('淘宝闪购评价数据地址异常');
    const controller = new AbortController(); const timeout = setTimeout(() => controller.abort(), 15_000);
    try {
      const dataResponse = await fetch(dataUrl, { headers: { accept: 'application/json, text/plain, */*' }, signal: controller.signal });
      body = await dataResponse.json().catch(() => ({}));
      if (!dataResponse.ok) throw new Error(`淘宝闪购评价数据读取失败（HTTP ${dataResponse.status}）`);
    } catch (error) {
      if (error?.name === 'AbortError') throw new Error('淘宝闪购评价临时数据读取超时，请稍后重试');
      throw error;
    } finally { clearTimeout(timeout); }
  }
  return unwrapTaobaoReviewPayload(body);
}

const saveReviewStatement = db.prepare(`INSERT INTO reviews (
  platform_id, platform_review_id, merchant_shop_id, rating, service_rating, quality_rating, package_rating,
  content, image_urls_json, item_names_json, order_created_at, rating_at, replied, reply_content,
  can_appeal, appealed, appeal_status, intercept_status_json, platform_status, platform_status_reason, raw_payload
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(platform_id, platform_review_id) DO UPDATE SET
  merchant_shop_id = excluded.merchant_shop_id, rating = excluded.rating, service_rating = excluded.service_rating,
  quality_rating = excluded.quality_rating, package_rating = excluded.package_rating, content = excluded.content,
  image_urls_json = excluded.image_urls_json, item_names_json = excluded.item_names_json,
  order_created_at = excluded.order_created_at, rating_at = excluded.rating_at, replied = excluded.replied,
  reply_content = excluded.reply_content, can_appeal = excluded.can_appeal, appealed = excluded.appealed,
  appeal_status = excluded.appeal_status, intercept_status_json = excluded.intercept_status_json,
  platform_status = excluded.platform_status, platform_status_reason = excluded.platform_status_reason,
  raw_payload = excluded.raw_payload, last_seen_at = CURRENT_TIMESTAMP`);

function saveTaobaoReviews(platform, reviews) {
  const existing = db.prepare('SELECT platform_review_id FROM reviews WHERE platform_id = ? AND platform_review_id = ?');
  const write = db.transaction((items) => {
    let created = 0;
    for (const item of items) {
      if (!existing.get(platform.id, item.platformReviewId)) created += 1;
      saveReviewStatement.run(
        platform.id, item.platformReviewId, platform.merchant_shop_id, item.rating, item.serviceRating || null,
        item.qualityRating || null, item.packageRating || null, item.content || null, JSON.stringify(item.imageUrls),
        JSON.stringify(item.itemNames), item.orderCreatedAt, item.ratingAt, Number(item.replied), item.replyContent,
        item.canAppeal === undefined ? null : Number(Boolean(item.canAppeal)), item.appealed === undefined ? null : Number(Boolean(item.appealed)),
        item.appealStatus, JSON.stringify(item.interceptStatus), item.platformStatus, item.platformStatusReason, item.rawPayload,
      );
    }
    return created;
  });
  return write(reviews);
}

async function syncTaobaoReviews(platformId, { startDate, endDate, maxPages } = {}) {
  return withBrowserOperation(() => withPlatformLock(platformId, () => withTransientPlatformSession(platformId, async () => {
    const platform = platformById(platformId);
    if (platform.type !== 'taobao_flash') throw new Error('当前仅支持同步淘宝闪购评价');
    const start = startDate ? dayRange(startDate).date : '2020-01-01';
    const end = endDate ? dayRange(endDate).date : beijingToday();
    if (start > end) throw new Error('评价开始日期不能晚于结束日期');
    const pages = maxPages === undefined ? 100 : Number(maxPages);
    if (!Number.isInteger(pages) || pages < 1 || pages > 200) throw new Error('最多同步页数必须是 1 至 200 的整数');
    const session = await sessionFor(platform.id);
    // 经营首页已在现有同步链路中稳定验证；评价页的前端资源偶发长时间加载，
    // 因此以同一商家端的经营首页建立真实浏览器上下文，再由页面内请求评价数据。
    try {
      await session.page.goto(taobaoCommentsUrl(platform.merchant_shop_id), { waitUntil: 'commit', timeout: 15_000 });
    } catch (error) {
      // 评价页资源可能被风控或前端脚本拖慢；只要主文档已建立，仍可继续请求接口。
      if (!session.page.url().startsWith('https://melody.shop.ele.me/')) throw new Error(`淘宝闪购评价页面打开失败：${error.message}`);
    }
    if (session.page.url().includes('/login')) throw new Error('淘宝闪购登录态已失效，请重新登录');
    const pageSize = 20; const lowRatings = []; const payloadShapes = []; let fetched = 0; let hasMore = true; let currentPage = 1;
    while (hasMore && currentPage <= pages) {
      const body = await taobaoReviewPage(session.page, {
        service: 'ShopRatingService', method: 'getRateResult', params: { rateQuery: {
          shopIds: [String(platform.merchant_shop_id)], startTime: `${start}T00:00:00`, endTime: `${end}T23:59:59`,
          rateType: 'ALL', rateSourceType: 'ELEME', rateContentType: 'ALL', currentPage,
          offset: (currentPage - 1) * pageSize, limit: pageSize,
        } },
      });
      const records = taobaoReviewItems(body);
      if (!records.length) payloadShapes.push(taobaoReviewPayloadShape(body));
      fetched += records.length;
      lowRatings.push(...records.map((record) => normalizeTaobaoReview(record, platform)).filter((record) => record && record.rating < 5));
      hasMore = taobaoReviewHasMore(body, records.length, pageSize);
      if (records.length === 0) break;
      currentPage += 1;
    }
    await saveStorageState(platform.id, session.context);
    const created = saveTaobaoReviews(platform, lowRatings);
    const statusCounts = lowRatings.reduce((counts, item) => ({ ...counts, [item.platformStatus]: (counts[item.platformStatus] || 0) + 1 }), {});
    savePlatformAuthStatus(platform.id, 'ok', { cookieCount: storedAuthorizationSummary(platform).cookieCount, source: 'review-sync' });
    return { platformId: platform.id, fetched, matched: lowRatings.length, created, updated: lowRatings.length - created,
      pages: currentPage - (hasMore ? 1 : 0), reachedPageLimit: hasMore, statusCounts,
      ...(payloadShapes.length ? { diagnostics: payloadShapes } : {}) };
  })));
}

function jdNumericCandidates(value, path = '', candidates = []) {
  if (Array.isArray(value)) {
    value.forEach((item, index) => jdNumericCandidates(item, `${path}[${index}]`, candidates));
    return candidates;
  }
  if (!value || typeof value !== 'object') return candidates;
  for (const [key, item] of Object.entries(value)) {
    const nextPath = path ? `${path}.${key}` : key;
    const textNumber = typeof item === 'string' ? item.replaceAll(',', '').match(/-?\d+(?:\.\d+)?/)?.[0] : undefined;
    const numeric = typeof item === 'number' ? item : textNumber === undefined ? undefined : Number(textNumber);
    if (Number.isFinite(numeric)) candidates.push({ key, path: nextPath, value: numeric });
    else jdNumericCandidates(item, nextPath, candidates);
  }
  return candidates;
}

function jdAmountCandidate(value) {
  const scores = new Map([
    ['expectedincome', 100], ['estimateincome', 98], ['estimatedincome', 98], ['predictincome', 96], ['predictedincome', 96],
    ['forecastincome', 94], ['incomeamount', 80], ['settleamount', 75], ['actualincome', 72], ['income', 60], ['amount', 40],
  ]);
  const ranked = jdNumericCandidates(value).map((candidate) => {
    const normalized = candidate.key.toLowerCase().replaceAll('_', '');
    const score = scores.get(normalized) || [...scores].find(([key]) => normalized.includes(key))?.[1] || 0;
    return { ...candidate, score };
  }).filter((candidate) => candidate.score > 0 && Math.abs(candidate.value) < 10_000_000);
  return ranked.sort((left, right) => right.score - left.score)[0];
}

function jdDateValue(record, month = '') {
  for (const [key, value] of Object.entries(record)) {
    if (!/(date|day|daily)/i.test(key)) continue;
    const matched = String(value).match(/\d{4}[-/]\d{2}[-/]\d{2}/)?.[0];
    if (matched) return matched.replaceAll('/', '-');
    if (key === 'daily' && /^\d{1,2}$/.test(String(value)) && month) return `${month}-${String(value).padStart(2, '0')}`;
  }
  return undefined;
}

function jdMonthlyRecords(value, records = []) {
  if (Array.isArray(value)) {
    if (value.some((item) => item && typeof item === 'object' && !Array.isArray(item) && jdDateValue(item, '2000-01'))) records.push(...value);
    else value.forEach((item) => jdMonthlyRecords(item, records));
  } else if (value && typeof value === 'object') Object.values(value).forEach((item) => jdMonthlyRecords(item, records));
  return records;
}

function jdPayloadShape(value, path = '', fields = []) {
  if (Array.isArray(value)) {
    if (value.length) jdPayloadShape(value[0], `${path}[]`, fields);
    return fields;
  }
  if (!value || typeof value !== 'object') {
    fields.push(`${path}:${typeof value}`);
    return fields;
  }
  for (const [key, item] of Object.entries(value)) {
    if (fields.length >= 40) break;
    jdPayloadShape(item, path ? `${path}.${key}` : key, fields);
  }
  return fields;
}

function jdOverviewNodes(payload) {
  const nodes = [];
  const visit = (items) => {
    for (const item of items || []) {
      if (!item || typeof item !== 'object') continue;
      nodes.push(item);
      visit(item.children);
    }
  };
  visit(payload?.body);
  return nodes;
}

function jdOverviewMetric(payload, code) {
  const node = jdOverviewNodes(payload).find((item) => item.index_code === code);
  if (!node) return undefined;
  const values = jdNumericCandidates(node.value);
  if (values.length) return { ...values[0], path: `${code}.value.${values[0].path}` };
  const scalar = typeof node.value === 'number' ? node.value : Number.parseFloat(String(node.value || '').replaceAll(',', ''));
  return { key: 'value', path: `${code}.value`, value: Number.isFinite(scalar) ? scalar : 0 };
}

function jdOverviewAmount(payload) {
  return jdOverviewMetric(payload, 'estimate_settlement_amount');
}

function jdMoneyText(value) {
  const amount = Number.parseFloat(String(value ?? '').replace(/[¥￥,\s]/g, ''));
  return Number.isFinite(amount) ? amount : undefined;
}

function jdTodayPerformance(date, overview) {
  const candidate = jdOverviewAmount(overview);
  const order = jdOverviewMetric(overview, 'valid_ord_cnt');
  const recordCount = Number(order?.value || 0);
  if (!candidate) throw new Error('京东秒送最新版首页经营概览数据不完整');
  // 当前口径：京东当天财务待结算与首页今日预计收入一致；不再依赖已下线/不稳定的今日实时订单接口。
  const pending = candidate.value;
  return {
    businessDate: date, settleAmount: pending.toFixed(2), orderTransAmount: candidate.value.toFixed(2), otherTransAmount: '0.00',
    recordCount, expectedIncome: candidate.value.toFixed(2), actualIncome: undefined, pendingIncome: pending.toFixed(2),
    averageOrderValue: recordCount ? candidate.value / recordCount : undefined,
    list: [],
    payload: { metricSource: 'jd-home-overview', overview },
  };
}

function jdOverviewShape(payload) {
  return jdOverviewNodes(payload).slice(0, 20).map((item) => `${item.index_name || '-'}(${item.index_code || '-'})[${Object.keys(item.value || {}).join(',')}]`).join('、');
}

async function jdDailyOverview(platform, date) {
  const session = await sessionFor(platform.id);
  const currentPlatform = platformById(platform.id);
  const shopId = currentPlatform.merchant_shop_id;
  session.jdRealOverviewRequest = undefined;
  session.jdRealOverviewResponse = undefined;
  await session.page.goto(jdHomeUrl, { waitUntil: 'domcontentloaded', timeout: 45_000 });
  try {
    for (let attempt = 0; !session.jdRealOverviewResponse && attempt < 20; attempt += 1) await session.page.waitForTimeout(500);
    if (session.jdRealOverviewResponse) {
      const captured = session.jdRealOverviewResponse;
      if (captured.status !== 200 || (captured.payload?.code !== undefined && Number(captured.payload.code) !== 0)) {
        throw new Error(captured.payload?.msg || captured.payload?.message || '京东秒送最新版首页经营概览请求失败');
      }
      const detectedShopId = session.jdRealOverviewRequest?.body?.searchParam?.shop_id_list?.[0];
      if (/^\d{6,}$/.test(String(detectedShopId || '')) && detectedShopId !== currentPlatform.merchant_shop_id) {
        updateDetectedMerchantShopId(currentPlatform, detectedShopId);
      }
      return captured.payload;
    }
    const cookies = await session.context.cookies();
    const cookie = cookies.filter(({ domain }) => /(^|\.)jddj\.com$|(^|\.)jd\.com$/.test(domain))
      .map(({ name, value }) => `${name}=${value}`).join('; ');
    const response = await fetch(jdDailyQueryUrl, {
      method: 'POST',
      headers: {
        accept: 'application/json, text/plain, */*', 'content-type': 'application/json',
        cookie, origin: 'https://store.jddj.com', referer: `${jdHomeUrl}?shopId=${encodeURIComponent(shopId)}`,
        sno: String(shopId), 'x-requested-with': 'XMLHttpRequest',
      },
      body: JSON.stringify({
        pageParam: { page_id: 46, module_id: 85 },
        searchParam: { shop_id_list: [shopId], cur_date: date, dead_line: new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date()) },
      }),
    });
    const payload = { status: response.status, body: await response.json() };
    if (payload.status !== 200 || (payload.body?.code !== undefined && Number(payload.body.code) !== 0)) {
      throw new Error(payload.body?.msg || payload.body?.message || '京东秒送最新版首页经营概览请求失败');
    }
    return payload.body;
  } catch (error) {
    if (session.page.url().includes('/login')) throw new Error('京东秒送登录态已失效，请重新登录');
    throw new Error(error.message || '未获取到京东秒送最新版首页经营概览');
  }
}

function jdPerformance(date, payload, source, record = payload) {
  const candidate = source === 'realOverview' ? jdOverviewAmount(payload)
    : source === 'monthSettlement' ? jdNumericCandidates(record).find((item) => item.key === 'dailePayAmount' || item.key === 'dailyPayAmount')
      : jdAmountCandidate(record);
  if (!candidate) {
    const shape = source === 'realOverview' ? jdOverviewShape(payload) : jdPayloadShape(record).join('、');
    throw new Error(`京东秒送${source}响应未识别到收入字段：${shape}`);
  }
  const order = source === 'realOverview' ? jdOverviewMetric(payload, 'valid_ord_cnt') : jdNumericCandidates(record).find((item) => /^(order(count|num)|order_count|order_num)$/i.test(item.key));
  const recordCount = Number(order?.value || 0);
  const income = candidate.value.toFixed(2);
  return {
    businessDate: date, settleAmount: income, orderTransAmount: income, otherTransAmount: '0.00', recordCount,
    expectedIncome: source === 'realOverview' ? income : undefined,
    actualIncome: undefined,
    pendingIncome: source === 'monthSettlement' ? income : undefined,
    averageOrderValue: recordCount ? candidate.value / recordCount : undefined,
    list: Array.isArray(record) ? record : [],
    payload: { source, selectedField: candidate.path, payload },
  };
}

async function queryJdDada(platform, date) {
  const normalized = dayRange(date).date;
  if (normalized !== beijingToday()) {
    const performances = await queryJdDadaRange(platform, normalized, normalized);
    return performances[0];
  }
  await captureJdAuthorization(platform.id);
  const overview = await jdDailyOverview(platform, normalized);
  // 当前京东财务待结算暂按首页预计收入统计，因此不再打开财务页等待今日实时订单请求。
  return jdTodayPerformance(normalized, overview);
}

async function jdMonthPayload(platform, month) {
  const auth = await captureJdAuthorization(platform.id);
  const session = await sessionFor(platform.id);
  session.jdMonthResponse = undefined;
  session.jdMonthRequest = undefined;
  await session.page.goto(`${jdMonthUrl}?shopId=${encodeURIComponent(auth.shopId)}`, { waitUntil: 'domcontentloaded', timeout: 45_000 });
  await session.page.waitForTimeout(4_000);
  if (session.jdMonthRequest?.month !== month) {
    await session.page.getByText(month, { exact: true }).click({ timeout: 5_000 });
    await session.page.waitForTimeout(3_000);
  }
  if (!session.jdMonthResponse || session.jdMonthRequest?.month !== month) throw new Error(`${month} 的京东月度账单与页面月份不一致（请求月份：${session.jdMonthRequest?.month || '未识别'}）`);
  const payload = session.jdMonthResponse;
  await session.page.goto(jdHomeUrl, { waitUntil: 'domcontentloaded', timeout: 45_000 }).catch(() => {});
  return payload;
}

async function queryJdDadaRange(platform, startDate, endDate) {
  const dates = dateSequence(startDate, endDate);
  const datesByMonth = new Map();
  for (const date of dates) {
    const month = date.slice(0, 7);
    datesByMonth.set(month, [...(datesByMonth.get(month) || []), date]);
  }
  const performances = [];
  let lastPayload;
  for (const [month, monthDates] of datesByMonth) {
    const payload = await jdMonthPayload(platform, month);
    lastPayload = payload;
    const records = jdMonthlyRecords(payload);
    for (const date of monthDates) {
      const record = records.find((item) => jdDateValue(item, month) === date);
      if (record) performances.push(jdPerformance(date, payload, 'monthSettlement', record));
    }
  }
  if (performances.length === 0) {
    const dailyPreview = lastPayload?.result?.dailyStatsInfoList?.slice(0, 10).map((item) => item.daily).join('、');
    throw new Error(`所选日期范围暂无京东月度结算数据（daily：${dailyPreview || '无'}）`);
  }
  return performances;
}

async function meituanFinanceFrame(session) {
  const cookies = await session.context.cookies();
  const regionId = cookieValue(cookies, 'region_id');
  const regionVersion = cookieValue(cookies, 'region_version');
  const regionQuery = regionId && regionVersion ? `&region_id=${encodeURIComponent(regionId)}&region_version=${encodeURIComponent(regionVersion)}` : '';
  const route = meituanFinanceRoute.replace('__TIME__', String(Date.now())).replace('#', `${regionQuery}#`);
  await session.page.goto(route, { waitUntil: 'domcontentloaded', timeout: 45_000 });
  await session.page.waitForTimeout(4_000);
  const financeFrame = () => session.page.frames().find((candidate) => {
    try {
      const url = new URL(candidate.url());
      return url.origin === meituanFinanceOrigin && (
        url.pathname.startsWith('/finance/page/pc/') || url.pathname === '/gw/static_resource/finance'
      );
    } catch { return false; }
  });
  let frame = financeFrame();
  for (let attempt = 0; !frame && attempt < 8; attempt += 1) {
    await session.page.waitForTimeout(1_000);
    frame = financeFrame();
  }
  if (!frame) {
    try {
      await session.page.getByText('财务管理', { exact: true }).click({ timeout: 5_000 });
      await session.page.getByText('财务统计', { exact: true }).click({ timeout: 5_000 });
      await session.page.waitForTimeout(4_000);
    } catch {
      // 直达财务路由失败时保留原始页面错误。
    }
    frame = financeFrame();
  }
  if (!frame) throw new Error('未打开美团财务页面，请确认账号有财务权限或重新登录');
  return frame;
}

async function meituanIncomeList(session, auth, frame, year, month) {
  const startDate = `${year}/${String(month).padStart(2, '0')}/01`;
  const endDate = `${year}/${String(month).padStart(2, '0')}/${String(new Date(year, month, 0).getDate()).padStart(2, '0')}`;
  const captured = session.meituanIncomeResponse;
  if (captured?.startDate === startDate && captured?.endDate === endDate) {
    if (captured.status !== 200 || captured.payload.code !== 0) throw new Error(captured.payload.msg || '美团每日收入趋势接口请求失败');
    return { incomeRows: Array.isArray(captured.payload.data) ? captured.payload.data : [], payload: captured.payload };
  }
  let signedUrl;
  for (let attempt = 0; !signedUrl && attempt < 15; attempt += 1) {
    signedUrl = await frame.evaluate(({ startDate, endDate }) => performance.getEntriesByType('resource').map((entry) => entry.name)
      .filter((url) => url.includes('/finance/v4/h5/api/statistics/incomeList')).find((url) => {
        const query = new URL(url).searchParams;
        return query.get('startDate') === startDate && query.get('endDate') === endDate;
      }), { startDate, endDate });
    if (!signedUrl) await session.page.waitForTimeout(1_000);
  }
  if (signedUrl) {
    const cookies = await session.context.cookies();
    const cookie = cookies.filter(({ domain }) => /(^|\.)meituan\.com$/.test(domain)).map(({ name, value }) => `${name}=${value}`).join('; ');
    const response = await fetch(signedUrl, { headers: { cookie, referer: frame.url(), origin: meituanFinanceOrigin, 'user-agent': 'Mozilla/5.0' } });
    const payload = await response.json();
    if (!response.ok || payload.code !== 0) throw new Error(payload.msg || '美团每日收入趋势接口请求失败');
    return { incomeRows: Array.isArray(payload.data) ? payload.data : [], payload };
  }
  throw new Error('美团财务页未生成每日收入趋势请求，请稍后重试或重新登录');
}

function meituanBillDate(value) {
  if (value === null || value === undefined) return undefined;
  const matched = String(value).match(/\d{4}[-/]\d{2}[-/]\d{2}/)?.[0];
  return matched?.replaceAll('/', '-');
}

function meituanSettlementRows(payload) {
  const rows = [];
  const data = payload?.data;
  // 美团该接口的 dailyBillAmount 单位是分，外层 totalAmount 也是汇总分值，不能直接当元使用。
  for (const billGroup of [data?.unSettledBills, data?.settledBills]) {
    if (!Array.isArray(billGroup)) continue;
    for (const bill of billGroup) {
      if (!Array.isArray(bill?.dailyBills)) continue;
      for (const dailyBill of bill.dailyBills) {
        const date = meituanBillDate(dailyBill?.dailyBillDate);
        const cents = numeric(dailyBill?.dailyBillAmount);
        if (date && cents !== undefined) rows.push({ date, amount: cents / 100, raw: dailyBill });
      }
    }
  }
  return rows;
}

function meituanPendingAmount(payload, date) {
  return meituanSettlementRows(payload).find((item) => item.date === date)?.amount;
}

function meituanTodayPerformance(range, business, settlement) {
  const data = business.payload?.data;
  const expectedIncome = numeric(data?.totalTurnover);
  const recordCount = numeric(data?.validOrderCount);
  const pendingIncome = meituanPendingAmount(settlement.payload, range.date);
  if (business.status !== 200 || !data || !Number.isFinite(expectedIncome) || !Number.isFinite(recordCount)) throw new Error('美团商家首页经营概况数据格式异常');
  if (pendingIncome === undefined) throw new Error(`${range.date} 暂无美团财务待结算数据`);
  return {
    businessDate: range.date,
    settleAmount: pendingIncome.toFixed(2),
    orderTransAmount: expectedIncome.toFixed(2),
    otherTransAmount: '0.00',
    recordCount,
    expectedIncome: expectedIncome.toFixed(2), actualIncome: undefined,
    pendingIncome: pendingIncome.toFixed(2), averageOrderValue: recordCount ? expectedIncome / recordCount : undefined,
    list: meituanSettlementRows(settlement.payload).map((item) => item.raw),
    payload: { metricSource: 'merchant-dashboard-and-reconciliation-settlement-list', business: business.payload, settlement: settlement.payload },
  };
}

function meituanHistoricalPerformance(range, settlement) {
  const pendingIncome = meituanPendingAmount(settlement.payload, range.date);
  if (pendingIncome === undefined) throw new Error(`${range.date} 暂无美团财务账单数据`);
  return {
    businessDate: range.date, settleAmount: pendingIncome.toFixed(2), orderTransAmount: pendingIncome.toFixed(2), otherTransAmount: '0.00',
    recordCount: undefined, expectedIncome: undefined, actualIncome: undefined, pendingIncome: pendingIncome.toFixed(2), averageOrderValue: undefined,
    list: meituanSettlementRows(settlement.payload).map((item) => item.raw),
    payload: { metricSource: 'reconciliation-settlement-list-history', settlement: settlement.payload },
  };
}

function meituanOverviewUsable(response) {
  return Boolean(response && !response.error && response.status >= 200 && response.status < 300
    && response.payload && typeof response.payload === 'object' && response.payload.data && typeof response.payload.data === 'object');
}

async function replayMeituanBusinessRequest(session) {
  const captured = session.meituanBusinessRequest;
  if (!captured?.url) return undefined;
  try {
    const result = await session.page.evaluate(async ({ url, method, body, contentType }) => {
      const response = await fetch(url, {
        method,
        body: method === 'GET' || method === 'HEAD' ? undefined : body,
        headers: contentType ? { 'content-type': contentType } : undefined,
        credentials: 'include',
        cache: 'no-store',
      });
      const text = await response.text();
      let payload;
      try { payload = JSON.parse(text); } catch { payload = undefined; }
      return { status: response.status, payload, url: response.url };
    }, captured);
    if (meituanOverviewUsable(result)) return result;
  } catch {
    // 当前页面可能仍在跳转，交由下一次页面重载重新生成请求。
  }
  return undefined;
}

async function loadMeituanBusinessOverview(session, reload = false) {
  session.meituanBusinessResponse = undefined;
  session.meituanBusinessRequest = undefined;
  const responsePromise = waitForJsonResponse(
    session.page,
    (response) => new URL(response.url()).pathname === '/v2/index/r/businessOverview',
    { timeout: 15_000 },
  );
  let navigationError;
  try {
    if (reload) await session.page.reload({ waitUntil: 'domcontentloaded', timeout: 20_000 });
    else await session.page.goto(meituanHomeUrl, { waitUntil: 'domcontentloaded', timeout: 20_000 });
  } catch (error) {
    navigationError = error;
  }
  const overview = await responsePromise;
  if (meituanOverviewUsable(overview)) return { overview };
  return { overview, navigationError };
}

async function meituanBusinessOverview(session) {
  let attempt = await loadMeituanBusinessOverview(session);
  if (meituanOverviewUsable(attempt.overview)) return attempt.overview;

  const replayed = await replayMeituanBusinessRequest(session);
  if (replayed) {
    console.warn(`美团平台 ${session.platformId || 'unknown'} 首页经营概况使用实时请求重放`);
    return replayed;
  }

  attempt = await loadMeituanBusinessOverview(session, true);
  if (meituanOverviewUsable(attempt.overview)) return attempt.overview;

  const replayedAfterReload = await replayMeituanBusinessRequest(session);
  if (replayedAfterReload) {
    console.warn(`美团平台 ${session.platformId || 'unknown'} 首页经营概况重载后使用请求重放`);
    return replayedAfterReload;
  }

  if (session.page.url().includes('/login')) throw new Error('美团登录态已失效，请重新登录');
  if (attempt.navigationError?.name === 'TimeoutError') throw new Error('美团商家首页加载超时，未获取经营概况');
  throw new Error('未获取到美团商家首页经营概况，请稍后重试');
}

async function meituanReconciliationPageUrl(session, auth) {
  const cookies = await session.context.cookies();
  const pageUrl = new URL('/gw/static_resource/finance', meituanFinanceOrigin);
  pageUrl.searchParams.set('_source', 'PC');
  pageUrl.searchParams.set('token', auth.token);
  pageUrl.searchParams.set('acctId', auth.acctId);
  pageUrl.searchParams.set('wmPoiId', auth.shopId);
  pageUrl.searchParams.set('region_id', cookieValue(cookies, 'region_id') || '');
  pageUrl.searchParams.set('device_uuid', cookieValue(cookies, 'device_uuid') || '');
  if (auth.bsid) pageUrl.searchParams.set('bsid', auth.bsid);
  pageUrl.searchParams.set('appType', cookieValue(cookies, 'appType') || '3');
  pageUrl.searchParams.set('fromPoiChange', 'false');
  pageUrl.searchParams.set('userId', '');
  pageUrl.searchParams.set('topOrigin', encodeURIComponent(meituanHomeUrl));
  return pageUrl.toString();
}

async function meituanSettleBillFallback(session) {
  const captured = session.meituanSettleListRequest;
  if (!captured?.url) return undefined;
  try {
    const response = await session.context.request.get(captured.url, { headers: captured.headers });
    const payload = await response.json();
    if (response.status() !== 200 || (payload?.code !== undefined && Number(payload.code) !== 0)) return undefined;
    return { status: response.status(), payload };
  } catch {
    return undefined;
  }
}

async function meituanSettleBillData(session, auth) {
  session.meituanSettleListResponse = undefined;
  session.meituanSettleListRequest = undefined;
  const financeUrl = await meituanReconciliationPageUrl(session, auth);
  const responsePromise = waitForJsonResponse(session.page,
    (response) => new URL(response.url()).pathname === meituanSettleListPath,
    { timeout: 60_000 },
  );
  let settlement;
  try {
    await session.page.goto(financeUrl, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    settlement = await Promise.race([
      responsePromise,
      session.page.waitForTimeout(50_000).then(() => undefined),
    ]);
    if (settlement?.error) settlement = undefined;
  } catch {
    // 页面导航或响应读取失败时，尝试复用已捕获的动态签名请求。
  }
  if (!settlement) settlement = await meituanSettleBillFallback(session);
  if (!settlement) throw new Error('未获取到美团对账首页账单信息，请确认页面已加载并保持登录状态');
  if (settlement.status !== 200 || (settlement.payload?.code !== undefined && Number(settlement.payload.code) !== 0)) {
    throw new Error(settlement.payload?.msg || '美团对账首页账单信息请求失败');
  }
  session.meituanSettleListResponse = settlement;
  return settlement;
}

async function meituanQueryContext(platform) {
  const session = await sessionFor(platform.id);
  const auth = await captureMeituanAuthorization(platform.id);
  session.meituanIncomeResponse = undefined;
  const frame = await meituanFinanceFrame(session);
  return { session, auth, frame };
}

async function queryMeituanWaimai(platform, date) {
  const range = dayRange(date);
  const session = await sessionFor(platform.id); const auth = await captureMeituanAuthorization(platform.id);
  if (range.date === beijingToday()) return meituanTodayPerformance(range, await meituanBusinessOverview(session), await meituanSettleBillData(session, auth));
  return meituanHistoricalPerformance(range, await meituanSettleBillData(session, auth));
}

async function queryMeituanWaimaiRange(platform, startDate, endDate) {
  const dates = dateSequence(startDate, endDate);
  const session = await sessionFor(platform.id); const auth = await captureMeituanAuthorization(platform.id);
  const bills = await meituanSettleBillData(session, auth);
  const performances = [];
  for (const date of dates) {
    const range = dayRange(date);
    if (date === beijingToday()) performances.push(meituanTodayPerformance(range, await meituanBusinessOverview(session), bills));
    else {
      try { performances.push(meituanHistoricalPerformance(range, bills)); } catch { /* 没有对应日期账单时跳过。 */ }
    }
  }
  if (performances.length === 0) throw new Error('所选日期范围暂无美团每日收入趋势数据');
  return performances;
}

const adapters = {
  taobao_flash: { query: queryTaobaoFlash, queryRange: queryTaobaoFlashRange },
  meituan_waimai: { query: queryMeituanWaimai, queryRange: queryMeituanWaimaiRange },
  jd_dada: { query: queryJdDada, queryRange: queryJdDadaRange },
};

function savePerformance(platformId, performance) {
  db.prepare(`
    INSERT INTO performances (platform_id, business_date, settle_amount, order_trans_amount, other_trans_amount, record_count, expected_income, actual_income, pending_income, average_order_value, order_count_available, payload_json, queried_at)
    VALUES (@platformId, @businessDate, @settleAmount, @orderTransAmount, @otherTransAmount, @recordCount, @expectedIncome, @actualIncome, @pendingIncome, @averageOrderValue, @orderCountAvailable, @payloadJson, @queriedAt)
    ON CONFLICT(platform_id, business_date) DO UPDATE SET
      settle_amount = excluded.settle_amount, order_trans_amount = excluded.order_trans_amount, other_trans_amount = excluded.other_trans_amount,
      record_count = excluded.record_count, expected_income = excluded.expected_income, actual_income = excluded.actual_income,
      pending_income = excluded.pending_income, average_order_value = excluded.average_order_value, order_count_available = excluded.order_count_available, payload_json = excluded.payload_json, queried_at = excluded.queried_at
  `).run({
    platformId, ...performance,
    recordCount: performance.recordCount ?? 0, orderCountAvailable: performance.recordCount === undefined ? 0 : 1,
    expectedIncome: performance.expectedIncome ?? null, actualIncome: performance.actualIncome ?? null,
    pendingIncome: performance.pendingIncome ?? null,
    averageOrderValue: performance.averageOrderValue === undefined ? null : number(performance.averageOrderValue).toFixed(2),
    payloadJson: JSON.stringify(performance.payload), queriedAt: new Date().toISOString(),
  });
}

function readableError(error) {
  const message = String(error?.message || error || '请求失败').split('\nCall log:')[0].trim();
  if (/Navigation to .+ is interrupted by another navigation/i.test(message)) return '页面跳转被其他操作打断，请稍后重试';
  if (/net::ERR_ABORTED/i.test(message)) return '页面加载被中断，请稍后重试';
  if (/Target page, context or browser has been closed/i.test(message)) return '浏览器会话已关闭，请重新登录后再试';
  return message;
}

async function queryAndSave(platformId, date, { trigger = 'manual' } = {}) {
  return withBrowserOperation(() => withPlatformLock(platformId, () => withTransientPlatformSession(platformId, async () => {
    const platform = platformById(platformId);
    const startedAt = Date.now();
    try {
      const performance = await adapters[platform.type].query(platform, date);
      savePerformance(platformId, performance);
      savePlatformAuthStatus(platformId, 'ok', { cookieCount: storedAuthorizationSummary(platform).cookieCount, source: 'sync' });
      recordSyncAttempt(platform, trigger, date, startedAt);
      return performance;
    } catch (error) {
      const message = readableError(error);
      if (isAuthenticationError(message)) savePlatformAuthStatus(platformId, 'expired', { message, source: 'sync' });
      recordSyncAttempt(platform, trigger, date, startedAt, error);
      throw error;
    }
  })));
}

async function queryAndSaveRange(platformId, startDate, endDate, { trigger = 'history-manual' } = {}) {
  return withBrowserOperation(() => withPlatformLock(platformId, () => withTransientPlatformSession(platformId, async () => {
    const dates = dateSequence(startDate, endDate);
    const platform = platformById(platformId);
    const startedAt = Date.now();
    try {
      const performances = await adapters[platform.type].queryRange(platform, startDate, endDate);
      const transaction = db.transaction((items) => items.forEach((item) => savePerformance(platformId, item)));
      transaction(performances);
      savePlatformAuthStatus(platformId, 'ok', { cookieCount: storedAuthorizationSummary(platform).cookieCount, source: 'history-sync' });
      recordSyncAttempt(platform, trigger, `${startDate}~${endDate}`, startedAt);
      return { startDate, endDate, savedCount: performances.length, skippedCount: dates.length - performances.length };
    } catch (error) {
      const message = readableError(error);
      if (isAuthenticationError(message)) savePlatformAuthStatus(platformId, 'expired', { message, source: 'history-sync' });
      recordSyncAttempt(platform, trigger, `${startDate}~${endDate}`, startedAt, error);
      throw error;
    }
  })));
}

function storedPerformance(platformId, date) {
  return db.prepare('SELECT * FROM performances WHERE platform_id = ? AND business_date = ?').get(platformId, date);
}

function number(value) {
  return numeric(value) ?? 0;
}
function numeric(value) {
  if (value === null || value === undefined || value === '') return undefined;
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  const parsed = Number.parseFloat(String(value).replace(/[￥¥,\s]/g, ''));
  return Number.isFinite(parsed) ? parsed : undefined;
}
function money(value) { return number(value).toFixed(2); }

function dashboard(userId, date) {
  const queryDate = date || beijingToday();
  const shops = db.prepare('SELECT * FROM shops WHERE user_id = ? ORDER BY name COLLATE NOCASE').all(userId);
  const platforms = db.prepare('SELECT platforms.* FROM platforms JOIN shops ON shops.id = platforms.shop_id WHERE shops.user_id = ? ORDER BY platforms.shop_id, platforms.id').all(userId);
  const performances = db.prepare(`SELECT performances.* FROM performances JOIN platforms ON platforms.id = performances.platform_id
    JOIN shops ON shops.id = platforms.shop_id WHERE shops.user_id = ? AND performances.business_date = ?`).all(userId, queryDate);
  const lastJob = db.prepare(`SELECT id, job_type, business_date, status, success_count, failure_count, error_message, started_at, finished_at
    FROM sync_jobs WHERE user_id = ? ORDER BY id DESC LIMIT 1`).get(userId);
  const recentJobs = db.prepare(`SELECT id, job_type, business_date, status, success_count, failure_count, error_message, started_at, finished_at
    FROM sync_jobs WHERE user_id = ? ORDER BY id DESC LIMIT 6`).all(userId);
  const recordByPlatform = new Map(performances.map((record) => [record.platform_id, record]));
  return {
    date: queryDate,
    shops: shops.map((shop) => {
      const items = platforms.filter((platform) => platform.shop_id === shop.id).map((platform) => {
        const record = recordByPlatform.get(platform.id);
        const session = sessions.get(platform.id);
        const savedAuthorization = storedAuthorizationSummary(platform);
        const persistedStatus = platformAuthStatus(platform.id);
        const authorizationStatus = session?.loginStatus || persistedStatus?.status || (savedAuthorization.ok ? 'saved' : 'expired');
        return {
          ...platform, platformName: platformTypes[platform.type]?.name || platform.type,
          authorized: authorizationStatus === 'ok' || authorizationStatus === 'saved' || Boolean(session?.authorization),
          authorizationStatus, authorizationMessage: persistedStatus?.message,
          authorizationCheckedAt: persistedStatus?.checked_at,
          cookieCount: session?.authorization?.cookieCount || persistedStatus?.cookie_count || savedAuthorization.cookieCount,
          detectedShopId: session?.detectedShopId || undefined,
          performance: record && { ...record, list: JSON.parse(record.payload_json).data?.list || JSON.parse(record.payload_json).list || [] },
        };
      });
      return {
        ...shop, platforms: items,
        expectedTotal: money(items.reduce((sum, item) => sum + number(item.performance?.expected_income), 0)),
        pendingTotal: money(items.reduce((sum, item) => sum + number(item.performance?.pending_income), 0)),
        orderTotal: items.reduce((sum, item) => sum + (item.performance?.order_count_available === 0 ? 0 : Number(item.performance?.record_count || 0)), 0),
      };
    }),
    dingtalk: dingTalkStatus(userId), settings: publicUserSettings(userId), lastJob, recentJobs,
  };
}

function encrypt(value) {
  const iv = randomBytes(12); const cipher = createCipheriv('aes-256-gcm', settingsKey, iv);
  const content = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return [iv.toString('base64url'), cipher.getAuthTag().toString('base64url'), content.toString('base64url')].join('.');
}

function decrypt(value) {
  const [iv, tag, content] = value.split('.').map((part) => Buffer.from(part, 'base64url'));
  const decipher = createDecipheriv('aes-256-gcm', settingsKey, iv); decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(content), decipher.final()]).toString('utf8');
}
function decryptOrUndefined(value) {
  if (!value) return undefined;
  try { return decrypt(value); } catch { return undefined; }
}

function getSetting(key) { return db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value; }
function putSetting(key, value) {
  db.prepare(`INSERT INTO settings (key, value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`).run(key, encrypt(value));
}

function dingTalkConfig(userId) {
  const settings = userId ? userSettings(userId) : undefined;
  // 环境变量必须作为同一台机器人的完整配置使用，避免拿页面中另一台机器人的密钥签名。
  if (process.env.DINGTALK_WEBHOOK_TOKEN) return { token: process.env.DINGTALK_WEBHOOK_TOKEN, secret: process.env.DINGTALK_WEBHOOK_SECRET || undefined };
  const token = decryptOrUndefined(settings?.dingtalk_token) || decryptOrUndefined(getSetting('dingtalk_token'));
  const secret = decryptOrUndefined(settings?.dingtalk_secret) || decryptOrUndefined(getSetting('dingtalk_secret'));
  return { token, secret };
}

function dingTalkStatus(userId) {
  const fromEnvironment = Boolean(process.env.DINGTALK_WEBHOOK_TOKEN);
  const { token, secret } = dingTalkConfig(userId);
  return { configured: Boolean(token), signed: Boolean(secret), fromEnvironment, tokenConfigured: Boolean(token) };
}

function dingTalkWebhookUrl(token, secret, timestamp = Date.now()) {
  const url = new URL('https://oapi.dingtalk.com/robot/send');
  url.searchParams.set('access_token', token);
  if (secret) {
    const sign = createHmac('sha256', secret).update(`${timestamp}\n${secret}`).digest('base64');
    url.searchParams.set('timestamp', String(timestamp));
    url.searchParams.set('sign', sign);
  }
  return url.toString();
}

function metricSummary(rows, key, formatter) {
  const available = rows.map((row) => numeric(row[key])).filter((value) => value !== undefined);
  if (!available.length) return '暂未提供';
  const value = formatter(available.reduce((sum, item) => sum + item, 0));
  return available.length === rows.length ? value : `${value}（部分平台暂未提供）`;
}

function averageSummary(rows) {
  const available = rows.filter((row) => numeric(row.expectedIncome) !== undefined && numeric(row.recordCount) !== undefined && numeric(row.recordCount) > 0);
  if (!available.length) return '暂未提供';
  const expected = available.reduce((sum, row) => sum + numeric(row.expectedIncome), 0);
  const orders = available.reduce((sum, row) => sum + numeric(row.recordCount), 0);
  const value = `¥${money(expected / orders)}`;
  return available.length === rows.length ? value : `${value}（部分平台暂未提供）`;
}

function performanceSummaryLines(rows, prefix = '', includeAverage = false) {
  const lines = [
    `${prefix}预计收入：${metricSummary(rows, 'expectedIncome', (value) => `¥${money(value)}`)}`,
    `${prefix}财务待结算：${metricSummary(rows, 'pendingIncome', (value) => `¥${money(value)}`)}`,
    `${prefix}有效订单：${metricSummary(rows, 'recordCount', (value) => `${value} 单`)}`,
  ];
  if (includeAverage) lines.push(`${prefix}综合客单价：${averageSummary(rows)}`);
  return lines;
}

function formatDingTalkContent(title, rows, failures = []) {
  const shops = new Map();
  for (const row of rows) {
    const shopName = row.shopName || '未命名门店';
    if (!shops.has(shopName)) shops.set(shopName, []);
    shops.get(shopName).push(row);
  }
  const shopSections = [...shops.entries()].flatMap(([shopName, platformRows]) => [
    '',
    `## ${shopName}`,
    '',
    '**门店汇总**',
    `> ${performanceSummaryLines(platformRows).join(' ｜ ')}`,
    ...platformRows.flatMap((row) => [
      '',
      `### ${row.platformName} · ${row.platformShopName}`,
      `- **预计收入**：${numeric(row.expectedIncome) === undefined ? '暂未提供' : `¥${money(row.expectedIncome)}`}`,
      `- **财务待结算**：${numeric(row.pendingIncome) === undefined ? '暂未提供' : `¥${money(row.pendingIncome)}`}`,
      `- **有效订单**：${numeric(row.recordCount) === undefined ? '暂未提供' : `${numeric(row.recordCount)} 单`}`,
      `- **客单价**：${numeric(row.averageOrderValue) === undefined ? '暂未提供' : `¥${money(row.averageOrderValue)}`}`,
    ]),
  ]);
  const content = [
    '# 店务通 · 业绩日报',
    '',
    `> ${title}`,
    ...shopSections,
    ...(shops.size > 1 ? ['', '---', '', '## 全部门店汇总', '', `> ${performanceSummaryLines(rows, '', true).join(' ｜ ')}`] : []),
    ...(failures.length ? ['', '---', '', '## 待处理', '', ...failures.map((item) => `- **${item.name}**：${item.error}`)] : []),
  ].join('\n');
  return content;
}

async function pushDingTalk(userId, title, rows, failures = []) {
  const { token, secret } = dingTalkConfig(userId);
  if (!token) throw new Error('请先配置钉钉 Webhook Token');
  const content = formatDingTalkContent(title, rows, failures);
  const response = await fetch(dingTalkWebhookUrl(token, secret), {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ msgtype: 'markdown', markdown: { title: `店务通业绩日报 · ${title}`, text: content } }),
  });
  const result = await response.json();
  if (!response.ok || result.errcode !== 0) throw new Error(result.errmsg || '钉钉推送失败');
}

async function pushDingTalkByShop(userId, title, rows, failures = []) {
  const groups = new Map();
  const groupFor = (shopName) => {
    const name = shopName || '未命名门店';
    if (!groups.has(name)) groups.set(name, { rows: [], failures: [] });
    return groups.get(name);
  };
  rows.forEach((row) => groupFor(row.shopName).rows.push(row));
  failures.forEach((failure) => groupFor(failure.shopName).failures.push(failure));

  const errors = [];
  for (const [shopName, group] of groups) {
    try {
      await pushDingTalk(userId, `${shopName} · ${title}`, group.rows, group.failures);
    } catch (error) {
      errors.push(`${shopName}：${readableError(error)}`);
    }
  }
  if (errors.length) throw new Error(`部分门店推送失败：${errors.join('；')}`);
}

async function performanceForPush(platform, date, { refresh = true, trigger = 'manual' } = {}) {
  if (refresh) return queryAndSave(platform.id, date, { trigger });
  const record = storedPerformance(platform.id, date);
  if (!record) throw new Error(`${date} 尚无已同步业绩，请先同步或勾选“先刷新数据再推送”`);
  return record;
}

function performancePushRow(platform, record) {
  const recordCount = record.order_count_available === 0 ? undefined : (record.record_count ?? record.recordCount);
  const expectedIncome = record.expected_income ?? record.expectedIncome;
  const storedAverage = record.average_order_value ?? record.averageOrderValue;
  return {
    shopName: platform.shop_name,
    platformName: platformTypes[platform.type]?.name || platform.type,
    platformShopName: platform.name,
    platformId: platform.id,
    type: platform.type,
    recordCount,
    expectedIncome,
    actualIncome: record.actual_income ?? record.actualIncome,
    pendingIncome: record.pending_income ?? record.pendingIncome,
    averageOrderValue: storedAverage ?? (recordCount ? Number((number(expectedIncome) / Number(recordCount)).toFixed(2)) : undefined),
    orderTransAmount: record.order_trans_amount ?? record.orderTransAmount,
  };
}

async function checkPlatformAuthorization(platformId) {
  const platform = platformById(platformId);
  const stored = storedAuthorizationSummary(platform);
  const previous = platformAuthStatus(platformId);
  // 看板轮询只检查本地保存会话的完整性；真实可用性由同步前的请求验证，避免频繁打开商家浏览器。
  const status = !stored.ok ? 'expired' : previous?.status === 'expired' ? 'expired' : previous?.status === 'ok' ? 'ok' : 'saved';
  const error = status === 'expired' ? (previous?.message || '未找到可用的已保存登录会话，请重新登录') : undefined;
  savePlatformAuthStatus(platformId, status, { message: error, cookieCount: stored.cookieCount, source: 'saved-session-check' });
  return { ok: status !== 'expired', status, platform, cookieCount: stored.cookieCount, error, checkedAt: new Date().toISOString() };
}

function userPlatforms(userId) {
  return db.prepare(`SELECT platforms.*, shops.name AS shop_name FROM platforms
    JOIN shops ON shops.id = platforms.shop_id WHERE shops.user_id = ? AND platforms.enabled = 1 ORDER BY shops.id, platforms.id`).all(userId);
}

async function collectUserPerformances(userId, date, { forceQuery = false, trigger = 'scheduled' } = {}) {
  const rows = [];
  const failures = [];
  for (const platform of userPlatforms(userId)) {
    const label = `${platform.shop_name} · ${platform.name}`;
    try {
      const record = forceQuery ? await queryAndSave(platform.id, date, { trigger }) : await performanceForPush(platform, date, { trigger });
      rows.push(performancePushRow(platform, record));
    } catch (error) {
      const message = readableError(error);
      if (/尚未登录|登录态已失效|未获取到.*会话|会话 Cookie/i.test(message)) {
        const session = sessions.get(platform.id);
        if (session) session.loginStatus = 'expired';
      }
      failures.push({ name: label, shopName: platform.shop_name, error: message });
    }
  }
  return { rows, failures };
}

function beijingClock() {
  const parts = new Intl.DateTimeFormat('en', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })
    .formatToParts(new Date()).reduce((all, part) => ({ ...all, [part.type]: part.value }), {});
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
}

function previousBeijingDay(date) {
  return new Date(Date.parse(`${date}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
}

function clockMinutes(value) {
  const match = String(value || '').match(/^(\d{2}):(\d{2})$/);
  return match ? Number(match[1]) * 60 + Number(match[2]) : undefined;
}

function isSyncSlot(now, settings) {
  const current = clockMinutes(now.time);
  const start = clockMinutes(settings.sync_window_start || '09:00');
  const end = clockMinutes(settings.sync_window_end || '23:00');
  const interval = Number(settings.sync_interval_minutes || 120);
  if (![current, start, end].every(Number.isFinite) || !Number.isInteger(interval) || interval < 1) return false;
  if (current < start || current > end) return false;
  return (current - start) % interval === 0;
}

async function executeScheduledJob(user, jobType, businessDate, jobId) {
  try {
    const result = await collectUserPerformances(user.id, businessDate, { forceQuery: true, trigger: jobType });
    if (jobType.startsWith('daily_push')) await pushDingTalkByShop(user.id, businessDate, result.rows, result.failures);
    db.prepare(`UPDATE sync_jobs SET status = ?, success_count = ?, failure_count = ?, error_message = ?, finished_at = CURRENT_TIMESTAMP WHERE id = ?`)
      .run(result.failures.length ? 'partial' : 'success', result.rows.length, result.failures.length, result.failures.map((item) => `${item.name}: ${item.error}`).join('\n') || null, jobId);
    return result;
  } catch (error) {
    db.prepare(`UPDATE sync_jobs SET status = 'failed', error_message = ?, finished_at = CURRENT_TIMESTAMP WHERE id = ?`)
      .run(readableError(error), jobId);
    throw error;
  }
}

async function runScheduledJob(user, jobType, businessDate) {
  const claimed = db.prepare(`INSERT OR IGNORE INTO sync_jobs (user_id, job_type, business_date, status)
    VALUES (?, ?, ?, 'running')`).run(user.id, jobType, businessDate);
  if (!claimed.changes) return { skipped: true };
  return executeScheduledJob(user, jobType, businessDate, claimed.lastInsertRowid);
}

async function retryScheduledJob(user, jobId) {
  const job = db.prepare('SELECT * FROM sync_jobs WHERE id = ? AND user_id = ?').get(jobId, user.id);
  if (!job) { const error = new Error('任务不存在'); error.status = 404; throw error; }
  if (job.status === 'running') throw new Error('任务正在执行，请稍后查看结果');
  db.prepare(`UPDATE sync_jobs SET status = 'running', success_count = 0, failure_count = 0, error_message = NULL,
    started_at = CURRENT_TIMESTAMP, finished_at = NULL WHERE id = ?`).run(job.id);
  return executeScheduledJob(user, job.job_type, job.business_date, job.id);
}

let schedulerRunning = false;
async function runScheduler() {
  if (schedulerRunning) return;
  schedulerRunning = true;
  try {
    const now = beijingClock();
    const users = db.prepare('SELECT * FROM users WHERE enabled = 1').all();
    for (const user of users) {
      const settings = userSettings(user.id);
      const pushTimes = String(settings.push_times || settings.push_time || '14:00,22:30').split(',').map((time) => time.trim()).filter(Boolean);
      // 推送任务内部会先强制查询全部平台，再发送通知，确保推送使用最新数据。
      if (settings.push_enabled && pushTimes.includes(now.time)) await runScheduledJob(user, `daily_push_${now.time}`, now.date);
      if (settings.sync_enabled && isSyncSlot(now, settings)) {
        await runScheduledJob(user, `interval_sync_${now.time}`, now.date);
      }
    }
  } catch (error) {
    console.error(`定时任务扫描失败：${error.message || error}`);
  } finally { schedulerRunning = false; }
}

const contentTypes = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'application/javascript; charset=utf-8' };
async function serveStatic(pathname, response) {
  const filename = pathname === '/' ? 'public/index.html' : pathname === '/login' ? 'public/login.html' : `public${pathname}`;
  try {
    const content = await readFile(new URL(filename, import.meta.url));
    response.writeHead(200, {
      'content-type': contentTypes[filename.slice(filename.lastIndexOf('.'))] || 'application/octet-stream',
      'cache-control': 'no-store',
    }); response.end(content);
  } catch { response.writeHead(404).end('Not found'); }
}

async function bodyOf(request) {
  let body = ''; for await (const chunk of request) body += chunk;
  return body ? JSON.parse(body) : {};
}
function idFrom(pathname, pattern) { return Number(pathname.match(pattern)?.[1]); }
function json(response, payload, status = 200) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store, no-cache, must-revalidate, max-age=0' });
  response.end(JSON.stringify(payload));
}

const vncTarget = { host: '127.0.0.1', port: 6080 };

function vncPath(pathname) {
  const targetPath = pathname.slice('/vnc'.length);
  return targetPath || '/';
}

function proxyVncHttp(request, response, url) {
  if (!currentUser(request)) return json(response, { error: '请先登录' }, 401);
  const target = httpRequest({
    ...vncTarget,
    method: request.method,
    path: `${vncPath(url.pathname)}${url.search}`,
    headers: { ...request.headers, host: '127.0.0.1:6080' },
  }, (targetResponse) => {
    response.writeHead(targetResponse.statusCode || 502, targetResponse.statusMessage ? { ...targetResponse.headers } : targetResponse.headers);
    targetResponse.pipe(response);
  });
  target.on('error', (error) => {
    if (!response.headersSent) response.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
    response.end(`VNC 代理不可用：${error.message}`);
  });
  request.pipe(target);
}

function proxyVncWebSocket(request, socket, head, url, targetPath = vncPath(url.pathname)) {
  const crlf = String.fromCharCode(13, 10);
  if (!currentUser(request)) {
    socket.write(['HTTP/1.1 401 Unauthorized', 'Content-Length: 0', 'Connection: close', '', ''].join(crlf));
    socket.end();
    return;
  }
  const target = httpRequest({
    ...vncTarget,
    method: 'GET',
    path: `${targetPath}${url.search}`,
    headers: { ...request.headers, host: '127.0.0.1:6080' },
  });
  target.on('upgrade', (targetResponse, targetSocket, targetHead) => {
    const statusLine = `HTTP/${targetResponse.httpVersion} ${targetResponse.statusCode} ${targetResponse.statusMessage || ''}`.trim();
    const responseHeaders = targetResponse.rawHeaders.reduce((lines, value, index, headers) => {
      if (index % 2 === 0) lines.push(`${value}: ${headers[index + 1]}`);
      return lines;
    }, []);
    socket.write([statusLine, ...responseHeaders, '', ''].join(crlf));
    if (targetHead.length) socket.write(targetHead);
    if (head.length) targetSocket.write(head);
    targetSocket.pipe(socket);
    socket.pipe(targetSocket);
    targetSocket.on('error', () => socket.destroy());
    socket.on('error', () => targetSocket.destroy());
  });
  target.on('response', (targetResponse) => {
    socket.end([
      `HTTP/1.1 ${targetResponse.statusCode || 502} ${targetResponse.statusMessage || 'Bad Gateway'}`,
      'Content-Length: 0', 'Connection: close', '', '',
    ].join(crlf));
  });
  target.on('error', () => socket.destroy());
  target.end();
}

const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url, `http://${request.headers.host}`); const { pathname } = url;
    if (pathname === '/vnc' || pathname.startsWith('/vnc/')) return proxyVncHttp(request, response, url);
    if (request.method === 'GET' && pathname === '/api/auth/status') {
      const user = currentUser(request);
      return json(response, { authenticated: Boolean(user), user: user && { id: user.id, username: user.username } });
    }
    if (request.method === 'POST' && pathname === '/api/auth/login') {
      const { username, password } = await bodyOf(request);
      const user = db.prepare('SELECT * FROM users WHERE username = ? AND enabled = 1').get(String(username || '').trim());
      if (!user || !passwordMatches(String(password || ''), user.password_hash)) { const error = new Error('用户名或密码错误'); error.status = 401; throw error; }
      setSessionCookie(response, issueSession(user.id));
      return json(response, { authenticated: true, user: { id: user.id, username: user.username } });
    }
    if (request.method === 'POST' && pathname === '/api/auth/logout') {
      expireSession(request); setSessionCookie(response, '', 0); return response.writeHead(204).end();
    }
    if (request.method === 'GET' && pathname === '/api/version') {
      return json(response, { version: appVersion, releases: versionHistory.releases || [] });
    }
    const user = pathname.startsWith('/api/') ? requireUser(request) : undefined;
    if (request.method === 'GET' && pathname === '/api/dashboard') {
      const userAgent = String(request.headers['user-agent'] || '');
      const mobileClient = /Android|webOS|iPhone|iPad|iPod|Mobile/i.test(userAgent);
      const detectedDesktopUrl = process.env.REMOTE_DESKTOP === 'true'
        ? `/vnc/vnc.html?autoconnect=1&path=websockify&resize=${mobileClient ? 'scale' : 'remote'}&view_clip=false&view_only=false&reconnect=1`
        : '';
      return json(response, { ...dashboard(user.id, url.searchParams.get('date')), platformTypes, remoteDesktopUrl: detectedDesktopUrl });
    }
    if (request.method === 'POST' && pathname === '/api/shops') {
      const { name } = await bodyOf(request); if (!name?.trim()) throw new Error('请输入店铺名称');
      const result = db.prepare('INSERT INTO shops (name, user_id) VALUES (?, ?)').run(name.trim(), user.id); return json(response, { id: result.lastInsertRowid }, 201);
    }
    const shopId = idFrom(pathname, /^\/api\/shops\/(\d+)$/);
    if (request.method === 'DELETE' && shopId) {
      const result = db.prepare('DELETE FROM shops WHERE id = ? AND user_id = ?').run(shopId, user.id);
      if (!result.changes) { const error = new Error('门店不存在'); error.status = 404; throw error; }
      return response.writeHead(204).end();
    }
    const platformsShopId = idFrom(pathname, /^\/api\/shops\/(\d+)\/platforms$/);
    if (request.method === 'POST' && platformsShopId) {
      const { type, name } = await bodyOf(request);
      if (!platformTypes[type]) throw new Error('暂不支持此平台');
      if (!name?.trim()) throw new Error('请输入平台名称');
      if (!db.prepare('SELECT 1 FROM shops WHERE id = ? AND user_id = ?').get(platformsShopId, user.id)) { const error = new Error('门店不存在'); error.status = 404; throw error; }
      const result = db.prepare('INSERT INTO platforms (shop_id, type, name, merchant_shop_id) VALUES (?, ?, ?, ?)').run(platformsShopId, type, name.trim(), `pending-${randomBytes(6).toString('hex')}`);
      return json(response, { id: result.lastInsertRowid }, 201);
    }
    const platformId = idFrom(pathname, /^\/api\/platforms\/(\d+)$/);
    if (request.method === 'PATCH' && platformId) {
      const { name } = await bodyOf(request);
      if (!name?.trim()) throw new Error('请输入平台名称');
      platformById(platformId, user.id);
      db.prepare('UPDATE platforms SET name = ? WHERE id = ?').run(name.trim(), platformId);
      return response.writeHead(204).end();
    }
    if (request.method === 'DELETE' && platformId) {
      platformById(platformId, user.id);
      await withPlatformLock(platformId, async () => {
        await closePlatformSession(platformId, { persist: false });
        db.prepare('DELETE FROM platforms WHERE id = ?').run(platformId);
      });
      return response.writeHead(204).end();
    }
    const loginId = idFrom(pathname, /^\/api\/platforms\/(\d+)\/login$/);
    if (request.method === 'POST' && loginId) { platformById(loginId, user.id); await openLogin(loginId); return response.writeHead(204).end(); }
    if (request.method === 'DELETE' && loginId) { platformById(loginId, user.id); await withPlatformLock(loginId, () => closePlatformSession(loginId)); return response.writeHead(204).end(); }
    const loginStateId = idFrom(pathname, /^\/api\/platforms\/(\d+)\/login\/state$/);
    if (request.method === 'GET' && loginStateId) { platformById(loginStateId, user.id); return json(response, await remoteLoginState(loginStateId)); }
    const loginActionId = idFrom(pathname, /^\/api\/platforms\/(\d+)\/login\/action$/);
    if (request.method === 'POST' && loginActionId) { platformById(loginActionId, user.id); return json(response, await remoteLoginAction(loginActionId, await bodyOf(request))); }
    const authId = idFrom(pathname, /^\/api\/platforms\/(\d+)\/authorization$/);
    if (request.method === 'POST' && authId) {
      platformById(authId, user.id);
      let captured = false;
      try {
        const auth = await withPlatformLock(authId, () => captureAuthorization(authId));
        captured = true;
        return json(response, { authorized: true, cookieCount: auth.cookieCount, capturedAt: auth.capturedAt });
      } finally {
        // 授权失败（例如识别到重复的平台店铺）时不保留临时登录会话，避免下次打开复用错误账号。
        await withPlatformLock(authId, () => closePlatformSession(authId, { persist: captured })).catch(() => {});
      }
    }
    const healthId = idFrom(pathname, /^\/api\/platforms\/(\d+)\/login\/check$/);
    if (request.method === 'POST' && healthId) { platformById(healthId, user.id); return json(response, await checkPlatformAuthorization(healthId)); }
    const queryId = idFrom(pathname, /^\/api\/platforms\/(\d+)\/query$/);
    if (request.method === 'POST' && queryId) { platformById(queryId, user.id); const { date } = await bodyOf(request); return json(response, await queryAndSave(queryId, date)); }
    const queryRangeId = idFrom(pathname, /^\/api\/platforms\/(\d+)\/query-range$/);
    if (request.method === 'POST' && queryRangeId) {
      platformById(queryRangeId, user.id);
      const { startDate, endDate } = await bodyOf(request);
      if (!startDate || !endDate) throw new Error('请选择历史开始日期和结束日期');
      return json(response, await queryAndSaveRange(queryRangeId, startDate, endDate));
    }
    const historyId = idFrom(pathname, /^\/api\/platforms\/(\d+)\/performances$/);
    if (request.method === 'GET' && historyId) { platformById(historyId, user.id); return json(response, db.prepare('SELECT * FROM performances WHERE platform_id = ? ORDER BY business_date DESC LIMIT 90').all(historyId)); }
    const reviewSyncId = idFrom(pathname, /^\/api\/platforms\/(\d+)\/reviews\/sync$/);
    if (request.method === 'POST' && reviewSyncId) {
      platformById(reviewSyncId, user.id);
      const { startDate, endDate, maxPages } = await bodyOf(request);
      return json(response, await syncTaobaoReviews(reviewSyncId, { startDate, endDate, maxPages }));
    }
    const reviewListId = idFrom(pathname, /^\/api\/platforms\/(\d+)\/reviews$/);
    if (request.method === 'GET' && reviewListId) {
      platformById(reviewListId, user.id);
      const limit = Math.min(Math.max(Number(url.searchParams.get('limit') || 50), 1), 200);
      return json(response, db.prepare(`SELECT id, platform_review_id, merchant_shop_id, rating, service_rating, quality_rating,
        package_rating, content, image_urls_json, item_names_json, order_created_at, rating_at, replied, reply_content,
        can_appeal, appealed, appeal_status, intercept_status_json, platform_status, platform_status_reason, local_status,
        first_seen_at, last_seen_at FROM reviews WHERE platform_id = ? ORDER BY rating_at DESC, id DESC LIMIT ?`).all(reviewListId, limit));
    }
    const syncAttemptsId = idFrom(pathname, /^\/api\/platforms\/(\d+)\/sync-attempts$/);
    if (request.method === 'GET' && syncAttemptsId) {
      platformById(syncAttemptsId, user.id);
      return json(response, db.prepare(`SELECT id, trigger, business_date, status, duration_ms, error_message, created_at
        FROM sync_attempt_logs WHERE platform_id = ? ORDER BY id DESC LIMIT 20`).all(syncAttemptsId));
    }
    const pushPlatformId = idFrom(pathname, /^\/api\/platforms\/(\d+)\/push$/);
    if (request.method === 'POST' && pushPlatformId) {
      const { date, refresh } = await bodyOf(request); const queryDate = date || beijingToday(); const platform = platformById(pushPlatformId, user.id); const record = await performanceForPush(platform, queryDate, { refresh: refresh === undefined ? true : Boolean(refresh) });
      await pushDingTalk(user.id, queryDate, [performancePushRow(platform, record)]);
      return response.writeHead(204).end();
    }
    const pushShopId = idFrom(pathname, /^\/api\/shops\/(\d+)\/push$/);
    if (request.method === 'POST' && pushShopId) {
      const { date, refresh } = await bodyOf(request); const queryDate = date || beijingToday(); const shop = db.prepare('SELECT * FROM shops WHERE id = ? AND user_id = ?').get(pushShopId, user.id); if (!shop) throw new Error('店铺不存在');
      const items = db.prepare('SELECT * FROM platforms WHERE shop_id = ? AND enabled = 1').all(pushShopId);
      const rows = [];
      for (const item of items) rows.push(performancePushRow({ ...item, shop_name: shop.name }, await performanceForPush(item, queryDate, { refresh: refresh === undefined ? true : Boolean(refresh) })));
      await pushDingTalkByShop(user.id, queryDate, rows); return response.writeHead(204).end();
    }
    if (request.method === 'POST' && pathname === '/api/push/shops') {
      const { date, shopIds, refresh } = await bodyOf(request); const queryDate = date || beijingToday(); if (!Array.isArray(shopIds) || shopIds.length === 0) throw new Error('请选择至少一个店铺');
      const rows = [];
      for (const shopId of shopIds) {
        const shop = db.prepare('SELECT * FROM shops WHERE id = ? AND user_id = ?').get(shopId, user.id); if (!shop) continue;
        const items = db.prepare('SELECT * FROM platforms WHERE shop_id = ? AND enabled = 1').all(shop.id);
        for (const item of items) rows.push(performancePushRow({ ...item, shop_name: shop.name }, await performanceForPush(item, queryDate, { refresh: refresh === undefined ? true : Boolean(refresh) })));
      }
      if (!rows.length) throw new Error('未找到可推送的平台店铺');
      await pushDingTalkByShop(user.id, queryDate, rows); return response.writeHead(204).end();
    }
    const jobId = idFrom(pathname, /^\/api\/jobs\/(\d+)$/);
    if (request.method === 'GET' && jobId) {
      const job = db.prepare(`SELECT id, job_type, business_date, status, success_count, failure_count, error_message, started_at, finished_at
        FROM sync_jobs WHERE id = ? AND user_id = ?`).get(jobId, user.id);
      if (!job) { const error = new Error('任务不存在'); error.status = 404; throw error; }
      return json(response, job);
    }
    if (request.method === 'POST' && jobId) {
      const result = await retryScheduledJob(user, jobId);
      return json(response, { status: result.failures.length ? 'partial' : 'success', successCount: result.rows.length, failureCount: result.failures.length });
    }
    if (request.method === 'POST' && pathname === '/api/settings/dingtalk') {
      const { token, secret, webhook } = await bodyOf(request);
      let webhookToken;
      try { webhookToken = webhook ? new URL(webhook).searchParams.get('access_token') : undefined; } catch { throw new Error('Webhook 地址格式不正确'); }
      const current = dingTalkConfig(user.id);
      const value = String(token || '').trim() || webhookToken || current.token;
      if (!value || !/^[A-Za-z0-9_-]{20,}$/.test(value)) throw new Error('请输入有效的钉钉机器人 Token');
      const signingSecret = String(secret || '').trim();
      if (signingSecret && !/^SEC[A-Za-z0-9_-]{20,}$/.test(signingSecret)) throw new Error('钉钉加签密钥必须以 SEC 开头');
      db.prepare(`UPDATE user_settings SET dingtalk_token = ?, dingtalk_secret = COALESCE(?, dingtalk_secret), updated_at = CURRENT_TIMESTAMP WHERE user_id = ?`)
        .run(encrypt(value), signingSecret ? encrypt(signingSecret) : null, user.id);
      return json(response, dingTalkStatus(user.id));
    }
    if (request.method === 'POST' && pathname === '/api/settings/dingtalk/test') {
      await pushDingTalk(user.id, '业绩统计服务测试通知', []);
      return response.writeHead(204).end();
    }
    if (request.method === 'PATCH' && pathname === '/api/settings') {
      const { syncEnabled, pushEnabled, syncTime, syncIntervalMinutes, syncWindowStart, syncWindowEnd, pushTime, pushTimes } = await bodyOf(request);
      const validTime = (value) => /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);
      if (syncTime !== undefined && !validTime(syncTime)) throw new Error('同步时间格式必须为 HH:MM');
      if (syncWindowStart !== undefined && !validTime(syncWindowStart)) throw new Error('同步开始时间格式必须为 HH:MM');
      if (syncWindowEnd !== undefined && !validTime(syncWindowEnd)) throw new Error('同步结束时间格式必须为 HH:MM');
      const interval = syncIntervalMinutes === undefined ? undefined : Number(syncIntervalMinutes);
      if (interval !== undefined && (!Number.isInteger(interval) || interval < 15 || interval > 1440)) throw new Error('同步间隔必须是 15 至 1440 分钟的整数');
      if (syncWindowStart !== undefined && syncWindowEnd !== undefined && clockMinutes(syncWindowStart) > clockMinutes(syncWindowEnd)) throw new Error('同步开始时间不能晚于结束时间');
      if (pushTime !== undefined && !validTime(pushTime)) throw new Error('推送时间格式必须为 HH:MM');
      const normalizedPushTimes = pushTimes === undefined ? undefined : (Array.isArray(pushTimes) ? pushTimes.map((time) => String(time).trim()).filter(Boolean) : []);
      if (normalizedPushTimes !== undefined && (normalizedPushTimes.length !== 2 || normalizedPushTimes.some((time) => !validTime(time)) || new Set(normalizedPushTimes).size !== 2)) throw new Error('推送时间必须设置两个不同的 HH:MM 时刻');
      const primaryPushTime = normalizedPushTimes?.[0] || pushTime || null;
      const pushTimesValue = normalizedPushTimes?.join(',') || null;
      const current = userSettings(user.id);
      const nextStart = syncWindowStart ?? current.sync_window_start;
      const nextEnd = syncWindowEnd ?? current.sync_window_end;
      if (clockMinutes(nextStart) > clockMinutes(nextEnd)) throw new Error('同步开始时间不能晚于结束时间');
      db.prepare(`UPDATE user_settings SET sync_enabled = COALESCE(?, sync_enabled), push_enabled = COALESCE(?, push_enabled),
        sync_time = COALESCE(?, sync_time), sync_interval_minutes = COALESCE(?, sync_interval_minutes),
        sync_window_start = COALESCE(?, sync_window_start), sync_window_end = COALESCE(?, sync_window_end),
        push_time = COALESCE(?, push_time), push_times = COALESCE(?, push_times), updated_at = CURRENT_TIMESTAMP WHERE user_id = ?`)
        .run(syncEnabled === undefined ? null : Number(Boolean(syncEnabled)), pushEnabled === undefined ? null : Number(Boolean(pushEnabled)),
          syncTime || null, interval ?? null, syncWindowStart || null, syncWindowEnd || null, primaryPushTime, pushTimesValue, user.id);
      return json(response, publicUserSettings(user.id));
    }
    if (request.method === 'GET') return serveStatic(pathname, response);
    response.writeHead(405).end();
  } catch (error) {
    if (error?.code === 'SQLITE_CONSTRAINT_UNIQUE' && !error.status) {
      error.status = 409;
      error.message = '平台店铺已存在，请勿重复添加相同的平台店铺';
    }
    json(response, { error: readableError(error) }, error.status || 400);
  }
});

server.on('upgrade', (request, socket, head) => {
  try {
    const url = new URL(request.url, `http://${request.headers.host}`);
    if (url.pathname === '/vnc' || url.pathname.startsWith('/vnc/')) return proxyVncWebSocket(request, socket, head, url);
    if (url.pathname === '/websockify') return proxyVncWebSocket(request, socket, head, url, '/websockify');
    socket.destroy();
  } catch { socket.destroy(); }
});

async function shutdown(reason) {
  console.warn(`[服务] 收到 ${reason}，正在关闭浏览器会话`);
  const ids = [...sessions.keys()];
  await Promise.all(ids.map((platformId) => closePlatformSession(platformId, { persist: true }).catch(() => {})));
  if (browser?.isConnected()) await browser.close().catch(() => {});
  process.exit(0);
}
process.once('SIGTERM', () => { shutdown('SIGTERM').catch(() => process.exit(1)); });
process.once('SIGINT', () => { shutdown('SIGINT').catch(() => process.exit(1)); });

async function cleanupStaleMeituanBrowsers() {
  try {
    await execFileAsync('pkill', ['-f', '--', '--user-data-dir=/tmp/merchant-performance-meituan-']);
    console.warn('[服务] 已清理服务上次异常退出遗留的美团浏览器进程');
  } catch (error) {
    // pkill 在没有匹配进程时以 1 退出，这是正常情况；其他错误也不应阻止服务启动。
    if (error?.code !== 1) console.warn(`[服务] 清理遗留美团浏览器失败：${error.message}`);
  }
}
await cleanupStaleMeituanBrowsers();

server.listen(port, '0.0.0.0', () => {
  console.log(`店务通已启动：http://localhost:${port}`);
  runScheduler(); setInterval(runScheduler, 30_000).unref();
});
