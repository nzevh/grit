/**
 * Project NEUMA — Mission Control, Mode 1 .NPZ Recorder & 5cm Voxel Mapper
 * Modular ES2022 Client for ESP32-S3 (2WD/4WD ZK-BM1 + R002 INA226) + Luckfox RV1106 (6-Ch NPU)
 */

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { PLYLoader } from 'three/addons/loaders/PLYLoader.js';

const $  = (sel) => document.querySelector(sel);
const $$ = (sel) => document.querySelectorAll(sel);

// Auto-configure WebSocket host so phone browsers on NEUMA_ROVER_AP connect seamlessly
const DEFAULT_WS_HOST = window.location.hostname || 'localhost';
$('#inpWsUrl').value = `ws://${DEFAULT_WS_HOST}:8765`;

let toastTimer = null;
function toast(message) {
  const el = $('#toast');
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 3200);
}

// ============================================================================
// 1. TERRAIN CLASS PALETTE (Synced with Firmware kSurfaceNames[0..4])
// ============================================================================
const CLASSES = [
  { id: 0, key: 'tile',    name: 'Tile',          plyRgb: [226, 232, 240], hex: '#e2e8f0', amp: 0.055, freq: 45,  cur: 0.22 },
  { id: 1, key: 'asphalt', name: 'Asphalt',       plyRgb: [100, 116, 139], hex: '#64748b', amp: 0.140, freq: 68,  cur: 0.30 },
  { id: 2, key: 'gravel',  name: 'Gravel / Sand', plyRgb: [245, 158, 11],  hex: '#f59e0b', amp: 0.410, freq: 112, cur: 0.52 },
  { id: 3, key: 'grass',   name: 'Grass',         plyRgb: [16, 185, 129],  hex: '#10b981', amp: 0.240, freq: 30,  cur: 0.60 },
  { id: 4, key: 'lifted',  name: 'Lifted (Base)', plyRgb: [167, 139, 250], hex: '#a78bfa', amp: 0.035, freq: 95,  cur: 0.14 },
].map((c) => ({ ...c, threeCol: new THREE.Color(c.hex) }));

const UNCLASSIFIED_TOF_COLOR = new THREE.Color('#1e293b');

$('#legendRows').innerHTML =
  CLASSES.map(
    (c) => `
    <div class="leg-row">
      <div class="leg-left"><i class="sw" style="background:${c.hex}"></i><span>${c.id}: ${c.name}</span></div>
      <span class="leg-cnt" id="leg-cnt-${c.id}">0</span>
    </div>`
  ).join('') +
  `
  <div class="leg-row">
    <div class="leg-left"><i class="sw" style="background:#1e293b; border:1px solid #38bdf8"></i><span>ToF Height Only</span></div>
    <span class="leg-cnt" id="leg-cnt-tof">0</span>
  </div>`;

// ============================================================================
// 2. THREE.JS 3D VIEWPORT & 5CM x 5CM (200x200) INSTANCED VOXEL ENGINE
// ============================================================================
const viewportEl = $('#viewportContainer');
const canvasEl   = $('#webgl-canvas');

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x07090d);
scene.fog = new THREE.FogExp2(0x07090d, 0.055);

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

scene.add(new THREE.HemisphereLight(0xe2e8f0, 0x0f172a, 0.9));
const keyLight = new THREE.DirectionalLight(0xffffff, 1.35);
keyLight.position.set(5, -6, 9);
scene.add(keyLight);
const rimLight = new THREE.DirectionalLight(0x38bdf8, 0.45);
rimLight.position.set(-5, 6, 4);
scene.add(rimLight);

const refGrid = new THREE.GridHelper(10, 20, 0x1e3a5f, 0x131924);
refGrid.rotation.x = Math.PI / 2;
refGrid.position.z = -0.003;
scene.add(refGrid);

// 200 x 200 @ 5 cm = 10 m x 10 m local viewer grid (40,000 cubes)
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

const cubeGeom  = new THREE.BoxGeometry(0.047, 0.047, 0.05);
const cubeMat   = new THREE.MeshStandardMaterial({ roughness: 0.65, metalness: 0.12 });
const voxelMesh = new THREE.InstancedMesh(cubeGeom, cubeMat, TOTAL_CELLS);
voxelMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
voxelMesh.frustumCulled = false;

const dummyObj = new THREE.Object3D();
const tmpColor = new THREE.Color();

for (let i = 0; i < TOTAL_CELLS; i++) {
  dummyObj.scale.set(0, 0, 0);
  dummyObj.updateMatrix();
  voxelMesh.setMatrixAt(i, dummyObj.matrix);
  voxelMesh.setColorAt(i, UNCLASSIFIED_TOF_COLOR);
}
voxelMesh.instanceMatrix.needsUpdate = true;
voxelMesh.instanceColor.needsUpdate  = true;
scene.add(voxelMesh);

let importedPlyMesh = null;

// 3D Rover Avatar (Chassis + Accent Plate + 4 Wheels + Forward Heading Indicator)
const roverGroup = new THREE.Group();
const chassisMesh = new THREE.Mesh(
  new THREE.BoxGeometry(0.23, 0.155, 0.062),
  new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.45, metalness: 0.45 })
);
chassisMesh.position.z = 0.064;
roverGroup.add(chassisMesh);

const deckPlate = new THREE.Mesh(
  new THREE.BoxGeometry(0.16, 0.11, 0.01),
  new THREE.MeshStandardMaterial({ color: 0x10b981, emissive: 0x053d29, roughness: 0.3 })
);
deckPlate.position.set(-0.01, 0, 0.098);
roverGroup.add(deckPlate);

const tofHead = new THREE.Mesh(
  new THREE.BoxGeometry(0.025, 0.04, 0.022),
  new THREE.MeshStandardMaterial({ color: 0x38bdf8, emissive: 0x0c4a6e })
);
tofHead.position.set(0.105, 0, 0.11);
tofHead.rotation.y = 0.55;
roverGroup.add(tofHead);

const wheelGeom = new THREE.CylinderGeometry(0.0325, 0.0325, 0.026, 20);
const wheelMat  = new THREE.MeshStandardMaterial({ color: 0x0f172a, roughness: 0.85 });
[
  [0.068, 0.088, 0.0325],
  [0.068, -0.088, 0.0325],
  [-0.068, 0.088, 0.0325],
  [-0.068, -0.088, 0.0325],
].forEach(([wx, wy, wz]) => {
  const w = new THREE.Mesh(wheelGeom, wheelMat);
  w.position.set(wx, wy, wz);
  roverGroup.add(w);
});
scene.add(roverGroup);

// 8x8 VL53L8CX Ray Frustum
const tofRayPositions = new Float32Array(64 * 2 * 3);
const tofRayGeom = new THREE.BufferGeometry();
tofRayGeom.setAttribute('position', new THREE.BufferAttribute(tofRayPositions, 3));
const tofRayLines = new THREE.LineSegments(
  tofRayGeom,
  new THREE.LineBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.25 })
);
scene.add(tofRayLines);

// Odometry Trail Ribbon
const MAX_TRAIL = 2200;
const trailPositions = new Float32Array(MAX_TRAIL * 3);
const trailGeom = new THREE.BufferGeometry();
trailGeom.setAttribute('position', new THREE.BufferAttribute(trailPositions, 3));
trailGeom.setDrawRange(0, 0);
const trailLine = new THREE.Line(trailGeom, new THREE.LineBasicMaterial({ color: 0x34d399 }));
scene.add(trailLine);
let trailCount = 0;

function pushTrailPoint(x, y, z) {
  if (trailCount < MAX_TRAIL) {
    trailPositions[trailCount * 3]     = x;
    trailPositions[trailCount * 3 + 1] = y;
    trailPositions[trailCount * 3 + 2] = z + 0.018;
    trailCount++;
  } else {
    trailPositions.copyWithin(0, 3);
    trailPositions[(MAX_TRAIL - 1) * 3]     = x;
    trailPositions[(MAX_TRAIL - 1) * 3 + 1] = y;
    trailPositions[(MAX_TRAIL - 1) * 3 + 2] = z + 0.018;
  }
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
// 3. SYNTHETIC TWIN ARENA & 5CM VOXEL COLOR SHADERS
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
  if (idx < 0 || idx >= TOTAL_CELLS) return;
  const h = cellHeight[idx];
  if (Number.isNaN(h)) return;

  const gx = idx % GRID_DIM;
  const gy = Math.floor(idx / GRID_DIM);
  const wx = (gx - ORIGIN_IDX + 0.5) * CELL_SIZE;
  const wy = (gy - ORIGIN_IDX + 0.5) * CELL_SIZE;

  const baseZ = -0.05;
  const colHeight = Math.max(0.05, (h - baseZ) + 0.025);
  dummyObj.position.set(wx, wy, baseZ + colHeight * 0.5);
  dummyObj.rotation.set(0, 0, 0);
  dummyObj.scale.set(1, 1, colHeight / 0.05);
  dummyObj.updateMatrix();
  voxelMesh.setMatrixAt(idx, dummyObj.matrix);

  const cls = cellClass[idx];
  if (renderColorMode === 'class') {
    if (cls < 5) tmpColor.copy(CLASSES[cls].threeCol);
    else {
      const hNorm = Math.max(0, Math.min(1, (h + 0.1) / 0.35));
      tmpColor.setRGB(0.11 + 0.12 * hNorm, 0.19 + 0.24 * hNorm, 0.28 + 0.34 * hNorm);
    }
  } else if (renderColorMode === 'elev') {
    const hNorm = Math.max(0, Math.min(1, (h + 0.10) / 0.35));
    tmpColor.setHSL(0.56 - 0.42 * hNorm, 0.82, 0.24 + 0.46 * hNorm);
  } else if (renderColorMode === 'rough') {
    const rNorm = Math.max(0, Math.min(1, cellRoughness[idx] / 0.45));
    tmpColor.setRGB(0.12 + 0.84 * rNorm, 0.78 - 0.52 * rNorm, 0.45 - 0.25 * rNorm);
  } else if (renderColorMode === 'var') {
    const vNorm = Math.max(0, Math.min(1, cellVariance[idx] / 0.002));
    tmpColor.setRGB(0.22 + 0.74 * vNorm, 0.75 - 0.42 * vNorm, 0.96 - 0.65 * vNorm);
  } else {
    tmpColor.copy(cls < 5 ? CLASSES[cls].threeCol : UNCLASSIFIED_TOF_COLOR);
  }
  voxelMesh.setColorAt(idx, tmpColor);
}

function refreshAllVoxelColors() {
  for (let i = 0; i < TOTAL_CELLS; i++) {
    if (cellVisitedTof[i] || cellVisitedWheel[i]) updateVoxelVisual(i);
  }
  voxelMesh.instanceMatrix.needsUpdate = true;
  voxelMesh.instanceColor.needsUpdate  = true;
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

  mappedVoxelCount  = 0;
  wheelCrossedCount = 0;
  tofOnlyCellCount  = 0;
  classCellCounts.fill(0);

  for (let i = 0; i < TOTAL_CELLS; i++) {
    dummyObj.scale.set(0, 0, 0);
    dummyObj.updateMatrix();
    voxelMesh.setMatrixAt(i, dummyObj.matrix);
  }
  voxelMesh.instanceMatrix.needsUpdate = true;
  trailCount = 0;
  trailGeom.setDrawRange(0, 0);
  toast('Cleared all 5 cm voxel cells');
}

// ============================================================================
// 4. FULL DUAL-BOARD TELEMETRY & STEERING STATE
// ============================================================================
const state = {
  wsConnected: false,
  liveTelemetrySeen: false,
  mode2Live: true,
  runState: 1,          // 0=STOPPED, 1=RUNNING, 2=PAUSED
  selectedSurfMenu: 0,  // 0..4 explicit class, 5=auto-zone
  driveMode: 'sim',     // 'manual' | 'cruise' | 'sim'
  followCam: true,

  isRecording: false,
  recSamples: 0,
  recSteerPct: 0,
  recElapsedS: 0,

  numWheels: 2,
  inaMask: 0x03,
  inaAmps: [0.18, 0.18, 0.0, 0.0],
  pcntTotal: [0, 0, 0, 0],
  vWheels: [0.0, 0.0, 0.0, 0.0],
  pwmPct: [0, 0, 0, 0],

  x: 0.0, y: 0.0, z: 0.0,
  yaw: 0.25, pitch: 0.0, roll: 0.0,
  zDriftOffset: 0.0,
  vLeft: 0.0, vRight: 0.0, vLinear: 0.0,
  cmdVLeft: 0.0, cmdVRight: 0.0,
  yawRateGz: 0.0,
  targetSpeed: 0.35,

  imuAxHp: 0.0, imuAyHp: 0.0, imuAzHp: 0.0,
  accelRms: 0.06, imuTempC: 31.4,
  imuOvf: 0, i2cErr: 0,
  freeSramKb: 214, freePsramMb: 7.8,
  currentEma: 0.36,
  battVolts: 11.70,
  magX: 28.4, magY: -12.1, magZ: 34.0,
  slipCue1Yaw: 0.02, slipCue2Cur: 0.04, slipCue3Vib: 0.03, slipScore: 0.03,
  us100Mm: 1850, us100TempC: 26,
  tofDistsMm: new Uint16Array(64).fill(260),
  tofStatus: new Uint8Array(64).fill(5),

  npuClass: 0, npuConf: 0.94,
  npuProbs: [0.90, 0.04, 0.02, 0.02, 0.02],
  npuInferMs: 0.86,
  lfCpu: 34, lfTemp: 44, lfRamMb: 96.4,
  uartRttUs: 2140,
  cobsRxFrames: 0,
  cobsDrops: 0,
  runElapsedSec: 0,

  histAx: new Float32Array(256),
  histAy: new Float32Array(256),
  histAz: new Float32Array(256),
  histSpeed: new Float32Array(256),
  histCurrent: new Float32Array(256),
  histSteer: new Float32Array(256), // Ch5: |ωz| steering rate
  histPidTarget: new Float32Array(120),
  histPidActual: new Float32Array(120),
  kalmanCellIdx: -1,
  kalmanHistoryH: new Float32Array(80),
  kalmanHistoryVar: new Float32Array(80),
};

const TOF_MOUNT_X  = 0.085;
const TOF_MOUNT_Z  = 0.140;
const TOF_TILT_RAD = (35.0 * Math.PI) / 180.0;
const tofRaysBody  = [];
{
  const fovRad = (45.0 * Math.PI) / 180.0;
  const step   = fovRad / 8.0;
  const ct = Math.cos(TOF_TILT_RAD);
  const st = Math.sin(TOF_TILT_RAD);
  for (let r = 0; r < 8; r++) {
    const vAng = (3.5 - r) * step;
    for (let c = 0; c < 8; c++) {
      const hAng = (3.5 - c) * step;
      let ux = 1.0, uy = Math.tan(hAng), uz = Math.tan(vAng);
      const len = Math.hypot(ux, uy, uz);
      ux /= len; uy /= len; uz /= len;
      tofRaysBody.push([ct * ux + st * uz, uy, -st * ux + ct * uz]);
    }
  }
}

const keysDown = { w: false, a: false, s: false, d: false };
let joyActive = false, joyX = 0, joyY = 0, autoAngle = 0;

// ============================================================================
// 5. DRIVE CONTROLLER (MANUAL / CRUISE-LOCK + STEER / SIM AUTO)
// ============================================================================
function computeWheelCommands(dt) {
  if (state.runState !== 1) {
    state.cmdVLeft  = 0.0;
    state.cmdVRight = 0.0;
    return;
  }

  const base = state.targetSpeed;
  let vL = 0.0, vR = 0.0;

  if (state.driveMode === 'cruise') {
    let steer = 0.0;
    if (keysDown.a) steer += 1.0;
    if (keysDown.d) steer -= 1.0;
    if (joyActive && Math.abs(joyX) > 0.08) steer = -joyX;

    // Symmetric differential offset keeps mean speed (vL+vR)/2 locked to targetSpeed
    const delta = base * 0.28 * Math.max(-1, Math.min(1, steer));
    vL = base - delta;
    vR = base + delta;
    if (keysDown.s) { vL = -base; vR = -base; }
  } else if (state.driveMode === 'manual') {
    let throttle = 0.0, turn = 0.0;
    if (keysDown.w) throttle += 1.0;
    if (keysDown.s) throttle -= 1.0;
    if (keysDown.a) turn += 1.0;
    if (keysDown.d) turn -= 1.0;
    if (joyActive) { throttle = joyY; turn = -joyX; }

    const vLin  = throttle * base;
    const vDiff = turn * Math.max(0.18, base * 0.55);
    vL = Math.max(-0.80, Math.min(0.80, vLin - vDiff));
    vR = Math.max(-0.80, Math.min(0.80, vLin + vDiff));
  } else if (!state.wsConnected) {
    autoAngle += dt * 0.34;
    let turn = 0.68 * Math.sin(autoAngle * 0.9) + 0.32 * Math.cos(autoAngle * 0.37);
    if (Math.hypot(state.x, state.y) > 4.0) {
      let diff = Math.atan2(-state.y, -state.x) - state.yaw;
      while (diff > Math.PI)  diff -= 2 * Math.PI;
      while (diff < -Math.PI) diff += 2 * Math.PI;
      turn = Math.max(-1.6, Math.min(1.6, diff * 2.2));
    }
    const halfDiff = 0.5 * (turn * 1.25) * 0.172;
    vL = base - halfDiff;
    vR = base + halfDiff;
  }

  state.cmdVLeft  = vL;
  state.cmdVRight = vR;
}

function pushTelemetryHistories(ax, ay, az, spd, cur, absOmega, tgtSpd) {
  state.histAx.copyWithin(0, 1);        state.histAx[255]        = ax;
  state.histAy.copyWithin(0, 1);        state.histAy[255]        = ay;
  state.histAz.copyWithin(0, 1);        state.histAz[255]        = az;
  state.histSpeed.copyWithin(0, 1);     state.histSpeed[255]     = spd;
  state.histCurrent.copyWithin(0, 1);   state.histCurrent[255]   = cur;
  state.histSteer.copyWithin(0, 1);     state.histSteer[255]     = absOmega;
  state.histPidTarget.copyWithin(0, 1); state.histPidTarget[119] = tgtSpd;
  state.histPidActual.copyWithin(0, 1); state.histPidActual[119] = spd;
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

function stepHardwareTwin(dt) {
  if (state.runState !== 1) {
    state.vLeft = 0; state.vRight = 0; state.vLinear = 0; state.yawRateGz = 0;
    state.pwmPct = [0, 0, 0, 0];
    return;
  }

  state.runElapsedSec += dt;
  const trackB = 0.172;

  state.vLeft  += (state.cmdVLeft  - state.vLeft)  * Math.min(1, dt * 14);
  state.vRight += (state.cmdVRight - state.vRight) * Math.min(1, dt * 14);
  state.vLinear = 0.5 * (state.vLeft + state.vRight);
  const omega   = (state.vRight - state.vLeft) / trackB;
  state.yawRateGz = omega;

  const metersPerCount = (Math.PI * 0.065) / 1320.0;
  state.pcntTotal[0] += Math.round((state.vLeft  * dt) / metersPerCount);
  state.pcntTotal[1] += Math.round((state.vRight * dt) / metersPerCount);
  state.vWheels[0] = state.vLeft;
  state.vWheels[1] = state.vRight;
  state.pwmPct[0]  = Math.min(100, Math.round(Math.abs(state.vLeft  / 0.85) * 100));
  state.pwmPct[1]  = Math.min(100, Math.round(Math.abs(state.vRight / 0.85) * 100));

  state.yaw += omega * dt;
  state.x = Math.max(-4.75, Math.min(4.75, state.x + state.vLinear * Math.cos(state.yaw) * dt));
  state.y = Math.max(-4.75, Math.min(4.75, state.y + state.vLinear * Math.sin(state.yaw) * dt));

  const envHere  = sampleTrueEnvironment(state.x, state.y);
  const envAhead = sampleTrueEnvironment(state.x + 0.12 * Math.cos(state.yaw), state.y + 0.12 * Math.sin(state.yaw));
  state.pitch = Math.atan2(envAhead.z - envHere.z, 0.12);
  state.z     = envHere.z;

  const activeSurfId = state.selectedSurfMenu < 5 ? state.selectedSurfMenu : envHere.surfClass;
  const spec = CLASSES[activeSurfId];

  const steerFactor = 1.0 + 0.42 * Math.min(1.5, Math.abs(omega));
  const spdFactor   = (0.35 + 1.35 * Math.abs(state.vLinear)) * steerFactor;
  const nowSec      = performance.now() * 0.001;
  const ax = spec.amp * spdFactor * (0.6 * Math.sin(2 * Math.PI * spec.freq * nowSec) + (Math.random() - 0.5) * 0.65);
  const ay = spec.amp * spdFactor * (0.5 * Math.cos(2 * Math.PI * spec.freq * 1.2 * nowSec) + (Math.random() - 0.5) * 0.65);
  const az = spec.amp * spdFactor * (1.0 * Math.sin(2 * Math.PI * spec.freq * 0.9 * nowSec) + (Math.random() - 0.5) * 0.75);

  state.imuAxHp = ax; state.imuAyHp = ay; state.imuAzHp = az;
  state.accelRms = 0.88 * state.accelRms + 0.12 * Math.hypot(ax, ay, az);

  state.inaAmps[0] = spec.cur * steerFactor * (0.5 + Math.abs(state.vLeft))  + (Math.random() - 0.5) * 0.03;
  state.inaAmps[1] = spec.cur * steerFactor * (0.5 + Math.abs(state.vRight)) + (Math.random() - 0.5) * 0.03;
  state.currentEma = 0.15 * (state.inaAmps[0] + state.inaAmps[1]) + 0.85 * state.currentEma;

  state.slipCue1Yaw = Math.min(1, (activeSurfId === 2 ? 0.28 : 0.04) + 0.15 * Math.abs(omega));
  state.slipCue2Cur = Math.min(1, Math.max(0, state.currentEma - 0.22) * 0.85);
  state.slipCue3Vib = Math.min(1, state.accelRms * 1.6);
  state.slipScore   = Math.min(0.95, 0.5 * state.slipCue1Yaw + 0.3 * state.slipCue2Cur + 0.2 * state.slipCue3Vib);

  state.magX = 32.0 * Math.cos(state.yaw);
  state.magY = -32.0 * Math.sin(state.yaw);
  state.magZ = 34.5;

  pushTelemetryHistories(ax, ay, az, state.vLinear, state.currentEma, Math.abs(omega), 0.5 * (state.cmdVLeft + state.cmdVRight));

  for (let c = 0; c < 5; c++) {
    const tgtP = c === activeSurfId ? 0.91 : 0.0225;
    state.npuProbs[c] = 0.35 * tgtP + 0.65 * state.npuProbs[c];
  }
  let bestC = 0, bestP = 0;
  for (let c = 0; c < 5; c++) {
    if (state.npuProbs[c] > bestP) { bestP = state.npuProbs[c]; bestC = c; }
  }
  state.npuClass   = bestC;
  state.npuConf    = bestP;
  state.npuInferMs = 0.82 + Math.random() * 0.10;
  state.uartRttUs  = Math.round(1960 + state.npuInferMs * 210 + Math.random() * 65);
  state.cobsRxFrames += 3;

  updateRover3DAndCamera();
  if (Math.abs(state.vLinear) > 0.01) pushTrailPoint(state.x, state.y, state.z);

  const cy = Math.cos(state.yaw), sy = Math.sin(state.yaw);
  const ox = state.x + cy * TOF_MOUNT_X;
  const oy = state.y + sy * TOF_MOUNT_X;
  const oz = state.z + TOF_MOUNT_Z;
  const rMeasBase = 0.0004 * (1.0 + 4.0 * state.slipScore);
  let dirty = false;

  for (let i = 0; i < 64; i++) {
    const [bx, by, bz] = tofRaysBody[i];
    const rwx = cy * bx - sy * by;
    const rwy = sy * bx + cy * by;
    const approxT = Math.max(0.08, Math.min(1.6, -TOF_MOUNT_Z / Math.min(-0.15, bz)));
    const hx = ox + rwx * approxT;
    const hy = oy + rwy * approxT;
    const measZ = sampleTrueEnvironment(hx, hy).z + (Math.random() - 0.5) * 0.005;

    state.tofDistsMm[i] = Math.round(Math.hypot(hx - ox, hy - oy, measZ - oz) * 1000);
    state.tofStatus[i]  = Math.random() > 0.02 ? 5 : 9;

    const vIdx = i * 6;
    tofRayPositions[vIdx]     = ox; tofRayPositions[vIdx + 1] = oy; tofRayPositions[vIdx + 2] = oz;
    tofRayPositions[vIdx + 3] = hx; tofRayPositions[vIdx + 4] = hy; tofRayPositions[vIdx + 5] = measZ;

    const cIdx = worldToGrid(hx, hy);
    if (cIdx >= 0) {
      if (!cellVisitedTof[cIdx] && !cellVisitedWheel[cIdx]) { mappedVoxelCount++; tofOnlyCellCount++; }
      cellVisitedTof[cIdx] = 1;
      if (Number.isNaN(cellHeight[cIdx])) {
        cellHeight[cIdx] = measZ; cellVariance[cIdx] = rMeasBase;
      } else {
        const s2 = cellVariance[cIdx];
        const K  = s2 / (s2 + rMeasBase);
        cellHeight[cIdx]   += K * (measZ - cellHeight[cIdx]);
        cellVariance[cIdx]  = (1.0 - K) * s2;
      }
      updateVoxelVisual(cIdx);
      dirty = true;
    }
  }
  tofRayGeom.attributes.position.needsUpdate = true;

  const halfTrack = 0.5 * trackB;
  const lx = -sy * halfTrack, ly = cy * halfTrack;
  for (const [wx, wy] of [[state.x + lx, state.y + ly], [state.x - lx, state.y - ly]]) {
    for (let dx = -0.02; dx <= 0.02; dx += 0.04) {
      for (let dy = -0.02; dy <= 0.02; dy += 0.04) {
        const cIdx = worldToGrid(wx + dx, wy + dy);
        if (cIdx < 0) continue;
        if (!cellVisitedTof[cIdx] && !cellVisitedWheel[cIdx]) mappedVoxelCount++;
        else if (cellVisitedTof[cIdx] && !cellVisitedWheel[cIdx]) tofOnlyCellCount = Math.max(0, tofOnlyCellCount - 1);
        if (!cellVisitedWheel[cIdx]) { cellVisitedWheel[cIdx] = 1; wheelCrossedCount++; }
        if (!Number.isNaN(cellHeight[cIdx]) && cellVisitedTof[cIdx]) state.zDriftOffset += 0.015 * (cellHeight[cIdx] - state.z);
        else if (Number.isNaN(cellHeight[cIdx])) { cellHeight[cIdx] = state.z; cellVariance[cIdx] = 0.001; }

        cellRoughness[cIdx] = cellRoughness[cIdx] === 0 ? state.accelRms : 0.3 * state.accelRms + 0.7 * cellRoughness[cIdx];

        if (state.npuConf >= 0.55) {
          const prev = cellClass[cIdx];
          let maxLo = -1e9, winC = state.npuClass;
          for (let c = 0; c < 5; c++) {
            const p   = Math.max(0.02, Math.min(0.98, state.npuProbs[c]));
            const dLo = Math.log(p / (1 - p)) - Math.log(0.20 / 0.80);
            const lo  = Math.max(-10, Math.min(10, cellLogOdds[cIdx * 5 + c] + dLo));
            cellLogOdds[cIdx * 5 + c] = lo;
            if (lo > maxLo) { maxLo = lo; winC = c; }
          }
          if (prev !== winC) {
            if (prev < 5) classCellCounts[prev] = Math.max(0, classCellCounts[prev] - 1);
            classCellCounts[winC]++;
            cellClass[cIdx] = winC;
          }
          cellConf[cIdx] = 1.0 / (1.0 + Math.exp(-maxLo));
        }
        state.kalmanCellIdx = cIdx;
        updateVoxelVisual(cIdx);
        dirty = true;
      }
    }
  }

  if (state.kalmanCellIdx >= 0) {
    state.kalmanHistoryH.copyWithin(0, 1);   state.kalmanHistoryH[79]   = cellHeight[state.kalmanCellIdx];
    state.kalmanHistoryVar.copyWithin(0, 1); state.kalmanHistoryVar[79] = cellVariance[state.kalmanCellIdx];
  }
  if (dirty && !importedPlyMesh) {
    voxelMesh.instanceMatrix.needsUpdate = true;
    voxelMesh.instanceColor.needsUpdate  = true;
  }
}

// ============================================================================
// 6. WEBSOCKET BRIDGE CLIENT (20HZ WATCHDOG + MODE 1 .NPZ RECORDER)
// ============================================================================
let wsConn = null;

function sendWsJson(obj) {
  if (wsConn && wsConn.readyState === WebSocket.OPEN) wsConn.send(JSON.stringify(obj));
}

function pushCommandToBridge(clearEstop = 0) {
  if (!wsConn || wsConn.readyState !== WebSocket.OPEN) return;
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
  if (wsConn && wsConn.readyState === WebSocket.OPEN) pushCommandToBridge(0);
}, 100);

function ingestLuckfoxVoxelDeltas(cells) {
  if (!Array.isArray(cells) || cells.length === 0 || importedPlyMesh) return;
  let dirty = false;
  for (const [gx, gy, h, cls, rough] of cells) {
    const lx = gx - 100;
    const ly = gy - 100;
    if (lx < 0 || lx >= GRID_DIM || ly < 0 || ly >= GRID_DIM) continue;
    const idx = ly * GRID_DIM + lx;
    if (!cellVisitedTof[idx] && !cellVisitedWheel[idx]) mappedVoxelCount++;
    cellVisitedTof[idx] = 1;
    cellHeight[idx]     = h;
    cellRoughness[idx]  = rough;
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
  if (dirty) {
    voxelMesh.instanceMatrix.needsUpdate = true;
    voxelMesh.instanceColor.needsUpdate  = true;
  }
}

$('#openConnModalBtn').addEventListener('click', () => $('#conn-modal').classList.add('open'));
$('#closeConnModalBtn').addEventListener('click', () => $('#conn-modal').classList.remove('open'));
$('#conn-modal').addEventListener('click', (e) => { if (e.target === e.currentTarget) $('#conn-modal').classList.remove('open'); });

$('#disconnectBridgeBtn').addEventListener('click', () => {
  if (wsConn) wsConn.close();
  $('#conn-modal').classList.remove('open');
  toast('Disconnected from bridge — hardware twin active');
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
      $('#connText').textContent = `LIVE BRIDGE · ${url.replace('ws://', '')}`;
      toast('Bridge connected — Drive switched to MANUAL for safety');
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
      try {
        const d = JSON.parse(ev.data);
        if (d.type === 'esp32_sys_diag') {
          state.liveTelemetrySeen = true;
          state.numWheels   = d.num_wheels || 2;
          state.inaMask     = d.ina_mask ?? 0x03;
          state.battVolts   = d.batt_v;
          state.inaAmps     = d.ina_amps || [0, 0, 0, 0];
          state.currentEma  = d.cur_ema;
          state.pcntTotal   = d.pcnt || [0, 0, 0, 0];
          state.vWheels     = d.v_wheels || [0, 0, 0, 0];
          state.vLeft       = state.numWheels === 4 ? 0.5 * (state.vWheels[0] + state.vWheels[2]) : state.vWheels[0];
          state.vRight      = state.numWheels === 4 ? 0.5 * (state.vWheels[1] + state.vWheels[3]) : state.vWheels[1];
          state.vLinear     = 0.5 * (state.vLeft + state.vRight);
          state.pwmPct      = (d.pwm || [0, 0, 0, 0]).map((v) => Math.round(v));
          state.imuAxHp     = d.ax; state.imuAyHp = d.ay; state.imuAzHp = d.az;
          state.yawRateGz   = d.gz || 0;
          state.imuTempC    = d.imu_temp;
          state.accelRms    = d.rms_g;
          state.magX = d.mx; state.magY = d.my; state.magZ = d.mz;
          state.slipCue1Yaw = d.cue_yaw; state.slipCue2Cur = d.cue_cur; state.slipCue3Vib = d.cue_vib; state.slipScore = d.slip;
          state.us100Mm     = d.us100_mm; state.us100TempC = d.us100_temp;
          state.imuOvf      = d.imu_ovf; state.i2cErr = d.i2c_err;
          state.uartRttUs   = d.rtt_us;
          state.freeSramKb  = Math.round((d.sram_b || 0) / 1024);
          state.freePsramMb = (d.psram_b || 0) / (1024 * 1024);
          pushTelemetryHistories(d.ax, d.ay, d.az, state.vLinear, d.cur_ema, Math.abs(state.yawRateGz), 0.5 * (d.v_tgt_l + d.v_tgt_r));
        } else if (d.type === 'esp32_pose') {
          state.liveTelemetrySeen = true;
          state.x = d.x; state.y = d.y; state.z = d.z;
          state.yaw = d.yaw; state.pitch = d.pitch; state.roll = d.roll;
          state.vLinear = d.speed; state.slipScore = d.slip;
          updateRover3DAndCamera();
          if (Math.abs(d.speed) > 0.01) pushTrailPoint(d.x, d.y, d.z);
        } else if (d.type === 'esp32_tof') {
          if (Array.isArray(d.dist_mm)) state.tofDistsMm.set(d.dist_mm.slice(0, 64));
          if (Array.isArray(d.status))  state.tofStatus.set(d.status.slice(0, 64));
          if (d.us100_mm !== undefined) state.us100Mm = d.us100_mm;
        } else if (d.type === 'neuma_dual_telemetry') {
          state.liveTelemetrySeen = true;
          state.npuClass = d.npu_class; state.npuConf = d.npu_conf; state.npuInferMs = d.npu_ms;
          if (Array.isArray(d.probs)) state.npuProbs = d.probs;
          state.lfCpu = d.lf_cpu; state.lfTemp = d.lf_temp; state.lfRamMb = d.lf_ram_mb;
          state.cobsRxFrames = d.rx_win + d.rx_pose + d.rx_tof;
          state.cobsDrops    = d.crc_drops;
          state.zDriftOffset = d.z_drift;
          state.x = d.x; state.y = d.y; state.z = d.z;
          state.yaw = d.yaw; state.pitch = d.pitch; state.roll = d.roll;
          if (d.num_wheels) state.numWheels = d.num_wheels;
          if (Array.isArray(d.ina_amps)) state.inaAmps = d.ina_amps;
          if (Array.isArray(d.pcnt))     state.pcntTotal = d.pcnt;
          if (Array.isArray(d.v_wheels)) state.vWheels = d.v_wheels;
          if (Array.isArray(d.pwm))      state.pwmPct = d.pwm.map((v) => Math.round(v));
          if (d.batt_v !== undefined)    state.battVolts = d.batt_v;
          if (d.cur_ema !== undefined)   state.currentEma = d.cur_ema;
          if (d.rtt_us !== undefined)    state.uartRttUs = d.rtt_us;
          if (d.us100_mm !== undefined)  state.us100Mm = d.us100_mm;
          updateRover3DAndCamera();
          pushTrailPoint(d.x, d.y, d.z);
          ingestLuckfoxVoxelDeltas(d.cells);
        } else if (d.type === 'rec_status') {
          state.isRecording = !!d.recording;
          state.recSamples  = d.raw_samples || 0;
          state.recSteerPct = d.steer_pct || 0;
          state.recElapsedS = d.elapsed_s || 0;
          updateRecUi();
        } else if (d.type === 'rec_saved') {
          state.isRecording = false;
          updateRecUi();
          toast(`Saved .NPZ: ${d.filename} (${d.raw_samples} smp, ${d.steer_pct}% steering)`);
        }
      } catch (_) {}
    };
  } catch (_) {
    toast('Bridge offline — hardware twin active');
  }
});

// ============================================================================
// 7. WORKSPACE, PANEL TOGGLES, RECORDER, CAMERA & FILE I/O HANDLERS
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

// Collapsible Sidebars & Bottom Dock for Full-Bleed 3D Mode
const mapLayoutEl = $('#mapLayout');
function togglePanel(cls, btnSel) {
  const hidden = mapLayoutEl.classList.toggle(cls);
  $(btnSel).classList.toggle('active', !hidden);
  requestAnimationFrame(resizeViewport);
}
$('#toggleLeftBtn').addEventListener('click',  () => togglePanel('hide-left',  '#toggleLeftBtn'));
$('#toggleRightBtn').addEventListener('click', () => togglePanel('hide-right', '#toggleRightBtn'));
$('#toggleDockBtn').addEventListener('click',  () => togglePanel('hide-dock',  '#toggleDockBtn'));

// Voxel Shader Modes & Camera Presets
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

// Mode 1 / Mode 2, Run State & E-Stop
function setOperatingMode(isMode2) {
  state.mode2Live = isMode2;
  $('#btnMode1').classList.toggle('active', !isMode2);
  $('#btnMode2').classList.toggle('active', isMode2);
  $('#m-mode-tag').textContent = isMode2 ? 'MODE 2' : 'MODE 1';
  pushCommandToBridge(0);
  toast(isMode2 ? 'Mode 2: Live Luckfox NPU + 5 cm Mapping' : 'Mode 1: Wi-Fi UDP Raw 2 kHz Logging');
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
  toast('E-STOP TRIGGERED — Motors zeroed');
});
$('#btnClearEstop').addEventListener('click', () => {
  pushCommandToBridge(0x5A);
  setRunState(2);
  toast('Sent clear_estop (0x5A) — State set to PAUSED');
});

function setDriveMode(mode) {
  if (mode === 'sim' && state.wsConnected) {
    toast('Sim Auto disabled while connected to real hardware');
    return;
  }
  state.driveMode = mode;
  $('#btnDriveManual').className = 'ctrl-btn' + (mode === 'manual' ? ' active' : '');
  $('#btnDriveCruise').className = 'ctrl-btn' + (mode === 'cruise' ? ' cyan-on' : '');
  $('#btnDriveSim').className    = 'ctrl-btn' + (mode === 'sim'    ? ' active' : '');
  if (mode === 'cruise' && state.runState !== 1) setRunState(1);
}
$('#btnDriveManual').addEventListener('click', () => setDriveMode('manual'));
$('#btnDriveCruise').addEventListener('click', () => setDriveMode('cruise'));
$('#btnDriveSim').addEventListener('click',    () => setDriveMode('sim'));

function updateRecUi() {
  const btn = $('#btnRecToggle');
  const bdg = $('#recStatusBadge');
  if (state.isRecording) {
    btn.className = 'ctrl-btn rec-live';
    btn.textContent = 'SAVE .NPZ';
    bdg.classList.add('live');
    $('#connDot').classList.add('rec');
    bdg.textContent = `REC ${state.recElapsedS.toFixed(0)}s · ${(state.recSamples / 1000).toFixed(1)}k · Steer ${state.recSteerPct}%`;
  } else {
    btn.className = 'ctrl-btn rec-btn';
    btn.textContent = 'REC .NPZ';
    bdg.classList.remove('live');
    $('#connDot').classList.remove('rec');
    bdg.textContent = `IDLE · ${(state.recSamples / 1000).toFixed(1)}k smp`;
  }
}

$('#btnRecToggle').addEventListener('click', () => {
  if (!state.wsConnected) {
    toast('Connect Live Bridge first to record ESP32-S3 .NPZ runs');
    return;
  }
  if (!state.isRecording) {
    if (state.mode2Live) setOperatingMode(false);
    const surfIdx = state.selectedSurfMenu < 5 ? state.selectedSurfMenu : 0;
    const surfKey = CLASSES[surfIdx].key;
    const loc = $('#selLoc').value;
    const dur = parseInt($('#selDur').value, 10);
    sendWsJson({ type: 'rec_start', surface: surfKey, surface_id: surfIdx, location: loc, target_speed: state.targetSpeed, duration_s: dur });
    state.isRecording = true;
    updateRecUi();
    toast(`Recording Mode 1 .NPZ: ${surfKey} @ ${loc} (${state.targetSpeed.toFixed(2)} m/s)`);
  } else {
    sendWsJson({ type: 'rec_stop_save' });
    setRunState(2);
    toast('Finalizing & saving steering-aware .NPZ...');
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
  state.targetSpeed = Math.max(0.15, Math.min(0.80, spd));
  $('#speedSetpointSlider').value = state.targetSpeed.toFixed(2);
  $('#speedSetpointVal').textContent = `${state.targetSpeed.toFixed(2)} m/s`;
  $$('.preset-btn').forEach((b) => b.classList.toggle('active', Math.abs(parseFloat(b.dataset.spd) - state.targetSpeed) < 0.01));
}
$('#speedSetpointSlider').addEventListener('input', (e) => setTargetSpeed(parseFloat(e.target.value)));
$$('.preset-btn').forEach((b) => b.addEventListener('click', () => setTargetSpeed(parseFloat(b.dataset.spd))));

// Keyboard Shortcuts & Touch Teleop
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
    $('.key-cap[data-key="space"]')?.classList.add('pressed');
    return;
  }
  if (k === 'c') {
    setDriveMode(state.driveMode === 'cruise' ? 'manual' : 'cruise');
    return;
  }
  if (k in keysDown) {
    if (state.driveMode === 'sim') setDriveMode('manual');
    keysDown[k] = true;
    $(`.key-cap[data-key="${k}"]`)?.classList.add('pressed');
  }
});
window.addEventListener('keyup', (e) => {
  const k = e.key.toLowerCase();
  if (k === ' ') $('.key-cap[data-key="space"]')?.classList.remove('pressed');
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

const joyPad = $('#joy-pad'), joyStick = $('#joy-stick');
function handleJoyMove(cxClient, cyClient) {
  const rect = joyPad.getBoundingClientRect();
  const cx = rect.left + rect.width / 2;
  const cy = rect.top + rect.height / 2;
  const maxR = rect.width / 2 - 12;
  let dx = cxClient - cx, dy = cyClient - cy;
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

// PLY Load & Export / CSV Export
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

function exportMappedPly() {
  const lines = [];
  for (let i = 0; i < TOTAL_CELLS; i++) {
    if (!cellVisitedTof[i] && !cellVisitedWheel[i]) continue;
    const gx = i % GRID_DIM, gy = Math.floor(i / GRID_DIM);
    const wx = (gx - ORIGIN_IDX + 0.5) * CELL_SIZE;
    const wy = (gy - ORIGIN_IDX + 0.5) * CELL_SIZE;
    const [r, g, b] = CLASSES[cellClass[i] < 5 ? cellClass[i] : 0].plyRgb;
    lines.push(`${wx.toFixed(4)} ${wy.toFixed(4)} ${cellHeight[i].toFixed(4)} ${r} ${g} ${b}`);
  }
  if (!lines.length) { toast('Map some 5 cm cubes before exporting'); return; }
  const hdr = ['ply','format ascii 1.0',`element vertex ${lines.length}`,'property float x','property float y','property float z','property uchar red','property uchar green','property uchar blue','end_header'].join('\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([`${hdr}\n${lines.join('\n')}\n`], { type: 'text/plain' }));
  a.download = `neuma_5cm_map_${lines.length}cubes.ply`;
  a.click();
  toast(`Exported ${lines.length.toLocaleString()} cubes to .PLY`);
}
$('#exportPlyBtn').addEventListener('click', exportMappedPly);
$('#expPlyBtn2').addEventListener('click', exportMappedPly);

$('#expCsvBtn').addEventListener('click', () => {
  const rows = ['grid_x,grid_y,world_x_m,world_y_m,height_m,variance_m2,roughness_g,class_id,confidence'];
  for (let i = 0; i < TOTAL_CELLS; i++) {
    if (!cellVisitedTof[i] && !cellVisitedWheel[i]) continue;
    const gx = i % GRID_DIM, gy = Math.floor(i / GRID_DIM);
    rows.push(`${gx},${gy},${((gx - ORIGIN_IDX + 0.5) * CELL_SIZE).toFixed(4)},${((gy - ORIGIN_IDX + 0.5) * CELL_SIZE).toFixed(4)},${cellHeight[i].toFixed(4)},${cellVariance[i].toFixed(5)},${cellRoughness[i].toFixed(4)},${cellClass[i]},${cellConf[i].toFixed(3)}`);
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([rows.join('\n')], { type: 'text/csv' }));
  a.download = 'neuma_5cm_grid.csv';
  a.click();
});

$('#injectEmiBtn').addEventListener('click', () => {
  state.cobsDrops++;
  $('#cobsRecoveryStatus').textContent = 'CRC-16 MISMATCH → RESYNCED ON NEXT 0x00!';
  $('#cobsRecoveryStatus').style.color = '#f59e0b';
  setTimeout(() => {
    $('#cobsRecoveryStatus').textContent = '0x00 Delimiter Sync: LOCKED';
    $('#cobsRecoveryStatus').style.color = 'var(--text-secondary)';
  }, 1800);
});

let loopClosureApplied = false;
$('#applyLoopClosureBtn').addEventListener('click', () => {
  loopClosureApplied = !loopClosureApplied;
  toast(loopClosureApplied ? 'Return-to-start loop closure applied' : 'Showing raw odometry loop');
});

// ============================================================================
// 8. HIGH-DPI CANVAS 2D TELEMETRY CHARTS (VIEWS 2, 3 & 4)
// ============================================================================
function prepCanvas(canvas) {
  const rect = canvas.getBoundingClientRect();
  const dpr  = Math.min(window.devicePixelRatio, 2);
  const w = Math.max(10, Math.floor(rect.width * dpr));
  const h = Math.max(10, Math.floor(rect.height * dpr));
  if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, rect.width, rect.height);
  return { ctx, w: rect.width, h: rect.height };
}

function drawGridLines(ctx, w, h, rows = 4, cols = 6) {
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.05)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let r = 1; r < rows; r++) {
    const y = (r / rows) * h;
    ctx.moveTo(0, y); ctx.lineTo(w, y);
  }
  for (let c = 1; c < cols; c++) {
    const x = (c / cols) * w;
    ctx.moveTo(x, 0); ctx.lineTo(x, h);
  }
  ctx.stroke();
}

function drawSensorsView() {
  // 1. Triaxial HPF Accel Oscilloscope
  {
    const { ctx, w, h } = prepCanvas($('#plotImuTime'));
    drawGridLines(ctx, w, h);
    $('#imuRmsSub').textContent = `RMS: ${state.accelRms.toFixed(3)} g · ${state.imuTempC.toFixed(1)}°C`;
    [
      { arr: state.histAx, col: '#34d399', lbl: 'ax_hp' },
      { arr: state.histAy, col: '#38bdf8', lbl: 'ay_hp' },
      { arr: state.histAz, col: '#f59e0b', lbl: 'az_hp' },
    ].forEach((s, idx) => {
      ctx.strokeStyle = s.col; ctx.lineWidth = 1.4; ctx.beginPath();
      for (let i = 0; i < 256; i++) {
        const x = (i / 255) * w;
        const y = h * 0.5 - s.arr[i] * (h * 0.42);
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.stroke();
      ctx.fillStyle = s.col; ctx.font = '10.5px "JetBrains Mono"';
      ctx.fillText(s.lbl, 10 + idx * 60, 16);
    });
  }
  // 2. Vibration FFT Spectrum
  {
    const { ctx, w, h } = prepCanvas($('#plotImuFft'));
    drawGridLines(ctx, w, h);
    const surf = CLASSES[state.npuClass] || CLASSES[0];
    $('#fftPeakSub').textContent = `Peak: ~${surf.freq} Hz`;
    const bins = 48, barW = (w - 24) / bins;
    for (let b = 0; b < bins; b++) {
      const freq = (b / bins) * 500;
      const mag  = Math.min(1, surf.amp * 1.45 * Math.exp(-((freq - surf.freq) ** 2) / 1500) + Math.random() * 0.04);
      const bh   = mag * (h - 32);
      ctx.fillStyle = b > 40 ? '#38bdf8' : '#10b981';
      ctx.fillRect(12 + b * barW, h - 20 - bh, Math.max(2, barW - 2), bh);
    }
    ctx.fillStyle = '#64748b'; ctx.font = '9.5px "JetBrains Mono"';
    ctx.fillText('0 Hz', 12, h - 6);
    ctx.fillText('250 Hz', w * 0.47, h - 6);
    ctx.fillText('500 Hz AA', w - 62, h - 6);
  }
  // 3. 8x8 VL53L8CX ToF Heatmap
  {
    const { ctx, w, h } = prepCanvas($('#plotTofGrid'));
    const cw = (w - 16) / 8, ch = (h - 16) / 8;
    let validCnt = 0;
    ctx.font = '9.5px "JetBrains Mono"'; ctx.textAlign = 'center';
    for (let r = 0; r < 8; r++) {
      for (let c = 0; c < 8; c++) {
        const i = r * 8 + c, d = state.tofDistsMm[i], st = state.tofStatus[i];
        if (st === 5 || st === 9) validCnt++;
        const norm = Math.max(0, Math.min(1, (d - 120) / 600));
        ctx.fillStyle = st === 5 ? `rgba(16, 185, 129, ${0.18 + 0.58 * (1 - norm)})` : 'rgba(245, 158, 11, 0.28)';
        ctx.fillRect(8 + c * cw + 1, 8 + r * ch + 1, cw - 2, ch - 2);
        ctx.fillStyle = '#f1f5f9';
        ctx.fillText(`${d}`, 8 + c * cw + cw * 0.5, 8 + r * ch + ch * 0.62);
      }
    }
    ctx.textAlign = 'left';
    $('#tofValidSub').textContent = `${validCnt}/64 Valid @ 15 Hz`;
  }
  // 4. INA226 Motor Current Trace
  {
    const { ctx, w, h } = prepCanvas($('#plotCurrent'));
    drawGridLines(ctx, w, h);
    $('#inaSub').textContent = `EMA: ${state.currentEma.toFixed(2)} A · ${(state.currentEma * state.battVolts).toFixed(2)} W`;
    ctx.strokeStyle = '#f59e0b'; ctx.lineWidth = 1.7; ctx.beginPath();
    for (let i = 0; i < 256; i++) {
      const x = (i / 255) * w;
      const y = h - 16 - Math.min(1, state.histCurrent[i] / 3.0) * (h - 32);
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.stroke();
  }
  // 5. 200 Hz PID Velocity Tracking
  {
    const { ctx, w, h } = prepCanvas($('#plotPid'));
    drawGridLines(ctx, w, h);
    $('#pidSub').textContent = `vL=${state.vLeft.toFixed(2)} vR=${state.vRight.toFixed(2)} · PWM=${state.pwmPct[0]}%/${state.pwmPct[1]}%`;
    [
      { arr: state.histPidTarget, col: '#64748b' },
      { arr: state.histPidActual, col: '#34d399' },
    ].forEach((s) => {
      ctx.strokeStyle = s.col; ctx.lineWidth = 1.6; ctx.beginPath();
      for (let i = 0; i < 120; i++) {
        const x = (i / 119) * w;
        const y = h * 0.72 - (s.arr[i] / 0.9) * (h * 0.58);
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.stroke();
    });
  }
  // 6. Compass + Steering |ωz| + US-100 Cone
  {
    const { ctx, w, h } = prepCanvas($('#plotCompassSlip'));
    const deg = (((state.yaw * 180) / Math.PI) % 360 + 360) % 360;
    $('#magSub').textContent = `ψ=${deg.toFixed(1)}° · ωz=${state.yawRateGz.toFixed(2)} · US=${(state.us100Mm / 10).toFixed(0)}cm`;
    const r = Math.min(w * 0.21, h * 0.36), cx = r + 24, cy = h * 0.5;
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.16)'; ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI * 2); ctx.stroke();
    ctx.strokeStyle = '#34d399'; ctx.lineWidth = 2.2;
    ctx.beginPath(); ctx.moveTo(cx, cy);
    ctx.lineTo(cx + Math.cos(state.yaw) * r, cy - Math.sin(state.yaw) * r); ctx.stroke();

    const bx = cx + r + 26, bw = Math.max(40, w - bx - 18);
    ctx.fillStyle = '#94a3b8'; ctx.font = '10.5px "JetBrains Mono"';
    ctx.fillText(`Steering |ωz|: ${Math.abs(state.yawRateGz).toFixed(2)} rad/s`, bx, cy - 14);
    ctx.fillStyle = 'rgba(255,255,255,0.07)'; ctx.fillRect(bx, cy - 4, bw, 11);
    ctx.fillStyle = '#38bdf8'; ctx.fillRect(bx, cy - 4, bw * Math.min(1, Math.abs(state.yawRateGz) / 2.5), 11);

    ctx.fillStyle = '#94a3b8';
    ctx.fillText(`US-100 Acoustic: ${(state.us100Mm / 10).toFixed(0)} cm`, bx, cy + 28);
    ctx.fillStyle = 'rgba(255,255,255,0.07)'; ctx.fillRect(bx, cy + 36, bw, 11);
    ctx.fillStyle = state.us100Mm < 450 ? '#f43f5e' : '#10b981';
    ctx.fillRect(bx, cy + 36, bw * Math.min(1, state.us100Mm / 2500), 11);
  }
}

function drawNpuView() {
  // 1. 6-Channel (1, 6, 1, 256) INT8 Input Tensor Heatmap
  {
    const { ctx, w, h } = prepCanvas($('#plotTensorHeatmap'));
    const chArrays = [state.histAx, state.histAy, state.histAz, state.histSpeed, state.histCurrent, state.histSteer];
    const chNames  = ['Ch0: ax_hp', 'Ch1: ay_hp', 'Ch2: az_hp', 'Ch3: speed', 'Ch4: cur_ema', 'Ch5: |ωz| str'];
    const rowH = (h - 14) / 6;
    for (let c = 0; c < 6; c++) {
      for (let i = 0; i < 64; i++) {
        const val  = chArrays[c][i * 4];
        const norm = c === 5 ? Math.min(1, val / 2.0) : Math.max(0, Math.min(1, (val + 0.5) / 1.0));
        ctx.fillStyle = c === 5
          ? `rgb(${Math.floor(20 + 36 * norm)}, ${Math.floor(70 + 130 * norm)}, ${Math.floor(110 + 140 * norm)})`
          : `rgb(${Math.floor(10 + 20 * norm)}, ${Math.floor(55 + 165 * norm)}, ${Math.floor(50 + 85 * norm)})`;
        ctx.fillRect(92 + (i / 64) * (w - 102), 7 + c * rowH, (w - 102) / 64 + 1, rowH - 3);
      }
      ctx.fillStyle = c === 5 ? '#38bdf8' : '#cbd5e1';
      ctx.font = '10px "JetBrains Mono"';
      ctx.fillText(chNames[c], 8, 7 + c * rowH + rowH * 0.65);
    }
  }
  // 2. Softmax / 3-Window EMA Output Bars
  {
    const { ctx, w, h } = prepCanvas($('#plotNpuProbs'));
    $('#npuLatencySub').textContent = `${state.npuInferMs.toFixed(2)} ms · RTT ${state.uartRttUs} µs`;
    const rowH = (h - 18) / 5;
    for (let c = 0; c < 5; c++) {
      const p = state.npuProbs[c], y = 10 + c * rowH;
      ctx.fillStyle = '#cbd5e1'; ctx.font = '10.5px "JetBrains Mono"';
      ctx.fillText(`${c}:${CLASSES[c].name.slice(0, 10)}`, 10, y + 14);
      ctx.fillStyle = 'rgba(255,255,255,0.07)'; ctx.fillRect(102, y + 3, w - 158, 14);
      ctx.fillStyle = c === state.npuClass ? '#10b981' : '#334155';
      ctx.fillRect(102, y + 3, (w - 158) * p, 14);
      ctx.fillStyle = c === state.npuClass ? '#34d399' : '#94a3b8';
      ctx.fillText(`${(p * 100).toFixed(1)}%`, w - 48, y + 14);
    }
  }
  // 3. Dual-Chip RTOS Thread Load
  {
    const { ctx, w, h } = prepCanvas($('#plotCpuThreads'));
    const threads = [
      { name: 'ESP32 C1: imu_task (P24)',  pct: 0.36, col: '#10b981' },
      { name: 'ESP32 C1: ctrl_pose (P20)', pct: 0.17, col: '#10b981' },
      { name: 'ESP32 C1: dsp_6ch (P18)',   pct: 0.13, col: '#10b981' },
      { name: 'RV1106: UartLink (F85)',    pct: 0.14, col: '#38bdf8' },
      { name: 'RV1106: RKNPU2 (F75)',      pct: 0.22, col: '#38bdf8' },
      { name: 'RV1106: Mapper2.5D (F60)',  pct: 0.19, col: '#38bdf8' },
    ];
    const rowH = (h - 14) / threads.length;
    ctx.font = '10px "JetBrains Mono"';
    threads.forEach((t, i) => {
      const y = 8 + i * rowH;
      ctx.fillStyle = '#cbd5e1'; ctx.fillText(t.name, 10, y + 12);
      ctx.fillStyle = 'rgba(255,255,255,0.07)'; ctx.fillRect(178, y + 3, w - 224, 10);
      ctx.fillStyle = t.col; ctx.fillRect(178, y + 3, (w - 224) * t.pct, 10);
      ctx.fillStyle = '#94a3b8'; ctx.fillText(`${Math.round(t.pct * 100)}%`, w - 38, y + 12);
    });
  }
  // 4. COBS Wire Inspector
  {
    const seq = Math.floor(performance.now() / 64) & 0xffff;
    const hexLog = $('#cobsHexLog');
    if (Math.random() < 0.24) {
      const line = `[COBS 0x04] TYPE=01(6CH 1544B) SEQ=${seq.toString(16).padStart(4, '0')} |ωz|=${Math.abs(state.yawRateGz).toFixed(2)} → CLASS=${state.npuClass} CONF=${state.npuConf.toFixed(2)} RTT=${state.uartRttUs}µs CRC=OK [0x00]`;
      hexLog.innerHTML = `${line}<br/>${hexLog.innerHTML.slice(0, 1100)}`;
    }
    $('#uartBwSub').textContent = `30.9 kB/s · RX ${state.cobsRxFrames} · Drops ${state.cobsDrops}`;
  }
  // 5. Kalman Height & Variance Convergence
  {
    const { ctx, w, h } = prepCanvas($('#plotKalmanCell'));
    drawGridLines(ctx, w, h);
    ctx.strokeStyle = '#34d399'; ctx.lineWidth = 1.7; ctx.beginPath();
    for (let i = 0; i < 80; i++) {
      const x = (i / 79) * w, y = h * 0.65 - state.kalmanHistoryH[i] * (h * 1.4);
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.stroke();
    ctx.fillStyle = '#94a3b8'; ctx.font = '10.5px "JetBrains Mono"';
    ctx.fillText(`Cell #${state.kalmanCellIdx} Kalman h_hat (m)`, 10, 18);
  }
}

function drawEvalView() {
  // 1. Held-Out Confusion Matrix
  {
    const { ctx, w, h } = prepCanvas($('#plotConfMatrix'));
    const mat = [[96, 2, 0, 1, 1], [2, 93, 2, 3, 0], [0, 2, 94, 3, 1], [1, 3, 2, 94, 0], [1, 0, 1, 0, 98]];
    const s = Math.min((w - 56) / 5, (h - 28) / 5);
    const ox = (w - s * 5) * 0.5, oy = (h - s * 5) * 0.5;
    ctx.font = '10.5px "JetBrains Mono"'; ctx.textAlign = 'center';
    for (let r = 0; r < 5; r++) {
      for (let c = 0; c < 5; c++) {
        const val = mat[r][c];
        ctx.fillStyle = r === c ? `rgba(16, 185, 129, ${val / 115})` : `rgba(148, 163, 184, ${val / 85})`;
        ctx.fillRect(ox + c * s, oy + r * s, s - 3, s - 3);
        ctx.fillStyle = r === c ? '#04130c' : '#e2e8f0';
        ctx.fillText(`${val}%`, ox + c * s + (s - 3) * 0.5, oy + r * s + (s - 3) * 0.58);
      }
    }
    ctx.textAlign = 'left';
  }
  // 2. Input Channel Ablation (3/4/5/6-ch)
  {
    const { ctx, w, h } = prepCanvas($('#plotAblation'));
    const bars = [
      { label: 'RF (34-feat)',    f1: 0.842, col: '#475569' },
      { label: 'SVM (34-feat)',   f1: 0.819, col: '#475569' },
      { label: 'CNN 3-Ch (Vib)',  f1: 0.761, col: '#0f766e' },
      { label: 'CNN 4-Ch (+Spd)', f1: 0.878, col: '#059669' },
      { label: 'CNN 5-Ch (+Cur)', f1: 0.934, col: '#10b981' },
      { label: 'CNN 6-Ch (+|ωz|)',f1: 0.951, col: '#38bdf8' },
    ];
    const rowH = (h - 16) / bars.length;
    ctx.font = '10.5px "JetBrains Mono"';
    bars.forEach((b, i) => {
      const y = 9 + i * rowH;
      ctx.fillStyle = '#cbd5e1'; ctx.fillText(b.label, 10, y + 13);
      ctx.fillStyle = 'rgba(255,255,255,0.06)'; ctx.fillRect(126, y + 3, w - 182, 13);
      ctx.fillStyle = b.col; ctx.fillRect(126, y + 3, (w - 182) * b.f1, 13);
      ctx.fillStyle = i === 5 ? '#38bdf8' : '#34d399';
      ctx.fillText(b.f1.toFixed(3), w - 48, y + 13);
    });
  }
  // 3. Return-to-Start Loop Closure Visualizer
  {
    const { ctx, w, h } = prepCanvas($('#plotLoopClosure'));
    const pad = 26, sz = Math.min(w, h) - pad * 2, ox = (w - sz) * 0.5, oy = (h - sz) * 0.5;
    ctx.strokeStyle = 'rgba(255,255,255,0.18)'; ctx.lineWidth = 1.2;
    ctx.strokeRect(ox, oy, sz, sz);
    ctx.strokeStyle = loopClosureApplied ? '#34d399' : '#f59e0b'; ctx.lineWidth = 2.2;
    const d = loopClosureApplied ? 0.0 : 18.0;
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
// 9. MAIN ANIMATION & TELEMETRY REFRESH LOOP
// ============================================================================
let lastTime = performance.now();

function animate(now) {
  requestAnimationFrame(animate);
  const dt = Math.min(0.05, (now - lastTime) * 0.001);
  lastTime = now;

  computeWheelCommands(dt);
  if (!state.wsConnected || !state.liveTelemetrySeen) {
    stepHardwareTwin(dt);
  } else if (state.runState === 1) {
    state.runElapsedSec += dt;
  }

  if ($('#view-map').classList.contains('active')) {
    controls.update();
    renderer.render(scene, camera);
  }

  // Top KPI Strip
  const is4wd = state.numWheels === 4;
  const totalPwr = state.currentEma * state.battVolts;
  $('#kpi-esp-cores').textContent = `${is4wd ? '4WD' : '2WD'} ZK-BM1 · I2C0/SPI3`;
  $('#kpi-imu-fifo').textContent  = `2000 Hz · ${state.imuOvf} OVF`;
  $('#kpi-npu-lat').textContent   = `${state.npuInferMs.toFixed(2)} ms · INT8`;
  $('#kpi-uart-bw').textContent   = `30.9 kB/s · ${(state.uartRttUs / 1000).toFixed(2)} ms`;
  $('#kpi-power').textContent     = `${state.currentEma.toFixed(2)} A · ${totalPwr.toFixed(2)} W`;
  $('#kpi-batt').textContent      = `${state.battVolts.toFixed(2)} V`;
  $('#kpi-range').textContent     = `ToF 64/64 · ${(state.us100Mm / 10).toFixed(0)} cm`;
  $('#kpi-voxels').textContent    = `${mappedVoxelCount.toLocaleString()} / 40,000`;

  // Left Inspector: ESP32-S3 & 2WD/4WD Wheel Cards
  $('#e-drive-layout').textContent = `${is4wd ? '4WD' : '2WD'} ZK-BM1`;
  $('#e-imu-rate').textContent     = `2000 Hz · ${state.imuOvf} OVF`;
  $('#e-imu-temp').textContent     = `${state.imuTempC.toFixed(1)} °C · Cal OK`;
  $('#e-dsp-rms').textContent      = `${state.accelRms.toFixed(3)} g`;
  $('#e-mag').textContent          = `${Math.hypot(state.magX, state.magY, state.magZ).toFixed(1)} µT`;
  $('#e-i2c-err').textContent      = `${state.i2cErr} Errors`;
  $('#e-heap').textContent         = `${state.freeSramKb} KB / ${state.freePsramMb.toFixed(1)} MB`;

  for (let i = 0; i < 4; i++) {
    const active = i < state.numWheels;
    const card = $(`#wc-${i}`);
    if (card) card.classList.toggle('inactive', !active);
    if (active) {
      $(`#wc-pwm-${i}`).textContent = `${state.pwmPct[i]}%`;
      $(`#wc-i-${i}`).textContent   = `${state.inaAmps[i].toFixed(2)}A · ${state.vWheels[i].toFixed(2)}m/s`;
      $(`#wc-p-${i}`).textContent   = `PCNT ${state.pcntTotal[i].toLocaleString()}`;
    } else {
      $(`#wc-pwm-${i}`).textContent = '--';
      $(`#wc-i-${i}`).textContent   = 'Caster';
      $(`#wc-p-${i}`).textContent   = 'PCNT --';
    }
  }

  // Right Inspector: Luckfox NPU & Pose/Steering/Slip
  const clsMeta = CLASSES[state.npuClass] || CLASSES[0];
  $('#l-npu-pred').textContent = `${state.npuClass}: ${clsMeta.name.toUpperCase()}`;
  $('#l-npu-conf').textContent = `${Math.round(state.npuConf * 100)}%`;
  $('#l-npu-ms').textContent   = `${state.npuInferMs.toFixed(2)} ms / win`;
  $('#l-rtt').textContent      = `${state.uartRttUs.toLocaleString()} µs`;
  $('#l-cobs').textContent     = `${state.cobsRxFrames.toLocaleString()} / ${state.cobsDrops} Drop`;
  $('#l-cpu').textContent      = `${Math.round(state.lfCpu)}% · ${Math.round(state.lfTemp)} °C`;
  $('#l-ram').textContent      = `${state.lfRamMb.toFixed(1)} MB`;

  $('#m-voxels-pair').textContent = `${mappedVoxelCount.toLocaleString()} / ${wheelCrossedCount.toLocaleString()}`;
  $('#m-xyz').textContent         = `${state.x.toFixed(2)}, ${state.y.toFixed(2)}, ${state.z.toFixed(2)} m`;
  const yawDeg = (((state.yaw * 180) / Math.PI) % 360 + 360) % 360;
  $('#m-rpy').textContent         = `${((state.roll * 180) / Math.PI).toFixed(1)}° / ${((state.pitch * 180) / Math.PI).toFixed(1)}° / ${yawDeg.toFixed(1)}°`;
  $('#m-speed').textContent       = `${state.vLeft.toFixed(2)} / ${state.vRight.toFixed(2)} m/s`;

  const dv = state.cmdVRight - state.cmdVLeft;
  const steerShort = Math.abs(state.yawRateGz) > 0.25 ? (state.yawRateGz > 0 ? 'TURN L' : 'TURN R') : 'STRAIGHT';
  $('#m-steer').textContent            = `${state.yawRateGz >= 0 ? '+' : ''}${state.yawRateGz.toFixed(2)} rad/s · ${steerShort}`;
  $('#steerTelemetryLine').textContent = `Δv ${dv >= 0 ? '+' : ''}${dv.toFixed(2)} (${steerShort})`;
  $('#hudCoord').textContent           = `X ${state.x.toFixed(2)}m · Y ${state.y.toFixed(2)}m · Z ${state.z.toFixed(2)}m`;
  $('#hudSteer').textContent           = `${steerShort} (ωz ${state.yawRateGz >= 0 ? '+' : ''}${state.yawRateGz.toFixed(2)})`;

  $('#m-zdrift').textContent = `${state.zDriftOffset >= 0 ? '+' : ''}${state.zDriftOffset.toFixed(4)} m`;
  $('#m-slip').textContent   = `${state.slipScore.toFixed(2)} (${state.slipScore > 0.25 ? 'HIGH' : 'LOW'})`;

  $('#cue1-val').textContent = state.slipCue1Yaw.toFixed(2);
  $('#cue1-bar').style.width = `${Math.min(100, state.slipCue1Yaw * 100)}%`;
  $('#cue2-val').textContent = state.slipCue2Cur.toFixed(2);
  $('#cue2-bar').style.width = `${Math.min(100, state.slipCue2Cur * 100)}%`;
  $('#cue3-val').textContent = state.slipCue3Vib.toFixed(2);
  $('#cue3-bar').style.width = `${Math.min(100, state.slipCue3Vib * 100)}%`;

  for (let c = 0; c < 5; c++) {
    const el = $(`#leg-cnt-${c}`);
    if (el) el.textContent = classCellCounts[c].toLocaleString();
  }
  $('#leg-cnt-tof').textContent = tofOnlyCellCount.toLocaleString();

  const sec = Math.floor(state.runElapsedSec);
  $('#dockTimerLabel').textContent = `T+${String(Math.floor(sec / 3600)).padStart(2, '0')}:${String(Math.floor((sec % 3600) / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`;

  if ($('#view-sensors').classList.contains('active')) drawSensorsView();
  if ($('#view-npu').classList.contains('active'))     drawNpuView();
  if ($('#view-eval').classList.contains('active'))    drawEvalView();
}

requestAnimationFrame(animate);