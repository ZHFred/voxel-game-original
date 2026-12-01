// Level-of-detail and acceleration data derived from a VoxelVolume.

import { hash3i } from '../core/noise';
import { CHUNK, CHUNK_VOL, VoxelVolume } from './volume';

/**
 * Half-resolution copy. A coarse voxel is kept when at least half of its 8 children are solid;
 * sparser cells are kept with probability count / 4, which roughly preserves the projected
 * coverage of thin features (blades, stems, leaf clusters) instead of eroding or bloating them.
 * `palette` (256 x RGBA, any consistent colour space) lets mixed cells pick the child material that
 * best matches what the cell looks like from outside; without it a hashed child is used.
 */
export function downsample(src: VoxelVolume, seed: number, palette: Uint8Array | null = null): VoxelVolume {
  const dst = new VoxelVolume(Math.ceil(src.cx / 2), Math.ceil(src.cy / 2), Math.ceil(src.cz / 2), src.voxelSize * 2);
  const v = new Uint8Array(8);
  for (let j = 0; j < dst.cy; j++) {
    for (let k = 0; k < dst.cz; k++) {
      for (let i = 0; i < dst.cx; i++) {
        let d: Uint8Array | null = null;
        let firstUniform = -1;
        let allUniform = true;
        for (let o = 0; o < 8; o++) {
          const si = i * 2 + (o & 1);
          const sk = k * 2 + ((o >> 1) & 1);
          const sj = j * 2 + (o >> 2);
          let u = 0;
          let s: Uint8Array | null = null;
          if (si < src.cx && sj < src.cy && sk < src.cz) {
            const sci = src.chunkIndex(si, sj, sk);
            s = src.chunks[sci];
            u = src.uniform[sci];
          }
          if (s) allUniform = false;
          else if (firstUniform < 0) firstUniform = u;
          else if (firstUniform !== u) allUniform = false;
          if (!s && u === 0) continue;
          if (!d) d = new Uint8Array(CHUNK_VOL);
          const ox = (o & 1) * 16;
          const oz = ((o >> 1) & 1) * 16;
          const oy = (o >> 2) * 16;
          if (!s) {
            for (let y = 0; y < 16; y++) {
              for (let z = 0; z < 16; z++) {
                const row = (ox | ((oz + z) << 5) | ((oy + y) << 10));
                d.fill(u, row, row + 16);
              }
            }
            continue;
          }
          const gx0 = (i * CHUNK + ox) | 0;
          const gy0 = (j * CHUNK + oy) | 0;
          const gz0 = (k * CHUNK + oz) | 0;
          for (let y = 0; y < 16; y++) {
            for (let z = 0; z < 16; z++) {
              const sb = ((z * 2) << 5) | ((y * 2) << 10);
              const drow = ox | ((oz + z) << 5) | ((oy + y) << 10);
              for (let x = 0; x < 16; x++) {
                const b = sb | (x * 2);
                v[0] = s[b];
                v[1] = s[b + 1];
                v[2] = s[b + 32];
                v[3] = s[b + 33];
                v[4] = s[b + 1024];
                v[5] = s[b + 1025];
                v[6] = s[b + 1056];
                v[7] = s[b + 1057];
                let count = 0;
                for (let q = 0; q < 8; q++) if (v[q] !== 0) count++;
                if (count === 0) continue;
                const h = hash3i(gx0 + x, gy0 + y, gz0 + z, seed);
                if (count < 4 && (h & 3) >= count) continue;
// Material: a single child material when there is only one. Otherwise the child whose
                // colour is closest to the average colour of the exposed child faces, so a thin outer
                // layer (ivy on a wall) wins over what it covers and regular patterns (mortar joints)
                // blend into their surroundings instead of turning into speckle.
                let first = 0;
                let mixed = false;
                for (let q = 0; q < 8; q++) {
                  if (v[q] === 0) continue;
                  if (first === 0) first = v[q];
                  else if (v[q] !== first) mixed = true;
                }
                if (!mixed) {
                  d[drow + x] = first;
                  continue;
                }
                if (!palette) {
                  let q = (h >>> 2) & 7;
                  while (v[q] === 0) q = (q + 1) & 7;
                  d[drow + x] = v[q];
                  continue;
                }
                const sgx = (i * 2 + (o & 1)) * CHUNK;
                const sgz = (k * 2 + ((o >> 1) & 1)) * CHUNK;
                const sgy = (j * 2 + (o >> 2)) * CHUNK;
                let wr = 0;
                let wg = 0;
                let wb = 0;
                let ws = 0;
                for (let p = 0; p < 8; p++) {
                  const m = v[p];
                  if (m === 0) continue;
                  let w = 0;
                  if (v[p ^ 1] === 0) w++;
                  if (v[p ^ 2] === 0) w++;
                  if (v[p ^ 4] === 0) w++;
                  const lx = x * 2 + (p & 1);
                  const lz = z * 2 + ((p >> 1) & 1);
                  const ly = y * 2 + (p >> 2);
                  const nx = lx + ((p & 1) !== 0 ? 1 : -1);
                  const nz = lz + ((p & 2) !== 0 ? 1 : -1);
                  const ny = ly + ((p & 4) !== 0 ? 1 : -1);
                  if ((nx >= 0 && nx < CHUNK ? s[nx | (lz << 5) | (ly << 10)] : src.get(sgx + nx, sgy + ly, sgz + lz)) === 0) w++;
                  if ((nz >= 0 && nz < CHUNK ? s[lx | (nz << 5) | (ly << 10)] : src.get(sgx + lx, sgy + ly, sgz + nz)) === 0) w++;
                  if ((ny >= 0 && ny < CHUNK ? s[lx | (lz << 5) | (ny << 10)] : src.get(sgx + lx, sgy + ny, sgz + lz)) === 0) w++;
                  wr += w * palette[m * 4];
                  wg += w * palette[m * 4 + 1];
                  wb += w * palette[m * 4 + 2];
                  ws += w;
                }
                if (ws === 0) {
                  // fully buried: any child will do, keep the most common look by averaging evenly
                  for (let p = 0; p < 8; p++) {
                    const m = v[p];
                    if (m === 0) continue;
                    wr += palette[m * 4];
                    wg += palette[m * 4 + 1];
                    wb += palette[m * 4 + 2];
                    ws++;
                  }
                }
                wr /= ws;
                wg /= ws;
                wb /= ws;
                let bestM = 0;
                let bestD = Infinity;
                for (let p = 0; p < 8; p++) {
                  const m = v[p];
                  if (m === 0) continue;
                  const dr = palette[m * 4] - wr;
                  const dg = palette[m * 4 + 1] - wg;
                  const db = palette[m * 4 + 2] - wb;
                  const dist = dr * dr + dg * dg + db * db;
                  if (dist < bestD) {
                    bestD = dist;
                    bestM = m;
                  }
                }
                d[drow + x] = bestM;
              }
            }
          }
        }
        const dci = dst.chunkIndex(i, j, k);
        if (allUniform && firstUniform > 0) {
          dst.uniform[dci] = firstUniform;
        } else if (d) {
          dst.chunks[dci] = d;
        }
      }
    }
  }
  dst.compact();
  return dst;
}

/** LOD level l is built with seed LOD_SEED_BASE + l (edits must use the same seeds). */
export const LOD_SEED_BASE = 9000;

const CELL = new Uint8Array(8);

/**
 * One voxel of the half-resolution copy, recomputed from `src` with exactly the rules of downsample()
 * (same hash, same material choice), so edited regions stay consistent with the initial build.
 * (X, Y, Z) are coordinates of the coarse voxel.
 */
export function downsampleCell(src: VoxelVolume, X: number, Y: number, Z: number, seed: number, palette: Uint8Array | null): number {
  const x0 = X * 2;
  const y0 = Y * 2;
  const z0 = Z * 2;
  const v = CELL;
  let count = 0;
  let first = 0;
  let mixed = false;
  // child order as in downsample(): bit 0 = x, bit 1 = z, bit 2 = y
  for (let p = 0; p < 8; p++) {
    const m = src.get(x0 + (p & 1), y0 + (p >> 2), z0 + ((p >> 1) & 1));
    v[p] = m;
    if (m === 0) continue;
    count++;
    if (first === 0) first = m;
    else if (m !== first) mixed = true;
  }
  if (count === 0) return 0;
  const h = hash3i(X, Y, Z, seed);
  if (count < 4 && (h & 3) >= count) return 0;
  if (!mixed) return first;
  if (!palette) {
    let q = (h >>> 2) & 7;
    while (v[q] === 0) q = (q + 1) & 7;
    return v[q];
  }
  let wr = 0;
  let wg = 0;
  let wb = 0;
  let ws = 0;
  for (let p = 0; p < 8; p++) {
    const m = v[p];
    if (m === 0) continue;
    let w = 0;
    if (v[p ^ 1] === 0) w++;
    if (v[p ^ 2] === 0) w++;
    if (v[p ^ 4] === 0) w++;
    const lx = x0 + (p & 1);
    const lz = z0 + ((p >> 1) & 1);
    const ly = y0 + (p >> 2);
    if (src.get(lx + ((p & 1) !== 0 ? 1 : -1), ly, lz) === 0) w++;
    if (src.get(lx, ly, lz + ((p & 2) !== 0 ? 1 : -1)) === 0) w++;
    if (src.get(lx, ly + ((p & 4) !== 0 ? 1 : -1), lz) === 0) w++;
    wr += w * palette[m * 4];
    wg += w * palette[m * 4 + 1];
    wb += w * palette[m * 4 + 2];
    ws += w;
  }
  if (ws === 0) {
    for (let p = 0; p < 8; p++) {
      const m = v[p];
      if (m === 0) continue;
      wr += palette[m * 4];
      wg += palette[m * 4 + 1];
      wb += palette[m * 4 + 2];
      ws++;
    }
  }
  wr /= ws;
  wg /= ws;
  wb /= ws;
  let bestM = 0;
  let bestD = Infinity;
  for (let p = 0; p < 8; p++) {
    const m = v[p];
    if (m === 0) continue;
    const dr = palette[m * 4] - wr;
    const dg = palette[m * 4 + 1] - wg;
    const db = palette[m * 4 + 2] - wb;
    const dist = dr * dr + dg * dg + db * db;
    if (dist < bestD) {
      bestD = dist;
      bestM = m;
    }
  }
  return bestM;
}

/** Dense copy, index = x + sx * (y + sy * z) (the layout of a 3D texture upload). */
export function toDense(vol: VoxelVolume): Uint8Array {
  const out = new Uint8Array(vol.sx * vol.sy * vol.sz);
  for (let j = 0; j < vol.cy; j++) {
    for (let k = 0; k < vol.cz; k++) {
      for (let i = 0; i < vol.cx; i++) {
        const ci = vol.chunkIndex(i, j, k);
        const c = vol.chunks[ci];
        const u = vol.uniform[ci];
        if (!c && u === 0) continue;
        for (let y = 0; y < CHUNK; y++) {
          for (let z = 0; z < CHUNK; z++) {
            const dstRow = i * CHUNK + vol.sx * (j * CHUNK + y + vol.sy * (k * CHUNK + z));
            if (c) {
              const row = (z << 5) | (y << 10);
              out.set(c.subarray(row, row + CHUNK), dstRow);
            } else {
              out.fill(u, dstRow, dstRow + CHUNK);
            }
          }
        }
      }
    }
  }
  return out;
}

/** Conservative occupancy grid: cell = 1 when any voxel in its f^3 block is solid. Same layout as toDense. */
export function occupancyGrid(vol: VoxelVolume, f: number): { data: Uint8Array; sx: number; sy: number; sz: number } {
  const sx = Math.ceil(vol.sx / f);
  const sy = Math.ceil(vol.sy / f);
  const sz = Math.ceil(vol.sz / f);
  const shift = Math.log2(f) | 0;
  const data = new Uint8Array(sx * sy * sz);
  for (let j = 0; j < vol.cy; j++) {
    for (let k = 0; k < vol.cz; k++) {
      for (let i = 0; i < vol.cx; i++) {
        const ci = vol.chunkIndex(i, j, k);
        const c = vol.chunks[ci];
        const u = vol.uniform[ci];
        if (!c && u === 0) continue;
        for (let y = 0; y < CHUNK; y++) {
          const oy = (j * CHUNK + y) >> shift;
          for (let z = 0; z < CHUNK; z++) {
            const oz = (k * CHUNK + z) >> shift;
            const row = (z << 5) | (y << 10);
            const base = sx * (oy + sy * oz);
            for (let x = 0; x < CHUNK; x++) {
              if (c ? c[row | x] !== 0 : true) data[base + ((i * CHUNK + x) >> shift)] = 1;
            }
          }
        }
      }
    }
  }
  return { data, sx, sy, sz };
}

/** How many b^3 bricks hold anything, and how many of those are mixed (not one single material). */
export function brickStats(vol: VoxelVolume, b: number): { nonEmpty: number; mixed: number; total: number } {
  const per = CHUNK / b;
  let nonEmpty = 0;
  let mixed = 0;
  for (let ci = 0; ci < vol.chunks.length; ci++) {
    const c = vol.chunks[ci];
    if (!c) {
      if (vol.uniform[ci] !== 0) nonEmpty += per * per * per;
      continue;
    }
    for (let by = 0; by < per; by++) {
      for (let bz = 0; bz < per; bz++) {
        for (let bx = 0; bx < per; bx++) {
          const first = c[(bx * b) | ((bz * b) << 5) | ((by * b) << 10)];
          let any = first !== 0;
          let same = true;
          for (let y = 0; y < b && (same || !any); y++) {
            for (let z = 0; z < b && (same || !any); z++) {
              const row = ((bz * b + z) << 5) | ((by * b + y) << 10);
              for (let x = 0; x < b; x++) {
                const m = c[row | (bx * b + x)];
                if (m !== 0) any = true;
                if (m !== first) same = false;
              }
            }
          }
          if (any) {
            nonEmpty++;
            if (!same) mixed++;
          }
        }
      }
    }
  }
  return { nonEmpty, mixed, total: vol.chunks.length * per * per * per };
}
