// CAR Drive – web sąsaja administratoriui (Supabase + Leaflet, be kompiliavimo).
import { SUPABASE_URL, SUPABASE_ANON_KEY, TIME_ZONE } from './config.js';
// supabase-js 2.45.4 – lib/supabase.js (įkeltas index.html, ne iš išorinio CDN)
const { createClient } = window.supabase;
// Puslapio negalima įdėti į svetimą svetainę (apsauga nuo „clickjacking“)
if (window.top !== window.self) {
  document.documentElement.innerHTML = '';
  throw new Error('CAR Drive negali būti atidarytas rėmelyje.');
}

// Nuorodos iš el. laiškų (patvirtinimas, slaptažodžio keitimas) ir Google prisijungimo grąžinimas
const initialHash = window.location.hash;

const sb = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
});

const $app = document.getElementById('app');
// Versija – ta pati kaip programos (app/build.gradle.kts versionName), keičiama kartu
const WEB_VERSION = '0.9.6';
const $nav = document.getElementById('nav');
{ const v = document.getElementById('ver'); if (v) v.textContent = `v${WEB_VERSION}`; }
const $user = document.getElementById('user');

const state = {
  me: null,
  cars: null,
  profiles: null,
  maps: [],
  timers: [],
};

// ---------------------------------------------------------------------
// Pagalbinės funkcijos
// ---------------------------------------------------------------------

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const dtf = new Intl.DateTimeFormat('lt-LT', {
  timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});
const df = new Intl.DateTimeFormat('lt-LT', { timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit' });
const fmtDT = (ms) => (ms == null ? '—' : dtf.format(new Date(Number(ms))));
const fmtDate = (ms) => df.format(new Date(Number(ms)));
const fmtKm = (km) => `${(Number(km) || 0).toFixed(1).replace('.', ',')} km`;
const fmtDur = (ms) => {
  if (ms == null || ms < 0) return '—';
  const m = Math.round(ms / 60000);
  return `${Math.floor(m / 60)} val. ${m % 60} min.`;
};
const normPlate = (p) => String(p || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

/** Laiko zonos poslinkis (ms) tam momentui. */
function tzOffset(epoch) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: TIME_ZONE, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(epoch));
  const m = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const asUtc = Date.UTC(+m.year, +m.month - 1, +m.day, +m.hour, +m.minute, +m.second);
  return asUtc - Math.floor(epoch / 1000) * 1000;
}

/** Vietinė (TIME_ZONE) data ir laikas → UTC ms. */
function zonedEpoch(dateStr, timeStr = '00:00:00') {
  const [y, mo, d] = dateStr.split('-').map(Number);
  const [h = 0, mi = 0, s = 0] = timeStr.split(/[:.]/).map(Number);
  const guess = Date.UTC(y, mo - 1, d, h, mi, s);
  let t = guess - tzOffset(guess);
  const off2 = tzOffset(t);
  if (guess - off2 !== t) t = guess - off2;
  return t;
}

function todayStr(offsetDays = 0) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE }).format(new Date(Date.now() + offsetDays * 864e5));
  return parts; // YYYY-MM-DD
}

function toast(msg, ms = 3500) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { t.hidden = true; }, ms);
}

function check({ data, error }) {
  if (error) throw new Error(error.message || String(error));
  return data;
}

const STATUS = {
  ACTIVE: ['Vyksta', 'warn'],
  CLOSING: ['Uždaroma', 'warn'],
  FINISHED: ['Baigta', 'ok'],
  FINISHED_BY_REMINDER: ['Baigta automatiškai (priminimas)', 'warn'],
  FINISHED_BY_NEXT_DRIVER: ['Baigta automatiškai (kitas vairuotojas)', 'warn'],
};
const statusChip = (s) => {
  const [label, cls] = STATUS[s] || [s, ''];
  return `<span class="chip ${cls}">${esc(label)}</span>`;
};

/** GPS taškų paketas (formatas – žr. supabase/schema.sql, track_chunks). */
function decodePoints(text) {
  const arr = JSON.parse(text);
  const out = [];
  let t = 0, la = 0, lo = 0;
  arr.forEach((p, i) => {
    if (i === 0) { t = p[0]; la = p[1]; lo = p[2]; } else { t += p[0]; la += p[1]; lo += p[2]; }
    out.push({ t, lat: la / 1e6, lon: lo / 1e6, spd: (p[3] || 0) / 10, acc: p[5] || 0, st: p[6] === 1 });
  });
  return out;
}

async function loadPoints(tripId, endTime) {
  const rows = check(await sb.from('track_chunks').select('n,points').eq('trip_id', tripId).order('n'));
  const pts = rows.flatMap((r) => decodePoints(r.points)).sort((a, b) => a.t - b.t);
  return endTime ? pts.filter((p) => p.t <= endTime) : pts;
}

const SPEED_BANDS = [
  [30, '#2e9e5b', 'iki 30'],
  [50, '#7cb342', '30–50'],
  [70, '#f2b705', '50–70'],
  [90, '#f08a24', '70–90'],
  [110, '#e0452b', '90–110'],
  [Infinity, '#9c1f8a', 'virš 110'],
];
const speedColor = (s) => SPEED_BANDS.find(([max]) => s < max)[1];
const legendHtml = () => `<div class="legend">${SPEED_BANDS.map(([, c, l]) => `<span><i style="background:${c}"></i>${l} km/h</span>`).join('')}</div>`;

function newMap(el) {
  const map = L.map(el, { zoomControl: true });
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19, attribution: '&copy; OpenStreetMap',
  }).addTo(map);
  map.setView([55.17, 23.9], 7);
  state.maps.push(map);
  return map;
}

/** Maršrutas spalvomis pagal greitį. Grąžina ribas. */
function drawRoute(map, pts, opts = {}) {
  if (!pts.length) return null;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i];
    L.polyline([[a.lat, a.lon], [b.lat, b.lon]], {
      color: opts.color || speedColor(b.spd), weight: opts.weight || 5, opacity: opts.opacity ?? 0.9,
    }).addTo(map);
  }
  const bounds = L.latLngBounds(pts.map((p) => [p.lat, p.lon]));
  return bounds;
}

function nearest(pts, t) {
  let best = null;
  for (const p of pts) if (!best || Math.abs(p.t - t) < Math.abs(best.t - t)) best = p;
  return best;
}

async function signedUrl(path) {
  if (!path) return null;
  const { data } = await sb.storage.from('photos').createSignedUrl(path, 3600);
  return data?.signedUrl || null;
}

async function loadCars(force = false) {
  if (!state.cars || force) state.cars = check(await sb.from('cars').select('*').order('plate'));
  return state.cars;
}

async function loadProfiles(force = false) {
  if (!state.profiles || force) state.profiles = check(await sb.from('profiles').select('*').order('name'));
  return state.profiles;
}

/** Paprastas dialogas. Grąžina paspausto mygtuko reikšmę (arba null). */
function dialog(title, bodyHtml, buttons, onOpen) {
  return new Promise((resolve) => {
    const d = document.createElement('dialog');
    d.innerHTML = `<h2 style="margin-top:0">${esc(title)}</h2><div class="dlg-body">${bodyHtml}</div>
      <div class="dlg-actions">${buttons.map((b, i) => `<button data-i="${i}" class="${b.cls || ''}">${esc(b.label)}</button>`).join('')}</div>`;
    document.body.appendChild(d);
    d.querySelectorAll('.dlg-actions button').forEach((btn) => btn.addEventListener('click', async () => {
      const b = buttons[+btn.dataset.i];
      if (b.action) {
        btn.disabled = true;
        try {
          const ok = await b.action(d);
          if (ok === false) { btn.disabled = false; return; }
        } catch (e) {
          toast(e.message);
          btn.disabled = false;
          return;
        }
      }
      d.close();
      d.remove();
      resolve(b.value ?? null);
    }));
    d.addEventListener('cancel', () => { d.remove(); resolve(null); });
    d.showModal();
    onOpen?.(d);
  });
}

function cleanupPage() {
  state.maps.forEach((m) => m.remove());
  state.maps = [];
  state.timers.forEach((t) => clearInterval(t));
  state.timers = [];
}

// ---------------------------------------------------------------------
// Prisijungimas
// ---------------------------------------------------------------------

function hashParams(h) {
  const s = h.startsWith('#') ? h.slice(1) : h;
  if (s.startsWith('/')) return {};
  return Object.fromEntries(new URLSearchParams(s));
}

function renderLogin(message) {
  $nav.hidden = true;
  $user.innerHTML = '';
  $app.innerHTML = `
    <div class="login">
      <h1>Prisijungimas</h1>
      <div class="card">
        <p class="muted small">Web sąsaja skirta CAR Drive administratoriams.</p>
        ${message ? `<p class="error">${esc(message)}</p>` : ''}
        <button id="google">Prisijungti su Google</button>
        <div class="divider">arba</div>
        <label>El. paštas<input id="email" type="email" autocomplete="username"></label>
        <label>Slaptažodis<input id="pass" type="password" autocomplete="current-password"></label>
        <button id="login" class="secondary">Prisijungti el. paštu</button>
        <a href="#" id="forgot" class="small">Pamiršau slaptažodį</a>
      </div>
    </div>`;
  document.getElementById('google').onclick = async () => {
    const { error } = await sb.auth.signInWithOAuth({
      provider: 'google',
      options: { redirectTo: window.location.origin + window.location.pathname },
    });
    if (error) toast(error.message);
  };
  document.getElementById('login').onclick = async () => {
    const email = document.getElementById('email').value.trim();
    const password = document.getElementById('pass').value;
    const { error } = await sb.auth.signInWithPassword({ email, password });
    if (error) return toast(error.message.includes('Invalid login') ? 'Neteisingas el. paštas arba slaptažodis.' : error.message);
    boot();
  };
  document.getElementById('forgot').onclick = async (e) => {
    e.preventDefault();
    const email = document.getElementById('email').value.trim();
    if (!email) return toast('Įvesk el. paštą.');
    const { error } = await sb.auth.resetPasswordForEmail(email, {
      redirectTo: window.location.origin + window.location.pathname,
    });
    toast(error ? error.message : `Slaptažodžio keitimo nuoroda išsiųsta į ${email}.`);
  };
}

function renderMessage(title, text, withSignOut = true) {
  $nav.hidden = true;
  $app.innerHTML = `<div class="login"><h1>${esc(title)}</h1><div class="card"><p>${text}</p>
    ${withSignOut ? '<button id="out" class="secondary">Atsijungti</button>' : ''}</div></div>`;
  document.getElementById('out')?.addEventListener('click', signOut);
}

/** Slaptažodžio keitimas pagal nuorodą iš el. laiško (ir vairuotojams). */
function renderRecovery() {
  $nav.hidden = true;
  $app.innerHTML = `
    <div class="login"><h1>Naujas slaptažodis</h1><div class="card">
      <label>Naujas slaptažodis (bent 6 simboliai)<input id="p1" type="password" autocomplete="new-password"></label>
      <label>Pakartok<input id="p2" type="password" autocomplete="new-password"></label>
      <button id="save">Išsaugoti</button>
    </div></div>`;
  document.getElementById('save').onclick = async () => {
    const p1 = document.getElementById('p1').value;
    const p2 = document.getElementById('p2').value;
    if (p1.length < 6) return toast('Slaptažodis per trumpas.');
    if (p1 !== p2) return toast('Slaptažodžiai nesutampa.');
    const { error } = await sb.auth.updateUser({ password: p1 });
    if (error) return toast(error.message);
    await sb.auth.signOut();
    renderMessage('Slaptažodis pakeistas', 'Dabar prisijunk CAR Drive programoje telefone (arba čia, jei esi administratorius) nauju slaptažodžiu.', false);
  };
}

async function signOut() {
  await sb.auth.signOut();
  state.me = null;
  state.cars = null;
  state.profiles = null;
  renderLogin();
}

sb.auth.onAuthStateChange((event) => {
  if (event === 'PASSWORD_RECOVERY') renderRecovery();
});

async function boot() {
  const hp = hashParams(initialHash);
  const { data: { session } } = await sb.auth.getSession();

  if (hp.type === 'recovery' && session) return renderRecovery();
  if ((hp.type === 'signup' || hp.type === 'email') && session) {
    // Vairuotojas patvirtino el. paštą – web sesija nereikalinga
    await sb.auth.signOut();
    return renderMessage('El. paštas patvirtintas',
      'Grįžk į CAR Drive programą telefone ir spausk <b>„Patvirtinau“</b> (arba prisijunk el. paštu ir slaptažodžiu).', false);
  }
  if (!session) return renderLogin(hp.error_description ? decodeURIComponent(hp.error_description.replace(/\+/g, ' ')) : null);

  const { data, error } = await sb.rpc('claim_profile');
  if (error) return renderMessage('Klaida', esc(error.message));
  const me = data?.[0];
  const email = session.user?.email || '';
  if (!me) return renderMessage('Nėra prieigos', `${esc(email)} nėra vairuotojų sąraše arba el. paštas nepatvirtintas.`);
  if (!me.active) return renderMessage('Paskyra išjungta', `${esc(email)} paskyrą administratorius išjungė.`);
  if (me.role !== 'admin') {
    return renderMessage('Tik administratoriams', 'Web sąsaja skirta administratoriams. Keliones pradėk ir peržiūrėk CAR Drive programoje telefone.');
  }
  state.me = me;
  $nav.hidden = false;
  $user.innerHTML = `<span>${esc(me.name)}</span><button class="secondary" id="logout">Atsijungti</button>`;
  document.getElementById('logout').onclick = signOut;
  if (!window.location.hash.startsWith('#/')) history.replaceState(null, '', '#/now');
  route();
}

// ---------------------------------------------------------------------
// Maršrutizavimas
// ---------------------------------------------------------------------

const routes = {
  now: renderNow,
  trips: renderTrips,
  trip: renderTrip,
  fine: renderFine,
  drivers: renderDrivers,
  cars: renderCars,
  export: renderExport,
  settings: renderSettings,
};

async function route() {
  if (!state.me) return;
  cleanupPage();
  const [name, arg] = window.location.hash.replace(/^#\//, '').split('/');
  const fn = routes[name] || renderNow;
  $nav.querySelectorAll('a').forEach((a) => a.classList.toggle('active', a.getAttribute('href') === `#/${name === 'trip' ? 'trips' : name}`));
  $app.innerHTML = '<p class="muted">Įkeliama…</p>';
  // Kelionės peržiūra – per visą ekrano plotį (didelis žemėlapis)
  $app.classList.toggle('wide', name === 'trip');
  try {
    await fn(arg ? decodeURIComponent(arg) : undefined);
  } catch (e) {
    $app.innerHTML = `<div class="card error">Klaida: ${esc(e.message)}</div>`;
  }
}
window.addEventListener('hashchange', route);

// ---------------------------------------------------------------------
// 1. Dabar važiuoja
// ---------------------------------------------------------------------

async function renderNow() {
  $app.innerHTML = `<h1>Dabar važiuoja</h1>
    <div class="grid2">
      <div class="card"><div id="nowList" class="scroll"></div><p class="muted small">Atnaujinama kas 30 s.</p></div>
      <div class="card"><div id="nowMap" class="map"></div></div>
    </div>`;
  const map = newMap(document.getElementById('nowMap'));
  const layer = L.layerGroup().addTo(map);
  let fitted = false;

  async function refresh() {
    const [status, cars] = await Promise.all([sb.rpc('car_status').then(check), loadCars(true)]);
    const byCar = Object.fromEntries(status.map((s) => [s.car_id, s]));
    const active = cars.filter((c) => !c.archived);
    document.getElementById('nowList').innerHTML = `<table>
      <tr><th>Automobilis</th><th>Būsena</th><th>Vairuotojas</th><th>Nuo</th><th>Paskutinė vieta</th></tr>
      ${active.map((c) => {
        const s = byCar[c.id];
        return `<tr class="${s ? 'click' : ''}" data-trip="${s ? esc(s.trip_id) : ''}">
          <td><b>${esc(c.plate)}</b><br><span class="muted small">${esc(c.model)}</span></td>
          <td>${s ? '<span class="chip warn">Užimtas</span>' : '<span class="chip ok">Laisvas</span>'}</td>
          <td>${s ? esc(s.driver_name || '') : ''}</td>
          <td>${s ? fmtDT(s.since) : ''}</td>
          <td>${s?.last_time ? fmtDT(s.last_time) : ''}</td></tr>`;
      }).join('')}</table>`;
    document.querySelectorAll('#nowList tr[data-trip]').forEach((tr) => {
      if (tr.dataset.trip) tr.onclick = () => { window.location.hash = `#/trip/${tr.dataset.trip}`; };
    });
    layer.clearLayers();
    const pts = [];
    for (const s of status) {
      if (s.last_lat == null) continue;
      const car = cars.find((c) => c.id === s.car_id);
      L.marker([s.last_lat, s.last_lon]).addTo(layer)
        .bindPopup(`<b>${esc(car?.plate || '')}</b><br>${esc(s.driver_name || '')}<br>${fmtDT(s.last_time)}`);
      pts.push([s.last_lat, s.last_lon]);
    }
    if (pts.length && !fitted) {
      map.fitBounds(pts, { maxZoom: 14, padding: [30, 30] });
      fitted = true;
    }
  }
  await refresh();
  state.timers.push(setInterval(() => refresh().catch(() => {}), 30000));
}

// ---------------------------------------------------------------------
// 2. Kelionės
// ---------------------------------------------------------------------

function filtersHtml(cars, profiles, f) {
  return `<div class="row">
    <label>Nuo<input type="date" id="from" value="${f.from}"></label>
    <label>Iki<input type="date" id="to" value="${f.to}"></label>
    <label>Automobilis<select id="car"><option value="">Visi</option>
      ${cars.map((c) => `<option value="${c.id}" ${f.car === c.id ? 'selected' : ''}>${esc(c.plate)} · ${esc(c.model)}</option>`).join('')}</select></label>
    <label>Vairuotojas<select id="driver"><option value="">Visi</option>
      ${profiles.map((p) => `<option value="${p.id}" ${f.driver === p.id ? 'selected' : ''}>${esc(p.name || p.email)}</option>`).join('')}</select></label>
    <button id="apply">Rodyti</button>
  </div>`;
}

const tripFilter = { from: todayStr(-30), to: todayStr(0), car: '', driver: '' };

async function queryTrips(f, columns = '*') {
  let q = sb.from('trips').select(columns)
    .gte('start_time', zonedEpoch(f.from))
    .lt('start_time', zonedEpoch(f.to) + 864e5)
    .order('start_time', { ascending: false })
    .limit(5000);
  if (f.car) q = q.eq('car_id', f.car);
  if (f.driver) q = q.eq('driver_id', f.driver);
  return check(await q);
}

function readFilters(f) {
  f.from = document.getElementById('from').value || f.from;
  f.to = document.getElementById('to').value || f.to;
  f.car = document.getElementById('car').value;
  f.driver = document.getElementById('driver').value;
}

async function renderTrips() {
  const [cars, profiles] = await Promise.all([loadCars(), loadProfiles()]);
  $app.innerHTML = `<h1>Kelionės</h1><div class="card">${filtersHtml(cars, profiles, tripFilter)}</div><div id="res"></div>`;
  document.getElementById('apply').onclick = () => { readFilters(tripFilter); show(); };

  async function show() {
    const res = document.getElementById('res');
    res.innerHTML = '<p class="muted">Įkeliama…</p>';
    const trips = await queryTrips(tripFilter, 'id,driver_name,plate,model,start_time,end_time,start_address,end_address,distance_km,status');
    const km = trips.reduce((s, t) => s + (Number(t.distance_km) || 0), 0);
    const dur = trips.reduce((s, t) => s + (t.end_time ? t.end_time - t.start_time : 0), 0);
    res.innerHTML = `<div class="card"><div class="stats">
        <div class="stat"><span class="muted small">Kelionės</span><b>${trips.length}</b></div>
        <div class="stat"><span class="muted small">Atstumas</span><b>${fmtKm(km)}</b></div>
        <div class="stat"><span class="muted small">Vairavimo laikas</span><b>${fmtDur(dur)}</b></div>
      </div></div>
      <div class="card scroll"><table>
        <tr><th>Pradžia</th><th>Pabaiga</th><th>Vairuotojas</th><th>Automobilis</th><th>Maršrutas</th><th>Atstumas</th><th>Būsena</th></tr>
        ${trips.map((t) => `<tr class="click" data-id="${t.id}">
          <td>${fmtDT(t.start_time)}</td><td>${fmtDT(t.end_time)}</td>
          <td>${esc(t.driver_name)}</td><td><b>${esc(t.plate)}</b> <span class="muted small">${esc(t.model)}</span></td>
          <td class="small">${esc(t.start_address || '')}<br>→ ${esc(t.end_address || '')}</td>
          <td>${fmtKm(t.distance_km)}</td><td>${statusChip(t.status)}</td></tr>`).join('')}
      </table>${trips.length ? '' : '<p class="muted">Kelionių nerasta.</p>'}</div>`;
    res.querySelectorAll('tr[data-id]').forEach((tr) => { tr.onclick = () => { window.location.hash = `#/trip/${tr.dataset.id}`; }; });
  }
  await show();
}

// ---------------------------------------------------------------------
// Kelionės peržiūra
// ---------------------------------------------------------------------

async function renderTrip(id) {
  const trip = check(await sb.from('trips').select('*').eq('id', id).maybeSingle());
  if (!trip) throw new Error('Kelionė nerasta.');
  const [pts, notes] = await Promise.all([
    loadPoints(id, trip.end_time),
    sb.from('notes').select('*').eq('trip_id', id).order('time').then(check),
  ]);
  const max = pts.reduce((m, p) => (p.spd > m.spd ? p : m), { spd: 0 });
  const moving = pts.filter((p) => !p.st && p.spd >= 3);
  const avg = moving.length ? moving.reduce((s, p) => s + p.spd, 0) / moving.length : 0;

  $app.innerHTML = `<p class="no-print"><a href="#/trips">← Kelionės</a></p>
    <h1>${esc(trip.plate)} · ${esc(trip.driver_name)}</h1>
    <div class="tripgrid">
      <div class="card"><div id="tripMap" class="map big"></div>${legendHtml()}
        <p class="muted small">Paspausk ant maršruto – matysi laiką ir greitį.</p></div>
      <div class="tripside">
        <div class="card"><table>
          <tr><th>Vairuotojas</th><td>${esc(trip.driver_name)}</td></tr>
          <tr><th>Automobilis</th><td>${esc(trip.plate)} · ${esc(trip.model)}</td></tr>
          <tr><th>Pradžia</th><td>${fmtDT(trip.start_time)}<br><span class="small muted">${esc(trip.start_address || '')}</span></td></tr>
          <tr><th>Pabaiga</th><td>${fmtDT(trip.end_time)}<br><span class="small muted">${esc(trip.end_address || '')}</span></td></tr>
          <tr><th>Trukmė</th><td>${trip.end_time ? fmtDur(trip.end_time - trip.start_time) : '—'}</td></tr>
          <tr><th>Atstumas</th><td>${fmtKm(trip.distance_km)}</td></tr>
          <tr><th>Greitis</th><td>didžiausias ${Math.round(max.spd)} km/h${max.t ? ` (${fmtDT(max.t)})` : ''}, vidutinis važiuojant ${Math.round(avg)} km/h</td></tr>
          <tr><th>Būsena</th><td>${statusChip(trip.status)}</td></tr>
          <tr><th>GPS taškai</th><td>${pts.length}</td></tr>
          <tr><th>Kontrolinė suma</th><td class="small" style="word-break:break-all">${esc(trip.hash || '—')}</td></tr>
        </table></div>
        <div class="card"><h2 style="margin-top:0">Pastabos</h2><div id="notes">${notes.length ? '' : '<p class="muted">Pastabų nėra.</p>'}</div></div>
      </div>
    </div>`;

  const map = newMap(document.getElementById('tripMap'));
  const bounds = drawRoute(map, pts);
  if (bounds) map.fitBounds(bounds, { padding: [20, 20] });
  if (pts.length) {
    L.circleMarker([pts[0].lat, pts[0].lon], { radius: 7, color: '#2e9e5b', fillOpacity: 1 }).addTo(map).bindPopup(`Pradžia ${fmtDT(pts[0].t)}`);
    const last = pts[pts.length - 1];
    L.circleMarker([last.lat, last.lon], { radius: 7, color: '#c93a2f', fillOpacity: 1 }).addTo(map).bindPopup(`Pabaiga ${fmtDT(trip.end_time || last.t)}`);
  }
  map.on('click', (e) => {
    let best = null, bd = Infinity;
    for (const p of pts) {
      const d = map.distance(e.latlng, [p.lat, p.lon]);
      if (d < bd) { bd = d; best = p; }
    }
    if (best && bd < 300) {
      L.popup().setLatLng([best.lat, best.lon])
        .setContent(`<b>${fmtDT(best.t)}</b><br>${Math.round(best.spd)} km/h${best.st ? ' (stovi)' : ''}`).openOn(map);
    }
  });

  const $notes = document.getElementById('notes');
  for (const n of notes) {
    const url = await signedUrl(n.photo_path);
    const div = document.createElement('div');
    div.style.marginBottom = '12px';
    div.innerHTML = `<div class="small muted">${fmtDT(n.time)} · ${esc(n.author_name)}${n.added_after_trip ? ' · pridėta po kelionės' : ''}</div>
      <div>${esc(n.text)}</div>${url ? `<a href="${url}" target="_blank"><img class="note-photo" src="${url}" alt=""></a>` : ''}`;
    $notes.appendChild(div);
  }
}

// ---------------------------------------------------------------------
// 3. Paieška pagal baudą
// ---------------------------------------------------------------------

async function renderFine() {
  const cars = await loadCars();
  $app.innerHTML = `<h1 class="no-print">Paieška pagal baudą</h1>
    <div class="card no-print"><div class="row">
      <label>Valstybinis numeris<input id="plate" list="plates" placeholder="ABC123"></label>
      <datalist id="plates">${cars.map((c) => `<option value="${esc(c.plate)}">`).join('')}</datalist>
      <label>Data<input type="date" id="date" value="${todayStr(0)}"></label>
      <label>Laikas<input type="time" id="time" step="1" value="12:00:00"></label>
      <button id="find">Ieškoti</button>
    </div><p class="muted small">Laikas – Lietuvos laiku (${esc(TIME_ZONE)}).</p></div>
    <div id="res"></div>`;
  document.getElementById('find').onclick = find;

  async function find() {
    const res = document.getElementById('res');
    const plate = normPlate(document.getElementById('plate').value);
    const date = document.getElementById('date').value;
    const time = document.getElementById('time').value || '00:00:00';
    const car = cars.find((c) => normPlate(c.plate) === plate);
    if (!car) { res.innerHTML = `<div class="card error">Automobilis ${esc(plate)} nerastas.</div>`; return; }
    const t = zonedEpoch(date, time);
    res.innerHTML = '<p class="muted">Ieškoma…</p>';
    const before = check(await sb.from('trips').select('*').eq('car_id', car.id).lte('start_time', t).order('start_time', { ascending: false }).limit(3));
    const trip = before.find((x) => (x.end_time ?? Infinity) >= t);
    if (!trip) {
      const prev = before[0];
      const next = check(await sb.from('trips').select('*').eq('car_id', car.id).gt('start_time', t).order('start_time').limit(1))[0];
      res.innerHTML = `<div class="card"><h2 style="margin-top:0">${esc(car.plate)} · ${fmtDT(t)}</h2>
        <p class="error">Pagal įrašus tuo metu šiuo automobiliu niekas nevažiavo.</p>
        <p>Ankstesnė kelionė: ${prev ? `<a href="#/trip/${prev.id}">${esc(prev.driver_name)}, ${fmtDT(prev.start_time)} – ${fmtDT(prev.end_time)}</a>` : '—'}</p>
        <p>Kita kelionė: ${next ? `<a href="#/trip/${next.id}">${esc(next.driver_name)}, ${fmtDT(next.start_time)} – ${fmtDT(next.end_time)}</a>` : '—'}</p></div>`;
      return;
    }
    const pts = await loadPoints(trip.id, trip.end_time);
    const p = nearest(pts, t);
    const win = pts.filter((x) => Math.abs(x.t - t) <= 30000);
    res.innerHTML = `<div class="card">
        <div class="print-only"><h1>CAR Drive – automobilio vairuotojo nustatymas</h1>
          <p class="small">Parengta ${fmtDT(Date.now())}, ${esc(state.me.name)}</p></div>
        <h2 style="margin-top:0">${esc(car.plate)} · ${esc(car.model)} · ${fmtDT(t)}</h2>
        <table>
          <tr><th>Vairuotojas</th><td><b>${esc(trip.driver_name)}</b></td></tr>
          <tr><th>Kelionė</th><td>${fmtDT(trip.start_time)} – ${fmtDT(trip.end_time)} ${statusChip(trip.status)}<br>
            <span class="small muted">${esc(trip.start_address || '')} → ${esc(trip.end_address || '')}</span></td></tr>
          <tr><th>Artimiausias GPS taškas</th><td>${p ? `${fmtDT(p.t)} (${Math.round(Math.abs(p.t - t) / 1000)} s nuo baudos laiko)<br>
            ${p.lat.toFixed(6)}, ${p.lon.toFixed(6)} · <b>${Math.round(p.spd)} km/h</b>` : 'GPS taškų nėra'}</td></tr>
          <tr><th>Kelionės ID</th><td class="small">${esc(trip.id)}</td></tr>
          <tr><th>Kontrolinė suma</th><td class="small" style="word-break:break-all">${esc(trip.hash || '—')}</td></tr>
        </table>
        <p class="no-print"><button id="print">Spausdinti / PDF</button> <a class="btn secondary" href="#/trip/${trip.id}">Visa kelionė</a></p>
      </div>
      <div class="card"><div id="fineMap" class="map"></div>${legendHtml()}</div>
      <div class="card"><h2 style="margin-top:0">Greitis ±30 s</h2>
        ${win.length ? `<table><tr><th>Laikas</th><th>Greitis</th><th>Koordinatės</th><th>Tikslumas</th></tr>
          ${win.map((x) => `<tr${x === p ? ' style="font-weight:700"' : ''}><td>${fmtDT(x.t)}</td><td>${Math.round(x.spd)} km/h</td>
            <td>${x.lat.toFixed(6)}, ${x.lon.toFixed(6)}</td><td>±${x.acc} m</td></tr>`).join('')}</table>`
          : '<p class="muted">Per ±30 s GPS taškų nėra (automobilis galėjo stovėti arba nebuvo signalo).</p>'}
      </div>`;
    document.getElementById('print').onclick = () => window.print();
    const map = newMap(document.getElementById('fineMap'));
    const near = pts.filter((x) => Math.abs(x.t - t) <= 10 * 60000);
    drawRoute(map, pts, { color: '#9aa7b6', weight: 4, opacity: 0.6 });
    const b = drawRoute(map, near);
    if (p) {
      L.circleMarker([p.lat, p.lon], { radius: 9, color: '#1f6feb', fillOpacity: 1 }).addTo(map)
        .bindPopup(`${fmtDT(p.t)}<br>${Math.round(p.spd)} km/h`).openPopup();
      map.setView([p.lat, p.lon], 16);
    } else if (b) map.fitBounds(b);
  }
}

// ---------------------------------------------------------------------
// 4. Vairuotojai
// ---------------------------------------------------------------------

function carsLabel(cars, allCars, ids) {
  if (allCars) return 'Visi automobiliai';
  const list = cars.filter((c) => (ids || []).includes(c.id)).map((c) => c.plate);
  return list.length ? list.join(', ') : 'Automobiliai nepriskirti';
}

async function renderDrivers() {
  const [cars, profiles, invites] = await Promise.all([
    loadCars(), loadProfiles(true), sb.from('invites').select('*').order('name').then(check),
  ]);
  const role = (r) => (r === 'admin' ? 'Administratorius' : 'Vairuotojas');
  $app.innerHTML = `<h1>Vairuotojai</h1>
    <p><button id="invite">+ Pakviesti vairuotoją</button></p>
    <div class="card scroll"><table>
      <tr><th>Vardas</th><th>El. paštas</th><th>Rolė</th><th>Automobiliai</th><th>Būsena</th></tr>
      ${profiles.map((p) => `<tr class="click" data-id="${p.id}"><td><b>${esc(p.name)}</b></td><td>${esc(p.email)}</td>
        <td>${role(p.role)}</td><td class="small">${esc(carsLabel(cars, p.all_cars || p.role === 'admin', p.car_ids))}</td>
        <td>${p.active ? '<span class="chip ok">Aktyvus</span>' : '<span class="chip bad">Išjungtas</span>'}</td></tr>`).join('')}
    </table></div>
    <h2>Pakviesti (dar neprisijungė)</h2>
    <div class="card scroll">${invites.length ? `<table>
      <tr><th>Vardas</th><th>El. paštas</th><th>Rolė</th><th>Automobiliai</th><th></th></tr>
      ${invites.map((i) => `<tr><td>${esc(i.name)}</td><td>${esc(i.email)}</td><td>${role(i.role)}</td>
        <td class="small">${esc(carsLabel(cars, i.all_cars || i.role === 'admin', i.car_ids))}</td>
        <td><button class="secondary" data-edit="${esc(i.email)}">Keisti</button> <button class="danger" data-del="${esc(i.email)}">Atšaukti</button></td></tr>`).join('')}
    </table>` : '<p class="muted">Laukiančių kvietimų nėra.</p>'}</div>
    <p class="muted small">Pakviestas vairuotojas turi prisijungti programoje būtent šiuo el. paštu (Google arba el. paštu ir slaptažodžiu).</p>`;

  document.getElementById('invite').onclick = () => driverDialog(cars, { invite: true, email: '', name: '', role: 'driver', active: true, all_cars: false, car_ids: [] });
  $app.querySelectorAll('tr[data-id]').forEach((tr) => {
    tr.onclick = () => driverDialog(cars, { invite: false, ...profiles.find((p) => p.id === tr.dataset.id) });
  });
  $app.querySelectorAll('[data-edit]').forEach((b) => {
    b.onclick = () => driverDialog(cars, { invite: true, existing: true, active: true, ...invites.find((i) => i.email === b.dataset.edit) });
  });
  $app.querySelectorAll('[data-del]').forEach((b) => {
    b.onclick = async () => {
      if (!confirm(`Atšaukti kvietimą ${b.dataset.del}?`)) return;
      check(await sb.from('invites').delete().eq('email', b.dataset.del));
      route();
    };
  });
}

async function driverDialog(cars, d) {
  const self = !d.invite && d.id === state.me.id;
  const body = `
    <label>Vardas (rodomas kelionėse)<input id="d-name" value="${esc(d.name)}"></label>
    ${d.invite && !d.existing ? '<label>El. paštas<input id="d-email" type="email"></label>' : `<div class="muted">${esc(d.email)}</div>`}
    <label>Rolė<select id="d-role" ${self ? 'disabled' : ''}>
      <option value="driver" ${d.role === 'driver' ? 'selected' : ''}>Vairuotojas</option>
      <option value="admin" ${d.role === 'admin' ? 'selected' : ''}>Administratorius</option></select></label>
    ${!d.invite && !self ? `<label class="check"><input type="checkbox" id="d-active" ${d.active ? 'checked' : ''}> Paskyra aktyvi</label>` : ''}
    <div id="d-carsbox">
      <label class="check"><input type="checkbox" id="d-all" ${d.all_cars ? 'checked' : ''}> Visi automobiliai</label>
      <div id="d-cars" style="margin-left:6px">${cars.filter((c) => !c.archived).map((c) => `
        <label class="check"><input type="checkbox" value="${c.id}" ${(d.car_ids || []).includes(c.id) ? 'checked' : ''}> ${esc(c.plate)} · ${esc(c.model)}</label>`).join('')}</div>
    </div>`;
  const read = (dlg) => {
    const roleV = dlg.querySelector('#d-role').value;
    const admin = roleV === 'admin';
    const all = admin || dlg.querySelector('#d-all').checked;
    return {
      name: dlg.querySelector('#d-name').value.trim(),
      role: roleV,
      all_cars: all,
      car_ids: all ? [] : [...dlg.querySelectorAll('#d-cars input:checked')].map((i) => i.value),
      active: dlg.querySelector('#d-active') ? dlg.querySelector('#d-active').checked : true,
    };
  };
  await dialog(d.invite ? (d.existing ? 'Kvietimas' : 'Pakviesti vairuotoją') : 'Vairuotojas', body, [
    { label: 'Atšaukti', cls: 'secondary' },
    {
      label: d.invite ? 'Išsaugoti kvietimą' : 'Išsaugoti',
      action: async (dlg) => {
        const v = read(dlg);
        if (!v.name) { toast('Įvesk vardą.'); return false; }
        if (d.invite) {
          const email = (d.existing ? d.email : dlg.querySelector('#d-email').value).trim().toLowerCase();
          if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { toast('Neteisingas el. paštas.'); return false; }
          check(await sb.from('invites').upsert({ email, name: v.name, role: v.role, all_cars: v.all_cars, car_ids: v.car_ids, invited_by: state.me.id }));
        } else {
          check(await sb.from('profiles').update(
            self ? { name: v.name, all_cars: true, car_ids: [] } : v,
          ).eq('id', d.id));
        }
        toast('Išsaugota.');
        state.profiles = null;
        route();
        return true;
      },
    },
  ], (dlg) => {
    const sync = () => {
      const admin = dlg.querySelector('#d-role').value === 'admin';
      dlg.querySelector('#d-carsbox').style.display = admin ? 'none' : '';
      dlg.querySelector('#d-cars').style.display = dlg.querySelector('#d-all').checked ? 'none' : '';
    };
    dlg.querySelector('#d-role').onchange = sync;
    dlg.querySelector('#d-all').onchange = sync;
    sync();
  });
}

// ---------------------------------------------------------------------
// 5. Automobiliai
// ---------------------------------------------------------------------

function docStatus(validUntilDay) {
  const today = Math.floor(zonedEpoch(todayStr(0)) / 864e5 + 0.5);
  const left = validUntilDay - today;
  const date = fmtDate(validUntilDay * 864e5);
  if (left < 0) return `<span class="chip bad">baigėsi ${date}</span>`;
  if (left <= 30) return `<span class="chip warn">iki ${date} (${left} d.)</span>`;
  return `<span class="chip ok">iki ${date}</span>`;
}

async function renderCars() {
  const cars = await loadCars(true);
  $app.innerHTML = `<h1>Automobiliai</h1>
    <p><button id="add">+ Pridėti automobilį</button></p>
    <div class="card scroll"><table>
      <tr><th></th><th>Numeris</th><th>Modelis</th><th>Spalva</th><th>Bluetooth</th><th>Dokumentai</th><th>Būsena</th></tr>
      ${cars.map((c) => `<tr class="click" data-id="${c.id}">
        <td><img class="thumb" data-photo="${esc(c.photo_path || '')}" alt=""></td>
        <td><b>${esc(c.plate)}</b></td><td>${esc(c.model)}</td><td>${esc(c.color)}</td>
        <td class="small" title="Pasirenkama telefone: automobilio redagavimas">${c.bt_name ? esc(c.bt_name) : '—'}</td>
        <td class="small">${(c.documents || []).map((d) => `${esc(d.name)}: ${docStatus(d.validUntil)}`).join('<br>') || '—'}</td>
        <td>${c.archived ? '<span class="chip">Archyvuotas</span>' : '<span class="chip ok">Naudojamas</span>'}</td></tr>`).join('')}
    </table></div>`;
  document.getElementById('add').onclick = () => carDialog({ id: null, plate: '', model: '', color: '', note: '', archived: false, documents: [] });
  $app.querySelectorAll('tr[data-id]').forEach((tr) => { tr.onclick = () => carDialog(cars.find((c) => c.id === tr.dataset.id)); });
  for (const img of $app.querySelectorAll('img[data-photo]')) {
    const url = await signedUrl(img.dataset.photo);
    if (url) img.src = url; else img.style.visibility = 'hidden';
  }
}

/** Nuotrauka sumažinama naršyklėje (iki 1600 px, JPEG). */
function resizeImage(file, maxSide = 1600) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const k = Math.min(1, maxSide / Math.max(img.width, img.height));
      const c = document.createElement('canvas');
      c.width = Math.round(img.width * k);
      c.height = Math.round(img.height * k);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      c.toBlob((b) => (b ? resolve(b) : reject(new Error('Nepavyko apdoroti nuotraukos'))), 'image/jpeg', 0.85);
      URL.revokeObjectURL(img.src);
    };
    img.onerror = () => reject(new Error('Netinkamas paveikslėlis'));
    img.src = URL.createObjectURL(file);
  });
}

async function carDialog(car) {
  const isNew = !car.id;
  const docs = (car.documents || []).map((d) => ({ ...d }));
  const docRow = (d, i) => `<div class="row" data-doc="${i}">
      <label style="flex:1">Dokumentas<input class="doc-name" value="${esc(d.name)}"></label>
      <label>Galioja iki<input type="date" class="doc-date" value="${d.validUntil != null ? new Date(d.validUntil * 864e5).toISOString().slice(0, 10) : ''}"></label>
      <button class="secondary doc-del" type="button">✕</button></div>`;
  const body = `
    <label>Valstybinis numeris<input id="c-plate" value="${esc(car.plate)}"></label>
    <label>Markė ir modelis<input id="c-model" value="${esc(car.model)}"></label>
    <label>Spalva<input id="c-color" value="${esc(car.color)}"></label>
    <label>Pastaba<input id="c-note" value="${esc(car.note)}"></label>
    <label>Nuotrauka<input id="c-photo" type="file" accept="image/*"></label>
    <label class="check"><input type="checkbox" id="c-archived" ${car.archived ? 'checked' : ''}> Archyvuotas (nerodomas vairuotojams)</label>
    <h2>Dokumentai</h2>
    <div id="c-docs">${docs.map(docRow).join('')}</div>
    <button class="secondary" id="c-adddoc" type="button">+ Dokumentas (draudimas, TA…)</button>`;
  const readDocs = (dlg) => [...dlg.querySelectorAll('[data-doc]')].map((row) => {
    const name = row.querySelector('.doc-name').value.trim();
    const date = row.querySelector('.doc-date').value;
    const old = docs[+row.dataset.doc];
    return name && date ? { id: old?.id || crypto.randomUUID(), name, validUntil: Math.round(Date.parse(`${date}T00:00:00Z`) / 864e5) } : null;
  }).filter(Boolean);

  const buttons = [{ label: 'Atšaukti', cls: 'secondary' }];
  if (!isNew) {
    buttons.unshift({
      label: 'Ištrinti', cls: 'danger',
      action: async () => {
        if (!confirm(`Ištrinti ${car.plate}?`)) return false;
        const { error } = await sb.from('cars').delete().eq('id', car.id);
        if (error) {
          toast(error.code === '23503' ? 'Šiuo automobiliu jau važiuota – jį galima tik archyvuoti.' : error.message, 5000);
          return false;
        }
        state.cars = null;
        route();
        return true;
      },
    });
  }
  buttons.push({
    label: 'Išsaugoti',
    action: async (dlg) => {
      const plate = normPlate(dlg.querySelector('#c-plate').value);
      const model = dlg.querySelector('#c-model').value.trim();
      if (!plate || !model) { toast('Numeris ir modelis privalomi.'); return false; }
      const id = car.id || crypto.randomUUID();
      let photo_path = car.photo_path || null;
      const file = dlg.querySelector('#c-photo').files[0];
      if (file) {
        const blob = await resizeImage(file);
        const path = `cars/${id}/${crypto.randomUUID()}.jpg`;
        check(await sb.storage.from('photos').upload(path, blob, { contentType: 'image/jpeg' }));
        photo_path = path;
      }
      const row = {
        id, plate, model,
        color: dlg.querySelector('#c-color').value.trim(),
        note: dlg.querySelector('#c-note').value.trim(),
        archived: dlg.querySelector('#c-archived').checked,
        photo_path,
        documents: readDocs(dlg),
      };
      const { error } = await sb.from('cars').upsert(row);
      if (error) {
        toast(error.code === '23505' ? 'Toks numeris jau yra.' : error.message);
        return false;
      }
      toast('Išsaugota. Telefonai gaus pakeitimus per kelias minutes.');
      state.cars = null;
      route();
      return true;
    },
  });
  await dialog(isNew ? 'Naujas automobilis' : car.plate, body, buttons, (dlg) => {
    const wire = () => dlg.querySelectorAll('.doc-del').forEach((b) => { b.onclick = () => b.closest('[data-doc]').remove(); });
    dlg.querySelector('#c-adddoc').onclick = () => {
      docs.push({ name: '', validUntil: null });
      dlg.querySelector('#c-docs').insertAdjacentHTML('beforeend', docRow(docs[docs.length - 1], docs.length - 1));
      wire();
    };
    wire();
  });
}

// ---------------------------------------------------------------------
// 6. Eksportas (CSV)
// ---------------------------------------------------------------------

const exportFilter = { from: todayStr(-30), to: todayStr(0), car: '', driver: '' };

async function renderExport() {
  const [cars, profiles] = await Promise.all([loadCars(), loadProfiles()]);
  $app.innerHTML = `<h1>Eksportas</h1>
    <div class="card">${filtersHtml(cars, profiles, exportFilter).replace('>Rodyti<', '>Atsisiųsti CSV<')}
    <p class="muted small">CSV failas atsidaro Excel programoje (skyriklis – kabliataškis, laikai – Lietuvos laiku).</p></div>`;
  document.getElementById('apply').onclick = async () => {
    readFilters(exportFilter);
    const trips = (await queryTrips(exportFilter)).reverse();
    const head = ['Pradžia', 'Pabaiga', 'Vairuotojas', 'Numeris', 'Modelis', 'Pradžios adresas', 'Pabaigos adresas', 'Atstumas, km', 'Būsena', 'Kelionės ID', 'Kontrolinė suma'];
    const cell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const lines = [head.map(cell).join(';')].concat(trips.map((t) => [
      fmtDT(t.start_time), t.end_time ? fmtDT(t.end_time) : '', t.driver_name, t.plate, t.model,
      t.start_address, t.end_address, (Number(t.distance_km) || 0).toFixed(2).replace('.', ','),
      (STATUS[t.status] || [t.status])[0], t.id, t.hash,
    ].map(cell).join(';')));
    const blob = new Blob(['﻿' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `CAR_Drive_${exportFilter.from}_${exportFilter.to}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
    toast(`Eksportuota kelionių: ${trips.length}`);
  };
}

// ---------------------------------------------------------------------
// 7. Nustatymai
// ---------------------------------------------------------------------

async function renderSettings() {
  const s = check(await sb.from('settings').select('*').eq('id', 1).maybeSingle()) || { share_trips: false, retention_years: 3 };
  const { data: size } = await sb.rpc('db_size');
  const mb = size ? size / 1024 / 1024 : null;
  $app.innerHTML = `<h1>Nustatymai</h1>
    <div class="card">
      <label class="check"><input type="checkbox" id="share" ${s.share_trips ? 'checked' : ''}> Vairuotojai mato kitų keliones</label>
      <p class="muted small">Išjungta – kiekvienas vairuotojas mato tik savo keliones. Administratorius visada mato visas.</p>
      <label style="max-width:260px">Kelionės saugomos (metai)
        <select id="years">${[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((y) => `<option ${y === s.retention_years ? 'selected' : ''}>${y}</option>`).join('')}</select></label>
      <p class="muted small">Senesnės kelionės kas naktį ištrinamos automatiškai.</p>
    </div>
    <div class="card">
      <h2 style="margin-top:0">Duomenų bazė</h2>
      ${mb != null ? `<p>Užimta: <b>${mb.toFixed(0)} MB</b> iš 500 MB (nemokamas planas)</p>
        <progress max="500" value="${mb.toFixed(0)}" style="width:100%"></progress>` : '<p class="muted">Nepavyko nustatyti.</p>'}
      <p class="muted small">Nemokamas Supabase projektas užmigdomas po maždaug savaitės be jokios veiklos – kasdien važinėjant to neatsitinka.</p>
    </div>`;
  document.getElementById('share').onchange = async (e) => {
    const { error } = await sb.from('settings').update({ share_trips: e.target.checked }).eq('id', 1);
    toast(error ? error.message : 'Išsaugota.');
  };
  document.getElementById('years').onchange = async (e) => {
    const { error } = await sb.from('settings').update({ retention_years: +e.target.value }).eq('id', 1);
    toast(error ? error.message : 'Išsaugota.');
  };
}

boot();
