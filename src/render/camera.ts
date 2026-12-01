// Camera with a double-precision world position. Everything is rendered camera-relative: matrices
// only contain the rotation and the projection, so precision does not depend on where the camera is.
import * as THREE from 'three';

export class Camera {
  // world position (doubles)
  x = 0;
  y = 0;
  z = 0;
  /** Radians. yaw = 0 looks toward -Z, positive yaw turns left (toward -X). */
  yaw = 0;
  pitch = 0;
  /** Vertical field of view in degrees. */
  fov = 75;
  aspect = 16 / 9;
  near = 0.12;
  far = 3000;

  prevX = 0;
  prevY = 0;
  prevZ = 0;

  readonly forward = new THREE.Vector3(0, 0, -1);
  readonly right = new THREE.Vector3(1, 0, 0);
  readonly up = new THREE.Vector3(0, 1, 0);
  readonly camToWorld = new THREE.Matrix3();
  readonly worldToCam = new THREE.Matrix3();
  /** Unjittered projection * view rotation. */
  readonly viewProj = new THREE.Matrix4();
  /** Jittered projection * view rotation. */
  readonly viewProjJ = new THREE.Matrix4();
  /** viewProj of the previous frame. */
  readonly prevViewProj = new THREE.Matrix4();
  /** tan(fovX/2), tan(fovY/2), jitter x, jitter y (NDC). */
  readonly projInfo = new THREE.Vector4();
  readonly camDelta = new THREE.Vector3();
  readonly camVoxel = new Int32Array(3);
  readonly camFrac = new THREE.Vector3();
  /** Six inward-facing frustum planes (nx, ny, nz, d), camera-relative. */
  readonly planes = new Float64Array(24);

  private proj = new THREE.Matrix4();
  private view = new THREE.Matrix4();
  private first = true;

  /** Recompute all derived data. (jx, jy) is the sub-pixel jitter in NDC units. */
  update(jx: number, jy: number): void {
    const cp = Math.cos(this.pitch);
    const sp = Math.sin(this.pitch);
    const cy = Math.cos(this.yaw);
    const sy = Math.sin(this.yaw);
    const f = this.forward.set(-sy * cp, sp, -cy * cp);
    const r = this.right.set(cy, 0, -sy);
    const u = this.up.crossVectors(r, f);

    this.camToWorld.set(r.x, u.x, -f.x, r.y, u.y, -f.y, r.z, u.z, -f.z);
    this.worldToCam.set(r.x, r.y, r.z, u.x, u.y, u.z, -f.x, -f.y, -f.z);
    this.view.set(r.x, r.y, r.z, 0, u.x, u.y, u.z, 0, -f.x, -f.y, -f.z, 0, 0, 0, 0, 1);

    const tanY = Math.tan((this.fov * Math.PI) / 360);
    const tanX = tanY * this.aspect;
    const n = this.near;
    const fa = this.far;
    this.proj.set(1 / tanX, 0, 0, 0, 0, 1 / tanY, 0, 0, 0, 0, (fa + n) / (n - fa), (2 * fa * n) / (n - fa), 0, 0, -1, 0);
    this.viewProj.multiplyMatrices(this.proj, this.view);
    // jitter: ndc += j  <=>  clip.xy += j * clip.w, and clip.w = -z_view
    this.proj.elements[8] = -jx;
    this.proj.elements[9] = -jy;
    this.viewProjJ.multiplyMatrices(this.proj, this.view);
    this.projInfo.set(tanX, tanY, jx, jy);

    if (this.first) {
      this.first = false;
      this.prevX = this.x;
      this.prevY = this.y;
      this.prevZ = this.z;
      this.prevViewProj.copy(this.viewProj);
    }
    this.camDelta.set(this.x - this.prevX, this.y - this.prevY, this.z - this.prevZ);
    const fx = Math.floor(this.x);
    const fy = Math.floor(this.y);
    const fz = Math.floor(this.z);
    this.camVoxel[0] = fx;
    this.camVoxel[1] = fy;
    this.camVoxel[2] = fz;
    this.camFrac.set(this.x - fx, this.y - fy, this.z - fz);

    // Gribb-Hartmann plane extraction from the unjittered matrix (rows of a column-major matrix).
    const m = this.viewProj.elements;
    const p = this.planes;
    for (let i = 0; i < 3; i++) {
      const a = i * 8;
      for (let k = 0; k < 4; k++) {
        const row3 = m[k * 4 + 3];
        const rowi = m[k * 4 + i];
        p[a + k] = row3 + rowi;
        p[a + 4 + k] = row3 - rowi;
      }
    }
  }

  /** Remember this frame's camera for the next frame's reprojection. Call after rendering. */
  endFrame(): void {
    this.prevX = this.x;
    this.prevY = this.y;
    this.prevZ = this.z;
    this.prevViewProj.copy(this.viewProj);
  }

  /** Forget the history (after a teleport) so the next frame does not reproject garbage. */
  resetHistory(): void {
    this.first = true;
  }
}
