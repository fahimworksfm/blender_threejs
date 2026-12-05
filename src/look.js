// The "make it look real" layer: sky, moon, lamp lighting, facades and material patches.
import * as THREE from 'three';
import { Sky } from 'three/addons/objects/Sky.js';

const RAD = Math.PI / 180;

// ------------------------------------------------------------------ moon
// Low-precision lunar position (about a degree), so the moon is where it really is and
// shows the right phase.
export function moonPosition(date, lat, lon) {
  const d = (date.getTime() - 946728000000) / 86400000;
  const L = (218.316 + 13.176396 * d) * RAD;
  const M = (134.963 + 13.064993 * d) * RAD;
  const F = (93.272 + 13.22935 * d) * RAD;
  const lam = L + 6.289 * RAD * Math.sin(M);
  const beta = 5.128 * RAD * Math.sin(F);
  const e = 23.4397 * RAD;
  const ra = Math.atan2(Math.sin(lam) * Math.cos(e) - Math.tan(beta) * Math.sin(e), Math.cos(lam));
  const dec = Math.asin(Math.sin(beta) * Math.cos(e) + Math.cos(beta) * Math.sin(e) * Math.sin(lam));
  const gmst = (18.697374558 + 24.06570982441908 * d) % 24;
  const H = (gmst * 15 + lon) * RAD - ra;
  const phi = lat * RAD;
  const alt = Math.asin(Math.sin(phi) * Math.sin(dec) + Math.cos(phi) * Math.cos(dec) * Math.cos(H));
  const az = Math.atan2(-Math.sin(H), Math.tan(dec) * Math.cos(phi) - Math.sin(phi) * Math.cos(H));
  return { alt, az };
}

/** alt/az (az from north, clockwise) -> unit vector in Three.js world (x = east, y = up, z = south) */
export function dirFromAltAz(alt, az) {
  return new THREE.Vector3(Math.sin(az) * Math.cos(alt), Math.sin(alt), -Math.cos(az) * Math.cos(alt));
}

// ------------------------------------------------------------------ sky
const NIGHT_VERT = /* glsl */ `
  varying vec3 vDir;
  void main() {
    vDir = normalize(position);
    vec4 p = modelViewMatrix * vec4(position, 1.0);
    gl_Position = projectionMatrix * p;
    gl_Position.z = gl_Position.w; // always behind everything
  }`;
const NIGHT_FRAG = /* glsl */ `
  uniform float uNight; uniform vec3 uMoonDir; uniform vec3 uSunDir; uniform float uMoonUp; uniform float uCloud;
  varying vec3 vDir;
  float h31(vec3 p){ p = fract(p * 0.1031); p += dot(p, p.yzx + 33.33); return fract((p.x + p.y) * p.z); }
  void main() {
    vec3 d = normalize(vDir);
    float up = clamp(d.y, 0.0, 1.0);
    // NYC night: sodium/LED skyglow near the horizon fading to a hazy navy overhead
    vec3 glow = vec3(0.32, 0.2, 0.13);
    vec3 zenith = vec3(0.012, 0.018, 0.045);
    vec3 col = mix(glow, zenith, pow(up, 0.45));
    col *= 0.55;
    // a handful of bright stars survive the light pollution
    vec3 cell = floor(d * 260.0);
    float s = h31(cell);
    float star = step(0.9965, s) * smoothstep(0.08, 0.35, up) * (0.5 + 0.5 * h31(cell + 7.0));
    col += vec3(0.9, 0.92, 1.0) * star * 0.9 * (1.0 - uCloud);
    // the moon, with its real phase (lit from the sun's direction)
    float r = 0.012;                         // ~3x real size so it reads on a phone
    vec3 m = normalize(uMoonDir);
    float ang = acos(clamp(dot(d, m), -1.0, 1.0));
    if (ang < r * 4.0) {
      vec3 ex = normalize(cross(m, vec3(0.0, 1.0, 0.0)) + 1e-5);
      vec3 ey = cross(ex, m);
      vec2 q = vec2(dot(d - m, ex), dot(d - m, ey)) / r;
      float rr = dot(q, q);
      if (rr < 1.0) {
        vec3 nrm = normalize(q.x * ex + q.y * ey - sqrt(1.0 - rr) * m); // sphere normal toward the viewer
        float lit = smoothstep(-0.05, 0.1, dot(nrm, normalize(uSunDir)));
        vec3 moon = vec3(0.95, 0.93, 0.86) * (0.08 + 1.6 * lit) * (0.85 + 0.15 * h31(floor(vec3(q * 6.0, 1.0))));
        col = mix(col, moon, smoothstep(1.0, 0.92, rr) * uMoonUp * (1.0 - uCloud));
      }
      col += vec3(0.5, 0.5, 0.55) * 0.06 * exp(-ang / (r * 1.5)) * uMoonUp * (1.0 - uCloud);  // halo
    }
    // low cloud: the city's orange glow bounces back off it, no stars
    col = mix(col, vec3(0.2, 0.13, 0.1) * (0.7 + 0.3 * (1.0 - up)), uCloud * 0.85);
    gl_FragColor = vec4(col, uNight);
    #include <colorspace_fragment>
  }`;

export class Atmosphere {
  constructor(renderer) {
    this.sky = new Sky();
    this.sky.scale.setScalar(4000);
    const u = this.sky.material.uniforms;
    u.turbidity.value = 7;     // city haze
    u.rayleigh.value = 1.6;
    u.mieCoefficient.value = 0.006;
    u.mieDirectionalG.value = 0.78;
    this.night = new THREE.Mesh(
      new THREE.SphereGeometry(3800, 48, 24),
      new THREE.ShaderMaterial({
        vertexShader: NIGHT_VERT,
        fragmentShader: NIGHT_FRAG,
        uniforms: { uNight: { value: 0 }, uMoonDir: { value: new THREE.Vector3(0, 1, 0) }, uSunDir: { value: new THREE.Vector3(0, -1, 0) }, uMoonUp: { value: 0 }, uCloud: { value: 0 } },
        side: THREE.BackSide, transparent: true, depthWrite: false, fog: false,
      }),
    );
    this.group = new THREE.Group();
    this.group.add(this.sky, this.night);
    // separate scene for baking reflections (environment map) from the same sky
    this.envScene = new THREE.Scene();
    this.envSky = this.sky.clone();
    this.envNight = this.night.clone();
    this.envScene.add(this.envSky, this.envNight);
    this.pmrem = new THREE.PMREMGenerator(renderer);
    this.envRT = null;
  }

  update({ sunDir, moonDir, night, moonUp, cloud = 0 }) {
    const sunForSky = sunDir.clone();
    sunForSky.y = Math.max(sunForSky.y, -0.25);
    for (const s of [this.sky, this.envSky]) {
      const u = s.material.uniforms;
      u.sunPosition.value.copy(sunForSky);
      u.turbidity.value = 7 + cloud * 13;   // overcast: flat, milky sky
      u.rayleigh.value = 1.6 * (1 - cloud * 0.7);
    }
    for (const n of [this.night, this.envNight]) {
      const u = n.material.uniforms;
      u.uNight.value = night;
      u.uMoonDir.value.copy(moonDir);
      u.uSunDir.value.copy(sunDir);
      u.uMoonUp.value = moonUp;
      u.uCloud.value = cloud;
    }
  }

  /** re-bake the environment map (reflections in car paint and glass) */
  bakeEnvironment() {
    const rt = this.pmrem.fromScene(this.envScene, 0, 1, 5000);
    this.envRT?.dispose();
    this.envRT = rt;
    return rt.texture;
  }
}

// ------------------------------------------------------------------ lamp light map
// Irradiance on the ground from every lot pole and street lamp, computed once per lot into
// a small texture. Ground, cars, trees and walls sample it, so the light falls exactly where
// the fixtures are, with realistic falloff, at the cost of one texture read.
export function buildLightMap(data, size) {
  const I = data.imagery;
  const sources = [];
  // every lot has one: an old sodium head that buzzes and flickers (kept in the alpha channel)
  const fl = data.poles.length > 1 ? 1 : 0;
  data.poles.forEach(([x, y], k) => {
    for (const s of [-1, 1]) sources.push({ x: x + s * 1.45, y, h: 8.9, i: 1.0, c: [1.0, 0.9, 0.78], flicker: k === fl && s === 1 });
  });
  for (const [x, y, a] of data.streetLamps) sources.push({ x: x + Math.cos(a) * 2.45, y: y + Math.sin(a) * 2.45, h: 8.0, i: 0.75, c: [1.0, 0.78, 0.55] });
  const px = new Uint8Array(size * size * 4);
  const W = I.x1 - I.x0, H = I.y1 - I.y0;
  for (let j = 0; j < size; j++) {
    const y = I.y0 + ((j + 0.5) / size) * H;
    for (let i = 0; i < size; i++) {
      const x = I.x0 + ((i + 0.5) / size) * W;
      let r = 0, g = 0, b = 0, a = 0;
      for (const s of sources) {
        const dx = x - s.x, dy = y - s.y, d2 = dx * dx + dy * dy;
        if (d2 > 2500) continue;
        // wide "type V" LED distribution: falls off a bit slower than pure cosine-cubed
        const e = s.i * Math.pow((s.h * s.h) / (d2 + s.h * s.h), 1.15);
        if (s.flicker) { a += e; continue; }
        r += e * s.c[0]; g += e * s.c[1]; b += e * s.c[2];
      }
      const k = (j * size + i) * 4;
      // stored as sqrt(E / 4) for precision in 8 bits; the shader squares it back
      px[k] = Math.min(255, Math.sqrt(r / 4) * 255);
      px[k + 1] = Math.min(255, Math.sqrt(g / 4) * 255);
      px[k + 2] = Math.min(255, Math.sqrt(b / 4) * 255);
      px[k + 3] = Math.min(255, Math.sqrt(a / 4) * 255);
    }
  }
  const tex = new THREE.DataTexture(px, size, size, THREE.RGBAFormat);
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  const f = sources.find((s) => s.flicker);
  return { texture: tex, bounds: new THREE.Vector4(I.x0, I.y0, I.x1, I.y1), flicker: f && { x: f.x, y: f.y, h: f.h } };
}

// ------------------------------------------------------------------ material patches
const COMMON = /* glsl */ `
  varying vec3 vWPos; varying vec3 vWNrm;
  uniform float uNight; uniform sampler2D uLightMap; uniform vec4 uLMBounds; uniform float uLamp;
  uniform float uFlicker; uniform float uWet; uniform float uSnow; uniform sampler2D uOpenMap;
  float h21(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
  float vnoise(vec2 p){
    vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
    return mix(mix(h21(i), h21(i + vec2(1, 0)), f.x), mix(h21(i + vec2(0, 1)), h21(i + vec2(1, 1)), f.x), f.y);
  }
  vec2 mapUV(vec3 wp){
    return vec2((wp.x - uLMBounds.x) / (uLMBounds.z - uLMBounds.x), (-wp.z - uLMBounds.y) / (uLMBounds.w - uLMBounds.y));
  }
  vec3 lampLight(vec3 wp){
    vec2 uv = mapUV(wp);
    if (uv.x < 0.0 || uv.y < 0.0 || uv.x > 1.0 || uv.y > 1.0) return vec3(0.0);
    vec4 s = texture2D(uLightMap, uv);
    return (s.rgb * s.rgb + vec3(1.0, 0.62, 0.3) * s.a * s.a * uFlicker) * 4.0 * uLamp;
  }
  // 1 where a store is open right now (painted per building footprint), 1 outside the map
  float openAt(vec3 wp){
    vec2 uv = mapUV(wp);
    if (uv.x < 0.0 || uv.y < 0.0 || uv.x > 1.0 || uv.y > 1.0) return 1.0;
    return texture2D(uOpenMap, uv).r;
  }
  // puddles: where water stands on a wet lot
  float puddle(vec3 wp){ return smoothstep(0.45, 0.7, vnoise(wp.xz * 0.18) * 0.7 + vnoise(wp.xz * 0.9) * 0.3); }
  // snow cover: plowed lots keep patches, everything else is white
  float snowCover(vec3 wp, float base){ return uSnow * clamp(base + (vnoise(wp.xz * 0.35) - 0.5) * 0.9, 0.0, 1.0); }`;

const WORLD_VARYINGS = /* glsl */ `
  {
    vec4 lwp = vec4(transformed, 1.0);
    vec3 lwn = objectNormal;
    #ifdef USE_INSTANCING
      lwp = instanceMatrix * lwp;
      lwn = mat3(instanceMatrix) * lwn;
    #endif
    vWPos = (modelMatrix * lwp).xyz;
    vWNrm = normalize(mat3(modelMatrix) * lwn);
  }`;

// brick, windows, frames, sills and storefronts, all from world position (no textures)
const FACADE_COLOR = /* glsl */ `
  float wMask = 0.0; vec3 wEmit = vec3(0.0);
  {
    vec3 n = normalize(vWNrm);
    if (abs(n.y) < 0.5) {
      vec2 t = normalize(vec2(-n.z, n.x));
      float u = dot(vWPos.xz, t);
      float h = vWPos.y;
      #ifdef USE_COLOR_ALPHA
        bool shop = vColor.a < 0.75;   // Blender marks shops with alpha 0.5
      #else
        bool shop = false;
      #endif
      // brick courses (faded out with distance so they never shimmer)
      float by = h / 0.076; float bx = u / 0.215 + 0.5 * mod(floor(by), 2.0);
      float aa = clamp(1.0 - fwidth(by) * 1.6, 0.0, 1.0);
      float mortar = (1.0 - step(0.14, fract(by)) * step(0.05, fract(bx))) * aa;
      float bn = h21(floor(vec2(bx, by)));
      if (!shop) diffuseColor.rgb *= mix(1.0, mix(0.82 + 0.3 * bn, 1.45, mortar), aa * 0.9 + 0.1);
      else diffuseColor.rgb *= 0.96 + 0.08 * bn * aa;
      // grime toward the ground
      diffuseColor.rgb *= 0.82 + 0.18 * smoothstep(0.0, 2.5, h);
      // upper-floor windows: one per 2.8 m bay, 3.1 m storeys
      float bay = 2.8, fl = 3.1;
      vec2 cell = vec2(floor(u / bay), floor((h - 0.25) / fl));
      vec2 f = vec2(fract(u / bay), fract((h - 0.25) / fl));
      float upper = step(3.4, h) * (shop ? step(0.5, h21(cell.xx + 3.0)) : 1.0);
      float win = upper * step(0.27, f.x) * step(f.x, 0.73) * step(0.3, f.y) * step(f.y, 0.82);
      float frame = upper * step(0.24, f.x) * step(f.x, 0.76) * step(0.27, f.y) * step(f.y, 0.85) * (1.0 - win);
      float sill = upper * step(0.23, f.x) * step(f.x, 0.77) * step(0.22, f.y) * step(f.y, 0.27);
      diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.62, 0.6, 0.56), max(frame, sill));
      // ground floor: storefront glass under a sign band on shops, a door and two windows on homes
      float g = step(0.35, h) * step(h, 3.0);
      float gx = fract(u / 3.6);
      float front = shop ? g * step(0.04, gx) * step(gx, 0.96) * step(h, 2.7) : g * step(0.3, gx) * step(gx, 0.7) * step(1.0, h) * step(h, 2.3);
      float band = shop ? step(2.75, h) * step(h, 3.6) : 0.0;
      diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.1, 0.1, 0.11), band);
      wMask = max(win, front);
      diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.025, 0.03, 0.035), wMask);
      // at night about half the apartments have their lights on, shops are lit
      float lit = step(0.5, h21(cell + floor(vWPos.xz / 31.0) * 0.37));
      vec3 warm = mix(vec3(1.0, 0.7, 0.42), vec3(1.0, 0.86, 0.66), h21(cell + 5.1));
      warm = mix(warm, vec3(0.65, 0.75, 1.0), step(0.88, h21(cell + 9.4)));   // a few TVs / LED
      float curtain = mix(0.45, 1.0, smoothstep(0.3, 0.8, f.y));
      wEmit = warm * win * lit * (0.35 + 0.55 * h21(cell + 2.2)) * curtain;
      float isOpen = shop ? openAt(vWPos - vec3(n.x, 0.0, n.z) * 2.0) : 1.0;  // sample just inside the wall
      wEmit += vec3(1.0, 0.9, 0.75) * front * (shop ? 0.32 * mix(0.06, 1.0, isOpen) : 0.15 * step(0.6, h21(cell + 4.0)));
      wEmit += vec3(1.0, 0.95, 0.9) * band * 0.18 * step(0.3, h21(cell.xx + 8.0)) * mix(0.25, 1.0, isOpen);  // lit sign boxes
    }
  }`;

/**
 * Patch a glTF material in place. kind:
 *  ground  photo ground, lit by the lamp map
 *  facade  building walls: brick, windows, storefronts, night windows, lamp light near the base
 *  object  cars / trees / poles: lamp light from above
 */
export function patchMaterial(mat, U, kind) {
  mat.onBeforeCompile = (sh) => {
    Object.assign(sh.uniforms, U);
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vWPos; varying vec3 vWNrm;')
      .replace('#include <project_vertex>', '#include <project_vertex>\n' + WORLD_VARYINGS);
    let frag = sh.fragmentShader.replace('#include <common>', '#include <common>\n' + COMMON);
    if (kind === 'facade') {
      frag = frag
        .replace('#include <color_fragment>', '#include <color_fragment>\n' + FACADE_COLOR)
        .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nroughnessFactor = mix(roughnessFactor, 0.08, wMask);')
        .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>
          totalEmissiveRadiance += wEmit * uNight;
          totalEmissiveRadiance += diffuseColor.rgb * lampLight(vec3(vWPos.x, 0.0, vWPos.z)) * 0.55 * exp(-vWPos.y / 6.0);`);
    } else if (kind === 'ground') {
      frag = frag
        .replace('#include <color_fragment>', `#include <color_fragment>
          float pud = puddle(vWPos) * uWet;
          diffuseColor.rgb *= mix(1.0, 0.55, uWet) * mix(1.0, 0.7, pud);      // wet asphalt goes dark
          diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.86, 0.88, 0.92), snowCover(vWPos, 0.45));`)
        .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>
          roughnessFactor = mix(roughnessFactor, 0.32, uWet);
          roughnessFactor = mix(roughnessFactor, 0.03, pud);`)
        .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>
          { vec3 L = lampLight(vWPos);
            totalEmissiveRadiance += diffuseColor.rgb * L;
            // wet sheen: lamp pools smear into glare toward the horizon
            float graze = pow(1.0 - clamp(dot(normal, normalize(vViewPosition)), 0.0, 1.0), 2.5);
            totalEmissiveRadiance += L * (0.25 + 0.75 * pud) * uWet * graze * 0.9; }`);
    } else if (kind === 'roof') {
      frag = frag.replace('#include <color_fragment>', `#include <color_fragment>
          diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.9, 0.91, 0.94), snowCover(vWPos, 0.9));`);
    } else {
      frag = frag
        .replace('#include <color_fragment>', `#include <color_fragment>
          { float upn = normalize(vWNrm).y;
            diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.92, 0.93, 0.96), uSnow * smoothstep(0.55, 0.85, upn) * 0.9); }`)
        .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>
          roughnessFactor = mix(roughnessFactor, roughnessFactor * 0.5, uWet);`)
        .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>
          { float up = 0.45 + 0.55 * clamp(normalize(vWNrm).y, 0.0, 1.0);
            // metal has no diffuse: lamp light on chrome shows up as reflections, not a glow
            totalEmissiveRadiance += diffuseColor.rgb * lampLight(vWPos) * up * (1.0 - 0.85 * metalnessFactor); }`);
    }
    sh.fragmentShader = frag;
  };
  mat.customProgramCacheKey = () => 'spot-' + kind;
  mat.needsUpdate = true;
}

/**
 * Which storefronts are lit: a small mask over the photo's footprint, 1 inside the
 * footprint of a building whose store is open now. Buildings with no known store stay 1.
 */
export function buildOpenMap(data, isOpen, size = 128) {
  const I = data.imagery;
  const px = new Uint8Array(size * size * 4).fill(255);
  const W = I.x1 - I.x0, H = I.y1 - I.y0;
  const byBuilding = new Map();
  for (const p of data.pois) if (p.building) byBuilding.set(p.building, (byBuilding.get(p.building) || false) || isOpen(p));
  for (const b of data.buildings) {
    if (!byBuilding.has(b.id)) continue;
    const v = byBuilding.get(b.id) ? 255 : 0;
    const xs = b.poly.map((p) => p[0]), ys = b.poly.map((p) => p[1]);
    const i0 = Math.max(0, Math.floor(((Math.min(...xs) - I.x0) / W) * size)), i1 = Math.min(size - 1, Math.ceil(((Math.max(...xs) - I.x0) / W) * size));
    const j0 = Math.max(0, Math.floor(((Math.min(...ys) - I.y0) / H) * size)), j1 = Math.min(size - 1, Math.ceil(((Math.max(...ys) - I.y0) / H) * size));
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
      const x = I.x0 + ((i + 0.5) / size) * W, y = I.y0 + ((j + 0.5) / size) * H;
      if (inPoly(x, y, b.poly)) px[(j * size + i) * 4] = v;
    }
  }
  const tex = new THREE.DataTexture(px, size, size, THREE.RGBAFormat);
  tex.magFilter = tex.minFilter = THREE.NearestFilter;
  tex.needsUpdate = true;
  return tex;
}

function inPoly(x, y, poly) {
  let c = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c;
  }
  return c;
}

/** soft dark blob under cars: grounds them in both day and night light */
export function contactShadowTexture() {
  // a rounded-rectangle falloff (superellipse), darkest under the body, clear at the edges
  const W = 128, H = 64, px = new Uint8Array(W * H * 4);
  for (let j = 0; j < H; j++) {
    for (let i = 0; i < W; i++) {
      const x = Math.abs((i + 0.5) / W * 2 - 1) / 0.9, y = Math.abs((j + 0.5) / H * 2 - 1) / 0.82;
      const d = Math.pow(Math.pow(x, 4) + Math.pow(y, 4), 0.25);
      const a = 1 - Math.min(1, Math.max(0, (d - 0.55) / 0.5));
      const k = (j * W + i) * 4;
      px[k + 3] = Math.round(a * a * (3 - 2 * a) * 230);
    }
  }
  const tex = new THREE.DataTexture(px, W, H, THREE.RGBAFormat);
  tex.magFilter = tex.minFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  return tex;
}
