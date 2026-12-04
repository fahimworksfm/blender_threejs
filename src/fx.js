// Living-city effects: real weather, street traffic, LaGuardia arrivals, the Manhattan
// skyline on the horizon, and exhaust / breath puffs on cold nights.
import * as THREE from 'three';

const DEG = Math.PI / 180;
// local metres from lat/lon, same projection as the data pipeline (x = east, y = north)
export function localXY(origin, lat, lon) {
  return [(lon - origin.lon) * 111320 * Math.cos(origin.lat * DEG), (lat - origin.lat) * 110540];
}
const V = (x, y, h = 0) => new THREE.Vector3(x, h, -y);
function rng(seed) {
  let s = seed >>> 0 || 1;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
}

// ------------------------------------------------------------------ weather
/**
 * Current conditions at LaGuardia (KLGA), from the National Weather Service: the airport is
 * about a mile from the Big Lot. Returns { kind: clear|cloudy|rain|snow|fog, intensity 0..1,
 * tempC, text }. ?weather=rain|snow|fog|cloudy|clear overrides it for previews.
 */
export async function fetchWeather() {
  const force = new URLSearchParams(location.search).get('weather');
  if (force) return { kind: force, intensity: 0.8, tempC: force === 'snow' ? -2 : 6, text: force, forced: true };
  const cached = JSON.parse(sessionStorage.getItem('spot-wx') || 'null');
  if (cached && Date.now() - cached.at < 15 * 60e3) return cached.wx;
  try {
    const r = await fetch('https://api.weather.gov/stations/KLGA/observations/latest', { headers: { Accept: 'application/geo+json' } });
    if (!r.ok) throw new Error(r.status);
    const p = (await r.json()).properties;
    const text = p.textDescription || '';
    const t = text.toLowerCase();
    let kind = 'clear';
    if (/snow|flurr|sleet|ice pellets|freezing/.test(t)) kind = 'snow';
    else if (/rain|drizzle|shower|thunder/.test(t)) kind = 'rain';
    else if (/fog|mist/.test(t)) kind = 'fog';
    else if (/overcast|cloudy|haze/.test(t)) kind = 'cloudy';
    const intensity = /heavy/.test(t) ? 1 : /light/.test(t) ? 0.45 : 0.7;
    const wx = { kind, intensity, tempC: p.temperature?.value ?? null, text };
    sessionStorage.setItem('spot-wx', JSON.stringify({ at: Date.now(), wx }));
    return wx;
  } catch {
    return { kind: 'clear', intensity: 0, tempC: null, text: '' };
  }
}

const RAIN_VERT = /* glsl */ `
  attribute vec4 seed; uniform float uTime; uniform vec3 uCenter; uniform float uR; uniform float uH; uniform float uSpeed;
  varying float vA;
  void main() {
    float fall = mod(seed.y * uH - uTime * uSpeed * (0.85 + 0.3 * seed.w), uH);
    vec3 p = vec3(uCenter.x + (fract(seed.x - uCenter.x / (2.0 * uR)) - 0.5) * 2.0 * uR,
                  fall,
                  uCenter.z + (fract(seed.z - uCenter.z / (2.0 * uR)) - 0.5) * 2.0 * uR);
    // second vertex of each streak sits a little higher (motion blur)
    p.y += position.y * 0.45 * uSpeed / 9.0;
    p.x += position.y * 0.06;
    vA = position.y > 0.5 ? 0.0 : 1.0;
    gl_Position = projectionMatrix * viewMatrix * vec4(p, 1.0);
  }`;
const RAIN_FRAG = /* glsl */ `
  uniform vec3 uColor; uniform float uOpacity; varying float vA;
  void main() { gl_FragColor = vec4(uColor, uOpacity * (0.35 + 0.65 * vA)); }`;
const SNOW_VERT = /* glsl */ `
  attribute vec4 seed; uniform float uTime; uniform vec3 uCenter; uniform float uR; uniform float uH; uniform float uPx;
  void main() {
    float fall = mod(seed.y * uH - uTime * (0.9 + 0.5 * seed.w), uH);
    vec3 p = vec3(uCenter.x + (fract(seed.x - uCenter.x / (2.0 * uR)) - 0.5) * 2.0 * uR, fall,
                  uCenter.z + (fract(seed.z - uCenter.z / (2.0 * uR)) - 0.5) * 2.0 * uR);
    p.x += sin(uTime * 0.7 + seed.w * 30.0) * 0.6;
    p.z += cos(uTime * 0.5 + seed.x * 40.0) * 0.6;
    vec4 mv = viewMatrix * vec4(p, 1.0);
    gl_Position = projectionMatrix * mv;
    gl_PointSize = uPx * (0.6 + seed.w) * 0.07 / -mv.z * 300.0;
  }`;
const SNOW_FRAG = /* glsl */ `
  uniform vec3 uColor; uniform float uOpacity;
  void main() { float d = length(gl_PointCoord - 0.5); gl_FragColor = vec4(uColor, uOpacity * smoothstep(0.5, 0.15, d)); }`;

export class Precipitation {
  constructor(phone) {
    this.group = new THREE.Group();
    const n = phone ? 2600 : 7000;
    const seeds = new Float32Array(n * 4);
    const r = rng(42);
    for (let i = 0; i < n * 4; i++) seeds[i] = r();
    const uni = () => ({
      uTime: { value: 0 }, uCenter: { value: new THREE.Vector3() }, uR: { value: 45 }, uH: { value: 45 },
      uSpeed: { value: 9 }, uPx: { value: phone ? 1.6 : 2.2 }, uColor: { value: new THREE.Color(0xb8c4d4) }, uOpacity: { value: 0.35 },
    });
    // rain: line segments (two vertices per drop, same seed)
    const rg = new THREE.BufferGeometry();
    const pos = new Float32Array(n * 6);
    for (let i = 0; i < n; i++) pos[i * 6 + 4] = 1; // second vertex: y = 1
    rg.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    const rs = new Float32Array(n * 8);
    for (let i = 0; i < n; i++) for (let k = 0; k < 2; k++) rs.set(seeds.subarray(i * 4, i * 4 + 4), i * 8 + k * 4);
    rg.setAttribute('seed', new THREE.BufferAttribute(rs, 4));
    this.rain = new THREE.LineSegments(rg, new THREE.ShaderMaterial({ vertexShader: RAIN_VERT, fragmentShader: RAIN_FRAG, uniforms: uni(), transparent: true, depthWrite: false }));
    // snow: points
    const sg = new THREE.BufferGeometry();
    sg.setAttribute('position', new THREE.BufferAttribute(new Float32Array(n * 3), 3));
    sg.setAttribute('seed', new THREE.BufferAttribute(seeds, 4));
    this.snow = new THREE.Points(sg, new THREE.ShaderMaterial({ vertexShader: SNOW_VERT, fragmentShader: SNOW_FRAG, uniforms: uni(), transparent: true, depthWrite: false }));
    for (const o of [this.rain, this.snow]) { o.frustumCulled = false; o.visible = false; o.renderOrder = 5; }
    this.snow.material.uniforms.uColor.value.set(0xffffff);
    this.group.add(this.rain, this.snow);
  }
  set(kind, intensity, night) {
    this.rain.visible = kind === 'rain';
    this.snow.visible = kind === 'snow';
    const ru = this.rain.material.uniforms;
    ru.uOpacity.value = (night > 0.5 ? 0.22 : 0.3) * (0.5 + intensity * 0.6);
    ru.uColor.value.set(night > 0.5 ? 0xd9c2a0 : 0xb8c4d4); // lamp-lit drops at night
    this.rain.geometry.setDrawRange(0, Math.floor(this.rain.geometry.attributes.position.count * (0.35 + 0.65 * intensity)));
    this.snow.material.uniforms.uOpacity.value = 0.85;
    this.snow.geometry.setDrawRange(0, Math.floor(this.snow.geometry.attributes.position.count * (0.3 + 0.7 * intensity)));
  }
  update(t, center, dist) {
    for (const o of [this.rain, this.snow]) {
      if (!o.visible) continue;
      const u = o.material.uniforms;
      u.uTime.value = t;
      u.uCenter.value.copy(center);
      u.uR.value = THREE.MathUtils.clamp(dist * 0.6, 25, 90);
      u.uH.value = THREE.MathUtils.clamp(dist * 0.7, 25, 90);
    }
  }
}

// ------------------------------------------------------------------ glow sprites
let glowTex;
export function glowTexture() {
  if (glowTex) return glowTex;
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const g = c.getContext('2d');
  const gr = g.createRadialGradient(32, 32, 0, 32, 32, 32);
  gr.addColorStop(0, 'rgba(255,255,255,1)');
  gr.addColorStop(0.2, 'rgba(255,255,255,0.6)');
  gr.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = gr;
  g.fillRect(0, 0, 64, 64);
  glowTex = new THREE.CanvasTexture(c);
  return glowTex;
}
/** headlight beam on the road: a soft cone, drawn additively */
let beamTex;
function beamTexture() {
  if (beamTex) return beamTex;
  const W = 64, H = 128, px = new Uint8Array(W * H * 4);
  for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) {
    const v = j / H, u = (i + 0.5) / W - 0.5;
    const spread = 0.12 + v * 0.38;
    const a = Math.max(0, 1 - Math.abs(u) / spread) * Math.pow(1 - v, 1.4) * Math.min(1, v * 8);
    const k = (j * W + i) * 4;
    px[k] = 255; px[k + 1] = 236; px[k + 2] = 200; px[k + 3] = a * 255;
  }
  beamTex = new THREE.DataTexture(px, W, H, THREE.RGBAFormat);
  beamTex.magFilter = beamTex.minFilter = THREE.LinearFilter;
  beamTex.needsUpdate = true;
  return beamTex;
}
export function headlightBeam() {
  // lies on the ground in front of a car whose front is +X (beam runs along +X)
  const g = new THREE.PlaneGeometry(14, 7).rotateZ(-Math.PI / 2).rotateX(-Math.PI / 2).translate(9.3, 0.04, 0);
  const m = new THREE.MeshBasicMaterial({ map: beamTexture(), transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, opacity: 0.55, toneMapped: false });
  const mesh = new THREE.Mesh(g, m);
  mesh.renderOrder = 2;
  return mesh;
}

// ------------------------------------------------------------------ traffic
const CAR_COLORS = [0xe9e9e9, 0x1b1b1d, 0x8a8f96, 0x5a5e64, 0xb5b8bc, 0x7a1d1d, 0x1f3f7a, 0x2b2b30, 0xd8d3c8, 0x3a4a3a];
const DRIVEN = new Set(['primary', 'secondary', 'tertiary', 'residential', 'trunk', 'unclassified', 'primary_link', 'secondary_link']);

export class Traffic {
  constructor(data, templates, phone, patch) {
    this.group = new THREE.Group();
    const roads = data.roads.filter((r) => DRIVEN.has(r.kind) && r.line.length > 1).map((r) => {
      const seg = [];
      let L = 0;
      for (let i = 1; i < r.line.length; i++) {
        const [x0, y0] = r.line[i - 1], [x1, y1] = r.line[i];
        const l = Math.hypot(x1 - x0, y1 - y0);
        seg.push({ x0, y0, dx: (x1 - x0) / l, dy: (y1 - y0) / l, s0: L, l });
        L += l;
      }
      return { ...r, seg, L };
    }).filter((r) => r.L > 30);
    const r = rng(7);
    const cars = [];
    const budget = phone ? 18 : 42;
    const total = roads.reduce((a, b) => a + b.L * (b.kind === 'residential' ? 0.5 : 1), 0);
    for (const road of roads) {
      const n = Math.round((road.L * (road.kind === 'residential' ? 0.5 : 1) * budget) / total);
      for (let i = 0; i < n; i++) {
        const dir = road.oneway || r() < 0.5 ? 1 : -1;
        const lanes = road.oneway ? 1 : 2;
        cars.push({
          road, dir, s: r() * road.L,
          speed: (road.kind === 'residential' ? 6.5 : 10) * (0.8 + r() * 0.4),
          off: road.oneway ? (r() - 0.5) * (road.w * 0.3) : dir * road.w / (2 * lanes) * 0.9,
          kind: r() < 0.3 ? 'suv' : 'sedan',
          color: CAR_COLORS[Math.floor(r() * CAR_COLORS.length)],
          pause: 0,
        });
      }
    }
    this.cars = cars;
    // one InstancedMesh per part of each car template
    this.parts = [];
    for (const kind of ['sedan', 'suv']) {
      const list = cars.filter((c) => c.kind === kind);
      if (!list.length) continue;
      const tpl = templates[kind];
      tpl.updateMatrixWorld(true);
      tpl.traverse((o) => {
        if (!o.isMesh) return;
        let mat = o.material.clone();
        patch?.(mat);
        if (mat.name === 'Headlight' || mat.name === 'Taillight') this.lights = (this.lights || []).concat(mat);
        const inst = new THREE.InstancedMesh(o.geometry, mat, list.length);
        if (mat.name === 'Paint') list.forEach((c, i) => inst.setColorAt(i, new THREE.Color(c.color)));
        inst.castShadow = true;
        inst.frustumCulled = false;
        this.parts.push({ inst, local: o.matrixWorld.clone(), list });
        this.group.add(inst);
      });
    }
    // headlight beams (night)
    const beam = headlightBeam();
    this.beams = new THREE.InstancedMesh(beam.geometry, beam.material, cars.length);
    this.beams.frustumCulled = false;
    this.beams.renderOrder = 2;
    this.group.add(this.beams);
    this.m = new THREE.Matrix4();
    this.q = new THREE.Quaternion();
    this.up = new THREE.Vector3(0, 1, 0);
    this.p = new THREE.Vector3();
    this.one = new THREE.Vector3(1, 1, 1);
  }
  setNight(n) {
    for (const m of this.lights || []) m.emissiveIntensity = THREE.MathUtils.lerp(0.3, 4, n);
    this.beams.visible = n > 0.35;
    this.beams.material.opacity = 0.45 * n;
  }
  update(dt) {
    const mats = new Map();
    for (const c of this.cars) {
      c.s += c.speed * dt * c.dir;
      const L = c.road.L;
      if (c.s > L) c.s -= L;
      if (c.s < 0) c.s += L;
      const seg = c.road.seg.find((g) => c.s >= g.s0 && c.s <= g.s0 + g.l) || c.road.seg.at(-1);
      const t = c.s - seg.s0;
      // right-hand traffic: offset to the right of the direction of travel
      const nx = seg.dy * c.dir, ny = -seg.dx * c.dir;
      const x = seg.x0 + seg.dx * t + nx * Math.abs(c.off) * Math.sign(c.off * c.dir || 1);
      const y = seg.y0 + seg.dy * t + ny * Math.abs(c.off) * Math.sign(c.off * c.dir || 1);
      const yaw = Math.atan2(seg.dy * c.dir, seg.dx * c.dir);
      this.q.setFromAxisAngle(this.up, yaw);
      this.p.set(x, 0, -y);
      mats.set(c, this.m.compose(this.p, this.q, this.one).clone());
    }
    for (const part of this.parts) {
      part.list.forEach((c, i) => part.inst.setMatrixAt(i, this.m.multiplyMatrices(mats.get(c), part.local)));
      part.inst.instanceMatrix.needsUpdate = true;
    }
    if (this.beams.visible) {
      this.cars.forEach((c, i) => this.beams.setMatrixAt(i, mats.get(c)));
      this.beams.instanceMatrix.needsUpdate = true;
    }
  }
}

// ------------------------------------------------------------------ LaGuardia arrivals
// Runway 4 at LGA: threshold and true heading. Arrivals on a 3° glide path pass right over
// East Elmhurst, a couple of hundred feet up by the time they cross the Big Lot.
const LGA_RWY4 = { lat: 40.7695, lon: -73.8842, heading: 31 };

function airliner() {
  const g = new THREE.Group();
  const white = new THREE.MeshStandardMaterial({ color: 0xe8eaee, roughness: 0.45, metalness: 0.3 });
  const grey = new THREE.MeshStandardMaterial({ color: 0x9aa0a8, roughness: 0.5, metalness: 0.5 });
  const tail = new THREE.MeshStandardMaterial({ color: 0x1d3a6e, roughness: 0.5 });
  const fus = new THREE.Mesh(new THREE.CapsuleGeometry(1.95, 31, 6, 16).rotateZ(Math.PI / 2), white);
  const wing = new THREE.Mesh(new THREE.BoxGeometry(5.5, 0.35, 34), grey);
  wing.position.set(1, -0.7, 0);
  wing.rotation.y = 0.0;
  const hs = new THREE.Mesh(new THREE.BoxGeometry(3.2, 0.25, 12), grey);
  hs.position.set(-15.5, 0.6, 0);
  const vs = new THREE.Mesh(new THREE.BoxGeometry(4.5, 7, 0.3), tail);
  vs.position.set(-15, 4.2, 0);
  vs.rotation.z = -0.35;
  g.add(fus, wing, hs, vs);
  for (const s of [-1, 1]) {
    const eng = new THREE.Mesh(new THREE.CylinderGeometry(1.05, 0.95, 4, 14).rotateZ(Math.PI / 2), grey);
    eng.position.set(3.2, -1.7, s * 5.8);
    g.add(eng);
  }
  // lights: red left / green right wingtips, white strobes, landing lights, red beacon
  const glow = glowTexture();
  const sprite = (color, size, x, y, z) => {
    const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: glow, color, blending: THREE.AdditiveBlending, depthWrite: false, fog: false, toneMapped: false }));
    s.scale.setScalar(size);
    s.position.set(x, y, z);
    g.add(s);
    return s;
  };
  g.userData.nav = [sprite(0xff2020, 3, 1, -0.6, -17.2), sprite(0x20ff50, 3, 1, -0.6, 17.2)];
  g.userData.strobe = [sprite(0xffffff, 6, 0.5, -0.6, -17.4), sprite(0xffffff, 6, 0.5, -0.6, 17.4)];
  g.userData.beacon = sprite(0xff3030, 4, 0, 2.2, 0);
  g.userData.landing = [sprite(0xfff4dd, 16, 6, -1.2, -3), sprite(0xfff4dd, 16, 6, -1.2, 3)];
  return g;
}

export class Planes {
  constructor(origin) {
    const [tx, ty] = localXY(origin, LGA_RWY4.lat, LGA_RWY4.lon);
    const h = LGA_RWY4.heading * DEG;
    this.T = new THREE.Vector2(tx, ty);
    this.u = new THREE.Vector2(Math.sin(h), Math.cos(h)); // direction of travel (toward the runway)
    this.plane = airliner();
    this.plane.visible = false;
    this.group = new THREE.Group();
    this.group.add(this.plane);
    this.d = -1;
    this.next = 8 + Math.random() * 20; // first one shortly after opening
    // closest approach to the lot (for sound)
    this.loud = 0;
  }
  update(dt, t, night) {
    if (this.d < -400) {
      this.plane.visible = false;
      this.next -= dt;
      if (this.next > 0) return;
      this.d = 9000;
      this.next = 100 + Math.random() * 110; // LGA lands one every couple of minutes
    }
    this.d -= 72 * dt; // ~140 knots
    const d = this.d;
    const x = this.T.x - this.u.x * d, y = this.T.y - this.u.y * d;
    const alt = Math.max(0, d) * Math.tan(3 * DEG) + 16;
    this.plane.visible = true;
    this.plane.position.set(x, alt, -y);
    this.plane.rotation.set(0, Math.atan2(this.u.y, this.u.x), 0);
    this.plane.rotateZ(-3 * DEG);
    const ud = this.plane.userData;
    const lit = night > 0.25;
    for (const s of ud.landing) s.visible = lit || d < 3000;
    for (const s of ud.nav) s.visible = true;
    const strobe = (t % 1.2) < 0.06;
    for (const s of ud.strobe) s.visible = strobe;
    ud.beacon.visible = (t % 1.0) < 0.12;
    // how loud it is at the lot (0..1): distance from the lot centre
    const dist = Math.hypot(x, y, alt);
    this.loud = THREE.MathUtils.clamp(1 - dist / 2200, 0, 1) ** 2;
  }
}

// ------------------------------------------------------------------ Manhattan skyline
// Real landmark towers at their real positions (lat, lon, height m), plus generated towers
// around Midtown, Downtown and Long Island City. They sit at their true distance and draw
// through their own haze, so they show on the horizon from street view and the intro.
const LANDMARKS = [
  [40.7484, -73.9857, 381, 443, 'esb'], [40.7516, -73.9755, 282, 319], [40.7527, -73.9787, 427, 427], [40.7614, -73.9718, 426, 426],
  [40.7663, -73.9810, 472, 472], [40.7646, -73.9776, 435, 435], [40.7127, -74.0134, 417, 541], [40.7580, -73.9855, 228, 228],
  [40.7536, -73.9832, 366, 366], [40.7556, -73.9846, 319, 319], [40.7505, -73.9934, 210, 210], [40.7536, -73.9718, 290, 290],
  [40.7478, -74.0005, 387, 387], [40.7537, -74.0017, 395, 395], [40.7069, -74.0113, 260, 260], [40.7102, -74.0105, 297, 297],
  [40.7470, -73.9428, 205, 205], [40.7472, -73.9440, 230, 230], [40.7455, -73.9480, 200, 200],
];
const CLUSTERS = [
  { lat: 40.7560, lon: -73.9810, r: 1700, n: 170, h: 250 },
  { lat: 40.7090, lon: -74.0100, r: 900, n: 70, h: 210 },
  { lat: 40.7465, lon: -73.9450, r: 700, n: 30, h: 150 },
  { lat: 40.7430, lon: -73.9900, r: 1300, n: 60, h: 120 },
];
const SKY_VERT = /* glsl */ `
  varying vec3 vW; varying vec3 vN; varying float vTop; varying float vSeed; varying vec3 vLocal;
  attribute float aSeed; attribute float aTop;
  void main() {
    vec4 w = modelMatrix * instanceMatrix * vec4(position, 1.0);
    vW = w.xyz; vLocal = position; vSeed = aSeed; vTop = aTop;
    vN = normalize(mat3(modelMatrix * instanceMatrix) * normal);
    gl_Position = projectionMatrix * viewMatrix * w;
  }`;
const SKY_FRAG = /* glsl */ `
  uniform float uNight; uniform vec3 uHaze; uniform vec3 uCam; uniform vec3 uSun; uniform float uCloud;
  varying vec3 vW; varying vec3 vN; varying float vTop; varying float vSeed; varying vec3 vLocal;
  float h21(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
  void main() {
    vec3 n = normalize(vN);
    float sun = max(dot(n, normalize(uSun)), 0.0);
    vec3 day = vec3(0.42, 0.45, 0.5) * (0.55 + 0.6 * sun) * (0.85 + 0.3 * vSeed);
    vec3 col = mix(day, vec3(0.015, 0.016, 0.02), uNight);
    if (abs(n.y) < 0.5) {
      // windows: 3.6 m floors, 2.2 m bays; ~55% lit late at night
      vec2 t = vec2(dot(vW.xz, normalize(vec2(-n.z, n.x))) / 2.2, vW.y / 3.6);
      vec2 cell = floor(t);
      vec2 f = fract(t);
      float win = step(0.2, f.x) * step(f.x, 0.8) * step(0.25, f.y) * step(f.y, 0.8);
      float lit = step(0.45, h21(cell + vSeed * 91.0));
      col += vec3(1.0, 0.82, 0.6) * win * lit * uNight * 0.9 * (0.5 + h21(cell * 1.3) * 0.7);
      col = mix(col, col * 1.1 + vec3(0.03), win * (1.0 - uNight) * 0.4);
    }
    // the Empire State's lit crown, aviation lights on the tallest
    col += vec3(0.95, 0.85, 0.7) * smoothstep(0.86, 0.97, vLocal.y) * vTop * uNight * 2.0;
    // haze: 4-11 km of New York air
    float dist = length(vW - uCam);
    float haze = clamp(1.0 - exp(-dist / mix(9000.0, 5500.0, uCloud)), 0.0, 0.92);
    col = mix(col, uHaze, haze * mix(1.0, 0.55, uNight));
    gl_FragColor = vec4(col, 1.0);
    #include <colorspace_fragment>
  }`;

export class Skyline {
  constructor(origin) {
    const r = rng(11);
    const list = [];
    for (const [lat, lon, h, tip, tag] of LANDMARKS) list.push({ ...xy(lat, lon), w: tag === 'esb' ? 58 : 40, d: tag === 'esb' ? 42 : 40, h, tip, top: tag === 'esb' ? 1 : 0 });
    for (const c of CLUSTERS) {
      const cc = xy(c.lat, c.lon);
      for (let i = 0; i < c.n; i++) {
        const a = r() * Math.PI * 2, rr = Math.sqrt(r()) * c.r;
        const h = c.h * (0.25 + 0.75 * Math.pow(r(), 1.6)) * (1.15 - rr / c.r * 0.6);
        list.push({ x: cc.x + Math.cos(a) * rr, y: cc.y + Math.sin(a) * rr, w: 22 + r() * 30, d: 22 + r() * 30, h, tip: h, top: 0 });
      }
    }
    function xy(lat, lon) { const [x, y] = localXY(origin, lat, lon); return { x, y }; }
    const geo = new THREE.BoxGeometry(1, 1, 1).translate(0, 0.5, 0);
    const n = list.length + list.filter((b) => b.tip > b.h).length;
    this.mat = new THREE.ShaderMaterial({
      vertexShader: SKY_VERT, fragmentShader: SKY_FRAG,
      uniforms: { uNight: { value: 0 }, uHaze: { value: new THREE.Color() }, uCam: { value: new THREE.Vector3() }, uSun: { value: new THREE.Vector3(0, 1, 0) }, uCloud: { value: 0 } },
    });
    const mesh = new THREE.InstancedMesh(geo, this.mat, n);
    const seeds = new Float32Array(n), tops = new Float32Array(n);
    const m = new THREE.Matrix4();
    let k = 0;
    for (const b of list) {
      const rot = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), 0.5); // Manhattan's grid is turned ~29°
      m.compose(V(b.x, b.y, -2), rot, new THREE.Vector3(b.w, b.h, b.d));
      mesh.setMatrixAt(k, m); seeds[k] = r(); tops[k] = b.top; k++;
      if (b.tip > b.h) { // spire / mast
        m.compose(V(b.x, b.y, b.h - 2), rot, new THREE.Vector3(3, b.tip - b.h, 3));
        mesh.setMatrixAt(k, m); seeds[k] = r(); tops[k] = b.top; k++;
      }
    }
    geo.setAttribute('aSeed', new THREE.InstancedBufferAttribute(seeds, 1));
    geo.setAttribute('aTop', new THREE.InstancedBufferAttribute(tops, 1));
    mesh.frustumCulled = false;
    this.group = mesh;
  }
  update(camPos, night, sunDir, haze, cloud) {
    const u = this.mat.uniforms;
    u.uNight.value = night;
    u.uCam.value.copy(camPos);
    u.uSun.value.copy(sunDir);
    u.uHaze.value.copy(haze);
    u.uCloud.value = cloud;
  }
}

// ------------------------------------------------------------------ puffs (exhaust, breath)
const PUFF_VERT = /* glsl */ `
  attribute float aAge; attribute float aSize; varying float vA; uniform float uPx;
  void main() {
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    gl_Position = projectionMatrix * mv;
    gl_PointSize = uPx * aSize * (0.5 + aAge * 1.6) / -mv.z * 300.0;
    vA = (1.0 - aAge) * smoothstep(0.0, 0.08, aAge);
  }`;
const PUFF_FRAG = /* glsl */ `
  varying float vA; uniform vec3 uColor;
  void main() { float d = length(gl_PointCoord - 0.5); gl_FragColor = vec4(uColor, vA * 0.22 * smoothstep(0.5, 0.0, d)); }`;

export class Puffs {
  constructor(phone) {
    this.N = phone ? 120 : 260;
    const g = new THREE.BufferGeometry();
    this.pos = new Float32Array(this.N * 3);
    this.age = new Float32Array(this.N).fill(1);
    this.size = new Float32Array(this.N).fill(1);
    this.vel = new Float32Array(this.N * 3);
    g.setAttribute('position', new THREE.BufferAttribute(this.pos, 3));
    g.setAttribute('aAge', new THREE.BufferAttribute(this.age, 1));
    g.setAttribute('aSize', new THREE.BufferAttribute(this.size, 1));
    this.points = new THREE.Points(g, new THREE.ShaderMaterial({
      vertexShader: PUFF_VERT, fragmentShader: PUFF_FRAG, transparent: true, depthWrite: false,
      uniforms: { uPx: { value: phone ? 1.4 : 2 }, uColor: { value: new THREE.Color(0xdfe3ea) } },
    }));
    this.points.frustumCulled = false;
    this.points.renderOrder = 6;
    this.emitters = [];
    this.i = 0;
    this.acc = 0;
  }
  /** pos: world Vector3 (kept by reference), until: performance.now() deadline, rate per second */
  emit(pos, until, rate = 3, size = 1) { this.emitters.push({ pos, until, rate, size }); }
  clear() { this.emitters = []; }
  update(dt, now, color) {
    this.emitters = this.emitters.filter((e) => e.until > now);
    if (color) this.points.material.uniforms.uColor.value.copy(color);
    for (const e of this.emitters) {
      e.acc = (e.acc || 0) + dt * e.rate;
      while (e.acc >= 1) {
        e.acc -= 1;
        const i = (this.i = (this.i + 1) % this.N);
        this.pos[i * 3] = e.pos.x + (Math.random() - 0.5) * 0.1;
        this.pos[i * 3 + 1] = e.pos.y;
        this.pos[i * 3 + 2] = e.pos.z + (Math.random() - 0.5) * 0.1;
        this.vel[i * 3] = (Math.random() - 0.5) * 0.25;
        this.vel[i * 3 + 1] = 0.25 + Math.random() * 0.2;
        this.vel[i * 3 + 2] = (Math.random() - 0.5) * 0.25;
        this.age[i] = 0;
        this.size[i] = e.size * (0.7 + Math.random() * 0.6);
      }
    }
    let any = false;
    for (let i = 0; i < this.N; i++) {
      if (this.age[i] >= 1) continue;
      any = true;
      this.age[i] = Math.min(1, this.age[i] + dt / 2.6);
      this.pos[i * 3] += this.vel[i * 3] * dt;
      this.pos[i * 3 + 1] += this.vel[i * 3 + 1] * dt;
      this.pos[i * 3 + 2] += this.vel[i * 3 + 2] * dt;
    }
    const a = this.points.geometry.attributes;
    a.position.needsUpdate = a.aAge.needsUpdate = a.aSize.needsUpdate = true;
    this.points.visible = any;
    return any;
  }
}
