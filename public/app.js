'use strict';

const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = n => String(Math.round(Number(n) || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ') + ' so‘m';

/* ---------- Ilova holati ---------- */
const state = {
  token: localStorage.getItem('bm_token') || null,
  user: null,
  partners: [],
  offers: [],
  usedBooks: [],
  ebooks: [],
  profile: null,
  stats: { partners: 0, students: 0, orders: 0, activeListings: 0, totalListings: 0, openReports: 0, pendingApps: 0 },
  cfg: { commissionRate: 5, defaultLat: 40.3842, defaultLng: 71.7843, aiMode: 'local', maxPdfMb: 100, maxImageMb: 10 },
  userLat: null,
  userLng: null,
  mkt: 'store',
  ebCat: 'all',
  uploadedPdf: null,
  pendingOrder: null,
  reportTarget: null,
  adminSelectedPartner: null,
  leafletMap: null,
  leafletLayer: null,
  ws: null,
  wsRetry: null,
  deferredInstall: null,
  reader: { ebook: null, fontSize: 15, pdfUrl: null, chapters: [] }
};

/* ---------- Yordamchi funksiyalar ---------- */
let toastTimer;
function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.style.display = 'block';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.style.display = 'none'; }, 3500);
}

function authHeaders(extra = {}) {
  const h = { ...extra };
  if (state.token) h.Authorization = `Bearer ${state.token}`;
  return h;
}

async function api(path, opts = {}) {
  const headers = authHeaders(opts.headers || {});
  let body = opts.body;
  if (body && !(body instanceof FormData) && typeof body === 'object') {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(body);
  }
  const res = await fetch(path, { ...opts, headers, body, credentials: 'same-origin' });
  let data = null;
  const ct = res.headers.get('content-type') || '';
  if (ct.includes('application/json')) data = await res.json();
  if (!res.ok) throw new Error(data?.error || `Server xatoligi (${res.status})`);
  return data;
}

function coordQuery() {
  if (Number.isFinite(state.userLat) && Number.isFinite(state.userLng)) {
    return `?lat=${encodeURIComponent(state.userLat)}&lng=${encodeURIComponent(state.userLng)}`;
  }
  return '';
}

function partnerById(id) {
  return state.partners.find(p => p.id === id) || null;
}

function timeAgoUz(iso) {
  if (!iso) return 'yaqinda';
  const d = new Date(iso.includes('T') ? iso : iso.replace(' ', 'T') + 'Z');
  if (Number.isNaN(d.getTime())) return iso;
  const sec = Math.max(0, Math.floor((Date.now() - d.getTime()) / 1000));
  if (sec < 60) return 'hozirgina';
  if (sec < 3600) return `${Math.floor(sec / 60)} daqiqa oldin`;
  if (sec < 86400) return `${Math.floor(sec / 3600)} soat oldin`;
  return `${Math.floor(sec / 86400)} kun oldin`;
}

/* ---------- Tungi / kunduzgi rejim ---------- */
function applyTheme(t) {
  if (t === 'dark' || t === 'light') {
    document.documentElement.setAttribute('data-theme', t);
    localStorage.setItem('bm_theme', t);
  } else {
    document.documentElement.removeAttribute('data-theme');
    localStorage.removeItem('bm_theme');
  }
  const cur = document.documentElement.getAttribute('data-theme');
  $('themeBtn').textContent = cur === 'dark' ? 'Kunduzgi' : 'Tungi';
}
applyTheme(localStorage.getItem('bm_theme') || '');
$('themeBtn').onclick = () => {
  const cur = document.documentElement.getAttribute('data-theme');
  applyTheme(cur === 'dark' ? 'light' : 'dark');
};

/* ---------- Offlayn saqlash (IndexedDB) ---------- */
const OfflineDB = {
  open() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open('bookmap-offline', 1);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains('books')) {
          req.result.createObjectStore('books', { keyPath: 'id' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  },
  async put(book) {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('books', 'readwrite');
      tx.objectStore('books').put(book);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  },
  async getAll() {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('books', 'readonly');
      const req = tx.objectStore('books').getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  },
  async remove(id) {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('books', 'readwrite');
      tx.objectStore('books').delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }
};

/* ---------- Tablar va modallar ---------- */
function showTab(name) {
  document.querySelectorAll('.panel').forEach(p => { p.hidden = p.id !== `tab-${name}`; });
  document.querySelectorAll('#tabs button').forEach(b => {
    const on = b.dataset.tab === name;
    b.classList.toggle('on', on);
    b.setAttribute('aria-selected', on);
  });
  if (name === 'books' && state.leafletMap) {
    setTimeout(() => state.leafletMap.invalidateSize(), 120);
  }
  if (name === 'sell') renderSell();
  if (name === 'profile') loadProfile();
  if (name === 'cabinet') renderCabinet();
  if (name === 'mod') loadModeratorDashboard();
}
document.querySelectorAll('#tabs button').forEach(b => { b.onclick = () => showTab(b.dataset.tab); });

function openModal(id) {
  const m = $(id);
  m.classList.add('open');
  const f = m.querySelector('input,select,textarea,button');
  if (f) f.focus();
}
function closeModals() {
  document.querySelectorAll('.backdrop').forEach(m => m.classList.remove('open'));
}
document.querySelectorAll('[data-close]').forEach(b => { b.onclick = closeModals; });
document.querySelectorAll('.backdrop').forEach(m => m.addEventListener('click', e => { if (e.target === m) closeModals(); }));
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeModals(); });

/* ---------- Telegram Mini App & PWA ---------- */
function initTelegramMiniApp() {
  const tg = window.Telegram?.WebApp;
  if (!tg) return;
  try {
    tg.ready();
    tg.expand();
    if (tg.colorScheme === 'dark' && !localStorage.getItem('bm_theme')) {
      applyTheme('dark');
    }
    if (tg.initData && !state.user) {
      api('/api/auth/telegram-webapp', { method: 'POST', body: { initData: tg.initData } })
        .then(data => {
          setSession(data.token, data.user);
          toast(`Telegram orqali kirdingiz: ${data.user.name}`);
        })
        .catch(() => {});
    }
  } catch {}
}

function initPwa() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }
  window.addEventListener('beforeinstallprompt', e => {
    e.preventDefault();
    state.deferredInstall = e;
    $('installBtn').hidden = false;
  });
  $('installBtn').onclick = async () => {
    if (!state.deferredInstall) return;
    state.deferredInstall.prompt();
    await state.deferredInstall.userChoice.catch(() => {});
    state.deferredInstall = null;
    $('installBtn').hidden = true;
  };
}

function setupTelegramWidget() {
  const slot = $('tgWidgetSlot');
  if (!slot || !state.cfg.telegramBotUsername || slot.dataset.loaded === '1') return;
  slot.dataset.loaded = '1';
  window.onTelegramAuth = async user => {
    try {
      const data = await api('/api/auth/telegram-widget', { method: 'POST', body: user });
      setSession(data.token, data.user);
      closeModals();
      toast(`Telegram orqali kirdingiz: ${data.user.name}`);
    } catch (err) { toast(err.message); }
  };
  const s = document.createElement('script');
  s.async = true;
  s.src = 'https://telegram.org/js/telegram-widget.js?22';
  s.setAttribute('data-telegram-login', state.cfg.telegramBotUsername);
  s.setAttribute('data-size', 'medium');
  s.setAttribute('data-onauth', 'onTelegramAuth(user)');
  s.setAttribute('data-request-access', 'write');
  slot.innerHTML = '';
  slot.appendChild(s);
}

/* ---------- WebSocket ---------- */
function connectWebSocket() {
  if (state.ws) try { state.ws.close(); } catch {}
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const tok = state.token ? `?token=${encodeURIComponent(state.token)}` : '';
  const ws = new WebSocket(`${proto}//${location.host}/ws${tok}`);
  state.ws = ws;

  const setLive = (on, label) => {
    $('liveDot').classList.toggle('on', on);
    $('liveText').textContent = label;
  };
  ws.onopen = () => setLive(true, 'Jonli');
  ws.onclose = () => {
    setLive(false, 'Qayta ulanmoqda');
    clearTimeout(state.wsRetry);
    state.wsRetry = setTimeout(connectWebSocket, 3000);
  };
  ws.onerror = () => setLive(false, 'Aloqa uzildi');
  ws.onmessage = ev => {
    try {
      const msg = JSON.parse(ev.data);
      if (msg.event === 'offers_updated' || msg.event === 'partners_updated') {
        refreshOffersAndPartners();
      } else if (msg.event === 'used_updated') {
        state.usedBooks = msg.data || [];
        renderBooks();
        renderHero();
        if (!$('tab-sell').hidden) renderSell();
        if (!$('tab-mod').hidden) loadModeratorDashboard();
      } else if (msg.event === 'ebooks_updated') {
        state.ebooks = msg.data || [];
        renderEbooks();
        if (!$('tab-mod').hidden) loadModeratorDashboard();
      } else if (msg.event === 'stats_updated') {
        state.stats = msg.data || state.stats;
        renderHero();
      } else if (msg.event === 'order_created') {
        toast(`Yangi buyurtma tushdi: #BM-${msg.data.orderNo}`);
        if (!$('tab-cabinet').hidden) renderCabinet();
        if (!$('tab-sell').hidden) renderSell();
      } else if (msg.event === 'order_updated') {
        toast(`Buyurtma #BM-${msg.data.no} holati: ${msg.data.status}`);
        if (!$('tab-cabinet').hidden) renderCabinet();
        if (!$('tab-sell').hidden) renderSell();
        if (!$('tab-profile').hidden) loadProfile();
      }
    } catch {}
  };
}

async function refreshOffersAndPartners() {
  try {
    const q = coordQuery();
    const [pData, oData] = await Promise.all([api(`/api/partners${q}`), api(`/api/offers${q}`)]);
    state.partners = pData.partners;
    state.offers = oData.offers;
    renderBooks();
    renderPrint();
    renderMap();
    renderEbooks();
    if (!$('tab-cabinet').hidden && state.user && (state.user.role === 'partner' || state.user.role === 'admin')) {
      renderCabinet();
    }
  } catch {}
}

/* ---------- Autentifikatsiya ---------- */
function setSession(token, user) {
  state.token = token;
  state.user = user;
  if (token) localStorage.setItem('bm_token', token);
  else localStorage.removeItem('bm_token');
  renderUser();
  renderSell();
  renderBooks();
  renderCabinet();
  renderEbooks();
  if (user) loadProfile(true);
  else state.profile = null;
  connectWebSocket();
}

function renderUser() {
  const u = state.user;
  $('modTabBtn').hidden = !(u && u.role === 'admin');
  if (!u) {
    $('userBox').innerHTML = `<button class="btn gold sm" id="openAuthBtn">Kirish / Ro‘yxatdan o‘tish</button>`;
    $('openAuthBtn').onclick = () => { setAuthMode('login'); openModal('mAuth'); setupTelegramWidget(); };
    return;
  }
  const roleLabel = u.role === 'admin' ? 'Moderator' : u.role === 'partner' ? 'Hamkor' : `bepul: ${u.trialDays} kun`;
  $('userBox').innerHTML = `
    <span class="pill">${esc(u.name)} · ${esc(roleLabel)}</span>
    <button class="btn line sm" id="logoutBtn">Chiqish</button>
  `;
  $('logoutBtn').onclick = doLogout;
}

async function doLogout() {
  try { await api('/api/auth/logout', { method: 'POST' }); } catch {}
  setSession(null, null);
  toast('Tizimdan chiqdingiz.');
  if (!$('tab-mod').hidden) showTab('books');
}

function setAuthMode(mode) {
  document.querySelectorAll('#authSeg button').forEach(b => b.classList.toggle('on', b.dataset.amode === mode));
  $('loginForm').hidden = mode !== 'login';
  $('regForm').hidden = mode !== 'reg';
  $('mAuthT').textContent = mode === 'login' ? 'Hisobga kirish' : 'Talaba ro‘yxatdan o‘tishi';
}
document.querySelectorAll('#authSeg button').forEach(b => { b.onclick = () => setAuthMode(b.dataset.amode); });

$('loginForm').onsubmit = async e => {
  e.preventDefault();
  try {
    const data = await api('/api/auth/login', {
      method: 'POST',
      body: { login: $('lUser').value.trim(), password: $('lPass').value }
    });
    setSession(data.token, data.user);
    e.target.reset();
    closeModals();
    toast(`Xush kelibsiz, ${data.user.name}!`);
    if (data.user.role === 'partner') showTab('cabinet');
    if (data.user.role === 'admin') showTab('mod');
  } catch (err) { toast(err.message); }
};

$('regForm').onsubmit = async e => {
  e.preventDefault();
  try {
    const data = await api('/api/auth/register', {
      method: 'POST',
      body: { name: $('rName').value.trim(), tg: $('rTg').value.trim(), password: $('rPass').value, university: $('rUni').value }
    });
    setSession(data.token, data.user);
    e.target.reset();
    closeModals();
    toast('Ro‘yxatdan o‘tdingiz! Pilot davrida hammasi bepul.');
  } catch (err) { toast(err.message); }
};

/* ---------- Hero ---------- */
function renderHero() {
  const s = state.stats;
  $('heroPills').innerHTML =
    `<span class="pill">Hudud: Farg‘ona shahri</span>` +
    `<span class="pill">Hamkorlar: ${s.partners}</span>` +
    `<span class="pill">Talabalar: ${s.students}</span>` +
    `<span class="pill">E’lonlar: ${s.activeListings}</span>`;
}

/* ---------- Xarita (OpenStreetMap + Leaflet) ---------- */
function renderMap() {
  const box = $('mapBox');
  if (typeof window.L === 'undefined') {
    box.innerHTML = `<div class="map-fallback">` + state.partners.map(p => `
      <div class="item" style="margin:0;padding:9px 11px">
        <div class="main">
          <div class="title" style="font-size:13.5px">${esc(p.name)} <span class="tag ${p.kind === 'print' ? '' : 'warn'}">${p.kind === 'print' ? 'Bosmaxona' : 'Do‘kon'}</span></div>
          <div class="small">${esc(p.address || p.place)} · <b>${p.dist} km</b></div>
        </div>
      </div>`).join('') + `</div>`;
    return;
  }

  const centerLat = Number.isFinite(state.userLat) ? state.userLat : state.cfg.defaultLat;
  const centerLng = Number.isFinite(state.userLng) ? state.userLng : state.cfg.defaultLng;

  if (!state.leafletMap) {
    box.innerHTML = '';
    state.leafletMap = L.map(box).setView([centerLat, centerLng], 13);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '&copy; OpenStreetMap' }).addTo(state.leafletMap);
    state.leafletLayer = L.layerGroup().addTo(state.leafletMap);
  } else {
    state.leafletLayer.clearLayers();
  }

  const bounds = [];
  if (Number.isFinite(state.userLat) && Number.isFinite(state.userLng)) {
    const meIcon = L.divIcon({ className: '', html: '<div class="bm-pin me">Siz</div>', iconAnchor: [16, 12] });
    L.marker([state.userLat, state.userLng], { icon: meIcon }).addTo(state.leafletLayer).bindPopup('<b>Sizning joylashuvingiz</b>');
    bounds.push([state.userLat, state.userLng]);
  }

  state.partners.forEach(p => {
    const icon = L.divIcon({ className: '', html: `<div class="bm-pin ${p.kind}">${esc(p.name)}</div>`, iconAnchor: [40, 12] });
    const extra = p.kind === 'print' ? `<br>1 bet: ${fmt(p.perPage)} · ${p.hours} soat` : '';
    L.marker([p.lat, p.lng], { icon }).addTo(state.leafletLayer)
      .bindPopup(`<b>${esc(p.name)}</b><br>${esc(p.address || p.place)}<br>Masofa: <b>${p.dist} km</b>${extra}`);
    bounds.push([p.lat, p.lng]);
  });

  if (bounds.length) state.leafletMap.fitBounds(bounds, { padding: [36, 36], maxZoom: 15 });
}

$('geoBtn').onclick = () => {
  if (!navigator.geolocation) { toast('Brauzeringiz joylashuvni qo‘llab-quvvatlamaydi.'); return; }
  $('geoStatus').textContent = 'Joylashuvingiz aniqlanmoqda…';
  navigator.geolocation.getCurrentPosition(
    async pos => {
      state.userLat = pos.coords.latitude;
      state.userLng = pos.coords.longitude;
      $('geoStatus').textContent = 'Masofalar sizning haqiqiy joylashuvingizdan hisoblanmoqda.';
      await refreshOffersAndPartners();
      toast('Joylashuv aniqlandi! Masofalar yangilandi.');
    },
    () => {
      $('geoStatus').textContent = 'Joylashuv ruxsati berilmadi. Farg‘ona markazidan masofa ko‘rsatilmoqda.';
      toast('Joylashuvni olishga ruxsat berilmadi.');
    },
    { enableHighAccuracy: true, timeout: 8000 }
  );
};

/* ---------- Kitoblar va ishlatilgan kitoblar ---------- */
function setMkt(m) {
  state.mkt = m;
  $('bookSort').innerHTML = m === 'store'
    ? '<option value="price">Eng arzon</option><option value="dist">Eng yaqin</option>'
    : '<option value="price">Eng arzon</option><option value="new">Eng yangi</option>';
  renderBooks();
}
document.querySelectorAll('#mktSeg button').forEach(b => { b.onclick = () => setMkt(b.dataset.mkt); });
$('bookQ').addEventListener('input', renderBooks);
$('bookSort').addEventListener('change', renderBooks);

function renderBooks() {
  const visibleUsed = state.usedBooks.filter(u => u.status === 'active' || u.status === 'reserved');
  document.querySelectorAll('#mktSeg button').forEach(b => {
    b.classList.toggle('on', b.dataset.mkt === state.mkt);
    if (b.dataset.mkt === 'used') b.textContent = `Foydalanuvchilardan (${visibleUsed.length})`;
  });

  const q = $('bookQ').value.trim().toLowerCase();
  const sort = $('bookSort').value;

  if (state.mkt === 'used') {
    const list = visibleUsed.filter(u => !q || u.title.toLowerCase().includes(q) || u.author.toLowerCase().includes(q));
    list.sort((a, b) => sort === 'price' ? a.price - b.price : b.id - a.id);
    $('booksList').innerHTML = list.length ? list.map(u => {
      const mine = state.user && u.sellerId === state.user.id;
      const isReserved = u.status === 'reserved';
      const disc = Math.round((1 - u.price / u.orig) * 100);
      const imgHtml = u.imagePath ? `<img class="thumb" src="${esc(u.imagePath)}" alt="${esc(u.title)}" loading="lazy">` : '';
      return `
        <div class="item">
          ${imgHtml}
          <div class="main">
            <div class="title">${esc(u.title)} <small>${esc(u.author)}</small></div>
            <div class="meta">
              <span class="tag ${isReserved ? 'out' : 'warn'}">${isReserved ? '24 soat band' : 'Ishlatilgan'}</span>
              <span>Holati: ${esc(u.cond)}</span>
              <span>Joyi: ${esc(u.place)}</span>
              <span>Sotuvchi: ${esc(u.seller)}</span>
            </div>
          </div>
          <div class="right">
            <div class="price">${fmt(u.price)}</div>
            <div class="small"><s>${fmt(u.orig)}</s> · −${disc}%</div>
            <div class="row" style="justify-content:flex-end;margin-top:6px">
              <button class="btn line sm" data-report="${u.id}">Shikoyat</button>
              <button class="btn line sm" data-used="${u.id}" data-uact="reserve" ${mine || isReserved ? 'disabled' : ''}>Band qilish</button>
              <button class="btn blue sm" data-used="${u.id}" data-uact="buy" ${mine || isReserved ? 'disabled' : ''}>${mine ? 'Sizniki' : (isReserved ? 'Band' : 'Sotib olish')}</button>
            </div>
          </div>
        </div>`;
    }).join('') : '<p class="small">Hozircha e’lon yo‘q. “Kitob sotish” bo‘limida birinchi e’lonni joylang.</p>';

    $('booksList').querySelectorAll('[data-used]').forEach(b => b.onclick = () => {
      const u = state.usedBooks.find(x => x.id == b.dataset.used);
      if (!u) return;
      const act = b.dataset.uact === 'reserve' ? 'reserve' : 'buy';
      openOrder({
        kind: 'used',
        usedBookId: u.id,
        action: act,
        item: `${u.title} (ishlatilgan, 1 dona${act === 'reserve' ? ', 24 soat band' : ''})`,
        partnerLabel: `Sotuvchi: ${u.seller} (${u.place})`,
        amount: u.price
      });
    });
    $('booksList').querySelectorAll('[data-report]').forEach(b => b.onclick = () => {
      const u = state.usedBooks.find(x => x.id == b.dataset.report);
      if (!u) return;
      state.reportTarget = u;
      $('mReportD').textContent = `E’lon: ${u.title} — ${fmt(u.price)} (${u.seller})`;
      $('repDetails').value = '';
      openModal('mReport');
    });
    return;
  }

  const list = state.offers.filter(o => !q || o.title.toLowerCase().includes(q) || o.author.toLowerCase().includes(q));
  list.sort((a, b) => sort === 'price' ? a.price - b.price : a.dist - b.dist);
  $('booksList').innerHTML = list.length ? list.map(o => `
    <div class="item">
      <div class="main">
        <div class="title">${esc(o.title)} <small>${esc(o.author)}</small></div>
        <div class="meta">
          <span>${esc(o.storeName)} (${esc(o.storePlace)})</span>
          <span>${o.dist} km</span>
          <span class="tag ${o.stock ? '' : 'out'}">${o.stock ? `Mavjud: ${o.stock} dona` : 'Tugagan'}</span>
        </div>
      </div>
      <div class="right">
        <div class="price">${fmt(o.price)}</div>
        <div class="small">Yangilangan: ${esc(timeAgoUz(o.updatedAt))}</div>
        <div class="row" style="justify-content:flex-end;margin-top:6px">
          <button class="btn line sm" ${o.stock ? '' : 'disabled'} data-book="${o.id}" data-act="Band qilish">Band qilish</button>
          <button class="btn blue sm" ${o.stock ? '' : 'disabled'} data-book="${o.id}" data-act="Buyurtma">Buyurtma</button>
        </div>
      </div>
    </div>`).join('') : '<p class="small">Kitob topilmadi.</p>';

  $('booksList').querySelectorAll('[data-book]').forEach(b => b.onclick = () => {
    const o = state.offers.find(x => x.id == b.dataset.book);
    if (!o) return;
    openOrder({
      kind: 'book',
      offerId: o.id,
      action: b.dataset.act,
      item: `${o.title} (1 dona), ${b.dataset.act}`,
      partnerLabel: `${o.storeName} (${o.storePlace})`,
      amount: o.price
    });
  });
}

/* ---------- Shikoyat ---------- */
$('reportForm').onsubmit = async e => {
  e.preventDefault();
  if (!state.reportTarget) return;
  try {
    await api(`/api/used-books/${state.reportTarget.id}/report`, {
      method: 'POST',
      body: { reason: $('repReason').value, details: $('repDetails').value.trim() }
    });
    state.reportTarget = null;
    closeModals();
    toast('Shikoyat moderatorga yuborildi. Rahmat!');
  } catch (err) { toast(err.message); }
};

/* ---------- Kitob sotish ---------- */
$('sImg').onchange = e => {
  const f = e.target.files[0];
  const img = $('sImgPreview');
  if (!f) { img.removeAttribute('src'); img.hidden = true; return; }
  img.src = URL.createObjectURL(f);
  img.hidden = false;
};

function sellHint() {
  const o = +$('sOrig').value, p = +$('sPrice').value;
  $('sellHint').textContent = o > 0 && p > 0
    ? (p >= o ? 'Sotuv narxi asl narxdan past bo‘lishi kerak.' : `Chegirma: ${Math.round((1 - p / o) * 100)}%`)
    : 'Tavsiya: asl narxning 40–60 foizi.';
}
['sOrig', 'sPrice'].forEach(id => $(id).addEventListener('input', sellHint));

async function renderSell() {
  const form = $('sellForm');
  if (!state.user) {
    $('sellGate').innerHTML = `<div class="banner warn">E’lon joylash va buyurtmalarni kuzatish uchun tizimga kiring. <button type="button" class="btn sm" id="gateAuthBtn" style="margin-left:6px">Kirish / Ro‘yxatdan o‘tish</button></div>`;
    $('gateAuthBtn').onclick = () => { setAuthMode('reg'); openModal('mAuth'); setupTelegramWidget(); };
    form.hidden = true;
    $('myList').innerHTML = '<p class="small">Kirish talab qilinadi.</p>';
    $('mySales').innerHTML = '<p class="small">Kirish talab qilinadi.</p>';
    $('myPurchases').innerHTML = '<p class="small">Kirish talab qilinadi.</p>';
    return;
  }
  $('sellGate').innerHTML = '';
  form.hidden = false;

  try {
    const data = await api('/api/my/overview');
    $('myList').innerHTML = data.myListings.length ? data.myListings.map(u => `
      <div class="item">
        ${u.imagePath ? `<img class="thumb" src="${esc(u.imagePath)}" alt="" loading="lazy">` : ''}
        <div class="main">
          <div class="title">${esc(u.title)}</div>
          <div class="meta">
            <span>${fmt(u.price)} <s>${fmt(u.orig)}</s></span>
            <span class="tag ${u.status === 'active' ? '' : (u.status === 'reserved' ? 'warn' : 'out')}">${u.status === 'active' ? 'Sotuvda' : u.status === 'reserved' ? 'Band qilingan' : u.status === 'sold' ? 'Sotilgan' : 'O‘chirilgan'}</span>
          </div>
        </div>
        ${u.status === 'active' ? `
          <div class="row">
            <button class="btn line sm" data-edit-used="${u.id}">Tahrirlash</button>
            <button class="btn danger sm" data-del="${u.id}">O‘chirish</button>
          </div>` : ''}
      </div>`).join('') : '<p class="small">Hali e’lon joylamagansiz.</p>';

    $('myList').querySelectorAll('[data-edit-used]').forEach(b => b.onclick = () => {
      const u = data.myListings.find(x => x.id == b.dataset.editUsed);
      if (!u) return;
      $('euId').value = u.id;
      $('euTitle').value = u.title;
      $('euAuthor').value = u.author;
      $('euOrig').value = u.orig;
      $('euPrice').value = u.price;
      $('euCond').value = u.cond;
      $('euPlace').value = u.place;
      openModal('mEditUsed');
    });

    $('myList').querySelectorAll('[data-del]').forEach(b => b.onclick = async () => {
      if (!confirm('Haqiqatan ham ushbu e’lonni o‘chirmoqchimisiz?')) return;
      try {
        const res = await api(`/api/used-books/${b.dataset.del}`, { method: 'DELETE' });
        state.usedBooks = res.usedBooks;
        renderSell();
        renderBooks();
        toast('E’lon o‘chirildi.');
      } catch (err) { toast(err.message); }
    });

    const statuses = ['Yangi buyurtma', 'Qabul qilindi', 'Tayyor', 'Topshirildi', 'Bekor qilindi'];
    $('mySales').innerHTML = data.mySales.length ? data.mySales.map(o => `
      <div class="item">
        <div class="main">
          <div class="title">#BM-${o.no} <small>${esc(o.item)}</small></div>
          <div class="meta"><span>${fmt(o.amount)}</span><span>Xaridor: ${esc(o.customerName)} (${esc(o.customerTg)})</span></div>
        </div>
        <select data-sord="${o.id}" aria-label="Buyurtma holati">${statuses.map(s => `<option${o.status === s ? ' selected' : ''}>${s}</option>`).join('')}</select>
      </div>`).join('') : '<p class="small">Hozircha sotuv buyurtmalari yo‘q.</p>';

    $('mySales').querySelectorAll('[data-sord]').forEach(sel => sel.onchange = async () => {
      try {
        await api(`/api/orders/${sel.dataset.sord}/status`, { method: 'PATCH', body: { status: sel.value } });
        toast(`Holat yangilandi: ${sel.value}`);
      } catch (err) { toast(err.message); }
    });

    $('myPurchases').innerHTML = renderPurchasesHtml(data.myPurchases);
    bindPurchaseActions($('myPurchases'));
  } catch (err) { toast(err.message); }
}

function renderPurchasesHtml(list) {
  if (!list || !list.length) return '<p class="small">Hozircha buyurtmalaringiz yo‘q.</p>';
  return list.map(o => `
    <div class="item">
      <div class="main">
        <div class="title">#BM-${o.no} <small>${esc(o.item)}</small></div>
        <div class="meta">
          <span>${fmt(o.amount)}</span>
          <span class="tag ${o.status === 'Tayyor' || o.status === 'Topshirildi' ? '' : (o.status === 'Bekor qilindi' ? 'out' : 'warn')}">${esc(o.status)}</span>
        </div>
        ${o.history && o.history.length ? `<div class="small" style="margin-top:4px">Tarix: ${o.history.map(h => esc(h.status)).join(' → ')}</div>` : ''}
      </div>
      <div class="row">
        ${o.pdfUploadId ? `<a class="btn line sm" href="/api/orders/${o.id}/pdf">Fayl</a>` : ''}
        ${o.status === 'Yangi buyurtma' ? `<button class="btn danger sm" data-cancel-ord="${o.id}">Bekor qilish</button>` : ''}
      </div>
    </div>`).join('');
}

function bindPurchaseActions(container) {
  container.querySelectorAll('[data-cancel-ord]').forEach(b => b.onclick = async () => {
    if (!confirm('Buyurtmani bekor qilasizmi?')) return;
    try {
      await api(`/api/orders/${b.dataset.cancelOrd}/cancel`, { method: 'POST' });
      toast('Buyurtma bekor qilindi.');
      renderSell();
      if (!$('tab-profile').hidden) loadProfile();
      refreshOffersAndPartners();
    } catch (err) { toast(err.message); }
  });
}

$('editUsedForm').onsubmit = async e => {
  e.preventDefault();
  try {
    const res = await api(`/api/used-books/${$('euId').value}`, {
      method: 'PATCH',
      body: {
        title: $('euTitle').value.trim(),
        author: $('euAuthor').value.trim(),
        orig: +$('euOrig').value,
        price: +$('euPrice').value,
        cond: $('euCond').value,
        place: $('euPlace').value.trim()
      }
    });
    state.usedBooks = res.usedBooks;
    closeModals();
    renderSell();
    renderBooks();
    toast('E’lon yangilandi!');
  } catch (err) { toast(err.message); }
};

$('sellForm').onsubmit = async e => {
  e.preventDefault();
  if (!state.user) { openModal('mAuth'); return; }
  const btn = $('sellSubmitBtn');
  btn.disabled = true;
  try {
    const fd = new FormData();
    fd.append('title', $('sTitle').value.trim());
    fd.append('author', $('sAuthor').value.trim());
    fd.append('orig', $('sOrig').value);
    fd.append('price', $('sPrice').value);
    fd.append('cond', $('sCond').value);
    fd.append('place', $('sPlace').value.trim());
    if ($('sImg').files[0]) fd.append('image', $('sImg').files[0]);

    const res = await api('/api/used-books', { method: 'POST', body: fd });
    state.usedBooks = res.usedBooks;
    e.target.reset();
    $('sImgPreview').removeAttribute('src');
    $('sImgPreview').hidden = true;
    sellHint();
    renderSell();
    renderBooks();
    toast('E’lon bazaga saqlandi va “Kitoblar” bo‘limida ko‘rinadi.');
  } catch (err) { toast(err.message); }
  finally { btn.disabled = false; }
};

/* ---------- Chop etish (Print) ---------- */
function printCalc(pages, copies, isColor, duplex, bindKey) {
  const bindPrice = bindKey === 'hard' ? 25000 : bindKey === 'spiral' ? 5000 : 0;
  const mult = isColor ? 4 : 1;
  const duplexFactor = duplex ? 0.85 : 1;
  return state.partners.filter(p => p.kind === 'print').map(p => {
    const perCopy = Math.round(pages * p.perPage * mult * duplexFactor + bindPrice);
    return { ...p, total: perCopy * copies };
  });
}

function renderPrint() {
  const pages = Math.max(1, parseInt($('pages').value, 10) || 1);
  const copies = Math.max(1, parseInt($('pcopies').value, 10) || 1);
  const isColor = $('ptype').value === '1';
  const duplex = $('pduplex').value === '1';
  const bindKey = $('pbind').value;
  const pageRange = $('prange').value.trim() || 'Hammasi';
  const sort = $('psort').value;
  const list = printCalc(pages, copies, isColor, duplex, bindKey);

  if (!list.length) {
    $('saving').textContent = 'Hozircha bosmaxonalar mavjud emas.';
    $('printList').innerHTML = '';
    return;
  }
  const mx = Math.max(...list.map(x => x.total));
  const mn = Math.min(...list.map(x => x.total));
  $('saving').textContent = `${pages} bet × ${copies} nusxa buyurtmada eng arzon va eng qimmat bosmaxona farqi: ${fmt(mx - mn)}. Shuncha tejaysiz.`;
  list.sort((a, b) => sort === 'price' ? a.total - b.total : sort === 'dist' ? a.dist - b.dist : a.hours - b.hours);

  $('printList').innerHTML = list.map(p => `
    <div class="item">
      <div class="main">
        <div class="title">${esc(p.name)} <small>${esc(p.place)} · reyting ${p.rating}</small></div>
        <div class="meta">
          <span>${p.dist} km</span>
          <span>Tayyor bo‘lishi: <b>${p.hours} soat</b></span>
          <span>1 bet: ${fmt(p.perPage)}</span>
        </div>
      </div>
      <div class="right">
        <div class="price">${fmt(p.total)}</div>
        <button class="btn sm" style="margin-top:6px" data-shop="${p.id}" data-total="${p.total}">Buyurtma berish</button>
      </div>
    </div>`).join('');

  $('printList').querySelectorAll('[data-shop]').forEach(b => b.onclick = () => {
    const p = partnerById(b.dataset.shop);
    const bindLabel = $('pbind').selectedOptions[0].text.split(' (')[0].toLowerCase();
    openOrder({
      kind: 'print',
      partnerId: b.dataset.shop,
      pages,
      copies,
      isColor,
      duplex,
      pageRange,
      binding: bindKey,
      pdfUploadId: state.uploadedPdf?.uploadId || null,
      item: `${pages} bet × ${copies} nusxa, A4 ${isColor ? 'rangli' : 'qora-oq'}, ${duplex ? '2 tomonlama' : '1 tomonlama'}, ${bindLabel}` +
        (pageRange !== 'Hammasi' ? ` [${pageRange}]` : '') +
        (state.uploadedPdf ? ` (${state.uploadedPdf.originalName})` : ''),
      partnerLabel: `${p.name} (${p.place})`,
      amount: Number(b.dataset.total)
    });
  });
}
['pages', 'pcopies', 'ptype', 'pduplex', 'pbind', 'psort'].forEach(id => $(id).addEventListener('input', renderPrint));

$('pdfFile').onchange = async e => {
  const file = e.target.files[0];
  const st = $('pdfStatus');
  if (!file) { state.uploadedPdf = null; st.hidden = true; return; }
  st.hidden = false;
  st.className = 'banner warn';
  st.textContent = 'Fayl serverga yuklanmoqda va betlari sanalmoqda…';
  try {
    const fd = new FormData();
    fd.append('file', file);
    const data = await api('/api/print/upload', { method: 'POST', body: fd });
    state.uploadedPdf = data;
    $('pages').value = data.pages;
    st.className = 'banner';
    const mb = (data.sizeBytes / 1024 / 1024).toFixed(2);
    st.textContent = data.autoDetected
      ? `Yuklandi: ${data.originalName} (${mb} MB). Avtomatik aniqlandi: ${data.pages} bet/slayd.`
      : `Yuklandi: ${data.originalName} (${mb} MB). Betlar sonini tekshirib kiriting.`;
    renderPrint();
    toast(`Fayl yuklandi! (${data.pages} bet)`);
  } catch (err) {
    state.uploadedPdf = null;
    st.className = 'banner err';
    st.textContent = err.message;
    toast(err.message);
  }
};

/* ---------- Buyurtma tasdiqlash ---------- */
function openOrder(o) {
  state.pendingOrder = o;
  $('mOrderD').innerHTML = `<b>${esc(o.item)}</b><br>Hamkor: ${esc(o.partnerLabel)}<br>Jami: <b>${fmt(o.amount)}</b>`;
  $('custName').value = state.user ? state.user.name : '';
  $('custTg').value = state.user && state.user.tg ? state.user.tg : '';
  openModal('mOrder');
}

$('orderOk').onclick = async () => {
  const o = state.pendingOrder;
  if (!o) return;
  const customerName = $('custName').value.trim();
  const customerTg = $('custTg').value.trim();
  if (!customerName || !customerTg) { toast('Ism va Telegram username’ni kiriting.'); return; }
  $('orderOk').disabled = true;
  try {
    const res = await api('/api/orders', { method: 'POST', body: { ...o, customerName, customerTg } });
    state.pendingOrder = null;
    closeModals();
    toast(`Buyurtma #BM-${res.order.no} qabul qilindi!`);
    if (o.kind === 'print') {
      state.uploadedPdf = null;
      $('pdfFile').value = '';
      $('pdfStatus').hidden = true;
    }
    await refreshOffersAndPartners();
    const usedRes = await api('/api/used-books');
    state.usedBooks = usedRes.usedBooks;
    renderBooks();
  } catch (err) { toast(err.message); }
  finally { $('orderOk').disabled = false; }
};

/* ---------- E-kitob va audio (Boblar, Pleyer, O'quvchi, Offlayn, BookMap bog'lanishlari) ---------- */
const pl = { cur: null, chapters: [], chIndex: 0, sec: 0, total: 0, playing: false, timer: null, audio: new Audio(), sleepTimer: null, lastSavedSec: 0 };
const mmss = s => Math.floor(s / 60) + ':' + String(Math.floor(s % 60)).padStart(2, '0');

pl.audio.addEventListener('timeupdate', () => {
  if (!pl.cur) return;
  pl.sec = pl.audio.currentTime || 0;
  pl.total = Number.isFinite(pl.audio.duration) && pl.audio.duration > 0 ? pl.audio.duration : pl.total;
  drawPlayer();
  if (state.user && Math.abs(pl.sec - pl.lastSavedSec) >= 15) {
    pl.lastSavedSec = pl.sec;
    saveReadingProgress(pl.cur.id, {
      chapterId: pl.chapters[pl.chIndex]?.id || null,
      audioSec: Math.floor(pl.sec),
      minutesSpent: 1
    });
  }
});

pl.audio.addEventListener('ended', () => {
  if (pl.chIndex + 1 < pl.chapters.length) {
    playChapter(pl.chIndex + 1);
    toast(`Keyingi bob boshlandi: ${pl.chapters[pl.chIndex].title}`);
  } else {
    pl.playing = false;
    drawPlayer();
    if (state.user && pl.cur) {
      saveReadingProgress(pl.cur.id, { chapterId: pl.chapters[pl.chIndex]?.id || null, audioSec: Math.floor(pl.sec), completed: true });
    }
  }
});

$('plSpeed').onchange = () => {
  pl.audio.playbackRate = parseFloat($('plSpeed').value) || 1;
};

$('plSleep').onchange = () => {
  clearTimeout(pl.sleepTimer);
  const mins = parseInt($('plSleep').value, 10) || 0;
  if (mins > 0) {
    pl.sleepTimer = setTimeout(() => {
      if (pl.playing) togglePlay();
      $('plSleep').value = '0';
      toast('Uyqu taymeri tugadi — audio to‘xtatildi.');
    }, mins * 60_000);
    toast(`Uyqu taymeri: ${mins} daqiqaga qo‘yildi.`);
  }
};

function updateMediaSession() {
  if (!('mediaSession' in navigator) || !pl.cur) return;
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title: pl.chapters[pl.chIndex]?.title || pl.cur.title,
      artist: pl.cur.author || 'BookMap',
      album: pl.cur.title
    });
    navigator.mediaSession.setActionHandler('play', () => { if (!pl.playing) togglePlay(); });
    navigator.mediaSession.setActionHandler('pause', () => { if (pl.playing) togglePlay(); });
    navigator.mediaSession.setActionHandler('previoustrack', () => { if (pl.chIndex > 0) playChapter(pl.chIndex - 1); });
    navigator.mediaSession.setActionHandler('nexttrack', () => { if (pl.chIndex + 1 < pl.chapters.length) playChapter(pl.chIndex + 1); });
  } catch {}
}

function saveReadingProgress(ebookId, payload) {
  if (!state.user) return;
  api(`/api/ebooks/${encodeURIComponent(ebookId)}/progress`, { method: 'POST', body: payload }).catch(() => {});
}

function findPaperStoreOffer(title) {
  const q = String(title || '').toLowerCase().trim();
  if (!q) return null;
  const words = q.split(/\s+/).filter(w => w.length > 3);
  return state.offers.find(o => o.stock > 0 && (o.title.toLowerCase().includes(q) || words.some(w => o.title.toLowerCase().includes(w)))) || null;
}

$('ebSearch').addEventListener('input', renderEbooks);

function renderEbooks() {
  const ebooks = state.ebooks;
  const cats = [
    ['all', 'Hammasi', ebooks.length],
    ['top', 'Top', ebooks.length],
    ['adabiy', 'Adabiy', ebooks.filter(e => e.cat === 'adabiy').length],
    ['ilmiy', 'Ilmiy', ebooks.filter(e => e.cat === 'ilmiy').length]
  ];
  $('catSeg').innerHTML = cats.map(([k, l, c]) => `<button type="button" data-cat="${k}" class="${state.ebCat === k ? 'on' : ''}">${l} (${c})</button>`).join('');
  $('catSeg').querySelectorAll('[data-cat]').forEach(b => { b.onclick = () => { state.ebCat = b.dataset.cat; renderEbooks(); }; });

  // Hozir o'qiyapman bloki
  const progList = state.profile?.progress?.filter(p => !p.completed) || [];
  if (state.user && progList.length) {
    $('ebContinueBox').hidden = false;
    $('ebContinueBox').innerHTML = `
      <div class="card" style="margin:0;padding:12px">
        <div class="small" style="font-weight:700;margin-bottom:6px;color:var(--ink)">Hozir o‘qiyapman</div>
        <div class="row">${progList.slice(0, 4).map(p => `
          <button type="button" class="btn line sm" data-cont-eb="${esc(p.ebookId)}">${esc(p.title)} (${p.pageNo}-bet)</button>`).join('')}
        </div>
      </div>`;
    $('ebContinueBox').querySelectorAll('[data-cont-eb]').forEach(b => {
      b.onclick = () => openReader(b.dataset.contEb);
    });
  } else {
    $('ebContinueBox').hidden = true;
  }

  const q = $('ebSearch').value.trim().toLowerCase();
  let filtered = ebooks.filter(e => !q || `${e.title} ${e.author} ${e.tag} ${e.description}`.toLowerCase().includes(q));
  if (state.ebCat === 'top') {
    filtered = [...filtered].sort((a, b) => (b.viewsCount || 0) - (a.viewsCount || 0));
  } else if (state.ebCat === 'adabiy' || state.ebCat === 'ilmiy') {
    filtered = filtered.filter(e => e.cat === state.ebCat);
  }

  const card = b => {
    const coverStyle = b.coverPath
      ? `background-image:url('${esc(b.coverPath)}');background-color:${esc(b.color)}`
      : `background:${esc(b.color)}`;
    const paper = findPaperStoreOffer(b.title);
    const chCount = b.chapters ? b.chapters.length : 0;
    return `
      <div class="card" style="margin:0">
        <div class="cover" style="${coverStyle}"><span>${esc(b.title)}</span></div>
        <div class="meta" style="margin-bottom:8px">
          ${b.author ? `<span>${esc(b.author)}</span>` : ''}
          <span>${esc(b.tag)}</span>
          <span>${b.hasAudio ? `${chCount ? chCount + ' bob · ' : ''}${b.min} daq.` : `${b.min} daq.`}</span>
          ${b.hasPdf ? '<span class="tag">PDF</span>' : ''}
        </div>
        ${b.description ? `<p class="small" style="margin:0 0 8px">${esc(b.description)}</p>` : ''}
        <div class="row">
          <button class="btn line sm" data-read="${esc(b.id)}">O‘qish</button>
          <button class="btn sm" data-listen="${esc(b.id)}">Tinglash</button>
          <button class="btn line sm" data-offline="${esc(b.id)}" title="Offlayn saqlash">Offlayn</button>
        </div>
        ${paper ? `<div style="margin-top:8px"><button type="button" class="btn blue sm" data-paper="${paper.id}">Qog‘oz nusxasi: ${fmt(paper.price)}</button></div>` : ''}
      </div>`;
  };

  if (state.ebCat === 'top') {
    $('ebookGrid').innerHTML = filtered.length
      ? `<h3 style="margin:6px 0 10px">Top kitoblar</h3><div class="grid3">${filtered.map(card).join('')}</div>`
      : '<p class="small">Kitob topilmadi.</p>';
  } else {
    const sec = (k, l) => {
      const list = filtered.filter(e => e.cat === k);
      return list.length ? `<h3 style="margin:6px 0 10px">${l}</h3><div class="grid3" style="margin-bottom:16px">${list.map(card).join('')}</div>` : '';
    };
    $('ebookGrid').innerHTML = (sec('adabiy', 'Adabiy kitoblar') + sec('ilmiy', 'Ilmiy kitoblar')) || '<p class="small">Kitob topilmadi.</p>';
  }

  $('ebookGrid').querySelectorAll('[data-read]').forEach(x => { x.onclick = () => openReader(x.dataset.read); });
  $('ebookGrid').querySelectorAll('[data-listen]').forEach(x => { x.onclick = () => loadTrack(x.dataset.listen); });
  $('ebookGrid').querySelectorAll('[data-offline]').forEach(x => { x.onclick = () => saveBookOffline(x.dataset.offline); });
  $('ebookGrid').querySelectorAll('[data-paper]').forEach(x => {
    x.onclick = () => {
      const o = state.offers.find(item => item.id == x.dataset.paper);
      if (!o) return;
      openOrder({
        kind: 'book',
        offerId: o.id,
        action: 'Buyurtma',
        item: `${o.title} (1 dona), Buyurtma`,
        partnerLabel: `${o.storeName} (${o.storePlace})`,
        amount: o.price
      });
    };
  });
}

async function saveBookOffline(id) {
  const b = state.ebooks.find(e => e.id === id);
  if (!b) return;
  try {
    await OfflineDB.put({
      id: b.id,
      title: b.title,
      author: b.author,
      text: b.text,
      chapters: b.chapters,
      savedAt: new Date().toISOString()
    });
    toast(`“${b.title}” offlayn o‘qish uchun saqlandi!`);
    if (!$('tab-profile').hidden) loadProfile();
  } catch { toast('Offlayn saqlashda xatolik.'); }
}

/* ---------- E-kitob o'quvchi (Reader) ---------- */
function renderReaderBody() {
  const b = state.reader.ebook;
  if (!b) return;
  const q = $('rdSearch').value.trim();
  const paragraphs = (b.text && b.text.length ? b.text : [b.description || 'Matn mavjud emas.']);
  $('mReadB').style.fontSize = `${state.reader.fontSize}px`;
  $('mReadB').innerHTML = paragraphs.map(p => {
    let safe = esc(p);
    if (q) {
      const re = new RegExp(`(${q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, 'gi');
      safe = safe.replace(re, '<mark>$1</mark>');
    }
    return `<p>${safe}</p>`;
  }).join('');
}

$('rdFontMinus').onclick = () => { state.reader.fontSize = Math.max(12, state.reader.fontSize - 2); renderReaderBody(); };
$('rdFontPlus').onclick = () => { state.reader.fontSize = Math.min(24, state.reader.fontSize + 2); renderReaderBody(); };
$('rdSearch').addEventListener('input', renderReaderBody);

$('rdBookmarkBtn').onclick = async () => {
  if (!state.user) { toast('Xatcho‘p qo‘yish uchun tizimga kiring.'); return; }
  const b = state.reader.ebook;
  const note = prompt('Xatcho‘p izohi:', `${b.title} — eslatma`);
  if (note === null) return;
  try {
    await api(`/api/ebooks/${encodeURIComponent(b.id)}/bookmarks`, { method: 'POST', body: { pageNo: 1, note } });
    toast('Xatcho‘p saqlandi!');
    loadProfile(true);
  } catch (err) { toast(err.message); }
};

$('rdDoneBtn').onclick = async () => {
  if (!state.user) { toast('Tizimga kiring.'); return; }
  const b = state.reader.ebook;
  await api(`/api/ebooks/${encodeURIComponent(b.id)}/progress`, { method: 'POST', body: { completed: true, minutesSpent: 5 } }).catch(() => {});
  toast(`Tabriklaymiz! “${b.title}” o‘qilganlar ro‘yxatiga qo‘shildi.`);
  loadProfile(true);
};

async function openReader(id) {
  const b = state.ebooks.find(e => e.id === id);
  if (!b) return;
  state.reader.ebook = b;
  state.reader.pdfUrl = null;
  $('rdSearch').value = '';
  $('mReadT').textContent = b.title;
  const metaParts = [b.author, b.language, b.licenseHolder ? `Litsenziya: ${b.licenseHolder}` : ''].filter(Boolean);
  $('mReadMeta').textContent = metaParts.join(' · ');
  renderReaderBody();

  let access = null;
  if (state.user) {
    try {
      access = await api(`/api/ebooks/${encodeURIComponent(b.id)}/access`, { method: 'POST' });
      saveReadingProgress(b.id, { pageNo: 1, minutesSpent: 1 });
    } catch {}
  }

  $('mReadChapters').innerHTML = b.chapters && b.chapters.length
    ? `<div class="small" style="font-weight:700;margin-bottom:6px">Boblar (${b.chapters.length}):</div>` +
      `<div class="row">${b.chapters.map((c, idx) => `<button type="button" class="btn line sm" data-play-ch="${idx}">${c.chapterNo}. ${esc(c.title)}</button>`).join('')}</div>`
    : '';
  $('mReadChapters').querySelectorAll('[data-play-ch]').forEach(btn => {
    btn.onclick = () => { closeModals(); loadTrack(b.id, +btn.dataset.playCh); };
  });

  const links = [];
  if (b.hasPdf) {
    if (access?.pdfUrl) {
      links.push(`<a class="btn blue sm" href="${esc(access.pdfUrl)}" target="_blank" rel="noopener">To‘liq PDF ni ochish</a>`);
    } else {
      links.push(`<button type="button" class="btn blue sm" id="rdNeedLoginBtn">PDF uchun tizimga kiring</button>`);
    }
  }
  const paper = findPaperStoreOffer(b.title);
  if (paper) {
    links.push(`<button type="button" class="btn line sm" id="rdPaperBtn">Qog‘oz nusxasi: ${fmt(paper.price)}</button>`);
  }
  links.push(`<button type="button" class="btn line sm" id="rdSellUsedBtn">Ishlatilgan kitob sifatida soting</button>`);
  if (state.user && state.profile?.shelves?.length) {
    links.push(`<select id="rdShelfSel" style="padding:5px 8px;font-size:12px"><option value="">+ Javonga qo‘shish…</option>${state.profile.shelves.map(s => `<option value="${s.id}">${esc(s.name)}</option>`).join('')}</select>`);
  }
  $('mReadLinks').innerHTML = links.join('');

  if ($('rdNeedLoginBtn')) $('rdNeedLoginBtn').onclick = () => { closeModals(); openModal('mAuth'); };
  if ($('rdPaperBtn')) $('rdPaperBtn').onclick = () => {
    closeModals();
    openOrder({ kind: 'book', offerId: paper.id, action: 'Buyurtma', item: `${paper.title} (1 dona), Buyurtma`, partnerLabel: `${paper.storeName} (${paper.storePlace})`, amount: paper.price });
  };
  if ($('rdSellUsedBtn')) $('rdSellUsedBtn').onclick = () => {
    closeModals();
    showTab('sell');
    $('sTitle').value = b.title;
    $('sAuthor').value = b.author || '';
    toast('Forma kitob nomi bilan to‘ldirildi — narxni kiriting!');
  };
  if ($('rdShelfSel')) $('rdShelfSel').onchange = async e => {
    const sid = e.target.value;
    if (!sid) return;
    const res = await api(`/api/shelves/${sid}/items`, { method: 'POST', body: { ebookId: b.id } });
    toast(res.added ? 'Javonga qo‘shildi!' : 'Javondan olib tashlandi.');
    loadProfile(true);
    e.target.value = '';
  };

  openModal('mRead');
}

/* ---------- Audio pleyer (boblar + vaqtinchalik yopiq havola) ---------- */
function stopSpeech() { try { if ('speechSynthesis' in window) speechSynthesis.cancel(); } catch {} }

async function loadTrack(id, startChIndex = 0) {
  const b = state.ebooks.find(e => e.id === id);
  if (!b) return;
  if (!state.user && b.hasAudio) {
    toast('Audio kitobni tinglash uchun tizimga kiring.');
    openModal('mAuth');
    return;
  }
  clearInterval(pl.timer);
  stopSpeech();
  pl.audio.pause();

  let chapters = [];
  if (state.user) {
    try {
      const access = await api(`/api/ebooks/${encodeURIComponent(b.id)}/access`, { method: 'POST' });
      if (access.chapters && access.chapters.length) {
        chapters = access.chapters;
      } else if (access.audioUrl) {
        chapters = [{ id: null, chapterNo: 1, title: b.title, audioUrl: access.audioUrl, durationSec: b.min * 60 }];
      }
    } catch (err) { toast(err.message); return; }
  }

  Object.assign(pl, { cur: b, chapters, chIndex: startChIndex, sec: 0, total: b.min * 60, playing: false, lastSavedSec: 0 });
  $('plTitle').textContent = b.title;
  $('plRange').disabled = false;
  $('plBtn').disabled = false;
  $('plPrevBtn').disabled = chapters.length <= 1;
  $('plNextBtn').disabled = chapters.length <= 1;

  if (chapters.length && chapters[startChIndex]?.audioUrl) {
    playChapter(startChIndex);
  } else {
    $('plChapter').textContent = b.narrator ? `Diktor: ${b.narrator}` : '';
    drawPlayer();
    togglePlay();
  }
}

function playChapter(idx) {
  if (!pl.chapters[idx]) return;
  pl.chIndex = idx;
  const ch = pl.chapters[idx];
  pl.sec = 0;
  pl.total = ch.durationSec || pl.cur.min * 60;
  $('plChapter').textContent = `${ch.chapterNo}-bob: ${ch.title}` + (pl.cur.narrator ? ` · ${pl.cur.narrator}` : '');
  if (ch.audioUrl) {
    pl.audio.src = ch.audioUrl;
    pl.audio.playbackRate = parseFloat($('plSpeed').value) || 1;
    pl.audio.play().then(() => {
      pl.playing = true;
      drawPlayer();
      updateMediaSession();
    }).catch(() => {
      pl.playing = false;
      drawPlayer();
      toast('Audio faylni ijro etib bo‘lmadi.');
    });
  }
  $('plPrevBtn').disabled = idx <= 0;
  $('plNextBtn').disabled = idx >= pl.chapters.length - 1;
}

$('plPrevBtn').onclick = () => { if (pl.chIndex > 0) playChapter(pl.chIndex - 1); };
$('plNextBtn').onclick = () => { if (pl.chIndex + 1 < pl.chapters.length) playChapter(pl.chIndex + 1); };

function drawPlayer() {
  $('plRange').value = pl.total ? Math.round(pl.sec / pl.total * 100) : 0;
  $('plTime').textContent = `${mmss(pl.sec)} / ${mmss(pl.total)}`;
  $('plBtn').textContent = pl.playing ? 'To‘xtatish' : 'Davom ettirish';
}

function togglePlay() {
  if (!pl.cur) return;
  const ch = pl.chapters[pl.chIndex];
  if (ch && ch.audioUrl) {
    if (pl.playing) {
      pl.audio.pause();
      pl.playing = false;
    } else {
      pl.audio.play().catch(() => {});
      pl.playing = true;
    }
    drawPlayer();
    return;
  }
  pl.playing = !pl.playing;
  if (pl.playing) {
    pl.timer = setInterval(() => {
      pl.sec = Math.min(pl.total, pl.sec + 1);
      if (pl.sec >= pl.total) { pl.playing = false; clearInterval(pl.timer); stopSpeech(); }
      drawPlayer();
    }, 1000);
    try {
      if ('speechSynthesis' in window && pl.cur.text?.[0]) {
        speechSynthesis.cancel();
        const u = new SpeechSynthesisUtterance(pl.cur.text[0]);
        u.lang = 'uz-UZ';
        speechSynthesis.speak(u);
      }
    } catch {}
  } else {
    clearInterval(pl.timer);
    stopSpeech();
  }
  drawPlayer();
}
$('plBtn').onclick = togglePlay;
$('plRange').oninput = e => {
  const newSec = Math.round(e.target.value / 100 * pl.total);
  pl.sec = newSec;
  if (pl.chapters[pl.chIndex]?.audioUrl && Number.isFinite(pl.audio.duration)) {
    pl.audio.currentTime = newSec;
  }
  drawPlayer();
};

/* ---------- Profilim (Javonlar, Statistika, Offlayn, Buyurtmalar) ---------- */
$('profAuthBtn').onclick = () => { setAuthMode('login'); openModal('mAuth'); setupTelegramWidget(); };

async function loadProfile(silent = false) {
  if (!state.user) {
    $('profileLocked').hidden = false;
    $('profileAuthed').hidden = true;
    return;
  }
  $('profileLocked').hidden = true;
  $('profileAuthed').hidden = false;

  try {
    const [profData, myOv, offlineBooks] = await Promise.all([
      api('/api/profile'),
      api('/api/my/overview'),
      OfflineDB.getAll().catch(() => [])
    ]);
    state.profile = profData;
    const u = profData.user;
    $('profName').textContent = u.name;
    $('profMeta').textContent = `${u.tg || u.username || ''} · ${u.university}`;
    $('pfName').value = u.name;
    $('pfUni').value = u.university;
    if (u.avatarPath) {
      $('profAvatar').src = u.avatarPath;
      $('profAvatar').hidden = false;
    } else {
      $('profAvatar').hidden = true;
    }

    const st = profData.stats;
    $('profStats').innerHTML =
      `<div class="kpi"><b>${st.totalMinutes} daq</b><span>jami mutolaa</span></div>` +
      `<div class="kpi"><b>${st.weekMinutes} daq</b><span>bu hafta</span></div>` +
      `<div class="kpi"><b>${st.streakDays} kun</b><span>ketma-ket</span></div>` +
      `<div class="kpi"><b>${st.completedCount}</b><span>o‘qilgan kitob</span></div>`;

    $('profShelves').innerHTML = profData.shelves.map(s => `
      <div class="item">
        <div class="main">
          <div class="title">${esc(s.name)} <small>${s.isPublic ? 'Ommaviy' : 'Shaxsiy'}</small></div>
          <div class="small">${s.ebookIds.length} ta kitob</div>
        </div>
        ${!s.isSystem ? `<button class="btn danger sm" data-del-shelf="${s.id}">O‘chirish</button>` : ''}
      </div>`).join('');
    $('profShelves').querySelectorAll('[data-del-shelf]').forEach(b => b.onclick = async () => {
      await api(`/api/shelves/${b.dataset.delShelf}`, { method: 'DELETE' });
      loadProfile();
    });

    $('profProgress').innerHTML = profData.progress.length ? profData.progress.map(p => `
      <div class="item">
        <div class="main">
          <div class="title">${esc(p.title)} <span class="tag ${p.completed ? '' : 'warn'}">${p.completed ? 'Tugatilgan' : 'Jarayonda'}</span></div>
          <div class="small">${p.pageNo}-bet · ${mmss(p.audioSec)}</div>
        </div>
        <button class="btn line sm" data-open-eb="${esc(p.ebookId)}">Davom etish</button>
      </div>`).join('') : '<p class="small">Hali o‘qish boshlanmagan.</p>';
    $('profProgress').querySelectorAll('[data-open-eb]').forEach(b => b.onclick = () => openReader(b.dataset.openEb));

    $('profBookmarks').innerHTML = profData.bookmarks.length ? profData.bookmarks.map(bm => `
      <div class="item">
        <div class="main">
          <div class="title">${esc(bm.ebookTitle)}</div>
          <div class="small">${esc(bm.note)}</div>
        </div>
        <button class="btn line sm" data-del-bm="${bm.id}">O‘chirish</button>
      </div>`).join('') : '<p class="small">Xatcho‘plar yo‘q.</p>';
    $('profBookmarks').querySelectorAll('[data-del-bm]').forEach(b => b.onclick = async () => {
      await api(`/api/bookmarks/${b.dataset.delBm}`, { method: 'DELETE' });
      loadProfile();
    });

    $('profOffline').innerHTML = offlineBooks.length ? offlineBooks.map(ob => `
      <div class="item">
        <div class="main">
          <div class="title">${esc(ob.title)}</div>
          <div class="small">${Math.max(1, Math.round(JSON.stringify(ob).length / 1024))} KB · offlayn tayyor</div>
        </div>
        <div class="row">
          <button class="btn line sm" data-off-read="${esc(ob.id)}">O‘qish</button>
          <button class="btn danger sm" data-off-del="${esc(ob.id)}">O‘chirish</button>
        </div>
      </div>`).join('') : '<p class="small">Offlayn saqlangan kitoblar yo‘q.</p>';
    $('profOffline').querySelectorAll('[data-off-read]').forEach(b => b.onclick = () => openReader(b.dataset.offRead));
    $('profOffline').querySelectorAll('[data-off-del]').forEach(b => b.onclick = async () => {
      await OfflineDB.remove(b.dataset.offDel);
      loadProfile();
      toast('Offlayn nusxa o‘chirildi.');
    });

    $('profOrders').innerHTML = renderPurchasesHtml(myOv.myPurchases);
    bindPurchaseActions($('profOrders'));
    renderEbooks();
  } catch (err) {
    if (!silent) toast(err.message);
  }
}

$('profForm').onsubmit = async e => {
  e.preventDefault();
  try {
    const fd = new FormData();
    fd.append('name', $('pfName').value.trim());
    fd.append('university', $('pfUni').value.trim());
    if ($('pfAvatarFile').files[0]) fd.append('avatar', $('pfAvatarFile').files[0]);
    const res = await api('/api/profile', { method: 'PATCH', body: fd });
    state.user = res.user;
    renderUser();
    loadProfile();
    toast('Profil yangilandi!');
  } catch (err) { toast(err.message); }
};

$('newShelfForm').onsubmit = async e => {
  e.preventDefault();
  try {
    await api('/api/shelves', { method: 'POST', body: { name: $('newShelfName').value.trim(), isPublic: $('newShelfPub').checked } });
    e.target.reset();
    loadProfile();
    toast('Yangi javon yaratildi!');
  } catch (err) { toast(err.message); }
};

/* ---------- AI yordamchi ---------- */
function addMsg(text, who) {
  const d = document.createElement('div');
  d.className = `msg ${who}`;
  d.textContent = text;
  $('chat').appendChild(d);
  $('chat').scrollTop = $('chat').scrollHeight;
  return d;
}

async function askAi(text) {
  addMsg(text, 'u');
  $('chatSend').disabled = true;
  const out = addMsg('Javob tayyorlanmoqda…', 'a');
  try {
    const res = await api('/api/ai/chat', { method: 'POST', body: { message: text, lat: state.userLat, lng: state.userLng } });
    out.textContent = res.answer;
    $('aiMode').textContent = res.mode === 'gemini' ? 'Gemini AI' : 'Tezkor yordamchi';
    $('aiMode').className = res.mode === 'gemini' ? 'tag' : 'tag warn';
  } catch (err) { out.textContent = err.message; }
  finally { $('chatSend').disabled = false; $('chat').scrollTop = $('chat').scrollHeight; }
}

$('chatForm').onsubmit = e => {
  e.preventDefault();
  const t = $('chatIn').value.trim();
  if (!t) return;
  $('chatIn').value = '';
  askAi(t);
};
['Atomic Habits eng arzon qayerda?', '300 bet, ertaga kerak', 'IELTS kitobi qayerda bor?', 'E-kitoblar haqida'].forEach(t => {
  const b = document.createElement('button');
  b.type = 'button';
  b.textContent = t;
  b.onclick = () => askAi(t);
  $('chips').appendChild(b);
});
addMsg('Salom! Men BookMap yordamchisiman. Kitob narxlari, yaqin do‘kon yoki chop etish haqida so‘rang.', 'a');

/* ---------- Hamkor kabineti ---------- */
$('partnerLoginForm').onsubmit = async e => {
  e.preventDefault();
  try {
    const data = await api('/api/auth/login', { method: 'POST', body: { login: $('plUser').value.trim(), password: $('plPass').value } });
    if (data.user.role !== 'partner' && data.user.role !== 'admin') {
      toast('Bu hisob hamkor kabinetiga tegishli emas.');
      return;
    }
    setSession(data.token, data.user);
    e.target.reset();
    toast('Kabinetga kirdingiz!');
  } catch (err) { toast(err.message); }
};

$('partnerAppForm').onsubmit = async e => {
  e.preventDefault();
  const btn = $('paSubmitBtn');
  btn.disabled = true;
  try {
    await api('/api/partner-applications', {
      method: 'POST',
      body: {
        kind: $('paKind').value,
        name: $('paName').value.trim(),
        place: $('paPlace').value.trim(),
        address: $('paAddr').value.trim(),
        contactName: $('paContact').value.trim(),
        tgUsername: $('paTg').value.trim(),
        phone: $('paPhone').value.trim(),
        desiredLogin: $('paLogin').value.trim(),
        password: $('paPass').value,
        lat: state.userLat,
        lng: state.userLng
      }
    });
    e.target.reset();
    toast('Arizangiz yuborildi! Moderator tasdiqlagach, login va parolingiz bilan kirasiz.');
  } catch (err) { toast(err.message); }
  finally { btn.disabled = false; }
};

$('cabLogoutBtn').onclick = doLogout;

async function renderCabinet() {
  const isAuthorized = state.user && (state.user.role === 'partner' || state.user.role === 'admin');
  $('cabLocked').hidden = isAuthorized;
  $('cabAuthed').hidden = !isAuthorized;
  if (!isAuthorized) return;

  try {
    const query = state.user.role === 'admin' && state.adminSelectedPartner ? `?partnerId=${encodeURIComponent(state.adminSelectedPartner)}` : '';
    const data = await api(`/api/partner/dashboard${query}`);
    const p = data.partner;

    $('cabTitle').textContent = `${p.name} (${p.place})`;
    $('cabSubtitle').textContent = p.address || (p.kind === 'print' ? 'Bosmaxona kabineti' : 'Kitob do‘koni kabineti');

    const sel = $('adminPartnerSel');
    if (state.user.role === 'admin' && data.allPartners) {
      sel.hidden = false;
      sel.innerHTML = data.allPartners.map(x => `<option value="${esc(x.id)}"${x.id === p.id ? ' selected' : ''}>${esc(x.name)} (${esc(x.place)})</option>`).join('');
      sel.onchange = () => { state.adminSelectedPartner = sel.value; renderCabinet(); };
    } else {
      sel.hidden = true;
    }

    $('cabKpis').innerHTML =
      `<div class="kpi"><b>${data.kpis.count}</b><span>buyurtmalar</span></div>` +
      `<div class="kpi"><b>${fmt(data.kpis.totalSum)}</b><span>jami summa</span></div>` +
      `<div class="kpi"><b>${fmt(data.kpis.totalCommission)}</b><span>BookMap komissiyasi (${data.kpis.commissionRate}%)</span></div>`;

    if (p.kind === 'print') {
      $('cabBody').innerHTML = `
        <div class="form-grid">
          <div class="field"><label for="cabPer">Bir bet narxi (so‘m, qora-oq)</label><input type="number" id="cabPer" value="${p.perPage}" min="1"></div>
          <div class="field"><label for="cabHrs">Tayyorlash (soat)</label><input type="number" id="cabHrs" value="${p.hours}" min="1"></div>
          <div class="field"><label for="cabTg">Telegram Chat ID</label><input type="text" id="cabTg" value="${esc(p.tgChatId || '')}" placeholder="123456789"></div>
        </div>
        <button class="btn" id="cabSavePrint">Saqlash</button>`;
      $('cabSavePrint').onclick = async () => {
        try {
          await api('/api/partner/print-settings', { method: 'PATCH', body: { partnerId: p.id, perPage: +$('cabPer').value, hours: +$('cabHrs').value, tgChatId: $('cabTg').value.trim() } });
          await refreshOffersAndPartners();
          toast('Bosmaxona ma’lumoti yangilandi!');
        } catch (err) { toast(err.message); }
      };
    } else {
      $('cabBody').innerHTML = `
        <div class="table-wrap">
          <table>
            <thead><tr><th>Kitob</th><th>Narx (so‘m)</th><th>Qoldiq</th><th></th></tr></thead>
            <tbody>
              ${data.offers.map(o => `
                <tr>
                  <td><b>${esc(o.title)}</b><div class="small">${esc(o.author)}</div></td>
                  <td><input type="number" id="pp${o.id}" value="${o.price}" min="1"></td>
                  <td><input type="number" id="ps${o.id}" value="${o.stock}" min="0" style="width:74px"></td>
                  <td><button class="btn sm" data-save="${o.id}">Saqlash</button></td>
                </tr>`).join('') || '<tr><td colspan="4" class="small">Hali kitob qo‘shilmagan.</td></tr>'}
            </tbody>
          </table>
        </div>
        <h3 style="margin:16px 0 8px;font-size:14px">Yangi kitob qo‘shish</h3>
        <div class="row">
          <input type="text" id="nbT" placeholder="Kitob nomi" maxlength="80">
          <input type="text" id="nbA" placeholder="Muallif" maxlength="60">
          <input type="number" id="nbP" placeholder="Narx" min="1" style="flex:0 1 120px">
          <input type="number" id="nbS" placeholder="Soni" min="0" style="flex:0 1 90px">
          <button class="btn" id="nbAdd">Qo‘shish</button>
        </div>
        <div class="row" style="margin-top:14px">
          <div class="field" style="flex:1 1 200px"><label for="cabStoreTg">Telegram Chat ID</label><input type="text" id="cabStoreTg" value="${esc(p.tgChatId || '')}" placeholder="123456789"></div>
          <div class="field" style="flex:2 1 240px"><label for="cabStoreAddr">Do‘kon manzili</label><input type="text" id="cabStoreAddr" value="${esc(p.address || '')}"></div>
          <button class="btn line" id="cabStoreSet" style="align-self:flex-end">Sozlamani saqlash</button>
        </div>`;

      $('cabBody').querySelectorAll('[data-save]').forEach(b => b.onclick = async () => {
        const id = b.dataset.save;
        try {
          await api(`/api/partner/offers/${id}`, { method: 'PATCH', body: { price: +$(`pp${id}`).value, stock: +$(`ps${id}`).value } });
          toast('Kitob narxi va qoldig‘i barcha qurilmalarda yangilandi!');
        } catch (err) { toast(err.message); }
      });
      $('nbAdd').onclick = async () => {
        try {
          await api('/api/partner/offers', { method: 'POST', body: { storeId: p.id, title: $('nbT').value.trim(), author: $('nbA').value.trim(), price: +$('nbP').value, stock: +$('nbS').value } });
          renderCabinet();
          toast('Yangi kitob qo‘shildi!');
        } catch (err) { toast(err.message); }
      };
      $('cabStoreSet').onclick = async () => {
        try {
          await api('/api/partner/settings', { method: 'PATCH', body: { partnerId: p.id, tgChatId: $('cabStoreTg').value.trim(), address: $('cabStoreAddr').value.trim() } });
          toast('Do‘kon sozlamalari saqlandi!');
        } catch (err) { toast(err.message); }
      };
    }

    const statuses = ['Yangi buyurtma', 'Qabul qilindi', 'Tayyor', 'Topshirildi', 'Bekor qilindi'];
    $('cabOrders').innerHTML = data.orders.length ? data.orders.map(o => `
      <div class="item">
        <div class="main">
          <div class="title">#BM-${o.no} <small>${esc(o.item)}</small></div>
          <div class="meta"><span>${fmt(o.amount)}</span><span>Buyurtmachi: ${esc(o.customerName)} (${esc(o.customerTg)})</span></div>
        </div>
        <div class="row">
          ${o.pdfUploadId ? `<a class="btn line sm" href="/api/orders/${o.id}/pdf">Faylni yuklab olish</a>` : ''}
          <select data-ord="${o.id}" aria-label="Buyurtma holati">${statuses.map(s => `<option${o.status === s ? ' selected' : ''}>${s}</option>`).join('')}</select>
        </div>
      </div>`).join('') : '<p class="small">Bu hamkor uchun buyurtma yo‘q.</p>';

    $('cabOrders').querySelectorAll('[data-ord]').forEach(sel => sel.onchange = async () => {
      try {
        await api(`/api/orders/${sel.dataset.ord}/status`, { method: 'PATCH', body: { status: sel.value } });
        toast(`Holat yangilandi: ${sel.value}`);
      } catch (err) { toast(err.message); }
    });
  } catch (err) { toast(err.message); }
}

/* ---------- Moderator paneli ---------- */
function detectAudioDuration(fileInput, minInput, secInput) {
  fileInput.addEventListener('change', () => {
    const f = fileInput.files[0];
    if (!f) { secInput.value = '0'; return; }
    const temp = document.createElement('audio');
    temp.preload = 'metadata';
    const url = URL.createObjectURL(f);
    temp.src = url;
    temp.onloadedmetadata = () => {
      const sec = Math.round(temp.duration || 0);
      secInput.value = String(sec);
      if (minInput && sec > 0) minInput.value = String(Math.max(1, Math.round(sec / 60)));
      URL.revokeObjectURL(url);
    };
  });
}
detectAudioDuration($('ebAudio'), $('ebMin'), $('ebDurationSec'));
detectAudioDuration($('chAudio'), null, $('chDurationSec'));

$('modRefreshBtn').onclick = loadModeratorDashboard;
$('restoreFile').onchange = async e => {
  const f = e.target.files[0];
  if (!f) return;
  if (!confirm('Diqqat! Hozirgi ma’lumotlar o‘rniga zaxira fayldagi ma’lumotlar tiklanadi. Davom etasizmi?')) {
    e.target.value = '';
    return;
  }
  try {
    const fd = new FormData();
    fd.append('backup', f);
    await api('/api/admin/restore', { method: 'POST', body: fd });
    toast('Baza zaxiradan muvaffaqiyatli tiklandi!');
    await refreshOffersAndPartners();
    state.ebooks = (await api('/api/bootstrap')).ebooks;
    renderEbooks();
    loadModeratorDashboard();
  } catch (err) {
    toast(err.message);
  } finally {
    e.target.value = '';
  }
};
async function loadModeratorDashboard() {
  if (!state.user || state.user.role !== 'admin') return;
  try {
    const data = await api('/api/admin/dashboard');
    state.stats = data.stats;
    renderHero();

    $('modKpis').innerHTML =
      `<div class="kpi"><b>${data.stats.pendingApps || 0}</b><span>hamkor arizalari</span></div>` +
      `<div class="kpi"><b>${data.stats.openReports}</b><span>ochiq shikoyatlar</span></div>` +
      `<div class="kpi"><b>${data.stats.activeListings}</b><span>faol e’lonlar</span></div>` +
      `<div class="kpi"><b>${data.stats.students}</b><span>talabalar</span></div>`;

    $('modApps').innerHTML = data.applications?.length ? data.applications.map(a => `
      <div class="item">
        <div class="main">
          <div class="title">${esc(a.name)} <small>${a.kind === 'print' ? 'Bosmaxona' : 'Kitob do‘koni'} · ${esc(a.place)}</small></div>
          <div class="meta">
            <span class="tag ${a.status === 'pending' ? 'warn' : (a.status === 'approved' ? '' : 'out')}">${a.status === 'pending' ? 'Kutilmoqda' : (a.status === 'approved' ? 'Tasdiqlangan' : 'Rad etilgan')}</span>
            <span>${esc(a.contactName)} (${esc(a.tgUsername)} ${esc(a.phone)})</span>
            <span>Login: <b>${esc(a.desiredLogin)}</b></span>
          </div>
          <div class="small">${esc(a.address)}</div>
        </div>
        ${a.status === 'pending' ? `
          <div class="row">
            <button class="btn sm" data-app-rev="approve" data-app-id="${a.id}">Tasdiqlash</button>
            <button class="btn danger sm" data-app-rev="reject" data-app-id="${a.id}">Rad etish</button>
          </div>` : ''}
      </div>`).join('') : '<p class="small">Hozircha arizalar yo‘q.</p>';

    $('modApps').querySelectorAll('[data-app-rev]').forEach(b => b.onclick = async () => {
      try {
        await api(`/api/admin/applications/${b.dataset.appId}/review`, { method: 'POST', body: { action: b.dataset.appRev } });
        toast(b.dataset.appRev === 'approve' ? 'Hamkor tasdiqlandi va kabineti ochildi!' : 'Ariza rad etildi.');
        await refreshOffersAndPartners();
        loadModeratorDashboard();
      } catch (err) { toast(err.message); }
    });

    $('modReports').innerHTML = data.reports.length ? data.reports.map(r => `
      <div class="item">
        ${r.imagePath ? `<img class="thumb" src="${esc(r.imagePath)}" alt="" loading="lazy">` : ''}
        <div class="main">
          <div class="title">${esc(r.bookTitle)} <small>${fmt(r.price)} · ${esc(r.sellerTg)}</small></div>
          <div class="meta">
            <span class="tag ${r.status === 'open' ? 'out' : 'warn'}">${r.status === 'open' ? 'Ochiq' : r.status === 'resolved' ? 'O‘chirildi' : 'Rad etilgan'}</span>
            <span>Sabab: ${esc(r.reason)}</span>
            <span>Shikoyatchi: ${esc(r.reporter)}</span>
          </div>
          ${r.details ? `<div class="small" style="margin-top:4px">Izoh: ${esc(r.details)}</div>` : ''}
        </div>
        ${r.status === 'open' ? `
          <div class="row">
            <button class="btn line sm" data-rep-act="dismiss" data-rep-id="${r.id}">Rad etish</button>
            <button class="btn danger sm" data-rep-act="remove_listing" data-rep-id="${r.id}">E’lonni o‘chirish</button>
          </div>` : ''}
      </div>`).join('') : '<p class="small">Shikoyatlar yo‘q.</p>';

    $('modReports').querySelectorAll('[data-rep-act]').forEach(b => b.onclick = async () => {
      try {
        await api(`/api/admin/reports/${b.dataset.repId}/action`, { method: 'POST', body: { action: b.dataset.repAct } });
        toast(b.dataset.repAct === 'remove_listing' ? 'E’lon o‘chirildi va shikoyat yopildi.' : 'Shikoyat rad etildi.');
        loadModeratorDashboard();
      } catch (err) { toast(err.message); }
    });

    $('modListings').innerHTML = data.usedBooks.length ? data.usedBooks.map(u => `
      <div class="item">
        ${u.imagePath ? `<img class="thumb" src="${esc(u.imagePath)}" alt="" loading="lazy">` : ''}
        <div class="main">
          <div class="title">${esc(u.title)} <small>${esc(u.seller)} (${esc(u.tg)})</small></div>
          <div class="meta"><span>${fmt(u.price)}</span><span class="tag ${u.status === 'active' ? '' : 'out'}">${esc(u.status)}</span></div>
        </div>
        ${u.status !== 'removed' ? `<button class="btn danger sm" data-mod-del="${u.id}">O‘chirish</button>` : ''}
      </div>`).join('') : '<p class="small">Hozircha e’lonlar yo‘q.</p>';

    $('modListings').querySelectorAll('[data-mod-del]').forEach(b => b.onclick = async () => {
      if (!confirm('Ushbu e’lonni o‘chirasizmi?')) return;
      try {
        await api(`/api/used-books/${b.dataset.modDel}`, { method: 'DELETE' });
        toast('E’lon o‘chirildi.');
        loadModeratorDashboard();
      } catch (err) { toast(err.message); }
    });

    const modEbList = data.ebooks || [];
    $('modEbooks').innerHTML = modEbList.length ? modEbList.map(eb => `
      <div class="item">
        <div class="main">
          <div class="title">${esc(eb.title)} <small>${eb.cat === 'adabiy' ? 'Adabiy' : 'Ilmiy'} · ${esc(eb.tag)}</small></div>
          <div class="meta">
            <span class="tag ${eb.status === 'published' ? '' : 'warn'}">${eb.status === 'published' ? 'E’lon qilingan' : 'Qoralama'}</span>
            <span>${eb.hasPdf ? 'PDF bor' : 'Matn'}</span>
            <span>${eb.chapters?.length || 0} bob (${eb.min} daq.)</span>
          </div>
        </div>
        <div class="row">
          <button class="btn line sm" data-eb-edit="${esc(eb.id)}">Tahrirlash / Boblar</button>
          <button class="btn danger sm" data-eb-del="${esc(eb.id)}">O‘chirish</button>
        </div>
      </div>`).join('') : '<p class="small">Hozircha e-kitob yo‘q.</p>';

    $('modEbooks').querySelectorAll('[data-eb-edit]').forEach(b => b.onclick = () => openEditEbook(modEbList.find(x => x.id === b.dataset.ebEdit)));
    $('modEbooks').querySelectorAll('[data-eb-del]').forEach(b => b.onclick = async () => {
      if (!confirm('Haqiqatan ham ushbu e-kitob va uning barcha audio boblarini o‘chirmoqchimisiz?')) return;
      try {
        await api(`/api/admin/ebooks/${encodeURIComponent(b.dataset.ebDel)}`, { method: 'DELETE' });
        state.ebooks = (await api('/api/bootstrap')).ebooks;
        renderEbooks();
        loadModeratorDashboard();
        toast('E-kitob o‘chirildi.');
      } catch (err) { toast(err.message); }
    });

    $('modErrorLogs').innerHTML = data.errorLogs?.length ? data.errorLogs.slice(0, 10).map(l => `
      <div class="small" style="padding:4px 0;border-bottom:1px solid var(--line)">
        <b>[${esc(l.level)}]</b> ${esc(l.route)} — ${esc(l.message)} <span style="opacity:.7">(${esc(l.createdAt)})</span>
      </div>`).join('') : '<p class="small">Xatolar qayd etilmagan.</p>';
  } catch (err) { toast(err.message); }
}

function openEditEbook(eb) {
  if (!eb) return;
  $('eeId').value = eb.id;
  $('eeTitle').value = eb.title;
  $('eeAuthor').value = eb.author || '';
  $('eeNarrator').value = eb.narrator || '';
  $('eeStatus').value = eb.status || 'published';
  $('eeLicHolder').value = eb.licenseHolder || '';
  $('eeLicUntil').value = eb.licenseUntil || '';
  $('eeDesc').value = eb.description || '';
  $('chNo').value = String((eb.chapters?.length || 0) + 1);
  renderModalChapters(eb);
  openModal('mEditEb');
}

function renderModalChapters(eb) {
  $('eeChapterList').innerHTML = eb.chapters?.length
    ? eb.chapters.map(c => `
      <div class="item" style="padding:8px 10px">
        <div class="main"><div class="small"><b>${c.chapterNo}. ${esc(c.title)}</b> (${mmss(c.durationSec)})</div></div>
        <button type="button" class="btn danger sm" data-del-ch="${c.id}">O‘chirish</button>
      </div>`).join('')
    : '<p class="small">Boblar hali qo‘shilmagan.</p>';
  $('eeChapterList').querySelectorAll('[data-del-ch]').forEach(btn => btn.onclick = async () => {
    if (!confirm('Ushbu bobni o‘chirasizmi?')) return;
    const res = await api(`/api/admin/chapters/${btn.dataset.delCh}`, { method: 'DELETE' });
    const updated = res.ebooks.find(x => x.id === eb.id);
    if (updated) renderModalChapters(updated);
    loadModeratorDashboard();
    toast('Bob o‘chirildi.');
  });
}

$('editEbForm').onsubmit = async e => {
  e.preventDefault();
  try {
    await api(`/api/admin/ebooks/${encodeURIComponent($('eeId').value)}`, {
      method: 'PATCH',
      body: {
        title: $('eeTitle').value.trim(),
        author: $('eeAuthor').value.trim(),
        narrator: $('eeNarrator').value.trim(),
        status: $('eeStatus').value,
        licenseHolder: $('eeLicHolder').value.trim(),
        licenseUntil: $('eeLicUntil').value,
        description: $('eeDesc').value.trim()
      }
    });
    state.ebooks = (await api('/api/bootstrap')).ebooks;
    renderEbooks();
    loadModeratorDashboard();
    toast('E-kitob yangilandi!');
  } catch (err) { toast(err.message); }
};

$('addChapterForm').onsubmit = async e => {
  e.preventDefault();
  const btn = $('addChBtn');
  btn.disabled = true;
  try {
    const fd = new FormData();
    fd.append('chapterNo', $('chNo').value);
    fd.append('title', $('chTitle').value.trim());
    fd.append('durationSec', $('chDurationSec').value);
    fd.append('textContent', $('chText').value.trim());
    if ($('chAudio').files[0]) fd.append('audio', $('chAudio').files[0]);
    const res = await api(`/api/admin/ebooks/${encodeURIComponent($('eeId').value)}/chapters`, { method: 'POST', body: fd });
    e.target.reset();
    $('chDurationSec').value = '0';
    const updated = res.ebooks.find(x => x.id === $('eeId').value);
    if (updated) {
      $('chNo').value = String(updated.chapters.length + 1);
      renderModalChapters(updated);
    }
    loadModeratorDashboard();
    toast('Yangi bob qo‘shildi!');
  } catch (err) { toast(err.message); }
  finally { btn.disabled = false; }
};

$('ebookUploadForm').onsubmit = async e => {
  e.preventDefault();
  const btn = $('ebUploadBtn');
  const st = $('ebUploadStatus');
  btn.disabled = true;
  btn.textContent = 'Yuklanmoqda…';
  st.hidden = false;
  st.className = 'banner warn';
  st.textContent = 'Fayllar serverga yuklanmoqda, iltimos kuting…';
  try {
    const fd = new FormData();
    fd.append('title', $('ebTitle').value.trim());
    fd.append('cat', $('ebCat').value);
    fd.append('author', $('ebAuthor').value.trim());
    fd.append('narrator', $('ebNarrator').value.trim());
    fd.append('language', $('ebLang').value.trim());
    fd.append('tag', $('ebTag').value.trim());
    fd.append('status', $('ebStatus').value);
    fd.append('color', $('ebColor').value);
    fd.append('licenseHolder', $('ebLicHolder').value.trim());
    fd.append('licenseUntil', $('ebLicUntil').value);
    fd.append('minutes', $('ebMin').value);
    fd.append('durationSec', $('ebDurationSec').value);
    fd.append('description', $('ebDesc').value.trim());
    fd.append('text', $('ebText').value.trim());
    if ($('ebCover').files[0]) fd.append('cover', $('ebCover').files[0]);
    if ($('ebPdf').files[0]) fd.append('pdf', $('ebPdf').files[0]);
    if ($('ebAudio').files[0]) fd.append('audio', $('ebAudio').files[0]);
    if ($('ebPdfUrl').value.trim()) fd.append('pdfUrl', $('ebPdfUrl').value.trim());
    if ($('ebAudioUrl').value.trim()) fd.append('audioUrl', $('ebAudioUrl').value.trim());

    await api('/api/admin/ebooks', { method: 'POST', body: fd });
    e.target.reset();
    $('ebColor').value = '#0f766e';
    $('ebMin').value = '10';
    $('ebDurationSec').value = '0';
    st.className = 'banner';
    st.textContent = 'E-kitob muvaffaqiyatli saqlandi!';
    state.ebooks = (await api('/api/bootstrap')).ebooks;
    renderEbooks();
    loadModeratorDashboard();
    toast('E-kitob saqlandi!');
  } catch (err) {
    st.className = 'banner err';
    st.textContent = 'Xatolik: ' + err.message;
    toast(err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = 'E-kitobni saqlash';
  }
};

/* ---------- Huquqiy hujjatlar ---------- */
const LEGAL_TEXTS = {
  terms: {
    title: 'Foydalanish shartlari',
    html: `<p>1. BookMap Farg‘ona talabalari uchun kitob do‘konlari narxlarini solishtirish, bosmaxonalarda hujjat chop etish va ishlatilgan kitoblar almashinuvi platformasidir.</p>
           <p>2. Foydalanuvchi joylagan e’lonlar haqqoniy bo‘lishi shart. Soxta yoki firibgarlik maqsadidagi e’lonlar moderator tomonidan o‘chiriladi.</p>
           <p>3. Print va do‘kon buyurtmalarida narxlar hamkorlar tomonidan belgilanadi va real vaqtda yangilanadi.</p>`
  },
  privacy: {
    title: 'Maxfiylik siyosati',
    html: `<p>1. Biz faqat xizmat ko‘rsatish uchun zarur bo‘lgan ma’lumotlarni (ism, Telegram username, universitet va ixtiyoriy joylashuv) saqlaymiz.</p>
           <p>2. Parollar serverda qaytarilmas (scrypt) usulda shifrlanadi. Joylashuv koordinatalari faqat masofani hisoblash uchun ishlatiladi va saqlanmaydi.</p>`
  },
  copyright: {
    title: 'Mualliflik huquqi',
    html: `<p>1. BookMap’dagi barcha e-kitob va audio materiallar faqat muallif/nashriyot ruxsati (litsenziya) yoki ochiq ta’lim litsenziyasi asosida joylashtiriladi.</p>
           <p>2. Agar biror kontent mualliflik huquqingizni buzayotganini ko‘rsangiz, Telegram orqali @bookmap_fardubot ga murojaat qiling — kontent darhol tekshiriladi va olib tashlanadi.</p>`
  }
};
document.querySelectorAll('[data-legal]').forEach(btn => {
  btn.onclick = () => {
    const doc = LEGAL_TEXTS[btn.dataset.legal];
    if (!doc) return;
    $('mLegalT').textContent = doc.title;
    $('mLegalB').innerHTML = doc.html;
    openModal('mLegal');
  };
});

/* ---------- Ishga tushirish ---------- */
async function bootstrap() {
  initPwa();
  try {
    const data = await api(`/api/bootstrap${coordQuery()}`);
    state.user = data.user;
    state.partners = data.partners;
    state.offers = data.offers;
    state.usedBooks = data.usedBooks;
    state.ebooks = data.ebooks;
    state.stats = data.stats;
    state.cfg = data.config;

    $('aiMode').textContent = state.cfg.aiMode === 'gemini' ? 'Gemini AI' : 'Tezkor yordamchi';
    $('aiMode').className = state.cfg.aiMode === 'gemini' ? 'tag' : 'tag warn';

    renderUser();
    renderHero();
    renderBooks();
    renderMap();
    renderPrint();
    renderEbooks();
    if (state.user) loadProfile(true);
    connectWebSocket();
    initTelegramMiniApp();
  } catch (err) {
    $('booksList').innerHTML = `<div class="banner err">Server bilan bog‘lanib bo‘lmadi: ${esc(err.message)}</div>`;
  }
}

setMkt('store');
showTab('books');
bootstrap();
