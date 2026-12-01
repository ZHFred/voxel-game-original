// Deterministic hash-based gradient noise. Pure functions, usable from workers and the main thread.
// Inputs may be any finite double; lattice coordinates are hashed as int32, so the pattern only
// repeats after 2^32 lattice cells.

export function hash2i(x: number, y: number, seed: number): number {
  let h = (Math.imul(x, 0x27d4eb2d) ^ Math.imul(y, 0x165667b1) ^ seed) | 0;
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
  h = Math.imul(h ^ (h >>> 12), 0x297a2d39);
  return (h ^ (h >>> 15)) >>> 0;
}

export function hash3i(x: number, y: number, z: number, seed: number): number {
  let h = (Math.imul(x, 0x27d4eb2d) ^ Math.imul(y, 0x165667b1) ^ Math.imul(z, 0x1b873593) ^ seed) | 0;
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
  h = Math.imul(h ^ (h >>> 12), 0x297a2d39);
  return (h ^ (h >>> 15)) >>> 0;
}

/** Uniform float in [0, 1). */
export function rand2(x: number, y: number, seed: number): number {
  return hash2i(x, y, seed) / 4294967296;
}

export function rand3(x: number, y: number, z: number, seed: number): number {
  return hash3i(x, y, z, seed) / 4294967296;
}

// 8 gradient directions for 2D, 12 for 3D (classic Perlin set).
const G2X = new Float64Array([1, -1, 1, -1, 1.4142135, -1.4142135, 0, 0]);
const G2Y = new Float64Array([1, 1, -1, -1, 0, 0, 1.4142135, -1.4142135]);
const G3X = new Float64Array([1, -1, 1, -1, 1, -1, 1, -1, 0, 0, 0, 0, 1, -1, 0, 0]);
const G3Y = new Float64Array([1, 1, -1, -1, 0, 0, 0, 0, 1, -1, 1, -1, 1, 1, -1, -1]);
const G3Z = new Float64Array([0, 0, 0, 0, 1, 1, -1, -1, 1, 1, -1, -1, 0, 0, 1, -1]);

/** 2D gradient noise, roughly in [-1, 1]. */
export function perlin2(x: number, y: number, seed: number): number {
  const xf = Math.floor(x);
  const yf = Math.floor(y);
  const x0 = xf | 0;
  const y0 = yf | 0;
  const fx = x - xf;
  const fy = y - yf;
  const u = fx * fx * fx * (fx * (fx * 6 - 15) + 10);
  const v = fy * fy * fy * (fy * (fy * 6 - 15) + 10);
  const h00 = hash2i(x0, y0, seed) & 7;
  const h10 = hash2i(x0 + 1, y0, seed) & 7;
  const h01 = hash2i(x0, y0 + 1, seed) & 7;
  const h11 = hash2i(x0 + 1, y0 + 1, seed) & 7;
  const n00 = G2X[h00] * fx + G2Y[h00] * fy;
  const n10 = G2X[h10] * (fx - 1) + G2Y[h10] * fy;
  const n01 = G2X[h01] * fx + G2Y[h01] * (fy - 1);
  const n11 = G2X[h11] * (fx - 1) + G2Y[h11] * (fy - 1);
  const a = n00 + (n10 - n00) * u;
  const b = n01 + (n11 - n01) * u;
  return (a + (b - a) * v) * 0.7;
}

/** 3D gradient noise, roughly in [-1, 1]. */
export function perlin3(x: number, y: number, z: number, seed: number): number {
  const xf = Math.floor(x);
  const yf = Math.floor(y);
  const zf = Math.floor(z);
  const x0 = xf | 0;
  const y0 = yf | 0;
  const z0 = zf | 0;
  const fx = x - xf;
  const fy = y - yf;
  const fz = z - zf;
  const u = fx * fx * fx * (fx * (fx * 6 - 15) + 10);
  const v = fy * fy * fy * (fy * (fy * 6 - 15) + 10);
  const w = fz * fz * fz * (fz * (fz * 6 - 15) + 10);
  let h = hash3i(x0, y0, z0, seed) & 15;
  const n000 = G3X[h] * fx + G3Y[h] * fy + G3Z[h] * fz;
  h = hash3i(x0 + 1, y0, z0, seed) & 15;
  const n100 = G3X[h] * (fx - 1) + G3Y[h] * fy + G3Z[h] * fz;
  h = hash3i(x0, y0 + 1, z0, seed) & 15;
  const n010 = G3X[h] * fx + G3Y[h] * (fy - 1) + G3Z[h] * fz;
  h = hash3i(x0 + 1, y0 + 1, z0, seed) & 15;
  const n110 = G3X[h] * (fx - 1) + G3Y[h] * (fy - 1) + G3Z[h] * fz;
  h = hash3i(x0, y0, z0 + 1, seed) & 15;
  const n001 = G3X[h] * fx + G3Y[h] * fy + G3Z[h] * (fz - 1);
  h = hash3i(x0 + 1, y0, z0 + 1, seed) & 15;
  const n101 = G3X[h] * (fx - 1) + G3Y[h] * fy + G3Z[h] * (fz - 1);
  h = hash3i(x0, y0 + 1, z0 + 1, seed) & 15;
  const n011 = G3X[h] * fx + G3Y[h] * (fy - 1) + G3Z[h] * (fz - 1);
  h = hash3i(x0 + 1, y0 + 1, z0 + 1, seed) & 15;
  const n111 = G3X[h] * (fx - 1) + G3Y[h] * (fy - 1) + G3Z[h] * (fz - 1);
  const a0 = n000 + (n100 - n000) * u;
  const a1 = n010 + (n110 - n010) * u;
  const b0 = n001 + (n101 - n001) * u;
  const b1 = n011 + (n111 - n011) * u;
  const c0 = a0 + (a1 - a0) * v;
  const c1 = b0 + (b1 - b0) * v;
  return (c0 + (c1 - c0) * w) * 0.9;
}

/** Fractal sum of perlin2, normalized to roughly [-1, 1]. */
export function fbm2(x: number, y: number, octaves: number, seed: number, lacunarity = 2.03, gain = 0.5): number {
  let amp = 1;
  let sum = 0;
  let norm = 0;
  let fx = x;
  let fy = y;
  for (let i = 0; i < octaves; i++) {
    sum += amp * perlin2(fx, fy, seed + i * 1013);
    norm += amp;
    amp *= gain;
    fx = fx * lacunarity + 17.13;
    fy = fy * lacunarity - 9.71;
  }
  return sum / norm;
}

/** Ridged multifractal in [0, 1]: sharp crests, smooth valleys. */
export function ridged2(x: number, y: number, octaves: number, seed: number): number {
  let amp = 0.5;
  let sum = 0;
  let norm = 0;
  let fx = x;
  let fy = y;
  let weight = 1;
  for (let i = 0; i < octaves; i++) {
    let n = 1 - Math.abs(perlin2(fx, fy, seed + i * 733));
    n *= n;
    n *= weight;
    weight = n > 1 ? 1 : n < 0 ? 0 : n;
    sum += n * amp;
    norm += amp;
    amp *= 0.5;
    fx = fx * 2.07 + 31.7;
    fy = fy * 2.07 + 11.3;
  }
  return sum / norm;
}

export function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

export function saturate(x: number): number {
  return x < 0 ? 0 : x > 1 ? 1 : x;
}

export function smoothstep(e0: number, e1: number, x: number): number {
  const t = saturate((x - e0) / (e1 - e0));
  return t * t * (3 - 2 * t);
}

export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}
