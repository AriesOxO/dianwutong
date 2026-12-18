import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join, relative, resolve } from 'node:path';

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const leasePattern = /^[a-f0-9]{32}$/;
const failure = (message, status = 503) => Object.assign(new Error(message), { status });

async function reserveTcpPort() {
  const server = createServer();
  await new Promise((done, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', done); });
  const port = server.address().port;
  let released = false;
  return { port, async release() { if (released) return; released = true; await new Promise((done) => server.close(done)); } };
}

async function waitForSocket(endpoint, children, timeoutMs = 10_000, signal) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (signal?.aborted) throw signal.reason;
    const failed = children.find((child) => child.launchError || child.exitCode !== null || child.signalCode);
    if (failed) throw failure('远程桌面组件启动失败，请检查容器运行环境');
    const connected = await new Promise((done) => {
      const socket = createConnection(endpoint);
      let settled = false;
      const aborted = () => finish(false);
      const finish = (ok) => { if (settled) return; settled = true; signal?.removeEventListener('abort', aborted); socket.destroy(); done(ok); };
      signal?.addEventListener('abort', aborted, { once: true });
      socket.once('connect', () => finish(true));
      socket.once('error', () => finish(false));
      socket.setTimeout(250, () => finish(false));
    });
    if (connected) return;
    await sleep(100);
  }
  throw failure('远程桌面启动超时，请稍后重试');
}

async function createLeaseDirectory(baseDirectory, id) {
  await mkdir(baseDirectory, { recursive: true, mode: 0o700 });
  const directory = join(baseDirectory, id);
  await mkdir(directory, { mode: 0o700 });
  return directory;
}

function assertLeaseDirectory(baseDirectory, directory) {
  const scope = relative(resolve(baseDirectory), resolve(directory));
  if (!leasePattern.test(scope) || basename(directory) !== scope) throw failure('远程桌面目录超出允许范围');
}

async function removeLeaseDirectory(baseDirectory, directory) {
  assertLeaseDirectory(baseDirectory, directory);
  await rm(directory, { recursive: true, force: true, maxRetries: 2 });
}

async function stopChild(child, platform) {
  if (child.exitCode !== null || child.signalCode) return;
  const signal = (name) => {
    try {
      if (platform === 'linux' && child.pid) process.kill(-child.pid, name);
      else child.kill(name);
    } catch { try { child.kill(name); } catch { /* 进程已退出。 */ } }
  };
  let closed;
  const finished = new Promise((done) => { closed = done; child.once('close', done); });
  signal('SIGTERM');
  await Promise.race([finished, sleep(750)]);
  if (child.exitCode === null && !child.signalCode) { signal('SIGKILL'); await Promise.race([finished, sleep(250)]); }
  child.removeListener('close', closed);
}

/** 只清理由私有租约目录和进程环境共同证明归属的遗留资源。 */
export async function cleanupStaleRemoteDesktops(options) {
  const baseDirectory = resolve(options.baseDirectory);
  const filesystem = options.filesystem || { lstat, mkdir, readFile, readdir, rm };
  const signalProcess = options.signalProcess || ((pid, signal) => process.kill(pid, signal));
  const wait = options.wait || sleep;
  const processId = options.processId ?? process.pid;
  const alive = (pid) => { try { signalProcess(pid, 0); return true; } catch (error) { return error.code === 'ESRCH' ? false : undefined; } };
  const sameFile = (current, previous) => current?.dev === previous?.dev && current?.ino === previous?.ino && !current?.isSymbolicLink();
  const processInfo = async (pid, manifest) => {
    try {
      const environment = (await filesystem.readFile(`/proc/${pid}/environ`, 'utf8')).split('\0');
      if (!environment.includes(`DIANWUTONG_REMOTE_LEASE=${manifest.id}`) || !environment.includes(`DIANWUTONG_REMOTE_OWNER=${manifest.ownerPid}`)) return undefined;
      let xvfb = false;
      try {
        const argumentsList = (await filesystem.readFile(`/proc/${pid}/cmdline`, 'utf8')).split('\0');
        xvfb = basename(argumentsList[0]) === 'Xvfb' && argumentsList.includes(`:${manifest.display}`);
      } catch { /* 环境已证明租约归属；无法识别组件时不清理 X 锁和套接字。 */ }
      return { pid: Number(pid), xvfb };
    } catch { return undefined; }
  };
  await filesystem.mkdir(baseDirectory, { recursive: true, mode: 0o700 });
  for (const entry of await filesystem.readdir(baseDirectory, { withFileTypes: true })) {
    if (!entry.isDirectory() || !leasePattern.test(entry.name)) continue;
    const directory = join(baseDirectory, entry.name);
    let manifest;
    try { manifest = JSON.parse(await filesystem.readFile(join(directory, 'lease.json'), 'utf8')); } catch { continue; }
    if (manifest.id !== entry.name || !Number.isInteger(manifest.ownerPid) || manifest.ownerPid < 1 || manifest.ownerPid === processId || !Number.isInteger(manifest.display) || manifest.display < 100 || manifest.display >= 400 || alive(manifest.ownerPid) !== false) continue;
    const owned = [];
    for (const pid of (await filesystem.readdir('/proc')).filter((name) => /^\d+$/.test(name))) {
      const info = await processInfo(pid, manifest); if (info) owned.push(info);
    }
    // 没有可确认的所属进程时保留文件，避免根据失效 PID 或显示号猜测归属。
    if (!owned.length) continue;
    const lockPath = `/tmp/.X${manifest.display}-lock`, socketPath = `/tmp/.X11-unix/X${manifest.display}`;
    let lock;
    try {
      const lockContent = (await filesystem.readFile(lockPath, 'utf8')).trim();
      const lockPid = /^\d+$/.test(lockContent) ? Number(lockContent) : undefined;
      if (owned.some((info) => info.xvfb && info.pid === lockPid)) {
        const lockStat = await filesystem.lstat(lockPath);
        if (lockStat.isFile() && !lockStat.isSymbolicLink()) {
          let socketStat;
          try { const stat = await filesystem.lstat(socketPath); if (stat.isSocket() && !stat.isSymbolicLink()) socketStat = stat; } catch { /* 套接字已不存在。 */ }
          lock = { pid: lockPid, stat: lockStat, socketStat };
        }
      }
    } catch { /* 缺少可确认归属的 X 锁时保留显示服务文件。 */ }
    for (const info of owned) {
      if (alive(info.pid) === true && await processInfo(info.pid, manifest)) {
        try { signalProcess(info.pid, 'SIGTERM'); } catch { /* 进程已退出。 */ }
      }
    }
    await wait(250);
    let forced = false;
    for (const info of owned) {
      if (alive(info.pid) === true && await processInfo(info.pid, manifest)) {
        try { signalProcess(info.pid, 'SIGKILL'); forced = true; } catch { /* 进程已退出或身份已变化。 */ }
      }
    }
    if (forced) await wait(100);
    const unchangedLock = async () => {
      if (!lock || alive(lock.pid) !== false) return false;
      try { return sameFile(await filesystem.lstat(lockPath), lock.stat) && Number((await filesystem.readFile(lockPath, 'utf8')).trim()) === lock.pid; } catch { return false; }
    };
    if (await unchangedLock()) {
      let socketSafe = false;
      try {
        const current = await filesystem.lstat(socketPath);
        if (lock.socketStat && sameFile(current, lock.socketStat) && current.isSocket() && await unchangedLock()) { await filesystem.rm(socketPath, { force: true }); socketSafe = true; }
      } catch (error) { socketSafe = error.code === 'ENOENT'; }
      // 出现未识别、符号链接或已替换的套接字时连旧锁也保留，交由实际显示服务处理。
      if (socketSafe && await unchangedLock()) await filesystem.rm(lockPath, { force: true });
    }
    if (owned.every((info) => alive(info.pid) === false)) {
      assertLeaseDirectory(baseDirectory, directory);
      await filesystem.rm(directory, { recursive: true, force: true, maxRetries: 2 });
    }
  }
}

/** 每个平台的浏览器与远程桌面共用一个有归属、有期限的租约。 */
export function createRemoteDesktopManager(options = {}) {
  const enabled = options.enabled ?? process.env.REMOTE_DESKTOP === 'true';
  const platform = options.platform || process.platform;
  const maxSessions = Number(options.maxSessions ?? process.env.REMOTE_DESKTOP_MAX_SESSIONS ?? 4);
  const ttlMs = Number(options.ttlMs ?? process.env.REMOTE_DESKTOP_IDLE_MS ?? 10 * 60_000);
  const maxLifetimeMs = Number(options.maxLifetimeMs ?? process.env.REMOTE_DESKTOP_MAX_LIFETIME_MS ?? 30 * 60_000);
  const width = Number(options.width ?? 1280), height = Number(options.height ?? 1400);
  const now = options.now || Date.now;
  const processFactory = options.processFactory || spawn;
  const reservePort = options.reservePort || reserveTcpPort;
  const ready = options.waitForReady || waitForSocket;
  const baseDirectory = resolve(options.baseDirectory || join(tmpdir(), `dianwutong-remote-${createHash('sha256').update(process.cwd()).digest('hex').slice(0, 16)}`));
  const makeDirectory = options.createDirectory || createLeaseDirectory;
  const deleteDirectory = options.removeDirectory || removeLeaseDirectory;
  const writeManifest = options.writeManifest || ((lease) => writeFile(join(lease.directory, 'lease.json'), JSON.stringify({ id: lease.id, ownerPid: process.pid, display: lease.display }), { mode: 0o600 }));
  const canUseDisplay = options.availableDisplay || ((display) => !existsSync(`/tmp/.X11-unix/X${display}`) && !existsSync(`/tmp/.X${display}-lock`));
  const onExpire = options.onExpire || (async () => {});
  const leases = new Map();
  const requests = new Set();
  let serial = Promise.resolve(), closed = false;
  if (!Number.isInteger(maxSessions) || maxSessions < 1 || maxSessions > 32 || !Number.isFinite(ttlMs) || ttlMs < 1000 || !Number.isFinite(maxLifetimeMs) || maxLifetimeMs < ttlMs || !Number.isInteger(width) || width < 320 || width > 4096 || !Number.isInteger(height) || height < 320 || height > 4096) throw failure('远程桌面配置无效');

  const identityMatches = (lease, identity) => lease.userId === identity.userId && lease.sessionId === identity.sessionId;
  const expiresAt = (lease) => Math.min(lease.lastActivity + ttlMs, lease.createdAt + maxLifetimeMs);
  const describe = (lease) => ({ id: lease.id, platformId: lease.platformId, userId: lease.userId, display: lease.display, port: lease.webPort, directory: lease.directory, profileDirectory: join(lease.directory, 'browser-profile'), env: { DISPLAY: `:${lease.display}`, DIANWUTONG_REMOTE_LEASE: lease.id, DIANWUTONG_REMOTE_OWNER: String(process.pid) }, desktopUrl: `/vnc/${lease.id}/vnc.html?autoconnect=1&path=vnc%2F${lease.id}%2Fwebsockify&resize=scale&view_clip=false&view_only=false&reconnect=1`, expiresAt: expiresAt(lease) });
  const usable = (lease) => lease?.phase === 'active' && now() < expiresAt(lease);
  const destroySockets = (lease) => { for (const socket of lease.sockets) socket.destroy(); lease.sockets.clear(); };

  async function releaseLease(lease) {
    if (!lease) return;
    if (lease.releasePromise) return lease.releasePromise;
    lease.phase = 'closing'; clearTimeout(lease.timer); destroySockets(lease);
    lease.controller.abort(failure('远程登录窗口已关闭', 409));
    lease.releasePromise = (async () => {
      await lease.startupDone;
      try {
        await Promise.allSettled(lease.reservations.map((reservation) => reservation.release()));
        for (const child of [...lease.children].reverse()) await stopChild(child, platform);
        if (lease.directory) { assertLeaseDirectory(baseDirectory, lease.directory); await deleteDirectory(baseDirectory, lease.directory); }
      } finally { if (leases.get(lease.platformId) === lease) leases.delete(lease.platformId); }
    })();
    return lease.releasePromise;
  }

  async function release(platformId) {
    for (const request of requests) if (request.identity.platformId === platformId) request.cancelled = true;
    return releaseLease(leases.get(platformId));
  }

  async function expire(lease, reason) {
    if (!lease || !['active', 'starting'].includes(lease.phase)) return;
    lease.phase = 'expired'; clearTimeout(lease.timer); destroySockets(lease);
    try { await onExpire(lease.platformId, reason); } finally { await releaseLease(lease); }
  }

  function scheduleExpiry(lease) {
    clearTimeout(lease.timer);
    lease.timer = setTimeout(() => { expire(lease, '远程登录窗口已超时，请重新打开登录窗口').catch(() => {}); }, Math.max(1, expiresAt(lease) - now()));
    lease.timer.unref?.();
  }

  function startComponent(lease, command, args) {
    assertStarting(lease);
    const child = processFactory(command, args, { windowsHide: true, detached: platform === 'linux', stdio: 'ignore', env: { ...process.env, ...describe(lease).env } });
    lease.children.push(child);
    child.once('error', (error) => { child.launchError = error; if (lease.phase === 'active') expire(lease, '远程桌面组件已停止，请重新打开登录窗口').catch(() => {}); });
    child.once('close', () => { if (lease.phase === 'active') expire(lease, '远程桌面组件已停止，请重新打开登录窗口').catch(() => {}); });
    return child;
  }

  function assertStarting(lease) {
    if (closed || lease.phase !== 'starting' || lease.request.cancelled) throw failure('远程登录窗口已关闭', 409);
    if (lease.children.some((child) => child.launchError || child.exitCode !== null || child.signalCode)) throw failure('远程桌面组件已停止，请重新打开登录窗口');
  }

  async function readyStage(lease, endpoint) {
    assertStarting(lease);
    const signal = lease.controller.signal;
    let aborted;
    const cancellation = new Promise((_done, reject) => { aborted = () => reject(signal.reason); signal.addEventListener('abort', aborted, { once: true }); });
    try { await Promise.race([ready(endpoint, lease.children, undefined, signal), cancellation]); }
    finally { signal.removeEventListener('abort', aborted); }
    assertStarting(lease);
  }

  async function acquire(identity) {
    if (!enabled) return null;
    if (closed) throw failure('服务正在关闭', 503);
    if (platform !== 'linux') throw failure('远程桌面需在 Linux 容器运行，本机请使用截图登录模式');
    if (!Number.isInteger(identity.platformId) || identity.platformId < 1 || !Number.isInteger(identity.userId) || identity.userId < 1 || typeof identity.sessionId !== 'string' || !identity.sessionId || identity.sessionId.length > 256) throw failure('远程登录会话无效', 400);
    const request = { identity: { ...identity }, cancelled: false }; requests.add(request);
    const task = serial.catch(() => {}).then(async () => {
      if (closed) throw failure('服务正在关闭', 503);
      if (request.cancelled) throw failure('远程登录窗口已关闭', 409);
      const existing = leases.get(identity.platformId);
      if (existing) {
        if (!identityMatches(existing, identity)) throw failure('该平台已在另一登录会话中打开，请先关闭原窗口', 409);
        if (usable(existing)) return describe(existing);
        await releaseLease(existing);
      }
      await sweep();
      if (closed || request.cancelled) throw failure('远程登录窗口已关闭', 409);
      if (leases.size >= maxSessions) throw failure(`远程登录窗口已达 ${maxSessions} 个，请先关闭其他窗口`, 429);
      const reservedDisplays = new Set([...leases.values()].map((lease) => lease.display));
      let display = 100;
      while (display < 400 && (reservedDisplays.has(display) || !canUseDisplay(display))) display += 1;
      if (display === 400) throw failure('没有可用的远程桌面，请稍后重试');
      let finishStartup;
      const startupDone = new Promise((done) => { finishStartup = done; });
      const lease = { ...identity, request, controller: new AbortController(), startupDone, id: randomBytes(16).toString('hex'), display, createdAt: now(), lastActivity: now(), phase: 'starting', children: [], reservations: [], sockets: new Set() };
      leases.set(identity.platformId, lease);
      try {
        lease.directory = await makeDirectory(baseDirectory, lease.id);
        assertLeaseDirectory(baseDirectory, lease.directory);
        assertStarting(lease);
        await writeManifest(lease);
        assertStarting(lease);
        const vnc = await reservePort(); lease.reservations.push(vnc);
        assertStarting(lease);
        const web = await reservePort(); lease.reservations.push(web); lease.webPort = web.port;
        assertStarting(lease);
        startComponent(lease, '/usr/bin/Xvfb', [`:${display}`, '-screen', '0', `${width}x${height}x24`, '-nolisten', 'tcp', '-ac', '+extension', 'RANDR']);
        await readyStage(lease, { path: `/tmp/.X11-unix/X${display}` });
        startComponent(lease, '/usr/bin/openbox', []);
        await vnc.release();
        assertStarting(lease);
        startComponent(lease, '/usr/bin/x11vnc', ['-display', `:${display}`, '-nopw', '-forever', '-shared', '-rfbport', String(vnc.port), '-listen', '127.0.0.1', '-localhost', '-noxrecord', '-noxfixes', '-noxdamage']);
        await readyStage(lease, { host: '127.0.0.1', port: vnc.port });
        await web.release();
        assertStarting(lease);
        startComponent(lease, '/usr/bin/websockify', ['--web=/usr/share/novnc', `127.0.0.1:${web.port}`, `127.0.0.1:${vnc.port}`]);
        await readyStage(lease, { host: '127.0.0.1', port: web.port });
        lease.phase = 'active'; scheduleExpiry(lease);
        finishStartup();
        return describe(lease);
      } catch (error) { finishStartup(); await releaseLease(lease); throw error; }
    }).finally(() => requests.delete(request));
    serial = task.catch(() => {});
    return task;
  }

  function resolveTarget(pathname, identity) {
    const matched = pathname.match(/^\/vnc\/([a-f0-9]{32})(\/.*)?$/);
    if (!matched) throw failure('远程登录窗口不存在', 404);
    const lease = [...leases.values()].find((item) => item.id === matched[1]);
    if (!usable(lease) || !identityMatches(lease, identity)) throw failure('远程登录窗口不存在或已关闭', 404);
    const path = matched[2] || '/';
    let decoded;
    try { decoded = decodeURIComponent(path); } catch { throw failure('无效的远程桌面路径', 400); }
    if (decoded.includes('\\') || /[\u0000-\u001f]/.test(decoded) || decoded.split('/').some((part) => part === '..' || part === '.')) throw failure('无效的远程桌面路径', 400);
    return { host: '127.0.0.1', port: lease.webPort, path, lease: describe(lease) };
  }

  function renew(platformId, identity) {
    const lease = leases.get(platformId);
    if (!usable(lease) || !identityMatches(lease, identity)) return false;
    lease.lastActivity = now(); scheduleExpiry(lease); return true;
  }

  function track(platformId, socket, expectedLeaseId) {
    const lease = leases.get(platformId);
    if (!usable(lease) || (expectedLeaseId !== undefined && lease.id !== expectedLeaseId)) { socket.destroy(); return false; }
    lease.sockets.add(socket);
    socket.once('close', () => lease.sockets.delete(socket));
    return true;
  }

  async function sweep() {
    await Promise.all([...leases.values()].filter((lease) => lease.phase === 'active' && now() >= expiresAt(lease)).map((lease) => expire(lease, '远程登录窗口已超时，请重新打开登录窗口')));
  }

  async function initialize() {
    if (!enabled || platform !== 'linux' || options.processFactory) return;
    await cleanupStaleRemoteDesktops({ baseDirectory });
  }

  async function releaseUser(userId, sessionId) {
    const owned = (identity) => identity.userId === userId && (sessionId === undefined || identity.sessionId === sessionId);
    for (const request of requests) if (owned(request.identity)) request.cancelled = true;
    await Promise.all([...leases.values()].filter(owned).map(releaseLease));
  }

  async function close() {
    closed = true;
    for (const request of requests) request.cancelled = true;
    await Promise.all([...leases.values()].map(releaseLease));
    await serial;
  }
  const get = (platformId, identity) => { const lease = leases.get(platformId); return usable(lease) && (!identity || identityMatches(lease, identity)) ? describe(lease) : undefined; };
  return { enabled, initialize, acquire, resolve: resolveTarget, renew, release, releaseUser, track, sweep, close, get, get size() { return leases.size; } };
}
