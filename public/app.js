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
  stats: { partners: 0, students: 0, orders: 0, activeListings: 0, totalListings: 0, openReports: 0 },
  cfg: { commissionRate: 5, defaultLat: 40.3842, defaultLng: 71.7843, aiMode: 'local', maxPdfMb: 25, maxImageMb: 5 },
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
  deferredInstall: null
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
  const res = await fetch(path, {
    ...opts,
    headers,
    body,
    credentials: 'same-origin'
  });
  let data = null;
  const ct = res.headers.get('content-type') || '';
  if (ct.includes('application/json')) {
    data = await res.json();
  }
  if (!res.ok) {
    throw new Error(data?.error || `Server xatoligi (${res.status})`);
  }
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

/* ---------- Tab va modallar ---------- */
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
  if (name === 'cabinet') renderCabinet();
  if (name === 'mod') loadModeratorDashboard();
  if (name === 'about') renderAbout();
}
document.querySelectorAll('#tabs button').forEach(b => b.onclick = () => showTab(b.dataset.tab));

function openModal(id) {
  const m = $(id);
  m.classList.add('open');
  const f = m.querySelector('input,select,textarea,button');
  if (f) f.focus();
}
function closeModals() {
  document.querySelectorAll('.backdrop').forEach(m => m.classList.remove('open'));
}
document.querySelectorAll('[data-close]').forEach(b => b.onclick = closeModals);
document.querySelectorAll('.backdrop').forEach(m => m.addEventListener('click', e => { if (e.target === m) closeModals(); }));
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeModals(); });

/* ---------- Telegram Mini App & PWA ---------- */
function initTelegramMiniApp() {
  const tg = window.Telegram?.WebApp;
  if (!tg) return;
  try {
    tg.ready();
    tg.expand();
    if (tg.colorScheme === 'dark') {
      document.documentElement.setAttribute('data-theme', 'dark');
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
  if (!slot || !state.cfg.telegramBotUsername) return;
  if (slot.dataset.loaded === '1') return;
  slot.dataset.loaded = '1';
  window.onTelegramAuth = async user => {
    try {
      const data = await api('/api/auth/telegram-widget', { method: 'POST', body: user });
      setSession(data.token, data.user);
      closeModals();
      toast(`Telegram orqali kirdingiz: ${data.user.name}`);
    } catch (err) {
      toast(err.message);
    }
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

/* ---------- WebSocket (Real vaqt yangilanishlar) ---------- */
function connectWebSocket() {
  if (state.ws) {
    try { state.ws.close(); } catch {}
  }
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
      if (msg.event === 'offers_updated') {
        refreshOffersAndPartners();
      } else if (msg.event === 'partners_updated') {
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
        if (!$('tab-about').hidden) renderAbout();
      } else if (msg.event === 'order_created') {
        toast(`Yangi buyurtma tushdi: #BM-${msg.data.orderNo}`);
        if (!$('tab-cabinet').hidden) renderCabinet();
        if (!$('tab-sell').hidden) renderSell();
      } else if (msg.event === 'order_updated') {
        toast(`Buyurtma #BM-${msg.data.no} holati: ${msg.data.status}`);
        if (!$('tab-cabinet').hidden) renderCabinet();
        if (!$('tab-sell').hidden) renderSell();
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
  connectWebSocket();
}

function renderUser() {
  const u = state.user;
  $('modTabBtn').hidden = !(u && u.role === 'admin');
  if (!u) {
    $('userBox').innerHTML = `<button class="btn gold sm" id="openAuthBtn">Kirish / Ro‘yxatdan o‘tish</button>`;
    $('openAuthBtn').onclick = () => {
      setAuthMode('login');
      openModal('mAuth');
      setupTelegramWidget();
    };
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
document.querySelectorAll('#authSeg button').forEach(b => b.onclick = () => setAuthMode(b.dataset.amode));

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
  } catch (err) {
    toast(err.message);
  }
};

$('regForm').onsubmit = async e => {
  e.preventDefault();
  try {
    const data = await api('/api/auth/register', {
      method: 'POST',
      body: {
        name: $('rName').value.trim(),
        tg: $('rTg').value.trim(),
        password: $('rPass').value,
        university: $('rUni').value
      }
    });
    setSession(data.token, data.user);
    e.target.reset();
    closeModals();
    toast('Ro‘yxatdan o‘tdingiz! Pilot davrida hammasi bepul.');
  } catch (err) {
    toast(err.message);
  }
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
    // Agar Leaflet yuklanmasa (oflayn holat), manzillar ro'yxatini ko'rsatamiz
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
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; OpenStreetMap'
    }).addTo(state.leafletMap);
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
    const icon = L.divIcon({
      className: '',
      html: `<div class="bm-pin ${p.kind}">${esc(p.name)}</div>`,
      iconAnchor: [40, 12]
    });
    const extra = p.kind === 'print' ? `<br>1 bet: ${fmt(p.perPage)} · ${p.hours} soat` : '';
    L.marker([p.lat, p.lng], { icon })
      .addTo(state.leafletLayer)
      .bindPopup(`<b>${esc(p.name)}</b><br>${esc(p.address || p.place)}<br>Masofa: <b>${p.dist} km</b>${extra}`);
    bounds.push([p.lat, p.lng]);
  });

  if (bounds.length) {
    state.leafletMap.fitBounds(bounds, { padding: [36, 36], maxZoom: 15 });
  }
}

$('geoBtn').onclick = () => {
  if (!navigator.geolocation) {
    toast('Brauzeringiz joylashuvni aniqlashni qo‘llab-quvvatlamaydi.');
    return;
  }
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
document.querySelectorAll('#mktSeg button').forEach(b => b.onclick = () => setMkt(b.dataset.mkt));
$('bookQ').addEventListener('input', renderBooks);
$('bookSort').addEventListener('change', renderBooks);

function renderBooks() {
  const activeUsed = state.usedBooks.filter(u => u.status === 'active');
  document.querySelectorAll('#mktSeg button').forEach(b => {
    b.classList.toggle('on', b.dataset.mkt === state.mkt);
    if (b.dataset.mkt === 'used') b.textContent = `Foydalanuvchilardan (${activeUsed.length})`;
  });

  const q = $('bookQ').value.trim().toLowerCase();
  const sort = $('bookSort').value;

  if (state.mkt === 'used') {
    const list = activeUsed.filter(u => !q || u.title.toLowerCase().includes(q) || u.author.toLowerCase().includes(q));
    list.sort((a, b) => sort === 'price' ? a.price - b.price : b.id - a.id);
    $('booksList').innerHTML = list.length ? list.map(u => {
      const mine = state.user && u.sellerId === state.user.id;
      const disc = Math.round((1 - u.price / u.orig) * 100);
      const imgHtml = u.imagePath ? `<img class="thumb" src="${esc(u.imagePath)}" alt="${esc(u.title)}" loading="lazy">` : '';
      return `
        <div class="item">
          ${imgHtml}
          <div class="main">
            <div class="title">${esc(u.title)} <small>${esc(u.author)}</small></div>
            <div class="meta">
              <span class="tag warn">Ishlatilgan</span>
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
              <button class="btn blue sm" data-used="${u.id}" ${mine ? 'disabled' : ''}>${mine ? 'Sizniki' : 'Sotib olish'}</button>
            </div>
          </div>
        </div>`;
    }).join('') : '<p class="small">Hozircha e’lon yo‘q. “Kitob sotish” bo‘limida birinchi e’lonni joylang.</p>';

    $('booksList').querySelectorAll('[data-used]').forEach(b => b.onclick = () => {
      const u = state.usedBooks.find(x => x.id == b.dataset.used);
      if (!u) return;
      openOrder({
        kind: 'used',
        usedBookId: u.id,
        item: `${u.title} (ishlatilgan, 1 dona)`,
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

/* ---------- Shikoyat yuborish ---------- */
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
  } catch (err) {
    toast(err.message);
  }
};

/* ---------- Kitob sotish ---------- */
$('sImg').onchange = e => {
  const f = e.target.files[0];
  const img = $('sImgPreview');
  if (!f) { img.hidden = true; return; }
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
            <span class="tag ${u.status === 'active' ? '' : 'out'}">${u.status === 'active' ? 'Sotuvda' : u.status === 'sold' ? 'Sotilgan' : 'O‘chirilgan'}</span>
          </div>
        </div>
        ${u.status === 'active' ? `<button class="btn line sm" data-del="${u.id}">O‘chirish</button>` : ''}
      </div>`).join('') : '<p class="small">Hali e’lon joylamagansiz.</p>';

    $('myList').querySelectorAll('[data-del]').forEach(b => b.onclick = async () => {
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

    $('myPurchases').innerHTML = data.myPurchases.length ? data.myPurchases.map(o => `
      <div class="item">
        <div class="main">
          <div class="title">#BM-${o.no} <small>${esc(o.item)}</small></div>
          <div class="meta">
            <span>${fmt(o.amount)}</span>
            <span class="tag ${o.status === 'Tayyor' || o.status === 'Topshirildi' ? '' : 'warn'}">${esc(o.status)}</span>
          </div>
        </div>
        ${o.pdfUploadId ? `<a class="btn line sm" href="/api/orders/${o.id}/pdf">PDF</a>` : ''}
      </div>`).join('') : '<p class="small">Hozircha buyurtmalaringiz yo‘q.</p>';
  } catch (err) {
    toast(err.message);
  }
}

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
    $('sImgPreview').hidden = true;
    sellHint();
    renderSell();
    renderBooks();
    toast('E’lon bazaga saqlandi va “Kitoblar” bo‘limida ko‘rinadi.');
  } catch (err) {
    toast(err.message);
  } finally {
    btn.disabled = false;
  }
};

/* ---------- PDF Print ---------- */
function printCalc(pages, isColor, bindKey) {
  const bindPrice = bindKey === 'hard' ? 25000 : bindKey === 'spiral' ? 5000 : 0;
  const mult = isColor ? 4 : 1;
  return state.partners.filter(p => p.kind === 'print').map(p => ({
    ...p,
    total: Math.round(pages * p.perPage * mult + bindPrice)
  }));
}

function renderPrint() {
  const pages = Math.max(1, parseInt($('pages').value, 10) || 1);
  const isColor = $('ptype').value === '1';
  const bindKey = $('pbind').value;
  const sort = $('psort').value;
  const list = printCalc(pages, isColor, bindKey);
  if (!list.length) {
    $('saving').textContent = 'Hozircha bosmaxonalar mavjud emas.';
    $('printList').innerHTML = '';
    return;
  }
  const mx = Math.max(...list.map(x => x.total));
  const mn = Math.min(...list.map(x => x.total));
  $('saving').textContent = `${pages} betlik buyurtmada eng arzon va eng qimmat bosmaxona farqi: ${fmt(mx - mn)}. Shuncha tejaysiz.`;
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
      isColor,
      binding: bindKey,
      pdfUploadId: state.uploadedPdf?.uploadId || null,
      item: `${pages} bet, A4 ${isColor ? 'rangli' : 'qora-oq'}, ${bindLabel}` + (state.uploadedPdf ? ` (${state.uploadedPdf.originalName})` : ''),
      partnerLabel: `${p.name} (${p.place})`,
      amount: Number(b.dataset.total)
    });
  });
}
['pages', 'ptype', 'pbind', 'psort'].forEach(id => $(id).addEventListener('input', renderPrint));

$('pdfFile').onchange = async e => {
  const file = e.target.files[0];
  const st = $('pdfStatus');
  if (!file) {
    state.uploadedPdf = null;
    st.hidden = true;
    return;
  }
  st.hidden = false;
  st.className = 'banner warn';
  st.textContent = 'PDF serverga yuklanmoqda va betlari sanalmoqda…';
  try {
    const fd = new FormData();
    fd.append('file', file);
    const data = await api('/api/print/upload', { method: 'POST', body: fd });
    state.uploadedPdf = data;
    $('pages').value = data.pages;
    st.className = 'banner';
    const mb = (data.sizeBytes / 1024 / 1024).toFixed(2);
    st.textContent = data.autoDetected
      ? `Yuklandi: ${data.originalName} (${mb} MB). Avtomatik aniqlandi: ${data.pages} bet.`
      : `Yuklandi: ${data.originalName} (${mb} MB). Betlar sonini aniq o‘qib bo‘lmadi — iltimos tekshirib kiriting.`;
    renderPrint();
    toast('PDF muvaffaqiyatli yuklandi!');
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
  if (!customerName || !customerTg) {
    toast('Ism va Telegram username’ni kiriting.');
    return;
  }
  $('orderOk').disabled = true;
  try {
    const res = await api('/api/orders', {
      method: 'POST',
      body: { ...o, customerName, customerTg }
    });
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
  } catch (err) {
    toast(err.message);
  } finally {
    $('orderOk').disabled = false;
  }
};

/* ---------- E-kitob va audio ---------- */
const pl = { cur: null, sec: 0, total: 0, playing: false, timer: null, audio: new Audio() };
const mmss = s => Math.floor(s / 60) + ':' + String(Math.floor(s % 60)).padStart(2, '0');

pl.audio.addEventListener('timeupdate', () => {
  if (!pl.cur || !pl.cur.audioPath) return;
  pl.sec = pl.audio.currentTime || 0;
  pl.total = Number.isFinite(pl.audio.duration) && pl.audio.duration > 0 ? pl.audio.duration : pl.total;
  drawPlayer();
});
pl.audio.addEventListener('ended', () => {
  pl.playing = false;
  drawPlayer();
});

function renderEbooks() {
  const ebooks = state.ebooks;
  const cats = [
    ['all', 'Hammasi', ebooks.length],
    ['adabiy', 'Adabiy', ebooks.filter(e => e.cat === 'adabiy').length],
    ['ilmiy', 'Ilmiy', ebooks.filter(e => e.cat === 'ilmiy').length]
  ];
  $('catSeg').innerHTML = cats.map(([k, l, c]) => `<button type="button" data-cat="${k}" class="${state.ebCat === k ? 'on' : ''}">${l} (${c})</button>`).join('');
  $('catSeg').querySelectorAll('[data-cat]').forEach(b => b.onclick = () => { state.ebCat = b.dataset.cat; renderEbooks(); });

  const card = b => `
    <div class="card" style="margin:0">
      <div class="cover" style="background:${esc(b.color)}">${esc(b.title)}</div>
      <div class="meta" style="margin-bottom:8px">
        <span>${esc(b.tag)}</span>
        <span>${b.audioPath ? 'Audio (MP3)' : `Audio: ${b.min} daq.`}</span>
        ${b.pdfPath ? '<span class="tag">PDF bor</span>' : ''}
      </div>
      <div class="row">
        <button class="btn line sm" data-read="${esc(b.id)}">Namuna o‘qish</button>
        ${b.pdfPath ? `<a class="btn blue sm" href="${esc(b.pdfPath)}" target="_blank" rel="noopener">PDF ochish</a>` : ''}
        <button class="btn sm" data-listen="${esc(b.id)}">Audio tinglash</button>
      </div>
      <p class="note">${b.pdfPath || b.audioPath ? 'Yuklangan haqiqiy fayl — darhol ochib o‘qing yoki tinglang.' : (state.user ? 'To‘liq kitob pilot davrida bepul bo‘ladi.' : 'To‘liq kitob uchun tizimga kiring.')}</p>
    </div>`;

  const sec = (k, l) => {
    const list = ebooks.filter(e => e.cat === k);
    return list.length ? `<h3 style="margin:6px 0 10px">${l}</h3><div class="grid3" style="margin-bottom:16px">${list.map(card).join('')}</div>` : '';
  };
  $('ebookGrid').innerHTML = (state.ebCat !== 'ilmiy' ? sec('adabiy', 'Adabiy kitoblar') : '') + (state.ebCat !== 'adabiy' ? sec('ilmiy', 'Ilmiy kitoblar') : '');
  $('ebookGrid').querySelectorAll('[data-read]').forEach(x => x.onclick = () => {
    const b = ebooks.find(e => e.id === x.dataset.read);
    $('mReadT').textContent = b.title;
    $('mReadB').innerHTML = b.text.map(p => `<p>${esc(p)}</p>`).join('') +
      (b.pdfPath ? `<p><a class="btn blue sm" href="${esc(b.pdfPath)}" target="_blank" rel="noopener">To‘liq PDF ni ochish</a></p>` : '') +
      `<p class="small">${b.pdfPath ? '' : (state.user ? 'Demo versiyada faqat namuna matn bor.' : 'To‘liq matn uchun ro‘yxatdan o‘ting.')}</p>`;
    openModal('mRead');
  });
  $('ebookGrid').querySelectorAll('[data-listen]').forEach(x => x.onclick = () => loadTrack(x.dataset.listen));
}

function stopSpeech() { try { if ('speechSynthesis' in window) speechSynthesis.cancel(); } catch {} }
function loadTrack(id) {
  const b = state.ebooks.find(e => e.id === id);
  if (!b) return;
  clearInterval(pl.timer);
  stopSpeech();
  pl.audio.pause();
  Object.assign(pl, { cur: b, sec: 0, total: b.min * 60, playing: false });
  if (b.audioPath) {
    pl.audio.src = b.audioPath;
    pl.audio.currentTime = 0;
  } else {
    pl.audio.removeAttribute('src');
  }
  $('plTitle').textContent = b.title;
  $('plRange').disabled = false;
  $('plRange').value = 0;
  $('plBtn').disabled = false;
  drawPlayer();
  togglePlay();
}
function drawPlayer() {
  $('plRange').value = pl.total ? Math.round(pl.sec / pl.total * 100) : 0;
  $('plTime').textContent = `${mmss(pl.sec)} / ${mmss(pl.total)}`;
  $('plBtn').textContent = pl.playing ? 'To‘xtatish' : 'Davom ettirish';
}
function togglePlay() {
  if (!pl.cur) return;
  pl.playing = !pl.playing;
  if (pl.cur.audioPath) {
    if (pl.playing) {
      pl.audio.play().catch(() => {
        pl.playing = false;
        toast('Audio faylni ijro etib bo‘lmadi.');
        drawPlayer();
      });
    } else {
      pl.audio.pause();
    }
    drawPlayer();
    return;
  }
  if (pl.playing) {
    pl.timer = setInterval(() => {
      pl.sec = Math.min(pl.total, pl.sec + 5);
      if (pl.sec >= pl.total) { pl.playing = false; clearInterval(pl.timer); stopSpeech(); }
      drawPlayer();
    }, 1000);
    try {
      if ('speechSynthesis' in window) {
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
  if (pl.cur && pl.cur.audioPath && Number.isFinite(pl.audio.duration)) {
    pl.audio.currentTime = newSec;
  }
  drawPlayer();
};

/* ---------- AI yordamchi (serverda) ---------- */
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
    const res = await api('/api/ai/chat', {
      method: 'POST',
      body: { message: text, lat: state.userLat, lng: state.userLng }
    });
    out.textContent = res.answer;
    $('aiMode').textContent = res.mode === 'gemini' ? 'Gemini AI (server)' : 'Baza AI (lokal)';
    $('aiMode').className = res.mode === 'gemini' ? 'tag' : 'tag warn';
  } catch (err) {
    out.textContent = err.message;
  } finally {
    $('chatSend').disabled = false;
    $('chat').scrollTop = $('chat').scrollHeight;
  }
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
addMsg('Salom! Men BookMap AI yordamchisiman. Javoblar serverdagi haqiqiy ma’lumotlar bazasiga asoslanadi.', 'a');

/* ---------- Hamkor kabineti ---------- */
$('partnerLoginForm').onsubmit = async e => {
  e.preventDefault();
  try {
    const data = await api('/api/auth/login', {
      method: 'POST',
      body: { login: $('plUser').value.trim(), password: $('plPass').value }
    });
    if (data.user.role !== 'partner' && data.user.role !== 'admin') {
      toast('Bu hisob hamkor kabinetiga tegishli emas.');
      return;
    }
    setSession(data.token, data.user);
    e.target.reset();
    toast('Kabinetga kirdingiz!');
  } catch (err) {
    toast(err.message);
  }
};
$('cabLogoutBtn').onclick = doLogout;

async function renderCabinet() {
  const isAuthorized = state.user && (state.user.role === 'partner' || state.user.role === 'admin');
  $('cabLocked').hidden = isAuthorized;
  $('cabAuthed').hidden = !isAuthorized;
  if (!isAuthorized) return;

  try {
    const query = state.user.role === 'admin' && state.adminSelectedPartner
      ? `?partnerId=${encodeURIComponent(state.adminSelectedPartner)}`
      : '';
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
          <div class="field"><label for="cabTg">Telegram Chat ID (xabarnoma uchun)</label><input type="text" id="cabTg" value="${esc(p.tgChatId || '')}" placeholder="Masalan: 123456789"></div>
        </div>
        <button class="btn" id="cabSavePrint">Saqlash</button>
      `;
      $('cabSavePrint').onclick = async () => {
        try {
          await api('/api/partner/print-settings', {
            method: 'PATCH',
            body: { partnerId: p.id, perPage: +$('cabPer').value, hours: +$('cabHrs').value, tgChatId: $('cabTg').value.trim() }
          });
          await refreshOffersAndPartners();
          toast('Bosmaxona ma’lumoti bazada yangilandi!');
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
          <div class="field" style="flex:1 1 200px"><label for="cabStoreTg">Telegram Chat ID (buyurtma xabari uchun)</label><input type="text" id="cabStoreTg" value="${esc(p.tgChatId || '')}" placeholder="Masalan: 123456789"></div>
          <div class="field" style="flex:2 1 240px"><label for="cabStoreAddr">Do‘kon manzili</label><input type="text" id="cabStoreAddr" value="${esc(p.address || '')}"></div>
          <button class="btn line" id="cabStoreSet" style="align-self:flex-end">Sozlamani saqlash</button>
        </div>
      `;

      $('cabBody').querySelectorAll('[data-save]').forEach(b => b.onclick = async () => {
        const id = b.dataset.save;
        try {
          await api(`/api/partner/offers/${id}`, {
            method: 'PATCH',
            body: { price: +$(`pp${id}`).value, stock: +$(`ps${id}`).value }
          });
          toast('Kitob narxi va qoldig‘i barcha qurilmalarda yangilandi!');
        } catch (err) { toast(err.message); }
      });

      $('nbAdd').onclick = async () => {
        try {
          await api('/api/partner/offers', {
            method: 'POST',
            body: {
              storeId: p.id,
              title: $('nbT').value.trim(),
              author: $('nbA').value.trim(),
              price: +$('nbP').value,
              stock: +$('nbS').value
            }
          });
          renderCabinet();
          toast('Yangi kitob qo‘shildi!');
        } catch (err) { toast(err.message); }
      };

      $('cabStoreSet').onclick = async () => {
        try {
          await api('/api/partner/settings', {
            method: 'PATCH',
            body: { partnerId: p.id, tgChatId: $('cabStoreTg').value.trim(), address: $('cabStoreAddr').value.trim() }
          });
          toast('Do‘kon sozlamalari saqlandi!');
        } catch (err) { toast(err.message); }
      };
    }

    const statuses = ['Yangi buyurtma', 'Qabul qilindi', 'Tayyor', 'Topshirildi', 'Bekor qilindi'];
    $('cabOrders').innerHTML = data.orders.length ? data.orders.map(o => `
      <div class="item">
        <div class="main">
          <div class="title">#BM-${o.no} <small>${esc(o.item)}</small></div>
          <div class="meta">
            <span>${fmt(o.amount)}</span>
            <span>Buyurtmachi: ${esc(o.customerName)} (${esc(o.customerTg)})</span>
          </div>
        </div>
        <div class="row">
          ${o.pdfUploadId ? `<a class="btn line sm" href="/api/orders/${o.id}/pdf">PDF yuklab olish</a>` : ''}
          <select data-ord="${o.id}" aria-label="Buyurtma holati">${statuses.map(s => `<option${o.status === s ? ' selected' : ''}>${s}</option>`).join('')}</select>
        </div>
      </div>`).join('') : '<p class="small">Bu hamkor uchun buyurtma yo‘q.</p>';

    $('cabOrders').querySelectorAll('[data-ord]').forEach(sel => sel.onchange = async () => {
      try {
        await api(`/api/orders/${sel.dataset.ord}/status`, { method: 'PATCH', body: { status: sel.value } });
        toast(`Holat yangilandi: ${sel.value}`);
      } catch (err) { toast(err.message); }
    });
  } catch (err) {
    toast(err.message);
  }
}

/* ---------- Moderator paneli ---------- */
$('modRefreshBtn').onclick = loadModeratorDashboard;
async function loadModeratorDashboard() {
  if (!state.user || state.user.role !== 'admin') return;
  try {
    const data = await api('/api/admin/dashboard');
    state.stats = data.stats;
    renderHero();
    $('modKpis').innerHTML =
      `<div class="kpi"><b>${data.stats.openReports}</b><span>ochiq shikoyatlar</span></div>` +
      `<div class="kpi"><b>${data.stats.activeListings}</b><span>faol e’lonlar</span></div>` +
      `<div class="kpi"><b>${data.stats.students}</b><span>talabalar</span></div>` +
      `<div class="kpi"><b>${data.stats.orders}</b><span>buyurtmalar</span></div>`;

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

    $('modListings').innerHTML = data.usedBooks.map(u => `
      <div class="item">
        ${u.imagePath ? `<img class="thumb" src="${esc(u.imagePath)}" alt="" loading="lazy">` : ''}
        <div class="main">
          <div class="title">${esc(u.title)} <small>${esc(u.seller)} (${esc(u.tg)})</small></div>
          <div class="meta">
            <span>${fmt(u.price)}</span>
            <span class="tag ${u.status === 'active' ? '' : 'out'}">${u.status === 'active' ? 'Faol' : u.status === 'sold' ? 'Sotilgan' : 'O‘chirilgan'}</span>
          </div>
        </div>
        ${u.status !== 'removed' ? `<button class="btn danger sm" data-mod-del="${u.id}">O‘chirish</button>` : ''}
      </div>`).join('');

    $('modListings').querySelectorAll('[data-mod-del]').forEach(b => b.onclick = async () => {
      try {
        await api(`/api/used-books/${b.dataset.modDel}`, { method: 'DELETE' });
        toast('E’lon moderator tomonidan o‘chirildi.');
        loadModeratorDashboard();
      } catch (err) { toast(err.message); }
    });

    const modEbList = data.ebooks || state.ebooks || [];
    $('modEbooks').innerHTML = modEbList.length ? modEbList.map(eb => `
      <div class="item">
        <div class="main">
          <div class="title">${esc(eb.title)} <small>${eb.cat === 'adabiy' ? 'Adabiy' : 'Ilmiy'} · ${esc(eb.tag)}</small></div>
          <div class="meta">
            <span>${eb.pdfPath ? 'PDF yuklangan' : 'Faqat matn'}</span>
            <span>${eb.audioPath ? 'MP3 yuklangan' : `Demo audio (${eb.min} daq.)`}</span>
          </div>
        </div>
        <button class="btn danger sm" data-eb-del="${esc(eb.id)}">O‘chirish</button>
      </div>`).join('') : '<p class="small">Hozircha e-kitob yo‘q.</p>';

    $('modEbooks').querySelectorAll('[data-eb-del]').forEach(b => b.onclick = async () => {
      try {
        const res = await api(`/api/admin/ebooks/${encodeURIComponent(b.dataset.ebDel)}`, { method: 'DELETE' });
        state.ebooks = res.ebooks;
        renderEbooks();
        loadModeratorDashboard();
        toast('E-kitob o‘chirildi.');
      } catch (err) { toast(err.message); }
    });
  } catch (err) {
    toast(err.message);
  }
}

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
    fd.append('tag', $('ebTag').value.trim());
    fd.append('minutes', $('ebMin').value);
    fd.append('color', $('ebColor').value);
    fd.append('text', $('ebText').value.trim());
    if ($('ebPdf').files[0]) fd.append('pdf', $('ebPdf').files[0]);
    if ($('ebAudio').files[0]) fd.append('audio', $('ebAudio').files[0]);

    const res = await api('/api/admin/ebooks', { method: 'POST', body: fd });
    state.ebooks = res.ebooks;
    e.target.reset();
    $('ebColor').value = '#0f766e';
    $('ebMin').value = '30';
    st.className = 'banner';
    st.textContent = 'E-kitob muvaffaqiyatli yuklandi!';
    renderEbooks();
    loadModeratorDashboard();
    toast('Yangi e-kitob va audio yuklandi! Endi barcha foydalanuvchilarda ko‘rinadi.');
  } catch (err) {
    st.className = 'banner err';
    st.textContent = 'Xatolik: ' + err.message;
    toast(err.message);
  } finally {
    btn.disabled = false;
    btn.textContent = 'E-kitobni yuklash';
  }
};

/* ---------- Loyiha va moliya ---------- */
const num = id => Math.max(0, parseFloat($(id).value) || 0);
function renderAbout() {
  const com = num('cOrders') * num('cAvg') * num('cRate') / 100;
  const sub = num('cStud') * Math.min(100, num('cPaid')) / 100 * num('cFee') / 12;
  $('calcOut').innerHTML =
    `<p>Komissiya (oyiga)</p><div class="big">${fmt(com)}</div>` +
    `<p>Obuna (oyiga, yillik to‘lovdan): ${fmt(sub)}</p>` +
    `<p>Jami oyiga: <b style="color:#fff">${fmt(com + sub)}</b></p>`;

  const s = state.stats;
  const goals = [
    ['Talabalar', s.students, 300],
    ['Buyurtmalar', s.orders, 100],
    ['Hamkorlar', s.partners, 8],
    ['Foydalanuvchi e’lonlari', s.activeListings, 50]
  ];
  $('goals').innerHTML = goals.map(([l, v, t]) => `
    <div class="row" style="justify-content:space-between"><span>${l}</span><b style="color:var(--ink)">${v} / ${t}</b></div>
    <div class="bar"><div style="width:${Math.min(100, v / t * 100)}%"></div></div>`).join('');

  $('sysStatus').innerHTML =
    `Ma’lumotlar bazasi: <b style="color:var(--good)">SQLite (faol)</b><br>` +
    `Real vaqt ulanish: <b>WebSocket</b><br>` +
    `Xarita: <b>OpenStreetMap + Leaflet</b><br>` +
    `AI yordamchi: <b>${state.cfg.aiMode === 'gemini' ? 'Google Gemini API' : 'Baza asosida lokal AI'}</b><br>` +
    `Telegram Bot: <b>${state.cfg.telegramEnabled ? 'Ulangan' : '.env da sozlanmagan'}</b>`;
}
['cOrders', 'cAvg', 'cRate', 'cStud', 'cPaid', 'cFee'].forEach(id => $(id).addEventListener('input', renderAbout));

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

    $('aiMode').textContent = state.cfg.aiMode === 'gemini' ? 'Gemini AI (server)' : 'Baza AI (lokal)';
    $('aiMode').className = state.cfg.aiMode === 'gemini' ? 'tag' : 'tag warn';

    renderUser();
    renderHero();
    renderBooks();
    renderMap();
    renderPrint();
    renderEbooks();
    renderAbout();
    connectWebSocket();
    initTelegramMiniApp();
  } catch (err) {
    $('booksList').innerHTML = `<div class="banner err">Server bilan bog‘lanib bo‘lmadi: ${esc(err.message)}</div>`;
  }
}

setMkt('store');
showTab('books');
bootstrap();
