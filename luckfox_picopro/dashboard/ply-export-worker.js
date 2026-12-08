/* NEUMA binary PLY serializer. Kept off the UI thread for large terrain exports. */
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
function linearToSrgbByte(value) {
  const v = clamp(value, 0, 1);
  const srgb = v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(v, 1 / 2.4) - 0.055;
  return Math.round(clamp(srgb, 0, 1) * 255);
}

self.onmessage = (event) => {
  const data = event.data || {};
  if (data.type !== 'export') return;
  try {
    const positions = data.positions;
    const normals = data.normals;
    const colors = data.colors;
    const indices = data.indices;
    const vertexCount = positions.length / 3;
    const faceCount = indices.length / 3;
    if (!vertexCount || !faceCount || positions.length % 3 || indices.length % 3 ||
        normals.length !== positions.length || colors.length !== positions.length) {
      throw new Error('Terrain mesh attributes are incomplete or inconsistent');
    }

    const bytesPerVertex = 27; // 6 float32 values + uchar RGB
    const bytesPerFace = 13;   // uchar list length + 3 int32 indices
    const binary = new ArrayBuffer(vertexCount * bytesPerVertex + faceCount * bytesPerFace);
    const view = new DataView(binary);
    let offset = 0;
    for (let i = 0; i < vertexCount; i++) {
      const p = i * 3;
      view.setFloat32(offset, positions[p], true); offset += 4;
      view.setFloat32(offset, positions[p + 1], true); offset += 4;
      view.setFloat32(offset, positions[p + 2], true); offset += 4;
      view.setFloat32(offset, normals[p], true); offset += 4;
      view.setFloat32(offset, normals[p + 1], true); offset += 4;
      view.setFloat32(offset, normals[p + 2], true); offset += 4;
      view.setUint8(offset++, linearToSrgbByte(colors[p]));
      view.setUint8(offset++, linearToSrgbByte(colors[p + 1]));
      view.setUint8(offset++, linearToSrgbByte(colors[p + 2]));
    }

    for (let f = 0; f < faceCount; f++) {
      const i = f * 3;
      view.setUint8(offset++, 3);
      view.setInt32(offset, indices[i], true); offset += 4;
      view.setInt32(offset, indices[i + 1], true); offset += 4;
      view.setInt32(offset, indices[i + 2], true); offset += 4;
    }

    const header = [
      'ply',
      'format binary_little_endian 1.0',
      'comment NEUMA continuous triangulated height-field surface',
      'comment units metres; Z-up; shared-vertex 5cm height-field grid',
      `element vertex ${vertexCount}`,
      'property float x', 'property float y', 'property float z',
      'property float nx', 'property float ny', 'property float nz',
      'property uchar red', 'property uchar green', 'property uchar blue',
      `element face ${faceCount}`,
      'property list uchar int vertex_indices',
      'end_header',
      ''
    ].join('\n');

    self.postMessage({
      type: 'exported',
      id: data.id,
      header,
      binary,
      vertexCount,
      faceCount,
      mappedCells: data.mappedCells,
    }, [binary]);
  } catch (error) {
    self.postMessage({ type: 'error', id: data.id, message: error?.message || String(error) });
  }
};
