const fs = require('node:fs');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const path = require('node:path');
const context = vm.createContext({ self: {} });
vm.runInContext(fs.readFileSync(path.join(__dirname, '../luckfox_picopro/dashboard/web/terrain-worker.js'), 'utf8'), context);
const result = vm.runInContext(`buildSurface({
  gridDim: 260, originIndex: 130, cellSize: .05,
  heights: new Float32Array(260*260).fill(.123),
  valid: new Uint8Array(260*260).fill(1),
  classes: new Uint8Array(260*260).fill(0),
  colorMode: 'class', palette: [1,0,0],
  smoothStrength: 0,
})`, context);
assert.equal(result.indices.BYTES_PER_ELEMENT, 4);
assert.equal(result.faceCount, 260*260*2);
let maximum = 0;
for (const value of result.indices) maximum = Math.max(maximum, value);
assert(maximum > 65535);
assert(Math.abs(result.positions[2] - .123) < 1e-6);
console.log('Terrain worker: 32-bit mesh and height preservation passed');
