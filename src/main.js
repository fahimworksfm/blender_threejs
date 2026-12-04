import { World } from './world.js';
import { SPOTS } from './spots.js';
import { createStore, deviceId, nightKey } from './store.js';
import { TIME_ZONE } from './config.js';
import { setupPwa } from './pwa.js';

const BASE = import.meta.env.BASE_URL;
const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
};

const COLORS = ['#e8e8e8', '#1b1b1d', '#8a8f96', '#c0392b', '#1f5fbf', '#1d7a4a', '#f2b632', '#6a3fb5'];
const me = deviceId();
const store = createStore();
const world = new World($('world'));

let claims = {};
let current = null; // spot data being shown
const cache = new Map();
let previewNight = false;
// ?at=14 shows the sky at 2 PM tonight's date (handy for previews); otherwise live
const AT = new URLSearchParams(location.search).get('at');
const liveTime = () => (AT !== null ? tonightAt(+AT) : new Date());
let pendingStall = null;

// ------------------------------------------------------------------ boot
init();
async function init() {
  renderTabs();
  renderChoices();
  const sky = () => {
    world.setTime(previewNight ? tonightAt(23) : liveTime());
    $('night-label').textContent = nightLabel();
  };
  setInterval(sky, 60e3);
  // coming back to the app (phone unlocked, tab switched): catch the sky up right away
  document.addEventListener('visibilitychange', () => !document.hidden && sky());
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
  $('night-label').textContent = nightLabel();
  setupSheet();
  setupPwa({ toast, installButton: $('btn-install'), iosHint: $('ios-hint') });

  store.onStatus((s) => {
    const m = $('mode');
    m.textContent = { live: 'Live', local: 'Local mode', offline: 'Reconnecting…', denied: 'No access' }[s] || s;
    m.dataset.state = s;
    m.title = s === 'local' ? 'Claims stay in this browser. Add a Firebase URL in src/config.js to share with friends.' : '';
  });

  await world.loadCars();
  world.on('stall', onStall);
  store.subscribe((c) => {
    claims = c;
    world.setClaims(claims, me);
    renderTabs();
    renderChoices();
    renderCrew();
    renderMe();
  });

  const fromHash = SPOTS.find((s) => s.id === location.hash.slice(1));
  const mine = claims[me]?.lot;
  const remembered = localStorage.getItem('spot-last-lot');
  await showSpot(fromHash?.id || mine || remembered || SPOTS[0].id);
  sky();
  $('loading').hidden = true;
  if (!fromHash && !mine) $('welcome').hidden = false;
  window.addEventListener('hashchange', () => {
    const id = location.hash.slice(1);
    if (SPOTS.some((s) => s.id === id) && id !== current?.id) showSpot(id);
  });
}

async function getSpot(id) {
  if (!cache.has(id)) cache.set(id, fetch(`${BASE}data/${id}.json`).then((r) => r.json()));
  return cache.get(id);
}

async function showSpot(id, focus) {
  $('loading').hidden = false;
  current = await getSpot(id);
  localStorage.setItem('spot-last-lot', id);
  history.replaceState(null, '', `#${id}`);
  await world.loadSpot(current);
  world.setClaims(claims, me);
  world.setTime(previewNight ? tonightAt(23) : liveTime());
  $('loading').hidden = true;
  $('credit').textContent = `${current.place} · ${current.address} · ${current.stalls.length} stalls · ${current.attribution}`;
  $('credit-in').textContent = `${current.place}, ${current.address} · ${current.attribution}`;
  renderTabs();
  if (focus) setTimeout(() => world.focusStall(focus), 1450);
}

// ------------------------------------------------------------------ helpers
function countAt(lot) {
  return Object.values(claims).filter((c) => c.lot === lot).length;
}
function stallNo(id) {
  return '#' + id.split('-').pop().replace(/^0+/, '');
}
function spotName(id) {
  return SPOTS.find((s) => s.id === id)?.name || id;
}
function nightLabel() {
  const [y, m, d] = nightKey().split('-').map(Number);
  return 'Tonight · ' + new Date(y, m - 1, d).toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric' });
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
  $('tonight').querySelector('h2').onclick = () => isPhone() && setSheet(sh.dataset.state === 'open' ? 'peek' : 'open');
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
      b.append(el('b', null, s.name), el('span', 'count', countAt(s.id) ? `${countAt(s.id)} out` : 'empty'));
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
      const n = countAt(s.id);
      b.append(el('b', null, s.name), el('span', null, s.place), el('small', null, s.address), el('em', null, n ? `${n} heading there` : 'nobody yet'));
      b.onclick = async () => {
        $('welcome').hidden = true;
        if (s.id !== current?.id) await showSpot(s.id);
        toast('Tap an empty (green) stall to park');
      };
      return b;
    }),
  );
}

function verdict() {
  const counts = SPOTS.map((s) => [s, countAt(s.id)]).sort((a, b) => b[1] - a[1]);
  if (!counts[0][1]) return 'Nobody has picked a spot yet. Be the first.';
  if (counts.length > 1 && counts[0][1] === counts[1][1]) return "It's a tie. Somebody break it.";
  return `Looks like it's the ${counts[0][0].name} tonight.`;
}

function renderCrew() {
  $('verdict').textContent = verdict();
  $('crew-count').textContent = Object.keys(claims).length || '';
  const ul = $('crew');
  const list = Object.entries(claims).sort((a, b) => (a[1].lot + a[1].stall).localeCompare(b[1].lot + b[1].stall));
  if (!list.length) {
    ul.replaceChildren(el('li', 'empty', 'No cars parked yet.'));
    return;
  }
  ul.replaceChildren(
    ...list.map(([who, c]) => {
      const li = el('li', who === me ? 'mine' : '');
      const dot = el('span', 'dot');
      dot.style.background = c.color;
      const txt = el('div');
      txt.append(el('b', null, c.name + (who === me ? ' (you)' : '')), el('span', null, `${spotName(c.lot)} · stall ${stallNo(c.stall)} · ${c.eta === 'here' ? 'here now' : c.eta}`));
      if (c.note) txt.append(el('i', null, c.note));
      li.append(dot, txt);
      li.onclick = () => {
        setSheet('peek');
        c.lot === current?.id ? world.focusStall(c.stall) : showSpot(c.lot, c.stall);
      };
      return li;
    }),
  );
}

function renderMe() {
  const box = $('me');
  const c = claims[me];
  if (!c) {
    box.replaceChildren(el('p', null, 'Tap an empty green stall to park there tonight.'));
    return;
  }
  const where = el('p');
  where.append('You’re parked at ', el('b', null, `${spotName(c.lot)}, stall ${stallNo(c.stall)}`), c.eta === 'here' ? ' · here now' : ` · getting there ${c.eta}`);
  const go = el('button', 'chip', 'Show my car');
  go.onclick = () => (c.lot === current?.id ? world.focusStall(c.stall) : showSpot(c.lot, c.stall));
  const here = el('button', 'chip', 'I’m here');
  here.hidden = c.eta === 'here';
  here.onclick = () => store.claim(me, { ...c, eta: 'here', ts: Date.now() });
  const leave = el('button', 'chip chip-danger', 'Leave');
  leave.onclick = async () => {
    await store.release(me);
    toast('Spot freed up');
  };
  const row = el('div', 'row');
  row.append(go, here, leave);
  box.replaceChildren(where, row);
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
    const c = owner.claim;
    toast(`${c.name} has stall ${stallNo(stall.id)}${c.eta === 'here' ? ' and is here' : `, getting there ${c.eta}`}`);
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
  const car = mine?.car || saved.car || 'sedan';
  f.querySelector(`input[name=car][value=${car}]`).checked = true;
  const color = mine?.color || saved.color || COLORS[0];
  $('swatches').replaceChildren(
    ...COLORS.map((c) => {
      const l = el('label', 'swatch');
      const i = Object.assign(el('input'), { type: 'radio', name: 'color', value: c, checked: c === color });
      const s = el('span');
      s.style.background = c;
      l.title = c;
      l.append(i, s);
      return l;
    }),
  );
  if (mine?.eta) $('eta').value = mine.eta;
  $('park-error').hidden = true;
  $('park').showModal();
}

$('park').addEventListener('close', async () => {
  const dlg = $('park');
  const stall = pendingStall;
  pendingStall = null;
  world.select(null);
  if (dlg.returnValue !== 'ok' || !stall) return;
  const f = $('park-form');
  const rec = {
    lot: current.id,
    stall: stall.id,
    name: f.name.value.trim().slice(0, 24),
    car: f.car.value,
    color: f.color.value,
    eta: f.eta.value,
    note: f.note.value.trim().slice(0, 60),
    ts: Date.now(),
  };
  if (!rec.name) return;
  const owner = world.stallOwner(stall.id);
  if (owner && owner.who !== me) return toast(`${owner.claim.name} just took that one`);
  localStorage.setItem('spot-profile', JSON.stringify({ name: rec.name, car: rec.car, color: rec.color }));
  try {
    await store.claim(me, rec);
    buzz(30);
    toast(`Parked at stall ${stallNo(stall.id)}`);
    world.focusStall(stall.id);
  } catch (e) {
    toast(`Couldn’t save: ${e.message}`);
  }
});
