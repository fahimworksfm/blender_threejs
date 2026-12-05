import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { CSS2DRenderer, CSS2DObject } from 'three/addons/renderers/CSS2DRenderer.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { BokehPass } from 'three/addons/postprocessing/BokehPass.js';
import { sunPosition, nightFactor } from './sun.js';
import { Atmosphere, buildLightMap, buildOpenMap, patchMaterial, moonPosition, dirFromAltAz, contactShadowTexture } from './look.js';
import { Precipitation, Traffic, Planes, Skyline, Puffs, headlightBeam, glowTexture } from './fx.js';
import { openState } from './hours.js';
import { REAL_CARS, modelFor } from './crew-cars.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';

const BASE = import.meta.env.BASE_URL;
const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
const load = (url) => new Promise((res, rej) => loader.load(url, res, undefined, rej));
const texLoader = new THREE.TextureLoader();
const loadTex = (url) => new Promise((res, rej) => texLoader.load(url, res, undefined, rej));
export const VEHICLES = ['sedan', 'suv', 'coupe', 'pickup', 'bike'];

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
const isHere = (c) => c.eta === 'here';
const arrivedAt = (c) => c.arrived || (isHere(c) ? c.ts : null);

export class World {
  constructor(container) {
    this.container = container;
    this.touch = matchMedia('(pointer: coarse)').matches;
    // phones get a lighter recipe: 2k photo, smaller shadow map, half-res bloom, 2x MSAA, fewer particles
    this.quality = this.touch || Math.min(screen.width, screen.height) < 700 ? 'phone' : 'desktop';
    this.phone = this.quality === 'phone';
    const r = (this.renderer = new THREE.WebGLRenderer({ antialias: false, powerPreference: 'high-performance' }));
    r.setPixelRatio(Math.min(devicePixelRatio, this.phone ? 1.75 : 2));
    r.toneMapping = THREE.ACESFilmicToneMapping;
    r.shadowMap.enabled = true;
    r.shadowMap.type = THREE.PCFSoftShadowMap;
    container.appendChild(r.domElement);

    this.labels = new CSS2DRenderer();
    this.labels.domElement.className = 'labels';
    container.appendChild(this.labels.domElement);

    this.scene = new THREE.Scene();
    this.scene.fog = new THREE.Fog(0x000000, 200, 900);
    this.camera = new THREE.PerspectiveCamera(45, 1, 0.3, 16000);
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
    const sm = this.phone ? 1024 : 2048;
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
      uFlicker: { value: 1 },
      uWet: { value: 0 },
      uSnow: { value: 0 },
      uOpenMap: { value: null },
    };
    this.shadowTex = contactShadowTexture();

    // effects that live outside any one lot
    this.precip = new Precipitation(this.phone);
    this.puffs = new Puffs(this.phone);
    this.scene.add(this.precip.group, this.puffs.points);
    this.weather = { kind: 'clear', intensity: 0, tempC: null };
    this.wet = 0;

    // post: MSAA render, bloom on lamps / lit windows, then tone mapping + sRGB
    const rt = new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, samples: this.phone ? 2 : 4 });
    this.composer = new EffectComposer(r, rt);
    this.composer.addPass(new RenderPass(this.scene, this.camera));
    this.bloom = new UnrealBloomPass(new THREE.Vector2(256, 256), 0.6, 0.55, 0.9);
    this.composer.addPass(this.bloom);
    this.composer.addPass(new OutputPass());

    this.time = new Date();
    this.callbacks = {};
    this.carTemplates = {};
    this.treeTemplates = {};
    this.cars = new Map(); // stall id -> entry { group, real, ghost, tag, claim, who }
    this.drives = [];
    this.pulses = [];
    this.notes = new Map();
    this.hoverIdx = -1;
    this.selectedId = null;
    this.flight = null;
    this.replayAt = null;
    this.mode = 'map'; // map | street
    this.lastEnvBake = { t: 0, alt: 99, cloud: 0 };
    this.clock = new THREE.Clock();

    this.raycaster = new THREE.Raycaster();
    this.pointer = new THREE.Vector2();
    this.downAt = null;
    this.activeUntil = 0;
    this.lastRender = 0;
    r.domElement.addEventListener('pointermove', (e) => this.onMove(e));
    r.domElement.addEventListener('pointerdown', (e) => (this.downAt = [e.clientX, e.clientY, performance.now()]));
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
    const bloomScale = this.phone ? 0.5 : 1;
    this.bloom.resolution.set(w * bloomScale, h * bloomScale);
    this.labels.setSize(w, h);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  async loadCars() {
    const names = [...VEHICLES.map((v) => `car_${v}`), 'tree_bare', 'tree_leafy'];
    const loaded = await Promise.all(names.map((n) => load(`${BASE}models/${n}.glb`)));
    VEHICLES.forEach((v, i) => (this.carTemplates[v] = loaded[i].scene));
    this.treeTemplates = { bare: loaded.at(-2).scene, leafy: loaded.at(-1).scene };
    for (const tpl of Object.values(this.carTemplates)) this.prepareCar(tpl);
  }

  /** one of the crew's real cars, loaded the first time someone with it shows up */
  realTemplate(id) {
    if (this.carTemplates[id]) return this.carTemplates[id];
    this.realLoading ??= new Map();
    if (!this.realLoading.has(id)) {
      this.realLoading.set(id, load(`${BASE}models/real_${id}.glb`).then((gl) => {
        gl.scene.userData = { ...gl.scene.userData, ...(gl.scene.children[0]?.userData || {}) };
        this.prepareCar(gl.scene);
        this.carTemplates[id] = gl.scene;
        if (this.claims) this.setClaims(this.claims, this.myId, { animate: false });
      }).catch((e) => console.warn('car model', id, e)));
    }
    return null;
  }

  /** realistic car materials: clear-coated paint, reflective glass; lamp-lit at night */
  prepareCar(tpl) {
    tpl.updateMatrixWorld(true);
    const plates = [];
    const real = !!tpl.userData.model; // one of the crew's real cars (see crew-cars.js)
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
      } else if (real && m.normalMap) {
        // no tangents in these files: three.js derives them from UV slopes, and the atlas has
        // degenerate UV triangles that come out NaN (which bloom then spreads over the screen)
        m.normalMap = null;
        m.needsUpdate = true;
      }
      // chrome trim on the real cars: mirror-like metal reflects the whole glowing night sky
      // and blooms; real chrome at night mostly shows dark sky with a few bright lamps
      if (real && nm === m && m.metalness > 0.5) m.envMapIntensity = 0.45;
      if (m.userData?.tint) {
        // paint baked into a photo texture: recoloured per car in addCar
        m.userData.tintSource = m.map;
      } else if (m.name === 'Plate') {
        // where the plates are, so each car can get its own lettering
        const p = o.geometry.attributes.position, v = new THREE.Vector3();
        const groups = { front: new THREE.Box3(), rear: new THREE.Box3() };
        for (let i = 0; i < p.count; i++) {
          v.fromBufferAttribute(p, i).applyMatrix4(o.matrixWorld);
          groups[v.x > 0 ? 'front' : 'rear'].expandByPoint(v);
        }
        for (const [side, box] of Object.entries(groups)) {
          if (box.isEmpty()) continue;
          // a real car's own (foreign) plate: hidden, a New York one goes in its place
          if (real) plates.push({ side, box: nyPlateBox(side === 'front' ? box.max.x : box.min.x, box.getCenter(v).y, side === 'front') });
          else plates.push({ side, box });
        }
        if (real) o.visible = false;
      }
      if (nm !== m) o.material = nm;
      patchMaterial(o.material, this.U, 'object');
    });
    // plate spots measured on the model (bumper / tailgate), with a dark holder over its own plate
    for (const p of tpl.userData.plates || []) {
      if (!p.side) continue;
      const front = p.side === 'front';
      plates.push({ side: p.side, box: nyPlateBox(p.x, p.y, front) });
      if (p.back) {
        const h = new THREE.Mesh(new THREE.PlaneGeometry(p.back[0], p.back[1]), new THREE.MeshStandardMaterial({ color: 0x141414, roughness: 0.7 }));
        h.rotation.y = front ? Math.PI / 2 : -Math.PI / 2;
        h.position.set(p.x + (front ? 0.002 : -0.002), p.y, 0);
        patchMaterial(h.material, this.U, 'object');
        tpl.add(h);
      }
    }
    if (real) tpl.userData.lampSpots = tpl.userData.lamps;
    tpl.userData.plates = plates;
    tpl.userData.size = new THREE.Box3().setFromObject(tpl).getSize(new THREE.Vector3());
  }

  // ------------------------------------------------------------------ spot
  async loadSpot(data) {
    if (this.group) {
      this.scene.remove(this.group);
      this.group.traverse((o) => o instanceof CSS2DObject && o.element.remove());
    }
    this.cars.clear();
    this.notes.clear();
    this.drives = [];
    this.puffs.clear();
    this.data = data;
    const g = (this.group = new THREE.Group());

    const tag = this.phone ? '2k' : '4k';
    const photoUrl = (t) => `${BASE}${data.imagery.src}-${t}.jpg`;
    // the 2k photo is always in the offline cache, so fall back to it if 4k can't load
    const [gltf, photo] = await Promise.all([load(`${BASE}models/${data.id}.glb`), loadTex(photoUrl(tag)).catch(() => loadTex(photoUrl('2k')))]);
    photo.colorSpace = THREE.SRGBColorSpace;
    photo.flipY = false; // glTF UV convention
    photo.anisotropy = this.renderer.capabilities.getMaxAnisotropy();

    const lm = buildLightMap(data, this.phone ? 256 : 512);
    this.U.uLightMap.value = lm.texture;
    this.U.uLMBounds.value.copy(lm.bounds);
    this.flickerLamp = lm.flicker;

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
          patchMaterial(m, this.U, 'roof');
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
    this.buildRoutes(data);
    // the city around the lot
    const patch = (m) => patchMaterial(m, this.U, 'object');
    this.traffic = new Traffic(data, this.carTemplates, this.phone, patch);
    this.planes = new Planes(data.origin);
    this.skyline = new Skyline(data.origin);
    g.add(this.traffic.group, this.planes.group, this.skyline.group);
    // the flickering sodium lamp gets its own glow so you can see it stutter
    if (this.flickerLamp) {
      const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: glowTexture(), color: 0xffa64d, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false }));
      s.scale.setScalar(3.2);
      s.position.copy(V(this.flickerLamp.x, this.flickerLamp.y, this.flickerLamp.h - 0.1));
      this.flickerSprite = s;
      g.add(s);
    }
    this.scene.add(g);
    this.lastEnvBake.t = 0; // force a fresh reflection bake for the new place
    this.applyTime();
    this.applyWeather();

    const [cx, cy] = centroid(data.lot.poly);
    this.lotCenter = V(cx, cy);
    if (this.mode === 'street') this.setStreetView(false);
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
    // store signs: one per name, close to the lot, with tonight's hours; tap for a food run
    const seen = new Set();
    this.signs = [];
    for (const p of data.pois) {
      const d = Math.hypot(p.p[0] - lotC[0], p.p[1] - lotC[1]);
      if (d > 140 || seen.has(p.name) || p.kind === 'bicycle_rental') continue;
      seen.add(p.name);
      const b = data.buildings.find((b) => b.id === p.building);
      const cls = 'sign' + (p.name === 'Starbucks' ? ' sign-starbucks' : '');
      const o = mk(cls, '', V(p.p[0], p.p[1], (b?.h ?? 4) + 1.5));
      const name = document.createElement('b');
      name.textContent = p.name;
      const hours = document.createElement('small');
      const run = document.createElement('em');
      run.hidden = true;
      o.element.append(name, hours, run);
      o.element.onclick = () => this.callbacks.sign?.(p);
      this.signs.push({ poi: p, el: o.element, hours, run });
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
    this.updateHours();
  }

  /** storefront lights and sign labels follow each store's real hours at the scene's time */
  updateHours() {
    if (!this.data) return;
    const t = this.time;
    this.U.uOpenMap.value?.dispose();
    this.U.uOpenMap.value = buildOpenMap(this.data, (p) => openState(p, t).open);
    for (const s of this.signs || []) {
      const st = openState(s.poi, t);
      s.el.classList.toggle('closed', !st.open);
      s.hours.textContent = st.label + (st.known ? '' : ' (usual hours)');
    }
  }

  // ------------------------------------------------------------------ driving routes
  /** a graph of the lot's aisles, so arriving cars drive in along them instead of through cars */
  buildRoutes(data) {
    const nodes = [];
    const edges = [];
    const add = (x, y) => nodes.push([x, y]) - 1;
    for (const a of data.aisles) {
      let prev = null;
      for (let i = 0; i < a.length; i++) {
        const [x, y] = a[i];
        if (prev !== null) {
          // subdivide long runs so cars can join the aisle anywhere
          const [px, py] = nodes[prev];
          const n = Math.ceil(Math.hypot(x - px, y - py) / 6);
          for (let k = 1; k <= n; k++) {
            const id = add(px + ((x - px) * k) / n, py + ((y - py) * k) / n);
            edges.push([prev, id]);
            prev = id;
          }
        } else prev = add(x, y);
      }
    }
    // junctions: aisles that meet or nearly meet
    for (let i = 0; i < nodes.length; i++) for (let j = i + 1; j < nodes.length; j++) {
      if (Math.hypot(nodes[i][0] - nodes[j][0], nodes[i][1] - nodes[j][1]) < 6.5) edges.push([i, j]);
    }
    const adj = nodes.map(() => []);
    for (const [a, b] of edges) {
      const w = Math.hypot(nodes[a][0] - nodes[b][0], nodes[a][1] - nodes[b][1]);
      adj[a].push([b, w]);
      adj[b].push([a, w]);
    }
    // the entrance: the aisle point closest to a real street
    const streets = data.roads.filter((r) => r.kind !== 'service' && r.kind !== 'footway' && r.kind !== 'parking_aisle');
    let best = { d: Infinity };
    nodes.forEach(([x, y], i) => {
      for (const r of streets) for (const [sx, sy] of r.line) {
        const d = Math.hypot(sx - x, sy - y);
        if (d < best.d) best = { d, i, street: [sx, sy] };
      }
    });
    this.routes = nodes.length ? { nodes, adj, entry: best.i, street: best.street } : null;
  }

  route(stall) {
    const R = this.routes;
    const s = stall;
    const ux = Math.cos(s.a), uy = Math.sin(s.a);
    // which end of the stall faces an aisle?
    const near = (x, y) => {
      let bi = -1, bd = Infinity;
      R?.nodes.forEach(([nx, ny], i) => { const d = Math.hypot(nx - x, ny - y); if (d < bd) { bd = d; bi = i; } });
      return [bi, bd];
    };
    const fronts = [1, -1].map((sg) => {
      const fx = s.c[0] + ux * sg * 6.2, fy = s.c[1] + uy * sg * 6.2;
      return { sg, fx, fy, n: near(fx, fy) };
    }).sort((a, b) => a.n[1] - b.n[1]);
    const f = fronts[0];
    const pts = [];
    if (R) {
      const [sx, sy] = R.street;
      const [ex, ey] = R.nodes[R.entry];
      const dx = ex - sx, dy = ey - sy, l = Math.hypot(dx, dy) || 1;
      pts.push([sx - (dx / l) * 18, sy - (dy / l) * 18], [sx, sy]);
      // Dijkstra over the aisle graph
      const dist = new Float64Array(R.nodes.length).fill(Infinity), prev = new Int32Array(R.nodes.length).fill(-1), done = new Uint8Array(R.nodes.length);
      dist[R.entry] = 0;
      for (;;) {
        let u = -1, ud = Infinity;
        for (let i = 0; i < dist.length; i++) if (!done[i] && dist[i] < ud) { ud = dist[i]; u = i; }
        if (u < 0 || u === f.n[0]) break;
        done[u] = 1;
        for (const [v, w] of R.adj[u]) if (ud + w < dist[v]) { dist[v] = ud + w; prev[v] = u; }
      }
      const path = [];
      for (let v = f.n[0]; v >= 0; v = prev[v]) path.unshift(R.nodes[v]);
      if (path[0] !== R.nodes[R.entry]) path.unshift(R.nodes[R.entry]);
      pts.push(...path);
    } else {
      pts.push([s.c[0] + ux * f.sg * 30, s.c[1] + uy * f.sg * 30]);
    }
    // swing wide, then pull in nose-first
    pts.push([f.fx - uy * 2.5 * f.sg, f.fy + ux * 2.5 * f.sg], [s.c[0] + ux * f.sg * 2.2, s.c[1] + uy * f.sg * 2.2], [s.c[0], s.c[1]]);
    const clean = [];
    for (const p of pts) if (!clean.length || Math.hypot(p[0] - clean.at(-1)[0], p[1] - clean.at(-1)[1]) > 1.2) clean.push(p);
    const curve = new THREE.CatmullRomCurve3(clean.map(([x, y]) => V(x, y)), false, 'centripetal', 0.5);
    return { curve, yaw: s.a + (f.sg > 0 ? Math.PI : 0) };
  }

  // ------------------------------------------------------------------ claims
  /** claims: { who: claim }; arrivals since the last call drive in (animate = true once loaded) */
  setClaims(claims, myId, { animate = true } = {}) {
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
      const model = modelFor(c);
      const ready = !REAL_CARS[model] || !!this.realTemplate(model);
      const sig = `${who}|${model}|${ready}|${c.color}|${c.name}|${c.plate}`;
      let e = this.cars.get(c.stall);
      if (e && e.sig !== sig) { this.removeCar(c.stall); e = null; }
      const wasHere = e ? isHere(e.claim) : null;
      if (!e) e = this.addCar(c, who, who === myId, sig);
      e.claim = c;
      this.updateTag(e);
      // drive in when someone arrives (or parks as "here now") while we're watching
      const fresh = Date.now() - (arrivedAt(c) || 0) < 120e3;
      if (animate && isHere(c) && (wasHere === false || (wasHere === null && fresh && this.loadedAt && performance.now() - this.loadedAt > 1500))) this.driveIn(e);
    }
    for (const id of [...this.cars.keys()]) if (!keep.has(id)) this.removeCar(id);
    this.loadedAt ??= performance.now();
    this.applyCarStates();
    this.paintStalls();
  }

  makePlate(text) {
    const c = document.createElement('canvas');
    c.width = 256; c.height = 128;
    const g = c.getContext('2d');
    // New York "Excelsior" plate: white, blue band on top, gold band below, dark blue letters
    g.fillStyle = '#f4f2ea'; g.fillRect(0, 0, 256, 128);
    g.fillStyle = '#1d3a8a'; g.fillRect(0, 0, 256, 26);
    g.fillStyle = '#e0a526'; g.fillRect(0, 112, 256, 16);
    g.fillStyle = '#fff'; g.font = 'bold 18px sans-serif'; g.textAlign = 'center'; g.fillText('NEW YORK', 128, 20);
    g.fillStyle = '#16244e'; g.font = 'bold 64px "Arial Narrow", sans-serif'; g.textBaseline = 'middle';
    g.fillText(text, 128, 70, 236);
    const t = new THREE.CanvasTexture(c);
    t.colorSpace = THREE.SRGBColorSpace;
    t.anisotropy = 4;
    return t;
  }

  addCar(c, who, mine, sig) {
    const s = this.data.stalls[this.stallIndex.get(c.stall)];
    const model = modelFor(c);
    const tpl = (REAL_CARS[model] ? this.carTemplates[model] : null) || this.carTemplates[REAL_CARS[model]?.base || model] || this.carTemplates.sedan;
    const group = new THREE.Group();
    group.position.copy(V(s.c[0], s.c[1], 0));
    group.rotation.y = s.a;

    // the real car: own paint, own lights (so it can flash), own plates
    const real = tpl.clone(true);
    const lights = [];
    real.traverse((o) => {
      if (!o.isMesh) return;
      const n = o.material.name;
      const tintSrc = o.material.userData?.tintSource;
      if (tintSrc?.isTexture) {
        o.material = o.material.clone();
        o.material.userData = {};
        o.material.map = tintTexture(tintSrc, c.color || '#e8e8e8');
        patchMaterial(o.material, this.U, 'object');
      }
      if (n === 'Paint' || n === 'Headlight' || n === 'Taillight') {
        o.material = o.material.clone();
        if (n === 'Paint') o.material.color.set(c.color || '#888888');
        else lights.push(o.material);
        patchMaterial(o.material, this.U, 'object');
      }
    });
    // real cars: glows where their head- and taillights are
    for (const [k, list] of Object.entries(tpl.userData.lampSpots || {})) {
      for (const p of list) {
        const gl = lampGlow(k === 'front' ? 0xfff4e0 : 0xff2a14, k === 'front' ? 0.42 : 0.34);
        gl.sprite.position.set(p[0] + (k === 'front' ? 0.03 : -0.03), p[1], p[2]);
        real.add(gl.sprite);
        lights.push(gl);
      }
    }
    const plateText = (c.plate || initials(c.name)).toUpperCase().slice(0, 8);
    const plateTex = this.makePlate(plateText);
    for (const { side, box } of tpl.userData.plates || []) {
      const size = box.getSize(new THREE.Vector3()), ctr = box.getCenter(new THREE.Vector3());
      const p = new THREE.Mesh(new THREE.PlaneGeometry(size.z * 0.98, size.y * 0.95), new THREE.MeshStandardMaterial({ map: plateTex, roughness: 0.5 }));
      p.rotation.y = side === 'front' ? Math.PI / 2 : -Math.PI / 2;
      p.position.set(side === 'front' ? box.max.x + 0.004 : box.min.x - 0.004, ctr.y, ctr.z);
      patchMaterial(p.material, this.U, 'object');
      real.add(p);
    }
    // soft contact shadow so the car sits on the asphalt
    const sz = tpl.userData.size;
    const blob = new THREE.Mesh(
      new THREE.PlaneGeometry(sz.x * 1.2, sz.z * 1.4).rotateX(-Math.PI / 2),
      new THREE.MeshBasicMaterial({ map: this.shadowTex, transparent: true, depthWrite: false, opacity: 0.8 }),
    );
    blob.position.y = 0.03;
    blob.renderOrder = 2;
    real.add(blob);
    const beam = headlightBeam();
    beam.visible = false;
    real.add(beam);

    // the "on the way" hologram: same shape, see-through, in their colour
    const ghost = tpl.clone(true);
    const gm = new THREE.MeshBasicMaterial({ color: c.color || '#888888', transparent: true, opacity: 0.22, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false });
    ghost.traverse((o) => o.isMesh && ((o.material = gm), (o.castShadow = false)));

    const el = document.createElement('div');
    el.className = 'tag' + (mine ? ' tag-mine' : '');
    const label = new CSS2DObject(el);
    label.position.set(0, (sz.y || 1.5) + 0.9, 0);
    group.add(real, ghost, label);
    this.group.add(group);
    const e = { group, real, ghost, label, el, lights, beam, claim: c, who, mine, sig, stall: s, yaw: s.a };
    group.userData.entry = e;
    this.cars.set(c.stall, e);
    return e;
  }

  updateTag(e) {
    const c = e.claim;
    e.el.replaceChildren();
    const b = document.createElement('b');
    b.textContent = c.name;
    e.el.append(b);
    let status = '';
    if (!isHere(c)) {
      if (c.left) {
        const mins = etaMinutes(c.eta);
        status = c.away != null ? `on the way · ${c.away < 1 ? Math.round(c.away * 1000) + ' m' : c.away.toFixed(1) + ' km'} out` : 'on the way';
        if (mins != null && mins > 0) status += ` · ~${mins} min`;
      } else status = c.eta ? `around ${c.eta}` : '';
    }
    if (status) {
      const sp = document.createElement('span');
      sp.textContent = status;
      e.el.append(sp);
    }
    if (c.note) {
      const note = document.createElement('i');
      note.textContent = c.note;
      e.el.append(note);
    }
    e.el.classList.toggle('tag-coming', !isHere(c));
  }

  /** show the real car or the hologram (or nothing) for each claim, honouring replay time */
  applyCarStates() {
    const t = this.replayAt;
    for (const e of this.cars.values()) {
      const c = e.claim;
      let state = isHere(c) ? 'here' : 'coming';
      if (t != null) {
        const arr = arrivedAt(c);
        state = arr && arr <= t ? 'here' : c.ts <= t ? 'coming' : 'none';
      }
      const driving = this.drives.some((d) => d.e === e);
      e.real.visible = state === 'here' || driving;
      e.ghost.visible = state === 'coming' && !driving;
      e.label.visible = state !== 'none';
      e.el.style.display = state === 'none' ? 'none' : '';
    }
  }

  removeCar(stall) {
    const e = this.cars.get(stall);
    e.group.traverse((o) => o instanceof CSS2DObject && o.element.remove());
    this.group.remove(e.group);
    this.drives = this.drives.filter((d) => d.e !== e);
    this.cars.delete(stall);
  }

  /** the arrival: headlights on, in off the street, along the aisles and into the stall */
  driveIn(e) {
    const { curve, yaw } = this.route(e.stall);
    e.group.position.set(0, 0, 0);
    e.group.rotation.y = 0;
    e.yaw = yaw;
    const len = curve.getLength();
    this.drives = this.drives.filter((d) => d.e !== e);
    this.drives.push({ e, curve, len, s: 0, speed: Math.max(6.5, len / 9), t0: performance.now() }); // ~10 s whatever the route
    for (const m of e.lights) m.emissiveIntensity = 3;
    e.beam.visible = this.night > 0.3;
    this.wake(len / 6 * 1000 + 3000);
  }

  stepDrives(dt) {
    for (const d of [...this.drives]) {
      // ease in at the street, slow down for the last few metres
      const left = d.len - d.s;
      const v = d.speed * THREE.MathUtils.clamp(left / 6, 0.25, 1) * THREE.MathUtils.clamp(0.4 + d.s / 8, 0.4, 1);
      d.s = Math.min(d.len, d.s + v * dt);
      // a slow phone or a tab that was in the background: never leave a car stuck halfway
      if (performance.now() - d.t0 > 20e3) d.s = d.len;
      const u = d.s / d.len;
      const p = d.curve.getPointAt(u);
      const tan = d.curve.getTangentAt(u);
      const e = d.e;
      e.real.position.copy(p).sub(e.group.position);
      e.real.rotation.y = Math.atan2(-tan.z, tan.x);
      e.label.position.set(p.x, e.label.position.y, p.z);
      if (d.s >= d.len) {
        this.drives.splice(this.drives.indexOf(d), 1);
        // settle into the stall frame
        e.group.position.copy(V(e.stall.c[0], e.stall.c[1]));
        e.group.rotation.y = e.yaw;
        e.real.position.set(0, 0, 0);
        e.real.rotation.y = 0;
        e.label.position.set(0, e.label.position.y, 0);
        for (const m of e.lights) m.emissiveIntensity = 0;
        e.beam.visible = false;
        this.sound?.door();
        this.applyCarStates();
        // a cold night: exhaust as the engine shuts off, then breath by the driver's door
        if (this.weather.tempC != null && this.weather.tempC < 10) {
          const now = performance.now();
          const rear = new THREE.Vector3(-2.3, 0.35, 0.5).applyMatrix4(this.matrixFor(e));
          const door = new THREE.Vector3(0.2, 1.65, 1.6).applyMatrix4(this.matrixFor(e));
          this.puffs.emit(rear, now + 4000, 6, 1.2);
          setTimeout(() => this.puffs.emit(door, performance.now() + 20000, 0.7, 0.6), 2500);
        }
      }
    }
  }
  matrixFor(e) {
    return new THREE.Matrix4().compose(V(e.stall.c[0], e.stall.c[1]), new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), e.yaw), new THREE.Vector3(1, 1, 1));
  }

  /** honk / flash: lights blink (and a ripple) on the target's car for everyone watching */
  ping(who, kind) {
    const e = [...this.cars.values()].find((x) => x.who === who);
    if (!e) return false;
    this.pulses.push({ e, t0: performance.now(), kind });
    const ring = new THREE.Mesh(
      new THREE.RingGeometry(0.9, 1.1, 48).rotateX(-Math.PI / 2),
      new THREE.MeshBasicMaterial({ color: kind === 'honk' ? 0xffc93c : 0x9fd8ff, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false }),
    );
    ring.position.copy(e.group.position).setY(0.1);
    ring.renderOrder = 4;
    this.group.add(ring);
    this.pulses.at(-1).ring = ring;
    if (kind === 'honk') this.sound?.honk();
    this.wake(2500);
    return true;
  }
  stepPulses(now) {
    for (const p of [...this.pulses]) {
      const t = (now - p.t0) / 1000;
      const on = t < 1.6 && Math.floor(t / 0.22) % 2 === 0;
      if (!this.drives.some((d) => d.e === p.e)) for (const m of p.e.lights) m.emissiveIntensity = on ? 4 : 0;
      p.ring.scale.setScalar(1 + t * 6);
      p.ring.material.opacity = Math.max(0, 1 - t / 1.6);
      if (t > 1.7) {
        this.group.remove(p.ring);
        this.pulses.splice(this.pulses.indexOf(p), 1);
      }
    }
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

  // ------------------------------------------------------------------ notes + food runs
  /** notes: [{id, x, y, text, name, ts, mine}], runs: [{id, place, count, mine}] for this lot */
  setOverlays({ notes = [], runs = [] }) {
    if (!this.data) return;
    const ids = new Set(notes.map((n) => n.id));
    for (const [id, o] of this.notes) if (!ids.has(id)) { o.element.remove(); this.group.remove(o); this.notes.delete(id); }
    for (const n of notes) {
      let o = this.notes.get(n.id);
      if (!o) {
        const el = document.createElement('div');
        el.className = 'note';
        o = new CSS2DObject(el);
        o.position.copy(V(n.x, n.y, 1.2));
        el.onclick = () => this.callbacks.note?.(n.id);
        this.group.add(o);
        this.notes.set(n.id, o);
      }
      const mins = Math.max(1, Math.round(60 - (Date.now() - n.ts) / 60e3));
      o.element.replaceChildren(Object.assign(document.createElement('b'), { textContent: n.text }), Object.assign(document.createElement('small'), { textContent: `${n.name || 'someone'} · ${mins} min left` }));
      o.element.classList.toggle('note-mine', !!n.mine);
    }
    for (const s of this.signs || []) {
      const r = runs.find((x) => x.place === s.poi.name);
      s.run.hidden = !r;
      if (r) s.run.textContent = `food run · ${r.count} order${r.count === 1 ? '' : 's'}`;
      s.el.classList.toggle('has-run', !!r);
    }
    this.wake();
  }

  /** ground point under a screen position (for dropping notes) */
  groundAt(clientX, clientY) {
    const rect = this.renderer.domElement.getBoundingClientRect();
    this.pointer.set(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1);
    this.raycaster.setFromCamera(this.pointer, this.camera);
    const g = new THREE.Vector3();
    if (!this.raycaster.ray.intersectPlane(new THREE.Plane(new THREE.Vector3(0, 1, 0), 0), g)) return null;
    return [g.x, -g.z];
  }

  // ------------------------------------------------------------------ camera
  focusStall(stallId) {
    const i = this.stallIndex?.get(stallId);
    if (i === undefined) return;
    const s = this.data.stalls[i];
    const t = V(s.c[0], s.c[1]);
    if (this.mode === 'street') {
      const d = t.clone().sub(this.camera.position).setY(0);
      const pos = t.clone().sub(d.setLength(Math.min(d.length(), 9))).setY(1.65);
      return this.flyTo(t.clone().setY(1.0), pos, 1000);
    }
    const dir = this.camera.position.clone().sub(this.controls.target).setY(0).normalize();
    this.flyTo(t, t.clone().add(dir.multiplyScalar(14)).setY(7), 1000);
  }

  overview(ms = 1000) {
    if (!this.data) return;
    if (this.mode === 'street') this.setStreetView(false);
    const [cx, cy] = centroid(this.data.lot.poly);
    // pull back further on tall (phone) screens so the whole lot fits
    const ext = Math.max(...this.data.lot.poly.map(([x, y]) => Math.hypot(x - cx, y - cy))) * Math.max(1, 1.25 / this.camera.aspect);
    this.flyTo(V(cx, cy), V(cx + ext * 0.9, cy - ext * 1.5, ext * 1.2), ms);
  }

  /** opening shot: in from high over the East River with Manhattan behind, down to the lot */
  intro() {
    if (!this.data) return;
    const [cx, cy] = centroid(this.data.lot.poly);
    this.camera.position.copy(V(cx - 1400, cy - 500, 520));
    this.controls.target.copy(V(cx - 200, cy - 60, 0));
    this.controls.maxDistance = 3000;
    this.controls.update();
    this.overview(4800);
    setTimeout(() => (this.controls.maxDistance = 380), 5000);
  }

  /** street view: stand in the lot at eye height; drag to look around, tap the ground to walk */
  setStreetView(on, at) {
    const c = this.controls;
    if (on === (this.mode === 'street')) return;
    this.mode = on ? 'street' : 'map';
    this.container.classList.toggle('is-street', on);
    if (on) {
      const p = at || this.data.pin;
      const [cx, cy] = centroid(this.data.lot.poly);
      const eye = V(p[0], p[1], 1.65);
      const look = V(cx, cy, 1.5).sub(eye).setY(0).normalize();
      Object.assign(c, { minDistance: 0.05, maxDistance: 0.05, enablePan: false, enableZoom: false, rotateSpeed: -0.35, minPolarAngle: 0.35, maxPolarAngle: 2.5 });
      c.touches = { ONE: THREE.TOUCH.ROTATE, TWO: THREE.TOUCH.ROTATE };
      c.mouseButtons = { LEFT: THREE.MOUSE.ROTATE, MIDDLE: THREE.MOUSE.ROTATE, RIGHT: THREE.MOUSE.ROTATE };
      this.flyTo(eye.clone().add(look.multiplyScalar(0.05)), eye, 1600);
      this.camera.fov = 62;
    } else {
      Object.assign(c, { minDistance: 5, maxDistance: 380, enablePan: true, enableZoom: true, rotateSpeed: 1, minPolarAngle: 0, maxPolarAngle: 1.45 });
      c.touches = { ONE: THREE.TOUCH.PAN, TWO: THREE.TOUCH.DOLLY_ROTATE };
      c.mouseButtons = { LEFT: THREE.MOUSE.ROTATE, MIDDLE: THREE.MOUSE.DOLLY, RIGHT: THREE.MOUSE.PAN };
      this.camera.fov = 45;
    }
    this.camera.updateProjectionMatrix();
    this.callbacks.mode?.(this.mode);
    this.wake(2000);
  }

  walkTo(x, y) {
    const from = this.camera.position.clone();
    const to = V(x, y, 1.65);
    const d = to.clone().sub(from).setY(0);
    if (d.length() > 45) to.copy(from).add(d.setLength(45)).setY(1.65);
    const look = this.controls.target.clone().sub(from);
    this.flyTo(to.clone().add(look), to, THREE.MathUtils.clamp(d.length() * 90, 500, 3500));
  }

  /** keep rendering at full rate for a moment (after input, data or time changes) */
  wake(ms = 1500) {
    this.activeUntil = Math.max(this.activeUntil || 0, performance.now() + ms);
  }

  flyTo(target, pos, ms) {
    this.wake(ms + 500);
    this.flight = { t0: performance.now(), ms, fromT: this.controls.target.clone(), toT: target, fromP: this.camera.position.clone(), toP: pos };
  }

  // ------------------------------------------------------------------ photo mode
  async setPhotoMode(on) {
    this.photo = on;
    if (on && !this.bokeh) {
      this.bokeh = new BokehPass(this.scene, this.camera, { focus: 50, aperture: 0.00012, maxblur: 0.006 });
      this.composer.insertPass(this.bokeh, 1);
    }
    if (this.bokeh) this.bokeh.enabled = on;
    this.wake(1000);
  }
  /** the current view as a JPEG, rendered at full quality */
  snapshot() {
    this.composer.render();
    this.labels.render(this.scene, this.camera);
    return new Promise((res) => this.renderer.domElement.toBlob(res, 'image/jpeg', 0.93));
  }

  // ------------------------------------------------------------------ replay
  /** show the lot as it was at time t (ms), or live (null) */
  setReplay(t) {
    this.replayAt = t;
    this.applyCarStates();
    if (t != null) this.setTime(new Date(t));
    this.wake();
  }

  // ------------------------------------------------------------------ input
  pick(e) {
    if (!this.stallMesh) return -1;
    const rect = this.renderer.domElement.getBoundingClientRect();
    this.pointer.set(((e.clientX - rect.left) / rect.width) * 2 - 1, -((e.clientY - rect.top) / rect.height) * 2 + 1);
    this.raycaster.setFromCamera(this.pointer, this.camera);
    const hit = this.raycaster.intersectObject(this.stallMesh)[0];
    if (hit) return hit.instanceId;
    if (e.pointerType === 'mouse' || this.mode === 'street') return -1;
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

  pickCar(e) {
    const rect = this.renderer.domElement.getBoundingClientRect();
    this.pointer.set(((e.clientX - rect.left) / rect.width) * 2 - 1, -((e.clientY - rect.top) / rect.height) * 2 + 1);
    this.raycaster.setFromCamera(this.pointer, this.camera);
    const vis = [...this.cars.values()].filter((x) => x.real.visible).map((x) => x.real);
    const hit = this.raycaster.intersectObjects(vis, true)[0];
    if (!hit) return null;
    let o = hit.object;
    while (o && !o.userData.entry) o = o.parent;
    return o?.userData.entry || null;
  }

  onMove(e) {
    this.wake();
    if (e.buttons || e.pointerType !== 'mouse' || this.mode === 'street') return;
    const i = this.pick(e);
    if (i !== this.hoverIdx) {
      this.hoverIdx = i;
      this.renderer.domElement.style.cursor = i >= 0 ? 'pointer' : '';
      this.paintStalls();
    }
  }

  onUp(e) {
    if (!this.downAt || Math.hypot(e.clientX - this.downAt[0], e.clientY - this.downAt[1]) > 6) return;
    const long = performance.now() - this.downAt[2] > 550;
    if (long) {
      const p = this.groundAt(e.clientX, e.clientY);
      if (p) this.callbacks.longpress?.(p);
      return;
    }
    if (this.callbacks.tapGround && this.tapMode) {
      const p = this.groundAt(e.clientX, e.clientY);
      if (p) return this.callbacks.tapGround(p);
    }
    const car = this.pickCar(e);
    if (car && car.who !== this.myId) return this.callbacks.car?.(car.who, car.claim);
    const i = this.pick(e);
    if (this.mode !== 'street') {
      if (i >= 0) this.callbacks.stall?.(this.data.stalls[i]);
      return;
    }
    // street view: tap a stall right in front of you to park, anywhere else to walk there
    if (i >= 0 && this.camera.position.distanceTo(V(...this.data.stalls[i].c, 1.65)) < 12) return this.callbacks.stall?.(this.data.stalls[i]);
    const p = this.groundAt(e.clientX, e.clientY);
    if (p) this.walkTo(p[0], p[1]);
  }

  // hide labels that collide on screen; car tags win over the pin, then signs, then streets
  declutter() {
    this.lastDeclutter = performance.now();
    const els = [...this.labels.domElement.children].filter((e) => e.style.display !== 'none');
    const rank = (e) => (e.classList.contains('tag-mine') ? 0 : e.classList.contains('tag') ? 1 : e.classList.contains('note') ? 1.5 : e.classList.contains('pin') ? 2 : e.classList.contains('sign') ? 3 : 4);
    els.sort((a, b) => rank(a) - rank(b));
    const placed = [];
    for (const e of els) {
      e.style.visibility = '';
      const r = e.getBoundingClientRect();
      if (placed.some((p) => r.left < p.right + 4 && r.right > p.left - 4 && r.top < p.bottom + 2 && r.bottom > p.top - 2)) e.style.visibility = 'hidden';
      else placed.push(r);
    }
  }

  // ------------------------------------------------------------------ time of day + weather
  setTime(date) {
    const prevMin = Math.floor(this.time / 60e3);
    this.time = date;
    this.applyTime();
    if (Math.floor(date / 60e3) !== prevMin) this.updateHours();
  }

  /** { kind: clear|cloudy|rain|snow|fog, intensity 0..1, tempC } */
  setWeather(wx) {
    this.weather = wx || { kind: 'clear', intensity: 0, tempC: null };
    this.applyWeather();
    this.applyTime();
  }

  applyWeather() {
    const w = this.weather;
    this.cloud = { clear: 0, cloudy: 0.75, rain: 0.95, snow: 0.95, fog: 0.85 }[w.kind] ?? 0;
    this.wetTarget = w.kind === 'rain' ? 0.6 + 0.4 * w.intensity : 0;
    this.U.uSnow.value = w.kind === 'snow' ? 0.55 + 0.45 * w.intensity : 0;
    this.precip.set(w.kind, w.intensity, this.night || 0);
    this.fogScale = w.kind === 'fog' ? 0.22 : w.kind === 'snow' ? 0.45 : w.kind === 'rain' ? 0.65 : 1;
    this.wake();
  }

  applyTime() {
    this.wake();
    const o = this.data?.origin || { lat: 40.756, lon: -73.9 };
    const sunP = sunPosition(this.time, o.lat, o.lon);
    const moonP = moonPosition(this.time, o.lat, o.lon);
    const n = nightFactor(sunP.alt);
    const cloud = this.cloud || 0;
    const sunDir = dirFromAltAz(sunP.alt, sunP.az);
    const moonDir = dirFromAltAz(moonP.alt, moonP.az);
    const moonUp = THREE.MathUtils.smoothstep(moonP.alt, -0.02, 0.05);
    this.night = n;
    this.sunDir = sunDir;
    this.U.uNight.value = n;
    this.U.uLamp.value = n * 0.5;
    this.atmo.update({ sunDir, moonDir, night: n, moonUp, cloud });

    // sun: warm near the horizon, casts shadows only while it is up (and not overcast)
    const elev = Math.max(sunP.alt, 0);
    const warm = new THREE.Color(0xffb46b).lerp(new THREE.Color(0xfff4e6), THREE.MathUtils.smoothstep(elev, 0.02, 0.45));
    this.sun.color.copy(warm);
    this.sun.intensity = THREE.MathUtils.lerp(3.2, 0, THREE.MathUtils.smoothstep(n, 0, 0.6)) * (1 - cloud * 0.75);
    this.sun.userData.dir = sunDir;
    this.sun.castShadow = n < 0.6 && cloud < 0.7;
    this.moon.intensity = n * moonUp * 0.12 * (1 - cloud);
    this.moon.userData.dir = moonDir;

    this.hemi.color.set(n < 0.5 ? 0xbcd4f0 : 0x3a3446).lerp(new THREE.Color(0x3a3446), Math.max(0, n * 2 - 1));
    this.hemi.groundColor.set(n < 0.5 ? 0x5d5247 : 0x1a1612);
    this.hemi.intensity = THREE.MathUtils.lerp(0.75, 0.32, n) * (1 + cloud * 0.5 * (1 - n));

    // haze / fog matches the horizon: pale blue by day, city-glow brown at night, grey when overcast
    const fog = new THREE.Color(0xc8d3df).lerp(new THREE.Color(0xa9adb3), cloud)
      .lerp(new THREE.Color(0x8a6e62), THREE.MathUtils.smoothstep(n, 0.2, 0.6))
      .lerp(new THREE.Color(0x1b1619).lerp(new THREE.Color(0x2a1f1c), cloud), THREE.MathUtils.smoothstep(n, 0.5, 1));
    this.scene.fog.color.copy(fog);
    this.renderer.toneMappingExposure = THREE.MathUtils.lerp(0.75, 1.1, n) * (1 + cloud * 0.15 * (1 - n));
    this.bloom.strength = THREE.MathUtils.lerp(0.12, 0.6, n) + (this.wetTarget || 0) * 0.15 * n;
    this.bloom.threshold = THREE.MathUtils.lerp(0.95, 0.7, n);
    for (const m of this.lampMats || []) m.emissiveIntensity = THREE.MathUtils.lerp(0.0, 9, THREE.MathUtils.smoothstep(n, 0.3, 0.7));
    this.traffic?.setNight(n);
    this.precip.set(this.weather.kind, this.weather.intensity, n);
    this.container.classList.toggle('is-night', n > 0.5);

    // reflections: re-bake the environment when the sky has changed enough
    const now = performance.now();
    if (Math.abs(sunP.alt - this.lastEnvBake.alt) > 0.01 || Math.abs(cloud - this.lastEnvBake.cloud) > 0.05 || now - this.lastEnvBake.t > 600e3) {
      this.scene.environment = this.atmo.bakeEnvironment();
      this.lastEnvBake = { t: now, alt: sunP.alt, cloud };
    }
    this.scene.environmentIntensity = THREE.MathUtils.lerp(1.0, 0.35, n) * (1 - cloud * 0.3);
  }

  frame() {
    const now = performance.now();
    const dt = Math.min(this.clock.getDelta(), 0.1);
    const t = this.clock.elapsedTime;
    this.controls.update(); // keeps damping going; fires 'change' -> wake()
    // the city keeps moving (traffic, planes, weather) so idle frames run at ~24 fps, not 60
    const busy = this.flight || this.drives.length || this.pulses.length || now < this.activeUntil;
    if (!busy && now - this.lastRender < 41) return;
    const fdt = Math.min((now - (this.lastRender || now)) / 1000, 0.1);
    this.lastRender = now;
    if (this.flight) {
      const f = this.flight;
      let k = Math.min(1, (now - f.t0) / f.ms);
      k = k < 0.5 ? 4 * k * k * k : 1 - Math.pow(-2 * k + 2, 3) / 2;
      this.controls.target.lerpVectors(f.fromT, f.toT, k);
      this.camera.position.lerpVectors(f.fromP, f.toP, k);
      if (k >= 1) this.flight = null;
      this.controls.update();
    }
    const target = this.controls.target;
    const dist = this.mode === 'street' ? 20 : this.camera.position.distanceTo(target);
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
    const fs = this.fogScale || 1;
    this.scene.fog.near = (dist + 120) * fs;
    this.scene.fog.far = (dist * 3 + 700) * fs;
    // wet ground dries / soaks gradually
    this.wet += ((this.wetTarget || 0) - this.wet) * Math.min(1, fdt * 0.5);
    this.U.uWet.value = this.wet;
    // the old sodium lamp: steady, then stutters for a second or so every ten-ish seconds
    const cyc = t % 11;
    const fl = cyc > 9.4 ? (Math.sin(t * 47) * Math.sin(t * 13.1) > 0.1 ? 0.15 : 1) : 1;
    this.U.uFlicker.value = fl;
    if (this.flickerSprite) this.flickerSprite.material.opacity = fl * THREE.MathUtils.smoothstep(this.night || 0, 0.3, 0.7);
    // stall outlines fade with distance; hide in street view
    if (this.stallLineMat) this.stallLineMat.opacity = this.mode === 'street' ? 0.25 : THREE.MathUtils.clamp(0.3 + dist / 300, 0.3, 0.7);
    if (this.pinRing) this.pinRing.material.opacity = 0.5 + 0.3 * Math.sin(now / 400);
    // the living city
    this.stepDrives(Math.min((now - (this.lastDrive || now)) / 1000, 0.5));
    this.lastDrive = now;
    this.stepPulses(now);
    this.traffic?.update(fdt);
    this.planes?.update(fdt, t, this.night || 0);
    this.precip.update(t, this.mode === 'street' ? this.camera.position : target, dist);
    this.puffs.update(fdt, now, this.night > 0.5 ? new THREE.Color(0xb8a38c) : null);
    if (this.skyline) this.skyline.update(this.camera.position, this.night || 0, this.sunDir || new THREE.Vector3(0, 1, 0), this.scene.fog.color, this.cloud || 0);
    if (this.bokeh) this.bokeh.uniforms.focus.value = this.camera.position.distanceTo(target);
    if (this.sound && now - (this.lastSound || 0) > 120) {
      this.lastSound = now;
      const fl2 = this.flickerLamp ? this.camera.position.distanceTo(V(this.flickerLamp.x, this.flickerLamp.y, 4)) : 999;
      this.sound.ambience({
        rain: this.weather.kind === 'rain' ? this.weather.intensity : 0,
        jet: this.planes?.loud || 0,
        buzz: fl2 < 30 ? (1 - fl2 / 30) * (fl < 1 ? 1.6 : 0.6) * (this.night || 0) : 0,
        night: this.night || 0,
      });
    }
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

/** a 12 x 6 inch New York plate standing on the bumper at (x, y), as the box the plate code expects */
function nyPlateBox(x, y, front) {
  const d = front ? -0.002 : 0.002;
  return new THREE.Box3(new THREE.Vector3(Math.min(x, x + d), y - 0.076, -0.1525), new THREE.Vector3(Math.max(x, x + d), y + 0.076, 0.1525));
}

/** recolour a car whose paint is baked into its photo texture: only the bright, grey body pixels */
const tintCache = new Map();
function tintTexture(src, hex) {
  const key = src.uuid + hex;
  if (tintCache.has(key)) return tintCache.get(key);
  const img = src.image;
  const c = document.createElement('canvas');
  c.width = img.width; c.height = img.height;
  const g = c.getContext('2d');
  g.drawImage(img, 0, 0);
  const d = g.getImageData(0, 0, c.width, c.height), px = d.data;
  const col = new THREE.Color(hex);
  const [tr, tg, tb] = [col.r, col.g, col.b].map((v) => Math.pow(v, 1 / 2.2) * 255);
  for (let i = 0; i < px.length; i += 4) {
    const r = px[i], gg = px[i + 1], b = px[i + 2];
    const mx = Math.max(r, gg, b), mn = Math.min(r, gg, b);
    const lum = (r + gg + b) / 765, sat = mx ? (mx - mn) / mx : 0;
    // body paint: light and colourless (chrome is too, a little: it picks up a hint of the colour)
    const k = THREE.MathUtils.smoothstep(lum, 0.45, 0.62) * (1 - THREE.MathUtils.smoothstep(sat, 0.06, 0.16));
    if (k <= 0) continue;
    const shade = Math.min(1.15, lum / 0.86);
    px[i] = r + (tr * shade - r) * k;
    px[i + 1] = gg + (tg * shade - gg) * k;
    px[i + 2] = b + (tb * shade - b) * k;
  }
  g.putImageData(d, 0, 0);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.flipY = src.flipY;
  t.anisotropy = 4;
  tintCache.set(key, t);
  return t;
}

/** headlight / taillight glow for the real cars (their lamps are part of a texture) */
function lampGlow(color, size) {
  const m = new THREE.SpriteMaterial({ map: glowTexture(), color, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, toneMapped: false });
  const s = new THREE.Sprite(m);
  s.scale.setScalar(size);
  s.visible = false;
  // looks like a material to the code that blinks lights
  return { sprite: s, set emissiveIntensity(v) { s.visible = v > 0; m.opacity = Math.min(1, v / 3); } };
}

function initials(name = '') {
  const w = name.trim().split(/\s+/).filter(Boolean);
  const base = (w.length > 1 ? w.map((x) => x[0]).join('') : name.replace(/[^a-z0-9]/gi, '')).toUpperCase();
  return base.slice(0, 7) || 'SPOT';
}

/** minutes from now until an eta like "11:30 PM" tonight (New York time), or null */
export function etaMinutes(eta) {
  const m = /^(\d+):(\d\d) (AM|PM)$/.exec(eta || '');
  if (!m) return null;
  let h = (+m[1] % 12) + (m[3] === 'PM' ? 12 : 0);
  const [hn, mn] = new Date().toLocaleTimeString('en-GB', { timeZone: 'America/New_York', hour12: false }).split(':').map(Number);
  let now = hn * 60 + mn, at = h * 60 + +m[2];
  if (now < 6 * 60) now += 1440;
  if (at < 6 * 60) at += 1440;
  return at - now;
}
