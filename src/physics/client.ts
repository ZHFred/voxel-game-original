// Main-thread side of the physics worker: commands, body bookkeeping, interpolated transforms.
// The main thread owns the body slots (it decides what exists); the worker owns the motion.

import type { VoxelVolume } from '../vox/volume';
import {
  B_STATE,
  BODY_STRIDE,
  CONTROL_BYTES,
  F_CELL_MAX,
  F_CELL_SUM,
  F_EDIT_MAX,
  F_EDIT_SUM,
  F_GATHER_SUM,
  F_PLAYER,
  F_RAY,
  F_RAY_N,
  F_RAY_TOI,
  F_SPAWN_MAX,
  F_STAT_MAX,
  F_STAT_SUM,
  F_STEP_MS,
  F_STEP_TIME,
  F_WAKE_MAX,
  F_WAKE_SUM,
  F_WIN_MAX,
  H_AWAKE,
  H_BODIES,
  H_CELLS,
  H_HIGH,
  H_LATE,
  H_OVER,
  H_PLAYER_ON,
  H_PLAYER_SEQ,
  H_PUSHED,
  H_RAY_SEQ,
  H_RAY_SLOT,
  H_RESCUES,
  H_SEQ,
  H_STAT_STEPS,
  H_STEP,
  H_SUPPORT,
  H_SUPPORT_GEN,
  H_VOXELS,
  H_WAKE,
  HEADER_F64,
  HEADER_INTS,
  MAX_BODIES,
  OFF_BODIES,
  OFF_F64,
  OFF_GEN,
  PHYS_DT,
  SPAWN_CCD,
  SPAWN_STRIDE,
  type FromWorker,
  type ToWorker,
} from './protocol';

/** Floats per body in the render instance buffer (see render/shaders/body.ts). */
export const INSTANCE_FLOATS = 19;

export interface BodySpec {
  /** Centre, metres. */
  x: number;
  y: number;
  z: number;
  /** Half extents, metres. */
  hx: number;
  hy: number;
  hz: number;
  /** Appearance: kind * 256 + palette material. */
  look: number;
  qx?: number;
  qy?: number;
  qz?: number;
  qw?: number;
  vx?: number;
  vy?: number;
  vz?: number;
  wx?: number;
  wy?: number;
  wz?: number;
  /** kg / m^3 */
  density?: number;
  ccd?: boolean;
}

export interface BodyHit {
  /** Distance along the ray, metres. */
  toi: number;
  slot: number;
  nx: number;
  ny: number;
  nz: number;
}

export interface PhysicsStats {
  ready: boolean;
  step: number;
  bodies: number;
  awake: number;
  /** Collision cells built (0.4 m cubes) and collidable voxels inside the Rapier collider. */
  cells: number;
  voxels: number;
  /** Bodies that were squeezed into the ground and put back on the surface. */
  rescues: number;
  /** Smoothed cost of one step, ms, and the worst step of the last few seconds. */
  stepMs: number;
  recentMaxMs: number;
  /** Since resetStats(): number of steps, mean and worst step cost, ms. */
  statSteps: number;
  statMeanMs: number;
  statMaxMs: number;
  cellSumMs: number;
  cellMaxMs: number;
  editSumMs: number;
  editMaxMs: number;
  /** Times the worker could not keep up and let simulated time slip. */
  late: number;
  /** Since resetStats(): steps longer than one step period, the longest spawn command. */
  over: number;
  spawnMaxMs: number;
  /** Mean time per step spent outside Rapier (reading transforms, building collision cells), ms. */
  outsideRapierMeanMs: number;
  /** How late the worker's timer woke it for a step, ms (mean per step, maximum). */
  wakeLateMeanMs: number;
  wakeLateMaxMs: number;
}

export class Physics {
  readonly ready: Promise<void>;
  isReady = false;
  error: string | null = null;
  onError: ((message: string) => void) | null = null;
  initMs = 0;
  version = '';
  /** Bodies that exist (spawned and not removed). */
  count = 0;
  /** One past the highest slot ever used. */
  high = 0;
  readonly alive = new Uint8Array(MAX_BODIES);
  readonly half = new Float32Array(MAX_BODIES * 3);
  readonly look = new Float32Array(MAX_BODIES);
  /** Caller-defined group per body (budgets), and mass in kg. */
  readonly tag = new Uint8Array(MAX_BODIES);
  readonly mass = new Float32Array(MAX_BODIES);
  /** Pose used for the latest rendered frame: position 3, rotation 4 (valid where posed != 0). */
  readonly pose = new Float32Array(MAX_BODIES * 7);
  readonly posed = new Uint8Array(MAX_BODIES);

  private worker: Worker;
  private hdr: Int32Array;
  private f64: Float64Array;
  private liveGen: Int32Array;
  private shared: Float32Array;
  private snap = new Float32Array(MAX_BODIES * BODY_STRIDE);
  private snapGen = new Int32Array(MAX_BODIES);
  private snapHigh = 0;
  private snapTime = 0;
  private gen = new Int32Array(MAX_BODIES);
  private birth = new Float64Array(MAX_BODIES);
  private free: number[] = [];
  private genCounter = 0;
  private nextId = 1;
  private rays = new Map<number, (hit: BodyHit | null) => void>();
  private steps = new Map<number, (step: number) => void>();
  private cellReqs = new Map<number, (cells: Uint32Array) => void>();

  constructor(vol: VoxelVolume) {
    const control = new SharedArrayBuffer(CONTROL_BYTES);
    this.hdr = new Int32Array(control, 0, HEADER_INTS);
    this.f64 = new Float64Array(control, OFF_F64, HEADER_F64);
    this.liveGen = new Int32Array(control, OFF_GEN, MAX_BODIES);
    this.shared = new Float32Array(control, OFF_BODIES, MAX_BODIES * BODY_STRIDE);
    this.f64[F_RAY_TOI] = -1;
    this.worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
    this.ready = new Promise<void>((resolve, reject) => {
      this.worker.onmessage = (e: MessageEvent<FromWorker>) => {
        const m = e.data;
        if (m.type === 'ready') {
          this.isReady = true;
          this.initMs = m.initMs;
          this.version = m.version;
          resolve();
        } else if (m.type === 'ray') {
          const cb = this.rays.get(m.id);
          this.rays.delete(m.id);
          cb?.(m.hit ? { toi: m.toi, slot: m.slot, nx: m.nx, ny: m.ny, nz: m.nz } : null);
        } else if (m.type === 'stepped') {
          const cb = this.steps.get(m.id);
          this.steps.delete(m.id);
          cb?.(m.step);
        } else if (m.type === 'cells') {
          const cb = this.cellReqs.get(m.id);
          this.cellReqs.delete(m.id);
          cb?.(m.cells);
        } else if (m.type === 'error') {
          this.error = m.message;
          this.onError?.(m.message);
          reject(new Error(m.message));
        }
      };
      this.worker.onerror = (e) => {
        this.error = e.message || 'physics worker failed to start';
        this.onError?.(this.error);
        reject(new Error(this.error));
      };
    });
    this.ready.catch(() => undefined);
    vol.onSlab = (index, sab) => this.post({ type: 'slab', index, sab });
    this.post({ type: 'init', volume: vol.sharedInit(), control });
  }

  private post(msg: ToWorker, transfer: Transferable[] = []): void {
    this.worker.postMessage(msg, transfer);
    Atomics.notify(this.hdr, H_WAKE, 1);
  }

  // --- bodies --------------------------------------------------------------------------------------

  /**
   * Creates bodies. When every slot is taken the oldest bodies are replaced. Returns the slots.
   * `tag` groups bodies for budgets (see trim): 0 = ordinary, other values are up to the caller.
   */
  spawn(specs: BodySpec[], tag = 0): number[] {
    const data = new Float32Array(specs.length * SPAWN_STRIDE);
    const slots: number[] = [];
    for (let i = 0; i < specs.length; i++) {
      const sp = specs[i];
      let slot = this.free.pop();
      if (slot === undefined) {
        if (this.high < MAX_BODIES) {
          slot = this.high++;
        } else {
          slot = this.oldest(-1);
          this.count--;
        }
      }
      this.alive[slot] = 1;
      this.posed[slot] = 0;
      this.tag[slot] = tag;
      this.mass[slot] = 8 * sp.hx * sp.hy * sp.hz * (sp.density ?? 500);
      this.gen[slot] = ++this.genCounter;
      this.birth[slot] = this.genCounter;
      this.half[slot * 3] = sp.hx;
      this.half[slot * 3 + 1] = sp.hy;
      this.half[slot * 3 + 2] = sp.hz;
      this.look[slot] = sp.look;
      this.count++;
      const o = i * SPAWN_STRIDE;
      data[o] = slot;
      data[o + 1] = this.gen[slot];
      data[o + 2] = sp.x;
      data[o + 3] = sp.y;
      data[o + 4] = sp.z;
      data[o + 5] = sp.qx ?? 0;
      data[o + 6] = sp.qy ?? 0;
      data[o + 7] = sp.qz ?? 0;
      data[o + 8] = sp.qw ?? 1;
      data[o + 9] = sp.hx;
      data[o + 10] = sp.hy;
      data[o + 11] = sp.hz;
      data[o + 12] = sp.vx ?? 0;
      data[o + 13] = sp.vy ?? 0;
      data[o + 14] = sp.vz ?? 0;
      data[o + 15] = sp.wx ?? 0;
      data[o + 16] = sp.wy ?? 0;
      data[o + 17] = sp.wz ?? 0;
      data[o + 18] = sp.density ?? 500;
      data[o + 19] = sp.ccd ? SPAWN_CCD : 0;
      slots.push(slot);
    }
    if (specs.length > 0) this.post({ type: 'spawn', data }, [data.buffer]);
    return slots;
  }

  /** Oldest live body (of one tag, or of any tag with -1); -1 when there is none. */
  private oldest(tag: number): number {
    let best = -1;
    let bestBirth = Infinity;
    for (let s = 0; s < this.high; s++) {
      if (this.alive[s] !== 0 && (tag < 0 || this.tag[s] === tag) && this.birth[s] < bestBirth) {
        bestBirth = this.birth[s];
        best = s;
      }
    }
    return Math.max(best, tag < 0 ? 0 : -1);
  }

  /** Live bodies with this tag. */
  countTag(tag: number): number {
    let n = 0;
    for (let s = 0; s < this.high; s++) if (this.alive[s] !== 0 && this.tag[s] === tag) n++;
    return n;
  }

  /** Removes the oldest bodies of a tag until at most `keep` are left. Returns how many were removed. */
  trim(tag: number, keep: number): number {
    let excess = this.countTag(tag) - keep;
    if (excess <= 0) return 0;
    // one pass: collect the live bodies of the tag, oldest first
    const list: number[] = [];
    for (let s = 0; s < this.high; s++) if (this.alive[s] !== 0 && this.tag[s] === tag) list.push(s);
    list.sort((a, b) => this.birth[a] - this.birth[b]);
    const slots = new Int32Array(Math.min(excess, list.length));
    for (let i = 0; i < slots.length; i++) {
      const s = list[i];
      slots[i] = s;
      this.alive[s] = 0;
      this.free.push(s);
      this.count--;
    }
    excess = slots.length;
    if (excess > 0) this.post({ type: 'remove', slots });
    return excess;
  }

  remove(slot: number): void {
    if (slot < 0 || slot >= MAX_BODIES || this.alive[slot] === 0) return;
    this.alive[slot] = 0;
    this.free.push(slot);
    this.count--;
    this.post({ type: 'remove', slots: new Int32Array([slot]) });
  }

  clear(): void {
    this.alive.fill(0);
    this.posed.fill(0);
    this.free.length = 0;
    this.high = 0;
    this.count = 0;
    this.post({ type: 'clear' });
  }

  // --- voxel edits, forces -------------------------------------------------------------------------

  /** Voxels that started / stopped being collidable (packed with packVoxel). */
  edit(added: Uint32Array, removed: Uint32Array, base?: [number, number, number]): void {
    if (added.length === 0 && removed.length === 0) return;
    this.post({ type: 'edit', added, removed, base }, [added.buffer, removed.buffer]);
  }

  /** Streaming world: chunk columns (i, k pairs) that were unloaded; their collision cells are dropped. */
  forget(columns: number[]): void {
    if (columns.length > 0) this.post({ type: 'forget', columns: new Int32Array(columns) });
  }

  explode(x: number, y: number, z: number, radius: number, speed: number): void {
    this.post({ type: 'explode', x, y, z, radius, impulse: speed });
  }

  // --- player ------------------------------------------------------------------------------------------

  /**
   * Tells the worker where the player is (feet centre, metres), which way the player wants to move
   * (m/s) and which body is under the feet (-1: none). on = false takes the player out of the bodies' world.
   */
  setPlayer(on: boolean, x: number, y: number, z: number, wishX: number, wishZ: number, support: number): void {
    const f = this.f64;
    const h = this.hdr;
    f[F_PLAYER] = x;
    f[F_PLAYER + 1] = y;
    f[F_PLAYER + 2] = z;
    f[F_PLAYER + 3] = wishX;
    f[F_PLAYER + 4] = wishZ;
    const ok = support >= 0 && support < MAX_BODIES && this.alive[support] !== 0;
    h[H_SUPPORT] = ok ? support : -1;
    h[H_SUPPORT_GEN] = ok ? this.gen[support] : 0;
    h[H_PLAYER_ON] = on ? 1 : 0;
    Atomics.add(h, H_PLAYER_SEQ, 1);
  }

  /** Bodies the player pushed in the latest physics step. */
  get pushed(): number {
    return this.hdr[H_PUSHED];
  }

  /**
   * Latest simulated poses (not interpolated), BODY_STRIDE floats per slot: position, rotation,
   * previous position, previous rotation, state. Check live(slot) before reading a slot.
   */
  latest(): Float32Array {
    this.sync();
    return this.snap;
  }

  live(slot: number): boolean {
    return this.alive[slot] !== 0 && this.snapGen[slot] === this.gen[slot];
  }

  /** True when the body was asleep in the latest step. */
  asleep(slot: number): boolean {
    return this.snap[slot * BODY_STRIDE + B_STATE] !== 0;
  }

  /** Collision cells the worker has built (cell index = i + gx * (k + gz * j), cells of COLLISION_CELL voxels). */
  cells(): Promise<Uint32Array> {
    return new Promise((resolve) => {
      const id = this.nextId++;
      this.cellReqs.set(id, resolve);
      this.post({ type: 'cells', id });
    });
  }

  // --- time --------------------------------------------------------------------------------------------

  pause(on: boolean): void {
    this.post({ type: 'pause', on });
  }

  /** Runs `count` steps right now (use while paused). Resolves with the step counter. */
  step(count: number): Promise<number> {
    return new Promise((resolve) => {
      const id = this.nextId++;
      this.steps.set(id, resolve);
      this.post({ type: 'step', id, count });
    });
  }

  resetStats(): void {
    this.post({ type: 'resetStats' });
  }

  // --- rays --------------------------------------------------------------------------------------------

  /** Rapier ray against the rigid bodies (metres). Answered by the worker within one tick. */
  castRay(ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, max: number): Promise<BodyHit | null> {
    return new Promise((resolve) => {
      const id = this.nextId++;
      this.rays.set(id, resolve);
      this.post({ type: 'ray', id, ox, oy, oz, dx, dy, dz, max });
    });
  }

  /** The ray the worker keeps answering every tick (the crosshair). max <= 0 switches it off. */
  setCrosshairRay(ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, max: number): void {
    const f = this.f64;
    f[F_RAY] = ox;
    f[F_RAY + 1] = oy;
    f[F_RAY + 2] = oz;
    f[F_RAY + 3] = dx;
    f[F_RAY + 4] = dy;
    f[F_RAY + 5] = dz;
    f[F_RAY + 6] = max;
    this.hdr[H_RAY_SEQ]++;
  }

  /** Latest answer to the crosshair ray (at most one worker tick old). */
  crosshairHit(): BodyHit | null {
    const f = this.f64;
    const toi = f[F_RAY_TOI];
    if (!(toi >= 0)) return null;
    const slot = this.hdr[H_RAY_SLOT];
    if (slot < 0 || this.alive[slot] === 0) return null;
    return { toi, slot, nx: f[F_RAY_N], ny: f[F_RAY_N + 1], nz: f[F_RAY_N + 2] };
  }

  // --- transforms --------------------------------------------------------------------------------------

  /** Copies the published body block; false when the worker kept writing (the old copy is kept). */
  private sync(): boolean {
    const hdr = this.hdr;
    for (let attempt = 0; attempt < 8; attempt++) {
      const v = Atomics.load(hdr, H_SEQ);
      if ((v & 1) !== 0) continue;
      const high = hdr[H_HIGH];
      const time = this.f64[F_STEP_TIME];
      this.snap.set(this.shared.subarray(0, high * BODY_STRIDE));
      this.snapGen.set(this.liveGen.subarray(0, Math.max(high, this.snapHigh)));
      if (Atomics.load(hdr, H_SEQ) === v) {
        this.snapHigh = high;
        this.snapTime = time;
        return true;
      }
    }
    return false;
  }

  /**
   * Writes one render instance per visible body: the pose interpolated between the last two physics
   * steps, the pose used in the previous frame (for motion vectors), half extents, look, slot.
   * Returns the number of instances.
   */
  fillInstances(out: Float32Array): number {
    this.sync();
    // Position between the last two steps. A step is published a little after its scheduled time
    // (it has to be computed first), so for that moment the pose is extrapolated by up to half a
    // step instead of freezing; when the simulation stalls or is paused it settles on the last step.
    const t = performance.timeOrigin + performance.now();
    let a = Math.max(0, (t - this.snapTime) / (1000 * PHYS_DT));
    if (a > 1.5) a = a < 2 ? 1.5 : a < 3 ? 1.5 - 0.5 * (a - 2) : 1;
    const b = 1 - a;
    const { snap, pose, half } = this;
    let n = 0;
    for (let s = 0; s < this.high; s++) {
      if (this.alive[s] === 0 || this.snapGen[s] !== this.gen[s]) continue;
      const o = s * BODY_STRIDE;
      const p = s * 7;
      const d = n * INSTANCE_FLOATS;
      const x = snap[o + 7] * b + snap[o] * a;
      const y = snap[o + 8] * b + snap[o + 1] * a;
      const z = snap[o + 9] * b + snap[o + 2] * a;
      const dot = snap[o + 3] * snap[o + 10] + snap[o + 4] * snap[o + 11] + snap[o + 5] * snap[o + 12] + snap[o + 6] * snap[o + 13];
      const a2 = dot < 0 ? -a : a;
      let qx = snap[o + 10] * b + snap[o + 3] * a2;
      let qy = snap[o + 11] * b + snap[o + 4] * a2;
      let qz = snap[o + 12] * b + snap[o + 5] * a2;
      let qw = snap[o + 13] * b + snap[o + 6] * a2;
      const ql = 1 / (Math.hypot(qx, qy, qz, qw) || 1);
      qx *= ql;
      qy *= ql;
      qz *= ql;
      qw *= ql;
      if (this.posed[s] !== 0) {
        for (let i = 0; i < 7; i++) out[d + 7 + i] = pose[p + i];
      } else {
        out[d + 7] = x;
        out[d + 8] = y;
        out[d + 9] = z;
        out[d + 10] = qx;
        out[d + 11] = qy;
        out[d + 12] = qz;
        out[d + 13] = qw;
        this.posed[s] = 1;
      }
      out[d] = pose[p] = x;
      out[d + 1] = pose[p + 1] = y;
      out[d + 2] = pose[p + 2] = z;
      out[d + 3] = pose[p + 3] = qx;
      out[d + 4] = pose[p + 4] = qy;
      out[d + 5] = pose[p + 5] = qz;
      out[d + 6] = pose[p + 6] = qw;
      out[d + 14] = half[s * 3];
      out[d + 15] = half[s * 3 + 1];
      out[d + 16] = half[s * 3 + 2];
      out[d + 17] = this.look[s];
      out[d + 18] = s;
      n++;
    }
    return n;
  }

  /** Latest simulated state of a body (not interpolated), or null when it does not exist (yet). */
  bodyState(slot: number): { x: number; y: number; z: number; qx: number; qy: number; qz: number; qw: number } | null {
    if (slot < 0 || slot >= MAX_BODIES || this.alive[slot] === 0) return null;
    this.sync();
    if (this.snapGen[slot] !== this.gen[slot]) return null;
    const o = slot * BODY_STRIDE;
    const s = this.snap;
    return { x: s[o], y: s[o + 1], z: s[o + 2], qx: s[o + 3], qy: s[o + 4], qz: s[o + 5], qw: s[o + 6] };
  }

  /** Lowest body centre and how many bodies are below `floorY` metres (not interpolated). */
  census(floorY: number): { bodies: number; live: number; minY: number; maxY: number; below: number } {
    this.sync();
    let live = 0;
    let below = 0;
    let minY = Infinity;
    let maxY = -Infinity;
    for (let s = 0; s < this.high; s++) {
      if (this.alive[s] === 0 || this.snapGen[s] !== this.gen[s]) continue;
      live++;
      const y = this.snap[s * BODY_STRIDE + 1];
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      if (y < floorY) below++;
    }
    return { bodies: this.count, live, minY: live ? minY : 0, maxY: live ? maxY : 0, below };
  }

  stats(): PhysicsStats {
    const h = this.hdr;
    const f = this.f64;
    const steps = h[H_STAT_STEPS];
    return {
      ready: this.isReady,
      step: h[H_STEP],
      bodies: h[H_BODIES],
      awake: h[H_AWAKE],
      cells: h[H_CELLS],
      voxels: h[H_VOXELS],
      rescues: h[H_RESCUES],
      stepMs: f[F_STEP_MS],
      recentMaxMs: f[F_WIN_MAX],
      statSteps: steps,
      statMeanMs: steps > 0 ? f[F_STAT_SUM] / steps : 0,
      statMaxMs: f[F_STAT_MAX],
      cellSumMs: f[F_CELL_SUM],
      cellMaxMs: f[F_CELL_MAX],
      editSumMs: f[F_EDIT_SUM],
      editMaxMs: f[F_EDIT_MAX],
      late: h[H_LATE],
      over: h[H_OVER],
      spawnMaxMs: f[F_SPAWN_MAX],
      outsideRapierMeanMs: steps > 0 ? f[F_GATHER_SUM] / steps : 0,
      wakeLateMeanMs: steps > 0 ? f[F_WAKE_SUM] / steps : 0,
      wakeLateMaxMs: f[F_WAKE_MAX],
    };
  }
}
