// First-person player: a vertical cylinder swept against the 2.5 cm voxels on the main thread, so
// movement responds in the same frame as the input. No physics engine is involved.
//
// Horizontal: the move is cut into steps shorter than the radius; after each step the circle is pushed
// out of every blocking column (a column blocks when it holds a collidable voxel between "feet + step
// height" and the head). What is left of the move slides along the obstacle.
// Vertical: the feet rest on the highest collidable voxel under the footprint. While grounded the
// player follows that height up (steps, stones) and down (stairs) within the step limits; otherwise
// gravity applies and the fall is swept against the same footprint.
// Rigid bodies are obstacles too (see obstacles.ts): they block sideways, carry the player and stop
// a jump, but unlike voxel steps they are not climbed automatically: anything taller than 5 cm has to
// be pushed away (the physics worker does that) or jumped onto.
// Internal units are voxels; the public pose is in metres.

import { COLLIDABLE } from '../vox/gardenSample';
import type { VoxelVolume } from '../vox/volume';
import type { BodyObstacles } from './obstacles';

export interface PlayerInput {
  /** -1..1 */
  forward: number;
  right: number;
  /** Fly mode only: -1..1 */
  up: number;
  jump: boolean;
  sprint: boolean;
}

const WALK = 3.6;
const SPRINT = 6.5;
const GROUND_ACCEL = 60;
const AIR_ACCEL = 14;
const GRAVITY = 20;
const JUMP = 5.2;
const MAX_FALL = 50;

export class Player {
  /** Feet centre, voxels. */
  x = 0;
  y = 0;
  z = 0;
  /** Voxels per second. */
  vx = 0;
  vy = 0;
  vz = 0;
  yaw = 0;
  pitch = 0;
  grounded = false;
  fly = false;
  /** Vertical camera offset (voxels) that hides the snap of a step; decays to 0. */
  eyeLag = 0;
  /** Rigid bodies near the player (null: none exist). */
  bodies: BodyObstacles | null = null;
  /** Slot of the rigid body under the feet, -1 when standing on voxels or in the air. */
  supportBody = -1;
  /** Horizontal velocity the input asks for, voxels per second. */
  wishX = 0;
  wishZ = 0;

  readonly radius: number;
  readonly height: number;
  readonly eye: number;
  readonly stepUp: number;
  readonly stepDown: number;
  readonly stepAir: number;
  /** Bodies whose top is at most this far above the feet are walked onto. */
  readonly stepBody: number;
  private readonly vol: VoxelVolume;
  /** Voxels per metre. */
  private readonly k: number;
  private rx = 0;
  private rz = 0;

  constructor(vol: VoxelVolume) {
    this.vol = vol;
    this.k = 1 / vol.voxelSize;
    this.radius = 0.3 * this.k;
    this.height = Math.round(1.7 * this.k);
    this.eye = 1.6 * this.k;
    this.stepUp = Math.round(0.35 * this.k);
    this.stepDown = Math.round(0.25 * this.k);
    this.stepAir = Math.round(0.05 * this.k);
    this.stepBody = Math.round(0.05 * this.k);
  }

  /** Stand at (x, z) metres on the highest surface that is not above maxY metres. */
  place(xm: number, zm: number, yaw = this.yaw, pitch = 0, maxY = 3): void {
    this.x = xm * this.k;
    this.z = zm * this.k;
    this.yaw = yaw;
    this.pitch = pitch;
    this.vx = this.vy = this.vz = 0;
    this.eyeLag = 0;
    this.fly = false;
    this.supportBody = -1;
    this.wishX = this.wishZ = 0;
    const top = this.supportTop(this.x, this.z, 0, Math.min(this.vol.sy, maxY * this.k));
    this.y = Math.max(0, top);
    this.grounded = top >= 0;
    if (this.depenetrate(this.x, this.z, Math.floor(this.y + this.stepUp), Math.ceil(this.y + this.height), Infinity)) {
      this.x = this.rx;
      this.z = this.rz;
    }
  }

  /** Free camera pose (eye, metres); switches to fly mode. */
  setEye(xm: number, ym: number, zm: number, yaw: number, pitch: number): void {
    this.fly = true;
    this.grounded = false;
    this.supportBody = -1;
    this.wishX = this.wishZ = 0;
    this.x = xm * this.k;
    this.y = ym * this.k - this.eye;
    this.z = zm * this.k;
    this.yaw = yaw;
    this.pitch = pitch;
    this.vx = this.vy = this.vz = 0;
    this.eyeLag = 0;
  }

  get eyeX(): number {
    return this.x / this.k;
  }
  get eyeY(): number {
    return (this.y + this.eye + this.eyeLag) / this.k;
  }
  get eyeZ(): number {
    return this.z / this.k;
  }
  get feetY(): number {
    return this.y / this.k;
  }

  look(dYaw: number, dPitch: number): void {
    this.yaw += dYaw;
    this.pitch = Math.min(1.553, Math.max(-1.553, this.pitch + dPitch));
  }

  update(dtIn: number, inp: PlayerInput): void {
    const dt = Math.min(dtIn, 1 / 30);
    if (dt <= 0) return;
    const k = this.k;
    const sy = Math.sin(this.yaw);
    const cy = Math.cos(this.yaw);
    let wx = -sy * inp.forward + cy * inp.right;
    let wz = -cy * inp.forward - sy * inp.right;
    const wl = Math.hypot(wx, wz);
    if (wl > 1) {
      wx /= wl;
      wz /= wl;
    }
    const speed = (inp.sprint ? SPRINT : WALK) * k;
    this.wishX = wx * speed;
    this.wishZ = wz * speed;

    if (this.fly) {
      this.supportBody = -1;
      const cp = Math.cos(this.pitch);
      const f = speed * 2 * dt;
      this.x += (-sy * cp * inp.forward + cy * inp.right) * f;
      this.z += (-cy * cp * inp.forward - sy * inp.right) * f;
      this.y += (Math.sin(this.pitch) * inp.forward + inp.up) * f;
      this.vx = this.vy = this.vz = 0;
      this.eyeLag = 0;
      return;
    }

    this.bodies?.gather(this.x, this.y, this.z, this.radius + speed * dt + 8, this.stepDown + MAX_FALL * k * dt + 4, this.height + JUMP * k * dt + 8);
    const accel = (this.grounded ? GROUND_ACCEL : AIR_ACCEL) * k * dt;
    const dvx = wx * speed - this.vx;
    const dvz = wz * speed - this.vz;
    const dl = Math.hypot(dvx, dvz);
    if (dl > accel) {
      this.vx += (dvx / dl) * accel;
      this.vz += (dvz / dl) * accel;
    } else {
      this.vx = wx * speed;
      this.vz = wz * speed;
    }
    if (inp.jump && this.grounded) {
      this.vy = JUMP * k;
      this.grounded = false;
      this.supportBody = -1;
    }

    // horizontal, in steps of at most 4 voxels (a third of the radius)
    const dx = this.vx * dt;
    const dz = this.vz * dt;
    const n = Math.max(1, Math.ceil(Math.hypot(dx, dz) / 4));
    const x0 = this.x;
    const z0 = this.z;
    for (let i = 0; i < n; i++) if (!this.moveHorizontal(dx / n, dz / n)) break;
    // The velocity follows what the move really achieved (sliding along a wall), but an obstacle can
    // only slow the player down: being pushed out of a rigid body must not turn into a launch.
    const before = Math.hypot(this.vx, this.vz);
    this.vx = (this.x - x0) / dt;
    this.vz = (this.z - z0) / dt;
    const after = Math.hypot(this.vx, this.vz);
    if (after > before) {
      const s = before / after;
      this.vx *= s;
      this.vz *= s;
    }

    if (!this.grounded) this.moveVertical(dt);
    this.eyeLag *= Math.exp(-dt * 14);
    if (this.y < -200 && !this.vol.wrap) this.place(this.vol.sx / (2 * k), this.vol.sz / (2 * k));
  }

  private moveHorizontal(dx: number, dz: number): boolean {
    const R = this.radius;
    const y = this.y;
    const tol = this.grounded ? this.stepUp : this.stepAir;
    const wrap = this.vol.wrap;
    let nx = wrap ? this.x + dx : Math.min(this.vol.sx - R - 1, Math.max(R + 1, this.x + dx));
    let nz = wrap ? this.z + dz : Math.min(this.vol.sz - R - 1, Math.max(R + 1, this.z + dz));
    const y0 = Math.floor(y + tol + 1e-6);
    const y1 = Math.ceil(y + this.height - 1e-6);
    const bodies = this.bodies && this.bodies.count > 0 ? this.bodies : null;
    if (!this.depenetrate(nx, nz, y0, y1, bodies ? y + this.stepBody : Infinity)) {
      // Wedged between bodies (a pile settled around the player): wade through them instead of being trapped.
      if (!bodies || !this.depenetrate(nx, nz, y0, y1, Infinity)) return false;
    }
    nx = this.rx;
    nz = this.rz;
    if (this.grounded) {
      let top = this.supportTop(nx, nz, y - this.stepDown, y + this.stepUp);
      let slot = -1;
      if (bodies) {
        const bt = bodies.supportTop(nx, nz, R - 1e-3, y - this.stepDown, y + this.stepBody);
        if (bt > top) {
          top = bt;
          slot = bodies.slot;
        }
      }
      if (top < 0) {
        this.grounded = false;
        this.vy = 0;
        this.supportBody = -1;
      } else {
        // stepping up needs room for the head
        if (top > y && this.ceilingBottom(nx, nz, y + this.height, top + this.height) >= 0) return false;
        this.eyeLag += y - top;
        this.y = top;
        this.supportBody = slot;
      }
    }
    this.x = nx;
    this.z = nz;
    return true;
  }

  private moveVertical(dt: number): void {
    const g = GRAVITY * this.k;
    const dy = this.vy * dt - 0.5 * g * dt * dt;
    this.vy = Math.max(-MAX_FALL * this.k, this.vy - g * dt);
    const bodies = this.bodies && this.bodies.count > 0 ? this.bodies : null;
    const Rb = this.radius - 1e-3;
    if (dy > 0) {
      let bottom = this.ceilingBottom(this.x, this.z, this.y + this.height, this.y + this.height + dy);
      if (bodies) {
        const bb = bodies.ceilingBottom(this.x, this.z, Rb, this.y + this.height, this.y + this.height + dy);
        if (bb >= 0 && (bottom < 0 || bb < bottom)) bottom = bb;
      }
      if (bottom >= 0) {
        this.y = bottom - this.height;
        this.vy = 0;
      } else {
        this.y += dy;
      }
      const top = this.supportTop(this.x, this.z, this.y, this.y + this.stepAir);
      if (top > this.y) this.y = top;
      return;
    }
    let top = this.supportTop(this.x, this.z, this.y + dy, this.y + this.stepAir);
    let slot = -1;
    if (bodies) {
      const bt = bodies.supportTop(this.x, this.z, Rb, this.y + dy, this.y + this.stepAir);
      if (bt > top) {
        top = bt;
        slot = bodies.slot;
      }
    }
    if (top >= 0) {
      this.eyeLag += this.y - top;
      this.y = top;
      this.vy = 0;
      this.grounded = true;
      this.supportBody = slot;
    } else {
      this.y += dy;
    }
  }

  /**
   * Pushes the circle at (x, z) out of every column that holds a collidable voxel in [y0, y1) and
   * out of every rigid body that reaches above yb (Infinity: ignore the bodies).
   * The result is left in rx / rz. Returns false when no free position was found nearby.
   */
  private depenetrate(x: number, z: number, y0: number, y1: number, yb: number): boolean {
    const R = this.radius;
    const R2 = R * R;
    const vol = this.vol;
    let bodies = yb < Infinity ? this.bodies : null;
    const yTop = this.y + this.height;
    // How far rigid bodies may move the player in this call: what the player just walked into them,
    // plus a little. A body that drops into the player's space shoves the player aside over a few
    // frames instead of teleporting the camera.
    let budget = Math.hypot(x - this.x, z - this.z) + 1.5;
    for (let it = 0; it < 12; it++) {
      let best = 1e-4;
      let px = 0;
      let pz = 0;
      let found = false;
      const i0 = Math.floor(x - R);
      const i1 = Math.floor(x + R);
      const k0 = Math.floor(z - R);
      const k1 = Math.floor(z + R);
      for (let k = k0; k <= k1; k++) {
        const dz = z < k ? z - k : z > k + 1 ? z - k - 1 : 0;
        for (let i = i0; i <= i1; i++) {
          const dx = x < i ? x - i : x > i + 1 ? x - i - 1 : 0;
          const d2 = dx * dx + dz * dz;
          if (d2 >= R2) continue;
          if (!vol.columnAny(i, k, y0, y1, COLLIDABLE)) continue;
          let pen: number;
          let nx: number;
          let nz: number;
          if (d2 > 1e-12) {
            const d = Math.sqrt(d2);
            pen = R - d;
            nx = dx / d;
            nz = dz / d;
          } else {
            // centre inside the column: leave through its nearest side
            const l = x - i;
            const r = i + 1 - x;
            const b = z - k;
            const f = k + 1 - z;
            const m = Math.min(l, r, b, f);
            pen = R + m;
            nx = m === l ? -1 : m === r ? 1 : 0;
            nz = m === l || m === r ? 0 : m === b ? -1 : 1;
          }
          if (pen > best) {
            best = pen;
            px = nx;
            pz = nz;
            found = true;
          }
        }
      }
      if (bodies) {
        const pen = bodies.push(x, z, R, yb, yTop);
        if (pen > best) {
          if (pen > budget) {
            // out of budget: take what is left and stop looking at the bodies
            x += bodies.nx * budget;
            z += bodies.nz * budget;
            bodies = null;
            continue;
          }
          budget -= pen;
          best = pen;
          px = bodies.nx;
          pz = bodies.nz;
          found = true;
        }
      }
      if (!found) {
        this.rx = x;
        this.rz = z;
        return true;
      }
      x += px * (best + 1e-5);
      z += pz * (best + 1e-5);
    }
    return false;
  }

  /** Highest collidable surface under the footprint with lo <= surface <= hi, or -1. */
  private supportTop(x: number, z: number, lo: number, hi: number): number {
    const R = this.radius - 1e-3;
    const R2 = R * R;
    const yMin = Math.max(0, Math.ceil(lo - 1e-6) - 1);
    const yTop = Math.floor(hi + 1e-6);
    let best = -1;
    const k1 = Math.floor(z + R);
    const i1 = Math.floor(x + R);
    for (let k = Math.floor(z - R); k <= k1; k++) {
      const dz = z < k ? z - k : z > k + 1 ? z - k - 1 : 0;
      for (let i = Math.floor(x - R); i <= i1; i++) {
        const dx = x < i ? x - i : x > i + 1 ? x - i - 1 : 0;
        if (dx * dx + dz * dz >= R2) continue;
        const t = this.vol.columnTop(i, k, yTop, yMin, COLLIDABLE);
        if (t + 1 > best && t >= 0) best = t + 1;
      }
    }
    return best;
  }

  /** Lowest collidable voxel under the footprint that intersects [lo, hi), or -1. */
  private ceilingBottom(x: number, z: number, lo: number, hi: number): number {
    const R = this.radius - 1e-3;
    const R2 = R * R;
    const y0 = Math.floor(lo + 1e-6);
    const y1 = Math.ceil(hi - 1e-6);
    let best = -1;
    const k1 = Math.floor(z + R);
    const i1 = Math.floor(x + R);
    for (let k = Math.floor(z - R); k <= k1; k++) {
      const dz = z < k ? z - k : z > k + 1 ? z - k - 1 : 0;
      for (let i = Math.floor(x - R); i <= i1; i++) {
        const dx = x < i ? x - i : x > i + 1 ? x - i - 1 : 0;
        if (dx * dx + dz * dz >= R2) continue;
        const b = this.vol.columnBottom(i, k, y0, y1, COLLIDABLE);
        if (b >= 0 && (best < 0 || b < best)) best = b;
      }
    }
    return best;
  }

  /** Collidable voxels inside the cylinder (must stay 0); used by the automated checks. */
  overlap(): number {
    const R = this.radius - 0.01;
    const R2 = R * R;
    const y0 = Math.floor(this.y + 1e-6);
    const y1 = Math.ceil(this.y + this.height - 1e-6);
    let count = 0;
    const k1 = Math.floor(this.z + R);
    const i1 = Math.floor(this.x + R);
    for (let k = Math.floor(this.z - R); k <= k1; k++) {
      const dz = this.z < k ? this.z - k : this.z > k + 1 ? this.z - k - 1 : 0;
      for (let i = Math.floor(this.x - R); i <= i1; i++) {
        const dx = this.x < i ? this.x - i : this.x > i + 1 ? this.x - i - 1 : 0;
        if (dx * dx + dz * dz >= R2) continue;
        for (let y = y0; y < y1; y++) if (COLLIDABLE[this.vol.get(i, y, k)] !== 0) count++;
      }
    }
    return count;
  }
}
