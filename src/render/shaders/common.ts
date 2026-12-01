// Shared GLSL ES 3.00 chunks. All shaders are RawShaderMaterial sources: three only prepends the
// #version line and material defines.

export const PRECISION = /* glsl */ `
precision highp float;
precision highp int;
precision highp sampler2D;
precision highp sampler2DArray;
precision highp sampler2DShadow;
precision highp usampler2D;
`;

export const FULLSCREEN_VS = /* glsl */ `
precision highp float;
in vec3 position;
out vec2 vUv;
void main() {
  vUv = position.xy * 0.5 + 0.5;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

export const MATH = /* glsl */ `
#define PI 3.14159265359
#define saturate(x) clamp(x, 0.0, 1.0)

vec2 octEncode(vec3 n) {
  n /= (abs(n.x) + abs(n.y) + abs(n.z));
  vec2 s = vec2(n.x >= 0.0 ? 1.0 : -1.0, n.y >= 0.0 ? 1.0 : -1.0);
  return n.z >= 0.0 ? n.xy : (1.0 - abs(n.yx)) * s;
}

vec3 octDecode(vec2 e) {
  vec3 n = vec3(e, 1.0 - abs(e.x) - abs(e.y));
  float t = max(-n.z, 0.0);
  n.x += n.x >= 0.0 ? -t : t;
  n.y += n.y >= 0.0 ? -t : t;
  return normalize(n);
}

float luma(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }

float sq(float x) { return x * x; }

// Interleaved gradient noise (Jimenez). Stable per pixel.
float ign(vec2 p) {
  return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715))));
}

// 4x4 ordered dither in [0, 1): a 4x4 box filter removes it exactly.
float bayer4(ivec2 p) {
  int x = p.x & 3;
  int y = p.y & 3;
  int v = ((x ^ y) & 1) * 8 + ((y & 1)) * 4 + (((x ^ y) >> 1) & 1) * 2 + ((y >> 1) & 1);
  return (float(v) + 0.5) / 16.0;
}

float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

vec3 hash32(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973));
  p3 += dot(p3, p3.yxz + 33.33);
  return fract((p3.xxy + p3.yzz) * p3.zyx);
}
`;

// Camera block shared by every screen-space pass.
export const CAMERA_UNIFORMS = /* glsl */ `
uniform vec4 uProj;        // tan(fovX/2), tan(fovY/2), jitter ndc x, jitter ndc y
uniform mat3 uCamToWorld;  // view -> world rotation
uniform mat3 uWorldToCam;  // world -> view rotation
uniform vec4 uRes;         // render width, height, 1/width, 1/height
uniform ivec3 uCamVoxel;   // floor(camera position)
uniform vec3 uCamFrac;     // camera position - floor
uniform vec2 uNearFar;

// View-space position from a screen uv and linear depth (distance along -Z).
vec3 viewPos(vec2 uv, float d) {
  vec2 ndc = uv * 2.0 - 1.0 - uProj.zw;
  return vec3(ndc * uProj.xy * d, -d);
}

// Screen uv (jittered frame) of a view-space position.
vec2 viewToUv(vec3 p) {
  vec2 ndc = p.xy / (-p.z * uProj.xy) + uProj.zw;
  return ndc * 0.5 + 0.5;
}
`;

// Tables for the six voxel faces: origin corner, tangent (u), bitangent (v), normal. T x B = N.
export const FACE_TABLES = /* glsl */ `
const ivec3 FACE_O[6] = ivec3[6](ivec3(1,0,1), ivec3(0,0,0), ivec3(0,1,1), ivec3(0,0,0), ivec3(0,0,1), ivec3(1,0,0));
const ivec3 FACE_T[6] = ivec3[6](ivec3(0,0,-1), ivec3(0,0,1), ivec3(1,0,0), ivec3(1,0,0), ivec3(1,0,0), ivec3(-1,0,0));
const ivec3 FACE_B[6] = ivec3[6](ivec3(0,1,0), ivec3(0,1,0), ivec3(0,0,-1), ivec3(0,0,1), ivec3(0,1,0), ivec3(0,1,0));
const vec3 FACE_N[6] = vec3[6](vec3(1,0,0), vec3(-1,0,0), vec3(0,1,0), vec3(0,-1,0), vec3(0,0,1), vec3(0,0,-1));
`;

// Fetch + decode of one quad record for the vertex-pulling terrain shaders.
export const QUAD_FETCH = /* glsl */ `
uniform usampler2D uQuads;
uniform ivec3 uCamVoxel;
uniform vec3 uCamFrac;
${FACE_TABLES}
struct QuadVertex {
  ivec3 base;     // voxel coordinate
  ivec3 corner;   // vertex coordinate (voxel units)
  int face;
  int cu;
  int cv;
  uint bits;
  uint flags;
};

QuadVertex fetchQuad() {
  int qi = gl_VertexID / 6;
  int vi = gl_VertexID - qi * 6;
  uvec4 q = texelFetch(uQuads, ivec2(qi & 2047, qi >> 11), 0);
  QuadVertex v;
  v.bits = q.z;
  v.flags = q.w;
  v.face = int((q.z >> 9) & 7u);
  v.base = ivec3(int(q.x), int(q.z & 511u), int(q.y));
  v.cu = (22 >> vi) & 1;
  v.cv = (52 >> vi) & 1;
  v.corner = v.base + FACE_O[v.face] + FACE_T[v.face] * v.cu + FACE_B[v.face] * v.cv;
  return v;
}

// Camera-relative position, exact for any world coordinate.
vec3 relPos(ivec3 corner) {
  return vec3(corner - uCamVoxel) - uCamFrac;
}
`;

export const BRDF = /* glsl */ `
float D_GGX(float NoH, float a) {
  float a2 = a * a;
  float d = (NoH * a2 - NoH) * NoH + 1.0;
  return a2 / (PI * d * d + 1e-7);
}

float V_SmithGGXCorrelated(float NoV, float NoL, float a) {
  float a2 = a * a;
  float gv = NoL * sqrt(NoV * NoV * (1.0 - a2) + a2);
  float gl = NoV * sqrt(NoL * NoL * (1.0 - a2) + a2);
  return 0.5 / (gv + gl + 1e-5);
}

vec3 F_Schlick(vec3 f0, float VoH) {
  float f = 1.0 - VoH;
  float f2 = f * f;
  return f0 + (1.0 - f0) * (f2 * f2 * f);
}

// Environment BRDF approximation (Karis, mobile).
vec3 envBRDF(vec3 f0, float rough, float NoV) {
  vec4 c0 = vec4(-1.0, -0.0275, -0.572, 0.022);
  vec4 c1 = vec4(1.0, 0.0425, 1.04, -0.04);
  vec4 r = rough * c0 + c1;
  float a004 = min(r.x * r.x, exp2(-9.28 * NoV)) * r.x + r.y;
  vec2 ab = vec2(-1.04, 1.04) * a004 + r.zw;
  return f0 * ab.x + ab.y;
}
`;
