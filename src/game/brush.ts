// What the brush can place: single materials and small procedural patterns (masonry, planks,
// paving) evaluated per voxel in world coordinates, so separately placed blobs line up.

import { hash3i } from '../core/noise';
import { MAT } from '../vox/gardenSample';
import type { MaterialFn } from './editor';

export interface BrushMaterial {
  name: string;
  /** Palette material that represents it (HUD swatch, brush ring). */
  swatch: number;
  material: number | MaterialFn;
}

const brick: MaterialFn = (x, y, z) => {
  // 3-voxel courses with a joint on top; bricks 7 x 7 voxels in plan plus a joint, shifted every course
  if (y % 3 === 2) return MAT.MORTAR;
  const course = (y / 3) | 0;
  const shift = (course & 1) * 4;
  const u = x + shift;
  const w = z + shift;
  if ((u & 7) === 7 || (w & 7) === 7) return MAT.MORTAR;
  const h = hash3i(u >> 3, course, w >> 3, 77) & 15;
  return h < 6 ? MAT.BRICK_A : h < 10 ? MAT.BRICK_B : h < 14 ? MAT.BRICK_C : MAT.BRICK_D;
};

const paving: MaterialFn = (x, y, z) => {
  if ((x & 15) === 15 || (z & 15) === 15) return MAT.MORTAR;
  return (hash3i(x >> 4, y >> 3, z >> 4, 78) & 1) !== 0 ? MAT.SLAB_A : MAT.SLAB_B;
};

const planks: MaterialFn = (x, y, z) => {
  if ((z & 7) === 7 || (y & 15) === 15) return MAT.PLANK_DARK;
  return (hash3i(x >> 5, y >> 4, z >> 3, 79) & 1) !== 0 ? MAT.PLANK_A : MAT.PLANK_B;
};

const hedge: MaterialFn = (x, y, z) => ((hash3i(x, y, z, 80) & 3) === 0 ? MAT.LEAF_HEDGE_B : MAT.LEAF_HEDGE_A);

const blossom: MaterialFn = (x, y, z) => {
  const h = hash3i(x, y, z, 81) & 15;
  return h < 9 ? MAT.LEAF_SHRUB_A : h < 12 ? MAT.PETAL_PINK : h < 14 ? MAT.PETAL_WHITE : MAT.PETAL_YELLOW;
};

export const BRUSH_MATERIALS: BrushMaterial[] = [
  { name: '红砖', swatch: MAT.BRICK_A, material: brick },
  { name: '石板', swatch: MAT.SLAB_A, material: paving },
  { name: '木板', swatch: MAT.PLANK_A, material: planks },
  { name: '泥土', swatch: MAT.SOIL, material: MAT.SOIL },
  { name: '草皮', swatch: MAT.TURF, material: MAT.TURF },
  { name: '岩石', swatch: MAT.ROCK, material: MAT.ROCK },
  { name: '铁', swatch: MAT.IRON, material: MAT.IRON },
  { name: '树篱', swatch: MAT.LEAF_HEDGE_B, material: hedge },
  { name: '花丛（可穿过）', swatch: MAT.PETAL_PINK, material: blossom },
];

/** Brush radius steps, voxels (2.5 cm each). */
export const BRUSH_RADII = [2, 3, 4, 6, 8, 12, 16, 20, 24, 32];
