// Geometry shared by the main thread (player movement) and the physics worker (pushing): an
// oriented box seen from above. Its outline on the ground plane is the hexagon spanned by the three
// half-edge vectors of the box; vertically the box is treated as a prism between its lowest and
// highest corner.

/** Ground-plane half-edge vectors a, b, c (x, z each) and the vertical half extent. */
export const BOX = new Float64Array(7);

/** Fills BOX for a box with the rotation (qx, qy, qz, qw) and half extents (hx, hy, hz). */
export function projectBox(qx: number, qy: number, qz: number, qw: number, hx: number, hy: number, hz: number): void {
  // columns of the rotation matrix = the box axes in world space
  BOX[0] = (1 - 2 * (qy * qy + qz * qz)) * hx;
  BOX[1] = 2 * (qx * qz - qy * qw) * hx;
  BOX[2] = 2 * (qx * qy - qz * qw) * hy;
  BOX[3] = 2 * (qy * qz + qx * qw) * hy;
  BOX[4] = 2 * (qx * qz + qy * qw) * hz;
  BOX[5] = (1 - 2 * (qx * qx + qy * qy)) * hz;
  BOX[6] = Math.abs(2 * (qx * qy + qz * qw)) * hx + Math.abs(1 - 2 * (qx * qx + qz * qz)) * hy + Math.abs(2 * (qy * qz - qx * qw)) * hz;
}

/** Result of footprintDistance. */
export const NEAR = {
  /** Distance from the point to the outline: negative inside. */
  d: 0,
  /** Unit direction from the outline to the point (inside: the shortest way out). */
  nx: 0,
  nz: 0,
  /** Closest point of the outline, relative to the box centre. */
  qx: 0,
  qz: 0,
};

/**
 * Distance from the point (px, pz), given relative to the box centre, to the outline spanned by the
 * half-edge vectors in g[o .. o + 5]. The result is left in NEAR.
 */
export function footprintDistance(px: number, pz: number, g: ArrayLike<number>, o: number): void {
  let inside = true;
  let minIn = Infinity;
  let inx = 0;
  let inz = 1;
  let best = Infinity;
  let qx = 0;
  let qz = 0;
  for (let i = 0; i < 3; i++) {
    const gx = g[o + i * 2];
    const gz = g[o + i * 2 + 1];
    const len = Math.hypot(gx, gz);
    if (len < 1e-6) continue; // this box axis is vertical
    // The two outline edges parallel to this vector: normal n, distance h from the centre.
    const nx = -gz / len;
    const nz = gx / len;
    let h = 0;
    let ex = 0;
    let ez = 0;
    let ext = 0;
    for (let j = 0; j < 3; j++) {
      if (j === i) continue;
      const ox = g[o + j * 2];
      const oz = g[o + j * 2 + 1];
      const s = ox * nx + oz * nz;
      if (Math.abs(s) < 1e-6) {
        // parallel to the edge: it only makes the edge longer
        ext += Math.abs(ox * gx + oz * gz) / len;
      } else if (s > 0) {
        h += s;
        ex += ox;
        ez += oz;
      } else {
        h -= s;
        ex -= ox;
        ez -= oz;
      }
    }
    const s = px * nx + pz * nz;
    const side = s >= 0 ? 1 : -1;
    const dist = h - s * side;
    if (dist < 0) inside = false;
    if (dist < minIn) {
      minIn = dist;
      inx = nx * side;
      inz = nz * side;
    }
    // closest point on the edge that lies on the point's side
    const cx = ex * side;
    const cz = ez * side;
    const lim = 1 + ext / len;
    let t = ((px - cx) * gx + (pz - cz) * gz) / (len * len);
    t = t < -lim ? -lim : t > lim ? lim : t;
    const x = cx + t * gx;
    const z = cz + t * gz;
    const d2 = (px - x) * (px - x) + (pz - z) * (pz - z);
    if (d2 < best) {
      best = d2;
      qx = x;
      qz = z;
    }
  }
  if (best === Infinity) {
    // no extent at all (cannot happen for a real box)
    NEAR.d = Math.hypot(px, pz);
    NEAR.nx = 0;
    NEAR.nz = 1;
    NEAR.qx = NEAR.qz = 0;
    return;
  }
  if (inside) {
    NEAR.d = -minIn;
    NEAR.nx = inx;
    NEAR.nz = inz;
    NEAR.qx = px + inx * minIn;
    NEAR.qz = pz + inz * minIn;
    return;
  }
  const d = Math.sqrt(best);
  NEAR.d = d;
  NEAR.qx = qx;
  NEAR.qz = qz;
  if (d > 1e-9) {
    NEAR.nx = (px - qx) / d;
    NEAR.nz = (pz - qz) / d;
  } else {
    NEAR.nx = inx;
    NEAR.nz = inz;
  }
}
