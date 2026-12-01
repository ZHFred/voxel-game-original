// Feasibility benchmark for centimetre-scale voxels (raw WebGL2, no engine code involved):
//   pull  - unit faces drawn by vertex pulling + multi-draw, per-section culling and LOD, 4-cascade shadow atlas
//   inst  - the same faces as instanced quads (throughput comparison only)
//   march - per-pixel ray traversal of the voxel volume, sun shadow and ambient-occlusion rays
// Driven from tools/feas/run.mjs through window.__feas.

import { extractFaces, type FaceSet } from '../../src/vox/faces';
import { buildGardenSample, createSampleVolume, GROUND, MAT_GROUPS, paletteBytes } from '../../src/vox/gardenSample';
import { brickStats, downsample, occupancyGrid, toDense } from '../../src/vox/lod';
import { TRACE_GLSL } from '../../src/vox/traceGlsl';
import type { VoxelVolume } from '../../src/vox/volume';

interface Config {
  mode: 'pull' | 'inst' | 'march';
  tiles: number;
  view: string;
  /** LOD switches when a LOD-0 voxel gets smaller than this many pixels; 0 keeps LOD 0 everywhere. */
  lodPx: number;
  cull: boolean;
  cascades: number;
  shadowRays: number;
  aoRays: number;
  maxSteps: number;
  showSteps: boolean;
}

const params = new URLSearchParams(location.search);
const W = Number(params.get('w') ?? 2560);
const H = Number(params.get('h') ?? 1440);
const canvas = document.getElementById('c') as HTMLCanvasElement;
canvas.width = W;
canvas.height = H;
const gl = canvas.getContext('webgl2', { antialias: false, alpha: false, depth: true, stencil: false, powerPreference: 'high-performance' }) as WebGL2RenderingContext;
const md = gl.getExtension('WEBGL_multi_draw');
const tq = gl.getExtension('EXT_disjoint_timer_query_webgl2');
const dbg = gl.getExtension('WEBGL_debug_renderer_info');
if (!md) throw new Error('WEBGL_multi_draw missing');

const ATLAS = 8192;
const CASCADE = 4096;
const CASCADE_EXT = [320, 800, 1920, 4400]; // half extents in voxels: 8 m, 20 m, 48 m, 110 m
const DEPTH_RANGE = 8000;
const FOV_Y = (60 * Math.PI) / 180;
const SECTION = 128;

// ---------------------------------------------------------------------------------------------
// shaders
// ---------------------------------------------------------------------------------------------
const SHADE = /* glsl */ `
const vec3 SKY = vec3(0.30, 0.47, 0.80);
vec3 shade(vec3 albedo, vec3 n, float direct, float ao, float dist) {
  vec3 amb = mix(vec3(0.16, 0.14, 0.10), vec3(0.34, 0.50, 0.82), n.y * 0.5 + 0.5) * ao;
  vec3 c = albedo * (vec3(1.0, 0.84, 0.62) * 4.5 * direct + amb * 1.2);
  float fog = 1.0 - exp(-dist * 0.00010);
  return mix(c, SKY * 1.1, fog);
}
vec3 tonemap(vec3 c) {
  c *= 0.75;
  c = (c * (2.51 * c + 0.03)) / (c * (2.43 * c + 0.59) + 0.14);
  return pow(clamp(c, 0.0, 1.0), vec3(1.0 / 2.2));
}
`;

const faceVs = (pull: boolean): string => /* glsl */ `#version 300 es
${pull ? '#define PULL' : ''}
precision highp float;
precision highp int;
precision highp usampler2D;
#ifdef PULL
uniform usampler2D uFaces;
#else
layout(location = 0) in uvec2 aFace;
#endif
uniform mat4 uViewProj;
uniform vec3 uOffset;
uniform float uScale;
uniform sampler2D uPalette;
flat out vec3 vAlbedo;
flat out int vFace;
out vec3 vWorld;
const vec3 FO[6] = vec3[6](vec3(1, 0, 0), vec3(0, 0, 0), vec3(0, 1, 0), vec3(0, 0, 0), vec3(0, 0, 1), vec3(0, 0, 0));
const vec3 FT[6] = vec3[6](vec3(0, 1, 0), vec3(0, 0, 1), vec3(0, 0, 1), vec3(1, 0, 0), vec3(1, 0, 0), vec3(0, 1, 0));
const vec3 FB[6] = vec3[6](vec3(0, 0, 1), vec3(0, 1, 0), vec3(1, 0, 0), vec3(0, 0, 1), vec3(0, 1, 0), vec3(1, 0, 0));
void main() {
#ifdef PULL
  int fi = gl_VertexID / 6;
  int vi = gl_VertexID - fi * 6;
  uvec2 f = texelFetch(uFaces, ivec2(fi & 4095, fi >> 12), 0).rg;
  vec2 uv = vec2(float((22 >> vi) & 1), float((52 >> vi) & 1));
#else
  uvec2 f = aFace;
  vec2 uv = vec2(float(gl_VertexID & 1), float(gl_VertexID >> 1));
#endif
  vec3 base = vec3(float(f.x & 1023u), float((f.x >> 10) & 1023u), float((f.x >> 20) & 1023u));
  int face = int(f.y & 7u);
  vec3 p = (base + FO[face] + FT[face] * uv.x + FB[face] * uv.y) * uScale + uOffset;
  vec3 a = texelFetch(uPalette, ivec2(int((f.y >> 3) & 255u), 0), 0).rgb;
  a *= a;
  uint h = f.x * 0x9e3779b1u;
  h ^= h >> 15;
  h *= 0x85ebca77u;
  h ^= h >> 13;
  vAlbedo = a * (0.86 + 0.28 * float(h & 255u) / 255.0);
  vFace = face;
  vWorld = p;
  gl_Position = uViewProj * vec4(p, 1.0);
}
`;

const FACE_FS = /* glsl */ `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2DShadow;
flat in vec3 vAlbedo;
flat in int vFace;
in vec3 vWorld;
uniform vec3 uCam;
uniform vec3 uSun;
uniform vec3 uLR;
uniform vec3 uLU;
uniform vec3 uLCenter;
uniform float uExt[4];
uniform float uDepthRange;
uniform int uCascades;
uniform sampler2DShadow uShadow;
out vec4 oColor;
const vec3 FN[6] = vec3[6](vec3(1, 0, 0), vec3(-1, 0, 0), vec3(0, 1, 0), vec3(0, -1, 0), vec3(0, 0, 1), vec3(0, 0, -1));
${SHADE}
float sunShadow(vec3 P, vec3 N) {
  vec3 rel = vec3(dot(P, uLR), dot(P, uLU), dot(P, uSun)) - uLCenter;
  float m = max(abs(rel.x), abs(rel.y));
  int c = 3;
  if (m < uExt[2] * 0.94) c = 2;
  if (m < uExt[1] * 0.94) c = 1;
  if (m < uExt[0] * 0.94) c = 0;
  float inside = (c < uCascades && m < uExt[c] * 0.94) ? 1.0 : 0.0;
  float ext = uExt[c];
  float texel = ext / 2048.0;
  vec3 Q = P + N * (texel * 1.6 + 0.02);
  vec3 ls = vec3(dot(Q, uLR), dot(Q, uLU), dot(Q, uSun)) - uLCenter;
  vec2 uv = (ls.xy / ext * 0.5 + 0.5) * 0.5 + vec2(float(c & 1), float(c >> 1)) * 0.5;
  float d = 0.5 - ls.z / uDepthRange * 0.5 - texel * 1.2 / uDepthRange;
  // 3x3 hardware-compare taps, written out: ANGLE/HLSL warns about shadow lookups inside loops.
  const float T = 1.0 / 8192.0;
  float s = textureLod(uShadow, vec3(uv + vec2(-T, -T), d), 0.0);
  s += textureLod(uShadow, vec3(uv + vec2(0.0, -T), d), 0.0);
  s += textureLod(uShadow, vec3(uv + vec2(T, -T), d), 0.0);
  s += textureLod(uShadow, vec3(uv + vec2(-T, 0.0), d), 0.0);
  s += textureLod(uShadow, vec3(uv, d), 0.0);
  s += textureLod(uShadow, vec3(uv + vec2(T, 0.0), d), 0.0);
  s += textureLod(uShadow, vec3(uv + vec2(-T, T), d), 0.0);
  s += textureLod(uShadow, vec3(uv + vec2(0.0, T), d), 0.0);
  s += textureLod(uShadow, vec3(uv + vec2(T, T), d), 0.0);
  return mix(1.0, s / 9.0, inside);
}
void main() {
  vec3 N = FN[vFace];
  float ndl = max(dot(N, uSun), 0.0);
  float sh = uCascades > 0 ? sunShadow(vWorld, N) : 1.0;
  vec3 col = shade(vAlbedo, N, ndl * sh, 1.0, length(vWorld - uCam));
  oColor = vec4(tonemap(col), 1.0);
}
`;

const EMPTY_FS = /* glsl */ `#version 300 es
precision highp float;
void main() {}
`;

const QUAD_VS = /* glsl */ `#version 300 es
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}
`;

const MARCH_FS = /* glsl */ `#version 300 es
precision highp float;
precision highp int;
${TRACE_GLSL}
uniform sampler2D uPalette;
uniform vec3 uCam;
uniform vec3 uFwd;
uniform vec3 uRight;
uniform vec3 uUp;
uniform vec3 uSun;
uniform vec2 uRes;
uniform int uShadowRays;
uniform int uAoRays;
uniform int uMaxSteps;
uniform int uShowSteps;
out vec4 oColor;
${SHADE}
float ign(vec2 p) {
  return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715))));
}
void main() {
  vec2 ndc = gl_FragCoord.xy / uRes * 2.0 - 1.0;
  vec3 rd = normalize(uFwd + uRight * ndc.x + uUp * ndc.y);
  Hit h;
  vec3 col = SKY;
  bool hit = traceVoxels(uCam, rd, 1.0e9, uMaxSteps, h);
  int steps = h.steps;
  if (hit) {
    vec3 P = uCam + rd * h.t;
    vec3 a = texelFetch(uPalette, ivec2(int(h.m), 0), 0).rgb;
    a *= a;
    uint hh = uint(h.cell.x) * 0x27d4eb2du ^ uint(h.cell.y) * 0x165667b1u ^ uint(h.cell.z) * 0x1b873593u;
    hh ^= hh >> 15;
    hh *= 0x85ebca77u;
    hh ^= hh >> 13;
    a *= 0.86 + 0.28 * float(hh & 255u) / 255.0;
    float ndl = max(dot(h.n, uSun), 0.0);
    float sh = 1.0;
    vec3 Q = P + h.n * 0.02;
    if (uShadowRays > 0 && ndl > 0.0) {
      Hit s;
      if (traceVoxels(Q, uSun, 2400.0, 160, s)) sh = 0.0;
      steps += s.steps;
    }
    float ao = 1.0;
    if (uAoRays > 0) {
      vec3 t1 = h.n.yzx;
      vec3 t2 = h.n.zxy;
      float phi0 = 6.2831853 * ign(gl_FragCoord.xy);
      float occ = 0.0;
      for (int k = 0; k < uAoRays; k++) {
        float r = sqrt((float(k) + 0.5) / float(uAoRays));
        float phi = phi0 + 2.3999632 * float(k);
        vec3 d = t1 * (r * cos(phi)) + t2 * (r * sin(phi)) + h.n * sqrt(1.0 - r * r);
        Hit o;
        if (traceVoxels(Q, d, 48.0, 40, o)) occ += 1.0 - o.t / 48.0;
        steps += o.steps;
      }
      ao = 1.0 - occ / float(uAoRays);
    }
    col = shade(a, h.n, ndl * sh, ao, length(P - uCam));
  }
  if (uShowSteps > 0) {
    float s = float(steps) / 192.0;
    oColor = vec4(clamp(vec3(s * 3.0, s * 3.0 - 1.0, s * 3.0 - 2.0), 0.0, 1.0), 1.0);
  } else {
    oColor = vec4(tonemap(col), 1.0);
  }
}
`;

function compile(type: number, src: string): WebGLShader {
  const s = gl.createShader(type) as WebGLShader;
  gl.shaderSource(s, src);
  gl.compileShader(s);
  const log = gl.getShaderInfoLog(s) ?? '';
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(`shader compile failed: ${log}\n${src.split('\n').map((l, i) => `${i + 1}: ${l}`).join('\n')}`);
  if (log.trim()) console.warn(`shader log: ${log}`);
  return s;
}

interface Program {
  p: WebGLProgram;
  u: (name: string) => WebGLUniformLocation | null;
}

function link(vs: string, fs: string): Program {
  const p = gl.createProgram() as WebGLProgram;
  gl.attachShader(p, compile(gl.VERTEX_SHADER, vs));
  gl.attachShader(p, compile(gl.FRAGMENT_SHADER, fs));
  gl.linkProgram(p);
  const log = gl.getProgramInfoLog(p) ?? '';
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(`program link failed: ${log}`);
  if (log.trim()) console.warn(`program log: ${log}`);
  const cache = new Map<string, WebGLUniformLocation | null>();
  return {
    p,
    u: (name) => {
      if (!cache.has(name)) cache.set(name, gl.getUniformLocation(p, name));
      return cache.get(name) ?? null;
    },
  };
}

// ---------------------------------------------------------------------------------------------
// small vector / matrix helpers (column-major)
// ---------------------------------------------------------------------------------------------
type V3 = [number, number, number];
const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a: V3, b: V3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a: V3): V3 => {
  const l = Math.hypot(a[0], a[1], a[2]);
  return [a[0] / l, a[1] / l, a[2] / l];
};

function perspective(fovy: number, aspect: number, n: number, f: number): Float32Array {
  const m = new Float32Array(16);
  const t = 1 / Math.tan(fovy / 2);
  m[0] = t / aspect;
  m[5] = t;
  m[10] = (f + n) / (n - f);
  m[11] = -1;
  m[14] = (2 * f * n) / (n - f);
  return m;
}

function mul(a: Float32Array, b: Float32Array): Float32Array {
  const o = new Float32Array(16);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      o[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
    }
  }
  return o;
}

// ---------------------------------------------------------------------------------------------
// build the sample
// ---------------------------------------------------------------------------------------------
interface Lod {
  vol: VoxelVolume;
  faces: FaceSet;
  tex: WebGLTexture;
  vao: WebGLVertexArrayObject | null;
  scale: number;
}

const info: Record<string, unknown> = {};
const now = (): number => performance.now();

let t0 = now();
const vol0 = createSampleVolume();
buildGardenSample(vol0, 1337);
const genMs = now() - t0;

t0 = now();
const vols = [vol0, downsample(vol0, 7)];
vols.push(downsample(vols[1], 8));
const lodMs = now() - t0;

const meshMs: number[] = [];
const faceSets = vols.map((v, i) => {
  const t = now();
  const f = extractFaces(v, 4 >> i);
  meshMs.push(now() - t);
  return f;
});

function uploadFaces(f: FaceSet): WebGLTexture {
  const tex = gl.createTexture() as WebGLTexture;
  const rows = Math.max(1, Math.ceil(f.count / 4096));
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RG32UI, 4096, rows);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  const BATCH = 1024;
  for (let r = 0; r < rows; r += BATCH) {
    const n = Math.min(BATCH, rows - r);
    const need = n * 4096 * 2;
    let src = f.data.subarray(r * 4096 * 2, r * 4096 * 2 + need);
    if (src.length < need) {
      const padded = new Uint32Array(need);
      padded.set(src);
      src = padded;
    }
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, r, 4096, n, gl.RG_INTEGER, gl.UNSIGNED_INT, src);
  }
  return tex;
}

// Chrome's gl.finish() does not wait for the GPU; reading one pixel back does. All timings below
// are taken across such a sync point, so they include the real GPU execution time.
const px = new Uint8Array(4);
function gpuSync(): void {
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
}

gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
t0 = now();
const lods: Lod[] = faceSets.map((f, i) => ({ vol: vols[i], faces: f, tex: uploadFaces(f), vao: null, scale: 1 << i }));
gpuSync();
const uploadMs = now() - t0;

const paletteTex = gl.createTexture() as WebGLTexture;
gl.bindTexture(gl.TEXTURE_2D, paletteTex);
gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 256, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, paletteBytes());
gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);

const shadowTex = gl.createTexture() as WebGLTexture;
gl.bindTexture(gl.TEXTURE_2D, shadowTex);
gl.texStorage2D(gl.TEXTURE_2D, 1, gl.DEPTH_COMPONENT24, ATLAS, ATLAS);
gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_COMPARE_MODE, gl.COMPARE_REF_TO_TEXTURE);
gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_COMPARE_FUNC, gl.LEQUAL);
const shadowFbo = gl.createFramebuffer() as WebGLFramebuffer;
gl.bindFramebuffer(gl.FRAMEBUFFER, shadowFbo);
gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, shadowTex, 0);
gl.drawBuffers([gl.NONE]);
gl.readBuffer(gl.NONE);
const shadowFboStatus = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
gl.bindFramebuffer(gl.FRAMEBUFFER, null);

const progPull = link(faceVs(true), FACE_FS);
const progPullShadow = link(faceVs(true), EMPTY_FS);
const progInst = link(faceVs(false), FACE_FS);
let progMarch: Program | null = null;

const emptyVao = gl.createVertexArray() as WebGLVertexArrayObject;

const groups: Record<string, number> = {};
for (const [name, ids] of Object.entries(MAT_GROUPS)) groups[name] = ids.reduce((s, id) => s + faceSets[0].perMaterial[id], 0);

Object.assign(info, {
  renderer: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : 'unknown',
  canvas: [gl.drawingBufferWidth, gl.drawingBufferHeight],
  crossOriginIsolated,
  sampleVoxels: [vol0.sx, vol0.sy, vol0.sz],
  sampleMetres: [vol0.sx * vol0.voxelSize, vol0.sy * vol0.voxelSize, vol0.sz * vol0.voxelSize],
  genMs,
  lodMs,
  meshMs,
  uploadMs,
  volumes: vols.map((v) => v.stats()),
  faces: faceSets.map((f) => f.count),
  faceBytes: faceSets.map((f) => f.count * 8),
  facesByGroupLod0: groups,
  bricks8: brickStats(vol0, 8),
  bricks16: brickStats(vol0, 16),
  shadowFboComplete: shadowFboStatus === gl.FRAMEBUFFER_COMPLETE,
});

// ---------------------------------------------------------------------------------------------
// ray-march resources (created on first use so their memory can be measured separately)
// ---------------------------------------------------------------------------------------------
let marchTex: { vox: WebGLTexture; occ2: WebGLTexture; occ4: WebGLTexture } | null = null;

function tex3d(data: Uint8Array, sx: number, sy: number, sz: number): WebGLTexture {
  const tex = gl.createTexture() as WebGLTexture;
  gl.bindTexture(gl.TEXTURE_3D, tex);
  gl.texStorage3D(gl.TEXTURE_3D, 1, gl.R8UI, sx, sy, sz);
  gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  const slab = Math.max(1, Math.floor((16 * 1024 * 1024) / (sx * sy)));
  for (let z = 0; z < sz; z += slab) {
    const n = Math.min(slab, sz - z);
    gl.texSubImage3D(gl.TEXTURE_3D, 0, 0, 0, z, sx, sy, n, gl.RED_INTEGER, gl.UNSIGNED_BYTE, data.subarray(z * sx * sy, (z + n) * sx * sy));
  }
  return tex;
}

function ensureMarch(): void {
  if (marchTex) return;
  const t = now();
  const dense = toDense(vol0);
  const o2 = occupancyGrid(vol0, 4);
  const o4 = occupancyGrid(vol0, 16);
  const cpuMs = now() - t;
  const t2 = now();
  marchTex = {
    vox: tex3d(dense, vol0.sx, vol0.sy, vol0.sz),
    occ2: tex3d(o2.data, o2.sx, o2.sy, o2.sz),
    occ4: tex3d(o4.data, o4.sx, o4.sy, o4.sz),
  };
  gpuSync();
  const t3 = now();
  progMarch = link(QUAD_VS, MARCH_FS);
  let occ2Set = 0;
  for (let i = 0; i < o2.data.length; i++) occ2Set += o2.data[i];
  let occ4Set = 0;
  for (let i = 0; i < o4.data.length; i++) occ4Set += o4.data[i];
  info.march = {
    buildCpuMs: cpuMs,
    uploadMs: t3 - t2,
    shaderMs: now() - t3,
    denseBytes: dense.length,
    occ2: [o2.sx, o2.sy, o2.sz, occ2Set],
    occ4: [o4.sx, o4.sy, o4.sz, occ4Set],
  };
}

function ensureInst(l: Lod): void {
  if (l.vao) return;
  l.vao = gl.createVertexArray() as WebGLVertexArrayObject;
  gl.bindVertexArray(l.vao);
  const buf = gl.createBuffer() as WebGLBuffer;
  gl.bindBuffer(gl.ARRAY_BUFFER, buf);
  gl.bufferData(gl.ARRAY_BUFFER, l.faces.data.subarray(0, l.faces.count * 2), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribIPointer(0, 2, gl.UNSIGNED_INT, 8, 0);
  gl.vertexAttribDivisor(0, 1);
  gl.bindVertexArray(null);
}

// ---------------------------------------------------------------------------------------------
// frame
// ---------------------------------------------------------------------------------------------
let config: Config = { mode: 'pull', tiles: 1, view: 'eye', lodPx: 1, cull: true, cascades: 4, shadowRays: 1, aoRays: 0, maxSteps: 256, showSteps: false };
const SUN = norm([0.42, 0.68, 0.6]);
const LR = norm(cross([0, 1, 0], SUN));
const LU = cross(SUN, LR);

function getView(name: string, n: number): { eye: V3; target: V3 } {
  const e = vol0.sx * n;
  const o = n > 1 ? vol0.sx : 0;
  const g = GROUND;
  switch (name) {
    case 'bed':
      return { eye: [o + 210, g + 34, o + 205], target: [o + 265, g + 28, o + 40] };
    case 'tree':
      return { eye: [o + 250, g + 70, o + 250], target: [o + 430, g + 230, o + 440] };
    case 'across':
      return { eye: [70, g + 66, e - 70], target: [e - 120, g + 40, 90] };
    case 'over':
      return { eye: [-0.28 * e, 0.42 * e + 260, -0.36 * e], target: [0.5 * e, 80, 0.5 * e] };
    default:
      return { eye: [o + 250, g + 64, o + 612], target: [o + 390, g + 62, o + 60] };
  }
}

const frameStats = { faces: 0, shadowFaces: [0, 0, 0, 0], draws: 0 };
const firsts = [new Int32Array(512), new Int32Array(512), new Int32Array(512)];
const counts = [new Int32Array(512), new Int32Array(512), new Int32Array(512)];
const listN = [0, 0, 0];

type SectionTest = (x0: number, y0: number, z0: number) => boolean;

function drawTiles(prog: Program, eye: V3, lodDist: number, test: SectionTest, cullSections: boolean): number {
  const n = config.tiles;
  const f0 = lods[0].faces;
  let faces = 0;
  for (let tz = 0; tz < n; tz++) {
    for (let tx = 0; tx < n; tx++) {
      const ox = tx * vol0.sx;
      const oz = tz * vol0.sz;
      listN[0] = listN[1] = listN[2] = 0;
      if (cullSections) {
        for (let sj = 0; sj < f0.nsy; sj++) {
          for (let sk = 0; sk < f0.nsz; sk++) {
            for (let si = 0; si < f0.nsx; si++) {
              const s = si + f0.nsx * (sk + f0.nsz * sj);
              if (f0.sectionCount[s] === 0) continue;
              const x0 = ox + si * SECTION;
              const y0 = sj * SECTION;
              const z0 = oz + sk * SECTION;
              if (!test(x0, y0, z0)) continue;
              const dx = Math.max(x0 - eye[0], 0, eye[0] - x0 - SECTION);
              const dy = Math.max(y0 - eye[1], 0, eye[1] - y0 - SECTION);
              const dz = Math.max(z0 - eye[2], 0, eye[2] - z0 - SECTION);
              const dist = Math.hypot(dx, dy, dz);
              const lod = lodDist <= 0 || dist < lodDist ? 0 : dist < lodDist * 2 ? 1 : 2;
              const fs = lods[lod].faces;
              const cnt = fs.sectionCount[s];
              if (cnt === 0) continue;
              const k = listN[lod]++;
              firsts[lod][k] = fs.sectionFirst[s] * 6;
              counts[lod][k] = cnt * 6;
              faces += cnt;
            }
          }
        }
      } else {
        const dx = Math.max(ox - eye[0], 0, eye[0] - ox - vol0.sx);
        const dz = Math.max(oz - eye[2], 0, eye[2] - oz - vol0.sz);
        const dist = Math.hypot(dx, dz);
        const lod = lodDist <= 0 || dist < lodDist ? 0 : dist < lodDist * 2 ? 1 : 2;
        firsts[lod][0] = 0;
        counts[lod][0] = lods[lod].faces.count * 6;
        listN[lod] = 1;
        faces += lods[lod].faces.count;
      }
      gl.uniform3f(prog.u('uOffset'), ox, 0, oz);
      for (let l = 0; l < 3; l++) {
        if (listN[l] === 0) continue;
        gl.uniform1f(prog.u('uScale'), lods[l].scale);
        if (config.mode === 'inst') {
          ensureInst(lods[l]);
          gl.bindVertexArray(lods[l].vao);
          gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, lods[l].faces.count);
        } else {
          gl.bindTexture(gl.TEXTURE_2D, lods[l].tex);
          md!.multiDrawArraysWEBGL(gl.TRIANGLES, firsts[l], 0, counts[l], 0, listN[l]);
        }
        frameStats.draws++;
      }
    }
  }
  return faces;
}

// GPU timers ------------------------------------------------------------------------------------
interface Pending {
  q: WebGLQuery;
  key: string;
  epoch: number;
}
const pending: Pending[] = [];
let epoch = 0;
let gpuSum: Record<string, number> = {};
let gpuN: Record<string, number> = {};

function beginT(key: string): void {
  if (!tq) return;
  const q = gl.createQuery() as WebGLQuery;
  gl.beginQuery(tq.TIME_ELAPSED_EXT, q);
  pending.push({ q, key, epoch });
}
function endT(): void {
  if (tq) gl.endQuery(tq.TIME_ELAPSED_EXT);
}
function poll(): void {
  if (!tq) return;
  while (pending.length > 0) {
    const p = pending[0];
    if (!gl.getQueryParameter(p.q, gl.QUERY_RESULT_AVAILABLE)) break;
    const disjoint = gl.getParameter(tq.GPU_DISJOINT_EXT) as boolean;
    const ns = gl.getQueryParameter(p.q, gl.QUERY_RESULT) as number;
    gl.deleteQuery(p.q);
    pending.shift();
    if (!disjoint && p.epoch === epoch) {
      gpuSum[p.key] = (gpuSum[p.key] ?? 0) + ns / 1e6;
      gpuN[p.key] = (gpuN[p.key] ?? 0) + 1;
    }
  }
}

let lastSync = 0;
let passMs: Record<string, number> = {};
function syncPoint(key: string): void {
  gpuSync();
  const t = now();
  passMs[key] = t - lastSync;
  lastSync = t;
}

function render(): void {
  const n = config.tiles;
  const { eye, target } = getView(config.view, n);
  passMs = {};
  lastSync = now();
  const fwd = norm(sub(target, eye));
  const right = norm(cross(fwd, [0, 1, 0]));
  const up = cross(right, fwd);
  frameStats.faces = 0;
  frameStats.draws = 0;
  frameStats.shadowFaces.fill(0);

  if (config.mode === 'march') {
    ensureMarch();
    const p = progMarch as Program;
    const m = marchTex as { vox: WebGLTexture; occ2: WebGLTexture; occ4: WebGLTexture };
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, W, H);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.useProgram(p.p);
    gl.bindVertexArray(emptyVao);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_3D, m.vox);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_3D, m.occ2);
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_3D, m.occ4);
    gl.activeTexture(gl.TEXTURE3);
    gl.bindTexture(gl.TEXTURE_2D, paletteTex);
    gl.uniform1i(p.u('uVox'), 0);
    gl.uniform1i(p.u('uOcc2'), 1);
    gl.uniform1i(p.u('uOcc4'), 2);
    gl.uniform1i(p.u('uPalette'), 3);
    gl.uniform3i(p.u('uDims'), vol0.sx, vol0.sy, vol0.sz);
    gl.uniform2i(p.u('uTiles'), n, n);
    const ty = Math.tan(FOV_Y / 2);
    const tx = (ty * W) / H;
    gl.uniform3f(p.u('uCam'), eye[0], eye[1], eye[2]);
    gl.uniform3f(p.u('uFwd'), fwd[0], fwd[1], fwd[2]);
    gl.uniform3f(p.u('uRight'), right[0] * tx, right[1] * tx, right[2] * tx);
    gl.uniform3f(p.u('uUp'), up[0] * ty, up[1] * ty, up[2] * ty);
    gl.uniform3f(p.u('uSun'), SUN[0], SUN[1], SUN[2]);
    gl.uniform2f(p.u('uRes'), W, H);
    gl.uniform1i(p.u('uShadowRays'), config.shadowRays);
    gl.uniform1i(p.u('uAoRays'), config.aoRays);
    gl.uniform1i(p.u('uMaxSteps'), config.maxSteps);
    gl.uniform1i(p.u('uShowSteps'), config.showSteps ? 1 : 0);
    beginT('march');
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    endT();
    syncPoint('march');
    return;
  }

  // camera matrices
  const proj = perspective(FOV_Y, W / H, 2, 40000);
  const view = new Float32Array([
    right[0], up[0], -fwd[0], 0,
    right[1], up[1], -fwd[1], 0,
    right[2], up[2], -fwd[2], 0,
    -dot(right, eye), -dot(up, eye), dot(fwd, eye), 1,
  ]);
  const vp = mul(proj, view);
  const planes: number[] = [];
  for (let i = 0; i < 6; i++) {
    const r = i >> 1;
    const sgn = i & 1 ? -1 : 1;
    const a = vp[3] + sgn * vp[r];
    const b = vp[7] + sgn * vp[4 + r];
    const c = vp[11] + sgn * vp[8 + r];
    const d = vp[15] + sgn * vp[12 + r];
    const l = Math.hypot(a, b, c);
    planes.push(a / l, b / l, c / l, d / l);
  }
  const frustumTest: SectionTest = (x0, y0, z0) => {
    for (let i = 0; i < 24; i += 4) {
      const a = planes[i];
      const b = planes[i + 1];
      const c = planes[i + 2];
      if (a * (a >= 0 ? x0 + SECTION : x0) + b * (b >= 0 ? y0 + SECTION : y0) + c * (c >= 0 ? z0 + SECTION : z0) + planes[i + 3] < 0) return false;
    }
    return true;
  };
  const focalPx = H / 2 / Math.tan(FOV_Y / 2);
  const lodDist = config.lodPx > 0 ? focalPx / config.lodPx : 0;
  const lc: V3 = [dot(eye, LR), dot(eye, LU), dot(eye, SUN)];
  const inst = config.mode === 'inst';
  const cascades = inst ? 0 : config.cascades;

  gl.enable(gl.DEPTH_TEST);
  gl.depthFunc(gl.LESS);
  gl.enable(gl.CULL_FACE);
  gl.cullFace(gl.BACK);
  gl.bindVertexArray(emptyVao);
  gl.activeTexture(gl.TEXTURE1);
  gl.bindTexture(gl.TEXTURE_2D, paletteTex);
  gl.activeTexture(gl.TEXTURE2);
  gl.bindTexture(gl.TEXTURE_2D, null);
  gl.activeTexture(gl.TEXTURE0);

  // shadow atlas
  if (cascades > 0) {
    const sp = progPullShadow;
    gl.useProgram(sp.p);
    gl.uniform1i(sp.u('uFaces'), 0);
    gl.uniform1i(sp.u('uPalette'), 1);
    gl.enable(gl.POLYGON_OFFSET_FILL);
    gl.polygonOffset(1.1, 2.0);
    gl.enable(gl.SCISSOR_TEST);
    for (let c = 0; c < cascades; c++) {
      const ext = CASCADE_EXT[c];
      const prev = c > 0 ? CASCADE_EXT[c - 1] * 0.9 : -1;
      const lm = new Float32Array([
        LR[0] / ext, LU[0] / ext, -SUN[0] / DEPTH_RANGE, 0,
        LR[1] / ext, LU[1] / ext, -SUN[1] / DEPTH_RANGE, 0,
        LR[2] / ext, LU[2] / ext, -SUN[2] / DEPTH_RANGE, 0,
        -lc[0] / ext, -lc[1] / ext, lc[2] / DEPTH_RANGE, 1,
      ]);
      const rad = SECTION * 0.5 * Math.sqrt(3);
      const lightTest: SectionTest = (x0, y0, z0) => {
        const cx = x0 + SECTION / 2;
        const cy = y0 + SECTION / 2;
        const cz = z0 + SECTION / 2;
        const lx = Math.abs(cx * LR[0] + cy * LR[1] + cz * LR[2] - lc[0]);
        const ly = Math.abs(cx * LU[0] + cy * LU[1] + cz * LU[2] - lc[1]);
        if (lx > ext + rad || ly > ext + rad) return false;
        return !(lx + rad < prev && ly + rad < prev);
      };
      gl.bindFramebuffer(gl.FRAMEBUFFER, shadowFbo);
      beginT(`shadow${c}`);
      gl.viewport((c & 1) * CASCADE, (c >> 1) * CASCADE, CASCADE, CASCADE);
      gl.scissor((c & 1) * CASCADE, (c >> 1) * CASCADE, CASCADE, CASCADE);
      gl.clear(gl.DEPTH_BUFFER_BIT);
      gl.uniformMatrix4fv(sp.u('uViewProj'), false, lm);
      frameStats.shadowFaces[c] = drawTiles(sp, eye, lodDist, lightTest, true);
      endT();
      syncPoint(`shadow${c}`);
    }
    gl.disable(gl.SCISSOR_TEST);
    gl.disable(gl.POLYGON_OFFSET_FILL);
  }

  // main pass
  const mp = inst ? progInst : progPull;
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.viewport(0, 0, W, H);
  gl.clearColor(0.6, 0.74, 0.9, 1);
  gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
  gl.useProgram(mp.p);
  gl.activeTexture(gl.TEXTURE2);
  gl.bindTexture(gl.TEXTURE_2D, shadowTex);
  gl.activeTexture(gl.TEXTURE0);
  if (!inst) gl.uniform1i(mp.u('uFaces'), 0);
  gl.uniform1i(mp.u('uPalette'), 1);
  gl.uniform1i(mp.u('uShadow'), 2);
  gl.uniformMatrix4fv(mp.u('uViewProj'), false, vp);
  gl.uniform3f(mp.u('uCam'), eye[0], eye[1], eye[2]);
  gl.uniform3f(mp.u('uSun'), SUN[0], SUN[1], SUN[2]);
  gl.uniform3f(mp.u('uLR'), LR[0], LR[1], LR[2]);
  gl.uniform3f(mp.u('uLU'), LU[0], LU[1], LU[2]);
  gl.uniform3f(mp.u('uLCenter'), lc[0], lc[1], lc[2]);
  gl.uniform1fv(mp.u('uExt[0]'), CASCADE_EXT);
  gl.uniform1f(mp.u('uDepthRange'), DEPTH_RANGE);
  gl.uniform1i(mp.u('uCascades'), cascades);
  beginT('main');
  frameStats.faces = drawTiles(mp, eye, lodDist, frustumTest, config.cull && !inst);
  endT();
  gl.bindVertexArray(null);
  syncPoint('main');
}

// measurement -------------------------------------------------------------------------------------
let recording = false;
let frameTimes: number[] = [];
let cpuTimes: number[] = [];
let targetFrames = 0;
let deadline = 0;
let drain = 0;
let done: (() => void) | null = null;
let last = 0;
let skip = 0;
let errorCheck = 3;
let passSum: Record<string, number> = {};

function frame(t: number): void {
  requestAnimationFrame(frame);
  poll();
  const dt = t - last;
  last = t;
  const c0 = now();
  render();
  const cpu = now() - c0;
  if (errorCheck > 0 && --errorCheck === 0) {
    const e = gl.getError();
    if (e !== gl.NO_ERROR) console.error(`GL error 0x${e.toString(16)} with config ${JSON.stringify(config)}`);
  }
  if (recording) {
    if (skip > 0) skip--;
    else {
      frameTimes.push(dt);
      cpuTimes.push(cpu);
      for (const k of Object.keys(passMs)) passSum[k] = (passSum[k] ?? 0) + passMs[k];
    }
    if (frameTimes.length >= targetFrames || now() > deadline) {
      recording = false;
      drain = 40;
    }
  } else if (drain > 0) {
    drain--;
    if (drain === 0 || !pending.some((p) => p.epoch === epoch)) {
      drain = 0;
      const d = done;
      done = null;
      if (d) d();
    }
  }
}

async function measure(frames: number, maxMs: number): Promise<Record<string, unknown>> {
  epoch++;
  gpuSum = {};
  gpuN = {};
  frameTimes = [];
  cpuTimes = [];
  passSum = {};
  targetFrames = frames;
  deadline = now() + maxMs;
  skip = 3;
  recording = true;
  await new Promise<void>((res) => {
    done = res;
  });
  epoch++;
  // cpuTimes holds render() including its GPU sync points: the serialized cost of one frame.
  const count = Math.max(1, cpuTimes.length);
  const sorted = [...cpuTimes].sort((a, b) => a - b);
  const mean = cpuTimes.reduce((s, v) => s + v, 0) / count;
  const slow = sorted.slice(Math.max(0, sorted.length - Math.max(1, Math.ceil(sorted.length / 100))));
  const low1 = slow.reduce((s, v) => s + v, 0) / Math.max(1, slow.length);
  const gpu: Record<string, number> = {};
  for (const k of Object.keys(gpuSum)) gpu[k] = gpuSum[k] / gpuN[k];
  const pass: Record<string, number> = {};
  for (const k of Object.keys(passSum)) pass[k] = passSum[k] / count;
  return {
    config: { ...config },
    frames: cpuTimes.length,
    frameMs: mean,
    fps: 1000 / mean,
    p50: sorted[sorted.length >> 1],
    low1Ms: low1,
    low1Fps: 1000 / low1,
    rafMs: frameTimes.reduce((s, v) => s + v, 0) / count,
    pass,
    gpu,
    faces: frameStats.faces,
    shadowFaces: [...frameStats.shadowFaces],
    draws: frameStats.draws,
  };
}

function setConfig(c: Partial<Config>): Config {
  config = { ...config, ...c };
  errorCheck = 3;
  return config;
}

(window as unknown as Record<string, unknown>).__feas = { info, setConfig, measure, ensureMarch };
requestAnimationFrame(frame);
