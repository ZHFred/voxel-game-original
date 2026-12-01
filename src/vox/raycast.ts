// Voxel ray query on the CPU (Amanatides-Woo walk over the sparse volume). Units are voxels.

import type { VoxelVolume } from './volume';

export interface VoxelHit {
  /** Voxel that was hit. */
  x: number;
  y: number;
  z: number;
  /** Normal of the face the ray entered through (all 0 when the ray starts inside the voxel). */
  nx: number;
  ny: number;
  nz: number;
  /** Distance along the (normalised) direction, voxels. */
  t: number;
  material: number;
}

/**
 * First voxel along the ray with lut[material] != 0 (any non-air voxel without a lut).
 * `skipOrigin` ignores the voxel the ray starts in (the eye may sit inside foliage).
 */
export function raycastVoxels(
  vol: VoxelVolume,
  ox: number,
  oy: number,
  oz: number,
  dx: number,
  dy: number,
  dz: number,
  maxT: number,
  lut: Uint8Array | null = null,
  skipOrigin = true,
): VoxelHit | null {
  const len = Math.hypot(dx, dy, dz);
  if (len === 0) return null;
  dx /= len;
  dy /= len;
  dz /= len;
  let t = 0;
  // Bring the origin into the volume first (it may be outside when flying).
  const wrap = vol.wrap;
  if (wrap ? oy < 0 || oy >= vol.sy : ox < 0 || oy < 0 || oz < 0 || ox >= vol.sx || oy >= vol.sy || oz >= vol.sz) {
    let t0 = 0;
    let t1 = maxT;
    const o = [ox, oy, oz];
    const d = [dx, dy, dz];
    const hi = [vol.sx, vol.sy, vol.sz];
    for (let a = 0; a < 3; a++) {
      if (wrap && a !== 1) continue;
      if (Math.abs(d[a]) < 1e-12) {
        if (o[a] < 0 || o[a] >= hi[a]) return null;
        continue;
      }
      let ta = -o[a] / d[a];
      let tb = (hi[a] - o[a]) / d[a];
      if (ta > tb) [ta, tb] = [tb, ta];
      t0 = Math.max(t0, ta);
      t1 = Math.min(t1, tb);
    }
    if (t0 >= t1) return null;
    t = t0 + 1e-4;
    ox += dx * t;
    oy += dy * t;
    oz += dz * t;
    skipOrigin = false;
  }
  let x = Math.floor(ox);
  let y = Math.floor(oy);
  let z = Math.floor(oz);
  const sx = dx > 0 ? 1 : -1;
  const sy = dy > 0 ? 1 : -1;
  const sz = dz > 0 ? 1 : -1;
  const tdx = dx !== 0 ? Math.abs(1 / dx) : Infinity;
  const tdy = dy !== 0 ? Math.abs(1 / dy) : Infinity;
  const tdz = dz !== 0 ? Math.abs(1 / dz) : Infinity;
  // (an axis the ray does not move along never produces a crossing; 0 * Infinity would be NaN)
  let tmx = dx !== 0 ? t + (dx > 0 ? x + 1 - ox : ox - x) * tdx : Infinity;
  let tmy = dy !== 0 ? t + (dy > 0 ? y + 1 - oy : oy - y) * tdy : Infinity;
  let tmz = dz !== 0 ? t + (dz > 0 ? z + 1 - oz : oz - z) * tdz : Infinity;
  let nx = 0;
  let ny = 0;
  let nz = 0;
  let first = skipOrigin;
  const limit = Math.ceil(maxT * 3) + 8;
  for (let i = 0; i < limit; i++) {
    if (y < 0 || y >= vol.sy || (!wrap && (x < 0 || z < 0 || x >= vol.sx || z >= vol.sz))) return null;
    if (!first) {
      const m = vol.get(x, y, z);
      if (m !== 0 && (lut === null || lut[m] !== 0)) return { x, y, z, nx, ny, nz, t, material: m };
    }
    first = false;
    if (tmx <= tmy && tmx <= tmz) {
      t = tmx;
      tmx += tdx;
      x += sx;
      nx = -sx;
      ny = 0;
      nz = 0;
    } else if (tmy <= tmz) {
      t = tmy;
      tmy += tdy;
      y += sy;
      nx = 0;
      ny = -sy;
      nz = 0;
    } else {
      t = tmz;
      tmz += tdz;
      z += sz;
      nx = 0;
      ny = 0;
      nz = -sz;
    }
    if (t > maxT) return null;
  }
  return null;
}
