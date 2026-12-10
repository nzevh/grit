/*
 * NEUMA terrain reconstruction worker.
 * Runs height-field smoothing, triangulation, colour interpolation and normal
 * generation off the UI thread so sensor handling and interaction stay responsive.
 */
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

function hslToRgb(h, s, l, out) {
  const hue2rgb = (p, q, t) => {
    if (t < 0) t += 1;
    if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };
  if (s === 0) {
    out[0] = out[1] = out[2] = l;
    return out;
  }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  out[0] = hue2rgb(p, q, h + 1 / 3);
  out[1] = hue2rgb(p, q, h);
  out[2] = hue2rgb(p, q, h - 1 / 3);
  return out;
}

function cellColor(i, data, out) {
  const mode = data.colorMode;
  const h = data.heights[i];
  if (mode === 'elev') {
    const hn = clamp((h + 0.10) / 0.35, 0, 1);
    return hslToRgb(0.56 - 0.42 * hn, 0.82, 0.24 + 0.46 * hn, out);
  }
  if (mode === 'rough') {
    const r = clamp(data.roughness[i] / 0.45, 0, 1);
    out[0] = 0.12 + 0.84 * r;
    out[1] = 0.78 - 0.52 * r;
    out[2] = 0.45 - 0.25 * r;
    return out;
  }
  if (mode === 'var') {
    const v = clamp(data.variance[i] / 0.002, 0, 1);
    out[0] = 0.22 + 0.74 * v;
    out[1] = 0.75 - 0.42 * v;
    out[2] = 0.96 - 0.65 * v;
    return out;
  }
  const cls = data.classes[i];
  if (cls < 5) {
    const p = cls * 3;
    out[0] = data.palette[p];
    out[1] = data.palette[p + 1];
    out[2] = data.palette[p + 2];
  } else {
    out[0] = out[1] = out[2] = 0.045;
  }
  return out;
}

function buildSurface(data) {
  const dim = data.gridDim;
  const cornerDim = dim + 1;
  const cornerCount = cornerDim * cornerDim;
  const cornerHeights = new Float32Array(cornerCount);
  cornerHeights.fill(Number.NaN);
  const cornerColors = new Float32Array(cornerCount * 3);
  const mapped = data.valid;
  const cellRgb = new Float32Array(dim * dim * 3);
  const rgbTmp = [0, 0, 0];

  for (let i = 0; i < mapped.length; i++) {
    if (!mapped[i] || !Number.isFinite(data.heights[i])) continue;
    cellColor(i, data, rgbTmp);
    const p = i * 3;
    cellRgb[p] = rgbTmp[0];
    cellRgb[p + 1] = rgbTmp[1];
    cellRgb[p + 2] = rgbTmp[2];
  }

  // A shared vertex averages the four neighbouring cell-centre samples.
  for (let vy = 0; vy <= dim; vy++) {
    for (let vx = 0; vx <= dim; vx++) {
      let hSum = 0, rSum = 0, gSum = 0, bSum = 0, count = 0;
      for (let cy = vy - 1; cy <= vy; cy++) {
        if (cy < 0 || cy >= dim) continue;
        for (let cx = vx - 1; cx <= vx; cx++) {
          if (cx < 0 || cx >= dim) continue;
          const ci = cy * dim + cx;
          if (!mapped[ci] || !Number.isFinite(data.heights[ci])) continue;
          hSum += data.heights[ci] - 0.008;
          const cp = ci * 3;
          rSum += cellRgb[cp];
          gSum += cellRgb[cp + 1];
          bSum += cellRgb[cp + 2];
          count++;
        }
      }
      if (count) {
        const vi = vy * cornerDim + vx;
        cornerHeights[vi] = hSum / count;
        const vp = vi * 3;
        cornerColors[vp] = rSum / count;
        cornerColors[vp + 1] = gSum / count;
        cornerColors[vp + 2] = bSum / count;
      }
    }
  }

  // Two low-cost shared-vertex relaxation passes. The per-cell heights have
  // already passed the bilateral filter; this removes residual grid stepping.
  if (data.smoothingEnabled && data.smoothingStrength > 0) {
    const blend = 0.18 * clamp(data.smoothingStrength, 0, 1);
    let src = cornerHeights;
    for (let pass = 0; pass < 2; pass++) {
      const dst = new Float32Array(src);
      for (let y = 1; y < dim; y++) {
        let row = y * cornerDim;
        for (let x = 1; x < dim; x++) {
          const i = row + x;
          const h = src[i];
          if (!Number.isFinite(h)) continue;
          let sum = 0, n = 0;
          let v = src[i - 1]; if (Number.isFinite(v)) { sum += v; n++; }
          v = src[i + 1]; if (Number.isFinite(v)) { sum += v; n++; }
          v = src[i - cornerDim]; if (Number.isFinite(v)) { sum += v; n++; }
          v = src[i + cornerDim]; if (Number.isFinite(v)) { sum += v; n++; }
          if (n) dst[i] = h + ((sum / n) - h) * blend;
        }
      }
      src = dst;
    }
    cornerHeights.set(src);
  }

  const maxIndices = dim * dim * 6;
  const indicesTmp = new Uint16Array(maxIndices);
  let indexCount = 0;
  for (let y = 0; y < dim; y++) {
    for (let x = 0; x < dim; x++) {
      const ci = y * dim + x;
      if (!mapped[ci]) continue;
      const a = y * cornerDim + x;
      const b = a + 1;
      const d = (y + 1) * cornerDim + x;
      const c = d + 1;
      if (!Number.isFinite(cornerHeights[a]) || !Number.isFinite(cornerHeights[b]) ||
          !Number.isFinite(cornerHeights[c]) || !Number.isFinite(cornerHeights[d])) continue;
      indicesTmp[indexCount++] = a;
      indicesTmp[indexCount++] = b;
      indicesTmp[indexCount++] = c;
      indicesTmp[indexCount++] = a;
      indicesTmp[indexCount++] = c;
      indicesTmp[indexCount++] = d;
    }
  }

  if (!indexCount) {
    return {
      positions: new Float32Array(0), colors: new Float32Array(0),
      normals: new Float32Array(0), indices: new Uint16Array(0),
      bounds: { center: [0, 0, 0], radius: 1 }, faceCount: 0,
    };
  }

  // Compact the grid vertices to only those referenced by faces. This keeps
  // exports free of isolated/unreferenced vertices in sparse maps.
  const used = new Uint8Array(cornerCount);
  for (let i = 0; i < indexCount; i++) used[indicesTmp[i]] = 1;
  const remap = new Uint16Array(cornerCount);
  let vertexCount = 0;
  for (let i = 0; i < cornerCount; i++) if (used[i]) remap[i] = vertexCount++;

  const positions = new Float32Array(vertexCount * 3);
  const colors = new Float32Array(vertexCount * 3);
  const normals = new Float32Array(vertexCount * 3);
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < cornerCount; i++) {
    if (!used[i]) continue;
    const x = i % cornerDim;
    const y = Math.floor(i / cornerDim);
    const dst = remap[i] * 3;
    const z = Number.isFinite(cornerHeights[i]) ? cornerHeights[i] : 0;
    positions[dst] = (x - data.originIndex) * data.cellSize;
    positions[dst + 1] = (y - data.originIndex) * data.cellSize;
    positions[dst + 2] = z;
    const src = i * 3;
    colors[dst] = cornerColors[src];
    colors[dst + 1] = cornerColors[src + 1];
    colors[dst + 2] = cornerColors[src + 2];
    for (let axis = 0; axis < 3; axis++) {
      min[axis] = Math.min(min[axis], positions[dst + axis]);
      max[axis] = Math.max(max[axis], positions[dst + axis]);
    }
  }

  const indices = new Uint16Array(indexCount);
  for (let i = 0; i < indexCount; i++) indices[i] = remap[indicesTmp[i]];

  // Compute smooth vertex normals in the worker, not on the render thread.
  for (let i = 0; i < indexCount; i += 3) {
    const ia = indices[i] * 3;
    const ib = indices[i + 1] * 3;
    const ic = indices[i + 2] * 3;
    const abx = positions[ib] - positions[ia];
    const aby = positions[ib + 1] - positions[ia + 1];
    const abz = positions[ib + 2] - positions[ia + 2];
    const acx = positions[ic] - positions[ia];
    const acy = positions[ic + 1] - positions[ia + 1];
    const acz = positions[ic + 2] - positions[ia + 2];
    const nx = aby * acz - abz * acy;
    const ny = abz * acx - abx * acz;
    const nz = abx * acy - aby * acx;
    normals[ia] += nx; normals[ia + 1] += ny; normals[ia + 2] += nz;
    normals[ib] += nx; normals[ib + 1] += ny; normals[ib + 2] += nz;
    normals[ic] += nx; normals[ic + 1] += ny; normals[ic + 2] += nz;
  }
  for (let i = 0; i < normals.length; i += 3) {
    const len = Math.hypot(normals[i], normals[i + 1], normals[i + 2]) || 1;
    normals[i] /= len;
    normals[i + 1] /= len;
    normals[i + 2] /= len;
  }

  const center = [
    (min[0] + max[0]) * 0.5,
    (min[1] + max[1]) * 0.5,
    (min[2] + max[2]) * 0.5,
  ];
  let radiusSq = 0;
  for (let i = 0; i < positions.length; i += 3) {
    const dx = positions[i] - center[0];
    const dy = positions[i + 1] - center[1];
    const dz = positions[i + 2] - center[2];
    radiusSq = Math.max(radiusSq, dx * dx + dy * dy + dz * dz);
  }

  return {
    positions, colors, normals, indices,
    bounds: { center, radius: Math.sqrt(radiusSq) },
    faceCount: indexCount / 3,
  };
}

self.onmessage = (event) => {
  const data = event.data;
  if (!data || data.type !== 'build') return;
  try {
    const result = buildSurface(data);
    self.postMessage({
      type: 'built', id: data.id, revision: data.revision, epoch: data.epoch,
      ...result,
    }, [result.positions.buffer, result.colors.buffer, result.normals.buffer, result.indices.buffer]);
  } catch (error) {
    self.postMessage({ type: 'error', id: data.id, message: error?.message || String(error) });
  }
};
