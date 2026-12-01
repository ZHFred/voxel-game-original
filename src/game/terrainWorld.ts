// Streaming overworld: a clipmap of T_LODS levels, each a window of T_COLS x T_COLS chunk columns
// centred on the player and addressed modulo its size (nothing is ever moved). Columns are generated
// by a pool of workers, nearest first; results are placed within a per-frame time budget. Columns
// that leave a window give their atlas bricks (and, on level 0, their voxel chunks) back.

import type { ClipTop } from './editor';
import { UNIFORM_FLAG } from '../vox/brickMap';
import { T_COLS, T_LODS, T_SY, T_TOP_Y, type ColumnData } from '../vox/terrainGen';
import { NO_COLUMN, VoxelVolume } from '../vox/volume';

export interface ClipGpu {
  readonly atlasCapacity: number;
  readonly clipR: Float32Array;
  uploadBricks(slot: number, n: number, data: Uint8Array): void;
  uploadTop(x: number, y: number, z: number, w: number, h: number, d: number, data: Uint32Array): void;
  uploadOcc(x: number, y: number, z: number, h: number, data: Uint8Array): void;
  endUploads(): void;
}

const N = T_COLS;
const M = N - 1;
const SLOTS = N * N;
const ONES = new Uint8Array(64).fill(1);

export class TerrainWorld implements ClipTop {
  readonly vol: VoxelVolume;
  readonly seed: number;
  /** Per level: distance (voxels) from the player within which every column is loaded. */
  readonly loadedR = new Float32Array(T_LODS);
  /** Level 0 columns dropped since the last take (i, k pairs): the physics worker forgets them. */
  dropped: number[] = [];
  overflow = 0;
  /** Requests in flight per worker (raised while the world loads for the first time). */
  depth = 2;
  applied = 0;
  discarded = 0;
  genMsSum = 0;
  applyMsMax = 0;

  private gpu: ClipGpu;
  private workers: Worker[] = [];
  private busy: number[] = [];
  private keyI: Int32Array[] = [];
  private keyK: Int32Array[] = [];
  /** 0 = nothing, 1 = wanted, 2 = requested, 3 = loaded. */
  private state: Uint8Array[] = [];
  private tops: (Uint32Array | null)[][] = [];
  private center = new Int32Array(T_LODS * 2).fill(NO_COLUMN);
  private pending: number[] = [];
  private flying: number[] = [];
  private results: ColumnData[] = [];
  private free: Uint32Array;
  private nFree = 0;
  private next = 0;
  private run = new Uint8Array(512 * 64);
  private dirty = new Map<number, [number, number]>();
  private px = 0;
  private pz = 0;

  constructor(seed: number, voxelSize: number, gpu: ClipGpu, workers: number) {
    this.seed = seed;
    this.gpu = gpu;
    this.vol = new VoxelVolume(N, T_SY >> 5, N, voxelSize, true, true);
    this.free = new Uint32Array(gpu.atlasCapacity);
    for (let l = 0; l < T_LODS; l++) {
      this.keyI.push(new Int32Array(SLOTS).fill(NO_COLUMN));
      this.keyK.push(new Int32Array(SLOTS).fill(NO_COLUMN));
      this.state.push(new Uint8Array(SLOTS));
      this.tops.push(new Array<Uint32Array | null>(SLOTS).fill(null));
    }
    for (let w = 0; w < workers; w++) {
      const worker = new Worker(new URL('./terrainWorker.ts', import.meta.url), { type: 'module' });
      worker.onmessage = (e: MessageEvent): void => {
        this.busy[w]--;
        this.results.push(e.data as ColumnData);
      };
      this.workers.push(worker);
      this.busy.push(0);
    }
  }

  /** Call once per frame with the player position in voxels. Spends at most about budgetMs placing results. */
  update(px: number, pz: number, budgetMs: number): void {
    const t0 = performance.now();
    this.px = px;
    this.pz = pz;
    for (let l = 0; l < T_LODS; l++) {
      const sz = 32 << l;
      const cx = Math.floor(px / sz);
      const cz = Math.floor(pz / sz);
      if (cx === this.center[l * 2] && cz === this.center[l * 2 + 1]) continue;
      this.center[l * 2] = cx;
      this.center[l * 2 + 1] = cz;
      const keyI = this.keyI[l];
      const keyK = this.keyK[l];
      const state = this.state[l];
      for (let k = cz - N / 2; k < cz + N / 2; k++) {
        for (let i = cx - N / 2; i < cx + N / 2; i++) {
          const slot = (i & M) + N * (k & M);
          if (keyI[slot] === i && keyK[slot] === k) continue;
          this.unload(l, slot);
          keyI[slot] = i;
          keyK[slot] = k;
          if (state[slot] !== 1) this.pending.push((l << 12) | slot);
          state[slot] = 1;
        }
      }
    }

    // place finished columns
    let any = false;
    while (this.results.length > 0) {
      const ta = performance.now();
      if (ta - t0 > budgetMs) break;
      this.apply(this.results.shift() as ColumnData);
      any = true;
      const ms = performance.now() - ta;
      if (ms > this.applyMsMax) this.applyMsMax = ms;
    }
    if (any) this.gpu.endUploads();

    // request the nearest wanted columns
    const room = this.workers.length * this.depth - this.flying.length - this.results.length;
    const pend = this.pending;
    for (let n = 0; n < room && pend.length > 0; n++) {
      let best = 0;
      let bestD = Infinity;
      for (let q = 0; q < pend.length; q++) {
        const d = this.distance(pend[q]) / (32 << (pend[q] >> 12)) - (pend[q] >> 12) * 0.25;
        if (d < bestD) {
          bestD = d;
          best = q;
        }
      }
      const id = pend[best];
      pend[best] = pend[pend.length - 1];
      pend.pop();
      const l = id >> 12;
      const slot = id & 4095;
      if (this.state[l][slot] !== 1) continue;
      this.state[l][slot] = 2;
      this.flying.push(id);
      let w = 0;
      for (let q = 1; q < this.busy.length; q++) if (this.busy[q] < this.busy[w]) w = q;
      this.busy[w]++;
      this.workers[w].postMessage({ seed: this.seed, L: l, ci: this.keyI[l][slot], ck: this.keyK[l][slot] });
    }

    // how far each level is complete; a level never reaches further than the one above it
    const r = this.loadedR;
    for (let l = 0; l < T_LODS; l++) r[l] = (N / 2 - 1) * (32 << l);
    for (const id of pend) r[id >> 12] = Math.min(r[id >> 12], this.distance(id));
    for (const id of this.flying) r[id >> 12] = Math.min(r[id >> 12], this.distance(id));
    for (let l = T_LODS - 2; l >= 0; l--) r[l] = Math.min(r[l], r[l + 1]);
    for (let l = 0; l < T_LODS; l++) this.gpu.clipR[l] = Math.max(0, r[l] - (2 << l));
  }

  /** Chebyshev distance (voxels) from the player to the box of a column. */
  private distance(id: number): number {
    const l = id >> 12;
    const slot = id & 4095;
    const sz = 32 << l;
    const x0 = this.keyI[l][slot] * sz;
    const z0 = this.keyK[l][slot] * sz;
    return Math.max(x0 - this.px, this.px - x0 - sz, z0 - this.pz, this.pz - z0 - sz, 0);
  }

  private alloc(): number {
    if (this.nFree > 0) return this.free[--this.nFree];
    return this.next < this.gpu.atlasCapacity ? this.next++ : -1;
  }

  private unload(l: number, slot: number): void {
    const top = this.tops[l][slot];
    if (this.state[l][slot] === 3) this.state[l][slot] = 0;
    if (!top) return;
    for (let q = top.length - 1; q >= 0; q--) {
      const e = top[q];
      if (e !== 0 && (e & UNIFORM_FLAG) === 0) this.free[this.nFree++] = (e & 0x7fffff) - 1;
    }
    this.tops[l][slot] = null;
    if (l === 0) {
      this.vol.clearColumn(this.keyI[0][slot], this.keyK[0][slot]);
      this.dropped.push(this.keyI[0][slot], this.keyK[0][slot]);
    }
  }

  private apply(c: ColumnData): void {
    const l = c.L;
    const slot = (c.ci & M) + N * (c.ck & M);
    const id = (l << 12) | slot;
    this.genMsSum += c.genMs;
    const f = this.flying.indexOf(id);
    if (f >= 0) {
      this.flying[f] = this.flying[this.flying.length - 1];
      this.flying.pop();
    }
    if (this.keyI[l][slot] !== c.ci || this.keyK[l][slot] !== c.ck || this.state[l][slot] !== 2) {
      // the window moved on while this column was being generated
      this.discarded++;
      return;
    }
    const nb = c.bricks.length >> 9;
    const slots = new Int32Array(nb);
    for (let q = 0; q < nb; q++) slots[q] = this.alloc();
    const top = c.top;
    for (let q = 0; q < top.length; q++) {
      const e = top[q];
      if (e === 0 || (e & UNIFORM_FLAG) !== 0) continue;
      const g = slots[(e & 0x7fffff) - 1];
      if (g < 0) {
        top[q] = 0;
        this.overflow++;
      } else top[q] = ((e & 0xff000000) | (g + 1)) >>> 0;
    }
    // bricks that landed on consecutive atlas slots of one row go up in one call
    const src = c.bricks;
    let a = 0;
    while (a < nb) {
      const s0 = slots[a];
      let n = 1;
      if (s0 < 0) {
        a++;
        continue;
      }
      while (a + n < nb && n < 64 && slots[a + n] === s0 + n && (s0 + n) >> 8 === s0 >> 8) n++;
      const run = this.run;
      for (let j = 0; j < n; j++) {
        const so = (a + j) * 512;
        for (let zy = 0; zy < 64; zy++) {
          const d = 8 * (j + n * zy);
          const o = so + 8 * zy;
          for (let x = 0; x < 8; x++) run[d + x] = src[o + x];
        }
      }
      this.gpu.uploadBricks(s0, n, run);
      a += n;
    }
    const ncy = (T_SY >> 5) >> l;
    this.gpu.uploadTop((c.ci * 4) & 255, T_TOP_Y[l], (c.ck * 4) & 255, 4, ncy * 4, 4, top);
    this.gpu.uploadOcc(c.ci & M, T_TOP_Y[l] >> 2, c.ck & M, ncy, c.occ);
    if (l === 0 && c.uni && c.chunks) this.vol.setColumn(c.ci, c.ck, c.uni, c.chunks);
    this.tops[l][slot] = top;
    this.state[l][slot] = 3;
    this.applied++;
  }

  /** True when the level 0 columns within `r` voxels of (x, z) are loaded (the player may move there). */
  ready(x: number, z: number, r: number): boolean {
    const v = this.vol;
    return v.col(Math.floor(x - r), Math.floor(z - r)) >= 0 && v.col(Math.floor(x + r), Math.floor(z - r)) >= 0 && v.col(Math.floor(x - r), Math.floor(z + r)) >= 0 && v.col(Math.floor(x + r), Math.floor(z + r)) >= 0;
  }

  get idle(): boolean {
    return this.pending.length === 0 && this.flying.length === 0 && this.results.length === 0;
  }

  stats(): { loaded: number[]; pending: number; flying: number; atlasUsed: number; atlasCapacity: number; chunks: number; applied: number; discarded: number; overflow: number; genMs: number; applyMsMax: number; loadedR: number[] } {
    return {
      loaded: this.state.map((s) => s.reduce((n, v) => n + (v === 3 ? 1 : 0), 0)),
      pending: this.pending.length,
      flying: this.flying.length,
      atlasUsed: this.next - this.nFree,
      atlasCapacity: this.gpu.atlasCapacity,
      chunks: this.vol.allocatedChunks,
      applied: this.applied,
      discarded: this.discarded,
      overflow: this.overflow,
      genMs: this.genMsSum / Math.max(1, this.applied + this.discarded),
      applyMsMax: this.applyMsMax,
      loadedR: Array.from(this.loadedR),
    };
  }

  dispose(): void {
    for (const w of this.workers) w.terminate();
  }

  // --- ClipTop: the editor's view of the level 0 directory -------------------------------------------

  private slotOf(bx: number, bz: number): number {
    const i = bx >> 2;
    const k = bz >> 2;
    const slot = (i & M) + N * (k & M);
    return this.keyI[0][slot] === i && this.keyK[0][slot] === k && this.tops[0][slot] ? slot : -1;
  }

  getTop(bx: number, by: number, bz: number): number {
    const slot = this.slotOf(bx, bz);
    return slot < 0 ? -1 : (this.tops[0][slot] as Uint32Array)[(bx & 3) + 4 * (by + 256 * (bz & 3))];
  }

  setTop(bx: number, by: number, bz: number, e: number): void {
    const slot = this.slotOf(bx, bz);
    if (slot < 0) return;
    (this.tops[0][slot] as Uint32Array)[(bx & 3) + 4 * (by + 256 * (bz & 3))] = e;
    const d = this.dirty.get(slot);
    if (!d) this.dirty.set(slot, [by, by]);
    else {
      if (by < d[0]) d[0] = by;
      if (by > d[1]) d[1] = by;
    }
  }

  allocBrick(): number {
    return this.alloc();
  }

  freeBrick(slot: number): void {
    this.free[this.nFree++] = slot;
  }

  flush(): void {
    for (const [slot, [y0, y1]] of this.dirty) {
      const top = this.tops[0][slot];
      if (!top) continue;
      const h = y1 - y0 + 1;
      const out = new Uint32Array(16 * h);
      for (let bz = 0; bz < 4; bz++) for (let y = 0; y < h; y++) for (let bx = 0; bx < 4; bx++) out[bx + 4 * (y + h * bz)] = top[bx + 4 * (y0 + y + 256 * bz)];
      const i = this.keyI[0][slot];
      const k = this.keyK[0][slot];
      this.gpu.uploadTop((i * 4) & 255, y0, (k * 4) & 255, 4, h, 4, out);
      // edited chunks count as non-empty from now on (conservative)
      this.gpu.uploadOcc(i & M, y0 >> 2, k & M, (y1 >> 2) - (y0 >> 2) + 1, ONES);
    }
    this.dirty.clear();
  }
}
