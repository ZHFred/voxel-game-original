// Procedural overworld terrain for the streaming world mode. One call generates one column of chunks
// of one level of detail (a chunk = 32^3 cells of that level; a cell of level L spans 2^L voxels)
// straight at that level's resolution and classifies it into bricks, so the main thread only has to
// place the result. Everything is a pure function of (seed, world coordinates).

import { fbm2, hash2i, hash3i, ridged2 } from '../core/noise';

export const T_LODS = 4;
/** Chunk columns per side of every level's window. */
export const T_COLS = 64;
/** World height in LOD 0 voxels (51.2 m). */
export const T_SY = 2048;
/** y offset (bricks) of each level inside the directory texture, and its total height. */
export const T_TOP_Y = [0, 256, 384, 448];
export const T_TOP_H = 480;
/** Sea level, LOD 0 voxels (10 m). */
export const SEA = 400;
const UNIFORM_FLAG = 0x800000;

const SOIL = 1;
const TURF = 2;
const STEM = 16;
const BARK = 32;
const ROCK = 39;
export const T_SAND = 40;
export const T_SNOW = 41;
export const T_WATER = 42;

const F = new Float64Array(3);
const sstep = (a: number, b: number, x: number): number => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/** Height (voxels), temperature and humidity at world voxel (xv, zv) -> F. */
function fields(seed: number, xv: number, zv: number): void {
  const x = xv * 0.025;
  const z = zv * 0.025;
  const cont = fbm2(x / 180, z / 180, 3, seed + 11);
  const mt = sstep(0.05, 0.32, fbm2(x / 240 + 5.3, z / 240 - 2.1, 2, seed + 23));
  const hills = fbm2(x / 36, z / 36, 3, seed + 37);
  const det = fbm2(x / 5, z / 5, 2, seed + 41);
  let h = 13.5 + cont * 12 + hills * 3.2 * (0.4 + mt) + det * 0.22;
  if (mt > 0) h += mt * ridged2(x / 85, z / 85, 4, seed + 53) * 36;
  F[0] = Math.min(49.5, Math.max(6.5, h)) * 40;
  F[1] = fbm2(x / 210, z / 210, 2, seed + 61);
  F[2] = fbm2(x / 170, z / 170, 2, seed + 71);
}

/** Ground height in metres (water surface where the ground is below sea level). */
export function terrainHeight(seed: number, xm: number, zm: number): number {
  fields(seed, xm * 40, zm * 40);
  return Math.max(F[0], SEA) * 0.025;
}
export function terrainIsLand(seed: number, xm: number, zm: number): boolean {
  fields(seed, xm * 40, zm * 40);
  return F[0] > SEA + 40 && F[0] < 1000;
}

// biomes: 0 plains, 1 forest, 2 desert, 3 snow, 4 rock, 5 snow cap, 6 beach, 7 sea floor
function biome(h: number, t: number, hu: number, d: number): number {
  if (h < SEA) return 7;
  if (h < SEA + 22) return 6;
  if (h > 1440 + d * 80) return 5;
  if (h > 1080 + d * 60) return 4;
  t += d * 0.03;
  if (t < -0.1) return 3;
  if (t > 0.1 && hu < 0.06) return 2;
  return hu + d * 0.03 > 0.07 ? 1 : 0;
}
const SURF = [TURF, TURF, T_SAND, T_SNOW, ROCK, T_SNOW, T_SAND, T_SAND];
const SUB = [SOIL, SOIL, T_SAND, SOIL, ROCK, ROCK, T_SAND, T_SAND];
const TREE_P = [0.1, 0.7, 0, 0.28, 0, 0, 0, 0];
const TREE_CELL = 160;

export interface ColumnData {
  L: number;
  ci: number;
  ck: number;
  /** Brick directory of the column: index bx + 4 * (by + nby * bz); atlas entries hold a local brick index + 1. */
  top: Uint32Array;
  /** 512 bytes per atlas brick (x fastest, then y, then z). */
  bricks: Uint8Array;
  /** Per chunk: 1 when it holds anything. */
  occ: Uint8Array;
  /** LOD 0 only: per chunk its uniform material, or 255 = next 32^3 block of `chunks`. */
  uni: Uint8Array | null;
  chunks: Uint8Array | null;
  genMs: number;
}

const lat = new Float64Array(81 * 3);
const hc = new Int32Array(1024);
const sm = new Uint8Array(1024);
const sb = new Uint8Array(1024);
const dh = new Uint8Array(1024);
const dm = new Uint8Array(1024);
const dt = new Uint8Array(1024);
const buf = new Uint8Array(32768);
let brickBuf = new Uint8Array(512 * 256);

export function genColumn(seed: number, L: number, ci: number, ck: number): ColumnData {
  const t0 = performance.now();
  const s = 1 << L;
  const ncy = (T_SY >> 5) >> L;
  const nby = ncy * 4;
  const X0 = ci * 32 * s;
  const Z0 = ck * 32 * s;
  for (let b = 0; b < 9; b++) {
    for (let a = 0; a < 9; a++) {
      fields(seed, X0 + a * 4 * s, Z0 + b * 4 * s);
      lat.set(F, (a + 9 * b) * 3);
    }
  }
  const seaC = SEA / s;
  let minH = 1e9;
  let maxH = 0;
  for (let z = 0; z < 32; z++) {
    const fz = (z + 0.5) / 4;
    const bz = Math.min(7, fz | 0);
    const wz = fz - bz;
    for (let x = 0; x < 32; x++) {
      const fx = (x + 0.5) / 4;
      const bx = Math.min(7, fx | 0);
      const wx = fx - bx;
      const o = (bx + 9 * bz) * 3;
      const w00 = (1 - wx) * (1 - wz);
      const w10 = wx * (1 - wz);
      const w01 = (1 - wx) * wz;
      const w11 = wx * wz;
      const h = lat[o] * w00 + lat[o + 3] * w10 + lat[o + 27] * w01 + lat[o + 30] * w11;
      const t = lat[o + 1] * w00 + lat[o + 4] * w10 + lat[o + 28] * w01 + lat[o + 31] * w11;
      const hu = lat[o + 2] * w00 + lat[o + 5] * w10 + lat[o + 29] * w01 + lat[o + 32] * w11;
      const r = hash2i(X0 + x * s, Z0 + z * s, seed + 5);
      const bi = biome(h, t, hu, (r & 255) / 255 - 0.5);
      const i = x | (z << 5);
      const n = Math.max(1, Math.round(h / s));
      hc[i] = n;
      sm[i] = SURF[bi];
      sb[i] = SUB[bi];
      let d = 0;
      if (bi < 2 && L < 2) {
        const r2 = (r >>> 8) & 255;
        if (L === 0) {
          if (r2 < 84) {
            d = 1 + ((r >>> 16) & 3) + (bi === 1 ? 1 : 0);
            dm[i] = dt[i] = 3 + ((r >>> 18) % 3);
          } else if (r2 === 255 && ((r >>> 20) & 3) === 0) {
            d = 6 + ((r >>> 22) & 3);
            dm[i] = STEM;
            dt[i] = 19 + ((r >>> 24) % 6);
          }
        } else if (r2 < 30) {
          d = 1;
          dm[i] = dt[i] = 4;
        }
      }
      dh[i] = d;
      if (n < minH) minH = n;
      const top = Math.max(n, bi === 7 ? seaC : 0) + d;
      if (top > maxH) maxH = top;
    }
  }

  // trees whose crown can reach this column: x, base, z, trunk height, trunk radius, crown rx, crown ry, leaf
  const trees: number[] = [];
  const span = 32 * s;
  for (let gz = Math.floor((Z0 - 70) / TREE_CELL); gz <= Math.floor((Z0 + span + 70) / TREE_CELL); gz++) {
    for (let gx = Math.floor((X0 - 70) / TREE_CELL); gx <= Math.floor((X0 + span + 70) / TREE_CELL); gx++) {
      const r = hash2i(gx, gz, seed + 901);
      const tx = gx * TREE_CELL + 30 + ((r & 127) * 100) / 128;
      const tz = gz * TREE_CELL + 30 + (((r >>> 7) & 127) * 100) / 128;
      fields(seed, tx, tz);
      const bi = biome(F[0], F[1], F[2], 0);
      if (((r >>> 14) & 1023) / 1023 >= TREE_P[bi]) continue;
      const th = 80 + ((r >>> 24) & 63);
      const cr = 40 + ((r >>> 20) & 15) * 1.5;
      const pine = bi === 3;
      const rx = pine ? cr * 0.62 : cr;
      const ry = pine ? cr * 1.35 : cr * 0.8;
      if (tx + rx < X0 || tx - rx > X0 + span || tz + rx < Z0 || tz - rx > Z0 + span) continue;
      const base = Math.round(F[0]);
      trees.push(tx, base, tz, th, 3 + (r >>> 31), rx, ry, pine ? 25 : 29);
      maxH = Math.max(maxH, Math.ceil((base + th + ry) / s) + 1);
    }
  }

  const top = new Uint32Array(16 * nby);
  const occ = new Uint8Array(ncy);
  const uni = L === 0 ? new Uint8Array(ncy) : null;
  const stored: Uint8Array[] = [];
  let nb = 0;
  // soil turns into rock on a brick boundary, so that the transition does not cost a layer of mixed bricks
  const deep = Math.ceil(30 / s);
  const jHi = Math.min(ncy - 1, maxH >> 5);
  for (let j = 0; j <= jHi; j++) {
    const y0 = j * 32;
    let v = -1;
    if (y0 + 32 <= ((minH - deep) & ~7)) {
      v = ROCK;
    } else {
      for (let i = 0; i < 1024; i++) {
        const n = hc[i];
        const m0 = sm[i];
        const m1 = sb[i];
        const sea = m0 === T_SAND && n < seaC ? seaC : 0;
        const dEnd = n + dh[i];
        const rock = (n - deep) & ~7;
        for (let y = 0; y < 32; y++) {
          const wy = y0 + y;
          let m = 0;
          if (wy < n) {
            const d = (n - 1 - wy) * s;
            m = d < 3 ? m0 : wy >= rock ? m1 : ROCK;
          } else if (wy < sea) m = T_WATER;
          else if (wy < dEnd) m = wy === dEnd - 1 ? dt[i] : dm[i];
          buf[i | (y << 10)] = m;
        }
      }
      for (let q = 0; q < trees.length; q += 8) {
        const tx = trees[q];
        const base = trees[q + 1];
        const tz = trees[q + 2];
        const th = trees[q + 3];
        const tr = trees[q + 4] + s * 0.3;
        const rx = trees[q + 5];
        const ry = trees[q + 6];
        const leaf = trees[q + 7];
        const cy = base + th;
        const ya = Math.max(y0, Math.floor(base / s));
        const yb = Math.min(y0 + 31, Math.ceil((cy + ry) / s));
        if (ya > yb) continue;
        const xa = Math.max(0, Math.floor((tx - rx - X0) / s));
        const xb = Math.min(31, Math.floor((tx + rx - X0) / s));
        const za = Math.max(0, Math.floor((tz - rx - Z0) / s));
        const zb = Math.min(31, Math.floor((tz + rx - Z0) / s));
        for (let y = ya; y <= yb; y++) {
          const py = (y + 0.5) * s;
          const ey = (py - cy) / ry;
          for (let z = za; z <= zb; z++) {
            const ez = Z0 + (z + 0.5) * s - tz;
            for (let x = xa; x <= xb; x++) {
              const o = x | (z << 5) | ((y - y0) << 10);
              const cur = buf[o];
              if (cur !== 0 && (cur < 3 || cur > 5)) continue;
              const ex = X0 + (x + 0.5) * s - tx;
              const d2 = ex * ex + ez * ez;
              if (d2 < tr * tr && py >= base && py < cy) {
                buf[o] = BARK;
                continue;
              }
              const qq = d2 / (rx * rx) + ey * ey;
              if (qq >= 1) continue;
              if (L === 0) {
                const hh = hash3i(X0 + x, y, Z0 + z, seed + 77);
                if (hh % 100 < 52 || qq < 0.08) buf[o] = leaf + (leaf === 29 ? (hh >>> 8) % 3 : (hh >>> 8) & 1);
              } else if (qq < 0.85) buf[o] = leaf + 1;
            }
          }
        }
      }
      v = buf[0];
      for (let i = 1; i < 32768; i++) {
        if (buf[i] !== v) {
          v = -1;
          break;
        }
      }
    }
    if (v >= 0) {
      if (uni) uni[j] = v;
      if (v === 0) continue;
      occ[j] = 1;
      const e = (0xff000000 | UNIFORM_FLAG | v) >>> 0;
      for (let bz = 0; bz < 4; bz++) for (let by = 0; by < 4; by++) top.fill(e, 4 * (j * 4 + by + nby * bz), 4 * (j * 4 + by + nby * bz) + 4);
      continue;
    }
    occ[j] = 1;
    if (uni) {
      uni[j] = 255;
      stored.push(buf.slice());
    }
    for (let by = 0; by < 4; by++) {
      for (let bz = 0; bz < 4; bz++) {
        for (let bx = 0; bx < 4; bx++) {
          const base = (bx * 8) | ((bz * 8) << 5) | ((by * 8) << 10);
          const first = buf[base];
          let same = true;
          let mask = 0;
          if (nb * 512 + 512 > brickBuf.length) {
            const g = new Uint8Array(brickBuf.length * 2);
            g.set(brickBuf);
            brickBuf = g;
          }
          const out = nb * 512;
          for (let z = 0; z < 8; z++) {
            for (let y = 0; y < 8; y++) {
              const row = base + (z << 5) + (y << 10);
              const sub = ((y >> 2) << 1) | ((z >> 2) << 2);
              const po = out + 8 * (y + 8 * z);
              for (let x = 0; x < 8; x++) {
                const m = buf[row + x];
                brickBuf[po + x] = m;
                if (m !== first) same = false;
                if (m !== 0) mask |= 1 << (sub | (x >> 2));
              }
            }
          }
          if (mask === 0) continue;
          const ti = bx + 4 * (j * 4 + by + nby * bz);
          if (same) top[ti] = ((mask << 24) | UNIFORM_FLAG | first) >>> 0;
          else top[ti] = ((mask << 24) | ++nb) >>> 0;
        }
      }
    }
  }
  let chunks: Uint8Array | null = null;
  if (uni) {
    chunks = new Uint8Array(stored.length * 32768);
    stored.forEach((c, i) => (chunks as Uint8Array).set(c, i * 32768));
  }
  return { L, ci, ck, top, bricks: brickBuf.slice(0, nb * 512), occ, uni, chunks, genMs: performance.now() - t0 };
}
