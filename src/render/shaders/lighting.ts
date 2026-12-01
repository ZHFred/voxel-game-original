import { BRDF, CAMERA_UNIFORMS, MATH, PRECISION } from './common';
import { SKY_FUNCS } from './sky';

// Cascaded shadow lookup shared by the lighting, water and fog shaders.
// Requires: uniform sampler2DShadow uShadowMap and the uniforms below, plus defines
// SHADOW_CASCADES (0..4) and PCF_TAPS (0, 1, 2).
export const SHADOW_FUNCS = /* glsl */ `
uniform sampler2DShadow uShadowMap;
uniform mat4 uShadowMat[4];   // camera-relative world -> atlas uv + depth
uniform vec4 uCascadeRadius;  // world radius of each cascade (camera centred)
uniform vec4 uCascadeTexel;   // world size of one shadow texel per cascade
uniform vec4 uCascadeBias;    // constant depth bias per cascade (normalized depth)
uniform vec4 uShadowParams;   // xy = 1 / atlas size, z = penumbra width (m)

#if SHADOW_CASCADES > 0
float shadowPcf(vec3 sc, vec2 texelUv) {
  float s = 0.0;
#if PCF_TAPS == 0
  for (int y = 0; y < 2; y++) {
    for (int x = 0; x < 2; x++) {
      s += texture(uShadowMap, vec3(sc.xy + (vec2(float(x), float(y)) - 0.5) * texelUv, sc.z));
    }
  }
  return s * 0.25;
#elif PCF_TAPS == 1
  for (int y = 0; y < 3; y++) {
    for (int x = 0; x < 3; x++) {
      s += texture(uShadowMap, vec3(sc.xy + (vec2(float(x), float(y)) - 1.0) * texelUv, sc.z));
    }
  }
  return s * (1.0 / 9.0);
#else
  for (int y = 0; y < 4; y++) {
    for (int x = 0; x < 4; x++) {
      s += texture(uShadowMap, vec3(sc.xy + (vec2(float(x), float(y)) - 1.5) * texelUv, sc.z));
    }
  }
  return s * (1.0 / 16.0);
#endif
}

float cascadeShadow(int c, vec3 rel, vec3 ng, float sinT) {
  float texel = uCascadeTexel[c];
  vec3 p = rel + ng * (texel * (0.9 + 2.4 * sinT));
  vec4 sc = uShadowMat[c] * vec4(p, 1.0);
  sc.z -= uCascadeBias[c];
  float scale = clamp(uShadowParams.z / texel, 1.0, 3.0);
  return shadowPcf(sc.xyz, uShadowParams.xy * scale);
}

// Soft sun visibility in [0, 1] with smooth cascade transitions.
float sunShadow(vec3 rel, vec3 ng, float NoLg) {
  float d = length(rel);
  float sinT = sqrt(saturate(1.0 - NoLg * NoLg));
  int c = SHADOW_CASCADES;
  for (int i = 0; i < SHADOW_CASCADES; i++) {
    if (d < uCascadeRadius[i] * 0.9) {
      c = i;
      break;
    }
  }
  if (c == SHADOW_CASCADES) return 1.0;
  float s = cascadeShadow(c, rel, ng, sinT);
  float r = uCascadeRadius[c];
  float blend = smoothstep(r * 0.78, r * 0.9, d);
  if (blend > 0.0) {
    float s1 = 1.0;
    if (c + 1 < SHADOW_CASCADES) s1 = cascadeShadow(c + 1, rel, ng, sinT);
    s = mix(s, s1, blend);
  }
  return s;
}

// Single-tap lookup for volumetrics (no normal offset, cascades >= 1 preferred for cache coherence).
float sunShadowFast(vec3 rel) {
  float d = length(rel);
  for (int i = 0; i < SHADOW_CASCADES; i++) {
    if (d < uCascadeRadius[i] * 0.88) {
      vec4 sc = uShadowMat[i] * vec4(rel, 1.0);
      return texture(uShadowMap, vec3(sc.xy, sc.z - uCascadeBias[i]));
    }
  }
  return 1.0;
}
#else
float sunShadow(vec3 rel, vec3 ng, float NoLg) { return 1.0; }
float sunShadowFast(vec3 rel) { return 1.0; }
#endif
`;

// Height-field sky visibility: a wide-radius ambient occlusion term from the top-down height map.
export const SKY_VIS = /* glsl */ `
uniform sampler2D uHeightTex;
const vec2 SKY_OFF[8] = vec2[8](
  vec2(1.5, 0.0), vec2(2.6, 2.6), vec2(0.0, 1.5), vec2(-2.6, 2.6),
  vec2(-1.5, 0.0), vec2(-2.6, -2.6), vec2(0.0, -1.5), vec2(2.6, -2.6));

// rel = camera-relative world position, n = surface normal. Returns (visibility, overhead cover).
vec2 skyVisibility(vec3 rel, vec3 n) {
  vec2 base = vec2(uCamVoxel.xz & 2047) + uCamFrac.xz + rel.xz + n.xz * 0.55;
  float y = float(uCamVoxel.y) + uCamFrac.y + rel.y + n.y * 0.25;
  float h0 = textureLod(uHeightTex, base * (1.0 / 2048.0), 0.0).r * 255.0;
  float cover = saturate((h0 - y - 0.35) * 0.7);
  float vis = 0.0;
  for (int i = 0; i < SKY_TAPS; i++) {
    vec2 o = SKY_OFF[i];
    float h = textureLod(uHeightTex, (base + o) * (1.0 / 2048.0), 0.0).r * 255.0;
    float r = (i & 1) == 0 ? 1.5 : 3.68;
    vis += 1.0 - saturate((h - y) / (r * 1.3));
  }
  vis *= 1.0 / float(SKY_TAPS);
  return vec2(vis * (1.0 - 0.8 * cover), cover);
}
`;

export const LIGHTING_FS = /* glsl */ `
${PRECISION}
${MATH}
${CAMERA_UNIFORMS}
${BRDF}
${SKY_FUNCS}
${SHADOW_FUNCS}
${SKY_VIS}
in vec2 vUv;
layout(location = 0) out vec4 oColor;

uniform sampler2D uG0;
uniform sampler2D uG1;
uniform sampler2D uG2;
uniform sampler2D uDepth;
uniform sampler2D uAoTex;     // half res: r = ao, g = linear depth
uniform vec4 uHalfRes;        // half-res width, height, 1/w, 1/h
uniform vec4 uPointPos[8];    // xyz = camera-relative position, w = radius
uniform vec4 uPointCol[8];
uniform int uPointCount;
uniform vec4 uTorch;          // rgb = colour * intensity of the camera light, a = radius (0 = off)

const vec3 AXIS_N[6] = vec3[6](vec3(1,0,0), vec3(-1,0,0), vec3(0,1,0), vec3(0,-1,0), vec3(0,0,1), vec3(0,0,-1));

#ifdef USE_GTAO
float upsampleAo(vec2 uv, float depth) {
  vec2 p = uv * uHalfRes.xy - 0.5;
  vec2 f = fract(p);
  ivec2 ip = ivec2(floor(p));
  ivec2 hi = ivec2(uHalfRes.xy) - 1;
  float sum = 0.0;
  float wsum = 0.0;
  for (int j = 0; j < 2; j++) {
    for (int i = 0; i < 2; i++) {
      vec2 s = texelFetch(uAoTex, clamp(ip + ivec2(i, j), ivec2(0), hi), 0).rg;
      float wb = (i == 0 ? 1.0 - f.x : f.x) * (j == 0 ? 1.0 - f.y : f.y);
      float w = (wb + 0.02) / (0.002 + abs(depth - s.g) / depth);
      sum += s.r * w;
      wsum += w;
    }
  }
  return sum / wsum;
}
#endif

vec3 pointLight(vec3 lp, float radius, vec3 col, vec3 rel, vec3 n, vec3 V, vec3 diffC, vec3 f0, float rough) {
  vec3 d = lp - rel;
  float d2 = dot(d, d);
  float r2 = radius * radius;
  if (d2 > r2) return vec3(0.0);
  float dist = sqrt(d2);
  vec3 L = d / max(dist, 1e-4);
  float NoL = saturate(dot(n, L));
  float win = 1.0 - d2 / r2;
  float atten = win * win / (d2 + 1.0);
  vec3 H = normalize(V + L);
  float a = rough * rough;
  float spec = D_GGX(saturate(dot(n, H)), a) * 0.25;
  return col * atten * NoL * (diffC * (1.0 / PI) + f0 * min(spec, 8.0));
}

void main() {
  float depth = texelFetch(uDepth, ivec2(gl_FragCoord.xy), 0).r;
  if (depth <= 0.0) {
    vec3 d = normalize(uCamToWorld * viewPos(vUv, 1.0));
    oColor = vec4(skyColor(d), 0.0);
    return;
  }
  vec4 g0 = texelFetch(uG0, ivec2(gl_FragCoord.xy), 0);
  vec4 g1 = texelFetch(uG1, ivec2(gl_FragCoord.xy), 0);
  vec4 g2 = texelFetch(uG2, ivec2(gl_FragCoord.xy), 0);

  vec3 albedo = g0.rgb * g0.rgb;
  float emissive = g0.a * 16.0;
  vec3 n = octDecode(g1.xy);
  float rough = clamp(g1.z, 0.03, 1.0);
  float aoMat = g1.a;
  float metal = g2.z;
  float cls = floor(g2.a * 0.125 + 0.01);
  int face = int(g2.a - cls * 8.0 + 0.5);
  bool foliage = cls > 0.5 && cls < 1.5;
  vec3 ng = face < 6 ? AXIS_N[face] : n;

  vec3 rel = uCamToWorld * viewPos(vUv, depth);
  float dist = length(rel);
  vec3 V = -rel / dist;
  vec3 f0 = mix(vec3(0.04), albedo, metal);
  vec3 diffC = albedo * (1.0 - metal);
  float NoV = max(dot(n, V), 1e-3);
  float a = rough * rough;

  // ----- main directional light -----
  vec3 L = uLightDir;
  float NoL = dot(n, L);
  float NoLg = dot(ng, L);
  vec3 sun = lightProbe(3);
  float shadow = 0.0;
  if (NoLg > 0.0 || foliage) shadow = sunShadow(rel, ng, abs(NoLg)) * cloudShadow(rel);
  float NoLc = saturate(NoL) * smoothstep(0.0, 0.08, NoLg);
  vec3 H = normalize(V + L);
  float NoH = saturate(dot(n, H));
  float VoH = saturate(dot(V, H));
  vec3 spec = D_GGX(NoH, a) * V_SmithGGXCorrelated(NoV, max(NoLc, 1e-3), a) * F_Schlick(f0, VoH);
  vec3 direct = (diffC * (1.0 / PI) + min(spec, vec3(40.0))) * sun * (NoLc * shadow);
  if (foliage) {
    // thin-leaf translucency: wrapped diffuse plus light shining through from behind
    float wrap = saturate((NoL + 0.5) / 1.5);
    float back = saturate(-NoL) * 0.55 + 0.1;
    float vl = saturate(dot(-V, L));
    direct = diffC * (1.0 / PI) * sun * shadow * (wrap + back * (0.4 + 1.6 * vl * vl) * vec3(0.9, 1.0, 0.45));
  }

  // ----- ambient -----
  float ao = aoMat;
#ifdef USE_GTAO
  ao = min(ao, upsampleAo(vUv, depth)) * mix(1.0, aoMat, 0.5);
#endif
  // multi-bounce approximation: bright surfaces lose less energy in cavities
  vec3 aoC = max(vec3(ao), ((ao * (2.0404 * albedo - 0.3324) + (-4.7951 * albedo + 0.6417)) * ao + (2.7552 * albedo + 0.6903)) * ao);
  vec2 sv = skyVisibility(rel, ng);
  float vis = mix(0.13, 1.0, sv.x) * mix(1.0, 0.45, sv.y);
  vec3 ambUp = lightProbe(0);
  vec3 ambSide = lightProbe(1);
  vec3 ambDown = lightProbe(2);
  vec3 amb = n.y > 0.0 ? mix(ambSide, ambUp, n.y) : mix(ambSide, ambDown, -n.y);
  vec3 ambient = diffC * amb * aoC * vis;
  if (foliage) ambient += diffC * ambUp * 0.25 * vis;

  // ----- ambient specular (sky), replaced by SSR on smooth surfaces -----
  vec3 R = reflect(-V, n);
  vec3 envSharp = R.y > 0.0 ? skyLut(R) : mix(ambDown, ambSide, saturate(1.0 + R.y * 4.0));
  vec3 env = mix(envSharp, amb, saturate(rough * 1.2));
  float specOcc = saturate(pow(NoV + ao, exp2(-16.0 * rough - 1.0)) - 1.0 + ao);
  vec3 specAmb = envBRDF(f0, rough, NoV) * env * specOcc * vis;
  float ssrW = 0.0;
#ifdef USE_SSR
  ssrW = smoothstep(0.42, 0.16, rough);
  specAmb *= 1.0 - ssrW;
#endif

  vec3 color = direct + ambient + specAmb + albedo * emissive;

  // ----- local lights (explosion flashes, lamps) -----
  for (int i = 0; i < 8; i++) {
    if (i >= uPointCount) break;
    color += pointLight(uPointPos[i].xyz, uPointPos[i].w, uPointCol[i].rgb, rel, n, V, diffC, f0, rough);
  }
  if (uTorch.a > 0.0) {
    color += pointLight(vec3(0.0, -0.25, 0.0), uTorch.a, uTorch.rgb, rel, n, V, diffC, f0, rough);
  }

  oColor = vec4(color, ssrW);
}
`;
