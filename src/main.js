import '@fontsource/barlow-condensed/600.css';
import '@fontsource/barlow-condensed/700.css';
import { World, VEHICLES, etaMinutes } from './world.js';
import { REAL_CARS, crewCar, crewMember } from './crew-cars.js';
import { SPOTS } from './spots.js';
import { createStore, deviceId, nightKey, crewCode, setCrew, newId } from './store.js';
import { TIME_ZONE } from './config.js';
import { setupPwa } from './pwa.js';
import { fetchWeather } from './fx.js';
import { openState } from './hours.js';
import { Sound } from './audio.js';

const BASE = import.meta.env.BASE_URL;
const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
};
const button = (cls, text, onclick) => Object.assign(el('button', cls, text), { type: 'button', onclick });

const COLORS = ['#e8e8e8', '#1b1b1d', '#8a8f96', '#c0392b', '#1f5fbf', '#1d7a4a', '#f2b632', '#6a3fb5', '#e67e22', '#7a1f2b'];
const RIDE_NAMES = { sedan: 'Sedan', suv: 'SUV', coupe: 'Coupe', pickup: 'Pickup', bike: 'Bike' };
const me = deviceId();
const crew = crewCode();
const store = createStore(crew.code);
const world = new World($('world'));
const sound = new Sound();
world.sound = sound;
if (new URLSearchParams(location.search).has("debug")) window.spot = { world, store, get night() { return night; } };

let night = { claims: {}, votes: {}, pings: {}, notes: {}, runs: {} };
let claims = {};
let prev = null; // last night state, to spot what changed (for alerts)
let current = null; // spot data being shown
let pastNights = [];
const cache = new Map();
let previewNight = false;
let replaying = false;
// ?at=14 shows the sky at 2 PM tonight's date (handy for previews); otherwise live
const AT = new URLSearchParams(location.search).get('at');
const liveTime = () => (AT !== null ? tonightAt(+AT) : new Date());
let pendingStall = null;
let geoWatch = null;

// ------------------------------------------------------------------ boot
init();
async function init() {
  renderTabs();
  renderChoices();
  const sky = () => {
    if (replaying) return;
    world.setTime(previewNight ? tonightAt(23) : liveTime());
    $('night-label').textContent = nightLabel();
  };
  setInterval(sky, 60e3);
  setInterval(() => { renderOverlays(); renderCrew(); }, 30e3); // countdowns, note expiry
  // coming back to the app (phone unlocked, tab switched): catch the sky up right away
  document.addEventListener('visibilitychange', () => !document.hidden && (sky(), loadWeather()));
  $('btn-sky').onclick = () => {
    previewNight = !previewNight;
    const b = $('btn-sky');
    b.setAttribute('aria-pressed', previewNight);
    b.setAttribute('aria-label', previewNight ? 'Back to the live sky' : 'Preview night');
    b.querySelector('span').textContent = previewNight ? 'Live sky' : 'Preview night';
    sky();
  };
  $('btn-overview').onclick = () => {
    setSheet('peek');
    world.overview();
  };
  $('btn-street').onclick = () => {
    const on = world.mode !== 'street';
    const mine = claims[me];
    const at = mine?.lot === current?.id ? current.stalls.find((s) => s.id === mine.stall)?.c : null;
    world.setStreetView(on, at && [at[0] + 3, at[1] + 3]);
    if (on) toast('Drag to look around · tap the ground to walk there', { ms: 3500 });
  };
  world.on('mode', (m) => $('btn-street').setAttribute('aria-pressed', m === 'street'));
  $('btn-menu').onclick = openMenu;
  $('night-label').textContent = nightLabel();
  setupSheet();
  setupPwa({ toast, installButton: $('btn-install'), iosHint: $('ios-hint') });
  // the first tap anywhere unlocks sound on phones
  addEventListener('pointerdown', () => sound.start(), { once: true });

  store.onStatus((s) => {
    const m = $('mode');
    m.textContent = { live: 'Live', local: 'Local mode', offline: 'Reconnecting…', denied: 'No access' }[s] || s;
    m.dataset.state = s;
    m.title = s === 'local' ? 'Claims stay in this browser. Add a Firebase URL (see README) to share with the crew.' : '';
  });

  await world.loadCars();
  world.on('stall', onStall);
  world.on('car', onCar);
  world.on('sign', onSign);
  world.on('note', onNote);
  world.on('longpress', (p) => dropNote(p));
  store.subscribe(onNight);

  const fromHash = SPOTS.find((s) => s.id === location.hash.slice(1));
  const mine = claims[me]?.lot;
  const remembered = localStorage.getItem('spot-last-lot');
  await showSpot(fromHash?.id || mine || remembered || SPOTS[0].id, null, true);
  sky();
  $('loading').hidden = true;
  // a fly-in from over the East River the first time per session
  if (!sessionStorage.getItem('spot-intro') && AT === null) {
    sessionStorage.setItem('spot-intro', '1');
    world.intro();
  }
  if (crew.joined) toast(`You joined crew ${crew.code}`, { ms: 3500 });
  if (!fromHash && !mine) $('welcome').hidden = false;
  window.addEventListener('hashchange', () => {
    const id = location.hash.slice(1);
    if (SPOTS.some((s) => s.id === id) && id !== current?.id) showSpot(id);
  });
  loadWeather();
  setInterval(loadWeather, 15 * 60e3);
  loadHistory().then(lastNightToast);
  resumeGeo();
}

async function loadWeather() {
  const wx = await fetchWeather();
  world.setWeather(wx);
  const chip = $('weather');
  if (wx.tempC == null && !wx.text) return (chip.hidden = true);
  chip.hidden = false;
  const f = wx.tempC == null ? '' : `${Math.round(wx.tempC * 9 / 5 + 32)}°F`;
  chip.textContent = [f, wx.text].filter(Boolean).join(' · ');
  chip.title = 'Right now at LaGuardia (National Weather Service)';
}

async function loadHistory() {
  try { pastNights = await store.history(30); } catch { pastNights = []; }
  renderCrew();
}

async function getSpot(id) {
  if (!cache.has(id)) cache.set(id, fetch(`${BASE}data/${id}.json`).then((r) => r.json()));
  return cache.get(id);
}

async function showSpot(id, focus, first) {
  $('loading').hidden = false;
  current = await getSpot(id);
  localStorage.setItem('spot-last-lot', id);
  history.replaceState(null, '', `${location.search}#${id}`);
  await world.loadSpot(current);
  world.setClaims(claims, me, { animate: false });
  renderOverlays();
  world.setTime(previewNight ? tonightAt(23) : liveTime());
  $('loading').hidden = true;
  const cars = Object.assign(el('a', null, '3D cars: Sketchfab artists (CC BY)'), { href: `${BASE}models/CREDITS.md`, target: '_blank', rel: 'noopener' });
  $('credit').replaceChildren(`${current.place} · ${current.address} · ${current.stalls.length} stalls · ${current.attribution} · `, cars);
  $('credit-in').replaceChildren(`${current.place}, ${current.address} · ${current.attribution} · `, cars.cloneNode(true));
  renderTabs();
  renderMe();
  if (focus) setTimeout(() => world.focusStall(focus), 1450);
}

// ------------------------------------------------------------------ live state
function onNight(n) {
  night = n;
  claims = n.claims;
  if (prev) announce(prev, n);
  prev = structuredClone(n);
  world.setClaims(claims, me);
  renderTabs();
  renderChoices();
  renderCrew();
  renderMe();
  renderOverlays();
  // old pings and expired notes / runs get tidied by whoever sees them
  const now = Date.now();
  for (const [id, p] of Object.entries(n.pings)) if (now - p.ts > 90e3) store.set(`pings/${id}`, null).catch(() => {});
  for (const [id, x] of Object.entries(n.notes)) if (now - x.ts > 3600e3) store.set(`notes/${id}`, null).catch(() => {});
  for (const [id, x] of Object.entries(n.runs)) if (now - x.ts > 2 * 3600e3) store.set(`runs/${id}`, null).catch(() => {});
}

const seenPings = new Set();
/** what changed since last time: alerts for the crew's comings and goings */
function announce(a, b) {
  const name = (c) => c?.name || 'Someone';
  for (const [who, c] of Object.entries(b.claims)) {
    if (who === me) continue;
    const was = a.claims[who];
    if (!was) alert(`${name(c)} is in for tonight`, `${spotName(c.lot)} · stall ${stallNo(c.stall)}${c.eta === 'here' ? ' · here now' : ` · around ${c.eta}`}`, c);
    else if (c.eta === 'here' && was.eta !== 'here') alert(`${name(c)} just pulled in`, `${spotName(c.lot)} · stall ${stallNo(c.stall)}`, c);
    else if (c.left && !was.left) alert(`${name(c)} is on the way`, c.eta && c.eta !== 'here' ? `Getting there around ${c.eta}` : spotName(c.lot), c);
  }
  for (const [id, p] of Object.entries(b.pings)) {
    if (a.pings[id] || seenPings.has(id) || Date.now() - p.ts > 60e3) continue;
    seenPings.add(id);
    const target = b.claims[p.to];
    if (target?.lot === current?.id) world.ping(p.to, p.kind);
    if (p.to === me) {
      buzz(p.kind === 'honk' ? [80, 60, 80] : [40, 40, 40, 40, 40]);
      sound.honk();
      alert(p.kind === 'honk' ? `${p.name || 'Someone'} honked at you` : `${p.name || 'Someone'} flashed your lights`, 'Come outside', null, true);
      store.set(`pings/${id}`, null).catch(() => {});
    }
  }
  for (const [id, r] of Object.entries(b.runs)) {
    if (!a.runs[id] && r.by !== me) alert(`${r.name || 'Someone'} is doing a ${r.place} run`, 'Tap the sign to add your order', null);
  }
  for (const [id, n] of Object.entries(b.notes)) {
    if (!a.notes[id] && n.by !== me) alert(`Note at ${spotName(n.lot)}`, `${n.text} · ${n.name || ''}`, null);
  }
}

/** an in-app toast, or a system notification when the app is in the background */
function alert(title, body, claim, always) {
  const on = localStorage.getItem('spot-alerts') === '1';
  if (document.hidden && on && 'Notification' in window && Notification.permission === 'granted') {
    navigator.serviceWorker?.getRegistration().then((reg) => {
      const opts = { body, icon: `${BASE}icons/icon-192.png`, badge: `${BASE}icons/icon-192.png`, tag: 'spot-' + title, data: { url: location.href } };
      reg ? reg.showNotification(title, opts) : new Notification(title, opts);
    });
    return;
  }
  if (!document.hidden || always) toast(`${title} · ${body}`, { ms: 3800, onClick: claim ? () => goToClaim(claim) : null });
}

// ------------------------------------------------------------------ helpers
function countAt(lot) {
  return Object.values(claims).filter((c) => c.lot === lot).length;
}
function votesFor(lot) {
  return Object.entries(night.votes).filter(([who, v]) => v.lot === lot && !claims[who]).length;
}
function stallNo(id) {
  return '#' + id.split('-').pop().replace(/^0+/, '');
}
function spotName(id) {
  return SPOTS.find((s) => s.id === id)?.name || id;
}
function clock(ts) {
  return new Date(ts).toLocaleTimeString('en-US', { timeZone: TIME_ZONE, hour: 'numeric', minute: '2-digit' });
}
function nightLabel() {
  const [y, m, d] = nightKey().split('-').map(Number);
  return 'Tonight · ' + new Date(y, m - 1, d).toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric' });
}
function dayLabel(key) {
  const [y, m, d] = key.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
}
// a Date for HH:00 tonight, New York time
function tonightAt(hour) {
  const [y, m, d] = nightKey().split('-').map(Number);
  const guess = new Date(Date.UTC(y, m - 1, d, hour + 5));
  const nyHour = +guess.toLocaleString('en-US', { timeZone: TIME_ZONE, hour: 'numeric', hour12: false });
  return new Date(guess.getTime() - ((nyHour - hour + 24) % 24) * 3600e3);
}
function toast(msg, { onClick, ms = 2600 } = {}) {
  const t = $('toast');
  t.textContent = msg;
  t.hidden = false;
  t.classList.toggle('clickable', !!onClick);
  t.onclick = onClick ? () => ((t.hidden = true), onClick()) : null;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => (t.hidden = true), ms);
}
const buzz = (p) => navigator.vibrate?.(p);
const myName = () => claims[me]?.name || JSON.parse(localStorage.getItem('spot-profile') || '{}').name || '';
function goToClaim(c) {
  setSheet('peek');
  c.lot === current?.id ? world.focusStall(c.stall) : showSpot(c.lot, c.stall);
}
function statusLine(c) {
  if (c.eta === 'here') return c.arrived ? `here since ${clock(c.arrived)}` : 'here now';
  if (c.left) {
    const mins = etaMinutes(c.eta);
    return `on the way${c.away != null ? ` · ${c.away.toFixed(1)} km out` : ''}${mins > 0 ? ` · ~${mins} min` : ''}`;
  }
  return c.eta ? `around ${c.eta}` : '';
}

/** nights in a row each person came out (tonight counts if they're in) */
function streaks() {
  const byNight = new Map(pastNights.map((n) => [n.key, n]));
  const out = {};
  for (const who of Object.keys(claims)) {
    let k = 1;
    for (let i = 1; i <= 30; i++) {
      const key = nightKey(new Date(Date.now() - i * 86400e3));
      if (byNight.get(key)?.claims[who]) k++;
      else break;
    }
    out[who] = k;
  }
  return out;
}

// ------------------------------------------------------------------ bottom sheet (phones)
const isPhone = () => matchMedia('(max-width: 760px), (max-height: 500px) and (pointer: coarse)').matches;
function setSheet(state) {
  const sh = $('sheet');
  sh.dataset.state = state;
  $('grip').setAttribute('aria-expanded', state === 'open');
}
function setupSheet() {
  const sh = $('sheet');
  $('grip').onclick = () => setSheet(sh.dataset.state === 'open' ? 'peek' : 'open');
  $('hero').onclick = () => isPhone() && setSheet(sh.dataset.state === 'open' ? 'peek' : 'open');
  // swipe up / down on the sheet (but let the crew list scroll)
  let y0 = null, dy = 0;
  sh.addEventListener('touchstart', (e) => {
    if (e.target.closest('#crew') && sh.dataset.state === 'open' && $('crew').scrollTop > 0) return;
    y0 = e.touches[0].clientY; dy = 0;
  }, { passive: true });
  sh.addEventListener('touchmove', (e) => {
    if (y0 === null) return;
    dy = e.touches[0].clientY - y0;
    if (sh.dataset.state === 'open' ? dy > 0 : dy < 0) sh.style.transform = `translateY(${sh.dataset.state === 'open' ? dy : Math.max(dy, -40) * 0.5}px)`;
  }, { passive: true });
  sh.addEventListener('touchend', () => {
    sh.style.transform = '';
    if (y0 !== null && Math.abs(dy) > 40) setSheet(dy < 0 ? 'open' : 'peek');
    y0 = null;
  });
}

// ------------------------------------------------------------------ render
function renderTabs() {
  const nav = $('lot-tabs');
  nav.replaceChildren(
    ...SPOTS.map((s) => {
      const b = el('button', 'tab' + (s.id === current?.id ? ' active' : ''));
      const n = countAt(s.id), v = votesFor(s.id);
      const bits = [n ? `${n} out` : '', v ? `${v} vote${v > 1 ? 's' : ''}` : ''].filter(Boolean);
      b.append(el('b', null, s.name), el('span', 'count', bits.join(' · ') || 'empty'));
      b.onclick = () => s.id !== current?.id && showSpot(s.id);
      return b;
    }),
  );
}

function renderChoices() {
  const box = $('choices');
  box.replaceChildren(
    ...SPOTS.map((s) => {
      const b = el('button', 'choice');
      const n = countAt(s.id), v = votesFor(s.id);
      b.append(el('b', null, s.name), el('span', null, s.place), el('small', null, s.address), el('em', null, n ? `${n} heading there` : v ? `${v} vote${v > 1 ? 's' : ''}` : 'nobody yet'));
      b.onclick = async () => {
        $('welcome').hidden = true;
        if (s.id !== current?.id) await showSpot(s.id);
        toast('Tap an empty (green) stall to park');
      };
      return b;
    }),
  );
}

function leader() {
  const score = (id) => countAt(id) + votesFor(id) * 0.5;
  const ranked = SPOTS.map((s) => [s, score(s.id)]).sort((a, b) => b[1] - a[1]);
  if (!ranked[0][1]) return null;
  if (ranked.length > 1 && ranked[0][1] === ranked[1][1]) return 'tie';
  return ranked[0][0];
}

function verdict() {
  const l = leader();
  if (!l) return 'Nobody has picked a spot yet. Be the first.';
  if (l === 'tie') return "It's a tie. Somebody break it.";
  return `Looks like it's the ${l.name} tonight.`;
}

function renderCrew() {
  const total = Object.keys(claims).length;
  const l = leader();
  $('hero-n').textContent = total;
  $('hero-t').textContent = total ? `out tonight${l && l !== 'tie' ? ' · ' + l.name : ''}` : 'out tonight yet';
  $('verdict').textContent = verdict();
  $('crew-count').textContent = total || '';
  const ul = $('crew');
  const st = streaks();
  const list = Object.entries(claims).sort((a, b) => (a[1].eta === 'here') - (b[1].eta === 'here') || (a[1].lot + a[1].stall).localeCompare(b[1].lot + b[1].stall));
  if (!list.length) {
    ul.replaceChildren(el('li', 'empty', 'No cars parked yet.'));
    return;
  }
  ul.replaceChildren(
    ...list.map(([who, c]) => {
      const li = el('li', (who === me ? 'mine' : '') + (c.eta === 'here' ? ' is-here' : ' is-coming'));
      const dot = el('span', 'dot');
      dot.style.background = c.color;
      const txt = el('div', 'who');
      const nm = el('b', null, c.name + (who === me ? ' (you)' : ''));
      if (st[who] > 1) nm.append(el('span', 'streak', `${st[who]} nights straight`));
      txt.append(nm, el('span', null, `${spotName(c.lot)} · stall ${stallNo(c.stall)} · ${statusLine(c)}`));
      if (c.note) txt.append(el('i', null, c.note));
      li.append(dot, txt);
      if (who !== me) {
        const acts = el('div', 'acts');
        acts.append(
          iconButton('honk', 'Honk', (e) => (e.stopPropagation(), sendPing(who, 'honk'))),
          iconButton('flash', 'Flash lights', (e) => (e.stopPropagation(), sendPing(who, 'flash'))),
        );
        li.append(acts);
      }
      li.onclick = () => goToClaim(c);
      return li;
    }),
  );
}

const ICONS = {
  honk: 'M4 10v4h3l5 4V6L7 10H4zm12.5 2a4.5 4.5 0 0 0-2.5-4v8a4.5 4.5 0 0 0 2.5-4zM14 3.2v2.1a7 7 0 0 1 0 13.4v2.1a9 9 0 0 0 0-17.6z',
  flash: 'M7 2v11h3v9l7-12h-4l4-8z',
};
function iconButton(kind, label, onclick) {
  const b = button('icon-btn', null, onclick);
  b.setAttribute('aria-label', label);
  b.title = label;
  b.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${ICONS[kind]}"/></svg>`;
  return b;
}

function renderMe() {
  const box = $('me');
  const c = claims[me];
  if (!c) {
    const p = el('p', null, 'Tap an empty green stall to park there tonight.');
    const row = el('div', 'row');
    // vote for tonight's lot (before you've parked)
    const mine = night.votes[me]?.lot;
    for (const s of SPOTS) {
      const v = votesFor(s.id);
      const b = button('chip' + (mine === s.id ? ' chip-on' : ''), `Vote ${s.name}${v ? ` · ${v}` : ''}`, () => vote(s.id));
      b.setAttribute('aria-pressed', mine === s.id);
      row.append(b);
    }
    const usual = current && localStorage.getItem(`spot-usual-${current.id}`);
    const stall = usual && current.stalls.find((s) => s.id === usual);
    if (stall && !world.stallOwner(stall.id)) row.append(button('chip chip-accent', `My usual · ${stallNo(stall.id)}`, () => onStall(stall)));
    box.replaceChildren(p, row);
    return;
  }
  const where = el('p');
  where.append('You’re at ', el('b', null, `${spotName(c.lot)}, stall ${stallNo(c.stall)}`), ` · ${statusLine(c)}`);
  const row = el('div', 'row');
  row.append(button('chip', 'Show my car', () => goToClaim(c)));
  if (c.eta !== 'here') {
    if (!c.left) row.append(button('chip chip-accent', 'I’m heading out', headingOut));
    row.append(button('chip', 'I’m here', () => arrive()));
  }
  row.append(button('chip chip-danger', 'Leave', async () => {
    stopGeo();
    await store.set(`claims/${me}`, null);
    toast('Spot freed up');
  }));
  box.replaceChildren(where, row);
}

function renderOverlays() {
  if (!current) return;
  const now = Date.now();
  const notes = Object.entries(night.notes)
    .filter(([, n]) => n.lot === current.id && now - n.ts < 3600e3)
    .map(([id, n]) => ({ id, ...n, mine: n.by === me }));
  const runs = Object.entries(night.runs)
    .filter(([, r]) => r.lot === current.id && now - r.ts < 2 * 3600e3)
    .map(([id, r]) => ({ id, place: r.place, count: Object.keys(r.orders || {}).length, mine: r.by === me }));
  world.setOverlays({ notes, runs });
}

// ------------------------------------------------------------------ actions
async function vote(lot) {
  const name = myName();
  if (!name) return askName(() => vote(lot));
  const same = night.votes[me]?.lot === lot;
  await store.set(`votes/${me}`, same ? null : { lot, name, ts: Date.now() });
  buzz(15);
  if (!same && lot !== current?.id) showSpot(lot);
}

async function headingOut() {
  const c = claims[me];
  if (!c) return;
  await store.update(`claims/${me}`, { left: Date.now() });
  buzz(20);
  toast(localStorage.getItem('spot-geo') === '0' ? 'The crew knows you’re on the way' : 'On the way. You’ll be checked in when you get there.');
  startGeo();
}

async function arrive() {
  const c = claims[me];
  if (!c || c.eta === 'here') return;
  stopGeo();
  await store.update(`claims/${me}`, { eta: 'here', arrived: Date.now(), away: null });
  buzz(30);
}

async function sendPing(to, kind) {
  const id = newId();
  try {
    await store.set(`pings/${id}`, { from: me, to, kind, name: myName().slice(0, 24) || 'Someone', ts: Date.now() });
    toast(kind === 'honk' ? `Honked at ${claims[to]?.name}` : `Flashed ${claims[to]?.name}’s lights`);
  } catch (e) {
    toast(`Couldn’t send: ${e.message}`);
  }
}

// --- GPS: check you in automatically when you reach the lot (never stored, just distance)
function haversineKm(a, b) {
  const R = 6371, r = Math.PI / 180;
  const dLat = (b.lat - a.lat) * r, dLon = (b.lon - a.lon) * r;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
function startGeo() {
  if (localStorage.getItem('spot-geo') === '0' || !navigator.geolocation || geoWatch !== null) return;
  let lastSent = 0, lastKm = null;
  geoWatch = navigator.geolocation.watchPosition(
    (pos) => {
      const c = claims[me];
      if (!c || c.eta === 'here') return stopGeo();
      const lot = SPOTS.find((s) => s.id === c.lot);
      const km = haversineKm({ lat: pos.coords.latitude, lon: pos.coords.longitude }, lot);
      if (km < 0.12) return arrive().then(() => toast(`Checked in at the ${lot.name}`));
      if (Date.now() - lastSent > 60e3 || (lastKm != null && Math.abs(km - lastKm) > 0.4)) {
        lastSent = Date.now();
        lastKm = km;
        store.update(`claims/${me}`, { away: Math.min(499, Math.round(km * 10) / 10) }).catch(() => {});
      }
    },
    () => stopGeo(),
    { enableHighAccuracy: true, maximumAge: 20e3, timeout: 60e3 },
  );
}
function stopGeo() {
  if (geoWatch !== null) navigator.geolocation.clearWatch(geoWatch);
  geoWatch = null;
}
function resumeGeo() {
  const c = claims[me];
  if (c?.left && c.eta !== 'here') startGeo();
}

// ------------------------------------------------------------------ panels (small dialogs)
function panel(title, sub, ...body) {
  const d = $('panel');
  $('panel-title').textContent = title;
  $('panel-sub').textContent = sub || '';
  $('panel-sub').hidden = !sub;
  $('panel-body').replaceChildren(...body);
  if (!d.open) d.showModal();
  return d;
}
const closePanel = () => $('panel').close();

function askName(then) {
  const input = Object.assign(el('input'), { maxLength: 24, placeholder: 'What the crew calls you', autocomplete: 'nickname' });
  const ok = button('primary', 'Save', () => {
    const name = input.value.trim();
    if (!name) return input.focus();
    const p = JSON.parse(localStorage.getItem('spot-profile') || '{}');
    localStorage.setItem('spot-profile', JSON.stringify({ ...p, name }));
    closePanel();
    then?.();
  });
  panel('Your name', 'So the crew knows who it is', input, el('menu').appendChild(ok).parentNode);
  input.focus();
}

function onCar(who, c) {
  const st = streaks()[who];
  panel(c.name, `${spotName(c.lot)} · stall ${stallNo(c.stall)} · ${statusLine(c)}${st > 1 ? ` · ${st} nights straight` : ''}`,
    ...(c.note ? [el('p', 'quote', c.note)] : []),
    Object.assign(el('div', 'row big'), {}).appendChild(button('chip chip-accent', 'Honk', () => (sendPing(who, 'honk'), closePanel()))).parentNode,
  );
  $('panel-body').querySelector('.row').append(
    button('chip', 'Flash lights', () => (sendPing(who, 'flash'), closePanel())),
    button('chip', 'Close', closePanel),
  );
}

function onSign(poi) {
  const st = openState(poi, new Date());
  const run = Object.entries(night.runs).find(([, r]) => r.lot === current.id && r.place === poi.name && Date.now() - r.ts < 2 * 3600e3);
  const sub = `${st.label}${st.known ? '' : ' (usual hours)'}`;
  if (!run) {
    panel(poi.name, sub,
      el('p', null, 'Going? Start a food run and the crew can add their orders.'),
      el('div', 'row').appendChild(button('primary', `Start a ${poi.name} run`, async () => {
        const name = myName();
        if (!name) return askName(() => onSign(poi));
        await store.set(`runs/${newId()}`, { lot: current.id, place: poi.name, by: me, name, ts: Date.now() });
        closePanel();
        toast(`Food run started. The crew will see it on the ${poi.name} sign.`);
      })).parentNode,
    );
    return;
  }
  const [id, r] = run;
  const orders = Object.entries(r.orders || {});
  const ul = el('ul', 'orders');
  if (!orders.length) ul.append(el('li', 'empty', 'No orders yet.'));
  for (const [who, o] of orders) {
    const li = el('li');
    li.append(el('b', null, o.name), ` ${o.text}`);
    if (who === me) li.append(button('link', 'remove', () => store.set(`runs/${id}/orders/${me}`, null).then(() => onSign(poi))));
    ul.append(li);
  }
  const input = Object.assign(el('input'), { maxLength: 80, placeholder: 'e.g. little cheeseburger, cajun fries', value: r.orders?.[me]?.text || '' });
  const add = button('primary', r.orders?.[me] ? 'Update my order' : 'Add my order', async () => {
    const text = input.value.trim();
    if (!text) return input.focus();
    const name = myName();
    if (!name) return askName(() => onSign(poi));
    await store.set(`runs/${id}/orders/${me}`, { name, text });
    buzz(15);
    closePanel();
    toast('Order added');
  });
  const end = r.by === me ? button('ghost', 'End the run', () => store.set(`runs/${id}`, null).then(closePanel)) : null;
  panel(`${poi.name} run`, `${r.name} is going · ${sub}`, ul, input, Object.assign(el('menu'), {}).appendChild(add).parentNode);
  if (end) $('panel-body').querySelector('menu').prepend(end);
}

function onNote(id) {
  const n = night.notes[id];
  if (!n) return;
  panel(n.text, `${n.name || 'Someone'} · ${clock(n.ts)} · gone ${clock(n.ts + 3600e3)}`,
    el('menu').appendChild(button(n.by === me ? 'chip chip-danger' : 'ghost', n.by === me ? 'Remove note' : 'Close', () => {
      if (n.by === me) store.set(`notes/${id}`, null);
      closePanel();
    })).parentNode,
  );
}

function dropNote(p) {
  if (!current) return;
  const input = Object.assign(el('input'), { maxLength: 60, placeholder: 'food truck here · cops on 76th · bring chairs' });
  const ok = button('primary', 'Drop note', async () => {
    const text = input.value.trim();
    if (!text) return input.focus();
    await store.set(`notes/${newId()}`, { lot: current.id, x: Math.round(p[0] * 10) / 10, y: Math.round(p[1] * 10) / 10, text, name: myName().slice(0, 24), by: me, ts: Date.now() });
    closePanel();
    toast('Note dropped. It disappears in an hour.');
  });
  panel('Drop a note here', 'Everyone sees it on the map for an hour', input, el('menu').appendChild(ok).parentNode);
  input.focus();
}

// ------------------------------------------------------------------ the menu
function openMenu() {
  const d = $('menu');
  // crew
  $('crew-code').textContent = crew.code;
  $('btn-invite').onclick = async () => {
    const url = `${location.origin}${location.pathname}?crew=${crew.code}`;
    const data = { title: 'The Spot', text: 'Join our crew on The Spot: see who’s out tonight and grab a stall.', url };
    try {
      if (navigator.share) await navigator.share(data);
      else { await navigator.clipboard.writeText(url); toast('Invite link copied'); }
    } catch {}
  };
  $('btn-join').onclick = () => {
    const code = $('join-code').value.trim().toLowerCase();
    if (!/^[a-z0-9]{4,16}$/.test(code)) return toast('Crew codes are 4–16 letters and numbers');
    setCrew(code);
    location.reload();
  };
  // tonight
  $('btn-replay').onclick = () => { d.close(); startReplay(); };
  $('btn-photo').onclick = () => { d.close(); photoMode(true); };
  $('btn-note').onclick = () => {
    d.close();
    world.tapMode = true;
    world.on('tapGround', (p) => { world.tapMode = false; dropNote(p); });
    toast('Tap where to drop the note (or long-press anywhere, any time)', { ms: 4000 });
  };
  // settings
  const sw = (id, on, fn) => { const b = $(id); b.setAttribute('aria-checked', on); b.onclick = () => fn(b.getAttribute('aria-checked') !== 'true'); };
  sw('sw-sound', sound.on, (on) => { sound.setOn(on); $('sw-sound').setAttribute('aria-checked', on); });
  sw('sw-alerts', localStorage.getItem('spot-alerts') === '1' && Notification?.permission === 'granted', async (on) => {
    if (on && 'Notification' in window) on = (await Notification.requestPermission()) === 'granted';
    localStorage.setItem('spot-alerts', on ? '1' : '0');
    $('sw-alerts').setAttribute('aria-checked', on);
    if (!on && 'Notification' in window && Notification.permission === 'denied') toast('Notifications are blocked in your browser settings');
  });
  sw('sw-geo', localStorage.getItem('spot-geo') !== '0', (on) => { localStorage.setItem('spot-geo', on ? '1' : '0'); $('sw-geo').setAttribute('aria-checked', on); on ? resumeGeo() : stopGeo(); });
  renderHistory();
  loadHistory().then(renderHistory);
  d.showModal();
}

function renderHistory() {
  const ul = $('history');
  if (!pastNights.length) return ul.replaceChildren(el('li', 'empty', 'No past nights yet. They show up here after 6 AM.'));
  ul.replaceChildren(
    ...pastNights.slice(0, 14).map((n) => {
      const list = Object.values(n.claims);
      const li = el('li');
      const lots = SPOTS.map((s) => [s.name, list.filter((c) => c.lot === s.id).length]).filter((x) => x[1]).sort((a, b) => b[1] - a[1]);
      const arrivals = list.map((c) => ({ c, t: c.arrived || (c.eta === 'here' ? c.ts : null) })).filter((x) => x.t).sort((a, b) => a.t - b.t);
      li.append(el('b', null, dayLabel(n.key)), el('span', null, `${list.length} out · ${lots.map(([nm, k]) => `${nm} ${k}`).join(', ') || '—'}`));
      if (arrivals.length) li.append(el('small', null, `first in: ${arrivals[0].c.name} ${clock(arrivals[0].t)}${arrivals.length > 1 ? ` · last: ${arrivals.at(-1).c.name} ${clock(arrivals.at(-1).t)}` : ''}`));
      li.append(el('small', 'names', list.map((c) => c.name).join(', ')));
      return li;
    }),
  );
}

function lastNightToast() {
  const key = nightKey(new Date(Date.now() - 86400e3));
  const n = pastNights.find((x) => x.key === key);
  if (!n || sessionStorage.getItem('spot-recap') === key) return;
  sessionStorage.setItem('spot-recap', key);
  const list = Object.values(n.claims);
  if (!list.length) return;
  const top = SPOTS.map((s) => [s.name, list.filter((c) => c.lot === s.id).length]).sort((a, b) => b[1] - a[1])[0];
  setTimeout(() => toast(`Last night: ${list.length} came out to the ${top[0]} · tap for the recap`, { ms: 6000, onClick: openMenu }), 5000);
}

// --- replay tonight on a slider: who was where, when (and the sky at that time)
function startReplay() {
  const times = Object.values(claims).flatMap((c) => [c.ts, c.arrived].filter(Boolean));
  const start = Math.min(tonightAt(18).getTime(), ...times) - 10 * 60e3;
  const end = Date.now();
  const bar = $('replay');
  const r = $('replay-range');
  r.min = start; r.max = end; r.step = 60e3; r.value = start;
  replaying = true;
  bar.hidden = false;
  document.body.classList.add('replaying');
  const show = () => {
    world.setReplay(+r.value);
    $('replay-time').textContent = clock(+r.value);
  };
  r.oninput = show;
  show();
  // play it through once
  let t = start;
  clearInterval(startReplay.timer);
  startReplay.timer = setInterval(() => {
    t += (end - start) / 160;
    if (t >= end || !replaying) return clearInterval(startReplay.timer);
    r.value = t;
    show();
  }, 50);
  r.onpointerdown = () => clearInterval(startReplay.timer);
  $('replay-close').onclick = stopReplay;
}
function stopReplay() {
  clearInterval(startReplay.timer);
  replaying = false;
  $('replay').hidden = true;
  document.body.classList.remove('replaying');
  world.setReplay(null);
  world.setTime(previewNight ? tonightAt(23) : liveTime());
}

// --- photo mode: no interface, a little depth of field, save or share the shot
function photoMode(on) {
  document.body.classList.toggle('photo', on);
  world.setPhotoMode(on);
  $('photo-bar').hidden = !on;
  if (!on) return;
  const shot = async () => {
    const blob = await world.snapshot();
    const file = new File([blob], `the-spot-${nightKey()}.jpg`, { type: 'image/jpeg' });
    return file;
  };
  $('photo-save').onclick = async () => {
    const f = await shot();
    const a = Object.assign(el('a'), { href: URL.createObjectURL(f), download: f.name });
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  };
  $('photo-share').hidden = !navigator.canShare?.({ files: [new File([''], 'x.jpg', { type: 'image/jpeg' })] });
  $('photo-share').onclick = async () => {
    const f = await shot();
    try { await navigator.share({ files: [f], title: 'The Spot tonight' }); } catch {}
  };
  $('photo-done').onclick = () => photoMode(false);
}

// ------------------------------------------------------------------ parking
function etaOptions() {
  const sel = $('eta');
  const opts = [['here', 'I’m here now']];
  const [hNY, mNY] = new Date().toLocaleTimeString('en-GB', { timeZone: TIME_ZONE, hour12: false }).split(':').map(Number);
  const now = (hNY < 6 ? hNY + 24 : hNY) + mNY / 60; // hours since midnight, past-midnight counts as 24+
  for (let h = 17; h <= 27; h++) {
    for (const m of [0, 30]) {
      const hh = h % 24;
      if (h + m / 60 < now) continue; // already passed tonight
      const label = `${((hh + 11) % 12) + 1}:${m ? '30' : '00'} ${hh < 12 ? 'AM' : 'PM'}`;
      opts.push([label, `around ${label}`]);
    }
  }
  sel.replaceChildren(...opts.map(([v, t]) => Object.assign(el('option', null, t), { value: v })));
}

function onStall(stall) {
  const owner = world.stallOwner(stall.id);
  if (owner && owner.who !== me) {
    onCar(owner.who, owner.claim);
    world.focusStall(stall.id);
    return;
  }
  pendingStall = stall;
  world.select(stall.id);
  const mine = claims[me];
  const saved = JSON.parse(localStorage.getItem('spot-profile') || '{}');
  const f = $('park-form');
  $('park-title').textContent = `${current.name} · stall ${stallNo(stall.id)}`;
  $('park-sub').textContent = mine && mine.stall !== stall.id ? `This moves your car from ${spotName(mine.lot)} stall ${stallNo(mine.stall)}.` : current.place;
  $('park-ok').textContent = mine?.stall === stall.id ? 'Update' : mine ? 'Move here' : 'Park here';
  etaOptions();
  f.name.value = mine?.name || saved.name || '';
  f.note.value = mine?.note || '';
  f.plate.value = mine?.plate || saved.plate || '';
  let car = mine?.car || saved.car || 'sedan';
  if (crewCar(f.name.value) && !REAL_CARS[car] && car !== 'bike') car = crewCar(f.name.value);
  renderRides(car, f.name.value);
  delete f.dataset.pickedColor;
  // a crew member's car comes in its real paint unless they already picked one tonight
  renderSwatches(mine?.color || crewMember(f.name.value)?.color || saved.color || COLORS[0], f.name.value);
  if (mine?.eta) $('eta').value = mine.eta;
  else if (saved.eta && [...$('eta').options].some((o) => o.value === saved.eta)) $('eta').value = saved.eta;
  $('park-error').hidden = true;
  $('park').showModal();
}

/** paint swatches; a crew member's real paint comes first, named */
function renderSwatches(color, name) {
  const own = crewMember(name);
  const list = [...(own ? [own.color] : []), ...COLORS.filter((c) => c !== own?.color)];
  if (!list.includes(color)) list.unshift(color);
  $('swatches').replaceChildren(
    ...list.map((c) => {
      const l = el('label', 'swatch' + (c === own?.color ? ' swatch-own' : ''));
      const i = Object.assign(el('input'), { type: 'radio', name: 'color', value: c, checked: c === color });
      const s = el('span');
      s.style.background = c;
      l.title = c === own?.color ? `${own.paint} (your car)` : c;
      l.append(i, s);
      if (c === own?.color) l.append(el('em', null, own.paint));
      return l;
    }),
  );
}

/** ride choices; a crew member's own car comes first (crew-cars.js) */
function renderRides(car, name) {
  const own = crewCar(name);
  const list = [...(own ? [own] : []), ...VEHICLES];
  if (REAL_CARS[car] && car !== own) car = own || REAL_CARS[car].base;
  $('rides').replaceChildren(
    ...list.map((v) => {
      const l = el('label', 'seg' + (REAL_CARS[v] ? ' seg-real' : ''));
      l.append(Object.assign(el('input'), { type: 'radio', name: 'car', value: v, checked: v === car }), el('span', null, REAL_CARS[v]?.label || RIDE_NAMES[v]));
      return l;
    }),
  );
}
$('swatches').addEventListener('change', () => ($('park-form').dataset.pickedColor = '1'));
$('park-form').name.addEventListener('input', (ev) => {
  const f = $('park-form');
  const was = f.car.value, own = crewCar(ev.target.value);
  // typing your name picks your car and its paint; a generic choice stays as it was
  renderRides(own && !REAL_CARS[was] && was !== 'bike' ? own : was, ev.target.value);
  const m = crewMember(ev.target.value);
  renderSwatches(m && !f.dataset.pickedColor ? m.color : f.color.value, ev.target.value);
});

$('park').addEventListener('close', async () => {
  const dlg = $('park');
  const stall = pendingStall;
  pendingStall = null;
  world.select(null);
  if (dlg.returnValue !== 'ok' || !stall) return;
  const f = $('park-form');
  const mine = claims[me];
  const rec = {
    lot: current.id,
    stall: stall.id,
    name: f.name.value.trim().slice(0, 24),
    car: f.car.value,
    color: f.color.value,
    plate: f.plate.value.trim().toUpperCase().replace(/[^A-Z0-9 ]/g, '').slice(0, 8),
    eta: f.eta.value,
    note: f.note.value.trim().slice(0, 60),
    ts: mine?.ts || Date.now(),
  };
  if (f.eta.value === 'here') rec.arrived = mine?.arrived || Date.now();
  else if (mine?.left) rec.left = mine.left;
  if (!rec.plate) delete rec.plate;
  if (!rec.name) return;
  const owner = world.stallOwner(stall.id);
  if (owner && owner.who !== me) return toast(`${owner.claim.name} just took that one`);
  localStorage.setItem('spot-profile', JSON.stringify({ name: rec.name, car: rec.car, color: rec.color, plate: rec.plate || '', eta: rec.eta === 'here' ? '' : rec.eta }));
  localStorage.setItem(`spot-usual-${current.id}`, stall.id);
  try {
    await store.set(`claims/${me}`, rec);
    if (night.votes[me]) store.set(`votes/${me}`, null).catch(() => {});
    buzz(30);
    toast(`Parked at stall ${stallNo(stall.id)}`);
    world.focusStall(stall.id);
  } catch (e) {
    toast(`Couldn’t save: ${e.message}`);
  }
});
