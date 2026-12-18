import { spawn } from 'node:child_process';
import { createHash, randomBytes, scryptSync } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, stat, symlink } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

const projectRoot = fileURLToPath(new URL('../../', import.meta.url));
export const delay = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

async function exists(path) {
  try { await stat(path); return true; } catch { return false; }
}

export async function createSchema(db) {
  const source = await readFile(join(projectRoot, 'server.mjs'), 'utf8');
  const schema = source.match(/db\.exec\(`([\s\S]*?)`\);/);
  if (!schema) throw new Error('测试无法识别服务数据库初始化定义');
  db.exec(schema[1]);
}

export function hashPassword(password) {
  const salt = randomBytes(16);
  return `scrypt$${salt.toString('base64url')}$${scryptSync(password, salt, 64).toString('base64url')}`;
}

export async function startTestServer({ prepareDatabase } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'dianwutong-regression-'));
  await mkdir(join(directory, 'data'));
  for (const filename of ['server.mjs', 'package.json', 'version.json']) await cp(join(projectRoot, filename), join(directory, filename));
  await cp(join(projectRoot, 'public'), join(directory, 'public'), { recursive: true });
  if (await exists(join(projectRoot, 'lib'))) await cp(join(projectRoot, 'lib'), join(directory, 'lib'), { recursive: true });
  await symlink(join(projectRoot, 'node_modules'), join(directory, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  const listener = createServer();
  await new Promise((resolve) => listener.listen(0, '127.0.0.1', resolve));
  const port = listener.address().port;
  await new Promise((resolve) => listener.close(resolve));
  const baseUrl = `http://127.0.0.1:${port}`;
  const password = randomBytes(24).toString('hex');
  const encryptionKey = randomBytes(32).toString('hex');
  const databaseFile = join(directory, 'test.sqlite');
  if (prepareDatabase) {
    const preparedDb = new Database(databaseFile);
    try { await createSchema(preparedDb); await prepareDatabase(preparedDb, { password, encryptionKey }); } finally { preparedDb.close(); }
  }
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: directory, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env, PORT: String(port), DATABASE_FILE: databaseFile,
      ADMIN_USERNAME: 'test_admin', ADMIN_PASSWORD: password, APP_ENCRYPTION_KEY: encryptionKey,
      DINGTALK_WEBHOOK_TOKEN: '', DINGTALK_WEBHOOK_SECRET: '', REMOTE_DESKTOP: 'false', HEADLESS: 'true',
      SCHEDULER_ENABLED: 'false', SKIP_STALE_BROWSER_CLEANUP: 'true', NODE_ENV: 'test',
    },
  });
  let logs = '';
  child.stdout.on('data', (chunk) => { logs += chunk; });
  child.stderr.on('data', (chunk) => { logs += chunk; });
  let db;
  const stop = async () => {
    db?.close();
    db = undefined;
    if (child.exitCode !== null) return;
    const finished = new Promise((resolve) => child.once('exit', resolve));
    child.kill();
    const stopped = await Promise.race([finished.then(() => true), delay(3000).then(() => false)]);
    if (!stopped && child.exitCode === null) { child.kill('SIGKILL'); await finished; }
  };
  const api = async (path, { method = 'GET', body, rawBody, cookie, headers = {} } = {}) => {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { ...(cookie ? { cookie } : {}), ...(body !== undefined || rawBody !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
      ...(rawBody !== undefined ? { body: rawBody } : body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(10_000),
    });
    const text = await response.text();
    let data; try { data = JSON.parse(text); } catch { data = text; }
    return { status: response.status, data, headers: response.headers, cookie: response.headers.get('set-cookie')?.split(';')[0] };
  };
  try {
    let ready = false;
    for (let index = 0; index < 100; index++) {
      try { if ((await api('/api/auth/status')).status === 200) { ready = true; break; } } catch {}
      if (child.exitCode !== null) throw new Error(`隔离测试服务启动失败：${logs}`);
      await delay(100);
    }
    if (!ready) throw new Error(`隔离测试服务启动超时：${logs}`);
    db = new Database(databaseFile);
    db.pragma('foreign_keys = ON');
    db.prepare('UPDATE user_settings SET sync_enabled = 0, push_enabled = 0').run();
    const login = await api('/api/auth/login', { method: 'POST', body: { username: 'test_admin', password } });
    if (login.status !== 200 || !login.cookie) throw new Error('测试管理员无法登录');
    const cookie = login.cookie;
    const userId = login.data.user.id;
    const addUser = async (username = `test_user_${randomBytes(6).toString('hex')}`) => {
      const id = Number(db.prepare('INSERT INTO users(username, password_hash) VALUES (?, ?)').run(username, hashPassword(password)).lastInsertRowid);
      db.prepare('INSERT INTO user_settings(user_id, sync_enabled, push_enabled) VALUES (?, 0, 0)').run(id);
      const result = await api('/api/auth/login', { method: 'POST', body: { username, password } });
      if (result.status !== 200) throw new Error('测试第二用户无法登录');
      return { id, cookie: result.cookie };
    };
    const addShop = async (name = '测试门店', ownerCookie = cookie) => {
      const response = await api('/api/shops', { method: 'POST', body: { name }, cookie: ownerCookie });
      if (response.status !== 201) throw new Error(`测试门店创建失败：${JSON.stringify(response.data)}`);
      return response.data.id;
    };
    const addPlatform = async (shopId, { name = '测试闪购平台', type = 'taobao_flash', ownerCookie = cookie } = {}) => {
      const response = await api(`/api/shops/${shopId}/platforms`, { method: 'POST', body: { name, type }, cookie: ownerCookie });
      if (response.status !== 201) throw new Error(`测试平台创建失败：${JSON.stringify(response.data)}`);
      return response.data.id;
    };
    const seedPerformance = (platformId, date, values = {}) => {
      const row = {
        platformId, date, settle: '10.00', transaction: '10.00', other: '0.00', count: 0,
        expected: null, pending: '10.00', average: null, available: 0,
        payload: JSON.stringify({ metricSource: '测试历史账单', privateFixture: '不应出现在看板指标中' }),
        queriedAt: new Date().toISOString(), ...values,
      };
      db.prepare(`INSERT INTO performances(platform_id, business_date, settle_amount, order_trans_amount, other_trans_amount,
        record_count, expected_income, pending_income, average_order_value, order_count_available, payload_json, queried_at)
        VALUES (@platformId, @date, @settle, @transaction, @other, @count, @expected, @pending, @average, @available, @payload, @queriedAt)`).run(row);
    };
    const expireSession = (ownerCookie, expiresAt) => db.prepare('UPDATE user_sessions SET expires_at = ? WHERE token_hash = ?')
      .run(expiresAt, createHash('sha256').update(ownerCookie.split('=')[1]).digest('hex'));
    return { directory, baseUrl, db, api, cookie, userId, password, addUser, addShop, addPlatform, seedPerformance, expireSession, stop, logs: () => logs };
  } catch (error) { await stop(); throw error; }
}
