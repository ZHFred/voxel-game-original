// Rigid bodies: instanced boxes rasterized into the same G-buffer as the ray-marched world, depth
// tested against the depth the march pass wrote. Every box is shaded as a block of 2.5 cm voxels in
// its own (rotating) grid, with palette colours and the same per-voxel tint as the world.
// The sun shadow the voxel world casts on a body is traced through the brick map, like for the
// world itself. The shadows bodies cast (on the world and on each other) come from a cascaded
// shadow map that only holds the bodies; the lighting pass samples it.
//
// Instance layout (INSTANCE_FLOATS = 19): position 3, rotation 4, previous position 3, previous
// rotation 4, half extents 3, look (kind * 256 + material), seed (body slot).

import { DENSE_TRACE_RAY_GLSL, SPARSE_TRACE_GLSL } from '../../vox/traceGlsl';
import { MATH } from './common';

/** Body kinds (high byte of `look`). */
export const KIND_PLAIN = 0;
export const KIND_CRATE = 1;

export const BODY_VS = /* glsl */ `
precision highp float;
in vec3 position;
in vec3 normal;
in vec3 iPos;
in vec4 iQuat;
in vec3 iPrevPos;
in vec4 iPrevQuat;
in vec3 iHalf;
in vec2 iLook;
uniform mat4 uViewProjJ;     // jittered, for rasterization
uniform mat4 uViewProj;      // unjittered, for motion vectors
uniform mat4 uPrevViewProj;
uniform vec3 uEye;           // camera position, metres
uniform vec3 uEyeDelta;      // camera movement since the previous frame, metres
uniform float uVoxelSize;
out vec3 vLocal;             // position in the body's voxel grid, origin at its centre
out vec3 vRel;               // camera-relative world position, metres
out vec4 vClip;
out vec4 vPrevClip;
flat out vec3 vNormal;
flat out vec3 vLocalN;
flat out vec3 vSize;
flat out vec2 vLook;

vec3 qrot(vec4 q, vec3 v) {
  return v + 2.0 * cross(q.xyz, cross(q.xyz, v) + q.w * v);
}

void main() {
  vec3 lp = position * iHalf;
  vec3 rel = (iPos - uEye) + qrot(iQuat, lp);
  vec3 prevRel = (iPrevPos - uEye) + qrot(iPrevQuat, lp) + uEyeDelta;
  vLocal = lp / uVoxelSize;
  vSize = 2.0 * iHalf / uVoxelSize;
  vNormal = qrot(iQuat, normal);
  vLocalN = normal;
  vRel = rel;
  vLook = iLook;
  vClip = uViewProj * vec4(rel, 1.0);
  vPrevClip = uPrevViewProj * vec4(prevRel, 1.0);
  gl_Position = uViewProjJ * vec4(rel, 1.0);
}
`;

/** Depth-only pass of the same instanced boxes into one cascade of the shadow atlas. */
export const BODY_SHADOW_VS = /* glsl */ `
precision highp float;
in vec3 position;
in vec3 iPos;
in vec4 iQuat;
in vec3 iHalf;
uniform mat4 uShadowMat;     // camera-relative world -> clip of the cascade
uniform vec3 uEye;

vec3 qrot(vec4 q, vec3 v) {
  return v + 2.0 * cross(q.xyz, cross(q.xyz, v) + q.w * v);
}

void main() {
  gl_Position = uShadowMat * vec4((iPos - uEye) + qrot(iQuat, position * iHalf), 1.0);
}
`;

export const BODY_SHADOW_FS = /* glsl */ `
precision highp float;
layout(location = 0) out vec4 oColor;

void main() {
  oColor = vec4(0.0);
}
`;

export function bodyFS(dense: boolean): string {
  return /* glsl */ `
precision highp float;
precision highp int;
precision highp sampler2D;
${dense ? DENSE_TRACE_RAY_GLSL : SPARSE_TRACE_GLSL}
${MATH}
in vec3 vLocal;
in vec3 vRel;
in vec4 vClip;
in vec4 vPrevClip;
flat in vec3 vNormal;
flat in vec3 vLocalN;
flat in vec3 vSize;
flat in vec2 vLook;
uniform sampler2D uPalette;
uniform vec3 uSunDir;
uniform vec3 uCamPos;          // voxels
uniform float uVoxelSize;
uniform int uShadowSteps;
uniform float uShadowLodDist;
layout(location = 0) out vec4 oAlbedo;
layout(location = 1) out vec4 oNormal;
layout(location = 2) out vec4 oMisc;

uint hashU(uvec3 p) {
  uint h = p.x * 0x9E3779B1u + p.y * 0x85EBCA77u + p.z * 0xC2B2AE3Du;
  h ^= h >> 15;
  h *= 0x2C1B3C6Du;
  h ^= h >> 12;
  h *= 0x297A2D39u;
  h ^= h >> 15;
  return h;
}

void main() {
  vec3 n = normalize(vNormal);
  // voxel of the body under this fragment (half a voxel below the surface)
  vec3 cf = clamp(floor(vLocal + vSize * 0.5 - vLocalN * 0.5), vec3(0.0), max(vSize - 1.0, vec3(0.0)));
  ivec3 cell = ivec3(cf);
  ivec3 size = ivec3(vSize + 0.5);
  int look = int(vLook.x + 0.5);
  int kind = look >> 8;
  int mat = look & 255;
  uint seed = uint(vLook.y + 0.5);
  if (kind == 1) {
    // crate: dark frame along the edges, a diagonal brace, planks in two shades
    ivec3 dd = min(cell, size - 1 - cell);
    ivec2 e = dd.xy;
    ivec2 c2 = cell.xy;
    if (abs(vLocalN.x) > 0.5) {
      e = dd.yz;
      c2 = cell.yz;
    } else if (abs(vLocalN.y) > 0.5) {
      e = dd.xz;
      c2 = cell.xz;
    }
    bool frame = min(e.x, e.y) < 1;
    bool brace = abs(c2.x - c2.y) < 1;
    int plank = ((c2.x >> 1) + int(seed & 1u)) & 1;
    mat = frame || brace ? 37 : (plank == 0 ? 35 : 36);
  }
  uint hc = hashU(uvec3(cell) + seed * 977u);
  vec4 pal = texelFetch(uPalette, ivec2(mat, 0), 0);
  vec3 albedo = pal.rgb * (0.9 + 0.2 * float(hc >> 8) * (1.0 / 16777216.0));

  float vis = 0.0;
  if (dot(n, uSunDir) > 0.0) {
    vis = 1.0;
    if (uShadowSteps > 0) {
      Hit sh;
      vec3 pv = uCamPos + vRel / uVoxelSize + n * 0.6;
      if (traceRay(pv, uSunDir, 1e9, uShadowSteps, 0, uShadowLodDist, sh)) vis = 0.0;
    }
  }

  vec2 vel = (vClip.xy / vClip.w - vPrevClip.xy / vPrevClip.w) * 0.5;
  oAlbedo = vec4(sqrt(albedo), pal.a);
  oNormal = vec4(octEncode(n), vel);
  oMisc = vec4(vis, 1.0, float(mat) / 255.0, 0.0);
}
`;
}
