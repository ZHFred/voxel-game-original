// Voxel edits on the main thread. One call changes the voxels, recomputes the coarser levels of
// detail over the touched region, rebuilds the affected bricks and pushes them to the GPU, so the
// very next frame renders the new world. It also reports which voxels started or stopped being
// collidable, which is all the physics worker needs.

import { packVoxel } from '../physics/protocol';
import { UNIFORM_FLAG, type BrickMap } from '../vox/brickMap';
import { COLLIDABLE } from '../vox/gardenSample';
import { downsampleCell, LOD_SEED_BASE } from '../vox/lod';
import type { VoxelVolume } from '../vox/volume';

export interface BrickUploader {
  /** Bricks the GPU atlas has room for. */
  readonly atlasCapacity: number;
  uploadBrick(slot: number, data: Uint8Array): void;
  uploadTop(x: number, y: number, z: number, w: number, h: number, d: number, data: Uint32Array): void;
  uploadCoarse(data: Uint8Array): void;
  endUploads(): void;
}

/** Level 0 brick directory of the streaming terrain (replaces the BrickMap arrays there). */
export interface ClipTop {
  /** Directory entry of a brick (world brick coordinates), -1 when its column is not loaded. */
  getTop(bx: number, by: number, bz: number): number;
  setTop(bx: number, by: number, bz: number, e: number): void;
  /** Atlas slot, -1 when the atlas is full. */
  allocBrick(): number;
  freeBrick(slot: number): void;
  /** Uploads the directory entries changed since the last flush. */
  flush(): void;
}

export interface EditResult {
  /** added / removed coordinates are relative to this voxel. */
  base: [number, number, number];
  /** Voxels whose material changed. */
  changed: number;
  /** Voxels that became / stopped being collidable (packVoxel coordinates). */
  added: Uint32Array;
  removed: Uint32Array;
  /** Bricks rebuilt over all levels of detail. */
  bricks: number;
  /** Main-thread cost: voxel writes, LOD recompute, brick rebuild + texture uploads. */
  voxelMs: number;
  lodMs: number;
  brickMs: number;
  /** Changed region, voxels, inclusive (only meaningful when changed > 0). */
  box: [number, number, number, number, number, number];
}

/** Material per voxel, e.g. a masonry pattern. */
export type MaterialFn = (x: number, y: number, z: number) => number;

type Box = [number, number, number, number, number, number];
const emptyBox = (): Box => [1e9, 1e9, 1e9, -1, -1, -1];

export class WorldEditor {
  /** Layers below this cannot be edited: the world keeps a floor nobody can dig through. */
  static readonly BEDROCK = 2;
  /** Set when the brick atlas ran out of room; the caller has to rebuild the brick map. */
  overflow = false;

  private lods: VoxelVolume[];
  private map: BrickMap;
  private palette: Uint8Array;
  private gpu: BrickUploader;
  private free: number[] = [];
  private next: number;
  private brick = new Uint8Array(512);
  private added = new Uint32Array(1 << 18);
  private removed = new Uint32Array(1 << 18);
  private nAdded = 0;
  private nRemoved = 0;
  private dirty: Box = emptyBox();
  private clip: ClipTop | null;

  constructor(lods: VoxelVolume[], map: BrickMap, palette: Uint8Array, gpu: BrickUploader, clip: ClipTop | null = null) {
    const v = lods[0];
    this.clip = clip;
    if (!clip && (v.sx > 2048 || v.sz > 2048 || v.sy > 1024)) throw new Error('world too large for packed edit coordinates');
    this.lods = lods;
    this.map = map;
    this.palette = palette;
    this.gpu = gpu;
    this.next = map.atlasBricks.reduce((s, n) => s + n, 0);
  }

  /** Atlas bricks in use and free for reuse. */
  get atlasUse(): { used: number; free: number; capacity: number } {
    return { used: this.next - this.free.length, free: this.free.length, capacity: this.gpu.atlasCapacity };
  }

  /**
   * Sphere brush, centre and radius in voxels (voxel (x, y, z) has its centre at x + 0.5, ...).
   * material 0 digs. Otherwise voxels that are air or soft vegetation are filled; `keep` can veto
   * single voxels (the player's body, rigid bodies). yMin / yMax (voxel layers, inclusive) restrict
   * the edit to a slab of the sphere, so a large edit can be spread over several frames.
   */
  sphere(
    cx: number,
    cy: number,
    cz: number,
    r: number,
    material: number | MaterialFn,
    keep: ((x: number, y: number, z: number) => boolean) | null = null,
    yMin = -Infinity,
    yMax = Infinity,
  ): EditResult {
    const t0 = performance.now();
    const v = this.lods[0];
    this.nAdded = this.nRemoved = 0;
    const dig = material === 0;
    const matFn = typeof material === 'function' ? material : null;
    const mat = typeof material === 'number' ? material : 0;
    const box = emptyBox();
    let changed = 0;
    const r2 = r * r;
    const ya = Math.max(WorldEditor.BEDROCK, Math.ceil(cy - r - 0.5), yMin);
    const yb = Math.min(v.sy - 1, Math.floor(cy + r - 0.5), yMax);
    const wrap = v.wrap;
    // streaming world: packed coordinates are relative to the corner of the brush box
    const base: [number, number, number] = wrap ? [Math.floor(cx - r - 1), Math.max(0, Math.floor(cy - r - 1)), Math.floor(cz - r - 1)] : [0, 0, 0];
    const [bx0, by0, bz0] = base;
    const za = wrap ? Math.ceil(cz - r - 0.5) : Math.max(0, Math.ceil(cz - r - 0.5));
    const zb = wrap ? Math.floor(cz + r - 0.5) : Math.min(v.sz - 1, Math.floor(cz + r - 0.5));
    for (let y = ya; y <= yb; y++) {
      const dy = y + 0.5 - cy;
      for (let z = za; z <= zb; z++) {
        const dz = z + 0.5 - cz;
        const rem = r2 - dy * dy - dz * dz;
        if (rem < 0) continue;
        const w = Math.sqrt(rem);
        const xa = wrap ? Math.ceil(cx - w - 0.5) : Math.max(0, Math.ceil(cx - w - 0.5));
        const xb = wrap ? Math.floor(cx + w - 0.5) : Math.min(v.sx - 1, Math.floor(cx + w - 0.5));
        let lo = -1;
        let hi = -1;
        const row = ((z & 31) << 5) | ((y & 31) << 10);
        const chunkRow = v.cx * ((z >> 5) + v.cz * (y >> 5));
        let x = xa;
        while (x <= xb) {
          // one run inside a single chunk
          const end = Math.min(xb, x | 31);
          const ci = wrap ? v.chunkIndex(x >> 5, y >> 5, z >> 5) : (x >> 5) + chunkRow;
          if (wrap && v.col(x, z) < 0) {
            x = end + 1;
            continue;
          }
          let c = v.chunks[ci];
          if (!c) {
            const u = v.uniform[ci];
            if (dig ? u === 0 : u !== 0 && COLLIDABLE[u] !== 0) {
              x = end + 1;
              continue;
            }
            c = v.allocChunk(ci, u);
          }
          for (; x <= end; x++) {
            const o = row | (x & 31);
            const old = c[o];
            let nw = 0;
            if (dig) {
              if (old === 0) continue;
            } else {
              if (old !== 0 && COLLIDABLE[old] !== 0) continue;
              if (keep && !keep(x, y, z)) continue;
              nw = matFn ? matFn(x, y, z) : mat;
              if (nw === old) continue;
            }
            c[o] = nw;
            changed++;
            if (lo < 0) lo = x;
            hi = x;
            if (COLLIDABLE[old] !== COLLIDABLE[nw]) {
              if (COLLIDABLE[nw] !== 0) this.pushAdded(packVoxel(x - bx0, y - by0, z - bz0));
              else this.pushRemoved(packVoxel(x - bx0, y - by0, z - bz0));
            }
          }
        }
        if (lo >= 0) {
          if (lo < box[0]) box[0] = lo;
          if (hi > box[3]) box[3] = hi;
          if (y < box[1]) box[1] = y;
          if (y > box[4]) box[4] = y;
          if (z < box[2]) box[2] = z;
          if (z > box[5]) box[5] = z;
        }
      }
    }
    const t1 = performance.now();
    const res: EditResult = {
      base,
      changed,
      added: this.added.slice(0, this.nAdded),
      removed: this.removed.slice(0, this.nRemoved),
      bricks: 0,
      voxelMs: t1 - t0,
      lodMs: 0,
      brickMs: 0,
      box,
    };
    if (changed === 0) return res;

    // coarser levels: every cell whose children (or the neighbours that weigh into its colour) changed
    const boxes: Box[] = [box];
    for (let l = 1; l < this.lods.length; l++) {
      const src = this.lods[l - 1];
      const dst = this.lods[l];
      const b = boxes[l - 1];
      const c = emptyBox();
      const x0 = Math.max(0, (b[0] - 1) >> 1);
      const y0 = Math.max(0, (b[1] - 1) >> 1);
      const z0 = Math.max(0, (b[2] - 1) >> 1);
      const x1 = Math.min(dst.sx - 1, (b[3] + 1) >> 1);
      const y1 = Math.min(dst.sy - 1, (b[4] + 1) >> 1);
      const z1 = Math.min(dst.sz - 1, (b[5] + 1) >> 1);
      const seed = LOD_SEED_BASE + l;
      for (let y = y0; y <= y1; y++) {
        for (let z = z0; z <= z1; z++) {
          for (let x = x0; x <= x1; x++) {
            const m = downsampleCell(src, x, y, z, seed, this.palette);
            if (m === dst.get(x, y, z)) continue;
            dst.set(x, y, z, m);
            if (x < c[0]) c[0] = x;
            if (y < c[1]) c[1] = y;
            if (z < c[2]) c[2] = z;
            if (x > c[3]) c[3] = x;
            if (y > c[4]) c[4] = y;
            if (z > c[5]) c[5] = z;
          }
        }
      }
      if (c[3] < 0) break;
      boxes.push(c);
    }
    const t2 = performance.now();

    for (let l = 0; l < boxes.length; l++) {
      const b = boxes[l];
      this.dirty = emptyBox();
      for (let by = b[1] >> 3; by <= b[4] >> 3; by++) {
        for (let bz = b[2] >> 3; bz <= b[5] >> 3; bz++) {
          for (let bx = b[0] >> 3; bx <= b[3] >> 3; bx++) {
            this.updateBrick(l, bx, by, bz);
            res.bricks++;
          }
        }
      }
      if (!this.clip) this.flushTop();
    }
    if (this.clip) this.clip.flush();
    else this.updateCoarse(box);
    this.gpu.endUploads();
    res.lodMs = t2 - t1;
    res.brickMs = performance.now() - t2;
    return res;
  }

  private pushAdded(p: number): void {
    if (this.nAdded === this.added.length) {
      const g = new Uint32Array(this.added.length * 2);
      g.set(this.added);
      this.added = g;
    }
    this.added[this.nAdded++] = p;
  }

  private pushRemoved(p: number): void {
    if (this.nRemoved === this.removed.length) {
      const g = new Uint32Array(this.removed.length * 2);
      g.set(this.removed);
      this.removed = g;
    }
    this.removed[this.nRemoved++] = p;
  }

  /** Re-derives one brick of level l from the volume and updates directory and atlas. */
  private updateBrick(l: number, bx: number, by: number, bz: number): void {
    const v = this.lods[l];
    const map = this.map;
    const top = map.top;
    const clip = this.clip;
    const ti = bx + map.topSize[0] * (by + map.topSize[1] * (map.topZ[l] + bz));
    const old = clip ? clip.getTop(bx, by, bz) : top[ti];
    if (old === -1) return;
    const ci = v.chunkIndex(bx >> 2, by >> 2, bz >> 2);
    const c = v.chunks[ci];
    let entry = 0;
    let mixed = false;
    let mask = 0;
    const data = this.brick;
    if (!c) {
      const u = v.uniform[ci];
      entry = u === 0 ? 0 : (0xff000000 | UNIFORM_FLAG | u) >>> 0;
    } else {
      const base = ((bx & 3) * 8) | (((bz & 3) * 8) << 5) | (((by & 3) * 8) << 10);
      const first = c[base];
      let same = true;
      for (let z = 0; z < 8; z++) {
        for (let y = 0; y < 8; y++) {
          const row = base + (z << 5) + (y << 10);
          const sub = ((y >> 2) << 1) | ((z >> 2) << 2);
          const out = 8 * (y + 8 * z);
          for (let x = 0; x < 8; x++) {
            const m = c[row + x];
            data[out + x] = m;
            if (m !== first) same = false;
            if (m !== 0) mask |= 1 << (sub | (x >> 2));
          }
        }
      }
      if (mask === 0) entry = 0;
      else if (same) entry = ((mask << 24) | UNIFORM_FLAG | first) >>> 0;
      else mixed = true;
    }
    const oldSlot = old !== 0 && (old & UNIFORM_FLAG) === 0 ? (old & 0x7fffff) - 1 : -1;
    if (mixed) {
      let slot = oldSlot;
      if (slot < 0) {
        const reused = clip ? clip.allocBrick() : this.free.pop();
        if (reused !== undefined && reused >= 0) slot = reused;
        else if (!clip && this.next < this.gpu.atlasCapacity) slot = this.next++;
        else {
          this.overflow = !clip;
          return;
        }
      }
      this.gpu.uploadBrick(slot, data);
      entry = ((mask << 24) | (slot + 1)) >>> 0;
    } else if (oldSlot >= 0) {
      if (clip) clip.freeBrick(oldSlot);
      else this.free.push(oldSlot);
    }
    if (entry === old) return;
    if (clip) {
      clip.setTop(bx, by, bz, entry);
      return;
    }
    top[ti] = entry;
    const d = this.dirty;
    const tz = map.topZ[l] + bz;
    if (bx < d[0]) d[0] = bx;
    if (by < d[1]) d[1] = by;
    if (tz < d[2]) d[2] = tz;
    if (bx > d[3]) d[3] = bx;
    if (by > d[4]) d[4] = by;
    if (tz > d[5]) d[5] = tz;
  }

  /** Uploads the box of directory entries that changed. */
  private flushTop(): void {
    const d = this.dirty;
    if (d[3] < 0) return;
    const map = this.map;
    const w = d[3] - d[0] + 1;
    const h = d[4] - d[1] + 1;
    const dep = d[5] - d[2] + 1;
    const out = new Uint32Array(w * h * dep);
    let p = 0;
    for (let z = d[2]; z <= d[5]; z++) {
      for (let y = d[1]; y <= d[4]; y++) {
        const row = d[0] + map.topSize[0] * (y + map.topSize[1] * z);
        out.set(map.top.subarray(row, row + w), p);
        p += w;
      }
    }
    this.gpu.uploadTop(d[0], d[1], d[2], w, h, dep, out);
  }

  /**
   * The chunk distance field only has to learn about chunks that were empty and now hold something:
   * distances can only shrink, and the new minimum is the distance to the new chunk. Chunks that
   * became empty keep their (too small, therefore still safe) values.
   */
  private updateCoarse(b: Box): void {
    const v = this.lods[0];
    const [cx, cy, cz] = this.map.coarseSize;
    const coarse = this.map.coarse;
    let dirty = false;
    for (let j = b[1] >> 5; j <= b[4] >> 5; j++) {
      for (let k = b[2] >> 5; k <= b[5] >> 5; k++) {
        for (let i = b[0] >> 5; i <= b[3] >> 5; i++) {
          if (coarse[i + cx * (j + cy * k)] === 0) continue;
          const ci = v.chunkIndex(i, j, k);
          if (!v.chunks[ci] && v.uniform[ci] === 0) continue;
          for (let kk = 0; kk < cz; kk++) {
            const dk = Math.abs(kk - k);
            for (let jj = 0; jj < cy; jj++) {
              const djk = Math.max(dk, Math.abs(jj - j));
              const row = cx * (jj + cy * kk);
              for (let ii = 0; ii < cx; ii++) {
                const dist = Math.max(djk, Math.abs(ii - i));
                if (coarse[row + ii] > dist) coarse[row + ii] = dist;
              }
            }
          }
          dirty = true;
        }
      }
    }
    if (dirty) this.gpu.uploadCoarse(coarse);
  }
}
