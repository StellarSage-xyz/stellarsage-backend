import { isIP } from 'node:net';
import { ApiError } from './errors.js';

// One key per IPv4 address or per IPv6 /64, which is what one customer usually gets.
export function ipKey(ip) {
  const plain = String(ip ?? '').replace(/^::ffff:(?=\d+\.)/i, '');
  if (isIP(plain) !== 6) return plain;
  const [head, tail = ''] = plain.split('%')[0].split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const zeros = plain.includes('::') ? Array(Math.max(0, 8 - left.length - right.length)).fill('0') : [];
  return [...left, ...zeros, ...right].slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(':');
}

export function clientIp(req, trustProxy) {
  if (trustProxy === 'x-real-ip') {
    const ip = req.get('x-real-ip')?.trim();
    if (ip && isIP(ip)) return ip;
  }
  return req.ip; // follows Express's "trust proxy" hop count
}

// Fixed-window counter per client and route, in memory: this service runs as one process.
export function createRateLimiter({ trustProxy, now = Date.now }) {
  const windows = new Map();
  return (name, max, windowMs) => (req, res, next) => {
    const t = now();
    if (windows.size > 20_000) for (const [k, w] of windows) if (w.resetAt <= t) windows.delete(k);
    const key = `${name}|${ipKey(clientIp(req, trustProxy))}`;
    let w = windows.get(key);
    if (!w || w.resetAt <= t) {
      w = { count: 0, resetAt: t + windowMs };
      windows.set(key, w);
    }
    w.count += 1;
    if (w.count > max) {
      return next(new ApiError(429, 'rate_limited', 'too many requests, slow down', { retryAfter: Math.ceil((w.resetAt - t) / 1000) }));
    }
    next();
  };
}
