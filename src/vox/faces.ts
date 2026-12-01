// Unit-face extraction: one record per exposed voxel face, grouped into cubic sections so that the
// renderer can cull and pick a level of detail per section.
// Record = two uint32: [x | y << 10 | z << 20, face | material << 3]
// Faces: 0 +X, 1 -X, 2 +Y, 3 -Y, 4 +Z, 5 -Z.

import { CHUNK, VoxelVolume } from './volume';

export interface FaceSet {
  data: Uint32Array;
  count: number;
  /** Section edge in chunks. */
  sectionChunks: number;
  nsx: number;
  nsy: number;
  nsz: number;
  sectionFirst: Uint32Array;
  sectionCount: Uint32Array;
  perMaterial: Uint32Array;
}

const MAX_FACES_PER_CHUNK = 98304;

/** Outside the volume: solid sideways and below (no boundary faces), air above. */
function solidAt(vol: VoxelVolume, x: number, y: number, z: number): number {
  if (x < 0 || z < 0 || y < 0 || x >= vol.sx || z >= vol.sz) return 1;
  if (y >= vol.sy) return 0;
  return vol.get(x, y, z);
}

export function extractFaces(vol: VoxelVolume, sectionChunks: number): FaceSet {
  const nsx = Math.ceil(vol.cx / sectionChunks);
  const nsy = Math.ceil(vol.cy / sectionChunks);
  const nsz = Math.ceil(vol.cz / sectionChunks);
  const sectionFirst = new Uint32Array(nsx * nsy * nsz);
  const sectionCount = new Uint32Array(nsx * nsy * nsz);
  const perMaterial = new Uint32Array(256);
  let cap = 1 << 21;
  let out = new Uint32Array(cap * 2);
  let n = 0;

  for (let sj = 0; sj < nsy; sj++) {
    for (let sk = 0; sk < nsz; sk++) {
      for (let si = 0; si < nsx; si++) {
        const s = si + nsx * (sk + nsz * sj);
        sectionFirst[s] = n;
        const j1 = Math.min(vol.cy, (sj + 1) * sectionChunks);
        const k1 = Math.min(vol.cz, (sk + 1) * sectionChunks);
        const i1 = Math.min(vol.cx, (si + 1) * sectionChunks);
        for (let j = sj * sectionChunks; j < j1; j++) {
          for (let k = sk * sectionChunks; k < k1; k++) {
            for (let i = si * sectionChunks; i < i1; i++) {
              const ci = vol.chunkIndex(i, j, k);
              const c = vol.chunks[ci];
              const u = vol.uniform[ci];
              if (!c && u === 0) continue;
              while (n + MAX_FACES_PER_CHUNK > cap) {
                cap *= 2;
                const grown = new Uint32Array(cap * 2);
                grown.set(out.subarray(0, n * 2));
                out = grown;
              }
              n = meshChunk(vol, i, j, k, c, u, out, n, perMaterial);
            }
          }
        }
        sectionCount[s] = n - sectionFirst[s];
      }
    }
  }
  return { data: out, count: n, sectionChunks, nsx, nsy, nsz, sectionFirst, sectionCount, perMaterial };
}

function meshChunk(
  vol: VoxelVolume,
  ci: number,
  cj: number,
  ck: number,
  c: Uint8Array | null,
  u: number,
  out: Uint32Array,
  n: number,
  perMaterial: Uint32Array,
): number {
  const x0 = ci * CHUNK;
  const y0 = cj * CHUNK;
  const z0 = ck * CHUNK;
  let o = n * 2;
  for (let y = 0; y < CHUNK; y++) {
    for (let z = 0; z < CHUNK; z++) {
      const row = (z << 5) | (y << 10);
      for (let x = 0; x < CHUNK; x++) {
        const m = c ? c[row | x] : u;
        if (m === 0) continue;
        const gx = x0 + x;
        const gy = y0 + y;
        const gz = z0 + z;
        const w0 = gx | (gy << 10) | (gz << 20);
        const w1 = m << 3;
        const start = o;
        if ((x < 31 ? (c ? c[row | (x + 1)] : u) : solidAt(vol, gx + 1, gy, gz)) === 0) {
          out[o++] = w0;
          out[o++] = w1;
        }
        if ((x > 0 ? (c ? c[row | (x - 1)] : u) : solidAt(vol, gx - 1, gy, gz)) === 0) {
          out[o++] = w0;
          out[o++] = w1 | 1;
        }
        if ((y < 31 ? (c ? c[(row + 1024) | x] : u) : solidAt(vol, gx, gy + 1, gz)) === 0) {
          out[o++] = w0;
          out[o++] = w1 | 2;
        }
        if ((y > 0 ? (c ? c[(row - 1024) | x] : u) : solidAt(vol, gx, gy - 1, gz)) === 0) {
          out[o++] = w0;
          out[o++] = w1 | 3;
        }
        if ((z < 31 ? (c ? c[(row + 32) | x] : u) : solidAt(vol, gx, gy, gz + 1)) === 0) {
          out[o++] = w0;
          out[o++] = w1 | 4;
        }
        if ((z > 0 ? (c ? c[(row - 32) | x] : u) : solidAt(vol, gx, gy, gz - 1)) === 0) {
          out[o++] = w0;
          out[o++] = w1 | 5;
        }
        perMaterial[m] += (o - start) >> 1;
      }
    }
  }
  return o >> 1;
}
