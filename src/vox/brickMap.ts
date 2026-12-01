// GPU-ready sparse voxel structure built from one VoxelVolume per LOD.
//
//   top     R32UI 3D texture, one texel per 8^3 brick, all LODs stacked along z:
//             0                      empty brick
//             bits 24..31            occupancy of the brick's 2x2x2 sub-blocks (4^3 voxels each)
//             bit 23 set             the whole brick is one material, stored in bits 0..7
//             bit 23 clear           bits 0..22 = atlas brick index + 1
//   atlas   R8UI 3D texture of 8^3 bricks, 256 x 256 bricks per 8-voxel layer;
//           brick i sits at ((i & 255), (i >> 8) & 255, i >> 16) * 8
//   coarse  R8UI 3D texture, one texel per 32^3 chunk of LOD 0: Chebyshev distance (in chunks) to
//           the nearest chunk that holds anything, 0 for non-empty chunks. Valid for every LOD,
//           because a coarser level can only hold something where LOD 0 does.

import type { VoxelVolume } from './volume';

export const BRICK = 8;
export const ATLAS_BRICKS = 256;
export const ATLAS_SIZE = ATLAS_BRICKS * BRICK;
export const ATLAS_LAYER_BYTES = ATLAS_SIZE * ATLAS_SIZE * BRICK;
export const UNIFORM_FLAG = 0x800000;

export interface BrickMap {
  lods: number;
  /** LOD 0 size in voxels. */
  dims: [number, number, number];
  topSize: [number, number, number];
  /** z offset of each LOD inside `top`. */
  topZ: number[];
  top: Uint32Array;
  /** Atlas layers, each ATLAS_SIZE x ATLAS_SIZE x BRICK voxels. */
  atlasLayers: Uint8Array[];
  /** Bricks stored in the atlas, per LOD. */
  atlasBricks: number[];
  /** Bricks that are one solid material and need no atlas storage, per LOD. */
  uniformBricks: number[];
  coarseSize: [number, number, number];
  coarse: Uint8Array;
}

export function buildBrickMap(vols: VoxelVolume[], wrapXZ = false): BrickMap {
  const v0 = vols[0];
  const tx = v0.cx * 4;
  const ty = v0.cy * 4;
  const topZ: number[] = [];
  let tz = 0;
  for (const v of vols) {
    topZ.push(tz);
    tz += v.cz * 4;
  }
  const top = new Uint32Array(tx * ty * tz);
  const layers: Uint8Array[] = [];
  const atlasBricks: number[] = [];
  const uniformBricks: number[] = [];
  let count = 0;

  for (let l = 0; l < vols.length; l++) {
    const v = vols[l];
    let stored = 0;
    let uniform = 0;
    for (let j = 0; j < v.cy; j++) {
      for (let k = 0; k < v.cz; k++) {
        for (let i = 0; i < v.cx; i++) {
          const ci = v.chunkIndex(i, j, k);
          const c = v.chunks[ci];
          if (!c) {
            const u = v.uniform[ci];
            if (u === 0) continue;
            const e = (0xff000000 | UNIFORM_FLAG | u) >>> 0;
            for (let by = 0; by < 4; by++) {
              for (let bz = 0; bz < 4; bz++) {
                const row = i * 4 + tx * (j * 4 + by + ty * (topZ[l] + k * 4 + bz));
                top.fill(e, row, row + 4);
              }
            }
            uniform += 64;
            continue;
          }
          for (let by = 0; by < 4; by++) {
            for (let bz = 0; bz < 4; bz++) {
              for (let bx = 0; bx < 4; bx++) {
                const base = (bx * 8) | ((bz * 8) << 5) | ((by * 8) << 10);
                const first = c[base];
                let same = true;
                let mask = 0;
                for (let y = 0; y < 8; y++) {
                  for (let z = 0; z < 8; z++) {
                    const row = base + (z << 5) + (y << 10);
                    const sub = ((y >> 2) << 1) | ((z >> 2) << 2);
                    for (let x = 0; x < 8; x++) {
                      const m = c[row + x];
                      if (m !== first) same = false;
                      if (m !== 0) mask |= 1 << (sub | (x >> 2));
                    }
                  }
                }
                if (mask === 0) continue;
                const ti = i * 4 + bx + tx * (j * 4 + by + ty * (topZ[l] + k * 4 + bz));
                if (same) {
                  top[ti] = ((mask << 24) | UNIFORM_FLAG | first) >>> 0;
                  uniform++;
                  continue;
                }
                const idx = count++;
                const layer = idx >> 16;
                if (layer >= layers.length) layers.push(new Uint8Array(ATLAS_LAYER_BYTES));
                const dst = layers[layer];
                const ax = (idx & 255) * 8;
                const ay = ((idx >> 8) & 255) * 8;
                for (let z = 0; z < 8; z++) {
                  for (let y = 0; y < 8; y++) {
                    const srow = base + (z << 5) + (y << 10);
                    const drow = ax + ATLAS_SIZE * (ay + y + ATLAS_SIZE * z);
                    for (let x = 0; x < 8; x++) dst[drow + x] = c[srow + x];
                  }
                }
                top[ti] = ((mask << 24) | (idx + 1)) >>> 0;
                stored++;
              }
            }
          }
        }
      }
    }
    atlasBricks.push(stored);
    uniformBricks.push(uniform);
  }

  return {
    lods: vols.length,
    dims: [v0.sx, v0.sy, v0.sz],
    topSize: [tx, ty, tz],
    topZ,
    top,
    atlasLayers: layers,
    atlasBricks,
    uniformBricks,
    coarseSize: [v0.cx, v0.cy, v0.cz],
    coarse: buildCoarse(v0, wrapXZ),
  };
}

/** Multi-source breadth-first search over the 26-neighbourhood = exact Chebyshev distance. */
function buildCoarse(v: VoxelVolume, wrapXZ: boolean): Uint8Array {
  const { cx, cy, cz } = v;
  const dist = new Uint8Array(cx * cy * cz).fill(255);
  let frontier: number[] = [];
  for (let j = 0; j < cy; j++) {
    for (let k = 0; k < cz; k++) {
      for (let i = 0; i < cx; i++) {
        const ci = v.chunkIndex(i, j, k);
        if (v.chunks[ci] || v.uniform[ci] !== 0) {
          const q = i + cx * (j + cy * k);
          dist[q] = 0;
          frontier.push(q);
        }
      }
    }
  }
  for (let d = 1; d < 255 && frontier.length > 0; d++) {
    const next: number[] = [];
    for (const q of frontier) {
      const i = q % cx;
      const j = ((q / cx) | 0) % cy;
      const k = (q / (cx * cy)) | 0;
      for (let dk = -1; dk <= 1; dk++) {
        let nk = k + dk;
        if (wrapXZ) nk = (nk + cz) % cz;
        else if (nk < 0 || nk >= cz) continue;
        for (let dj = -1; dj <= 1; dj++) {
          const nj = j + dj;
          if (nj < 0 || nj >= cy) continue;
          for (let di = -1; di <= 1; di++) {
            let ni = i + di;
            if (wrapXZ) ni = (ni + cx) % cx;
            else if (ni < 0 || ni >= cx) continue;
            const nq = ni + cx * (nj + cy * nk);
            if (dist[nq] > d) {
              dist[nq] = d;
              next.push(nq);
            }
          }
        }
      }
    }
    frontier = next;
  }
  return dist;
}
