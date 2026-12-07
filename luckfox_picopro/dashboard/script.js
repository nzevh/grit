/**
 * NEUMA Mission Control — 5 cm voxel mapper, Mode 1 recorder, dual-board telemetry.
 * ES module. Must be served over http(s); browsers block modules on file://.
 */

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { PLYLoader } from 'three/addons/loaders/PLYLoader.js';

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
const BG = 0x0a0a0a;

const scene = new THREE.Scene();
scene.background = new THREE.Color(BG);
scene.fog = new THREE.FogExp2(BG, 0.05);

const camera = new THREE.PerspectiveCamera(48, 1, 0.05, 140);
camera.up.set(0, 0, 1);
camera.position.set(-1.75, -2.25, 1.65);

const renderer = new THREE.WebGLRenderer({ canvas: canvasEl, antialias: true, powerPreference: 'high-performance' });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.1;

const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
controls.dampingFactor = 0.07;
controls.maxPolarAngle = Math.PI * 0.49;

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
const cellHeight       = new Float32Array(TOTAL_CELLS).fill(NaN);
const cellVariance     = new Float32Array(TOTAL_CELLS).fill(1.0);
const cellRoughness    = new Float32Array(TOTAL_CELLS).fill(0.0);
const cellClass        = new Uint8Array(TOTAL_CELLS).fill(255);
const cellConf         = new Float32Array(TOTAL_CELLS).fill(0.0);
const cellLogOdds      = new Float32Array(TOTAL_CELLS * 5).fill(0.0);

const cubeMat   = new THREE.MeshStandardMaterial({ roughness: 0.65, metalness: 0.1 });
const voxelMesh = new THREE.InstancedMesh(new THREE.BoxGeometry(0.047, 0.047, 0.05), cubeMat, TOTAL_CELLS);
voxelMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
voxelMesh.frustumCulled = false;

const dummyObj = new THREE.Object3D();
const tmpColor = new THREE.Color();

function hideAllInstances() {
  dummyObj.position.set(0, 0, 0);
  dummyObj.scale.set(0, 0, 0);
  dummyObj.updateMatrix();
  for (let i = 0; i < TOTAL_CELLS; i++) voxelMesh.setMatrixAt(i, dummyObj.matrix);
  voxelMesh.instanceMatrix.needsUpdate = true;
}
hideAllInstances();
for (let i = 0; i < TOTAL_CELLS; i++) voxelMesh.setColorAt(i, UNCLASSIFIED_COLOR);
voxelMesh.instanceColor.needsUpdate = true;
scene.add(voxelMesh);

let importedPlyMesh = null;

// Rover avatar: white chassis, black deck + wheels
const roverGroup = new THREE.Group();
const chassis = new THREE.Mesh(
  new THREE.BoxGeometry(0.23, 0.155, 0.062),
  new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.4, metalness: 0.2 })
);
chassis.position.z = 0.064;
roverGroup.add(chassis);

const deck = new THREE.Mesh(
  new THREE.BoxGeometry(0.16, 0.11, 0.01),
  new THREE.MeshStandardMaterial({ color: 0x4db380, emissive: 0x143626, roughness: 0.4 })
);
deck.position.set(-0.01, 0, 0.098);
roverGroup.add(deck);

const tofHead = new THREE.Mesh(
  new THREE.BoxGeometry(0.025, 0.04, 0.022),
  new THREE.MeshStandardMaterial({ color: 0xffffff, emissive: 0x555555 })
);
tofHead.position.set(0.105, 0, 0.11);
tofHead.rotation.y = 0.55;
roverGroup.add(tofHead);

const wheelGeom = new THREE.CylinderGeometry(0.024, 0.024, 0.022, 20);
const wheelMat  = new THREE.MeshStandardMaterial({ color: 0x262626, roughness: 0.85 });
[[0.062, 0.0725], [0.062, -0.0725], [-0.062, 0.0725], [-0.062, -0.0725]].forEach(([wx, wy]) => {
  const w = new THREE.Mesh(wheelGeom, wheelMat);
  w.rotation.x = Math.PI / 2; // cylinder axis along Y so wheels roll forward on X
  w.position.set(wx, wy, 0.024);
  roverGroup.add(w);
});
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
}

function resizeViewport() {
  const w = Math.max(10, viewportEl.clientWidth);
  const h = Math.max(10, viewportEl.clientHeight);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  renderer.setSize(w, h, false);
}
new ResizeObserver(resizeViewport).observe(viewportEl);
resizeViewport();

// ============================================================================
// 3. SYNTHETIC ARENA + VOXEL SHADERS
// ============================================================================
function sampleTrueEnvironment(wx, wy) {
  let z = 0.07 * Math.sin(wx * 0.85) * Math.cos(wy * 0.85);
  if (wx >= 0.4 && wx < 1.0 && Math.abs(wy) < 1.0) z = (wx - 0.4) * 0.30;
  else if (wx >= 1.0 && wx <= 2.6 && Math.abs(wy) < 1.0) z = 0.18;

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

function worldToGrid(wx, wy) {
  const gx = Math.floor(wx / CELL_SIZE) + ORIGIN_IDX;
  const gy = Math.floor(wy / CELL_SIZE) + ORIGIN_IDX;
  if (gx < 0 || gx >= GRID_DIM || gy < 0 || gy >= GRID_DIM) return -1;
  return gy * GRID_DIM + gx;
}

function updateVoxelVisual(idx) {
  const h = cellHeight[idx];
  if (Number.isNaN(h)) return;

  const gx = idx % GRID_DIM;
  const gy = Math.floor(idx / GRID_DIM);
  const baseZ = -0.05;
  const colHeight = Math.max(0.05, (h - baseZ) + 0.025);

  dummyObj.position.set((gx - ORIGIN_IDX + 0.5) * CELL_SIZE, (gy - ORIGIN_IDX + 0.5) * CELL_SIZE, baseZ + colHeight * 0.5);
  dummyObj.rotation.set(0, 0, 0);
  dummyObj.scale.set(1, 1, colHeight / 0.05);
  dummyObj.updateMatrix();
  voxelMesh.setMatrixAt(idx, dummyObj.matrix);

  const cls = cellClass[idx];
  const hNorm = clamp((h + 0.10) / 0.35, 0, 1);
  if (renderColorMode === 'elev') {
    tmpColor.setHSL(0.56 - 0.42 * hNorm, 0.82, 0.24 + 0.46 * hNorm);
  } else if (renderColorMode === 'rough') {
    const r = clamp(cellRoughness[idx] / 0.45, 0, 1);
    tmpColor.setRGB(0.12 + 0.84 * r, 0.78 - 0.52 * r, 0.45 - 0.25 * r);
  } else if (renderColorMode === 'var') {
    const v = clamp(cellVariance[idx] / 0.002, 0, 1);
    tmpColor.setRGB(0.22 + 0.74 * v, 0.75 - 0.42 * v, 0.96 - 0.65 * v);
  } else if (cls < 5) {
    tmpColor.copy(CLASSES[cls].threeCol);
  } else if (renderColorMode === 'class') {
    tmpColor.setRGB(0.16 + 0.16 * hNorm, 0.16 + 0.16 * hNorm, 0.17 + 0.17 * hNorm);
  } else {
    tmpColor.copy(UNCLASSIFIED_COLOR);
  }
  voxelMesh.setColorAt(idx, tmpColor);
}

function flushVoxels() {
  voxelMesh.instanceMatrix.needsUpdate = true;
  voxelMesh.instanceColor.needsUpdate  = true;
}

function refreshAllVoxelColors() {
  for (let i = 0; i < TOTAL_CELLS; i++) {
    if (cellVisitedTof[i] || cellVisitedWheel[i]) updateVoxelVisual(i);
  }
  flushVoxels();
}

function clearVoxelMap() {
  if (importedPlyMesh) {
    scene.remove(importedPlyMesh);
    importedPlyMesh.geometry.dispose();
    importedPlyMesh = null;
    voxelMesh.visible = true;
  }
  cellVisitedTof.fill(0);
  cellVisitedWheel.fill(0);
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
  hideAllInstances();
  trailCount = 0;
  trailGeom.setDrawRange(0, 0);
  toast('Cleared all voxel cells');
}

// ============================================================================
// 4. STATE
// ============================================================================
const state = {
  wsConnected: false,
  liveTelemetrySeen: false,
  mode2Live: true,
  runState: 1,          // 0 stopped, 1 running, 2 paused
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
const TOF_MOUNT_X = 0.085, TOF_MOUNT_Z = 0.140;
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
    const halfDiff = 0.5 * (turn * 1.25) * 0.145;
    vL = base - halfDiff; vR = base + halfDiff;
  }
  state.cmdVLeft = vL;
  state.cmdVRight = vR;
}

function pushHistories(ax, ay, az, spd, cur, absOmega, tgt) {
  const push = (arr, v) => { arr.copyWithin(0, 1); arr[arr.length - 1] = v; };
  push(state.histAx, ax); push(state.histAy, ay); push(state.histAz, az);
  push(state.histSpeed, spd); push(state.histCurrent, cur); push(state.histSteer, absOmega);
  push(state.histPidTarget, tgt); push(state.histPidActual, spd);
}

function updateRover3DAndCamera() {
  roverGroup.position.set(state.x, state.y, state.z);
  roverGroup.rotation.set(state.roll, state.pitch, state.yaw);
  if (state.followCam) {
    const offset = new THREE.Vector3().subVectors(camera.position, controls.target);
    controls.target.set(state.x, state.y, state.z + 0.06);
    camera.position.copy(controls.target).add(offset);
  }
}

const WHEEL_OFFSETS = [[-0.02, -0.02], [-0.02, 0.02], [0.02, -0.02], [0.02, 0.02]];

function stepHardwareTwin(dt) {
  if (state.runState !== 1) {
    state.vLeft = 0; state.vRight = 0; state.vLinear = 0; state.yawRateGz = 0;
    state.pwmPct = [0, 0, 0, 0];
    return;
  }

  state.runElapsedSec += dt;
  const trackB = 0.145;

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

  const envHere  = sampleTrueEnvironment(state.x, state.y);
  const envAhead = sampleTrueEnvironment(state.x + 0.12 * Math.cos(state.yaw), state.y + 0.12 * Math.sin(state.yaw));
  state.pitch = -Math.atan2(envAhead.z - envHere.z, 0.12); // nose-up slope = negative rotation about +Y
  state.z = envHere.z;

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
  let dirty = false;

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
    if (!cellVisitedTof[idx] && !cellVisitedWheel[idx]) { mappedVoxelCount++; tofOnlyCellCount++; }
    cellVisitedTof[idx] = 1;
    if (Number.isNaN(cellHeight[idx])) {
      cellHeight[idx] = measZ; cellVariance[idx] = rMeas;
    } else {
      const s2 = cellVariance[idx];
      const K = s2 / (s2 + rMeas);
      cellHeight[idx] += K * (measZ - cellHeight[idx]);
      cellVariance[idx] = (1 - K) * s2;
    }
    updateVoxelVisual(idx);
    dirty = true;
  }
  tofRayGeom.attributes.position.needsUpdate = true;

  // ---- Wheel contact cells -> class log-odds ----
  const halfTrack = 0.5 * trackB;
  const lx = -sy * halfTrack, ly = cy * halfTrack;
  for (const [wx, wy] of [[state.x + lx, state.y + ly], [state.x - lx, state.y - ly]]) {
    for (const [dx, dy] of WHEEL_OFFSETS) {
      const idx = worldToGrid(wx + dx, wy + dy);
      if (idx < 0) continue;

      if (!cellVisitedTof[idx] && !cellVisitedWheel[idx]) mappedVoxelCount++;
      else if (cellVisitedTof[idx] && !cellVisitedWheel[idx]) tofOnlyCellCount = Math.max(0, tofOnlyCellCount - 1);
      if (!cellVisitedWheel[idx]) { cellVisitedWheel[idx] = 1; wheelCrossedCount++; }

      if (!Number.isNaN(cellHeight[idx]) && cellVisitedTof[idx]) state.zDriftOffset += 0.015 * (cellHeight[idx] - state.z);
      else if (Number.isNaN(cellHeight[idx])) { cellHeight[idx] = state.z; cellVariance[idx] = 0.001; }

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
      updateVoxelVisual(idx);
      dirty = true;
    }
  }

  if (state.kalmanCellIdx >= 0) {
    state.kalmanHistoryH.copyWithin(0, 1);
    state.kalmanHistoryH[79] = cellHeight[state.kalmanCellIdx];
  }
  if (dirty && !importedPlyMesh) flushVoxels();
}

// ============================================================================
// 6. WEBSOCKET BRIDGE
// ============================================================================
let wsConn = null;

function sendWsJson(obj) {
  if (wsConn && wsConn.readyState === WebSocket.OPEN) wsConn.send(JSON.stringify(obj));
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
setInterval(() => pushCommandToBridge(0), 100);

function ingestLuckfoxVoxelDeltas(cells) {
  if (!Array.isArray(cells) || !cells.length || importedPlyMesh) return;
  let dirty = false;
  for (const [gx, gy, h, cls, rough] of cells) {
    const lx = gx - 100, ly = gy - 100;
    if (lx < 0 || lx >= GRID_DIM || ly < 0 || ly >= GRID_DIM) continue;
    const idx = ly * GRID_DIM + lx;
    if (!cellVisitedTof[idx] && !cellVisitedWheel[idx]) mappedVoxelCount++;
    cellVisitedTof[idx] = 1;
    cellHeight[idx] = h;
    cellRoughness[idx] = rough;
    if (cls < 5) {
      if (cellClass[idx] !== cls) {
        if (cellClass[idx] < 5) classCellCounts[cellClass[idx]] = Math.max(0, classCellCounts[cellClass[idx]] - 1);
        classCellCounts[cls]++;
        cellClass[idx] = cls;
      }
      if (!cellVisitedWheel[idx]) { cellVisitedWheel[idx] = 1; wheelCrossedCount++; }
    }
    updateVoxelVisual(idx);
    dirty = true;
  }
  if (dirty) flushVoxels();
}

function handleBridgeMessage(d) {
  switch (d.type) {
    case 'esp32_sys_diag': {
      state.liveTelemetrySeen = true;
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
      break;
    }
    case 'esp32_pose':
      state.liveTelemetrySeen = true;
      Object.assign(state, { x: d.x, y: d.y, z: d.z, yaw: d.yaw, pitch: d.pitch, roll: d.roll, vLinear: d.speed, slipScore: d.slip });
      updateRover3DAndCamera();
      if (Math.abs(d.speed) > 0.01) pushTrailPoint(d.x, d.y, d.z);
      break;
    case 'esp32_tof':
      if (Array.isArray(d.dist_mm)) state.tofDistsMm.set(d.dist_mm.slice(0, 64));
      if (Array.isArray(d.status))  state.tofStatus.set(d.status.slice(0, 64));
      if (d.us100_mm !== undefined) state.us100Mm = d.us100_mm;
      break;
    case 'neuma_dual_telemetry':
      state.liveTelemetrySeen = true;
      state.npuClass = d.npu_class; state.npuConf = d.npu_conf; state.npuInferMs = d.npu_ms;
      if (Array.isArray(d.probs)) state.npuProbs = d.probs;
      state.lfCpu = d.lf_cpu; state.lfTemp = d.lf_temp; state.lfRamMb = d.lf_ram_mb;
      state.cobsRxFrames = d.rx_win + d.rx_pose + d.rx_tof;
      state.cobsDrops = d.crc_drops;
      state.zDriftOffset = d.z_drift;
      Object.assign(state, { x: d.x, y: d.y, z: d.z, yaw: d.yaw, pitch: d.pitch, roll: d.roll });
      if (d.num_wheels) state.numWheels = d.num_wheels;
      if (Array.isArray(d.ina_amps)) state.inaAmps = d.ina_amps;
      if (Array.isArray(d.pcnt)) state.pcntTotal = d.pcnt;
      if (Array.isArray(d.v_wheels)) state.vWheels = d.v_wheels;
      if (Array.isArray(d.pwm)) state.pwmPct = d.pwm.map(Math.round);
      if (d.batt_v !== undefined) state.battVolts = d.batt_v;
      if (d.cur_ema !== undefined) state.currentEma = d.cur_ema;
      if (d.rtt_us !== undefined) state.uartRttUs = d.rtt_us;
      if (d.us100_mm !== undefined) state.us100Mm = d.us100_mm;
      updateRover3DAndCamera();
      pushTrailPoint(d.x, d.y, d.z);
      ingestLuckfoxVoxelDeltas(d.cells);
      break;
    case 'rec_status':
      state.isRecording = !!d.recording;
      state.recSamples = d.raw_samples || 0;
      state.recSteerPct = d.steer_pct || 0;
      state.recElapsedS = d.elapsed_s || 0;
      updateRecUi();
      break;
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
  toast('Disconnected — hardware twin active');
});

$('#connectBridgeBtn').addEventListener('click', () => {
  const url = $('#inpWsUrl').value.trim();
  $('#conn-modal').classList.remove('open');
  try {
    if (wsConn) wsConn.close();
    wsConn = new WebSocket(url);
    wsConn.onopen = () => {
      state.wsConnected = true;
      setDriveMode('manual');
      $('#connDot').classList.add('live');
      $('#connText').textContent = `LIVE · ${url.replace('ws://', '')}`;
      toast('Bridge connected — drive set to MANUAL');
      pushCommandToBridge(0);
    };
    wsConn.onclose = () => {
      state.wsConnected = false;
      state.liveTelemetrySeen = false;
      state.isRecording = false;
      $('#connDot').classList.remove('live', 'rec');
      $('#connText').textContent = 'HARDWARE TWIN';
      updateRecUi();
    };
    wsConn.onerror = () => toast('Bridge unreachable — start telemetry_websocket_bridge.py');
    wsConn.onmessage = (ev) => {
      try { handleBridgeMessage(JSON.parse(ev.data)); } catch (err) { console.warn('bridge message error', err); }
    };
  } catch (_) {
    toast('Bridge offline — hardware twin active');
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
  $('#mapPanelToggles').style.visibility = targetId === 'view-map' ? 'visible' : 'hidden';
  if (targetId === 'view-map') requestAnimationFrame(resizeViewport);
}
$$('.nav-tab').forEach((btn) => btn.addEventListener('click', () => switchWorkspace(btn.dataset.ws)));

const mapLayoutEl = $('#mapLayout');
function togglePanel(cls, btnSel) {
  const hidden = mapLayoutEl.classList.toggle(cls);
  $(btnSel).classList.toggle('active', !hidden);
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
    refreshAllVoxelColors();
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
  camera.position.set(state.x, state.y - 0.01, state.z + 4.8);
});
$('#camIsoBtn').addEventListener('click', () => {
  controls.target.set(state.x, state.y, state.z + 0.06);
  camera.position.set(state.x - 1.75, state.y - 2.25, state.z + 1.65);
});
$('#clearMapBtn').addEventListener('click', clearVoxelMap);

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

$('#btnEstop').addEventListener('click', () => {
  setRunState(0);
  setDriveMode('manual');
  if (state.isRecording) sendWsJson({ type: 'rec_pause' });
  pushCommandToBridge(0);
  toast('E-STOP — motors zeroed');
});
$('#btnClearEstop').addEventListener('click', () => {
  pushCommandToBridge(0x5A);
  setRunState(2);
  toast('Sent clear_estop (0x5A) — state PAUSED');
});

function setDriveMode(mode) {
  if (mode === 'sim' && state.wsConnected) {
    toast('Sim auto is disabled on real hardware');
    return;
  }
  state.driveMode = mode;
  $('#btnDriveManual').className = 'ctrl-btn' + (mode === 'manual' ? ' active' : '');
  $('#btnDriveCruise').className = 'ctrl-btn' + (mode === 'cruise' ? ' active' : '');
  $('#btnDriveSim').className    = 'ctrl-btn' + (mode === 'sim'    ? ' active' : '');
  if (mode === 'cruise' && state.runState !== 1) setRunState(1);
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
    state.isRecording = true;
    updateRecUi();
    toast(`Recording ${surfKey} @ ${loc} (${state.targetSpeed.toFixed(2)} m/s)`);
  } else {
    sendWsJson({ type: 'rec_stop_save' });
    setRunState(2);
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

// PLY / CSV
$('#plyInput').addEventListener('change', (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = (ev) => {
    try {
      const geom = new PLYLoader().parse(ev.target.result);
      geom.computeVertexNormals();
      if (importedPlyMesh) { scene.remove(importedPlyMesh); importedPlyMesh.geometry.dispose(); }
      const hasFaces = geom.index !== null && geom.index.count > 0;
      const hasColor = geom.attributes.color !== undefined;
      importedPlyMesh = hasFaces
        ? new THREE.Mesh(geom, new THREE.MeshStandardMaterial({ vertexColors: hasColor, roughness: 0.7, side: THREE.DoubleSide }))
        : new THREE.Points(geom, new THREE.PointsMaterial({ size: 0.04, vertexColors: hasColor }));
      voxelMesh.visible = false;
      scene.add(importedPlyMesh);
      geom.computeBoundingSphere();
      if (geom.boundingSphere) controls.target.copy(geom.boundingSphere.center);
      toast(`Loaded ${file.name} (${geom.attributes.position.count.toLocaleString()} pts)`);
    } catch (err) {
      toast(`Failed to load .ply: ${err.message}`);
    }
  };
  reader.readAsArrayBuffer(file);
  e.target.value = '';
});

function download(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

function exportMappedPly() {
  const lines = [];
  for (let i = 0; i < TOTAL_CELLS; i++) {
    if (!cellVisitedTof[i] && !cellVisitedWheel[i]) continue;
    const gx = i % GRID_DIM, gy = Math.floor(i / GRID_DIM);
    const [r, g, b] = CLASSES[cellClass[i] < 5 ? cellClass[i] : 0].plyRgb;
    lines.push(`${((gx - ORIGIN_IDX + 0.5) * CELL_SIZE).toFixed(4)} ${((gy - ORIGIN_IDX + 0.5) * CELL_SIZE).toFixed(4)} ${cellHeight[i].toFixed(4)} ${r} ${g} ${b}`);
  }
  if (!lines.length) { toast('Map some cells before exporting'); return; }
  const hdr = ['ply', 'format ascii 1.0', `element vertex ${lines.length}`, 'property float x', 'property float y', 'property float z', 'property uchar red', 'property uchar green', 'property uchar blue', 'end_header'].join('\n');
  download(new Blob([`${hdr}\n${lines.join('\n')}\n`], { type: 'text/plain' }), `neuma_5cm_map_${lines.length}cubes.ply`);
  toast(`Exported ${lines.length.toLocaleString()} cells to .PLY`);
}
$('#exportPlyBtn').addEventListener('click', exportMappedPly);
$('#expPlyBtn2').addEventListener('click', exportMappedPly);

$('#expCsvBtn').addEventListener('click', () => {
  const rows = ['grid_x,grid_y,world_x_m,world_y_m,height_m,variance_m2,roughness_g,class_id,confidence'];
  for (let i = 0; i < TOTAL_CELLS; i++) {
    if (!cellVisitedTof[i] && !cellVisitedWheel[i]) continue;
    const gx = i % GRID_DIM, gy = Math.floor(i / GRID_DIM);
    rows.push([gx, gy, ((gx - ORIGIN_IDX + 0.5) * CELL_SIZE).toFixed(4), ((gy - ORIGIN_IDX + 0.5) * CELL_SIZE).toFixed(4), cellHeight[i].toFixed(4), cellVariance[i].toFixed(5), cellRoughness[i].toFixed(4), cellClass[i], cellConf[i].toFixed(3)].join(','));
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
  toast(loopClosureApplied ? 'Loop closure applied' : 'Showing raw odometry loop');
});

// ============================================================================
// 8. CHARTS (colour allowed here; drawn on green surfaces)
// ============================================================================
const CH = {
  grid: 'rgba(255,255,255,0.07)',
  text: 'rgba(255,255,255,0.78)',
  dim:  'rgba(255,255,255,0.14)',
  a: '#4db380', b: '#7aa7d9', c: '#d9a35a', d: '#e5484d',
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

function drawSensorsView() {
  { // Accel
    const { ctx, w, h } = prepCanvas($('#plotImuTime'));
    drawGridLines(ctx, w, h);
    $('#imuRmsSub').textContent = `RMS ${state.accelRms.toFixed(3)} g · ${state.imuTempC.toFixed(1)}°C`;
    [[state.histAx, CH.a, 'ax'], [state.histAy, CH.b, 'ay'], [state.histAz, CH.c, 'az']].forEach(([arr, col, lbl], i) => {
      drawLine(ctx, arr, w, h * 0.5, h * 0.42, col);
      ctx.fillStyle = col; ctx.fillText(lbl, 10 + i * 36, 16);
    });
  }
  { // FFT
    const { ctx, w, h } = prepCanvas($('#plotImuFft'));
    drawGridLines(ctx, w, h);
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
  { // ToF
    const { ctx, w, h } = prepCanvas($('#plotTofGrid'));
    const cw = (w - 16) / 8, ch = (h - 16) / 8;
    let valid = 0;
    ctx.textAlign = 'center';
    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        const i = r * 8 + c, d = state.tofDistsMm[i], st = state.tofStatus[i];
        if (st === 5 || st === 9) valid++;
        const norm = clamp((d - 120) / 600, 0, 1);
        ctx.fillStyle = st === 5 ? `rgba(77,179,128,${0.2 + 0.6 * (1 - norm)})` : 'rgba(251,191,36,0.4)';
        ctx.fillRect(8 + c * cw + 1, 8 + r * ch + 1, cw - 2, ch - 2);
        ctx.fillStyle = '#fff';
        ctx.fillText(`${d}`, 8 + c * cw + cw * 0.5, 8 + r * ch + ch * 0.62);
      }
    }
    ctx.textAlign = 'left';
    $('#tofValidSub').textContent = `${valid}/64 valid`;
  }
  { // Current
    const { ctx, w, h } = prepCanvas($('#plotCurrent'));
    drawGridLines(ctx, w, h);
    $('#inaSub').textContent = `${state.currentEma.toFixed(2)} A · ${(state.currentEma * state.battVolts).toFixed(2)} W`;
    drawLine(ctx, state.histCurrent, w, h - 16, (h - 32) / 3.0, CH.c, 1.8);
  }
  { // PID
    const { ctx, w, h } = prepCanvas($('#plotPid'));
    drawGridLines(ctx, w, h);
    $('#pidSub').textContent = `vL ${state.vLeft.toFixed(2)} vR ${state.vRight.toFixed(2)} · PWM ${state.pwmPct[0]}/${state.pwmPct[1]}%`;
    drawLine(ctx, state.histPidTarget, w, h * 0.72, (h * 0.58) / 0.9, CH.dim.replace('0.14', '0.55'));
    drawLine(ctx, state.histPidActual, w, h * 0.72, (h * 0.58) / 0.9, CH.a, 1.8);
  }
  { // Compass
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
  }
}

function drawNpuView() {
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
  { // Confusion matrix
    const { ctx, w, h } = prepCanvas($('#plotConfMatrix'));
    const mat = [[96, 2, 0, 1, 1], [2, 93, 2, 3, 0], [0, 2, 94, 3, 1], [1, 3, 2, 94, 0], [1, 0, 1, 0, 98]];
    const s = Math.min((w - 56) / 5, (h - 28) / 5);
    const ox = (w - s * 5) / 2, oy = (h - s * 5) / 2;
    ctx.textAlign = 'center';
    for (let r = 0; r < 5; r++) {
      for (let c = 0; c < 5; c++) {
        const v = mat[r][c];
        ctx.fillStyle = r === c ? `rgba(77,179,128,${v / 115})` : `rgba(255,255,255,${v / 70})`;
        ctx.fillRect(ox + c * s, oy + r * s, s - 3, s - 3);
        ctx.fillStyle = r === c ? '#0a0a0a' : '#ededed';
        ctx.fillText(`${v}%`, ox + c * s + (s - 3) / 2, oy + r * s + (s - 3) * 0.58);
      }
    }
    ctx.textAlign = 'left';
  }
  { // Ablation
    const { ctx, w, h } = prepCanvas($('#plotAblation'));
    const bars = [
      ['RF 34-feat', 0.842, 'rgba(255,255,255,0.45)'], ['SVM 34-feat', 0.819, 'rgba(255,255,255,0.45)'],
      ['CNN 3-ch', 0.761, '#2f7a58'], ['CNN 4-ch +Spd', 0.878, '#3d9468'],
      ['CNN 5-ch +Cur', 0.934, CH.a], ['CNN 6-ch +|ωz|', 0.951, CH.b],
    ];
    const rowH = (h - 16) / bars.length;
    bars.forEach(([label, f1, col], i) => {
      const y = 9 + i * rowH;
      ctx.fillStyle = CH.text; ctx.fillText(label, 10, y + 13);
      ctx.fillStyle = CH.dim; ctx.fillRect(112, y + 3, w - 166, 13);
      ctx.fillStyle = col; ctx.fillRect(112, y + 3, (w - 166) * f1, 13);
      ctx.fillStyle = CH.text; ctx.fillText(f1.toFixed(3), w - 46, y + 13);
    });
  }
  { // Loop closure
    const { ctx, w, h } = prepCanvas($('#plotLoopClosure'));
    const pad = 26, sz = Math.min(w, h) - pad * 2, ox = (w - sz) / 2, oy = (h - sz) / 2;
    ctx.strokeStyle = CH.text; ctx.lineWidth = 1.2; ctx.strokeRect(ox, oy, sz, sz);
    ctx.strokeStyle = loopClosureApplied ? CH.a : CH.c; ctx.lineWidth = 2.2;
    const d = loopClosureApplied ? 0 : 18;
    ctx.beginPath();
    ctx.moveTo(ox, oy + sz);
    ctx.lineTo(ox + sz, oy + sz - d * 0.25);
    ctx.lineTo(ox + sz - d * 0.5, oy - d * 0.4);
    ctx.lineTo(ox - d * 0.8, oy + d * 0.6);
    ctx.lineTo(ox + d, oy + sz - d);
    ctx.stroke();
  }
}

// ============================================================================
// 9. MAIN LOOP
// ============================================================================
let lastTime = performance.now();
const text = (sel, v) => { $(sel).textContent = v; };
const signed = (v, d = 2) => `${v >= 0 ? '+' : ''}${v.toFixed(d)}`;

function animate(now) {
  requestAnimationFrame(animate);
  const dt = Math.min(0.05, (now - lastTime) * 0.001);
  lastTime = now;

  try {
    computeWheelCommands(dt);
    if (!state.wsConnected || !state.liveTelemetrySeen) stepHardwareTwin(dt);
    else if (state.runState === 1) state.runElapsedSec += dt;

    if ($('#view-map').classList.contains('active')) {
      controls.update();
      renderer.render(scene, camera);
    }
    updateHud();
  } catch (err) {
    console.error('frame error', err);
  }
}

function updateHud() {
  const is4wd = state.numWheels === 4;
  const power = state.currentEma * state.battVolts;
  const battPct = Math.round(clamp(((state.battVolts - 13.0) / (17.4 - 13.0)) * 100, 0, 100));
  const driveTag = `${is4wd ? '4WD' : '4W2D'} MG310`;

  text('#kpi-esp-cores', driveTag);
  text('#kpi-imu-fifo', `2000 Hz · ${state.imuOvf} OVF`);
  text('#kpi-npu-lat', `${state.npuInferMs.toFixed(2)} ms · INT8`);
  text('#kpi-uart-bw', `30.9 kB/s · ${(state.uartRttUs / 1000).toFixed(2)} ms`);
  text('#kpi-power', `${state.currentEma.toFixed(2)} A · ${power.toFixed(2)} W`);
  text('#kpi-batt', `${state.battVolts.toFixed(2)} V (${battPct}%)`);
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
  text('#l-cobs', `${state.cobsRxFrames.toLocaleString()} / ${state.cobsDrops}`);
  text('#l-cpu', `${Math.round(state.lfCpu)}% · ${Math.round(state.lfTemp)} °C`);
  text('#l-ram', `${state.lfRamMb.toFixed(1)} MB`);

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

  if ($('#view-sensors').classList.contains('active')) drawSensorsView();
  if ($('#view-npu').classList.contains('active'))     drawNpuView();
  if ($('#view-eval').classList.contains('active'))    drawEvalView();
}

requestAnimationFrame(animate);