// The P1 sample garden: tiles x tiles copies of the 16 m garden tile (different seeds), 16 m high.
// Not the final scene; it exists to exercise the renderer, the player and the benchmarks.

import { hash3i } from '../core/noise';
import { buildBrickMap, type BrickMap } from '../vox/brickMap';
import { buildGardenTile, GROUND, paletteBytes, TILE, VOXEL_SIZE } from '../vox/gardenSample';
import { downsample, LOD_SEED_BASE } from '../vox/lod';
import { VoxelVolume } from '../vox/volume';

export const WORLD_HEIGHT_CHUNKS = 20;
export const LOD_LEVELS = 4;

export interface SampleWorld {
  vol: VoxelVolume;
  /** Every level of detail, lods[0] === vol. Edits keep them in step. */
  lods: VoxelVolume[];
  map: BrickMap;
  /** 256 x 1 RGBA8: sRGB colour, roughness in alpha. */
  palette: Uint8Array;
  tiles: number;
  density: number;
  /** Feet position (metres) and yaw of the spawn point. */
  spawn: { x: number; z: number; yaw: number };
  /** Foot of the test stair (metres), walking toward +x climbs it. */
  stair: { x: number; z: number; topX: number; topY: number };
  timings: { generateMs: number; lodMs: number; brickMs: number };
  stats: { solid: number; volumeMB: number; lodSolid: number[] };
}

const ROUGHNESS: [number[], number][] = [
  [[6, 7, 14], 0.72],
  [[9, 10, 11, 12, 13], 0.86],
  [[3, 4, 5, 15, 17, 18, 25, 26, 27, 28, 29, 30, 31], 0.58],
  [[19, 20, 21, 22, 23, 24], 0.5],
  [[35, 36, 37], 0.8],
  [[38], 0.42],
];

export function samplePalette(): Uint8Array {
  const pal = paletteBytes();
  for (let i = 0; i < 256; i++) pal[i * 4 + 3] = Math.round(0.92 * 255);
  for (const [ids, r] of ROUGHNESS) for (const id of ids) pal[id * 4 + 3] = Math.round(r * 255);
  return pal;
}

export interface SampleWorldOptions {
  tiles: number;
  density: number;
  /** Benchmark: fill ratio of the tree leaf clusters (default 0.5). */
  leafFill?: number;
  /** Benchmark: adds a 14 m x 6 m x 9 m block of random single voxels with this fill ratio. */
  cloud?: number;
}

export function buildSampleWorld(opts: SampleWorldOptions): SampleWorld {
  const { tiles, density } = opts;
  const t0 = performance.now();
  const chunksPerTile = TILE / 32;
  // Shared memory (when the page is cross-origin isolated): the physics worker reads the voxels directly.
  const vol = new VoxelVolume(tiles * chunksPerTile, WORLD_HEIGHT_CHUNKS, tiles * chunksPerTile, VOXEL_SIZE, true);
  const mid = tiles >> 1;
  for (let tz = 0; tz < tiles; tz++) {
    for (let tx = 0; tx < tiles; tx++) {
      buildGardenTile(vol, {
        seed: 1000 + 77 * (tx + tiles * tz),
        density,
        ox: tx * TILE,
        oz: tz * TILE,
        terrace: tx === mid && tz === mid,
        leafFill: opts.leafFill,
      });
    }
  }
  if (opts.cloud && opts.cloud > 0) {
    // Worst case for ray marching: voxels too sparse to stop a ray soon, too dense to leap over.
    const limit = opts.cloud * 4294967296;
    const x0 = mid * TILE + 40;
    const z0 = mid * TILE + 250;
    for (let y = GROUND + 60; y < GROUND + 300; y++) {
      for (let z = z0; z < z0 + 370; z++) {
        for (let x = x0; x < x0 + 560; x++) {
          if (hash3i(x, y, z, 4242) < limit) vol.set(x, y, z, 30);
        }
      }
    }
  }
  vol.compact();
  const t1 = performance.now();

  const lods: VoxelVolume[] = [vol];
  const palette = samplePalette();
  for (let l = 1; l < LOD_LEVELS; l++) lods.push(downsample(lods[l - 1], LOD_SEED_BASE + l, palette));
  const t2 = performance.now();

  const map = buildBrickMap(lods);
  const t3 = performance.now();

  const s0 = vol.stats();
  const ox = mid * TILE;
  const oz = mid * TILE;
  return {
    vol,
    lods,
    map,
    palette,
    tiles,
    density,
    spawn: { x: (ox + 150) * VOXEL_SIZE, z: (oz + 200) * VOXEL_SIZE, yaw: -1.05 },
    stair: {
      x: (ox + 190) * VOXEL_SIZE,
      z: (oz + 280) * VOXEL_SIZE,
      topX: (ox + 320) * VOXEL_SIZE,
      topY: (GROUND + 30) * VOXEL_SIZE,
    },
    timings: { generateMs: t1 - t0, lodMs: t2 - t1, brickMs: t3 - t2 },
    stats: { solid: s0.solid, volumeMB: s0.bytes / 1048576, lodSolid: lods.map((v, i) => (i === 0 ? s0.solid : v.stats().solid)) },
  };
}
