'use strict';

const crypto = require('node:crypto');
const config = require('./config');

/* ---------- Parolni xavfsiz shifrlash (scrypt) ---------- */
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const key = crypto.scryptSync(String(password), salt, 64, { N: 16384, r: 8, p: 1 }).toString('hex');
  return `scrypt:${salt}:${key}`;
}

function verifyPassword(password, storedHash) {
  if (!storedHash || typeof storedHash !== 'string') return false;
  const parts = storedHash.split(':');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, originalHex] = parts;
  const derived = crypto.scryptSync(String(password), salt, 64, { N: 16384, r: 8, p: 1 });
  const original = Buffer.from(originalHex, 'hex');
  if (derived.length !== original.length) return false;
  return crypto.timingSafeEqual(derived, original);
}

/* ---------- HMAC-SHA256 JWT token ---------- */
function b64url(input) {
  return Buffer.from(input).toString('base64url');
}

function signToken(payload, ttlSeconds = 60 * 60 * 24 * 7) {
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const now = Math.floor(Date.now() / 1000);
  const body = b64url(JSON.stringify({ ...payload, iat: now, exp: now + ttlSeconds }));
  const data = `${header}.${body}`;
  const sig = crypto.createHmac('sha256', config.TOKEN_SECRET).update(data).digest('base64url');
  return `${data}.${sig}`;
}

function verifyToken(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, body, sig] = parts;
  const data = `${header}.${body}`;
  const expected = crypto.createHmac('sha256', config.TOKEN_SECRET).update(data).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!payload.exp || payload.exp < Math.floor(Date.now() / 1000)) return null;
    return payload;
  } catch {
    return null;
  }
}

function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of String(header).split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

function extractToken(req) {
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer ')) return auth.slice(7).trim();
  const cookies = parseCookies(req.headers.cookie);
  return cookies.bm_token || null;
}

function setAuthCookie(res, token) {
  const maxAge = 60 * 60 * 24 * 7;
  const attrs = [
    `bm_token=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAge}`
  ];
  if (config.IS_PROD) attrs.push('Secure');
  res.setHeader('Set-Cookie', attrs.join('; '));
}

function clearAuthCookie(res) {
  res.setHeader('Set-Cookie', 'bm_token=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
}

/* ---------- Telegram Mini App initData tekshiruvi ---------- */
function verifyTelegramInitData(initDataRaw) {
  if (!config.TELEGRAM_BOT_TOKEN || !initDataRaw || typeof initDataRaw !== 'string') return null;
  const params = new URLSearchParams(initDataRaw);
  const hash = params.get('hash');
  if (!hash) return null;
  params.delete('hash');

  const checkString = [...params.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');

  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(config.TELEGRAM_BOT_TOKEN).digest();
  const computed = crypto.createHmac('sha256', secretKey).update(checkString).digest('hex');

  const a = Buffer.from(hash, 'hex');
  const b = Buffer.from(computed, 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;

  const authDate = parseInt(params.get('auth_date') || '0', 10);
  if (!authDate || Math.abs(Date.now() / 1000 - authDate) > 86400) return null;

  try {
    const user = JSON.parse(params.get('user') || 'null');
    if (!user || !user.id) return null;
    return user;
  } catch {
    return null;
  }
}

/* ---------- Telegram Login Widget tekshiruvi ---------- */
function verifyTelegramLoginWidget(data) {
  if (!config.TELEGRAM_BOT_TOKEN || !data || typeof data !== 'object' || !data.hash) return null;
  const allowedKeys = ['id', 'first_name', 'last_name', 'username', 'photo_url', 'auth_date'];
  const checkString = allowedKeys
    .filter(k => data[k] !== undefined && data[k] !== null && data[k] !== '')
    .sort()
    .map(k => `${k}=${data[k]}`)
    .join('\n');

  const secretKey = crypto.createHash('sha256').update(config.TELEGRAM_BOT_TOKEN).digest();
  const computed = crypto.createHmac('sha256', secretKey).update(checkString).digest('hex');

  const a = Buffer.from(String(data.hash), 'hex');
  const b = Buffer.from(computed, 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;

  const authDate = parseInt(String(data.auth_date || '0'), 10);
  if (!authDate || Math.abs(Date.now() / 1000 - authDate) > 86400) return null;
  if (!data.id) return null;
  return data;
}

/* ---------- So'rovlarni cheklash (Rate Limiter) ---------- */
const rateBuckets = new Map();

function cleanupRateBuckets() {
  const now = Date.now();
  for (const [key, entry] of rateBuckets.entries()) {
    if (entry.resetAt <= now) rateBuckets.delete(key);
  }
}
setInterval(cleanupRateBuckets, 60_000).unref();

function checkRateLimit(bucket, ip, maxRequests, windowMs) {
  const key = `${bucket}:${ip || 'unknown'}`;
  const now = Date.now();
  let entry = rateBuckets.get(key);
  if (!entry || entry.resetAt <= now) {
    entry = { count: 1, resetAt: now + windowMs };
    rateBuckets.set(key, entry);
    return { allowed: true, retryAfter: 0 };
  }
  entry.count += 1;
  if (entry.count > maxRequests) {
    return { allowed: false, retryAfter: Math.ceil((entry.resetAt - now) / 1000) };
  }
  return { allowed: true, retryAfter: 0 };
}

function getClientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (fwd && typeof fwd === 'string') return fwd.split(',')[0].trim();
  return req.socket?.remoteAddress || 'unknown';
}

/* ---------- Xavfsizlik headerlari ---------- */
function applySecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'geolocation=(self), microphone=(), camera=()');
  // Telegram Mini App iframe ichida ochilishi uchun frame-ancestors ruxsat etiladi
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      "script-src 'self' 'unsafe-inline' https://telegram.org https://unpkg.com",
      "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://unpkg.com",
      "font-src 'self' https://fonts.gstatic.com data:",
      "img-src 'self' data: blob: https://*.tile.openstreetmap.org https://unpkg.com",
      "connect-src 'self' ws: wss: https://*.tile.openstreetmap.org",
      "frame-ancestors 'self' https://web.telegram.org https://*.telegram.org",
      "base-uri 'self'",
      "form-action 'self'"
    ].join('; ')
  );
  if (config.IS_PROD) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
}

/* ---------- Validatsiya yordamchilari ---------- */
function cleanText(val, maxLen = 100) {
  if (val === undefined || val === null) return '';
  return String(val).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, maxLen);
}

function normalizeTg(raw) {
  const t = cleanText(raw, 40).replace(/\s+/g, '');
  if (!t) return '';
  const username = t.replace(/^@+/, '').replace(/[^a-zA-Z0-9_]/g, '');
  if (username.length < 3 || username.length > 32) return '';
  return '@' + username.toLowerCase();
}

function toPosInt(val, min = 1, max = 1_000_000_000) {
  const n = Number(val);
  if (!Number.isInteger(n) || n < min || n > max) return null;
  return n;
}

function haversineKm(lat1, lng1, lat2, lng2) {
  const toRad = d => (d * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return Math.round(R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)) * 10) / 10;
}

function signMediaToken(payload, ttlSeconds = 900) {
  return signToken({ ...payload, scope: 'media' }, ttlSeconds);
}

function verifyMediaToken(token) {
  const payload = verifyToken(token);
  if (!payload || payload.scope !== 'media') return null;
  return payload;
}

module.exports = {
  hashPassword,
  verifyPassword,
  signToken,
  verifyToken,
  signMediaToken,
  verifyMediaToken,
  extractToken,
  setAuthCookie,
  clearAuthCookie,
  verifyTelegramInitData,
  verifyTelegramLoginWidget,
  checkRateLimit,
  getClientIp,
  applySecurityHeaders,
  cleanText,
  normalizeTg,
  toPosInt,
  haversineKm
};
