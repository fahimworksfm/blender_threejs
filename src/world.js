import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { CSS2DRenderer, CSS2DObject } from 'three/addons/renderers/CSS2DRenderer.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { sunPosition, nightFactor } from './sun.js';
import { Atmosphere, buildLightMap, patchMaterial, moonPosition, dirFromAltAz, contactShadowTexture } from './look.js';

const BASE = import.meta.env.BASE_URL;
const loader = new GLTFLoader();
const load = (url) => new Promise((res, rej) => loader.load(url, res, undefined, rej));
const texLoader = new THREE.TextureLoader();
const loadTex = (url) => new Promise((res, rej) => texLoader.load(url, res, undefined, rej));

// data is metres with x = east, y = north; Three.js is y-up, so north = -z
const V = (x, y, h = 0) => new THREE.Vector3(x, h, -y);

// stall highlights are drawn additively: black = invisible
const STALL_FILL = {
  free: new THREE.Color(0x000000),
  hover: new THREE.Color(0x3a5a52),
  taken: new THREE.Color(0x000000),
  mine: new THREE.Color(0x5a4210),
  selected: new THREE.Color(0x1e4a78),
};
const STALL_LINE = {
  free: new THREE.Color(0x3ee0b0),
  hover: new THREE.Color(0xb4fff0),
  taken: new THREE.Color(0x30343a),
  mine: new THREE.Color(0xffc93c),
  selected: new THREE.Color(0x7cc4ff),
};

export class World {
  constructor(container) {
    this.container = container;
    this.touch = matchMedia('(pointer: coarse)').matches;
    // phones get a lighter recipe: 2k photo, smaller shadow map, half-res bloom, 2x MSAA
    this.quality = this.touch || Math.min(screen.width, screen.height) < 700 ? 'phone' : 'desktop';
    const r = (this.renderer = new THREE.WebGLRenderer({ antialias: false, powerPreference: 'high-performance' }));
    r.setPixelRatio(Math.min(devicePixelRatio, this.quality === 'phone' ? 1.75 : 2));
    r.toneMapping = THREE.ACESFilmicToneMapping;
    r.shadowMap.enabled = true;
    r.shadowMap.type = THREE.PCFSoftShadowMap;
    container.appendChild(r.domElement);

    this.labels = new CSS2DRenderer();
    this.labels.domElement.className = 'labels';
    container.appendChild(this.labels.domElement);

    this.scene = new THREE.Scene();
    this.scene.fog = new THREE.Fog(0x000000, 200, 900);
    this.camera = new THREE.PerspectiveCamera(45, 1, 0.5, 9000);
    this.camera.position.set(80, 90, 110);

    const c = (this.controls = new OrbitControls(this.camera, r.domElement));
    c.enableDamping = true;
    c.maxPolarAngle = 1.45;
    c.minDistance = 5;
    c.maxDistance = 380;
    c.screenSpacePanning = false;
    // map-style touch: one finger drags the map, two fingers pinch-zoom and twist
    c.touches = { ONE: THREE.TOUCH.PAN, TWO: THREE.TOUCH.DOLLY_ROTATE };
    c.addEventListener('change', () => this.wake());

    // sky + reflections
    this.atmo = new Atmosphere(r);
    this.scene.add(this.atmo.group);

    // lights: sky fill, sun (with shadows by day), moon
    this.hemi = new THREE.HemisphereLight(0xbcd4f0, 0x5d5247, 0.6);
    this.sun = new THREE.DirectionalLight(0xffffff, 3);
    const sm = this.quality === 'phone' ? 1024 : 2048;
    this.sun.shadow.mapSize.set(sm, sm);
    Object.assign(this.sun.shadow.camera, { left: -70, right: 70, top: 70, bottom: -70, near: 1, far: 600 });
    this.sun.shadow.bias = -0.0004;
    this.sun.shadow.normalBias = 0.04;
    this.moon = new THREE.DirectionalLight(0x9fb3e0, 0);
    this.scene.add(this.hemi, this.sun, this.sun.target, this.moon, this.moon.target);

    // shared uniforms for the patched materials
    this.U = {
      uNight: { value: 0 },
      uLightMap: { value: null },
      uLMBounds: { value: new THREE.Vector4(-1, -1, 1, 1) },
      uLamp: { value: 0 },
    };
    this.shadowTex = contactShadowTexture();

    // post: MSAA render, bloom on lamps / lit windows, then tone mapping + sRGB
    const rt = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, samples: this.quality === 'phone' ? 2 : 4 });
    this.composer = new EffectComposer(r, rt);
    this.composer.addPass(new RenderPass(this.scene, this.camera));
    this.bloom = new UnrealBloomPass(new THREE.Vector2(256, 256), 0.6, 0.55, 0.9);
    this.composer.addPass(this.bloom);
    this.composer.addPass(new OutputPass());

    this.time = new Date();
    this.callbacks = {};
    this.carTemplates = {};
    this.treeTemplates = {};
    this.cars = new Map();
    this.hoverIdx = -1;
    this.selectedId = null;
    this.flight = null;
    this.lastEnvBake = { t: 0, alt: 99 };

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
    this.wake();
    const w = this.container.clientWidth, h = this.container.clientHeight;
    this.renderer.setSize(w, h);
    this.composer.setPixelRatio(this.renderer.getPixelRatio());
    this.composer.setSize(w, h);
    const bloomScale = this.quality === 'phone' ? 0.5 : 1;
    this.bloom.resolution.set(w * bloomScale, h * bloomScale);
    this.labels.setSize(w, h);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  async loadCars() {
    const [sedan, suv, bare, leafy] = await Promise.all(['car_sedan', 'car_suv', 'tree_bare', 'tree_leafy'].map((n) => load(`${BASE}models/${n}.glb`)));
    this.carTemplates = { sedan: sedan.scene, suv: suv.scene };
    this.treeTemplates = { bare: bare.scene, leafy: leafy.scene };
    for (const tpl of Object.values(this.carTemplates)) this.prepareCar(tpl);
  }

  /** realistic car materials: clear-coated paint, reflective glass; lamp-lit at night */
  prepareCar(tpl) {
    tpl.traverse((o) => {
      if (!o.isMesh) return;
      o.castShadow = o.receiveShadow = true;
      const m = o.material;
      let nm = m;
      if (m.name === 'Paint') {
        nm = new THREE.MeshPhysicalMaterial({ name: 'Paint', color: m.color, metalness: 0.55, roughness: 0.32, clearcoat: 1, clearcoatRoughness: 0.06 });
      } else if (m.name === 'Glass') {
        nm = new THREE.MeshPhysicalMaterial({ name: 'Glass', color: 0x0a0d10, metalness: 0.1, roughness: 0.04, envMapIntensity: 1.6, side: THREE.DoubleSide });
      } else if (m.name === 'Rim') {
        nm = new THREE.MeshStandardMaterial({ name: 'Rim', color: 0xb9bcc2, metalness: 1, roughness: 0.22 });
      } else if (m.name === 'Headlight' || m.name === 'Taillight') {
        m.emissiveIntensity = 0; // parked: lights off
      }
      if (nm !== m) o.material = nm;
      patchMaterial(o.material, this.U, 'object');
    });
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

    const tag = this.quality === 'phone' ? '2k' : '4k';
    const photoUrl = (t) => `${BASE}${data.imagery.src}-${t}.jpg`;
    // the 2k photo is always in the offline cache, so fall back to it if 4k can't load
    const [gltf, photo] = await Promise.all([load(`${BASE}models/${data.id}.glb`), loadTex(photoUrl(tag)).catch(() => loadTex(photoUrl('2k')))]);
    photo.colorSpace = THREE.SRGBColorSpace;
    photo.flipY = false; // glTF UV convention
    photo.anisotropy = this.renderer.capabilities.getMaxAnisotropy();

    const lm = buildLightMap(data, this.quality === 'phone' ? 256 : 512);
    this.U.uLightMap.value = lm.texture;
    this.U.uLMBounds.value.copy(lm.bounds);

    this.lampMats = [];
    gltf.scene.traverse((o) => {
      if (!o.isMesh) return;
      const m = o.material;
      switch (m.name) {
        case 'Aerial':
          m.map = photo; m.color.set(0xffffff); m.roughness = 0.9; m.metalness = 0;
          patchMaterial(m, this.U, 'ground');
          o.receiveShadow = true;
          break;
        case 'Roof':
          m.map = photo; m.color.set(0xffffff); m.roughness = 0.85; m.metalness = 0;
          o.receiveShadow = true;
          break;
        case 'Building':
          m.color.set(0xffffff); m.roughness = 0.85; m.metalness = 0;
          patchMaterial(m, this.U, 'facade');
          o.receiveShadow = true;
          break;
        case 'LampGlow':
          this.lampMats.push(m);
          break;
        case 'FarGround':
          m.color.set(0x2a2826);
          break;
        default:
          o.castShadow = true;
          patchMaterial(m, this.U, 'object');
      }
    });
    g.add(gltf.scene);

    this.addTrees(data);
    this.addStalls(data);
    this.addLabels(data);
    this.scene.add(g);
    this.lastEnvBake.t = 0; // force a fresh reflection bake for the new place
    this.applyTime();

    const [cx, cy] = centroid(data.lot.poly);
    this.lotCenter = V(cx, cy);
    this.overview(1400);
  }

  /** NYC street trees at their real spots, sized by trunk diameter; bare in winter */
  addTrees(data) {
    if (!data.trees?.length) return;
    const month = +this.time.toLocaleString('en-US', { timeZone: 'America/New_York', month: 'numeric' });
    const leafy = month >= 5 && month <= 10;
    this.treeSeason = leafy;
    const tpl = this.treeTemplates[leafy ? 'leafy' : 'bare'];
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), up = new THREE.Vector3(0, 1, 0);
    tpl.updateMatrixWorld(true);
    tpl.traverse((o) => {
      if (!o.isMesh) return;
      const mat = o.material.clone();
      if (mat.name === 'Leaves') mat.color.set(0x2c4a1c);
      if (mat.name === 'Bark') mat.color.set(0x4a4038);
      patchMaterial(mat, this.U, 'object');
      const inst = new THREE.InstancedMesh(o.geometry, mat, data.trees.length);
      data.trees.forEach((t, i) => {
        const h = THREE.MathUtils.clamp(4.5 + t.dbh * 0.38, 5, 17) / 10;
        q.setFromAxisAngle(up, (t.p[0] * 13.7 + t.p[1] * 7.1) % (Math.PI * 2));
        m.compose(V(t.p[0], t.p[1]), q, new THREE.Vector3(h, h * (0.9 + ((t.dbh * 7) % 5) * 0.04), h));
        inst.setMatrixAt(i, m.multiply(o.matrixWorld));
      });
      inst.castShadow = true;
      inst.receiveShadow = true;
      this.group.add(inst);
    });
  }

  addStalls(data) {
    // invisible-until-needed fills (additive) for picking + hover, and thin outlines
    const fillGeo = new THREE.PlaneGeometry(5.2, 2.5).rotateX(-Math.PI / 2);
    const fillMat = new THREE.MeshBasicMaterial({ transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false });
    const fill = (this.stallMesh = new THREE.InstancedMesh(fillGeo, fillMat, data.stalls.length));
    const frame = frameGeometry(5.3, 2.6, 0.07);
    this.stallLineMat = new THREE.MeshBasicMaterial({ transparent: true, depthWrite: false, opacity: 0.5, toneMapped: false });
    const lines = (this.stallLines = new THREE.InstancedMesh(frame, this.stallLineMat, data.stalls.length));
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), one = new THREE.Vector3(1, 1, 1);
    data.stalls.forEach((s, i) => {
      q.setFromAxisAngle(new THREE.Vector3(0, 1, 0), s.a);
      m.compose(V(s.c[0], s.c[1], 0.05), q, one);
      fill.setMatrixAt(i, m);
      lines.setMatrixAt(i, m);
      fill.setColorAt(i, STALL_FILL.free);
      lines.setColorAt(i, STALL_LINE.free);
    });
    fill.renderOrder = lines.renderOrder = 3;
    this.stallIndex = new Map(data.stalls.map((s, i) => [s.id, i]));
    this.group.add(fill, lines);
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
    const ring = new THREE.Mesh(
      new THREE.RingGeometry(2.3, 2.6, 48).rotateX(-Math.PI / 2),
      new THREE.MeshBasicMaterial({ color: 0xff4fd8, transparent: true, opacity: 0.8, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false }),
    );
    ring.position.copy(V(data.pin[0], data.pin[1], 0.08));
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
      const sig = `${who}|${c.car}|${c.color}|${c.name}|${c.eta}|${c.note}`;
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
        patchMaterial(o.material, this.U, 'object');
      }
    });
    // soft contact shadow so the car sits on the asphalt
    const blob = new THREE.Mesh(
      new THREE.PlaneGeometry(5.6, 2.7).rotateX(-Math.PI / 2),
      new THREE.MeshBasicMaterial({ map: this.shadowTex, transparent: true, depthWrite: false, opacity: 0.8 }),
    );
    blob.position.y = 0.03;
    blob.renderOrder = 2;
    car.add(blob);
    car.position.copy(V(s.c[0], s.c[1], 0));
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
    label.position.set(0, 2.4, 0);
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
      let k = 'free';
      if (o) k = o.who === this.myId ? 'mine' : 'taken';
      if (i === this.hoverIdx && !o) k = 'hover';
      if (s.id === this.selectedId) k = 'selected';
      this.stallMesh.setColorAt(i, STALL_FILL[k]);
      this.stallLines.setColorAt(i, STALL_LINE[k]);
    });
    this.stallMesh.instanceColor.needsUpdate = true;
    this.stallLines.instanceColor.needsUpdate = true;
    this.wake();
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
    this.flyTo(t, t.clone().add(dir.multiplyScalar(14)).setY(7), 1000);
  }

  overview(ms = 1000) {
    if (!this.data) return;
    const [cx, cy] = centroid(this.data.lot.poly);
    // pull back further on tall (phone) screens so the whole lot fits
    const ext = Math.max(...this.data.lot.poly.map(([x, y]) => Math.hypot(x - cx, y - cy))) * Math.max(1, 1.25 / this.camera.aspect);
    this.flyTo(V(cx, cy), V(cx + ext * 0.9, cy - ext * 1.5, ext * 1.2), ms);
  }

  /** keep rendering at full rate for a moment (after input, data or time changes) */
  wake(ms = 1500) {
    this.activeUntil = Math.max(this.activeUntil || 0, performance.now() + ms);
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
    if (!this.raycaster.ray.intersectPlane(new THREE.Plane(new THREE.Vector3(0, 1, 0), -0.05), g)) return -1;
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
    const sunP = sunPosition(this.time, o.lat, o.lon);
    const moonP = moonPosition(this.time, o.lat, o.lon);
    const n = nightFactor(sunP.alt);
    const sunDir = dirFromAltAz(sunP.alt, sunP.az);
    const moonDir = dirFromAltAz(moonP.alt, moonP.az);
    const moonUp = THREE.MathUtils.smoothstep(moonP.alt, -0.02, 0.05);
    this.night = n;
    this.U.uNight.value = n;
    this.U.uLamp.value = n * 0.5;
    this.atmo.update({ sunDir, moonDir, night: n, moonUp });

    // sun: warm near the horizon, casts shadows only while it is up
    const elev = Math.max(sunP.alt, 0);
    const warm = new THREE.Color(0xffb46b).lerp(new THREE.Color(0xfff4e6), THREE.MathUtils.smoothstep(elev, 0.02, 0.45));
    this.sun.color.copy(warm);
    this.sun.intensity = THREE.MathUtils.lerp(3.2, 0, THREE.MathUtils.smoothstep(n, 0, 0.6));
    this.sun.userData.dir = sunDir;
    this.sun.castShadow = n < 0.6;
    // moon: a faint cool key light (phase ignored, NYC skyglow dominates anyway)
    this.moon.intensity = n * moonUp * 0.12;
    this.moon.userData.dir = moonDir;

    this.hemi.color.set(n < 0.5 ? 0xbcd4f0 : 0x3a3446).lerp(new THREE.Color(0x3a3446), Math.max(0, n * 2 - 1));
    this.hemi.groundColor.set(n < 0.5 ? 0x5d5247 : 0x1a1612);
    this.hemi.intensity = THREE.MathUtils.lerp(0.75, 0.32, n);

    // haze / fog matches the horizon: pale blue by day, city-glow brown at night
    const fog = new THREE.Color(0xc8d3df).lerp(new THREE.Color(0x8a6e62), THREE.MathUtils.smoothstep(n, 0.2, 0.6)).lerp(new THREE.Color(0x1b1619), THREE.MathUtils.smoothstep(n, 0.5, 1));
    this.scene.fog.color.copy(fog);
    this.renderer.toneMappingExposure = THREE.MathUtils.lerp(0.75, 1.1, n);
    this.bloom.strength = THREE.MathUtils.lerp(0.12, 0.6, n);
    this.bloom.threshold = THREE.MathUtils.lerp(0.95, 0.7, n);
    for (const m of this.lampMats || []) m.emissiveIntensity = THREE.MathUtils.lerp(0.0, 9, THREE.MathUtils.smoothstep(n, 0.3, 0.7));
    this.container.classList.toggle('is-night', n > 0.5);

    // reflections: re-bake the environment when the sky has changed enough
    const now = performance.now();
    if (Math.abs(sunP.alt - this.lastEnvBake.alt) > 0.01 || now - this.lastEnvBake.t > 600e3) {
      this.scene.environment = this.atmo.bakeEnvironment();
      this.lastEnvBake = { t: now, alt: sunP.alt };
    }
    this.scene.environmentIntensity = THREE.MathUtils.lerp(1.0, 0.35, n);
  }

  frame() {
    const now = performance.now();
    this.controls.update(); // keeps damping going; fires 'change' -> wake()
    // idle: nothing moving, so drop to ~12 fps (just the pin pulse) to save battery
    if (!this.flight && now > this.activeUntil && now - this.lastRender < 80) return;
    this.lastRender = now;
    if (this.flight) {
      const f = this.flight;
      let t = Math.min(1, (now - f.t0) / f.ms);
      t = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
      this.controls.target.lerpVectors(f.fromT, f.toT, t);
      this.camera.position.lerpVectors(f.fromP, f.toP, t);
      if (t >= 1) this.flight = null;
      this.controls.update();
    }
    const target = this.controls.target;
    const dist = this.camera.position.distanceTo(target);
    // shadow frustum and moon follow what you are looking at
    if (this.sun.userData.dir) {
      this.sun.target.position.copy(target);
      this.sun.position.copy(target).addScaledVector(this.sun.userData.dir, 300);
      const span = THREE.MathUtils.clamp(dist * 0.9, 30, 140);
      const cam = this.sun.shadow.camera;
      if (cam.right !== span) {
        Object.assign(cam, { left: -span, right: span, top: span, bottom: -span });
        cam.updateProjectionMatrix();
      }
    }
    if (this.moon.userData.dir) {
      this.moon.target.position.copy(target);
      this.moon.position.copy(target).addScaledVector(this.moon.userData.dir, 300);
    }
    this.atmo.group.position.copy(this.camera.position);
    this.scene.fog.near = dist + 120;
    this.scene.fog.far = dist * 3 + 700;
    // stall outlines fade in as you get close enough to pick one
    if (this.stallLineMat) this.stallLineMat.opacity = THREE.MathUtils.clamp(0.3 + dist / 300, 0.3, 0.7);
    if (this.pinRing) this.pinRing.material.opacity = 0.5 + 0.3 * Math.sin(now / 400);
    this.composer.render();
    this.labels.render(this.scene, this.camera);
    if (now - (this.lastDeclutter || 0) > 150) this.declutter();
  }
}

/** rectangle outline as one flat mesh (thin quads), centred, lying on the ground */
function frameGeometry(w, h, t) {
  const parts = [
    new THREE.PlaneGeometry(w, t).translate(0, h / 2 - t / 2, 0),
    new THREE.PlaneGeometry(w, t).translate(0, -h / 2 + t / 2, 0),
    new THREE.PlaneGeometry(t, h).translate(w / 2 - t / 2, 0, 0),
    new THREE.PlaneGeometry(t, h).translate(-w / 2 + t / 2, 0, 0),
  ];
  const pos = [], idx = [];
  let off = 0;
  for (const p of parts) {
    pos.push(...p.attributes.position.array);
    idx.push(...Array.from(p.index.array, (i) => i + off));
    off += p.attributes.position.count;
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  return g.rotateX(-Math.PI / 2);
}

function centroid(poly) {
  let x = 0, y = 0;
  for (const p of poly) { x += p[0]; y += p[1]; }
  return [x / poly.length, y / poly.length];
}
