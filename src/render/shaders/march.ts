// Fullscreen passes of the voxel renderer (GLSL ES 3.00, RawShaderMaterial).
//
//   march    one primary ray per pixel through the sparse brick map, plus a traced sun shadow ray
//            and per-face ambient occlusion rays. Writes the G-buffer:
//              RT0 RGBA8    albedo (gamma 2), roughness
//              RT1 RGBA16F  normal (octahedral), screen velocity (uv / frame)
//              RT2 RGBA8    sun visibility, ambient occlusion, material id / 255, unused
//              depth        same projection as rasterized geometry, so dynamic objects can be
//                           depth-tested against the marched world
//            With DIRECT defined it shades inline and writes one HDR target instead (used to
//            measure what the G-buffer costs).
//   light    deferred shading of the G-buffer + sky.
//   tonemap  exposure, ACES, sRGB, dither.

import { DENSE_TRACE_RAY_GLSL, SPARSE_TRACE_GLSL } from '../../vox/traceGlsl';
import { MATH } from './common';

const HEAD = /* glsl */ `
precision highp float;
precision highp int;
precision highp sampler2D;
`;

/** Sky and surface shading shared by the deferred pass and the DIRECT march variant. */
const SHADE = /* glsl */ `
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform vec3 uSkyZenith;
uniform vec3 uSkyHorizon;
uniform vec3 uAmbientSky;
uniform vec3 uAmbientGround;
uniform float uFogDensity;

vec3 skyColor(vec3 rd, float disc) {
  float up = max(rd.y, 0.0);
  vec3 c = mix(uSkyHorizon, uSkyZenith, 1.0 - exp(-3.2 * up));
  c = mix(c, uSkyHorizon * 0.72, 1.0 - smoothstep(-0.35, 0.0, rd.y));
  float mu = max(dot(rd, uSunDir), 0.0);
  float mu2 = mu * mu;
  float mu8 = mu2 * mu2 * mu2 * mu2;
  c += uSunColor * (0.035 * mu8 + 0.22 * pow(mu8, 24.0));
  c += uSunColor * 40.0 * disc * smoothstep(0.99996, 0.999985, mu);
  return c;
}

vec3 shadeSurface(vec3 albedo, float rough, vec3 n, vec3 rd, float vis, float ao, float dist) {
  float NoL = max(dot(n, uSunDir), 0.0);
  vec3 ambient = mix(uAmbientGround, uAmbientSky, n.y * 0.5 + 0.5) * ao;
  vec3 c = albedo * (uSunColor * (NoL * vis) + ambient);
  // sun highlight (GGX, f0 = 0.04)
  vec3 hv = normalize(uSunDir - rd);
  float NoH = max(dot(n, hv), 0.0);
  float NoV = max(-dot(n, rd), 1e-3);
  float a = rough * rough;
  float a2 = a * a;
  float dd = NoH * NoH * (a2 - 1.0) + 1.0;
  float D = a2 / (PI * dd * dd + 1e-7);
  float k = a * 0.5;
  float V = 0.25 / ((NoL * (1.0 - k) + k) * (NoV * (1.0 - k) + k) + 1e-5);
  float F = 0.04 + 0.96 * pow(1.0 - max(dot(hv, -rd), 0.0), 5.0);
  c += uSunColor * (PI * D * V * F * NoL * vis);
  float fog = 1.0 - exp(-dist * uFogDensity);
  return mix(c, skyColor(vec3(rd.x, abs(rd.y) * 0.3, rd.z), 0.0), fog);
}
`;

const CAMERA = /* glsl */ `
uniform vec4 uProj;        // tan(fovX/2), tan(fovY/2), jitter (ndc)
uniform mat3 uCamToWorld;
uniform vec2 uNearFar;     // metres
`;

export function marchFS(dense: boolean): string {
  return /* glsl */ `
${HEAD}
${dense ? DENSE_TRACE_RAY_GLSL : SPARSE_TRACE_GLSL}
${MATH}
${CAMERA}
in vec2 vUv;
uniform vec3 uCamPos;          // voxels
uniform float uVoxelSize;      // metres
uniform mat4 uViewProj;        // rotation + projection, unjittered
uniform mat4 uPrevViewProj;
uniform vec3 uCamDelta;        // camera movement since the previous frame, voxels
uniform sampler2D uPalette;
uniform int uMaxSteps;
uniform float uLodDist;        // voxels; LOD 1 starts here
uniform float uLodDither;
uniform int uShadowSteps;      // 0 = no shadow ray
uniform float uShadowLodDist;
uniform int uAoRays;
uniform int uAoSteps;
uniform float uAoDist;         // voxels
uniform int uDebug;            // 1 = step count, 2 = LOD, 3 = hit distance
uniform int uEyeSkips;
uniform float uFrame;

#ifdef DIRECT
${SHADE}
layout(location = 0) out vec4 oColor;
#else
uniform vec3 uSunDir;
layout(location = 0) out vec4 oAlbedo;
layout(location = 1) out vec4 oNormal;
layout(location = 2) out vec4 oMisc;
#endif

uint hashU(uvec3 p) {
  uint h = p.x * 0x9E3779B1u + p.y * 0x85EBCA77u + p.z * 0xC2B2AE3Du;
  h ^= h >> 15;
  h *= 0x2C1B3C6Du;
  h ^= h >> 12;
  h *= 0x297A2D39u;
  h ^= h >> 15;
  return h;
}

float u01(uint h) {
  return float(h >> 8) * (1.0 / 16777216.0);
}

void main() {
  vec2 ndc = vUv * 2.0 - 1.0 - uProj.zw;
  vec3 rdv = vec3(ndc * uProj.xy, -1.0);
  vec3 rd = normalize(uCamToWorld * rdv);
  float lodDist = uLodDist * (1.0 + uLodDither * (ign(gl_FragCoord.xy + uFrame * 5.588238) - 0.5));

  // When the eye is inside foliage (which does not stop the player) the ray starts in a solid voxel
  // and reports a hit without a normal: look through those voxels, like a near plane would.
  Hit h;
  bool hit = false;
  int steps = 0;
  vec3 ro = uCamPos;
  float tBase = 0.0;
  vec3 rs = mix(rd, vec3(1e-6), lessThan(abs(rd), vec3(1e-6)));
  for (int k = 0; k < uEyeSkips; k++) {
    hit = traceRay(ro, rd, 1e9, uMaxSteps, 0, lodDist, h);
    steps += h.steps;
    if (!hit || dot(h.n, h.n) > 0.5) break;
    vec3 tb = ((vec3(h.cell) + step(vec3(0.0), rd)) * float(1 << h.lod) - ro) / rs;
    float te = max(min(tb.x, min(tb.y, tb.z)), 0.0) + 0.02;
    ro += rd * te;
    tBase += te;
  }
  h.t += tBase;

  vec3 albedo = vec3(0.0);
  float rough = 1.0;
  float vis = 0.0;
  float ao = 1.0;
  vec2 vel = vec2(0.0);
  float depth = 1.0;
  float dist = 0.0;
  if (hit) {
    float s = float(1 << h.lod);
    vec3 rel = rd * h.t;
    vec3 p = uCamPos + rel;
#ifdef CLIPMAP
    uvec3 cell0 = uvec3((h.cell << h.lod) + uOrigin);
#else
    uvec3 cell0 = uvec3(h.cell << h.lod);
#endif
    uint hc = hashU(cell0);

    vec4 pal = texelFetch(uPalette, ivec2(int(h.m), 0), 0);
    albedo = pal.rgb * (0.9 + 0.2 * u01(hc));
    rough = pal.a;

    float NoL = dot(h.n, uSunDir);
    if (NoL > 0.0) {
      vis = 1.0;
      if (uShadowSteps > 0) {
        Hit sh;
        if (traceRay(p + h.n * (0.02 * s), uSunDir, 1e9, uShadowSteps, h.lod, uShadowLodDist * s, sh)) vis = 0.0;
        steps += sh.steps;
      }
    }

    if (uAoRays > 0) {
      // Rays leave from the centre of the voxel face with directions hashed from the voxel, so every
      // pixel of a face gets the same value: flat-shaded faces, no per-pixel noise, stable in time.
      vec3 fo = (vec3(h.cell) + 0.5 + h.n * 0.52) * s;
      vec3 t1 = h.n.yzx;
      vec3 t2 = h.n.zxy;
      uint hf = hc ^ (uint(dot(h.n, vec3(1.0, 2.0, 3.0)) + 4.0) * 0x9E3779B1u);
      float rot = u01(hf);
      float off = u01(hf * 0x85EBCA77u + 0x1234567u);
      float occ = 0.0;
      float inv = 1.0 / float(uAoRays);
      for (int k = 0; k < uAoRays; k++) {
        float u = (float(k) + off) * inv;
        float phi = 6.2831853 * (rot + float(k) * 0.61803399);
        float r = sqrt(u);
        vec3 dir = t1 * (r * cos(phi)) + t2 * (r * sin(phi)) + h.n * sqrt(1.0 - u);
        Hit ah;
        float reach = uAoDist * s;
        if (traceRay(fo, dir, reach, uAoSteps, h.lod, reach * 0.5, ah)) occ += saturate(1.6 - 1.6 * ah.t / reach);
        steps += ah.steps;
      }
      ao = 1.0 - occ * inv;
    }

    vec4 cc = uViewProj * vec4(rel, 1.0);
    vec4 pc = uPrevViewProj * vec4(rel + uCamDelta, 1.0);
    vel = (cc.xy / cc.w - pc.xy / pc.w) * 0.5;
    float dv = h.t * uVoxelSize / length(rdv);
    dist = h.t * uVoxelSize;
    float ndcZ = (uNearFar.y + uNearFar.x) / (uNearFar.y - uNearFar.x) - 2.0 * uNearFar.y * uNearFar.x / ((uNearFar.y - uNearFar.x) * dv);
    depth = clamp(ndcZ * 0.5 + 0.5, 0.0, 0.9999999);

    if (uDebug == 2) albedo = mix(albedo, vec3(1.0, 0.0, 0.0) * float(h.lod & 1) + vec3(0.0, 1.0, 0.0) * float((h.lod >> 1) & 1) + vec3(0.0, 0.0, 1.0) * float(h.lod == 0), 0.5);
  }
  if (uDebug == 1) {
    float f = float(steps) / float(uMaxSteps);
    albedo = vec3(saturate(f * 3.0), saturate(f * 3.0 - 1.0), saturate(f * 3.0 - 2.0));
  }
  // 3 = hit distance: 1 / 255 per 0.25 m, sky = 255
  if (uDebug == 3) albedo = vec3(hit ? min(dist * (4.0 / 255.0), 254.0 / 255.0) : 1.0);

#ifdef DIRECT
  vec3 col = hit ? shadeSurface(albedo, rough, h.n, rd, vis, ao, dist) : skyColor(rd, 1.0);
  if (uDebug == 1 || uDebug == 3) col = albedo;
  oColor = vec4(col, 1.0);
#else
  if (uDebug == 1 || uDebug == 3) {
    oAlbedo = vec4(albedo, 1.0);
    oNormal = vec4(0.0);
    oMisc = vec4(0.0, 0.0, 0.0, 1.0);
  } else {
    oAlbedo = vec4(sqrt(albedo), rough);
    oNormal = vec4(hit ? octEncode(h.n) : vec2(0.0), vel);
    oMisc = vec4(vis, ao, hit ? float(h.m) / 255.0 : 0.0, 0.0);
  }
  gl_FragDepth = depth;
#endif
}
`;
}

export const LIGHT_FS = /* glsl */ `
${HEAD}
${MATH}
${CAMERA}
${SHADE}
in vec2 vUv;
uniform sampler2D uGAlbedo;
uniform sampler2D uGNormal;
uniform sampler2D uGMisc;
uniform sampler2D uGDepth;
uniform vec4 uBrush;        // brush sphere: centre relative to the camera (metres), radius (<= 0: off)
uniform vec3 uBrushColor;
uniform int uView;          // 1 = show the velocity buffer (automation)
uniform int uCsmOn;         // 1 = rigid bodies cast shadows (cascaded shadow map of the bodies only)
uniform highp sampler2DShadow uCsm;
uniform mat4 uCsmMat[4];    // camera-relative world -> atlas uv, depth
uniform vec4 uCsmTexel;     // world size of one shadow texel per cascade, metres
uniform vec4 uCsmBias;
uniform float uCsmInv;      // 1 / atlas size in texels
layout(location = 0) out vec4 oColor;

// Sun visibility past the rigid bodies: the first cascade that contains the point, 4 x 4 taps of
// hardware 2 x 2 PCF. The tap spacing gives every cascade a penumbra of at least about 6 mm.
float bodyShadow(vec3 rel, vec3 n) {
  for (int c = 0; c < 4; c++) {
    float texel = uCsmTexel[c];
    vec3 q = (uCsmMat[c] * vec4(rel + n * (texel * 1.5 + 0.003), 1.0)).xyz;
    vec2 t = q.xy * 2.0 - vec2(float(c & 1), float(c >> 1));
    if (min(t.x, t.y) < 0.02 || max(t.x, t.y) > 0.98 || q.z > 1.0) continue;
    float s = clamp(0.004 / texel, 1.0, 2.5) * uCsmInv;
    float ref = q.z - uCsmBias[c];
    float sum = 0.0;
    for (int j = 0; j < 4; j++) {
      for (int i = 0; i < 4; i++) {
        sum += texture(uCsm, vec3(q.xy + (vec2(float(i), float(j)) - 1.5) * s, ref));
      }
    }
    return sum * (1.0 / 16.0);
  }
  return 1.0;
}

void main() {
  ivec2 px = ivec2(gl_FragCoord.xy);
  vec4 misc = texelFetch(uGMisc, px, 0);
  vec4 alb = texelFetch(uGAlbedo, px, 0);
  if (uView == 1) {
    // screen velocity in uv per frame, 1 / 32 uv = full scale; blue marks surfaces (not sky)
    oColor = vec4(0.5 + texelFetch(uGNormal, px, 0).zw * 32.0, misc.z > 0.0 ? 1.0 : 0.0, 1.0);
    return;
  }
  if (misc.a > 0.5) {
    oColor = vec4(alb.rgb, 1.0);
    return;
  }
  vec2 ndc = vUv * 2.0 - 1.0 - uProj.zw;
  vec3 rdv = vec3(ndc * uProj.xy, -1.0);
  vec3 rd = normalize(uCamToWorld * rdv);
  if (misc.z == 0.0) {
    oColor = vec4(skyColor(rd, 1.0), 1.0);
    return;
  }
  float ndcZ = texelFetch(uGDepth, px, 0).r * 2.0 - 1.0;
  float dv = 2.0 * uNearFar.x * uNearFar.y / (uNearFar.y + uNearFar.x - ndcZ * (uNearFar.y - uNearFar.x));
  vec3 n = octDecode(texelFetch(uGNormal, px, 0).xy);
  float dist = dv * length(rdv);
  float vis = misc.x;
  if (uCsmOn == 1 && vis > 0.0) vis *= bodyShadow(rd * dist, n);
  vec3 col = shadeSurface(alb.rgb * alb.rgb, alb.a, n, rd, vis, misc.y, dist);
  if (uBrush.w > 0.0) {
    // where the brush sphere cuts the scene: a bright ring, and a faint tint inside
    float d = length(rd * dist - uBrush.xyz) - uBrush.w;
    float w = max(0.004, dist * 0.002);
    float ring = 1.0 - smoothstep(w, 2.0 * w, abs(d));
    col = mix(col, uBrushColor, max(ring * 0.85, d < 0.0 ? 0.12 : 0.0));
  }
  oColor = vec4(col, 1.0);
}
`;

export const TONEMAP_FS = /* glsl */ `
${HEAD}
${MATH}
in vec2 vUv;
uniform sampler2D uHdr;
uniform float uExposure;
uniform float uRaw;
layout(location = 0) out vec4 oColor;

vec3 rrtOdt(vec3 v) {
  vec3 a = v * (v + 0.0245786) - 0.000090537;
  vec3 b = v * (0.983729 * v + 0.4329510) + 0.238081;
  return a / b;
}

vec3 aces(vec3 c) {
  const mat3 inM = mat3(0.59719, 0.07600, 0.02840, 0.35458, 0.90834, 0.13383, 0.04823, 0.01566, 0.83777);
  const mat3 outM = mat3(1.60475, -0.10208, -0.00327, -0.53108, 1.10813, -0.07276, -0.07367, -0.00605, 1.07602);
  return clamp(outM * rrtOdt(inM * c), 0.0, 1.0);
}

void main() {
  vec3 c = texelFetch(uHdr, ivec2(gl_FragCoord.xy), 0).rgb;
  if (uRaw < 0.5) {
    c = aces(c * uExposure);
    c = mix(12.92 * c, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(vec3(0.0031308), c));
    c += (ign(gl_FragCoord.xy) - 0.5) / 255.0;
  }
  oColor = vec4(c, 1.0);
}
`;
