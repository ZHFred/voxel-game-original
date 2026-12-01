// Physics worker: a Rapier world stepped at a fixed 120 Hz, independent of the render loop.
//
// Voxel collision: one sparse Rapier `voxels` collider at the native 2.5 cm resolution. Voxels are
// streamed into it in 16^3 cells (0.4 m) around every body that is awake; the cells are read
// straight from the shared voxel volume, so no voxel data ever travels in messages. Edits arrive as
// lists of voxels that started / stopped being collidable and are applied with setVoxel.
//
// Body transforms are published to the shared control block after every step (see protocol.ts).
// Never create ball colliders here: Rapier 0.21 panics on ball vs voxels.

import RAPIER from '@dimforge/rapier3d-simd-compat';
import { COLLIDABLE } from '../vox/gardenSample';
import { SharedVoxelReader } from '../vox/volume';
import { BOX, footprintDistance, NEAR, projectBox } from './footprint';
import {
  B_STATE,
  BODY_STRIDE,
  COLLISION_CELL,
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
  GRAVITY,
  H_AWAKE,
  H_BODIES,
  H_CELLS,
  H_HIGH,
  H_LATE,
  H_OVER,
  H_PLAYER_ON,
  H_PLAYER_SEQ,
  H_PUSHED,
  H_RAY_ACK,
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
  PLAYER_BODY_STEP,
  PLAYER_HEIGHT,
  PLAYER_MASS,
  PLAYER_PUSH_FORCE,
  PLAYER_RADIUS,
  PROXY_HALF,
  PROXY_LIFT,
  PROXY_TOP,
  SPAWN_CCD,
  SPAWN_STRIDE,
  type FromWorker,
  type ToWorker,
} from './protocol';

interface Scope {
  postMessage(msg: FromWorker): void;
  onmessage: ((e: MessageEvent<ToWorker>) => void) | null;
}
const ctx = self as unknown as Scope;

/** Voxels per edge of a collision cell. */
const CELL = COLLISION_CELL;
/** Where the player's stand-in box waits while the player flies. */
const PROXY_PARK = -60;
/** Top speed of the stand-in box, m/s (a sprinting or falling player is not much faster). */
const PROXY_SPEED = 9;
const DT_MS = 1000 * PHYS_DT;
/** Cells are prepared this far ahead of a moving body, seconds. */
const LOOKAHEAD = 3 * PHYS_DT;
/** Steps a body centre may spend inside solid voxels before it is put back on the surface. */
const STUCK_STEPS = 8;
const now = (): number => performance.timeOrigin + performance.now();

const P = { x: 0, y: 0, z: 0 };
const V = { x: 0, y: 0, z: 0 };
const Q = { x: 0, y: 0, z: 0, w: 1 };

class Sim {
  readonly world: RAPIER.World;
  readonly terrain: RAPIER.Collider;
  readonly vox: SharedVoxelReader;
  readonly hdr: Int32Array;
  readonly f64: Float64Array;
  private liveGen: Int32Array;
  private shared: Float32Array;
  private scratch = new Float32Array(MAX_BODIES * BODY_STRIDE);
  private bodies: (RAPIER.RigidBody | null)[] = new Array<RAPIER.RigidBody | null>(MAX_BODIES).fill(null);
  private gen = new Int32Array(MAX_BODIES);
  private bound = new Float32Array(MAX_BODIES);
  private half = new Float32Array(MAX_BODIES * 3);
  private mass = new Float32Array(MAX_BODIES);
  private stuck = new Uint8Array(MAX_BODIES);
  private wasAwake = new Uint8Array(MAX_BODIES);
  private high = 0;
  private count = 0;
  private awake = 0;
  private step = 0;
  private rescues = 0;
  private lastTime = 0;
  private winMax = 0;
  private winSteps = 0;

  private vs: number;
  private gx: number;
  private gy: number;
  private gz: number;
  /** 0 = not built, 1 = built and empty, 2 = built with voxels. */
  private cellState: Uint8Array;
  private cellBits: (Uint8Array | undefined)[] = [];
  private cells = 0;
  private voxels = 0;
  /** Streaming world: cells are addressed modulo the grid; these say which cell column a slot holds. */
  private wrap = false;
  private cellI = new Int32Array(0);
  private cellK = new Int32Array(0);
  private cellMs = 0;

  // the player, as last told by the main thread
  private proxy: RAPIER.RigidBody;
  private proxyParked = true;
  private plOn = false;
  private plX = 0;
  private plY = 0;
  private plZ = 0;
  private plWishX = 0;
  private plWishZ = 0;
  private plSupport = -1;
  private plSupportGen = 0;
  private lastSupport = -1;

  constructor(msg: Extract<ToWorker, { type: 'init' }>) {
    const vox = new SharedVoxelReader(msg.volume);
    this.vox = vox;
    this.vs = vox.voxelSize;
    this.hdr = new Int32Array(msg.control, 0, HEADER_INTS);
    this.f64 = new Float64Array(msg.control, OFF_F64, HEADER_F64);
    this.liveGen = new Int32Array(msg.control, OFF_GEN, MAX_BODIES);
    this.shared = new Float32Array(msg.control, OFF_BODIES, MAX_BODIES * BODY_STRIDE);
    this.gx = Math.ceil(vox.sx / CELL);
    this.gy = Math.ceil(vox.sy / CELL);
    this.gz = Math.ceil(vox.sz / CELL);
    this.cellState = new Uint8Array(this.gx * this.gy * this.gz);
    this.wrap = vox.wrap;
    if (this.wrap) {
      this.cellI = new Int32Array(this.cellState.length);
      this.cellK = new Int32Array(this.cellState.length);
    }

    const world = new RAPIER.World({ x: 0, y: -GRAVITY, z: 0 });
    world.timestep = PHYS_DT;
    this.world = world;
    const vs = this.vs;
    // The collider needs one voxel to exist; this one sits below the world floor.
    this.terrain = world.createCollider(RAPIER.ColliderDesc.voxels(new Int32Array([0, -8, 0]), { x: vs, y: vs, z: vs }).setFriction(0.8));
    // A floor under the world and four walls around it: nothing can leave.
    const W = vox.sx * vs;
    const H = vox.sy * vs;
    const D = vox.sz * vs;
    const fixed = (hx: number, hy: number, hz: number, x: number, y: number, z: number): void => {
      world.createCollider(RAPIER.ColliderDesc.cuboid(hx, hy, hz).setTranslation(x, y, z));
    };
    if (!this.wrap) {
      fixed(W / 2 + 4, 1, D / 2 + 4, W / 2, -1, D / 2);
      fixed(1, H, D / 2 + 4, -1, H, D / 2);
      fixed(1, H, D / 2 + 4, W + 1, H, D / 2);
      fixed(W / 2 + 4, H, 1, W / 2, H, -1);
      fixed(W / 2 + 4, H, 1, W / 2, H, D + 1);
    }
    // Kinematic: it follows the player and keeps bodies from settling inside the player.
    this.proxy = world.createRigidBody(RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(0, PROXY_PARK, 0));
    world.createCollider(RAPIER.ColliderDesc.cuboid(PROXY_HALF, (PLAYER_HEIGHT + PROXY_TOP - PROXY_LIFT) / 2, PROXY_HALF).setFriction(0.2), this.proxy);
    this.lastTime = now();
  }

  // --- voxel collision cells ---------------------------------------------------------------------

  /** Builds every collision cell that touches the box (metres). */
  private activateBox(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number): void {
    const c = 1 / (CELL * this.vs);
    const i0 = Math.max(0, Math.floor(x0 * c));
    const j0 = Math.max(0, Math.floor(y0 * c));
    const k0 = Math.max(0, Math.floor(z0 * c));
    const i1 = Math.min(this.gx - 1, Math.floor(x1 * c));
    const j1 = Math.min(this.gy - 1, Math.floor(y1 * c));
    const k1 = Math.min(this.gz - 1, Math.floor(z1 * c));
    const state = this.cellState;
    if (this.wrap) {
      const a0 = Math.floor(x0 * c);
      const a1 = Math.floor(x1 * c);
      const b0 = Math.floor(z0 * c);
      const b1 = Math.floor(z1 * c);
      for (let j = j0; j <= j1; j++) {
        for (let k = b0; k <= b1; k++) {
          for (let i = a0; i <= a1; i++) {
            const idx = (i & (this.gx - 1)) + this.gx * ((k & (this.gz - 1)) + this.gz * j);
            if (state[idx] !== 0 && this.cellI[idx] === i && this.cellK[idx] === k) continue;
            this.purge(idx);
            this.activateCell(i, j, k, idx);
          }
        }
      }
      return;
    }
    for (let j = j0; j <= j1; j++) {
      for (let k = k0; k <= k1; k++) {
        const row = this.gx * (k + this.gz * j);
        for (let i = i0; i <= i1; i++) if (state[row + i] === 0) this.activateCell(i, j, k, row + i);
      }
    }
  }

  /** Streaming world: removes whatever cell a slot holds from the collider. */
  private purge(idx: number): void {
    const st = this.cellState[idx];
    if (st === 0) return;
    const bits = this.cellBits[idx];
    if (bits) {
      const x0 = this.cellI[idx] * CELL;
      const z0 = this.cellK[idx] * CELL;
      const y0 = Math.floor(idx / (this.gx * this.gz)) * CELL;
      for (let b = 0; b < CELL * CELL * CELL; b++) {
        if ((bits[b >> 3] & (1 << (b & 7))) === 0) continue;
        this.terrain.setVoxel(x0 + (b & 15), y0 + (b >> 8), z0 + ((b >> 4) & 15), false);
        this.voxels--;
      }
      this.cellBits[idx] = undefined;
    }
    this.cellState[idx] = 0;
    this.cells--;
  }

  /** Streaming world: chunk columns that were unloaded lose their collision cells. */
  forget(columns: Int32Array): void {
    for (let q = 0; q < columns.length; q += 2) {
      for (let dk = 0; dk < 2; dk++) {
        for (let di = 0; di < 2; di++) {
          const i = columns[q] * 2 + di;
          const k = columns[q + 1] * 2 + dk;
          const col = (i & (this.gx - 1)) + this.gx * (k & (this.gz - 1));
          for (let j = 0; j < this.gy; j++) {
            const idx = col + this.gx * this.gz * j;
            if (this.cellState[idx] !== 0 && this.cellI[idx] === i && this.cellK[idx] === k) this.purge(idx);
          }
        }
      }
    }
  }

  private activateCell(i: number, j: number, k: number, idx: number): void {
    const vox = this.vox;
    const x0 = i * CELL;
    const y0 = j * CELL;
    const z0 = k * CELL;
    const c = vox.chunk(x0 >> 5, y0 >> 5, z0 >> 5);
    if (!vox.ok) return; // column not loaded: try again later
    if (this.wrap) {
      this.cellI[idx] = i;
      this.cellK[idx] = k;
    }
    this.cells++;
    if (!c && COLLIDABLE[vox.u] === 0) {
      this.cellState[idx] = 1;
      return;
    }
    const t0 = performance.now();
    const bits = new Uint8Array((CELL * CELL * CELL) >> 3);
    const lx = x0 & 31;
    const ly = y0 & 31;
    const lz = z0 & 31;
    const terrain = this.terrain;
    let n = 0;
    for (let y = 0; y < CELL; y++) {
      for (let z = 0; z < CELL; z++) {
        const row = lx | ((lz + z) << 5) | ((ly + y) << 10);
        for (let x = 0; x < CELL; x++) {
          if (c && COLLIDABLE[c[row + x]] === 0) continue;
          terrain.setVoxel(x0 + x, y0 + y, z0 + z, true);
          const b = x | (z << 4) | (y << 8);
          bits[b >> 3] |= 1 << (b & 7);
          n++;
        }
      }
    }
    if (n > 0) {
      this.cellState[idx] = 2;
      this.cellBits[idx] = bits;
      this.voxels += n;
    } else {
      this.cellState[idx] = 1;
    }
    this.cellMs += performance.now() - t0;
  }

  /** Applies an edit: voxels that became / stopped being collidable (packed coordinates). */
  edit(added: Uint32Array, removed: Uint32Array, base: [number, number, number] = [0, 0, 0]): void {
    const t0 = performance.now();
    const wrap = this.wrap;
    const { terrain, cellState, cellBits, gx, gz } = this;
    let x0 = 1e9;
    let y0 = 1e9;
    let z0 = 1e9;
    let x1 = -1e9;
    let y1 = -1e9;
    let z1 = -1e9;
    for (let pass = 0; pass < 2; pass++) {
      const list = pass === 0 ? removed : added;
      const fill = pass === 1;
      for (let q = 0; q < list.length; q++) {
        const p = list[q];
        const x = (p & 2047) + base[0];
        const z = ((p >>> 11) & 2047) + base[2];
        const y = (p >>> 22) + base[1];
        if (x < x0) x0 = x;
        if (y < y0) y0 = y;
        if (z < z0) z0 = z;
        if (x > x1) x1 = x;
        if (y > y1) y1 = y;
        if (z > z1) z1 = z;
        const idx = wrap ? ((x >> 4) & (gx - 1)) + gx * (((z >> 4) & (gz - 1)) + gz * (y >> 4)) : (x >> 4) + gx * ((z >> 4) + gz * (y >> 4));
        const st = cellState[idx];
        if (st === 0) continue; // not built yet: it will be read from the volume when needed
        if (wrap && (this.cellI[idx] !== x >> 4 || this.cellK[idx] !== z >> 4)) continue;
        let bits = cellBits[idx];
        if (!bits) {
          if (!fill) continue;
          bits = new Uint8Array((CELL * CELL * CELL) >> 3);
          cellBits[idx] = bits;
          cellState[idx] = 2;
        }
        const b = (x & 15) | ((z & 15) << 4) | ((y & 15) << 8);
        const bit = 1 << (b & 7);
        const has = (bits[b >> 3] & bit) !== 0;
        if (has === fill) continue;
        bits[b >> 3] ^= bit;
        terrain.setVoxel(x, y, z, fill);
        this.voxels += fill ? 1 : -1;
      }
    }
    if (x1 >= x0) {
      // Whatever rested on or near the edited voxels has to re-evaluate its contacts.
      const vs = this.vs;
      const m = 0.3;
      for (let s = 0; s < this.high; s++) {
        const body = this.bodies[s];
        if (!body || !body.isSleeping()) continue;
        const p = body.translation(P);
        const r = this.bound[s] + m;
        if (p.x + r < x0 * vs || p.x - r > (x1 + 1) * vs || p.y + r < y0 * vs || p.y - r > (y1 + 1) * vs || p.z + r < z0 * vs || p.z - r > (z1 + 1) * vs) continue;
        body.wakeUp();
      }
    }
    const ms = performance.now() - t0;
    this.f64[F_EDIT_SUM] += ms;
    if (ms > this.f64[F_EDIT_MAX]) this.f64[F_EDIT_MAX] = ms;
  }

  // --- bodies --------------------------------------------------------------------------------------

  /**
   * The first calls into the wasm module are slow (it is compiled lazily): a throwaway scene far
   * above the world pays for that before the first real body exists.
   */
  warmUp(): void {
    const { world, terrain, vs } = this;
    const y = this.vox.sy + 960;
    for (let x = 0; x < 24; x++) for (let z = 0; z < 24; z++) terrain.setVoxel(x, y, z, true);
    const bodies: RAPIER.RigidBody[] = [];
    for (let i = 0; i < 12; i++) {
      const body = world.createRigidBody(RAPIER.RigidBodyDesc.dynamic().setTranslation(0.1 + (i % 4) * 0.1, (y + 1) * vs + 0.06 + Math.floor(i / 4) * 0.11, 0.1 + (i % 3) * 0.12));
      world.createCollider(RAPIER.ColliderDesc.cuboid(0.05, 0.05, 0.05), body);
      bodies.push(body);
    }
    for (let i = 0; i < 40; i++) world.step();
    this.castRay(0.2, (y + 1) * vs + 1, 0.2, 0, -1, 0, 2);
    for (const body of bodies) world.removeRigidBody(body);
    for (let x = 0; x < 24; x++) for (let z = 0; z < 24; z++) terrain.setVoxel(x, y, z, false);
    world.step();
  }

  spawn(data: Float32Array): void {
    const world = this.world;
    const s0 = this.scratch;
    const t0 = performance.now();
    this.cellMs = 0;
    for (let o = 0; o + SPAWN_STRIDE <= data.length; o += SPAWN_STRIDE) {
      const s = data[o] | 0;
      if (s < 0 || s >= MAX_BODIES) continue;
      if (this.bodies[s]) this.removeSlot(s);
      const x = data[o + 2];
      const y = data[o + 3];
      const z = data[o + 4];
      const hx = data[o + 9];
      const hy = data[o + 10];
      const hz = data[o + 11];
      const desc = RAPIER.RigidBodyDesc.dynamic()
        .setTranslation(x, y, z)
        .setRotation({ x: data[o + 5], y: data[o + 6], z: data[o + 7], w: data[o + 8] })
        .setLinvel(data[o + 12], data[o + 13], data[o + 14])
        .setAngvel({ x: data[o + 15], y: data[o + 16], z: data[o + 17] });
      if (((data[o + 19] | 0) & SPAWN_CCD) !== 0) desc.setCcdEnabled(true);
      const body = world.createRigidBody(desc);
      body.userData = s;
      world.createCollider(RAPIER.ColliderDesc.cuboid(hx, hy, hz).setDensity(data[o + 18]).setFriction(0.7).setRestitution(0.05), body);
      this.bodies[s] = body;
      this.gen[s] = data[o + 1] | 0;
      const r = Math.hypot(hx, hy, hz);
      this.bound[s] = r;
      this.half[s * 3] = hx;
      this.half[s * 3 + 1] = hy;
      this.half[s * 3 + 2] = hz;
      this.mass[s] = body.mass();
      this.stuck[s] = 0;
      this.wasAwake[s] = 1;
      const b = s * BODY_STRIDE;
      for (let i = 0; i < 7; i++) s0[b + i] = s0[b + 7 + i] = data[o + 2 + i];
      s0[b + B_STATE] = 0;
      if (s >= this.high) this.high = s + 1;
      this.count++;
      // Build the collision cells under the body right away, down to the floor: the cost is paid
      // before anything moves instead of in the middle of the fall.
      this.activateBox(x - r - 0.1, 0, z - r - 0.1, x + r + 0.1, y + r + 0.1, z + r + 0.1);
    }
    this.f64[F_CELL_SUM] += this.cellMs;
    this.cellMs = 0;
    this.publish(this.lastTime);
    const ms = performance.now() - t0;
    if (ms > this.f64[F_SPAWN_MAX]) this.f64[F_SPAWN_MAX] = ms;
  }

  private removeSlot(s: number): void {
    const body = this.bodies[s];
    if (!body) return;
    this.world.removeRigidBody(body);
    this.bodies[s] = null;
    this.gen[s] = 0;
    this.count--;
    while (this.high > 0 && !this.bodies[this.high - 1]) this.high--;
  }

  remove(slots: Int32Array): void {
    for (let i = 0; i < slots.length; i++) this.removeSlot(slots[i]);
    this.publish(this.lastTime);
  }

  clear(): void {
    for (let s = this.high - 1; s >= 0; s--) this.removeSlot(s);
    this.publish(this.lastTime);
  }

  /** Radial impulse: every body within `radius` gets a velocity change of up to `speed` m/s. */
  explode(x: number, y: number, z: number, radius: number, speed: number): void {
    for (let s = 0; s < this.high; s++) {
      const body = this.bodies[s];
      if (!body) continue;
      const p = body.translation(P);
      let dx = p.x - x;
      let dy = p.y - y;
      let dz = p.z - z;
      const d = Math.hypot(dx, dy, dz);
      if (d > radius) continue;
      const f = (1 - d / radius) * speed * body.mass();
      if (d < 1e-3) {
        dx = 0;
        dy = 1;
        dz = 0;
      } else {
        dx /= d;
        dy /= d;
        dz /= d;
      }
      body.applyImpulse({ x: dx * f, y: (dy + 0.35) * f, z: dz * f }, true);
      const t = f * this.bound[s] * 0.4;
      body.applyTorqueImpulse({ x: (dz - dy) * t, y: (dx - dz) * t, z: (dy - dx) * t }, true);
    }
  }

  // --- stepping --------------------------------------------------------------------------------------

  /**
   * The player among the rigid bodies. Its movement is decided on the main thread (bodies are
   * obstacles there); here the bodies get what the player does to them: a push limited to
   * PLAYER_PUSH_FORCE on everything the player walks against, the player's weight on the body under
   * the feet, and a kinematic box that other bodies collide with.
   */
  private playerStep(): void {
    const { hdr, f64, scratch, bodies } = this;
    const seq = Atomics.load(hdr, H_PLAYER_SEQ);
    const on = hdr[H_PLAYER_ON] !== 0;
    const x = f64[F_PLAYER];
    const y = f64[F_PLAYER + 1];
    const z = f64[F_PLAYER + 2];
    const wx = f64[F_PLAYER + 3];
    const wz = f64[F_PLAYER + 4];
    const support = hdr[H_SUPPORT];
    const supportGen = hdr[H_SUPPORT_GEN];
    if (Atomics.load(hdr, H_PLAYER_SEQ) === seq) {
      this.plOn = on;
      this.plX = x;
      this.plY = y;
      this.plZ = z;
      this.plWishX = wx;
      this.plWishZ = wz;
      this.plSupport = support;
      this.plSupportGen = supportGen;
    }
    const proxy = this.proxy;
    if (!this.plOn) {
      if (!this.proxyParked) {
        proxy.setTranslation({ x: 0, y: PROXY_PARK, z: 0 }, false);
        this.proxyParked = true;
      }
      this.lastSupport = -1;
      hdr[H_PUSHED] = 0;
      return;
    }
    const px = this.plX;
    const py = this.plY;
    const pz = this.plZ;
    // The box follows the player at no more than PROXY_SPEED: a sudden displacement of the player
    // (pushed out of a body, a step) must not hit the bodies around it like a hammer. Far jumps
    // (respawn, leaving fly mode) are teleports without any velocity.
    const target = { x: px, y: py + PROXY_LIFT + (PLAYER_HEIGHT + PROXY_TOP - PROXY_LIFT) / 2, z: pz };
    const at = proxy.translation();
    const dist = Math.hypot(at.x - target.x, at.y - target.y, at.z - target.z);
    if (this.proxyParked || dist > 0.6) {
      proxy.setTranslation(target, true);
    } else {
      const maxStep = PROXY_SPEED * PHYS_DT;
      if (dist > maxStep) {
        const f = maxStep / dist;
        target.x = at.x + (target.x - at.x) * f;
        target.y = at.y + (target.y - at.y) * f;
        target.z = at.z + (target.z - at.z) * f;
      }
      proxy.setNextKinematicTranslation(target);
    }
    this.proxyParked = false;

    // push: bodies the player's cylinder touches, in the direction the player wants to go
    const wish = Math.hypot(this.plWishX, this.plWishZ);
    let pushed = 0;
    if (wish > 0.05) {
      const lo = py + PLAYER_BODY_STEP;
      const hi = py + PLAYER_HEIGHT;
      for (let s = 0; s < this.high; s++) {
        const body = bodies[s];
        if (!body) continue;
        const o = s * BODY_STRIDE;
        const dx = px - scratch[o];
        const dz = pz - scratch[o + 2];
        const r = this.bound[s] + PLAYER_RADIUS + 0.06;
        if (dx * dx + dz * dz > r * r) continue;
        const cy = scratch[o + 1];
        if (cy - this.bound[s] > hi || cy + this.bound[s] < lo) continue;
        projectBox(scratch[o + 3], scratch[o + 4], scratch[o + 5], scratch[o + 6], this.half[s * 3], this.half[s * 3 + 1], this.half[s * 3 + 2]);
        if (cy - BOX[6] >= hi || cy + BOX[6] <= lo) continue;
        footprintDistance(dx, dz, BOX, 0);
        if (NEAR.d > PLAYER_RADIUS + 0.05) continue;
        // speed at which the player wants to move into the body, and how fast the body already gets away
        const approach = -(this.plWishX * NEAR.nx + this.plWishZ * NEAR.nz);
        if (approach < 0.05) continue;
        const v = body.linvel(V);
        const dv = approach + (v.x * NEAR.nx + v.z * NEAR.nz);
        if (dv <= 0) continue;
        const j = Math.min(PLAYER_PUSH_FORCE * PHYS_DT, this.mass[s] * dv);
        body.applyImpulseAtPoint({ x: -NEAR.nx * j, y: 0, z: -NEAR.nz * j }, { x: scratch[o] + NEAR.qx, y: cy, z: scratch[o + 2] + NEAR.qz }, true);
        pushed++;
      }
    }
    hdr[H_PUSHED] = pushed;

    // weight on the body under the feet
    const s = this.plSupport;
    const body = s >= 0 && s < MAX_BODIES && this.gen[s] === this.plSupportGen ? bodies[s] : null;
    if (body) {
      if (s !== this.lastSupport) body.wakeUp();
      if (!body.isSleeping()) {
        const o = s * BODY_STRIDE;
        projectBox(scratch[o + 3], scratch[o + 4], scratch[o + 5], scratch[o + 6], this.half[s * 3], this.half[s * 3 + 1], this.half[s * 3 + 2]);
        footprintDistance(px - scratch[o], pz - scratch[o + 2], BOX, 0);
        const inside = NEAR.d <= 0;
        const j = Math.min(PLAYER_MASS, 6 * this.mass[s]) * GRAVITY * PHYS_DT;
        body.applyImpulseAtPoint({ x: 0, y: -j, z: 0 }, { x: inside ? px : scratch[o] + NEAR.qx, y: scratch[o + 1] + BOX[6], z: inside ? pz : scratch[o + 2] + NEAR.qz }, false);
      }
      this.lastSupport = s;
    } else {
      this.lastSupport = -1;
    }
  }

  /** Built collision cells that hold voxels: index = i + gx * (k + gz * j). */
  cellList(): Uint32Array {
    const state = this.cellState;
    let n = 0;
    for (let i = 0; i < state.length; i++) if (state[i] === 2) n++;
    const out = new Uint32Array(n);
    n = 0;
    for (let i = 0; i < state.length; i++) if (state[i] === 2) out[n++] = i;
    return out;
  }

  stepOnce(time: number): void {
    const t0 = performance.now();
    this.cellMs = 0;
    this.playerStep();
    this.world.step();
    this.step++;
    const t1 = performance.now();
    this.gather();
    this.publish(time);
    const t2 = performance.now();
    const ms = t2 - t0;
    const f = this.f64;
    f[F_STEP_MS] += (ms - f[F_STEP_MS]) * 0.1;
    f[F_STAT_SUM] += ms;
    f[F_GATHER_SUM] += t2 - t1;
    if (ms > f[F_STAT_MAX]) f[F_STAT_MAX] = ms;
    this.hdr[H_STAT_STEPS]++;
    if (ms > DT_MS) this.hdr[H_OVER]++;
    // worst step over windows of 5 s, for the statistics panel
    if (ms > this.winMax) this.winMax = ms;
    if (++this.winSteps >= 600) {
      f[F_WIN_MAX] = this.winMax;
      this.winMax = 0;
      this.winSteps = 0;
    } else if (this.winMax > f[F_WIN_MAX]) {
      f[F_WIN_MAX] = this.winMax;
    }
    this.noteCellCost();
  }

  private noteCellCost(): void {
    const f = this.f64;
    f[F_CELL_SUM] += this.cellMs;
    if (this.cellMs > f[F_CELL_MAX]) f[F_CELL_MAX] = this.cellMs;
    this.cellMs = 0;
  }

  /** Reads the transforms of everything that moved, rescues stuck bodies, prepares cells ahead. */
  private gather(): void {
    const { scratch, bodies, vox } = this;
    const k = 1 / this.vs;
    let awake = 0;
    for (let s = 0; s < this.high; s++) {
      const body = bodies[s];
      if (!body) continue;
      const sleeping = body.isSleeping();
      if (sleeping && this.wasAwake[s] === 0) continue;
      const o = s * BODY_STRIDE;
      scratch.copyWithin(o + 7, o, o + 7);
      if (sleeping) {
        this.wasAwake[s] = 0;
        scratch[o + B_STATE] = 1;
        continue;
      }
      this.wasAwake[s] = 1;
      scratch[o + B_STATE] = 0;
      awake++;
      const p = body.translation(P);
      const q = body.rotation(Q);
      const v = body.linvel(V);
      const px = p.x;
      let py = p.y;
      const pz = p.z;
      // A body whose centre stays inside solid voxels (or below the world) got squeezed through a
      // surface: put it back on top instead of letting it sink.
      const vx = this.wrap ? Math.floor(px * k) : Math.min(vox.sx - 1, Math.max(0, Math.floor(px * k)));
      const vz = this.wrap ? Math.floor(pz * k) : Math.min(vox.sz - 1, Math.max(0, Math.floor(pz * k)));
      let vy = Math.max(0, Math.floor(py * k));
      if (py < -0.25 || COLLIDABLE[vox.get(vx, vy, vz)] !== 0) {
        if (++this.stuck[s] >= STUCK_STEPS || py < -0.25) {
          while (vy < vox.sy && COLLIDABLE[vox.get(vx, vy, vz)] !== 0) vy++;
          py = vy * this.vs + this.bound[s] + 0.02;
          body.setTranslation({ x: px, y: py, z: pz }, true);
          body.setLinvel({ x: 0, y: 0, z: 0 }, true);
          this.stuck[s] = 0;
          this.rescues++;
        }
      } else {
        this.stuck[s] = 0;
      }
      scratch[o] = px;
      scratch[o + 1] = py;
      scratch[o + 2] = pz;
      scratch[o + 3] = q.x;
      scratch[o + 4] = q.y;
      scratch[o + 5] = q.z;
      scratch[o + 6] = q.w;
      const reach = this.bound[s] + 0.06 + Math.hypot(v.x, v.y, v.z) * LOOKAHEAD;
      this.activateBox(px - reach, py - reach, pz - reach, px + reach, py + reach, pz + reach);
    }
    this.awake = awake;
  }

  private publish(time: number): void {
    const hdr = this.hdr;
    this.lastTime = time;
    Atomics.add(hdr, H_SEQ, 1);
    const n = this.high;
    this.shared.set(this.scratch.subarray(0, n * BODY_STRIDE));
    this.liveGen.set(this.gen.subarray(0, Math.max(n, hdr[H_HIGH])));
    hdr[H_STEP] = this.step;
    hdr[H_BODIES] = this.count;
    hdr[H_AWAKE] = this.awake;
    hdr[H_CELLS] = this.cells;
    hdr[H_VOXELS] = this.voxels;
    hdr[H_RESCUES] = this.rescues;
    hdr[H_HIGH] = n;
    this.f64[F_STEP_TIME] = time;
    Atomics.add(hdr, H_SEQ, 1);
  }

  get stepCount(): number {
    return this.step;
  }

  late(): void {
    this.hdr[H_LATE]++;
  }

  /** How late (ms) the loop woke up for a step. */
  noteWake(ms: number): void {
    const f = this.f64;
    f[F_WAKE_SUM] += ms;
    if (ms > f[F_WAKE_MAX]) f[F_WAKE_MAX] = ms;
  }

  resetStats(): void {
    const f = this.f64;
    f[F_STAT_SUM] = f[F_STAT_MAX] = f[F_CELL_SUM] = f[F_CELL_MAX] = f[F_EDIT_SUM] = f[F_EDIT_MAX] = f[F_SPAWN_MAX] = f[F_GATHER_SUM] = f[F_WAKE_SUM] = f[F_WAKE_MAX] = 0;
    this.hdr[H_STAT_STEPS] = 0;
    this.hdr[H_LATE] = 0;
    this.hdr[H_OVER] = 0;
  }

  // --- rays ------------------------------------------------------------------------------------------

  /** Nearest dynamic body along the ray (metres). The voxel world is not part of this query. */
  castRay(ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, max: number): { toi: number; slot: number; nx: number; ny: number; nz: number } | null {
    const len = Math.hypot(dx, dy, dz);
    if (!(len > 0) || !(max > 0)) return null;
    const ray = new RAPIER.Ray({ x: ox, y: oy, z: oz }, { x: dx / len, y: dy / len, z: dz / len });
    const hit = this.world.castRayAndGetNormal(ray, max, true, RAPIER.QueryFilterFlags.EXCLUDE_FIXED | RAPIER.QueryFilterFlags.EXCLUDE_KINEMATIC);
    if (!hit) return null;
    const body = hit.collider.parent();
    const slot = body && typeof body.userData === 'number' ? body.userData : -1;
    return { toi: hit.timeOfImpact, slot, nx: hit.normal.x, ny: hit.normal.y, nz: hit.normal.z };
  }

  /** Answers the ray the main thread keeps in the control block (the crosshair). */
  crosshair(): void {
    const { hdr, f64 } = this;
    const seq = hdr[H_RAY_SEQ];
    const ox = f64[F_RAY];
    const oy = f64[F_RAY + 1];
    const oz = f64[F_RAY + 2];
    const dx = f64[F_RAY + 3];
    const dy = f64[F_RAY + 4];
    const dz = f64[F_RAY + 5];
    const max = f64[F_RAY + 6];
    if (hdr[H_RAY_SEQ] !== seq) return; // the main thread was writing; next tick
    const hit = this.castRay(ox, oy, oz, dx, dy, dz, max);
    f64[F_RAY_TOI] = hit ? hit.toi : -1;
    if (hit) {
      f64[F_RAY_N] = hit.nx;
      f64[F_RAY_N + 1] = hit.ny;
      f64[F_RAY_N + 2] = hit.nz;
    }
    hdr[H_RAY_SLOT] = hit ? hit.slot : -1;
    hdr[H_RAY_ACK] = seq;
  }
}

let sim: Sim | null = null;
let dead = false;
let paused = false;
let nextStep = 0;
const pending: ToWorker[] = [];
const channel = new MessageChannel();

function fail(err: unknown): void {
  dead = true;
  ctx.postMessage({ type: 'error', message: err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : String(err) });
}

function handle(m: ToWorker): void {
  const s = sim;
  if (!s) return;
  switch (m.type) {
    case 'slab':
      s.vox.addSlab(m.index, m.sab);
      break;
    case 'spawn':
      s.spawn(m.data);
      break;
    case 'remove':
      s.remove(m.slots);
      break;
    case 'clear':
      s.clear();
      break;
    case 'edit':
      s.edit(m.added, m.removed, m.base);
      break;
    case 'forget':
      s.forget(m.columns);
      break;
    case 'explode':
      s.explode(m.x, m.y, m.z, m.radius, m.impulse);
      break;
    case 'ray': {
      const hit = s.castRay(m.ox, m.oy, m.oz, m.dx, m.dy, m.dz, m.max);
      ctx.postMessage({ type: 'ray', id: m.id, hit: hit !== null, toi: hit ? hit.toi : -1, slot: hit ? hit.slot : -1, nx: hit ? hit.nx : 0, ny: hit ? hit.ny : 0, nz: hit ? hit.nz : 0 });
      break;
    }
    case 'pause':
      paused = m.on;
      nextStep = now() + DT_MS;
      break;
    case 'step': {
      const t = now();
      for (let i = 0; i < m.count; i++) s.stepOnce(t);
      ctx.postMessage({ type: 'stepped', id: m.id, step: s.stepCount });
      break;
    }
    case 'cells': {
      const cells = s.cellList();
      ctx.postMessage({ type: 'cells', id: m.id, cells });
      break;
    }
    case 'resetStats':
      s.resetStats();
      break;
    case 'init':
      break;
  }
}

function tick(): void {
  const s = sim;
  if (!s || dead) return;
  try {
    const t = now();
    if (paused) {
      nextStep = t + DT_MS;
    } else {
      let n = 0;
      while (t >= nextStep && n < 3) {
        if (n === 0) s.noteWake(t - nextStep);
        s.stepOnce(nextStep);
        nextStep += DT_MS;
        n++;
      }
      if (t - nextStep > 3 * DT_MS) {
        // Cannot keep up: let simulated time slip instead of piling up steps.
        s.late();
        nextStep = t;
      }
    }
    s.crosshair();
  } catch (err) {
    fail(err);
    return;
  }
  // Sleep until the next step is due. The main thread wakes this early after posting a command;
  // commands are delivered once tick() returns to the event loop.
  const wait = nextStep - now();
  if (wait > 0.2) Atomics.wait(s.hdr, H_WAKE, 0, wait);
  channel.port2.postMessage(0);
}

channel.port1.onmessage = tick;

ctx.onmessage = (e) => {
  const m = e.data;
  if (m.type === 'init') {
    const t0 = performance.now();
    RAPIER.init()
      .then(() => {
        sim = new Sim(m);
        sim.warmUp();
        sim.resetStats();
        ctx.postMessage({ type: 'ready', initMs: performance.now() - t0, version: RAPIER.version() });
        for (const p of pending) handle(p);
        pending.length = 0;
        nextStep = now() + DT_MS;
        tick();
      })
      .catch(fail);
    return;
  }
  if (!sim) {
    pending.push(m);
    return;
  }
  if (dead) return;
  try {
    handle(m);
  } catch (err) {
    fail(err);
  }
};
