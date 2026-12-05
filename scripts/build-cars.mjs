// Turns downloaded Sketchfab car models (CC BY, see public/models/CREDITS.md) into small,
// app-ready GLBs: real-world size, front facing +X, wheels on y = 0, paint material named
// "Paint" (recoloured in the app), geometry simplified and meshopt-compressed, textures WebP.
//
// First run blender/prep_car.py on each download (weld, smooth, decimate) to get *_prep.glb:
// accord 0.25, mazda3 0.16, rav4 0.5, civic 0.075 "tire,rim" (the others are used as downloaded).
//
//   node scripts/build-cars.mjs <folder with the raw .glb downloads> [only-this-id]
//
// The raw downloads are not committed (see .gitignore "cars-raw/"); the outputs in
// public/models/real_*.glb are.
import { NodeIO } from '@gltf-transform/core';
import { ALL_EXTENSIONS, EXTMeshoptCompression } from '@gltf-transform/extensions';
import { weld, simplifyPrimitive, prune, dedup, textureCompress, getBounds, transformMesh, meshopt, resample, join, flatten } from '@gltf-transform/functions';
import { MeshoptSimplifier, MeshoptEncoder } from 'meshoptimizer';
import sharp from 'sharp';
import path from 'path';

// real dimensions in metres (length, width without mirrors, height), from the makers' specs
export const CARS = {
  telluride:  { src: 'telluride.glb',  name: '2022 Kia Telluride',        L: 5.000, W: 1.990, H: 1.750, paint: ['Paint_Color'], front: '+z', ratio: 0.3, keepPaint: true, plateH: [0.5, 0.92] },
  cx9:        { src: 'cx5.glb',        name: 'Mazda CX-9',                L: 5.075, W: 1.969, H: 1.747, paint: ['Paint_Color'], front: '+z', ratio: 0.35, keepPaint: true, stretch: 0.22, plateH: [0.47, 0.86], plateBack: [0.74, 0.16] },
  cx5:        { src: 'cx5.glb',        name: 'Mazda CX-5',                L: 4.550, W: 1.842, H: 1.680, paint: ['Paint_Color'], front: '+z', ratio: 0.35, keepPaint: true, plateH: [0.47, 0.86], plateBack: [0.74, 0.16] },
  grandhighlander: { src: 'highlander.glb', name: 'Toyota Grand Highlander', L: 5.116, W: 1.989, H: 1.806, paint: ['Paint_Color'], front: '+z', ratio: 0.35, keepPaint: true, stretch: 0.10, plateH: [0.6, 0.9], plateBack: [0.72, 0.18] },
  mazda3:     { src: 'mazda3_prep.glb',     name: '2020 Mazda 3 sedan',        L: 4.662, W: 1.797, H: 1.445, paint: ['M_2020_Mazda_3_Sedan_Machine_Gray_Metallic'], plate: 'Philippine_License_Plate_Recovered', front: '+z', ratio: 1 },
  rav4:       { src: 'rav4_prep.glb',       name: '2021 Toyota RAV4',          L: 4.600, W: 1.855, H: 1.685, paint: ['Silver_Sky_Metallic'], plate: 'Philippine_License_Plate_Recovered', front: '+z', ratio: 1 },
  civic:      { src: 'civic_prep.glb',      name: '2022 Honda Civic sedan',    L: 4.674, W: 1.802, H: 1.415, up: 'z', front: '+z', ratio: 1,
    // this model's materials are all plain grey: give each part its real finish
    mats: {
      carpaint: { name: 'Paint' },
      chrome: { color: [0.75, 0.76, 0.78], metal: 1, rough: 0.12 },
      mirror: { color: [0.8, 0.8, 0.8], metal: 1, rough: 0.04 },
      black: { color: [0.025, 0.025, 0.028], rough: 0.55 },
      material: { color: [0.03, 0.03, 0.035], rough: 0.7 },
      interior: { color: [0.04, 0.04, 0.045], rough: 0.85 },
      tire: { color: [0.025, 0.025, 0.025], rough: 0.88 },
      rim_second: { color: [0.55, 0.56, 0.58], metal: 1, rough: 0.28 },
      brakedisk: { color: [0.35, 0.35, 0.36], metal: 0.9, rough: 0.45 },
      windowglass: { color: [0.02, 0.025, 0.03], alpha: 0.6, rough: 0.03 },
      darkglass: { color: [0.01, 0.01, 0.012], alpha: 0.85, rough: 0.05 },
      clearglass: { color: [0.85, 0.87, 0.9], alpha: 0.22, rough: 0.03 },
      redglass: { color: [0.55, 0.02, 0.02], alpha: 0.8, rough: 0.08 },
      orangeglass: { color: [0.9, 0.38, 0.03], alpha: 0.8, rough: 0.08 },
      LicPlate_white: { name: 'Plate' },
    },
    drop: ['LicPlate_black', 'LicPlate_blue', 'LicPlate_yellow'], plateH: [null, 0.74] },
  accord:     { src: 'accord_prep.glb',     name: '2018 Honda Accord',         L: 4.882, W: 1.862, H: 1.450, tint: ['material_0'], front: '+x', ratio: 1, plateH: [0.42, 0.77], lamps: { front: [[2.33, 0.72, 0.64], [2.33, 0.72, -0.64]], rear: [[-2.4, 0.86, 0.6], [-2.4, 0.86, -0.6]] } },
};

const io = new NodeIO().registerExtensions(ALL_EXTENSIONS).registerDependencies({ 'meshopt.encoder': MeshoptEncoder, 'meshopt.decoder': null });

// a 4x4 column-major matrix helper
const mul = (a, b) => {
  const o = new Array(16).fill(0);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) o[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k];
  return o;
};
const scaleM = (x, y, z) => [x, 0, 0, 0, 0, y, 0, 0, 0, 0, z, 0, 0, 0, 0, 1];
const transM = (x, y, z) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1];
// rotations about Y that bring the car's front to +X
const FRONT = {
  '+x': [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
  '-x': [-1, 0, 0, 0, 0, 1, 0, 0, 0, 0, -1, 0, 0, 0, 0, 1],
  '+z': [0, 0, -1, 0, 0, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 1], // (x,y,z) -> (z, y, -x)
  '-z': [0, 0, 1, 0, 0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 0, 1], // (x,y,z) -> (-z, y, x)
};

async function build(id, cfg, rawDir, outDir) {
  const doc = await io.read(path.join(rawDir, cfg.src));
  const root = doc.getRoot();
  const scene = root.listScenes()[0];

  // 1. bake every node transform into its mesh and hang all meshes off the scene root
  await doc.transform(flatten());
  const seen = new Set();
  for (const node of root.listNodes()) {
    const mesh = node.getMesh();
    if (!mesh) continue;
    let m = mesh;
    if (seen.has(mesh)) { m = mesh.clone(); node.setMesh(m); }
    seen.add(m);
    transformMesh(m, node.getWorldMatrix());
    node.setTranslation([0, 0, 0]).setRotation([0, 0, 0, 1]).setScale([1, 1, 1]);
  }
  for (const node of root.listNodes()) if (!node.getMesh() && node.listChildren().length === 0) node.dispose();

  // 2. front to +X, then real size: uniform scale from the length (before any stretch), ground at 0
  const meshes = root.listMeshes();
  const apply = (M) => meshes.forEach((m) => transformMesh(m, M));
  if (cfg.up === 'z') apply([1, 0, 0, 0, 0, 0, -1, 0, 0, 1, 0, 0, 0, 0, 0, 1]); // (x, y, z) -> (x, z, -y)
  apply(FRONT[cfg.front]);
  let b = getBounds(scene);
  const len0 = b.max[0] - b.min[0];
  const s = (cfg.L - (cfg.stretch || 0)) / len0;
  apply(mul(scaleM(s, s, s), transM(-(b.min[0] + b.max[0]) / 2, -b.min[1], -(b.min[2] + b.max[2]) / 2)));
  // height to spec (small differences between the model and the real thing; keeps wheels round enough)
  b = getBounds(scene);
  const hs = cfg.H / (b.max[1] - b.min[1]);
  if (Math.abs(hs - 1) > 0.01) apply(scaleM(1, Math.min(1.06, Math.max(0.94, hs)), 1));

  // 3. a longer sibling: stretch between the axles only, so the wheels stay round
  if (cfg.stretch) {
    const d = cfg.stretch, ramp = 0.9;
    for (const m of meshes) for (const p of m.listPrimitives()) {
      const a = p.getAttribute('POSITION');
      const v = [0, 0, 0];
      for (let i = 0; i < a.getCount(); i++) {
        a.getElement(i, v);
        v[0] += d * Math.max(-0.5, Math.min(0.5, v[0] / ramp));
        a.setElement(i, v);
      }
    }
  }

  // 4. materials: paint, plate, tint; drop invisible junk
  for (const mat of root.listMaterials()) {
    const n = mat.getName();
    if (cfg.drop?.includes(n)) {
      for (const p of root.listMeshes().flatMap((m) => m.listPrimitives())) if (p.getMaterial() === mat) p.dispose();
      continue;
    }
    const preset = cfg.mats?.[n];
    if (preset) {
      if (preset.color) mat.setBaseColorFactor([...preset.color, preset.alpha ?? 1]);
      if (preset.metal != null) mat.setMetallicFactor(preset.metal);
      if (preset.rough != null) mat.setRoughnessFactor(preset.rough);
      if (preset.alpha != null) mat.setAlphaMode('BLEND');
      if (preset.name) { mat.setName(preset.name); continue; }
    }
    if (cfg.paint?.includes(n)) mat.setName('Paint');
    else if (n === cfg.plate) mat.setName('Plate');
    else if (cfg.tint?.includes(n)) mat.setExtras({ tint: true });
    if (mat.getAlphaMode() === 'BLEND' && mat.getBaseColorFactor()[3] === 0 && !mat.getBaseColorTexture()) {
      for (const p of root.listMeshes().flatMap((m) => m.listPrimitives())) if (p.getMaterial() === mat) p.dispose();
    }
  }

  // 5. where the lamps are: the see-through parts at the very front and back, below the windows
  b = getBounds(scene);
  const lamps = { front: [], rear: [] };
  const box = () => ({ min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity], n: 0 });
  const groups = { fl: box(), fr: box(), rl: box(), rr: box() };
  const L = b.max[0] - b.min[0];
  for (const m of meshes) for (const p of m.listPrimitives()) {
    const mat = p.getMaterial();
    if (!mat) continue;
    const nm = mat.getName().toLowerCase();
    const lampish = /light|lamp|drl|reflector/.test(nm) || mat.getAlphaMode() === 'BLEND';
    if (!lampish || /window/.test(nm)) continue;
    const a = p.getAttribute('POSITION'), v = [0, 0, 0];
    for (let i = 0; i < a.getCount(); i++) {
      a.getElement(i, v);
      if (v[1] < 0.45 || v[1] > 1.25) continue;
      const k = v[0] > b.max[0] - L * 0.09 ? 'f' : v[0] < b.min[0] + L * 0.07 ? 'r' : null;
      if (!k || Math.abs(v[2]) < 0.35) continue;
      const g = groups[k + (v[2] > 0 ? 'l' : 'r')];
      for (let j = 0; j < 3; j++) { g.min[j] = Math.min(g.min[j], v[j]); g.max[j] = Math.max(g.max[j], v[j]); }
      g.n++;
    }
  }
  for (const [k, g] of Object.entries(groups)) {
    if (!g.n) continue;
    const c = g.min.map((x, j) => +((x + g.max[j]) / 2).toFixed(3));
    c[0] = +(k[0] === 'f' ? g.max[0] : g.min[0]).toFixed(3);
    if (k[0] === 'f') c[1] = +Math.max(c[1], g.max[1] - 0.07).toFixed(3); // headlights, not the fog lamps below
    lamps[k[0] === 'f' ? 'front' : 'rear'].push(c);
  }

  // 6. lighter: weld, simplify, merge, WebP textures at most 1024 px, meshopt compression
  //    (the painted body keeps every triangle: simplifying it smears the reflections across panel gaps)
  await doc.transform(dedup(), weld({}));
  const ratio = +(process.env.CAR_RATIO || cfg.ratio);
  if (ratio < 1) for (const m of root.listMeshes()) for (const p of m.listPrimitives()) {
    if (cfg.keepPaint && p.getMaterial()?.getName() === 'Paint') continue;
    simplifyPrimitive(p, { simplifier: MeshoptSimplifier, ratio, error: 0.001, lockBorder: true });
  }
  await doc.transform(
    join(),
    prune(),
    textureCompress({ encoder: sharp, targetFormat: 'webp', resize: [1024, 1024], quality: 82 }),
  );
  b = getBounds(scene);
  if (cfg.lamps) Object.assign(lamps, cfg.lamps);
  // plate spots on the bumper / tailgate surface, for models without their own plate part
  const plates = [];
  for (const [i, side] of (cfg.plateH ? [[0, 'front'], [1, 'rear']] : [])) {
    const h = cfg.plateH[i];
    if (h == null) continue; // the model has its own plate there
    let x = side === 'front' ? -Infinity : Infinity;
    for (const m of root.listMeshes()) for (const p of m.listPrimitives()) {
      const a = p.getAttribute('POSITION'), v = [0, 0, 0];
      for (let k = 0; k < a.getCount(); k++) {
        a.getElement(k, v);
        if (Math.abs(v[2]) > 0.16 || Math.abs(v[1] - h) > 0.08) continue;
        x = side === 'front' ? Math.max(x, v[0]) : Math.min(x, v[0]);
      }
    }
    plates.push({ side, x: +x.toFixed(3), y: h, ...(side === 'front' && cfg.plateBack ? { back: cfg.plateBack } : {}) });
  }
  scene.setExtras({ model: cfg.name, lamps, plates, size: b.max.map((x, j) => +(x - b.min[j]).toFixed(3)) });
  await doc.transform(meshopt({ encoder: MeshoptEncoder, level: 'medium' }));
  const out = path.join(outDir, `real_${id}.glb`);
  await io.write(out, doc);
  let tris = 0;
  for (const m of root.listMeshes()) for (const p of m.listPrimitives()) tris += (p.getIndices()?.getCount() ?? p.getAttribute('POSITION').getCount()) / 3;
  return { id, size: b.max.map((x, j) => +(x - b.min[j]).toFixed(2)), tris: Math.round(tris), lamps };
}

const [rawDir, only] = process.argv.slice(2);
await MeshoptSimplifier.ready;
await MeshoptEncoder.ready;
for (const [id, cfg] of Object.entries(CARS)) {
  if (only && only !== id) continue;
  const r = await build(id, cfg, rawDir, 'public/models');
  const fs = await import('fs');
  console.log(r.id.padEnd(16), 'size', r.size.join(' x '), '| tris', r.tris, '|', (fs.statSync(`public/models/real_${id}.glb`).size / 1e6).toFixed(2), 'MB | lamps', JSON.stringify(r.lamps));
}
