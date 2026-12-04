// Store hours from OpenStreetMap's opening_hours tag (the common subset:
// "Mo-Fr 07:00-23:00; Sa, Su 08:00-23:00", "10:30-23:00", "24/7", "Tu-Su 11:00-21:00", "off"),
// with typical hours for the kind of place when the tag is missing.
import { TIME_ZONE } from './config.js';

const DAYS = ['Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa', 'Su'];
const TYPICAL = {
  bar: '16:00-02:00', pub: '16:00-02:00', fast_food: '10:00-23:00', restaurant: '11:00-22:30', cafe: '06:00-21:00',
  pharmacy: '08:00-22:00', chemist: '08:00-22:00', supermarket: '07:00-23:00', convenience: '06:00-24:00',
  bank: 'Mo-Fr 09:00-17:00; Sa 09:00-13:00', fuel: '24/7', car_wash: '08:00-19:00', laundry: '07:00-22:00',
  dry_cleaning: 'Mo-Sa 08:00-19:00', post_office: 'Mo-Fr 09:00-17:00; Sa 09:00-13:00', bicycle_rental: '24/7',
};

/** returns [[dayIndex, startMin, endMin], ...] (end may pass 1440 for after-midnight) */
function parse(spec) {
  if (!spec) return null;
  spec = spec.split('||')[0].replace(/"[^"]*"/g, '').trim();
  // some tags separate rules with commas: "Mo-Fr 12:00-22:00, Sa 10:00-16:00"
  spec = spec.replace(/(\d\d:\d\d)\s*,\s*(?=(?:Mo|Tu|We|Th|Fr|Sa|Su)\b)/g, '$1; ');
  if (spec === '24/7') return DAYS.map((_, d) => [d, 0, 1440]);
  const out = [];
  for (let rule of spec.split(';')) {
    rule = rule.trim();
    if (!rule) continue;
    const m = rule.match(/^((?:(?:Mo|Tu|We|Th|Fr|Sa|Su)(?:-(?:Mo|Tu|We|Th|Fr|Sa|Su))?\s*,?\s*)+)?\s*(.*)$/);
    let days = [0, 1, 2, 3, 4, 5, 6];
    if (m[1]) {
      days = [];
      for (const part of m[1].split(',').map((s) => s.trim()).filter(Boolean)) {
        const [a, b] = part.split('-').map((d) => DAYS.indexOf(d));
        if (b === undefined) days.push(a);
        else for (let d = a; ; d = (d + 1) % 7) { days.push(d); if (d === b) break; }
      }
    }
    const times = m[2].trim();
    // a later rule for the same days replaces earlier ones ("Sa 10:00-16:00" after "Mo-Su ...")
    for (let i = out.length - 1; i >= 0; i--) if (days.includes(out[i][0])) out.splice(i, 1);
    if (/^off|^closed/.test(times)) continue;
    for (const t of times.split(',')) {
      const r = t.trim().match(/^(\d\d):(\d\d)-(\d\d):(\d\d)/);
      if (!r) continue;
      const s = +r[1] * 60 + +r[2];
      let e = +r[3] * 60 + +r[4];
      if (e <= s) e += 1440;
      for (const d of days) out.push([d, s, e]);
    }
  }
  return out.length ? out : null;
}

function nyClock(date) {
  const p = new Intl.DateTimeFormat('en-US', { timeZone: TIME_ZONE, weekday: 'short', hour: 'numeric', minute: 'numeric', hourCycle: 'h23' }).formatToParts(date);
  const get = (t) => p.find((x) => x.type === t).value;
  return { day: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(get('weekday')), min: +get('hour') * 60 + +get('minute') };
}
const fmt = (min) => {
  min %= 1440;
  const h = Math.floor(min / 60), m = min % 60;
  if (min === 0) return 'midnight';
  return `${((h + 11) % 12) + 1}${m ? ':' + String(m).padStart(2, '0') : ''} ${h < 12 ? 'AM' : 'PM'}`;
};

/** { open, label, known } for a POI at a moment */
export function openState(poi, date = new Date()) {
  const known = !!poi.hours;
  const rules = parse(poi.hours) || parse(TYPICAL[poi.kind]) || parse('08:00-21:00');
  const { day, min } = nyClock(date);
  const prev = (day + 6) % 7;
  for (const [d, s, e] of rules) {
    if ((d === day && min >= s && min < e) || (d === prev && e > 1440 && min < e - 1440)) {
      return { open: true, known, label: e - s >= 1440 ? 'open 24 hours' : `open till ${fmt(e)}` };
    }
  }
  // next opening within the coming week
  for (let k = 0; k < 7; k++) {
    const d = (day + k) % 7;
    const next = rules.filter((r) => r[0] === d && (k > 0 || r[1] > min)).sort((a, b) => a[1] - b[1])[0];
    if (next) return { open: false, known, label: `closed · opens ${k === 0 ? '' : k === 1 ? 'tomorrow ' : DAYS[d] + ' '}${fmt(next[1])}` };
  }
  return { open: false, known, label: 'closed' };
}
