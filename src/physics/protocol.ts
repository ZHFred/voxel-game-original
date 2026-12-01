// Contract between the main thread and the physics worker.
//
// Commands travel as messages. Everything that is read every frame lives in one SharedArrayBuffer:
//   Int32   header   counters, the sequence lock, per-frame crosshair ray bookkeeping
//   Float64 block    step timing, statistics, the crosshair ray and its result
//   Int32   liveGen  per body slot: generation the worker has created (0 = no body)
//   Float32 bodies   per body slot: position, rotation, previous position, previous rotation
// The worker fills its own copy of the body block and publishes it under a sequence lock (odd
// sequence = being written), so the main thread never sees half a step.

import type { SharedVolumeInit } from '../vox/volume';

export const PHYS_HZ = 120;
export const PHYS_DT = 1 / PHYS_HZ;
export const MAX_BODIES = 4096;
/** Floats per body slot: pos 3, quat 4, previous pos 3, previous quat 4, state (B_STATE), 1 unused. */
export const BODY_STRIDE = 16;
/** Offset of the state float in a body slot: 1 = asleep, 0 = awake. */
export const B_STATE = 14;
/** Voxels per edge of a collision cell (the unit in which voxels are streamed into Rapier). */
export const COLLISION_CELL = 16;
/** Gravity for rigid bodies, m/s^2. */
export const GRAVITY = 14.7;

// Int32 header
export const H_SEQ = 0;
export const H_STEP = 1;
export const H_BODIES = 2;
export const H_AWAKE = 3;
export const H_CELLS = 4;
export const H_VOXELS = 5;
export const H_RESCUES = 6;
/** Futex cell the worker sleeps on; the main thread notifies it after posting a command. */
export const H_WAKE = 7;
export const H_HIGH = 8;
export const H_RAY_SEQ = 9;
export const H_RAY_ACK = 10;
export const H_RAY_SLOT = 11;
export const H_STAT_STEPS = 12;
export const H_LATE = 13;
/** Since the last 'resetStats': steps that took longer than one step period. */
export const H_OVER = 14;
/** Player state for the worker (sequence counter, 1 = walking / 0 = absent, supporting body + generation). */
export const H_PLAYER_SEQ = 15;
export const H_PLAYER_ON = 16;
export const H_SUPPORT = 17;
export const H_SUPPORT_GEN = 18;
/** Bodies the player pushed in the latest step. */
export const H_PUSHED = 19;
export const HEADER_INTS = 32;

// Float64 block
/** Wall-clock time (performance.timeOrigin + now) the latest published step belongs to. */
export const F_STEP_TIME = 0;
/** Smoothed cost of one step, ms. */
export const F_STEP_MS = 1;
/** Since the last 'resetStats': sum and maximum of the step cost, ms. */
export const F_STAT_SUM = 2;
export const F_STAT_MAX = 3;
/** Time spent building voxel collision cells, ms (since reset: sum and maximum per step). */
export const F_CELL_SUM = 4;
export const F_CELL_MAX = 5;
/** Crosshair ray: origin xyz, direction xyz, max distance (metres). */
export const F_RAY = 6;
/** Result: distance (-1 = nothing), normal xyz. */
export const F_RAY_TOI = 13;
export const F_RAY_N = 14;
export const F_EDIT_SUM = 17;
export const F_EDIT_MAX = 18;
/** Worst step of the last few seconds, ms (for the statistics panel). */
export const F_WIN_MAX = 19;
/** Since the last 'resetStats': the longest 'spawn' command, ms (mostly building collision cells). */
export const F_SPAWN_MAX = 20;
/** Since the last 'resetStats': time spent outside Rapier in the steps (reading transforms, cells), ms. */
export const F_GATHER_SUM = 21;
/** Since the last 'resetStats': how late steps started relative to their schedule, ms (sum, maximum). */
export const F_WAKE_SUM = 22;
export const F_WAKE_MAX = 23;
/** Player: feet centre x, y, z (metres), wanted horizontal velocity x, z (m/s). */
export const F_PLAYER = 24;
export const HEADER_F64 = 32;

/** The player as the rigid bodies see it (metres, kg, newtons). */
export const PLAYER_RADIUS = 0.3;
export const PLAYER_HEIGHT = 1.7;
/** Bodies lower than this above the feet are walked over instead of blocking. */
export const PLAYER_BODY_STEP = 0.05;
/** The strongest horizontal push the player can exert on a body. */
export const PLAYER_PUSH_FORCE = 400;
export const PLAYER_MASS = 80;
/** The kinematic box that stands in for the player among the bodies: half width, gap above the feet. */
export const PROXY_HALF = 0.2;
export const PROXY_LIFT = 0.1;
/** It ends this far above the player's head, so a body resting on it is clearly above the player. */
export const PROXY_TOP = 0.03;

export const OFF_F64 = HEADER_INTS * 4;
export const OFF_GEN = OFF_F64 + HEADER_F64 * 8;
export const OFF_BODIES = OFF_GEN + MAX_BODIES * 4;
export const CONTROL_BYTES = OFF_BODIES + MAX_BODIES * BODY_STRIDE * 4;

/** Floats per body in a 'spawn' message. */
export const SPAWN_STRIDE = 20;
// slot, generation, x, y, z, qx, qy, qz, qw, hx, hy, hz, vx, vy, vz, wx, wy, wz, density, flags
export const SPAWN_CCD = 1;

export type ToWorker =
  | { type: 'init'; volume: SharedVolumeInit; control: SharedArrayBuffer }
  | { type: 'slab'; index: number; sab: SharedArrayBuffer }
  | { type: 'spawn'; data: Float32Array }
  | { type: 'remove'; slots: Int32Array }
  | { type: 'clear' }
  | { type: 'edit'; added: Uint32Array; removed: Uint32Array; base?: [number, number, number] }
  | { type: 'forget'; columns: Int32Array }
  | { type: 'ray'; id: number; ox: number; oy: number; oz: number; dx: number; dy: number; dz: number; max: number }
  | { type: 'explode'; x: number; y: number; z: number; radius: number; impulse: number }
  | { type: 'pause'; on: boolean }
  | { type: 'step'; id: number; count: number }
  | { type: 'cells'; id: number }
  | { type: 'resetStats' };

export type FromWorker =
  | { type: 'ready'; initMs: number; version: string }
  | { type: 'ray'; id: number; hit: boolean; toi: number; slot: number; nx: number; ny: number; nz: number }
  | { type: 'stepped'; id: number; step: number }
  | { type: 'cells'; id: number; cells: Uint32Array }
  | { type: 'error'; message: string };

/** Packed voxel coordinate used in 'edit' messages. */
export const packVoxel = (x: number, y: number, z: number): number => (x | (z << 11) | (y << 22)) >>> 0;
