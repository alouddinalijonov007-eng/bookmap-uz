'use strict';

const { DatabaseSync } = require('node:sqlite');
const config = require('./config');
const { hashPassword, haversineKm } = require('./security');

const db = new DatabaseSync(config.DB_PATH);
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');

function ensureColumns(table, cols) {
  const existing = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name));
  for (const [name, def] of cols) {
    if (!existing.has(name)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${def}`);
    }
  }
}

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
      avatar_path TEXT DEFAULT NULL,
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
      status TEXT NOT NULL CHECK (status IN ('active', 'reserved', 'sold', 'removed')) DEFAULT 'active',
      reserved_by INTEGER DEFAULT NULL REFERENCES users(id) ON DELETE SET NULL,
      reserved_until TEXT DEFAULT NULL,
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
      file_kind TEXT NOT NULL DEFAULT 'pdf',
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
      copies INTEGER NOT NULL DEFAULT 1,
      duplex INTEGER NOT NULL DEFAULT 0,
      page_range TEXT DEFAULT 'Hammasi',
      is_color INTEGER DEFAULT 0,
      binding TEXT DEFAULT NULL,
      pdf_upload_id INTEGER DEFAULT NULL REFERENCES pdf_uploads(id) ON DELETE SET NULL,
      status TEXT NOT NULL CHECK (status IN ('Yangi buyurtma', 'Qabul qilindi', 'Tayyor', 'Topshirildi', 'Bekor qilindi')) DEFAULT 'Yangi buyurtma',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS order_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
      status TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      changed_by TEXT NOT NULL DEFAULT 'Tizim',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS partner_applications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL CHECK (kind IN ('store', 'print')),
      name TEXT NOT NULL,
      place TEXT NOT NULL,
      address TEXT NOT NULL,
      lat REAL NOT NULL,
      lng REAL NOT NULL,
      per_page INTEGER NOT NULL DEFAULT 300,
      hours INTEGER NOT NULL DEFAULT 4,
      contact_name TEXT NOT NULL,
      tg_username TEXT NOT NULL,
      phone TEXT NOT NULL DEFAULT '',
      desired_login TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected')) DEFAULT 'pending',
      admin_note TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      reviewed_at TEXT DEFAULT NULL
    );

    CREATE TABLE IF NOT EXISTS ebooks (
      id TEXT PRIMARY KEY,
      cat TEXT NOT NULL CHECK (cat IN ('ilmiy', 'adabiy')),
      title TEXT NOT NULL,
      author TEXT NOT NULL DEFAULT '',
      narrator TEXT NOT NULL DEFAULT '',
      language TEXT NOT NULL DEFAULT 'O‘zbekcha',
      description TEXT NOT NULL DEFAULT '',
      tag TEXT NOT NULL,
      minutes INTEGER NOT NULL DEFAULT 1,
      color TEXT NOT NULL DEFAULT '#0f766e',
      cover_path TEXT DEFAULT NULL,
      sample_json TEXT NOT NULL DEFAULT '[]',
      pdf_path TEXT DEFAULT NULL,
      audio_path TEXT DEFAULT NULL,
      status TEXT NOT NULL CHECK (status IN ('draft', 'published')) DEFAULT 'published',
      license_holder TEXT NOT NULL DEFAULT '',
      license_until TEXT DEFAULT NULL,
      views_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS ebook_chapters (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ebook_id TEXT NOT NULL REFERENCES ebooks(id) ON DELETE CASCADE,
      chapter_no INTEGER NOT NULL,
      title TEXT NOT NULL,
      audio_path TEXT DEFAULT NULL,
      duration_sec INTEGER NOT NULL DEFAULT 0,
      text_content TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS reading_progress (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      ebook_id TEXT NOT NULL REFERENCES ebooks(id) ON DELETE CASCADE,
      chapter_id INTEGER DEFAULT NULL,
      page_no INTEGER NOT NULL DEFAULT 1,
      audio_sec INTEGER NOT NULL DEFAULT 0,
      completed INTEGER NOT NULL DEFAULT 0,
      completed_at TEXT DEFAULT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (user_id, ebook_id)
    );

    CREATE TABLE IF NOT EXISTS shelves (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      is_public INTEGER NOT NULL DEFAULT 0,
      is_system INTEGER NOT NULL DEFAULT 0,
      system_key TEXT DEFAULT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS shelf_items (
      shelf_id INTEGER NOT NULL REFERENCES shelves(id) ON DELETE CASCADE,
      ebook_id TEXT NOT NULL REFERENCES ebooks(id) ON DELETE CASCADE,
      added_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (shelf_id, ebook_id)
    );

    CREATE TABLE IF NOT EXISTS bookmarks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      ebook_id TEXT NOT NULL REFERENCES ebooks(id) ON DELETE CASCADE,
      chapter_id INTEGER DEFAULT NULL,
      page_no INTEGER NOT NULL DEFAULT 1,
      audio_sec INTEGER NOT NULL DEFAULT 0,
      note TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS reading_sessions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      ebook_id TEXT NOT NULL REFERENCES ebooks(id) ON DELETE CASCADE,
      minutes INTEGER NOT NULL DEFAULT 1,
      activity_date TEXT NOT NULL DEFAULT (date('now')),
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS error_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      level TEXT NOT NULL DEFAULT 'error',
      route TEXT NOT NULL DEFAULT '',
      message TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE INDEX IF NOT EXISTS idx_offers_store ON offers(store_id);
    CREATE INDEX IF NOT EXISTS idx_used_status ON used_books(status);
    CREATE INDEX IF NOT EXISTS idx_orders_partner ON orders(partner_id);
    CREATE INDEX IF NOT EXISTS idx_orders_customer ON orders(customer_id);
    CREATE INDEX IF NOT EXISTS idx_reports_status ON reports(status);
    CREATE INDEX IF NOT EXISTS idx_chapters_ebook ON ebook_chapters(ebook_id, chapter_no);
    CREATE INDEX IF NOT EXISTS idx_sessions_user_date ON reading_sessions(user_id, activity_date);
  `);

  // Mavjud bazalarni migratsiya qilish
  ensureColumns('users', [['avatar_path', 'TEXT DEFAULT NULL']]);
  ensureColumns('used_books', [
    ['reserved_by', 'INTEGER DEFAULT NULL'],
    ['reserved_until', 'TEXT DEFAULT NULL']
  ]);
  ensureColumns('pdf_uploads', [['file_kind', "TEXT NOT NULL DEFAULT 'pdf'"]]);
  ensureColumns('orders', [
    ['copies', 'INTEGER NOT NULL DEFAULT 1'],
    ['duplex', 'INTEGER NOT NULL DEFAULT 0'],
    ['page_range', "TEXT DEFAULT 'Hammasi'"]
  ]);
  ensureColumns('ebooks', [
    ['author', "TEXT NOT NULL DEFAULT ''"],
    ['narrator', "TEXT NOT NULL DEFAULT ''"],
    ['language', "TEXT NOT NULL DEFAULT 'O‘zbekcha'"],
    ['description', "TEXT NOT NULL DEFAULT ''"],
    ['cover_path', 'TEXT DEFAULT NULL'],
    ['pdf_path', 'TEXT DEFAULT NULL'],
    ['audio_path', 'TEXT DEFAULT NULL'],
    ['status', "TEXT NOT NULL DEFAULT 'published'"],
    ['license_holder', "TEXT NOT NULL DEFAULT ''"],
    ['license_until', 'TEXT DEFAULT NULL'],
    ['views_count', 'INTEGER NOT NULL DEFAULT 0'],
    ['created_at', "TEXT NOT NULL DEFAULT (datetime('now'))"]
  ]);
}

function cleanupDemoArtifacts() {
  // 1-bosqich: Demo matnlarni va nomlarni tozalash
  db.prepare(`UPDATE partners SET place = 'Tejamkor Print' WHERE id = 'PC' AND place = 'Tezkor Copy'`).run();
  db.prepare(`DELETE FROM used_books WHERE seller_tg IN ('@demo_sotuvchi1', '@demo_sotuvchi2')`).run();
  db.prepare(`DELETE FROM orders WHERE customer_tg = '@namuna_talaba'`).run();
  db.prepare(`UPDATE ebooks SET title = 'Bahor hikoyalari' WHERE id = 'e5' AND title LIKE '%demo%'`).run();
  db.prepare(`UPDATE ebooks SET title = 'Yozgi she’rlar' WHERE id = 'e6' AND title LIKE '%demo%'`).run();
  db.prepare(`UPDATE ebooks SET title = 'Qadimiy xarita' WHERE id = 'e7' AND title LIKE '%demo%'`).run();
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
      ['PC', 'print', 'Bosmaxona C', 'Tejamkor Print', 'Farg‘ona sh., Sayilgoh ko‘chasi, 41', 40.3755, 71.7738, 250, 8, 4.7]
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

  const ebookCount = db.prepare('SELECT COUNT(*) AS c FROM ebooks').get().c;
  if (ebookCount === 0) {
    const insEb = db.prepare(`
      INSERT INTO ebooks (id, cat, title, author, narrator, language, description, tag, minutes, color, sample_json, status, license_holder)
      VALUES (?, ?, ?, ?, ?, 'O‘zbekcha', ?, ?, ?, ?, ?, 'published', 'BookMap Ochiq Kutubxona')
    `);
    const seedEbooks = [
      ['e1', 'ilmiy', 'IELTS Reading: 30 kunlik reja', 'BookMap Tahririyati', 'Dilshod Karimov', 'IELTS Reading bo‘limi uchun kundalik mashqlar va strategiyalar.', 'Til o‘rganish', 42, '#0f766e', ['Birinchi hafta savol turlarini tanishish bilan boshlanadi. Har kuni bitta matn o‘qing va vaqtni o‘lchang.', 'Ikkinchi haftada yangi so‘zlarni mavzular bo‘yicha daftarga yozib boring.']],
      ['e2', 'ilmiy', 'Moliyaviy savodxonlik asoslari', 'Sardor Alimov', 'Malika Rustamova', 'Talabalar uchun byudjet tuzish va jamg‘arma yuritish qo‘llanmasi.', 'Moliya', 55, '#1d4ed8', ['Oylik daromadni uch qismga bo‘ling: zaruriy xarajat, istak va jamg‘arma.', 'Jamg‘armani oyning boshida ajrating, oxirida qolganiga umid qilmang.']],
      ['e3', 'ilmiy', 'Python bilan birinchi qadamlar', 'Javohir Tursunov', 'Dilshod Karimov', 'Dasturlashni noldan boshlovchilar uchun amaliy qo‘llanma.', 'Dasturlash', 68, '#7c3aed', ['Dasturlash kichik masalalardan boshlanadi. Avval ekranga matn chiqarishni o‘rganing.', 'Keyin o‘zgaruvchilar va oddiy hisob-kitoblarga o‘ting.']],
      ['e4', 'ilmiy', 'Talaba uchun vaqtni boshqarish', 'Nargiza Qodirova', 'Malika Rustamova', 'Imtihon va darslarga samarali tayyorlanish usullari.', 'Rivojlanish', 35, '#b45309', ['Kun rejasini kechqurun tuzing. Eng muhim uchta ishni belgilang.', 'Darsdan keyingi qisqa takrorlash ko‘p soatlik tayyorgarlikdan samaraliroq.']],
      ['e5', 'adabiy', 'Bahor hikoyalari', 'Zafarbek Toshmatov', 'Nodira Saidova', 'Farg‘ona vodiysi manzaralari va insoniy mehr haqida qisqa hikoyalar.', 'Hikoyalar', 48, '#be185d', ['Tong yorishganda hovli supurilib, daraxtlar ostida birinchi gullar ochilgan edi.', 'Bobo choynakni ko‘tarib ayvonga chiqdi va nevarasini yoniga chaqirdi.']],
      ['e6', 'adabiy', 'Yozgi she’rlar', 'Shohrux Mirzo', 'Nodira Saidova', 'Yoshlik, tabiat va orzular haqidagi she’rlar to‘plami.', 'She’riyat', 25, '#0e7490', ['Shamol daryo bo‘yida sekin pichirladi,', 'kun esa oltin nurlarini suvga yoyib yubordi.']],
      ['e7', 'adabiy', 'Qadimiy xarita', 'Ulug‘bek Hasanov', 'Dilshod Karimov', 'Uch do‘stning unutilgan orol sari sarguzashtli sayohati.', 'Sarguzasht', 90, '#9a3412', ['Eski sandiqdan topilgan xarita kichik bir orolni ko‘rsatardi.', 'Ertasi kuni uch do‘st qayiqqa o‘tirib, noma’lum sohil sari suzib ketdi.']]
    ];
    for (const [id, cat, title, author, narrator, desc, tag, min, color, text] of seedEbooks) {
      insEb.run(id, cat, title, author, narrator, desc, tag, min, color, JSON.stringify(text));
    }
  }

  cleanupDemoArtifacts();
}

initSchema();
seedIfEmpty();

function ensureSystemShelves(userId) {
  const existing = db.prepare('SELECT system_key FROM shelves WHERE user_id = ? AND is_system = 1').all(userId);
  const keys = new Set(existing.map(x => x.system_key));
  const ins = db.prepare('INSERT INTO shelves (user_id, name, is_public, is_system, system_key) VALUES (?, ?, 0, 1, ?)');
  if (!keys.has('later')) ins.run(userId, 'Keyin o‘qiyman', 'later');
  if (!keys.has('favorites')) ins.run(userId, 'Sevimlilar', 'favorites');
}

function expireReservations() {
  db.prepare(`
    UPDATE used_books
    SET status = 'active', reserved_by = NULL, reserved_until = NULL
    WHERE status = 'reserved' AND reserved_until IS NOT NULL AND reserved_until <= datetime('now')
  `).run();
}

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
  expireReservations();
  const sql = includeAll
    ? `SELECT id, title, author, seller_id AS sellerId, seller_name AS seller, seller_tg AS tg,
              orig_price AS orig, price, condition AS cond, place, image_path AS imagePath,
              status, reserved_by AS reservedBy, reserved_until AS reservedUntil, created_at AS createdAt
       FROM used_books ORDER BY id DESC`
    : `SELECT id, title, author, seller_id AS sellerId, seller_name AS seller, seller_tg AS tg,
              orig_price AS orig, price, condition AS cond, place, image_path AS imagePath,
              status, reserved_by AS reservedBy, reserved_until AS reservedUntil, created_at AS createdAt
       FROM used_books WHERE status IN ('active', 'reserved') ORDER BY id DESC`;
  return db.prepare(sql).all();
}

function listEbooks(includeDrafts = false) {
  const where = includeDrafts ? '' : `WHERE status = 'published'`;
  const rows = db.prepare(`
    SELECT id, cat, title, author, narrator, language, description, tag, minutes AS min,
           color, cover_path AS coverPath, sample_json, pdf_path AS pdfPath, audio_path AS audioPath,
           status, license_holder AS licenseHolder, license_until AS licenseUntil, views_count AS viewsCount, created_at AS createdAt
    FROM ebooks ${where} ORDER BY rowid DESC
  `).all();

  const chStmt = db.prepare(`
    SELECT id, ebook_id AS ebookId, chapter_no AS chapterNo, title, audio_path AS audioPath,
           duration_sec AS durationSec, text_content AS textContent
    FROM ebook_chapters WHERE ebook_id = ? ORDER BY chapter_no ASC, id ASC
  `);

  return rows.map(e => {
    const chapters = chStmt.all(e.id).map(c => ({
      id: c.id,
      chapterNo: c.chapterNo,
      title: c.title,
      hasAudio: Boolean(c.audioPath),
      durationSec: c.durationSec,
      textContent: c.textContent
    }));
    const totalSec = chapters.reduce((acc, c) => acc + (c.durationSec || 0), 0);
    return {
      id: e.id,
      cat: e.cat,
      title: e.title,
      author: e.author || '',
      narrator: e.narrator || '',
      language: e.language || 'O‘zbekcha',
      description: e.description || '',
      tag: e.tag,
      min: totalSec > 0 ? Math.max(1, Math.round(totalSec / 60)) : e.min,
      color: e.color,
      coverPath: e.coverPath || null,
      text: JSON.parse(e.sample_json || '[]'),
      hasPdf: Boolean(e.pdfPath),
      hasAudio: Boolean(e.audioPath) || chapters.some(c => c.hasAudio),
      status: e.status || 'published',
      licenseHolder: e.licenseHolder || '',
      licenseUntil: e.licenseUntil || null,
      viewsCount: e.viewsCount || 0,
      chapters
    };
  });
}

function addOrderHistory(orderId, status, note = '', changedBy = 'Tizim') {
  db.prepare(`INSERT INTO order_history (order_id, status, note, changed_by) VALUES (?, ?, ?, ?)`).run(orderId, status, note, changedBy);
}

function logSystemError(level, route, message) {
  try {
    db.prepare(`INSERT INTO error_logs (level, route, message) VALUES (?, ?, ?)`).run(level, String(route || '').slice(0, 120), String(message || '').slice(0, 500));
  } catch {}
}

function nextOrderNo() {
  const row = db.prepare('SELECT COALESCE(MAX(order_no), 100) + 1 AS nextNo FROM orders').get();
  return row.nextNo;
}

function getStats() {
  expireReservations();
  return {
    partners: db.prepare('SELECT COUNT(*) AS c FROM partners').get().c,
    students: db.prepare(`SELECT COUNT(*) AS c FROM users WHERE role = 'student'`).get().c,
    orders: db.prepare('SELECT COUNT(*) AS c FROM orders').get().c,
    activeListings: db.prepare(`SELECT COUNT(*) AS c FROM used_books WHERE status IN ('active', 'reserved')`).get().c,
    totalListings: db.prepare(`SELECT COUNT(*) AS c FROM used_books WHERE status != 'removed'`).get().c,
    openReports: db.prepare(`SELECT COUNT(*) AS c FROM reports WHERE status = 'open'`).get().c,
    pendingApps: db.prepare(`SELECT COUNT(*) AS c FROM partner_applications WHERE status = 'pending'`).get().c
  };
}

function publicUser(u) {
  if (!u) return null;
  return {
    id: u.id,
    name: u.name,
    username: u.username || null,
    tg: u.tg_username || null,
    tgConnected: Boolean(u.tg_chat_id),
    university: u.university,
    role: u.role,
    partnerId: u.partner_id || null,
    avatarPath: u.avatar_path || null,
    trialDays: u.trial_days ?? 90
  };
}

module.exports = {
  db,
  ensureSystemShelves,
  expireReservations,
  listPartners,
  listOffers,
  listUsedBooks,
  listEbooks,
  addOrderHistory,
  logSystemError,
  nextOrderNo,
  getStats,
  publicUser
};
