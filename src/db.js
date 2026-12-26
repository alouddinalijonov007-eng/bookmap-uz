'use strict';

const { DatabaseSync } = require('node:sqlite');
const config = require('./config');
const { hashPassword, haversineKm } = require('./security');

const db = new DatabaseSync(config.DB_PATH);
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');

function initSchema() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS partners (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('store', 'print')),
      name TEXT NOT NULL,
      place TEXT NOT NULL,
      address TEXT NOT NULL DEFAULT '',
      lat REAL NOT NULL,
      lng REAL NOT NULL,
      per_page INTEGER NOT NULL DEFAULT 0,
      hours INTEGER NOT NULL DEFAULT 0,
      rating REAL NOT NULL DEFAULT 4.8,
      tg_chat_id TEXT DEFAULT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      username TEXT UNIQUE DEFAULT NULL,
      tg_username TEXT UNIQUE DEFAULT NULL,
      tg_id TEXT UNIQUE DEFAULT NULL,
      tg_chat_id TEXT DEFAULT NULL,
      university TEXT NOT NULL DEFAULT 'Farg‘ona davlat universiteti',
      role TEXT NOT NULL CHECK (role IN ('student', 'partner', 'admin')) DEFAULT 'student',
      partner_id TEXT DEFAULT NULL REFERENCES partners(id) ON DELETE SET NULL,
      password_hash TEXT DEFAULT NULL,
      trial_days INTEGER NOT NULL DEFAULT 90,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS offers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      author TEXT NOT NULL,
      store_id TEXT NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
      price INTEGER NOT NULL CHECK (price > 0),
      stock INTEGER NOT NULL CHECK (stock >= 0),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS used_books (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      author TEXT NOT NULL,
      seller_id INTEGER DEFAULT NULL REFERENCES users(id) ON DELETE SET NULL,
      seller_name TEXT NOT NULL,
      seller_tg TEXT NOT NULL,
      orig_price INTEGER NOT NULL CHECK (orig_price > 0),
      price INTEGER NOT NULL CHECK (price > 0),
      condition TEXT NOT NULL,
      place TEXT NOT NULL,
      image_path TEXT DEFAULT NULL,
      status TEXT NOT NULL CHECK (status IN ('active', 'sold', 'removed')) DEFAULT 'active',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS reports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      used_book_id INTEGER NOT NULL REFERENCES used_books(id) ON DELETE CASCADE,
      reporter_id INTEGER DEFAULT NULL REFERENCES users(id) ON DELETE SET NULL,
      reporter_label TEXT NOT NULL DEFAULT 'Anonim',
      reason TEXT NOT NULL,
      details TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL CHECK (status IN ('open', 'resolved', 'dismissed')) DEFAULT 'open',
      resolved_by INTEGER DEFAULT NULL REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      resolved_at TEXT DEFAULT NULL
    );

    CREATE TABLE IF NOT EXISTS pdf_uploads (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      owner_id INTEGER DEFAULT NULL REFERENCES users(id) ON DELETE SET NULL,
      stored_name TEXT NOT NULL UNIQUE,
      original_name TEXT NOT NULL,
      pages INTEGER NOT NULL CHECK (pages > 0),
      size_bytes INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_no INTEGER NOT NULL UNIQUE,
      kind TEXT NOT NULL CHECK (kind IN ('book', 'print', 'used')),
      item TEXT NOT NULL,
      partner_id TEXT NOT NULL,
      offer_id INTEGER DEFAULT NULL,
      used_book_id INTEGER DEFAULT NULL,
      customer_id INTEGER DEFAULT NULL REFERENCES users(id) ON DELETE SET NULL,
      customer_name TEXT NOT NULL,
      customer_tg TEXT NOT NULL,
      seller_id INTEGER DEFAULT NULL REFERENCES users(id) ON DELETE SET NULL,
      seller_tg TEXT DEFAULT NULL,
      amount INTEGER NOT NULL CHECK (amount >= 0),
      commission_amount INTEGER NOT NULL DEFAULT 0,
      pages INTEGER DEFAULT NULL,
      is_color INTEGER DEFAULT 0,
      binding TEXT DEFAULT NULL,
      pdf_upload_id INTEGER DEFAULT NULL REFERENCES pdf_uploads(id) ON DELETE SET NULL,
      status TEXT NOT NULL CHECK (status IN ('Yangi buyurtma', 'Qabul qilindi', 'Tayyor', 'Topshirildi', 'Bekor qilindi')) DEFAULT 'Yangi buyurtma',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS ebooks (
      id TEXT PRIMARY KEY,
      cat TEXT NOT NULL CHECK (cat IN ('ilmiy', 'adabiy')),
      title TEXT NOT NULL,
      tag TEXT NOT NULL,
      minutes INTEGER NOT NULL,
      color TEXT NOT NULL,
      sample_json TEXT NOT NULL,
      pdf_path TEXT DEFAULT NULL,
      audio_path TEXT DEFAULT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_offers_store ON offers(store_id);
    CREATE INDEX IF NOT EXISTS idx_used_status ON used_books(status);
    CREATE INDEX IF NOT EXISTS idx_orders_partner ON orders(partner_id);
    CREATE INDEX IF NOT EXISTS idx_orders_customer ON orders(customer_id);
    CREATE INDEX IF NOT EXISTS idx_reports_status ON reports(status);
  `);
}

function seedIfEmpty() {
  const partnerCount = db.prepare('SELECT COUNT(*) AS c FROM partners').get().c;
  if (partnerCount === 0) {
    const insPartner = db.prepare(`
      INSERT INTO partners (id, kind, name, place, address, lat, lng, per_page, hours, rating)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const seedPartners = [
      ['A', 'store', 'BookStore A', 'Markaz', 'Farg‘ona sh., Al-Farg‘oniy ko‘chasi, 14', 40.3865, 71.7879, 0, 0, 4.8],
      ['B', 'store', 'BookStore B', 'FarDU yonida', 'Farg‘ona sh., Murabbiylar ko‘chasi, 19', 40.3792, 71.7975, 0, 0, 4.9],
      ['C', 'store', 'BookStore C', 'Qirguli', 'Farg‘ona sh., Qirguli mavzesi, 6', 40.4220, 71.7660, 0, 0, 4.7],
      ['PA', 'print', 'Bosmaxona A', 'Universitet', 'Farg‘ona sh., FarDU asosiy bino yonida', 40.3806, 71.7931, 350, 2, 4.8],
      ['PB', 'print', 'Bosmaxona B', 'Markaz Print', 'Farg‘ona sh., Mustaqillik ko‘chasi, 28', 40.3894, 71.7812, 300, 4, 4.9],
      ['PC', 'print', 'Bosmaxona C', 'Tezkor Copy', 'Farg‘ona sh., Sayilgoh ko‘chasi, 41', 40.3755, 71.7738, 250, 8, 4.7]
    ];
    for (const p of seedPartners) insPartner.run(...p);
  }

  const userCount = db.prepare('SELECT COUNT(*) AS c FROM users').get().c;
  if (userCount === 0) {
    const insUser = db.prepare(`
      INSERT INTO users (name, username, tg_username, university, role, partner_id, password_hash)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    insUser.run(
      'BookMap Moderator',
      config.SEED_ADMIN_USERNAME.toLowerCase(),
      '@' + config.SEED_ADMIN_USERNAME.toLowerCase(),
      'BookMap',
      'admin',
      null,
      hashPassword(config.SEED_ADMIN_PASSWORD)
    );
    const partnerHash = hashPassword(config.SEED_PARTNER_PASSWORD);
    const partnerLogins = [
      ['BookStore A admin', 'store_a', 'A'],
      ['BookStore B admin', 'store_b', 'B'],
      ['BookStore C admin', 'store_c', 'C'],
      ['Bosmaxona A admin', 'print_a', 'PA'],
      ['Bosmaxona B admin', 'print_b', 'PB'],
      ['Bosmaxona C admin', 'print_c', 'PC']
    ];
    for (const [name, username, partnerId] of partnerLogins) {
      insUser.run(name, username, null, 'Hamkor', 'partner', partnerId, partnerHash);
    }
    if (config.IS_PROD && (config.SEED_ADMIN_PASSWORD === 'admin12345' || config.SEED_PARTNER_PASSWORD === 'hamkor12345')) {
      console.warn('[XAVFSIZLIK] Standart demo parollar ishlatilmoqda! Production muhitida SEED_ADMIN_PASSWORD va SEED_PARTNER_PASSWORD ni o‘zgartiring.');
    }
  }

  const offerCount = db.prepare('SELECT COUNT(*) AS c FROM offers').get().c;
  if (offerCount === 0) {
    const insOffer = db.prepare(`INSERT INTO offers (title, author, store_id, price, stock) VALUES (?, ?, ?, ?, ?)`);
    const seedOffers = [
      ['Atomic Habits', 'James Clear', 'A', 45000, 8],
      ['Atomic Habits', 'James Clear', 'B', 35000, 5],
      ['Atomic Habits', 'James Clear', 'C', 40000, 12],
      ['IELTS Cambridge 19', 'Cambridge Press', 'B', 14000, 14],
      ['IELTS Cambridge 19', 'Cambridge Press', 'A', 16000, 6],
      ['Zero to One', 'Peter Thiel', 'C', 68000, 4]
    ];
    for (const o of seedOffers) insOffer.run(...o);
  }

  const usedCount = db.prepare('SELECT COUNT(*) AS c FROM used_books').get().c;
  if (usedCount === 0) {
    const insUsed = db.prepare(`
      INSERT INTO used_books (title, author, seller_name, seller_tg, orig_price, price, condition, place)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insUsed.run('Atomic Habits', 'James Clear', 'Demo foydalanuvchi', '@demo_sotuvchi1', 45000, 25000, 'Yaxshi', 'FarDU yotoqxonasi');
    insUsed.run('IELTS Cambridge 19', 'Cambridge Press', 'Demo foydalanuvchi', '@demo_sotuvchi2', 16000, 9000, 'Qoniqarli', 'Markaz');
    insUsed.run('Fizika asoslari', 'Demo muallif', 'Demo foydalanuvchi', '@demo_sotuvchi1', 60000, 30000, 'Yangi kabi', 'Politexnika instituti');
  }

  const orderCount = db.prepare('SELECT COUNT(*) AS c FROM orders').get().c;
  if (orderCount === 0) {
    const insOrder = db.prepare(`
      INSERT INTO orders (order_no, kind, item, partner_id, customer_name, customer_tg, amount, commission_amount, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insOrder.run(103, 'book', 'Atomic Habits (1 dona)', 'B', 'Namuna talaba', '@namuna_talaba', 35000, Math.round(35000 * config.COMMISSION_RATE / 100), 'Tayyor');
    insOrder.run(104, 'print', '500 bet, A4 qora-oq, spiral', 'PC', 'Namuna talaba', '@namuna_talaba', 130000, Math.round(130000 * config.COMMISSION_RATE / 100), 'Yangi buyurtma');
  }

  const ebookCount = db.prepare('SELECT COUNT(*) AS c FROM ebooks').get().c;
  if (ebookCount === 0) {
    const insEb = db.prepare(`INSERT INTO ebooks (id, cat, title, tag, minutes, color, sample_json) VALUES (?, ?, ?, ?, ?, ?, ?)`);
    const seedEbooks = [
      ['e1', 'ilmiy', 'IELTS Reading: 30 kunlik reja', 'Til o‘rganish', 42, '#0f766e', ['Birinchi hafta savol turlarini tanishish bilan boshlanadi. Har kuni bitta matn o‘qing va vaqtni o‘lchang.', 'Ikkinchi haftada yangi so‘zlarni mavzular bo‘yicha daftarga yozib boring.']],
      ['e2', 'ilmiy', 'Moliyaviy savodxonlik asoslari', 'Moliya', 55, '#1d4ed8', ['Oylik daromadni uch qismga bo‘ling: zaruriy xarajat, istak va jamg‘arma.', 'Jamg‘armani oyning boshida ajrating, oxirida qolganiga umid qilmang.']],
      ['e3', 'ilmiy', 'Python bilan birinchi qadamlar', 'Dasturlash', 68, '#7c3aed', ['Dasturlash kichik masalalardan boshlanadi. Avval ekranga matn chiqarishni o‘rganing.', 'Keyin o‘zgaruvchilar va oddiy hisob-kitoblarga o‘ting.']],
      ['e4', 'ilmiy', 'Talaba uchun vaqtni boshqarish', 'Rivojlanish', 35, '#b45309', ['Kun rejasini kechqurun tuzing. Eng muhim uchta ishni belgilang.', 'Darsdan keyingi qisqa takrorlash ko‘p soatlik tayyorgarlikdan samaraliroq.']],
      ['e5', 'adabiy', 'Bahor hikoyalari (demo to‘plam)', 'Hikoyalar', 48, '#be185d', ['Tong yorishganda hovli supurilib, daraxtlar ostida birinchi gullar ochilgan edi.', 'Bobo choynakni ko‘tarib ayvonga chiqdi va nevarasini yoniga chaqirdi.']],
      ['e6', 'adabiy', 'Yozgi she’rlar (demo to‘plam)', 'She’riyat', 25, '#0e7490', ['Shamol daryo bo‘yida sekin pichirladi,', 'kun esa oltin nurlarini suvga yoyib yubordi.']],
      ['e7', 'adabiy', 'Qadimiy xarita (demo roman)', 'Sarguzasht', 90, '#9a3412', ['Eski sandiqdan topilgan xarita kichik bir orolni ko‘rsatardi.', 'Ertasi kuni uch do‘st qayiqqa o‘tirib, noma’lum sohil sari suzib ketdi.']]
    ];
    for (const [id, cat, title, tag, min, color, text] of seedEbooks) {
      insEb.run(id, cat, title, tag, min, color, JSON.stringify(text));
    }
  }
}

initSchema();
// Mavjud bazalarda ebooks jadvaliga pdf_path / audio_path ustunlarini xavfsiz qo'shish
const ebookCols = new Set(db.prepare('PRAGMA table_info(ebooks)').all().map(c => c.name));
if (!ebookCols.has('pdf_path')) db.exec('ALTER TABLE ebooks ADD COLUMN pdf_path TEXT DEFAULT NULL');
if (!ebookCols.has('audio_path')) db.exec('ALTER TABLE ebooks ADD COLUMN audio_path TEXT DEFAULT NULL');
seedIfEmpty();

function listPartners(userLat, userLng) {
  const lat = Number.isFinite(userLat) ? userLat : config.DEFAULT_LAT;
  const lng = Number.isFinite(userLng) ? userLng : config.DEFAULT_LNG;
  return db.prepare(`
    SELECT id, kind, name, place, address, lat, lng, per_page, hours, rating
    FROM partners ORDER BY kind, id
  `).all().map(p => ({
    ...p,
    perPage: p.per_page,
    dist: haversineKm(lat, lng, p.lat, p.lng)
  }));
}

function listOffers(userLat, userLng) {
  const lat = Number.isFinite(userLat) ? userLat : config.DEFAULT_LAT;
  const lng = Number.isFinite(userLng) ? userLng : config.DEFAULT_LNG;
  return db.prepare(`
    SELECT o.id, o.title, o.author, o.store_id AS storeId, o.price, o.stock, o.updated_at AS updatedAt,
           p.name AS storeName, p.place AS storePlace, p.address AS storeAddress, p.lat, p.lng
    FROM offers o
    JOIN partners p ON p.id = o.store_id
    ORDER BY o.price ASC, o.id DESC
  `).all().map(o => ({
    ...o,
    dist: haversineKm(lat, lng, o.lat, o.lng)
  }));
}

function listUsedBooks(includeAll = false) {
  const sql = includeAll
    ? `SELECT id, title, author, seller_id AS sellerId, seller_name AS seller, seller_tg AS tg,
              orig_price AS orig, price, condition AS cond, place, image_path AS imagePath,
              status, created_at AS createdAt
       FROM used_books ORDER BY id DESC`
    : `SELECT id, title, author, seller_id AS sellerId, seller_name AS seller, seller_tg AS tg,
              orig_price AS orig, price, condition AS cond, place, image_path AS imagePath,
              status, created_at AS createdAt
       FROM used_books WHERE status = 'active' ORDER BY id DESC`;
  return db.prepare(sql).all();
}

function listEbooks() {
  return db.prepare(`SELECT id, cat, title, tag, minutes AS min, color, sample_json, pdf_path AS pdfPath, audio_path AS audioPath FROM ebooks ORDER BY rowid DESC`).all()
    .map(e => ({
      id: e.id,
      cat: e.cat,
      title: e.title,
      tag: e.tag,
      min: e.min,
      color: e.color,
      text: JSON.parse(e.sample_json),
      pdfPath: e.pdfPath || null,
      audioPath: e.audioPath || null
    }));
}

function nextOrderNo() {
  const row = db.prepare('SELECT COALESCE(MAX(order_no), 100) + 1 AS nextNo FROM orders').get();
  return row.nextNo;
}

function getStats() {
  return {
    partners: db.prepare('SELECT COUNT(*) AS c FROM partners').get().c,
    students: db.prepare(`SELECT COUNT(*) AS c FROM users WHERE role = 'student'`).get().c,
    orders: db.prepare('SELECT COUNT(*) AS c FROM orders').get().c,
    activeListings: db.prepare(`SELECT COUNT(*) AS c FROM used_books WHERE status = 'active'`).get().c,
    totalListings: db.prepare(`SELECT COUNT(*) AS c FROM used_books WHERE status != 'removed'`).get().c,
    openReports: db.prepare(`SELECT COUNT(*) AS c FROM reports WHERE status = 'open'`).get().c
  };
}

function publicUser(u) {
  if (!u) return null;
  return {
    id: u.id,
    name: u.name,
    username: u.username || null,
    tg: u.tg_username || null,
    tgConnected: !!u.tg_chat_id,
    university: u.university,
    role: u.role,
    partnerId: u.partner_id || null,
    trialDays: u.trial_days ?? 90
  };
}

module.exports = {
  db,
  listPartners,
  listOffers,
  listUsedBooks,
  listEbooks,
  nextOrderNo,
  getStats,
  publicUser
};
