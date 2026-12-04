// Fetches real map data for each hangout spot and writes public/data/<id>.json
//
//   Lot outline ......... NYC Planimetric Database: Parking Lot (NYC Open Data, 7cgt-uhhz)
//   Everything else ..... OpenStreetMap (buildings + heights, streets, parking aisles,
//                         street lamps, shops)  © OpenStreetMap contributors, ODbL
//
// Stalls are not mapped in either source, so they are laid out along the real
// (imagery-traced) OSM parking aisles: 2.7 m x 5.5 m, perpendicular to the aisle,
// clipped to the surveyed lot outline. Their ids are stable so claims survive re-runs.
//
// Usage: node scripts/fetch-data.mjs        (behind a proxy: NODE_USE_ENV_PROXY=1)

import { writeFile, mkdir } from 'node:fs/promises';
import { SPOTS } from '../src/spots.js';

const RADIUS = 190; // metres of surroundings to keep around the lot
const STALL_W = 2.7, STALL_D = 5.5, AISLE_HALF = 3.4;

async function getJSON(url) {
  for (let i = 0; i < 4; i++) {
    try {
      const r = await fetch(url, { headers: { 'User-Agent': 'the-spot-map-builder/1.0' } });
      if (!r.ok) throw new Error(`${r.status} ${url}`);
      return await r.json();
    } catch (e) {
      if (i === 3) throw e;
      await new Promise((res) => setTimeout(res, 2000 * (i + 1)));
    }
  }
}

// ---------- geometry helpers (local metres: x = east, y = north) ----------
const projector = (lat0, lon0) => ([lon, lat]) => [
  +((lon - lon0) * 111320 * Math.cos((lat0 * Math.PI) / 180)).toFixed(2),
  +((lat - lat0) * 110540).toFixed(2),
];
function pointInPoly([x, y], poly) {
  let c = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c;
  }
  return c;
}
function distToSeg([px, py], [ax, ay], [bx, by]) {
  const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
  let t = l2 ? ((px - ax) * dx + (py - ay) * dy) / l2 : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}
function distToLine(p, line) {
  let d = Infinity;
  for (let i = 1; i < line.length; i++) d = Math.min(d, distToSeg(p, line[i - 1], line[i]));
  return d;
}
function distToPolyEdge(p, poly) {
  return distToLine(p, [...poly, poly[0]]);
}
function area(poly) {
  let a = 0;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) a += (poly[j][0] + poly[i][0]) * (poly[j][1] - poly[i][1]);
  return Math.abs(a / 2);
}
function centroid(poly) {
  let x = 0, y = 0;
  for (const p of poly) { x += p[0]; y += p[1]; }
  return [x / poly.length, y / poly.length];
}
function rectCorners(cx, cy, ang, w, d) {
  const c = Math.cos(ang), s = Math.sin(ang);
  // local u along aisle (width), v across (depth)
  return [[-w / 2, -d / 2], [w / 2, -d / 2], [w / 2, d / 2], [-w / 2, d / 2]].map(([u, v]) => [cx + u * c - v * s, cy + u * s + v * c]);
}
function obbOverlap(a, b) {
  for (const poly of [a, b]) {
    for (let i = 0; i < 4; i++) {
      const [x1, y1] = poly[i], [x2, y2] = poly[(i + 1) % 4];
      const nx = y2 - y1, ny = x1 - x2;
      const pa = a.map(([x, y]) => x * nx + y * ny), pb = b.map(([x, y]) => x * nx + y * ny);
      if (Math.max(...pa) <= Math.min(...pb) + 1e-6 || Math.max(...pb) <= Math.min(...pa) + 1e-6) return false;
    }
  }
  return true;
}
const round = (pts) => pts.map(([x, y]) => [+x.toFixed(2), +y.toFixed(2)]);

// ---------- OSM ----------
const ROAD_WIDTH = { trunk: 22, primary: 20, secondary: 15, tertiary: 13, residential: 10, unclassified: 10, service: 6, living_street: 7 };

function parseHeight(t) {
  if (t.height) return parseFloat(t.height);
  if (t['building:levels']) return parseFloat(t['building:levels']) * 3.2;
  return 6;
}

async function buildSpot(spot) {
  // 1. surveyed lot outline from NYC Open Data
  const where = `intersects(the_geom, 'POINT(${spot.lon} ${spot.lat})')`;
  const nyc = await getJSON(`https://data.cityofnewyork.us/resource/7cgt-uhhz.geojson?$where=${encodeURIComponent(where)}`);
  if (!nyc.features?.length) throw new Error(`No NYC lot at ${spot.id}`);
  const lotLL = nyc.features[0].geometry.coordinates[0][0];
  // origin = lot centroid
  const lon0 = lotLL.reduce((s, p) => s + p[0], 0) / lotLL.length;
  const lat0 = lotLL.reduce((s, p) => s + p[1], 0) / lotLL.length;
  const P = projector(lat0, lon0);
  let lot = lotLL.map(P);
  if (lot.length > 1 && lot[0][0] === lot.at(-1)[0] && lot[0][1] === lot.at(-1)[1]) lot.pop();

  // 2. OSM around it
  const dLat = RADIUS / 110540, dLon = RADIUS / (111320 * Math.cos((lat0 * Math.PI) / 180));
  const bbox = [lon0 - dLon, lat0 - dLat, lon0 + dLon, lat0 + dLat].map((v) => v.toFixed(6)).join(',');
  const osm = await getJSON(`https://api.openstreetmap.org/api/0.6/map.json?bbox=${bbox}`);
  const nodes = new Map();
  const ways = [];
  for (const e of osm.elements) {
    if (e.type === 'node') nodes.set(e.id, e);
    else if (e.type === 'way') ways.push(e);
  }
  const wayPts = (w) => w.nodes.filter((id) => nodes.has(id)).map((id) => P([nodes.get(id).lon, nodes.get(id).lat]));
  const near = (pts) => pts.some(([x, y]) => Math.abs(x) < RADIUS && Math.abs(y) < RADIUS);

  const buildings = [], roads = [], aisles = [], lamps = [], pois = [];
  for (const w of ways) {
    const t = w.tags || {};
    let pts = wayPts(w);
    if (pts.length < 2 || !near(pts)) continue;
    const closed = w.nodes[0] === w.nodes.at(-1);
    if (t.building && closed) {
      pts.pop();
      if (pts.length < 3) continue;
      buildings.push({ id: w.id, poly: round(pts), h: +parseHeight(t).toFixed(1), name: t.name || null, kind: t.shop || t.amenity || t.building });
    } else if (t.highway) {
      const inLot = pts.filter((p) => pointInPoly(p, lot)).length >= Math.max(1, pts.length / 2);
      if (t.service === 'parking_aisle' || (t.highway === 'service' && inLot)) {
        aisles.push({ id: w.id, line: round(pts), inLot });
      } else if (ROAD_WIDTH[t.highway]) {
        roads.push({ id: w.id, line: round(pts), w: ROAD_WIDTH[t.highway], name: t.name || null, kind: t.highway, lanes: +t.lanes || null, oneway: t.oneway === 'yes' });
      } else if (t.highway === 'footway' && t.footway === 'sidewalk') {
        roads.push({ id: w.id, line: round(pts), w: 2.5, name: null, kind: 'sidewalk' });
      }
    }
  }
  for (const n of nodes.values()) {
    const t = n.tags;
    if (!t) continue;
    const p = P([n.lon, n.lat]);
    if (Math.abs(p[0]) > RADIUS || Math.abs(p[1]) > RADIUS) continue;
    if (t.highway === 'street_lamp') lamps.push({ p, src: 'osm' });
    const name = t.name || t.brand;
    if (name && (t.shop || t.amenity || t.leisure)) pois.push({ p, name, kind: t.shop || t.amenity || t.leisure });
  }
  // POI nodes sitting inside a building name that building (if unnamed)
  for (const poi of pois) {
    const b = buildings.find((b) => pointInPoly(poi.p, b.poly));
    if (b) { poi.building = b.id; if (!b.name) b.name = poi.name; }
  }

  // 3. stalls along aisles
  const driveLines = aisles.map((a) => a.line);
  const stalls = [];
  const rects = [];
  for (const a of aisles) {
    for (let i = 1; i < a.line.length; i++) {
      const [ax, ay] = a.line[i - 1], [bx, by] = a.line[i];
      const len = Math.hypot(bx - ax, by - ay);
      if (len < STALL_W) continue;
      const ux = (bx - ax) / len, uy = (by - ay) / len;
      const ang = Math.atan2(uy, ux);
      const n = Math.floor(len / STALL_W);
      const off = (len - n * STALL_W) / 2;
      for (const side of [1, -1]) {
        const nx = -uy * side, ny = ux * side;
        for (let k = 0; k < n; k++) {
          const s = off + STALL_W * (k + 0.5);
          const cx = ax + ux * s + nx * (AISLE_HALF + STALL_D / 2);
          const cy = ay + uy * s + ny * (AISLE_HALF + STALL_D / 2);
          const corners = rectCorners(cx, cy, ang, STALL_W, STALL_D);
          if (!corners.every((c) => pointInPoly(c, lot) && distToPolyEdge(c, lot) > 0.3)) continue;
          if (corners.some((c) => buildings.some((b) => pointInPoly(c, b.poly)))) continue;
          if ([...corners, [cx, cy]].some((c) => driveLines.some((l) => distToLine(c, l) < AISLE_HALF - 0.05))) continue;
          if (rects.some((r) => obbOverlap(r, corners))) continue;
          rects.push(corners);
          // nose = end of the stall away from the aisle; car faces nose when pulled in
          stalls.push({ c: [+cx.toFixed(2), +cy.toFixed(2)], a: +(ang + (side > 0 ? Math.PI / 2 : -Math.PI / 2)).toFixed(4) });
        }
      }
    }
  }
  // drop lone stalls left over at aisle bends: real stalls come in rows
  const angDiff = (p, q) => Math.abs(Math.atan2(Math.sin(p - q), Math.cos(p - q)));
  for (let pass = 0; pass < 2; pass++) {
    const keep = stalls.filter((s) => stalls.some((o) => o !== s && angDiff(o.a, s.a) < 0.15 && Math.hypot(o.c[0] - s.c[0], o.c[1] - s.c[1]) < STALL_W + 0.4));
    stalls.length = 0; stalls.push(...keep);
  }
  // stable ids: sort by position
  stalls.sort((p, q) => (Math.round(q.c[1] / 3) - Math.round(p.c[1] / 3)) || p.c[0] - q.c[0]);
  stalls.forEach((s, i) => (s.id = `${spot.id}-${String(i + 1).padStart(3, '0')}`));

  // 4. lot light poles: OSM lamps + poles spaced along the aisles (lots this size are lit every ~30 m)
  const poles = lamps.filter((l) => pointInPoly(l.p, lot));
  for (const a of aisles.filter((a) => a.inLot)) {
    for (let i = 1; i < a.line.length; i++) {
      const [ax, ay] = a.line[i - 1], [bx, by] = a.line[i];
      const len = Math.hypot(bx - ax, by - ay);
      for (let s = 12; s < len - 6; s += 30) {
        const p = [ax + ((bx - ax) * s) / len, ay + ((by - ay) * s) / len];
        // put the pole on the island between stall rows, if any
        const q = [p[0] - ((by - ay) / len) * (AISLE_HALF + STALL_D + 0.3), p[1] + ((bx - ax) / len) * (AISLE_HALF + STALL_D + 0.3)];
        const spotP = pointInPoly(q, lot) ? q : p;
        if (poles.every((l) => Math.hypot(l.p[0] - spotP[0], l.p[1] - spotP[1]) > 18)) poles.push({ p: round([spotP])[0], src: 'est' });
      }
    }
  }
  const streetLamps = lamps.filter((l) => !pointInPoly(l.p, lot));

  const out = {
    id: spot.id,
    name: spot.name,
    place: spot.place,
    address: spot.address,
    origin: { lat: +lat0.toFixed(7), lon: +lon0.toFixed(7) },
    pin: P([spot.lon, spot.lat]),
    lot: { poly: round(lot), area_m2: Math.round(area(lot)) },
    stalls,
    aisles: aisles.map((a) => a.line),
    roads,
    buildings,
    poles: poles.map((l) => l.p),
    streetLamps: streetLamps.map((l) => l.p),
    pois,
    attribution: '© OpenStreetMap contributors (ODbL) · NYC Planimetric Database (NYC Open Data)',
    generated: new Date().toISOString().slice(0, 10),
  };
  await mkdir('public/data', { recursive: true });
  await writeFile(`public/data/${spot.id}.json`, JSON.stringify(out));
  console.log(`${spot.id}: lot ${out.lot.area_m2} m², ${stalls.length} stalls, ${aisles.length} aisles, ${buildings.length} buildings, ${roads.length} roads, ${out.poles.length} poles, ${pois.length} pois`);
}

for (const s of SPOTS) await buildSpot(s);
