// Rigid bodies as obstacles for the player. Each frame the bodies near the player are turned into
// vertical prisms (ground outline of the box, lowest to highest corner) in the player's voxel units;
// the player's movement code asks them the same three questions it asks the voxel world: what pushes
// the circle sideways, what is under the feet, what is above the head.

import type { Physics } from '../physics/client';
import { BOX, footprintDistance, NEAR, projectBox } from '../physics/footprint';
import { BODY_STRIDE } from '../physics/protocol';

/** Floats per obstacle: centre x, z, bottom, top, three ground-plane half-edge vectors, slot. */
const STRIDE = 11;

export class BodyObstacles {
  count = 0;
  /** Result of the last query: body slot and (for push) the direction out of the body. */
  slot = -1;
  nx = 0;
  nz = 0;

  private physics: Physics;
  private k: number;
  private data = new Float64Array(64 * STRIDE);

  constructor(physics: Physics, voxelsPerMetre: number) {
    this.physics = physics;
    this.k = voxelsPerMetre;
  }

  /**
   * Collects the bodies that can matter for a player at (x, y, z) (feet centre, voxels) moving at most
   * `reach` voxels sideways and from `down` below the feet to `up` above them.
   */
  gather(x: number, y: number, z: number, reach: number, down: number, up: number): void {
    this.count = 0;
    const ph = this.physics;
    if (!ph.isReady || ph.count === 0) return;
    const k = this.k;
    const snap = ph.latest();
    const half = ph.half;
    for (let s = 0; s < ph.high; s++) {
      if (!ph.live(s)) continue;
      const o = s * BODY_STRIDE;
      const hx = half[s * 3];
      const hy = half[s * 3 + 1];
      const hz = half[s * 3 + 2];
      const bound = Math.hypot(hx, hy, hz) * k;
      const cx = snap[o] * k;
      const cz = snap[o + 2] * k;
      const r = reach + bound;
      if ((cx - x) * (cx - x) + (cz - z) * (cz - z) > r * r) continue;
      const cy = snap[o + 1] * k;
      if (cy + bound < y - down || cy - bound > y + up) continue;
      projectBox(snap[o + 3], snap[o + 4], snap[o + 5], snap[o + 6], hx * k, hy * k, hz * k);
      if (this.count * STRIDE === this.data.length) {
        const grown = new Float64Array(this.data.length * 2);
        grown.set(this.data);
        this.data = grown;
      }
      const d = this.count++ * STRIDE;
      const out = this.data;
      out[d] = cx;
      out[d + 1] = cz;
      out[d + 2] = cy - BOX[6];
      out[d + 3] = cy + BOX[6];
      for (let i = 0; i < 6; i++) out[d + 4 + i] = BOX[i];
      out[d + 10] = s;
    }
  }

  /**
   * Deepest overlap of the circle (x, z, R) with a body that reaches into the height range (lo, hi).
   * Returns the depth (0: none); the way out is left in nx / nz.
   */
  push(x: number, z: number, R: number, lo: number, hi: number): number {
    const d = this.data;
    let best = 0;
    for (let i = 0; i < this.count; i++) {
      const o = i * STRIDE;
      if (d[o + 3] <= lo || d[o + 2] >= hi) continue;
      footprintDistance(x - d[o], z - d[o + 1], d, o + 4);
      const pen = R - NEAR.d;
      if (pen > best) {
        best = pen;
        this.nx = NEAR.nx;
        this.nz = NEAR.nz;
        this.slot = d[o + 10];
      }
    }
    return best;
  }

  /** Highest body top with lo <= top <= hi under the circle, or -1. The body is left in `slot`. */
  supportTop(x: number, z: number, R: number, lo: number, hi: number): number {
    const d = this.data;
    let best = -1;
    for (let i = 0; i < this.count; i++) {
      const o = i * STRIDE;
      const top = d[o + 3];
      if (top < lo || top > hi || top <= best) continue;
      footprintDistance(x - d[o], z - d[o + 1], d, o + 4);
      if (NEAR.d >= R) continue;
      best = top;
      this.slot = d[o + 10];
    }
    return best;
  }

  /** Lowest body underside in [lo, hi) above the circle, or -1. */
  ceilingBottom(x: number, z: number, R: number, lo: number, hi: number): number {
    const d = this.data;
    let best = -1;
    for (let i = 0; i < this.count; i++) {
      const o = i * STRIDE;
      const bottom = d[o + 2];
      if (bottom < lo || bottom >= hi || (best >= 0 && bottom >= best)) continue;
      footprintDistance(x - d[o], z - d[o + 1], d, o + 4);
      if (NEAR.d >= R) continue;
      best = bottom;
    }
    return best;
  }
}
