import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, scryptSync } from 'node:crypto';
import { createServer, request as httpRequest } from 'node:http';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import Database from 'better-sqlite3';
import { chromium } from 'playwright';
import { createOperationQueue } from './lib/operation-queue.mjs';
import { createRemoteDesktopManager } from './lib/remote-desktop.mjs';
import { createTaskScheduler } from './lib/task-scheduler.mjs';
import { businessDate, inputName, integerParameter, migrateRepository, createPerformanceStore, createDashboardQueries, performanceHistory, requestError } from './lib/repository.mjs';
import { verifyPassword, createLoginGuard, isTrustedOrigin, readJsonBody, fetchWithTimeout } from './lib/http-utils.mjs';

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
    name TEXT NOT NULL,
    user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE(user_id, name)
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
migrateRepository(db);
db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS platforms_type_merchant_shop_unique
  ON platforms(type, merchant_shop_id) WHERE merchant_shop_id NOT LIKE 'pending-%'`);

function passwordHash(password) {
  const salt = randomBytes(16);
  return `scrypt$${salt.toString('base64url')}$${scryptSync(password, salt, 64).toString('base64url')}`;
}

async function passwordMatches(password, stored) { return verifyPassword(password, stored); }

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
    // 旧配置只迁移给原管理员，不再作为其他用户的默认机器人。
    db.prepare('DELETE FROM settings WHERE key IN (?, ?)').run('dingtalk_token', 'dingtalk_secret');
  }
  db.prepare('INSERT INTO user_settings (user_id) VALUES (?) ON CONFLICT(user_id) DO NOTHING').run(user.id);
}
ensureInitialUser();

const sessions = new Map();
const platformLocks = new Map();
const platformOperationSignals = new Map();
const closingPlatformSessions = new Map();
const browserOperations = createOperationQueue({ concurrency: Number(process.env.BROWSER_CONCURRENCY || 2), maxPending: 128 });
const remoteDesktops = createRemoteDesktopManager({ width: remoteBrowserWidth, height: remoteBrowserHeight, onExpire: (platformId) => closePlatformSession(platformId) });

const sessionCookieName = 'shop_session';
const sessionTtlMs = 7 * 24 * 60 * 60 * 1000;
const loginGuard = createLoginGuard();
const missingUserPasswordHash = passwordHash(randomBytes(32).toString('hex'));
const currentUserStatement = db.prepare(`SELECT users.* FROM user_sessions JOIN users ON users.id = user_sessions.user_id
  WHERE user_sessions.token_hash = ? AND julianday(user_sessions.expires_at) > julianday('now') AND users.enabled = 1`);
const deleteExpiredSessions = db.prepare("DELETE FROM user_sessions WHERE julianday(expires_at) <= julianday('now') OR julianday(expires_at) IS NULL");
deleteExpiredSessions.run();

function sessionHash(token) { return createHash('sha256').update(token).digest('hex'); }
function requestCookieValue(request, name) {
  const header = request.headers.cookie || '';
  return header.split(';').map((part) => part.trim()).find((part) => part.startsWith(`${name}=`))?.slice(name.length + 1);
}
function currentUser(request) {
  const token = requestCookieValue(request, sessionCookieName);
  if (!token) return undefined;
  if (token.length > 128) return undefined;
  const session = currentUserStatement.get(sessionHash(token));
  return session;
}
function issueSession(userId) {
  deleteExpiredSessions.run();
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
function setSessionCookie(response, token, maxAge = sessionTtlMs / 1000, request) {
  const secure = process.env.COOKIE_SECURE === 'true' || (process.env.COOKIE_SECURE !== 'false' && (process.env.NODE_ENV === 'production' || request?.socket.encrypted));
  response.setHeader('set-cookie', `${sessionCookieName}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`);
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

function browserOptions(desktop) {
  const executablePath = process.env.BROWSER_EXECUTABLE || (existsSync(macEdge) ? macEdge : undefined);
  return {
    headless: process.env.HEADLESS === 'true',
    args: process.env.REMOTE_DESKTOP === 'true' ? [`--window-size=${remoteBrowserWidth},${remoteBrowserHeight}`] : ['--window-position=-32000,-32000', '--window-size=1280,900'],
    ...(executablePath ? { executablePath } : {}),
    ...(desktop ? { env: { ...process.env, ...desktop.env, TZ: businessTimezone } } : {}),
  };
}

function withBrowserOperation(task, options) { return browserOperations.run(task, options); }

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

function createSession(context, page, extra = {}) {
  const session = { context, page, authorization: undefined, capturedKsid: undefined, detectedShopId: undefined, ...extra };
  const captureRequest = async (request) => {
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
  };
  page.on('request', (request) => { captureRequest(request).catch(() => {}); });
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
  const verified = platformAuthStatus(platform.id)?.status === 'ok';
  const hasMerchantId = /^\d{6,}$/.test(String(platform.merchant_shop_id || ''));
  const ok = platform.type === 'meituan_waimai'
    ? ['wmPoiId', 'acctId', 'token'].every((name) => matches(name, /(^|\.)meituan\.com$/))
    : platform.type === 'jd_dada'
      ? ['thor', 'sdtoken', 'pin'].some((name) => matches(name, /(^|\.)(jddj|jd)\.com$/))
      : matches('ksid', /(^|\.)(ele\.me|taobao\.com)$/) || (verified && hasMerchantId && platformCookies.length > 0);
  return { ok, unknown: !ok && platform.type === 'taobao_flash' && hasMerchantId && platformCookies.length > 0, cookieCount: platformCookies.length };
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

async function removeBrowserProfile(directory) {
  if (!directory) return;
  const scoped = relative(resolve(tmpdir()), resolve(directory));
  if (!/^dianwutong-browser-[^\\/]+$/.test(scoped)) throw new Error('浏览器临时目录超出允许范围');
  await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}

async function availableDebugPort() {
  const reservation = createNetServer();
  await new Promise((done, reject) => { reservation.once('error', reject); reservation.listen(0, '127.0.0.1', done); });
  const debugPort = reservation.address().port;
  await new Promise((done) => reservation.close(done));
  return debugPort;
}

async function stopBrowserProcess(child) {
  if (!child || child.exitCode !== null) return;
  let ended;
  const finished = new Promise((done) => { ended = done; child.once('exit', done); });
  try { child.kill('SIGTERM'); } catch { /* 子进程可能已结束。 */ }
  await Promise.race([finished, new Promise((done) => setTimeout(done, 750))]);
  if (child.exitCode === null) {
    try { child.kill('SIGKILL'); } catch { /* 子进程可能已结束。 */ }
    await Promise.race([finished, new Promise((done) => setTimeout(done, 250))]);
  }
  child.removeListener('exit', ended);
}

async function connectMeituanBrowser(platformId, desktop) {
  const debugPort = await availableDebugPort();
  const profile = desktop?.profileDirectory || await mkdtemp(join(tmpdir(), 'dianwutong-browser-'));
  const executablePath = process.env.BROWSER_EXECUTABLE || (existsSync(macEdge) ? macEdge : chromium.executablePath());
  // 独立 Chromium 不带 Playwright 自动化标识，适合美团的真实交互登录。
  const child = spawn(executablePath, [
    `--remote-debugging-port=${debugPort}`, `--user-data-dir=${profile}`,
    '--remote-debugging-address=127.0.0.1', '--remote-allow-origins=*', '--disable-dev-shm-usage', '--renderer-process-limit=4',
    '--disable-blink-features=AutomationControlled', '--no-first-run', '--no-default-browser-check',
    '--lang=zh-CN', '--no-sandbox', '--disable-gpu', '--disable-gpu-sandbox',
    ...(process.env.REMOTE_DESKTOP === 'true' ? [] : ['--window-position=-32000,-32000']), `--window-size=${remoteBrowserWidth},${remoteBrowserHeight}`,
    ...(process.env.HEADLESS === 'true' ? ['--headless=new'] : []),
    meituanLoginUrl,
  ], { windowsHide: true, detached: false, stdio: 'ignore', env: { ...process.env, ...desktop?.env, TZ: businessTimezone } });
  let launchError;
  let exitDescription;
  let lastConnectionError;
  child.once('error', (error) => { launchError = error; });
  child.once('exit', (code, signal) => { exitDescription = signal ? `被 ${signal} 终止` : `退出码 ${code}`; });
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (launchError || exitDescription) break;
    await new Promise((resolve) => setTimeout(resolve, 500));
    try {
      const response = await fetch(`http://127.0.0.1:${debugPort}/json/version`, { signal: AbortSignal.timeout(2_000) });
      if (response.ok) {
        const connected = await chromium.connectOverCDP(`http://127.0.0.1:${debugPort}`, { timeout: 5_000 });
        if (connected.contexts().length) return { browser: connected, browserProcess: child, profileDirectory: desktop ? undefined : profile };
        await connected.close();
      }
    } catch (error) {
      // 浏览器正在启动，或 DevTools WebSocket 尚未就绪。
      lastConnectionError = error;
    }
  }
  await stopBrowserProcess(child);
  if (!desktop) await removeBrowserProfile(profile).catch(() => {});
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

async function sessionFor(platformId, desktopIdentity) {
  await closingPlatformSessions.get(platformId);
  const operationSignal = platformOperationSignals.get(platformId);
  operationSignal?.throwIfAborted();
  const current = sessions.get(platformId);
  if (current?.page && !current.page.isClosed()) return current;
  if (current) await closePlatformSession(platformId, { persist: false });
  const platform = platformById(platformId);
  let ownedBrowser, ownedProfile, ownedProcess;
  const desktop = remoteDesktops.enabled
    ? await remoteDesktops.acquire({ platformId, userId: platform.user_id, sessionId: desktopIdentity?.sessionId || `internal:${process.pid}` })
    : undefined;
  const checkCreation = () => {
    operationSignal?.throwIfAborted();
    if (desktop && remoteDesktops.get(platformId)?.id !== desktop.id) throw requestError('远程登录窗口已关闭，请重新打开', 409);
    if (desktopIdentity && !db.prepare('SELECT 1 FROM user_sessions WHERE token_hash=? AND user_id=? AND julianday(expires_at)>julianday(?)').get(desktopIdentity.sessionId, platform.user_id, new Date().toISOString())) throw requestError('请先登录', 401);
  };
  try {
  checkCreation();
  if (platform.type === 'meituan_waimai') {
    const { browser: externalBrowser, browserProcess, profileDirectory } = await connectMeituanBrowser(platformId, desktop);
    ownedBrowser = externalBrowser; ownedProfile = profileDirectory; ownedProcess = browserProcess;
    const context = externalBrowser.contexts()[0] || await externalBrowser.newContext({ locale: 'zh-CN', timezoneId: businessTimezone });
    const state = savedStorageState(platformId);
    if (state?.cookies?.length) await context.addCookies(state.cookies);
    const page = context.pages().find((candidate) => !candidate.url().startsWith('about:blank')) || await context.newPage();
    const identityCdp = await applyMeituanDesktopIdentity(context, page);
    checkCreation();
    const session = createSession(context, page, { platformId, userId: platform.user_id, ownerSessionId: desktopIdentity?.sessionId, browser: externalBrowser, browserProcess, profileDirectory, external: true, identityCdp, desktop, operationSignal });
    externalBrowser.on('disconnected', () => { if (sessions.get(platformId) === session) closePlatformSession(platformId, { persist: false }).catch(() => {}); });
    sessions.set(platformId, session);
    return session;
  }
  const state = savedStorageState(platformId);
  ownedBrowser = await chromium.launch(browserOptions(desktop));
  const context = await ownedBrowser.newContext({ locale: 'zh-CN', timezoneId: businessTimezone, viewport: { width: remoteBrowserWidth, height: remoteBrowserHeight }, ...(state ? { storageState: state } : {}) });
  const page = await context.newPage();
  checkCreation();
  const session = createSession(context, page, { platformId, userId: platform.user_id, ownerSessionId: desktopIdentity?.sessionId, browser: ownedBrowser, desktop, operationSignal });
  ownedBrowser.on('disconnected', () => { if (sessions.get(platformId) === session) closePlatformSession(platformId, { persist: false }).catch(() => {}); });
  sessions.set(platformId, session);
  return session;
  } catch (error) {
    await ownedBrowser?.close().catch(() => {});
    await stopBrowserProcess(ownedProcess);
    await removeBrowserProfile(ownedProfile).catch(() => {});
    await remoteDesktops.release(platformId);
    throw error;
  }
}

function closePlatformSession(platformId, options) {
  if (closingPlatformSessions.has(platformId)) return closingPlatformSessions.get(platformId);
  const pending = disposePlatformSession(platformId, options).finally(() => { if (closingPlatformSessions.get(platformId) === pending) closingPlatformSessions.delete(platformId); });
  closingPlatformSessions.set(platformId, pending);
  return pending;
}

async function disposePlatformSession(platformId, { persist = true } = {}) {
  const session = sessions.get(platformId);
  if (!session) { await remoteDesktops.release(platformId); return; }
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
    await stopBrowserProcess(session.browserProcess);
  } else {
    await session.context.close().catch(() => {});
    await session.browser?.close().catch(() => {});
  }
  await removeBrowserProfile(session.profileDirectory).catch(() => {});
  await remoteDesktops.release(platformId);
}

async function withTransientPlatformSession(platformId, task, { signal } = {}) {
  signal?.throwIfAborted();
  if (sessions.get(platformId)?.mode === 'login') throw new Error('该平台正在等待登录，请完成登录或关闭登录窗口后再同步');
  platformOperationSignals.set(platformId, signal);
  const timeout = setTimeout(() => { closePlatformSession(platformId).catch(() => {}); }, Number(process.env.BROWSER_OPERATION_TIMEOUT_MS || 5 * 60_000));
  timeout.unref?.();
  try {
    return await task();
  } finally {
    clearTimeout(timeout);
    if (platformOperationSignals.get(platformId) === signal) platformOperationSignals.delete(platformId);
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
  const conflict = db.prepare(`SELECT platforms.id, platforms.name, shops.name AS shop_name, shops.user_id
    FROM platforms JOIN shops ON shops.id = platforms.shop_id
    WHERE platforms.type = ? AND platforms.merchant_shop_id = ? AND platforms.id <> ? AND platforms.enabled = 1`).get(platform.type, normalized, platform.id);
  if (conflict) {
    const error = new Error(conflict.user_id === platform.user_id
      ? `该平台店铺已存在：${conflict.shop_name} · ${conflict.name}（平台实例 ${conflict.id}）。请关闭重复的平台配置，或使用不同的账号后再登录。`
      : '该平台店铺已被绑定，请使用其他平台店铺账号');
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

function loginIdentity(request, user = requireUser(request)) {
  return { userId: user.id, sessionId: sessionHash(requestCookieValue(request, sessionCookieName)) };
}

function assertLoginOwner(platformId, identity) {
  const session = sessions.get(platformId);
  if (!session || session.userId !== identity.userId || session.ownerSessionId !== identity.sessionId) throw Object.assign(new Error('登录窗口不存在或已关闭'), { status: 404 });
  return session;
}

async function closeLoginOwner(identity) {
  const ids = [...sessions].filter(([, session]) => session.userId === identity.userId && session.ownerSessionId === identity.sessionId).map(([id]) => id);
  await Promise.all(ids.map((id) => closePlatformSession(id)));
  await remoteDesktops.releaseUser(identity.userId, identity.sessionId);
}

async function openLogin(platformId, identity) {
  return withBrowserOperation(() => withPlatformLock(platformId, async () => {
    const platform = platformById(platformId);
    const current = sessions.get(platformId);
    if (current?.mode === 'login' && current.ownerSessionId !== identity.sessionId) throw Object.assign(new Error('该平台已在另一登录会话中打开，请先关闭原窗口'), { status: 409 });
    if (current && current.mode !== 'login') await closePlatformSession(platformId);
    const session = await sessionFor(platformId, identity);
    session.ownerSessionId = identity.sessionId;
    renewLoginLease(platformId, session);
    const target = platform.type === 'meituan_waimai' ? meituanLoginUrl : platform.type === 'jd_dada' ? jdHomeUrl : loginUrl;
    // 每个平台使用独立桌面，窗口操作只影响本次登录租约。
    await session.page.bringToFront();
    try {
      await session.page.goto(target, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    } catch (error) {
      await closePlatformSession(platformId);
      throw error;
    }
    await session.page.bringToFront();
    const owner = db.prepare('SELECT 1 FROM user_sessions WHERE token_hash = ? AND julianday(expires_at) > julianday(?)').get(identity.sessionId, new Date().toISOString());
    if (!owner) { await closePlatformSession(platformId); throw Object.assign(new Error('请先登录'), { status: 401 }); }
    if (process.env.REMOTE_DESKTOP !== 'true') await hideBrowserWindow(session.page);
    return { remoteDesktopUrl: session.desktop?.desktopUrl || '' };
  }), { priority: 5 });
}

async function remoteLoginState(platformId, identity) {
  const platform = platformById(platformId);
  const session = sessions.get(platformId);
  if (!session?.page || session.page.isClosed()) throw new Error('登录窗口尚未打开');
  if (identity) {
    assertLoginOwner(platformId, identity);
    renewLoginLease(platformId, session);
    if (remoteDesktops.enabled && !remoteDesktops.renew(platformId, identity)) throw Object.assign(new Error('远程登录窗口已过期，请重新打开'), { status: 404 });
  }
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
  const response = await fetchWithTimeout(queryUrl, {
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

function reviewBoolean(value) {
  if (typeof value === 'boolean') return value;
  if (value === 1 || value === '1') return true;
  if (value === 0 || value === '0') return false;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'true') return true;
    if (normalized === 'false') return false;
  }
  return undefined;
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
  const value = reviewBoolean(nestedValue(payload, ['hasNext', 'hasMore', 'hasNextPage']));
  if (value !== undefined) return value;
  return itemCount >= pageSize;
}

function taobaoReviewEmpty(payload) {
  if (!payload || typeof payload !== 'object') return false;
  if (Array.isArray(payload)) return payload.length === 0;
  const collectionNames = /^(?:data|result|list|items|records|rates|ratings|comments|rateResults?|rateResultList|rateList|shopRatings|resultList)$/i;
  function visit(value, depth = 0) {
    if (!value || typeof value !== 'object' || depth > 8) return false;
    for (const [key, item] of Object.entries(value)) {
      if (collectionNames.test(key) && Array.isArray(item)) return item.length === 0;
      if (!Array.isArray(item) && visit(item, depth + 1)) return true;
    }
    return false;
  }
  if (visit(payload)) return true;
  const total = nestedValue(payload, ['totalCount', 'total', 'totalNum']);
  return total !== null && total !== undefined && total !== '' && Number(total) === 0;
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
  if (reviewBoolean(item.appealed ?? order?.appealed) === true || /审核中|处理中|申诉中|补充材料/.test(statusText)) {
    return { status: 'platform_pending', reason: statusText || '平台申诉处理中' };
  }
  if (reviewBoolean(item.canAppeal ?? order?.canAppeal) === true) return { status: 'eligible', reason: '平台当前允许申诉' };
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
    replied: reviewBoolean(item.replied ?? order.replied) ?? false,
    replyContent: reviewString(item.replyContent ?? order.replyContent) || null,
    canAppeal: reviewBoolean(item.canAppeal ?? order.canAppeal),
    appealed: reviewBoolean(item.appealed ?? order.appealed),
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
      let body;
      try { body = await response.json(); }
      catch { return { status: response.status, parseError: true }; }
      return { status: response.status, body };
    } catch (error) { return { error: error instanceof Error ? error.message : String(error) }; }
    finally { clearTimeout(timeout); }
  }, { url: taobaoRatingQueryUrl, requestPayload: payload });
  if (result.error) throw new Error(`淘宝闪购评价请求失败：${result.error}（页面：${page.url()}）`);
  if (result.parseError) throw new Error('淘宝闪购评价接口返回了无法解析的响应，请确认登录状态后重试');
  if (result.status < 200 || result.status >= 300 || result.body?.success === false || (result.body?.code !== undefined && Number(result.body.code) !== 0)) {
    throw new Error(result.body?.resultMsg || result.body?.resultMessage || result.body?.message || `淘宝闪购评价接口请求失败（HTTP ${result.status}）`);
  }
  if (Array.isArray(result.body?.ret) && !result.body.ret.some((item) => String(item).startsWith('SUCCESS'))) {
    throw new Error(result.body.ret.map(String).join('；') || '淘宝闪购评价服务调用失败');
  }
  let body = result.body;
  if (body?.data?.url) {
    const dataUrl = new URL(body.data.url);
    if (dataUrl.protocol !== 'https:' || dataUrl.username || dataUrl.password || !/(^|\.)ele\.me$|(^|\.)aliyuncs\.com$|(^|\.)taobao\.com$/.test(dataUrl.hostname)) throw new Error('淘宝闪购评价数据地址异常');
    const controller = new AbortController(); const timeout = setTimeout(() => controller.abort(), 15_000);
    try {
      const dataResponse = await fetch(dataUrl, { headers: { accept: 'application/json, text/plain, */*' }, signal: controller.signal });
      if (!dataResponse.ok) throw new Error(`淘宝闪购评价数据读取失败（HTTP ${dataResponse.status}）`);
      try { body = await dataResponse.json(); }
      catch { throw new Error('淘宝闪购评价临时数据不是有效 JSON，请稍后重试'); }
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
    const pageSize = 20; const lowRatings = new Map();
    let fetched = 0; let created = 0; let hasMore = true; let currentPage = 1; let completedPages = 0; let failure;
    while (hasMore && currentPage <= pages) {
      try {
        const body = await taobaoReviewPage(session.page, {
          service: 'ShopRatingService', method: 'getRateResult', params: { rateQuery: {
            shopIds: [String(platform.merchant_shop_id)], startTime: `${start}T00:00:00`, endTime: `${end}T23:59:59`,
            rateType: 'ALL', rateSourceType: 'ELEME', rateContentType: 'ALL', currentPage,
            offset: (currentPage - 1) * pageSize, limit: pageSize,
          } },
        });
        const records = taobaoReviewItems(body);
        if (!records.length && !taobaoReviewEmpty(body)) throw new Error('淘宝闪购评价响应结构无法识别，已停止同步，请稍后重试');
        const nextPage = taobaoReviewHasMore(body, records.length, pageSize);
        if (!records.length && nextPage) throw new Error('淘宝闪购评价分页状态异常：空页仍标记有后续记录，请重试');
        const pageRatings = records.map((record) => normalizeTaobaoReview(record, platform)).filter((record) => record && record.rating < 5);
        // 按成功页保存；后续网络失败不会丢失已经抓取的评价，也不会覆盖本地申诉状态。
        created += saveTaobaoReviews(platform, pageRatings);
        pageRatings.forEach((record) => lowRatings.set(record.platformReviewId, record));
        fetched += records.length;
        completedPages += 1;
        hasMore = nextPage;
        currentPage += 1;
      } catch (error) {
        if (!completedPages) throw error;
        failure = { failurePage: currentPage, error: readableError(error) };
        break;
      }
    }
    try { await saveStorageState(platform.id, session.context); }
    catch (error) {
      failure ||= { error: `评价已保存，但登录会话保存失败：${readableError(error)}` };
    }
    const statusCounts = [...lowRatings.values()].reduce((counts, item) => ({ ...counts, [item.platformStatus]: (counts[item.platformStatus] || 0) + 1 }), {});
    const reachedPageLimit = !failure && hasMore && completedPages >= pages;
    if (failure && isAuthenticationError(failure.error)) savePlatformAuthStatus(platform.id, 'expired', { message: failure.error, source: 'review-sync' });
    else if (!failure) savePlatformAuthStatus(platform.id, 'ok', { cookieCount: storedAuthorizationSummary(platform).cookieCount, source: 'review-sync' });
    return { platformId: platform.id, fetched, matched: lowRatings.size, created, updated: lowRatings.size - created,
      pages: completedPages, reachedPageLimit, incomplete: Boolean(failure || reachedPageLimit), statusCounts, ...failure };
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
  return Number.isFinite(scalar) ? { key: 'value', path: `${code}.value`, value: scalar } : undefined;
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
  const recordCount = order?.value === undefined ? undefined : Number(order.value);
  if (!candidate) throw new Error('京东秒送最新版首页经营概览数据不完整');
  // 当前口径：京东当天财务待结算与首页今日预计收入一致；不再依赖已下线/不稳定的今日实时订单接口。
  const pending = candidate.value;
  return {
    businessDate: date, settleAmount: pending.toFixed(2), orderTransAmount: candidate.value.toFixed(2), otherTransAmount: '0.00',
    recordCount, expectedIncome: candidate.value.toFixed(2), actualIncome: undefined, pendingIncome: pending.toFixed(2),
    averageOrderValue: recordCount ? candidate.value / recordCount : undefined,
    list: [],
    pendingIncomeEstimated: true,
    payload: { metricSource: 'jd-home-overview', pendingIncomeEstimated: true, overview },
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
    const response = await fetchWithTimeout(jdDailyQueryUrl, {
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
  const recordCount = order?.value === undefined ? undefined : Number(order.value);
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
    const response = await fetchWithTimeout(signedUrl, { headers: { cookie, referer: frame.url(), origin: meituanFinanceOrigin, 'user-agent': 'Mozilla/5.0' } });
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
        signal: AbortSignal.timeout(20_000),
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

const performanceStore = createPerformanceStore(db);
const dashboardQueries = createDashboardQueries(db);
const performanceQueries = new Map();
function savePerformance(platformId, performance) { return performanceStore.save(platformId, performance); }

function readableError(error) {
  const message = String(error?.message || error || '请求失败').split('\nCall log:')[0].trim();
  if (/Navigation to .+ is interrupted by another navigation/i.test(message)) return '页面跳转被其他操作打断，请稍后重试';
  if (/net::ERR_ABORTED/i.test(message)) return '页面加载被中断，请稍后重试';
  if (/Target page, context or browser has been closed/i.test(message)) return '浏览器会话已关闭，请重新登录后再试';
  if (error?.name === 'TimeoutError' || error?.name === 'AbortError') return '请求已超时或取消，请稍后重试';
  return message;
}

async function queryAndSave(platformId, date, { trigger = 'manual', signal } = {}) {
  signal?.throwIfAborted();
  const queryDate = businessDate(date, beijingToday());
  const key = `${platformId}:${queryDate}`;
  if (!signal && performanceQueries.has(key)) return performanceQueries.get(key);
  const task = withBrowserOperation(() => withPlatformLock(platformId, () => withTransientPlatformSession(platformId, async () => {
    const platform = platformById(platformId);
    const startedAt = Date.now();
    try {
      signal?.throwIfAborted();
      const performance = await adapters[platform.type].query(platform, queryDate);
      signal?.throwIfAborted();
      if (performance?.businessDate !== queryDate) throw requestError('平台返回的业绩日期与查询日期不一致');
      const stored = savePerformance(platformId, performance);
      savePlatformAuthStatus(platformId, 'ok', { cookieCount: storedAuthorizationSummary(platform).cookieCount, source: 'sync' });
      recordSyncAttempt(platform, trigger, queryDate, startedAt);
      return { ...performance, expectedIncome: stored.expected_income ?? undefined, actualIncome: stored.actual_income ?? undefined,
        pendingIncome: stored.pending_income ?? undefined, recordCount: stored.order_count_available ? stored.record_count : undefined,
        averageOrderValue: stored.average_order_value ?? undefined };
    } catch (error) {
      const message = readableError(error);
      if (isAuthenticationError(message)) savePlatformAuthStatus(platformId, 'expired', { message, source: 'sync' });
      recordSyncAttempt(platform, trigger, queryDate, startedAt, error);
      throw error;
    }
  }, { signal })), { signal });
  if (signal) return task;
  const pending = task.finally(() => { if (performanceQueries.get(key) === pending) performanceQueries.delete(key); });
  performanceQueries.set(key, pending);
  return pending;
}

async function queryAndSaveRange(platformId, startDate, endDate, { trigger = 'history-manual' } = {}) {
  return withBrowserOperation(() => withPlatformLock(platformId, () => withTransientPlatformSession(platformId, async () => {
    const dates = dateSequence(startDate, endDate);
    const platform = platformById(platformId);
    const startedAt = Date.now();
    try {
      const performances = await adapters[platform.type].queryRange(platform, startDate, endDate);
      if (!Array.isArray(performances) || performances.some((item) => !dates.includes(item?.businessDate))) throw requestError('平台返回的历史业绩日期超出查询范围');
      const transaction = db.transaction((items) => items.forEach((item) => savePerformance(platformId, item)));
      transaction(performances);
      savePlatformAuthStatus(platformId, 'ok', { cookieCount: storedAuthorizationSummary(platform).cookieCount, source: 'history-sync' });
      recordSyncAttempt(platform, trigger, `${startDate}~${endDate}`, startedAt);
      const savedDates = new Set(performances.map((item) => item.businessDate));
      return { startDate, endDate, savedCount: savedDates.size, skippedCount: dates.length - savedDates.size,
        skippedDates: dates.filter((date) => !savedDates.has(date)) };
    } catch (error) {
      const message = readableError(error);
      if (isAuthenticationError(message)) savePlatformAuthStatus(platformId, 'expired', { message, source: 'history-sync' });
      recordSyncAttempt(platform, trigger, `${startDate}~${endDate}`, startedAt, error);
      throw error;
    }
  })));
}

function storedPerformance(platformId, date) {
  return performanceStore.get(platformId, date);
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

function performanceView(record) {
  return { ...record, pending_income_estimated: record.metric_source === 'jd-home-overview' };
}

function dashboard(userId, date) {
  const queryDate = businessDate(date, beijingToday());
  const shops = dashboardQueries.shops.all(userId);
  const platforms = dashboardQueries.platforms.all(userId);
  const performances = dashboardQueries.performances.all(queryDate, userId);
  const recentJobs = dashboardQueries.recentJobs.all(userId);
  const lastJob = recentJobs[0];
  const statusByPlatform = new Map(dashboardQueries.statuses.all(userId).map((status) => [status.platform_id, status]));
  const platformsByShop = new Map();
  for (const platform of platforms) {
    if (!platformsByShop.has(platform.shop_id)) platformsByShop.set(platform.shop_id, []);
    platformsByShop.get(platform.shop_id).push(platform);
  }
  const recordByPlatform = new Map(performances.map((record) => [record.platform_id, record]));
  return {
    date: queryDate,
    shops: shops.map((shop) => {
      const items = (platformsByShop.get(shop.id) || []).map((platform) => {
        const record = recordByPlatform.get(platform.id);
        const session = sessions.get(platform.id);
        const savedAuthorization = storedAuthorizationSummary(platform);
        const persistedStatus = statusByPlatform.get(platform.id);
        const genuineFailure = persistedStatus?.status === 'expired' && persistedStatus.source !== 'saved-session-check';
        const authorizationStatus = session?.loginStatus || (genuineFailure ? 'expired' : savedAuthorization.unknown ? 'checking'
          : !savedAuthorization.ok ? 'expired' : persistedStatus?.status === 'ok' ? 'ok' : 'saved');
        return {
          ...platform, platformName: platformTypes[platform.type]?.name || platform.type,
          authorized: authorizationStatus === 'ok' || authorizationStatus === 'saved' || Boolean(session?.authorization),
          authorizationStatus, authorizationMessage: persistedStatus?.message,
          authorizationCheckedAt: persistedStatus?.checked_at,
          cookieCount: session?.authorization?.cookieCount || persistedStatus?.cookie_count || savedAuthorization.cookieCount,
          detectedShopId: session?.detectedShopId || (String(platform.merchant_shop_id).startsWith('pending-') ? undefined : platform.merchant_shop_id),
          performance: record && performanceView(record),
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

function dingTalkConfig(userId) {
  const settings = userId ? userSettings(userId) : undefined;
  // 环境变量必须作为同一台机器人的完整配置使用，避免拿页面中另一台机器人的密钥签名。
  if (process.env.DINGTALK_WEBHOOK_TOKEN) return { token: process.env.DINGTALK_WEBHOOK_TOKEN, secret: process.env.DINGTALK_WEBHOOK_SECRET || undefined };
  const token = decryptOrUndefined(settings?.dingtalk_token);
  const secret = decryptOrUndefined(settings?.dingtalk_secret);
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
    `${prefix}财务待结算${rows.some((row) => row.pendingIncomeEstimated) ? '（含预计值）' : ''}：${metricSummary(rows, 'pendingIncome', (value) => `¥${money(value)}`)}`,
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
      `- **财务待结算${row.pendingIncomeEstimated ? '（预计）' : ''}**：${numeric(row.pendingIncome) === undefined ? '暂未提供' : `¥${money(row.pendingIncome)}`}`,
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

async function pushDingTalk(userId, title, rows, failures = [], { signal } = {}) {
  signal?.throwIfAborted();
  const { token, secret } = dingTalkConfig(userId);
  if (!token) throw new Error('请先配置钉钉 Webhook Token');
  const content = formatDingTalkContent(title, rows, failures);
  const response = await fetchWithTimeout(dingTalkWebhookUrl(token, secret), {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ msgtype: 'markdown', markdown: { title: `店务通业绩日报 · ${title}`, text: content } }),
    signal,
  }, 15_000);
  const result = await response.json();
  if (!response.ok || result.errcode !== 0) throw new Error(result.errmsg || '钉钉推送失败');
}

async function pushDingTalkByShop(userId, title, rows, failures = [], { signal } = {}) {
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
    signal?.throwIfAborted();
    try {
      await pushDingTalk(userId, `${shopName} · ${title}`, group.rows, group.failures, { signal });
    } catch (error) {
      signal?.throwIfAborted();
      errors.push(`${shopName}：${readableError(error)}`);
    }
  }
  if (errors.length) throw new Error(`部分门店推送失败：${errors.join('；')}`);
}

async function performanceForPush(platform, date, { refresh = true, trigger = 'manual' } = {}) {
  date = businessDate(date, beijingToday());
  if (refresh) return queryAndSave(platform.id, date, { trigger });
  const record = storedPerformance(platform.id, date);
  if (!record) throw new Error(`${date} 尚无已同步业绩，请先同步或勾选“先刷新数据再推送”`);
  return record;
}

async function collectManualPush(platforms, date, refresh) {
  const rows = [];
  const failures = [];
  for (const platform of platforms) {
    try { rows.push(performancePushRow(platform, await performanceForPush(platform, date, { refresh }))); }
    catch (error) { failures.push({ name: `${platform.shop_name} · ${platform.name}`, shopName: platform.shop_name, error: readableError(error) }); }
  }
  if (!rows.length) throw requestError(failures.length ? `所选平台均未取得业绩：${failures.map((item) => item.error).join('；')}` : '未找到可推送的平台店铺');
  return { rows, failures };
}

function pushResponse(response, result) {
  if (!result.failures.length) return response.writeHead(204).end();
  return json(response, { status: 'partial', successCount: result.rows.length, failureCount: result.failures.length, failures: result.failures });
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
    pendingIncomeEstimated: Boolean(record.pending_income_estimated || record.pendingIncomeEstimated || record.metric_source === 'jd-home-overview' || record.payload?.metricSource === 'jd-home-overview'),
    averageOrderValue: storedAverage ?? (recordCount && numeric(expectedIncome) !== undefined ? Number((number(expectedIncome) / Number(recordCount)).toFixed(2)) : undefined),
    orderTransAmount: record.order_trans_amount ?? record.orderTransAmount,
  };
}

async function checkPlatformAuthorization(platformId) {
  const platform = platformById(platformId);
  const stored = storedAuthorizationSummary(platform);
  const previous = platformAuthStatus(platformId);
  // 看板轮询只检查本地保存会话的完整性；真实可用性由同步前的请求验证，避免频繁打开商家浏览器。
  const genuineFailure = previous?.status === 'expired' && previous.source !== 'saved-session-check';
  const status = genuineFailure ? 'expired' : stored.unknown ? 'checking' : !stored.ok ? 'expired' : previous?.status === 'ok' ? 'ok' : 'saved';
  const error = status === 'expired' ? (previous?.message || '未找到可用的已保存登录会话，请重新登录') : undefined;
  if (!genuineFailure) savePlatformAuthStatus(platformId, status, { message: error, cookieCount: stored.cookieCount, source: 'saved-session-check' });
  return { ok: status === 'ok' || status === 'saved', status, platform, cookieCount: stored.cookieCount, error,
    checkedAt: genuineFailure ? previous.checked_at : new Date().toISOString() };
}

function userPlatforms(userId) {
  return db.prepare(`SELECT platforms.*, shops.name AS shop_name FROM platforms
    JOIN shops ON shops.id = platforms.shop_id WHERE shops.user_id = ? AND platforms.enabled = 1 ORDER BY shops.id, platforms.id`).all(userId);
}

async function collectUserPerformances(userId, date, { forceQuery = false, trigger = 'scheduled', signal } = {}) {
  const rows = [];
  const failures = [];
  for (const platform of userPlatforms(userId)) {
    signal?.throwIfAborted();
    const label = `${platform.shop_name} · ${platform.name}`;
    try {
      const record = forceQuery ? await queryAndSave(platform.id, date, { trigger, signal }) : await performanceForPush(platform, date, { trigger, signal });
      signal?.throwIfAborted();
      rows.push(performancePushRow(platform, record));
    } catch (error) {
      signal?.throwIfAborted();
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
  const parts = new Intl.DateTimeFormat('en', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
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

async function executeScheduledJob(user, jobType, businessDate, jobId, { signal } = {}) {
  const closing = [];
  const cancelBrowserWork = () => { for (const [id, session] of sessions) if (session.userId === user.id && session.operationSignal === signal && session.mode !== 'login') closing.push(closePlatformSession(id).catch(() => {})); };
  signal?.throwIfAborted();
  signal?.addEventListener('abort', cancelBrowserWork, { once: true });
  try {
    const result = await collectUserPerformances(user.id, businessDate, { forceQuery: true, trigger: jobType, signal });
    signal?.throwIfAborted();
    if (jobType.startsWith('daily_push')) await pushDingTalkByShop(user.id, businessDate, result.rows, result.failures, { signal });
    return result;
  } finally { signal?.removeEventListener('abort', cancelBrowserWork); await Promise.all(closing); }
}

const scheduler = createTaskScheduler({ db, execute: executeScheduledJob, getUserSettings: userSettings, clock: beijingClock, formatError: readableError });

async function runScheduledJob(user, jobType, businessDate) {
  return scheduler.enqueue(user, jobType, businessDate);
}

async function retryScheduledJob(user, jobId) {
  return scheduler.retry(user, jobId);
}

async function runScheduler() {
  if (process.env.SCHEDULER_ENABLED === 'false' || shuttingDown) return;
  try {
    scheduler.scan();
  } catch (error) {
    console.error(`定时任务扫描失败：${error.message || error}`);
  }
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
  return readJsonBody(request);
}
function idFrom(pathname, pattern) { return Number(pathname.match(pattern)?.[1]); }
function json(response, payload, status = 200) {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store, no-cache, must-revalidate, max-age=0' });
  response.end(JSON.stringify(payload));
}

function vncTarget(request, url) {
  const user = requireUser(request);
  if (!isTrustedOrigin(request)) throw Object.assign(new Error('请求来源不受信任'), { status: 403 });
  return remoteDesktops.resolve(url.pathname, loginIdentity(request, user));
}

function vncHeaders(request, endpoint) {
  const { cookie, authorization, ...headers } = request.headers;
  return { ...headers, host: `127.0.0.1:${endpoint.port}` };
}

function proxyVncHttp(request, response, url) {
  const endpoint = vncTarget(request, url);
  const target = httpRequest({
    host: endpoint.host, port: endpoint.port,
    method: request.method,
    path: `${endpoint.path}${url.search}`,
    headers: vncHeaders(request, endpoint),
  }, (targetResponse) => {
    response.writeHead(targetResponse.statusCode || 502, { ...targetResponse.headers, 'cache-control': 'no-store' });
    targetResponse.pipe(response);
  });
  target.setTimeout(15_000, () => target.destroy(new Error('远程桌面连接超时')));
  response.once('close', () => target.destroy());
  target.on('error', (error) => {
    if (!response.headersSent) response.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
    response.end(`VNC 代理不可用：${error.message}`);
  });
  request.pipe(target);
}

function proxyVncWebSocket(request, socket, head, url) {
  const crlf = String.fromCharCode(13, 10);
  let endpoint;
  try { endpoint = vncTarget(request, url); }
  catch (error) {
    socket.write([`HTTP/1.1 ${error.status || 404} Rejected`, 'Content-Length: 0', 'Connection: close', '', ''].join(crlf));
    socket.end();
    return;
  }
  const target = httpRequest({
    host: endpoint.host, port: endpoint.port,
    method: 'GET',
    path: `${endpoint.path}${url.search}`,
    headers: vncHeaders(request, endpoint),
  });
  if (!remoteDesktops.track(endpoint.lease.platformId, socket, endpoint.lease.id)) { target.destroy(); return; }
  socket.once('close', () => target.destroy());
  socket.on('error', () => target.destroy());
  target.setTimeout(15_000, () => target.destroy());
  target.on('upgrade', (targetResponse, targetSocket, targetHead) => {
    target.setTimeout(0);
    if (!remoteDesktops.track(endpoint.lease.platformId, targetSocket, endpoint.lease.id)) { socket.destroy(); return; }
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
    socket.once('close', () => targetSocket.destroy());
    targetSocket.once('close', () => socket.destroy());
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
    if (pathname.startsWith('/api/') && !['GET', 'HEAD', 'OPTIONS'].includes(request.method) && !isTrustedOrigin(request)) throw requestError('请求来源不受信任', 403);
    if (pathname === '/vnc' || pathname.startsWith('/vnc/')) return proxyVncHttp(request, response, url);
    if (request.method === 'GET' && pathname === '/api/auth/status') {
      const user = currentUser(request);
      return json(response, { authenticated: Boolean(user), user: user && { id: user.id, username: user.username } });
    }
    if (request.method === 'POST' && pathname === '/api/auth/login') {
      const { username, password } = await bodyOf(request);
      const name = inputName(username, '用户名', 128);
      if (typeof password !== 'string' || !password.length || password.length > 1024) throw requestError('请输入有效的密码');
      const address = request.socket.remoteAddress || 'unknown';
      const release = loginGuard.enter(address);
      try {
        const user = db.prepare('SELECT * FROM users WHERE username = ? AND enabled = 1').get(name);
        const matched = await passwordMatches(password, user?.password_hash || missingUserPasswordHash);
        if (!user || !matched) throw requestError('用户名或密码错误', 401);
        loginGuard.clear(address);
        setSessionCookie(response, issueSession(user.id), undefined, request);
        return json(response, { authenticated: true, user: { id: user.id, username: user.username } });
      } finally { release(); }
    }
    if (request.method === 'POST' && pathname === '/api/auth/logout') {
      const owner = currentUser(request);
      const token = requestCookieValue(request, sessionCookieName);
      const identity = token && { userId: owner?.id, sessionId: sessionHash(token) };
      expireSession(request);
      if (owner && identity) await closeLoginOwner(identity);
      else if (identity) await Promise.all([...sessions].filter(([, session]) => session.ownerSessionId === identity.sessionId).map(([id]) => closePlatformSession(id)));
      setSessionCookie(response, '', 0, request); return response.writeHead(204).end();
    }
    if (request.method === 'GET' && pathname === '/api/version') {
      return json(response, { version: appVersion, releases: versionHistory.releases || [] });
    }
    const user = pathname.startsWith('/api/') ? requireUser(request) : undefined;
    if (request.method === 'GET' && pathname === '/api/dashboard') {
      return json(response, { ...dashboard(user.id, url.searchParams.get('date')), platformTypes, remoteDesktopUrl: '' });
    }
    if (request.method === 'POST' && pathname === '/api/shops') {
      const { name } = await bodyOf(request);
      const result = db.prepare('INSERT INTO shops (name, user_id) VALUES (?, ?)').run(inputName(name, '店铺名称'), user.id); return json(response, { id: result.lastInsertRowid }, 201);
    }
    const shopId = idFrom(pathname, /^\/api\/shops\/(\d+)$/);
    if (request.method === 'DELETE' && shopId) {
      if (!db.prepare('SELECT 1 FROM shops WHERE id = ? AND user_id = ?').get(shopId, user.id)) throw requestError('门店不存在', 404);
      const items = db.prepare('SELECT id FROM platforms WHERE shop_id = ?').all(shopId);
      for (const item of items) await withPlatformLock(item.id, () => closePlatformSession(item.id, { persist: false }));
      const result = db.prepare('DELETE FROM shops WHERE id = ? AND user_id = ?').run(shopId, user.id);
      if (!result.changes) { const error = new Error('门店不存在'); error.status = 404; throw error; }
      return response.writeHead(204).end();
    }
    const platformsShopId = idFrom(pathname, /^\/api\/shops\/(\d+)\/platforms$/);
    if (request.method === 'POST' && platformsShopId) {
      const { type, name } = await bodyOf(request);
      if (typeof type !== 'string' || !Object.hasOwn(platformTypes, type)) throw requestError('暂不支持此平台');
      const platformName = inputName(name, '平台名称');
      if (!db.prepare('SELECT 1 FROM shops WHERE id = ? AND user_id = ?').get(platformsShopId, user.id)) { const error = new Error('门店不存在'); error.status = 404; throw error; }
      const result = db.prepare('INSERT INTO platforms (shop_id, type, name, merchant_shop_id) VALUES (?, ?, ?, ?)').run(platformsShopId, type, platformName, `pending-${randomBytes(6).toString('hex')}`);
      return json(response, { id: result.lastInsertRowid }, 201);
    }
    const platformId = idFrom(pathname, /^\/api\/platforms\/(\d+)$/);
    if (request.method === 'PATCH' && platformId) {
      const { name } = await bodyOf(request);
      const platformName = inputName(name, '平台名称');
      platformById(platformId, user.id);
      db.prepare('UPDATE platforms SET name = ? WHERE id = ?').run(platformName, platformId);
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
    if (request.method === 'POST' && loginId) { platformById(loginId, user.id); return json(response, await openLogin(loginId, loginIdentity(request, user))); }
    if (request.method === 'DELETE' && loginId) { platformById(loginId, user.id); if (sessions.has(loginId)) assertLoginOwner(loginId, loginIdentity(request, user)); await withPlatformLock(loginId, () => closePlatformSession(loginId)); return response.writeHead(204).end(); }
    const loginStateId = idFrom(pathname, /^\/api\/platforms\/(\d+)\/login\/state$/);
    if (request.method === 'GET' && loginStateId) { platformById(loginStateId, user.id); return json(response, await remoteLoginState(loginStateId, loginIdentity(request, user))); }
    const loginActionId = idFrom(pathname, /^\/api\/platforms\/(\d+)\/login\/action$/);
    if (request.method === 'POST' && loginActionId) { platformById(loginActionId, user.id); assertLoginOwner(loginActionId, loginIdentity(request, user)); if (remoteDesktops.enabled) remoteDesktops.renew(loginActionId, loginIdentity(request, user)); return json(response, await remoteLoginAction(loginActionId, await bodyOf(request))); }
    const authId = idFrom(pathname, /^\/api\/platforms\/(\d+)\/authorization$/);
    if (request.method === 'POST' && authId) {
      platformById(authId, user.id);
      assertLoginOwner(authId, loginIdentity(request, user));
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
    if (request.method === 'POST' && queryId) { platformById(queryId, user.id); const { date } = await bodyOf(request); return json(response, await queryAndSave(queryId, businessDate(date, beijingToday()))); }
    const queryRangeId = idFrom(pathname, /^\/api\/platforms\/(\d+)\/query-range$/);
    if (request.method === 'POST' && queryRangeId) {
      platformById(queryRangeId, user.id);
      const { startDate, endDate } = await bodyOf(request);
      if (!startDate || !endDate) throw new Error('请选择历史开始日期和结束日期');
      dateSequence(businessDate(startDate), businessDate(endDate));
      return json(response, await queryAndSaveRange(queryRangeId, startDate, endDate));
    }
    const historyId = idFrom(pathname, /^\/api\/platforms\/(\d+)\/performances$/);
    if (request.method === 'GET' && historyId) {
      platformById(historyId, user.id);
      const history = performanceHistory(db, historyId, url.searchParams);
      return json(response, Array.isArray(history) ? history.map(performanceView) : { ...history, records: history.records.map(performanceView) });
    }
    const reviewSyncId = idFrom(pathname, /^\/api\/platforms\/(\d+)\/reviews\/sync$/);
    if (request.method === 'POST' && reviewSyncId) {
      platformById(reviewSyncId, user.id);
      const { startDate, endDate, maxPages } = await bodyOf(request);
      if (startDate !== undefined) businessDate(startDate);
      if (endDate !== undefined) businessDate(endDate);
      return json(response, await syncTaobaoReviews(reviewSyncId, { startDate, endDate, maxPages }));
    }
    const reviewListId = idFrom(pathname, /^\/api\/platforms\/(\d+)\/reviews$/);
    if (request.method === 'GET' && reviewListId) {
      platformById(reviewListId, user.id);
      const limit = integerParameter(url.searchParams.get('limit'), 50, 1, 200, '评价记录数量');
      const start = url.searchParams.get('startDate') ? businessDate(url.searchParams.get('startDate')) : '0001-01-01';
      const end = url.searchParams.get('endDate') ? businessDate(url.searchParams.get('endDate')) : '9999-12-31';
      if (start > end) throw requestError('开始日期不能晚于结束日期');
      return json(response, db.prepare(`SELECT id, platform_review_id, merchant_shop_id, rating, service_rating, quality_rating,
        package_rating, content, image_urls_json, item_names_json, order_created_at, rating_at, replied, reply_content,
        can_appeal, appealed, appeal_status, intercept_status_json, platform_status, platform_status_reason, local_status,
        first_seen_at, last_seen_at FROM reviews WHERE platform_id = ?
        AND (? = 0 OR (substr(rating_at,1,10) >= ? AND substr(rating_at,1,10) <= ?))
        ORDER BY rating_at DESC, id DESC LIMIT ?`).all(reviewListId, Number(url.searchParams.has('startDate') || url.searchParams.has('endDate')), start, end, limit));
    }
    const syncAttemptsId = idFrom(pathname, /^\/api\/platforms\/(\d+)\/sync-attempts$/);
    if (request.method === 'GET' && syncAttemptsId) {
      platformById(syncAttemptsId, user.id);
      return json(response, db.prepare(`SELECT id, trigger, business_date, status, duration_ms, error_message, created_at
        FROM sync_attempt_logs WHERE platform_id = ? ORDER BY id DESC LIMIT 20`).all(syncAttemptsId));
    }
    const pushPlatformId = idFrom(pathname, /^\/api\/platforms\/(\d+)\/push$/);
    if (request.method === 'POST' && pushPlatformId) {
      if (!dingTalkConfig(user.id).token) throw requestError('请先配置钉钉 Webhook Token');
      const { date, refresh } = await bodyOf(request); const queryDate = businessDate(date, beijingToday());
      if (refresh !== undefined && typeof refresh !== 'boolean') throw requestError('刷新选项必须为布尔值');
      const platform = platformById(pushPlatformId, user.id); const record = await performanceForPush(platform, queryDate, { refresh: refresh === undefined ? true : refresh });
      await pushDingTalk(user.id, queryDate, [performancePushRow(platform, record)]);
      return response.writeHead(204).end();
    }
    const pushShopId = idFrom(pathname, /^\/api\/shops\/(\d+)\/push$/);
    if (request.method === 'POST' && pushShopId) {
      if (!dingTalkConfig(user.id).token) throw requestError('请先配置钉钉 Webhook Token');
      const { date, refresh } = await bodyOf(request); const queryDate = businessDate(date, beijingToday());
      if (refresh !== undefined && typeof refresh !== 'boolean') throw requestError('刷新选项必须为布尔值');
      const shop = db.prepare('SELECT * FROM shops WHERE id = ? AND user_id = ?').get(pushShopId, user.id); if (!shop) throw requestError('店铺不存在', 404);
      const items = db.prepare('SELECT * FROM platforms WHERE shop_id = ? AND enabled = 1').all(pushShopId);
      const result = await collectManualPush(items.map((item) => ({ ...item, shop_name: shop.name })), queryDate, refresh === undefined ? true : refresh);
      await pushDingTalkByShop(user.id, queryDate, result.rows, result.failures); return pushResponse(response, result);
    }
    if (request.method === 'POST' && pathname === '/api/push/shops') {
      if (!dingTalkConfig(user.id).token) throw requestError('请先配置钉钉 Webhook Token');
      const { date, shopIds, refresh } = await bodyOf(request); const queryDate = businessDate(date, beijingToday());
      if (refresh !== undefined && typeof refresh !== 'boolean') throw requestError('刷新选项必须为布尔值');
      if (!Array.isArray(shopIds) || !shopIds.length || shopIds.length > 200 || shopIds.some((id) => !Number.isSafeInteger(id) || id < 1)) throw requestError('请选择有效的门店');
      const platforms = [];
      for (const shopId of new Set(shopIds)) {
        const shop = db.prepare('SELECT * FROM shops WHERE id = ? AND user_id = ?').get(shopId, user.id); if (!shop) throw requestError('门店不存在', 404);
        const items = db.prepare('SELECT * FROM platforms WHERE shop_id = ? AND enabled = 1').all(shop.id);
        platforms.push(...items.map((item) => ({ ...item, shop_name: shop.name })));
      }
      const result = await collectManualPush(platforms, queryDate, refresh === undefined ? true : refresh);
      await pushDingTalkByShop(user.id, queryDate, result.rows, result.failures); return pushResponse(response, result);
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
      if ([token, secret, webhook].some((value) => value !== undefined && typeof value !== 'string')) throw requestError('机器人配置必须使用文本');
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
      const validTime = (value) => typeof value === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);
      if ([syncEnabled, pushEnabled].some((value) => value !== undefined && typeof value !== 'boolean')) throw requestError('自动任务开关必须为布尔值');
      if (syncTime !== undefined && !validTime(syncTime)) throw new Error('同步时间格式必须为 HH:MM');
      if (syncWindowStart !== undefined && !validTime(syncWindowStart)) throw new Error('同步开始时间格式必须为 HH:MM');
      if (syncWindowEnd !== undefined && !validTime(syncWindowEnd)) throw new Error('同步结束时间格式必须为 HH:MM');
      if (syncIntervalMinutes === null) throw requestError('同步间隔必须是 15 至 1440 分钟的整数');
      const interval = syncIntervalMinutes === undefined ? undefined : integerParameter(syncIntervalMinutes, 120, 15, 1440, '同步间隔');
      if (interval !== undefined && (!Number.isInteger(interval) || interval < 15 || interval > 1440)) throw new Error('同步间隔必须是 15 至 1440 分钟的整数');
      if (syncWindowStart !== undefined && syncWindowEnd !== undefined && clockMinutes(syncWindowStart) > clockMinutes(syncWindowEnd)) throw new Error('同步开始时间不能晚于结束时间');
      if (pushTime !== undefined && !validTime(pushTime)) throw new Error('推送时间格式必须为 HH:MM');
      const normalizedPushTimes = pushTimes === undefined ? undefined : (Array.isArray(pushTimes) && pushTimes.every((time) => typeof time === 'string') ? pushTimes.map((time) => time.trim()).filter(Boolean) : []);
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
    if (pathname.startsWith('/api/')) return json(response, { error: '接口不存在' }, 404);
    if (request.method === 'GET') return serveStatic(pathname, response);
    response.writeHead(405).end();
  } catch (error) {
    if (error?.code === 'SQLITE_CONSTRAINT_UNIQUE' && !error.status) {
      error.status = 409;
      error.message = /shops\./.test(error.message) ? '同一用户下已有同名门店' : '平台店铺已存在，请勿重复添加相同的平台店铺';
    }
    if (error.retryAfter) response.setHeader('retry-after', String(error.retryAfter));
    json(response, { error: readableError(error) }, error.status || 400);
  }
});

server.on('upgrade', (request, socket, head) => {
  try {
    const url = new URL(request.url, `http://${request.headers.host}`);
    if (url.pathname === '/vnc' || url.pathname.startsWith('/vnc/')) return proxyVncWebSocket(request, socket, head, url);
    socket.destroy();
  } catch { socket.destroy(); }
});

let shuttingDown = false;
let schedulerTimer;
async function shutdown(reason) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.warn(`[服务] 收到 ${reason}，正在关闭浏览器会话`);
  clearInterval(schedulerTimer);
  server.close();
  await scheduler.close({ wait: false, cancelRunning: true });
  browserOperations.close();
  const ids = [...sessions.keys()];
  await Promise.all(ids.map((platformId) => closePlatformSession(platformId, { persist: true }).catch(() => {})));
  await remoteDesktops.close();
  let drainTimeout;
  await Promise.race([Promise.all([scheduler.drain(), browserOperations.drain()]), new Promise((done) => { drainTimeout = setTimeout(done, 5_000); })]);
  clearTimeout(drainTimeout);
  db.close();
  process.exit(0);
}
process.once('SIGTERM', () => { shutdown('SIGTERM').catch(() => process.exit(1)); });
process.once('SIGINT', () => { shutdown('SIGINT').catch(() => process.exit(1)); });

await remoteDesktops.initialize();

server.listen(port, '0.0.0.0', () => {
  console.log(`店务通已启动：http://localhost:${port}`);
  runScheduler(); schedulerTimer = setInterval(runScheduler, 30_000); schedulerTimer.unref();
});
