# BookMap — Full-Stack Kitob va Print Marketplace

Farg‘ona talabalari uchun kitob narxlarini solishtirish, PDF chop etish, ishlatilgan kitoblar savdosi, OpenStreetMap xaritasi, real vaqt yangilanishlar, Telegram bot xabarnomalari va serverdagi Google Gemini AI yordamchisi.

Hech qanday pullik xizmat yoki murakkab `npm install` talab qilmaydi — **Node.js 22.5+ (tavsiya: Node 24/26)** ichidagi tayyor `node:sqlite`, `node:http`, `node:crypto` va WebSocket modullari bilan ishlaydi.

## Amalga oshirilgan 11 ta imkoniyat

1. **Ma’lumotlar bazasi va server** — `SQLite` (`data/bookmap.sqlite`), sahifa yangilanganda ham barcha ma’lumotlar saqlanadi.
2. **Haqiqiy ro‘yxatdan o‘tish va kirish** — Telegram username + parol (`scrypt`), shuningdek **Telegram Mini App** (`initData`) va **Telegram Login Widget** HMAC tekshiruvi.
3. **Hamkorlar uchun alohida parolli kabinet** — har bir do‘kon va bosmaxona faqat o‘z ma’lumotini ko‘radi va tahrirlaydi.
4. **Haqiqiy xarita** — **OpenStreetMap + Leaflet**, Farg‘ona koordinatalari va GPS orqali real masofa (Haversine formulasi).
5. **PDF yuklash va bet sanash** — fayl serverga (`uploads/pdfs/`) yuklanadi, betlar soni avtomatik aniqlanadi va bosmaxona kabinetidan himoyalangan holda yuklab olinadi.
6. **Real vaqt yangilanishlar** — **WebSocket** orqali narx, qoldiq, e’lon va buyurtma holati barcha qurilmalarda darhol yangilanadi.
7. **Telegram bildirishnomalar** — yangi buyurtma tushganda hamkor/sotuvchiga, holat o‘zgarganda talabaga, shikoyat tushganda moderatorga xabar boradi.
8. **Serverdagi AI yordamchi** — **Google Gemini API** kaliti faqat serverda (`.env`) saqlanadi va javoblar bazadagi haqiqiy ma’lumotga tayanadi. Kalit qo‘yilmaganida ham bazaga tayanib ishlaydigan lokal rejim mavjud.
9. **E’lonlar nazorati va rasm yuklash** — JPG/PNG/WebP rasm yuklash, har bir e’londa **Shikoyat** tugmasi va alohida **Moderator paneli**.
10. **Xavfsizlik** — `scrypt` parol shifrlash, HMAC-SHA256 JWT token (`HttpOnly` cookie), so‘rovlarni cheklash (rate limit), magic-bytes fayl tekshiruvi, CSP xavfsizlik headerlari va XSS himoyasi.
11. **PWA va Telegram Mini App** — `manifest.json`, service worker (`sw.js`), telefonga o‘rnatish tugmasi, Telegram WebApp SDK va Docker/Render hosting fayllari.

## Ishga tushirish (kompyuterda)

```bash
copy .env.example .env
node src/server.js
```

Brauzerda oching: `http://localhost:3000`

### Standart demo loginlar (faqat birinchi ishga tushganda)

| Rol | Login | Parol (`.env` da o‘zgartiring) |
| --- | --- | --- |
| Moderator (admin) | `bookmap_admin` | `admin12345` |
| BookStore A | `store_a` | `hamkor12345` |
| BookStore B | `store_b` | `hamkor12345` |
| BookStore C | `store_c` | `hamkor12345` |
| Bosmaxona A | `print_a` | `hamkor12345` |
| Bosmaxona B | `print_b` | `hamkor12345` |
| Bosmaxona C | `print_c` | `hamkor12345` |

## Bepul API kalitlarni ulash

### 1. Google Gemini AI (bepul limitli)
1. [Google AI Studio](https://aistudio.google.com/apikey) dan API kalit oling.
2. `.env` faylida `GEMINI_API_KEY=...` qatorini to‘ldiring va serverni qayta ishga tushiring.

### 2. Telegram Bot va Mini App (bepul)
1. Telegram’da `@BotFather` orqali yangi bot yarating va tokenni `.env` ga yozing:
   - `TELEGRAM_BOT_TOKEN=...`
   - `TELEGRAM_BOT_USERNAME=bot_nomi`
   - `TELEGRAM_ADMIN_CHAT_ID=sizning_chat_id`
2. Botga `/newapp` yoki Menu Button orqali HTTPS domen manzilingizni kiritsangiz, **Telegram Mini App** sifatida ham ochiladi.
3. Har bir hamkor o‘z kabinetiga kirib, o‘zining `Telegram Chat ID` sini saqlasa, yangi buyurtma kelganda darhol xabar oladi.

## Internetga bepul joylash (GitHub + Render)

1. Loyiha fayllarini GitHub repozitoriyangizga `push` qiling (`.env`, `data/` va `uploads/` fayllari `.gitignore` bilan himoyalangan).
2. [Render.com](https://render.com) ga kiring -> **New +** -> **Blueprint** -> GitHub repongizni tanlang (`render.yaml` va `Dockerfile` avtomatik aniqlanadi).
3. `TELEGRAM_BOT_TOKEN`, `GEMINI_API_KEY` kabi maxfiy kalitlarni Render Environment Variables bo‘limida kiriting.
4. Eslatma: Render’ning bepul tarifida disk vaqtinchalik bo‘ladi. Doimiy saqlash uchun pullik **Persistent Disk** qo‘shish yoki keyinchalik bazani bepul **PostgreSQL (Neon/Supabase)** ga o‘tkazish tavsiya etiladi.
