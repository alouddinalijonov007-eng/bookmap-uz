'use strict';

const config = require('./config');

async function sendTelegramMessage(chatId, text) {
  if (!config.TELEGRAM_BOT_TOKEN || !chatId) {
    return { sent: false, reason: 'not_configured' };
  }
  const url = `https://api.telegram.org/bot${config.TELEGRAM_BOT_TOKEN}/sendMessage`;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: String(chatId),
        text: String(text).slice(0, 4000),
        disable_web_page_preview: true
      }),
      signal: AbortSignal.timeout(8000)
    });
    if (!res.ok) {
      return { sent: false, reason: `http_${res.status}` };
    }
    return { sent: true };
  } catch (err) {
    console.warn('[Telegram] Xabar yuborishda xatolik:', err.message);
    return { sent: false, reason: 'network_error' };
  }
}

function fmtSom(n) {
  return String(Math.round(Number(n) || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ') + ' so‘m';
}

async function notifyNewOrder({ order, partner, sellerChatId }) {
  const lines = [
    `🆕 Yangi buyurtma #BM-${order.order_no}`,
    `Mahsulot: ${order.item}`,
    `Summa: ${fmtSom(order.amount)}`,
    `Buyurtmachi: ${order.customer_name} (${order.customer_tg})`
  ];
  if (order.pdf_upload_id) {
    lines.push(`PDF fayl biriktirilgan (hamkor kabinetidan yuklab olish mumkin).`);
  }
  const text = lines.join('\n');

  const targets = new Set();
  if (partner?.tg_chat_id) targets.add(String(partner.tg_chat_id));
  if (sellerChatId) targets.add(String(sellerChatId));
  if (config.TELEGRAM_ADMIN_CHAT_ID) targets.add(String(config.TELEGRAM_ADMIN_CHAT_ID));

  const results = [];
  for (const chatId of targets) {
    results.push(await sendTelegramMessage(chatId, text));
  }
  return results;
}

async function notifyOrderStatus({ order, partnerName, studentChatId }) {
  const text = [
    `📦 Buyurtma holati yangilandi: #BM-${order.order_no}`,
    `Mahsulot: ${order.item}`,
    `Hamkor: ${partnerName}`,
    `Yangi holat: ${order.status}`
  ].join('\n');

  if (studentChatId) {
    return sendTelegramMessage(studentChatId, text);
  }
  return { sent: false, reason: 'no_student_chat_id' };
}

async function notifyReportToAdmin({ report, usedBook }) {
  if (!config.TELEGRAM_ADMIN_CHAT_ID) return { sent: false, reason: 'not_configured' };
  const text = [
    `⚠️ Yangi shikoyat #${report.id}`,
    `E’lon: ${usedBook.title} (${fmtSom(usedBook.price)})`,
    `Sotuvchi: ${usedBook.seller_name} (${usedBook.seller_tg})`,
    `Sabab: ${report.reason}`,
    report.details ? `Izoh: ${report.details}` : ''
  ].filter(Boolean).join('\n');
  return sendTelegramMessage(config.TELEGRAM_ADMIN_CHAT_ID, text);
}

module.exports = {
  isConfigured: () => Boolean(config.TELEGRAM_BOT_TOKEN),
  sendTelegramMessage,
  notifyNewOrder,
  notifyOrderStatus,
  notifyReportToAdmin
};
