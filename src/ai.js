'use strict';

const config = require('./config');
const { listPartners, listOffers, listUsedBooks, listEbooks } = require('./db');

const norm = s => String(s || '').toLowerCase().replace(/[‘’ʻʼ`´']/g, '');
const fmt = n => String(Math.round(Number(n) || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ') + ' so‘m';

function buildContext(userLat, userLng) {
  const partners = listPartners(userLat, userLng);
  const storeMap = new Map(partners.filter(p => p.kind === 'store').map(p => [p.id, p]));
  const offers = listOffers(userLat, userLng).filter(o => o.stock > 0);
  const shops = partners.filter(p => p.kind === 'print');
  const used = listUsedBooks(false).filter(u => u.status === 'active');
  const ebooks = listEbooks(false);

  return {
    kitoblar: offers.map(o => ({
      nom: o.title,
      muallif: o.author,
      dokon: `${o.storeName} (${o.storePlace})`,
      manzil: o.storeAddress,
      narx_som: o.price,
      masofa_km: o.dist,
      qoldiq: o.stock
    })),
    ishlatilgan_kitoblar: used.map(u => ({
      nom: u.title,
      muallif: u.author,
      narx_som: u.price,
      asl_narx_som: u.orig,
      holati: u.cond,
      joyi: u.place
    })),
    bosmaxonalar: shops.map(s => ({
      nom: `${s.name} (${s.place})`,
      manzil: s.address,
      bir_bet_narxi_som: s.perPage,
      masofa_km: s.dist,
      tayyor_soat: s.hours,
      reyting: s.rating
    })),
    print_formulasi: 'jami = betlar * bir_bet_narxi * (rangli bo‘lsa 4, qora-oq bo‘lsa 1) + muqova (muqovasiz 0, spiral 5000, qattiq 25000)',
    ekitoblar: ebooks.map(e => ({ nom: e.title, bolim: e.cat, teg: e.tag })),
    qoidalar: 'Ro‘yxatdan o‘tish pilot davrida bepul (90 kun). Do‘konlar o‘z narxini real vaqtda yangilaydi.',
    _raw: { partners, storeMap, offers, shops, used, ebooks }
  };
}

function localAnswer(raw, ctx) {
  const { offers, shops, used, ebooks } = ctx._raw;
  const q = norm(raw);

  if (/sotmoq|sotaman|sotish|joyla|elon/.test(q)) {
    return 'Kitobingizni “Kitob sotish” bo‘limida soting: ro‘yxatdan o‘tib, kitob nomi, asl narx, sotuv narxi va rasmni qo‘shing. Sotuv narxi asl narxdan past bo‘lishi kerak.';
  }

  const pm = q.match(/(\d{1,4})\s*(bet|betlik|varaq|list|sahifa)/);
  if (pm || /print|chop|pdf|nusxa|kseroks/.test(q)) {
    if (!pm) return 'Print narxini hisoblash uchun betlar sonini yozing. Masalan: “300 bet, ertaga kerak”.';
    const pages = Math.max(1, parseInt(pm[1], 10));
    const color = /rangli/.test(q);
    const bind = /qattiq/.test(q) ? 25000 : /spiral|pereplyot|muqova/.test(q) ? 5000 : 0;
    const calc = shops.map(s => ({ ...s, total: Math.round(pages * s.perPage * (color ? 4 : 1) + bind) }));
    if (!calc.length) return 'Hozircha bosmaxonalar qo‘shilmagan.';
    const cheap = [...calc].sort((a, b) => a.total - b.total)[0];
    const fast = [...calc].sort((a, b) => a.hours - b.hours)[0];
    const near = [...calc].sort((a, b) => a.dist - b.dist)[0];
    const urgent = /tez|ertaga|shoshil|bugun/.test(q);
    const lines = [
      `${pages} bet, A4 ${color ? 'rangli' : 'qora-oq'}${bind ? (bind === 25000 ? ', qattiq muqova' : ', spiral') : ''}:`,
      urgent
        ? `Eng tez: ${fast.name} (${fast.place}) — ${fmt(fast.total)}, ${fast.hours} soat, ${fast.dist} km.`
        : `Eng arzon: ${cheap.name} (${cheap.place}) — ${fmt(cheap.total)}, ${cheap.hours} soat, ${cheap.dist} km.`,
      urgent
        ? `Eng arzon: ${cheap.name} (${cheap.place}) — ${fmt(cheap.total)}, ${cheap.hours} soat.`
        : `Eng tez: ${fast.name} (${fast.place}) — ${fmt(fast.total)}, ${fast.hours} soat.`,
      `Eng yaqin: ${near.name} (${near.place}) — ${near.dist} km, ${fmt(near.total)}.`
    ];
    return lines.join('\n');
  }

  if (/e-?kitob|audio|mutolaa|tinglash/.test(q)) {
    return 'E-kitob va audio bo‘limida adabiy va ilmiy kitoblar bor: ' + ebooks.map(e => e.title).join('; ') + '. Namuna matn va audio bepul.';
  }

  if (/royxat|obuna|tolov|bepul|qancha turadi|xarita|qayerda joylash/.test(q)) {
    return 'Ro‘yxatdan o‘tish pilot davrida bepul. Xarita bo‘limida OpenStreetMap orqali barcha hamkorlarning aniq manzili va sizgacha bo‘lgan masofa ko‘rsatiladi.';
  }

  const words = q.split(/\s+/).filter(w => w.length > 3);
  const storeHits = offers.filter(o => {
    const t = norm(o.title + ' ' + o.author);
    return words.some(w => t.includes(w));
  });
  const usedHits = used.filter(u => {
    const t = norm(u.title + ' ' + u.author);
    return words.some(w => t.includes(w));
  }).sort((a, b) => a.price - b.price);

  if (storeHits.length || usedHits.length) {
    const out = [];
    if (storeHits.length) {
      const cheap = [...storeHits].sort((a, b) => a.price - b.price)[0];
      const near = [...storeHits].sort((a, b) => a.dist - b.dist)[0];
      out.push(`${cheap.title} (do‘konlarda):`);
      out.push(`Eng arzon: ${cheap.storeName} (${cheap.storePlace}) — ${fmt(cheap.price)}, qoldiq ${cheap.stock} dona.`);
      out.push(`Eng yaqin: ${near.storeName} (${near.storePlace}) — ${near.dist} km, ${fmt(near.price)}.`);
    }
    if (usedHits.length) {
      const u = usedHits[0];
      out.push(`Ishlatilgan nusxa: ${u.title} — ${fmt(u.price)} (asl narxi ${fmt(u.orig)}), holati: ${u.cond}, joyi: ${u.place}.`);
    }
    return out.join('\n');
  }

  if (/salom|assalom|hello/.test(q)) {
    return 'Salom! Men BookMap yordamchisiman. Bazadagi haqiqiy narxlar, yaqin do‘kon, ishlatilgan kitob yoki PDF chop etish haqida so‘rang.';
  }
  return 'Buni bazadan topa olmadim. Kitob nomi (masalan, “Atomic Habits”) yoki print haqida (“300 bet, ertaga kerak”) yozib ko‘ring.';
}

async function askAssistant(question, userLat, userLng) {
  const ctx = buildContext(userLat, userLng);
  const { _raw, ...publicCtx } = ctx;

  if (config.GEMINI_API_KEY) {
    try {
      const prompt = [
        'Sen BookMap ilovasining o‘zbek tilidagi AI yordamchisisan (Farg‘ona talabalari uchun kitob va print marketplace).',
        'Faqat quyidagi real ma’lumotlar bazasi kontekstiga tayan. Unda yo‘q kitob, narx yoki manzilni o‘ylab topma.',
        'Qisqa, aniq, 4–5 gapdan oshmaydigan javob ber. Narxlarni so‘mda yoz.',
        'MA’LUMOTLAR BAZASI: ' + JSON.stringify(publicCtx),
        'FOYDALANUVCHI SAVOLI: ' + question
      ].join('\n\n');

      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(config.GEMINI_MODEL)}:generateContent`;
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': config.GEMINI_API_KEY
        },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { temperature: 0.2, maxOutputTokens: 320 }
        }),
        signal: AbortSignal.timeout(12000)
      });

      if (res.ok) {
        const data = await res.json();
        const text = data?.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('').trim();
        if (text) {
          return { answer: text, mode: 'gemini', model: config.GEMINI_MODEL };
        }
      } else {
        console.warn('[Gemini AI] HTTP xatolik:', res.status);
      }
    } catch (err) {
      console.warn('[Gemini AI] So‘rov xatoligi:', err.message);
    }
  }

  return { answer: localAnswer(question, ctx), mode: 'local', model: null };
}

module.exports = {
  askAssistant,
  isGeminiConfigured: () => Boolean(config.GEMINI_API_KEY)
};
