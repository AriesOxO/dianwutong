import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { join, resolve } from 'node:path';
import { cleanupStaleRemoteDesktops, createRemoteDesktopManager } from '../lib/remote-desktop.mjs';

function fixture(extra = {}) {
  let clock = 0, nextPort = 20_000, nextPid = 900_000;
  const starts = [], removals = [], reservations = [], expired = [];
  const manager = createRemoteDesktopManager({
    enabled: true, platform: 'linux', baseDirectory: resolve('test-remote-desktops'), maxSessions: 2, ttlMs: 1000, maxLifetimeMs: 2000,
    now: () => clock, availableDisplay: () => true,
    createDirectory: async (base, id) => join(base, id), removeDirectory: async (_base, directory) => removals.push(directory), writeManifest: async () => {},
    reservePort: async () => { const reservation = { port: nextPort++, released: false, async release() { this.released = true; } }; reservations.push(reservation); return reservation; },
    waitForReady: async () => {},
    processFactory: (command, args, options) => {
      const child = new EventEmitter(); Object.assign(child, { pid: nextPid++, exitCode: null, signalCode: null, killed: false });
      child.kill = (signal) => { child.killed = true; child.signalCode = signal; child.emit('exit', null, signal); child.emit('close', null, signal); return true; };
      starts.push({ command, args, options, child }); return child;
    },
    onExpire: async (platformId, reason) => expired.push({ platformId, reason }),
    ...extra,
  });
  return { manager, starts, removals, reservations, expired, setClock(value) { clock = value; } };
}

const identity = (platformId = 1, userId = 1, sessionId = 'session-one') => ({ platformId, userId, sessionId });
const deferred = () => { let done; const promise = new Promise((resolve) => { done = resolve; }); return { promise, done }; };

test('远程静态代理拒绝编码目录穿越、反斜线及无效编码', async (t) => {
  const f = fixture(); t.after(() => f.manager.close());
  const lease = await f.manager.acquire(identity());
  for (const path of ['/%2e%2e%2fprivate', '/foo/%2e%2e/private', '/%5cprivate', '/%00private', '/%zz']) {
    assert.throws(() => f.manager.resolve(`/vnc/${lease.id}${path}`, identity()), { status: 400 });
  }
  assert.equal(f.manager.resolve(`/vnc/${lease.id}/app/styles/base.css`, identity()).path, '/app/styles/base.css');
});

test('两个平台使用不同桌面和动态端口，代理同时校验用户与应用会话', async (t) => {
  const f = fixture(); t.after(() => f.manager.close());
  const first = await f.manager.acquire(identity()), second = await f.manager.acquire(identity(2, 2, 'session-two'));
  assert.notEqual(first.id, second.id); assert.notEqual(first.display, second.display); assert.notEqual(first.port, second.port);
  assert.notEqual(first.profileDirectory, second.profileDirectory);
  assert.equal(first.env.DISPLAY, ':100'); assert.equal(second.env.DISPLAY, ':101');
  assert.equal(f.manager.resolve(`/vnc/${first.id}/websockify`, identity()).port, first.port);
  assert.equal(f.manager.resolve(`/vnc/${second.id}/app/ui.js`, identity(2, 2, 'session-two')).path, '/app/ui.js');
  assert.throws(() => f.manager.resolve(`/vnc/${first.id}/websockify`, identity(1, 2, 'session-one')), { status: 404 });
  assert.throws(() => f.manager.resolve(`/vnc/${first.id}/websockify`, identity(1, 1, 'different-session')), { status: 404 });
  assert.throws(() => f.manager.resolve('/vnc/vnc.html', identity()), { status: 404 });
  assert.throws(() => f.manager.resolve('/websockify', identity()), { status: 404 });
  assert.ok(f.starts.every(({ options }) => options.windowsHide === true && options.stdio === 'ignore'));
  assert.ok(f.starts.filter(({ command }) => command.endsWith('websockify')).every(({ args }) => args[1].startsWith('127.0.0.1:')));
  assert.ok(f.reservations.every((reservation) => reservation.released));
});

test('同平台同会话复用租约，其他会话冲突，容量达到上限返回明确错误', async (t) => {
  const f = fixture(); t.after(() => f.manager.close());
  const first = await f.manager.acquire(identity());
  assert.equal((await f.manager.acquire(identity())).id, first.id); assert.equal(f.starts.length, 4);
  await assert.rejects(f.manager.acquire(identity(1, 1, 'session-two')), { status: 409 });
  await f.manager.acquire(identity(2));
  await assert.rejects(f.manager.acquire(identity(3)), { status: 429 });
  await f.manager.release(1);
  assert.equal(f.manager.size, 1); assert.equal(f.removals.length, 1);
  assert.notEqual((await f.manager.acquire(identity())).id, first.id);
});

test('并发获取仍隔离资源，释放会话时立即断开已升级连接', async (t) => {
  const f = fixture(); t.after(() => f.manager.close());
  const leases = await Promise.all([f.manager.acquire(identity()), f.manager.acquire(identity(2, 1, 'session-two'))]);
  assert.notEqual(leases[0].display, leases[1].display);
  const socket = new EventEmitter(); socket.destroy = () => { socket.destroyed = true; socket.emit('close'); };
  assert.equal(f.manager.track(1, socket), true);
  await f.manager.releaseUser(1, 'session-one');
  assert.equal(socket.destroyed, true); assert.equal(f.manager.get(1), undefined); assert.ok(f.manager.get(2));
  assert.throws(() => f.manager.resolve(`/vnc/${leases[0].id}/websockify`, identity()), { status: 404 });
});

test('静态资源访问不续租，显式续租有最长时限，超时回收桌面', async (t) => {
  const f = fixture(); t.after(() => f.manager.close());
  const lease = await f.manager.acquire(identity());
  f.setClock(900);
  assert.ok(f.manager.resolve(`/vnc/${lease.id}/vnc.html`, identity()));
  f.setClock(1001);
  assert.throws(() => f.manager.resolve(`/vnc/${lease.id}/vnc.html`, identity()), { status: 404 });
  await f.manager.sweep(); assert.equal(f.manager.size, 0); assert.equal(f.expired.length, 1);
  f.setClock(2000); await f.manager.acquire(identity());
  f.setClock(2900); assert.equal(f.manager.renew(1, identity()), true);
  f.setClock(3500); assert.equal(f.manager.renew(1, identity()), true);
  f.setClock(4000); assert.equal(f.manager.renew(1, identity()), false);
  await f.manager.sweep(); assert.equal(f.manager.size, 0); assert.ok(f.starts.every(({ child }) => child.killed));
});

test('启动失败清理已占用端口、子进程和目录，后续可重新登录', async (t) => {
  let attempts = 0;
  const f = fixture({ waitForReady: async () => { if (++attempts === 2) throw new Error('模拟 VNC 启动失败'); } });
  t.after(() => f.manager.close());
  await assert.rejects(f.manager.acquire(identity()), /模拟 VNC 启动失败/);
  assert.equal(f.manager.size, 0); assert.equal(f.removals.length, 1);
  assert.ok(f.reservations.every((reservation) => reservation.released)); assert.ok(f.starts.every(({ child }) => child.killed));
  assert.ok(await f.manager.acquire(identity()));
});

test('清理目录严格限定本租约路径，拒绝超出范围的路径', async () => {
  let deleted = false;
  const f = fixture({ createDirectory: async (base) => resolve(base, '..', 'outside'), removeDirectory: async () => { deleted = true; } });
  await assert.rejects(f.manager.acquire(identity()), /目录超出允许范围/);
  assert.equal(deleted, false); assert.equal(f.manager.size, 0); await f.manager.close();
});

test('关闭服务后不能创建新租约，本机截图模式不启动桌面组件', async () => {
  const f = fixture(); await f.manager.acquire(identity()); await f.manager.close();
  assert.equal(f.manager.size, 0); assert.ok(f.starts.every(({ child }) => child.killed));
  await assert.rejects(f.manager.acquire(identity(2)), { status: 503 });
  const disabled = fixture({ enabled: false, platform: 'win32' });
  assert.equal(await disabled.manager.acquire(identity()), null); assert.equal(disabled.starts.length, 0); await disabled.manager.close();
});

test('实际 TCP 端口预留为不同的环回端口，初始化后均被释放', async (t) => {
  const f = fixture({ reservePort: undefined }); t.after(() => f.manager.close());
  const first = await f.manager.acquire(identity()), second = await f.manager.acquire(identity(2));
  assert.ok(first.port > 0 && second.port > 0); assert.notEqual(first.port, second.port);
  const bindings = f.starts.filter(({ command }) => command.endsWith('websockify')).map(({ args }) => args.slice(1));
  assert.ok(bindings.every((ports) => ports.every((port) => /^127\.0\.0\.1:\d+$/.test(port))));
});

test('退出发生在桌面启动期间时取消后续启动，清理完成后不会再创建组件', async (t) => {
  const entered = deferred(), pending = deferred();
  const f = fixture({ waitForReady: async () => { entered.done(); await pending.promise; } }); t.after(() => f.manager.close());
  const acquiring = f.manager.acquire(identity()); const rejected = assert.rejects(acquiring, { status: 409 });
  await entered.promise;
  await f.manager.releaseUser(1, 'session-one');
  pending.done(); await rejected;
  assert.equal(f.manager.size, 0); assert.equal(f.starts.length, 1); assert.ok(f.starts.every(({ child }) => child.killed));
  assert.equal(f.removals.length, 1); assert.ok(f.reservations.every((reservation) => reservation.released));
});

test('注销取消尚未开始的同会话请求，不取消另一会话的排队登录', async (t) => {
  const entered = deferred(), pending = deferred(); let blocked = false;
  const f = fixture({ waitForReady: async () => { if (!blocked) { blocked = true; entered.done(); await pending.promise; } } }); t.after(() => f.manager.close());
  const first = f.manager.acquire(identity(1, 1, 'different-session')); await entered.promise;
  const cancelled = f.manager.acquire(identity(2, 2, 'session-two')); const rejected = assert.rejects(cancelled, { status: 409 });
  const unaffected = f.manager.acquire(identity(3, 2, 'different-session'));
  await f.manager.releaseUser(2, 'session-two'); pending.done();
  await first; await rejected; await unaffected;
  assert.equal(f.manager.get(2), undefined); assert.ok(f.manager.get(1)); assert.ok(f.manager.get(3)); assert.equal(f.starts.length, 8);
});

test('关闭服务会取消正在启动与排队的桌面，随后无活动租约或进程', async () => {
  const entered = deferred(), pending = deferred();
  const f = fixture({ waitForReady: async () => { entered.done(); await pending.promise; } });
  const first = f.manager.acquire(identity()); const rejectedFirst = assert.rejects(first, { status: 409 }); await entered.promise;
  const queued = f.manager.acquire(identity(2)); const rejectedQueued = assert.rejects(queued, { status: 503 });
  await f.manager.close(); pending.done(); await rejectedFirst; await rejectedQueued;
  assert.equal(f.manager.size, 0); assert.equal(f.starts.length, 1); assert.ok(f.starts.every(({ child }) => child.killed));
});

test('目录创建期间释放会等到该目录归属明确后再清理', async () => {
  const entered = deferred(), pending = deferred();
  const f = fixture({ createDirectory: async (base, id) => { entered.done(); await pending.promise; return join(base, id); } });
  const acquiring = f.manager.acquire(identity()); const rejected = assert.rejects(acquiring, { status: 409 }); await entered.promise;
  let finished = false; const releasing = f.manager.release(1).then(() => { finished = true; });
  await new Promise((done) => setImmediate(done)); assert.equal(finished, false);
  pending.done(); await releasing; await rejected;
  assert.equal(f.removals.length, 1); assert.equal(f.starts.length, 0); assert.equal(f.manager.size, 0); await f.manager.close();
});

test('旧连接的升级响应不能绑定到同平台的新租约', async (t) => {
  const f = fixture(); t.after(() => f.manager.close());
  const old = await f.manager.acquire(identity()); await f.manager.release(1); const current = await f.manager.acquire(identity());
  const staleSocket = new EventEmitter(); staleSocket.destroy = () => { staleSocket.destroyed = true; staleSocket.emit('close'); };
  assert.equal(f.manager.track(1, staleSocket, old.id), false); assert.equal(staleSocket.destroyed, true); assert.notEqual(current.id, old.id);
  const liveSocket = new EventEmitter(); liveSocket.destroy = () => { liveSocket.destroyed = true; liveSocket.emit('close'); };
  assert.equal(f.manager.track(1, liveSocket, current.id), true); await f.manager.release(1); assert.equal(liveSocket.destroyed, true);
});

test('第二个端口分配失败仍释放第一个实际预留', async (t) => {
  let attempts = 0, released = false;
  const f = fixture({ reservePort: async () => { if (++attempts === 2) throw new Error('模拟端口分配失败'); return { port: 20000, async release() { released = true; } }; } });
  t.after(() => f.manager.close());
  await assert.rejects(f.manager.acquire(identity()), /模拟端口分配失败/);
  assert.equal(released, true); assert.equal(f.manager.size, 0); assert.equal(f.removals.length, 1);
});

function staleFixture(options = {}) {
  const id = 'a'.repeat(32), baseDirectory = resolve('test-remote-stale'), directory = join(baseDirectory, id);
  const lockPath = '/tmp/.X101-lock', socketPath = '/tmp/.X11-unix/X101';
  const processes = new Map([[501, { alive: true, owned: true, xvfb: true, ignoreTerm: options.ignoreTerm }], [502, { alive: true, owned: true, xvfb: false }], [777, { alive: true, owned: false, xvfb: true }]]);
  if (options.ownerAlive) processes.set(41, { alive: true, owned: false });
  if (options.noOwnership) for (const process of processes.values()) process.owned = false;
  const manifest = { id, ownerPid: 41, display: options.display ?? 101 };
  const files = new Map([[join(directory, 'lease.json'), JSON.stringify(manifest)], [lockPath, String(options.lockPid ?? 501)]]);
  const stat = (ino, socket = false, symlink = false) => ({ ino, dev: 1, isFile: () => !socket, isSocket: () => socket, isSymbolicLink: () => symlink });
  const stats = new Map([[lockPath, stat(11)], [socketPath, stat(12, true, options.socketSymlink)]]);
  const removed = [], signals = [], waits = [];
  const missing = () => Object.assign(new Error('不存在'), { code: 'ENOENT' });
  const filesystem = {
    mkdir: async () => {},
    readdir: async (path) => path === baseDirectory ? [{ name: id, isDirectory: () => true }] : [...processes.keys()].map(String),
    readFile: async (path) => {
      const matched = path.match(/^\/proc\/(\d+)\/(environ|cmdline)$/);
      if (matched) {
        const process = processes.get(Number(matched[1])); if (!process?.alive) throw missing();
        if (matched[2] === 'environ') return process.owned ? `DIANWUTONG_REMOTE_LEASE=${id}\0DIANWUTONG_REMOTE_OWNER=41\0` : 'DIANWUTONG_REMOTE_LEASE=other\0DIANWUTONG_REMOTE_OWNER=42\0';
        if (options.unknownCommand && Number(matched[1]) === 501) throw missing();
        return process.xvfb ? '/usr/bin/Xvfb\0:101\0-screen\0' : '/usr/bin/chromium\0';
      }
      if (!files.has(path)) throw missing(); return files.get(path);
    },
    lstat: async (path) => { if (!stats.has(path)) throw missing(); return stats.get(path); },
    rm: async (path) => { removed.push(path); stats.delete(path); files.delete(path); },
  };
  const signalProcess = (pid, signal) => {
    const process = processes.get(pid); if (!process?.alive) throw Object.assign(new Error('进程已结束'), { code: 'ESRCH' });
    if (signal === 0) return;
    signals.push({ pid, signal });
    if (signal === 'SIGKILL' || !process.ignoreTerm) process.alive = false;
  };
  const f = { id, directory, baseDirectory, lockPath, socketPath, processes, files, stats, removed, signals, waits, stat };
  f.run = () => cleanupStaleRemoteDesktops({ baseDirectory, filesystem, signalProcess, processId: 99, wait: async (ms) => { waits.push(ms); if (options.onWait) await options.onWait(f, ms); } });
  return f;
}

test('遗留进程先正常终止，确认所属 Xvfb 已结束后才清理锁和套接字', async () => {
  const f = staleFixture(); await f.run();
  assert.deepEqual(f.signals, [{ pid: 501, signal: 'SIGTERM' }, { pid: 502, signal: 'SIGTERM' }]);
  assert.deepEqual(f.waits, [250]); assert.deepEqual(f.removed, [f.socketPath, f.lockPath, f.directory]); assert.equal(f.processes.get(777).alive, true);
});

test('正常终止无效时只强制终止仍具有相同租约归属的进程', async () => {
  const f = staleFixture({ ignoreTerm: true }); await f.run();
  assert.deepEqual(f.signals, [{ pid: 501, signal: 'SIGTERM' }, { pid: 502, signal: 'SIGTERM' }, { pid: 501, signal: 'SIGKILL' }]);
  assert.deepEqual(f.waits, [250, 100]); assert.ok(f.removed.includes(f.socketPath));
});

test('X 锁属于其他进程时保留锁和套接字，不终止非所属进程', async () => {
  const f = staleFixture({ lockPid: 777 }); await f.run();
  assert.equal(f.removed.includes(f.lockPath), false); assert.equal(f.removed.includes(f.socketPath), false); assert.equal(f.signals.some(({ pid }) => pid === 777), false);
});

test('等待期间 PID 被其他进程复用时不强制终止，也不删除相关文件', async () => {
  const f = staleFixture({ ignoreTerm: true, onWait: async (current) => { Object.assign(current.processes.get(501), { alive: true, owned: false }); } }); await f.run();
  assert.equal(f.signals.some(({ signal }) => signal === 'SIGKILL'), false); assert.equal(f.removed.length, 0);
});

test('没有可确认的租约进程归属时保留所有遗留文件', async () => {
  const f = staleFixture({ noOwnership: true }); await f.run(); assert.equal(f.signals.length, 0); assert.equal(f.removed.length, 0);
});

test('原服务仍存活或 manifest 显示号越界时不做清理', async () => {
  for (const options of [{ ownerAlive: true }, { display: 400 }, { display: 99 }]) {
    const f = staleFixture(options); await f.run(); assert.equal(f.signals.length, 0); assert.equal(f.removed.length, 0);
  }
});

test('等待期间显示文件已被替换时保留新的锁和套接字', async () => {
  const f = staleFixture({ onWait: async (current) => { current.files.set(current.lockPath, '777'); current.stats.set(current.lockPath, current.stat(21)); current.stats.set(current.socketPath, current.stat(22, true)); } }); await f.run();
  assert.equal(f.removed.includes(f.lockPath), false); assert.equal(f.removed.includes(f.socketPath), false); assert.equal(f.processes.get(777).alive, true);
});

test('未识别的 Xvfb 命令或符号链接套接字不会触发 X 文件删除', async () => {
  for (const options of [{ unknownCommand: true }, { socketSymlink: true }]) {
    const f = staleFixture(options); await f.run(); assert.equal(f.removed.includes(f.lockPath), false); assert.equal(f.removed.includes(f.socketPath), false);
  }
});
