'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT_DIR = path.resolve(__dirname, '..');

function loadEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return;
  const content = fs.readFileSync(filePath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

loadEnvFile(path.join(ROOT_DIR, '.env'));

const NODE_ENV = process.env.NODE_ENV || 'development';
const IS_PROD = NODE_ENV === 'production';

let tokenSecret = process.env.TOKEN_SECRET || '';
if (!tokenSecret) {
  const secretFile = path.join(ROOT_DIR, 'data', '.token_secret');
  if (fs.existsSync(secretFile)) {
    tokenSecret = fs.readFileSync(secretFile, 'utf8').trim();
  } else {
    fs.mkdirSync(path.dirname(secretFile), { recursive: true });
    tokenSecret = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(secretFile, tokenSecret, { mode: 0o600 });
    if (IS_PROD) {
      console.warn('[DIQQAT] TOKEN_SECRET .env da berilmagan. Mahalliy tasodifiy kalit yaratildi — production da albatta TOKEN_SECRET belgilang!');
    }
  }
}

const DB_PATH = path.resolve(ROOT_DIR, process.env.DB_PATH || './data/bookmap.sqlite');
const UPLOADS_DIR = path.resolve(ROOT_DIR, process.env.UPLOADS_DIR || './uploads');
const PDF_DIR = path.join(UPLOADS_DIR, 'pdfs');
const IMG_DIR = path.join(UPLOADS_DIR, 'images');
const EBOOK_DIR = path.join(UPLOADS_DIR, 'ebooks');
const AUDIO_DIR = path.join(UPLOADS_DIR, 'audio');
const BACKUPS_DIR = path.join(path.dirname(DB_PATH), 'backups');

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
fs.mkdirSync(PDF_DIR, { recursive: true });
fs.mkdirSync(IMG_DIR, { recursive: true });
fs.mkdirSync(EBOOK_DIR, { recursive: true });
fs.mkdirSync(AUDIO_DIR, { recursive: true });
fs.mkdirSync(BACKUPS_DIR, { recursive: true });

module.exports = {
  ROOT_DIR,
  NODE_ENV,
  IS_PROD,
  PORT: Math.max(1, parseInt(process.env.PORT || '3000', 10) || 3000),
  APP_URL: (process.env.APP_URL || '').replace(/\/+$/, ''),
  TOKEN_SECRET: tokenSecret,
  SEED_ADMIN_USERNAME: (process.env.SEED_ADMIN_USERNAME || 'bookmap_admin').replace(/^@/, ''),
  SEED_ADMIN_PASSWORD: process.env.SEED_ADMIN_PASSWORD || 'admin12345',
  SEED_PARTNER_PASSWORD: process.env.SEED_PARTNER_PASSWORD || 'hamkor12345',
  DB_PATH,
  UPLOADS_DIR,
  PDF_DIR,
  IMG_DIR,
  EBOOK_DIR,
  AUDIO_DIR,
  BACKUPS_DIR,
  MAX_PDF_BYTES: (parseFloat(process.env.MAX_PDF_MB) || 100) * 1024 * 1024,
  MAX_IMAGE_BYTES: (parseFloat(process.env.MAX_IMAGE_MB) || 10) * 1024 * 1024,
  MAX_AUDIO_BYTES: (parseFloat(process.env.MAX_AUDIO_MB) || 100) * 1024 * 1024,
  TELEGRAM_BOT_TOKEN: (process.env.TELEGRAM_BOT_TOKEN || '').trim(),
  TELEGRAM_BOT_USERNAME: (process.env.TELEGRAM_BOT_USERNAME || '').trim().replace(/^@/, ''),
  TELEGRAM_ADMIN_CHAT_ID: (process.env.TELEGRAM_ADMIN_CHAT_ID || '').trim(),
  GEMINI_API_KEY: (process.env.GEMINI_API_KEY || '').trim(),
  GEMINI_MODEL: (process.env.GEMINI_MODEL || 'gemini-2.5-flash').trim(),
  CORS_ORIGIN: (process.env.CORS_ORIGIN || '').trim(),
  DEFAULT_LAT: parseFloat(process.env.DEFAULT_LAT) || 40.3842,
  DEFAULT_LNG: parseFloat(process.env.DEFAULT_LNG) || 71.7843,
  COMMISSION_RATE: Math.max(0, Math.min(100, parseFloat(process.env.COMMISSION_RATE) || 5))
};
