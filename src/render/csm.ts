// Cascaded shadow maps laid out in one atlas. Cascades are camera-centred (rotation invariant) and
// snapped to whole shadow texels in light space, so nothing shimmers when the camera turns or moves.
// Far cascades can be refreshed at a lower rate; their sampling matrices are re-based every frame.
import * as THREE from 'three';
import type { Camera } from './camera';

const RADIUS_TABLE: Record<number, number[]> = {
  1: [1],
  2: [0.25, 1],
  3: [0.08, 0.3, 1],
  4: [0.05, 0.15, 0.4, 1],
};

/** Refresh interval (frames) per cascade index. */
const INTERVAL = [1, 1, 2, 4];

export class Cascades {
  readonly count: number;
  readonly size: number;
  readonly cols: number;
  readonly rows: number;
  readonly atlasW: number;
  readonly atlasH: number;
  readonly radius: number[] = [];
  /** World size of one texel. */
  readonly texel: number[] = [];
  /** Camera-relative world -> clip, used to render the cascade. */
  readonly renderMat: THREE.Matrix4[] = [];
  /** Camera-relative world (current frame) -> atlas uv + depth, used for sampling. */
  readonly sampleMat: THREE.Matrix4[] = [];
  readonly axisX: THREE.Vector3[] = [];
  readonly axisY: THREE.Vector3[] = [];
  readonly offX: number[] = [];
  readonly offY: number[] = [];
  readonly bias = new THREE.Vector4();
  /** Highest point a shadow caster can be above a receiver, metres (sets the depth range toward the light). */
  casterHeight = 135;
  readonly radiusVec = new THREE.Vector4(1, 1, 1, 1);
  readonly texelVec = new THREE.Vector4(1, 1, 1, 1);
  private camAt: Float64Array;
  private valid: boolean[] = [];
  private ndc: Float64Array[] = [];
  private axisZ = new THREE.Vector3();

  constructor(count: number, size: number, distance: number) {
    this.count = count;
    this.size = size;
    this.cols = count > 1 ? 2 : 1;
    this.rows = count > 2 ? 2 : 1;
    this.atlasW = size * this.cols;
    this.atlasH = size * this.rows;
    this.camAt = new Float64Array(Math.max(1, count) * 3);
    const table = RADIUS_TABLE[Math.max(1, count)];
    for (let i = 0; i < 4; i++) this.sampleMat.push(new THREE.Matrix4());
    for (let i = 0; i < count; i++) {
      this.radius.push(distance * table[i]);
      this.texel.push((2 * distance * table[i]) / size);
      this.renderMat.push(new THREE.Matrix4());
      this.axisX.push(new THREE.Vector3());
      this.axisY.push(new THREE.Vector3());
      this.offX.push(0);
      this.offY.push(0);
      this.valid.push(false);
      this.ndc.push(new Float64Array(16));
      this.radiusVec.setComponent(i, this.radius[i]);
      this.texelVec.setComponent(i, this.texel[i]);
    }
  }

  /** True when cascade `c` should be re-rendered this frame. */
  due(c: number, frame: number): boolean {
    if (!this.valid[c]) return true;
    const interval = INTERVAL[c];
    return frame % interval === c % interval;
  }

  invalidate(): void {
    for (let i = 0; i < this.count; i++) this.valid[i] = false;
  }

  /**
   * Fit cascade `c` around the camera for the given light direction (unit vector toward the light).
   * `ref` is a fixed axis never parallel to the light (the sun's rotation axis) that keeps the
   * light-space basis free of roll.
   */
  fit(c: number, cam: Camera, light: THREE.Vector3, ref: THREE.Vector3): void {
    const R = this.radius[c];
    const texel = this.texel[c];
    const ax = this.axisX[c].crossVectors(ref, light).normalize();
    const ay = this.axisY[c].crossVectors(light, ax).normalize();
    const az = this.axisZ.copy(light);
    // camera position in light space (doubles), snapped to whole texels
    const cx = cam.x * ax.x + cam.y * ax.y + cam.z * ax.z;
    const cy = cam.x * ay.x + cam.y * ay.y + cam.z * ay.z;
    const offX = Math.round(cx / texel) * texel - cx;
    const offY = Math.round(cy / texel) * texel - cy;
    this.offX[c] = offX;
    this.offY[c] = offY;
    // depth range: U toward the light (all possible casters), D away from it
    const U = R + Math.min(1500, this.casterHeight / Math.max(light.y, 0.06));
    const D = R + 4;
    const range = U + D;
    const m = this.ndc[c];
    // column-major 4x4: rows are (ax/R, -offX/R), (ay/R, -offY/R), (-2 az/range, 2U/range - 1), (0,0,0,1)
    m[0] = ax.x / R;
    m[4] = ax.y / R;
    m[8] = ax.z / R;
    m[12] = -offX / R;
    m[1] = ay.x / R;
    m[5] = ay.y / R;
    m[9] = ay.z / R;
    m[13] = -offY / R;
    m[2] = (-2 * az.x) / range;
    m[6] = (-2 * az.y) / range;
    m[10] = (-2 * az.z) / range;
    m[14] = (2 * U) / range - 1;
    m[3] = 0;
    m[7] = 0;
    m[11] = 0;
    m[15] = 1;
    this.renderMat[c].fromArray(m);
    this.camAt[c * 3] = cam.x;
    this.camAt[c * 3 + 1] = cam.y;
    this.camAt[c * 3 + 2] = cam.z;
    this.valid[c] = true;
    this.bias.setComponent(c, (texel * 1.2 + 0.003) / range);
  }

  /** Viewport of cascade `c` inside the atlas (pixels). */
  viewport(c: number, out: THREE.Vector4): THREE.Vector4 {
    return out.set((c % this.cols) * this.size, Math.floor(c / this.cols) * this.size, this.size, this.size);
  }

  /** Rebuild the sampling matrices for the current camera position. Call every frame. */
  refresh(cam: Camera): void {
    for (let c = 0; c < this.count; c++) {
      const m = this.ndc[c];
      // translate by (camNow - camAtRefresh): only the last column changes
      const dx = cam.x - this.camAt[c * 3];
      const dy = cam.y - this.camAt[c * 3 + 1];
      const dz = cam.z - this.camAt[c * 3 + 2];
      const tx = m[0] * dx + m[4] * dy + m[8] * dz + m[12];
      const ty = m[1] * dx + m[5] * dy + m[9] * dz + m[13];
      const tz = m[2] * dx + m[6] * dy + m[10] * dz + m[14];
      // ndc -> atlas uv / depth
      const sx = 0.5 / this.cols;
      const sy = 0.5 / this.rows;
      const ox = ((c % this.cols) + 0.5) / this.cols;
      const oy = (Math.floor(c / this.cols) + 0.5) / this.rows;
      const e = this.sampleMat[c].elements;
      e[0] = m[0] * sx;
      e[4] = m[4] * sx;
      e[8] = m[8] * sx;
      e[12] = tx * sx + ox;
      e[1] = m[1] * sy;
      e[5] = m[5] * sy;
      e[9] = m[9] * sy;
      e[13] = ty * sy + oy;
      e[2] = m[2] * 0.5;
      e[6] = m[6] * 0.5;
      e[10] = m[10] * 0.5;
      e[14] = tz * 0.5 + 0.5;
      e[3] = 0;
      e[7] = 0;
      e[11] = 0;
      e[15] = 1;
    }
  }
}
