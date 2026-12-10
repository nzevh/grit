/* Parse PLY files away from the UI thread. */
import { PLYLoader } from 'https://cdn.jsdelivr.net/npm/three@0.160.0/examples/jsm/loaders/PLYLoader.js/+esm';

self.onmessage = (event) => {
  const { id, buffer, fileName } = event.data || {};
  try {
    if (!(buffer instanceof ArrayBuffer)) throw new Error('Invalid PLY file buffer');
    const geometry = new PLYLoader().parse(buffer);
    const position = geometry.getAttribute('position');
    if (!position || !position.count) throw new Error('PLY contains no vertices');

    const hasFaces = Boolean(geometry.index && geometry.index.count >= 3);
    if (hasFaces && !geometry.getAttribute('normal')) geometry.computeVertexNormals();
    geometry.computeBoundingSphere();

    const normal = geometry.getAttribute('normal');
    const color = geometry.getAttribute('color');
    const indices = geometry.getIndex();
    const payload = {
      type: 'parsed', id, fileName,
      positions: position.array,
      normals: normal ? normal.array : null,
      colors: color ? color.array : null,
      indices: indices ? indices.array : null,
      colorItemSize: color ? color.itemSize : 3,
      colorNormalized: color ? color.normalized : false,
      bounds: geometry.boundingSphere ? {
        center: [geometry.boundingSphere.center.x, geometry.boundingSphere.center.y, geometry.boundingSphere.center.z],
        radius: geometry.boundingSphere.radius,
      } : { center: [0, 0, 0], radius: 1 },
      vertexCount: position.count,
      faceCount: indices ? Math.floor(indices.count / 3) : 0,
    };
    const transfer = [position.array.buffer];
    if (normal) transfer.push(normal.array.buffer);
    if (color) transfer.push(color.array.buffer);
    if (indices) transfer.push(indices.array.buffer);
    self.postMessage(payload, transfer);
    geometry.dispose();
  } catch (error) {
    self.postMessage({ type: 'error', id, message: error?.message || String(error) });
  }
};
