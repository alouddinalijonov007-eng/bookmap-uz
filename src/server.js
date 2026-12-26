'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const config = require('./config');
const { db, listPartners, listOffers, listUsedBooks, listEbooks, nextOrderNo, getStats, publicUser } = require('./db');
const {
  hashPassword, verifyPassword, signToken, verifyToken, extractToken,
  setAuthCookie, clearAuthCookie, verifyTelegramInitData, verifyTelegramLoginWidget,
  checkRateLimit, getClientIp, applySecurityHeaders, cleanText, normalizeTg, toPosInt
} = require('./security');
const { parseMultipart, isPdfBuffer, detectImageExt } = require('./multipart');
const { countPdfPages } = require('./pdf');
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
    /* ---------- Yuklangan e'lon rasmlari, e-kitob PDF va audio fayllari ---------- */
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

    if (method === 'GET' && pathname.startsWith('/uploads/ebooks/')) {
      const safeName = path.basename(pathname);
      if (!/^[a-zA-Z0-9_-]+\.pdf$/.test(safeName)) {
        return sendJson(res, 404, { error: 'E-kitob fayli topilmadi.' });
      }
      const target = path.join(config.EBOOK_DIR, safeName);
      if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
        return sendJson(res, 404, { error: 'E-kitob fayli topilmadi.' });
      }
      res.writeHead(200, {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `inline; filename="${safeName}"`,
        'Cache-Control': 'public, max-age=3600'
      });
      fs.createReadStream(target).pipe(res);
      return;
    }

    if (method === 'GET' && pathname.startsWith('/uploads/audio/')) {
      const safeName = path.basename(pathname);
      if (!/^[a-zA-Z0-9_-]+\.(mp3|m4a|wav|ogg)$/.test(safeName)) {
        return sendJson(res, 404, { error: 'Audio fayl topilmadi.' });
      }
      const target = path.join(config.AUDIO_DIR, safeName);
      if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
        return sendJson(res, 404, { error: 'Audio fayl topilmadi.' });
      }
      const ext = path.extname(safeName).toLowerCase();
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
          'Cache-Control': 'public, max-age=3600'
        });
        fs.createReadStream(target, { start, end }).pipe(res);
      } else {
        res.writeHead(200, {
          'Accept-Ranges': 'bytes',
          'Content-Length': stat.size,
          'Content-Type': audioMime,
          'Cache-Control': 'public, max-age=3600'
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

      /* ---------- PDF yuklash va betlarni avtomatik sanash ---------- */
      if (method === 'POST' && pathname === '/api/print/upload') {
        if (!enforceRate(req, res, 'upload', 20, 15 * 60_000)) return;
        const { files } = await parseMultipart(req, config.MAX_PDF_BYTES + 1024 * 1024);
        const pdf = files.file;
        if (!pdf) return sendJson(res, 400, { error: 'PDF fayl tanlanmagan.' });
        if (pdf.size > config.MAX_PDF_BYTES) {
          return sendJson(res, 413, { error: `PDF hajmi ${Math.round(config.MAX_PDF_BYTES / 1024 / 1024)} MB dan oshmasligi kerak.` });
        }
        if (!isPdfBuffer(pdf.buffer)) {
          return sendJson(res, 400, { error: 'Faqat haqiqiy PDF fayl yuklash mumkin.' });
        }
        const detectedPages = countPdfPages(pdf.buffer);
        const pages = detectedPages || 1;
        const storedName = `${Date.now()}_${crypto.randomBytes(10).toString('hex')}.pdf`;
        const fullPath = path.join(config.PDF_DIR, storedName);
        fs.writeFileSync(fullPath, pdf.buffer, { mode: 0o600 });

        const me = getAuthUser(req);
        const ins = db.prepare(`
          INSERT INTO pdf_uploads (owner_id, stored_name, original_name, pages, size_bytes)
          VALUES (?, ?, ?, ?, ?)
        `).run(me ? me.id : null, storedName, cleanText(pdf.originalName, 120) || 'document.pdf', pages, pdf.size);

        return sendJson(res, 201, {
          uploadId: Number(ins.lastInsertRowid),
          originalName: cleanText(pdf.originalName, 120) || 'document.pdf',
          sizeBytes: pdf.size,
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
          if (!used) return sendJson(res, 409, { error: 'Bu kitob allaqachon sotilgan yoki o‘chirilgan.' });
          if (me && used.seller_id === me.id) return sendJson(res, 400, { error: 'O‘zingizning e’loningizni sotib ola olmaysiz.' });

          partnerId = `U${used.id}`;
          amount = used.price;
          item = `${used.title} (ishlatilgan, 1 dona)`;
          sellerId = used.seller_id;
          sellerTg = used.seller_tg;
          if (sellerId) {
            const sellerRow = db.prepare('SELECT tg_chat_id FROM users WHERE id = ?').get(sellerId);
            sellerChatId = sellerRow?.tg_chat_id || null;
          }

          db.prepare(`UPDATE used_books SET status = 'sold' WHERE id = ?`).run(used.id);
          ws.broadcast('used_updated', listUsedBooks(false));
        } else if (kind === 'print') {
          partnerId = cleanText(body.partnerId, 20);
          partner = db.prepare(`SELECT * FROM partners WHERE id = ? AND kind = 'print'`).get(partnerId);
          if (!partner) return sendJson(res, 404, { error: 'Bosmaxona topilmadi.' });

          pages = toPosInt(body.pages, 1, 5000);
          if (!pages) return sendJson(res, 400, { error: 'Betlar soni 1 dan 5000 gacha bo‘lishi kerak.' });
          isColor = body.isColor ? 1 : 0;
          const bindMap = { none: { label: 'muqovasiz', price: 0 }, spiral: { label: 'spiral', price: 5000 }, hard: { label: 'qattiq muqova', price: 25000 } };
          const bindKey = bindMap[body.binding] ? body.binding : 'none';
          binding = bindMap[bindKey].label;
          amount = Math.round(pages * partner.per_page * (isColor ? 4 : 1) + bindMap[bindKey].price);
          item = `${pages} bet, A4 ${isColor ? 'rangli' : 'qora-oq'}, ${binding}`;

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
            amount, commission_amount, pages, is_color, binding, pdf_upload_id, status
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Yangi buyurtma')
        `).run(
          orderNo, kind, item, partnerId, offerId, usedBookId,
          me ? me.id : null, customerName, customerTg, sellerId, sellerTg,
          amount, commission, pages, isColor, binding, pdfUploadId
        );

        const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(ins.lastInsertRowid);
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

      /* ---------- Talabaning o'z e'lonlari va buyurtmalari ---------- */
      if (method === 'GET' && pathname === '/api/my/overview') {
        const user = requireAuth(req, res);
        if (!user) return;
        const myListings = db.prepare(`
          SELECT id, title, author, orig_price AS orig, price, condition AS cond, place,
                 image_path AS imagePath, status, created_at AS createdAt
          FROM used_books WHERE seller_id = ? ORDER BY id DESC
        `).all(user.id);
        const mySales = db.prepare(`
          SELECT id, order_no AS no, item, amount, customer_name AS customerName, customer_tg AS customerTg, status, created_at AS createdAt
          FROM orders WHERE seller_id = ? ORDER BY id DESC
        `).all(user.id);
        const myPurchases = db.prepare(`
          SELECT o.id, o.order_no AS no, o.kind, o.item, o.amount, o.partner_id AS partnerId,
                 o.status, o.pdf_upload_id AS pdfUploadId, o.created_at AS createdAt,
                 p.name AS partnerName
          FROM orders o
          LEFT JOIN partners p ON p.id = o.partner_id
          WHERE o.customer_id = ? ORDER BY o.id DESC
        `).all(user.id);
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
        return sendJson(res, 200, { reports, usedBooks, ebooks: listEbooks(), stats: getStats(), partners: listPartners() });
      }

      // Moderator: yangi e-kitob / audio yuklash
      if (method === 'POST' && pathname === '/api/admin/ebooks') {
        const user = requireRole(req, res, ['admin']);
        if (!user) return;
        const maxTotal = config.MAX_PDF_BYTES + config.MAX_AUDIO_BYTES + 2 * 1024 * 1024;
        const { fields, files } = await parseMultipart(req, maxTotal);

        const title = cleanText(fields.title, 100);
        const cat = fields.cat === 'adabiy' ? 'adabiy' : 'ilmiy';
        const tag = cleanText(fields.tag, 40) || (cat === 'adabiy' ? 'Adabiyot' : 'Darslik');
        const minutes = toPosInt(fields.minutes || 30, 1, 2000) || 30;
        const rawColor = cleanText(fields.color, 12);
        const color = /^#[0-9a-fA-F]{6}$/.test(rawColor) ? rawColor : '#0f766e';
        const rawText = String(fields.text || '').trim();
        const textLines = rawText
          ? rawText.split(/\r?\n+/).map(l => cleanText(l, 600)).filter(Boolean).slice(0, 30)
          : ['Ushbu kitobning to‘liq matnini PDF tugmasi orqali ochishingiz yoki audio sifatida tinglashingiz mumkin.'];

        if (!title) return sendJson(res, 400, { error: 'Kitob nomini kiriting.' });

        let pdfPath = null;
        if (files.pdf && files.pdf.size > 0) {
          if (files.pdf.size > config.MAX_PDF_BYTES) {
            return sendJson(res, 413, { error: `PDF hajmi ${Math.round(config.MAX_PDF_BYTES / 1024 / 1024)} MB dan oshmasligi kerak.` });
          }
          if (!isPdfBuffer(files.pdf.buffer)) {
            return sendJson(res, 400, { error: 'E-kitob fayli haqiqiy PDF bo‘lishi kerak.' });
          }
          const pdfName = `eb_${Date.now()}_${crypto.randomBytes(6).toString('hex')}.pdf`;
          fs.writeFileSync(path.join(config.EBOOK_DIR, pdfName), files.pdf.buffer, { mode: 0o644 });
          pdfPath = `/uploads/ebooks/${pdfName}`;
        }

        let audioPath = null;
        if (files.audio && files.audio.size > 0) {
          if (files.audio.size > config.MAX_AUDIO_BYTES) {
            return sendJson(res, 413, { error: `Audio hajmi ${Math.round(config.MAX_AUDIO_BYTES / 1024 / 1024)} MB dan oshmasligi kerak.` });
          }
          const ext = path.extname(files.audio.originalName || '').toLowerCase();
          if (!['.mp3', '.m4a', '.wav', '.ogg'].includes(ext)) {
            return sendJson(res, 400, { error: 'Audio fayl faqat MP3, M4A, WAV yoki OGG formatida bo‘lishi kerak.' });
          }
          const audioName = `au_${Date.now()}_${crypto.randomBytes(6).toString('hex')}${ext}`;
          fs.writeFileSync(path.join(config.AUDIO_DIR, audioName), files.audio.buffer, { mode: 0o644 });
          audioPath = `/uploads/audio/${audioName}`;
        }

        const id = `eb_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
        db.prepare(`
          INSERT INTO ebooks (id, cat, title, tag, minutes, color, sample_json, pdf_path, audio_path)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(id, cat, title, tag, minutes, color, JSON.stringify(textLines), pdfPath, audioPath);

        const ebooks = listEbooks();
        ws.broadcast('ebooks_updated', ebooks);
        return sendJson(res, 201, { id, ebooks });
      }

      // Moderator: e-kitobni o'chirish
      if (method === 'DELETE' && pathname.startsWith('/api/admin/ebooks/')) {
        const user = requireRole(req, res, ['admin']);
        if (!user) return;
        const id = cleanText(decodeURIComponent(pathname.slice('/api/admin/ebooks/'.length)), 60);
        const row = db.prepare('SELECT * FROM ebooks WHERE id = ?').get(id);
        if (!row) return sendJson(res, 404, { error: 'E-kitob topilmadi.' });
        if (row.pdf_path) {
          const p = path.join(config.EBOOK_DIR, path.basename(row.pdf_path));
          if (fs.existsSync(p)) try { fs.unlinkSync(p); } catch {}
        }
        if (row.audio_path) {
          const a = path.join(config.AUDIO_DIR, path.basename(row.audio_path));
          if (fs.existsSync(a)) try { fs.unlinkSync(a); } catch {}
        }
        db.prepare('DELETE FROM ebooks WHERE id = ?').run(id);
        const ebooks = listEbooks();
        ws.broadcast('ebooks_updated', ebooks);
        return sendJson(res, 200, { ok: true, ebooks });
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
    if (!res.headersSent) {
      sendJson(res, err.status || 500, { error: err.status ? err.message : 'Serverda ichki xatolik yuz berdi.' });
    }
  }
});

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
