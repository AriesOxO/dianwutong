import { scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { requestError } from './repository.mjs';

const scryptAsync = promisify(scrypt);

export async function verifyPassword(password, stored) {
  const [algorithm, saltText, hashText] = String(stored || '').split('$');
  if (algorithm !== 'scrypt' || !saltText || !hashText || typeof password !== 'string') return false;
  try {
    const expected = Buffer.from(hashText, 'base64url');
    if (expected.length !== 64) return false;
    const actual = await scryptAsync(password, Buffer.from(saltText, 'base64url'), 64);
    return timingSafeEqual(actual, expected);
  } catch { return false; }
}

export function createLoginGuard({ maxAttempts = 10, windowMs = 60_000, maxConcurrent = 4, now = Date.now } = {}) {
  const attempts = new Map();
  let active = 0;
  return {
    enter(key) {
      const time = now();
      for (const [address, entry] of attempts) { if (entry.resetAt <= time) attempts.delete(address); }
      const entry = attempts.get(key) || { count: 0, resetAt: time + windowMs };
      if (entry.count >= maxAttempts || active >= maxConcurrent) {
        throw Object.assign(requestError('登录请求过于频繁，请稍后重试', 429), { retryAfter: Math.max(1, Math.ceil((entry.resetAt - time) / 1000)) });
      }
      if (attempts.size >= 5000 && !attempts.has(key)) attempts.delete(attempts.keys().next().value);
      entry.count++; attempts.set(key, entry); active++;
      let released = false;
      return () => { if (!released) { released = true; active--; } };
    },
    clear(key) { attempts.delete(key); },
  };
}

export function isTrustedOrigin(request, configuredOrigin = process.env.APP_ORIGIN) {
  if (!request.headers.origin) return request.headers['sec-fetch-site'] !== 'cross-site';
  try {
    const origin = new URL(request.headers.origin);
    if (!['http:', 'https:'].includes(origin.protocol)) return false;
    if (configuredOrigin) return origin.origin === new URL(configuredOrigin).origin;
    return origin.host === request.headers.host;
  } catch { return false; }
}

export function readJsonBody(request, { maxBytes = 65_536, timeoutMs = 15_000 } = {}) {
  const contentLength = Number(request.headers['content-length'] || 0);
  if (contentLength > maxBytes) { request.resume(); return Promise.reject(requestError('请求内容过大', 413)); }
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    const cleanup = () => {
      clearTimeout(timer);
      request.off('data', onData); request.off('end', onEnd); request.off('error', onError); request.off('aborted', onAborted);
    };
    const fail = (error) => { cleanup(); request.resume(); reject(error); };
    const onData = (chunk) => {
      size += chunk.length;
      if (size > maxBytes) return fail(requestError('请求内容过大', 413));
      chunks.push(chunk);
    };
    const onEnd = () => {
      cleanup();
      try {
        const body = Buffer.concat(chunks).toString('utf8');
        const payload = body ? JSON.parse(body) : {};
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('invalid body');
        resolve(payload);
      } catch { reject(requestError('请求内容必须是有效的 JSON 对象')); }
    };
    const onError = () => fail(requestError('请求内容读取失败'));
    const onAborted = () => fail(requestError('请求已中断'));
    const timer = setTimeout(() => fail(requestError('请求内容读取超时', 408)), timeoutMs);
    timer.unref?.();
    request.on('data', onData); request.on('end', onEnd); request.on('error', onError); request.on('aborted', onAborted);
  });
}

export function fetchWithTimeout(url, options = {}, timeoutMs = 30_000) {
  const timeout = AbortSignal.timeout(timeoutMs);
  return fetch(url, { ...options, signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout });
}
