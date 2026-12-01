// GLSL ES 3.00 voxel ray traversal over a three-level grid: a full-resolution material volume plus two
// conservative occupancy grids (4^3 and 16^3 voxel blocks) that let rays leap over empty space.
// Cells are stepped explicitly on the crossed axis, so the walk cannot stall on a cell boundary.
// Coordinates are in voxels. The volume repeats uTiles times along x and z (benchmark tiling).

export const TRACE_GLSL = /* glsl */ `
precision highp usampler3D;
uniform usampler3D uVox;
uniform usampler3D uOcc2;
uniform usampler3D uOcc4;
uniform ivec3 uDims;
uniform ivec2 uTiles;

struct Hit {
  float t;
  vec3 n;
  uint m;
  ivec3 cell;
  int lod;
  int steps;
};

bool traceVoxels(vec3 ro, vec3 rdIn, float tMax, int maxSteps, out Hit h) {
  h.t = tMax;
  h.n = vec3(0.0);
  h.m = 0u;
  h.cell = ivec3(0);
  h.lod = 0;
  h.steps = 0;
  vec3 rd = rdIn;
  if (abs(rd.x) < 1e-6) rd.x = 1e-6;
  if (abs(rd.y) < 1e-6) rd.y = 1e-6;
  if (abs(rd.z) < 1e-6) rd.z = 1e-6;
  vec3 inv = 1.0 / rd;
  vec3 pos01 = step(vec3(0.0), rd);
  vec3 bmax = vec3(float(uDims.x * uTiles.x), float(uDims.y), float(uDims.z * uTiles.y));
  vec3 ta = -ro * inv;
  vec3 tb = (bmax - ro) * inv;
  vec3 tlo = min(ta, tb);
  vec3 thi = max(ta, tb);
  float t = max(max(tlo.x, tlo.y), max(tlo.z, 0.0));
  float tEnd = min(min(thi.x, thi.y), min(thi.z, tMax));
  if (t >= tEnd) return false;
  ivec3 imax = ivec3(bmax) - 1;
  ivec3 c = clamp(ivec3(floor(ro + rd * t)), ivec3(0), imax);
  vec3 n = vec3(0.0);
  if (t > 0.0) {
    if (tlo.x >= tlo.y && tlo.x >= tlo.z) n.x = -sign(rd.x);
    else if (tlo.y >= tlo.z) n.y = -sign(rd.y);
    else n.z = -sign(rd.z);
  }
  for (int i = 0; i < maxSteps; i++) {
    h.steps = i;
    ivec3 w = ivec3(c.x % uDims.x, c.y, c.z % uDims.z);
    int size = 1;
    if (texelFetch(uOcc4, w >> 4, 0).r == 0u) {
      size = 16;
    } else if (texelFetch(uOcc2, w >> 2, 0).r == 0u) {
      size = 4;
    } else {
      uint m = texelFetch(uVox, w, 0).r;
      if (m != 0u) {
        h.t = t;
        h.n = n;
        h.m = m;
        h.cell = c;
        return true;
      }
    }
    ivec3 cmin = c & ivec3(-size);
    vec3 tbd = (vec3(cmin) + pos01 * float(size) - ro) * inv;
    float tn = min(tbd.x, min(tbd.y, tbd.z));
    ivec3 nc = clamp(ivec3(floor(ro + rd * tn)), cmin, cmin + (size - 1));
    if (tbd.x <= tbd.y && tbd.x <= tbd.z) {
      nc.x = rd.x > 0.0 ? cmin.x + size : cmin.x - 1;
      n = vec3(-sign(rd.x), 0.0, 0.0);
    } else if (tbd.y <= tbd.z) {
      nc.y = rd.y > 0.0 ? cmin.y + size : cmin.y - 1;
      n = vec3(0.0, -sign(rd.y), 0.0);
    } else {
      nc.z = rd.z > 0.0 ? cmin.z + size : cmin.z - 1;
      n = vec3(0.0, 0.0, -sign(rd.z));
    }
    t = tn;
    c = nc;
    if (t >= tEnd || any(lessThan(c, ivec3(0))) || any(greaterThan(c, imax))) break;
  }
  return false;
}
`;

/** The dense walk behind the interface of the sparse one (benchmark reference; no LOD). */
export const DENSE_TRACE_RAY_GLSL = /* glsl */ `
${TRACE_GLSL}
bool traceRay(vec3 ro, vec3 rd, float tMax, int maxSteps, int lod0, float lodDist, out Hit h) {
  return traceVoxels(ro, rd, tMax, maxSteps, h);
}
`;

// Sparse walk over the brick map of brickMap.ts. Per step it reads, from coarse to fine: the chunk
// distance field (leaps over whole empty regions), the brick directory, the brick's 2x2x2 sub-block
// mask, and finally the voxel in the brick atlas.
//
// Level of detail: the ray starts at LOD `lod0` and moves one level up each time its parameter t
// passes lodDist, 2 lodDist, 4 lodDist, ... (t is always in LOD 0 voxels). A cell of LOD L spans 2^L
// voxels, so on screen a voxel never gets smaller than the size it has at distance lodDist.
// With TILE_WRAP defined the volume repeats uTiles times along x and z (benchmark tiling).
const FLAT_TRACE_GLSL = /* glsl */ `
precision highp usampler3D;
uniform usampler3D uTop;
uniform usampler3D uAtlas;
uniform usampler3D uCoarse;
uniform ivec3 uDims;
uniform ivec4 uTopZ;
uniform int uLodMax;
#ifdef TILE_WRAP
uniform ivec2 uTiles;
#endif

struct Hit {
  float t;
  vec3 n;
  uint m;
  ivec3 cell;
  int lod;
  int steps;
};

bool traceRay(vec3 ro, vec3 rdIn, float tMax, int maxSteps, int lod0, float lodDist, out Hit h) {
  h.t = tMax;
  h.n = vec3(0.0);
  h.m = 0u;
  h.cell = ivec3(0);
  h.lod = lod0;
  h.steps = 0;
  vec3 rd = rdIn;
  if (abs(rd.x) < 1e-6) rd.x = 1e-6;
  if (abs(rd.y) < 1e-6) rd.y = 1e-6;
  if (abs(rd.z) < 1e-6) rd.z = 1e-6;
  vec3 inv = 1.0 / rd;
  vec3 pos01 = step(vec3(0.0), rd);
#ifdef TILE_WRAP
  ivec3 full = ivec3(uDims.x * uTiles.x, uDims.y, uDims.z * uTiles.y);
#else
  ivec3 full = uDims;
#endif
  vec3 ta = -ro * inv;
  vec3 tb = (vec3(full) - ro) * inv;
  vec3 tlo = min(ta, tb);
  vec3 thi = max(ta, tb);
  float t = max(max(tlo.x, tlo.y), max(tlo.z, 0.0));
  float tEnd = min(min(thi.x, thi.y), min(thi.z, tMax));
  if (t >= tEnd) return false;
  int L = lod0;
  float lodNext = lodDist;
  for (int k = 0; k < 3; k++) {
    if (t > lodNext && L < uLodMax) {
      L++;
      lodNext *= 2.0;
    }
  }
  float s = float(1 << L);
  ivec3 imax = (full >> L) - 1;
  ivec3 c = clamp(ivec3(floor((ro + rd * t) / s)), ivec3(0), imax);
  vec3 n = vec3(0.0);
  if (t > 0.0) {
    if (tlo.x >= tlo.y && tlo.x >= tlo.z) n.x = -sign(rd.x);
    else if (tlo.y >= tlo.z) n.y = -sign(rd.y);
    else n.z = -sign(rd.z);
  }
  for (int i = 0; i < maxSteps; i++) {
    h.steps = i;
    ivec3 cmin;
    int size;
    ivec3 cc = c >> (5 - L);
#ifdef TILE_WRAP
    ivec3 cd = uDims >> 5;
    uint d = texelFetch(uCoarse, ivec3(cc.x % cd.x, cc.y, cc.z % cd.z), 0).r;
#else
    uint d = texelFetch(uCoarse, cc, 0).r;
#endif
    if (d != 0u) {
      int r = int(d) - 1;
      size = ((2 * r + 1) * 32) >> L;
      cmin = ((cc - r) * 32) >> L;
    } else {
      ivec3 b = c >> 3;
#ifdef TILE_WRAP
      ivec3 bd = uDims >> (3 + L);
      b = ivec3(b.x % bd.x, b.y, b.z % bd.z);
#endif
      uint e = texelFetch(uTop, ivec3(b.xy, b.z + uTopZ[L]), 0).r;
      if (e == 0u) {
        size = 8;
        cmin = c & ivec3(-8);
      } else {
        ivec3 l = c & 7;
        uint bit = uint((l.x >> 2) | ((l.y >> 2) << 1) | ((l.z >> 2) << 2));
        if (((e >> (24u + bit)) & 1u) == 0u) {
          size = 4;
          cmin = c & ivec3(-4);
        } else {
          uint m;
          if ((e & 0x800000u) != 0u) {
            m = e & 255u;
          } else {
            uint idx = (e & 0x7FFFFFu) - 1u;
            m = texelFetch(uAtlas, (ivec3(int(idx & 255u), int((idx >> 8) & 255u), int(idx >> 16)) << 3) + l, 0).r;
          }
          if (m != 0u) {
            h.t = t;
            h.n = n;
            h.m = m;
            h.cell = c;
            h.lod = L;
            return true;
          }
          size = 1;
          cmin = c;
        }
      }
    }
    vec3 tbd = ((vec3(cmin) + pos01 * float(size)) * s - ro) * inv;
    float tn = min(tbd.x, min(tbd.y, tbd.z));
    ivec3 nc = clamp(ivec3(floor((ro + rd * tn) / s)), cmin, cmin + (size - 1));
    if (tbd.x <= tbd.y && tbd.x <= tbd.z) {
      nc.x = rd.x > 0.0 ? cmin.x + size : cmin.x - 1;
      n = vec3(-sign(rd.x), 0.0, 0.0);
    } else if (tbd.y <= tbd.z) {
      nc.y = rd.y > 0.0 ? cmin.y + size : cmin.y - 1;
      n = vec3(0.0, -sign(rd.y), 0.0);
    } else {
      nc.z = rd.z > 0.0 ? cmin.z + size : cmin.z - 1;
      n = vec3(0.0, 0.0, -sign(rd.z));
    }
    t = tn;
    c = nc;
    if (t >= tEnd || any(lessThan(c, ivec3(0))) || any(greaterThan(c, imax))) break;
    if (t > lodNext && L < uLodMax) {
      L++;
      s *= 2.0;
      lodNext *= 2.0;
      c >>= 1;
      imax = (full >> L) - 1;
    }
  }
  return false;
}
`;

// Clipmap walk for the streaming terrain (CLIPMAP defined). Every level is a window of 256^2 bricks
// addressed modulo its size, levels stacked along y in uTop (offsets uTopZ, in bricks); uCoarse holds
// one texel per 32^3-cell chunk (0 = empty). Ray coordinates are voxels relative to uOrigin (a
// multiple of 256 near the camera, y = 0), which keeps them small however far the player has gone.
// A ray uses the finest level whose box around the camera (half size uClipR[L]) contains it and
// moves one level up when it leaves that box; past the last box there is nothing.
const CLIP_TRACE_GLSL = /* glsl */ `
precision highp usampler3D;
uniform usampler3D uTop;
uniform usampler3D uAtlas;
uniform usampler3D uCoarse;
uniform ivec3 uDims;
uniform ivec4 uTopZ;
uniform int uLodMax;
uniform ivec3 uOrigin;
uniform vec3 uClipC;
uniform vec4 uClipR;

struct Hit {
  float t;
  vec3 n;
  uint m;
  ivec3 cell;
  int lod;
  int steps;
};

bool traceRay(vec3 ro, vec3 rdIn, float tMax, int maxSteps, int lod0, float lodDist, out Hit h) {
  h.t = tMax;
  h.n = vec3(0.0);
  h.m = 0u;
  h.cell = ivec3(0);
  h.lod = lod0;
  h.steps = 0;
  vec3 rd = rdIn;
  if (abs(rd.x) < 1e-6) rd.x = 1e-6;
  if (abs(rd.y) < 1e-6) rd.y = 1e-6;
  if (abs(rd.z) < 1e-6) rd.z = 1e-6;
  vec3 inv = 1.0 / rd;
  vec3 pos01 = step(vec3(0.0), rd);
  vec3 sgn = pos01 * 2.0 - 1.0;
  float ya = -ro.y * inv.y;
  float yb = (float(uDims.y) - ro.y) * inv.y;
  float t = max(min(ya, yb), 0.0);
  float tEnd = min(max(ya, yb), tMax);
  if (t >= tEnd) return false;
  vec3 p0 = ro + rd * t;
  vec3 d0 = abs(p0 - uClipC);
  float dm = max(d0.x, max(d0.y, d0.z));
  int L = lod0;
  for (int k = 0; k < 3; k++) {
    if (L < uLodMax && dm >= uClipR[L]) L++;
  }
  if (dm >= uClipR[L]) return false;
  vec3 te = (uClipC + sgn * uClipR[L] - ro) * inv;
  float tExit = min(te.x, min(te.y, te.z));
  float s = float(1 << L);
  int hy = (uDims.y >> L) - 1;
  ivec3 c = ivec3(floor(p0 / s));
  c.y = clamp(c.y, 0, hy);
  vec3 n = vec3(0.0);
  if (t > 0.0) n.y = -sign(rd.y);
  ivec3 org = uOrigin >> 3;
  for (int i = 0; i < maxSteps; i++) {
    h.steps = i;
    ivec3 cmin;
    int size;
    ivec3 wb = (c >> 3) + (org >> L);
    ivec3 wc = wb >> 2;
    uint o = texelFetch(uCoarse, ivec3(wc.x & 63, wc.y + (uTopZ[L] >> 2), wc.z & 63), 0).r;
    if (o == 0u) {
      size = 32;
      cmin = c & ivec3(-32);
    } else {
      uint e = texelFetch(uTop, ivec3(wb.x & 255, wb.y + uTopZ[L], wb.z & 255), 0).r;
      if (e == 0u) {
        size = 8;
        cmin = c & ivec3(-8);
      } else {
        ivec3 l = c & 7;
        uint bit = uint((l.x >> 2) | ((l.y >> 2) << 1) | ((l.z >> 2) << 2));
        if (((e >> (24u + bit)) & 1u) == 0u) {
          size = 4;
          cmin = c & ivec3(-4);
        } else {
          uint m;
          if ((e & 0x800000u) != 0u) {
            m = e & 255u;
          } else {
            uint idx = (e & 0x7FFFFFu) - 1u;
            m = texelFetch(uAtlas, (ivec3(int(idx & 255u), int((idx >> 8) & 255u), int(idx >> 16)) << 3) + l, 0).r;
          }
          if (m != 0u) {
            h.t = t;
            h.n = n;
            h.m = m;
            h.cell = c;
            h.lod = L;
            return true;
          }
          size = 1;
          cmin = c;
        }
      }
    }
    vec3 tbd = ((vec3(cmin) + pos01 * float(size)) * s - ro) * inv;
    float tn = min(tbd.x, min(tbd.y, tbd.z));
    ivec3 nc = clamp(ivec3(floor((ro + rd * tn) / s)), cmin, cmin + (size - 1));
    if (tbd.x <= tbd.y && tbd.x <= tbd.z) {
      nc.x = rd.x > 0.0 ? cmin.x + size : cmin.x - 1;
      n = vec3(-sign(rd.x), 0.0, 0.0);
    } else if (tbd.y <= tbd.z) {
      nc.y = rd.y > 0.0 ? cmin.y + size : cmin.y - 1;
      n = vec3(0.0, -sign(rd.y), 0.0);
    } else {
      nc.z = rd.z > 0.0 ? cmin.z + size : cmin.z - 1;
      n = vec3(0.0, 0.0, -sign(rd.z));
    }
    t = tn;
    c = nc;
    if (t >= tEnd || c.y < 0 || c.y > hy) break;
    if (t >= tExit) {
      if (L >= uLodMax) break;
      L++;
      s *= 2.0;
      c >>= 1;
      hy = (uDims.y >> L) - 1;
      te = (uClipC + sgn * uClipR[L] - ro) * inv;
      tExit = min(te.x, min(te.y, te.z));
    }
  }
  return false;
}
`;

export const SPARSE_TRACE_GLSL = `
#ifdef CLIPMAP
${CLIP_TRACE_GLSL}
#else
${FLAT_TRACE_GLSL}
#endif
`;
