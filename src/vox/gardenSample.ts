// A 16 m x 12.8 m x 16 m patch of dense garden at 2.5 cm voxels: Flemish-bond brick wall with ivy,
// a packed flower border, stone paving with planted joints, a lawn of single-voxel blades, a clipped
// hedge, shrubs and one tree. Used to measure face density and render cost; the stamps (flowers,
// leaf blobs, branches, masonry) are written so the real scene generator can reuse them.

import { hash2i, hash3i, perlin2 } from '../core/noise';
import { VoxelVolume } from './volume';

export const VOXEL_SIZE = 0.025;
export const SAMPLE_CHUNKS: readonly [number, number, number] = [20, 16, 20];
export const GROUND = 16;

export const MAT = {
  AIR: 0,
  SOIL: 1,
  TURF: 2,
  GRASS_A: 3,
  GRASS_B: 4,
  GRASS_C: 5,
  SLAB_A: 6,
  SLAB_B: 7,
  MOSS: 8,
  MORTAR: 9,
  BRICK_A: 10,
  BRICK_B: 11,
  BRICK_C: 12,
  BRICK_D: 13,
  COPING: 14,
  IVY: 15,
  STEM: 16,
  LEAF_BED_A: 17,
  LEAF_BED_B: 18,
  PETAL_WHITE: 19,
  PETAL_PINK: 20,
  PETAL_PURPLE: 21,
  PETAL_YELLOW: 22,
  PETAL_BLUE: 23,
  PETAL_RED: 24,
  LEAF_HEDGE_A: 25,
  LEAF_HEDGE_B: 26,
  LEAF_SHRUB_A: 27,
  LEAF_SHRUB_B: 28,
  LEAF_TREE_A: 29,
  LEAF_TREE_B: 30,
  LEAF_TREE_C: 31,
  BARK_A: 32,
  BARK_B: 33,
  TWIG: 34,
  PLANK_A: 35,
  PLANK_B: 36,
  PLANK_DARK: 37,
  IRON: 38,
  ROCK: 39,
} as const;

/** 1 for materials that stop the player and rigid bodies. Flowers, grass blades and loose foliage do not. */
export const COLLIDABLE = new Uint8Array(256);
for (const id of [1, 2, 6, 7, 8, 9, 10, 11, 12, 13, 14, 25, 26, 32, 33, 35, 36, 37, 38, 39, 40, 41, 42]) COLLIDABLE[id] = 1;

/** sRGB colours per material id. */
const COLORS: Record<number, readonly [number, number, number]> = {
  1: [78, 58, 42],
  2: [60, 94, 40],
  3: [96, 150, 52],
  4: [122, 174, 62],
  5: [78, 128, 46],
  6: [170, 166, 154],
  7: [150, 148, 140],
  8: [88, 122, 52],
  9: [198, 188, 166],
  10: [168, 86, 60],
  11: [150, 72, 52],
  12: [186, 102, 68],
  13: [114, 64, 52],
  14: [190, 182, 162],
  15: [50, 98, 46],
  16: [72, 112, 50],
  17: [64, 120, 50],
  18: [90, 144, 60],
  19: [240, 238, 226],
  20: [228, 134, 170],
  21: [142, 98, 192],
  22: [242, 208, 72],
  23: [98, 122, 216],
  24: [208, 62, 60],
  25: [42, 88, 42],
  26: [56, 106, 48],
  27: [64, 114, 50],
  28: [84, 134, 56],
  29: [58, 106, 46],
  30: [78, 130, 52],
  31: [100, 150, 60],
  32: [94, 74, 56],
  33: [72, 58, 46],
  34: [80, 64, 48],
  35: [188, 146, 96],
  36: [170, 128, 82],
  37: [116, 82, 52],
  38: [78, 82, 90],
  39: [118, 116, 112],
};

/** Material groups for reporting face density. */
export const MAT_GROUPS: Record<string, readonly number[]> = {
  ground: [1, 2],
  grass: [3, 4, 5],
  paving: [6, 7, 8],
  wall: [9, 10, 11, 12, 13, 14, 15],
  flowers: [16, 17, 18, 19, 20, 21, 22, 23, 24],
  hedge: [25, 26],
  shrubs: [27, 28, 34],
  tree: [29, 30, 31, 32, 33],
};

/** 256 x 1 RGBA8 palette (sRGB). */
export function paletteBytes(): Uint8Array {
  const out = new Uint8Array(256 * 4);
  for (const key of Object.keys(COLORS)) {
    const id = Number(key);
    const c = COLORS[id];
    out[id * 4] = c[0];
    out[id * 4 + 1] = c[1];
    out[id * 4 + 2] = c[2];
    out[id * 4 + 3] = 255;
  }
  return out;
}

export function createSampleVolume(): VoxelVolume {
  return new VoxelVolume(SAMPLE_CHUNKS[0], SAMPLE_CHUNKS[1], SAMPLE_CHUNKS[2], VOXEL_SIZE);
}

/** Edge of one garden tile in voxels (16 m). */
export const TILE = 640;

export interface GardenTileOptions {
  seed: number;
  /** 1 = the density measured in the feasibility round; 2 and 4 pack the border and the tree crowns tighter. */
  density?: number;
  /** Tile origin in the volume (voxels). */
  ox?: number;
  oz?: number;
  /** Adds a raised stone terrace with a five-step stair (15 cm risers). */
  terrace?: boolean;
  /** Fill ratio of the tree leaf clusters (default 0.5). Low values give thin, see-through crowns. */
  leafFill?: number;
}

/** The single 16 m tile used by the feasibility benchmark. */
export function buildGardenSample(vol: VoxelVolume, seed: number): void {
  buildGardenTile(vol, { seed });
  vol.compact();
}

/** Writes one garden tile. Call vol.compact() once after the last tile. */
export function buildGardenTile(vol: VoxelVolume, opts: GardenTileOptions): void {
  const seed = opts.seed;
  const density = opts.density ?? 1;
  const leafFill = opts.leafFill ?? 0.5;
  const ox = opts.ox ?? 0;
  const oz = opts.oz ?? 0;
  const SX = TILE;
  const SZ = TILE;
  const G = GROUND;
  const set = (x: number, y: number, z: number, m: number): void => vol.set(ox + (x | 0), y | 0, oz + (z | 0), m);
  const r2 = (x: number, z: number, salt: number): number => hash2i(x | 0, z | 0, seed + salt) / 4294967296;
  const r3 = (x: number, y: number, z: number, salt: number): number => hash3i(x | 0, y | 0, z | 0, seed + salt) / 4294967296;

  const ball = (cx: number, cy: number, cz: number, r: number, m: number): void => {
    const ri = Math.ceil(r);
    const rr = r * r;
    const bx = Math.round(cx);
    const by = Math.round(cy);
    const bz = Math.round(cz);
    for (let dy = -ri; dy <= ri; dy++) {
      for (let dz = -ri; dz <= ri; dz++) {
        for (let dx = -ri; dx <= ri; dx++) {
          if (dx * dx + dy * dy + dz * dz <= rr) set(bx + dx, by + dy, bz + dz, m);
        }
      }
    }
  };
  const limb = (x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, ra: number, rb: number, m: number): void => {
    const steps = Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0, z1 - z0)));
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      const r = ra + (rb - ra) * t;
      if (r < 0.75) set(Math.round(x0 + (x1 - x0) * t), Math.round(y0 + (y1 - y0) * t), Math.round(z0 + (z1 - z0) * t), m);
      else ball(x0 + (x1 - x0) * t, y0 + (y1 - y0) * t, z0 + (z1 - z0) * t, r, m);
    }
  };
  /** Loose cluster of leaf voxels: a slightly flattened ball filled at `fill` density. */
  const leafBlob = (cx: number, cy: number, cz: number, r: number, fill: number, ma: number, mb: number, salt: number): void => {
    const ri = Math.ceil(r);
    const rr = r * r;
    const bx = Math.round(cx);
    const by = Math.round(cy);
    const bz = Math.round(cz);
    for (let dy = -ri; dy <= ri; dy++) {
      for (let dz = -ri; dz <= ri; dz++) {
        for (let dx = -ri; dx <= ri; dx++) {
          if (dx * dx + dy * dy * 1.7 + dz * dz > rr) continue;
          const h = hash3i(bx + dx, by + dy, bz + dz, seed + salt);
          if ((h & 1023) / 1024 < fill) set(bx + dx, by + dy, bz + dz, (h >> 12) & 1 ? ma : mb);
        }
      }
    }
  };

  // ---- ground ------------------------------------------------------------------------------
  vol.fillBox(ox, 0, oz, ox + SX, G, oz + SZ, MAT.SOIL);

  const WALL_X1 = 420;
  const WALL_T = 9;
  const WALL_H = 120;
  const BED_Z1 = 110;
  const PATH_Z1 = 235;

  // ---- brick wall, Flemish bond: 7-voxel stretchers, 3-voxel headers, 1-voxel joints, 3-voxel courses
  for (let y = 0; y < WALL_H; y++) {
    const course = (y / 3) | 0;
    const shift = (course & 1) * 6;
    for (let x = 0; x < WALL_X1; x++) {
      const u = (x + shift) % 12;
      let m: number = MAT.MORTAR;
      if (y % 3 !== 2 && u !== 7 && u !== 11) {
        const brick = (((x + shift) / 12) | 0) * 2 + (u > 7 ? 1 : 0);
        const h = hash2i(brick, course, seed + 11) & 15;
        m = h < 6 ? MAT.BRICK_A : h < 10 ? MAT.BRICK_B : h < 14 ? MAT.BRICK_C : MAT.BRICK_D;
      }
      for (let z = 0; z < WALL_T; z++) set(x, G + y, z, z === 0 || z === WALL_T - 1 || x === WALL_X1 - 1 ? m : MAT.BRICK_B);
    }
  }
  vol.fillBox(ox, G + WALL_H, oz, ox + WALL_X1 + 1, G + WALL_H + 3, oz + WALL_T + 1, MAT.COPING);
  const ivyCut = density >= 4 ? -0.1 : density >= 2 ? 0.04 : 0.16;
  for (let y = 0; y < WALL_H; y++) {
    for (let x = 0; x < WALL_X1; x++) {
      if (perlin2(x / 45, y / 45, seed + 21) < ivyCut || r3(x, y, 9, 22) > 0.62) continue;
      set(x, G + y, WALL_T, MAT.IVY);
      if (r3(x, y, 10, 23) < 0.3) set(x, G + y, WALL_T + 1, MAT.IVY);
    }
  }

  // ---- flower stamps -------------------------------------------------------------------------
  const petals = [MAT.PETAL_WHITE, MAT.PETAL_WHITE, MAT.PETAL_PINK, MAT.PETAL_PURPLE, MAT.PETAL_YELLOW, MAT.PETAL_BLUE, MAT.PETAL_RED];
  const umbelHead = (x: number, y: number, z: number, rad: number, salt: number): void => {
    for (let dz = -rad; dz <= rad; dz++) {
      for (let dx = -rad; dx <= rad; dx++) {
        const d2 = dx * dx + dz * dz;
        if (d2 > rad * rad + 1) continue;
        if (r3(x + dx, y, z + dz, salt) < 0.72) set(x + dx, y + (d2 < rad ? 1 : 0), z + dz, MAT.PETAL_WHITE);
      }
    }
  };
  const umbel = (px: number, pz: number, salt: number): void => {
    const h = 26 + ((r2(px, pz, salt) * 18) | 0);
    let x = px;
    let z = pz;
    for (let y = 0; y < h; y++) {
      if (y % 6 === 5) {
        x += ((r3(px, y, pz, salt + 1) * 3) | 0) - 1;
        z += ((r3(px, y, pz, salt + 2) * 3) | 0) - 1;
      }
      set(x, G + y, z, MAT.STEM);
      if (y > 4 && y < h * 0.6 && y % 7 === 3) {
        const dx = r3(px, y, pz, salt + 3) < 0.5 ? 1 : -1;
        for (let t = 1; t <= 3; t++) {
          set(x + dx * t, G + y + (t >> 1), z, MAT.LEAF_BED_A);
          set(x + dx * t, G + y + (t >> 1), z + 1, MAT.LEAF_BED_B);
        }
      }
      if (y === ((h * 0.7) | 0)) {
        for (let b = 0; b < 3; b++) {
          const ang = b * 2.1 + r2(px, pz, salt + 4) * 6.28;
          const len = 4 + ((r3(px, b, pz, salt + 5) * 4) | 0);
          const ex = x + Math.round(Math.cos(ang) * len);
          const ez = z + Math.round(Math.sin(ang) * len);
          const ey = G + y + len + 2;
          limb(x, G + y, z, ex, ey, ez, 0.5, 0.5, MAT.STEM);
          umbelHead(ex, ey, ez, 2 + ((r3(px, b, pz, salt + 6) * 2) | 0), salt + 7);
        }
      }
    }
    umbelHead(x, G + h, z, 3 + ((r2(px, pz, salt + 8) * 3) | 0), salt + 9);
  };
  const foxglove = (px: number, pz: number, salt: number): void => {
    const h = 36 + ((r2(px, pz, salt) * 24) | 0);
    const petal = r2(px, pz, salt + 1) < 0.6 ? MAT.PETAL_PINK : MAT.PETAL_PURPLE;
    for (let y = 0; y < h; y++) set(px, G + y, pz, MAT.STEM);
    for (let k = 0; k < 6; k++) {
      const ang = k * 1.05 + r2(px, pz, salt + 2) * 3;
      const len = 6 + ((r3(px, k, pz, salt + 3) * 4) | 0);
      for (let t = 1; t <= len; t++) {
        const lx = px + Math.round(Math.cos(ang) * t);
        const lz = pz + Math.round(Math.sin(ang) * t);
        const ly = G + 1 + Math.round(Math.sin((t / len) * 3.14) * 3);
        set(lx, ly, lz, MAT.LEAF_BED_A);
        set(lx + 1, ly, lz, MAT.LEAF_BED_B);
      }
    }
    const dirs = [1, 0, 0, 1, -1, 0, 0, -1];
    for (let y = (h * 0.42) | 0, k = 0; y < h - 1; y += 2, k++) {
      const dx = dirs[(k & 3) * 2];
      const dz = dirs[(k & 3) * 2 + 1];
      const big = y < h - 8 ? 2 : 1;
      for (let a = 0; a < big; a++) {
        for (let b = 0; b < big; b++) {
          set(px + dx * (1 + a), G + y - b, pz + dz * (1 + a), petal);
          set(px + dx * (1 + a) + dz, G + y - b, pz + dz * (1 + a) + dx, petal);
        }
      }
    }
  };
  const hosta = (px: number, pz: number, salt: number): void => {
    const leaves = 7 + ((r2(px, pz, salt) * 3) | 0);
    for (let k = 0; k < leaves; k++) {
      const ang = (k / leaves) * 6.283 + r2(px, pz, salt + 1);
      const len = 8 + ((r3(px, k, pz, salt + 2) * 7) | 0);
      const ca = Math.cos(ang);
      const sa = Math.sin(ang);
      const m = k & 1 ? MAT.LEAF_BED_A : MAT.LEAF_BED_B;
      for (let t = 0; t <= len; t++) {
        const s = Math.sin((t / len) * 3.1416);
        const wdt = Math.round(s * 3);
        const y = G + 2 + Math.round(s * 5);
        for (let w = -wdt; w <= wdt; w++) set(px + Math.round(ca * t - sa * w), y, pz + Math.round(sa * t + ca * w), m);
      }
    }
  };
  const daisy = (px: number, pz: number, base: number, salt: number): void => {
    const h = 5 + ((r2(px, pz, salt) * 8) | 0);
    const petal = petals[(r2(px, pz, salt + 1) * petals.length) | 0];
    for (let y = 0; y < h; y++) set(px, base + y, pz, MAT.STEM);
    set(px, base + h, pz, MAT.PETAL_YELLOW);
    set(px + 1, base + h, pz, petal);
    set(px - 1, base + h, pz, petal);
    set(px, base + h, pz + 1, petal);
    set(px, base + h, pz - 1, petal);
    if (r2(px, pz, salt + 2) < 0.5) {
      set(px + 1, base + h, pz + 1, petal);
      set(px - 1, base + h, pz - 1, petal);
      set(px + 1, base + h, pz - 1, petal);
      set(px - 1, base + h, pz + 1, petal);
    }
  };
  const tuft = (px: number, pz: number, salt: number): void => {
    for (let dz = -2; dz <= 2; dz++) {
      for (let dx = -2; dx <= 2; dx++) {
        const r = r2(px + dx, pz + dz, salt);
        if (r > 0.6) continue;
        const h = 2 + ((r * 12) | 0);
        const m = r < 0.3 ? MAT.LEAF_BED_A : MAT.LEAF_BED_B;
        for (let y = 0; y < h; y++) set(px + dx, G + y, pz + dz, m);
      }
    }
  };

  // ---- flower border ---------------------------------------------------------------------------
  const CELL = density >= 4 ? 5 : density >= 2 ? 7 : 9;
  for (let gz = 0; gz * CELL + WALL_T + 4 < BED_Z1 - 5; gz++) {
    for (let gx = 0; gx * CELL < SX - 5; gx++) {
      const px = gx * CELL + 2 + ((r2(gx, gz, 30) * 6) | 0);
      const pz = WALL_T + 4 + gz * CELL + ((r2(gx, gz, 31) * 6) | 0);
      const t = perlin2(px / 90, pz / 90, seed + 32);
      const pick = r2(gx, gz, 33);
      if (t < -0.22) {
        if (((gx + gz) & 1) === 0) hosta(px, pz, 34);
        else tuft(px, pz, 35);
      } else if (t < 0.12) {
        if (pick < 0.8) umbel(px, pz, 36);
        else daisy(px, pz, G, 37);
      } else if (t < 0.42) {
        if (pick < 0.75) foxglove(px, pz, 38);
        else tuft(px, pz, 39);
      } else if (pick < 0.5) umbel(px, pz, 40);
      else daisy(px, pz, G, 41);
      if (r2(gx, gz, 42) < 0.7) tuft(px + 4, pz + 4, 43);
    }
  }

  // ---- paving: 24-voxel stone slabs, 1-voxel joints with moss and grass ---------------------------
  for (let z = BED_Z1; z < PATH_Z1; z++) {
    for (let x = 0; x < SX; x++) {
      const joint = x % 25 === 24 || (z - BED_Z1) % 25 === 24;
      if (!joint) {
        const m = hash2i((x / 25) | 0, ((z - BED_Z1) / 25) | 0, seed + 44) & 1 ? MAT.SLAB_A : MAT.SLAB_B;
        set(x, G - 1, z, m);
        set(x, G - 2, z, m);
        continue;
      }
      const r = r2(x, z, 45);
      set(x, G - 1, z, r < 0.55 ? MAT.MOSS : MAT.SOIL);
      if (r < 0.2) {
        const h = 1 + ((r * 20) | 0);
        for (let y = 0; y < h; y++) set(x, G + y, z, r < 0.1 ? MAT.GRASS_A : MAT.GRASS_C);
      }
    }
  }
  for (let gz = 0; gz < 3; gz++) {
    for (let gx = 0; gx < SX / 50; gx++) {
      if (r2(gx, gz, 46) < 0.4) daisy(gx * 50 + 24, BED_Z1 + 24 + gz * 50, G, 47);
    }
  }

  // ---- lawn: one blade per column, height from low-frequency noise plus jitter -------------------
  for (let z = PATH_Z1; z < SZ; z++) {
    for (let x = 0; x < SX; x++) {
      set(x, G - 1, z, MAT.TURF);
      if (r2(x, z, 51) > 0.82) continue;
      const base = 3.5 + 3.5 * perlin2(x / 70, z / 70, seed + 52);
      const h = Math.max(1, Math.round(base * (0.35 + 1.1 * r2(x, z, 53))));
      const pick = r2(x, z, 54);
      const m = pick < 0.4 ? MAT.GRASS_A : pick < 0.7 ? MAT.GRASS_B : MAT.GRASS_C;
      for (let y = 0; y < h; y++) set(x, G + y, z, m);
    }
  }
  for (let gz = 0; gz * 36 + PATH_Z1 < SZ - 8; gz++) {
    for (let gx = 0; gx * 36 < SX - 8; gx++) {
      if (r2(gx, gz, 55) < 0.6) daisy(gx * 36 + 4 + ((r2(gx, gz, 56) * 28) | 0), PATH_Z1 + 4 + gz * 36 + ((r2(gx, gz, 57) * 28) | 0), G, 58);
    }
  }

  // ---- clipped hedge: leafy shell around a hollow, twiggy core ---------------------------------
  const HEDGE_W = 40;
  const HEDGE_H = 64;
  const HEDGE_Z0 = PATH_Z1 + 8;
  for (let y = 0; y < HEDGE_H; y++) {
    for (let z = HEDGE_Z0; z < SZ; z++) {
      for (let x = 0; x < HEDGE_W; x++) {
        const d = Math.min(x, HEDGE_W - 1 - x, HEDGE_H - 1 - y, z - HEDGE_Z0);
        const h = hash3i(x, y, z, seed + 60);
        if (d < 5) {
          if ((h & 1023) < 610) set(x, G + y, z, (h >> 12) & 1 ? MAT.LEAF_HEDGE_A : MAT.LEAF_HEDGE_B);
        } else if ((h & 1023) < 14) set(x, G + y, z, MAT.BARK_B);
      }
    }
  }

  // ---- shrubs ---------------------------------------------------------------------------------
  const rn = (i: number, k: number, salt: number): number => hash2i(i, k, seed + salt) / 4294967296;
  const shrub = (cx: number, cz: number, rx: number, ry: number, rz: number, salt: number): void => {
    const cy = G + ry * 0.85;
    for (let i = 0; i < 14; i++) {
      const a = rn(i, 0, salt) * 6.283;
      const e = 0.3 + rn(i, 1, salt) * 1.1;
      limb(cx, G, cz, cx + Math.cos(a) * Math.cos(e) * rx * 0.7, cy + Math.sin(e) * ry * 0.7, cz + Math.sin(a) * Math.cos(e) * rz * 0.7, 1.4, 0.6, MAT.TWIG);
    }
    const blobs = Math.round(520 * density);
    for (let i = 0; i < blobs; i++) {
      const a = rn(i, 2, salt) * 6.283;
      const cz2 = rn(i, 3, salt) * 2 - 1;
      const sr = Math.sqrt(1 - cz2 * cz2);
      const rho = (i < 520 ? 0.7 : 0.35) + 0.3 * rn(i, 4, salt);
      const y = cy + cz2 * ry * rho;
      if (y < G + 3) continue;
      leafBlob(cx + Math.cos(a) * sr * rx * rho, y, cz + Math.sin(a) * sr * rz * rho, 3 + rn(i, 5, salt) * 2.5, 0.55, MAT.LEAF_SHRUB_A, MAT.LEAF_SHRUB_B, salt + 6);
    }
  };
  shrub(150, 300, 44, 34, 40, 70);
  shrub(545, 300, 40, 38, 44, 80);
  shrub(120, 520, 46, 32, 42, 90);
  shrub(300, 588, 42, 36, 46, 100);
  shrub(585, 560, 40, 40, 40, 110);

  // ---- trees: trunk, 7 main limbs with secondary branches, crown of leaf clusters -----------------
  // `shell` clusters sit on the crown surface; `inner` ones fill the volume behind it with sparse
  // foliage, the case a ray marcher likes least (many near misses before a hit).
  const tree = (tx: number, tz: number, k: number, shell: number, inner: number, salt: number): void => {
    const trunkH = 172 * k;
    limb(tx, G - 2, tz, tx + 6 * k, G + trunkH, tz - 4 * k, 9.5 * k, 6 * k, MAT.BARK_A);
    const crownY = G + 250 * k;
    let blob = 0;
    for (let b = 0; b < 7; b++) {
      const a = (b / 7) * 6.283 + rn(b, 0, salt) * 0.6;
      const e = 0.35 + rn(b, 1, salt) * 0.6;
      const len = (92 + rn(b, 2, salt) * 40) * k;
      const sy = G + (108 + rn(b, 3, salt) * 60) * k;
      const sx = tx + 4 * k;
      const sz = tz - 3 * k;
      const ex = sx + Math.cos(a) * Math.cos(e) * len;
      const ey = sy + Math.sin(e) * len;
      const ez = sz + Math.sin(a) * Math.cos(e) * len;
      limb(sx, sy, sz, ex, ey, ez, 4.2 * k, 1.6, MAT.BARK_A);
      for (let s = 0; s < 5; s++) {
        const t = 0.35 + 0.65 * (s / 4);
        const bx = sx + (ex - sx) * t;
        const by = sy + (ey - sy) * t;
        const bz = sz + (ez - sz) * t;
        const a2 = a + (rn(b, 10 + s, salt + 1) - 0.5) * 2.6;
        const e2 = 0.2 + rn(b, 20 + s, salt + 1) * 1.0;
        const l2 = (38 + rn(b, 30 + s, salt + 1) * 34) * k;
        const fx = bx + Math.cos(a2) * Math.cos(e2) * l2;
        const fy = by + Math.sin(e2) * l2;
        const fz = bz + Math.sin(a2) * Math.cos(e2) * l2;
        limb(bx, by, bz, fx, fy, fz, 2.2, 0.8, MAT.BARK_B);
        for (let q = 0; q < 14; q++) {
          const u = 0.3 + 0.7 * (q / 13);
          blob++;
          leafBlob(
            bx + (fx - bx) * u + (rn(blob, 0, salt + 2) - 0.5) * 22,
            by + (fy - by) * u + (rn(blob, 1, salt + 2) - 0.5) * 16,
            bz + (fz - bz) * u + (rn(blob, 2, salt + 2) - 0.5) * 22,
            4 + rn(blob, 3, salt + 2) * 3.5,
            leafFill,
            MAT.LEAF_TREE_A,
            MAT.LEAF_TREE_B,
            salt + 3,
          );
        }
      }
    }
    for (let i = 0; i < shell + inner; i++) {
      const a = rn(i, 0, salt + 10) * 6.283;
      const c = rn(i, 1, salt + 10) * 1.7 - 0.7;
      const sr = Math.sqrt(Math.max(0, 1 - c * c));
      const rho = i < shell ? 0.72 + 0.28 * rn(i, 2, salt + 10) : 0.3 + 0.42 * rn(i, 2, salt + 10);
      leafBlob(
        tx + Math.cos(a) * sr * 135 * k * rho,
        crownY + c * 105 * k * rho,
        tz + Math.sin(a) * sr * 135 * k * rho,
        4 + rn(i, 3, salt + 10) * 3.5,
        i < shell ? leafFill : leafFill * 0.6,
        rn(i, 4, salt + 10) < 0.5 ? MAT.LEAF_TREE_A : MAT.LEAF_TREE_C,
        MAT.LEAF_TREE_B,
        salt + 11,
      );
    }
  };
  if (density >= 4) {
    tree(430, 440, 1.3, 10400, 5200, 120);
    tree(170, 420, 0.95, 5200, 2600, 140);
    tree(590, 390, 0.85, 4200, 2100, 160);
  } else if (density >= 2) {
    tree(430, 440, 1.15, 5200, 1300, 120);
    tree(170, 420, 0.8, 2600, 650, 140);
  } else {
    tree(430, 440, 1, 2600, 0, 120);
  }

  // ---- stone terrace, 0.75 m high, reached by five 15 cm x 30 cm steps -----------------------------
  if (opts.terrace) {
    vol.fillBox(ox + 270, G, oz + 245, ox + 370, G + 29, oz + 315, MAT.SLAB_B);
    vol.fillBox(ox + 270, G + 29, oz + 245, ox + 370, G + 30, oz + 315, MAT.SLAB_A);
    for (let i = 0; i < 5; i++) {
      vol.fillBox(ox + 210 + i * 12, G, oz + 260, ox + 270, G + (i + 1) * 6 - 1, oz + 300, MAT.SLAB_B);
      vol.fillBox(ox + 210 + i * 12, G + (i + 1) * 6 - 1, oz + 260, ox + 270, G + (i + 1) * 6, oz + 300, MAT.SLAB_A);
    }
  }
}

