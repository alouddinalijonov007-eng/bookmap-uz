'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const config = require('./config');
const {
  db, ensureSystemShelves, listPartners, listOffers, listUsedBooks, listEbooks,
  addOrderHistory, logSystemError, nextOrderNo, getStats, publicUser
} = require('./db');
const {
  hashPassword, verifyPassword, signToken, verifyToken, signMediaToken, verifyMediaToken, extractToken,
  setAuthCookie, clearAuthCookie, verifyTelegramInitData, verifyTelegramLoginWidget,
  checkRateLimit, getClientIp, applySecurityHeaders, cleanText, normalizeTg, toPosInt
} = require('./security');
const { parseMultipart, isPdfBuffer, detectImageExt } = require('./multipart');
const { countPdfPages, countOfficePages } = require('./pdf');
const { attachWebSocketServer } = require('./ws');
const telegram = require('./telegram');
const ai = require('./ai');

const PUBLIC_DIR = path.join(config.ROOT_DIR, 'public');
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json'
};

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', c => {
      size += c.length;
      if (size > maxBytes) {
        reject(Object.assign(new Error('So‘rov hajmi juda katta.'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('error', reject);
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('Noto‘g‘ri JSON formati.'), { status: 400 }));
      }
    });
  });
}

function getAuthUser(req, explicitToken = null) {
  const token = explicitToken || extractToken(req);
  if (!token) return null;
  const payload = verifyToken(token);
  if (!payload || !payload.sub) return null;
  const row = db.prepare('SELECT * FROM users WHERE id = ?').get(payload.sub);
  return row || null;
}

function requireAuth(req, res) {
  const user = getAuthUser(req);
  if (!user) {
    sendJson(res, 401, { error: 'Bu amal uchun tizimga kiring.' });
    return null;
  }
  return user;
}

function requireRole(req, res, roles) {
  const user = requireAuth(req, res);
  if (!user) return null;
  if (!roles.includes(user.role)) {
    sendJson(res, 403, { error: 'Bu bo‘limga kirish huquqingiz yo‘q.' });
    return null;
  }
  return user;
}

function parseCoords(url) {
  const lat = parseFloat(url.searchParams.get('lat'));
  const lng = parseFloat(url.searchParams.get('lng'));
  if (Number.isFinite(lat) && Number.isFinite(lng) && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180) {
    return { lat, lng };
  }
  return { lat: config.DEFAULT_LAT, lng: config.DEFAULT_LNG };
}

function enforceRate(req, res, bucket, max, windowMs) {
  const rl = checkRateLimit(bucket, getClientIp(req), max, windowMs);
  if (!rl.allowed) {
    res.setHeader('Retry-After', String(rl.retryAfter));
    sendJson(res, 429, { error: `Juda ko‘p so‘rov yuborildi. ${rl.retryAfter} soniyadan keyin urinib ko‘ring.` });
    return false;
  }
  return true;
}

function serveStaticFile(res, filePath, cacheControl = 'public, max-age=300') {
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    return false;
  }
  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  res.writeHead(200, {
    'Content-Type': contentType,
    'Cache-Control': cacheControl
  });
  fs.createReadStream(filePath).pipe(res);
  return true;
}

const server = http.createServer(async (req, res) => {
  applySecurityHeaders(res);

  // CORS (agar tashqi domendan so'raladigan bo'lsa)
  const origin = req.headers.origin;
  if (origin && config.CORS_ORIGIN && origin === config.CORS_ORIGIN) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  }
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;
  const method = req.method || 'GET';

  try {
    /* ---------- SEO: robots.txt va sitemap.xml ---------- */
    if (method === 'GET' && pathname === '/robots.txt') {
      const proto = req.headers['x-forwarded-proto'] || 'https';
      const baseOrigin = config.APP_URL || `${proto}://${req.headers.host || 'bookmap-0ror.onrender.com'}`;
      const body = [
        'User-agent: *',
        'Allow: /',
        'Disallow: /api/',
        'Disallow: /uploads/',
        `Sitemap: ${baseOrigin}/sitemap.xml`
      ].join('\n');
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=3600' });
      res.end(body);
      return;
    }

    if (method === 'GET' && pathname === '/sitemap.xml') {
      const proto = req.headers['x-forwarded-proto'] || 'https';
      const baseOrigin = config.APP_URL || `${proto}://${req.headers.host || 'bookmap-0ror.onrender.com'}`;
      const today = new Date().toISOString().slice(0, 10);
      const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n  <url>\n    <loc>${baseOrigin}/</loc>\n    <lastmod>${today}</lastmod>\n    <changefreq>daily</changefreq>\n    <priority>1.0</priority>\n  </url>\n</urlset>\n`;
      res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'public, max-age=3600' });
      res.end(xml);
      return;
    }

    /* ---------- Yuklangan rasmlar (e'lon, muqova, avatar) ---------- */
    if (method === 'GET' && pathname.startsWith('/uploads/images/')) {
      const safeName = path.basename(pathname);
      if (!/^[a-zA-Z0-9_-]+\.(jpg|png|webp)$/.test(safeName)) {
        return sendJson(res, 404, { error: 'Rasm topilmadi.' });
      }
      const target = path.join(config.IMG_DIR, safeName);
      if (!serveStaticFile(res, target, 'public, max-age=86400')) {
        return sendJson(res, 404, { error: 'Rasm topilmadi.' });
      }
      return;
    }

    /* ---------- Yopiq e-kitob va audio fayllari (faqat vaqtinchalik imzolangan token bilan) ---------- */
    if (method === 'GET' && pathname.startsWith('/api/media/ebook/')) {
      const tok = pathname.slice('/api/media/ebook/'.length);
      const payload = verifyMediaToken(tok);
      if (!payload || payload.kind !== 'ebook' || !payload.file) {
        return sendJson(res, 403, { error: 'Havola muddati tugagan yoki yaroqsiz. Qayta oching.' });
      }
      const target = path.join(config.EBOOK_DIR, path.basename(payload.file));
      if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
        return sendJson(res, 404, { error: 'E-kitob fayli topilmadi.' });
      }
      res.writeHead(200, {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `inline; filename="${path.basename(target)}"`,
        'Cache-Control': 'private, no-store'
      });
      fs.createReadStream(target).pipe(res);
      return;
    }

    if (method === 'GET' && pathname.startsWith('/api/media/audio/')) {
      const tok = pathname.slice('/api/media/audio/'.length);
      const payload = verifyMediaToken(tok);
      if (!payload || payload.kind !== 'audio' || !payload.file) {
        return sendJson(res, 403, { error: 'Audio havolasi muddati tugagan yoki yaroqsiz.' });
      }
      const target = path.join(config.AUDIO_DIR, path.basename(payload.file));
      if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
        return sendJson(res, 404, { error: 'Audio fayl topilmadi.' });
      }
      const ext = path.extname(target).toLowerCase();
      const audioMime = { '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.wav': 'audio/wav', '.ogg': 'audio/ogg' }[ext] || 'audio/mpeg';
      const stat = fs.statSync(target);
      const range = req.headers.range;
      if (range) {
        const parts = range.replace(/bytes=/, '').split('-');
        const start = Math.min(stat.size - 1, Math.max(0, parseInt(parts[0], 10) || 0));
        const end = parts[1] ? Math.min(stat.size - 1, parseInt(parts[1], 10)) : stat.size - 1;
        res.writeHead(206, {
          'Content-Range': `bytes ${start}-${end}/${stat.size}`,
          'Accept-Ranges': 'bytes',
          'Content-Length': (end - start) + 1,
          'Content-Type': audioMime,
          'Cache-Control': 'private, no-store'
        });
        fs.createReadStream(target, { start, end }).pipe(res);
      } else {
        res.writeHead(200, {
          'Accept-Ranges': 'bytes',
          'Content-Length': stat.size,
          'Content-Type': audioMime,
          'Cache-Control': 'private, no-store'
        });
        fs.createReadStream(target).pipe(res);
      }
      return;
    }

    /* ---------- API ---------- */
    if (pathname.startsWith('/api/')) {
      if (!enforceRate(req, res, 'api', 180, 60_000)) return;

      // Health check
      if (method === 'GET' && pathname === '/api/health') {
        return sendJson(res, 200, { ok: true, time: new Date().toISOString() });
      }

      // Ommaviy boshlang'ich holat
      if (method === 'GET' && pathname === '/api/bootstrap') {
        const { lat, lng } = parseCoords(url);
        const me = getAuthUser(req);
        return sendJson(res, 200, {
          user: publicUser(me),
          partners: listPartners(lat, lng),
          offers: listOffers(lat, lng),
          usedBooks: listUsedBooks(false),
          ebooks: listEbooks(),
          stats: getStats(),
          config: {
            commissionRate: config.COMMISSION_RATE,
            defaultLat: config.DEFAULT_LAT,
            defaultLng: config.DEFAULT_LNG,
            telegramBotUsername: config.TELEGRAM_BOT_USERNAME || null,
            telegramEnabled: telegram.isConfigured(),
            aiMode: ai.isGeminiConfigured() ? 'gemini' : 'local',
            maxPdfMb: Math.round(config.MAX_PDF_BYTES / 1024 / 1024),
            maxImageMb: Math.round(config.MAX_IMAGE_BYTES / 1024 / 1024)
          }
        });
      }

      if (method === 'GET' && pathname === '/api/partners') {
        const { lat, lng } = parseCoords(url);
        return sendJson(res, 200, { partners: listPartners(lat, lng) });
      }

      if (method === 'GET' && pathname === '/api/offers') {
        const { lat, lng } = parseCoords(url);
        return sendJson(res, 200, { offers: listOffers(lat, lng) });
      }

      if (method === 'GET' && pathname === '/api/used-books') {
        return sendJson(res, 200, { usedBooks: listUsedBooks(false) });
      }

      /* ---------- AUTH: Talaba ro'yxatdan o'tish va kirish ---------- */
      if (method === 'POST' && pathname === '/api/auth/register') {
        if (!enforceRate(req, res, 'auth', 15, 15 * 60_000)) return;
        const body = await readJsonBody(req);
        const name = cleanText(body.name, 60);
        const tg = normalizeTg(body.tg);
        const password = String(body.password || '');
        const university = cleanText(body.university, 80) || 'Farg‘ona davlat universiteti';

        if (!name || name.length < 2) return sendJson(res, 400, { error: 'Ismingizni kiriting (kamida 2 ta harf).' });
        if (!tg) return sendJson(res, 400, { error: 'To‘g‘ri Telegram username kiriting (masalan: @ali_valiyev).' });
        if (password.length < 6 || password.length > 128) return sendJson(res, 400, { error: 'Parol kamida 6 ta belgidan iborat bo‘lishi kerak.' });

        const existing = db.prepare('SELECT id FROM users WHERE tg_username = ?').get(tg);
        if (existing) return sendJson(res, 409, { error: 'Bu Telegram username allaqachon ro‘yxatdan o‘tgan. “Kirish” bo‘limidan foydalaning.' });

        const hash = hashPassword(password);
        const result = db.prepare(`
          INSERT INTO users (name, username, tg_username, university, role, password_hash)
          VALUES (?, ?, ?, ?, 'student', ?)
        `).run(name, tg.slice(1), tg, university, hash);

        const user = db.prepare('SELECT * FROM users WHERE id = ?').get(result.lastInsertRowid);
        const token = signToken({ sub: user.id, role: user.role });
        setAuthCookie(res, token);
        ws.broadcast('stats_updated', getStats());
        return sendJson(res, 201, { token, user: publicUser(user) });
      }

      if (method === 'POST' && pathname === '/api/auth/login') {
        if (!enforceRate(req, res, 'auth', 20, 15 * 60_000)) return;
        const body = await readJsonBody(req);
        const rawLogin = cleanText(body.login || body.username || body.tg, 50).toLowerCase();
        const password = String(body.password || '');

        if (!rawLogin || !password) return sendJson(res, 400, { error: 'Login va parolni kiriting.' });

        const normalizedNoAt = rawLogin.replace(/^@+/, '');
        const normalizedAt = '@' + normalizedNoAt;
        const user = db.prepare(`
          SELECT * FROM users WHERE lower(username) = ? OR lower(tg_username) = ?
        `).get(normalizedNoAt, normalizedAt);

        if (!user || !verifyPassword(password, user.password_hash)) {
          return sendJson(res, 401, { error: 'Login yoki parol noto‘g‘ri.' });
        }

        const token = signToken({ sub: user.id, role: user.role, partnerId: user.partner_id || null });
        setAuthCookie(res, token);
        return sendJson(res, 200, { token, user: publicUser(user) });
      }

      // Telegram Mini App initData orqali kirish
      if (method === 'POST' && pathname === '/api/auth/telegram-webapp') {
        if (!enforceRate(req, res, 'auth', 30, 15 * 60_000)) return;
        const body = await readJsonBody(req);
        const tgUser = verifyTelegramInitData(body.initData);
        if (!tgUser) {
          return sendJson(res, 401, { error: 'Telegram ma’lumotlarini tasdiqlab bo‘lmadi (TELEGRAM_BOT_TOKEN sozlanganini tekshiring).' });
        }
        const tgId = String(tgUser.id);
        const fullName = cleanText([tgUser.first_name, tgUser.last_name].filter(Boolean).join(' '), 60) || 'Telegram foydalanuvchi';
        const tgUsername = tgUser.username ? '@' + tgUser.username.toLowerCase() : null;

        let user = db.prepare('SELECT * FROM users WHERE tg_id = ?').get(tgId);
        if (!user && tgUsername) {
          user = db.prepare('SELECT * FROM users WHERE lower(tg_username) = ?').get(tgUsername);
          if (user) {
            db.prepare('UPDATE users SET tg_id = ?, tg_chat_id = ? WHERE id = ?').run(tgId, tgId, user.id);
            user = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
          }
        }
        if (!user) {
          const ins = db.prepare(`
            INSERT INTO users (name, username, tg_username, tg_id, tg_chat_id, university, role)
            VALUES (?, ?, ?, ?, ?, 'Farg‘ona davlat universiteti', 'student')
          `).run(fullName, tgUsername ? tgUsername.slice(1) : `tg_${tgId}`, tgUsername, tgId, tgId);
          user = db.prepare('SELECT * FROM users WHERE id = ?').get(ins.lastInsertRowid);
          ws.broadcast('stats_updated', getStats());
        } else if (!user.tg_chat_id) {
          db.prepare('UPDATE users SET tg_chat_id = ? WHERE id = ?').run(tgId, user.id);
          user = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
        }

        const token = signToken({ sub: user.id, role: user.role, partnerId: user.partner_id || null });
        setAuthCookie(res, token);
        return sendJson(res, 200, { token, user: publicUser(user) });
      }

      // Telegram Login Widget orqali kirish
      if (method === 'POST' && pathname === '/api/auth/telegram-widget') {
        if (!enforceRate(req, res, 'auth', 20, 15 * 60_000)) return;
        const body = await readJsonBody(req);
        const tgUser = verifyTelegramLoginWidget(body);
        if (!tgUser) {
          return sendJson(res, 401, { error: 'Telegram Login ma’lumoti haqiqiy emas yoki muddati o‘tgan.' });
        }
        const tgId = String(tgUser.id);
        const fullName = cleanText([tgUser.first_name, tgUser.last_name].filter(Boolean).join(' '), 60) || 'Telegram foydalanuvchi';
        const tgUsername = tgUser.username ? '@' + tgUser.username.toLowerCase() : null;

        let user = db.prepare('SELECT * FROM users WHERE tg_id = ?').get(tgId);
        if (!user) {
          const ins = db.prepare(`
            INSERT INTO users (name, username, tg_username, tg_id, tg_chat_id, university, role)
            VALUES (?, ?, ?, ?, ?, 'Farg‘ona davlat universiteti', 'student')
          `).run(fullName, tgUsername ? tgUsername.slice(1) : `tg_${tgId}`, tgUsername, tgId, tgId);
          user = db.prepare('SELECT * FROM users WHERE id = ?').get(ins.lastInsertRowid);
          ws.broadcast('stats_updated', getStats());
        }
        const token = signToken({ sub: user.id, role: user.role, partnerId: user.partner_id || null });
        setAuthCookie(res, token);
        return sendJson(res, 200, { token, user: publicUser(user) });
      }

      if (method === 'POST' && pathname === '/api/auth/logout') {
        clearAuthCookie(res);
        return sendJson(res, 200, { ok: true });
      }

      if (method === 'GET' && pathname === '/api/auth/me') {
        const user = getAuthUser(req);
        return sendJson(res, 200, { user: publicUser(user) });
      }

      /* ---------- Print fayl yuklash (PDF / Word / PowerPoint) ---------- */
      if (method === 'POST' && pathname === '/api/print/upload') {
        if (!enforceRate(req, res, 'upload', 20, 15 * 60_000)) return;
        const { files } = await parseMultipart(req, config.MAX_PDF_BYTES + 1024 * 1024);
        const f = files.file;
        if (!f) return sendJson(res, 400, { error: 'Fayl tanlanmagan.' });
        if (f.size > config.MAX_PDF_BYTES) {
          return sendJson(res, 413, { error: `Fayl hajmi ${Math.round(config.MAX_PDF_BYTES / 1024 / 1024)} MB dan oshmasligi kerak.` });
        }
        const ext = path.extname(f.originalName || '').toLowerCase();
        const allowedExt = ['.pdf', '.doc', '.docx', '.ppt', '.pptx'];
        if (!allowedExt.includes(ext)) {
          return sendJson(res, 400, { error: 'Faqat PDF, Word (.doc/.docx) yoki PowerPoint (.ppt/.pptx) fayllarini yuklash mumkin.' });
        }
        if (ext === '.pdf' && !isPdfBuffer(f.buffer)) {
          return sendJson(res, 400, { error: 'Yuklangan PDF fayl shikastlangan yoki haqiqiy PDF emas.' });
        }

        let detectedPages = null;
        if (ext === '.pdf') detectedPages = countPdfPages(f.buffer);
        else if (ext === '.docx' || ext === '.pptx') detectedPages = countOfficePages(f.buffer);

        const pages = detectedPages || 1;
        const fileKind = ext === '.pdf' ? 'pdf' : (ext.startsWith('.doc') ? 'word' : 'ppt');
        const storedName = `${Date.now()}_${crypto.randomBytes(10).toString('hex')}${ext}`;
        const fullPath = path.join(config.PDF_DIR, storedName);
        fs.writeFileSync(fullPath, f.buffer, { mode: 0o600 });

        const me = getAuthUser(req);
        const ins = db.prepare(`
          INSERT INTO pdf_uploads (owner_id, stored_name, original_name, file_kind, pages, size_bytes)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run(me ? me.id : null, storedName, cleanText(f.originalName, 120) || `document${ext}`, fileKind, pages, f.size);

        return sendJson(res, 201, {
          uploadId: Number(ins.lastInsertRowid),
          originalName: cleanText(f.originalName, 120) || `document${ext}`,
          fileKind,
          sizeBytes: f.size,
          pages,
          autoDetected: Boolean(detectedPages)
        });
      }

      // Himoyalangan PDF yuklab olish (faqat buyurtma egasi, tegishli bosmaxona yoki moderator)
      if (method === 'GET' && pathname.startsWith('/api/orders/') && pathname.endsWith('/pdf')) {
        const user = requireAuth(req, res);
        if (!user) return;
        const id = toPosInt(pathname.split('/')[3]);
        if (!id) return sendJson(res, 400, { error: 'Noto‘g‘ri buyurtma ID.' });
        const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
        if (!order || !order.pdf_upload_id) return sendJson(res, 404, { error: 'Bu buyurtmada PDF fayl yo‘q.' });

        const allowed =
          user.role === 'admin' ||
          (user.role === 'partner' && user.partner_id === order.partner_id) ||
          (order.customer_id && order.customer_id === user.id);
        if (!allowed) return sendJson(res, 403, { error: 'Bu faylni yuklab olish huquqingiz yo‘q.' });

        const pdf = db.prepare('SELECT * FROM pdf_uploads WHERE id = ?').get(order.pdf_upload_id);
        if (!pdf) return sendJson(res, 404, { error: 'PDF fayl topilmadi.' });
        const fullPath = path.join(config.PDF_DIR, path.basename(pdf.stored_name));
        if (!fs.existsSync(fullPath)) return sendJson(res, 404, { error: 'PDF fayl serverda mavjud emas.' });

        const safeDlName = pdf.original_name.replace(/[^\w.\- ]+/g, '_');
        res.writeHead(200, {
          'Content-Type': 'application/pdf',
          'Content-Disposition': `attachment; filename="${safeDlName}"`,
          'Cache-Control': 'no-store'
        });
        fs.createReadStream(fullPath).pipe(res);
        return;
      }

      /* ---------- Buyurtmalar ---------- */
      if (method === 'POST' && pathname === '/api/orders') {
        if (!enforceRate(req, res, 'orders', 30, 10 * 60_000)) return;
        const body = await readJsonBody(req);
        const me = getAuthUser(req);
        const kind = body.kind;
        if (!['book', 'print', 'used'].includes(kind)) {
          return sendJson(res, 400, { error: 'Buyurtma turi noto‘g‘ri.' });
        }
        const customerName = cleanText(body.customerName || (me ? me.name : ''), 60);
        const customerTg = normalizeTg(body.customerTg || (me ? me.tg_username : '')) || cleanText(body.customerTg, 50);
        if (!customerName || !customerTg) {
          return sendJson(res, 400, { error: 'Ism va Telegram username’ni kiriting.' });
        }

        let item = '';
        let partnerId = '';
        let amount = 0;
        let offerId = null;
        let usedBookId = null;
        let sellerId = null;
        let sellerTg = null;
        let pages = null;
        let copies = 1;
        let duplex = 0;
        let pageRange = 'Hammasi';
        let isColor = 0;
        let binding = null;
        let pdfUploadId = null;
        let partner = null;
        let sellerChatId = null;

        if (kind === 'book') {
          offerId = toPosInt(body.offerId);
          if (!offerId) return sendJson(res, 400, { error: 'Kitob taklifi noto‘g‘ri.' });
          const offer = db.prepare('SELECT * FROM offers WHERE id = ?').get(offerId);
          if (!offer) return sendJson(res, 404, { error: 'Kitob topilmadi.' });
          if (offer.stock <= 0) return sendJson(res, 409, { error: 'Bu kitob hozir tugagan.' });

          const action = body.action === 'Band qilish' ? 'Band qilish' : 'Buyurtma';
          partnerId = offer.store_id;
          partner = db.prepare('SELECT * FROM partners WHERE id = ?').get(partnerId);
          amount = offer.price;
          item = `${offer.title} (1 dona), ${action}`;

          db.prepare(`UPDATE offers SET stock = stock - 1, updated_at = datetime('now') WHERE id = ? AND stock > 0`).run(offer.id);
          ws.broadcast('offers_updated', listOffers());
        } else if (kind === 'used') {
          usedBookId = toPosInt(body.usedBookId);
          if (!usedBookId) return sendJson(res, 400, { error: 'E’lon ID noto‘g‘ri.' });
          const used = db.prepare(`SELECT * FROM used_books WHERE id = ? AND status = 'active'`).get(usedBookId);
          if (!used) return sendJson(res, 409, { error: 'Bu kitob allaqachon band qilingan, sotilgan yoki o‘chirilgan.' });
          if (me && used.seller_id === me.id) return sendJson(res, 400, { error: 'O‘zingizning e’loningizni sotib ola olmaysiz.' });

          const isReserve = body.action === 'reserve';
          partnerId = `U${used.id}`;
          amount = used.price;
          item = `${used.title} (ishlatilgan, 1 dona${isReserve ? ', 24 soat band' : ''})`;
          sellerId = used.seller_id;
          sellerTg = used.seller_tg;
          if (sellerId) {
            const sellerRow = db.prepare('SELECT tg_chat_id FROM users WHERE id = ?').get(sellerId);
            sellerChatId = sellerRow?.tg_chat_id || null;
          }

          if (isReserve) {
            db.prepare(`UPDATE used_books SET status = 'reserved', reserved_by = ?, reserved_until = datetime('now', '+24 hours') WHERE id = ?`).run(me ? me.id : null, used.id);
          } else {
            db.prepare(`UPDATE used_books SET status = 'sold' WHERE id = ?`).run(used.id);
          }
          ws.broadcast('used_updated', listUsedBooks(false));
        } else if (kind === 'print') {
          partnerId = cleanText(body.partnerId, 20);
          partner = db.prepare(`SELECT * FROM partners WHERE id = ? AND kind = 'print'`).get(partnerId);
          if (!partner) return sendJson(res, 404, { error: 'Bosmaxona topilmadi.' });

          pages = toPosInt(body.pages, 1, 5000);
          if (!pages) return sendJson(res, 400, { error: 'Betlar soni 1 dan 5000 gacha bo‘lishi kerak.' });
          copies = toPosInt(body.copies ?? 1, 1, 200) || 1;
          duplex = body.duplex ? 1 : 0;
          pageRange = cleanText(body.pageRange, 40) || 'Hammasi';
          isColor = body.isColor ? 1 : 0;
          const bindMap = { none: { label: 'muqovasiz', price: 0 }, spiral: { label: 'spiral', price: 5000 }, hard: { label: 'qattiq muqova', price: 25000 } };
          const bindKey = bindMap[body.binding] ? body.binding : 'none';
          binding = bindMap[bindKey].label;
          const duplexFactor = duplex ? 0.85 : 1;
          const perCopy = Math.round(pages * partner.per_page * (isColor ? 4 : 1) * duplexFactor + bindMap[bindKey].price);
          amount = perCopy * copies;
          item = `${pages} bet × ${copies} nusxa, A4 ${isColor ? 'rangli' : 'qora-oq'}, ${duplex ? '2 tomonlama' : '1 tomonlama'}, ${binding}`;
          if (pageRange && pageRange !== 'Hammasi') item += ` [${pageRange}]`;

          if (body.pdfUploadId) {
            const uid = toPosInt(body.pdfUploadId);
            const pdf = uid ? db.prepare('SELECT * FROM pdf_uploads WHERE id = ?').get(uid) : null;
            if (pdf) {
              pdfUploadId = pdf.id;
              item += ` (${pdf.original_name})`;
            }
          }
        }

        const orderNo = nextOrderNo();
        const commission = Math.round(amount * config.COMMISSION_RATE / 100);
        const ins = db.prepare(`
          INSERT INTO orders (
            order_no, kind, item, partner_id, offer_id, used_book_id,
            customer_id, customer_name, customer_tg, seller_id, seller_tg,
            amount, commission_amount, pages, copies, duplex, page_range, is_color, binding, pdf_upload_id, status
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Yangi buyurtma')
        `).run(
          orderNo, kind, item, partnerId, offerId, usedBookId,
          me ? me.id : null, customerName, customerTg, sellerId, sellerTg,
          amount, commission, pages, copies, duplex, pageRange, isColor, binding, pdfUploadId
        );

        const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(ins.lastInsertRowid);
        addOrderHistory(order.id, 'Yangi buyurtma', 'Buyurtma yaratildi', customerName);
        ws.broadcast('stats_updated', getStats());
        ws.broadcast('order_created', { orderNo: order.order_no, partnerId: order.partner_id, kind: order.kind }, client => {
          if (!client.user) return false;
          if (client.user.role === 'admin') return true;
          if (client.user.role === 'partner' && client.user.partnerId === order.partner_id) return true;
          if (sellerId && client.user.id === sellerId) return true;
          return false;
        });

        telegram.notifyNewOrder({ order, partner, sellerChatId }).catch(() => {});

        return sendJson(res, 201, {
          order: {
            id: order.id,
            no: order.order_no,
            kind: order.kind,
            item: order.item,
            partnerId: order.partner_id,
            amount: order.amount,
            status: order.status
          }
        });
      }

      /* ---------- Buyurtmani bekor qilish (foydalanuvchi) ---------- */
      if (method === 'POST' && pathname.match(/^\/api\/orders\/\d+\/cancel$/)) {
        const user = requireAuth(req, res);
        if (!user) return;
        const id = toPosInt(pathname.split('/')[3]);
        const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
        if (!order) return sendJson(res, 404, { error: 'Buyurtma topilmadi.' });
        if (user.role !== 'admin' && order.customer_id !== user.id) {
          return sendJson(res, 403, { error: 'Faqat o‘zingizning buyurtmangizni bekor qila olasiz.' });
        }
        if (order.status !== 'Yangi buyurtma') {
          return sendJson(res, 409, { error: 'Qabul qilingan yoki tayyor buyurtmani bekor qilib bo‘lmaydi.' });
        }

        db.prepare(`UPDATE orders SET status = 'Bekor qilindi', updated_at = datetime('now') WHERE id = ?`).run(order.id);
        addOrderHistory(order.id, 'Bekor qilindi', 'Buyurtmachi tomonidan bekor qilindi', user.name);

        if (order.kind === 'book' && order.offer_id) {
          db.prepare(`UPDATE offers SET stock = stock + 1, updated_at = datetime('now') WHERE id = ?`).run(order.offer_id);
          ws.broadcast('offers_updated', listOffers());
        } else if (order.kind === 'used' && order.used_book_id) {
          db.prepare(`UPDATE used_books SET status = 'active', reserved_by = NULL, reserved_until = NULL WHERE id = ? AND status IN ('reserved', 'sold')`).run(order.used_book_id);
          ws.broadcast('used_updated', listUsedBooks(false));
        }

        ws.broadcast('order_updated', { id: order.id, no: order.order_no, status: 'Bekor qilindi', partnerId: order.partner_id });
        return sendJson(res, 200, { ok: true, status: 'Bekor qilindi' });
      }

      /* ---------- Talabaning o'z e'lonlari va buyurtmalari ---------- */
      if (method === 'GET' && pathname === '/api/my/overview') {
        const user = requireAuth(req, res);
        if (!user) return;
        const myListings = db.prepare(`
          SELECT id, title, author, orig_price AS orig, price, condition AS cond, place,
                 image_path AS imagePath, status, reserved_until AS reservedUntil, created_at AS createdAt
          FROM used_books WHERE seller_id = ? ORDER BY id DESC
        `).all(user.id);
        const mySales = db.prepare(`
          SELECT id, order_no AS no, item, amount, customer_name AS customerName, customer_tg AS customerTg, status, created_at AS createdAt
          FROM orders WHERE seller_id = ? ORDER BY id DESC
        `).all(user.id);
        const histStmt = db.prepare(`SELECT status, note, changed_by AS changedBy, created_at AS createdAt FROM order_history WHERE order_id = ? ORDER BY id ASC`);
        const myPurchases = db.prepare(`
          SELECT o.id, o.order_no AS no, o.kind, o.item, o.amount, o.partner_id AS partnerId,
                 o.status, o.pdf_upload_id AS pdfUploadId, o.created_at AS createdAt,
                 p.name AS partnerName
          FROM orders o
          LEFT JOIN partners p ON p.id = o.partner_id
          WHERE o.customer_id = ? ORDER BY o.id DESC
        `).all(user.id).map(o => ({ ...o, history: histStmt.all(o.id) }));
        return sendJson(res, 200, { myListings, mySales, myPurchases });
      }

      /* ---------- Foydalanuvchi e'lonlari (rasm yuklash + yaratish + o'chirish) ---------- */
      if (method === 'POST' && pathname === '/api/used-books') {
        if (!enforceRate(req, res, 'upload', 20, 15 * 60_000)) return;
        const user = requireAuth(req, res);
        if (!user) return;

        let fields = {};
        let imagePath = null;
        const ct = req.headers['content-type'] || '';
        if (ct.includes('multipart/form-data')) {
          const parsed = await parseMultipart(req, config.MAX_IMAGE_BYTES + 1024 * 1024);
          fields = parsed.fields;
          const img = parsed.files.image;
          if (img && img.size > 0) {
            if (img.size > config.MAX_IMAGE_BYTES) {
              return sendJson(res, 413, { error: `Rasm hajmi ${Math.round(config.MAX_IMAGE_BYTES / 1024 / 1024)} MB dan oshmasligi kerak.` });
            }
            const ext = detectImageExt(img.buffer);
            if (!ext) {
              return sendJson(res, 400, { error: 'Rasm faqat JPG, PNG yoki WebP formatida bo‘lishi kerak.' });
            }
            const name = `${Date.now()}_${crypto.randomBytes(8).toString('hex')}${ext}`;
            fs.writeFileSync(path.join(config.IMG_DIR, name), img.buffer, { mode: 0o644 });
            imagePath = `/uploads/images/${name}`;
          }
        } else {
          fields = await readJsonBody(req);
        }

        const title = cleanText(fields.title, 80);
        const author = cleanText(fields.author, 60) || 'Muallif ko‘rsatilmagan';
        const orig = toPosInt(fields.orig, 1, 50_000_000);
        const price = toPosInt(fields.price, 1, 50_000_000);
        const condAllowed = ['Yangi kabi', 'Yaxshi', 'Qoniqarli'];
        const cond = condAllowed.includes(fields.cond) ? fields.cond : 'Yaxshi';
        const place = cleanText(fields.place, 60) || user.university || 'Farg‘ona shahri';

        if (!title || !orig || !price) {
          return sendJson(res, 400, { error: 'Kitob nomi, asl narxi va sotuv narxini to‘g‘ri kiriting.' });
        }
        if (price >= orig) {
          return sendJson(res, 400, { error: 'Sotuv narxi asl narxdan past bo‘lishi kerak.' });
        }

        const ins = db.prepare(`
          INSERT INTO used_books (title, author, seller_id, seller_name, seller_tg, orig_price, price, condition, place, image_path)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(title, author, user.id, user.name, user.tg_username || ('@' + (user.username || 'user')), orig, price, cond, place, imagePath);

        const list = listUsedBooks(false);
        ws.broadcast('used_updated', list);
        ws.broadcast('stats_updated', getStats());
        return sendJson(res, 201, { id: Number(ins.lastInsertRowid), usedBooks: list });
      }

      // E'lonni tahrirlash (faqat egasi yoki admin)
      if (method === 'PATCH' && pathname.match(/^\/api\/used-books\/\d+$/)) {
        const user = requireAuth(req, res);
        if (!user) return;
        const id = toPosInt(pathname.split('/')[3]);
        const row = db.prepare('SELECT * FROM used_books WHERE id = ?').get(id);
        if (!row) return sendJson(res, 404, { error: 'E’lon topilmadi.' });
        if (user.role !== 'admin' && row.seller_id !== user.id) {
          return sendJson(res, 403, { error: 'Faqat o‘zingizning e’loningizni tahrirlay olasiz.' });
        }
        const body = await readJsonBody(req);
        const title = cleanText(body.title, 80) || row.title;
        const author = cleanText(body.author, 60) || row.author;
        const orig = toPosInt(body.orig, 1, 50_000_000) || row.orig_price;
        const price = toPosInt(body.price, 1, 50_000_000) || row.price;
        if (price >= orig) return sendJson(res, 400, { error: 'Sotuv narxi asl narxdan past bo‘lishi kerak.' });
        const condAllowed = ['Yangi kabi', 'Yaxshi', 'Qoniqarli'];
        const cond = condAllowed.includes(body.cond) ? body.cond : row.condition;
        const place = cleanText(body.place, 60) || row.place;

        db.prepare(`
          UPDATE used_books SET title = ?, author = ?, orig_price = ?, price = ?, condition = ?, place = ?
          WHERE id = ?
        `).run(title, author, orig, price, cond, place, id);
        const list = listUsedBooks(false);
        ws.broadcast('used_updated', list);
        return sendJson(res, 200, { ok: true, usedBooks: list });
      }

      if (method === 'DELETE' && pathname.startsWith('/api/used-books/')) {
        const user = requireAuth(req, res);
        if (!user) return;
        const id = toPosInt(pathname.split('/')[3]);
        if (!id) return sendJson(res, 400, { error: 'Noto‘g‘ri e’lon ID.' });
        const row = db.prepare('SELECT * FROM used_books WHERE id = ?').get(id);
        if (!row) return sendJson(res, 404, { error: 'E’lon topilmadi.' });
        if (user.role !== 'admin' && row.seller_id !== user.id) {
          return sendJson(res, 403, { error: 'Faqat o‘zingizning e’loningizni o‘chira olasiz.' });
        }
        db.prepare(`UPDATE used_books SET status = 'removed' WHERE id = ?`).run(id);
        const list = listUsedBooks(false);
        ws.broadcast('used_updated', list);
        ws.broadcast('stats_updated', getStats());
        return sendJson(res, 200, { ok: true, usedBooks: list });
      }

      // E'lon ustidan shikoyat yuborish
      if (method === 'POST' && pathname.match(/^\/api\/used-books\/\d+\/report$/)) {
        if (!enforceRate(req, res, 'report', 10, 15 * 60_000)) return;
        const id = toPosInt(pathname.split('/')[3]);
        const book = db.prepare(`SELECT * FROM used_books WHERE id = ? AND status = 'active'`).get(id);
        if (!book) return sendJson(res, 404, { error: 'E’lon topilmadi.' });
        const body = await readJsonBody(req);
        const reason = cleanText(body.reason, 80);
        const details = cleanText(body.details, 300);
        if (!reason) return sendJson(res, 400, { error: 'Shikoyat sababini tanlang.' });

        const me = getAuthUser(req);
        const ins = db.prepare(`
          INSERT INTO reports (used_book_id, reporter_id, reporter_label, reason, details)
          VALUES (?, ?, ?, ?, ?)
        `).run(id, me ? me.id : null, me ? (me.tg_username || me.name) : 'Mehmon', reason, details);

        const report = db.prepare('SELECT * FROM reports WHERE id = ?').get(ins.lastInsertRowid);
        ws.broadcast('stats_updated', getStats());
        telegram.notifyReportToAdmin({ report, usedBook: book }).catch(() => {});
        return sendJson(res, 201, { ok: true, reportId: report.id });
      }

      // Sotuvchi o'z savdo buyurtmasining holatini yangilashi
      if (method === 'PATCH' && pathname.match(/^\/api\/orders\/\d+\/status$/)) {
        const user = requireAuth(req, res);
        if (!user) return;
        const id = toPosInt(pathname.split('/')[3]);
        const body = await readJsonBody(req);
        const allowedStatuses = ['Yangi buyurtma', 'Qabul qilindi', 'Tayyor', 'Topshirildi', 'Bekor qilindi'];
        if (!allowedStatuses.includes(body.status)) {
          return sendJson(res, 400, { error: 'Buyurtma holati noto‘g‘ri.' });
        }
        const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(id);
        if (!order) return sendJson(res, 404, { error: 'Buyurtma topilmadi.' });

        const allowed =
          user.role === 'admin' ||
          (user.role === 'partner' && user.partner_id === order.partner_id) ||
          (order.seller_id && order.seller_id === user.id);
        if (!allowed) return sendJson(res, 403, { error: 'Bu buyurtmani yangilash huquqingiz yo‘q.' });

        db.prepare(`UPDATE orders SET status = ?, updated_at = datetime('now') WHERE id = ?`).run(body.status, id);
        addOrderHistory(id, body.status, cleanText(body.note, 120) || 'Holat yangilandi', user.name);
        const updated = db.prepare('SELECT * FROM orders WHERE id = ?').get(id);

        let partnerName = order.seller_tg ? `Sotuvchi (${order.seller_tg})` : order.partner_id;
        if (!order.seller_tg) {
          const p = db.prepare('SELECT name, place FROM partners WHERE id = ?').get(order.partner_id);
          if (p) partnerName = `${p.name} (${p.place})`;
        }

        if (order.customer_id) {
          const student = db.prepare('SELECT tg_chat_id FROM users WHERE id = ?').get(order.customer_id);
          telegram.notifyOrderStatus({ order: updated, partnerName, studentChatId: student?.tg_chat_id }).catch(() => {});
        }
        ws.broadcast('order_updated', { id: updated.id, no: updated.order_no, status: updated.status, partnerId: updated.partner_id }, client => {
          if (!client.user) return false;
          return client.user.role === 'admin' ||
            client.user.partnerId === updated.partner_id ||
            client.user.id === updated.customer_id ||
            client.user.id === updated.seller_id;
        });

        return sendJson(res, 200, { ok: true, status: updated.status });
      }

      /* ---------- Hamkor kabineti (faqat o'z ma'lumoti!) ---------- */
      if (method === 'GET' && pathname === '/api/partner/dashboard') {
        const user = requireRole(req, res, ['partner', 'admin']);
        if (!user) return;
        const targetPartnerId = user.role === 'admin' && url.searchParams.get('partnerId')
          ? cleanText(url.searchParams.get('partnerId'), 20)
          : user.partner_id;
        if (!targetPartnerId) {
          return sendJson(res, 400, { error: 'Hamkor tanlanmagan.' });
        }
        const partner = db.prepare('SELECT id, kind, name, place, address, lat, lng, per_page AS perPage, hours, rating, tg_chat_id AS tgChatId FROM partners WHERE id = ?').get(targetPartnerId);
        if (!partner) return sendJson(res, 404, { error: 'Hamkor topilmadi.' });

        const offers = partner.kind === 'store'
          ? db.prepare('SELECT id, title, author, price, stock, updated_at AS updatedAt FROM offers WHERE store_id = ? ORDER BY id DESC').all(partner.id)
          : [];
        const orders = db.prepare(`
          SELECT id, order_no AS no, kind, item, customer_name AS customerName, customer_tg AS customerTg,
                 amount, commission_amount AS commissionAmount, pdf_upload_id AS pdfUploadId, status, created_at AS createdAt
          FROM orders WHERE partner_id = ? ORDER BY id DESC
        `).all(partner.id);
        const totalSum = orders.reduce((acc, o) => acc + o.amount, 0);
        const totalCommission = orders.reduce((acc, o) => acc + o.commissionAmount, 0);

        return sendJson(res, 200, {
          partner,
          offers,
          orders,
          kpis: { count: orders.length, totalSum, totalCommission, commissionRate: config.COMMISSION_RATE },
          allPartners: user.role === 'admin' ? listPartners() : null
        });
      }

      // Bosmaxona sozlamalarini yangilash
      if (method === 'PATCH' && pathname === '/api/partner/print-settings') {
        const user = requireRole(req, res, ['partner', 'admin']);
        if (!user) return;
        const body = await readJsonBody(req);
        const targetId = user.role === 'admin' && body.partnerId ? cleanText(body.partnerId, 20) : user.partner_id;
        const partner = db.prepare(`SELECT * FROM partners WHERE id = ? AND kind = 'print'`).get(targetId);
        if (!partner) return sendJson(res, 404, { error: 'Bosmaxona topilmadi.' });

        const perPage = toPosInt(body.perPage, 1, 100_000);
        const hours = toPosInt(body.hours, 1, 240);
        if (!perPage || !hours) return sendJson(res, 400, { error: 'Bir bet narxi va soat 0 dan katta butun son bo‘lishi kerak.' });

        const tgChatId = body.tgChatId !== undefined ? (cleanText(body.tgChatId, 30).replace(/[^0-9-]/g, '') || null) : partner.tg_chat_id;
        db.prepare('UPDATE partners SET per_page = ?, hours = ?, tg_chat_id = ? WHERE id = ?').run(perPage, hours, tgChatId, partner.id);

        ws.broadcast('partners_updated', listPartners());
        return sendJson(res, 200, { ok: true, partners: listPartners() });
      }

      // Hamkor Telegram Chat ID sini saqlash (kitob do'koni uchun ham)
      if (method === 'PATCH' && pathname === '/api/partner/settings') {
        const user = requireRole(req, res, ['partner', 'admin']);
        if (!user) return;
        const body = await readJsonBody(req);
        const targetId = user.role === 'admin' && body.partnerId ? cleanText(body.partnerId, 20) : user.partner_id;
        const partner = db.prepare('SELECT * FROM partners WHERE id = ?').get(targetId);
        if (!partner) return sendJson(res, 404, { error: 'Hamkor topilmadi.' });

        const tgChatId = cleanText(body.tgChatId, 30).replace(/[^0-9-]/g, '') || null;
        const address = body.address !== undefined ? cleanText(body.address, 140) : partner.address;
        db.prepare('UPDATE partners SET tg_chat_id = ?, address = ? WHERE id = ?').run(tgChatId, address, partner.id);
        ws.broadcast('partners_updated', listPartners());
        return sendJson(res, 200, { ok: true });
      }

      // Do'kon kitob qo'shishi
      if (method === 'POST' && pathname === '/api/partner/offers') {
        const user = requireRole(req, res, ['partner', 'admin']);
        if (!user) return;
        const body = await readJsonBody(req);
        const storeId = user.role === 'admin' && body.storeId ? cleanText(body.storeId, 20) : user.partner_id;
        const store = db.prepare(`SELECT * FROM partners WHERE id = ? AND kind = 'store'`).get(storeId);
        if (!store) return sendJson(res, 404, { error: 'Kitob do‘koni topilmadi.' });

        const title = cleanText(body.title, 80);
        const author = cleanText(body.author, 60) || 'Muallif ko‘rsatilmagan';
        const price = toPosInt(body.price, 1, 50_000_000);
        const stock = toPosInt(body.stock, 0, 100_000);
        if (!title || !price || stock === null) {
          return sendJson(res, 400, { error: 'Nom, narx va sonini to‘g‘ri kiriting.' });
        }

        const ins = db.prepare(`INSERT INTO offers (title, author, store_id, price, stock) VALUES (?, ?, ?, ?, ?)`).run(title, author, store.id, price, stock);
        ws.broadcast('offers_updated', listOffers());
        return sendJson(res, 201, { id: Number(ins.lastInsertRowid), offers: listOffers() });
      }

      // Do'kon kitob narxi/qoldig'ini yangilashi
      if (method === 'PATCH' && pathname.match(/^\/api\/partner\/offers\/\d+$/)) {
        const user = requireRole(req, res, ['partner', 'admin']);
        if (!user) return;
        const id = toPosInt(pathname.split('/')[4]);
        const offer = db.prepare('SELECT * FROM offers WHERE id = ?').get(id);
        if (!offer) return sendJson(res, 404, { error: 'Kitob topilmadi.' });
        if (user.role !== 'admin' && offer.store_id !== user.partner_id) {
          return sendJson(res, 403, { error: 'Faqat o‘z do‘koningizdagi kitobni tahrirlay olasiz.' });
        }
        const body = await readJsonBody(req);
        const price = toPosInt(body.price, 1, 50_000_000);
        const stock = toPosInt(body.stock, 0, 100_000);
        if (!price || stock === null) {
          return sendJson(res, 400, { error: 'Narx 0 dan katta, qoldiq 0 yoki undan katta butun son bo‘lishi kerak.' });
        }
        db.prepare(`UPDATE offers SET price = ?, stock = ?, updated_at = datetime('now') WHERE id = ?`).run(price, stock, id);
        ws.broadcast('offers_updated', listOffers());
        return sendJson(res, 200, { ok: true });
      }

      /* ---------- Foydalanuvchi profili, javonlar, progress, statistika ---------- */
      if (method === 'GET' && pathname === '/api/profile') {
        const user = requireAuth(req, res);
        if (!user) return;
        ensureSystemShelves(user.id);

        const progress = db.prepare(`
          SELECT rp.ebook_id AS ebookId, rp.chapter_id AS chapterId, rp.page_no AS pageNo,
                 rp.audio_sec AS audioSec, rp.completed, rp.completed_at AS completedAt, rp.updated_at AS updatedAt,
                 e.title, e.author, e.color, e.cover_path AS coverPath, e.cat
          FROM reading_progress rp
          JOIN ebooks e ON e.id = rp.ebook_id
          WHERE rp.user_id = ?
          ORDER BY rp.updated_at DESC
        `).all(user.id);

        const shelves = db.prepare(`
          SELECT id, name, is_public AS isPublic, is_system AS isSystem, system_key AS systemKey
          FROM shelves WHERE user_id = ? ORDER BY is_system DESC, id ASC
        `).all(user.id);
        const shelfItemStmt = db.prepare(`SELECT ebook_id AS ebookId FROM shelf_items WHERE shelf_id = ?`);
        const shelvesFull = shelves.map(s => ({
          ...s,
          ebookIds: shelfItemStmt.all(s.id).map(x => x.ebookId)
        }));

        const bookmarks = db.prepare(`
          SELECT b.id, b.ebook_id AS ebookId, b.chapter_id AS chapterId, b.page_no AS pageNo,
                 b.audio_sec AS audioSec, b.note, b.created_at AS createdAt, e.title AS ebookTitle
          FROM bookmarks b
          JOIN ebooks e ON e.id = b.ebook_id
          WHERE b.user_id = ? ORDER BY b.id DESC LIMIT 50
        `).all(user.id);

        const totalMinutes = db.prepare(`SELECT COALESCE(SUM(minutes), 0) AS m FROM reading_sessions WHERE user_id = ?`).get(user.id).m;
        const weekMinutes = db.prepare(`SELECT COALESCE(SUM(minutes), 0) AS m FROM reading_sessions WHERE user_id = ? AND activity_date >= date('now', '-6 days')`).get(user.id).m;
        const daysRows = db.prepare(`SELECT DISTINCT activity_date AS d FROM reading_sessions WHERE user_id = ? ORDER BY activity_date DESC LIMIT 60`).all(user.id);
        let streak = 0;
        if (daysRows.length) {
          const today = new Date().toISOString().slice(0, 10);
          const yesterday = new Date(Date.now() - 86400_000).toISOString().slice(0, 10);
          let cursor = daysRows[0].d === today ? today : (daysRows[0].d === yesterday ? yesterday : null);
          const daySet = new Set(daysRows.map(x => x.d));
          while (cursor && daySet.has(cursor)) {
            streak += 1;
            const prev = new Date(new Date(cursor + 'T00:00:00Z').getTime() - 86400_000);
            cursor = prev.toISOString().slice(0, 10);
          }
        }

        return sendJson(res, 200, {
          user: publicUser(user),
          progress,
          shelves: shelvesFull,
          bookmarks,
          stats: {
            totalMinutes,
            weekMinutes,
            streakDays: streak,
            completedCount: progress.filter(p => p.completed).length,
            readingCount: progress.filter(p => !p.completed).length
          }
        });
      }

      if (method === 'PATCH' && pathname === '/api/profile') {
        const user = requireAuth(req, res);
        if (!user) return;
        let fields = {};
        let avatarPath = user.avatar_path;
        const ct = req.headers['content-type'] || '';
        if (ct.includes('multipart/form-data')) {
          const parsed = await parseMultipart(req, config.MAX_IMAGE_BYTES + 1024 * 1024);
          fields = parsed.fields;
          const img = parsed.files.avatar;
          if (img && img.size > 0) {
            if (img.size > config.MAX_IMAGE_BYTES) {
              return sendJson(res, 413, { error: `Rasm hajmi ${Math.round(config.MAX_IMAGE_BYTES / 1024 / 1024)} MB dan oshmasligi kerak.` });
            }
            const ext = detectImageExt(img.buffer);
            if (!ext) return sendJson(res, 400, { error: 'Rasm faqat JPG, PNG yoki WebP formatida bo‘lishi kerak.' });
            const name = `av_${user.id}_${Date.now()}${ext}`;
            fs.writeFileSync(path.join(config.IMG_DIR, name), img.buffer, { mode: 0o644 });
            avatarPath = `/uploads/images/${name}`;
          }
        } else {
          fields = await readJsonBody(req);
        }

        const name = cleanText(fields.name, 60) || user.name;
        const university = cleanText(fields.university, 80) || user.university;
        db.prepare(`UPDATE users SET name = ?, university = ?, avatar_path = ? WHERE id = ?`).run(name, university, avatarPath, user.id);
        const updated = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
        return sendJson(res, 200, { user: publicUser(updated) });
      }

      /* ---------- Yopiq e-kitob/audio vaqtinchalik havolalari ---------- */
      if (method === 'POST' && pathname.match(/^\/api\/ebooks\/[^/]+\/access$/)) {
        const user = requireAuth(req, res);
        if (!user) return;
        const id = cleanText(decodeURIComponent(pathname.split('/')[3]), 60);
        const eb = db.prepare(`SELECT * FROM ebooks WHERE id = ?`).get(id);
        if (!eb || (eb.status !== 'published' && user.role !== 'admin')) {
          return sendJson(res, 404, { error: 'Kitob topilmadi.' });
        }
        db.prepare(`UPDATE ebooks SET views_count = views_count + 1 WHERE id = ?`).run(id);
        const chapters = db.prepare(`SELECT id, chapter_no AS chapterNo, title, audio_path AS audioPath, duration_sec AS durationSec, text_content AS textContent FROM ebook_chapters WHERE ebook_id = ? ORDER BY chapter_no ASC, id ASC`).all(id);
        const makeMediaUrl = (kind, rawPath) => {
          if (!rawPath) return null;
          if (/^https?:\/\//i.test(rawPath)) return rawPath;
          const prefix = kind === 'ebook' ? '/api/media/ebook/' : '/api/media/audio/';
          return prefix + signMediaToken({ kind, uid: user.id, file: path.basename(rawPath) }, 900);
        };
        const pdfUrl = makeMediaUrl('ebook', eb.pdf_path);
        const audioUrl = makeMediaUrl('audio', eb.audio_path);
        const chOut = chapters.map(c => ({
          id: c.id,
          chapterNo: c.chapterNo,
          title: c.title,
          durationSec: c.durationSec,
          textContent: c.textContent,
          audioUrl: makeMediaUrl('audio', c.audioPath)
        }));
        return sendJson(res, 200, { pdfUrl, audioUrl, chapters: chOut });
      }

      /* ---------- O'qish / tinglash holati va statistika ---------- */
      if (method === 'POST' && pathname.match(/^\/api\/ebooks\/[^/]+\/progress$/)) {
        const user = requireAuth(req, res);
        if (!user) return;
        const ebookId = cleanText(decodeURIComponent(pathname.split('/')[3]), 60);
        const eb = db.prepare('SELECT id FROM ebooks WHERE id = ?').get(ebookId);
        if (!eb) return sendJson(res, 404, { error: 'E-kitob topilmadi.' });
        const body = await readJsonBody(req);
        const chapterId = body.chapterId ? toPosInt(body.chapterId) : null;
        const pageNo = Math.max(1, parseInt(body.pageNo, 10) || 1);
        const audioSec = Math.max(0, Math.floor(Number(body.audioSec) || 0));
        const completed = body.completed ? 1 : 0;
        const minutesSpent = Math.min(120, Math.max(0, Math.floor(Number(body.minutesSpent) || 0)));

        db.prepare(`
          INSERT INTO reading_progress (user_id, ebook_id, chapter_id, page_no, audio_sec, completed, completed_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, CASE WHEN ? = 1 THEN datetime('now') ELSE NULL END, datetime('now'))
          ON CONFLICT(user_id, ebook_id) DO UPDATE SET
            chapter_id = excluded.chapter_id,
            page_no = excluded.page_no,
            audio_sec = excluded.audio_sec,
            completed = CASE WHEN excluded.completed = 1 THEN 1 ELSE reading_progress.completed END,
            completed_at = CASE WHEN excluded.completed = 1 AND reading_progress.completed_at IS NULL THEN datetime('now') ELSE reading_progress.completed_at END,
            updated_at = datetime('now')
        `).run(user.id, ebookId, chapterId, pageNo, audioSec, completed, completed);

        if (minutesSpent > 0) {
          db.prepare(`INSERT INTO reading_sessions (user_id, ebook_id, minutes) VALUES (?, ?, ?)`).run(user.id, ebookId, minutesSpent);
        }
        return sendJson(res, 200, { ok: true });
      }

      /* ---------- Javonlar va xatcho'plar ---------- */
      if (method === 'POST' && pathname === '/api/shelves') {
        const user = requireAuth(req, res);
        if (!user) return;
        const body = await readJsonBody(req);
        const name = cleanText(body.name, 40);
        if (!name) return sendJson(res, 400, { error: 'Javon nomini kiriting.' });
        const isPublic = body.isPublic ? 1 : 0;
        const ins = db.prepare(`INSERT INTO shelves (user_id, name, is_public, is_system) VALUES (?, ?, ?, 0)`).run(user.id, name, isPublic);
        return sendJson(res, 201, { id: Number(ins.lastInsertRowid), name, isPublic });
      }

      if (method === 'DELETE' && pathname.match(/^\/api\/shelves\/\d+$/)) {
        const user = requireAuth(req, res);
        if (!user) return;
        const id = toPosInt(pathname.split('/')[3]);
        const sh = db.prepare('SELECT * FROM shelves WHERE id = ? AND user_id = ?').get(id, user.id);
        if (!sh) return sendJson(res, 404, { error: 'Javon topilmadi.' });
        if (sh.is_system) return sendJson(res, 400, { error: 'Asosiy javonlarni o‘chirib bo‘lmaydi.' });
        db.prepare('DELETE FROM shelves WHERE id = ?').run(id);
        return sendJson(res, 200, { ok: true });
      }

      if (method === 'POST' && pathname.match(/^\/api\/shelves\/\d+\/items$/)) {
        const user = requireAuth(req, res);
        if (!user) return;
        const shelfId = toPosInt(pathname.split('/')[3]);
        const sh = db.prepare('SELECT * FROM shelves WHERE id = ? AND user_id = ?').get(shelfId, user.id);
        if (!sh) return sendJson(res, 404, { error: 'Javon topilmadi.' });
        const body = await readJsonBody(req);
        const ebookId = cleanText(body.ebookId, 60);
        const exists = db.prepare('SELECT 1 FROM shelf_items WHERE shelf_id = ? AND ebook_id = ?').get(shelfId, ebookId);
        if (exists) {
          db.prepare('DELETE FROM shelf_items WHERE shelf_id = ? AND ebook_id = ?').run(shelfId, ebookId);
          return sendJson(res, 200, { added: false });
        }
        db.prepare('INSERT OR IGNORE INTO shelf_items (shelf_id, ebook_id) VALUES (?, ?)').run(shelfId, ebookId);
        return sendJson(res, 200, { added: true });
      }

      if (method === 'POST' && pathname.match(/^\/api\/ebooks\/[^/]+\/bookmarks$/)) {
        const user = requireAuth(req, res);
        if (!user) return;
        const ebookId = cleanText(decodeURIComponent(pathname.split('/')[3]), 60);
        const body = await readJsonBody(req);
        const chapterId = body.chapterId ? toPosInt(body.chapterId) : null;
        const pageNo = Math.max(1, parseInt(body.pageNo, 10) || 1);
        const audioSec = Math.max(0, Math.floor(Number(body.audioSec) || 0));
        const note = cleanText(body.note, 140) || 'Xatcho‘p';
        const ins = db.prepare(`INSERT INTO bookmarks (user_id, ebook_id, chapter_id, page_no, audio_sec, note) VALUES (?, ?, ?, ?, ?, ?)`).run(user.id, ebookId, chapterId, pageNo, audioSec, note);
        return sendJson(res, 201, { id: Number(ins.lastInsertRowid) });
      }

      if (method === 'DELETE' && pathname.match(/^\/api\/bookmarks\/\d+$/)) {
        const user = requireAuth(req, res);
        if (!user) return;
        const id = toPosInt(pathname.split('/')[3]);
        db.prepare('DELETE FROM bookmarks WHERE id = ? AND user_id = ?').run(id, user.id);
        return sendJson(res, 200, { ok: true });
      }

      /* ---------- Hamkor bo'lish uchun ariza ---------- */
      if (method === 'POST' && pathname === '/api/partner-applications') {
        if (!enforceRate(req, res, 'partner_app', 8, 15 * 60_000)) return;
        const body = await readJsonBody(req);
        const kind = body.kind === 'print' ? 'print' : 'store';
        const name = cleanText(body.name, 70);
        const place = cleanText(body.place, 60);
        const address = cleanText(body.address, 140);
        const contactName = cleanText(body.contactName, 60);
        const tgUsername = normalizeTg(body.tgUsername);
        const phone = cleanText(body.phone, 30);
        const desiredLogin = cleanText(body.desiredLogin, 30).toLowerCase().replace(/[^a-z0-9_]/g, '');
        const password = String(body.password || '');
        const perPage = toPosInt(body.perPage || 300, 50, 50000) || 300;
        const hours = toPosInt(body.hours || 4, 1, 168) || 4;
        const lat = Number.isFinite(Number(body.lat)) ? Number(body.lat) : config.DEFAULT_LAT;
        const lng = Number.isFinite(Number(body.lng)) ? Number(body.lng) : config.DEFAULT_LNG;

        if (!name || !place || !address || !contactName || !tgUsername) {
          return sendJson(res, 400, { error: 'Do‘kon/bosmaxona nomi, hudud, manzil, aloqa ismi va Telegram username’ni kiriting.' });
        }
        if (desiredLogin.length < 3) {
          return sendJson(res, 400, { error: 'Login kamida 3 ta lotin harfi yoki raqamdan iborat bo‘lsin.' });
        }
        if (password.length < 6) {
          return sendJson(res, 400, { error: 'Parol kamida 6 ta belgi bo‘lsin.' });
        }
        const existsUser = db.prepare('SELECT id FROM users WHERE lower(username) = ?').get(desiredLogin);
        if (existsUser) {
          return sendJson(res, 409, { error: 'Bu login band. Boshqa login tanlang.' });
        }

        const ins = db.prepare(`
          INSERT INTO partner_applications (kind, name, place, address, lat, lng, per_page, hours, contact_name, tg_username, phone, desired_login, password_hash)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(kind, name, place, address, lat, lng, perPage, hours, contactName, tgUsername, phone, desiredLogin, hashPassword(password));

        ws.broadcast('stats_updated', getStats());
        if (config.TELEGRAM_ADMIN_CHAT_ID) {
          telegram.sendTelegramMessage(
            config.TELEGRAM_ADMIN_CHAT_ID,
            `🤝 Yangi hamkor arizasi #${ins.lastInsertRowid}\nNomi: ${name} (${kind === 'print' ? 'Bosmaxona' : 'Kitob do‘koni'})\nManzil: ${address}\nAloqa: ${contactName} (${tgUsername} ${phone})`
          ).catch(() => {});
        }
        return sendJson(res, 201, { ok: true, id: Number(ins.lastInsertRowid) });
      }

      /* ---------- Moderator panel (faqat admin) ---------- */
      if (method === 'GET' && pathname === '/api/admin/dashboard') {
        const user = requireRole(req, res, ['admin']);
        if (!user) return;
        const reports = db.prepare(`
          SELECT r.id, r.used_book_id AS usedBookId, r.reporter_label AS reporter, r.reason, r.details,
                 r.status, r.created_at AS createdAt,
                 u.title AS bookTitle, u.seller_name AS sellerName, u.seller_tg AS sellerTg,
                 u.price, u.status AS bookStatus, u.image_path AS imagePath
          FROM reports r
          JOIN used_books u ON u.id = r.used_book_id
          ORDER BY CASE WHEN r.status = 'open' THEN 0 ELSE 1 END, r.id DESC
        `).all();
        const usedBooks = listUsedBooks(true);
        const applications = db.prepare(`
          SELECT id, kind, name, place, address, per_page AS perPage, hours, contact_name AS contactName,
                 tg_username AS tgUsername, phone, desired_login AS desiredLogin, status, created_at AS createdAt
          FROM partner_applications ORDER BY CASE WHEN status = 'pending' THEN 0 ELSE 1 END, id DESC
        `).all();
        const errorLogs = db.prepare(`SELECT id, level, route, message, created_at AS createdAt FROM error_logs ORDER BY id DESC LIMIT 30`).all();
        return sendJson(res, 200, {
          reports,
          usedBooks,
          ebooks: listEbooks(true),
          applications,
          errorLogs,
          stats: getStats(),
          partners: listPartners()
        });
      }

      // Moderator: SQLite baza zaxira nusxasini yuklab olish
      if (method === 'GET' && pathname === '/api/admin/backup') {
        const user = requireRole(req, res, ['admin']);
        if (!user) return;
        const backupFile = path.join(config.BACKUPS_DIR, `bookmap-backup-${Date.now()}.sqlite`);
        db.exec(`VACUUM INTO '${backupFile.replace(/'/g, "''")}'`);
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Disposition': `attachment; filename="bookmap-backup-${new Date().toISOString().slice(0, 10)}.sqlite"`,
          'Cache-Control': 'no-store'
        });
        const stream = fs.createReadStream(backupFile);
        stream.on('close', () => { try { fs.unlinkSync(backupFile); } catch {} });
        stream.pipe(res);
        return;
      }

      // Moderator: SQLite baza zaxirasini tiklash
      if (method === 'POST' && pathname === '/api/admin/restore') {
        const user = requireRole(req, res, ['admin']);
        if (!user) return;
        const { files } = await parseMultipart(req, 100 * 1024 * 1024);
        const f = files.backup;
        if (!f || f.size < 100) return sendJson(res, 400, { error: 'Zaxira fayl tanlanmagan.' });
        if (!f.buffer.subarray(0, 15).toString('ascii').includes('SQLite format 3')) {
          return sendJson(res, 400, { error: 'Faqat haqiqiy SQLite (.sqlite) zaxira faylini yuklang.' });
        }
        const tmpRestore = path.join(config.BACKUPS_DIR, `restore-${Date.now()}.sqlite`);
        fs.writeFileSync(tmpRestore, f.buffer, { mode: 0o600 });
        try {
          const { DatabaseSync } = require('node:sqlite');
          const srcDb = new DatabaseSync(tmpRestore, { readOnly: true });
          const tables = ['partners', 'users', 'offers', 'used_books', 'reports', 'pdf_uploads', 'orders', 'order_history', 'partner_applications', 'ebooks', 'ebook_chapters', 'reading_progress', 'shelves', 'shelf_items', 'bookmarks', 'reading_sessions'];
          db.exec('PRAGMA foreign_keys = OFF; BEGIN TRANSACTION;');
          for (const t of tables) {
            const hasSrc = srcDb.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name=?`).get(t);
            if (!hasSrc) continue;
            const srcRows = srcDb.prepare(`SELECT * FROM ${t}`).all();
            db.exec(`DELETE FROM ${t};`);
            if (srcRows.length) {
              const dstCols = new Set(db.prepare(`PRAGMA table_info(${t})`).all().map(c => c.name));
              const cols = Object.keys(srcRows[0]).filter(c => dstCols.has(c));
              const ins = db.prepare(`INSERT INTO ${t} (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`);
              for (const row of srcRows) ins.run(...cols.map(c => row[c]));
            }
          }
          db.exec('COMMIT; PRAGMA foreign_keys = ON;');
          srcDb.close();
        } catch (err) {
          try { db.exec('ROLLBACK; PRAGMA foreign_keys = ON;'); } catch {}
          throw err;
        } finally {
          try { fs.unlinkSync(tmpRestore); } catch {}
        }
        ws.broadcast('offers_updated', listOffers());
        ws.broadcast('used_updated', listUsedBooks(false));
        ws.broadcast('ebooks_updated', listEbooks(false));
        return sendJson(res, 200, { ok: true });
      }

      // Moderator: hamkor arizasini tasdiqlash / rad etish
      if (method === 'POST' && pathname.match(/^\/api\/admin\/applications\/\d+\/review$/)) {
        const user = requireRole(req, res, ['admin']);
        if (!user) return;
        const id = toPosInt(pathname.split('/')[4]);
        const app = db.prepare('SELECT * FROM partner_applications WHERE id = ?').get(id);
        if (!app || app.status !== 'pending') return sendJson(res, 404, { error: 'Kutilayotgan ariza topilmadi.' });
        const body = await readJsonBody(req);

        if (body.action === 'approve') {
          const partnerId = (app.kind === 'print' ? 'P' : 'S') + app.id;
          db.prepare(`
            INSERT INTO partners (id, kind, name, place, address, lat, lng, per_page, hours, rating)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 4.9)
          `).run(partnerId, app.kind, app.name, app.place, app.address, app.lat, app.lng, app.per_page, app.hours);

          db.prepare(`
            INSERT INTO users (name, username, tg_username, university, role, partner_id, password_hash)
            VALUES (?, ?, ?, 'Hamkor', 'partner', ?, ?)
          `).run(app.contact_name, app.desired_login, app.tg_username, partnerId, app.password_hash);

          db.prepare(`UPDATE partner_applications SET status = 'approved', reviewed_at = datetime('now') WHERE id = ?`).run(id);
          ws.broadcast('partners_updated', listPartners());
          ws.broadcast('stats_updated', getStats());
          return sendJson(res, 200, { ok: true, partnerId });
        }

        if (body.action === 'reject') {
          db.prepare(`UPDATE partner_applications SET status = 'rejected', admin_note = ?, reviewed_at = datetime('now') WHERE id = ?`).run(cleanText(body.note, 200), id);
          ws.broadcast('stats_updated', getStats());
          return sendJson(res, 200, { ok: true });
        }
        return sendJson(res, 400, { error: 'Noto‘g‘ri amal.' });
      }

      // Moderator: yangi e-kitob / muqova / audio yuklash
      if (method === 'POST' && pathname === '/api/admin/ebooks') {
        const user = requireRole(req, res, ['admin']);
        if (!user) return;
        const maxTotal = config.MAX_PDF_BYTES + config.MAX_AUDIO_BYTES + config.MAX_IMAGE_BYTES + 2 * 1024 * 1024;
        const { fields, files } = await parseMultipart(req, maxTotal);

        const title = cleanText(fields.title, 100);
        const cat = fields.cat === 'adabiy' ? 'adabiy' : 'ilmiy';
        const author = cleanText(fields.author, 80);
        const narrator = cleanText(fields.narrator, 80);
        const language = cleanText(fields.language, 40) || 'O‘zbekcha';
        const description = cleanText(fields.description, 500);
        const tag = cleanText(fields.tag, 40) || (cat === 'adabiy' ? 'Adabiyot' : 'Darslik');
        const minutes = toPosInt(fields.minutes || 10, 1, 2000) || 10;
        const durationSec = toPosInt(fields.durationSec || 0, 0, 120000) || 0;
        const rawColor = cleanText(fields.color, 12);
        const color = /^#[0-9a-fA-F]{6}$/.test(rawColor) ? rawColor : '#0f766e';
        const status = fields.status === 'draft' ? 'draft' : 'published';
        const licenseHolder = cleanText(fields.licenseHolder, 100);
        const licenseUntil = cleanText(fields.licenseUntil, 20) || null;
        const rawText = String(fields.text || '').trim();
        const textLines = rawText
          ? rawText.split(/\r?\n+/).map(l => cleanText(l, 600)).filter(Boolean).slice(0, 40)
          : [];

        if (!title) return sendJson(res, 400, { error: 'Kitob nomini kiriting.' });

        let coverPath = null;
        if (files.cover && files.cover.size > 0) {
          if (files.cover.size > config.MAX_IMAGE_BYTES) {
            return sendJson(res, 413, { error: `Muqova rasmi ${Math.round(config.MAX_IMAGE_BYTES / 1024 / 1024)} MB dan oshmasligi kerak.` });
          }
          const ext = detectImageExt(files.cover.buffer);
          if (!ext) return sendJson(res, 400, { error: 'Muqova faqat JPG, PNG yoki WebP formatida bo‘lishi kerak.' });
          const cname = `cov_${Date.now()}_${crypto.randomBytes(5).toString('hex')}${ext}`;
          fs.writeFileSync(path.join(config.IMG_DIR, cname), files.cover.buffer, { mode: 0o644 });
          coverPath = `/uploads/images/${cname}`;
        }

        let pdfPath = null;
        const extPdfUrl = cleanText(fields.pdfUrl, 400);
        if (files.pdf && files.pdf.size > 0) {
          if (files.pdf.size > config.MAX_PDF_BYTES) {
            return sendJson(res, 413, { error: `PDF hajmi ${Math.round(config.MAX_PDF_BYTES / 1024 / 1024)} MB dan oshmasligi kerak.` });
          }
          if (!isPdfBuffer(files.pdf.buffer)) {
            return sendJson(res, 400, { error: 'E-kitob fayli haqiqiy PDF bo‘lishi kerak.' });
          }
          const pdfName = `eb_${Date.now()}_${crypto.randomBytes(6).toString('hex')}.pdf`;
          fs.writeFileSync(path.join(config.EBOOK_DIR, pdfName), files.pdf.buffer, { mode: 0o600 });
          pdfPath = `/uploads/ebooks/${pdfName}`;
        } else if (/^https?:\/\//i.test(extPdfUrl)) {
          pdfPath = extPdfUrl;
        }

        let audioPath = null;
        const extAudioUrl = cleanText(fields.audioUrl, 400);
        if (files.audio && files.audio.size > 0) {
          if (files.audio.size > config.MAX_AUDIO_BYTES) {
            return sendJson(res, 413, { error: `Audio hajmi ${Math.round(config.MAX_AUDIO_BYTES / 1024 / 1024)} MB dan oshmasligi kerak.` });
          }
          const ext = path.extname(files.audio.originalName || '').toLowerCase();
          if (!['.mp3', '.m4a', '.wav', '.ogg'].includes(ext)) {
            return sendJson(res, 400, { error: 'Audio fayl faqat MP3, M4A, WAV yoki OGG formatida bo‘lishi kerak.' });
          }
          const audioName = `au_${Date.now()}_${crypto.randomBytes(6).toString('hex')}${ext}`;
          fs.writeFileSync(path.join(config.AUDIO_DIR, audioName), files.audio.buffer, { mode: 0o600 });
          audioPath = `/uploads/audio/${audioName}`;
        } else if (/^https?:\/\//i.test(extAudioUrl)) {
          audioPath = extAudioUrl;
        }

        const id = `eb_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
        const finalMin = durationSec > 0 ? Math.max(1, Math.round(durationSec / 60)) : minutes;
        db.prepare(`
          INSERT INTO ebooks (id, cat, title, author, narrator, language, description, tag, minutes, color, cover_path, sample_json, pdf_path, audio_path, status, license_holder, license_until)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(id, cat, title, author, narrator, language, description, tag, finalMin, color, coverPath, JSON.stringify(textLines), pdfPath, audioPath, status, licenseHolder, licenseUntil);

        // Agar audio yuklangan bo'lsa, avtomatik 1-bob sifatida ham qo'shish
        if (audioPath) {
          db.prepare(`
            INSERT INTO ebook_chapters (ebook_id, chapter_no, title, audio_path, duration_sec, text_content)
            VALUES (?, 1, ?, ?, ?, ?)
          `).run(id, cleanText(fields.chapterTitle, 80) || '1-bob', audioPath, durationSec, rawText.slice(0, 2000));
        }

        ws.broadcast('ebooks_updated', listEbooks(false));
        return sendJson(res, 201, { id, ebooks: listEbooks(true) });
      }

      // Moderator: e-kitobni tahrirlash / qoralama->e'lon qilish
      if (method === 'PATCH' && pathname.match(/^\/api\/admin\/ebooks\/[^/]+$/)) {
        const user = requireRole(req, res, ['admin']);
        if (!user) return;
        const id = cleanText(decodeURIComponent(pathname.split('/')[4]), 60);
        const row = db.prepare('SELECT * FROM ebooks WHERE id = ?').get(id);
        if (!row) return sendJson(res, 404, { error: 'E-kitob topilmadi.' });
        const body = await readJsonBody(req);
        const title = cleanText(body.title, 100) || row.title;
        const cat = body.cat === 'adabiy' || body.cat === 'ilmiy' ? body.cat : row.cat;
        const author = body.author !== undefined ? cleanText(body.author, 80) : row.author;
        const narrator = body.narrator !== undefined ? cleanText(body.narrator, 80) : row.narrator;
        const language = body.language !== undefined ? cleanText(body.language, 40) : row.language;
        const description = body.description !== undefined ? cleanText(body.description, 500) : row.description;
        const tag = body.tag !== undefined ? cleanText(body.tag, 40) : row.tag;
        const status = body.status === 'draft' || body.status === 'published' ? body.status : row.status;
        const licenseHolder = body.licenseHolder !== undefined ? cleanText(body.licenseHolder, 100) : row.license_holder;
        const licenseUntil = body.licenseUntil !== undefined ? (cleanText(body.licenseUntil, 20) || null) : row.license_until;

        db.prepare(`
          UPDATE ebooks SET title = ?, cat = ?, author = ?, narrator = ?, language = ?, description = ?, tag = ?, status = ?, license_holder = ?, license_until = ?
          WHERE id = ?
        `).run(title, cat, author, narrator, language, description, tag, status, licenseHolder, licenseUntil, id);

        ws.broadcast('ebooks_updated', listEbooks(false));
        return sendJson(res, 200, { ok: true, ebooks: listEbooks(true) });
      }

      // Moderator: e-kitobga yangi bob (audio) qo'shish
      if (method === 'POST' && pathname.match(/^\/api\/admin\/ebooks\/[^/]+\/chapters$/)) {
        const user = requireRole(req, res, ['admin']);
        if (!user) return;
        const ebookId = cleanText(decodeURIComponent(pathname.split('/')[4]), 60);
        const eb = db.prepare('SELECT id FROM ebooks WHERE id = ?').get(ebookId);
        if (!eb) return sendJson(res, 404, { error: 'E-kitob topilmadi.' });

        const { fields, files } = await parseMultipart(req, config.MAX_AUDIO_BYTES + 2 * 1024 * 1024);
        const chapterNo = toPosInt(fields.chapterNo || 1, 1, 500) || 1;
        const title = cleanText(fields.title, 100) || `${chapterNo}-bob`;
        const durationSec = toPosInt(fields.durationSec || 0, 0, 120000) || 0;
        const textContent = cleanText(fields.textContent, 4000);

        let audioPath = null;
        const extAudioUrl = cleanText(fields.audioUrl, 400);
        if (files.audio && files.audio.size > 0) {
          if (files.audio.size > config.MAX_AUDIO_BYTES) {
            return sendJson(res, 413, { error: `Audio hajmi ${Math.round(config.MAX_AUDIO_BYTES / 1024 / 1024)} MB dan oshmasligi kerak.` });
          }
          const ext = path.extname(files.audio.originalName || '').toLowerCase();
          if (!['.mp3', '.m4a', '.wav', '.ogg'].includes(ext)) {
            return sendJson(res, 400, { error: 'Audio faqat MP3, M4A, WAV yoki OGG bo‘lishi kerak.' });
          }
          const audioName = `ch_${Date.now()}_${crypto.randomBytes(6).toString('hex')}${ext}`;
          fs.writeFileSync(path.join(config.AUDIO_DIR, audioName), files.audio.buffer, { mode: 0o600 });
          audioPath = `/uploads/audio/${audioName}`;
        } else if (/^https?:\/\//i.test(extAudioUrl)) {
          audioPath = extAudioUrl;
        }

        const ins = db.prepare(`
          INSERT INTO ebook_chapters (ebook_id, chapter_no, title, audio_path, duration_sec, text_content)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run(ebookId, chapterNo, title, audioPath, durationSec, textContent);

        ws.broadcast('ebooks_updated', listEbooks(false));
        return sendJson(res, 201, { id: Number(ins.lastInsertRowid), ebooks: listEbooks(true) });
      }

      if (method === 'DELETE' && pathname.match(/^\/api\/admin\/chapters\/\d+$/)) {
        const user = requireRole(req, res, ['admin']);
        if (!user) return;
        const id = toPosInt(pathname.split('/')[4]);
        const ch = db.prepare('SELECT * FROM ebook_chapters WHERE id = ?').get(id);
        if (!ch) return sendJson(res, 404, { error: 'Bob topilmadi.' });
        if (ch.audio_path) {
          const a = path.join(config.AUDIO_DIR, path.basename(ch.audio_path));
          if (fs.existsSync(a)) try { fs.unlinkSync(a); } catch {}
        }
        db.prepare('DELETE FROM ebook_chapters WHERE id = ?').run(id);
        ws.broadcast('ebooks_updated', listEbooks(false));
        return sendJson(res, 200, { ok: true, ebooks: listEbooks(true) });
      }

      // Moderator: e-kitobni o'chirish
      if (method === 'DELETE' && pathname.startsWith('/api/admin/ebooks/')) {
        const user = requireRole(req, res, ['admin']);
        if (!user) return;
        const id = cleanText(decodeURIComponent(pathname.slice('/api/admin/ebooks/'.length)), 60);
        const row = db.prepare('SELECT * FROM ebooks WHERE id = ?').get(id);
        if (!row) return sendJson(res, 404, { error: 'E-kitob topilmadi.' });
        if (row.cover_path) {
          const c = path.join(config.IMG_DIR, path.basename(row.cover_path));
          if (fs.existsSync(c)) try { fs.unlinkSync(c); } catch {}
        }
        if (row.pdf_path) {
          const p = path.join(config.EBOOK_DIR, path.basename(row.pdf_path));
          if (fs.existsSync(p)) try { fs.unlinkSync(p); } catch {}
        }
        if (row.audio_path) {
          const a = path.join(config.AUDIO_DIR, path.basename(row.audio_path));
          if (fs.existsSync(a)) try { fs.unlinkSync(a); } catch {}
        }
        const chs = db.prepare('SELECT audio_path FROM ebook_chapters WHERE ebook_id = ?').all(id);
        for (const ch of chs) {
          if (ch.audio_path) {
            const a = path.join(config.AUDIO_DIR, path.basename(ch.audio_path));
            if (fs.existsSync(a)) try { fs.unlinkSync(a); } catch {}
          }
        }
        db.prepare('DELETE FROM ebooks WHERE id = ?').run(id);
        ws.broadcast('ebooks_updated', listEbooks(false));
        return sendJson(res, 200, { ok: true, ebooks: listEbooks(true) });
      }

      if (method === 'POST' && pathname.match(/^\/api\/admin\/reports\/\d+\/action$/)) {
        const user = requireRole(req, res, ['admin']);
        if (!user) return;
        const id = toPosInt(pathname.split('/')[4]);
        const report = db.prepare('SELECT * FROM reports WHERE id = ?').get(id);
        if (!report) return sendJson(res, 404, { error: 'Shikoyat topilmadi.' });
        const body = await readJsonBody(req);
        if (body.action === 'remove_listing') {
          db.prepare(`UPDATE used_books SET status = 'removed' WHERE id = ?`).run(report.used_book_id);
          db.prepare(`UPDATE reports SET status = 'resolved', resolved_by = ?, resolved_at = datetime('now') WHERE used_book_id = ?`).run(user.id, report.used_book_id);
          ws.broadcast('used_updated', listUsedBooks(false));
        } else if (body.action === 'dismiss') {
          db.prepare(`UPDATE reports SET status = 'dismissed', resolved_by = ?, resolved_at = datetime('now') WHERE id = ?`).run(user.id, id);
        } else {
          return sendJson(res, 400, { error: 'Noto‘g‘ri amal.' });
        }
        ws.broadcast('stats_updated', getStats());
        return sendJson(res, 200, { ok: true });
      }

      /* ---------- AI yordamchi (serverda, bazadagi haqiqiy ma'lumot bilan) ---------- */
      if (method === 'POST' && pathname === '/api/ai/chat') {
        if (!enforceRate(req, res, 'ai', 20, 60_000)) return;
        const body = await readJsonBody(req);
        const message = cleanText(body.message, 400);
        if (!message) return sendJson(res, 400, { error: 'Savol matnini kiriting.' });
        const lat = Number.isFinite(Number(body.lat)) ? Number(body.lat) : config.DEFAULT_LAT;
        const lng = Number.isFinite(Number(body.lng)) ? Number(body.lng) : config.DEFAULT_LNG;
        const result = await ai.askAssistant(message, lat, lng);
        return sendJson(res, 200, result);
      }

      return sendJson(res, 404, { error: 'API manzili topilmadi.' });
    }

    /* ---------- Statik frontend fayllar ---------- */
    let relPath = pathname === '/' ? '/index.html' : pathname;
    const safeRel = path.normalize(relPath).replace(/^(\.\.[/\\])+/, '');
    const filePath = path.join(PUBLIC_DIR, safeRel);
    if (filePath.startsWith(PUBLIC_DIR) && serveStaticFile(res, filePath, safeRel.endsWith('sw.js') ? 'no-cache' : 'public, max-age=300')) {
      return;
    }
    // SPA fallback
    serveStaticFile(res, path.join(PUBLIC_DIR, 'index.html'), 'no-cache');
  } catch (err) {
    console.error('[Server xatolik]', err);
    logSystemError(err.status && err.status < 500 ? 'warn' : 'error', pathname, err.message);
    if (!res.headersSent) {
      sendJson(res, err.status || 500, { error: err.status ? err.message : 'Serverda ichki xatolik yuz berdi.' });
    }
  }
});

server.requestTimeout = 0;

const ws = attachWebSocketServer(server, {
  verifyClientToken: (req, explicitToken) => {
    const u = getAuthUser(req, explicitToken);
    return u ? publicUser(u) : null;
  }
});

server.listen(config.PORT, () => {
  console.log(`\n📚 BookMap server ishga tushdi: http://localhost:${config.PORT}`);
  console.log(`   Ma'lumotlar bazasi: ${config.DB_PATH}`);
  console.log(`   Telegram Bot: ${telegram.isConfigured() ? 'ulandi' : 'sozlanmagan (.env)'}`);
  console.log(`   Gemini AI: ${ai.isGeminiConfigured() ? `ulandi (${config.GEMINI_MODEL})` : 'lokal baza rejimi (.env)'}\n`);
});
