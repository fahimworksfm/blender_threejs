// Shared state for one crew and one night:
//
//   crews/<crew>/nights/<YYYY-MM-DD>/
//     claims/<device>  { lot, stall, name, color, car, plate, eta, note, ts, left?, arrived?, away? }
//     votes/<device>   { lot, name, ts }
//     pings/<id>       { from, to, kind: 'honk' | 'flash', ts }
//     notes/<id>       { lot, x, y, text, name, by, ts }        (gone after an hour)
//     runs/<id>        { lot, place, by, name, ts, orders: { <device>: { name, text } } }
//
// Firebase mode talks to the Realtime Database REST API directly (no SDK): one EventSource
// stream per night for live updates, plain PUT / PATCH / DELETE to change things.
// Local mode keeps the same shape in localStorage and syncs open tabs.
import { FIREBASE_DB_URL, NIGHT_ROLLOVER_HOUR, TIME_ZONE } from './config.js';

export function nightKey(now = new Date()) {
  const shifted = new Date(now.getTime() - NIGHT_ROLLOVER_HOUR * 3600e3);
  return shifted.toLocaleDateString('en-CA', { timeZone: TIME_ZONE }); // YYYY-MM-DD
}

const randomId = (n) => {
  const a = new Uint8Array(n);
  crypto.getRandomValues(a);
  return Array.from(a, (b) => 'abcdefghjkmnpqrstuvwxyz23456789'[b % 31]).join('');
};

export function deviceId() {
  let id = localStorage.getItem('spot-device');
  if (!id) {
    id = (crypto.randomUUID?.() || randomId(20)).replace(/-/g, '').slice(0, 20).toLowerCase();
    localStorage.setItem('spot-device', id);
  }
  return id;
}

/** The crew code: from an invite link (?crew=abc123), else one the user joined, else the shared crew. */
// Everyone shares one crew unless they deliberately join another (invite link or code).
// Phones that got a random code from older versions are moved onto the shared crew.
export const DEFAULT_CREW = 'thespot';
export function crewCode() {
  const url = new URL(location.href);
  const fromUrl = (url.searchParams.get('crew') || '').toLowerCase();
  if (/^[a-z0-9]{4,16}$/.test(fromUrl)) {
    setCrew(fromUrl);
    url.searchParams.delete('crew');
    history.replaceState(null, '', url.pathname + url.search + url.hash);
    return { code: fromUrl, joined: fromUrl !== DEFAULT_CREW };
  }
  const code = localStorage.getItem('spot-crew-chosen') && localStorage.getItem('spot-crew');
  if (code) return { code, joined: false };
  localStorage.setItem('spot-crew', DEFAULT_CREW);
  return { code: DEFAULT_CREW, joined: false };
}
export const setCrew = (code) => {
  localStorage.setItem('spot-crew', code);
  localStorage.setItem('spot-crew-chosen', '1');
};
export const newId = () => Date.now().toString(36) + randomId(4);

const EMPTY = () => ({ claims: {}, votes: {}, pings: {}, notes: {}, runs: {} });
function tidy(raw) {
  const n = { ...EMPTY(), ...(raw || {}) };
  for (const k of Object.keys(EMPTY())) n[k] = n[k] && typeof n[k] === 'object' ? n[k] : {};
  for (const [id, c] of Object.entries(n.claims)) if (!c || !c.lot || !c.stall) delete n.claims[id];
  return n;
}

function emitter() {
  const subs = new Set();
  return { on: (fn) => (subs.add(fn), () => subs.delete(fn)), emit: (...a) => subs.forEach((fn) => fn(...a)) };
}

// apply a value at a slash path inside an object (null deletes); merge = PATCH semantics
function setPath(root, path, data, merge) {
  const parts = path.split('/').filter(Boolean);
  if (!parts.length) return merge ? { ...root, ...data } : data || {};
  let node = root;
  for (let i = 0; i < parts.length - 1; i++) node = node[parts[i]] = node[parts[i]] && typeof node[parts[i]] === 'object' ? node[parts[i]] : {};
  const last = parts.at(-1);
  if (merge) {
    node[last] = { ...(node[last] || {}) };
    for (const [k, v] of Object.entries(data || {})) v === null ? delete node[last][k] : (node[last][k] = v);
  } else if (data === null) delete node[last];
  else node[last] = data;
  return root;
}

export function createStore(crew) {
  return FIREBASE_DB_URL ? firebaseStore(FIREBASE_DB_URL.replace(/\/$/, ''), crew) : localStore(crew);
}

function localStore(crew) {
  const ev = emitter();
  let key = nightKey();
  const sk = (night) => `spot-${crew}-${night}`;
  const read = (night = key) => tidy(JSON.parse(localStorage.getItem(sk(night)) || '{}'));
  const bc = 'BroadcastChannel' in window ? new BroadcastChannel('the-spot-' + crew) : null;
  const push = () => ev.emit(read());
  bc && (bc.onmessage = push);
  window.addEventListener('storage', push);
  setInterval(() => { if (nightKey() !== key) { key = nightKey(); push(); } }, 60e3);
  const write = (fn) => {
    const all = read();
    fn(all);
    localStorage.setItem(sk(key), JSON.stringify(all));
    bc?.postMessage('x');
    push();
  };
  return {
    mode: 'local',
    crew,
    subscribe(fn) { const off = ev.on(fn); fn(read()); return off; },
    onStatus(fn) { fn('local'); },
    async set(path, val) { write((all) => setPath(all, path, val, false)); },
    async update(path, val) { write((all) => setPath(all, path, val, true)); },
    async history(days = 30) {
      const out = [];
      for (let i = 1; i <= days; i++) {
        const k = nightKey(new Date(Date.now() - i * 86400e3));
        const n = localStorage.getItem(sk(k));
        if (n) out.push({ key: k, claims: tidy(JSON.parse(n)).claims });
      }
      return out;
    },
  };
}

function firebaseStore(base, crew) {
  const ev = emitter();
  const status = emitter();
  const root = `${base}/crews/${crew}/nights`;
  let state = EMPTY();
  let key = nightKey();
  let es;

  const connect = () => {
    es?.close();
    state = {};
    es = new EventSource(`${root}/${key}.json`);
    const handle = (merge) => (e) => {
      const { path, data } = JSON.parse(e.data);
      state = setPath(state, path, data, merge);
      ev.emit(tidy(structuredClone(state)));
    };
    es.addEventListener('put', handle(false));
    es.addEventListener('patch', handle(true));
    es.addEventListener('open', () => status.emit('live'));
    es.addEventListener('error', () => status.emit('offline'));
    es.addEventListener('cancel', () => status.emit('denied'));
  };
  connect();
  setInterval(() => { if (nightKey() !== key) { key = nightKey(); connect(); ev.emit(EMPTY()); } }, 60e3);

  const req = async (path, method, body) => {
    const r = await fetch(`${root}/${key}/${path}.json`, { method, body: body === undefined ? undefined : JSON.stringify(body) });
    if (!r.ok) throw new Error(`Database said ${r.status}`);
  };
  return {
    mode: 'firebase',
    crew,
    subscribe(fn) { const off = ev.on(fn); fn(tidy(structuredClone(state))); return off; },
    onStatus(fn) { status.on(fn); },
    set: (path, val) => (val === null ? req(path, 'DELETE') : req(path, 'PUT', val)),
    update: (path, val) => req(path, 'PATCH', val),
    async history(days = 30) {
      // the last `days` nights' claims (just the claims: small), newest first
      const since = nightKey(new Date(Date.now() - days * 86400e3));
      const q = new URLSearchParams({ orderBy: '"$key"', startAt: JSON.stringify(since), endAt: JSON.stringify(nightKey(new Date(Date.now() - 86400e3))) });
      const r = await fetch(`${root}.json?${q}`);
      if (!r.ok) return [];
      const all = (await r.json()) || {};
      return Object.entries(all)
        .map(([k, n]) => ({ key: k, claims: tidy(n).claims }))
        .sort((a, b) => b.key.localeCompare(a.key));
    },
  };
}
