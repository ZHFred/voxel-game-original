import { MATH, PRECISION } from './common';

// ---------------------------------------------------------------------------------------------
// Tileable utility textures (baked once on the GPU)
// ---------------------------------------------------------------------------------------------

const PERIODIC_NOISE = /* glsl */ `
vec2 pgrad(ivec2 p, int period, float seed) {
  vec2 w = mod(vec2(p), float(period));
  float h = hash12(w + seed * 37.7) * 6.2831853;
  return vec2(cos(h), sin(h));
}

// Periodic gradient noise, period = \`period\` lattice cells, result about [-0.7, 0.7].
float pnoise(vec2 p, int period, float seed) {
  vec2 i = floor(p);
  vec2 f = p - i;
  ivec2 ip = ivec2(i);
  vec2 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  float a = dot(pgrad(ip, period, seed), f);
  float b = dot(pgrad(ip + ivec2(1, 0), period, seed), f - vec2(1.0, 0.0));
  float c = dot(pgrad(ip + ivec2(0, 1), period, seed), f - vec2(0.0, 1.0));
  float d = dot(pgrad(ip + ivec2(1, 1), period, seed), f - vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

// Periodic fbm in [0, 1], uv in [0, 1), base period in cells.
float pfbm(vec2 uv, int period, float seed) {
  float sum = 0.0;
  float amp = 0.5;
  float norm = 0.0;
  int per = period;
  for (int i = 0; i < 5; i++) {
    sum += amp * pnoise(uv * float(per), per, seed + float(i) * 3.1);
    norm += amp;
    amp *= 0.5;
    per *= 2;
  }
  return saturate(0.5 + 0.72 * sum / norm);
}
`;

/** RGBA8 256x256: r/g/b = independent fbm with base periods 4 / 8 / 16, a = white noise. */
export const NOISE_BAKE_FS = /* glsl */ `
${PRECISION}
${MATH}
${PERIODIC_NOISE}
in vec2 vUv;
layout(location = 0) out vec4 oColor;
void main() {
  oColor = vec4(pfbm(vUv, 4, 1.0), pfbm(vUv, 8, 2.0), pfbm(vUv, 16, 3.0), hash12(floor(vUv * 256.0)));
}
`;

/** RGBA8 256x256 water detail: rg = normal xy (0..1), b = height, a = second height (foam breakup). */
export const WAVE_BAKE_FS = /* glsl */ `
${PRECISION}
${MATH}
${PERIODIC_NOISE}
in vec2 vUv;
layout(location = 0) out vec4 oColor;
float waveH(vec2 uv) {
  float h = pfbm(uv, 6, 11.0);
  float r = 1.0 - abs(pfbm(uv + 0.31, 12, 12.0) * 2.0 - 1.0);
  return h * 0.6 + r * r * 0.4;
}
void main() {
  float e = 1.0 / 256.0;
  float h = waveH(vUv);
  float hx = waveH(vUv + vec2(e, 0.0)) - waveH(vUv - vec2(e, 0.0));
  float hy = waveH(vUv + vec2(0.0, e)) - waveH(vUv - vec2(0.0, e));
  vec2 n = clamp(vec2(-hx, -hy) * 6.0, -1.0, 1.0);
  oColor = vec4(n * 0.5 + 0.5, h, pfbm(vUv + 0.57, 16, 13.0));
}
`;

// ---------------------------------------------------------------------------------------------
// Atmosphere (single scattering + cheap multi-scatter term), km units
// ---------------------------------------------------------------------------------------------

export const ATMOSPHERE = /* glsl */ `
const float ATM_RG = 6360.0;
const float ATM_RT = 6460.0;
const vec3 ATM_BETA_R = vec3(5.802e-3, 13.558e-3, 33.1e-3);
const float ATM_BETA_M = 3.996e-3;
const float ATM_BETA_M_EXT = 4.44e-3;
const vec3 ATM_BETA_O = vec3(0.650e-3, 1.881e-3, 0.085e-3);

vec3 atmExtinction(float h) {
  float dr = exp(-h / 8.0);
  float dm = exp(-h / 1.2);
  float doz = max(0.0, 1.0 - abs(h - 25.0) / 15.0);
  return ATM_BETA_R * dr + vec3(ATM_BETA_M_EXT * dm) + ATM_BETA_O * doz;
}

// Distance to the far intersection with a sphere of radius r (origin inside the sphere).
float atmExit(vec3 ro, vec3 rd, float r) {
  float b = dot(ro, rd);
  float c = dot(ro, ro) - r * r;
  return -b + sqrt(max(b * b - c, 0.0));
}

// Transmittance from p toward the light; zero inside the planet's shadow.
vec3 atmLightTransmittance(vec3 p, vec3 l) {
  float b = dot(p, l);
  float c = dot(p, p) - ATM_RG * ATM_RG;
  if (b < 0.0 && b * b - c > 0.0) return vec3(0.0);
  float t = atmExit(p, l, ATM_RT);
  float ds = t / 6.0;
  vec3 od = vec3(0.0);
  for (int i = 0; i < 6; i++) {
    vec3 q = p + l * ((float(i) + 0.5) * ds);
    od += atmExtinction(max(length(q) - ATM_RG, 0.0));
  }
  return exp(-od * ds);
}

// In-scattered radiance along a view ray from just above the ground for a light of irradiance 1.
vec3 atmScatter(vec3 rd, vec3 l) {
  vec3 ro = vec3(0.0, ATM_RG + 0.25, 0.0);
  float t = atmExit(ro, rd, ATM_RT);
  float b = dot(ro, rd);
  float c = dot(ro, ro) - ATM_RG * ATM_RG;
  float disc = b * b - c;
  bool ground = b < 0.0 && disc > 0.0;
  if (ground) t = -b - sqrt(disc);
  float cosT = dot(rd, l);
  float phR = 3.0 / (16.0 * PI) * (1.0 + cosT * cosT);
  const float g = 0.8;
  float phM = 3.0 / (8.0 * PI) * ((1.0 - g * g) * (1.0 + cosT * cosT)) / ((2.0 + g * g) * pow(max(1.0 + g * g - 2.0 * g * cosT, 1e-4), 1.5));
  float msLight = 0.05 * smoothstep(-0.45, 0.05, l.y);
  vec3 T = vec3(1.0);
  vec3 L = vec3(0.0);
  const int N = 20;
  for (int i = 0; i < N; i++) {
    float f0 = float(i) / float(N);
    float f1 = float(i + 1) / float(N);
    float t0 = t * f0 * f0;
    float t1 = t * f1 * f1;
    float ds = t1 - t0;
    vec3 p = ro + rd * (0.5 * (t0 + t1));
    float h = max(length(p) - ATM_RG, 0.0);
    vec3 sR = ATM_BETA_R * exp(-h / 8.0);
    float sM = ATM_BETA_M * exp(-h / 1.2);
    vec3 ext = atmExtinction(h);
    vec3 Ts = atmLightTransmittance(p, l);
    vec3 S = Ts * (sR * phR + vec3(sM * phM)) + (sR + vec3(sM)) * (0.6 / (4.0 * PI)) * max(Ts, vec3(msLight));
    vec3 segT = exp(-ext * ds);
    L += T * S * (1.0 - segT) / max(ext, vec3(1e-7));
    T *= segT;
  }
  if (ground) {
    // distant virtual ground lit by the light, seen through the haze
    vec3 gp = ro + rd * t;
    vec3 gn = normalize(gp);
    vec3 Ts = atmLightTransmittance(gp + gn * 0.01, l);
    L += T * vec3(0.16, 0.15, 0.13) / PI * (Ts * max(dot(gn, l), 0.0) + 0.03 * smoothstep(-0.3, 0.1, l.y));
  }
  return L;
}
`;

const LUT_MAPPING = /* glsl */ `
// Sky-view LUT mapping: u = azimuth relative to the sun, v = elevation with extra resolution near the horizon.
vec2 skyLutUv(vec3 d, float sunAz) {
  float el = asin(clamp(d.y, -1.0, 1.0));
  float az = atan(d.x, -d.z) - sunAz;
  float v = 0.5 + 0.5 * sign(el) * sqrt(abs(el) / (PI * 0.5));
  return vec2(az / (2.0 * PI), v);
}

vec3 skyLutDir(vec2 uv, float sunAz) {
  float s = uv.y * 2.0 - 1.0;
  float el = sign(s) * s * s * PI * 0.5;
  float az = uv.x * 2.0 * PI + sunAz;
  float ce = cos(el);
  return vec3(ce * sin(az), sin(el), -ce * cos(az));
}
`;

/** Sky-view LUT (256x128 RGBA16F): clear-sky radiance for sun + moon, blended toward overcast. */
export const SKY_LUT_FS = /* glsl */ `
${PRECISION}
${MATH}
${ATMOSPHERE}
${LUT_MAPPING}
in vec2 vUv;
layout(location = 0) out vec4 oColor;
uniform vec3 uSunDir;
uniform vec3 uMoonDir;
uniform vec4 uSkyLutParams; // sun azimuth, sun irradiance, moon irradiance, overcast
void main() {
  vec3 d = skyLutDir(vUv, uSkyLutParams.x);
  vec3 c = atmScatter(d, uSunDir) * uSkyLutParams.y;
  c += atmScatter(d, uMoonDir) * uSkyLutParams.z * vec3(0.62, 0.78, 1.0);
  // faint airglow so nights are never pure black
  c += vec3(0.0009, 0.0013, 0.0024) * (0.4 + 0.6 * saturate(1.0 - d.y));
  // overcast: flat grey dome whose brightness follows the sun elevation
  float dayLum = uSkyLutParams.y * (0.006 + 0.075 * smoothstep(-0.12, 0.45, uSunDir.y));
  float nightLum = uSkyLutParams.z * 0.05 + 0.0012;
  vec3 over = (dayLum * vec3(0.92, 0.96, 1.0) + nightLum * vec3(0.7, 0.8, 1.0)) * (0.5 + 0.5 * smoothstep(-0.25, 0.7, d.y));
  c = mix(c, over, uSkyLutParams.w);
  oColor = vec4(c, 1.0);
}
`;

/**
 * 4x1 RGBA16F light probe derived from the LUT:
 *  texel 0: irradiance / pi for up-facing surfaces (sky dome)
 *  texel 1: irradiance / pi for vertical surfaces (half sky, half ground)
 *  texel 2: irradiance / pi for down-facing surfaces (ground bounce)
 *  texel 3: irradiance of the main directional light (sun or moon) at the ground
 */
export const LIGHT_PROBE_FS = /* glsl */ `
${PRECISION}
${MATH}
${ATMOSPHERE}
${LUT_MAPPING}
in vec2 vUv;
layout(location = 0) out vec4 oColor;
uniform sampler2D uSkyLut;
uniform vec3 uLightDir;
uniform vec4 uSkyLutParams;  // sun azimuth, sun irradiance, moon irradiance, overcast
uniform vec4 uProbeParams;   // main light irradiance, direct-light weather attenuation, unused, unused
uniform vec3 uLightTint;

vec3 lut(vec3 d) {
  return textureLod(uSkyLut, skyLutUv(d, uSkyLutParams.x), 0.0).rgb;
}

void main() {
  int idx = int(gl_FragCoord.x);
  vec3 up = vec3(0.0);
  vec3 side = vec3(0.0);
  float wUp = 0.0;
  float wSide = 0.0;
  // stratified hemisphere samples
  for (int j = 0; j < 4; j++) {
    float el = (float(j) + 0.5) / 4.0 * (PI * 0.5);
    float ce = cos(el);
    float se = sin(el);
    for (int i = 0; i < 8; i++) {
      float az = (float(i) + 0.5) / 8.0 * 2.0 * PI;
      vec3 d = vec3(ce * sin(az), se, -ce * cos(az));
      vec3 c = lut(d);
      float w = ce; // solid angle of the elevation band
      up += c * w * se;
      wUp += w * se;
      // a vertical surface facing a given azimuth sees this direction with weight ce * max(cos(az - a), 0): average over a
      side += c * w * ce * (1.0 / PI);
      wSide += w * ce * (1.0 / PI);
    }
  }
  up /= wUp;
  side /= wSide;
  vec3 lightT = atmLightTransmittance(vec3(0.0, ATM_RG + 0.25, 0.0), uLightDir);
  vec3 mainLight = uProbeParams.x * uProbeParams.y * lightT * uLightTint;
  vec3 groundAlbedo = vec3(0.17, 0.16, 0.12);
  vec3 bounce = groundAlbedo * (up + mainLight * max(uLightDir.y, 0.0) / PI);
  vec3 c = idx == 0 ? up : (idx == 1 ? 0.5 * side + 0.5 * bounce : (idx == 2 ? bounce : mainLight));
  oColor = vec4(c, 1.0);
}
`;

/** Sky functions shared by the lighting, reflection and fog shaders. */
export const SKY_FUNCS = /* glsl */ `
${LUT_MAPPING}
uniform sampler2D uSkyLut;
uniform sampler2D uLightTex;
uniform sampler2D uNoiseTex;
uniform vec3 uSunDir;
uniform vec3 uMoonDir;
uniform vec3 uLightDir;
uniform vec4 uSkyParams;  // sun azimuth, star visibility, sun disc visibility, time
uniform vec4 uCloudA;     // xy = fract(camera xz / 8192 m), z = coverage, w = cloud altitude (m)
uniform vec4 uCloudB;     // xy = wind offset (large octave), zw = wind offset (detail octaves)

vec3 lightProbe(int i) { return texelFetch(uLightTex, ivec2(i, 0), 0).rgb; }

vec3 skyLut(vec3 d) {
  return textureLod(uSkyLut, skyLutUv(d, uSkyParams.x), 0.0).rgb;
}

// Cloud density at a point of the cloud plane, relXZ in metres relative to the camera.
float cloudDensity(vec2 relXZ) {
  float cov = uCloudA.z;
  if (cov <= 0.001) return 0.0;
  vec2 b = uCloudA.xy + relXZ * (1.0 / 8192.0);
  float n0 = textureLod(uNoiseTex, b + uCloudB.xy, 0.0).r;
  float n1 = textureLod(uNoiseTex, b * 4.0 + uCloudB.zw, 0.0).g;
  float n2 = textureLod(uNoiseTex, b * 16.0 + uCloudB.zw * 2.7, 0.0).b;
  float d = n0 * 0.56 + n1 * 0.3 + n2 * 0.14;
  float thr = mix(0.80, 0.27, cov);
  return smoothstep(thr, thr + 0.2, d);
}

// Shadow cast by the cloud layer on a point (rel = camera-relative world position).
float cloudShadow(vec3 rel) {
  if (uCloudA.z <= 0.001) return 1.0;
  float ly = max(uLightDir.y, 0.12);
  vec2 p = rel.xz + uLightDir.xz * ((uCloudA.w - rel.y) / ly);
  return 1.0 - 0.82 * cloudDensity(p);
}

vec3 skyWithClouds(vec3 d, vec3 base) {
  if (d.y < 0.012 || uCloudA.z <= 0.001) return base;
  float t = uCloudA.w / d.y;
  vec2 p = d.xz * t;
  float dens = cloudDensity(p);
  if (dens <= 0.002) return base;
  float occ = cloudDensity(p + uLightDir.xz * 380.0 + vec2(60.0));
  float lightT = exp(-occ * 2.4);
  vec3 sun = lightProbe(3);
  vec3 amb = lightProbe(0);
  float cs = max(dot(d, uLightDir), 0.0);
  float silver = cs * cs;
  silver = silver * silver * silver * silver;
  vec3 col = amb * (0.55 + 0.45 * (1.0 - dens)) + sun * (0.07 + 0.3 * lightT + 0.9 * silver * lightT * (1.0 - 0.6 * dens)) * (1.0 / PI) * 2.2;
  float fade = smoothstep(0.012, 0.2, d.y);
  return mix(base, col, dens * fade);
}

float starField(vec3 d) {
  vec3 p = d * 190.0;
  vec3 cell = floor(p);
  vec3 f = p - cell - 0.5;
  vec3 h = fract(sin(vec3(dot(cell, vec3(127.1, 311.7, 74.7)), dot(cell, vec3(269.5, 183.3, 246.1)), dot(cell, vec3(113.5, 271.9, 124.6)))) * 43758.5453);
  float present = step(0.972, h.x);
  vec3 o = (h - 0.5) * 0.6;
  float r2 = dot(f - o, f - o);
  return present * exp(-r2 * 90.0) * (0.35 + 1.6 * h.y * h.y);
}

// Full sky radiance for a view direction: atmosphere, sun and moon discs, stars and the cloud layer.
vec3 skyColor(vec3 d) {
  vec3 c = skyLut(d);
  float above = smoothstep(-0.02, 0.01, d.y);
  // stars (hidden by daylight)
  if (uSkyParams.y > 0.001 && d.y > -0.02) c += vec3(0.75, 0.85, 1.0) * starField(d) * uSkyParams.y * 0.05 * above;
  // sun disc: bright enough to drive bloom, soft edge to stay stable under TAA
  float cs = dot(d, uSunDir);
  float disc = smoothstep(0.99975, 0.99990, cs);
  vec3 sunCol = lightProbe(3);
  c += disc * uSkyParams.z * above * max(sunCol, vec3(0.0)) * 260.0;
  // moon: lit sphere with soft maria
  float cm = dot(d, uMoonDir);
  if (cm > 0.9993) {
    float r = sqrt(max(1.0 - cm * cm, 0.0)) / 0.0374;
    float edge = smoothstep(1.0, 0.92, r);
    vec3 right = normalize(cross(uMoonDir, vec3(0.0, 1.0, 0.0)));
    vec3 upv = cross(right, uMoonDir);
    vec2 uv = vec2(dot(d, right), dot(d, upv)) / 0.0374;
    float maria = textureLod(uNoiseTex, uv * 0.22 + 0.3, 0.0).g;
    float limb = sqrt(max(1.0 - r * r, 0.0));
    c += edge * above * vec3(0.9, 0.95, 1.0) * (0.25 + 0.75 * limb) * (0.55 + 0.6 * maria) * 0.35;
  }
  return skyWithClouds(d, c);
}

// Cheaper version for reflections and fog: no discs or stars.
vec3 skyReflection(vec3 d) {
  return skyWithClouds(d, skyLut(d));
}
`;
