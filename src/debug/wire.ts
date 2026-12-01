// Builds the debug line list: 6 floats per vertex (position in world metres, colour), two vertices
// per line.

export class WireBuilder {
  /** Vertices written so far. */
  count = 0;
  private out: Float32Array;
  private max: number;

  constructor(out: Float32Array) {
    this.out = out;
    this.max = Math.floor(out.length / 6);
  }

  reset(): void {
    this.count = 0;
  }

  /** Lines that still fit. */
  get room(): number {
    return (this.max - this.count) >> 1;
  }

  line(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, r: number, g: number, b: number): void {
    if (this.count + 2 > this.max) return;
    const o = this.out;
    let i = this.count * 6;
    o[i++] = x0;
    o[i++] = y0;
    o[i++] = z0;
    o[i++] = r;
    o[i++] = g;
    o[i++] = b;
    o[i++] = x1;
    o[i++] = y1;
    o[i++] = z1;
    o[i++] = r;
    o[i++] = g;
    o[i] = b;
    this.count += 2;
  }

  /** Axis-aligned box. */
  aabb(x0: number, y0: number, z0: number, x1: number, y1: number, z1: number, r: number, g: number, b: number): void {
    for (let i = 0; i < 4; i++) {
      const ya = i & 1 ? y1 : y0;
      const za = i & 2 ? z1 : z0;
      this.line(x0, ya, za, x1, ya, za, r, g, b);
      const xa = i & 1 ? x1 : x0;
      this.line(xa, y0, za, xa, y1, za, r, g, b);
      const yb = i & 2 ? y1 : y0;
      this.line(xa, yb, z0, xa, yb, z1, r, g, b);
    }
  }

  /** Oriented box: centre, rotation quaternion, half extents. */
  box(cx: number, cy: number, cz: number, qx: number, qy: number, qz: number, qw: number, hx: number, hy: number, hz: number, r: number, g: number, b: number): void {
    // box axes scaled by the half extents (columns of the rotation matrix)
    const ax = (1 - 2 * (qy * qy + qz * qz)) * hx;
    const ay = 2 * (qx * qy + qz * qw) * hx;
    const az = 2 * (qx * qz - qy * qw) * hx;
    const bx = 2 * (qx * qy - qz * qw) * hy;
    const by = (1 - 2 * (qx * qx + qz * qz)) * hy;
    const bz = 2 * (qy * qz + qx * qw) * hy;
    const dx = 2 * (qx * qz + qy * qw) * hz;
    const dy = 2 * (qy * qz - qx * qw) * hz;
    const dz = (1 - 2 * (qx * qx + qy * qy)) * hz;
    for (let i = 0; i < 4; i++) {
      const s = i & 1 ? 1 : -1;
      const t = i & 2 ? 1 : -1;
      // four edges along each axis
      let px = cx + s * bx + t * dx;
      let py = cy + s * by + t * dy;
      let pz = cz + s * bz + t * dz;
      this.line(px - ax, py - ay, pz - az, px + ax, py + ay, pz + az, r, g, b);
      px = cx + s * ax + t * dx;
      py = cy + s * ay + t * dy;
      pz = cz + s * az + t * dz;
      this.line(px - bx, py - by, pz - bz, px + bx, py + by, pz + bz, r, g, b);
      px = cx + s * ax + t * bx;
      py = cy + s * ay + t * by;
      pz = cz + s * az + t * bz;
      this.line(px - dx, py - dy, pz - dz, px + dx, py + dy, pz + dz, r, g, b);
    }
  }

  /** Vertical cylinder from y0 to y1. */
  cylinder(x: number, y0: number, y1: number, z: number, radius: number, r: number, g: number, b: number): void {
    const n = 24;
    let px = x + radius;
    let pz = z;
    for (let i = 1; i <= n; i++) {
      const a = (i / n) * Math.PI * 2;
      const qx = x + Math.cos(a) * radius;
      const qz = z + Math.sin(a) * radius;
      this.line(px, y0, pz, qx, y0, qz, r, g, b);
      this.line(px, y1, pz, qx, y1, qz, r, g, b);
      if (i % 3 === 0) this.line(qx, y0, qz, qx, y1, qz, r, g, b);
      px = qx;
      pz = qz;
    }
  }
}
