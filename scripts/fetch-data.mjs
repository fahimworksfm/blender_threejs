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

import { writeFile, readFile, mkdir } from 'node:fs/promises';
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
    if (name && (t.shop || t.amenity || t.leisure)) pois.push({ p, name, kind: t.shop || t.amenity || t.leisure, hours: t.opening_hours || null });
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
  // perimeter rows: stalls nosed into the lot's curb, wherever a 6 m driving lane in front of
  // them stays clear of other stalls and buildings (so they never sit in a real drive lane)
  for (let i = 0; i < lot.length; i++) {
    const p = lot[i], q = lot[(i + 1) % lot.length];
    const len = Math.hypot(q[0] - p[0], q[1] - p[1]);
    if (len < STALL_W * 2) continue;
    const ux = (q[0] - p[0]) / len, uy = (q[1] - p[1]) / len;
    let nx = -uy, ny = ux; // inward normal
    const mid = [(p[0] + q[0]) / 2 + nx, (p[1] + q[1]) / 2 + ny];
    if (!pointInPoly(mid, lot)) { nx = -nx; ny = -ny; }
    const ang = Math.atan2(uy, ux);
    const n = Math.floor(len / STALL_W);
    const off = (len - n * STALL_W) / 2;
    for (let k = 0; k < n; k++) {
      const s = off + STALL_W * (k + 0.5);
      const d0 = 0.5 + STALL_D / 2;
      const cx = p[0] + ux * s + nx * d0, cy = p[1] + uy * s + ny * d0;
      const corners = rectCorners(cx, cy, ang, STALL_W - 0.05, STALL_D);
      const lane = rectCorners(cx + nx * (STALL_D / 2 + 3), cy + ny * (STALL_D / 2 + 3), ang, STALL_W - 0.05, 6);
      if (!corners.every((c) => pointInPoly(c, lot) && distToPolyEdge(c, lot) > 0.2)) continue;
      if (!pointInPoly([cx + nx * (STALL_D / 2 + 3), cy + ny * (STALL_D / 2 + 3)], lot)) continue;
      if ([...corners, ...lane].some((c) => buildings.some((b) => pointInPoly(c, b.poly)))) continue;
      // OSM traces perimeter lanes a little close to the curb, so allow a tighter clearance here
      if ([...corners, [cx, cy]].some((c) => driveLines.some((l) => distToLine(c, l) < 1.8))) continue;
      if (rects.some((r) => obbOverlap(r, corners) || obbOverlap(r, lane))) continue;
      rects.push(corners);
      stalls.push({ c: [+cx.toFixed(2), +cy.toFixed(2)], a: +Math.atan2(-ny, -nx).toFixed(4), edge: true });
    }
  }

  // drop stalls skewed off the lot's grid (aisle bends produce a few odd rotated ones)
  {
    const q = (a) => ((a % (Math.PI / 2)) + Math.PI / 2) % (Math.PI / 2);
    const sorted = stalls.map((s) => q(s.a)).sort((x, y) => x - y);
    const grid = sorted[Math.floor(sorted.length / 2)];
    const off = (s) => { const d = Math.abs(q(s.a) - grid); return Math.min(d, Math.PI / 2 - d); };
    const keep = stalls.filter((s) => s.edge || off(s) < (8 * Math.PI) / 180); // curb rows follow their curb
    stalls.length = 0; stalls.push(...keep);
  }
  // drop lone stalls left over at aisle bends: real stalls come in rows
  const angDiff = (p, q) => Math.abs(Math.atan2(Math.sin(p - q), Math.cos(p - q)));
  for (let pass = 0; pass < 2; pass++) {
    const keep = stalls.filter((s) => stalls.some((o) => o !== s && angDiff(o.a, s.a) < 0.15 && Math.hypot(o.c[0] - s.c[0], o.c[1] - s.c[1]) < STALL_W + 0.4));
    stalls.length = 0; stalls.push(...keep);
  }
  // stable ids: sort by position
  stalls.sort((p, q) => (Math.round(q.c[1] / 3) - Math.round(p.c[1] / 3)) || p.c[0] - q.c[0]);
  stalls.forEach((s, i) => { s.id = `${spot.id}-${String(i + 1).padStart(3, '0')}`; delete s.edge; });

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
  // street lamps: arm points at the nearest street (NYC mast arms reach out over the roadway)
  const streetLamps = lamps.filter((l) => !pointInPoly(l.p, lot)).map((l) => {
    let best = null, bd = Infinity;
    for (const r of roads) {
      if (r.kind === 'sidewalk') continue;
      for (let i = 1; i < r.line.length; i++) {
        const [ax, ay] = r.line[i - 1], [bx, by] = r.line[i];
        const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy || 1;
        const t = Math.max(0, Math.min(1, ((l.p[0] - ax) * dx + (l.p[1] - ay) * dy) / l2));
        const q = [ax + t * dx, ay + t * dy], d = Math.hypot(q[0] - l.p[0], q[1] - l.p[1]);
        if (d < bd) { bd = d; best = q; }
      }
    }
    const ang = best && bd > 0.5 ? Math.atan2(best[1] - l.p[1], best[0] - l.p[0]) : Math.PI / 2;
    return [...l.p, +ang.toFixed(3)];
  });
  // OSM rarely maps NYC street lights; they stand about every 30 m, staggered on both curbs
  for (const r of roads) {
    if (!['trunk', 'primary', 'secondary', 'tertiary', 'residential', 'unclassified'].includes(r.kind)) continue;
    let walked = 0, side = 1;
    for (let i = 1; i < r.line.length; i++) {
      const [ax, ay] = r.line[i - 1], [bx, by] = r.line[i];
      const len = Math.hypot(bx - ax, by - ay);
      if (!len) continue;
      const ux = (bx - ax) / len, uy = (by - ay) / len;
      for (let s = (32 - (walked % 32)) % 32; s < len; s += 32) {
        side = -side;
        const off = r.w / 2 + 0.7;
        const p = [ax + ux * s - uy * off * side, ay + uy * s + ux * off * side];
        if (Math.hypot(p[0], p[1]) > RADIUS) continue;
        if (pointInPoly(p, lot) || distToPolyEdge(p, lot) < 2) continue;
        if (buildings.some((b) => pointInPoly(p, b.poly))) continue;
        if (streetLamps.some((l) => Math.hypot(l[0] - p[0], l[1] - p[1]) < 14)) continue;
        // the lamp stands at +normal*side, so its arm points back along -normal*side, over the road
        streetLamps.push([+p[0].toFixed(2), +p[1].toFixed(2), +Math.atan2(-ux * side, uy * side).toFixed(3)]);
      }
      walked += len;
    }
  }

  // 5. aerial photo (NYS orthoimagery, ~10 cm/px): exported in Web Mercator, then its exact
  //    returned extent is converted back to our local metres so the photo lines up with the data
  const imagery = await fetchImagery(spot.id, lat0, lon0, P);

  // 6. street trees (NYC Parks Forestry Tree Points, live trees only)
  const tw = `within_circle(location, ${lat0}, ${lon0}, ${IMG_R}) AND tpstructure = 'Full'`;
  const treeRows = await getJSON(`https://data.cityofnewyork.us/resource/hn5i-inap.json?$limit=5000&$select=location,dbh,genusspecies&$where=${encodeURIComponent(tw)}`);
  const trees = treeRows
    .filter((t) => t.location)
    .map((t) => ({ p: P(t.location.coordinates), dbh: Math.max(3, Math.min(40, +t.dbh || 8)), sp: (t.genusspecies || '').split(' - ').pop() }));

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
    streetLamps,  // [x, y, arm direction (radians from east)]
    pois,
    trees,
    imagery,
    attribution: '© OpenStreetMap contributors (ODbL) · NYC Planimetric Database & Street Trees (NYC Open Data) · Aerial imagery: NYS ITS GIS Program Office',
    generated: new Date().toISOString().slice(0, 10),
  };
  await mkdir('public/data', { recursive: true });
  await writeFile(`public/data/${spot.id}.json`, JSON.stringify(out));
  console.log(`${spot.id}: lot ${out.lot.area_m2} m², ${stalls.length} stalls, ${aisles.length} aisles, ${buildings.length} buildings, ${roads.length} roads, ${out.poles.length} poles, ${pois.length} pois, ${trees.length} trees, photo ${imagery.year}`);
}

// ---------- aerial imagery ----------
const IMG_R = 240; // metres each side of the lot centre
const EARTH = 6378137;
const toMerc = (lon, lat) => [EARTH * (lon * Math.PI) / 180, EARTH * Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360))];
const fromMerc = (x, y) => [((x / EARTH) * 180) / Math.PI, ((2 * Math.atan(Math.exp(y / EARTH)) - Math.PI / 2) * 180) / Math.PI];

async function fetchImagery(id, lat0, lon0, P) {
  // raw photos live in imagery/ (not committed); blender/build_scene.py paints the parked
  // cars out and writes the copies the app uses to public/textures/
  const metaPath = `imagery/${id}.json`;
  if (!process.env.REFRESH_IMAGERY) {
    try {
      const cached = JSON.parse(await readFile(metaPath, 'utf8'));
      if (Math.abs(cached.lat0 - lat0) < 1e-9 && Math.abs(cached.lon0 - lon0) < 1e-9) return cached.imagery;
    } catch {}
  }
  const k = 111320 * Math.cos((lat0 * Math.PI) / 180);
  const [x0, y0] = toMerc(lon0 - IMG_R / k, lat0 - IMG_R / 110540);
  const [x1, y1] = toMerc(lon0 + IMG_R / k, lat0 + IMG_R / 110540);
  // NYC's spring 2024 leaf-off flight (6-inch source). Bump the year when a newer NYC flight is published.
  const year = '2024';
  const base = `https://orthos.its.ny.gov/arcgis/rest/services/wms/${year}/MapServer`;
  const sizes = { '4k': 4096 }; // the 2k phone copy is made from this by the Blender step
  let extent;
  await mkdir('imagery', { recursive: true });
  for (const [tag, px] of Object.entries(sizes)) {
    const q = new URLSearchParams({ bbox: [x0, y0, x1, y1].join(','), bboxSR: 3857, imageSR: 3857, size: `${px},${px}`, format: 'jpg', compressionQuality: tag === '4k' ? 82 : 85, f: 'json' });
    const meta = await getJSON(`${base}/export?${q}`);
    if (!meta.href) throw new Error('imagery export failed: ' + JSON.stringify(meta).slice(0, 200));
    const img = await fetch(meta.href.replace(/^http:/, 'https:'));
    if (!img.ok) throw new Error(`imagery download ${img.status}`);
    await writeFile(`imagery/${id}-${tag}.jpg`, Buffer.from(await img.arrayBuffer()));
    if (meta.width !== px || meta.height !== px) console.warn(`  ${tag}: server returned ${meta.width}x${meta.height}`);
    extent = meta.extent; // same for both sizes
  }
  const [lonA, latA] = fromMerc(extent.xmin, extent.ymin);
  const [lonB, latB] = fromMerc(extent.xmax, extent.ymax);
  const a = P([lonA, latA]), b = P([lonB, latB]);
  const imagery = { year, src: `textures/${id}`, x0: a[0], y0: a[1], x1: b[0], y1: b[1] };
  await writeFile(metaPath, JSON.stringify({ lat0, lon0, imagery }));
  return imagery;
}


for (const s of SPOTS) await buildSpot(s);
