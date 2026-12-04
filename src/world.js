import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { CSS2DRenderer, CSS2DObject } from 'three/addons/renderers/CSS2DRenderer.js';
import { sunPosition, nightFactor } from './sun.js';

const BASE = import.meta.env.BASE_URL;
const loader = new GLTFLoader();
const load = (url) => new Promise((res, rej) => loader.load(url, res, undefined, rej));

// data is metres with x = east, y = north; Three.js is y-up, so north = -z
const V = (x, y, h = 0) => new THREE.Vector3(x, h, -y);

const STALL_STATE = {
  free: new THREE.Color(0x1f9e78),
  hover: new THREE.Color(0xffffff),
  taken: new THREE.Color(0xff5a5a),
  mine: new THREE.Color(0xffc93c),
  selected: new THREE.Color(0x7cc4ff),
};

export class World {
  constructor(container) {
    this.container = container;
    const r = (this.renderer = new THREE.WebGLRenderer({ antialias: true }));
    this.touch = matchMedia('(pointer: coarse)').matches;
    // phones: cap the pixel ratio, it's the biggest GPU/battery cost
    r.setPixelRatio(Math.min(devicePixelRatio, this.touch ? 1.75 : 2));
    r.toneMapping = THREE.ACESFilmicToneMapping;
    r.toneMappingExposure = 1.0;
    container.appendChild(r.domElement);

    this.labels = new CSS2DRenderer();
    this.labels.domElement.className = 'labels';
    container.appendChild(this.labels.domElement);

    this.scene = new THREE.Scene();
    this.scene.fog = new THREE.Fog(0x000000, 160, 420);
    this.camera = new THREE.PerspectiveCamera(45, 1, 0.5, 2000);
    this.camera.position.set(80, 90, 110);

    const c = (this.controls = new OrbitControls(this.camera, r.domElement));
    c.enableDamping = true;
    c.maxPolarAngle = 1.42;
    c.minDistance = 6;
    c.maxDistance = 380;
    c.screenSpacePanning = false;
    // map-style touch: one finger drags the map, two fingers pinch-zoom and twist
    c.touches = { ONE: THREE.TOUCH.PAN, TWO: THREE.TOUCH.DOLLY_ROTATE };
    c.addEventListener('change', () => this.wake());

    // lighting: hemisphere for the sky, a sun/moon, and a soft overhead "lot lights" key at night
    this.hemi = new THREE.HemisphereLight(0xbfd7ff, 0x2a2622, 1);
    this.sun = new THREE.DirectionalLight(0xffffff, 1);
    this.lotLight = new THREE.DirectionalLight(0xffe6c4, 0);
    this.lotLight.position.set(5, 40, 3);
    this.scene.add(this.hemi, this.sun, this.lotLight, this.sun.target);

    this.uniforms = { uNight: { value: 0 } };
    this.time = new Date();
    this.callbacks = {};
    this.carTemplates = {};
    this.cars = new Map();
    this.hoverIdx = -1;
    this.selectedId = null;
    this.flight = null;

    this.raycaster = new THREE.Raycaster();
    this.pointer = new THREE.Vector2();
    this.downAt = null;
    this.activeUntil = 0;
    this.lastRender = 0;
    r.domElement.addEventListener('pointermove', (e) => this.onMove(e));
    r.domElement.addEventListener('pointerdown', (e) => (this.downAt = [e.clientX, e.clientY]));
    r.domElement.addEventListener('pointerup', (e) => this.onUp(e));

    new ResizeObserver(() => this.resize()).observe(container);
    this.resize();
    r.setAnimationLoop(() => this.frame());
  }

  on(name, fn) { this.callbacks[name] = fn; }

  resize() {
    this.wake?.();
    const w = this.container.clientWidth, h = this.container.clientHeight;
    this.renderer.setSize(w, h);
    this.labels.setSize(w, h);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  async loadCars() {
    for (const kind of ['sedan', 'suv']) this.carTemplates[kind] = (await load(`${BASE}models/car_${kind}.glb`)).scene;
  }

  // ------------------------------------------------------------------ spot
  async loadSpot(data) {
    if (this.group) {
      this.scene.remove(this.group);
      this.group.traverse((o) => o instanceof CSS2DObject && o.element.remove());
    }
    this.cars.clear();
    this.data = data;
    const g = (this.group = new THREE.Group());
    this.scene.add(g);

    const gltf = await load(`${BASE}models/${data.id}.glb`);
    this.lampMats = [];
    gltf.scene.traverse((o) => {
      if (!o.isMesh) return;
      const m = o.material;
      if (m.name === 'Building') this.windowShader(m);
      if (m.name === 'LampGlow') this.lampMats.push(m);
      if (m.name === 'StallPaint') o.renderOrder = 1;
    });
    g.add(gltf.scene);

    this.addLightPools(data);
    this.addStalls(data);
    this.addLabels(data);
    this.applyTime();

    const [cx, cy] = centroid(data.lot.poly);
    this.lotCenter = V(cx, cy);
    this.overview(1400);
  }

  windowShader(mat) {
    mat.onBeforeCompile = (sh) => {
      sh.uniforms.uNight = this.uniforms.uNight;
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\nvarying vec3 vWPos; varying vec3 vWNrm;')
        .replace('#include <project_vertex>', '#include <project_vertex>\nvWPos = (modelMatrix * vec4(transformed, 1.0)).xyz; vWNrm = normalize(mat3(modelMatrix) * objectNormal);');
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', `#include <common>
          varying vec3 vWPos; varying vec3 vWNrm; uniform float uNight;
          float h21(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }`)
        .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>
          {
            vec3 n = normalize(vWNrm);
            if (abs(n.y) < 0.5) {
              vec2 t = normalize(vec2(-n.z, n.x));
              float u = dot(vWPos.xz, t);
              float h = vWPos.y;
              vec2 cell = vec2(floor(u / 2.6), floor(h / 3.2));
              vec2 f = vec2(fract(u / 2.6), fract(h / 3.2));
              float win = step(0.22, f.x) * step(f.x, 0.78) * step(0.3, f.y) * step(f.y, 0.8) * step(3.2, h);
              float seed = h21(cell + floor(vWPos.xz / 37.0));
              float lit = step(0.52, seed);
              vec3 warm = mix(vec3(1.0, 0.74, 0.45), vec3(0.7, 0.82, 1.0), step(0.85, h21(cell + 7.3)));
              totalEmissiveRadiance += warm * win * lit * uNight * (0.35 + 0.35 * h21(cell + 1.7));
              float shop = step(0.5, h) * step(h, 2.8) * step(0.06, f.x) * step(f.x, 0.94);
              totalEmissiveRadiance += vec3(1.0, 0.86, 0.66) * shop * uNight * 0.3 * step(0.35, h21(cell + 3.1));
              diffuseColor.rgb *= mix(1.0, 0.35, max(win, shop * 0.6));
            }
          }`);
    };
    mat.needsUpdate = true;
  }

  addLightPools(data) {
    const cv = document.createElement('canvas');
    cv.width = cv.height = 128;
    const ctx = cv.getContext('2d');
    const grd = ctx.createRadialGradient(64, 64, 0, 64, 64, 64);
    grd.addColorStop(0, 'rgba(255,220,170,1)');
    grd.addColorStop(0.35, 'rgba(255,200,140,0.45)');
    grd.addColorStop(1, 'rgba(255,190,120,0)');
    ctx.fillStyle = grd;
    ctx.fillRect(0, 0, 128, 128);
    const tex = new THREE.CanvasTexture(cv);
    tex.colorSpace = THREE.SRGBColorSpace;
    this.poolMat = new THREE.MeshBasicMaterial({ map: tex, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, opacity: 0 });
    const spots = [...data.poles.map((p) => [p, 30]), ...data.streetLamps.map((p) => [p, 20])];
    const geo = new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2);
    const inst = new THREE.InstancedMesh(geo, this.poolMat, spots.length);
    const m = new THREE.Matrix4();
    spots.forEach(([[x, y], s], i) => inst.setMatrixAt(i, m.compose(V(x, y, 0.1), new THREE.Quaternion(), new THREE.Vector3(s, 1, s))));
    inst.renderOrder = 2;
    this.group.add(inst);
  }

  addStalls(data) {
    const geo = new THREE.PlaneGeometry(5.2, 2.5).rotateX(-Math.PI / 2);
    const mat = new THREE.MeshBasicMaterial({ transparent: true, opacity: 0.22, depthWrite: false, color: 0xffffff });
    const inst = (this.stallMesh = new THREE.InstancedMesh(geo, mat, data.stalls.length));
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), one = new THREE.Vector3(1, 1, 1);
    data.stalls.forEach((s, i) => {
      q.setFromAxisAngle(new THREE.Vector3(0, 1, 0), s.a);
      inst.setMatrixAt(i, m.compose(V(s.c[0], s.c[1], 0.09), q, one));
      inst.setColorAt(i, STALL_STATE.free);
    });
    inst.renderOrder = 3;
    this.stallIndex = new Map(data.stalls.map((s, i) => [s.id, i]));
    this.group.add(inst);
  }

  addLabels(data) {
    const lotC = centroid(data.lot.poly);
    const mk = (cls, text, pos) => {
      const el = document.createElement('div');
      el.className = cls;
      el.textContent = text;
      const o = new CSS2DObject(el);
      o.position.copy(pos);
      this.group.add(o);
      return o;
    };
    // store signs: one per name, close to the lot
    const seen = new Set();
    for (const p of data.pois) {
      const d = Math.hypot(p.p[0] - lotC[0], p.p[1] - lotC[1]);
      if (d > 140 || seen.has(p.name)) continue;
      seen.add(p.name);
      const b = data.buildings.find((b) => b.id === p.building);
      const cls = 'sign' + (p.name === 'Starbucks' ? ' sign-starbucks' : '');
      mk(cls, p.name, V(p.p[0], p.p[1], (b?.h ?? 4) + 1.5));
    }
    // street names at the point of each street nearest the lot
    const best = new Map();
    for (const r of data.roads) {
      if (!r.name) continue;
      for (const pt of r.line) {
        const d = Math.hypot(pt[0] - lotC[0], pt[1] - lotC[1]);
        if (d < 150 && (!best.has(r.name) || best.get(r.name).d > d)) best.set(r.name, { d, pt });
      }
    }
    for (const [name, { pt }] of best) mk('street', name, V(pt[0], pt[1], 0.5));
    // the crew's pin
    mk('pin', 'The spot', V(data.pin[0], data.pin[1], 3));
    const ring = new THREE.Mesh(new THREE.RingGeometry(2.2, 2.8, 40).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial({ color: 0xff4fd8, transparent: true, opacity: 0.9, depthWrite: false }));
    ring.position.copy(V(data.pin[0], data.pin[1], 0.12));
    ring.renderOrder = 4;
    this.pinRing = ring;
    this.group.add(ring);
  }

  // ------------------------------------------------------------------ claims
  setClaims(claims, myId) {
    if (!this.data) return;
    this.wake();
    this.claims = claims;
    this.myId = myId;
    const here = Object.entries(claims).filter(([, c]) => c.lot === this.data.id);
    const keep = new Set();
    for (const [who, c] of here) {
      const idx = this.stallIndex.get(c.stall);
      if (idx === undefined) continue;
      keep.add(c.stall);
      const sig = `${who}|${c.car}|${c.color}|${c.name}|${c.eta}`;
      const existing = this.cars.get(c.stall);
      if (existing?.userData.sig === sig) continue;
      if (existing) this.removeCar(c.stall);
      this.addCar(c, who === myId, sig);
    }
    for (const id of [...this.cars.keys()]) if (!keep.has(id)) this.removeCar(id);
    this.paintStalls();
  }

  addCar(c, mine, sig) {
    const s = this.data.stalls[this.stallIndex.get(c.stall)];
    const car = (this.carTemplates[c.car] || this.carTemplates.sedan).clone(true);
    car.traverse((o) => {
      if (o.isMesh && o.material.name === 'Paint') {
        o.material = o.material.clone();
        o.material.color.set(c.color || '#888888');
      }
    });
    car.position.copy(V(s.c[0], s.c[1], 0.07));
    car.rotation.y = s.a;
    car.userData.sig = sig;
    const el = document.createElement('div');
    el.className = 'tag' + (mine ? ' tag-mine' : '');
    const name = document.createElement('b');
    name.textContent = c.name;
    el.append(name);
    if (c.eta && c.eta !== 'here') {
      const eta = document.createElement('span');
      eta.textContent = `around ${c.eta}`;
      el.append(eta);
    }
    if (c.note) {
      const note = document.createElement('i');
      note.textContent = c.note;
      el.append(note);
    }
    const label = new CSS2DObject(el);
    label.position.set(0, 2.6, 0);
    car.add(label);
    this.group.add(car);
    this.cars.set(c.stall, car);
  }

  removeCar(stall) {
    const car = this.cars.get(stall);
    car.traverse((o) => o instanceof CSS2DObject && o.element.remove());
    this.group.remove(car);
    this.cars.delete(stall);
  }

  stallOwner(stallId) {
    for (const [who, c] of Object.entries(this.claims || {})) if (c.lot === this.data.id && c.stall === stallId) return { who, claim: c };
    return null;
  }

  paintStalls() {
    if (!this.stallMesh) return;
    this.data.stalls.forEach((s, i) => {
      const o = this.stallOwner(s.id);
      let col = STALL_STATE.free;
      if (o) col = o.who === this.myId ? STALL_STATE.mine : STALL_STATE.taken;
      if (s.id === this.selectedId) col = STALL_STATE.selected;
      if (i === this.hoverIdx && !o) col = STALL_STATE.hover;
      this.stallMesh.setColorAt(i, col);
    });
    this.stallMesh.instanceColor.needsUpdate = true;
  }

  select(stallId) {
    this.selectedId = stallId;
    this.paintStalls();
  }

  focusStall(stallId) {
    const i = this.stallIndex?.get(stallId);
    if (i === undefined) return;
    const s = this.data.stalls[i];
    const t = V(s.c[0], s.c[1]);
    const dir = this.camera.position.clone().sub(this.controls.target).setY(0).normalize();
    this.flyTo(t, t.clone().add(dir.multiplyScalar(22)).setY(16), 1000);
  }

  overview(ms = 1000) {
    if (!this.data) return;
    const [cx, cy] = centroid(this.data.lot.poly);
    // pull back further on tall (phone) screens so the whole lot fits
    const ext = Math.max(...this.data.lot.poly.map(([x, y]) => Math.hypot(x - cx, y - cy))) * Math.max(1, 1.25 / this.camera.aspect);
    this.flyTo(V(cx, cy), V(cx + ext * 0.9, cy - ext * 1.5, ext * 1.35), ms);
  }

  /** keep rendering at full rate for a moment (after input, data or time changes) */
  wake(ms = 1500) {
    this.activeUntil = Math.max(this.activeUntil, performance.now() + ms);
  }

  flyTo(target, pos, ms) {
    this.wake(ms + 500);
    this.flight = { t0: performance.now(), ms, fromT: this.controls.target.clone(), toT: target, fromP: this.camera.position.clone(), toP: pos };
  }

  // ------------------------------------------------------------------ input
  pick(e) {
    if (!this.stallMesh) return -1;
    const rect = this.renderer.domElement.getBoundingClientRect();
    this.pointer.set(((e.clientX - rect.left) / rect.width) * 2 - 1, -((e.clientY - rect.top) / rect.height) * 2 + 1);
    this.raycaster.setFromCamera(this.pointer, this.camera);
    const hit = this.raycaster.intersectObject(this.stallMesh)[0];
    if (hit) return hit.instanceId;
    if (e.pointerType === 'mouse') return -1;
    // fingers are fat and stalls are small from far away: take the nearest stall to the tap
    const g = new THREE.Vector3();
    if (!this.raycaster.ray.intersectPlane(new THREE.Plane(new THREE.Vector3(0, 1, 0), -0.09), g)) return -1;
    const reach = THREE.MathUtils.clamp(this.camera.position.distanceTo(this.controls.target) * 0.035, 2.5, 8);
    let best = -1, bestD = reach;
    this.data.stalls.forEach((s, i) => {
      const d = Math.hypot(s.c[0] - g.x, s.c[1] + g.z);
      if (d < bestD) { bestD = d; best = i; }
    });
    return best;
  }

  onMove(e) {
    this.wake();
    if (e.buttons || e.pointerType !== 'mouse') return;
    const i = this.pick(e);
    if (i !== this.hoverIdx) {
      this.hoverIdx = i;
      this.renderer.domElement.style.cursor = i >= 0 ? 'pointer' : '';
      this.paintStalls();
    }
  }

  onUp(e) {
    if (!this.downAt || Math.hypot(e.clientX - this.downAt[0], e.clientY - this.downAt[1]) > 6) return;
    const i = this.pick(e);
    if (i >= 0) this.callbacks.stall?.(this.data.stalls[i]);
  }

  // hide labels that collide on screen; car tags win over the pin, then signs, then streets
  declutter() {
    this.lastDeclutter = performance.now();
    const els = [...this.labels.domElement.children].filter((e) => e.style.display !== 'none');
    const rank = (e) => (e.classList.contains('tag-mine') ? 0 : e.classList.contains('tag') ? 1 : e.classList.contains('pin') ? 2 : e.classList.contains('sign') ? 3 : 4);
    els.sort((a, b) => rank(a) - rank(b));
    const placed = [];
    for (const e of els) {
      e.style.visibility = '';
      const r = e.getBoundingClientRect();
      if (placed.some((p) => r.left < p.right + 4 && r.right > p.left - 4 && r.top < p.bottom + 2 && r.bottom > p.top - 2)) e.style.visibility = 'hidden';
      else placed.push(r);
    }
  }

  // ------------------------------------------------------------------ time of day
  setTime(date) {
    this.time = date;
    this.applyTime();
  }

  applyTime() {
    this.wake();
    const o = this.data?.origin || { lat: 40.756, lon: -73.9 };
    const { alt, az } = sunPosition(this.time, o.lat, o.lon);
    const n = nightFactor(alt);
    this.night = n;
    this.uniforms.uNight.value = n;
    const day = new THREE.Color(0x9cc4e8), dusk = new THREE.Color(0x2b2440), night = new THREE.Color(0x0a0d1c);
    const sky = n < 0.5 ? day.clone().lerp(dusk, n * 2) : dusk.clone().lerp(night, (n - 0.5) * 2);
    this.scene.background = sky;
    this.scene.fog.color.copy(sky);
    // direction: sun by day, a cool moon by night
    const el = Math.max(alt, 0.15), dir = new THREE.Vector3(Math.sin(az) * Math.cos(el), Math.sin(el), -Math.cos(az) * Math.cos(el));
    this.sun.position.copy(n < 1 ? dir.multiplyScalar(200) : new THREE.Vector3(-80, 160, 60));
    this.sun.color.set(n < 0.6 ? 0xfff1dc : 0x8fa6d8);
    this.sun.intensity = THREE.MathUtils.lerp(2.6, 0.18, n);
    this.hemi.intensity = THREE.MathUtils.lerp(1.1, 0.22, n);
    this.hemi.color.set(n < 0.5 ? 0xbfd7ff : 0x4a5a8a);
    this.lotLight.intensity = n * 0.45;
    this.renderer.toneMappingExposure = THREE.MathUtils.lerp(1.0, 1.25, n);
    if (this.poolMat) this.poolMat.opacity = n * 0.85;
    for (const m of this.lampMats || []) m.emissiveIntensity = THREE.MathUtils.lerp(0.05, 6, n);
    this.container.classList.toggle('is-night', n > 0.5);
  }

  frame() {
    const now = performance.now();
    this.controls.update(); // keeps damping going; fires 'change' -> wake()
    // idle: nothing moving, so drop to ~12 fps (just the pin pulse) to save battery
    if (!this.flight && now > this.activeUntil && now - this.lastRender < 80) return;
    this.lastRender = now;
    if (this.flight) {
      const f = this.flight;
      let t = Math.min(1, (performance.now() - f.t0) / f.ms);
      t = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
      this.controls.target.lerpVectors(f.fromT, f.toT, t);
      this.camera.position.lerpVectors(f.fromP, f.toP, t);
      if (t >= 1) this.flight = null;
    }
    if (this.pinRing) this.pinRing.material.opacity = 0.55 + 0.35 * Math.sin(now / 400);
    if (this.flight) this.controls.update();
    const dist = this.camera.position.distanceTo(this.controls.target);
    this.scene.fog.near = dist + 60;
    this.scene.fog.far = dist * 2.2 + 260;
    this.renderer.render(this.scene, this.camera);
    this.labels.render(this.scene, this.camera);
    if (performance.now() - (this.lastDeclutter || 0) > 150) this.declutter();
  }
}

function centroid(poly) {
  let x = 0, y = 0;
  for (const p of poly) { x += p[0]; y += p[1]; }
  return [x / poly.length, y / poly.length];
}
