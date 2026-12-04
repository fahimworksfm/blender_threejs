// Tonight's claims: { [deviceId]: { lot, stall, name, color, car, eta, note, ts } }
//
// Firebase mode talks to the Realtime Database REST API directly (no SDK):
//   GET  .../nights/<night>.json  as an EventSource stream for live updates
//   PUT / DELETE .../nights/<night>/<deviceId>.json  to park / leave
// Local mode keeps everything in localStorage and syncs open tabs.
import { FIREBASE_DB_URL, NIGHT_ROLLOVER_HOUR, TIME_ZONE } from './config.js';

export function nightKey(now = new Date()) {
  const shifted = new Date(now.getTime() - NIGHT_ROLLOVER_HOUR * 3600e3);
  return shifted.toLocaleDateString('en-CA', { timeZone: TIME_ZONE }); // YYYY-MM-DD
}

export function deviceId() {
  let id = localStorage.getItem('spot-device');
  if (!id) {
    id = (crypto.randomUUID?.() || Math.random().toString(36).slice(2) + Date.now().toString(36)).replace(/-/g, '').slice(0, 20);
    localStorage.setItem('spot-device', id);
  }
  return id;
}

export function createStore() {
  return FIREBASE_DB_URL ? firebaseStore(FIREBASE_DB_URL.replace(/\/$/, '')) : localStore();
}

function emitter() {
  const subs = new Set();
  return { on: (fn) => (subs.add(fn), () => subs.delete(fn)), emit: (...a) => subs.forEach((fn) => fn(...a)) };
}

function clean(claims) {
  const out = {};
  for (const [k, v] of Object.entries(claims || {})) if (v && v.lot && v.stall) out[k] = v;
  return out;
}

function localStore() {
  const ev = emitter();
  let key = nightKey();
  const storageKey = () => `spot-claims-${key}`;
  const read = () => clean(JSON.parse(localStorage.getItem(storageKey()) || '{}'));
  const bc = 'BroadcastChannel' in window ? new BroadcastChannel('the-spot') : null;
  const push = () => ev.emit(read());
  bc && (bc.onmessage = push);
  window.addEventListener('storage', push);
  setInterval(() => { if (nightKey() !== key) { key = nightKey(); push(); } }, 60e3);
  const write = (fn) => {
    const all = read();
    fn(all);
    localStorage.setItem(storageKey(), JSON.stringify(all));
    bc?.postMessage('x');
    push();
  };
  return {
    mode: 'local',
    subscribe(fn) { const off = ev.on(fn); fn(read()); return off; },
    onStatus(fn) { fn('local'); },
    async claim(id, rec) { write((all) => (all[id] = rec)); },
    async release(id) { write((all) => delete all[id]); },
  };
}

function firebaseStore(base) {
  const ev = emitter();
  const status = emitter();
  let state = {};
  let key = nightKey();
  let es;

  const setPath = (path, data, merge) => {
    const parts = path.split('/').filter(Boolean);
    if (!parts.length) {
      state = merge ? { ...state, ...data } : data || {};
      return;
    }
    let node = state;
    for (let i = 0; i < parts.length - 1; i++) node = node[parts[i]] = node[parts[i]] || {};
    const last = parts.at(-1);
    if (merge) node[last] = { ...(node[last] || {}), ...data };
    else if (data === null) delete node[last];
    else node[last] = data;
  };

  const connect = () => {
    es?.close();
    state = {};
    es = new EventSource(`${base}/nights/${key}.json`);
    const handle = (merge) => (e) => {
      const { path, data } = JSON.parse(e.data);
      setPath(path, data, merge);
      ev.emit(clean(state));
    };
    es.addEventListener('put', handle(false));
    es.addEventListener('patch', handle(true));
    es.addEventListener('open', () => status.emit('live'));
    es.addEventListener('error', () => status.emit('offline'));
    es.addEventListener('cancel', () => status.emit('denied'));
  };
  connect();
  setInterval(() => { if (nightKey() !== key) { key = nightKey(); connect(); ev.emit({}); } }, 60e3);

  const req = async (id, method, body) => {
    const r = await fetch(`${base}/nights/${key}/${id}.json`, { method, body: body && JSON.stringify(body) });
    if (!r.ok) throw new Error(`Database said ${r.status}`);
  };
  return {
    mode: 'firebase',
    subscribe(fn) { const off = ev.on(fn); fn(clean(state)); return off; },
    onStatus(fn) { status.on(fn); },
    claim: (id, rec) => req(id, 'PUT', rec),
    release: (id) => req(id, 'DELETE'),
  };
}
