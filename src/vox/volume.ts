// Sparse voxel volume: 32^3 chunks, one byte per voxel (material id, 0 = air).
// Chunks that hold a single value are not allocated, so empty sky and solid ground cost nothing.
// Units are voxels; `voxelSize` is the edge length in metres.

export const CHUNK = 32;
export const CHUNK_VOL = CHUNK * CHUNK * CHUNK;
/** Chunks per shared slab (8 MB). */
export const SLAB_CHUNKS = 256;

export interface VolumeStats {
  chunks: number;
  allocated: number;
  bytes: number;
  solid: number;
}

/** What another thread needs to read a shared volume (see SharedVoxelReader). */
export interface SharedVolumeInit {
  cx: number;
  cy: number;
  cz: number;
  voxelSize: number;
  /** Int32 per chunk: storage slot + 1, or 0 while the chunk is uniform. */
  slots: SharedArrayBuffer;
  uniform: SharedArrayBuffer;
  /** Chunk storage, SLAB_CHUNKS chunks per buffer. */
  slabs: SharedArrayBuffer[];
  /** Streaming volumes (see VoxelVolume.wrap): chunk column held by each x/z slot, Int32 each. */
  colI?: SharedArrayBuffer;
  colK?: SharedArrayBuffer;
}

/** Marks an x/z slot of a wrapped volume that holds no column. */
export const NO_COLUMN = 0x7fffffff;

export class VoxelVolume {
  readonly cx: number;
  readonly cy: number;
  readonly cz: number;
  readonly sx: number;
  readonly sy: number;
  readonly sz: number;
  readonly voxelSize: number;
  readonly chunks: (Uint8Array | null)[];
  readonly uniform: Uint8Array;
  /** Called when a shared volume allocates a new slab (other threads must be told about it). */
  onSlab: ((index: number, sab: SharedArrayBuffer) => void) | null = null;

  /**
   * Streaming mode: x and z are unbounded world coordinates and the chunk table is addressed modulo
   * its size (cx, cz powers of two). colI / colK say which chunk column each x/z slot holds; voxels
   * of columns that are not loaded read as air.
   */
  readonly wrap: boolean;
  readonly colI: Int32Array | null = null;
  readonly colK: Int32Array | null = null;

  private slotTable: Int32Array | null = null;
  private slabs: SharedArrayBuffer[] = [];
  private slabViews: Uint8Array[] = [];
  private freeSlots: number[] = [];
  private nextSlot = 0;

  /**
   * `shared` keeps the voxels in SharedArrayBuffers so that a worker (physics) can read them
   * without copies. It needs cross-origin isolation; without it the volume is a normal one.
   */
  constructor(cx: number, cy: number, cz: number, voxelSize: number, shared = false, wrap = false) {
    this.wrap = wrap;
    if (wrap) {
      const mk = (): Int32Array => new Int32Array(shared && typeof SharedArrayBuffer !== 'undefined' ? new SharedArrayBuffer(cx * cz * 4) : new ArrayBuffer(cx * cz * 4)).fill(NO_COLUMN);
      this.colI = mk();
      this.colK = mk();
    }
    this.cx = cx;
    this.cy = cy;
    this.cz = cz;
    this.sx = cx * CHUNK;
    this.sy = cy * CHUNK;
    this.sz = cz * CHUNK;
    this.voxelSize = voxelSize;
    const n = cx * cy * cz;
    this.chunks = new Array<Uint8Array | null>(n).fill(null);
    if (shared && typeof SharedArrayBuffer !== 'undefined') {
      this.uniform = new Uint8Array(new SharedArrayBuffer(n));
      this.slotTable = new Int32Array(new SharedArrayBuffer(n * 4));
    } else {
      this.uniform = new Uint8Array(n);
    }
  }

  get shared(): boolean {
    return this.slotTable !== null;
  }

  /** Handles to the shared storage (only for volumes created with shared = true). */
  sharedInit(): SharedVolumeInit {
    if (!this.slotTable) throw new Error('volume is not shared');
    return {
      cx: this.cx,
      cy: this.cy,
      cz: this.cz,
      voxelSize: this.voxelSize,
      slots: this.slotTable.buffer as SharedArrayBuffer,
      uniform: this.uniform.buffer as SharedArrayBuffer,
      slabs: this.slabs.slice(),
      colI: this.colI ? (this.colI.buffer as SharedArrayBuffer) : undefined,
      colK: this.colK ? (this.colK.buffer as SharedArrayBuffer) : undefined,
    };
  }

  chunkIndex(i: number, j: number, k: number): number {
    if (this.wrap) return (i & (this.cx - 1)) + this.cx * ((k & (this.cz - 1)) + this.cz * j);
    return i + this.cx * (k + this.cz * j);
  }

  /** Chunks that own storage right now (shared volumes). */
  get allocatedChunks(): number {
    return this.nextSlot - this.freeSlots.length;
  }

  /** x/z slot of the column through voxel (x, z), or -1 when that column is outside / not loaded. */
  col(x: number, z: number): number {
    if (!this.wrap) return x < 0 || z < 0 || x >= this.sx || z >= this.sz ? -1 : (x >> 5) + this.cx * (z >> 5);
    const i = x >> 5;
    const k = z >> 5;
    const c = (i & (this.cx - 1)) + this.cx * (k & (this.cz - 1));
    return (this.colI as Int32Array)[c] === i && (this.colK as Int32Array)[c] === k ? c : -1;
  }

  /** Streaming: installs chunk column (i, k). uni[j] = material of a uniform chunk, 255 = next 32^3 block of `data`. */
  setColumn(i: number, k: number, uni: Uint8Array, data: Uint8Array): void {
    const c = (i & (this.cx - 1)) + this.cx * (k & (this.cz - 1));
    const layer = this.cx * this.cz;
    let n = 0;
    for (let j = 0; j < this.cy; j++) {
      const ci = c + layer * j;
      if (uni[j] !== 255) {
        this.releaseChunk(ci, uni[j]);
      } else {
        const dst = this.chunks[ci] ?? this.allocChunk(ci, 0);
        dst.set(data.subarray(n * CHUNK_VOL, (n + 1) * CHUNK_VOL));
        n++;
      }
    }
    (this.colI as Int32Array)[c] = i;
    (this.colK as Int32Array)[c] = k;
  }

  /** Streaming: drops whatever column the slot of chunk column (i, k) holds. */
  clearColumn(i: number, k: number): void {
    const c = (i & (this.cx - 1)) + this.cx * (k & (this.cz - 1));
    (this.colI as Int32Array)[c] = NO_COLUMN;
    (this.colK as Int32Array)[c] = NO_COLUMN;
    const layer = this.cx * this.cz;
    for (let j = 0; j < this.cy; j++) this.releaseChunk(c + layer * j, 0);
  }

  /** Gives chunk ci its own storage, filled with `fill`. */
  allocChunk(ci: number, fill: number): Uint8Array {
    let c: Uint8Array;
    const table = this.slotTable;
    if (table) {
      let slot = this.freeSlots.pop();
      if (slot === undefined) {
        slot = this.nextSlot++;
        if (slot >> 8 >= this.slabs.length) {
          const sab = new SharedArrayBuffer(SLAB_CHUNKS * CHUNK_VOL);
          this.slabs.push(sab);
          this.slabViews.push(new Uint8Array(sab));
          this.onSlab?.(this.slabs.length - 1, sab);
        }
      }
      const off = (slot & 255) * CHUNK_VOL;
      c = this.slabViews[slot >> 8].subarray(off, off + CHUNK_VOL);
      c.fill(fill);
      table[ci] = slot + 1;
    } else {
      c = new Uint8Array(CHUNK_VOL);
      if (fill !== 0) c.fill(fill);
    }
    this.chunks[ci] = c;
    return c;
  }

  /** Drops the storage of chunk ci; every voxel of the chunk becomes `value`. */
  releaseChunk(ci: number, value: number): void {
    this.uniform[ci] = value;
    const table = this.slotTable;
    if (table && table[ci] !== 0) {
      this.freeSlots.push(table[ci] - 1);
      table[ci] = 0;
    }
    this.chunks[ci] = null;
  }

  get(x: number, y: number, z: number): number {
    if (y < 0 || y >= this.sy) return 0;
    const col = this.col(x, z);
    if (col < 0) return 0;
    const ci = col + this.cx * this.cz * (y >> 5);
    const c = this.chunks[ci];
    return c ? c[(x & 31) | ((z & 31) << 5) | ((y & 31) << 10)] : this.uniform[ci];
  }

  set(x: number, y: number, z: number, m: number): void {
    if (y < 0 || y >= this.sy) return;
    const col = this.col(x, z);
    if (col < 0) return;
    const ci = col + this.cx * this.cz * (y >> 5);
    let c = this.chunks[ci];
    if (!c) {
      const u = this.uniform[ci];
      if (u === m) return;
      c = this.allocChunk(ci, u);
    }
    c[(x & 31) | ((z & 31) << 5) | ((y & 31) << 10)] = m;
  }

  /** Fills [x0, x1) x [y0, y1) x [z0, z1). Fully covered chunks become uniform. */
  fillBox(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, m: number): void {
    x0 = Math.max(0, x0);
    y0 = Math.max(0, y0);
    z0 = Math.max(0, z0);
    x1 = Math.min(this.sx, x1);
    y1 = Math.min(this.sy, y1);
    z1 = Math.min(this.sz, z1);
    if (x0 >= x1 || y0 >= y1 || z0 >= z1) return;
    for (let j = y0 >> 5; j <= (y1 - 1) >> 5; j++) {
      for (let k = z0 >> 5; k <= (z1 - 1) >> 5; k++) {
        for (let i = x0 >> 5; i <= (x1 - 1) >> 5; i++) {
          const bx = i << 5;
          const by = j << 5;
          const bz = k << 5;
          const ax0 = Math.max(x0, bx);
          const ay0 = Math.max(y0, by);
          const az0 = Math.max(z0, bz);
          const ax1 = Math.min(x1, bx + CHUNK);
          const ay1 = Math.min(y1, by + CHUNK);
          const az1 = Math.min(z1, bz + CHUNK);
          const ci = this.chunkIndex(i, j, k);
          if (ax1 - ax0 === CHUNK && ay1 - ay0 === CHUNK && az1 - az0 === CHUNK) {
            this.releaseChunk(ci, m);
            continue;
          }
          let c = this.chunks[ci];
          if (!c) {
            const u = this.uniform[ci];
            if (u === m) continue;
            c = this.allocChunk(ci, u);
          }
          for (let y = ay0; y < ay1; y++) {
            for (let z = az0; z < az1; z++) {
              const row = ((z & 31) << 5) | ((y & 31) << 10);
              c.fill(m, row | (ax0 & 31), (row | ((ax1 - 1) & 31)) + 1);
            }
          }
        }
      }
    }
  }

  /** True when column (x, z) holds a voxel with lut[material] != 0 anywhere in [y0, y1). */
  columnAny(x: number, z: number, y0: number, y1: number, lut: Uint8Array): boolean {
    const base = this.col(x, z);
    if (base < 0) return false;
    if (y0 < 0) y0 = 0;
    if (y1 > this.sy) y1 = this.sy;
    const layer = this.cx * this.cz;
    const local = (x & 31) | ((z & 31) << 5);
    let y = y0;
    while (y < y1) {
      const j = y >> 5;
      const end = Math.min(y1, (j + 1) << 5);
      const ci = base + layer * j;
      const c = this.chunks[ci];
      if (!c) {
        if (lut[this.uniform[ci]] !== 0) return true;
      } else {
        for (let yy = y; yy < end; yy++) if (lut[c[local | ((yy & 31) << 10)]] !== 0) return true;
      }
      y = end;
    }
    return false;
  }

  /** Highest y in [yMin, yTop) whose voxel in column (x, z) has lut[material] != 0, or -1. */
  columnTop(x: number, z: number, yTop: number, yMin: number, lut: Uint8Array): number {
    const base = this.col(x, z);
    if (base < 0) return -1;
    if (yMin < 0) yMin = 0;
    if (yTop > this.sy) yTop = this.sy;
    const layer = this.cx * this.cz;
    const local = (x & 31) | ((z & 31) << 5);
    let y = yTop - 1;
    while (y >= yMin) {
      const j = y >> 5;
      const lo = Math.max(yMin, j << 5);
      const ci = base + layer * j;
      const c = this.chunks[ci];
      if (!c) {
        if (lut[this.uniform[ci]] !== 0) return y;
      } else {
        for (let yy = y; yy >= lo; yy--) if (lut[c[local | ((yy & 31) << 10)]] !== 0) return yy;
      }
      y = lo - 1;
    }
    return -1;
  }

  /** Lowest y in [y0, y1) whose voxel in column (x, z) has lut[material] != 0, or -1. */
  columnBottom(x: number, z: number, y0: number, y1: number, lut: Uint8Array): number {
    const base = this.col(x, z);
    if (base < 0) return -1;
    if (y0 < 0) y0 = 0;
    if (y1 > this.sy) y1 = this.sy;
    const layer = this.cx * this.cz;
    const local = (x & 31) | ((z & 31) << 5);
    let y = y0;
    while (y < y1) {
      const j = y >> 5;
      const end = Math.min(y1, (j + 1) << 5);
      const ci = base + layer * j;
      const c = this.chunks[ci];
      if (!c) {
        if (lut[this.uniform[ci]] !== 0) return y;
      } else {
        for (let yy = y; yy < end; yy++) if (lut[c[local | ((yy & 31) << 10)]] !== 0) return yy;
      }
      y = end;
    }
    return -1;
  }

  /** Turns allocated chunks that hold a single value back into uniform ones. Returns how many were freed. */
  compact(): number {
    let freed = 0;
    for (let ci = 0; ci < this.chunks.length; ci++) {
      const c = this.chunks[ci];
      if (!c) continue;
      const v = c[0];
      let same = true;
      for (let i = 1; i < CHUNK_VOL; i++) {
        if (c[i] !== v) {
          same = false;
          break;
        }
      }
      if (same) {
        this.releaseChunk(ci, v);
        freed++;
      }
    }
    return freed;
  }

  stats(): VolumeStats {
    let allocated = 0;
    let solid = 0;
    for (let ci = 0; ci < this.chunks.length; ci++) {
      const c = this.chunks[ci];
      if (!c) {
        if (this.uniform[ci] !== 0) solid += CHUNK_VOL;
        continue;
      }
      allocated++;
      for (let i = 0; i < CHUNK_VOL; i++) if (c[i] !== 0) solid++;
    }
    return { chunks: this.chunks.length, allocated, bytes: allocated * CHUNK_VOL + this.chunks.length, solid };
  }
}

/**
 * Read-only view of a shared VoxelVolume from another thread. The owner may be writing while this
 * reads; readers get either the old or the new value of a voxel, never anything else.
 */
export class SharedVoxelReader {
  readonly cx: number;
  readonly cy: number;
  readonly cz: number;
  readonly sx: number;
  readonly sy: number;
  readonly sz: number;
  readonly voxelSize: number;
  /** Value of the chunk when chunk() returned null. */
  u = 0;
  /** False when the last chunk() asked for a column that is not loaded (streaming volumes). */
  ok = true;
  readonly wrap: boolean;
  private colI: Int32Array | null = null;
  private colK: Int32Array | null = null;
  private slots: Int32Array;
  private uniform: Uint8Array;
  private slabs: (Uint8Array | undefined)[] = [];

  constructor(init: SharedVolumeInit) {
    this.wrap = !!init.colI;
    if (init.colI && init.colK) {
      this.colI = new Int32Array(init.colI);
      this.colK = new Int32Array(init.colK);
    }
    this.cx = init.cx;
    this.cy = init.cy;
    this.cz = init.cz;
    this.sx = init.cx * CHUNK;
    this.sy = init.cy * CHUNK;
    this.sz = init.cz * CHUNK;
    this.voxelSize = init.voxelSize;
    this.slots = new Int32Array(init.slots);
    this.uniform = new Uint8Array(init.uniform);
    init.slabs.forEach((sab, i) => this.addSlab(i, sab));
  }

  addSlab(index: number, sab: SharedArrayBuffer): void {
    this.slabs[index] = new Uint8Array(sab);
  }

  /** x/z slot of chunk column (i, k), or -1 when it is outside / not loaded. */
  private col(i: number, k: number): number {
    if (!this.colI || !this.colK) return i < 0 || k < 0 || i >= this.cx || k >= this.cz ? -1 : i + this.cx * k;
    const c = (i & (this.cx - 1)) + this.cx * (k & (this.cz - 1));
    return this.colI[c] === i && this.colK[c] === k ? c : -1;
  }

  get(x: number, y: number, z: number): number {
    if (y < 0 || y >= this.sy) return 0;
    const col = this.col(x >> 5, z >> 5);
    if (col < 0) return 0;
    const ci = col + this.cx * this.cz * (y >> 5);
    const s = this.slots[ci];
    if (s === 0) return this.uniform[ci];
    const slab = this.slabs[(s - 1) >> 8];
    if (!slab) return this.uniform[ci];
    return slab[(((s - 1) & 255) << 15) | (x & 31) | ((z & 31) << 5) | ((y & 31) << 10)];
  }

  /** Bytes of the chunk at chunk coordinates (i, j, k), or null when it is uniform (value in `u`). */
  chunk(i: number, j: number, k: number): Uint8Array | null {
    const col = this.col(i, k);
    this.ok = col >= 0;
    if (col < 0) {
      this.u = 0;
      return null;
    }
    const ci = col + this.cx * this.cz * j;
    const s = this.slots[ci];
    const slab = s === 0 ? undefined : this.slabs[(s - 1) >> 8];
    if (!slab) {
      this.u = this.uniform[ci];
      return null;
    }
    const off = ((s - 1) & 255) << 15;
    return slab.subarray(off, off + CHUNK_VOL);
  }
}
