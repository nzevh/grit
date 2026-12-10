/**
 * NEUMA Mission Control — adaptive 5 cm terrain mapper, Mode 1 recorder, dual-board telemetry.
 * ES module. Must be served over http(s); browsers block modules on file://.
 */

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { OBJLoader } from 'three/addons/loaders/OBJLoader.js';
import { STLLoader } from 'three/addons/loaders/STLLoader.js';

// Signals index.html's watchdog that the module loaded and parsed.
window.__neumaBooted = true;

const $  = (sel) => document.querySelector(sel);
const $$ = (sel) => document.querySelectorAll(sel);
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

$('#inpWsUrl').value = `ws://${window.location.hostname || 'localhost'}:8765`;

let toastTimer = null;
function toast(message) {
  const el = $('#toast');
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 3200);
}

// ============================================================================
// 1. SURFACE CLASSES (colour is data here, so it stays)
// ============================================================================
const CLASSES = [
  { id: 0, key: 'tile',    name: 'Tile',          plyRgb: [226, 232, 240], hex: '#e2e8f0', amp: 0.055, freq: 45,  cur: 0.22 },
  { id: 1, key: 'asphalt', name: 'Asphalt',       plyRgb: [148, 163, 184], hex: '#94a3b8', amp: 0.140, freq: 68,  cur: 0.30 },
  { id: 2, key: 'gravel',  name: 'Gravel / Sand', plyRgb: [245, 158, 11],  hex: '#f59e0b', amp: 0.410, freq: 112, cur: 0.52 },
  { id: 3, key: 'grass',   name: 'Grass',         plyRgb: [52, 211, 153],  hex: '#34d399', amp: 0.240, freq: 30,  cur: 0.60 },
  { id: 4, key: 'lifted',  name: 'Lifted (Base)', plyRgb: [167, 139, 250], hex: '#a78bfa', amp: 0.035, freq: 95,  cur: 0.14 },
].map((c) => ({ ...c, threeCol: new THREE.Color(c.hex) }));

const UNCLASSIFIED_COLOR = new THREE.Color('#3d3d3d');

$('#legendRows').innerHTML =
  CLASSES.map((c) => `
    <div class="leg-row">
      <div class="leg-left"><i class="sw" style="background:${c.hex}"></i><span>${c.id}: ${c.name}</span></div>
      <span class="leg-cnt" id="leg-cnt-${c.id}">0</span>
    </div>`).join('') + `
    <div class="leg-row">
      <div class="leg-left"><i class="sw" style="background:#3d3d3d"></i><span>ToF height only</span></div>
      <span class="leg-cnt" id="leg-cnt-tof">0</span>
    </div>`;

// ============================================================================
// 2. THREE.JS VIEWPORT + 200x200 INSTANCED VOXEL GRID (5 cm cells)
// ============================================================================
const viewportEl = $('#viewportContainer');
const canvasEl   = $('#webgl-canvas');
const BG = 0x101310;
let lastRenderTime = 0;
let sceneNeedsRender = true;
const invalidateRender = () => { sceneNeedsRender = true; };

const scene = new THREE.Scene();
scene.background = new THREE.Color(BG);
scene.fog = new THREE.FogExp2(BG, 0.05);

const camera = new THREE.PerspectiveCamera(48, 1, 0.05, 140);
camera.up.set(0, 0, 1);
camera.position.set(-0.42, -0.54, 0.40);

// Keep the visual quality high by default, then adapt only when measured
// rendering cost shows that the current device needs help. HardwareConcurrency
// and deviceMemory are hints, not hard capability guarantees.
const DEVICE_PROFILE = (() => {
  const cores = navigator.hardwareConcurrency || 4;
  const memory = navigator.deviceMemory || (cores >= 12 ? 8 : (cores >= 8 ? 6 : 4));
  const lowPower = cores <= 4 || memory <= 4;
  const midPower = !lowPower && (cores <= 8 || memory <= 8);
  const maxPixelRatio = (cores <= 2 || memory <= 2) ? 1.0
    : lowPower ? 1.25 : midPower ? 1.6 : 2.0;
  return {
    lowPower,
    renderFps: 60,
    maxPixelRatio,
    minPixelRatio: 0.70,
    antialias: true,
    surfaceIntervalMs: lowPower ? 800 : (midPower ? 500 : 350),
  };
})();

const renderer = new THREE.WebGLRenderer({
  canvas: canvasEl,
  antialias: DEVICE_PROFILE.antialias,
  powerPreference: 'high-performance',
  precision: 'highp',
  stencil: false,
  depth: true,
});
let preferredPixelRatio = Math.min(window.devicePixelRatio || 1, DEVICE_PROFILE.maxPixelRatio);
let observedDeviceDpr = window.devicePixelRatio || 1;
renderer.setPixelRatio(preferredPixelRatio);
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.1;

const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
controls.dampingFactor = DEVICE_PROFILE.lowPower ? 0.10 : 0.07;
controls.maxPolarAngle = Math.PI * 0.49;
controls.addEventListener('change', invalidateRender);

scene.add(new THREE.HemisphereLight(0xffffff, 0x0a0a0a, 0.95));
const keyLight = new THREE.DirectionalLight(0xffffff, 1.3);
keyLight.position.set(5, -6, 9);
scene.add(keyLight);

const refGrid = new THREE.GridHelper(10, 20, 0x2f2f2f, 0x1a1a1a);
refGrid.rotation.x = Math.PI / 2;
refGrid.position.z = -0.003;
scene.add(refGrid);

const GRID_DIM    = 200;
const CELL_SIZE   = 0.05;
const ORIGIN_IDX  = GRID_DIM / 2;
const TOTAL_CELLS = GRID_DIM * GRID_DIM;

const cellVisitedTof   = new Uint8Array(TOTAL_CELLS);
const cellVisitedWheel = new Uint8Array(TOTAL_CELLS);
// Raw Kalman/Luckfox height estimates are kept separately from the live display map.
// This prevents repeated smoothing passes from progressively flattening the terrain.
const cellHeightRaw    = new Float32Array(TOTAL_CELLS).fill(NaN);
const cellHeight       = new Float32Array(TOTAL_CELLS).fill(NaN); // smoothed/display/export height
const mapSmoothing     = { enabled: true, strength: 0.80 };
const cellVariance     = new Float32Array(TOTAL_CELLS).fill(1.0);
const cellRoughness    = new Float32Array(TOTAL_CELLS).fill(0.0);
const cellClass        = new Uint8Array(TOTAL_CELLS).fill(255);
const cellConf         = new Float32Array(TOTAL_CELLS).fill(0.0);
const cellLogOdds      = new Float32Array(TOTAL_CELLS * 5).fill(0.0);

const cubeMat = new THREE.MeshStandardMaterial({ roughness: 0.76, metalness: 0.02 });
const voxelMesh = new THREE.InstancedMesh(new THREE.BoxGeometry(0.047, 0.047, 0.05), cubeMat, TOTAL_CELLS);
voxelMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
voxelMesh.frustumCulled = false;
voxelMesh.visible = false; // Continuous terrain surface is the default view.

// Lambert shading is materially cheaper than PBR for a large terrain mesh.
const terrainMaterial = new THREE.MeshLambertMaterial({
  vertexColors: true,
  side: THREE.FrontSide,
  flatShading: false,
});
const terrainSurfaceMesh = new THREE.Mesh(new THREE.BufferGeometry(), terrainMaterial);
terrainSurfaceMesh.frustumCulled = true;
terrainSurfaceMesh.visible = true;

const dummyObj = new THREE.Object3D();
const tmpColor = new THREE.Color();
const SURFACE_REBUILD_INTERVAL_MS = DEVICE_PROFILE.surfaceIntervalMs;
let surfaceViewMode = 'surface';
let terrainSurfaceDirty = true;
let terrainRevision = 0;
let terrainEpoch = 0;
let terrainWorkerBusy = false;
let lastTerrainSurfaceBuild = 0;
let lastTerrainBuildRequest = 0;
let terrainWorker = null;

// Terrain reconstruction runs in a module worker so large grid processing never
// blocks the controls, WebSocket callbacks, or WebGL render thread.
try {
  if (typeof Worker !== 'undefined') {
    terrainWorker = new Worker(new URL('./terrain-worker.js', import.meta.url), { type: 'module' });
    terrainWorker.onmessage = (event) => {
      const data = event.data || {};
      terrainWorkerBusy = false;
      if (data.type === 'error') {
        console.error('terrain worker:', data.message);
        toast(`Terrain worker error: ${data.message}`);
        terrainSurfaceDirty = true;
        return;
      }
      if (data.type !== 'built') return;
      // Ignore a result from before the user cleared/reset the map, but accept
      // slightly stale live snapshots and schedule the next throttled build.
      if (data.epoch !== terrainEpoch) {
        terrainSurfaceDirty = true;
        return;
      }
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.BufferAttribute(data.positions, 3));
      geometry.setAttribute('color', new THREE.BufferAttribute(data.colors, 3));
      geometry.setAttribute('normal', new THREE.BufferAttribute(data.normals, 3));
      if (data.indices.length) geometry.setIndex(new THREE.BufferAttribute(data.indices, 1));
      geometry.boundingSphere = new THREE.Sphere(
        new THREE.Vector3(...data.bounds.center), data.bounds.radius || 1
      );
      const oldGeometry = terrainSurfaceMesh.geometry;
      terrainSurfaceMesh.geometry = geometry;
      oldGeometry?.dispose();
      terrainSurfaceMesh.visible = surfaceViewMode === 'surface' && !importedPlyMesh;
      terrainSurfaceDirty = data.revision !== terrainRevision;
      lastTerrainSurfaceBuild = performance.now();
      invalidateRender();
    };
    terrainWorker.onerror = (event) => {
      terrainWorkerBusy = false;
      terrainSurfaceDirty = true;
      console.error('terrain worker failed:', event.message || event);
      toast('Terrain worker unavailable; reload the page to retry');
    };
  }
} catch (error) {
  console.warn('Terrain worker could not be created:', error);
}
if (!terrainWorker) {
  console.warn('Web Workers are unavailable. Terrain rebuilds will be disabled. Serve the app over HTTP or HTTPS.');
}

voxelMesh.count = 0; // Diagnostic instances are packed only when their view is selected.
scene.add(voxelMesh);
scene.add(terrainSurfaceMesh);

let importedPlyMesh = null;

// START_KIT
/**
 * 4W2D chassis kit built from the product sheet. Units are millimetres inside the
 * group, scaled to metres on the outside.
 *   origin = centre of the drive axle on the ground, +X forward, +Y left, +Z up
 *   3 mm black acrylic plate 144 mm long, 48 mm rubber tyres, MG310 motors with hall
 *   encoders, motor U-bracket, 2 x 1-inch swivel casters, 8 brass pillars, M3 hardware.
 *   Overall width over the tyres = 145 mm (sheet: 145 x 144 mm).
 */
function buildChassisKit(envMap) {
  const D = {
    wheelR: 24, wheelW: 19, axleZ: 24,
    plateX0: -28, plateX1: 116, plateHalfW: 53, plateT: 3, plateZ: 37,
    casterX: 94, casterY: 24,
  };
  const kit = new THREE.Group();
  kit.scale.setScalar(0.001);
  const rig = { spinL: null, spinR: null, angL: 0, angR: 0, casters: [] };

  const mat = (o, envI = 0.9) => {
    const m = o.clearcoat !== undefined ? new THREE.MeshPhysicalMaterial(o) : new THREE.MeshStandardMaterial(o);
    if (envMap) { m.envMap = envMap; m.envMapIntensity = envI; }
    return m;
  };
  const M = {
    acrylic: mat({ color: 0x0a0a0b, roughness: 0.16, metalness: 0, clearcoat: 1, clearcoatRoughness: 0.06 }, 1.1),
    steel: mat({ color: 0xc6c9ce, roughness: 0.3, metalness: 1 }),
    steelDark: mat({ color: 0x7c8086, roughness: 0.4, metalness: 1 }),
    brass: mat({ color: 0xd2a15c, roughness: 0.32, metalness: 1 }),
    zinc: mat({ color: 0xbfc2c8, roughness: 0.42, metalness: 0.9 }),
    black: mat({ color: 0x0e0e0e, roughness: 0.55, metalness: 0.5 }, 0.6),
    bracket: mat({ color: 0x141414, roughness: 0.5, metalness: 0.6 }, 0.7),
    rubber: mat({ color: 0x0b0b0b, roughness: 0.9, metalness: 0, side: THREE.DoubleSide }, 0.35),
    tread: mat({ color: 0x4a4a4a, roughness: 0.9, metalness: 0 }, 0.4),
    rim: mat({ color: 0x151515, roughness: 0.3, metalness: 0.35 }, 1.4),
    dish: mat({ color: 0x6a6e74, roughness: 0.4, metalness: 0.9 }, 1.0),
    pcb: mat({ color: 0x0d6b3b, roughness: 0.55, metalness: 0.1 }, 0.6),
    white: mat({ color: 0xf0eee6, roughness: 0.6, metalness: 0 }, 0.5),
    casterTyre: mat({ color: 0x6a5648, roughness: 0.75, metalness: 0, side: THREE.DoubleSide }, 0.5),
    casterHub: mat({ color: 0x9a9da3, roughness: 0.35, metalness: 0.9 }, 1.0),
    chip: mat({ color: 0x050505, roughness: 0.4, metalness: 0 }, 0.5),
  };

  // ---------- helpers ----------
  const add = (parent, geo, material, x = 0, y = 0, z = 0) => {
    const m = new THREE.Mesh(geo, material);
    m.position.set(x, y, z);
    parent.add(m);
    return m;
  };
  const zCyl = (parent, r1, r2, h, material, x, y, z0, seg = 32) => {
    const g = new THREE.CylinderGeometry(r1, r2, h, seg);
    g.rotateX(Math.PI / 2);
    return add(parent, g, material, x, y, z0 + h / 2);
  };
  const arcPts = (cx, cy, r, a0, a1, n) => {
    const p = [];
    for (let i = 0; i <= n; i++) {
      const a = a0 + (a1 - a0) * (i / n);
      p.push(new THREE.Vector2(cx + r * Math.cos(a), cy + r * Math.sin(a)));
    }
    return p;
  };
  const circlePts = (cx, cy, r, n = 20) => arcPts(cx, cy, r, 0, Math.PI * 2, n).slice(0, -1);
  const roundRect = (x0, y0, x1, y1, r, n = 6) => [
    ...arcPts(x1 - r, y0 + r, r, -Math.PI / 2, 0, n),
    ...arcPts(x1 - r, y1 - r, r, 0, Math.PI / 2, n),
    ...arcPts(x0 + r, y1 - r, r, Math.PI / 2, Math.PI, n),
    ...arcPts(x0 + r, y0 + r, r, Math.PI, Math.PI * 1.5, n),
  ];
  const stadium = (cx, cy, len, w, vertical) => {
    const r = w / 2, a = len / 2 - r;
    return vertical
      ? [...arcPts(cx, cy + a, r, 0, Math.PI, 8), ...arcPts(cx, cy - a, r, Math.PI, Math.PI * 2, 8)]
      : [...arcPts(cx + a, cy, r, -Math.PI / 2, Math.PI / 2, 8), ...arcPts(cx - a, cy, r, Math.PI / 2, Math.PI * 1.5, 8)];
  };

  // ---------- 3 mm acrylic base plate with the hole pattern ----------
  const holes = [];
  const hc = (x, y, r) => holes.push({ t: 'c', x, y, r });
  const hs = (x, y, len, w, v) => holes.push({ t: 's', x, y, len, w, v });
  const hr = (x, y, hx, hy) => holes.push({ t: 'r', x, y, hx, hy });
  const pcx = (D.plateX0 + D.plateX1) / 2;           // plate centre x = 44
  hc(pcx, 0, 6.5);                                    // big centre hole
  [-19, 19].forEach((d) => { hs(pcx + d, 0, 14, 3.6, false); hs(pcx, d, 14, 3.6, true); }); // cross slots
  [-43, 43].forEach((y) => hs(80, y, 30, 4, false));  // long edge slots
  hr(0, -9, 2.2, 5.5); hr(0, 9, 2.2, 5.5);            // cable windows above the encoders
  [-1, 1].forEach((sy) => [-10, 10].forEach((dx) => [-10, 10].forEach((dy) => hc(D.casterX + dx, sy * D.casterY + dy, 1.7))));
  const standoffs = [];
  [8, 30, 52, 74].forEach((x) => [-36, 36].forEach((y) => { standoffs.push([x, y]); hc(x, y, 1.6); }));
  const brkScrews = [[-20, -42], [-20, -20], [-20, 20], [-20, 42]];
  brkScrews.forEach(([x, y]) => hc(x, y, 1.7));
  hc(85, 0, 1.7);                                     // sensor mast

  const featDist = (h, px, py) => {
    if (h.t === 'c') return Math.hypot(px - h.x, py - h.y) - h.r;
    if (h.t === 's') {
      const a = h.len / 2 - h.w / 2;
      const ax = h.v ? h.x : h.x - a, ay = h.v ? h.y - a : h.y;
      const bx = h.v ? h.x : h.x + a, by = h.v ? h.y + a : h.y;
      const abx = bx - ax, aby = by - ay;
      const t = Math.max(0, Math.min(1, ((px - ax) * abx + (py - ay) * aby) / (abx * abx + aby * aby)));
      return Math.hypot(px - (ax + t * abx), py - (ay + t * aby)) - h.w / 2;
    }
    return Math.hypot(Math.max(Math.abs(px - h.x) - h.hx, 0), Math.max(Math.abs(py - h.y) - h.hy, 0));
  };
  const gridPts = [];
  for (let x = -22; x <= 110; x += 12) {
    for (let y = -48; y <= 48; y += 12) {
      if (holes.every((h) => featDist(h, x, y) >= 4.0)) gridPts.push([x, y]);
    }
  }
  const plateShape = new THREE.Shape(roundRect(D.plateX0, -D.plateHalfW, D.plateX1, D.plateHalfW, 3));
  holes.forEach((h) => {
    const pts = h.t === 'c' ? circlePts(h.x, h.y, h.r, 16)
      : h.t === 's' ? stadium(h.x, h.y, h.len, h.w, h.v)
      : roundRect(h.x - h.hx, h.y - h.hy, h.x + h.hx, h.y + h.hy, 0.8, 3);
    plateShape.holes.push(new THREE.Path(pts));
  });
  gridPts.forEach(([x, y]) => plateShape.holes.push(new THREE.Path(circlePts(x, y, 1.6, 12))));
  add(kit, new THREE.ExtrudeGeometry(plateShape, { depth: D.plateT, bevelEnabled: false, curveSegments: 1 }), M.acrylic, 0, 0, D.plateZ);

  const topZ = D.plateZ + D.plateT;                    // 40
  standoffs.forEach(([x, y]) => {                      // M3x4+6 brass pillars with screw heads
    zCyl(kit, 2.95, 2.95, 6, M.brass, x, y, topZ, 6);
    zCyl(kit, 2.3, 2.5, 1.4, M.black, x, y, topZ + 6, 16);
  });
  [-1, 1].forEach((sy) => [-10, 10].forEach((dx) => [-10, 10].forEach((dy) => {
    zCyl(kit, 3.2, 3.2, 2.4, M.black, D.casterX + dx, sy * D.casterY + dy, topZ, 6);   // M3 hex nuts
  })));
  brkScrews.forEach(([x, y]) => zCyl(kit, 2.2, 2.9, 1.6, M.black, x, y, topZ, 20));   // M3x8 black screws

  // ---------- motor U-bracket (under the motors, rear flange sticks out past the plate) ----------
  add(kit, new THREE.BoxGeometry(30, 104, 1.5), M.bracket, 0, 0, 11.25);
  [-41, 41].forEach((y) => add(kit, new THREE.BoxGeometry(1.5, 18, 25), M.bracket, -14.5, y, 23));   // two mounting ears
  const flange = new THREE.Shape(roundRect(-34, -52, -13.75, 52, 1.5, 3));
  flange.holes.push(new THREE.Path(stadium(-31, 0, 24, 3.2, true)));
  brkScrews.forEach(([x, y]) => flange.holes.push(new THREE.Path(circlePts(x, y, 1.7, 12))));
  add(kit, new THREE.ExtrudeGeometry(flange, { depth: 1.5, bevelEnabled: false, curveSegments: 1 }), M.bracket, 0, 0, D.plateZ - 1.5);

  // ---------- one drive side: MG310 motor + hall encoder + 48 mm wheel ----------
  const buildSide = (isRight) => {
    const side = new THREE.Group();
    if (!isRight) side.rotation.z = Math.PI;
    kit.add(side);

    const mo = new THREE.Group();
    mo.position.z = D.axleZ;
    side.add(mo);
    const yCyl = (r, y0, y1, material, seg = 48) => add(mo, new THREE.CylinderGeometry(r, r, y1 - y0, seg), material, 0, (y0 + y1) / 2, 0);
    yCyl(12, 40, 52, M.steel);            // gearbox housing
    yCyl(12.6, 51, 52.2, M.steelDark);    // front flange
    yCyl(4.5, 52.2, 54.5, M.steel, 24);   // output boss
    yCyl(1.5, 54.5, 68, M.steel, 16);     // D-shaft
    yCyl(11.6, 9, 40, M.steel);           // motor can
    yCyl(11.7, 39.2, 40, M.steelDark);    // crimp ring
    yCyl(10.6, 7.4, 9, M.black);          // rear cap
    yCyl(5.2, 5.8, 7.4, M.chip, 24);      // encoder magnet
    yCyl(11, 4.2, 5.8, M.pcb);            // hall encoder PCB
    add(mo, new THREE.BoxGeometry(12, 3, 6), M.white, 0, 2.7, 7);                      // PH2.0 connector
    [[5, -4], [-5, -6], [0, -8]].forEach(([x, z]) => add(mo, new THREE.BoxGeometry(3, 1, 2), M.chip, x, 3.7, z));

    // wheel: rubber tyre, chevron tread, 10-window rim
    const spin = new THREE.Group();
    spin.position.set(0, D.wheelW / 2 + 53.5, D.axleZ);
    side.add(spin);
    const tyreProfile = [[17.5, -9.5], [21.8, -9.5], [23.2, -8.9], [23.9, -7.6], [24.1, -6], [24.1, 6], [23.9, 7.6], [23.2, 8.9], [21.8, 9.5], [17.5, 9.5], [17.5, -9.5]]
      .map(([r, y]) => new THREE.Vector2(r, y));
    add(spin, new THREE.LatheGeometry(tyreProfile, 72), M.rubber);

    const N = 38;
    const lugs = new THREE.InstancedMesh(new THREE.BoxGeometry(1.1, 7.6, 0.5), M.tread, N * 2);
    const m4 = new THREE.Matrix4(), rz = new THREE.Matrix4();
    const tang = new THREE.Vector3(), rad = new THREE.Vector3(), nrad = new THREE.Vector3(), up = new THREE.Vector3(0, 1, 0);
    let k = 0;
    for (let i = 0; i < N; i++) {
      const th = (i / N) * Math.PI * 2;
      rad.set(Math.cos(th), 0, Math.sin(th));
      tang.set(-Math.sin(th), 0, Math.cos(th));
      nrad.copy(rad).multiplyScalar(-1);
      for (const sg of [-1, 1]) {
        m4.makeBasis(tang, up, nrad);
        m4.multiply(rz.makeRotationZ(sg * 0.66));
        m4.setPosition(rad.x * 24.15, sg * 4.6, rad.z * 24.15);
        lugs.setMatrixAt(k++, m4);
      }
    }
    spin.add(lugs);

    const rimShape = new THREE.Shape(circlePts(0, 0, 17.8, 64));
    for (let i = 0; i < 10; i++) {
      const a0 = (i * Math.PI) / 5 + 0.11;
      rimShape.holes.push(new THREE.Path([...arcPts(0, 0, 15.6, a0, a0 + 0.42, 6), ...arcPts(0, 0, 8.6, a0 + 0.42, a0, 6)]));
    }
    const rimGeo = new THREE.ExtrudeGeometry(rimShape, { depth: 14, bevelEnabled: false, curveSegments: 1 });
    rimGeo.translate(0, 0, -7);
    rimGeo.rotateX(-Math.PI / 2);
    add(spin, rimGeo, M.rim);
    add(spin, new THREE.CylinderGeometry(17.6, 17.6, 1.2, 48), M.dish, 0, -4.5, 0);     // inner dish (the motor shows through the rim windows)
    add(spin, new THREE.CylinderGeometry(7, 7, 15, 32), M.rim, 0, 0.5, 0);              // hub boss
    add(spin, new THREE.CylinderGeometry(2.6, 2.6, 1, 16), M.steel, 0, 8.2, 0);        // shaft screw

    if (isRight) rig.spinR = spin; else rig.spinL = spin;
  };
  buildSide(true);
  buildSide(false);

  // ---------- 1-inch swivel caster (origin at the pivot, ground plane z = 0) ----------
  const buildCaster = () => {
    const group = new THREE.Group();
    add(group, new THREE.BoxGeometry(28, 28, 2), M.zinc, 0, 0, 36);                     // top plate
    [[-10, -10], [-10, 10], [10, -10], [10, 10]].forEach(([x, y]) => zCyl(group, 2.4, 3, 1.4, M.steel, x, y, 33.6, 20));
    zCyl(group, 10, 10, 2, M.steelDark, 0, 0, 33, 40);                                  // upper race

    const swivel = new THREE.Group();
    group.add(swivel);
    zCyl(swivel, 9, 9, 2, M.steelDark, 0, 0, 31, 40);                                   // lower race
    add(swivel, new THREE.BoxGeometry(21, 16.6, 2), M.zinc, -2.5, 0, 30);               // fork bridge
    const fork = [[-13, 12.7], [-12, 9], [-9, 7], [-5, 7], [-2, 9], [-1, 12.7], [3, 20], [8, 26], [8, 30], [-13, 30], [-13, 22]]
      .map(([x, z]) => new THREE.Vector2(x, z));
    [-1, 1].forEach((sy) => {
      const g = new THREE.ExtrudeGeometry(new THREE.Shape(fork), { depth: 1.6, bevelEnabled: false });
      g.translate(0, 0, -0.8);
      g.rotateX(Math.PI / 2);
      add(swivel, g, M.zinc, 0, sy * 5.8, 0);
    });
    const wheel = new THREE.Group();
    wheel.position.set(-7, 0, 12.7);
    swivel.add(wheel);
    const prof = [[7, -4.5], [11.8, -4.5], [12.5, -3.8], [12.7, -3], [12.7, 3], [12.5, 3.8], [11.8, 4.5], [7, 4.5], [7, -4.5]]
      .map(([r, y]) => new THREE.Vector2(r, y));
    add(wheel, new THREE.LatheGeometry(prof, 40), M.casterTyre);
    add(wheel, new THREE.CylinderGeometry(7.2, 7.2, 9.4, 28), M.casterHub);
    for (let i = 0; i < 5; i++) {                                                       // hub holes show the roll
      const a = (i / 5) * Math.PI * 2;
      [-1, 1].forEach((sy) => add(wheel, new THREE.CylinderGeometry(1.5, 1.5, 0.6, 12), M.chip, 4.6 * Math.cos(a), sy * 4.7, 4.6 * Math.sin(a)));
    }
    const bolt = add(swivel, new THREE.CylinderGeometry(2.1, 2.1, 15, 16), M.steel, -7, 0, 12.7);
    [-7.5, 7.5].forEach((y) => add(swivel, new THREE.CylinderGeometry(3.2, 3.2, 1.4, 6), M.steel, -7, y, 12.7));
    return { group, swivel, wheel, bolt };
  };
  [-1, 1].forEach((sy) => {
    const c = buildCaster();
    c.group.position.set(D.casterX, sy * D.casterY, 0);
    kit.add(c.group);
    rig.casters.push({ swivel: c.swivel, wheel: c.wheel, x: D.casterX, y: sy * D.casterY, psi: 0, roll: 0 });
  });

  // ---------- ToF sensor on a mast (matches the simulated ray origin: x 85 mm, z 140 mm, 35 deg down) ----------
  zCyl(kit, 1.6, 1.6, 90, M.black, 85, 0, topZ, 16);
  add(kit, new THREE.BoxGeometry(8, 8, 6), M.black, 85, 0, 131);
  const tof = new THREE.Group();
  tof.position.set(85, 0, 140);
  tof.rotation.y = (35 * Math.PI) / 180;
  kit.add(tof);
  add(tof, new THREE.BoxGeometry(1.6, 20, 20), M.pcb);
  add(tof, new THREE.BoxGeometry(1.2, 9.5, 5), M.chip, 1.4, 0, 0);

  return { group: kit, rig };
}
// END_KIT

const roverGroup = new THREE.Group();
roverGroup.rotation.order = 'ZYX';          // yaw about world Z, then pitch/roll about the rover's own axes
// Avoid generating a PMREM environment texture at startup: direct scene
// lighting is sufficient for the small rover model and saves GPU memory.
const roverKit = buildChassisKit(null);
const kitRig = roverKit.rig;
window.__neuma = { kitRig, roverGroup, get state() { return state; }, get cellHeight() { return cellHeight; }, get cellHeightRaw() { return cellHeightRaw; }, get mapSmoothing() { return mapSmoothing; }, get terrainSurfaceMesh() { return terrainSurfaceMesh; }, get surfaceViewMode() { return surfaceViewMode; }, get worldToGrid() { return worldToGrid; }, get performanceProfile() { return { ...DEVICE_PROFILE, currentFpsCap: 1000 / currentRenderIntervalMs, pixelRatio: renderer.getPixelRatio(), gpuTimerSupported: Boolean(gpuTimerExt), lastGpuRenderMs }; } };   // debug handle for tests
roverGroup.add(roverKit.group);
const proceduralRover = [roverKit.group];
scene.add(roverGroup);

// ToF rays
const tofRayPositions = new Float32Array(64 * 2 * 3);
const tofRayGeom = new THREE.BufferGeometry();
tofRayGeom.setAttribute('position', new THREE.BufferAttribute(tofRayPositions, 3));
scene.add(new THREE.LineSegments(tofRayGeom, new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.22 })));

// Trail
const MAX_TRAIL = 2200;
const trailPositions = new Float32Array(MAX_TRAIL * 3);
const trailGeom = new THREE.BufferGeometry();
trailGeom.setAttribute('position', new THREE.BufferAttribute(trailPositions, 3));
trailGeom.setDrawRange(0, 0);
scene.add(new THREE.Line(trailGeom, new THREE.LineBasicMaterial({ color: 0xffffff })));
let trailCount = 0;

function pushTrailPoint(x, y, z) {
  if (trailCount >= MAX_TRAIL) {
    trailPositions.copyWithin(0, 3);
    trailCount = MAX_TRAIL - 1;
  }
  trailPositions[trailCount * 3]     = x;
  trailPositions[trailCount * 3 + 1] = y;
  trailPositions[trailCount * 3 + 2] = z + 0.018;
  trailCount++;
  trailGeom.attributes.position.needsUpdate = true;
  trailGeom.setDrawRange(0, trailCount);
  invalidateRender();
}

let viewportWidth = 0;
let viewportHeight = 0;
function resizeViewport() {
  const w = Math.max(10, viewportEl.clientWidth);
  const h = Math.max(10, viewportEl.clientHeight);
  const deviceDpr = window.devicePixelRatio || 1;
  const dprChanged = Math.abs(deviceDpr - observedDeviceDpr) > 0.01;
  if (w === viewportWidth && h === viewportHeight && !dprChanged) return;
  if (dprChanged) {
    observedDeviceDpr = deviceDpr;
    preferredPixelRatio = Math.min(deviceDpr, DEVICE_PROFILE.maxPixelRatio);
    if (renderer.getPixelRatio() > preferredPixelRatio) renderer.setPixelRatio(preferredPixelRatio);
  }
  viewportWidth = w;
  viewportHeight = h;
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  renderer.setSize(w, h, false);
  lastRenderTime = 0;
  invalidateRender();
}
new ResizeObserver(resizeViewport).observe(viewportEl);
resizeViewport();

// ============================================================================
// 3. SYNTHETIC ARENA + VOXEL SHADERS
// ============================================================================
function sampleTrueEnvironment(wx, wy) {
  // Smooth blend between the rolling floor and the ramp/plateau corridor, so there are no vertical cliffs.
  const sstep = (a, b, v) => { const t = clamp((v - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
  const base = 0.07 * Math.sin(wx * 0.85) * Math.cos(wy * 0.85);
  const corr = (1 - sstep(1.0, 1.5, Math.abs(wy))) * sstep(0.35, 0.45, wx) * (1 - sstep(2.6, 3.1, wx));
  const ramp = clamp((wx - 0.4) * 0.30, 0, 0.18);
  let z = base * (1 - corr) + ramp * corr;

  let surfClass = 0;
  const r = Math.hypot(wx, wy);
  if (wx >= 0.4 && wx <= 2.6 && Math.abs(wy) < 1.0) surfClass = 0;
  else if (wy > 0.85)  { surfClass = 2; z += 0.012 * Math.sin(wx * 19.0) * Math.cos(wy * 23.0); }
  else if (wy < -0.85) { surfClass = 3; z += 0.008 * Math.cos(wx * 14.0); }
  else if (wx < -0.75) surfClass = 1;
  else surfClass = r < 0.85 ? 0 : 1;
  return { z, surfClass };
}

let renderColorMode = 'class';
let mappedVoxelCount = 0;
let wheelCrossedCount = 0;
let tofOnlyCellCount = 0;
const classCellCounts = [0, 0, 0, 0, 0];
const mappedCellFlags = new Uint8Array(TOTAL_CELLS);
const mappedCellIndices = [];
const voxelSlotByCell = new Int32Array(TOTAL_CELLS).fill(-1);
const mapTouchStamp = new Uint32Array(TOTAL_CELLS);
let mapTouchGeneration = 0;
const smoothTouchStamp = new Uint32Array(TOTAL_CELLS);
let smoothTouchGeneration = 0;

function markCellMapped(idx) {
  if (mappedCellFlags[idx]) return false;
  mappedCellFlags[idx] = 1;
  mappedCellIndices.push(idx);
  mappedVoxelCount++;
  if (surfaceViewMode === 'voxels') {
    voxelSlotByCell[idx] = mappedCellIndices.length - 1;
    voxelMesh.count = mappedCellIndices.length;
  }
  return true;
}

function beginMapTouchBatch() {
  mapTouchGeneration = (mapTouchGeneration + 1) >>> 0;
  if (mapTouchGeneration === 0) {
    mapTouchStamp.fill(0);
    mapTouchGeneration = 1;
  }
  return { generation: mapTouchGeneration, indices: [] };
}

function queueMapCell(batch, idx) {
  if (mapTouchStamp[idx] === batch.generation) return;
  mapTouchStamp[idx] = batch.generation;
  batch.indices.push(idx);
}

function markTerrainDirty() {
  terrainSurfaceDirty = true;
  terrainRevision++;
  invalidateRender();
}

function worldToGrid(wx, wy) {
  const gx = Math.floor(wx / CELL_SIZE) + ORIGIN_IDX;
  const gy = Math.floor(wy / CELL_SIZE) + ORIGIN_IDX;
  if (gx < 0 || gx >= GRID_DIM || gy < 0 || gy >= GRID_DIM) return -1;
  return gy * GRID_DIM + gx;
}

function getMapCellColor(idx, target = tmpColor) {
  const h = cellHeight[idx];
  const cls = cellClass[idx];
  const hNorm = clamp((h + 0.10) / 0.35, 0, 1);
  if (renderColorMode === 'elev') {
    target.setHSL(0.56 - 0.42 * hNorm, 0.82, 0.24 + 0.46 * hNorm);
  } else if (renderColorMode === 'rough') {
    const r = clamp(cellRoughness[idx] / 0.45, 0, 1);
    target.setRGB(0.12 + 0.84 * r, 0.78 - 0.52 * r, 0.45 - 0.25 * r);
  } else if (renderColorMode === 'var') {
    const v = clamp(cellVariance[idx] / 0.002, 0, 1);
    target.setRGB(0.22 + 0.74 * v, 0.75 - 0.42 * v, 0.96 - 0.65 * v);
  } else if (cls < 5) {
    target.copy(CLASSES[cls].threeCol);
  } else {
    target.copy(UNCLASSIFIED_COLOR);
  }
  return target;
}

function updateVoxelVisual(idx) {
  const h = cellHeight[idx];
  const slot = voxelSlotByCell[idx];
  if (!Number.isFinite(h) || slot < 0) return;

  const gx = idx % GRID_DIM;
  const gy = Math.floor(idx / GRID_DIM);
  const baseZ = -0.30;
  const colHeight = Math.max(0.001, (h - 0.008) - baseZ);
  dummyObj.position.set(
    (gx - ORIGIN_IDX + 0.5) * CELL_SIZE,
    (gy - ORIGIN_IDX + 0.5) * CELL_SIZE,
    baseZ + colHeight * 0.5
  );
  dummyObj.rotation.set(0, 0, 0);
  dummyObj.scale.set(1, 1, colHeight / 0.05);
  dummyObj.updateMatrix();
  voxelMesh.setMatrixAt(slot, dummyObj.matrix);
  getMapCellColor(idx, tmpColor);
  voxelMesh.setColorAt(slot, tmpColor);
}

function flushVoxels() {
  if (surfaceViewMode !== 'voxels') return;
  voxelMesh.instanceMatrix.needsUpdate = true;
  voxelMesh.instanceColor.needsUpdate = true;
}

function rebuildVoxelInstances() {
  voxelSlotByCell.fill(-1);
  for (let i = 0; i < mappedCellIndices.length; i++) {
    const idx = mappedCellIndices[i];
    voxelSlotByCell[idx] = i;
    updateVoxelVisual(idx);
  }
  voxelMesh.count = mappedCellIndices.length;
  flushVoxels();
}

// Per-cell bilateral filtering. Spatial weights are precomputed, and map
// cells are updated once per sensor batch rather than once per ToF ray.
const BILATERAL_RADIUS = 1;
const BILATERAL_SIGMA_HEIGHT = 0.055;
const BILATERAL_OFFSETS = [];
for (let dy = -BILATERAL_RADIUS; dy <= BILATERAL_RADIUS; dy++) {
  for (let dx = -BILATERAL_RADIUS; dx <= BILATERAL_RADIUS; dx++) {
    const spatialWeight = Math.exp(-(dx * dx + dy * dy) / (2 * 1.15 * 1.15));
    BILATERAL_OFFSETS.push({ dx, dy, spatialWeight });
  }
}

function calculateSmoothedHeight(idx) {
  const rawCenter = cellHeightRaw[idx];
  if (!Number.isFinite(rawCenter)) return NaN;
  if (!mapSmoothing.enabled || mapSmoothing.strength <= 0) return rawCenter;

  const gx = idx % GRID_DIM;
  const gy = Math.floor(idx / GRID_DIM);
  let weightedHeight = 0;
  let totalWeight = 0;
  const invRange = 1 / (2 * BILATERAL_SIGMA_HEIGHT * BILATERAL_SIGMA_HEIGHT);
  for (let k = 0; k < BILATERAL_OFFSETS.length; k++) {
    const o = BILATERAL_OFFSETS[k];
    const nx = gx + o.dx;
    const ny = gy + o.dy;
    if (nx < 0 || nx >= GRID_DIM || ny < 0 || ny >= GRID_DIM) continue;
    const ni = ny * GRID_DIM + nx;
    if (!mappedCellFlags[ni]) continue;
    const h = cellHeightRaw[ni];
    if (!Number.isFinite(h)) continue;
    const dh = h - rawCenter;
    const weight = o.spatialWeight * Math.exp(-(dh * dh) * invRange);
    weightedHeight += h * weight;
    totalWeight += weight;
  }
  if (totalWeight <= 1e-9) return rawCenter;
  const filtered = weightedHeight / totalWeight;
  return rawCenter + (filtered - rawCenter) * clamp(mapSmoothing.strength, 0, 1);
}

function refreshSmoothedCells(batch) {
  if (!batch.indices.length) return;

  // A new neighbour changes the bilateral estimate of nearby cells too.
  // Recompute the local 3x3 neighbourhood once per sensor batch, not once per ray.
  smoothTouchGeneration = (smoothTouchGeneration + 1) >>> 0;
  if (smoothTouchGeneration === 0) {
    smoothTouchStamp.fill(0);
    smoothTouchGeneration = 1;
  }
  const affected = [];
  for (let i = 0; i < batch.indices.length; i++) {
    const center = batch.indices[i];
    const gx = center % GRID_DIM;
    const gy = Math.floor(center / GRID_DIM);
    for (let dy = -BILATERAL_RADIUS; dy <= BILATERAL_RADIUS; dy++) {
      const ny = gy + dy;
      if (ny < 0 || ny >= GRID_DIM) continue;
      for (let dx = -BILATERAL_RADIUS; dx <= BILATERAL_RADIUS; dx++) {
        const nx = gx + dx;
        if (nx < 0 || nx >= GRID_DIM) continue;
        const idx = ny * GRID_DIM + nx;
        if (!mappedCellFlags[idx] || smoothTouchStamp[idx] === smoothTouchGeneration) continue;
        smoothTouchStamp[idx] = smoothTouchGeneration;
        affected.push(idx);
      }
    }
  }

  for (let i = 0; i < affected.length; i++) {
    const idx = affected[i];
    const smoothH = calculateSmoothedHeight(idx);
    if (!Number.isFinite(smoothH)) continue;
    cellHeight[idx] = smoothH;
    if (surfaceViewMode === 'voxels') updateVoxelVisual(idx);
  }
  if (surfaceViewMode === 'voxels') flushVoxels();
  markTerrainDirty();
}

function rebuildSmoothedMap() {
  for (let i = 0; i < mappedCellIndices.length; i++) {
    const idx = mappedCellIndices[i];
    const smoothH = calculateSmoothedHeight(idx);
    if (!Number.isFinite(smoothH)) continue;
    cellHeight[idx] = smoothH;
    if (surfaceViewMode === 'voxels') updateVoxelVisual(idx);
  }
  if (surfaceViewMode === 'voxels') flushVoxels();
  markTerrainDirty();
}

function refreshAllVoxelColors() {
  if (surfaceViewMode === 'voxels') rebuildVoxelInstances();
  terrainMaterial.wireframe = renderColorMode === 'wire';
  cubeMat.wireframe = renderColorMode === 'wire';
  markTerrainDirty();
}

function requestTerrainRebuild(force = false) {
  if (!terrainWorker || importedPlyMesh) return;
  if (!mappedVoxelCount) { terrainSurfaceDirty = false; return; }
  if (!force && !terrainSurfaceDirty) return;
  if (terrainWorkerBusy) return;

  const now = performance.now();
  const densityFactor = 1 + 0.65 * clamp(mappedVoxelCount / TOTAL_CELLS, 0, 1);
  const buildInterval = SURFACE_REBUILD_INTERVAL_MS * densityFactor;
  if (!force && now - lastTerrainBuildRequest < buildInterval) return;

  const heights = cellHeight.slice();
  const valid = mappedCellFlags.slice();
  const classes = cellClass.slice();
  const roughness = cellRoughness.slice();
  const variance = cellVariance.slice();
  const palette = new Float32Array(CLASSES.length * 3);
  for (let i = 0; i < CLASSES.length; i++) {
    palette[i * 3] = CLASSES[i].threeCol.r;
    palette[i * 3 + 1] = CLASSES[i].threeCol.g;
    palette[i * 3 + 2] = CLASSES[i].threeCol.b;
  }

  terrainWorkerBusy = true;
  lastTerrainBuildRequest = now;
  try {
    terrainWorker.postMessage({
      type: 'build',
      id: now,
      revision: terrainRevision,
      epoch: terrainEpoch,
      gridDim: GRID_DIM,
      originIndex: ORIGIN_IDX,
      cellSize: CELL_SIZE,
      heights,
      valid,
      classes,
      roughness,
      variance,
      palette,
      colorMode: renderColorMode,
      smoothingEnabled: mapSmoothing.enabled,
      smoothingStrength: mapSmoothing.strength,
    }, [heights.buffer, valid.buffer, classes.buffer, roughness.buffer, variance.buffer, palette.buffer]);
  } catch (error) {
    terrainWorkerBusy = false;
    console.error('Could not dispatch terrain build:', error);
    toast('Could not start terrain reconstruction');
  }
}

function setMapGeometryMode(mode) {
  surfaceViewMode = mode === 'voxels' ? 'voxels' : 'surface';
  terrainSurfaceMesh.visible = surfaceViewMode === 'surface' && !importedPlyMesh;
  voxelMesh.visible = surfaceViewMode === 'voxels' && !importedPlyMesh;
  $('#surfaceViewBtn').classList.toggle('active', surfaceViewMode === 'surface');
  $('#voxelViewBtn').classList.toggle('active', surfaceViewMode === 'voxels');
  if (surfaceViewMode === 'surface') {
    requestTerrainRebuild(true);
  } else {
    refreshAllVoxelColors();
  }
  invalidateRender();
  toast(surfaceViewMode === 'surface' ? 'Continuous terrain surface view' : '5 cm voxel diagnostic view');
}

function clearVoxelMap() {
  if (importedPlyMesh) {
    scene.remove(importedPlyMesh);
    importedPlyMesh.geometry?.dispose();
    const oldMaterials = Array.isArray(importedPlyMesh.material) ? importedPlyMesh.material : [importedPlyMesh.material];
    oldMaterials.filter(Boolean).forEach((material) => material.dispose());
    importedPlyMesh = null;
    terrainSurfaceMesh.visible = surfaceViewMode === 'surface';
    voxelMesh.visible = surfaceViewMode === 'voxels';
    terrainSurfaceDirty = true;
  }
  cellVisitedTof.fill(0);
  cellVisitedWheel.fill(0);
  mappedCellFlags.fill(0);
  mappedCellIndices.length = 0;
  voxelSlotByCell.fill(-1);
  voxelMesh.count = 0;
  terrainEpoch++;
  markTerrainDirty();
  cellHeightRaw.fill(NaN);
  cellHeight.fill(NaN);
  cellVariance.fill(1.0);
  cellRoughness.fill(0.0);
  cellClass.fill(255);
  cellConf.fill(0.0);
  cellLogOdds.fill(0.0);
  mappedVoxelCount = 0;
  wheelCrossedCount = 0;
  tofOnlyCellCount = 0;
  classCellCounts.fill(0);
  terrainSurfaceMesh.geometry.dispose();
  terrainSurfaceMesh.geometry = new THREE.BufferGeometry();
  terrainSurfaceDirty = true;
  trailCount = 0;
  trailGeom.setDrawRange(0, 0);
  invalidateRender();
  toast('Cleared all voxel cells');
}

// ============================================================================
// 4. STATE
// ============================================================================
const state = {
  wsConnected: false,
  liveTelemetrySeen: false,
  hardwareSession: false,
  lastDiagAt: -Infinity, lastPoseAt: -Infinity, lastTofAt: -Infinity, lastNpuAt: -Infinity,
  armConfirmed: false, reportedRunState: 0, inaMask: 0, armRequestedAt: -Infinity,
  lastAuthAt: -Infinity, bridgeAuthenticated: false, physicalLatched: true,
  sensorDetail: null, lastSensorDetailAt: -Infinity, diagTimestamp: null,
  accelAxes: [null,null,null], gyroAxes: [null,null,null], us100Temp: null, measuredPower: null,
  measuredTargets: [null,null], spectrum: null, lastSpectrumAt: -Infinity,
  udpMissing: 0, udpReordered: 0, windowQueueDrops: 0, udpSendDrops: 0, uartMissing: 0, uartReordered: 0,
  missionMapped: 0, missionTiles: 0, missionId: null,
  mode2Live: true,
  runState: 0,          // 0 stopped, 1 running, 2 paused
  selectedSurfMenu: 0,  // 0..4 explicit, 5 auto
  driveMode: 'sim',
  followCam: true,

  isRecording: false, recSamples: 0, recSteerPct: 0, recElapsedS: 0,

  numWheels: 2,
  inaAmps: [0.18, 0.18, 0, 0],
  pcntTotal: [0, 0, 0, 0],
  vWheels: [0, 0, 0, 0],
  pwmPct: [0, 0, 0, 0],

  x: 0, y: 0, z: 0,
  yaw: 0.25, pitch: 0, roll: 0,
  zDriftOffset: 0,
  vLeft: 0, vRight: 0, vLinear: 0,
  cmdVLeft: 0, cmdVRight: 0,
  yawRateGz: 0,
  targetSpeed: 0.35,

  accelRms: 0.06, imuTempC: 31.4, imuOvf: 0, i2cErr: 0,
  freeSramKb: 214, freePsramMb: 7.8,
  currentEma: 0.36, battVolts: 15.40,
  magX: 28.4, magY: -12.1, magZ: 34.0,
  slipCue1Yaw: 0.02, slipCue2Cur: 0.04, slipCue3Vib: 0.03, slipScore: 0.03,
  us100Mm: 1850,
  tofDistsMm: new Uint16Array(64).fill(260),
  tofStatus: new Uint8Array(64).fill(5),

  npuClass: 0, npuConf: 0.94,
  npuProbs: [0.90, 0.04, 0.02, 0.02, 0.02],
  npuInferMs: 0.86,
  lfCpu: 34, lfTemp: 44, lfRamMb: 96.4,
  uartRttUs: 2140, cobsRxFrames: 0, cobsDrops: 0,
  runElapsedSec: 0,

  histAx: new Float32Array(256), histAy: new Float32Array(256), histAz: new Float32Array(256),
  histSpeed: new Float32Array(256), histCurrent: new Float32Array(256), histSteer: new Float32Array(256),
  histPidTarget: new Float32Array(120), histPidActual: new Float32Array(120),
  kalmanCellIdx: -1,
  kalmanHistoryH: new Float32Array(80),
};

// ToF ray directions in body frame (8x8, 45 deg FOV, 35 deg down-tilt)
const TRACK_WIDTH_M = 0.145; // Match robot_config.hpp
const TOF_MOUNT_X = 0.085, TOF_MOUNT_Z = 0.115;
const TOF_TILT = (35 * Math.PI) / 180;
const tofRaysBody = [];
{
  const step = ((45 * Math.PI) / 180) / 8;
  const ct = Math.cos(TOF_TILT), st = Math.sin(TOF_TILT);
  for (let r = 0; r < 8; r++) {
    for (let c = 0; c < 8; c++) {
      let ux = 1, uy = Math.tan((3.5 - c) * step), uz = Math.tan((3.5 - r) * step);
      const len = Math.hypot(ux, uy, uz);
      ux /= len; uy /= len; uz /= len;
      tofRaysBody.push([ct * ux + st * uz, uy, -st * ux + ct * uz]);
    }
  }
}

const keysDown = { w: false, a: false, s: false, d: false };
let joyActive = false, joyX = 0, joyY = 0, autoAngle = 0;

// ============================================================================
// 5. DRIVE CONTROLLER + HARDWARE TWIN
// ============================================================================
function computeWheelCommands(dt) {
  if (state.runState !== 1) { state.cmdVLeft = 0; state.cmdVRight = 0; return; }

  const base = state.targetSpeed;
  let vL = 0, vR = 0;

  if (state.driveMode === 'cruise') {
    let steer = 0;
    if (keysDown.a) steer += 1;
    if (keysDown.d) steer -= 1;
    if (joyActive && Math.abs(joyX) > 0.08) steer = -joyX;
    const delta = base * 0.28 * clamp(steer, -1, 1);
    vL = base - delta; vR = base + delta;
    if (keysDown.s) { vL = -base; vR = -base; }
  } else if (state.driveMode === 'manual') {
    let throttle = 0, turn = 0;
    if (keysDown.w) throttle += 1;
    if (keysDown.s) throttle -= 1;
    if (keysDown.a) turn += 1;
    if (keysDown.d) turn -= 1;
    if (joyActive) { throttle = joyY; turn = -joyX; }
    const vLin = throttle * base;
    const vDiff = turn * Math.max(0.18, base * 0.55);
    vL = clamp(vLin - vDiff, -0.8, 0.8);
    vR = clamp(vLin + vDiff, -0.8, 0.8);
  } else if (!state.wsConnected) {
    autoAngle += dt * 0.34;
    let turn = 0.68 * Math.sin(autoAngle * 0.9) + 0.32 * Math.cos(autoAngle * 0.37);
    if (Math.hypot(state.x, state.y) > 4.0) {
      let diff = Math.atan2(-state.y, -state.x) - state.yaw;
      while (diff > Math.PI)  diff -= 2 * Math.PI;
      while (diff < -Math.PI) diff += 2 * Math.PI;
      turn = clamp(diff * 2.2, -1.6, 1.6);
    }
    const halfDiff = 0.5 * (turn * 1.25) * TRACK_WIDTH_M;
    vL = base - halfDiff; vR = base + halfDiff;
  }
  state.cmdVLeft = clamp(vL, -0.8, 0.8);
  state.cmdVRight = clamp(vR, -0.8, 0.8);
}

function pushHistories(ax, ay, az, spd, cur, absOmega, tgt) {
  const push = (arr, v) => { arr.copyWithin(0, 1); arr[arr.length - 1] = v; };
  push(state.histAx, ax); push(state.histAy, ay); push(state.histAz, az);
  push(state.histSpeed, spd); push(state.histCurrent, cur); push(state.histSteer, absOmega);
  push(state.histPidTarget, tgt); push(state.histPidActual, spd);
}

const cameraFollowOffset = new THREE.Vector3();
function updateRover3DAndCamera() {
  roverGroup.position.set(state.x, state.y, state.z);
  roverGroup.rotation.set(state.roll, state.pitch, state.yaw);
  if (state.followCam) {
    cameraFollowOffset.subVectors(camera.position, controls.target);
    controls.target.set(state.x, state.y, state.z + 0.06);
    camera.position.copy(controls.target).add(cameraFollowOffset);
  }
  invalidateRender();
}

const WHEEL_OFFSETS = [[-0.02, -0.02], [-0.02, 0.02], [0.02, -0.02], [0.02, 0.02]];

function wrapPi(a) { while (a > Math.PI) a -= 2 * Math.PI; while (a < -Math.PI) a += 2 * Math.PI; return a; }

// Spin the drive wheels from wheel speed and let the casters swivel to follow the travel direction.
function updateKitAnimation(dt) {
  const moving = Math.abs(state.vLeft) + Math.abs(state.vRight) > 0.002;
  if (moving) invalidateRender();
  kitRig.angL += (state.vLeft * dt) / 0.024;
  kitRig.angR += (state.vRight * dt) / 0.024;
  kitRig.spinL.rotation.y = -kitRig.angL;   // left side is mounted rotated 180 deg about Z
  kitRig.spinR.rotation.y = kitRig.angR;
  const v = 0.5 * (state.vLeft + state.vRight);
  const w = (state.vRight - state.vLeft) / TRACK_WIDTH_M;
  for (const c of kitRig.casters) {
    const vx = v - w * c.y * 0.001, vy = w * c.x * 0.001;
    const sp = Math.hypot(vx, vy);
    if (sp > 0.01) {
      c.psi += wrapPi(Math.atan2(vy, vx) - c.psi) * Math.min(1, dt * 10);
      c.roll += (sp * dt) / 0.0127;
    }
    c.swivel.rotation.z = c.psi;
    c.wheel.rotation.y = c.roll;
  }
}

function stepHardwareTwin(dt) {
  if (state.runState !== 1) {
    state.vLeft = 0; state.vRight = 0; state.vLinear = 0; state.yawRateGz = 0;
    state.pwmPct = [0, 0, 0, 0];
    return;
  }

  state.runElapsedSec += dt;
  const trackB = TRACK_WIDTH_M;

  state.vLeft  += (state.cmdVLeft  - state.vLeft)  * Math.min(1, dt * 14);
  state.vRight += (state.cmdVRight - state.vRight) * Math.min(1, dt * 14);
  state.vLinear = 0.5 * (state.vLeft + state.vRight);
  const omega = (state.vRight - state.vLeft) / trackB;
  state.yawRateGz = omega;

  const metersPerCount = (Math.PI * 0.048) / 1040;
  state.pcntTotal[0] += Math.round((state.vLeft  * dt) / metersPerCount);
  state.pcntTotal[1] += Math.round((state.vRight * dt) / metersPerCount);
  state.vWheels[0] = state.vLeft;
  state.vWheels[1] = state.vRight;
  state.pwmPct[0] = Math.min(100, Math.round(Math.abs(state.vLeft  / 0.85) * 100));
  state.pwmPct[1] = Math.min(100, Math.round(Math.abs(state.vRight / 0.85) * 100));

  state.yaw += omega * dt;
  state.x = clamp(state.x + state.vLinear * Math.cos(state.yaw) * dt, -4.75, 4.75);
  state.y = clamp(state.y + state.vLinear * Math.sin(state.yaw) * dt, -4.75, 4.75);

  const cyw = Math.cos(state.yaw), syw = Math.sin(state.yaw);
  const groundAt = (bx, by) => sampleTrueEnvironment(state.x + cyw * bx - syw * by, state.y + syw * bx + cyw * by).z;
  const zL = groundAt(0, 0.063), zR = groundAt(0, -0.063);                       // drive wheel contacts
  const zF = 0.5 * (groundAt(0.087, 0.024) + groundAt(0.087, -0.024));           // caster contacts
  const zW = 0.5 * (zL + zR);
  const kPose = Math.min(1, dt * 25);                                            // light smoothing, no teleporting
  state.z += (zW - state.z) * kPose;
  state.pitch += (-Math.atan2(zF - zW, 0.087) - state.pitch) * kPose;           // nose-up slope = negative about +Y
  state.roll += (Math.atan2(zL - zR, TRACK_WIDTH_M) - state.roll) * kPose;              // left side high = positive roll
  const envHere = sampleTrueEnvironment(state.x, state.y);

  const activeSurfId = state.selectedSurfMenu < 5 ? state.selectedSurfMenu : envHere.surfClass;
  const spec = CLASSES[activeSurfId];

  const steerFactor = 1 + 0.42 * Math.min(1.5, Math.abs(omega));
  const spdFactor = (0.35 + 1.35 * Math.abs(state.vLinear)) * steerFactor;
  const t = performance.now() * 0.001;
  const ax = spec.amp * spdFactor * (0.6 * Math.sin(2 * Math.PI * spec.freq * t) + (Math.random() - 0.5) * 0.65);
  const ay = spec.amp * spdFactor * (0.5 * Math.cos(2 * Math.PI * spec.freq * 1.2 * t) + (Math.random() - 0.5) * 0.65);
  const az = spec.amp * spdFactor * (Math.sin(2 * Math.PI * spec.freq * 0.9 * t) + (Math.random() - 0.5) * 0.75);
  state.accelRms = 0.88 * state.accelRms + 0.12 * Math.hypot(ax, ay, az);

  state.inaAmps[0] = spec.cur * steerFactor * (0.5 + Math.abs(state.vLeft))  + (Math.random() - 0.5) * 0.03;
  state.inaAmps[1] = spec.cur * steerFactor * (0.5 + Math.abs(state.vRight)) + (Math.random() - 0.5) * 0.03;
  state.currentEma = 0.15 * (state.inaAmps[0] + state.inaAmps[1]) + 0.85 * state.currentEma;

  state.slipCue1Yaw = Math.min(1, (activeSurfId === 2 ? 0.28 : 0.04) + 0.15 * Math.abs(omega));
  state.slipCue2Cur = clamp((state.currentEma - 0.22) * 0.85, 0, 1);
  state.slipCue3Vib = Math.min(1, state.accelRms * 1.6);
  state.slipScore   = Math.min(0.95, 0.5 * state.slipCue1Yaw + 0.3 * state.slipCue2Cur + 0.2 * state.slipCue3Vib);

  state.magX = 32 * Math.cos(state.yaw);
  state.magY = -32 * Math.sin(state.yaw);
  state.magZ = 34.5;

  pushHistories(ax, ay, az, state.vLinear, state.currentEma, Math.abs(omega), 0.5 * (state.cmdVLeft + state.cmdVRight));

  for (let c = 0; c < 5; c++) {
    state.npuProbs[c] = 0.35 * (c === activeSurfId ? 0.91 : 0.0225) + 0.65 * state.npuProbs[c];
  }
  let bestC = 0, bestP = 0;
  for (let c = 0; c < 5; c++) if (state.npuProbs[c] > bestP) { bestP = state.npuProbs[c]; bestC = c; }
  state.npuClass = bestC;
  state.npuConf = bestP;
  state.npuInferMs = 0.82 + Math.random() * 0.10;
  state.uartRttUs = Math.round(1960 + state.npuInferMs * 210 + Math.random() * 65);
  state.cobsRxFrames += 3;

  updateRover3DAndCamera();
  if (Math.abs(state.vLinear) > 0.01) pushTrailPoint(state.x, state.y, state.z);

  // ---- ToF rays -> Kalman height per cell ----
  const cy = Math.cos(state.yaw), sy = Math.sin(state.yaw);
  const ox = state.x + cy * TOF_MOUNT_X;
  const oy = state.y + sy * TOF_MOUNT_X;
  const oz = state.z + TOF_MOUNT_Z;
  const rMeas = 0.0004 * (1 + 4 * state.slipScore);
  const touchedBatch = beginMapTouchBatch();

  for (let i = 0; i < 64; i++) {
    const [bx, by, bz] = tofRaysBody[i];
    const rwx = cy * bx - sy * by;
    const rwy = sy * bx + cy * by;
    const approxT = clamp(-TOF_MOUNT_Z / Math.min(-0.15, bz), 0.08, 1.6);
    const hx = ox + rwx * approxT;
    const hy = oy + rwy * approxT;
    const measZ = sampleTrueEnvironment(hx, hy).z + (Math.random() - 0.5) * 0.005;

    state.tofDistsMm[i] = Math.round(Math.hypot(hx - ox, hy - oy, measZ - oz) * 1000);
    state.tofStatus[i]  = Math.random() > 0.02 ? 5 : 9;

    const v = i * 6;
    tofRayPositions[v] = ox; tofRayPositions[v + 1] = oy; tofRayPositions[v + 2] = oz;
    tofRayPositions[v + 3] = hx; tofRayPositions[v + 4] = hy; tofRayPositions[v + 5] = measZ;

    const idx = worldToGrid(hx, hy);
    if (idx < 0) continue;
    if (markCellMapped(idx) && !cellVisitedWheel[idx]) tofOnlyCellCount++;
    cellVisitedTof[idx] = 1;
    if (!Number.isFinite(cellHeightRaw[idx])) {
      cellHeightRaw[idx] = measZ;
      cellVariance[idx] = rMeas;
    } else {
      const s2 = cellVariance[idx];
      const K = s2 / (s2 + rMeas);
      cellHeightRaw[idx] += K * (measZ - cellHeightRaw[idx]);
      cellVariance[idx] = (1 - K) * s2;
    }
    queueMapCell(touchedBatch, idx);
  }
  tofRayGeom.attributes.position.needsUpdate = true;

  // ---- Wheel contact cells -> class log-odds ----
  const halfTrack = 0.5 * trackB;
  const lx = -sy * halfTrack, ly = cy * halfTrack;
  for (const [wx, wy] of [[state.x + lx, state.y + ly], [state.x - lx, state.y - ly]]) {
    for (const [dx, dy] of WHEEL_OFFSETS) {
      const idx = worldToGrid(wx + dx, wy + dy);
      if (idx < 0) continue;

      const wasMapped = mappedCellFlags[idx] === 1;
      if (!wasMapped) markCellMapped(idx);
      else if (cellVisitedTof[idx] && !cellVisitedWheel[idx]) tofOnlyCellCount = Math.max(0, tofOnlyCellCount - 1);
      if (!cellVisitedWheel[idx]) { cellVisitedWheel[idx] = 1; wheelCrossedCount++; }

      if (Number.isFinite(cellHeightRaw[idx]) && cellVisitedTof[idx]) state.zDriftOffset += 0.015 * (cellHeightRaw[idx] - state.z);
      else if (!Number.isFinite(cellHeightRaw[idx])) { cellHeightRaw[idx] = state.z; cellVariance[idx] = 0.001; }
      queueMapCell(touchedBatch, idx);

      cellRoughness[idx] = cellRoughness[idx] === 0 ? state.accelRms : 0.3 * state.accelRms + 0.7 * cellRoughness[idx];

      if (state.npuConf >= 0.55) {
        const prev = cellClass[idx];
        let maxLo = -1e9, winC = state.npuClass;
        for (let c = 0; c < 5; c++) {
          const p = clamp(state.npuProbs[c], 0.02, 0.98);
          const dLo = Math.log(p / (1 - p)) - Math.log(0.20 / 0.80);
          const lo = clamp(cellLogOdds[idx * 5 + c] + dLo, -10, 10);
          cellLogOdds[idx * 5 + c] = lo;
          if (lo > maxLo) { maxLo = lo; winC = c; }
        }
        if (prev !== winC) {
          if (prev < 5) classCellCounts[prev] = Math.max(0, classCellCounts[prev] - 1);
          classCellCounts[winC]++;
          cellClass[idx] = winC;
        }
        cellConf[idx] = 1 / (1 + Math.exp(-maxLo));
      }
      state.kalmanCellIdx = idx;
    }
  }

  refreshSmoothedCells(touchedBatch);

  if (state.kalmanCellIdx >= 0) {
    state.kalmanHistoryH.copyWithin(0, 1);
    state.kalmanHistoryH[79] = cellHeightRaw[state.kalmanCellIdx];
  }
}

// ============================================================================
// 6. WEBSOCKET BRIDGE
// ============================================================================
let wsConn = null;

function sendWsJson(obj) {
  if (state.bridgeAuthenticated && wsConn && wsConn.readyState === WebSocket.OPEN) {
    if (wsConn.bufferedAmount > 16384) { wsConn.close(4001, 'Command backlog'); return; }
    wsConn.send(JSON.stringify(obj));
  }
}

const DIAG_TIMEOUT_MS = 500;
function fresh(at) { return performance.now() - at <= DIAG_TIMEOUT_MS; }
function resetInput() {
  for (const k of Object.keys(keysDown)) keysDown[k] = false;
  joyActive = false; joyX = joyY = 0;
  $$('.key-cap.pressed').forEach(el => el.classList.remove('pressed'));
}
function pushCommandToBridge(clearEstop = 0) {
  sendWsJson({
    type: 'cmd',
    logging_state: state.runState,
    surface_id: state.selectedSurfMenu < 5 ? state.selectedSurfMenu : 0,
    v_left: Number(state.cmdVLeft.toFixed(4)),
    v_right: Number(state.cmdVRight.toFixed(4)),
    mode_cmd: state.mode2Live ? 1 : 0,
    clear_estop: clearEstop,
    drive_mode: state.driveMode,
  });
}
setInterval(() => {
  if (state.hardwareSession && state.wsConnected && (!fresh(state.lastDiagAt) || !fresh(state.lastAuthAt))) {
    if (state.runState !== 0) setRunState(0);
    $('#connText').textContent = 'CONNECTED · ESP32 telemetry stale/unavailable';
  }
  pushCommandToBridge(0);
}, 100);

const overviewTiles = new Map();
function drawMissionOverview() {
  if (!$('#overviewModal').classList.contains('open')) return;
  const canvas = $('#overviewCanvas'), ctx = canvas.getContext('2d');
  ctx.fillStyle = '#101714'; ctx.fillRect(0, 0, canvas.width, canvas.height);
  const tiles = Array.from(overviewTiles.values());
  let minX = state.x - 2, maxX = state.x + 2, minY = state.y - 2, maxY = state.y + 2;
  for (const [x,y] of tiles) { minX=Math.min(minX,x); maxX=Math.max(maxX,x+1.6); minY=Math.min(minY,y); maxY=Math.max(maxY,y+1.6); }
  const scale=Math.min((canvas.width-40)/(maxX-minX),(canvas.height-40)/(maxY-minY));
  const xx=x=>20+(x-minX)*scale, yy=y=>canvas.height-20-(y-minY)*scale;
  ctx.fillStyle='#4db380';
  for (const [x,y] of tiles) ctx.fillRect(xx(x),yy(y+1.6),Math.max(1,1.6*scale-1),Math.max(1,1.6*scale-1));
  ctx.fillStyle='#f8cf76'; ctx.beginPath(); ctx.arc(xx(state.x),yy(state.y),5,0,Math.PI*2);ctx.fill();
  ctx.fillStyle='#d0d9d4';ctx.font='12px monospace';ctx.fillText('NORTH +Y ↑',12,16);
  text('#overviewStats', state.missionMapped.toLocaleString()+' stored cells · '+state.missionTiles.toLocaleString()+' stored tiles · '+tiles.length.toLocaleString()+' observed tiles');
}
function ingestLuckfoxVoxelDeltas(cells) {
  if (!Array.isArray(cells) || !cells.length) return;
  const touchedBatch = beginMapTouchBatch();
  for (const item of cells) {
    if (!Array.isArray(item) || item.length < 8) continue;
    const [gx, gy, h, cls, rough, variance, confidence, flags] = item;
    if (!Number.isInteger(gx) || !Number.isInteger(gy) || !Number.isFinite(h)) continue;
    const tx=Math.floor(gx/32),ty=Math.floor(gy/32),key=tx+','+ty;
    if (!overviewTiles.has(key)) {
      if (overviewTiles.size>=8192) overviewTiles.delete(overviewTiles.keys().next().value);
      overviewTiles.set(key,[(tx*32-200)*0.05,(ty*32-200)*0.05]);
    }
    if (importedPlyMesh) continue;
    const lx = gx - 100, ly = gy - 100;
    if (lx < 0 || lx >= GRID_DIM || ly < 0 || ly >= GRID_DIM) continue;
    const idx = ly * GRID_DIM + lx;
    if (!Number.isFinite(h) || !Number.isInteger(gx) || !Number.isInteger(gy)) continue;
    markCellMapped(idx);
    cellVisitedTof[idx] = flags === undefined ? 1 : ((flags & 1) ? 1 : 0);
    if (Number.isFinite(variance) && variance >= 0) cellVariance[idx] = variance;
    if (Number.isFinite(confidence)) cellConf[idx] = clamp(confidence / 100, 0, 1);
    if (flags !== undefined && (flags & 2) && !cellVisitedWheel[idx]) {
      cellVisitedWheel[idx] = 1; wheelCrossedCount++;
    }
    cellHeightRaw[idx] = h;
    if (Number.isFinite(rough) && rough >= 0) cellRoughness[idx] = rough;
    if (Number.isInteger(cls) && cls >= 0 && cls < 5) {
      if (cellClass[idx] !== cls) {
        if (cellClass[idx] < 5) classCellCounts[cellClass[idx]] = Math.max(0, classCellCounts[cellClass[idx]] - 1);
        classCellCounts[cls]++;
        cellClass[idx] = cls;
      }
      if (!cellVisitedWheel[idx]) { cellVisitedWheel[idx] = 1; wheelCrossedCount++; }
    }
    queueMapCell(touchedBatch, idx);
  }
  refreshSmoothedCells(touchedBatch);
}

function handleBridgeMessage(d) {
  if (!d || typeof d !== 'object') return;
  switch (d.type) {
    case 'bridge_auth':
      state.bridgeAuthenticated = d.authenticated === true;
      state.wsConnected = state.bridgeAuthenticated;
      if (state.bridgeAuthenticated) pushCommandToBridge(0);
      break;
    case 'motion_auth':
      if (d.authenticated === true && d.version === 2) {
        state.lastAuthAt = performance.now();
        state.reportedRunState = d.run_state;
        state.physicalLatched = d.physical_latched === true;
        state.armConfirmed = d.arm_confirmed === true && !state.physicalLatched;
        if (state.armConfirmed) state.armRequestedAt = -Infinity;
        if (state.runState === 1 && !state.armConfirmed) setRunState(0);
      }
      break;
    case 'esp32_imu_spectrum':
      if(Array.isArray(d.amplitude_g)&&d.amplitude_g.length===129&&d.amplitude_g.every(Number.isFinite)&&Number.isFinite(d.bin_hz)&&d.bin_hz>0){
        state.spectrum=d;state.lastSpectrumAt=performance.now();
      }
      break;
    case 'esp32_sensor_detail':
      if (Array.isArray(d.ina_signed_a) && d.ina_signed_a.length === 4 &&
          Array.isArray(d.ina_bus_v) && d.ina_bus_v.length === 4 && Array.isArray(d.age_ms) && d.age_ms.length === 4) {
        state.sensorDetail = d;
        state.lastSensorDetailAt = performance.now();
        recordSensorTrace('ina', d.ina_signed_a.map((v,i) => d.ina_online_mask & (1<<i) ? v : NaN));
        recordSensorTrace('voltage', d.ina_bus_v.map((v,i) => d.ina_online_mask & (1<<i) ? v : NaN));
      }
      break;
    case 'esp32_sys_diag': {
      state.lastDiagAt = performance.now();
      state.diagTimestamp = d.timestamp_us;
      state.accelAxes = [d.ax,d.ay,d.az]; state.gyroAxes = [d.gx,d.gy,d.gz];
      state.us100Temp = d.us100_temp; state.measuredPower = d.power_w;
      state.measuredTargets = [d.v_tgt_l,d.v_tgt_r];
      // Unsigned diagnostics never authorize motion.
      state.udpMissing = Number.isFinite(d.udp_missing_estimate) ? d.udp_missing_estimate : 0;
      state.udpReordered = Number.isFinite(d.udp_reordered) ? d.udp_reordered : 0;
      state.inaMask = d.ina_mask || 0;
      if (state.runState === 1 && !state.armConfirmed) setRunState(0);
      state.liveTelemetrySeen = true;
      $('#connText').textContent = 'LIVE · ESP32 ' + (['STOPPED', 'RUNNING', 'PAUSED'][d.run_state] || 'UNKNOWN');
      state.numWheels = d.num_wheels || 2;
      state.battVolts = d.batt_v;
      state.inaAmps = d.ina_amps || [0, 0, 0, 0];
      state.currentEma = d.cur_ema;
      state.pcntTotal = d.pcnt || [0, 0, 0, 0];
      state.vWheels = d.v_wheels || [0, 0, 0, 0];
      state.vLeft  = state.numWheels === 4 ? 0.5 * (state.vWheels[0] + state.vWheels[2]) : state.vWheels[0];
      state.vRight = state.numWheels === 4 ? 0.5 * (state.vWheels[1] + state.vWheels[3]) : state.vWheels[1];
      state.vLinear = 0.5 * (state.vLeft + state.vRight);
      state.pwmPct = (d.pwm || [0, 0, 0, 0]).map(Math.round);
      state.yawRateGz = d.gz || 0;
      state.imuTempC = d.imu_temp;
      state.accelRms = d.rms_g;
      state.magX = d.mx; state.magY = d.my; state.magZ = d.mz;
      state.slipCue1Yaw = d.cue_yaw; state.slipCue2Cur = d.cue_cur; state.slipCue3Vib = d.cue_vib; state.slipScore = d.slip;
      state.us100Mm = d.us100_mm;
      state.imuOvf = d.imu_ovf; state.i2cErr = d.i2c_err;
      state.uartRttUs = d.rtt_us;
      state.freeSramKb = Math.round((d.sram_b || 0) / 1024);
      state.freePsramMb = (d.psram_b || 0) / (1024 * 1024);
      pushHistories(d.ax, d.ay, d.az, state.vLinear, d.cur_ema, Math.abs(state.yawRateGz), 0.5 * (d.v_tgt_l + d.v_tgt_r));
      recordSensorTrace('gyro', state.gyroAxes);
      recordSensorTrace('mag', [state.magX,state.magY,state.magZ]);
      recordSensorTrace('sonar', [state.us100Mm > 0 ? state.us100Mm : NaN]);
      recordSensorTrace('encoder', state.vWheels.map((v,i)=> i<state.numWheels ? v : NaN));
      break;
    }
    case 'esp32_pose':
      state.lastPoseAt = performance.now();
      state.liveTelemetrySeen = true;
      Object.assign(state, { x: d.x, y: d.y, z: d.z, yaw: d.yaw, pitch: d.pitch, roll: d.roll, vLinear: d.speed, slipScore: d.slip });
      updateRover3DAndCamera();
      if (Math.abs(d.speed) > 0.01) pushTrailPoint(d.x, d.y, d.z);
      break;
    case 'esp32_tof':
      if (!Array.isArray(d.dist_mm) || d.dist_mm.length !== 64 || !Array.isArray(d.status) || d.status.length !== 64) break;
      state.lastTofAt = performance.now();
      state.tofDistsMm.set(d.dist_mm);
      state.tofStatus.set(d.status);
      if (d.us100_mm !== undefined) state.us100Mm = d.us100_mm;
      break;
    case 'neuma_dual_telemetry':
      if (typeof d.mission_id === 'string' && d.mission_id !== state.missionId) {
        if (state.missionId !== null) {
          clearVoxelMap();
          overviewTiles.clear();
          toast('New Luckfox mission — previous mission remains on disk');
        }
        state.missionId = d.mission_id;
      }
      state.liveTelemetrySeen = true;
      if (d.npu_fresh === true) state.lastNpuAt = performance.now();
      else state.lastNpuAt = -Infinity;
      if (d.pose_fresh === true) state.lastPoseAt = performance.now();
      state.npuClass = d.npu_class; state.npuConf = d.npu_conf; state.npuInferMs = d.npu_ms;
      if (Array.isArray(d.probs)) state.npuProbs = d.probs;
      state.lfCpu = d.lf_cpu; state.lfTemp = d.lf_temp; state.lfRamMb = d.lf_ram_mb;
      state.cobsRxFrames = d.rx_win + d.rx_pose + d.rx_tof;
      state.cobsDrops = d.crc_drops;
      state.missionMapped = Number.isFinite(d.mapped_cells) ? d.mapped_cells : 0;
      state.missionTiles = Number.isFinite(d.map_tiles) ? d.map_tiles : 0;
      state.windowQueueDrops = d.window_queue_drops || 0;
      state.uartMissing = d.uart_missing_estimate || 0;
      state.uartReordered = d.uart_reordered || 0;
      state.udpSendDrops = d.udp_send_drops || 0;
      state.zDriftOffset = d.z_drift;
      if (d.pose_fresh === true) Object.assign(state, { x: d.x, y: d.y, z: d.z, yaw: d.yaw, pitch: d.pitch, roll: d.roll });
      updateRover3DAndCamera();
      if (d.pose_fresh === true) pushTrailPoint(d.x, d.y, d.z);
      ingestLuckfoxVoxelDeltas(d.cells);
      if (Number.isFinite(d.dirty_drops) && d.dirty_drops > (state.lastDirtyDrops || 0)) {
        toast('Live map updates dropped — exported map may contain additional cells');
        state.lastDirtyDrops = d.dirty_drops;
      }
      break;
    case 'rec_status':
      state.isRecording = !!d.recording;
      state.recSamples = d.raw_samples || 0;
      state.recSteerPct = d.steer_pct || 0;
      state.recElapsedS = d.elapsed_s || 0;
      updateRecUi();
      break;
    case 'rec_error':
      state.isRecording = false; updateRecUi(); toast(d.message || 'Recording failed'); break;
    case 'rec_saved':
      state.isRecording = false;
      updateRecUi();
      toast(`Saved .NPZ: ${d.filename} (${d.raw_samples} smp, ${d.steer_pct}% steering)`);
      break;
  }
}

$('#openConnModalBtn').addEventListener('click', () => $('#conn-modal').classList.add('open'));
$('#closeConnModalBtn').addEventListener('click', () => $('#conn-modal').classList.remove('open'));
$('#conn-modal').addEventListener('click', (e) => { if (e.target === e.currentTarget) $('#conn-modal').classList.remove('open'); });

$('#disconnectBridgeBtn').addEventListener('click', () => {
  if (wsConn) wsConn.close();
  $('#conn-modal').classList.remove('open');
  toast('Disconnected — live map retained, simulation stopped');
});

$('#connectBridgeBtn').addEventListener('click', () => {
  if (!state.hardwareSession && (mappedVoxelCount || importedPlyMesh)) { toast('Clear or export the demo/imported map before connecting to hardware.'); return; }
  const url = $('#inpWsUrl').value.trim();
  try { const parsed = new URL(url); if (!['ws:', 'wss:'].includes(parsed.protocol)) throw Error(); }
  catch (_) { toast('Enter a valid ws:// or wss:// bridge URL'); return; }
  $('#conn-modal').classList.remove('open');
  try {
    if (wsConn) { setRunState(0); wsConn.close(); }
    const conn = new WebSocket(url);
    wsConn = conn;
    conn.onopen = () => {
      if (wsConn !== conn) return;
      setRunState(0);
      state.wsConnected = false;
      state.bridgeAuthenticated = false;
      state.physicalLatched = true;
      state.lastAuthAt = -Infinity;
      conn.send(JSON.stringify({type: "authenticate", token: $('#inpWsToken').value}));
      $('#inpWsToken').value = "";
      state.hardwareSession = true;
      state.lastDiagAt = state.lastPoseAt = state.lastTofAt = state.lastNpuAt = -Infinity;
      state.lastSensorDetailAt = -Infinity; state.sensorDetail = null;
      clearSensorTraces(); state.spectrum=null;state.lastSpectrumAt=-Infinity;
      state.armConfirmed = false; resetInput();
      for (const arr of [state.histAx,state.histAy,state.histAz,state.histSpeed,state.histCurrent,state.histSteer,state.histPidTarget,state.histPidActual]) arr.fill(0);
      setDriveMode('manual');
      $('#connDot').classList.add('live');
      $('#connText').textContent = 'CONNECTED · awaiting hardware telemetry';
      toast('Bridge connected — drive set to MANUAL');
      pushCommandToBridge(0);
    };
    conn.onclose = () => {
      if (wsConn !== conn) return;
      setRunState(0);
      state.wsConnected = false;
      state.bridgeAuthenticated = false;
      state.lastAuthAt = -Infinity;
      state.lastSensorDetailAt = -Infinity; state.sensorDetail = null;
      state.liveTelemetrySeen = false;
      state.isRecording = false;
      $('#connDot').classList.remove('live', 'rec');
      $('#connText').textContent = 'DISCONNECTED · map retained';
      state.armConfirmed = false; resetInput();
      updateRecUi();
    };
    conn.onerror = () => toast('Bridge unreachable — start telemetry_websocket_bridge.py');
    conn.onmessage = (ev) => {
      if (wsConn !== conn) return;
      try { handleBridgeMessage(JSON.parse(ev.data)); } catch (err) { console.warn('bridge message error', err); }
    };
  } catch (_) {
    toast('Bridge offline — no live telemetry');
  }
});

// ============================================================================
// 7. UI HANDLERS
// ============================================================================
function switchWorkspace(targetId) {
  $$('.nav-tab').forEach((b) => {
    const on = b.dataset.ws === targetId;
    b.classList.toggle('active', on);
    b.setAttribute('aria-selected', String(on));
  });
  $$('.workspace').forEach((w) => w.classList.toggle('active', w.id === targetId));
  $('#mapPanelToggles').hidden = targetId !== 'view-map';
  if (targetId === 'view-map') requestAnimationFrame(() => {
    resizeViewport();
    invalidateRender();
    requestTerrainRebuild(true);
  });
}
$$('.nav-tab').forEach((btn) => btn.addEventListener('click', () => switchWorkspace(btn.dataset.ws)));
$('#openModelFileBtn').addEventListener('click', () => $('#modelInput').click());
$('#openPlyFileBtn').addEventListener('click', () => $('#plyInput').click());

const mapLayoutEl = $('#mapLayout');
function togglePanel(cls, btnSel) {
  const hidden = mapLayoutEl.classList.toggle(cls);
  $(btnSel).classList.toggle('active', !hidden);
  $(btnSel).setAttribute('aria-pressed', String(!hidden));
  requestAnimationFrame(resizeViewport);
}
$('#toggleLeftBtn').addEventListener('click',  () => togglePanel('hide-left',  '#toggleLeftBtn'));
$('#toggleRightBtn').addEventListener('click', () => togglePanel('hide-right', '#toggleRightBtn'));
$('#toggleDockBtn').addEventListener('click',  () => togglePanel('hide-dock',  '#toggleDockBtn'));

$$('#renderModeSeg button').forEach((btn) => {
  btn.addEventListener('click', () => {
    $$('#renderModeSeg button').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
    renderColorMode = btn.dataset.rmode;
    cubeMat.wireframe = renderColorMode === 'wire';
    terrainMaterial.wireframe = renderColorMode === 'wire';
    refreshAllVoxelColors();
    invalidateRender();
  });
});

$('#followCamBtn').addEventListener('click', (e) => {
  state.followCam = !state.followCam;
  e.currentTarget.classList.toggle('active', state.followCam);
});
$('#camTopBtn').addEventListener('click', () => {
  state.followCam = false;
  $('#followCamBtn').classList.remove('active');
  controls.target.set(state.x, state.y, state.z);
  camera.position.set(state.x, state.y - 0.01, state.z + 1.2);
  invalidateRender();
});
$('#camIsoBtn').addEventListener('click', () => {
  controls.target.set(state.x, state.y, state.z + 0.06);
  camera.position.set(state.x - 0.42, state.y - 0.54, state.z + 0.40);
  invalidateRender();
});
$('#clearMapBtn').addEventListener('click', () => {
  if ((mappedVoxelCount || importedPlyMesh) && !window.confirm('Clear the displayed map and trail? Export first to keep a copy.')) return;
  clearVoxelMap();
});
$('#missionDiagnostics').addEventListener('click', () => switchWorkspace('view-npu'));
$('#missionOverview').addEventListener('click', () => { $('#overviewModal').classList.add('open'); drawMissionOverview(); });
$('#closeOverview').addEventListener('click', () => $('#overviewModal').classList.remove('open'));
$('#overviewModal').addEventListener('click', e => { if(e.target===e.currentTarget) e.currentTarget.classList.remove('open'); });
$('#surfaceViewBtn').addEventListener('click', () => setMapGeometryMode('surface'));
$('#voxelViewBtn').addEventListener('click', () => setMapGeometryMode('voxels'));

const autoSmoothToggle = $('#autoSmoothToggle');
const mapSmoothStrength = $('#mapSmoothStrength');
const mapSmoothValue = $('#mapSmoothValue');
const mapSmoothStatus = $('#mapSmoothStatus');
function syncMapSmoothingControls() {
  autoSmoothToggle.checked = mapSmoothing.enabled;
  mapSmoothStrength.value = String(mapSmoothing.strength);
  mapSmoothStrength.disabled = !mapSmoothing.enabled;
  mapSmoothValue.textContent = `${Math.round(mapSmoothing.strength * 100)}%`;
  mapSmoothStatus.textContent = mapSmoothing.enabled ? 'ON · BILATERAL MESH' : 'OFF · UNSMOOTHED';
  mapSmoothStatus.classList.toggle('is-muted', !mapSmoothing.enabled);
}
autoSmoothToggle.addEventListener('change', () => {
  mapSmoothing.enabled = autoSmoothToggle.checked;
  syncMapSmoothingControls();
  rebuildSmoothedMap();
  toast(mapSmoothing.enabled ? 'Live map smoothing enabled' : 'Live map smoothing disabled');
});
let smoothingRebuildTimer = 0;
mapSmoothStrength.addEventListener('input', () => {
  mapSmoothing.strength = Number(mapSmoothStrength.value);
  syncMapSmoothingControls();
  clearTimeout(smoothingRebuildTimer);
  smoothingRebuildTimer = setTimeout(rebuildSmoothedMap, 180);
});
syncMapSmoothingControls();

function setOperatingMode(isMode2) {
  state.mode2Live = isMode2;
  $('#btnMode1').classList.toggle('active', !isMode2);
  $('#btnMode2').classList.toggle('active', isMode2);
  $('#m-mode-tag').textContent = isMode2 ? 'MODE 2' : 'MODE 1';
  pushCommandToBridge(0);
  toast(isMode2 ? 'Mode 2: live NPU + 5 cm mapping' : 'Mode 1: raw 2 kHz logging');
}
$('#btnMode1').addEventListener('click', () => setOperatingMode(false));
$('#btnMode2').addEventListener('click', () => setOperatingMode(true));

function setRunState(rs) {
  if (rs === 1 && state.hardwareSession && (!state.wsConnected || !fresh(state.lastDiagAt) || !fresh(state.lastAuthAt) || !state.armConfirmed)) {
    toast('Run blocked — fresh telemetry and confirmed arm required'); return;
  }
  if (rs === 0) { state.armConfirmed = false; state.armRequestedAt = -Infinity; resetInput(); }
  state.runState = rs;
  if (rs === 0) state.runElapsedSec = 0;
  $('#btnStateRun').className   = 'ctrl-btn' + (rs === 1 ? ' active' : '');
  $('#btnStatePause').className = 'ctrl-btn' + (rs === 2 ? ' pause-on' : '');
  $('#btnStateStop').className  = 'ctrl-btn' + (rs === 0 ? ' stop-on' : '');
  if (rs !== 1) { state.cmdVLeft = 0; state.cmdVRight = 0; }
  pushCommandToBridge(0);
}
$('#btnStateRun').addEventListener('click',   () => setRunState(1));
$('#btnStatePause').addEventListener('click', () => setRunState(2));
$('#btnStateStop').addEventListener('click',  () => setRunState(0));

function requestSoftwareStop() {
  setRunState(0);
  setDriveMode('manual');
  if (state.isRecording) sendWsJson({ type: 'rec_pause' });
  pushCommandToBridge(0);
  toast('STOP requested — verify actual rover state');
}
$('#btnEstop').addEventListener('click', requestSoftwareStop);
$('#globalStopBtn').addEventListener('click', requestSoftwareStop);
$('#btnClearEstop').addEventListener('click', () => {
  if (!state.wsConnected || !fresh(state.lastDiagAt) || !fresh(state.lastAuthAt) || state.physicalLatched) { toast('Authenticated link and physical reset required before requesting arm'); return; }
  resetInput();
  setRunState(2);
  state.armRequestedAt = performance.now();
  pushCommandToBridge(0xA1);
  toast('Arm requested at zero speed. Physical E-stop must be reset first.');
});

function setDriveMode(mode) {
  if (mode === 'sim' && state.hardwareSession) {
    toast('Sim auto is disabled on real hardware');
    return;
  }
  state.driveMode = mode;
  $('#btnDriveManual').className = 'ctrl-btn' + (mode === 'manual' ? ' active' : '');
  $('#btnDriveCruise').className = 'ctrl-btn' + (mode === 'cruise' ? ' active' : '');
  $('#btnDriveSim').className    = 'ctrl-btn' + (mode === 'sim'    ? ' active' : '');
  if (mode === 'cruise' && !state.wsConnected && state.runState !== 1) setRunState(1);
}
$('#btnDriveManual').addEventListener('click', () => setDriveMode('manual'));
$('#btnDriveCruise').addEventListener('click', () => setDriveMode('cruise'));
$('#btnDriveSim').addEventListener('click',    () => setDriveMode('sim'));

function updateRecUi() {
  const btn = $('#btnRecToggle'), bdg = $('#recStatusBadge');
  if (state.isRecording) {
    btn.className = 'ctrl-btn rec-live';
    btn.textContent = 'SAVE .NPZ';
    $('#connDot').classList.add('rec');
    bdg.textContent = `REC ${state.recElapsedS.toFixed(0)}s · ${(state.recSamples / 1000).toFixed(1)}k · steer ${state.recSteerPct}%`;
  } else {
    btn.className = 'ctrl-btn rec-btn';
    btn.textContent = 'REC .NPZ';
    $('#connDot').classList.remove('rec');
    bdg.textContent = `IDLE · ${(state.recSamples / 1000).toFixed(1)}k smp`;
  }
}

$('#btnRecToggle').addEventListener('click', () => {
  if (!state.wsConnected) { toast('Connect the bridge first to record .NPZ runs'); return; }
  if (!state.isRecording) {
    if (state.mode2Live) setOperatingMode(false);
    const surfIdx = state.selectedSurfMenu < 5 ? state.selectedSurfMenu : 0;
    const surfKey = CLASSES[surfIdx].key;
    const loc = $('#selLoc').value;
    sendWsJson({ type: 'rec_start', surface: surfKey, surface_id: surfIdx, location: loc, target_speed: state.targetSpeed, duration_s: parseInt($('#selDur').value, 10) });
    toast(`Requesting recording ${surfKey} @ ${loc} (${state.targetSpeed.toFixed(2)} m/s)`);
  } else {
    sendWsJson({ type: 'rec_stop_save' });
    setRunState(0);
    toast('Saving .NPZ…');
  }
});

$$('#surfChipGrid .surf-chip').forEach((chip) => {
  chip.addEventListener('click', () => {
    $$('#surfChipGrid .surf-chip').forEach((c) => c.classList.remove('active'));
    chip.classList.add('active');
    state.selectedSurfMenu = parseInt(chip.dataset.surf, 10);
    pushCommandToBridge(0);
  });
});

function setTargetSpeed(spd) {
  state.targetSpeed = clamp(spd, 0.15, 0.80);
  $('#speedSetpointSlider').value = state.targetSpeed.toFixed(2);
  $('#speedSetpointVal').textContent = `${state.targetSpeed.toFixed(2)} m/s`;
  $$('.preset-btn').forEach((b) => b.classList.toggle('active', Math.abs(parseFloat(b.dataset.spd) - state.targetSpeed) < 0.01));
}
$('#speedSetpointSlider').addEventListener('input', (e) => setTargetSpeed(parseFloat(e.target.value)));
$$('.preset-btn').forEach((b) => b.addEventListener('click', () => setTargetSpeed(parseFloat(b.dataset.spd))));

// Keyboard
window.addEventListener('keydown', (e) => {
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT') return;
  const k = e.key.toLowerCase();
  if (k === '1') return switchWorkspace('view-map');
  if (k === '2') return switchWorkspace('view-sensors');
  if (k === '3') return switchWorkspace('view-npu');
  if (k === '4') return switchWorkspace('view-eval');
  if (k === 'l') return togglePanel('hide-left',  '#toggleLeftBtn');
  if (k === 'r') return togglePanel('hide-right', '#toggleRightBtn');
  if (k === 'b') return togglePanel('hide-dock',  '#toggleDockBtn');
  if (k === ' ') {
    e.preventDefault();
    if (e.repeat) return;
    setRunState(state.runState === 1 ? 2 : 1);
    $('.key-cap[data-key="space"]').classList.add('pressed');
    return;
  }
  if (k === 'c') return setDriveMode(state.driveMode === 'cruise' ? 'manual' : 'cruise');
  if (k in keysDown) {
    if (state.driveMode === 'sim') setDriveMode('manual');
    keysDown[k] = true;
    $(`.key-cap[data-key="${k}"]`)?.classList.add('pressed');
  }
});
window.addEventListener('keyup', (e) => {
  const k = e.key.toLowerCase();
  if (k === ' ') $('.key-cap[data-key="space"]').classList.remove('pressed');
  if (k in keysDown) {
    keysDown[k] = false;
    $(`.key-cap[data-key="${k}"]`)?.classList.remove('pressed');
  }
});

$$('.key-cap').forEach((cap) => {
  const k = cap.dataset.key;
  if (k === 'space') {
    cap.addEventListener('click', () => setRunState(state.runState === 1 ? 2 : 1));
    return;
  }
  cap.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    if (state.driveMode === 'sim') setDriveMode('manual');
    keysDown[k] = true;
    cap.classList.add('pressed');
  });
  const rel = () => { keysDown[k] = false; cap.classList.remove('pressed'); };
  cap.addEventListener('pointerup', rel);
  cap.addEventListener('pointerleave', rel);
  cap.addEventListener('pointercancel', rel);
});

// Joystick
const joyPad = $('#joy-pad'), joyStick = $('#joy-stick');
function handleJoyMove(cxClient, cyClient) {
  const rect = joyPad.getBoundingClientRect();
  const maxR = rect.width / 2 - 12;
  let dx = cxClient - (rect.left + rect.width / 2);
  let dy = cyClient - (rect.top + rect.height / 2);
  const dist = Math.hypot(dx, dy);
  if (dist > maxR) { dx = (dx / dist) * maxR; dy = (dy / dist) * maxR; }
  joyStick.style.transform = `translate(calc(-50% + ${dx}px), calc(-50% + ${dy}px))`;
  joyX = dx / maxR;
  joyY = -dy / maxR;
}
joyPad.addEventListener('pointerdown', (e) => {
  if (state.driveMode === 'sim') setDriveMode('manual');
  joyActive = true;
  joyPad.setPointerCapture(e.pointerId);
  handleJoyMove(e.clientX, e.clientY);
});
joyPad.addEventListener('pointermove', (e) => { if (joyActive) handleJoyMove(e.clientX, e.clientY); });
const resetJoy = () => { joyActive = false; joyX = 0; joyY = 0; joyStick.style.transform = 'translate(-50%, -50%)'; };
joyPad.addEventListener('pointerup', resetJoy);
joyPad.addEventListener('pointercancel', resetJoy);

// PLY parsing and normal generation run off the UI thread, so large scans do
// not freeze camera interaction or live hardware telemetry.
let plyImportWorker = null;
let plyImportRequestId = 0;
const pendingPlyImports = new Map();
if (typeof Worker !== 'undefined') {
  try {
    plyImportWorker = new Worker(new URL('./ply-import-worker.js', import.meta.url), { type: 'module' });
    plyImportWorker.onmessage = (event) => {
      const data = event.data || {};
      pendingPlyImports.delete(data.id);
      if (data.type === 'error') {
        console.error('PLY import worker:', data.message);
        toast(`Failed to load .PLY: ${data.message}`);
        return;
      }
      if (data.type !== 'parsed') return;
      try {
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute('position', new THREE.BufferAttribute(data.positions, 3));
        if (data.normals) geometry.setAttribute('normal', new THREE.BufferAttribute(data.normals, 3));
        if (data.colors) geometry.setAttribute('color', new THREE.BufferAttribute(data.colors, data.colorItemSize, data.colorNormalized));
        if (data.indices) geometry.setIndex(new THREE.BufferAttribute(data.indices, 1));
        geometry.boundingSphere = new THREE.Sphere(
          new THREE.Vector3(...data.bounds.center), data.bounds.radius || 1
        );

        if (importedPlyMesh) {
          scene.remove(importedPlyMesh);
          importedPlyMesh.geometry?.dispose();
          const oldMaterials = Array.isArray(importedPlyMesh.material) ? importedPlyMesh.material : [importedPlyMesh.material];
          oldMaterials.filter(Boolean).forEach((material) => material.dispose());
        }
        const hasFaces = Boolean(data.indices && data.faceCount > 0);
        const hasColor = Boolean(data.colors);
        importedPlyMesh = hasFaces
          ? new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({ vertexColors: hasColor, roughness: 0.7, side: THREE.DoubleSide }))
          : new THREE.Points(geometry, new THREE.PointsMaterial({ size: 0.04, vertexColors: hasColor }));
        voxelMesh.visible = false;
        terrainSurfaceMesh.visible = false;
        scene.add(importedPlyMesh);
        controls.target.copy(geometry.boundingSphere.center);
        state.followCam = false;
        $('#followCamBtn').classList.remove('active');
        const radius=Math.max(1,geometry.boundingSphere.radius);
        camera.far=Math.max(140,radius*8); camera.updateProjectionMatrix();
        camera.position.copy(controls.target).add(new THREE.Vector3(1,-1,1).normalize().multiplyScalar(radius*3));
        controls.update();
        invalidateRender();
        const source = data.fileName || 'map.ply';
        toast(`Loaded ${source} (${data.vertexCount.toLocaleString()} vertices · ${data.faceCount.toLocaleString()} faces)`);
      } catch (error) {
        console.error('PLY geometry assembly failed:', error);
        toast(`Could not display PLY: ${error.message}`);
      }
    };
    plyImportWorker.onerror = (event) => {
      pendingPlyImports.clear();
      console.error('PLY import worker failed:', event.message || event);
      toast('PLY import worker failed; check that ply-import-worker.js is beside the app files');
    };
  } catch (error) {
    console.warn('PLY import worker could not be created:', error);
  }
}

$('#plyInput').addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  if (!plyImportWorker) {
    toast('Background PLY loading is unavailable in this browser');
    e.target.value = '';
    return;
  }
  const id = ++plyImportRequestId;
  try {
    toast(`Reading ${file.name}…`);
    const buffer = await file.arrayBuffer();
    pendingPlyImports.set(id, file.name);
    plyImportWorker.postMessage({ id, fileName: file.name, buffer }, [buffer]);
  } catch (error) {
    pendingPlyImports.delete(id);
    toast(`Failed to read PLY: ${error.message}`);
  } finally {
    e.target.value = '';
  }
});

function download(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 15000);
}

let plyExportWorker = null;
let plyExportPending = false;
if (typeof Worker !== 'undefined') {
  try {
    plyExportWorker = new Worker(new URL('./ply-export-worker.js', import.meta.url), { type: 'module' });
    plyExportWorker.onmessage = (event) => {
      const data = event.data || {};
      plyExportPending = false;
      if (data.type === 'error') {
        console.error('PLY export worker:', data.message);
        toast(`PLY export failed: ${data.message}`);
        return;
      }
      if (data.type !== 'exported') return;
      download(
        new Blob([data.header, data.binary], { type: 'application/octet-stream' }),
        `neuma_smooth_surface_${data.mappedCells}_cells.ply`
      );
      toast(`Exported surface · ${data.vertexCount.toLocaleString()} vertices · ${data.faceCount.toLocaleString()} triangles`);
    };
    plyExportWorker.onerror = (event) => {
      plyExportPending = false;
      console.error('PLY export worker failed:', event.message || event);
      toast('PLY export worker failed; reload the page and retry');
    };
  } catch (error) {
    console.warn('PLY export worker could not be created:', error);
  }
}

function exportMappedPly() {
  if (!mappedVoxelCount) { toast('Map some cells before exporting'); return; }
  if (plyExportPending) { toast('A PLY export is already being prepared'); return; }
  const geometry = terrainSurfaceMesh.geometry;
  const positions = geometry.getAttribute('position');
  const normals = geometry.getAttribute('normal');
  const colors = geometry.getAttribute('color');
  const index = geometry.getIndex();
  const vertexCount = positions ? positions.count : 0;
  const faceCount = index ? Math.floor(index.count / 3) : 0;
  if (!vertexCount || !faceCount || !normals || !colors) {
    toast(terrainWorkerBusy || terrainSurfaceDirty
      ? 'Terrain surface is rebuilding; export again in a moment'
      : 'Not enough neighbouring map cells to build a surface yet');
    return;
  }

  if (!plyExportWorker) {
    toast('This browser does not support background PLY export');
    return;
  }

  const requestId = Math.floor(performance.now());
  const p = positions.array.slice();
  const n = normals.array.slice();
  const c = colors.array.slice();
  const ix = index.array.slice();
  plyExportPending = true;
  toast('Preparing binary PLY in background…');
  try {
    plyExportWorker.postMessage({
      type: 'export',
      id: requestId,
      positions: p,
      normals: n,
      colors: c,
      indices: ix,
      mappedCells: mappedVoxelCount,
    }, [p.buffer, n.buffer, c.buffer, ix.buffer]);
  } catch (error) {
    plyExportPending = false;
    console.error('Could not dispatch PLY export:', error);
    toast('Could not start background PLY export');
  }
}
$('#exportPlyBtn').addEventListener('click', exportMappedPly);
$('#expPlyBtn2').addEventListener('click', exportMappedPly);

$('#expCsvBtn').addEventListener('click', () => {
  const rows = ['grid_x,grid_y,world_x_m,world_y_m,filtered_height_m,raw_height_m,variance_m2,roughness_g,class_id,confidence'];
  for (let n = 0; n < mappedCellIndices.length; n++) {
    const i = mappedCellIndices[n];
    const gx = i % GRID_DIM, gy = Math.floor(i / GRID_DIM);
    rows.push([gx, gy, ((gx - ORIGIN_IDX + 0.5) * CELL_SIZE).toFixed(4), ((gy - ORIGIN_IDX + 0.5) * CELL_SIZE).toFixed(4), cellHeight[i].toFixed(4), cellHeightRaw[i].toFixed(4), cellVariance[i].toFixed(5), cellRoughness[i].toFixed(4), cellClass[i], cellConf[i].toFixed(3)].join(','));
  }
  if (rows.length === 1) { toast('Map some cells before exporting'); return; }
  download(new Blob([rows.join('\n')], { type: 'text/csv' }), 'neuma_5cm_grid.csv');
});

$('#injectEmiBtn').addEventListener('click', () => {
  state.cobsDrops++;
  const el = $('#cobsRecoveryStatus');
  el.textContent = 'CRC-16 mismatch → resynced on next 0x00';
  setTimeout(() => { el.textContent = '0x00 delimiter sync: LOCKED'; }, 1800);
});

let loopClosureApplied = false;
$('#applyLoopClosureBtn').addEventListener('click', (e) => {
  loopClosureApplied = !loopClosureApplied;
  e.currentTarget.classList.toggle('active', loopClosureApplied);
  toast('Loop closure requires a measured endpoint; no map correction applied');
});

// ============================================================================
// 7b. REAL ROVER MODEL (.glb / .gltf / .obj / .stl) — falls back to the box rover
// ============================================================================
const ROVER_MODEL = {
  url: './rover.glb',        // drop your export next to index.html with this name
  lengthM: 0.15,             // real overall length (kit is ~150 mm); a loaded model is scaled to this
  upAxisX: 90,               // degrees about X: 90 turns a Y-up export into Z-up, 0 if already Z-up
  yawDeg: 0,                 // extra yaw so the nose points along +X (use [ and ] to fix live)
};
let roverRaw = null;         // loaded object, kept so it can be re-fitted
let roverHolder = null;      // currently mounted, fitted copy

// START_FIT
function fitIntoRoverFrame(raw, cfg) {
  // raw -> (up-axis fix) -> holder (yaw + scale) ; then centred on x/y with wheels on z = 0
  raw.rotation.set(THREE.MathUtils.degToRad(cfg.upAxisX), 0, 0);
  const holder = new THREE.Group();
  holder.add(raw);
  holder.rotation.z = THREE.MathUtils.degToRad(cfg.yawDeg);
  holder.updateMatrixWorld(true);
  let box = new THREE.Box3().setFromObject(holder);
  const size = box.getSize(new THREE.Vector3());
  const longest = Math.max(size.x, size.y);
  if (!(longest > 0)) throw new Error('model has no visible geometry');
  holder.scale.setScalar(cfg.lengthM / longest);
  holder.updateMatrixWorld(true);
  box = new THREE.Box3().setFromObject(holder);
  const c = box.getCenter(new THREE.Vector3());
  holder.position.set(-c.x, -c.y, -box.min.z);
  return holder;
}
// END_FIT

function disposeImportedModel(root) {
  if (!root) return;
  const geometries = new Set();
  const materials = new Set();
  const textures = new Set();
  root.traverse((object) => {
    if (!object.isMesh) return;
    if (object.geometry) geometries.add(object.geometry);
    const list = Array.isArray(object.material) ? object.material : [object.material];
    for (const material of list) {
      if (!material) continue;
      materials.add(material);
      for (const value of Object.values(material)) {
        if (value?.isTexture) textures.add(value);
      }
    }
  });
  geometries.forEach((geometry) => geometry.dispose());
  materials.forEach((material) => material.dispose());
  textures.forEach((texture) => texture.dispose());
}

function mountRoverModel(raw, label) {
  if (roverHolder) {
    roverGroup.remove(roverHolder);
    // Keyboard re-fitting reuses the same source model; only dispose a model
    // when a genuinely different file replaces it.
    if (roverRaw && roverRaw !== raw) disposeImportedModel(roverRaw);
  }
  roverRaw = raw;
  roverHolder = fitIntoRoverFrame(raw, ROVER_MODEL);
  roverGroup.add(roverHolder);
  proceduralRover.forEach((o) => { o.visible = false; });
  invalidateRender();
  if (label) toast(`Rover model: ${label}`);
}

function loadRoverFromUrl(url, nameHint) {
  const ext = (nameHint || url).split('?')[0].split('.').pop().toLowerCase();
  const fallbackMat = () => new THREE.MeshStandardMaterial({ color: 0xdcdcdc, roughness: 0.5, metalness: 0.15 });
  const done = (obj, label) => {
    obj.traverse((o) => { if (o.isMesh && !o.material) o.material = fallbackMat(); });
    mountRoverModel(obj, label);
    if (String(url).startsWith('blob:')) URL.revokeObjectURL(url);
  };
  const fail = (e) => {
    if (String(url).startsWith('blob:')) URL.revokeObjectURL(url);
    toast(`Model failed: ${e?.message || e}`);
  };

  if (ext === 'glb' || ext === 'gltf') {
    new GLTFLoader().load(url, (g) => done(g.scene, nameHint || url), undefined, fail);
  } else if (ext === 'obj') {
    new OBJLoader().load(url, (o) => {
      o.traverse((m) => { if (m.isMesh && (!m.material || m.material.type === 'MeshPhongMaterial')) m.material = fallbackMat(); });
      done(o, nameHint || url);
    }, undefined, fail);
  } else if (ext === 'stl') {
    new STLLoader().load(url, (geo) => {
      geo.computeVertexNormals();
      done(new THREE.Mesh(geo, fallbackMat()), nameHint || url);
    }, undefined, fail);
  } else {
    fail(new Error(`unsupported file type .${ext}`));
  }
}

// Auto-load ./rover.glb if it exists; stay on the box rover otherwise.
fetch(ROVER_MODEL.url, { method: 'HEAD' })
  .then((r) => { if (r.ok) loadRoverFromUrl(ROVER_MODEL.url, 'rover.glb'); })
  .catch(() => {});

$('#modelInput')?.addEventListener('change', (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  loadRoverFromUrl(URL.createObjectURL(file), file.name);
  e.target.value = '';
});

// Live orientation fixes: [ ] rotate yaw 90 deg, U cycles the up-axis (90 / -90 / 0)
window.addEventListener('keydown', (e) => {
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT' || !roverRaw) return;
  if (e.key === '[' || e.key === ']') {
    ROVER_MODEL.yawDeg = (ROVER_MODEL.yawDeg + (e.key === ']' ? 90 : -90) + 360) % 360;
  } else if (e.key.toLowerCase() === 'u') {
    ROVER_MODEL.upAxisX = ROVER_MODEL.upAxisX === 90 ? -90 : ROVER_MODEL.upAxisX === -90 ? 0 : 90;
  } else return;
  mountRoverModel(roverRaw);
  toast(`Model yaw ${ROVER_MODEL.yawDeg}° · up-axis ${ROVER_MODEL.upAxisX}°`);
});

// ============================================================================
// 8. CHARTS (colour allowed here; drawn on green surfaces)
// ============================================================================
const CH = {
  grid: 'rgba(255,255,255,0.07)',
  text: 'rgba(255,255,255,0.78)',
  dim:  'rgba(255,255,255,0.14)',
  a: '#82e9ae', b: '#91b9e9', c: '#e4bf83', d: '#f17c80',
};

function prepCanvas(canvas) {
  const rect = canvas.getBoundingClientRect();
  const dpr = Math.min(window.devicePixelRatio, 2);
  const w = Math.max(10, Math.floor(rect.width * dpr));
  const h = Math.max(10, Math.floor(rect.height * dpr));
  if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, rect.width, rect.height);
  ctx.font = '10.5px "IBM Plex Mono", monospace';
  return { ctx, w: rect.width, h: rect.height };
}

function drawGridLines(ctx, w, h, rows = 4, cols = 6) {
  ctx.strokeStyle = CH.grid; ctx.lineWidth = 1; ctx.beginPath();
  for (let r = 1; r < rows; r++) { const y = (r / rows) * h; ctx.moveTo(0, y); ctx.lineTo(w, y); }
  for (let c = 1; c < cols; c++) { const x = (c / cols) * w; ctx.moveTo(x, 0); ctx.lineTo(x, h); }
  ctx.stroke();
}

function drawLine(ctx, arr, w, y0, scale, color, lw = 1.5) {
  ctx.strokeStyle = color; ctx.lineWidth = lw; ctx.beginPath();
  const n = arr.length;
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * w, y = y0 - arr[i] * scale;
    if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  }
  ctx.stroke();
}

function unavailablePlot(id, message) {
  const { ctx, w, h } = prepCanvas($(id));
  ctx.fillStyle = CH.text; ctx.textAlign = 'center';
  ctx.fillText(message, w / 2, h / 2); ctx.textAlign = 'left';
}

// Sensor cards use measured diagnostic fields, not fabricated replacements.
const TRACE_LENGTH=120;
const sensorTraces=Object.fromEntries(Object.entries({gyro:3,mag:3,sonar:1,ina:4,voltage:4,encoder:4})
  .map(([key,n])=>[key,Array.from({length:n},()=>new Float32Array(TRACE_LENGTH).fill(NaN))]));
function clearSensorTraces() { for(const channels of Object.values(sensorTraces)) for(const arr of channels) arr.fill(NaN); }
function recordSensorTrace(key,values) {
  sensorTraces[key].forEach((arr,i)=>{arr.copyWithin(0,1);arr[arr.length-1]=Number.isFinite(values[i])?values[i]:NaN;});
}
const instrumentNodes=new Map();
function sensorStatus(bit) {
  if(!state.hardwareSession) return ['SIMULATED','demo',true];
  if(!fresh(state.lastDiagAt) || !fresh(state.lastSensorDetailAt) || !state.sensorDetail) return ['UNAVAILABLE','stale',false];
  const d=state.sensorDetail;
  const enabled=bit===32 ? 4 : bit;
  if(!(d.enabled_mask & enabled)) return ['DISABLED','off',false];
  if(!(d.valid_mask & bit)) return ['NO FRESH DATA','stale',false];
  return ['LIVE','live',true];
}
function inaStatus(i) {
  if(i>=state.numWheels) return ['NOT FITTED','off',false];
  if(!state.hardwareSession) return i===0?['SIMULATED','demo',true]:['DISABLED','off',false];
  if(!fresh(state.lastSensorDetailAt)||!state.sensorDetail) return ['UNAVAILABLE','stale',false];
  const d=state.sensorDetail;
  if(!(d.ina_enabled_mask&(1<<i))) return ['DISABLED','off',false];
  return d.ina_online_mask&(1<<i)?['LIVE','live',true]:['NO FRESH DATA','stale',false];
}
const fmtSensor=(v,unit='',digits=3)=>Number.isFinite(v)?v.toFixed(digits)+(unit?' '+unit:''):'—';
function sensorRows() {
  const demo=!state.hardwareSession;
  const detail=state.sensorDetail;
  const imu=sensorStatus(1),mag=sensorStatus(2),sonar=sensorStatus(4),sonarTemp=sensorStatus(32),tof=sensorStatus(8),drive=sensorStatus(16);
  const tofOk=demo||(tof[2]&&fresh(state.lastTofAt));
  const validRanges=tofOk?Array.from(state.tofDistsMm).filter((v,i)=>v>0&&[5,9].includes(state.tofStatus[i])):[];
  const age=i=>detail&&detail.age_ms[i]!==4294967295?detail.age_ms[i]:null;
  const axes=demo?[state.histAx.at(-1),state.histAy.at(-1),state.histAz.at(-1)]:state.accelAxes;
  const gyro=demo?[null,null,state.yawRateGz]:state.gyroAxes;
  const rows=[
    {id:'imu',name:'ICM-42688-P',meta:'IMU · I²C0 / 0x68',status:imu,note:demo?'Hardware-twin vibration samples':'Diagnostic-averaged acceleration and bias-corrected angular rate; not a raw 2 kHz stream.',vals:[
      ['Accel X',fmtSensor(axes[0],'g')],['Accel Y',fmtSensor(axes[1],'g')],['Accel Z',fmtSensor(axes[2],'g')],
      ['Gyro X',fmtSensor(gyro[0],'rad/s')],['Gyro Y',fmtSensor(gyro[1],'rad/s')],['Gyro Z',fmtSensor(gyro[2],'rad/s')],
      ['Temperature',fmtSensor(state.imuTempC,'°C',1)],['Vibration RMS',fmtSensor(state.accelRms,'g')],['FIFO overflows',String(state.imuOvf)],['Sample age',fmtSensor(age(0),'ms',0)]]},
    {id:'mag',name:'MMC5983MA',meta:'Magnetometer · I²C1 / 0x30',status:mag,note:'Offset-corrected magnetic field; heading is not inferred from uncalibrated compass data.',vals:[
      ['Field X',fmtSensor(state.magX,'µT',2)],['Field Y',fmtSensor(state.magY,'µT',2)],['Field Z',fmtSensor(state.magZ,'µT',2)],
      ['Field magnitude',fmtSensor(Math.hypot(state.magX,state.magY,state.magZ),'µT',2)],['Sample age',fmtSensor(age(1),'ms',0)]]},
    {id:'sonar',name:'US-100',meta:'Ultrasonic · UART2 / 9600',status:sonar[2]?sonar:sonarTemp[2]?['TEMP ONLY','live',true]:sonar,note:'Temperature has its own validity flag; obstacle range is independent of the ToF array.',vals:[
      ['Distance',fmtSensor(sonar[2]&&state.us100Mm>0?state.us100Mm:null,'mm',0)],['Temperature',sonarTemp[2]?fmtSensor(state.us100Temp,'°C',0):'—'],
      ['Range age',fmtSensor(age(2),'ms',0)],['Temp age',fmtSensor(age(3),'ms',0)]]},
    {id:'tof',name:'VL53L8CX',meta:'ToF · SPI3 / 8 × 8',status:tofOk?tof:[tof[0]==='DISABLED'?'DISABLED':'NO FRAME','stale',false],note:'All distance and target-status values are shown in the 64-zone inspector below.',vals:[
      ['Valid zones',validRanges.length+' / 64'],['Nearest',fmtSensor(validRanges.length?Math.min(...validRanges):null,'mm',0)],
      ['Farthest',fmtSensor(validRanges.length?Math.max(...validRanges):null,'mm',0)],['Mean distance',fmtSensor(validRanges.length?validRanges.reduce((a,b)=>a+b,0)/validRanges.length:null,'mm',1)]]},
    {id:'battery',name:'Battery & current summary',meta:'Derived from active INA226 readings',status:demo?['SIMULATED','demo',true]:[fresh(state.lastDiagAt)&&state.inaMask?'LIVE':'UNAVAILABLE',fresh(state.lastDiagAt)&&state.inaMask?'live':'stale',Boolean(fresh(state.lastDiagAt)&&state.inaMask)],note:'Battery and current are filtered firmware estimates; not an independent battery sensor.',vals:[
      ['Bus voltage',fmtSensor(state.battVolts,'V',2)],['Current EMA',fmtSensor(state.currentEma,'A',3)],['Power',fmtSensor(demo?state.currentEma*state.battVolts:state.measuredPower,'W',2)],['I²C errors',String(state.i2cErr)]]},
    {id:'pose',name:'Fused pose & slip',meta:'Derived estimator · not a discrete sensor',status:demo?['SIMULATED','demo',true]:fresh(state.lastPoseAt)?['LIVE','live',true]:['UNAVAILABLE','stale',false],note:'Wheel/IMU estimate; not absolute GPS position.',vals:[
      ['Position X',fmtSensor(state.x,'m')],['Position Y',fmtSensor(state.y,'m')],['Position Z',fmtSensor(state.z,'m')],
      ['Yaw',fmtSensor(state.yaw*180/Math.PI,'°',1)],['Pitch',fmtSensor(state.pitch*180/Math.PI,'°',1)],['Roll',fmtSensor(state.roll*180/Math.PI,'°',1)],['Slip score',fmtSensor(state.slipScore,'',3)]]}
  ];
  const names=state.numWheels===4?['Front left','Front right','Rear left','Rear right']:['Left MG310','Right MG310','Passive wheel 3','Passive wheel 4'];
  [0,1,2,3].forEach(i=>{
    const st=inaStatus(i),a=demo?state.inaAmps[i]:detail?.ina_signed_a?.[i],v=demo?state.battVolts:detail?.ina_bus_v?.[i];
    rows.push({id:'ina'+i,name:'INA226 · '+names[i],meta:'I²C1 / 0x'+[40,41,44,45][i],status:st,note:'Signed current, individual bus voltage and derived instantaneous power.',vals:[['Current',fmtSensor(a,'A')],['Bus voltage',fmtSensor(v,'V',3)],['Power',fmtSensor(Number.isFinite(a)&&Number.isFinite(v)?a*v:null,'W',3)]]});
    const stDrive=i>=state.numWheels?['PASSIVE','off',false]:drive;
    rows.push({id:'enc'+i,name:'Encoder · '+names[i],meta:'MG310 quadrature / PCNT',status:stDrive,note:i>=state.numWheels?'Passive wheel: no motor feedback configured.':'PCNT total, measured velocity and applied motor duty.',vals:[
      ['Encoder count',String(state.pcntTotal[i])],['Velocity',fmtSensor(state.vWheels[i],'m/s')],['PWM',fmtSensor(state.pwmPct[i],'%',0)],['Target',fmtSensor(demo?(i%2?state.cmdVRight:state.cmdVLeft):state.measuredTargets[i%2],'m/s')]]});
  });
  return rows;
}
let selectedZone=0;
const zoneNodes=[];
for(let i=0;i<64;i++){
  const el=document.createElement('button');el.className='sensor-zone';el.type='button';el.setAttribute('aria-pressed',String(i===0));el.innerHTML='<strong>—</strong><span>Z'+String(i+1).padStart(2,'0')+'</span>';
  el.addEventListener('click',()=>{selectedZone=i;renderSensorInventory();});$('#sensorZones').append(el);zoneNodes.push(el);
}
function renderSensorInventory() {
  const demo=!state.hardwareSession;
  const ageText=v=>demo?'Simulated':Number.isFinite(v)?Math.round(Math.max(0,performance.now()-v))+' ms':'Unavailable';
  text('#sensorSource',demo?'SIMULATED':fresh(state.lastDiagAt)?'MEASURED TELEMETRY':'TELEMETRY STALE');
  text('#sensorFeed',demo?'Hardware twin':state.wsConnected?'ESP32 diagnostics':'Disconnected');
  text('#sensorDiagAge',ageText(state.lastDiagAt));text('#sensorDetailAge',ageText(state.lastSensorDetailAt));text('#sensorTofAge',ageText(state.lastTofAt));
  for(const row of sensorRows()){
    let node=instrumentNodes.get(row.id);
    if(!node){
      node=document.createElement('article');node.className='instrument';
      node.innerHTML='<div class="instrument-head"><div><h4></h4><div class="instrument-meta"></div></div><span class="instrument-status"></span></div><div class="instrument-values"></div><div class="instrument-note"></div>';
      node.querySelector('h4').textContent=row.name;
      node.querySelector('.instrument-meta').textContent=row.meta;
      node.querySelector('.instrument-note').textContent=row.note;
      for(const [label] of row.vals){const item=document.createElement('div');item.className='instrument-value';const span=document.createElement('span');span.textContent=label;item.append(span,document.createElement('strong'));node.querySelector('.instrument-values').append(item);}
      $('#sensorInventory').append(node);instrumentNodes.set(row.id,node);
    }
    node.querySelector('h4').textContent=row.name;
    node.querySelector('.instrument-note').textContent=row.note;
    const status=node.querySelector('.instrument-status');status.textContent=row.status[0];status.dataset.tone=row.status[1];
    node.querySelectorAll('.instrument-value strong').forEach((el,i)=>el.textContent=row.status[2]?row.vals[i][1]:'—');
  }
  const hasTof=demo||(sensorStatus(8)[2]&&fresh(state.lastTofAt));
  let count=0;
  zoneNodes.forEach((el,i)=>{
    const valid=hasTof&&[5,9].includes(state.tofStatus[i])&&state.tofDistsMm[i]>0;
    if(valid)count++;
    el.dataset.valid=String(valid);el.setAttribute('aria-pressed',String(i===selectedZone));
    el.querySelector('strong').textContent=valid?String(state.tofDistsMm[i]):'—';
    el.querySelector('span').textContent='Z'+String(i+1).padStart(2,'0')+(hasTof?' · S'+state.tofStatus[i]:'');
    el.setAttribute('aria-label','Zone '+(i+1)+(hasTof?', status '+state.tofStatus[i]+', '+(valid?state.tofDistsMm[i]+' mm':'invalid'):', unavailable'));
  });
  text('#sensorTofSummary',hasTof?count+' of 64 valid zones':'No fresh ToF frame');
  text('#sensorZoneDetail','Zone '+(selectedZone+1)+' · row '+(Math.floor(selectedZone/8)+1)+' · column '+(selectedZone%8+1)+(hasTof?' · raw status '+state.tofStatus[selectedZone]+' · raw distance '+state.tofDistsMm[selectedZone]+' mm':' · unavailable'));
}
function drawSensorTraces(){
  const demo=!state.hardwareSession;
  if(demo){
    recordSensorTrace('gyro',[NaN,NaN,state.yawRateGz]);recordSensorTrace('mag',[state.magX,state.magY,state.magZ]);
    recordSensorTrace('sonar',[state.us100Mm]);recordSensorTrace('ina',[state.inaAmps[0],NaN,NaN,NaN]);recordSensorTrace('voltage',[state.battVolts,NaN,NaN,NaN]);recordSensorTrace('encoder',state.vWheels.map((v,i)=>i<state.numWheels?v:NaN));
  }
  const colors=[CH.a,CH.b,CH.c,CH.d];
  for(const [id,key,labels,available] of [['#plotGyroAxes','gyro',['X','Y','Z'],sensorStatus(1)[2]],['#plotMagAxes','mag',['X','Y','Z'],sensorStatus(2)[2]],['#plotSonarRange','sonar',['Range'],sensorStatus(4)[2]],['#plotInaChannels','ina',['L','R','RL','RR'],[0,1,2,3].some(i=>inaStatus(i)[2])],['#plotInaVoltage','voltage',['L','R','RL','RR'],[0,1,2,3].some(i=>inaStatus(i)[2])],['#plotEncoderChannels','encoder',['L','R','RL','RR'],sensorStatus(16)[2]]]){
    if(!available){unavailablePlot(id,'No fresh measured data');continue;}
    const channels=sensorTraces[key],values=channels.flatMap(a=>Array.from(a).filter(Number.isFinite));
    if(!values.length){unavailablePlot(id,'Awaiting samples');continue;}
    const {ctx,w,h}=prepCanvas($(id));drawGridLines(ctx,w,h);
    const min=Math.min(0,...values),max=Math.max(0,...values),span=Math.max(max-min,0.01);
    ctx.fillStyle=CH.text;ctx.fillText(max.toFixed(2),4,12);ctx.fillText(min.toFixed(2),4,h-4);
    channels.forEach((a,i)=>{ctx.strokeStyle=colors[i];ctx.lineWidth=1.5;ctx.beginPath();let started=false;
      a.forEach((v,j)=>{if(!Number.isFinite(v)){started=false;return;}const x=36+j/(a.length-1)*(w-40),y=18+(max-v)/span*(h-32);if(started)ctx.lineTo(x,y);else ctx.moveTo(x,y);started=true;});ctx.stroke();ctx.fillStyle=colors[i];ctx.fillText(labels[i],40+i*39,12);});
  }
}
$('#sensorExportBtn').addEventListener('click',()=>{
  const lines=[['source','instrument','status','field','value']];
  for(const row of sensorRows()) for(const [field,value] of row.vals) lines.push([state.hardwareSession?'measured':'simulated',row.name,row.status[0],field,row.status[2]?value:'']);
  const hasTof=!state.hardwareSession||(sensorStatus(8)[2]&&fresh(state.lastTofAt));
  if(hasTof) for(let i=0;i<64;i++) lines.push([state.hardwareSession?'measured':'simulated','VL53L8CX','raw zone',String(i+1)+' distance mm',state.tofDistsMm[i]], [state.hardwareSession?'measured':'simulated','VL53L8CX','raw zone',String(i+1)+' status',state.tofStatus[i]]);
  const csv=lines.map(row=>row.map(v=>'"'+String(v).replaceAll('"','""')+'"').join(',')).join('\n');
  download(new Blob([csv],{type:'text/csv'}),'neuma-sensors-'+new Date().toISOString().replaceAll(':','-')+'.csv');
});

function drawSensorsView() {
  renderSensorInventory();
  drawSensorTraces();
  const diagAvailable = !state.hardwareSession || fresh(state.lastDiagAt);
  if (!diagAvailable) {
    for (const id of ['#plotImuTime','#plotImuFft','#plotCurrent','#plotPid','#plotCompassSlip']) unavailablePlot(id, 'Telemetry unavailable or stale');
    for (const id of ['#imuRmsSub','#fftPeakSub','#inaSub','#pidSub','#magSub']) text(id, 'Unavailable');
  }
  if(diagAvailable && state.hardwareSession){
    if(!sensorStatus(1)[2]){unavailablePlot('#plotImuTime','IMU unavailable');text('#imuRmsSub','Unavailable');}
    if(!state.inaMask){unavailablePlot('#plotCurrent','Power sensor unavailable');text('#inaSub','Unavailable');}
    if(!sensorStatus(16)[2]){unavailablePlot('#plotPid','Drive feedback unavailable');text('#pidSub','Unavailable');}
  }
  if (diagAvailable && sensorStatus(1)[2]) { // Accel
    const { ctx, w, h } = prepCanvas($('#plotImuTime'));
    drawGridLines(ctx, w, h);
    $('#imuRmsSub').textContent = `RMS ${state.accelRms.toFixed(3)} g · ${state.imuTempC.toFixed(1)}°C`;
    [[state.histAx, CH.a, 'ax'], [state.histAy, CH.b, 'ay'], [state.histAz, CH.c, 'az']].forEach(([arr, col, lbl], i) => {
      drawLine(ctx, arr, w, h * 0.5, h * 0.42, col);
      ctx.fillStyle = col; ctx.fillText(lbl, 10 + i * 36, 16);
    });
  }
  if (diagAvailable) { // FFT
    const { ctx, w, h } = prepCanvas($('#plotImuFft'));
    drawGridLines(ctx, w, h);
    if (state.hardwareSession) {
      if(!fresh(state.lastSpectrumAt)||!state.spectrum){
        unavailablePlot('#plotImuFft', 'Raw 2 kHz FFT available in Mode 1 RUN');
        $('#fftPeakSub').textContent = 'Awaiting raw capture';
      } else {
        const {amplitude_g:a,bin_hz:bin}=state.spectrum;
        const peak=Math.max(...a.slice(1)), idx=a.indexOf(peak,1);
        $('#fftPeakSub').textContent=(idx*bin).toFixed(1)+' Hz · measured';
        const bw=(w-24)/a.length,scale=Math.max(peak,0.00001);
        ctx.fillStyle=CH.a; a.forEach((v,i)=>{const bh=Math.min(1,v/scale)*(h-34);ctx.fillRect(12+i*bw,h-18-bh,Math.max(1,bw-1),bh);});
        ctx.fillStyle=CH.text;ctx.fillText('0 Hz',10,h-4);ctx.fillText('500 Hz',w/2-22,h-4);ctx.fillText('1000 Hz',w-53,h-4);
      }
    } else {
    const surf = CLASSES[state.npuClass] || CLASSES[0];
    $('#fftPeakSub').textContent = `Peak ~${surf.freq} Hz`;
    const bins = 48, barW = (w - 24) / bins;
    for (let b = 0; b < bins; b++) {
      const freq = (b / bins) * 500;
      const mag = Math.min(1, surf.amp * 1.45 * Math.exp(-((freq - surf.freq) ** 2) / 1500) + Math.random() * 0.04);
      const bh = mag * (h - 32);
      ctx.fillStyle = b > 40 ? CH.b : CH.a;
      ctx.fillRect(12 + b * barW, h - 20 - bh, Math.max(2, barW - 2), bh);
    }
    ctx.fillStyle = CH.text;
    ctx.fillText('0 Hz', 12, h - 6);
    ctx.fillText('250', w * 0.48, h - 6);
    ctx.fillText('500 Hz', w - 52, h - 6);
    }
  }
  if (state.hardwareSession && (!fresh(state.lastTofAt) || !sensorStatus(8)[2])) {
    unavailablePlot('#plotTofGrid', 'ToF frame unavailable'); text('#tofValidSub', 'Unavailable');
  } else { // ToF
    const { ctx, w, h } = prepCanvas($('#plotTofGrid'));
    const cw = (w - 16) / 8, ch = (h - 16) / 8;
    let valid = 0;
    ctx.textAlign = 'center';
    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        const i = r * 8 + c, d = state.tofDistsMm[i], st = state.tofStatus[i];
        if (st === 5 || st === 9) valid++;
        const norm = clamp((d - 120) / 600, 0, 1);
        ctx.fillStyle = (st === 5 || st === 9) ? `rgba(77,179,128,${0.2 + 0.6 * (1 - norm)})` : '#242825';
        ctx.fillRect(8 + c * cw + 1, 8 + r * ch + 1, cw - 2, ch - 2);
        ctx.fillStyle = '#fff';
        ctx.fillText((st === 5 || st === 9) ? `${d}` : "—", 8 + c * cw + cw * 0.5, 8 + r * ch + ch * 0.62);
      }
    }
    ctx.textAlign = 'left';
    $('#tofValidSub').textContent = `${valid}/64 valid`;
  }
  if (diagAvailable && (!state.hardwareSession || state.inaMask)) { // Current
    const { ctx, w, h } = prepCanvas($('#plotCurrent'));
    drawGridLines(ctx, w, h);
    $('#inaSub').textContent = `${state.currentEma.toFixed(2)} A · ${(state.currentEma * state.battVolts).toFixed(2)} W`;
    drawLine(ctx, state.histCurrent, w, h - 16, (h - 32) / 3.0, CH.c, 1.8);
  }
  if (diagAvailable && sensorStatus(16)[2]) { // PID
    const { ctx, w, h } = prepCanvas($('#plotPid'));
    drawGridLines(ctx, w, h);
    $('#pidSub').textContent = `vL ${state.vLeft.toFixed(2)} vR ${state.vRight.toFixed(2)} · PWM ${state.pwmPct[0]}/${state.pwmPct[1]}%`;
    drawLine(ctx, state.histPidTarget, w, h * 0.72, (h * 0.58) / 0.9, CH.dim.replace('0.14', '0.55'));
    drawLine(ctx, state.histPidActual, w, h * 0.72, (h * 0.58) / 0.9, CH.a, 1.8);
  }
  if (diagAvailable && (!state.hardwareSession || fresh(state.lastPoseAt))) { // Compass
    const { ctx, w, h } = prepCanvas($('#plotCompassSlip'));
    const deg = (((state.yaw * 180) / Math.PI) % 360 + 360) % 360;
    $('#magSub').textContent = `ψ ${deg.toFixed(0)}° · ωz ${state.yawRateGz.toFixed(2)} · US ${(state.us100Mm / 10).toFixed(0)} cm`;
    const r = Math.min(w * 0.21, h * 0.36), cx = r + 24, cy = h * 0.5;
    ctx.strokeStyle = CH.text; ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI * 2); ctx.stroke();
    ctx.strokeStyle = CH.a; ctx.lineWidth = 2.4;
    ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(cx + Math.cos(state.yaw) * r, cy - Math.sin(state.yaw) * r); ctx.stroke();

    const bx = cx + r + 26, bw = Math.max(40, w - bx - 18);
    ctx.fillStyle = CH.text;
    ctx.fillText(`|ωz| ${Math.abs(state.yawRateGz).toFixed(2)} rad/s`, bx, cy - 14);
    ctx.fillStyle = CH.dim; ctx.fillRect(bx, cy - 4, bw, 11);
    ctx.fillStyle = CH.b; ctx.fillRect(bx, cy - 4, bw * Math.min(1, Math.abs(state.yawRateGz) / 2.5), 11);
    ctx.fillStyle = CH.text;
    ctx.fillText(`US-100 ${(state.us100Mm / 10).toFixed(0)} cm`, bx, cy + 28);
    ctx.fillStyle = CH.dim; ctx.fillRect(bx, cy + 36, bw, 11);
    ctx.fillStyle = state.us100Mm < 450 ? CH.d : CH.a;
    ctx.fillRect(bx, cy + 36, bw * Math.min(1, state.us100Mm / 2500), 11);
  } else if (diagAvailable) { unavailablePlot('#plotCompassSlip','Pose unavailable'); text('#magSub','Pose unavailable'); }
}

function drawNpuProbabilities() {
  { // Softmax
    const { ctx, w, h } = prepCanvas($('#plotNpuProbs'));
    $('#npuLatencySub').textContent = `${state.npuInferMs.toFixed(2)} ms · RTT ${state.uartRttUs} µs`;
    const rowH = (h - 18) / 5;
    for (let c = 0; c < 5; c++) {
      const p = state.npuProbs[c], y = 10 + c * rowH;
      ctx.fillStyle = CH.text; ctx.fillText(`${c}:${CLASSES[c].name.slice(0, 9)}`, 10, y + 14);
      ctx.fillStyle = CH.dim; ctx.fillRect(98, y + 3, w - 154, 14);
      ctx.fillStyle = c === state.npuClass ? CH.a : 'rgba(255,255,255,0.4)';
      ctx.fillRect(98, y + 3, (w - 154) * p, 14);
      ctx.fillStyle = CH.text; ctx.fillText(`${(p * 100).toFixed(1)}%`, w - 48, y + 14);
    }
  }
}

function drawNpuView() {
  if (state.hardwareSession) {
    for (const [id, msg] of [['#plotTensorHeatmap','Actual model tensor not streamed'],['#plotCpuThreads','Per-thread utilization not streamed'],['#plotKalmanCell','Per-cell filter history not streamed']]) unavailablePlot(id, msg);
    const log = $('#cobsHexLog');
    log.textContent = fresh(state.lastNpuAt) ? 'Raw UART frame bytes are not streamed.' : 'Luckfox telemetry unavailable or stale';
    text('#uartBwSub', fresh(state.lastNpuAt) ? `RX ${state.cobsRxFrames} · drops ${state.cobsDrops}` : 'Unavailable');
    if (!fresh(state.lastNpuAt)) { unavailablePlot('#plotNpuProbs','NPU result unavailable or stale'); text('#npuLatencySub','Unavailable'); }
    else drawNpuProbabilities();
    return;
  }
  { // Tensor heatmap
    const { ctx, w, h } = prepCanvas($('#plotTensorHeatmap'));
    const ch = [state.histAx, state.histAy, state.histAz, state.histSpeed, state.histCurrent, state.histSteer];
    const names = ['ax_hp', 'ay_hp', 'az_hp', 'speed', 'cur_ema', '|ωz|'];
    const rowH = (h - 14) / 6;
    for (let c = 0; c < 6; c++) {
      for (let i = 0; i < 64; i++) {
        const val = ch[c][i * 4];
        const norm = c === 5 ? Math.min(1, val / 2) : clamp((val + 0.5) / 1.0, 0, 1);
        ctx.fillStyle = c === 5
          ? `rgb(${20 + 36 * norm | 0},${70 + 130 * norm | 0},${110 + 140 * norm | 0})`
          : `rgb(${10 + 20 * norm | 0},${55 + 165 * norm | 0},${50 + 85 * norm | 0})`;
        ctx.fillRect(74 + (i / 64) * (w - 84), 7 + c * rowH, (w - 84) / 64 + 1, rowH - 3);
      }
      ctx.fillStyle = CH.text;
      ctx.fillText(`Ch${c} ${names[c]}`, 8, 7 + c * rowH + rowH * 0.65);
    }
  }
  drawNpuProbabilities();
  { // Threads
    const { ctx, w, h } = prepCanvas($('#plotCpuThreads'));
    const threads = [
      ['ESP32 imu_task',   0.36, CH.a], ['ESP32 ctrl_pose',  0.17, CH.a], ['ESP32 dsp_6ch', 0.13, CH.a],
      ['RV1106 UartLink',  0.14, CH.b], ['RV1106 RKNPU2',    0.22, CH.b], ['RV1106 Mapper', 0.19, CH.b],
    ];
    const rowH = (h - 14) / threads.length;
    threads.forEach(([name, pct, col], i) => {
      const y = 8 + i * rowH;
      ctx.fillStyle = CH.text; ctx.fillText(name, 10, y + 12);
      ctx.fillStyle = CH.dim; ctx.fillRect(130, y + 3, w - 176, 10);
      ctx.fillStyle = col; ctx.fillRect(130, y + 3, (w - 176) * pct, 10);
      ctx.fillStyle = CH.text; ctx.fillText(`${Math.round(pct * 100)}%`, w - 38, y + 12);
    });
  }
  { // COBS log
    const log = $('#cobsHexLog');
    if (Math.random() < 0.24) {
      const seq = (Math.floor(performance.now() / 64) & 0xffff).toString(16).padStart(4, '0');
      const line = `[COBS] TYPE=01 (6CH 1544B) SEQ=${seq} |ωz|=${Math.abs(state.yawRateGz).toFixed(2)} → CLASS=${state.npuClass} CONF=${state.npuConf.toFixed(2)} RTT=${state.uartRttUs}µs CRC=OK`;
      const kept = log.innerHTML.split('<br>').slice(0, 14).join('<br>');
      log.innerHTML = `${line}<br>${kept}`;
    }
    $('#uartBwSub').textContent = `30.9 kB/s · RX ${state.cobsRxFrames} · drops ${state.cobsDrops}`;
  }
  { // Kalman
    const { ctx, w, h } = prepCanvas($('#plotKalmanCell'));
    drawGridLines(ctx, w, h);
    drawLine(ctx, state.kalmanHistoryH, w, h * 0.65, h * 1.4, CH.a, 1.8);
    ctx.fillStyle = CH.text;
    ctx.fillText(`Cell #${state.kalmanCellIdx} ĥ (m)`, 10, 18);
  }
}

function drawEvalView() {
  unavailablePlot('#plotConfMatrix', 'Awaiting measured test dataset');
  unavailablePlot('#plotAblation', 'Awaiting trained model evaluations');
  unavailablePlot('#plotLoopClosure', 'Awaiting measured loop-closure experiment');
}

// ============================================================================
// 9. MAIN LOOP — independent simulation, UI and rendering clocks
// ============================================================================
let lastTime = performance.now();
let lastLoopElapsedMs = 0;
let lastHudTime = 0;
let simulationAccumulator = 0;
const SIM_STEP_MS = 50;       // 20 Hz drive/twin/sensor simulation
const HUD_STEP_MS = 200;      // 5 Hz DOM and chart refresh
const BASE_RENDER_INTERVAL_MS = 1000 / DEVICE_PROFILE.renderFps;
const MAX_RENDER_INTERVAL_MS = 1000 / 30;
let currentRenderIntervalMs = BASE_RENDER_INTERVAL_MS;
let slowFrameStreak = 0;
let fastFrameStreak = 0;
const hudTextCache = new Map();
const text = (sel, v) => {
  let el = hudTextCache.get(sel);
  if (!el) { el = $(sel); if (el) hudTextCache.set(sel, el); }
  if (el && el.textContent !== String(v)) el.textContent = String(v);
};
const signed = (v, d = 2) => `${v >= 0 ? '+' : ''}${v.toFixed(d)}`;

// Use EXT_disjoint_timer_query_webgl2 when available to observe actual GPU
// execution time without synchronously waiting for the GPU. Fall back to the
// CPU-side renderer submission time on browsers that do not expose the extension.
const glContext = renderer.getContext();
let gpuTimerExt = null;
let pendingGpuQuery = null;
let lastGpuRenderMs = 0;
let lastGpuSampleAt = 0;
let renderSampleCounter = 0;
let bestRafIntervalMs = Infinity;
try {
  if (typeof glContext.beginQuery === 'function') {
    gpuTimerExt = glContext.getExtension('EXT_disjoint_timer_query_webgl2');
  }
} catch (_) {
  gpuTimerExt = null;
}

function pollGpuTimer(now) {
  if (!gpuTimerExt || !pendingGpuQuery) return;
  try {
    if (glContext.getParameter(gpuTimerExt.GPU_DISJOINT_EXT)) {
      glContext.deleteQuery(pendingGpuQuery);
      pendingGpuQuery = null;
      return;
    }
    if (glContext.getQueryParameter(pendingGpuQuery, glContext.QUERY_RESULT_AVAILABLE)) {
      lastGpuRenderMs = glContext.getQueryParameter(pendingGpuQuery, glContext.QUERY_RESULT) / 1e6;
      lastGpuSampleAt = now;
      glContext.deleteQuery(pendingGpuQuery);
      pendingGpuQuery = null;
    }
  } catch (error) {
    try { if (pendingGpuQuery) glContext.deleteQuery(pendingGpuQuery); } catch (_) {}
    pendingGpuQuery = null;
    gpuTimerExt = null;
    console.debug('GPU timer queries unavailable; using CPU timing.', error);
  }
}

function setAdaptivePixelRatio(nextRatio) {
  const current = renderer.getPixelRatio();
  const bounded = clamp(nextRatio, DEVICE_PROFILE.minPixelRatio, preferredPixelRatio);
  if (Math.abs(bounded - current) < 0.035) return false;
  renderer.setPixelRatio(bounded);
  // setPixelRatio reapplies the renderer's last logical size; no full layout
  // measurement is necessary here.
  invalidateRender();
  return true;
}

function adaptRenderQuality(renderCostMs, now, elapsedMs) {
  const hasFreshGpuSample = gpuTimerExt && (now - lastGpuSampleAt) < 1500;
  const measuredCost = hasFreshGpuSample ? Math.max(renderCostMs, lastGpuRenderMs) : renderCostMs;
  const budget = currentRenderIntervalMs;
  // Account for the monitor's actual RAF cadence: a 30 Hz display is not a
  // slow 60 Hz display, while missed callbacks on a 60/120 Hz display are.
  const callbackBudget = Math.max(budget, Number.isFinite(bestRafIntervalMs) ? bestRafIntervalMs : budget);
  const missedCallbacks = elapsedMs > callbackBudget * 1.7;
  if (measuredCost > budget * 0.82 || missedCallbacks) {
    slowFrameStreak++;
    fastFrameStreak = 0;
  } else if (!missedCallbacks && measuredCost > 0 && measuredCost < budget * 0.48) {
    fastFrameStreak++;
    slowFrameStreak = Math.max(0, slowFrameStreak - 1);
  } else {
    slowFrameStreak = Math.max(0, slowFrameStreak - 1);
    fastFrameStreak = 0;
  }

  // First preserve cadence by reducing only render resolution in small steps.
  // If the GPU is still overloaded at the minimum scale, lower the frame cap.
  if (slowFrameStreak >= 6) {
    const currentRatio = renderer.getPixelRatio();
    if (currentRatio > DEVICE_PROFILE.minPixelRatio + 0.04) {
      setAdaptivePixelRatio(currentRatio - 0.10);
    } else if (currentRenderIntervalMs < MAX_RENDER_INTERVAL_MS - 0.5) {
      const currentFps = 1000 / currentRenderIntervalMs;
      const nextFps = currentFps > 50 ? 45 : 30;
      currentRenderIntervalMs = 1000 / nextFps;
    } else if (currentRatio > 0.70) {
      setAdaptivePixelRatio(0.70);
    }
    slowFrameStreak = 0;
    fastFrameStreak = 0;
  }

  // Hysteresis-based recovery prevents quality from oscillating around a
  // threshold. Restore frame cadence first, then restore pixel density.
  if (fastFrameStreak >= 300) {
    if (currentRenderIntervalMs > BASE_RENDER_INTERVAL_MS + 0.5) {
      currentRenderIntervalMs = Math.max(BASE_RENDER_INTERVAL_MS, currentRenderIntervalMs - 2.5);
    } else if (renderer.getPixelRatio() < preferredPixelRatio - 0.03) {
      setAdaptivePixelRatio(renderer.getPixelRatio() + 0.05);
    }
    fastFrameStreak = 0;
  }
}

function renderScene(now) {
  let query = null;
  renderSampleCounter++;
  if (gpuTimerExt && !pendingGpuQuery && renderSampleCounter % 6 === 0) {
    try {
      query = glContext.createQuery();
      glContext.beginQuery(gpuTimerExt.TIME_ELAPSED_EXT, query);
    } catch (_) {
      if (query) glContext.deleteQuery(query);
      query = null;
      gpuTimerExt = null;
    }
  }

  const renderStarted = performance.now();
  try {
    renderer.render(scene, camera);
  } finally {
    if (query) {
      try {
        glContext.endQuery(gpuTimerExt.TIME_ELAPSED_EXT);
        pendingGpuQuery = query;
      } catch (_) {
        try { glContext.deleteQuery(query); } catch (_) {}
        gpuTimerExt = null;
      }
    }
  }
  const cpuRenderCost = performance.now() - renderStarted;
  adaptRenderQuality(cpuRenderCost, now, lastLoopElapsedMs);
  sceneNeedsRender = false;
  lastRenderTime = now;
}

function animate(now) {
  requestAnimationFrame(animate);
  const elapsedMs = clamp(now - lastTime, 0, 150);
  lastTime = now;
  lastLoopElapsedMs = elapsedMs;
  if (!document.hidden && elapsedMs > 1 && elapsedMs < 80) bestRafIntervalMs = Math.min(bestRafIntervalMs, elapsedMs);
  pollGpuTimer(now);

  simulationAccumulator = Math.min(simulationAccumulator + elapsedMs, SIM_STEP_MS * 3);
  while (simulationAccumulator >= SIM_STEP_MS) {
    const dt = SIM_STEP_MS * 0.001;
    simulationAccumulator -= SIM_STEP_MS;
    try {
      computeWheelCommands(dt);
      if (!state.hardwareSession) stepHardwareTwin(dt);
      else if (state.runState === 1) state.runElapsedSec += dt;
      updateKitAnimation(dt);
    } catch (err) {
      console.error('simulation step error', err);
      break;
    }
  }

  const mapIsActive = $('#view-map').classList.contains('active');
  if (mapIsActive && !document.hidden) {
    if (mappedVoxelCount > 0 && terrainSurfaceDirty && !terrainWorkerBusy && !importedPlyMesh) {
      requestTerrainRebuild();
    }

    // Update damping even if the scene is otherwise idle. OrbitControls returns
    // true while its damped camera transform is still changing.
    let controlsChanged = false;
    try { controlsChanged = controls.update() === true; } catch (_) {}
    if (controlsChanged) invalidateRender();

    const sceneAnimated = state.runState === 1 &&
      (Math.abs(state.vLeft) + Math.abs(state.vRight) > 0.002 || Math.abs(state.yawRateGz) > 0.005);
    const renderDue = (now - lastRenderTime) >= currentRenderIntervalMs;
    if (renderDue && (sceneNeedsRender || sceneAnimated || controlsChanged)) {
      try {
        renderScene(now);
      } catch (err) {
        console.error('render error', err);
        sceneNeedsRender = true;
      }
    }
  }

  if (!document.hidden && now - lastHudTime >= HUD_STEP_MS) {
    updateHud();
    lastHudTime = now;
  }
}

document.addEventListener('visibilitychange', () => {
  lastTime = performance.now();
  lastRenderTime = 0;
  if (!document.hidden) invalidateRender();
});
canvasEl.addEventListener('webglcontextlost', (event) => {
  event.preventDefault();
  toast('3D graphics paused — waiting for WebGL context recovery');
});
canvasEl.addEventListener('webglcontextrestored', () => {
  invalidateRender();
  toast('3D graphics context restored');
});

function updateHud() {
  const names = ['Stopped', 'Running', 'Paused'];
  const live = state.hardwareSession && state.wsConnected && fresh(state.lastDiagAt) && fresh(state.lastAuthAt);
  const pending = live && performance.now() - state.armRequestedAt < 700 && !state.armConfirmed;
  const label = !state.hardwareSession ? 'SIMULATION ONLY' : !live ? 'LINK LOST / UNAVAILABLE' :
    state.physicalLatched ? 'PHYSICAL RESET REQUIRED' : pending ? 'ARM REQUEST PENDING' : state.armConfirmed ? 'ARM CONFIRMED · V2' : 'DISARMED · V2';
  $('#missionSafety').dataset.tone = !state.hardwareSession ? 'demo' : !live || state.physicalLatched ? 'danger' : pending ? 'pending' : state.armConfirmed ? 'armed' : 'safe';
  text('#missionSafetyText', label);
  text('#missionRequested', names[state.runState] || 'Unknown');
  text('#missionReported', live ? names[state.reportedRunState] || 'Unknown' : 'Unavailable');
  text('#missionAge', live ? Math.round(Math.max(0, performance.now() - state.lastDiagAt)) + ' ms' : '—');
  text('#missionUdp', live ? state.udpMissing.toLocaleString() + ' / ' + state.udpReordered.toLocaleString() : '—');
  text('#missionCoverage', ((state.hardwareSession ? state.missionMapped : mappedVoxelCount) * 0.0025).toFixed(2) + (state.hardwareSession ? ' m² (mission)' : ' m² (view)'));
  drawMissionOverview();
  $('#btnStateRun').disabled = state.hardwareSession && (!live || !state.armConfirmed);
  $('#btnClearEstop').disabled = !live || pending || state.physicalLatched;
  if (state.hardwareSession && !state.armConfirmed && state.armRequestedAt !== -Infinity && !pending) {
    state.armRequestedAt = -Infinity;
    toast('Arm not confirmed — check physical E-stop and telemetry');
    setRunState(0);
  }
  const is4wd = state.numWheels === 4;
  const power = state.currentEma * state.battVolts;
  const driveTag = `${is4wd ? '4WD' : '4W2D'} MG310`;

  text('#kpi-esp-cores', driveTag);
  text('#kpi-imu-fifo', `2000 Hz · ${state.imuOvf} OVF`);
  text('#kpi-npu-lat', `${state.npuInferMs.toFixed(2)} ms · INT8`);
  text('#kpi-uart-bw', `30.9 kB/s · ${(state.uartRttUs / 1000).toFixed(2)} ms`);
  text('#kpi-power', `${state.currentEma.toFixed(2)} A · ${power.toFixed(2)} W`);
  text('#kpi-batt', `${state.battVolts.toFixed(2)} V`);
  text('#kpi-range', `ToF 64/64 · ${(state.us100Mm / 10).toFixed(0)} cm`);
  text('#kpi-voxels', `${mappedVoxelCount.toLocaleString()} / 40,000`);

  text('#e-drive-layout', driveTag);
  text('#e-imu-rate', `2000 Hz · ${state.imuOvf} OVF`);
  text('#e-imu-temp', `${state.imuTempC.toFixed(1)} °C`);
  text('#e-dsp-rms', `${state.accelRms.toFixed(3)} g`);
  text('#e-mag', `${Math.hypot(state.magX, state.magY, state.magZ).toFixed(1)} µT`);
  text('#e-i2c-err', `${state.i2cErr}`);
  text('#e-heap', `${state.freeSramKb} KB / ${state.freePsramMb.toFixed(1)} MB`);

  for (let i = 0; i < 4; i++) {
    const active = i < state.numWheels;
    $(`#wc-${i}`).classList.toggle('inactive', !active);
    if (active) {
      text(`#wc-pwm-${i}`, `${state.pwmPct[i]}%`);
      text(`#wc-i-${i}`, `${state.inaAmps[i].toFixed(2)}A · ${state.vWheels[i].toFixed(2)}m/s`);
      text(`#wc-p-${i}`, `PCNT ${state.pcntTotal[i].toLocaleString()}`);
    } else {
      text(`#wc-pwm-${i}`, '--');
      text(`#wc-i-${i}`, 'Free wheel');
      text(`#wc-p-${i}`, 'Passive');
    }
  }

  const meta = CLASSES[state.npuClass] || CLASSES[0];
  text('#l-npu-pred', `${state.npuClass}: ${meta.name.toUpperCase()}`);
  text('#l-npu-conf', `${Math.round(state.npuConf * 100)}%`);
  text('#l-npu-ms', `${state.npuInferMs.toFixed(2)} ms / win`);
  text('#l-rtt', `${state.uartRttUs.toLocaleString()} µs`);
  text('#l-cobs', `${state.cobsRxFrames.toLocaleString()} / ${state.cobsDrops} CRC · ${state.uartMissing} gap · ${state.uartReordered} reorder · ${state.windowQueueDrops} queue · ${state.udpSendDrops} UDP`);
  text('#l-cpu', `${Number.isFinite(state.lfCpu) ? Math.round(state.lfCpu)+'%' : 'N/A'} · ${Number.isFinite(state.lfTemp) ? Math.round(state.lfTemp)+' °C' : 'N/A'}`);
  text('#l-ram', Number.isFinite(state.lfRamMb) ? `${state.lfRamMb.toFixed(1)} MB` : 'Unavailable');

  const yawDeg = (((state.yaw * 180) / Math.PI) % 360 + 360) % 360;
  const steerShort = Math.abs(state.yawRateGz) > 0.25 ? (state.yawRateGz > 0 ? 'TURN L' : 'TURN R') : 'STRAIGHT';
  const dv = state.cmdVRight - state.cmdVLeft;

  text('#m-voxels-pair', `${mappedVoxelCount.toLocaleString()} / ${wheelCrossedCount.toLocaleString()}`);
  text('#m-xyz', `${state.x.toFixed(2)}, ${state.y.toFixed(2)}, ${state.z.toFixed(2)} m`);
  text('#m-rpy', `${((state.roll * 180) / Math.PI).toFixed(1)}° / ${((state.pitch * 180) / Math.PI).toFixed(1)}° / ${yawDeg.toFixed(1)}°`);
  text('#m-speed', `${state.vLeft.toFixed(2)} / ${state.vRight.toFixed(2)} m/s`);
  text('#m-steer', `${signed(state.yawRateGz)} rad/s · ${steerShort}`);
  text('#m-zdrift', `${signed(state.zDriftOffset, 4)} m`);
  text('#m-slip', `${state.slipScore.toFixed(2)} (${state.slipScore > 0.25 ? 'HIGH' : 'LOW'})`);
  text('#steerTelemetryLine', `Δv ${signed(dv)}`);
  text('#hudCoord', `X ${state.x.toFixed(2)}m · Y ${state.y.toFixed(2)}m · Z ${state.z.toFixed(2)}m`);
  text('#hudSteer', `${steerShort} (ωz ${signed(state.yawRateGz)})`);

  [['cue1', state.slipCue1Yaw], ['cue2', state.slipCue2Cur], ['cue3', state.slipCue3Vib]].forEach(([id, v]) => {
    text(`#${id}-val`, v.toFixed(2));
    $(`#${id}-bar`).style.width = `${clamp(v * 100, 0, 100)}%`;
  });

  for (let c = 0; c < 5; c++) text(`#leg-cnt-${c}`, classCellCounts[c].toLocaleString());
  text('#leg-cnt-tof', tofOnlyCellCount.toLocaleString());

  const sec = Math.floor(state.runElapsedSec);
  text('#dockTimerLabel', `T+${String(Math.floor(sec / 3600)).padStart(2, '0')}:${String(Math.floor((sec % 3600) / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`);

  if (state.hardwareSession) {
    text('#kpi-uart-bw', fresh(state.lastDiagAt) && state.uartRttUs ? `RTT ${(state.uartRttUs/1000).toFixed(2)} ms` : 'Unavailable');
    text('#kpi-range', fresh(state.lastTofAt) ? `ToF ${Array.from(state.tofStatus).filter(v => v === 5 || v === 9).length}/64 valid` : 'ToF unavailable');
    if (!fresh(state.lastDiagAt)) {
      for (const id of ['#kpi-power','#kpi-batt','#kpi-imu-fifo','#e-imu-rate','#e-imu-temp','#e-dsp-rms','#e-mag','#e-i2c-err','#e-heap','#m-speed','#m-steer','#m-slip','#hudSteer','#l-rtt']) text(id,'Unavailable');
      for (let i=0;i<4;i++) if (i<state.numWheels) for (const id of [`#wc-pwm-${i}`,`#wc-i-${i}`,`#wc-p-${i}`]) text(id,'Unavailable');
    } else {
      for (let i=0;i<state.numWheels;i++) if (!(state.inaMask & (1<<i))) text(`#wc-i-${i}`, `Current N/A · ${state.vWheels[i].toFixed(2)}m/s`);
    }
    if (!fresh(state.lastPoseAt)) for (const id of ['#m-xyz','#m-rpy','#hudCoord','#m-zdrift']) text(id,'Unavailable');
    if (!fresh(state.lastNpuAt)) for (const id of ['#kpi-npu-lat','#l-npu-pred','#l-npu-conf','#l-npu-ms','#l-cobs','#l-cpu','#l-ram']) text(id,'Unavailable');
  }
  // Visual confidence is unavailable rather than retaining a stale arc.
  const confidenceAvailable = (!state.hardwareSession || fresh(state.lastNpuAt)) &&
    Number.isFinite(state.npuConf) && state.npuConf >= 0 && state.npuConf <= 1;
  const ring = $('#confidenceRing');
  ring.dataset.available = String(confidenceAvailable);
  ring.style.setProperty('--confidence', confidenceAvailable ? `${state.npuConf * 100}%` : '0%');
  if (!confidenceAvailable) text('#l-npu-conf', '—');
  if (state.hardwareSession && !fresh(state.lastDiagAt)) {
    for (let i=1;i<=3;i++) { text(`#cue${i}-val`, '—'); $(`#cue${i}-bar`).style.width = '0%'; }
  }
  if ($('#view-sensors').classList.contains('active')) drawSensorsView();
  if ($('#view-npu').classList.contains('active'))     drawNpuView();
  if ($('#view-eval').classList.contains('active'))    drawEvalView();
}

requestAnimationFrame(animate);
window.addEventListener('blur', () => { if (state.wsConnected) setRunState(0); });
document.addEventListener('visibilitychange', () => { if (document.hidden && state.wsConnected) setRunState(0); });
